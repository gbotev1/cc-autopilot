// @ts-check
// statuses.mjs: the board's status and cursor-phase vocabularies, in one place.
//
// types.d.ts declares the CardStatus union at compile time, but a .d.ts vanishes at runtime, so
// every script that needs to test a status at run time was hand-listing its own subset (the
// crash reaper's STUCK/COMPLETED sets, wave-state-core's inFlight set, archive-done's done/wontfix
// check, selftest-coverage's liveStatuses fixture). Five hand-lists drift silently: add a status to
// the union and every one of them is quietly wrong. This module is the ONE runtime owner of the
// status vocabulary; the subsets below are DERIVED from it, and selftest-flow pins this array to
// the types.d.ts union text so the compile-time and runtime owners cannot diverge. CURSOR_PHASES
// at the bottom is the same treatment for the cursor's phase vocabulary.
//
// Zero imports on purpose (same as tags.mjs): a pure vocabulary module every reader can pull
// without dragging in config/board machinery.

// The canonical status vocabulary, in the board.schema.md status-flow order. Keep this array in
// lockstep with the CardStatus union in types.d.ts (selftest-flow's status-owner block asserts it).
/** @type {readonly CardStatus[]} */
export const CARD_STATUSES = [
  'todo',
  'claimed',
  'in-progress',
  'fixed',
  'verifying',
  'blocked',
  'done',
  'wontfix',
];

// Settled for good: a card in one of these does not justify a held lock and is the compaction
// target archive-done.mjs stubs off the live board.
/** @type {readonly CardStatus[]} */
export const SETTLED = ['done', 'wontfix'];

// In flight: a worker held this card mid-lifecycle. `blocked` is deliberately IN this set (a
// hand-set blocked card is treated as in-flight by requeue's guard) but NOT in STUCK below (the
// crash reaper leaves a live, manager-owned block alone; see reconcile.mjs step 1b). Derived as
// the vocabulary minus the two settled terminals and the resting `todo` start state.
const NOT_IN_FLIGHT = new Set(['todo', ...SETTLED]);
/** @type {readonly CardStatus[]} */
export const IN_FLIGHT = CARD_STATUSES.filter((status) => !NOT_IN_FLIGHT.has(status));

// Stuck: a crash left the card mid-flight and reconcile.mjs must reset it to `todo`. This is
// IN_FLIGHT minus `blocked`: a `blocked` card held by an undone blocker is a genuine dependency
// wait the blanket reset must not touch; reconcile's step 1b owns its lifecycle instead (dead
// edges stripped, and the card flips to `todo` only once no undone blocker remains). That single
// divergence between STUCK and IN_FLIGHT is the intent documented at reconcile.mjs step 1b, kept
// here beside the derivation so the two sets cannot drift.
/** @type {readonly CardStatus[]} */
export const STUCK = IN_FLIGHT.filter((status) => status !== 'blocked');

// The canonical cursor-phase vocabulary, in the types.d.ts CursorPhase union order. The phase
// literals the scripts write ('idle'/'triage'/'fix'/'verify') are compile-checked against the
// union (Cursor.phase is typed CursorPhase, so a typo'd write or compare is a tsc error), but the
// union itself had no runtime owner and no drift lock: nothing tied it to the board.schema.md
// cursor line, so the doc enum and the type could silently disagree. This array is that owner;
// selftest-flow's phase-owner block pins BOTH texts to it, the same treatment CARD_STATUSES gets.
// 'audit' and 'review' are manager-authored planning phases: no script writes them to
// cursor.phase, but they stay in the vocabulary as legal values a manager session may park the
// cursor on (every engine reader treats any non-'idle' phase as "a wave is live").
/** @type {readonly CursorPhase[]} */
export const CURSOR_PHASES = ['idle', 'audit', 'triage', 'fix', 'verify', 'review'];
