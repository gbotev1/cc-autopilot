#!/usr/bin/env node
// @ts-check
// check-config.mjs: the cc-autopilot doctor. Validates a consumer's
// cc-autopilot.config.json against itself and the repo before wave 1, so a bad config
// surfaces as a clean error here instead of as an Opus wave failing mid-run. The skill
// runs this at "Before you start".
//
//   node cc-autopilot/scripts/check-config.mjs
//   exit 0 = ready; exit 1 = one or more blocking problems (printed).
//
// Checks: required keys present; panel seats resolve to known agent types; every
// verifyRouting seat is in the panel; idPrefixBySurface keys are real surfaces; each
// paths.* parent dir exists; every live-state path sits inside the state dir, the state dir
// is effectively gitignored with no files tracked beneath it (and the ignore comes from the
// project's own rules, not a machine-global excludes file); sourceDir is set if it'll be
// needed; the board file is valid if present.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { ENGINE_ROOT, ENGINE_VERSION_FILE, handleHelpVersion } from './engine.mjs';
import { resolveOrExit } from './cli.mjs';
import { validateConfig, starterDefaultWarnings } from './config-validation.mjs';
import { errorMessage, isPlainObject } from './errors.mjs';
import {
  resolveVerdictGates,
  resolveVerifySpine,
  commandRunsCorrectnessGate,
  DEFAULT_CLIENT,
  firstRouteSegment,
} from './config-core.mjs';
import {
  loadConfigEnv,
  pathOf,
  modeOrThrow,
  resolveModeWithReason,
  clientOrThrow,
  REQUIRED_PATH_KEYS,
} from './config.mjs';
import { readJSON } from './fs-io.mjs';
import { declaredDirProblem, makeIgnoreProbes, runGit } from './git-io.mjs';
import { assertCardsArray } from './board-io.mjs';
import { seatProblems } from './roster.mjs';

// ── --help / --version: answered before loadEnv() resolves the consumer env (the one step that
// needs a configured repo; every import above is side-effect-free), so the flags stay usable
// anywhere. The version comes from the engine's own package.json.
handleHelpVersion(
  process.argv.slice(2),
  'Usage: node cc-autopilot/scripts/check-config.mjs\n\n' +
    'The doctor: validates cc-autopilot.config.json against the repo before wave 1.\n' +
    'Exit 0 = ready; exit 1 = one or more blocking problems (printed).\n\n' +
    'Options:\n  --help, -h       print this help and exit\n  --version, -v    print the cc-autopilot version and exit',
);

// loadConfigEnv resolves ONLY the repo root + parsed config + sourceDir, never the paths.* keys:
// loadEnv()'s eager path resolution throws on the FIRST malformed key, which would preempt the
// enumerate-every-problem report below (the validateConfig walk names every bad paths.* value,
// and the REQUIRED_PATH_KEYS loop below names every absent one, all in one pass). A missing or
// unparseable config FILE is still a hard stop with the clean dialect line (resolveOrExit,
// cli.mjs: the owner of the config-load-then-exit idiom): nothing to doctor.
const { REPO, CONFIG, sourceDir } = resolveOrExit(loadConfigEnv, 1);

/** @type {string[]} */
const problems = [];
/** @type {string[]} */
const warnings = [];
/** @param {string} m */
const fail = (m) => problems.push(m);
/** @param {string} m */
const warn = (m) => warnings.push(m);

// ── Field TYPE validation: one table, one pass, no asymmetry ────────────────────────────
// Every "if this field is present it must be a string/array/object" check lives in
// config-validation.mjs's CONFIG_FIELDS table and is applied by validateConfig() in ONE walk, so a
// new field cannot be added with a guard for its sibling but not itself. The doctor folds the
// resulting messages into its blocking problems[]. The MODE-dependent REQUIRED checks (e.g.
// app.url required in visual mode) stay below, where the resolved mode and warn-vs-fail semantics
// live; this only covers the universal present-but-wrong-type gate. Every spread/`.map`/
// `Object.entries` site downstream runs AFTER these fails are recorded, so a present non-array
// surfaces/viewports/panel array is reported here instead of crashing the doctor mid-report; each
// spread site below also coerces defensively (asArray) so a non-array can never throw a raw
// TypeError before the report prints.
for (const m of validateConfig(CONFIG).fieldProblems) fail(m);

