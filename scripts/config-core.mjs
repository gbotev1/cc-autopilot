// @ts-check
// Pure configuration defaults and value resolution. Importing this module performs no I/O.

import { createHash } from 'node:crypto';

export const DEFAULT_CLIENT = 'claude-code';

// The verdict-receipt names under <stateDir>: a strict cross-file contract. verify-gates.mjs
// WRITES the gate verdict, check-wired.mjs WRITES one wired pass PER CARD under the wired-pass
// directory, and wave-state.mjs accept READS both to gate a code-mode accept; assert-diff.mjs
// WRITES the diff verdict on its green (exit 0) run and wave-state.mjs checkpoint READS it to
// gate the kept-files freeze lift, mode-invariant (requeue/checkpoint void them all). One owner
// so a rename is a compile-visible edit here, never a silently broken
// accept gate hunting for a misspelled file. The wired pass is a per-card FILE (not one shared
// JSON) by design: the shared file was a lock-free read-modify-write, so two check-wired runs for
// sibling cards of one component racing each other lost a pass last-writer-wins, and accept then
// refused a correctly verified component. Disjoint files per card cannot race by construction.
export const GATE_VERDICT_FILE = 'gate-verdict.json';
export const WIRED_PASS_DIR = 'wired-pass';
export const DIFF_VERDICT_FILE = 'diff-verdict.json';
// The COMPLETE receipt set, owned beside the names: every sweeper that voids stale receipts
// (wave-state.mjs removeReceipts on claim/requeue/checkpoint, reconcile.mjs step 5 on a dead wave)
// iterates THIS list rather than hand-joining the constants; the wired entry is a DIRECTORY,
// so sweeps must remove recursively. A receipt type added later gets its constant AND this entry
// in one edit, so no sweep can miss it and leave a stale green vouching for a re-claimed
// component.
export const RECEIPT_FILES = Object.freeze([GATE_VERDICT_FILE, WIRED_PASS_DIR, DIFF_VERDICT_FILE]);

// The code-mode baseline receipt, deliberately NOT in RECEIPT_FILES despite living beside it:
// verify-gates.mjs --baseline WRITES it ({ tree, at }) when the wave's BASE suite runs green, and
// wave-state.mjs claim in code mode requires its PRESENCE before any component may be claimed
// (presence-only, no tree binding: mid-wave claims legally run on a tree carrying kept work, so a
// tree-bound receipt would refuse them; it means "this wave's BASE was proven green once"). claim
// CONSUMES that guarantee rather than starting a lifecycle over it, so the RECEIPT_FILES sweeps
// (claim/requeue in wave-state.mjs) must spare it, or the very command that needs it would void
// it. Only the wave boundary retires it, each deleter naming it explicitly: wave-state.mjs
// checkpoint after the wave commit, and reconcile.mjs step 5 on a dead wave, so every wave and
// every recovered crash re-earns its baseline.
export const BASELINE_GREEN_FILE = 'baseline-green.json';

// The per-card wired-pass FILENAME under WIRED_PASS_DIR, shared by the writer (check-wired.mjs)
// and the reader (wave-state.mjs accept) so the two sides cannot drift on the encoding. Card ids
// are board data with no enforced alphabet (the kebab/upper prefix is convention; reconcile mints
// `recovered-N`, and a hand-authored board may carry anything), so the id cannot be the filename
// raw: it may hold path separators, and two ids differing only in case would collide on the
// case-insensitive filesystems (macOS, Windows) CI runs on. The folded [a-z0-9-] prefix keeps the
// file greppable by a human; the sha256 slice is what actually disambiguates (case twins, folded
// specials), computed over the raw id so the mapping is deterministic everywhere.
/** @param {string} cardId @returns {string} */
export const wiredPassFileName = (cardId) =>
  `${cardId
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .slice(0, 40)}-${createHash('sha256').update(cardId, 'utf8').digest('hex').slice(0, 16)}.json`;
export const DEFAULT_GATES = Object.freeze({
  build: 'npm run build',
  lint: 'npm run lint',
  test: 'npm test',
});
export const DEFAULT_SPINE = 'interface-craftsperson';
// The verify vocabulary (the cross-mode UNION), the one runtime owner of the enum: the mode
// filter below (legalVerifyTagsForMode) scopes it for gen-panel's baked proposal schema and
// triage-core's intake clamp, and wave-state-core's claim-time clamp refuses a hand-edited card
// whose PRESENT verify falls outside it (deliberately the union there: the claim core is pure
// and mode-free, and mode-legality stays intake's job).
export const VERIFY_ENUM = Object.freeze([
  'visual',
  'test',
  'panel',
  'visual+panel',
  'test+visual',
]);

