#!/usr/bin/env node
// @ts-check
// reconcile.mjs: the crash reaper, run at the orchestrator's preflight reconcile step.
// Nothing auto-clears a crashed wave's board state, so a fresh session must reset it
// before claiming new work, or it inherits orphaned claims (cards stuck mid-flight that
// no agent owns) and orphaned locks (file scopes held by a worker that died). This step
// is an idempotent, re-runnable script.
//
// What it does (all against the live board, in one atomic write):
//   0a. Repair board shape: a non-array `locks` resets to [] and a non-object `cursor` is
//      removed (hand-edit/bad-merge corruption every other board command refuses; the repair
//      door must load and mend it, not crash on it).
//   0. Repair card identity: rename duplicate ids (first occurrence keeps the id) and assign
//      `recovered-N` ids to id-less cards. reconcile is the ONE reader allowed to load such a
//      board (readBoard stays lenient for exactly this), so it is also the one place that mends
//      it; every other board command asserts uniqueness and points here.
//   1. Reset every card stuck in claimed/in-progress/fixed/verifying back to `todo`,
//      preserving its detail/critiques (a crash mid-verify must not lose the bounce note)
//      and deleting its `result` (a todo card must not carry a stale fixed result).
//   1b. Reap unresolvable blockers on every NON-TERMINAL card: strip from `blockedBy` the ids
//      that can never reach `done` (an id absent from the board, or a card settled `wontfix`).
//      The scan is not `blocked`-only: triage files cards as `todo` with manager-set blockedBy
//      edges, and claim eligibility requires every edge `done`, so a todo card holding a dead
//      edge is exactly as unclaimable while looking healthy; only the settled terminals
//      (done/wontfix) are skipped. The STATUS repair stays `blocked`-only: a `blocked` card
//      resets to `todo` (deleting its stale `result`, same as step 1 and requeue) once NO undone
//      blocker remains: a `done` blocker (even one compacted to an archive stub) is a MET
//      dependency by the schema's own definition, so the flip completes here instead of waiting
//      on a manager hand-flip nothing prompts across sessions. Done ids STAY in `blockedBy`
//      (only dead edges are stripped): claim eligibility re-checks them as `done`, so the
//      provenance survives. One still held by a live, undone blocker keeps its `blocked` status
//      (only its dead edges are stripped) until that blocker settles.
//   2. Drop EVERY lock: reconcile runs only after the wave is confirmed dead, so there is no
//      live worker to spare and every lock is orphaned (a lock surviving onto a just-reset todo
//      card would block it from ever being batched), leaving the board with no orphaned locks.
//      The release reason names why (card done/wontfix, gone, was-in-flight, or not-in-flight);
//      config.staleLockMinutes (default 30) only refines the label, tagging a not-in-flight lock
//      older than that as `stale`. It never changes whether a lock is released.
//   3. Clear a stale cursor (point it back at `idle` so the next wave starts clean).
//   4. Clear cursor.keptFiles: the freeze protects accepted-but-uncommitted work of the wave
//      that accepted it, and that wave is now confirmed dead (the manager settles the working
//      tree before re-batching), so keeping it would only block the next wave's claims.
//   5. Delete the dead wave's verdict receipts (<stateDir>/gate-verdict.json and the wired-pass/
//      per-card directory): code-mode accept trusts those receipts to prove verify-gates/
//      check-wired ran green for the locked component. A receipt binds cardIds plus the working
//      tree, and BOTH can be unchanged across a crash-and-re-claim (ids are stable, and a crash
//      between verify and accept leaves the tree exactly as verified), so a green receipt
//      surviving the crash could vouch for a re-claimed component whose fresh verify never ran.
//      The live-wave owners (accept/requeue/checkpoint in wave-state.mjs, plus claim voiding
//      leftovers) cover a healthy lifecycle; reconcile is the repair door, so it sweeps what a
//      crash left behind. The baseline-green receipt (verify-gates.mjs --baseline, the once-per-
//      wave BASE proof code-mode claim requires) is swept here too, named explicitly because it
//      deliberately sits outside RECEIPT_FILES: a dead wave's baseline green must not exempt the
//      recovered session from re-proving its own BASE.
//
// Why a wave is "dead" by default: a wave is in-flight only if its cursor points at a
// workflow you can confirm is still running (the orchestrator's job to check). Once you
// run this, you have decided the wave is dead; reconcile assumes that and reaps it. It is
// safe to re-run: a board with nothing stuck and no stale lock is left untouched (it just
// reports "nothing to reconcile" and exits 0). The whole read-mutate-write runs under the
// single-manager lock (manager-lock.mjs), and a lock naming a LIVE pid makes reconcile refuse
// outright: a live manager session means the wave is NOT dead, so there is nothing to reap.
//
// Usage (manager runs it at preflight, after confirming the in-flight workflow is dead):
//   node cc-autopilot/scripts/reconcile.mjs
//   exit 0 on success, including a no-op (nothing to reconcile is success, not failure);
//   exit 1 when reconcile refuses (a live manager session holds the lock) or the board
//   cannot be read or written.