// paths.* REQUIRED-ness: loadEnv() resolves these keys eagerly for every engine script, so the
// doctor requires the same list by name (REQUIRED_PATH_KEYS is that shared contract). Only
// ABSENCE is reported here: a present-but-invalid value (wrong type, escapes the repo, names the
// repo root) is already named by the validateConfig walk above, so no key is reported twice
// under two wordings.
for (const key of REQUIRED_PATH_KEYS) {
  if (CONFIG.paths?.[key] == null)
    fail(`config.paths.${key} is required (copy the paths block from the example config).`);
}

// ── resolved mode + one-line reason (printed near the top) ────────────────────────────
// The mode drives which app.* requirements apply. modeOrThrow() is the memoized strict
// accessor: on an unresolvable auto config (no app.url, no Node front-end signal) it throws
// a typed MODE_UNRESOLVED error. We catch it here and surface it as the first blocking fail
// with its one-line fix, rather than letting every script crash later. MODE is null when
// unresolved, so the per-mode checks below simply do not run (the mode fail already blocks
// the doctor).
/** @type {VerifyMode|null} */
let MODE = null;
try {
  MODE = modeOrThrow();
} catch (e) {
  fail(errorMessage(e));
}
// One-line reason for owner visibility, sourced from the SAME resolver modeOrThrow() uses so the
// two can't drift. The catch is a defensive fallback; MODE resolving above means it won't fire.
function modeReason() {
  if (MODE === null) return 'unresolved (set config.mode explicitly)';
  try {
    return resolveModeWithReason(CONFIG, REPO).reason;
  } catch (e) {
    return errorMessage(e);
  }
}
console.log(`mode: ${modeReason()}`);

// ── resolved client (the agent runtime) ───────────────────────────────────────────────
// clientOrThrow() is the strict accessor: it throws only on an explicitly-unsupported
// config.client (absence resolves to the default), surfaced here as a blocking fail with its
// one-line fix. On its own line so the `mode:` regexes can never match it.
let CLIENT = null;
try {
  CLIENT = clientOrThrow();
} catch (e) {
  fail(errorMessage(e));
}
console.log(`client: ${CLIENT ?? `unresolved (set config.client to "${DEFAULT_CLIENT}")`}`);

// The vendored engine version (cc-autopilot/VERSION, written by init); absent in a source checkout.
const versionFile = join(ENGINE_ROOT, ENGINE_VERSION_FILE);
if (existsSync(versionFile)) console.log(`engine: ${readFileSync(versionFile, 'utf8').trim()}`);

// ── required top-level keys ───────────────────────────────────────────────────────────
for (const k of ['sprint', 'branch']) {
  if (!CONFIG[k]) fail(`config.${k} is required.`);
}

// ── push safety: the manager auto-pushes only pushBranch, never protectedBranch ────────
// The rule is inert without a distinct pushBranch, so a missing or self-defeating value is
// surfaced here (advisory: a sprint can still run with wave commits kept local).
const pushBranch = CONFIG.pushBranch;
const protectedBranch = CONFIG.protectedBranch;
if (typeof pushBranch !== 'string' || pushBranch === '')
  warn(
    'config.pushBranch is unset: the manager never auto-pushes, so each wave commit stays local until pushed by hand.',
  );
else if (pushBranch === protectedBranch)
  warn(
    `config.pushBranch equals config.protectedBranch (${JSON.stringify(pushBranch)}): the push-safety rule would auto-push the protected branch. Point pushBranch at a working branch.`,
  );
