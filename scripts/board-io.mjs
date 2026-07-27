// @ts-check
// board-io.mjs: board-shape assertions and the board reader. The board path always arrives
// as an argument (no config resolution here), so these are importable without a
// cc-autopilot.config.json existing anywhere.

import { readJSON } from './fs-io.mjs';

// Assert a parsed board/archive object carries a `cards` array, the shape every cards-reading
// script assumes; a truncated/hand-corrupted file would otherwise throw a raw TypeError deep in a
// .map() instead of this pointed diagnostic. Shared by readBoard and the archive reader so the
// shape rule and its message have one owner. `init` is the suggested fix for the named file.
/** @param {unknown} obj @param {string} path @param {string} [init] @returns {Board} */
export const assertCardsArray = (obj, path, init = '{ "version": 1, "cards": [] }') => {
  if (typeof obj !== 'object' || obj === null || !('cards' in obj) || !Array.isArray(obj.cards)) {
    throw new Error(
      `cc-autopilot: ${path} has no \`cards\` array: it is malformed or empty. Initialize it as ${init}.`,
    );
  }
  return /** @type {Board} */ (obj);
};

// Load the board AND assert its shape, since every board-reading script assumes
// `board.cards` is an array; a truncated/hand-corrupted board would otherwise throw a
// raw TypeError deep in a .map() instead of a pointed diagnostic.
// readBoard stays deliberately lenient on ids: a MUTATING reader (the clustering path)
// wants readBoardStrict below, which layers on assertUniqueIds; only the crash reaper
// (reconcile.mjs) reads raw via readBoard, since it must still load the corrupt board it repairs.
/** @param {string} path @returns {Board} */
export const readBoard = (path) => assertCardsArray(readJSON(path), path);

// The strict read every MUTATING reader wants: load the board and refuse a duplicate/missing id in
// one call, so the read-then-assert pairing is a single owner instead of a hand-wrapped
// `assertUniqueIds(readBoard(...))` at each of the four mutating call sites (they would drift on
// which one forgets the guard). reconcile.mjs is the ONE consumer that stays on the lenient
// readBoard: it is the repair door and must load the very corruption it fixes.
/** @param {string} boardPath @returns {IdentifiedBoard} */
export const readBoardStrict = (boardPath) => {
  const board = readBoard(boardPath);
  return assertUniqueIds(board, boardPath);
};

// The card-id PRESENCE predicate: a card id counts as missing unless it is a non-empty,
// non-whitespace-only string. Owned here beside assertUniqueIds (the whole card-id identity
// lifecycle lives in this module) and exported for wave-state-core.mjs's cardsById, the pure-core
// backstop for direct callers that bypass readBoardStrict, so the two spellings of
// "whitespace-only is missing" cannot drift; each consumer keeps its own diagnostic.
/** @param {unknown} id @returns {id is string} */
export const hasCardId = (id) => typeof id === 'string' && id.trim() !== '';

// Opt-in id-uniqueness assertion for the readers whose correctness depends on it (the clustering
// path). A duplicate id, or two cards both missing an id, silently merges their work; only those
// readers need to refuse it. Separated from readBoard so the crash reaper can load a messy board.
// `path` names the offending file in the diagnostic (the same path the board was read from).
/** @typedef {Board & { cards: Array<Card & { id: string }> }} IdentifiedBoard */
/** @param {Board} board @param {string} path @returns {IdentifiedBoard} */
const assertUniqueIds = (board, path) => {
  const seen = new Set();
  const dupes = new Set();
  for (const c of board.cards) {
    if (!hasCardId(c.id)) {
      dupes.add('<missing>');
      continue;
    }
    const id = c.id;
    if (seen.has(id)) dupes.add(id);
    else seen.add(id);
  }
  if (dupes.size) {
    throw new Error(
      `cc-autopilot: ${path} has duplicate or missing card id(s): ${[...dupes].join(', ')}. Card ids must be unique and present. Run reconcile.mjs (the crash reaper) to repair them: it renames duplicates and assigns recovered ids.`,
    );
  }
  return /** @type {IdentifiedBoard} */ (board);
};

// The allocation counterpart of assertUniqueIds: mint the first `${base}${n}` (n from `start`) not
// already in `used`, record it, and return it. Owned here beside the id-uniqueness rule so the whole
// card-id identity lifecycle lives in one module and its two callers (triage.mjs's card allocation,
// base `PREFIX-`; reconcile.mjs's duplicate-id repair, base `<id>-dup`/`recovered-`) do not hand-copy
// the sequential-id search. Both MUST mutate the Set before returning so a second mint in the same
// pass cannot re-collide. `used` may carry undefined (built from card.id, absent on a hand-edited
// board): mintUniqueId only reads via has(string) and adds strings, so the looser element type is
// safe and spares each caller a pre-filter of its id Set.
/** @param {Set<string | undefined>} used @param {string} base @param {number} [start] @returns {string} */
export function mintUniqueId(used, base, start = 1) {
  let n = start;
  while (used.has(`${base}${n}`)) n++;
  const id = `${base}${n}`;
  used.add(id);
  return id;
}