import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnv } from './config.mjs';
import { runEntry } from './cli.mjs';
import { writeJSONAtomic } from './fs-io.mjs';
import { readBoard, cursorStamp, newestWave, appendLog, mintUniqueId } from './board-io.mjs';
import {
  BASELINE_GREEN_FILE,
  DEFAULT_SPOT_AUDIT_EVERY_N_WAVES,
  DEFAULT_STALE_LOCK_MINUTES,
  finiteConfigNumber,
  RECEIPT_FILES,
} from './config-core.mjs';
import { isPlainObject } from './errors.mjs';
import { resetCardToTodo } from './wave-state-core.mjs';
import { withManagerLock } from './manager-lock.mjs';
import { STUCK as STUCK_STATUSES, SETTLED } from './statuses.mjs';

// loadEnv() is NOT called here at module top level: a config-load defect (a bad paths.*, a
// non-string sourceDir, an absent key) throws inside it, and at module scope (runEntry is not
// reached until the bottom of this file) that throw would escape as a raw Node stack instead of
// the clean single-line `✗ cc-autopilot: ...` diagnostic. The siblings (triage.mjs,
// archive-done.mjs, wave-state.mjs) all call loadEnv() INSIDE their runEntry callback for exactly
// this reason; reconcile now does the same (see the runEntry call at the bottom). The two
// config-derived numerics (STALE_MINUTES, AUDIT_EVERY) that read CONFIG therefore also move inside
// runReconcile, which takes the resolved env as a parameter.

// Statuses that mean "a worker was mid-flight on this card when the session died." A crash
// can leave a card in any of them; all reset to `todo` so it re-enters the next batch. Derived by
// statuses.mjs (IN_FLIGHT minus `blocked`, so a live manager-owned block is left alone here).
/** @type {Set<CardStatus | undefined>} */
const STUCK = new Set(STUCK_STATUSES);
// A completed or vanished card does not justify a held lock.
/** @type {Set<CardStatus | undefined>} */
const COMPLETED = new Set(SETTLED);

// The numeric-field coercion and its defaults live in config-core.mjs (finiteConfigNumber,
// DEFAULT_STALE_LOCK_MINUTES, DEFAULT_SPOT_AUDIT_EVERY_N_WAVES): one owner shared with
// verify-gates.mjs's timeout so the coercion, the warning shape, and the documented defaults
// cannot drift per caller.

// NOW is CONFIG-free, so it stays at module scope. The two CONFIG-derived numerics
// (STALE_MINUTES, AUDIT_EVERY) are resolved INSIDE runReconcile from the env its runEntry callback
// loads, so a config-load failure lands as the clean diagnostic (see the top-of-file note).
const NOW = Date.now();

// ── Goodhart bound: the human spot-audit cadence ──────────────────────────────────────
// Three of the four Goodhart bounds self-enforce (WIRED check, per-card revert,
// guardrails); the human spot-audit is the recommended fourth. reconcile runs at every
// preflight and already owns the cursor and the live wave number, so it is the cheapest
// place to track the cadence: warn to stderr when `currentWave - cursor.lastSpotAuditWave`
// reaches config.spotAuditEveryNWaves (default 10; set 0 to silence it). It only warns,
// never blocks, so the loop stays autonomous. reconcile does not advance the marker,
// because a reconcile run is not an audit, so bumping lastSpotAuditWave here would turn the
// reminder into a self-clearing no-op. The marker is advanced once someone has done the
// spot-audit (set cursor.lastSpotAuditWave to the current wave). Until then the warning
// keeps firing. The warning is independent of whether anything was reaped, so it runs
// before the nothing-to-reconcile early-exit. finiteConfigNumber above owns the coercion: a
// hand-edited non-numeric value ("ten") would otherwise make `AUDIT_EVERY > 0` false (NaN
// comparison) and silently disable the reminder forever; instead it warns and falls back to the
// default cadence of 10. A finite 0/negative deliberately silences the nag. AUDIT_EVERY is passed
// in (resolved inside runReconcile from the loaded env) rather than read from a module-level CONFIG.
// `wave` is the log-floored newestWave witness for the counter side, computed ONCE by
// runReconcile and threaded here and into the repair log stamp: reconcile is exactly the script
// that loads uncompacted six-figure logs, so the full log walk must not run twice per
// invocation. The witness (board-io.mjs newestWave, never a raw cursor read) keeps the cadence
// honest on a board whose cursor.wave was hand-corrupted (a raw `?? 0` would make `since` NaN
// and fire a "DUE (NaN waves since last)" nag with no way to reset it; the raw cursorStamp
// would rewind `since` to 0 and silence the nag on exactly the boards this repair door loads).
// The lastSpotAuditWave MARKER stays on cursorStamp: it is a human-set bookmark, not the counter.
/** @param {Board} board @param {number} auditEvery @param {number} wave */
const maybeWarnSpotAudit = (board, auditEvery, wave) => {
  if (!(auditEvery > 0)) return; // 0/negative silences the nag (opt-out, never throws)
  const lastAudit = cursorStamp(board, 'lastSpotAuditWave');
  const since = wave - lastAudit;
  if (since < auditEvery) return;
  console.error(
    `cc-autopilot: human spot-audit DUE (${since} waves since last; cadence is every ${auditEvery}). ` +
      `The LLM-judge gate is a proxy in a closed loop; sanity-check that its \`pass\` verdicts match a person's eye, ` +
      `then set cursor.lastSpotAuditWave=${wave} to reset the cadence.`,
  );
};

