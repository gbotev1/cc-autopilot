// @ts-check
// config.mjs: the shared config + path resolver every cc-autopilot entry script loads.
//
// Repo-root discovery weighs two witnesses: where this engine copy LIVES, and where the user
// INVOKED from (process.cwd()). The engine's location is authoritative when it sits inside a git
// toplevel not rooted at $HOME (a vendored <consumer>/cc-autopilot/ copy, the engine's own
// checkout, a local node_modules dependency): the nearest cc-autopilot.config.json walking up
// from the engine wins, and a miss is a pointed error rather than a cwd fallback, EXCEPT when
// the engine itself lives under node_modules (a package manager placed it there and the
// enclosing checkout may be the package manager's own repo: Homebrew's prefix is a git checkout,
// so global installs must degrade to the cwd witness). Outside any git toplevel (the npx cache,
// global installs under $HOME) the invocation cwd wins, with the engine dir as a last,
// loudly-printed fallback fenced at node_modules. A config AT $HOME never resolves: $HOME is the
// one directory every non-project walk drifts into, so a config there is presumed pollution, and
// a consumer rooted at $HOME is unsupported by design. The engine copy's OWN .git is never a
// consumer boundary either: a git-cloned or submodule-vendored copy carries the engine repo's
// .git, so every walk looks straight through it to the checkout above, unless a live config sits
// beside it (the self-hosting dev checkout IS its consumer). Fallback notes go to stderr only,
// at most once per process, and only when a fallback changed the answer, keeping stdout
// machine-consumable. Everything project-specific (state paths, the board, the
// surface→id-prefix map, verify routing) is read from the resolved root, so the engine scripts
// stay generic. Each consumer supplies its own config and the same engine resolves it.
//
// Everything here is LAZY: importing this module performs no I/O and never throws, so pure
// helpers and the self-tests stay importable outside a configured repo. The consumer env
// (repo root, parsed CONFIG, resolved state paths) is computed memoized on the first
// loadEnv()/accessor call; that call is where a genuinely missing or malformed config fails
// with the pointed dialect error.

import { existsSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { normalizeRepoRel } from './contention.mjs';
import { detectModeReason } from './detect-mode.mjs';
import { resolveClientName } from './clients.mjs';
import { codedError } from './errors.mjs';
import { readJSON, assertJsonObject } from './fs-io.mjs';
import {
  LIVE_STATE_PATH_KEYS,
  repoPathProblem,
  stateDirContainmentProblem,
  validateConfig,
} from './config-validation.mjs';

const here = dirname(fileURLToPath(import.meta.url));

// The one spelling of the consumer config filename: the resolver walks and loadConfig()'s read
// below must look for the same file, so neither may re-type it.
const CONFIG_NAME = 'cc-autopilot.config.json';

// Error dialect: every thrown message in cc-autopilot is prefixed `cc-autopilot: ` so a
// failure is greppable and clearly from this engine rather than a dependency.

// The git toplevel enclosing `start`, or null when it floats outside every checkout. The home
// fence runs BEFORE the .git probe: a dotfiles repo keeps its `.git` AT $HOME, which would
// otherwise read everything under the home directory (the npx cache included) as "inside a
// checkout" rooted at $HOME; an engine there must stay floating so the invocation cwd stays the
// witness. `lookThrough` (the engine copy's own unconfigured root, computed once in
// findRepoRoot) is skipped the same way: the engine repo's own .git never anchors a consumer.
// existsSync covers a `.git` directory and the worktree/submodule `.git` FILE alike.
/** @param {string} start @param {string} home @param {string|null} lookThrough @returns {string|null} */
function enclosingGitToplevel(start, home, lookThrough) {
  let dir = start;
  for (;;) {
    if (dir === home) return null;
    if (dir !== lookThrough && existsSync(join(dir, '.git'))) return dir;
    const up = dirname(dir);
    if (up === dir) return null; // the filesystem root: nothing above anchors
    dir = up;
  }
}

// The nearest CONFIG_NAME-holding ancestor of `start`, with four rules the ranking in
// findRepoRoot() depends on:
//   - $HOME is SKIPPED, never resolved: a config there is presumed pollution (the home fence is
//     what stops a registry-installed engine, whose cache lives under $HOME, from adopting it).
//     The sighting is recorded in `sawHomeConfig` so the total-miss error can name the ignored
//     file instead of leaving the owner staring at a config that "should" have been found.
//   - The config check runs BEFORE the .git check, so a config AT the git toplevel (the normal
//     layout) still resolves; the .git hit below it caps the walk at the checkout boundary.
//   - `stopAtNodeModules` fences the walk at a node_modules dir: package-manager territory,
//     where any config in the ancestry (an npx-cache stray) belongs to no consumer. The fence is
//     FALLBACK-ONLY: the anchored walk must not use it, or the local-dependency layout
//     (<consumer>/node_modules/cc-autopilot inside the consumer's checkout) could never resolve
//     its consumer. The package root .../node_modules/cc-autopilot itself was already checked
//     one iteration before the fence dir, so the fence skips nothing that could be a consumer.
//   - `lookThrough` (the engine copy's own unconfigured root, computed once in findRepoRoot)
//     never caps the walk: a git-cloned/submodule-vendored engine carries the ENGINE repo's
//     .git, and stopping there would hide the consumer's config one level above the clone.
/** @param {string} start @param {string} home @param {boolean} stopAtNodeModules @param {string|null} lookThrough @returns {{ root: string|null, sawHomeConfig: boolean }} */
function nearestConfig(start, home, stopAtNodeModules, lookThrough) {
  let dir = start;
  for (;;) {
    if (dir === home) return { root: null, sawHomeConfig: existsSync(join(dir, CONFIG_NAME)) };
    if (stopAtNodeModules && basename(dir) === 'node_modules')
      return { root: null, sawHomeConfig: false };
    if (existsSync(join(dir, CONFIG_NAME))) return { root: dir, sawHomeConfig: false };
    if (dir !== lookThrough && existsSync(join(dir, '.git')))
      return { root: null, sawHomeConfig: false };
    const up = dirname(dir);
    if (up === dir) return { root: null, sawHomeConfig: false };
    dir = up;
  }
}

/** @returns {string} */
function findRepoRoot() {
  // The ranking (each rule defeats a concrete hijack or silent wrong-root):
  //   R1  Engine anchored inside a git toplevel: the walk from the engine wins, silently. This
  //       is the vendored layout (a plain copy, or a git clone/submodule whose own .git the
  //       walks look through, see lookThrough below), the engine's self-hosting checkout, a
  //       monorepo package, and a local node_modules dependency; cwd-first would let a foreign
  //       configured cwd steal them.
  //   R1a R1 missed and the engine is NOT under node_modules: a project vendored this copy, so
  //       its checkout is definitively the consumer (lookThrough keeps `top` from ever being
  //       the engine's own unconfigured clone), and the missing config is a pointed error.
  //       Falling through to cwd here would silently write state into whatever repo the user
  //       stands in, masking the real problem.
  //   R1b R1 missed and the engine IS under node_modules: a package manager placed it, and the
  //       enclosing checkout may be the package manager's own repo, not a consumer (Homebrew
  //       keeps its git checkout at the prefix, so a global install lands at
  //       /opt/homebrew/lib/node_modules/cc-autopilot INSIDE the /opt/homebrew checkout;
  //       hard-erroring there would break every macOS global install). Degrade to R2.
  //   R2  Floating engine (npx cache, global installs): the invocation cwd is the one witness of
  //       which consumer the user meant; a hit is silent, unless R1b brought us here (then the
  //       fallback changed the answer, so it prints).
  //   R3  Floating and cwd missed: the walk from the engine dir rescues an un-gitted vendored
  //       copy, loudly, WITH the node_modules fence so an npx-cache stray can never win.
  //   R4  Total miss: the pointed error, naming any ignored $HOME config.
  // Print rule: stderr only (stdout is manager-consumed), and only when a fallback changed the
  // answer, so the happy paths stay byte-silent; repoRoot()'s memo means a note fires at most
  // once per process. All I/O stays inside this function: the module import contract (no I/O,
  // never throws) is untouched.
  // Fences compare like with like: every directory the walks visit is realpath-spelled (node
  // symlink-resolves module paths, so `here` is canonical, and process.cwd() is getcwd(3),
  // already canonical), but homedir() echoes the raw $HOME/%USERPROFILE% spelling. Wherever the
  // home path crosses a symlink (Fedora Silverblue's /home -> var/home, NFS automounts, a
  // junction-redirected win32 profile) the raw spelling matches nothing the walks see and both
  // $HOME fences would slide off, letting a stray home config or a dotfiles .git win after all;
  // realpathSync closes that. resolve() first strips a trailing-slash HOME.
  let home = resolve(homedir());
  try {
    home = realpathSync(home);
  } catch {
    // a nonexistent/unreadable home keeps the raw spelling: it can host neither a stray config
    // nor a dotfiles .git, so an inert fence is fine
  }
  // `here` is <engine package root>/scripts, so dirname(here) is this engine copy's own root. A
  // .git THERE is the ENGINE repo's own artifact (a git-cloned or submodule-vendored copy
  // carries it), never proof of a consumer: the engine repo bans a committed live config, so an
  // engine root without one is provably not a consumer, and every walk must look straight
  // THROUGH it (the clone-vendored layout keeps its consumer config one level above the clone).
  // The one exception is a config AT the engine root: a self-hosting checkout (the engine's own
  // dev tree carries an untracked live config) IS its consumer, so its .git anchors normally.
  const engineRoot = dirname(here);
  const lookThrough = existsSync(join(engineRoot, CONFIG_NAME)) ? null : engineRoot;
  const top = enclosingGitToplevel(here, home, lookThrough);
  const engineUnderNodeModules = here.split(sep).includes('node_modules');
  let sawHomeConfig = false;

  if (top !== null) {
    const anchored = nearestConfig(here, home, false, lookThrough);
    if (anchored.root !== null) return anchored.root;
    sawHomeConfig ||= anchored.sawHomeConfig;
    if (!engineUnderNodeModules)
      throw new Error(
        `cc-autopilot: the engine at ${here} is inside the git checkout at ${top}, which has ` +
          `no cc-autopilot.config.json at or below its toplevel. Copy ` +
          `cc-autopilot/cc-autopilot.config.example.json to ${top} and fill it in.`,
      );
  }

  // A deleted cwd degrades to a missed walk instead of a new throw (process.cwd() throws ENOENT
  // when the invocation directory no longer exists).
  /** @type {string|null} */
  let cwd = null;
  try {
    cwd = process.cwd();
  } catch {
    // cwd stays null; R4's message spells the degradation out
  }
  if (cwd !== null) {
    const invoked = nearestConfig(cwd, home, false, lookThrough);
    if (invoked.root !== null) {
      if (top !== null)
        console.error(
          `cc-autopilot: repo root ${invoked.root} resolved from the invocation directory ` +
            `(the engine at ${here} sits under node_modules with no cc-autopilot.config.json in its checkout).`,
        );
      return invoked.root;
    }
    sawHomeConfig ||= invoked.sawHomeConfig;
  }

  if (top === null) {
    const engineDir = nearestConfig(here, home, true, lookThrough);
    if (engineDir.root !== null) {
      console.error(
        `cc-autopilot: repo root ${engineDir.root} resolved from the engine directory ` +
          `(no cc-autopilot.config.json found walking up from ${cwd ?? '(unreadable cwd)'}).`,
      );
      return engineDir.root;
    }
    sawHomeConfig ||= engineDir.sawHomeConfig;
  }

  throw new Error(
    `cc-autopilot: no cc-autopilot.config.json found walking up from ${cwd ?? '(unreadable cwd)'} or ${here}. ` +
      'Run from inside your configured repo, or copy ' +
      'cc-autopilot/cc-autopilot.config.example.json to the repo root and fill it in.' +
      (sawHomeConfig
        ? ` A cc-autopilot.config.json at ${home} was ignored: a home directory is never a repo root.`
        : ''),
  );
}

/** @type {string|null} */
let _repo = null;
/** @returns {string} the consumer repo root (memoized) */
const repoRoot = () => (_repo ??= findRepoRoot());

// The config load is just a readJSON of the one known path: same read+parse contract, same
// dialect messages, only the path is fixed. Memoized so the file is parsed once per process.
/** @type {Config|null} */
let _config = null;
/** @returns {Config} */
const loadConfig = () => {
  if (_config === null) {
    const p = join(repoRoot(), CONFIG_NAME);
    _config = /** @type {Config} */ (assertJsonObject(readJSON(p), p));
  }
  return _config;
};

// ── Mode resolution (visual vs code-only VERIFY) ──────────────────────────────────────
//
// The top-level `config.mode` field ("auto" | "visual" | "code", default "auto")
// drives the doctor, the generators, and the orchestrator's verify seam. An explicit
// "visual"/"code" short-circuits all detection; "auto" (or absent) runs resolveMode.
//
// Detection reads only `config` + the consumer package.json (never the wider filesystem)
// and runs once per process via memoization: a sprint is one mode start to finish, with
// no mid-wave re-detection (wave-to-wave determinism).

// Exported for init.mjs's scaffold-time mode suggestion: the READ feeding detectMode is as much
// a shared rule as the classification itself (assertJsonObject nulls an array/scalar
// package.json), so both consumers of detect-mode.mjs source their input from this one reader.
// Memoized per root (a Map, not a single slot, since init.mjs feeds this its own CWD): the
// doctor resolves the mode via modeOrThrow() and then asks resolveModeWithReason for the
// human-readable reason, which would otherwise re-read and re-parse the very package.json the
// memoized mode resolution just read.
/** @type {Map<string, PackageShape|null>} */
const _pkgByRoot = new Map();
/** @param {string} repoRoot @returns {PackageShape|null} parsed package.json, or null if missing/unreadable/invalid */
export function readConsumerPkg(repoRoot) {
  // Absence is a valid signal (case 4: non-Node project), so a missing/unreadable/invalid
  // package.json must resolve to null rather than throw. Only a present, parseable file
  // contributes front-end / CLI signals.
  if (!_pkgByRoot.has(repoRoot)) {
    let pkg = null;
    try {
      pkg = /** @type {PackageShape} */ (
        assertJsonObject(readJSON(join(repoRoot, 'package.json')), 'package.json')
      );
    } catch {
      // fall through: pkg stays null
    }
    _pkgByRoot.set(repoRoot, pkg);
  }
  return _pkgByRoot.get(repoRoot) ?? null;
}

// Pure resolver: detection runs only for mode 'auto' or absent. Priority order matches the
// 4-row mode table. Throws a typed MODE_UNRESOLVED error on case 4 (no signal / ambiguous).
// The package.json signal rules live in detect-mode.mjs (shared with init.mjs's scaffold hint).
/** @param {Config} config @param {string} repoRoot @returns {'visual'|'code'} */
export function resolveMode(config, repoRoot) {
  return resolveModeWithReason(config, repoRoot).mode;
}

// Same resolution as resolveMode, plus the human-readable reason for WHICH branch fired
// (declared explicitly, app.url, or the specific detectMode signal), so a caller that wants
// to explain the resolved mode (the doctor's `mode:` line) sources the reason from the real
// resolution logic instead of hand-duplicating this priority order to guess at it from outside.
// resolveMode() above is a thin wrapper over this, so the two can never drift.
/** @param {Config} config @param {string} repoRoot @returns {{ mode: 'visual'|'code', reason: string }} */
export function resolveModeWithReason(config, repoRoot) {
  const declared = config.mode ?? 'auto';
  if (declared === 'visual' || declared === 'code')
    return { mode: declared, reason: `${declared} (explicit)` };
  if (declared !== 'auto') {
    throw codedError(
      `cc-autopilot: config.mode "${declared}" is invalid; use "auto", "visual", or "code".`,
      'MODE_UNRESOLVED',
    );
  }

  // (1) An authored, non-empty app.url is the strongest owner intent for browser verify.
  if (config.app?.url) return { mode: 'visual', reason: 'visual (auto: app.url present)' };

  // (2) front-end shape → visual; (3) CLI/lib shape → code (detectMode applies that priority).
  const { mode: detected, reason: signal } = detectModeReason(readConsumerPkg(repoRoot));
  if (detected) return { mode: detected, reason: `${detected} (auto: ${signal})` };

  // (4) No package.json at all, or genuinely ambiguous: never silently pick.
  throw codedError(
    'cc-autopilot: cannot auto-detect mode (no app.url, no Node front-end signal); ' +
      "set config.mode explicitly to 'visual' or 'code'.",
    'MODE_UNRESOLVED',
  );
}

// Memoized strict accessor. Computed once on first call, then cached (including a cached
// throw, so the doctor sees a stable answer and detection never re-runs mid-sprint).
let _modeComputed = false;
/** @type {'visual'|'code'|null} */
let _mode = null;
/** @type {unknown} */
let _modeError = null;
/** @returns {'visual'|'code'} resolves or throws; an unresolved mode is a (cached) throw */
export function modeOrThrow() {
  if (!_modeComputed) {
    _modeComputed = true;
    try {
      _mode = resolveMode(loadConfig(), repoRoot());
    } catch (e) {
      _modeError = e;
    }
  }
  if (_modeError) throw _modeError;
  // The compute either assigned _mode or recorded _modeError (thrown above), so null is unreachable.
  return /** @type {'visual'|'code'} */ (_mode);
}

// Memoized SAFE accessor: 'visual' | 'code' | null. null means unresolved (the doctor surfaces
// it as a fail); non-doctor scripts treat null defensively. Never throws, even without a config.
// RULE: for reporting and planning surfaces only (the doctor's mode line, verify-judges' plan
// fork, the surfaces() default). Anything that GATES an invariant must use modeOrThrow():
// gating on this accessor fails OPEN when resolution degrades mid-run, because null compares
// unequal to 'code' and the gate silently takes the trusting branch (wave-state accept's
// receipt check is the canonical example).
/** @returns {'visual'|'code'|null} */
export const resolvedMode = () => {
  try {
    return modeOrThrow();
  } catch {
    return null;
  }
};

// ── Client resolution (which agent runtime drives the sprint) ─────────────────────────
//
// One top-level field `config.client` ("claude-code", the single supported client, default
// "claude-code") names the runtime; scripts/clients.mjs is the single owner of every
// client-specific fact.
//
// Unlike mode, this is a pure declared-or-default-or-throw lookup. It does not read package.json
// or the filesystem and has no detection step; a client is an owner choice, never inferred.
// Absence resolves to DEFAULT_CLIENT.

// Strict accessor, the analogue of modeOrThrow(): the declared client, or DEFAULT_CLIENT when
// absent, or a typed throw on anything else, delegated to clients.mjs's resolveClientName so the
// resolution and its dialect errors live in one place, the client-fact owner, outside this config
// module. Unlike mode (whose resolver does I/O and is memoized so detection never re-runs
// mid-sprint), this lookup is free to re-run, so no memo is needed beyond the config load itself.
// Callers fail loud at the call site on an unsupported client, matching modeOrThrow()'s contract.
export const clientOrThrow = () => resolveClientName(loadConfig());

// The one spelling of each mode's fallback surface, read by surfaces() (unset list) and
// defaultSurface() (explicitly-empty list) below so the two adjacent defaults cannot be retuned
// apart: they answer the same question for two different empty shapes.
const FALLBACK_SURFACE = /** @type {const} */ ({ code: 'cli', visual: '/' });

// Single owner of the per-mode surface list (the units the panel sweeps): app.surfaces in visual
// mode (routes), code.surfaces in code mode (logical units like 'cli'/'lib:parser'; the app block
// is absent for a code project). The panel generator, the triager, and the doctor all need this
// fork; keeping it here means they can't drift on which list or which default applies per mode.
export const surfaces = () => {
  const config = loadConfig();
  return resolvedMode() === 'code'
    ? (config.code?.surfaces ?? [FALLBACK_SURFACE.code])
    : (config.app?.surfaces ?? [FALLBACK_SURFACE.visual]);
};

// The per-mode singular surface default. surfaces()'s `??` only fires for an UNSET list; an
// explicitly-empty configured `[]` slips through it, so surfaces()[0] is undefined. This is the
// single owner of "what one surface do we assume when the list is empty/unset", so triage (and
// any future caller) backstops surfaces()[0] with the same per-mode default rather than
// re-hardcoding 'cli'/'/' at its call site.
export const defaultSurface = () =>
  surfaces()[0] ?? (resolvedMode() === 'code' ? FALLBACK_SURFACE.code : FALLBACK_SURFACE.visual);

// The per-mode default verify tag, owned beside its sibling defaultSurface() above: the two
// per-mode defaults answer the same question ("what do we assume when the input names neither")
// and must be retuned together, so neither lives as an inlined ternary at a call site (triage's
// card mint is the consumer). 'test' in code mode (no rendered surface to look at), 'visual' in
// visual mode. Distinct from config-core.mjs verifyString's 'visual' fallback, which coerces a
// MALFORMED verify value on an existing card rather than defaulting an absent one at mint.
export const defaultVerify = () => (resolvedMode() === 'code' ? 'test' : 'visual');

// Resolve a config path key (e.g. 'board', 'currentBatch') to an absolute path.
// The value rule (repo containment + dedicated subdirectory) is repoPathProblem
// (config-validation.mjs), the SAME function the doctor's validateConfig walk applies to
// paths.*: the doctor swallows a pathOf throw on the assumption that walk already named the
// problem, so the rule must have exactly one spelling or a drift silently drops a broken key
// from its report.
/** @param {string} key @returns {string} */
export const pathOf = (key) => {
  const REPO = repoRoot();
  const rel = loadConfig().paths?.[key];
  if (typeof rel !== 'string' || rel.trim() === '')
    throw new Error(
      `cc-autopilot: config.paths.${key} must be a non-empty string in cc-autopilot.config.json`,
    );
  const problem = repoPathProblem(`paths.${key}`, rel, { dedicatedSubdir: true });
  if (problem) throw new Error(`cc-autopilot: ${problem}`);
  // Live-state keys must additionally sit INSIDE paths.stateDir (config-validation.mjs owns the
  // rule and the why; same one-spelling contract as repoPathProblem above, so the doctor's
  // swallow-a-pathOf-throw assumption keeps holding). This is the resolution-time floor for the
  // engine scripts that load their env without running the doctor first: a split layout (a board
  // outside the one gitignored dir) would pass BASELINE once and then wedge every CHECKPOINT as
  // residue, so it must never resolve. The rule is silent when stateDir is itself absent or
  // malformed: loadEnv() resolves stateDir eagerly too, so ITS pathOf names that defect.
  if (LIVE_STATE_PATH_KEYS.includes(key)) {
    const containment = stateDirContainmentProblem(key, rel, loadConfig().paths?.['stateDir']);
    if (containment) throw new Error(`cc-autopilot: ${containment}`);
  }
  return resolve(REPO, normalizeRepoRel(rel));
};

// ── The consumer env: what an entry script destructures ONCE at its top ────────────────
//
// loadEnv() resolves the repo root, the parsed CONFIG, sourceDir, and EVERY paths.* key,
// memoized. All five paths resolve eagerly on the first call (board first), so a config
// missing or mangling any key fails the calling script up front with pathOf's pointed
// message, before it does any work, regardless of which paths the script itself uses.
//
// sourceDir: both modes need it (check-wired.mjs greps it; code-mode judges read it).
// Top-level config takes precedence over the optional app-level fallback. Default: 'src/'.
// `??` only guards null/undefined: a present non-string (a number, an object, a plausible typo)
// would flow into check-wired.mjs's `SRC.replace(...)` (computed at ITS module load, so it
// crashes for ANY symbol shape, not just CSS) and the doctor's `resolve(REPO, sourceDir)`, both as
// uncaught raw stacks. And check-wired's crash exits 1, masquerading as a "stub" verdict instead
// of its documented exit-2 "gate could not run" contract. The doctor (via validateConfig) still
// FAILS a present non-string sourceDir with a pointed message so the typo is named at preflight;
// the string-type coercion here is the defense-in-depth floor so a standalone check-wired run can
// never raw-crash.
/**
 * @typedef {object} EngineEnv
 * @property {string} REPO
 * @property {Config} CONFIG
 * @property {string} BOARD
 * @property {string} BOARD_ARCHIVE
 * @property {string} CURRENT_BATCH
 * @property {string} TRIAGE_INPUT
 * @property {string} STATE_DIR
 * @property {string} GENERATED_WORKFLOWS
 * @property {string} sourceDir
 */
// The paths.* keys loadEnv() resolves eagerly: the engine-env contract every entry script
// depends on. The doctor requires exactly this list by name (absence is a blocking problem), so
// the requirement and the resolution can never drift on which keys the engine needs.
export const REQUIRED_PATH_KEYS = /** @type {const} */ ([
  'board',
  'boardArchive',
  'currentBatch',
  'triageInput',
  'stateDir',
]);

/** @type {EngineEnv|null} */
let _env = null;

// The paths-free half of the consumer env: repo root, parsed CONFIG, resolved sourceDir. The
// doctor destructures THIS instead of loadEnv(): loadEnv resolves every paths.* key eagerly and
// throws on the FIRST bad one, which is right for the engine scripts (fail fast before any work)
// but would let one malformed path preempt the doctor's enumerate-every-problem report
// (validateConfig owns the same paths.* rules and names them ALL in one pass).
/** @returns {{ REPO: string, CONFIG: Config, sourceDir: string }} */
export const loadConfigEnv = () => {
  const REPO = repoRoot();
  const CONFIG = loadConfig();
  const rawSourceDir = CONFIG.sourceDir ?? CONFIG.app?.sourceDir;
  return { REPO, CONFIG, sourceDir: typeof rawSourceDir === 'string' ? rawSourceDir : 'src/' };
};

/** @returns {EngineEnv} */
export const loadEnv = () => {
  if (_env === null) {
    const { REPO, CONFIG, sourceDir } = loadConfigEnv();
    const BOARD = pathOf('board');
    const BOARD_ARCHIVE = pathOf('boardArchive');
    const CURRENT_BATCH = pathOf('currentBatch');
    const TRIAGE_INPUT = pathOf('triageInput');
    const STATE_DIR = pathOf('stateDir');
    _env = {
      REPO,
      CONFIG,
      BOARD,
      BOARD_ARCHIVE,
      CURRENT_BATCH,
      TRIAGE_INPUT,
      STATE_DIR,
      GENERATED_WORKFLOWS: join(STATE_DIR, 'generated-workflows'),
      sourceDir,
    };
  }
  return _env;
};

// Type-check EVERY config field through the shared validateConfig() table (config-validation.mjs
// CONFIG_FIELDS), then print every offending field and exit `code` (default 1). One shared helper
// (instead of a hand-rolled validate-and-exit block per generator) so the doctor, gen-panel.mjs,
// gen-fix-batch.mjs, and verify-gates.mjs check the SAME field set and cannot drift. Exits the
// process directly (like cli.mjs parseJsonArg) rather than throwing, so every call site gets the
// identical `✗ cc-autopilot: <problem>` lines. `code` lets a caller whose exit-1 already means a
// PROVEN-RED verdict (verify-gates: exit 1 reverts + re-queues) route a config failure into its
// could-not-run class (exit 2) instead, so a config typo never masquerades as a red gate and
// destroys correctly-fixed work; the generators (exit 1 = could not generate) keep the default.
/** @param {Config} config @param {number} [code] @returns {void} */
export const validateConfigOrExit = (config, code = 1) => {
  const { fieldProblems } = validateConfig(config);
  if (fieldProblems.length) {
    for (const p of fieldProblems) console.error(`✗ cc-autopilot: ${p}`);
    process.exit(code);
  }
};
