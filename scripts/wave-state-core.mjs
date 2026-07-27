// @ts-check
// Pure, invariant-checked state transitions for one component's lifecycle.

import { assertWaveInt, hasCardId, newestWave } from './board-io.mjs';
import { VERIFY_ENUM } from './config-core.mjs';
import {
  assertContentionPath,
  connectedComponents,
  normalizeDeclaredPath,
  normalizePath,
} from './contention.mjs';
import { validateFixResults } from './fix-results.mjs';
import { IN_FLIGHT, SETTLED } from './statuses.mjs';
import { CARD_KINDS, SEVERITY_LEVELS } from './triage-core.mjs';

// Every transition starts from this copy, so the copy also owns the updatedAt invalidation:
// the wrapping session stamps the real time (scripts cannot call Date.now() into the board),
// and a transition that forgot its own `next.updatedAt = null` would ship a board whose stale
// stamp vouches for freshness in crash forensics.
/** @param {Board} board @returns {Board} */
const copyBoard = (board) => ({
  ...board,
  cards: board.cards.map((card) => ({ ...card })),
  locks: (board.locks ?? []).map((lock) => ({ ...lock })),
  cursor: { ...(board.cursor ?? {}) },
  updatedAt: null,
});

// board-io.mjs assertUniqueIds (via readBoardStrict) is the read-time owner of the id-uniqueness
// rule; every production wave-state command passes through it before reaching here. These inline
// checks are the pure-core backstop for direct callers (the selftests drive these transitions on
// in-memory boards). The whitespace-only-is-missing rule is CONSUMED from its owner (hasCardId,
// board-io.mjs, beside assertUniqueIds) rather than re-spelled, and the reconcile.mjs repair
// breadcrumb matches assertUniqueIds's, so a caller that bypasses the strict read still gets the
// owner's diagnostic, not a drifted copy.
/** @param {Board} board @returns {Map<string, Card>} */
function cardsById(board) {
  const byId = new Map();
  for (const card of board.cards) {
    if (!hasCardId(card.id))
      throw new Error(
        'cc-autopilot: board contains a card without an id. Run reconcile.mjs (the crash reaper) to assign recovered ids.',
      );
    if (byId.has(card.id))
      throw new Error(
        `cc-autopilot: duplicate board card id "${card.id}". Run reconcile.mjs (the crash reaper) to rename duplicates.`,
      );
    byId.set(card.id, card);
  }
  return byId;
}

// The "non-empty array of unique card-id strings" shape rule, owned here beside the rest of the
// id-set vocabulary (canonicalCardIds, sameIdSet) for its three consumers: selectedCards below,
// gen-fix-batch.mjs's batch cardIds guard, and verify-gates.mjs's cardIds arg guard. Returns
// WHICH rule failed ('shape' | 'duplicate') or null so each site keeps its own message wording
// and exit class. Deliberate per-site divergence, preserved via `rejectBlank`: only verify-gates
// additionally refuses whitespace-only ids (its arg is manager-composed argv, where a mangled
// quote plausibly yields " "); the other two sites accept them today, and unifying on either
// tail would change what a site accepts.
/** @param {unknown} ids @param {{ rejectBlank?: boolean }} [opts] @returns {'shape' | 'duplicate' | null} */
export function cardIdListProblem(ids, { rejectBlank = false } = {}) {
  if (
    !Array.isArray(ids) ||
    ids.length === 0 ||
    ids.some((id) => typeof id !== 'string' || (rejectBlank && id.trim() === ''))
  )
    return 'shape';
  if (new Set(ids).size !== ids.length) return 'duplicate';
  return null;
}

/** @param {Map<string, Card>} byId @param {string[]} ids @returns {Card[]} */
function selectedCards(byId, ids) {
  const problem = cardIdListProblem(ids);
  if (problem === 'shape')
    throw new Error('cc-autopilot: component card ids must be a non-empty string array.');
  if (problem === 'duplicate') throw new Error('cc-autopilot: component card ids must be unique.');
  return ids.map((id) => {
    const card = byId.get(id);
    if (!card) throw new Error(`cc-autopilot: unknown component card id "${id}".`);
    return card;
  });
}

