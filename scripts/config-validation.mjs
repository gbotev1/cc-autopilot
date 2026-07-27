// @ts-check
// Pure shape validation for consumer configuration and generated fence values.

import { isPlainObject } from './errors.mjs';
import {
  escapesRepo,
  normalizeRepoRel,
  repoRelSegments,
  strictlyUnderSegments,
} from './contention.mjs';

// The repo-relative path rule for config-authored directory paths, in ONE spelling shared
// between the validateConfig walk below (the doctor's enumerate-every-problem report) and
// config.mjs pathOf (the resolution-time enforcer): the doctor deliberately swallows a pathOf
// throw on the assumption this walk already named the same problem, so a second spelling of the
// rule would let a drift silently drop a broken paths key from the report. Returns the problem
// message (no dialect prefix; each caller adds its own) or null. A non-string value returns null
// here: present-but-wrong-type is CONFIG_FIELDS' report, and pathOf keeps its own pointed
// non-string refusal. The rooted/drive-letter/'..'-segment half is contention.mjs escapesRepo
// (shared with assertContentionPath); these are directory paths, so none of the glob/trailing-
// slash rejection the exact-file contention rule needs. `dedicatedSubdir` adds the paths.*-only
// rule: a value of ''/'.' segments resolves to the repo root itself, which would scatter state
// files across the repo top level (sourceDir may legitimately BE the root, so it stays unset).
/** @param {string} label @param {unknown} value @param {{ dedicatedSubdir?: boolean }} [opts] @returns {string|null} */
export const repoPathProblem = (label, value, { dedicatedSubdir = false } = {}) => {
  if (typeof value !== 'string') return null;
  const normalized = normalizeRepoRel(value);
  if (normalized === '' || escapesRepo(normalized))
    return `config.${label} must be a non-empty repo-relative path that stays inside the repository (got ${JSON.stringify(value)}).`;
  if (dedicatedSubdir && normalized.split('/').every((seg) => seg === '' || seg === '.'))
    return `config.${label} must name a dedicated subdirectory, not the repo root itself (got ${JSON.stringify(value)}).`;
  return null;
};

// The paths.* keys that hold LIVE STATE: files/dirs that mutate during a wave. The engine writes
// board/boardArchive/currentBatch/triageInput; the manager writes the resume doc and the wave logs
// at every CHECKPOINT (orchestrator.md). BASELINE asserts a clean porcelain before each wave and
// assert-diff reads any state-file change as unexpected residue, so live state is only safe under
// the ONE gitignored dir the doctor probes and init.mjs scaffolds: each of these keys must resolve
// INSIDE paths.stateDir (stateDirContainmentProblem below; pathOf enforces it at resolution time).
// `orchestrator` is deliberately absent: it names the TRACKED engine manual
// (cc-autopilot/orchestrator.md), read-only during a sprint, so it lives outside the state dir.
/** @type {readonly string[]} */
export const LIVE_STATE_PATH_KEYS = [
  'board',
  'boardArchive',
  'currentBatch',
  'triageInput',
  'resume',
  'wavesDir',
];

// The live-state containment rule, in ONE spelling shared between the validateConfig walk below
// (the doctor's enumerate-every-problem report) and config.mjs pathOf (the resolution-time
// enforcer), the same two-consumer contract as repoPathProblem above. Returns the problem message
// (no dialect prefix) or null. Silent (null) whenever either side is missing, non-string, or
// fails repoPathProblem: those defects are already named under their own key (the validateConfig
// paths walk / the doctor's REQUIRED loop / pathOf's own throw), so this rule never reports the
// same key twice under two wordings. Containment is STRICT (a live-state path equal to the state
// dir is refused too: a file cannot be the dir, and a wavesDir aliasing stateDir would spray wave
// logs across the board's own dir listing-for-listing). The segment walk (repoRelSegments: no-op
// '', '.' segments dropped so './notes//sprint/board.json' and 'notes/sprint/board.json' read
// equal; '..' never reaches the compare because escapesRepo, via repoPathProblem above, already
// rejects it) and the strict compare (strictlyUnderSegments) are contention.mjs's, shared with
// check-wired.mjs's pathspec keying: one owner, so the two sites cannot drift.
/** @param {string} key @param {unknown} value @param {unknown} stateDirValue @returns {string|null} */
export const stateDirContainmentProblem = (key, value, stateDirValue) => {
  if (typeof value !== 'string' || typeof stateDirValue !== 'string') return null;
  if (repoPathProblem(`paths.${key}`, value, { dedicatedSubdir: true }) !== null) return null;
  if (repoPathProblem('paths.stateDir', stateDirValue, { dedicatedSubdir: true }) !== null)
    return null;
  if (strictlyUnderSegments(repoRelSegments(value), repoRelSegments(stateDirValue))) return null;
  return (
    `config.paths.${key} (${JSON.stringify(value)}) must resolve inside config.paths.stateDir ` +
    `(${JSON.stringify(stateDirValue)}): it changes during every wave, and only the gitignored ` +
    `state dir keeps that churn out of the loop's BASELINE/CHECKPOINT porcelain asserts (outside ` +
    `it, the loop wedges on residue every wave). Move it under the state dir.`
  );
};