// The verify-tag SEMANTICS, owned beside the VERIFY_ENUM vocabulary above: what a tag implies,
// not just whether it is legal. A 'panel' tag anywhere in the verify convenes the panel
// machinery (verify-judges.mjs routes the arbiter off it; IS_HARD_FIX_FN below keys the model
// tier off the same test, inlined there because baked source cannot call an import). A pure
// 'test' verify has no rendered surface, so it must not seat the rendering spine.
/** @param {string} verifyStr @returns {boolean} */
export const verifyConvenesPanel = (verifyStr) => verifyStr.includes('panel');
/** @param {string} verifyStr @returns {boolean} */
export const verifyIsTestOnly = (verifyStr) => verifyStr === 'test';

// The single owner of "which verify tags are legal in this mode." Code mode has no browser, so any
// tag naming 'visual' is unroutable there (a visual verdict cannot run without a rendered surface);
// visual mode keeps the full canonical vocabulary. gen-panel.mjs bakes this into the panel-proposal
// schema so a judge cannot PROPOSE an unroutable tag, and triage-core.mjs clamps the persisted
// `verify` against it so a hand-authored or cross-mode card cannot SMUGGLE one onto the board (where
// verify-judges/IS_HARD_FIX_FN would then route the wrong verdict/tier off a tag the mode can't
// honor). One rule, both gates, so the panel enum and the intake clamp cannot drift.
/** @param {'visual'|'code'} mode @returns {readonly string[]} */
export const legalVerifyTagsForMode = (mode) =>
  mode === 'code' ? VERIFY_ENUM.filter((v) => !v.includes('visual')) : [...VERIFY_ENUM];