// (The mode-independent TYPE checks for gates/verifyGates [object map of {name: string command}],
// exercise [string command], and every other field are applied by the validateConfig() walk
// above: one table, all fields, symmetric. Only the per-mode REQUIRED / non-empty checks stay
// below, where the resolved mode and the warn-vs-fail choice live.)

if (MODE === 'visual') {
  // visual: the running app is the verify spine, so app.url/surfaces/viewports are required.
  if (!CONFIG.app?.url) fail('config.app.url is required (the running-app verify spine).');
  if (!CONFIG.app?.surfaces?.length) fail('config.app.surfaces must list at least one route.');
  if (!Array.isArray(CONFIG.app?.viewports) || CONFIG.app.viewports.length === 0)
    warn('config.app.viewports is empty: judges default to desktop only.');
  // (app.start's string-command type is validated by validateConfig above; its presence is optional.)
} else if (MODE === 'code') {
  // code: there is no running app. The panel sweeps code.surfaces, and the per-component
  // verdict source is the gate suite, so require both: some surfaces to audit and some
  // pass/fail oracle (gates or verifyGates). Warn if there is no way to exercise the CLI/lib.
  if (!CONFIG.code?.surfaces?.length)
    fail('config.code.surfaces must list at least one surface (e.g. "cli", "lib:parser") in code mode.');
  // Code mode requires an authored verdict source. Falling through to generic npm defaults can make
  // an unrelated project look configured until the first worker fails on a nonexistent script.
  // (The Goodhart warnings below intentionally inspect the raw authored CONFIG.gates/verifyGates
  // maps, so they keep using those directly.)
  const authoredVerdictSource = CONFIG.verifyGates ?? CONFIG.gates;
  // Coerce the resolved value to a plain object before the `in`/Object.values reads below: a
  // primitive gates/verifyGates ("gates": "npm test") is already a blocking fail from the
  // validateConfig walk above, but `'test' in <string>` throws a raw TypeError that would kill
  // the doctor BEFORE that recorded problem prints (asArray's object twin, same
  // belt-and-suspenders the spread sites use).
  const resolvedVerdictSource = resolveVerdictGates(CONFIG);
  const verdictSource = isPlainObject(resolvedVerdictSource) ? resolvedVerdictSource : {};
  if (!authoredVerdictSource || !Object.keys(authoredVerdictSource).length)
    fail('config.gates or config.verifyGates must be non-empty in code mode (the per-component verify verdict source).');
  // (gate/verifyGates/exercise string-type checks run mode-independently above.)
  // Goodhart guard: the verdict source falls back to config.gates when verifyGates is unset, and a
  // byte-identical verifyGates is the same footgun spelled out longhand; one warn covers both
  // (advisory only), naming which spelling fired.
  const verifyEqualsGates =
    JSON.stringify(CONFIG.verifyGates ?? {}) === JSON.stringify(CONFIG.gates ?? {});
  if (!CONFIG.verifyGates || verifyEqualsGates)
    warn(
      `config.verifyGates is ${CONFIG.verifyGates ? 'byte-equal to config.gates' : 'unset (verify falls back to config.gates)'}: the verify verdict just re-runs the gate the worker already passed (the weakest signal). Set a distinct, independent verifyGates (e.g. add "typecheck" or an integration "test").`,
    );
  // Gate KEYS are free-form (config.schema.md: an OPEN set of named commands), so a suite whose
  // test gate is keyed 'spec'/'unit'/'e2e' is a correctness proof even though it is not literally
  // keyed 'test'/'typecheck'. Check the gate COMMANDS too via commandRunsCorrectnessGate (the
  // config-core.mjs owner of the runner-token rule, beside the rest of the gate/verify vocabulary):
  // a canonical key OR any command that invokes a known test/typecheck runner counts, so a
  // correctly-configured project is not warned just for naming its gate something other than 'test'.
  // Advisory only either way.
  const hasCorrectnessGate =
    'test' in verdictSource ||
    'typecheck' in verdictSource ||
    Object.values(verdictSource).some(commandRunsCorrectnessGate);
  if (Object.keys(verdictSource).length && !hasCorrectnessGate)
    warn(
      'the verify verdict suite (config.verifyGates, else config.gates) has no gate that runs tests or a typecheck (no "test"/"typecheck" key and no command invoking a known test/typecheck runner): a build-only gate is not a correctness proof. Add one so the verdict reflects behavior, not just compilation.',
    );
  if (!CONFIG.exercise)
    warn('config.exercise is empty: audit/generate judges have no command to exercise the CLI/lib (e.g. "node dist/cli.js --help").');
}
if (!CONFIG.bar) warn('config.bar is empty: judges have no quality standard to measure against.');

