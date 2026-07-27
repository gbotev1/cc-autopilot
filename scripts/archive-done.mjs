#!/usr/bin/env node
// @ts-check
// archive-done.mjs: the board compactor that keeps board.json small for the perpetual loop.
// The manager reads the whole board every wave; a never-stopping loop only ever appends, so done
// cards would grow it without bound. This compacts done/wontfix cards: the heavy fields (detail,
// evidence, result, files) move to board.archive.json, and a light stub stays on the
// live board, enough for the triager to dedup against (title + surface) and for
// blockedBy edges to still resolve (id + status). board.log is compacted too:
// entries stamped more than LOG_KEEP_WAVES waves behind the cursor move to `log` in the
// archive file, keeping only the recent tail live.
//
// Run at CHECKPOINT, after a wave's cards reach done. Idempotent:
// re-running only compacts newly-done cards (a card already a stub is left alone).
// The whole read-mutate-write (of BOTH files) runs under the single-manager lock, so a
// concurrent board writer cannot interleave with the two-file compaction.
//
//   node cc-autopilot/scripts/archive-done.mjs
//
// Recovery: the full card lives in board.archive.json keyed by id, so compaction never loses
// data. There is NO git safety net behind these two files: the state dir must be gitignored
// (check-config.mjs hard-fails a repo where it is not), so no board revision ever enters git
// history. The live board and the archive ARE the only copies; a corrupted one is hand-repaired
// against board.schema.md.

import { existsSync } from 'node:fs';
import { loadEnv } from './config.mjs';
import { runEntry } from './cli.mjs';
import { readJSON, writeJSONAtomic } from './fs-io.mjs';
import { readBoardStrict, assertCardsArray, newestWave } from './board-io.mjs';
import { withManagerLock } from './manager-lock.mjs';
import { SETTLED } from './statuses.mjs';

// The settled statuses this compactor stubs off the live board. statuses.mjs owns the set (shared
// with reconcile's lock-release taxonomy) so "which cards are done for good" has one runtime owner.
// Typed to admit `undefined` so a card with no status (a hand-edited board) tests cleanly as
// not-settled rather than tripping the compile-time check.
/** @type {Set<CardStatus | undefined>} */
const SETTLED_STATUSES = new Set(SETTLED);

// The live log tail: entries stamped within this many waves of the cursor stay on the board.
const LOG_KEEP_WAVES = 10;

// A stub keeps only what the live board still needs: id+status for blockedBy resolution,
// title+surface for the triager's dedup, kind+severity for at-a-glance history.
// Deliberately DROPS the stub's own `blockedBy`: only done/wontfix cards are stubbed, and a settled
// card gates nothing, so its outgoing edges are dead. blockedBy resolution is about the
// BLOCKER side: a dependent elsewhere checks "is card X done?", which the retained id+status answer.
// So the field every consumer needs survives; the one that's dropped is inert by the time it's dropped.
const STUB_FIELDS = ['id', 'kind', 'severity', 'surface', 'title', 'status'];
/** @param {Card} c */
const isStub = (c) => !('detail' in c) && c.archived === true;