// Declarative field types keep config validation complete as the schema evolves. Mode-specific
// required-field rules remain in check-config.mjs, where warnings and failures are reported.
/**
 * @typedef {object} ConfigField
 * @property {string} path
 * @property {'string'|'command'|'array'|'object'|'number'} kind
 * @property {'string'} [of]
 */
/** @type {ConfigField[]} */
export const CONFIG_FIELDS = [
  { path: 'sprint', kind: 'string' },
  { path: 'branch', kind: 'string' },
  { path: 'pushBranch', kind: 'string' },
  { path: 'protectedBranch', kind: 'string' },
  { path: 'bar', kind: 'string' },
  { path: 'doctrine', kind: 'string' },
  { path: 'verbs', kind: 'string' },
  { path: 'codeRules', kind: 'string' },
  { path: 'exercise', kind: 'command' },
  { path: 'sourceDir', kind: 'string' },
  { path: 'mode', kind: 'string' },
  { path: 'client', kind: 'string' },
  { path: 'staleLockMinutes', kind: 'number' },
  { path: 'spotAuditEveryNWaves', kind: 'number' },
  { path: 'gateTimeoutMinutes', kind: 'number' },
  { path: 'gates', kind: 'object', of: 'string' }, // a {name: command} map; every command must be a string
  { path: 'verifyGates', kind: 'object', of: 'string' },
  { path: 'guardrails', kind: 'array', of: 'string' },
  { path: 'idPrefixBySurface', kind: 'object', of: 'string' }, // VALUES are id prefixes: each must be a string
  // Container parents get their own row (like verifyRouting and paths below): readPath returns
  // undefined the moment a parent segment is not an object, and validateFieldType reads undefined
  // as absent, so without these rows a scalar `"app": "http://..."` slips the type walk and the
  // doctor misdiagnoses the string as a missing app.url. One row per container closes that.
  { path: 'panel', kind: 'object' },
  { path: 'panel.audit', kind: 'array', of: 'string' },
  { path: 'panel.generate', kind: 'array', of: 'string' },
  { path: 'panel.verifySpine', kind: 'string' },
  { path: 'verifyRouting', kind: 'object' },
  { path: 'verifyRouting.byFile', kind: 'array' }, // array of {match,seat} rules; rule shape checked at the router
  { path: 'verifyRouting.byTitle', kind: 'array' },
  { path: 'verifyRouting.panelArbiter', kind: 'string' },
  { path: 'verifyRouting.spineUnlessTestOnly', kind: 'string' },
  { path: 'paths', kind: 'object', of: 'string' },
  { path: 'app', kind: 'object' },
  { path: 'app.url', kind: 'string' },
  { path: 'app.start', kind: 'command' },
  { path: 'app.sourceDir', kind: 'string' },
  { path: 'app.surfaces', kind: 'array', of: 'string' },
  { path: 'app.viewports', kind: 'array' }, // element shape (width/label object) is validated by the consumer; array-ness here
  { path: 'code', kind: 'object' },
  { path: 'code.surfaces', kind: 'array', of: 'string' },
];

// Read a one-level-nested dot path off config, returning undefined if any segment is absent.
/** @param {Config} config @param {string} path @returns {unknown} */
const readPath = (config, path) => {
  const segs = path.split('.');
  /** @type {unknown} */
  let v = config;
  for (const s of segs) {
    if (!isPlainObject(v)) return undefined;
    v = v[s];
  }
  return v;
};