// ── Still-default bar/doctrine nudge ────────────────────────────────────────────────────
// bar/doctrine ship a real, generic STARTER default (like the judge roster), so a fresh scaffold
// runs out of the box. But the panel is meant to be YOUR definition of quality, so a config still
// carrying the untouched default is nudged to author its own. Advisory only: the config is ready to
// run as shipped, so this never blocks (exit stays 0). starterDefaultWarnings matches the exact
// default string, so a user who kept it but extended it is treated as authored and not nudged.
for (const m of starterDefaultWarnings(CONFIG)) warn(m);

// ── known agent types ──────────────────────────────────────────────────────────────────
// A panel seat naming a non-existent agent is a common consumer footgun (the README tells you
// to verify this by hand; the doctor does it). The whole check, the additive agent-dir readdir
// (clients.mjs agentResolution), the roster-derived non-seatable meta set (roster.mjs readRoster
// over the engineRosterDirs preference), and every message spelling, is owned by roster.mjs
// seatProblems, shared with gen-panel.mjs's bake-time twin so a skipped doctor still refuses a
// phantom or meta seat at generation instead of an Opus wave failing mid-run on it.
// ENGINE_ROOT is resolved from this script's location, not from REPO: once the plugin is
// installed, REPO is the consumer root and holds no agents/ dir. This section runs even when
// CLIENT is null (an explicitly-unsupported client already failed above), so the seat check
// still reports best-effort rather than crashing on top of the client fail.

// panel.audit/generate array-ness and per-element string-ness are validated by validateConfig above
// (CONFIG_FIELDS rows with of:'string'). `asArray` is the defensive coercion so a present non-array
// (already failed loud above) still can't throw a raw TypeError at the spread site before the report
// prints: the same belt-and-suspenders the surface/routing spreads below use.
/** @template T @param {T[] | undefined} x @returns {T[]} */
const asArray = (x) => (Array.isArray(x) ? x : []);
const panelSeats = new Set([...asArray(CONFIG.panel?.audit), ...asArray(CONFIG.panel?.generate)]);
const panelCheck = seatProblems({
  engineRoot: ENGINE_ROOT,
  repo: REPO,
  seats: panelSeats,
  seatNoun: 'panel seat',
  where: 'config.panel.audit/generate',
});
// No agent dirs at all degrades the existence check to this warn (resolution is unknowable
// here, not proven wrong); the non-seatable check still fails independently of it.
if (panelCheck.noAgentDirsWarning !== null) warn(panelCheck.noAgentDirsWarning);
for (const m of panelCheck.problems) fail(m);
if (panelSeats.size === 0)
  fail('config.panel.audit/generate are both empty: no judges to convene.');

// ── verifyRouting seats must be in the panel (else a routed verify can't run) ──────────
const R = CONFIG.verifyRouting ?? {};
const routeSeats = new Set();
// Resolve the spine through the config-core.mjs owner verify-judges routes with, so the doctor
// membership-checks the seat that actually runs, including the implicit DEFAULT_SPINE.
// Only in the modes where verify-judges actually routes to it, though: code mode always emits
// the gates verdict-plan and never reaches its `seats.add(SPINE)`, so the spine is a real verify
// seat in visual mode only. DEFAULT_SPINE ships as a bundled agent, so a visual config that
// omits it from the panel gets a WARN (not a fail), the desired behavior.
const SPINE = resolveVerifySpine(CONFIG);
if (MODE !== 'code') routeSeats.add(SPINE);
if (R.panelArbiter) routeSeats.add(R.panelArbiter);
// byFile/byTitle array-ness is validated by validateConfig above; asArray() is the defensive spread
// coercion so a present non-array (already failed) can't throw before the report prints.
for (const rule of [...asArray(R.byFile), ...asArray(R.byTitle)])
  if (rule?.seat) routeSeats.add(rule.seat);