// "Does this gate command invoke a known test/typecheck runner?" Owned beside the gate/verify
// vocabulary above (DEFAULT_GATES, VERIFY_ENUM, legalVerifyTagsForMode) so the one place that reasons
// about gate command strings (check-config.mjs's build-only-suite warning) reads it from the same
// module as the rest of the gate rules rather than open-coding the runner list at its call site. Gate
// KEYS are free-form (config.schema.md: an OPEN set of named commands), so a suite whose test gate is
// keyed 'spec'/'unit'/'e2e' is still a correctness proof; this checks the COMMAND for a runner token so
// such a suite is not warned just for naming its gate something other than 'test'/'typecheck'. The
// runner must appear as a whole shell TOKEN, bounded by start-of-string, a shell separator/whitespace,
// or a colon on each side, so a build-only command that merely MENTIONS a runner word inside a flag or
// path ('--no-test-shims', 'webpack.test-fixtures.js', 'tools/tsc-helpers') does NOT falsely count.
// The colon is a boundary because npm-script namespacing ('npm run test:unit', 'yarn ci:test') is a
// real runner invocation whose token is colon-delimited; '.', '/', and '-' stay NON-boundary so paths
// and flags still do not count. The bare `test` alternative already covers the two-word `go test`/
// `cargo test` (the space before `test` is a boundary char, so the token matches on its own); only
// `--test` needs a dedicated alternative, because the `-` before it is NOT a boundary char and the
// bare `test` token would not match it.
const CORRECTNESS_RUNNER =
  /(^|[\s;&|(`:])(test|vitest|jest|mocha|ava|jasmine|playwright|cypress|pytest|tsc|tsd|typecheck|type-check|--test)($|[\s:;&|)])/;
/** @param {unknown} cmd @returns {boolean} */
export const commandRunsCorrectnessGate = (cmd) =>
  typeof cmd === 'string' && CORRECTNESS_RUNNER.test(cmd);

// The numeric config defaults, owned here beside DEFAULT_GATES/DEFAULT_SPINE so each consumer
// (reconcile.mjs, verify-gates.mjs) reads the SAME constant config.schema.md documents; a default
// tuned here is one edit plus the schema line its selftest pin points at, never a per-caller
// literal that drifts from the docs.
export const DEFAULT_STALE_LOCK_MINUTES = 30;
export const DEFAULT_SPOT_AUDIT_EVERY_N_WAVES = 10;
export const DEFAULT_GATE_TIMEOUT_MINUTES = 30;

// Read a numeric config field: absence takes the default silently, and a present-but-invalid
// value (a hand-edited "ten") is a named config mistake, not a crash, so it warns once to stderr
// and falls back (the calling run must still succeed). By default a finite value (including
// 0/negative where the field treats those as opt-outs, e.g. spotAuditEveryNWaves 0) is honored
// as-is; `positive: true` also rejects 0/negative for fields where only a positive number is
// meaningful (a timeout, where 0 would disable the wall and a negative would crash the runner).
// One owner so the consumers (reconcile.mjs's two fields, verify-gates.mjs's timeout) cannot
// drift on the coercion or the warning shape.
/**
 * @param {unknown} raw
 * @param {number} fallback
 * @param {string} field
 * @param {{ hint?: string, positive?: boolean }} [opts]
 * @returns {number}
 */
export const finiteConfigNumber = (raw, fallback, field, { hint = '', positive = false } = {}) => {
  if (raw === undefined || raw === null) return fallback;
  if (typeof raw === 'number' && Number.isFinite(raw) && (!positive || raw > 0)) return raw;
  console.error(
    `cc-autopilot: config.${field} is not a ${positive ? 'positive finite' : 'finite'} number (${JSON.stringify(raw)}); using the default of ${fallback}.${hint}`,
  );
  return fallback;
};

// The fix-worker model-routing policy: a card is HARD (the whole component runs the big model)
// when its verify includes 'panel' (a panel verdict convenes judges, so the fix must be worth
// their time) at ANY severity, or when a high-severity card spans more than HARD_FIX_FILE_FLOOR
// files or is a `task`. Owned here as a baked SOURCE string (the COMPONENTS_FN mechanism from
// contention.mjs: workflow files cannot import, and a real function would capture the floor as a
// free variable its toString() copy loses) so the workflow template, the generator, and the
// orchestrator.md prose all bind to this ONE floor; the selftest pins the doc sentence to
// HARD_FIX_FILE_FLOOR so tuning it here cannot leave the operator manual lying. The
// `includes('panel')` in the body is the verifyConvenesPanel test above, inlined for the same
// cannot-import reason; keep the two in lockstep.
// The model-tier vocabulary: which model each dispatch role runs on, owned beside the routing
// policy above (IS_HARD_FIX_FN decides WHICH fix tier a component gets; these name the tiers
// themselves). The generators bake these values into the panel and fix templates (workflow files
// cannot import), so retuning a tier is one edit here, never a hand-spelled 'opus'/'sonnet'
// literal drifting per template. orchestrator.md's model-policy prose (judges, the synthesizer,
// and the hand-dispatched per-card verify seats all run the judge tier; hard fixes run the hard
// tier, everything else the easy tier) is selftest-pinned to these constants, the same treatment
// HARD_FIX_FILE_FLOOR gets.
export const JUDGE_MODEL = 'opus';
export const HARD_FIX_MODEL = 'opus';
export const EASY_FIX_MODEL = 'sonnet';

export const HARD_FIX_FILE_FLOOR = 4;
export const IS_HARD_FIX_FN = `function isHardFix(card, verifyStr) {
  const fileCount = Array.isArray(card.files) ? card.files.length : 0;
  return (
    verifyStr.includes('panel') ||
    (card.severity === 'high' && (fileCount > ${HARD_FIX_FILE_FLOOR} || card.kind === 'task'))
  );
}`;

// The panel-staleness fingerprint: one receipt binding a generated panel workflow to the exact
// config AND engine version that baked it. gen-panel.mjs bakes it into both panel fences, the
// workflows return it verbatim, and triage.mjs recomputes it over the live config + engine and
// refuses a convening whose receipt is missing or unequal: without it a panel baked before a
// config edit (a new guardrail, a changed bar) or an engine update keeps auditing under the old
// doctrine with no error anywhere. engineVersion is a PARAMETER (engine.mjs owns the I/O that
// resolves it), so this module keeps its no-I/O import contract; JSON.stringify of the parsed
// config is deterministic per file (key order is parse order, and both sides stringify the SAME
// parse), and the NUL joint can appear in neither half, so the two axes cannot collide.
/** @param {Config} config @param {string} engineVersion @returns {string} sha256 hex */
export const panelFingerprint = (config, engineVersion) =>
  createHash('sha256')
    .update(JSON.stringify(config) + '\0' + engineVersion, 'utf8')
    .digest('hex');

/** @param {unknown} verify @param {string} [fallback] @returns {string} */
export const verifyString = (verify, fallback = 'visual') =>
  typeof verify === 'string' ? verify : Array.isArray(verify) ? verify.join(' ') : fallback;

/** @param {unknown} surface @returns {string} */
function primarySurface(surface) {
  const value = typeof surface === 'string' ? surface : '';
  return (value.split(',')[0] ?? '').trim();
}

/** @param {unknown} surface @returns {string} */
export const firstRouteSegment = (surface) =>
  '/' + primarySurface(surface).replace(/^\/+/, '').split('/')[0];

/** @param {Config} config @returns {GateMap} */
export const resolveWorkerGates = (config) => config.gates ?? config.verifyGates ?? DEFAULT_GATES;

/** @param {Config} config @returns {GateMap} */
export const resolveVerdictGates = (config) => config.verifyGates ?? config.gates ?? DEFAULT_GATES;

// The verify-spine seat: verifyRouting.spineUnlessTestOnly, else panel.verifySpine, else
// DEFAULT_SPINE. `??` only guards null/undefined, so a non-string value (a typo'd object/number
// in hand-edited JSON) is coerced to undefined rather than becoming the seat name itself. One
// owner so the router (verify-judges.mjs) and the doctor's membership check (check-config.mjs)
// resolve the SAME seat and cannot drift on the precedence or the type guards.
/** @param {Config} config @returns {string} */
export const resolveVerifySpine = (config) => {
  const routed = config.verifyRouting?.spineUnlessTestOnly;
  const panel = config.panel?.verifySpine;
  return (
    (typeof routed === 'string' ? routed : undefined) ??
    (typeof panel === 'string' ? panel : undefined) ??
    DEFAULT_SPINE
  );
};

/** @param {GateMap | null | undefined} gates @returns {string} */
export const gateCmd = (gates) =>
  Object.values(gates ?? {})
    .filter(Boolean)
    .join(' && ');

// One configured viewport → its judge-facing label ('390px', '1280px', 'desktop'). Prefer an
// explicit pixel width over the label: `Number.isFinite` (not truthiness) so a present positive
// width is used verbatim, and `v.label || 'desktop'` (not `??`) so an empty-string label also
// falls back to the safe default.
/** @param {Viewport} v @returns {string} */
const viewportLabel = (v) => (Number.isFinite(v.width) ? `${v.width}px` : v.label || 'desktop');

// The all-viewports phrase ('390px and 1280px') every judge-facing prompt interpolates, owned here
// so the two prompt builders (gen-panel.mjs's baked ENV paragraph and verify-judges.mjs's per-card
// judge prompts) cannot drift on how a viewport is named. A non-array, an explicit empty array,
// and any non-object element all degrade to the desktop default rather than crashing or emitting
// a dangling 'at .': gen-panel runs behind validateConfig (which already rejected a malformed
// element), but verify-judges reads the config without it, so the coercion lives in this owner.
/** @param {unknown} viewports @returns {string} */
export const viewportsPhrase = (viewports) => {
  const shaped = (Array.isArray(viewports) ? viewports : []).filter(
    /** @type {(v: unknown) => v is Viewport} */ ((v) => typeof v === 'object' && v !== null),
  );
  return (shaped.length ? shaped : [{ label: 'desktop' }]).map(viewportLabel).join(' and ');
};
