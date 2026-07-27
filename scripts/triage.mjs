#!/usr/bin/env node
// @ts-check
// Load a panel convening, apply project policy to pure triage, and persist the resulting cards.

import { existsSync } from 'node:fs';
import {
  loadEnv,
  modeOrThrow,
  defaultSurface,
  defaultVerify,
  validateConfigOrExit,
} from './config.mjs';
import { fail, runEntry } from './cli.mjs';
import { readJSON, assertJsonObject, writeJSONAtomic } from './fs-io.mjs';
import { readBoardStrict, assertWaveInt, newestWave, appendLog } from './board-io.mjs';
import { firstRouteSegment, panelFingerprint } from './config-core.mjs';
import { engineVersion } from './engine.mjs';
import { withManagerLock } from './manager-lock.mjs';
import { triageCards } from './triage-core.mjs';
import { assertNoComponentInFlight } from './wave-state-core.mjs';

// runEntry (cli.mjs): a held manager lock, a duplicate-id board, malformed input, or a bad config
// reports as the clean `✗ <message>` diagnostic the other board commands print, never a raw stack.
// The process.exit paths below all run OUTSIDE the manager lock (an exit skips the lock release).
runEntry(() => {
  const { REPO, BOARD, TRIAGE_INPUT, CONFIG, STATE_DIR } = loadEnv();

  /** @typedef {{ wave?: unknown, fingerprint?: unknown, findings?: unknown, proposals?: unknown }} TriageInput */

  if (!existsSync(TRIAGE_INPUT)) {
    fail(
      `${TRIAGE_INPUT} not found. Write the convening's raw output there first:\n    { "wave": N, "findings": [...], "proposals": [...] }`,
    );
  }

  // The convening output is untrusted JSON. Establish the outer object before reading fields, then
  // validate the individual wave and array fields below.
  const input = /** @type {TriageInput} */ (assertJsonObject(readJSON(TRIAGE_INPUT), TRIAGE_INPUT));

  // The panel-staleness gate, fail CLOSED: the input must carry the fingerprint the generated
  // panel workflows returned (baked by gen-panel.mjs; config-core.mjs panelFingerprint is the one
  // owner shared with that bake), and it must equal the receipt recomputed over the LIVE config +
  // engine version. An absent or non-string field refuses too: the manager threads the field from
  // the workflow results, so a missing one means the convening predates the receipt (or the panel
  // was regenerated between dispatch and triage), and ingesting it would launder findings judged
  // under an older doctrine. Outside the manager lock like the other input validation (fail()
  // exits the process, and an exit skips the lock release).
  if (input.fingerprint !== panelFingerprint(CONFIG, engineVersion())) {
    fail(
      `cc-autopilot: ${TRIAGE_INPUT} carries ${typeof input.fingerprint === 'string' ? 'a stale' : 'no'} panel fingerprint: ` +
        'the generated panel workflows were baked from an older config or engine. Re-run ' +
        'node cc-autopilot/scripts/gen-panel.mjs and re-convene the panel, then triage its output.',
    );
  }

  const MODE = modeOrThrow();
  const inputWave = input.wave === undefined ? undefined : assertWaveInt(input.wave, TRIAGE_INPUT);

  const findings = input.findings ?? [];
  const proposals = input.proposals ?? [];
  if (!Array.isArray(findings) || !Array.isArray(proposals))
    throw new Error(
      `cc-autopilot: ${TRIAGE_INPUT} is malformed: "findings" and "proposals" must be arrays when present.`,
    );
  if (!findings.length && !proposals.length) {
    console.log('No findings or proposals in the input. Nothing to triage.');
    process.exit(0);
  }

  // Fail loud on a malformed config before reading idPrefixBySurface below: a non-object value there
  // doesn't throw on lookup, it returns undefined, so every card would silently fall back to the
  // generic kind-derived prefix instead of the configured surface prefix. Same gate the generators run.
  validateConfigOrExit(CONFIG);

  const surfacePrefixes = CONFIG.idPrefixBySurface ?? {};
  // Object.hasOwn, not a bare index: a surface named like an Object.prototype key ("constructor",
  // "__proto__") must miss the map, not return inherited junk as a card id prefix.
  /** @param {string} key @returns {string|undefined} */
  const ownPrefix = (key) =>
    Object.hasOwn(surfacePrefixes, key) ? surfacePrefixes[key] : undefined;
  /** @param {Pick<import('./triage-core.mjs').TriageItem, 'surface' | 'kind'>} item @returns {string} */
  const prefixFor = (item) => {
    if (MODE !== 'code') {
      const routePrefix = ownPrefix(firstRouteSegment(item.surface));
      if (routePrefix) return routePrefix;
    }
    const surfacePrefix = ownPrefix(item.surface ?? '');
    if (surfacePrefix) return surfacePrefix;
    return (
      item.kind
        .toUpperCase()
        .replace(/[^A-Z]/g, '')
        .slice(0, 4) || 'CARD'
    );
  };

  // One owner for the skipped-duplicate line: the cursor note, the board-log entry, and the
  // console report all render the SAME skip record (same shape as reconcile.mjs's blockReason,
  // built for exactly this multi-venue problem). The three joins had already drifted (the log
  // entry lost the spaces around ≈; only the console carried the status annotation), so an
  // operator grepping board.log for the note's text missed the entry. The board venues stay
  // terse; only the console appends the dup's status so the human review reads it at a glance.
  /** @param {{ title: string, dupOf?: string, dupStatus?: string }} skip @param {'board'|'console'} venue @returns {string} */
  const skipLine = (skip, venue) => {
    const base = `"${skip.title}" ≈ ${skip.dupOf}`;
    if (venue !== 'console') return base;
    const status =
      skip.dupStatus === 'done'
        ? ' (already SHIPPED)'
        : skip.dupStatus === 'wontfix'
          ? ' (wontfix)'
          : ' (already queued)';
    return base + status;
  };

  // The id mint reads existing ids off the board and the append rewrites it, so the whole
  // read-mutate-write runs under the single-manager lock: a concurrent board writer could otherwise
  // collide with the freshly minted ids or silently clobber this append. The input/config
  // validation above stays outside the lock: those paths exit the process, and an exit skips the
  // lock release.
  const { board, result } = withManagerLock(STATE_DIR, () => {
    const board = readBoardStrict(BOARD);
    // The refill is the wave counter's FIRST writer and unconditionally overwrites
    // cursor.phase/note below, so it takes the same quiescence gate as claimComponent, the
    // counter's only other writer (assertNoComponentInFlight, wave-state-core.mjs, the shared
    // owner): a mid-wave refill would destroy the crash forensics the live phase/note carry and
    // bump the wave under every wave-distance consumer (archive-done's log aging, the spot-audit
    // cadence) while a component is still in flight.
    assertNoComponentInFlight(board, 'refill the board (triage)', {
      locks:
        'finish the wave (accept or requeue the in-flight component), or run reconcile.mjs (the crash reaper) if the wave is dead.',
      phase:
        'finish the wave (accept or requeue, then commit and checkpoint), or run reconcile.mjs (the crash reaper) if the wave is dead.',
    });
    // newestWave, not the raw cursor stamp: the counter's best witness survives a hand-corrupted
    // cursor.wave (the log floor), so both the default mint below and the rewind guard hold on
    // exactly the boards where the cursor itself is the damaged field.
    const priorWave = newestWave(board);
    const wave = inputWave ?? priorWave + 1;
    // The wave counter is monotonic: every cadence consumer assumes it never rewinds
    // (archive-done's log aging measures wave distance, reconcile's spot-audit nag measures
    // waves since the last audit). assertWaveInt above only proves a non-negative integer, and
    // the manager hand-composes the input JSON, so an explicit wave BELOW the counter is a typo
    // that must be refused, here and at the counter's other writer (claimComponent's guard,
    // wave-state-core.mjs). Equal is allowed (a legitimate re-run of the current wave).
    if (wave < priorWave)
      throw new Error(
        `cc-autopilot: ${TRIAGE_INPUT} "wave" is ${wave}, below the board's newest wave ${priorWave}; the wave counter never rewinds. Omit "wave" to mint the next one, or pass ${priorWave} or higher.`,
      );

    const result = triageCards({
      existingCards: board.cards,
      findings,
      proposals,
      inputLabel: TRIAGE_INPUT,
      mode: MODE,
      defaultSurface: defaultSurface(),
      defaultVerify: defaultVerify(),
      prefixFor,
      repoRoot: REPO,
    });
    board.cards.push(...result.added);

    const skipNote = result.skipped.length
      ? ` Skipped (maybe-dup, manager review): ${result.skipped
          .map((skip) => skipLine(skip, 'board'))
          .join('; ')}.`
      : '';
    board.updatedAt = null;
    board.cursor = {
      ...(board.cursor ?? {}),
      wave,
      phase: 'triage',
      note: `Refill (wave ${wave}): ${result.findingCount} audit findings + ${result.proposalCount} generate proposals → ${result.added.length} new todo cards (${result.skipped.length} skipped as maybe-dups).${skipNote} Manager: review scopes/blockedBy, then BATCH.`,
      skipped: result.skipped,
    };
    appendLog(board, {
      wave,
      phase: 'triage',
      msg: `triage.mjs: ${result.findingCount} findings + ${result.proposalCount} proposals → ${result.added.length} cards filed (${result.skipped.length} maybe-dup skips). New: ${result.added.map((card) => card.id).join(', ')}.${
        result.skipped.length
          ? ` Skips: ${result.skipped.map((skip) => skipLine(skip, 'board')).join('; ')}.`
          : ''
      }`,
    });

    writeJSONAtomic(BOARD, board);
    return { board, result };
  });

  console.log(`✓ filed ${result.added.length} cards (board now ${board.cards.length} total).`);
  for (const card of result.added)
    console.log(`    ${card.id} [${card.severity}/${card.kind}] ${card.surface}: ${card.title}`);
  if (result.skipped.length) {
    console.log(
      `\n⚠ skipped ${result.skipped.length} as maybe-dups (same surface + title overlap; the shared-file test applies only when BOTH cards declare files; recorded in cursor.skipped, re-add by hand if a false skip):`,
    );
    for (const skip of result.skipped) console.log(`    ${skipLine(skip, 'console')}`);
  }
  console.log(
    `\nNext: manager reviews scopes/blockedBy, then BATCH → gen-fix-batch.mjs → Workflow({scriptPath:'.../sprint-fix.js'}).`,
  );
});