// Same shared owner (roster.mjs seatProblems) on the verify side, with the verifyRouting
// noun/where: config.schema.md forbids synthesizer in any verifyRouting array
// (spineUnlessTestOnly/panelArbiter/byFile/byTitle), and it resolves on disk so existence alone
// would not catch it. The seats here are raw config seat names, so this matches the rule's
// config-level identity. The no-agent-dirs degradation was already warned once above.
const routeCheck = seatProblems({
  engineRoot: ENGINE_ROOT,
  repo: REPO,
  seats: routeSeats,
  seatNoun: 'verifyRouting seat',
  where: 'config.verifyRouting',
});
for (const m of routeCheck.problems) fail(m);
for (const s of routeSeats) {
  // A seat that just failed resolution gets no membership warn on top (the original else-if).
  if (!routeCheck.unresolvable.has(s) && !panelSeats.has(s))
    warn(
      `verifyRouting seat "${s}" is not in config.panel: it can verify but never audits/generates.`,
    );
}

// ── idPrefixBySurface keys should be real surfaces (a typo'd route just never matches) ─
// Surfaces live at app.surfaces in visual mode and code.surfaces in code mode; union both so
// the shipped code preset (code.surfaces only) does not false-warn against an empty app.surfaces.
// Spread via asArray(), NOT a bare `... ?? []`: a present non-array surfaces (an object/number, or a
// string that would spread per-character) is already FAILED by validateConfig above, but the bare
// spread `[...(CONFIG.app?.surfaces ?? [])]` would still throw "is not iterable" on a non-iterable
// object, crashing the doctor with a raw stack BEFORE its report prints. asArray() coerces a
// non-array to [] so the doctor always reaches its report. (Surface ELEMENT string-ness is validated
// by validateConfig's app.surfaces/code.surfaces of:'string' rows; no separate element walk needed.)
const surfaces = new Set([...asArray(CONFIG.app?.surfaces), ...asArray(CONFIG.code?.surfaces)]);
// In visual mode triage.mjs keys the prefix off the FIRST route segment of a surface, so a
// key '/dashboard' legitimately matches a surface '/dashboard/settings' at run time. config-core.mjs's
// firstRouteSegment (primary, pre-comma surface, re-rooted), the SAME owner triage uses, is
// imported here so the doctor accepts those keys instead of flagging a working config as a typo,
// and the two can't drift. Code surfaces are opaque tokens (no path segments), so the
// route-segment tolerance applies in visual/non-code mode only.
// Defensive map: any non-string element already failed loud above (validateConfig's surface element
// check), but skip non-strings here too so this top-level statement outside every try/catch can never throw
// before the problems[] report prints, even if firstRouteSegment/primarySurface ever stop
// coercing non-strings. A dropped non-string just means no segment-prefix tolerance for it, which
// is moot since its presence is already a blocking fail.
const surfaceFirstSegments =
  MODE === 'code'
    ? new Set()
    : new Set([...surfaces].filter((s) => typeof s === 'string').map(firstRouteSegment));
// Name the key the consumer actually has for the resolved mode: code.surfaces in code mode,
// app.surfaces in visual.
const surfacesKey = MODE === 'code' ? 'config.code.surfaces' : 'config.app.surfaces';
for (const route of Object.keys(CONFIG.idPrefixBySurface ?? {})) {
  if (!surfaces.has(route) && !surfaceFirstSegments.has(route))
    warn(
      `idPrefixBySurface key "${route}" is not in ${surfacesKey}: cards on it fall back to a kind-derived prefix.`,
    );
}