// Validate ONE field against its CONFIG_FIELDS row. Returns a message string on a present-but-wrong
// -type value, or null when the field is absent (null/undefined) or correctly typed. Absence is
// always allowed here (per-mode REQUIRED-ness is validateConfig()'s job); this is purely the
// "if present, is the type right" gate every field shares.
/** @param {Config} config @param {ConfigField} field @returns {string|null} */
const validateFieldType = (config, field) => {
  const { path, kind, of } = field;
  const v = readPath(config, path);
  const label = path;
  if (v == null) return null; // absence is fine; required-ness is per-mode (validateConfig)
  if (kind === 'string' || kind === 'command') {
    if (typeof v !== 'string')
      return `config.${label} must be a string${kind === 'command' ? ' shell command' : ''} (got ${JSON.stringify(v)}).`;
    return null;
  }
  if (kind === 'number') {
    if (typeof v !== 'number' || !Number.isFinite(v))
      return `config.${label} must be a finite number (got ${JSON.stringify(v)}).`;
    return null;
  }
  if (kind === 'array') {
    if (!Array.isArray(v)) return `config.${label} must be an array (got ${JSON.stringify(v)}).`;
    if (of === 'string') {
      const badIdx = v.findIndex((el) => typeof el !== 'string');
      if (badIdx !== -1)
        return `config.${label}[${badIdx}] must be a string (got ${JSON.stringify(v[badIdx])}).`;
    }
    return null;
  }
  if (kind === 'object') {
    if (!isPlainObject(v)) return `config.${label} must be an object (got ${JSON.stringify(v)}).`;
    if (of === 'string') {
      for (const [k, val] of Object.entries(v))
        if (typeof val !== 'string')
          return `config.${label}.${k} must be a string (got ${JSON.stringify(val)}).`;
    }
    return null;
  }
  return null;
};

// THE single config type-validator. Walks CONFIG_FIELDS and returns every present-but-wrong-type
// message as { fieldProblems: string[] }. The doctor (check-config.mjs) folds these into its
// problems[] report so a typo'd type is named at preflight for EVERY field at once, symmetrically:
// no field can be skipped because they all come from one table. Mode-dependent REQUIRED checks
// (e.g. app.url required in visual mode) stay in the doctor where the resolved mode and warn/fail
// semantics live; this owns only the universal "present ⇒ right type" gate. Pure: takes the config
// object, no I/O, so it is unit-testable without a configured repo.
/** @param {Config} config @returns {{ fieldProblems: string[] }} */
export const validateConfig = (config) => {
  /** @type {string[]} */
  const fieldProblems = [];
  for (const field of CONFIG_FIELDS) {
    const msg = validateFieldType(config, field);
    if (msg) fieldProblems.push(msg);
  }
  /** @param {string} label @param {unknown} value @param {{ dedicatedSubdir?: boolean }} [opts] */
  const pathProblem = (label, value, opts) => {
    const msg = repoPathProblem(label, value, opts);
    if (msg) fieldProblems.push(msg);
  };
  pathProblem('sourceDir', config.sourceDir);
  pathProblem('app.sourceDir', config.app?.sourceDir);
  if (isPlainObject(config.paths)) {
    for (const [key, value] of Object.entries(config.paths))
      pathProblem(`paths.${key}`, value, { dedicatedSubdir: true });
    // Live-state containment: each mutating paths.* key must sit inside stateDir (the rule's own
    // comment above explains why). Runs off the same walk so the doctor names a split layout at
    // preflight instead of the loop wedging on BASELINE residue at wave 1.
    for (const key of LIVE_STATE_PATH_KEYS) {
      const msg = stateDirContainmentProblem(key, config.paths[key], config.paths['stateDir']);
      if (msg) fieldProblems.push(msg);
    }
  }

  // `Config.app.viewports` is typed `Viewport[]` (types.d.ts), so TypeScript already gives us plain
  // dot access here; this loop is validating a hand-edited JSON config AGAINST that declared shape
  // (a real .json file can violate its own type), not narrowing an untrusted blob, so no
  // isPlainObject/bracket-access dance is needed: read viewport.width/viewport.label directly.
  if (Array.isArray(config.app?.viewports))
    config.app.viewports.forEach((viewport, index) => {
      // The inline triple, NOT isPlainObject: its `v is Record<string, unknown>` predicate would
      // re-type the element and force the bracket-access dance the note above rules out.
      if (typeof viewport !== 'object' || viewport === null || Array.isArray(viewport)) {
        fieldProblems.push(`config.app.viewports[${index}] must be an object.`);
        return;
      }
      if (
        viewport.width !== undefined &&
        (typeof viewport.width !== 'number' ||
          !Number.isFinite(viewport.width) ||
          viewport.width <= 0)
      )
        // Reject 0 as well as negatives: a 0px viewport renders nothing, and gen-panel bakes it as
        // the literal label '0px' (Number.isFinite(0) is true), so the panel would be told to
        // observe the app at a zero-width viewport. A viewport width must be a real positive size.
        fieldProblems.push(
          `config.app.viewports[${index}].width must be a positive finite number.`,
        );
      if (viewport.label !== undefined && typeof viewport.label !== 'string')
        fieldProblems.push(`config.app.viewports[${index}].label must be a string.`);
    });

  // verifyRouting.byFile/byTitle elements: each rule must be a
  // plain object carrying a string seat and a string[] match, or verify-judges routes on garbage.
  for (const listName of /** @type {const} */ (['byFile', 'byTitle'])) {
    const rules = config.verifyRouting?.[listName];
    if (!Array.isArray(rules)) continue;
    rules.forEach((rule, index) => {
      const label = `config.verifyRouting.${listName}[${index}]`;
      // Same inline triple as the viewports loop above: rules are typed in Config, so dot access
      // must survive; isPlainObject's predicate would force bracket access on rule.seat/rule.match.
      if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) {
        fieldProblems.push(`${label} must be an object.`);
        return;
      }
      if (typeof rule.seat !== 'string') fieldProblems.push(`${label}.seat must be a string.`);
      if (!Array.isArray(rule.match)) {
        fieldProblems.push(`${label}.match must be an array of strings.`);
        return;
      }
      const badIdx = rule.match.findIndex((m) => typeof m !== 'string');
      if (badIdx !== -1) fieldProblems.push(`${label}.match[${badIdx}] must be a string.`);
    });
  }
  return { fieldProblems };
};