/** @param {{ BOARD: string, CONFIG: Config, STATE_DIR: string }} env */
function runReconcile({ BOARD, CONFIG, STATE_DIR }) {
  // Resolved here (not at module scope) from the env the runEntry callback loaded, so a bad
  // staleLockMinutes/spotAuditEveryNWaves is coerced with a warning and a config-LOAD failure
  // surfaced as the clean diagnostic rather than a raw module-import stack.
  // `positive: true`: a stale WINDOW has no opt-out meaning (unlike spotAuditEveryNWaves below,
  // where 0/negative deliberately silences the nag). A 0 or negative staleLockMinutes makes
  // STALE_MS <= 0, so `NOW - t > STALE_MS` is true for every lock and mislabels even a freshly
  // taken lock as stale in its release reason. Reject it (warn + fall back to the default) the same
  // way verify-gates.mjs's gateTimeoutMinutes does for its analogous window.
  const STALE_MINUTES = finiteConfigNumber(
    CONFIG.staleLockMinutes,
    DEFAULT_STALE_LOCK_MINUTES,
    'staleLockMinutes',
    { positive: true },
  );
  const STALE_MS = STALE_MINUTES * 60 * 1000;
  const AUDIT_EVERY = finiteConfigNumber(
    CONFIG.spotAuditEveryNWaves,
    DEFAULT_SPOT_AUDIT_EVERY_N_WAVES,
    'spotAuditEveryNWaves',
    { hint: ' Set it to a number (0 to silence the reminder).' },
  );

  const board = readBoard(BOARD);

  // ── 0a. Repair board shape: locks must be an array, cursor an object ─────────────────
  // readBoard only guarantees a `cards` array; a hand-edit or bad merge can leave `"locks": {}`
  // or a non-object cursor, and every later step here trusts those shapes: step 2's
  // `for (const lock of board.locks ?? [])` and step 3's `'phase' in board.cursor` would throw a
  // raw TypeError, crashing the one repair door that exists to load damaged boards (every OTHER
  // board command is wedged by the same corruption and points here; the sibling class for a
  // non-array board.log is already repaired inside appendLog). Repair, never trust: a non-array
  // locks resets to [] (reconcile drops every lock on a dead wave anyway) and a non-object cursor
  // is deleted (step 3 then reads it as already-idle; the next wave's writer recreates it), each
  // recorded so the run reports what it mended.
  /** @type {string[]} */
  const shapeRepairs = [];
  const rawLocks = /** @type {unknown} */ (board.locks);
  if (rawLocks !== undefined && !Array.isArray(rawLocks)) {
    shapeRepairs.push(`locks was not an array (${JSON.stringify(rawLocks)}); reset to []`);
    board.locks = [];
  }
  const rawCursor = /** @type {unknown} */ (board.cursor);
  if (rawCursor !== undefined && !isPlainObject(rawCursor)) {
    shapeRepairs.push(`cursor was not an object (${JSON.stringify(rawCursor)}); removed (idle)`);
    delete board.cursor;
  }
  // ELEMENT-level corruption in the two arrays every later step dereferences: a null (or any
  // non-object) entry in cards/locks would crash the id-repair walk below ('Cannot read
  // properties of null') and the lock sweep, wedging the one door that exists to load exactly
  // such hand-damaged boards; the strict readers crash on the same entry before ever printing
  // their 'run reconcile.mjs' breadcrumb. Drop the entries (there is nothing recoverable in a
  // null) and record the repair.
  /** @template T @param {T[]} list @param {string} label @returns {T[]} */
  const dropNonObjects = (list, label) => {
    const kept = list.filter(isPlainObject);
    const dropped = list.length - kept.length;
    if (dropped)
      shapeRepairs.push(
        `dropped ${dropped} non-object ${label} entr${dropped === 1 ? 'y' : 'ies'}`,
      );
    return kept;
  };
  board.cards = dropNonObjects(board.cards, 'cards');
  board.locks = dropNonObjects(board.locks ?? [], 'locks');

  // ── 0. Repair card identity: unique, present ids ──────────────────────────────────────
  // Ids are the keys every later step here trusts (the status snapshot, the blocker checks) and
  // every strict board reader asserts (board-io.mjs assertUniqueIds); readBoard stays lenient
  // precisely so THIS script can load a corrupted board and repair it. Without this step a
  // duplicate id collapses the snapshot map last-wins (a wontfix blocker masked by a later
  // duplicate strands its dependents `blocked` forever) and every id-less card keys as
  // `undefined`. Repair rules, deterministic and logged: a duplicate keeps its FIRST occurrence's
  // id (so existing blockedBy references keep resolving to the retained card) and each later
  // occurrence is renamed `<id>-dup2`, `-dup3`, ...; an id-less card gets `recovered-N`. Minted
  // ids are checked against EVERY id on the board (including ones appearing later in the array)
  // so a repair can never manufacture a fresh collision.
  /** @type {Array<{ id: string, from: string }>} */
  const idRepairs = [];
  {
    const allIds = new Set(
      board.cards.map((c) => c.id).filter((id) => typeof id === 'string' && id.trim() !== ''),
    );
    // mintUniqueId (board-io.mjs, beside assertUniqueIds) owns the sequential-id search shared with
    // triage's card allocation: it checks allIds, increments past collisions, and adds the winner
    // before returning so a repair can never manufacture a fresh collision (see its comment).
    const seen = new Set();
    for (const c of board.cards) {
      const raw = typeof c.id === 'string' && c.id.trim() !== '' ? c.id : null;
      if (raw === null) {
        c.id = mintUniqueId(allIds, 'recovered-', 1);
        idRepairs.push({ id: c.id, from: '<missing>' });
      } else if (seen.has(raw)) {
        c.id = mintUniqueId(allIds, `${raw}-dup`, 2);
        idRepairs.push({ id: c.id, from: raw });
      }
      seen.add(/** @type {string} */ (c.id));
    }
  }

  // Snapshot each card's status before step 1 mutates it. The lock-release decision in step 2
  // keys off the card's original (pre-reset) status: step 1 resets every stuck card to `todo`,
  // so reading the live status there would erase the distinction between a card that was
  // mid-flight (and whose lock must be reaped) and one that was already settled. A card gone from
  // the board has no entry, so the snapshot lookup yields undefined → treated as gone. Step 1b's
  // blocker-presence check reuses the same map: stub cards from archive-done.mjs still carry
  // id+status, so a `done` blocker compacted to a stub is "present" and a `wontfix` stub still
  // reads as wontfix.
  const originalStatus = new Map(board.cards.map((c) => [c.id, c.status]));

  // ── 1. Reset stuck cards back to todo (preserving detail/critiques) ───────────────────
  // resetCardToTodo (wave-state-core.mjs, the transition's one owner, shared with requeue and
  // step 1b below): detail, evidence, files, and blockedBy all stay so the re-queued card carries
  // every critique a bounced verify wrote into it; `result` is deleted alongside the status reset
  // (a todo card must not carry a stale fixed result; the critiques in `detail` are the durable
  // record).
  const resetCards = [];
  for (const c of board.cards) {
    if (STUCK.has(c.status)) {
      resetCards.push({ id: c.id, from: c.status });
      resetCardToTodo(c);
    }
  }

  // ── 1b. Repair blocker edges: strip VANISHED/wontfix ids, flip a fully-met `blocked` card ──
  // Claim eligibility requires EVERY id in `blockedBy` to be `done`, and two blocker classes can
  // never get there: an id absent from the board (deleted, hand-edited away, or never filed), and
  // a blocker settled `wontfix`. A card holding either edge is stranded forever: the manager never
  // flips it and, without this, reconcile never touches it. That is NOT a `blocked`-only shape:
  // triage files cards as `todo` with manager-set blockedBy edges, so a todo card whose blocker
  // was later wontfixed (or deleted) rots unclaimable while looking healthy. So the scan covers
  // every non-terminal card (everything outside the SETTLED terminals; the stuck statuses are
  // already `todo` here, step 1 reset them above) and strips the unresolvable ids from `blockedBy`
  // (deleting the key when nothing remains): a strip is required, not just a status flip, because
  // claim eligibility re-checks `blockedBy` against `done` cards, so a left-in dangling id would
  // keep the card unclaimable forever.
  // The STATUS repair stays `blocked`-only. `blocked` is deliberately NOT in STUCK above: a card
  // held by a live UNDONE blocker is a genuine dependency wait, so it stays parked (flipping one
  // with an undone edge would mislabel a genuinely-blocked card as `todo`, and the manager's
  // batcher would then claim it into claimComponent's unresolved-blockers throw). But a `done`
  // blocker is a MET dependency by the schema's own definition, so once no undone blocker remains
  // the card flips to `todo` here: the alternative is a manager hand-flip that must be remembered
  // across sessions with nothing prompting it, stranding the card `blocked` forever while its
  // dependency sits satisfied (claim's kept-files freeze independently protects a done blocker's
  // accepted-but-uncommitted work). Done ids stay in `blockedBy` (only dead edges are stripped):
  // claim re-checks them as `done`, so the provenance survives the flip and the kept ids can
  // never re-wedge the card. A non-`blocked` card keeps its status either way: a todo card with
  // only LIVE edges is a healthy triage-authored dependency the claim gate is meant to wait on, so
  // one with no dead edges is left alone entirely. A wontfix strip additionally warns to stderr:
  // the dependent assumed work that was declined, so it needs a re-triage. detail/critiques are
  // preserved.
  const orphanedBlockResets = [];
  for (const c of board.cards) {
    if (COMPLETED.has(c.status)) continue;
    // A present-but-non-array blockedBy is the malformed shape claimComponent refuses loudly
    // (wave-state-core: coercing it to [] fails OPEN, erasing the declared edge). The repair
    // door must not be the bypass: coercing here would strip the key (or flip a `blocked` card
    // to `todo`) and make the very next claim succeed without the blocker. Warn and leave the
    // card untouched; the shape is a hand-edit only a hand can disambiguate.
    if (c.blockedBy !== undefined && !Array.isArray(c.blockedBy)) {
      console.error(
        `cc-autopilot: card ${c.id ?? 'unknown'} has a malformed blockedBy (expected an array ` +
          `of card ids); left untouched. Repair the board by hand (board.schema.md).`,
      );
      continue;
    }
    const blockedBy = c.blockedBy ?? [];
    const missing = blockedBy.filter((id) => !originalStatus.has(id));
    const declined = blockedBy.filter((id) => originalStatus.get(id) === 'wontfix');
    const remaining = blockedBy.filter(
      (id) => originalStatus.has(id) && originalStatus.get(id) !== 'wontfix',
    );
    // The edges genuinely WAITED on: remaining minus the `done` ids (archive stubs keep
    // id+status, so a done blocker compacted to a stub still reads as done here). A `blocked`
    // card parks on liveWait, not remaining: a done blocker is a met dependency, not a wait.
    const met = remaining.filter((id) => originalStatus.get(id) === 'done');
    const liveWait = remaining.filter((id) => originalStatus.get(id) !== 'done');
    const deadEdges = missing.length > 0 || declined.length > 0;
    if (c.status === 'blocked') {
      // Leave a `blocked` card alone ONLY when an undone blocker remains AND there are no dead
      // edges to strip: that is the genuine dependency wait. Any other case is actionable:
      //   - an undone blocker remains but some edges are dead: strip the dead ids, keep it
      //     `blocked`.
      //   - NO undone blocker remains (every kept edge `done`, all missing/declined, OR blockedBy
      //     was empty/absent to begin with): the wait is met or unresolvable, and nothing else
      //     will ever flip it (a claim needs `todo`). Reset it to `todo`. The empty-blockedBy
      //     case is the one the old `missing===0 && declined===0` early-continue skipped,
      //     permanently wedging a `blocked` card that has no blockers at all (a hand-edit/crash
      //     residue this repair door exists for).
      if (liveWait.length && !deadEdges) continue;
    } else if (!deadEdges) {
      continue;
    }
    if (remaining.length) c.blockedBy = remaining;
    else delete c.blockedBy;
    const from = c.status;
    // The only status TRANSITION here is blocked→todo (no undone blocker left; kept `done` ids
    // do not park the card); every other non-terminal card keeps its status and only loses its
    // dead edges.
    const flipToTodo = from === 'blocked' && liveWait.length === 0;
    const to = flipToTodo ? 'todo' : from;
    // `?? 'unset'` is display-only (a status-less card is hand-edit residue whose status this
    // repair never touches); the transition below keys off the real values.
    orphanedBlockResets.push({
      id: c.id,
      missing,
      declined,
      met,
      from: from ?? 'unset',
      to: to ?? 'unset',
    });
    if (flipToTodo) {
      // resetCardToTodo (wave-state-core.mjs), the same one-owner transition as step 1's reset
      // and requeueComponent: a todo card must not carry a stale fixed result. A parked-blocked
      // card can carry one (crash/hand-edit residue), and re-queuing it with the prior attempt's
      // `fixed` summary/filesTouched intact would let the next wave's readers treat that as a
      // live worker outcome. detail/critiques stay, as everywhere.
      resetCardToTodo(c);
    }
    for (const id of declined)
      console.error(
        `cc-autopilot: card ${c.id} was blocked by wontfix card ${id}; stripped the ` +
          `unresolvable blocker. Re-triage ${c.id}: the work it depended on was declined.`,
      );
  }

  // ── 2. Release orphaned locks ─────────────────────────────────────────────────────────
  // EVERY lock is released (the header's step 2 rationale: no live worker exists on a
  // confirmed-dead wave). The card's original (pre-reset) status from the snapshot
  // above (not the live status step 1 rewrote to `todo`) only selects the release REASON label.
  // A lock with an absent/unparseable {since} is treated as stale (a malformed lock from a crash
  // is exactly what is being reaped), which only refines the reason wording.
  /** @param {string | undefined} since @returns {boolean} */
  const isStale = (since) => {
    const t = Date.parse(since ?? '');
    if (Number.isNaN(t)) return true; // no/garbage timestamp → reap it
    return NOW - t > STALE_MS;
  };
  // Decide why a lock is released in one place so the clause order (gone → completed →
  // stuck-reset → not-in-flight) and the failure wording can't drift from the release decision.
  // `orig` is the card's pre-reset status (the snapshot, undefined if the card is gone). The
  // reason map is total: every card state names a release reason.
  //   - gone / completed: the card does not justify a lock.
  //   - stuck (claimed/in-progress/fixed/verifying): step 1 just reset it to `todo`, so its lock
  //     guards a `todo` card against its own files and would block it from ever being batched.
  //   - anything else (a `todo`/`blocked` card): not in flight; isStale only refines the label
  //     (a lock past config.staleLockMinutes is additionally tagged stale in its reason).
  /** @param {CardStatus | undefined} orig @param {string | undefined} since @returns {string} */
  const cardReleaseReason = (orig, since) => {
    if (orig === undefined) return 'card gone';
    if (COMPLETED.has(orig)) return `card ${orig}`;
    if (STUCK.has(orig)) return 'wave dead (card was in-flight, reset to todo)';
    return isStale(since)
      ? `wave dead (card not in-flight, lock stale >${STALE_MINUTES}m)`
      : 'wave dead (card not in-flight)';
  };
  const releasedLocks = [];
  for (const lock of board.locks ?? []) {
    const orig = originalStatus.get(lock.cardId);
    releasedLocks.push({
      cardId: lock.cardId,
      agent: lock.agent,
      reason: cardReleaseReason(orig, lock.since),
    });
  }

  // ── 3. Clear a stale cursor ───────────────────────────────────────────────────────────
  // After reaping, no wave is in flight, so the cursor must not still claim one. Park it at
  // `idle` on the same wave number (history) with a note. A cursor already idle is left.
  // "Live" = a cursor that carries a `phase` which is not the parked sentinel `idle`. Test for the
  // phase KEY being present (`'phase' in cursor`) and `!== 'idle'`, NOT truthiness: a truthy test
  // (`board.cursor.phase && ...`) treats a falsy-but-present phase ('' from a crash, or 0) as idle, so
  // such a mid-flight-but-blank cursor is left unparked and the next wave starts from dirty state. Only
  // the literal `idle` (or an absent phase) means parked.
  const hadLiveCursor = !!board.cursor && 'phase' in board.cursor && board.cursor.phase !== 'idle';
  // Copied before the resets below; the .phase/.wave reads all sit under hadLiveCursor, which is
  // only true when board.cursor was present, so the non-null cast is sound there.
  const priorCursor = /** @type {Cursor} */ (board.cursor ? { ...board.cursor } : null);

  // The log-floored wave witness, computed once for both consumers (the spot-audit nag here and
  // the repair log stamp at the end): nothing between the two reads mutates cursor.wave or
  // log-entry waves, so the value stays true for the whole run.
  const boardWave = newestWave(board);

  // Independent of any reaping: a due spot-audit must surface even on a clean board, so this
  // fires before the nothing-to-reconcile early-exit below.
  maybeWarnSpotAudit(board, AUDIT_EVERY, boardWave);

  // ── 5. Delete the dead wave's verdict receipts (see the header) ──────────────────────
  // Deleted BEFORE the nothing-to-do check so a leftover receipt counts as residue to reap: a
  // receipt binds cardIds plus the working tree, and both can be unchanged across a
  // crash-and-re-claim, so a green receipt surviving the crash could vouch for a re-claimed
  // component whose fresh verify never ran. rmSync(force) is idempotent, recursive because the
  // wired-pass entry is a per-card DIRECTORY; existsSync first so the summary reports only real
  // deletions.
  const receiptsCleared = [];
  for (const name of RECEIPT_FILES) {
    const path = join(STATE_DIR, name);
    if (!existsSync(path)) continue;
    rmSync(path, { force: true, recursive: true });
    receiptsCleared.push(name);
  }
  // The baseline-green receipt lives deliberately OUTSIDE RECEIPT_FILES (wave-state claim
  // CONSUMES its guarantee mid-wave, so the claim/requeue sweeps must spare it), which means the
  // loop above cannot reach it; the two doors that retire it name it explicitly: wave-state
  // checkpoint at the wave boundary, and this dead-wave sweep, so a recovered crash re-earns its
  // baseline instead of riding the dead wave's green over a tree the crash may have changed.
  const baselineGreen = join(STATE_DIR, BASELINE_GREEN_FILE);
  if (existsSync(baselineGreen)) {
    rmSync(baselineGreen, { force: true });
    receiptsCleared.push(BASELINE_GREEN_FILE);
  }

  // A leftover freeze counts as work to reap: accept parks the cursor at idle and drops the
  // locks, so a session that dies between an accept and `wave-state.mjs checkpoint` leaves a
  // board where keptFiles is the ONLY dead-wave residue, and skipping step 4 would keep the
  // next wave's claims refused. Read the count ONCE here: the cursor rebuild below spreads a copy
  // of this same cursor, so its keptFiles is byte-identical, and the no-op guard and the step-4
  // clear below both derive from this single read instead of re-deriving it across the rebuild.
  const priorKept = board.cursor?.keptFiles;
  const keptFilesCleared = Array.isArray(priorKept) ? priorKept.length : 0;
  const hadKeptFiles = keptFilesCleared > 0;

  const nothingToDo =
    shapeRepairs.length === 0 &&
    idRepairs.length === 0 &&
    resetCards.length === 0 &&
    orphanedBlockResets.length === 0 &&
    releasedLocks.length === 0 &&
    !hadLiveCursor &&
    !hadKeptFiles &&
    receiptsCleared.length === 0;
  if (nothingToDo) {
    console.log(
      '✓ nothing to reconcile: no stuck cards, no orphaned/stale locks, no kept-files freeze, no leftover verdict receipts, cursor idle.',
    );
    return;
  }

  board.locks = [];
  if (hadLiveCursor) {
    // Spread the prior cursor first so every field it carried (the `wave` history,
    // `lastSpotAuditWave`, any sibling-written key reconcile does not manage) survives the reap,
    // then override ONLY the fields reconcile owns: `phase`/`note` reset to park the cursor at idle.
    board.cursor = {
      ...priorCursor,
      phase: 'idle',
      note: `reconciled (crash reaper): reset ${resetCards.length} stuck card(s), repaired ${orphanedBlockResets.length} blocker-edge card(s), released ${releasedLocks.length} lock(s). Prior phase was "${priorCursor.phase}". Manager: re-batch from a clean board.`,
    };
  }
  // ── 4. Clear cursor.keptFiles (see the header): the wave that accepted them is dead. Runs after
  // the cursor rebuild above, whose prior-cursor spread would otherwise resurrect the key.
  // keptFilesCleared was read once above (the rebuild only re-spreads the same value), so the
  // delete here just enacts the clear the count already recorded.
  if (board.cursor && 'keptFiles' in board.cursor) delete board.cursor.keptFiles;

  board.updatedAt = null; // the wrapping session stamps it (scripts can't call Date.now() into the board)
  // One owner for the missing/declined-blockers text: the terse log entry and the verbose console
  // summary render the SAME {missing, declined} shape and differ only in separators, so a wording
  // change lands in both venues instead of drifting between two hand-built joins.
  /** @param {{ missing: string[], declined: string[], met: string[] }} r @param {'log'|'console'} venue @returns {string} */
  const blockReason = (r, venue) => {
    const terse = venue === 'log';
    /** @param {string} label @param {string[]} ids @returns {string} */
    const part = (label, ids) =>
      ids.length ? (terse ? `${label} (${ids.join('/')})` : `${label}: ${ids.join(', ')}`) : '';
    const reason = [part('blocker gone', r.missing), part('blocker wontfix', r.declined)]
      .filter(Boolean)
      .join(terse ? ' + ' : '; ');
    // A blocked card with no missing/declined edges reached the reset path either because every
    // blocker it holds is `done` (the met-dependency flip: name the done ids) or because its
    // blockedBy was empty/absent (it had no blocker at all); name which, rather than render
    // empty parens.
    return reason || part('blockers done', r.met) || 'no blockers';
  };
  // The repair-log message, built as '; '-joined segments (the conditional repairs appear only
  // when they fired; the three reap counts always print) so each segment reads as one plain
  // push instead of a nested-ternary template. Every separator in the final string is '; ',
  // so the join reproduces the message bytes exactly.
  /** @type {string[]} */
  const msgParts = [];
  if (shapeRepairs.length) msgParts.push(`repaired board shape [${shapeRepairs.join('; ')}]`);
  if (idRepairs.length)
    msgParts.push(
      `repaired ${idRepairs.length} card id(s) [${idRepairs
        .map((r) => `${r.from}→${r.id}`)
        .join(', ')}]`,
    );
  msgParts.push(
    `reset ${resetCards.length} stuck card(s) [${resetCards
      .map((r) => `${r.id}:${r.from}→todo`)
      .join(', ')}]`,
  );
  msgParts.push(
    `repaired ${orphanedBlockResets.length} orphaned-block card(s) [${orphanedBlockResets
      .map((r) => `${r.id}:${blockReason(r, 'log')}→${r.to}`)
      .join(', ')}]`,
  );
  msgParts.push(
    `released ${releasedLocks.length} lock(s) [${releasedLocks
      .map((l) => `${l.cardId}:${l.reason}`)
      .join(', ')}]`,
  );
  if (hadLiveCursor) msgParts.push(`cursor "${priorCursor.phase}"→idle`);
  if (keptFilesCleared) msgParts.push(`cleared ${keptFilesCleared} kept file(s)`);
  if (receiptsCleared.length)
    msgParts.push(
      `deleted ${receiptsCleared.length} leftover verdict receipt(s) [${receiptsCleared.join(', ')}]`,
    );
  appendLog(board, {
    // The precomputed newestWave witness, not the raw cursor value: a hand-edited non-numeric
    // cursor.wave ("wave12") is exactly what this repair door loads, and a non-numeric wave
    // written into board.log can never age out (archive-done only ages entries whose wave is a
    // finite number), while a raw-coerced 0 would stamp this entry BELOW archive-done's
    // log-floored cutoff and age the freshest repair record out on the very next checkpoint.
    wave: boardWave,
    phase: 'reconcile',
    msg: `reconcile.mjs: ${msgParts.join('; ')}.`,
  });

  writeJSONAtomic(BOARD, board);

  // ── Summary ───────────────────────────────────────────────────────────────────────────
  console.log(`✓ reconciled the board (crash reaper).`);
  if (shapeRepairs.length) {
    console.log(`  repaired ${shapeRepairs.length} malformed board field(s):`);
    for (const r of shapeRepairs) console.log(`    ${r}`);
  }
  if (idRepairs.length) {
    console.log(
      `  repaired ${idRepairs.length} card id(s) (duplicates renamed, missing ids recovered):`,
    );
    for (const r of idRepairs) console.log(`    ${r.from} → ${r.id}`);
  }
  if (resetCards.length) {
    console.log(`  reset ${resetCards.length} stuck card(s) → todo (detail/critiques preserved):`);
    for (const r of resetCards) console.log(`    ${r.id}: ${r.from} → todo`);
  } else {
    console.log('  no stuck cards to reset.');
  }
  if (orphanedBlockResets.length) {
    console.log(
      `  repaired ${orphanedBlockResets.length} card(s) held by a vanished, wontfix, or already-done blocker (unresolvable blockers stripped from every non-terminal card; blocked → todo once no undone blocker remains; detail/critiques preserved):`,
    );
    for (const r of orphanedBlockResets)
      console.log(`    ${r.id}: ${r.from} → ${r.to} (${blockReason(r, 'console')})`);
  } else {
    console.log('  no orphaned-block cards to repair.');
  }
  if (releasedLocks.length) {
    console.log(`  released ${releasedLocks.length} lock(s):`);
    for (const l of releasedLocks)
      console.log(`    ${l.cardId}${l.agent ? ` (${l.agent})` : ''}: ${l.reason}`);
  } else {
    console.log('  no orphaned/stale locks to release.');
  }
  if (hadLiveCursor) {
    console.log(`  cursor: "${priorCursor.phase}" → idle (wave ${priorCursor.wave ?? 0}).`);
  } else {
    console.log('  cursor already idle.');
  }
  if (keptFilesCleared) {
    console.log(
      `  cleared cursor.keptFiles (${keptFilesCleared} file(s)): the dead wave's uncommitted-keep freeze is void.`,
    );
  }
  if (receiptsCleared.length) {
    console.log(
      `  deleted ${receiptsCleared.length} leftover verdict receipt(s) (${receiptsCleared.join(', ')}): the dead wave's green can no longer vouch for a re-claimed component.`,
    );
  }
  console.log('  the board now has no orphaned claims or locks; safe to re-run.');
}

// runEntry (cli.mjs) owns the clean-diagnostic exit contract every board-touching entry script
// shares; only the lock-held hint is reconcile-specific (a held lock means the wave is NOT dead).
// loadEnv() runs INSIDE this callback (not at module top level), matching triage/archive-done/
// wave-state: a config-load defect then reports through runEntry as the clean `✗ <message>` line +
// exit 1, never a raw Node stack from a failed module import.
runEntry(
  () => {
    const { BOARD, CONFIG, STATE_DIR } = loadEnv();
    withManagerLock(STATE_DIR, () => runReconcile({ BOARD, CONFIG, STATE_DIR }));
  },
  {
    MANAGER_LOCK_HELD:
      'a live manager session holds the lock, so this wave is NOT dead; reconcile only reaps a confirmed-dead wave. Re-run it after that session exits.',
  },
);