// Resolve one paths.* key defensively for the checks below: null when the key is absent (its
// REQUIRED-ness already failed above) or when pathOf rejects the value (pathOf shares its rules,
// non-empty string, escapesRepo containment, not the repo root, with the validateConfig walk
// above, which already named that problem; do not crash or double-report). One helper for every
// resolved-path consumer (the parent-dir loop, the gitignore probe, the board shape check) so
// the swallow rule cannot drift per key.
/** @param {string} key @returns {string|null} */
const resolvedPath = (key) => {
  try {
    return CONFIG.paths?.[key] ? pathOf(key) : null;
  } catch {
    return null;
  }
};

// ── each paths.* parent dir must exist (the script writes there) ───────────────────────
for (const key of Object.keys(CONFIG.paths ?? {})) {
  const abs = resolvedPath(key);
  if (abs === null) continue;
  const parent = dirname(abs);
  if (!existsSync(parent))
    fail(
      `config.paths.${key} → ${abs}: parent dir ${parent} does not exist (create it before the first wave).`,
    );
}

// ── the state dir must be gitignored (by the project), with nothing tracked beneath ─────
// Load-bearing for the whole loop (init.mjs owns the scaffold-time entry and documents why):
// BASELINE asserts a clean porcelain before every wave and assert-diff reads any state-file
// change as UNEXPECTED residue, so a non-ignored stateDir fails wave 1 at BASELINE, and once
// committed it wedges every CHECKPOINT forever with a "restore vs BASE" remediation that would
// destroy the wave's own board updates. The hand-copy onboarding path (the missing-config
// error's own remediation says to copy the example config) bypasses init's .gitignore scaffold
// entirely, so the doctor is the preflight that must name it. ONE probe covers ALL live state:
// the validateConfig walk above constrains every mutating paths.* key (LIVE_STATE_PATH_KEYS:
// board, boardArchive, currentBatch, triageInput, resume, wavesDir) to resolve inside stateDir,
// so an ignored stateDir proves the whole live set is ignored with it; no per-key probes are
// needed and a split layout never reaches this check un-named. The probes ask about a CHILD path
// under the state dir, never the dir itself: git only matches a dir-only rule (the
// trailing-slash `notes/sprint/` form init scaffolds) against a directory that EXISTS, so
// probing the dir false-fails on a fresh clone where the ignored dir was never materialized,
// while a contained child path matches the rule lexically either way (nothing is created).
// The probes come from git-io.mjs's makeIgnoreProbes, the ONE owner init.mjs's scaffold block
// consumes too (formerly two deliberately-separate implementations; a git-ignore subtlety fix
// now lands in both consumers at once). Three verdicts:
//   1. effectiveIgnores ("will git actually ignore it HERE?", machine excludes included) says
//      NOT ignored: blocking fail, nothing keeps the state churn out of this clone's porcelain.
//      A null verdict (no git binary, an odd repo state) degrades to a warn since the status is
//      then unknowable here, not proven wrong.
//   2. git already TRACKS files beneath the state dir: blocking fail even when every ignore
//      rule looks right, because ignore rules never apply to a path in the index, so the
//      tracked state files mutate every wave no rule can save. Detected via ls-files, never the
//      init-style probe divergence: the child probe path itself is never tracked, so its
//      verdicts stay green over a tracked board (and probing the dir would false-fail the
//      fresh-clone shape above).
//   3. effectively ignored, but rulesIgnore (the project-rules-only question) says the repo's
//      OWN rules do not cover it: advisory warn, the ignore is this machine's global excludes,
//      so this clone runs while every teammate/CI clone wedges at BASELINE.
const stateDirAbs = resolvedPath('stateDir');
// Only probe inside a git repo: the loop's BASELINE/CHECKPOINT invariants are git-native, so
// outside one the ignore status is meaningless (and the engine will demand a repo long before
// the state dir matters).
if (stateDirAbs !== null && existsSync(join(REPO, '.git'))) {
  // Fold the platform separator back to `/`: the remediation quotes a .gitignore rule, where
  // backslash is an ESCAPE character, so the raw Windows form (`notes\sprint/`) would tell the
  // operator to add a rule git can never match. The config value is slash-form anyway.
  const stateDirRel = relative(REPO, stateDirAbs).split(sep).join('/');
  const probes = makeIgnoreProbes(REPO);
  const probeChild = `${stateDirRel}/.cc-autopilot-probe`;
  const effective = probes.effectiveIgnores(probeChild);
  if (effective === false)
    fail(
      `config.paths.stateDir (${stateDirRel}) is not gitignored: the sprint state changes every wave, so BASELINE/CHECKPOINT would read it as residue and wedge the loop. Add "${stateDirRel}/" to .gitignore (running \`npx cc-autopilot init\` scaffolds this).`,
    );
  else if (effective === null)
    warn(
      `could not check whether config.paths.stateDir (${stateDirRel}) is gitignored (git check-ignore failed); ensure it is ignored before wave 1.`,
    );
  else if (probes.rulesIgnore(probeChild) === false)
    warn(
      `config.paths.stateDir (${stateDirRel}) is ignored only by this machine's global excludes, not by the project's own ignore rules: teammate and CI clones lack that machine state, so the loop wedges at BASELINE/CHECKPOINT everywhere but here. Add "${stateDirRel}/" to the repo's .gitignore (running \`npx cc-autopilot init\` scaffolds this).`,
    );
  probes.dispose();
  // Verdict 2, independent of the rule verdicts above and of whether the working dir even
  // exists (ls-files reads the INDEX, so a tracked-then-deleted state dir still fires). An
  // absent or untracked state dir lists nothing and stays green; `git rm -r --cached` untracks
  // while keeping the working files, so the remediation never touches the consumer's live state.
  try {
    if (runGit(REPO, ['ls-files', '-z', '--', stateDirRel], `ls-files ${stateDirRel}`) !== '')
      fail(
        `config.paths.stateDir (${stateDirRel}) has files git already tracks beneath it: ignore rules never apply to tracked files, so the sprint state would mutate every wave and wedge BASELINE/CHECKPOINT with a remediation that would destroy the wave's own board updates. Untrack them, keeping the working files: \`git rm -r --cached ${stateDirRel}\`, then commit.`,
      );
  } catch {
    warn(
      `could not check whether git tracks files under config.paths.stateDir (${stateDirRel}) (git ls-files failed); ensure it is untracked before wave 1.`,
    );
  }
}