// Single owner of the `-> string-filter -> sort` cardId-set canonicalization: the locked-component
// key AND the two sides of the gate-verdict receipt contract (verify-gates.mjs writes {cardIds},
// and wave-state.mjs accept reads gate-verdict.json and compares them) derive
// their id set through here, so a change to the filter or the sort lands once instead of drifting
// between the receipt writer and the receipt reader (a drift there would make a correctly-verified
// component's receipt stop matching its locked ids and silently refuse accept). Non-string entries
// from a hand-edited board/receipt are dropped rather than crashing the caller.
/** @param {readonly unknown[]} ids @returns {string[]} */
export function canonicalCardIds(ids) {
  return (Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string').sort();
}

// The sorted card ids the board currently locks. Keyed off canonicalCardIds so the locked-component
// sites (this file's assertLockedComponent/beginVerification, wave-state.mjs's receipt gate and
// verifying command, gen-fix-batch.mjs's stale-batch guard) share the receipt sites' exact rule.
/** @param {Board} board @returns {string[]} */
export function lockedCardIds(board) {
  return canonicalCardIds((board.locks ?? []).map((lock) => lock.cardId));
}

// Order-insensitive id-set equality: the predicate behind every locked-component invariant
// (assertLockedComponent here, wave-state.mjs's receipt gate, gen-fix-batch.mjs's stale-batch
// guard, component-scope.mjs's snapshot check). Sorting copies internally keeps the four call
// sites from drifting on the sort-then-compare dance; each keeps its own diagnostic.
/** @param {readonly string[]} a @param {readonly string[]} b @returns {boolean} */
export function sameIdSet(a, b) {
  const left = [...a].sort();
  const right = [...b].sort();
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/** @param {Board} board @param {string[]} ids */
function assertLockedComponent(board, ids) {
  if (!sameIdSet(lockedCardIds(board), ids))
    throw new Error('cc-autopilot: command card ids must exactly match the locked component.');
}

// The quiescent-board gate shared by the wave counter's two writers: claimComponent (the second
// writer) and triage.mjs's refill (the first; its CLI passes the freshly read board in). Both
// overwrite cursor.phase/note and advance the wave, so both must refuse the same in-flight
// states: held locks (a live sole-writer whose component the write would orphan) and a
// non-quiescent cursor phase. Quiescent means 'idle' OR 'triage': the parked 'triage' phase is
// the refill's crash-legibility marker, not an in-flight component (BATCH is TRIAGE's documented
// successor, and a repeat refill of the current wave is legal), while 'fix'/'verify' name live
// work and 'audit'/'review' are manager-parked panel phases a board rewrite would race. The
// action and remediation are the caller's (a refused claim and a refused refill have different
// next steps); the predicate lives once so the two writers cannot drift on what "in flight"
// means. Requiring bare 'idle' would force reconcile (the crash reaper) into every healthy
// wave's choreography, against its own run-only-on-a-dead-wave contract.
/** @param {Board} board @param {string} action @param {{ locks: string, phase: string }} remedy @returns {void} */
export function assertNoComponentInFlight(board, action, remedy) {
  if ((board.locks ?? []).length)
    throw new Error(`cc-autopilot: cannot ${action} while locks exist; ${remedy.locks}`);
  const phase = board.cursor?.phase ?? 'idle';
  if (phase !== 'idle' && phase !== 'triage')
    throw new Error(
      `cc-autopilot: cannot ${action} while cursor phase is "${phase}" (quiescent phases: "idle", "triage"); ${remedy.phase}`,
    );
}

// The set of paths a card actually owns on disk: its declared scope plus the worker-reported
// filesTouched, in the DECLARED spelling (normalizeDeclaredPath: the contention walk,
// case-PRESERVED; see its owner comment in contention.mjs for why case must survive into
// cursor.keptFiles). Consumers comparing against a case-folded contention key fold each entry
// through normalizePath at compare time. On boards THIS engine wrote, the reported half adds
// nothing (beginVerification refuses a reported path outside the declared set before the result
// is ever recorded); it stays unioned for boards it did not write (hand-edited, or from an engine
// predating that guard), where freezing the wider set fails closed. Non-string entries from a
// hand-edited board are dropped rather than crashing the transition.
/** @param {Card} card @returns {string[]} */
function normalizedCardFiles(card) {
  const declared = Array.isArray(card.files) ? card.files : [];
  const reportedRaw = card.result?.['filesTouched'];
  const reported = Array.isArray(reportedRaw) ? reportedRaw : [];
  return [...declared, ...reported]
    .filter((file) => typeof file === 'string')
    .map(normalizeDeclaredPath);
}

// Shared by acceptComponent/requeueComponent: both act on the currently-locked component, so both
// start by copying the board, confirming `ids` is exactly what is locked, and resolving those ids
// to their live card objects. One helper for that 3-step setup instead of repeating it per function.
/** @param {Board} board @param {string[]} ids @returns {{ next: Board, cards: Card[] }} */
function beginLockedTransaction(board, ids) {
  const next = copyBoard(board);
  assertLockedComponent(next, ids);
  const cards = selectedCards(cardsById(next), ids);
  return { next, cards };
}

// The claim-time enum clamp's vocabulary, CONSUMED from each enum's owner (triage-core.mjs
// CARD_KINDS/SEVERITY_LEVELS, the intake clamps' source; config-core.mjs VERIFY_ENUM, the
// routing/receipt vocabulary) rather than re-spelled, so the refusals below can never drift from
// what the routers actually read. VERIFY_ENUM is deliberately the cross-mode UNION: this core is
// pure and mode-free, typos are the dominant hand-edit failure, and mode-legality stays intake's
// job (triage-core clampVerify plus gen-panel's baked mode-filtered enum).
/** @type {ReadonlySet<string>} */ const KINDS = new Set(CARD_KINDS);
/** @type {ReadonlySet<string>} */ const SEVERITIES = new Set(SEVERITY_LEVELS);
/** @type {ReadonlySet<string>} */ const VERIFY_TAGS = new Set(VERIFY_ENUM);

// The one refusal shape for a present-but-off-enum card field at claim: name the card, the
// offending value (for an array verify, the offending ELEMENT), the legal vocabulary, and the
// fix-the-board remedy. Refuse, never coerce: a human/LLM is in the loop at claim and must fix
// the board copy (intake aliases like severity 'critical' are triage's contract only).
/** @param {Card} card @param {string} field @param {unknown} value @param {readonly string[]} legal @returns {Error} */
const offEnumError = (card, field, value, legal) =>
  new Error(
    `cc-autopilot: card ${card.id} ${field} ${JSON.stringify(value)} is not one of ` +
      `${legal.join('/')}; fix the card on the board, then re-claim.`,
  );

/**
 * Claim exactly one eligible file-connected component.
 * @param {Board} board
 * @param {string[]} ids
 * @param {number} wave
 * @param {string} now
 * @param {readonly string[]} [dirtyOutsideKept] uncommitted paths outside cursor.keptFiles
 * @returns {Board}
 */
export function claimComponent(board, ids, wave, now, dirtyOutsideKept = []) {
  // board-io.mjs assertWaveInt owns the non-negative-integer wave rule and its dialect message
  // (shared with triage.mjs and gen-fix-batch.mjs); a third spelling here would drift.
  assertWaveInt(wave, 'claim');
  // The wave counter is monotonic, and this is its SECOND writer (triage's mint is the first):
  // the wave lands here as manager-composed argv (wave-state.mjs claim), so a typo below the
  // live counter would silently rewind cursor.wave past every cadence reader. newestWave
  // (board-io.mjs) owns the witness both writers guard against; equal is the normal case (every
  // claim within a wave passes the wave triage minted).
  const newest = newestWave(board);
  if (wave < newest)
    throw new Error(
      `cc-autopilot: claim wave ${wave} is below the board's newest wave ${newest}; the wave counter never rewinds. Pass ${newest} (the live wave) or higher.`,
    );
  if (typeof now !== 'string' || Number.isNaN(Date.parse(now)))
    throw new Error('cc-autopilot: claim timestamp must be an ISO date string.');
  // The shared quiescence gate (assertNoComponentInFlight above, its owner comment carries the
  // rationale): a claim over held locks or a live phase would race the one in-flight component.
  assertNoComponentInFlight(board, 'claim a component', {
    locks: 'reconcile first.',
    phase: 'accept or requeue the in-flight component, or reconcile if the wave is dead.',
  });
  // Settled-baseline gate (clearKeptFiles's `dirtyKeptFiles` idiom in reverse: the CLI computes
  // the git fact, this pure core refuses). Mid-wave the ONLY sanctioned uncommitted state is
  // cursor.keptFiles (accepted work awaiting the wave commit); any other dirt at claim time is
  // pre-existing baseline dirt or a crashed/bounced wave's residue, and the claim-time scope
  // snapshot (component-scope.mjs workingTree) would silently absorb it as baseline, permanently
  // blinding the out-of-scope gate to those bytes. Because reconcile clears keptFiles but never
  // touches the tree, a dead wave's every byte lands here as dirt outside the freeze, so this
  // refusal machine-enforces the recovery procedure's discard-the-wave, recover-before-new-wave
  // ordering. Checked after the quiescence gate: over a live locked component the in-flight
  // worker's edits are legitimately dirty, and the locks refusal is the pointed one.
  if (dirtyOutsideKept.length)
    throw new Error(
      `cc-autopilot: cannot claim: the tree carries uncommitted changes outside ` +
        `cursor.keptFiles: ${dirtyOutsideKept.join(', ')}. Either pre-existing baseline dirt ` +
        `or a crashed/bounced wave's residue: settle it first (git restore/clean it against ` +
        `HEAD per the recovery procedure, or commit deliberate work), then re-claim. ` +
        `reconcile.mjs clears the board but never touches the tree.`,
    );

  const next = copyBoard(board);
  const byId = cardsById(next);
  const cards = selectedCards(byId, ids);
  const done = new Set(next.cards.filter((card) => card.status === 'done').map((card) => card.id));
  // Kept-files wave invariant: files owned by a component accepted earlier this wave stay frozen
  // until checkpoint clears them. The accepted work sits UNCOMMITTED in the tree until the wave
  // commit, so a claim over a kept file would let a new sole-writer overwrite kept work and
  // entangle the next component's diff with it. Stored entries carry the declared case-PRESERVED
  // spelling (see acceptComponent), so fold them through normalizePath here: the freeze must hold
  // across case-twin spellings, and the candidate side is folded the same way below.
  const keptFiles = new Set((next.cursor?.keptFiles ?? []).map(normalizePath));
  /** @param {string} key @returns {string} */
  const keptFileOwner = (key) => {
    for (const card of next.cards) {
      if (card.status !== 'done') continue;
      // normalizedCardFiles yields case-preserved spellings; fold to match the folded key.
      if (normalizedCardFiles(card).some((file) => normalizePath(file) === key))
        return card.id ?? '(unknown)';
    }
    return '(unknown)';
  };
  for (const card of cards) {
    if (card.status !== 'todo')
      throw new Error(`cc-autopilot: card ${card.id} is ${card.status ?? 'unset'}, not todo.`);
    // The hand-edit boundary: orchestrator.md step 3 has the manager hand-edit severity and
    // verify on the board between triage and claim, so the intake clamp (triage-core.mjs)
    // guards the wrong door alone. All three fields route by RAW string downstream (kind and
    // severity skew the model tier and batch priority; a verify without its 'panel' tag skips
    // the panel-arbiter signoff AND the Opus hard-fix tier with no diagnostic anywhere:
    // verify-judges and IS_HARD_FIX_FN key off the string), and claim is the chokepoint every
    // card already passes. ABSENT fields stay legal: intake owns defaulting, and older
    // hand-filed cards keep loading.
    if (card.kind !== undefined && !KINDS.has(card.kind))
      throw offEnumError(card, 'kind', card.kind, CARD_KINDS);
    if (card.severity !== undefined && !SEVERITIES.has(card.severity))
      throw offEnumError(card, 'severity', card.severity, SEVERITY_LEVELS);
    if (card.verify !== undefined) {
      if (Array.isArray(card.verify)) {
        for (const entry of card.verify)
          if (typeof entry !== 'string' || !VERIFY_TAGS.has(entry))
            throw offEnumError(card, 'verify', entry, VERIFY_ENUM);
      } else if (typeof card.verify !== 'string' || !VERIFY_TAGS.has(card.verify)) {
        throw offEnumError(card, 'verify', card.verify, VERIFY_ENUM);
      }
    }
    // board.schema.md: blockedBy is string[] when present. A lenient read (non-array -> []) would
    // fail OPEN: a hand-edited bare string ("CORE-1") erases the dependency edge and claims the
    // card with its blocker unmet, while every adjacent malformed-shape guard here refuses
    // loudly. Match them: name the card, the actual value, and the expected shape. (A non-string
    // ENTRY inside a real array needs no guard: it can never equal a done card id, so the
    // unresolved-blockers refusal below already fails closed and names it.)
    if (card.blockedBy !== undefined && !Array.isArray(card.blockedBy))
      throw new Error(
        `cc-autopilot: card ${card.id} blockedBy is ${JSON.stringify(card.blockedBy)}, not an ` +
          `array; it must be a string[] of card ids (or absent). Fix the card on the board, ` +
          `then re-claim.`,
      );
    const blockers = card.blockedBy ?? [];
    const unresolved = blockers.filter((id) => !done.has(id));
    if (unresolved.length)
      throw new Error(
        `cc-autopilot: card ${card.id} has unresolved blockers: ${unresolved.join(', ')}.`,
      );
    if (!Array.isArray(card.files) || card.files.length === 0)
      throw new Error(`cc-autopilot: card ${card.id} has no file scope.`);
    for (const file of card.files) {
      if (typeof file !== 'string')
        throw new Error(`cc-autopilot: card ${card.id} has a non-string file scope.`);
      assertContentionPath(file, `card ${card.id} scope`);
      const key = normalizePath(file);
      if (keptFiles.has(key))
        throw new Error(
          `cc-autopilot: card ${card.id} scope ${file} is kept by done card ` +
            `${keptFileOwner(key)} until the wave commit; run \`wave-state.mjs checkpoint\` ` +
            `after committing, then claim it.`,
        );
    }
  }
  const scoped = cards.map((card) => ({
    id: /** @type {string} */ (card.id),
    files: /** @type {string[]} */ (card.files),
  }));
  if (connectedComponents(scoped).length !== 1)
    throw new Error('cc-autopilot: claimed cards span multiple file-disjoint components.');

  for (const card of cards) card.status = 'claimed';
  // lock.agent is a display-only field (reconcile.mjs prints it); the engine only ever claims as
  // the fix-worker, so the literal lives here rather than as a caller-threaded parameter no call
  // site passes. The .agent field itself is schema-required (board.schema.md / types.d.ts).
  next.locks = ids.map((cardId) => ({ cardId, agent: 'fix-worker', since: now }));
  next.cursor = { ...next.cursor, wave, phase: 'fix', note: `Fixing component ${ids.join('+')}` };
  return next;
}

/**
 * Record a successful fix-worker response and move the claimed component to verification.
 * @param {Board} board
 * @param {unknown} value
 * @returns {Board}
 */
export function beginVerification(board, value) {
  const next = copyBoard(board);
  const byId = cardsById(next);
  const lockedIds = lockedCardIds(next);
  const cards = selectedCards(byId, lockedIds);
  if (cards.some((card) => card.status !== 'claimed'))
    throw new Error(
      'cc-autopilot: every locked card must be claimed before recording fix results.',
    );
  const results = validateFixResults(cards, value);
  const nonFixed = results.filter((result) => result.status !== 'fixed');
  if (nonFixed.length)
    throw new Error(
      `cc-autopilot: component cannot enter verification with non-fixed results: ${nonFixed.map((result) => `${result.cardId}:${result.status}`).join(', ')}. Revert and requeue the component.`,
    );
  // orchestrator.md's contention rule made executable ("assert every reported filesTouched is
  // inside the card's component's owned set... never a silent keep"): the tree-diff scope check
  // (component-scope.mjs) only sees paths the worker ACTUALLY edited, so a hallucinated
  // filesTouched entry outside the component sails past it, then acceptComponent would freeze
  // the phantom path into cursor.keptFiles (wedging every later claim that scopes it) and the
  // manager would fold it into assert-diff's kept union (widening the committable set so genuine
  // residue at exactly that path reads as expected). Each reported path must also be a canonical
  // contention path, the same declaration-site rule claimComponent applies to card.files: a
  // non-canonical spelling would fold onto an owned key here yet be rejected by assert-diff's
  // own validation at CHECKPOINT, wedging the wave at its last gate instead of bouncing the
  // worker report now.
  const owned = new Set(
    cards
      .flatMap((card) => (Array.isArray(card.files) ? card.files : []))
      .filter((file) => typeof file === 'string')
      .map(normalizePath),
  );
  for (const result of results) {
    for (const file of result.filesTouched)
      assertContentionPath(file, `card ${result.cardId} filesTouched`);
    const outside = result.filesTouched.filter((file) => !owned.has(normalizePath(file)));
    if (outside.length)
      throw new Error(
        `cc-autopilot: card ${result.cardId} reports filesTouched outside its component's owned file set: ${outside.join(', ')}. That is a contention breach (another component may own those files); revert and requeue the component with a widened scope.`,
      );
  }
  const resultsById = new Map(results.map((result) => [result.cardId, result]));
  for (const card of cards) {
    card.status = 'verifying';
    card.result = { ...resultsById.get(/** @type {string} */ (card.id)) };
  }
  next.cursor = {
    ...next.cursor,
    phase: 'verify',
    note: `Verifying component ${lockedIds.join('+')}`,
  };
  return next;
}

// Release a settling component's locks: drop the component's own ids AND any malformed lock
// without a string cardId. Such a lock (crash/hand-edit residue) names no live worker, is
// invisible to lockedCardIds (so it passed the locked-component assert), and if retained would
// wedge claimComponent's locks-must-be-empty guard for every subsequent claim until a manual
// reconcile. One owner shared by accept and requeue so the two settle transitions cannot drift
// on the rule.
/** @param {Board} next @param {string[]} ids @returns {Lock[]} */
const releaseLocks = (next, ids) => {
  const settled = new Set(ids);
  return (next.locks ?? []).filter(
    (lock) => typeof lock.cardId === 'string' && !settled.has(lock.cardId),
  );
};

// Trusts its caller: per orchestrator.md, `accept` is only invoked after the manager's own
// verify/judge gate has passed for this component, so this records the `done` transition without
// re-checking any verdict itself.
/** @param {Board} board @param {string[]} ids @returns {Board} */
export function acceptComponent(board, ids) {
  const { next, cards } = beginLockedTransaction(board, ids);
  if (cards.some((card) => card.status !== 'verifying'))
    throw new Error('cc-autopilot: every accepted card must be in verifying status.');
  for (const card of cards) card.status = 'done';
  next.locks = releaseLocks(next, ids);
  // Freeze the accepted files (declared scope plus reported filesTouched) until checkpoint clears
  // them: the kept work is uncommitted until the wave commit, and a later claim this wave must not
  // be allowed to overwrite it. Unions with the wave's earlier accepts. Entries carry the DECLARED
  // spelling (normalizeDeclaredPath: canonical, case-PRESERVED), deduped through the case-folded
  // contention key with the first-seen spelling winning: once archive-done.mjs stubs the done
  // cards, this union is the manager's only on-board copy of the kept files, and assert-diff's
  // kept-union comparison at CHECKPOINT is case-sensitive on Linux, so persisting the folded key
  // would make a crash-resumed wave read a kept 'src/App.tsx' as residue plus a missing edit.
  // claimComponent's freeze check folds both sides back to keys at compare time, so case-twin
  // spellings still share one frozen entry and one refusal.
  /** @type {Map<string, string>} case-folded contention key -> first-seen declared spelling */
  const kept = new Map();
  /** @param {string} file a normalizeDeclaredPath-canonical spelling @returns {void} */
  const keep = (file) => {
    const key = normalizePath(file);
    if (!kept.has(key)) kept.set(key, file);
  };
  for (const file of next.cursor?.keptFiles ?? []) keep(normalizeDeclaredPath(file));
  for (const card of cards) for (const file of normalizedCardFiles(card)) keep(file);
  next.cursor = {
    ...next.cursor,
    phase: 'idle',
    note: `Accepted component ${ids.join('+')}`,
    keptFiles: [...kept.values()].sort(),
  };
  return next;
}

// The one owner of the requeue-to-todo card transition, shared by its three sites:
// requeueComponent below (a bounced verify) and reconcile.mjs's steps 1 and 1b (the crash
// reaper's stuck-card reset and the stranded-`blocked` flip). Status back to `todo` and the
// stale `result` deleted as one move: a todo card must not carry a stale fixed result, or the
// next wave's readers would treat the prior attempt's summary/filesTouched as a live worker
// outcome. detail/critiques/evidence/files/blockedBy are deliberately untouched (the critiques
// appended to `detail` are the durable record of the bounced attempt); each site keeps its own
// logging and reason wording.
/** @param {Card} card @returns {void} */
export function resetCardToTodo(card) {
  card.status = 'todo';
  delete card.result;
}

/** @param {Board} board @param {string[]} ids @param {string} critique @returns {Board} */
export function requeueComponent(board, ids, critique) {
  if (typeof critique !== 'string' || critique.trim() === '')
    throw new Error('cc-autopilot: a non-empty requeue critique is required.');
  const { next, cards } = beginLockedTransaction(board, ids);
  // A requeue acts on a card a worker held mid-lifecycle; statuses.mjs IN_FLIGHT owns that set
  // (it keeps `blocked`, unlike the crash reaper's STUCK, since a hand-set blocked card is still
  // an attempt to bounce).
  const inFlight = new Set(IN_FLIGHT);
  if (cards.some((card) => !card.status || !inFlight.has(card.status)))
    throw new Error('cc-autopilot: every requeued card must be in flight.');
  for (const card of cards) {
    // resetCardToTodo (above) owns the status reset and the stale-result delete; the VERIFY FAIL
    // critique appended to detail is the durable record of the bounced attempt.
    resetCardToTodo(card);
    card.detail = `${card.detail ?? ''}\n\nVERIFY FAIL: ${critique.trim()}`.trim();
  }
  next.locks = releaseLocks(next, ids);
  next.cursor = { ...next.cursor, phase: 'idle', note: `Requeued component ${ids.join('+')}` };
  return next;
}

// The engine-owned wontfix transition: settle declined cards for good, with the rationale
// machine-required. This was the one status transition the manager had to hand-edit into raw
// board JSON (routinely: every refill's guardrail drops), so the write ran unserialized and
// shape-unchecked with the reason optional; owning it here removes that mistake class instead of
// guarding it. Unlike accept/requeue this acts on UNCLAIMED cards, so there is no
// locked-component match and the cursor is deliberately untouched: a decline is legal mid-triage
// and mid-wave for cards unrelated to the live component, and the per-card guards below protect
// that component without a global quiescence gate. The result lands in the fix-results
// vocabulary (fix-results.mjs FIX_RESULT owns the shape) so archive-done and the triage dedup
// read ONE settled result shape, with the decline rationale in result.summary.
/** @param {Board} board @param {string[]} ids @param {string} reason @returns {Board} */
export function declineCards(board, ids, reason) {
  // Mirror requeueComponent's critique guard: the rationale is the machine-required half of the
  // transition (a hand-edited wontfix routinely shipped without one).
  if (typeof reason !== 'string' || reason.trim() === '')
    throw new Error('cc-autopilot: a non-empty wontfix reason is required.');
  const next = copyBoard(board);
  const cards = selectedCards(cardsById(next), ids);
  /** @type {Set<CardStatus | undefined>} */
  const settled = new Set(SETTLED);
  /** @type {Set<CardStatus | undefined>} */
  const inFlight = new Set(IN_FLIGHT);
  /** @type {Set<string | undefined>} */
  const locked = new Set(lockedCardIds(next));
  for (const card of cards) {
    // A re-settle would silently clobber the recorded outcome (a done card's result, or an
    // earlier decline's rationale); refuse it by name.
    if (settled.has(card.status))
      throw new Error(`cc-autopilot: card ${card.id} is already ${card.status}.`);
    // `blocked` is exempted from the in-flight set here, unlike requeue's guard (which keeps it
    // as an attempt to bounce): a blocked card is a routine decline target (its blocker may
    // itself have been declined). Everything else mid-lifecycle, and any locked id, belongs to
    // the live component, whose revert/critique choreography must not be skipped. Legal source
    // statuses: todo and blocked.
    if (locked.has(card.id) || (card.status !== 'blocked' && inFlight.has(card.status)))
      throw new Error(
        `cc-autopilot: card ${card.id} is in flight; requeue the component first, then wontfix it.`,
      );
  }
  for (const card of cards) {
    card.status = 'wontfix';
    card.result = {
      cardId: /** @type {string} */ (card.id),
      status: 'wontfix',
      summary: reason.trim(),
      filesTouched: [],
      symbols: [],
    };
  }
  return next;
}

// The locks half of the checkpoint refusal, exported on its own because its ORDERING is part of
// the contract: wave-state.mjs's checkpoint handler must fire it BEFORE the diff-verdict receipt
// gate. Mid-wave (kept files from an earlier accept, another component claimed) that gate can
// never be satisfied: claim sweeps the diff-verdict receipt, and the live worker's edits keep the
// working-tree hash mismatched, so a receipt-first ordering would shadow this refusal and send
// the manager to an assert-diff run that lists the in-flight edits as UNEXPECTED residue with a
// restore-vs-BASE hint pointed at destroying them. Same rule as claim's own gate ordering (see
// claimComponent's settled-baseline comment): over a live locked component the locks refusal is
// the pointed one. clearKeptFiles keeps firing it too, so the pure transition stays refused for
// any caller that skips the CLI.
/** @param {Board} board @returns {void} */
export function assertCheckpointUnlocked(board) {
  if ((board.locks ?? []).length) {
    const ids = lockedCardIds(board);
    throw new Error(
      `cc-autopilot: cannot checkpoint while a component is locked` +
        `${ids.length ? ` (${ids.join('+')})` : ''}; accept or requeue it, commit the wave, ` +
        `then checkpoint.`,
    );
  }
}

// The checkpoint half of the kept-files invariant: once the manager has committed the wave, the
// kept work is durable in git and the freeze has nothing left to protect. That ordering is
// machine-enforced, not choreography: the freeze may lift ONLY on a settled, committed wave, so
// checkpoint refuses while any lock exists (assertCheckpointUnlocked above: an in-flight
// component means the wave is not settled) and while any kept path is still dirty vs HEAD.
// `dirtyKeptFiles` is that git fact, computed by the CLI (wave-state.mjs runs the `git status`
// and passes the offending paths in; this core stays pure): a checkpoint-before-commit (or after
// a commit that failed) would lift the freeze while accepted work sits uncommitted, and the very
// next claim could hand those files to a new sole-writer that silently overwrites verified work.
/** @param {Board} board @param {readonly string[]} [dirtyKeptFiles] kept paths still dirty vs HEAD @returns {Board} */
export function clearKeptFiles(board, dirtyKeptFiles = []) {
  assertCheckpointUnlocked(board);
  if (dirtyKeptFiles.length)
    throw new Error(
      `cc-autopilot: cannot checkpoint: kept file(s) still uncommitted (dirty vs HEAD): ` +
        `${dirtyKeptFiles.join(', ')}. The freeze protects exactly that accepted-but-uncommitted ` +
        `work; commit the wave, then checkpoint.`,
    );
  const next = copyBoard(board);
  if (next.cursor) delete next.cursor.keptFiles;
  return next;
}