// ── Starter-default bar/doctrine detection ──────────────────────────────────────────────
// bar and doctrine ship a REAL, generic default in the example config (init seeds it), so a fresh
// scaffold runs out of the box: the panel measures against a usable standard, not against a
// description of what a bar is. This mirrors the judge roster: a working starting point you
// reshape, not a blank you must fill before anything runs. But the product's whole thesis is that
// the panel is YOUR definition of quality, so a config still carrying the untouched default should
// be NUDGED (never blocked) to author its own. These are the exact default strings the examples
// ship (byte-identical across visual and code: one shared standard), matched in full so a config
// that merely STARTS with the default but was extended still counts as authored. A parity test in
// the self-test asserts both shipped examples carry these verbatim, so an example edit that retunes
// the default fails CI here instead of silently disabling the nudge.
export const STARTER_DEFAULTS = Object.freeze({
  bar: 'Correct, clear, and fast; no regressions; consistent with the rest of the project.',
  doctrine:
    'Preserve existing behavior, interfaces, and architecture unless a card explicitly changes them; never break what already works.',
});

// Detect bar/doctrine still holding the untouched starter default. Pure: takes the config object,
// no I/O; the doctor folds each message into its WARNINGS (advisory, exit 0: the config runs as
// shipped). Match is exact (trimmed): a user who kept the default sentence but appended their own
// text has authored a real bar and is not nudged. An EMPTY bar is a separate, already-existing
// doctor warning ("judges have no quality standard"), so it is not re-reported here.
/** @param {Config} config @returns {string[]} */
export const starterDefaultWarnings = (config) => {
  /** @type {string[]} */
  const warnings = [];
  for (const [field, def] of Object.entries(STARTER_DEFAULTS)) {
    const value = /** @type {Record<string, unknown>} */ (config)[field];
    if (typeof value === 'string' && value.trim() === def)
      warnings.push(
        `config.${field} is still the starter default: it runs as-is, but author your ` +
          `project's own ${field} for a project-specific standard (see cc-autopilot/config.schema.md). ` +
          `The panel is only as sharp as the ${field} you give it.`,
      );
  }
  return warnings;
};