// ── sourceDir: check-wired needs it (both modes); the declared spelling must name a real ──
// directory CASE-EXACTLY. The probe is the shared owner (git-io.mjs declaredDirProblem, the same
// one check-wired's could-not-run guard consumes, and the owner of the verified git-pathspec
// case lesson): a bare existsSync is case-insensitive on macOS/Windows and directory-blind
// everywhere, so a case-typo'd or file-valued sourceDir passed this preflight and then wedged
// every wave. check-wired's pathspecs match case-exactly and grep ZERO under "Src" over a tree
// spelled "src" (a correctly wired card reads as a PROVEN dead stub and is bounce-reverted), and
// its style globs under a file draw a raw `git grep` "Not a directory" abort naming the wrong
// culprit. Both shapes are BLOCKING fails: the tree affirmatively contradicts the config (a case
// twin exists / a file sits there), unlike the plain not-found shape, which stays advisory (the
// dir may simply not exist yet, and check-wired's own guard names it at run time).
// `sourceDir` resolves top-level config first, then config.app.sourceDir, then src/.
const srcDir = resolve(REPO, sourceDir);
const srcProblem = declaredDirProblem(REPO, sourceDir);
if (srcProblem?.kind === 'case') {
  fail(
    `config.sourceDir ${JSON.stringify(sourceDir)} is spelled ${JSON.stringify(srcProblem.real)} in the tree: git pathspecs match case-exactly even on a case-insensitive filesystem, so check-wired.mjs would grep zero hits across the whole source scope and revert correctly wired cards as dead stubs. Fix the spelling in cc-autopilot.config.json.`,
  );
} else if (srcProblem?.kind === 'not-dir') {
  fail(
    `config.sourceDir ${JSON.stringify(sourceDir)} is not a directory (a symlink to one does not count: git never tracks through symlinks): check-wired.mjs greps it as a directory scope, so every WIRED check would abort with a raw \`git grep\` failure. Point sourceDir at the source directory (e.g. "src/").`,
  );
} else if (srcProblem?.kind === 'missing') {
  warn(
    `source dir ${srcDir} not found: set config.sourceDir so check-wired.mjs greps the right tree.`,
  );
} else if (srcDir === REPO) {
  // sourceDir resolving to the repo ROOT ('.', './') is legal (validateConfig only rejects an
  // empty/escaping value) but makes the WIRED check grep the ENTIRE repository as its scope: a
  // symbol that is a dead stub in the real source tree can then clear the >=2 floor purely because
  // its token also appears in tests, docs, or an unrelated module. Unlike paths.* (state dirs must
  // be a dedicated subdirectory, a hard fail), a root source tree is a legitimate layout, so warn
  // rather than block: narrow config.sourceDir to the actual source subtree if the repo has one.
  warn(
    `config.sourceDir resolves to the repo root (${JSON.stringify(sourceDir)}): check-wired.mjs will grep the WHOLE repository, so a dead stub can pass the WIRED floor on unrelated same-named tokens (tests, docs). Point sourceDir at the source subtree (e.g. "src/") if one exists.`,
  );
}