// Assert a board/batch `wave` is a non-negative integer, the shape gen-fix-batch interpolates into
// generated JS and reconcile compares arithmetically (`wave - lastSpotAuditWave`); a non-integer
// would be an injection hole or a silent string-number mix. Single owner of the rule and its
// dialect message so its call sites (gen-fix-batch.mjs, triage.mjs, wave-state-core.mjs's claim)
// can't drift. triage allows
// absence (it derives the next wave from the cursor), so it guards `=== undefined` before calling
// this.
/** @param {unknown} wave @param {string} path @returns {number} */
export const assertWaveInt = (wave, path) => {
  if (!Number.isInteger(wave) || /** @type {number} */ (wave) < 0) {
    throw new Error(
      `cc-autopilot: ${path} \`wave\` must be a non-negative integer, got ${JSON.stringify(wave)}.`,
    );
  }
  return /** @type {number} */ (wave);
};

// Safe read of a numeric cursor stamp. Unlike assertWaveInt above (which refuses a bad INPUT
// wave), these stamps are read off a possibly hand-edited board mid-run, where a non-numeric
// value ("wave12") must degrade to 0 rather than leak NaN into cadence math or log-aging
// cutoffs. One owner of the coercion, consumed directly for the lastSpotAuditWave marker
// (reconcile's cadence) and as newestWave's cursor half below; the wave-COUNTER readers go
// through newestWave, never this raw stamp, so a corrupted cursor cannot rewind them.
/** @param {Board} board @param {'wave' | 'lastSpotAuditWave'} field @returns {number} */
export const cursorStamp = (board, field) => {
  const value = board.cursor?.[field];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
};

// The newest wave this board has WITNESSED: the coerced cursor stamp, floored by every finite
// numeric wave in the log. In healthy operation log entries are stamped at or below the cursor,
// so this equals cursorStamp(board, 'wave'); the log floor matters exactly when a hand-edit
// corrupted or rewound cursor.wave, where the log is the surviving witness of the true counter.
// A loop, NOT Math.max(...spread): board.log is unbounded until archive-done compacts it, and a
// spread over a six-figure log throws RangeError, which would crash the very compaction run
// that shrinks it. This is the ONE owner of "what wave is this board really on" for every
// counter reader: triage's mint and rewind guard, claimComponent's rewind guard, archive-done's
// log-aging cutoff, and reconcile's spot-audit cadence and log stamp. A reader that used the
// raw cursor stamp instead would silently rewind on the corrupted boards reconcile exists to
// repair.
/** @param {Board} board @returns {number} */
export function newestWave(board) {
  let newest = cursorStamp(board, 'wave');
  for (const entry of Array.isArray(board.log) ? board.log : []) {
    const wave = entry?.['wave'];
    if (typeof wave === 'number' && Number.isFinite(wave) && wave > newest) newest = wave;
  }
  return newest;
}

// The one owner of the board.log append shape. The two writers (triage's refill entry,
// reconcile's repair entry) previously hand-rolled `board.log = board.log ?? []`, which keeps a
// truthy NON-array (a hand-edited `"log": {}`) and crashes the push with a raw TypeError. Match
// the readers (newestWave above, archive-done's compaction), which already treat a non-array log
// as empty: replace it with a fresh array so the append lands and the corruption is repaired
// instead of crashing the very repair door (reconcile) that loads hand-damaged boards.
/** @param {Board} board @param {Record<string, unknown>} entry @returns {void} */
export const appendLog = (board, entry) => {
  if (!Array.isArray(board.log)) board.log = [];
  board.log.push(entry);
};

// The canonical empty, ready-to-run board in the board.schema.md shape. Single owner of the
// starter shape so the installer (init.mjs) and the self-test harness seed byte-identical boards;
// the sprint/branch are the only per-scaffold values, so they are the only parameters. A drift here
// (a missing cursor field, a stray key) would ship a board the very readers below then reject.
/** @param {string} sprint @param {string} branch @returns {Board} */
export const starterBoard = (sprint, branch) => ({
  version: 1,
  sprint,
  branch,
  updatedAt: null,
  cursor: { wave: 0, phase: 'idle', note: '' },
  locks: [],
  cards: [],
  log: [],
});