// runEntry (cli.mjs): a held manager lock, a corrupt board, or a bad config reports as the clean
// `✗ <message>` diagnostic the other board commands print, never a raw stack.
runEntry(() => {
  const { BOARD, BOARD_ARCHIVE, STATE_DIR } = loadEnv();
  withManagerLock(STATE_DIR, () => {
    // Strict ids: archivedIndexById below REPLACES the archived copy per id, so two live done cards
    // sharing an id would stub both on the board while the archive kept only the second: the first
    // card's full body would survive in neither file. readBoardStrict refuses that board and points
    // at reconcile.mjs, the one repair door. Widened back to Board: the stub rewrite below maps
    // cards through a plain Card shape, which the narrowed id-bearing card type would reject.
    const board = /** @type {Board} */ (readBoardStrict(BOARD));
    // readJSON validates JSON syntax, not shape, so a present-but-corrupt archive (valid JSON with no
    // `cards` array) would crash on `archive.cards.map` with a raw TypeError. Assert the same cards-array
    // shape readBoard enforces (shared owner) so the corruption surfaces as the pointed diagnostic.
    const archive = existsSync(BOARD_ARCHIVE)
      ? assertCardsArray(
          readJSON(BOARD_ARCHIVE),
          BOARD_ARCHIVE,
          '{ "cards": [] } (or delete it to regenerate)',
        )
      : /** @type {Board} */ ({
          note: 'Full done/wontfix cards compacted off board.json. The live board keeps a stub per id.',
          cards: [],
        });

    // id → archive.cards index, so a re-archival can REPLACE the stored copy in place.
    /** @type {Map<string, number>} */
    const archivedIndexById = new Map();
    archive.cards.forEach((card, index) => {
      if (typeof card.id === 'string') archivedIndexById.set(card.id, index);
    });

    let compacted = 0;
    board.cards = board.cards.map((c) => {
      if (!SETTLED_STATUSES.has(c.status) || isStub(c)) return c;
      // Archive the full card, then replace it on the board with a stub. A re-archival REPLACES the
      // archived copy: a card can be requeued after an earlier archival and settle again, and the
      // archive must hold the LATEST full card, not the first one it saw. assertUniqueIds above
      // guarantees a present, unique id; the null branch is a defensive floor (an id-less card is
      // appended, never index-replaced, so its full copy always lands somewhere).
      const id = typeof c.id === 'string' && c.id.trim() !== '' ? c.id : null;
      const at = id === null ? undefined : archivedIndexById.get(id);
      if (at === undefined) {
        archive.cards.push(c);
        if (id !== null) archivedIndexById.set(id, archive.cards.length - 1);
      } else {
        archive.cards[at] = c;
      }
      compacted++;
      /** @type {Card} */
      const stub = { archived: true };
      for (const f of STUB_FIELDS) if (f in c) stub[f] = c[f];
      return stub;
    });

    // Compact board.log: entries older than the live tail move to the archive, in order. An entry
    // without a finite numeric `wave` cannot be aged, so it stays live rather than being guessed at.
    const liveLog = Array.isArray(board.log) ? board.log : [];
    // newestWave (board-io.mjs), not the raw cursor stamp: the shared witness is floored by the
    // log's own waves, so a hand-rewound cursor cannot push the cutoff below every entry and
    // stop the log from ever compacting (the exact tail this exists to bound), and its loop
    // (never a Math.max spread) survives the six-figure logs a long-uncompacted board carries.
    const cutoff = newestWave(board) - LOG_KEEP_WAVES;
    /** @type {Array<Record<string, unknown>>} */
    const agedOut = [];
    /** @type {Array<Record<string, unknown>>} */
    const keptLog = [];
    for (const entry of liveLog) {
      const wave = entry['wave'];
      if (typeof wave === 'number' && Number.isFinite(wave) && wave < cutoff) agedOut.push(entry);
      else keptLog.push(entry);
    }
    if (agedOut.length) {
      archive.log = [...(Array.isArray(archive.log) ? archive.log : []), ...agedOut];
      board.log = keptLog;
    }

    if (compacted === 0 && agedOut.length === 0) {
      console.log(
        'Nothing to archive: no full done/wontfix cards on the board and no log entries older than the live tail.',
      );
      return;
    }

    board.updatedAt = null; // wrapping session stamps it
    // Crash-safe ordering: write the archive first, then the board. A crash between the
    // two leaves a card both full-on-board and full-in-archive, which is recoverable
    // and idempotent (a re-run re-stubs it). The reverse order could lose a card entirely
    // (stubbed off the board, never landed in the archive). Both writes are atomic.
    writeJSONAtomic(BOARD_ARCHIVE, archive);
    const boardBytes = writeJSONAtomic(BOARD, board);

    // byteLength, not .length: boardBytes is the serialized JSON string, so .length counts
    // UTF-16 code units and undercounts the on-disk size for any multibyte (emoji/non-ASCII) board.
    const liveKB = Math.round(Buffer.byteLength(boardBytes, 'utf8') / 1024);
    const active = board.cards.filter((c) => !isStub(c)).length;
    console.log(`✓ archived ${compacted} done/wontfix card(s) to board.archive.json.`);
    console.log(
      `  live board: ${board.cards.length} entries (${active} active + ${board.cards.length - active} stubs), ${liveKB}KB.`,
    );
    console.log(
      `  archive: ${archive.cards.length} full cards. (Triager still dedups vs the stubs; blockedBy still resolves.)`,
    );
    if (agedOut.length) {
      console.log(
        `  log: moved ${agedOut.length} entr${agedOut.length === 1 ? 'y' : 'ies'} older than wave ${cutoff} to the archive; ${keptLog.length} stay live.`,
      );
    }
  });
});