// ── board, if present, must be a valid shape ──────────────────────────────────────────
// A board path pathOf rejects is already a blocking fail from the validateConfig walk, so
// resolvedPath returns null there and the shape check is skipped instead of crashing the report.
const boardPath = resolvedPath('board');
if (boardPath !== null) {
  if (existsSync(boardPath)) {
    // Route through the shared owners (fs-io.mjs readJSON + board-io.mjs assertCardsArray) rather
    // than re-spelling the read+parse and the cards-array shape rule: the doctor catches their throws into its report
    // (fail) instead of letting them bubble, so the contract and its remediation string can't drift.
    try {
      assertCardsArray(readJSON(boardPath), boardPath);
    } catch (e) {
      fail(errorMessage(e));
    }
  } else {
    warn(
      `board ${boardPath} does not exist yet; create it as { "version": 1, "cards": [] } before the first wave.`,
    );
  }
}

// ── report ────────────────────────────────────────────────────────────────────────────
for (const w of warnings) console.log(`⚠ ${w}`);
if (problems.length) {
  console.error(`\n✗ ${problems.length} blocking problem(s):`);
  for (const p of problems) console.error(`    ${p}`);
  process.exit(1);
}
// Visual mode verifies against the running app, so the chrome-devtools MCP must be wired
// up before wave 1. The doctor has no MCP visibility, so it can only remind. Code mode
// needs no browser; no reminder is printed.
if (MODE === 'visual')
  console.log('reminder: visual mode verifies in the browser; connect the chrome-devtools MCP before wave 1.');
// Bundled judges dispatch by their plugin-namespaced registry name (cc-autopilot:<seat>), so the
// plugin must be installed in the session that runs the wave. Like the MCP line above, the doctor
// has no registry visibility (it validates seat FILES on disk), so it can only remind.
console.log(
  'reminder: panel seats dispatch as plugin agents (cc-autopilot:<seat>); install the cc-autopilot plugin before wave 1 (README, Quick start, Track A).',
);
console.log(
  `\n✓ cc-autopilot config is ready: ${panelSeats.size} panel seats, ${surfaces.size} surfaces${warnings.length ? ` (${warnings.length} warning(s) above)` : ''}.`,
);
