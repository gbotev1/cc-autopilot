#!/usr/bin/env node
// init.mjs: the `npx cc-autopilot init` installer. Scaffolds the engine into the current
// working directory (the consumer repo root), the same layout the self-test builds and the
// example config describes: the engine nested under `cc-autopilot/`, the consumer's live
// `cc-autopilot.config.json` at the repo root, and the sprint state dir under `notes/sprint/`,
// gitignored (the loop's clean-tree baseline and checkpoint diff assert require the operational
// state outside the wave diff).
//
//   cd your-app && npx cc-autopilot init
//
// The `/cc-autopilot` skill ships in the plugin, not here; this lays down the engine
// (scripts, workflows, the bundled judge agents) + config + a schema-correct starter board.
// Safe to re-run: an existing config or board is left untouched, while the engine under
// cc-autopilot/ is REPLACED with this version (local edits there are overwritten and files a
// newer engine dropped are removed, so the scaffold is the new version, not a merge of eras).
//
// Dependency-free ESM. The engine root + version come from engine.mjs (the shared
// side-effect-free owner), imported as ENGINE/engineVersion below.

// @ts-check
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  accessSync,
  constants,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { detectMode } from './detect-mode.mjs';
// clients.mjs + engine.mjs are side-effect-free, so init can read the onboarding text and the
// engine root/version without resolving any consumer config (there is none yet to resolve:
// init is what scaffolds it). config.mjs is import-safe too (lazy, no I/O at import); init only
// uses its readConsumerPkg, the shared package.json reader feeding detectMode.
import { fail } from './cli.mjs';
import { onboarding } from './clients.mjs';
import { errorMessage, isPlainObject, undialect } from './errors.mjs';
import { readConsumerPkg } from './config.mjs';
import { normalizeRepoRel } from './contention.mjs';
import { makeIgnoreProbes } from './git-io.mjs';
import { repoPathProblem, stateDirContainmentProblem } from './config-validation.mjs';
import { assertJsonObject, readJSON, writeBytesAtomic, writeJSONAtomic } from './fs-io.mjs';
import { starterBoard } from './board-io.mjs';
import {
  ENGINE_ROOT as ENGINE,
  ENGINE_DIRS,
  ENGINE_DOCS,
  makeEngineCopyFilter,
  enginePkg,
  engineVersion,
  ENGINE_VERSION_FILE,
  EXAMPLE_CONFIG_BY_MODE,
  handleHelpVersion,
  VENDORED_ENGINE_DIRNAME,
} from './engine.mjs';
const CWD = process.cwd(); // the consumer repo root we scaffold into

/** @type {string[]} */
const created = [];
/** @type {string[]} */
const refreshed = [];
/** @type {string[]} */
const skipped = [];
// Conditions init detected but cannot fix itself (e.g. the state dir already tracked by git):
// printed under "Needs attention:" yet never fail the run. init's contract is a best-effort
// scaffold that is safe to re-run; the doctor is the blocking gate that refuses a wedged setup.
/** @type {string[]} */
const warned = [];
/** @param {string[]} arr @param {string} m */
const note = (arr, m) => arr.push(m);
// cli.mjs fail() owns the `✗ ` failure marker and exit contract for entry scripts (it is
// import-safe pre-config, so the installer can use it too); this only adds the installer's
// context prefix. A hand-rolled console.error here would be the one entry script whose
// refusals a `✗ `-matching wrapper misses.
/** @param {string} m @returns {never} */
const die = (m) => fail(`cc-autopilot init: ${m}`);

// ── --help / --version: answered before any filesystem work, so `--version` stays usable
// even outside a repo root (it never touches the cwd) and both exit 0 cleanly. engineVersion()
// (engine.mjs) reads the ENGINE's own package.json (the package the installer ships in), NOT the
// consumer's, falling back to the vendored VERSION marker (a vendored copy carries no
// package.json) and degrading to "unknown" rather than crashing the flag.
const USAGE = `Usage: npx cc-autopilot init

Scaffolds the cc-autopilot engine into the current directory (your app's repo root):
the engine under cc-autopilot/, a starter cc-autopilot.config.json, and the sprint
state dir under notes/sprint/ (gitignored: the sprint loop requires the operational
state outside the wave diff). Safe to re-run: an existing config or board is left
untouched, but the engine under cc-autopilot/ is replaced with this version (local
edits there are overwritten; files dropped by newer versions are removed).

Options:
  --help, -h       print this help and exit
  --version, -v    print the cc-autopilot version and exit`;
const args = process.argv.slice(2);
handleHelpVersion(args, USAGE);

// The bin accepts exactly one command and NO flags beyond the --help/--version pair already
// answered above, so any '-'-prefixed argv left here is unrecognized (`--dry-run`, a `--helpp`
// typo) and must refuse exactly like an unknown command does: silently dropping it would run
// the full scaffold, whose documented refresh DELETES and re-copies the cc-autopilot/ engine
// tree, on an invocation that asked for something else.
const unknownFlag = args.find((a) => a.startsWith('-'));
if (unknownFlag !== undefined) fail(`unknown option ${JSON.stringify(unknownFlag)}\n\n${USAGE}`);
// Anything other than `init` (or a bare invocation, kept for the documented `npx cc-autopilot`
// on-ramp) is a typo, not a scaffold request.
if (args.length > 0 && args[0] !== 'init')
  fail(`unknown command ${JSON.stringify(args[0])}\n\n${USAGE}`);

// Node-version guard: the engine targets the package.json `engines.node` floor (>=22). A
// too-old runtime would otherwise fail later with a cryptic syntax/API error; surface the
// real reason up front. We only enforce the major version (the floor is a clean `>=NN`).
const NODE_MAJOR = Number(process.versions.node.split('.')[0]);
const nodeFloor = Number(String(enginePkg().engines?.node ?? '').match(/(\d+)/)?.[1]);
if (Number.isFinite(nodeFloor) && NODE_MAJOR < nodeFloor) {
  die(
    `requires Node >=${nodeFloor}, but this is Node ${process.versions.node}. Upgrade Node and retry.`,
  );
}

// ── refuse to run unless the cwd is a writable repo root (has a package.json) ──────────
// The engine nests under the consumer's repo; without a package.json this is almost
// certainly the wrong directory, and scaffolding here would litter an unrelated folder.
if (!existsSync(join(CWD, 'package.json'))) {
  die(
    `no package.json in ${CWD}. Run this from your app's repo root ` +
      '(the directory you want cc-autopilot/ to live under).',
  );
}
try {
  accessSync(CWD, constants.W_OK);
} catch {
  die(`${CWD} is not writable. Check the directory permissions and try again.`);
}

// Refuse to scaffold the engine into itself. Containment, not just equality: from the engine
// repo root the copy target (<cwd>/cc-autopilot) would recurse onto the source, and from a
// SUBDIRECTORY of the engine checkout (a nested dir with its own package.json) the per-dir
// copies would silently land the engine inside its own tree, a self-copy Node's whole-tree
// ERR_FS_CP_EINVAL protection cannot see because each copied subdir is disjoint from the
// destination. (The engine living INSIDE the consumer, e.g. node_modules/cc-autopilot, is the
// normal npx layout and stays allowed: that is CWD containing ENGINE, not the reverse.)
const cwdInsideEngine = relative(resolve(ENGINE), resolve(CWD));
if (cwdInsideEngine === '' || (!cwdInsideEngine.startsWith('..') && !isAbsolute(cwdInsideEngine))) {
  die(
    'refusing to scaffold the engine into its own repo (or a directory inside it). Run ' +
      '`npx cc-autopilot init` from your CONSUMER app, not from the cc-autopilot source checkout.',
  );
}

const ENGINE_DEST = join(CWD, VENDORED_ENGINE_DIRNAME); // the engine lands here

// The refresh below is rm-then-copy, so the destination must never BE the running engine: from a
// consumer root, `node cc-autopilot/scripts/init.mjs` makes ENGINE_DEST resolve to ENGINE itself,
// and the first rmSync would delete the engine's own scripts/ tree (this file included) before
// cpSync could read it back: self-destruction, not a refresh. The containment guard above cannot
// catch this shape (CWD is the consumer root, OUTSIDE the engine), so compare the destination's
// physical identity against the engine root, realpath'd on both sides so a symlinked cc-autopilot/
// cannot dodge the compare. This must fire before any rm.
if (existsSync(ENGINE_DEST) && realpathSync(ENGINE_DEST) === realpathSync(ENGINE)) {
  die(
    'refusing to refresh the engine from its own vendored copy: the refresh deletes ' +
      `${VENDORED_ENGINE_DIRNAME}/ before re-copying it, which would destroy the running engine. ` +
      'Run `npx cc-autopilot init` instead.',
  );
}

// ── copy the engine into <cwd>/cc-autopilot/ ──────────────────────────────────────────
// Only the dirs/files the consumer runs against: the ENGINE_DIRS trees (scripts/, workflows/,
// agents/: the doctor's seat check reads the vendored agents/) and the doc set. We never copy
// node_modules, .git, .claude-plugin, package.json, or other installer-only files (the plugin
// payload and the installer ship via npm, not here).
// ENGINE_DIRS, ENGINE_DOCS (the doc set), and makeEngineCopyFilter (the test-only/installer-only
// entry filter) are engine-package facts, owned by engine.mjs and imported above, so init and
// the self-test harness vendor one payload spec instead of re-typing it per copier.

// Preflight the WHOLE source engine before touching the destination: a corrupt install must die
// here, before the old scaffold is removed, never between a remove and its copy.
for (const d of ENGINE_DIRS)
  if (!existsSync(join(ENGINE, d))) die(`engine is missing ${d}/ (corrupt install at ${ENGINE}).`);
for (const f of ENGINE_DOCS)
  if (!existsSync(join(ENGINE, f))) die(`engine is missing ${f} (corrupt install at ${ENGINE}).`);

const engineExisted = existsSync(ENGINE_DEST);
mkdirSync(ENGINE_DEST, { recursive: true });
// Rooted at ENGINE, never the absolute spelling: the running engine legitimately lives under a
// node_modules path itself (the npx cache), and an absolute-path match once made the filter
// reject every entry of its own payload while init printed success over a scripts-less scaffold.
const engineCopyFilter = makeEngineCopyFilter(ENGINE);
for (const d of ENGINE_DIRS) {
  // True replace, not a merge: cpSync overlays new files onto old but never deletes a file the
  // new engine version dropped, so a stale scripts/*.mjs or agents/*.md would survive every
  // upgrade (a stale agent would even keep convening, via the doctor's readdir roster scan).
  // These three trees are wholly engine-owned by documented contract ("local edits there are
  // overwritten"), so each is removed before its copy; consumer state (config, board, state dir)
  // lives outside cc-autopilot/ and is never touched. A crash between remove and copy leaves a
  // partial scaffold that a re-run heals (init is idempotent).
  rmSync(join(ENGINE_DEST, d), { recursive: true, force: true });
  // The filter's installer-only ban is partly a defensive guard here: it keeps a stray
  // node_modules/.git INSIDE a payload dir out of the copy even though the top-level dirs we
  // copy shouldn't contain them.
  cpSync(join(ENGINE, d), join(ENGINE_DEST, d), { recursive: true, filter: engineCopyFilter });
}
for (const f of ENGINE_DOCS) cpSync(join(ENGINE, f), join(ENGINE_DEST, f));
// The vendored engine's version marker; the doctor prints it so a consumer can tell which
// engine a scaffold carries without opening the installer package.
writeFileSync(join(ENGINE_DEST, ENGINE_VERSION_FILE), engineVersion() + '\n');
note(
  engineExisted ? refreshed : created,
  engineExisted
    ? 'cc-autopilot/ engine replaced with this version (local edits overwritten; stale engine files removed)'
    : 'cc-autopilot/ (engine: scripts, workflows, agents, docs)',
);

// ── scaffold-time mode suggestion (a hint for the config seed + printed next-steps) ────
// cc-autopilot runs in two modes: `visual` (verify by rendering the app in a browser) and
// `code` (verify by running the gate suite: no browser). The live resolver lives in
// config.mjs and runs when a script resolves its env; here we only peek at the consumer's
// package.json to pick which example config to seed and which mode to suggest. The signal
// rules are shared via detect-mode.mjs so this hint can never drift from the live resolver.
// This is a one-shot scaffold hint: the engine never re-detects from it, and an explicit
// config.mode always wins.
// readConsumerPkg (config.mjs) is the same reader the live resolver feeds detectMode from
// (missing/unreadable/non-object package.json → null → no suggestion), so the scaffold hint and
// the live resolution classify identical inputs and cannot drift on the read.
const suggested = detectMode(readConsumerPkg(CWD));

// ── the consumer's live config: copy the mode-matching example if absent, else leave it ─
const CONFIG_DEST = join(CWD, 'cc-autopilot.config.json');
const CONFIG_EXAMPLE_NAME =
  suggested === 'code' ? EXAMPLE_CONFIG_BY_MODE.code : EXAMPLE_CONFIG_BY_MODE.visual;
const CONFIG_EXAMPLE = join(ENGINE, CONFIG_EXAMPLE_NAME);
if (existsSync(CONFIG_DEST)) {
  // The skip must be HONEST: a corrupt config (a botched hand edit, a truncated earlier seed,
  // valid JSON that is not an object) degrades to {} in the scaffold reads below, and the doctor
  // will refuse it, so a green "left untouched" line would report a broken setup as healthy on
  // every re-run. Warn naming the failure instead; the bytes still belong to the consumer
  // (never rewrite).
  try {
    assertJsonObject(readJSON(CONFIG_DEST), 'cc-autopilot.config.json');
    note(skipped, 'cc-autopilot.config.json (already exists; left untouched)');
  } catch (error) {
    note(
      warned,
      `cc-autopilot.config.json already exists but is unusable: ` +
        `${undialect(errorMessage(error))}. Left untouched; fix or delete it and re-run init ` +
        `(the doctor refuses a config it cannot parse).`,
    );
  }
} else {
  // Seed atomically (read the example, stage-then-rename via writeBytesAtomic): a crash mid-cpSync
  // would leave a truncated config the existsSync guard above then skips on every re-run while the
  // scaffold reads silently degrade it to {}.
  writeBytesAtomic(CONFIG_DEST, readFileSync(CONFIG_EXAMPLE));
  note(created, `cc-autopilot.config.json (from ${CONFIG_EXAMPLE_NAME}; fill it in)`);
}

// ── the sprint state dir + a schema-correct starter board ─────────────────────────────
// The scaffold layout is OWNED by the config's paths.* block: the same keys the engine
// scripts resolve at runtime (paths.board, paths.stateDir) and the orchestrator prose reads
// (paths.wavesDir, paths.resume). Every target derives from the live config seeded (or found)
// above, falling back per-key to the shipped example's paths block, so an edited paths.* moves
// the scaffold with it instead of stranding the board at a location the config no longer
// points at. The fallback is never a refusal: init stays safe to re-run beside a mid-edit
// config (the doctor, not init, is where a broken config gets named).
/** @param {string} file @returns {Record<string, unknown>} the parsed config object, or {} when unreadable/non-object */
const configObject = (file) => {
  try {
    const parsed = readJSON(file);
    if (isPlainObject(parsed)) return parsed;
  } catch {
    // unreadable/invalid JSON: fall through to {} (the example supplies every scaffold key)
  }
  return {};
};
const liveConfig = configObject(CONFIG_DEST);
const exampleConfig = configObject(CONFIG_EXAMPLE);

// Resolve one scaffold paths.* key: the live config's value when it passes repoPathProblem
// (config-validation.mjs) with the dedicatedSubdir clause, THE one spelling of the rule pathOf
// enforces at runtime and the doctor reports, so a paths.* value the engine would refuse (an
// escaping path, or '.' scaffolding state at the repo root) can never seed the scaffold; else
// the example's. Both missing means a corrupt engine payload, like the preflight above.
/** @param {string} key @returns {{ rel: string, abs: string }} */
const scaffoldTarget = (key) => {
  for (const source of [liveConfig, exampleConfig]) {
    const paths = source['paths'];
    const rel = isPlainObject(paths) ? paths[key] : undefined;
    if (typeof rel !== 'string' || rel.trim() === '') continue;
    if (repoPathProblem(`paths.${key}`, rel, { dedicatedSubdir: true }) !== null) continue;
    const normalized = normalizeRepoRel(rel);
    return { rel: normalized, abs: join(CWD, normalized) };
  }
  return die(
    `engine's ${CONFIG_EXAMPLE_NAME} is missing paths.${key} (corrupt install at ${ENGINE}).`,
  );
};
// A top-level config string (sprint/branch for the starter board), same precedence as above.
/** @param {'sprint' | 'branch'} key @returns {string} */
const configString = (key) => {
  for (const source of [liveConfig, exampleConfig]) {
    const value = source[key];
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return die(
    `engine's ${CONFIG_EXAMPLE_NAME} is missing ${JSON.stringify(key)} (corrupt install at ${ENGINE}).`,
  );
};

const stateDir = scaffoldTarget('stateDir');
const wavesDir = scaffoldTarget('wavesDir');
mkdirSync(stateDir.abs, { recursive: true });
mkdirSync(wavesDir.abs, { recursive: true });
note(created, `${wavesDir.rel}/ (sprint state dir)`);

// ── the state dir must be gitignored ──────────────────────────────────────────────────
// Load-bearing for the whole loop, not a nicety: the orchestrator's BASELINE step asserts a
// clean `git status --porcelain` before every wave, and assert-diff's CHECKPOINT backstop
// requires the working diff to carry nothing outside the kept cards' files. The state dir
// (board, batch file, receipts, waves, generated workflows) changes during every wave, so left
// untracked it fails BASELINE on wave one, and once committed it reads as UNEXPECTED residue at
// every CHECKPOINT forever, with a remediation ("restore vs BASE") that would destroy the wave's
// own board updates. Scaffold the ignore here so a fresh consumer never hits either wedge.
// Idempotent AND convergent: an entry is skipped when the project's ignore rules already cover
// the dir (or, where git cannot answer, when an existing .gitignore line lexically covers the
// dir or an ancestor); an entry that verifiably cannot take effect is withdrawn with a warning
// instead of re-appended on every run; and a wavesDir nested inside the stateDir is covered by
// the stateDir entry.
{
  const GITIGNORE = join(CWD, '.gitignore');
  const existing = existsSync(GITIGNORE) ? readFileSync(GITIGNORE, 'utf8') : null;

  // "Is this dir already ignored?" is a GIT question, not a string question: gitignore semantics
  // (negations, globs, last-match-wins, no-re-include-under-an-excluded-parent) are too rich to
  // reimplement, and a lexical line scan gets the load-bearing case exactly wrong: a hand-edited
  // `notes/sprint/` followed by `!notes/sprint/` leaves the dir TRACKABLE (last match wins), yet
  // contains the very line a scan reads as coverage, so init would skip the entry and hand the
  // consumer the BASELINE/CHECKPOINT wedge this block exists to prevent. So ask git, but ask the
  // one question a .gitignore edit can change: rulesIgnore answers from the ignore RULES alone
  // (--no-index), with the machine's global/system excludes neutralized so the verdict comes
  // from the PROJECT's own rules (a developer-machine global ignore covering the state dir
  // would otherwise suppress the project entry here, re-arming the wedge on every other clone).
  // The default (index-consulting) verdict also says "not ignored" whenever files are already
  // TRACKED beneath the dir, a defeat no ignore entry can lift, so keying the append on it
  // would land one more identical entry on every run forever (the verdict never changes).
  // Rules verdict: true = covered (skip), false = append (an EOF append outranks every earlier
  // line in this file and every lower-precedence source, re-ignoring the dir even against a
  // prior same-file negation), null = git could not answer (exit 128 outside a repo, or no git
  // binary), degrade to the lexical fallback below.
  // The probes come from git-io.mjs's makeIgnoreProbes, the ONE owner of the check-ignore
  // idiom and its platform lessons (the staged zero-byte redirect target and the win32 devNull
  // trap live there); check-config.mjs's stateDir preflight consumes the same factory, so a new
  // git-ignore subtlety fix lands in both consumers at once. The state dirs exist on disk by
  // now (mkdirSync above), which matters: git only matches a dir-only rule (the trailing-slash
  // `notes/sprint/` form we append) against an existing dir (the caller obligation
  // makeIgnoreProbes documents).
  const probes = makeIgnoreProbes(CWD);
  const { gitIgnores, rulesIgnore } = probes;

  // Fallback for where git cannot adjudicate (init ran before `git init`, or git is not on
  // PATH): normalize each line / wanted dir to a comparable key (no leading '/', no trailing
  // '/', no surrounding whitespace) and look for the dir or an ancestor. Negations, globs, and
  // comments never normalize to a plain dir path, so they can never falsely count as covering
  // the state dir; the negation wedge needs last-match-wins semantics only a real repo exhibits,
  // and the doctor's own check-ignore preflight re-verifies the ignore once a repo exists, so
  // this lexical degradation conservatively preserves the old behavior instead of guessing.
  /** @param {string} line @returns {string} */
  const ignoreKey = (line) => line.trim().replace(/^\//, '').replace(/\/+$/, '');
  const existingKeys = new Set((existing ?? '').split(/\r?\n/).map(ignoreKey));
  /** @param {string} rel @returns {boolean} true iff an existing line names rel or an ancestor */
  const lexicallyCovered = (rel) => {
    const segments = rel.split('/');
    for (let i = 1; i <= segments.length; i++)
      if (existingKeys.has(segments.slice(0, i).join('/'))) return true;
    return false;
  };
  /** @param {string} rel @returns {boolean} true iff an existing rule already ignores rel */
  const covered = (rel) => rulesIgnore(rel) ?? lexicallyCovered(rel);
  const dirs = [stateDir.rel, wavesDir.rel]
    .map(ignoreKey)
    // Drop a dir nested inside another of the set: ignoring the parent covers it.
    .filter((rel, _, all) => !all.some((other) => other !== rel && rel.startsWith(`${other}/`)))
    .filter((rel, index, all) => all.indexOf(rel) === index);
  const wanted = dirs.filter((rel) => !covered(rel));
  /** @param {string[]} rels @returns {string} */
  const entryBlock = (rels) =>
    '# cc-autopilot sprint state (operational; must stay out of wave commits)\n' +
    rels.map((rel) => `${rel}/\n`).join('');
  // The guard newline keeps a no-trailing-newline existing file from fusing its last line with
  // the comment header; appendFileSync creates the file when absent.
  const guard = existing !== null && !existing.endsWith('\n') ? '\n' : '';
  // The wanted entries that survive the post-append verification below (all of them where git
  // cannot re-adjudicate: the lexical-fallback path keeps its historical append-and-trust shape).
  let appended = wanted;
  if (wanted.length) {
    appendFileSync(GITIGNORE, `${guard}${entryBlock(wanted)}`);
    // Convergence guard: an EOF append outranks only rules in this same file and in the
    // lower-precedence sources (info/exclude, the excludes file). A .gitignore DEEPER in the
    // tree (say notes/.gitignore holding `!sprint/`) outranks the root file entirely, so there
    // no root-level entry can ever take effect, and blindly keeping one would re-append another
    // futile copy on every init run (the rules verdict never flips). Re-ask git and WITHDRAW any
    // entry that did not take effect, warning instead: removing the deeper rule is the
    // consumer's call, not init's. A null re-probe (git vanished mid-run) keeps the entry, the
    // same trust the fallback path extends.
    const futile = wanted.filter((rel) => rulesIgnore(rel) === false);
    if (futile.length) {
      appended = wanted.filter((rel) => !futile.includes(rel));
      const restored = appended.length
        ? `${existing ?? ''}${guard}${entryBlock(appended)}`
        : existing;
      // restored === null means init created the file just now and nothing effective remains in
      // it: remove it again so a re-run starts from the same pre-init state.
      if (restored === null) rmSync(GITIGNORE, { force: true });
      // Atomic, unlike the appends above: this is the one path that REWRITES the user's whole
      // .gitignore (pre-existing rules included), so a crash mid-write must not truncate it.
      // writeBytesAtomic also resolves the file's physical identity first, which matters here:
      // a consumer's .gitignore may be a symlink into a dotfiles repo (appendFileSync above
      // followed it), and the restore must land in the referent with the link intact, not
      // replace the link with a regular file and strand the withdrawn entry in its old target.
      else writeBytesAtomic(GITIGNORE, restored);
      for (const rel of futile)
        note(
          warned,
          `${rel}/ is still not ignored even with a root .gitignore entry: a .gitignore deeper ` +
            `in the tree outranks it, so the entry was withdrawn (it could never take effect). ` +
            `Remove the deeper rule and re-run init; the sprint loop wedges while the state dir is trackable.`,
        );
    }
  }
  if (appended.length) {
    note(
      existing === null ? created : refreshed,
      `.gitignore (+ ${appended.map((rel) => `${rel}/`).join(', ')}: the sprint state dir must never enter a wave commit)`,
    );
  } else if (wanted.length === 0) {
    note(skipped, '.gitignore (sprint state dir already ignored)');
  }

  // Rules coverage is necessary but not sufficient: git never ignores a path already in the
  // index, so files committed (or staged) beneath the state dir defeat every ignore rule and put
  // the consumer straight into the CHECKPOINT-residue wedge described above. Untracking rewrites
  // what the next commit contains, a call only the consumer can make, so init warns instead of
  // silently reporting the ignore as in force. Detection is the two probes' divergence: the
  // index is the only input --no-index removes, so rules-say-ignored plus git-says-not-ignored
  // means tracked files beneath. (Outside a repo both probes answer null and no warning fires.)
  for (const rel of dirs)
    if (rulesIgnore(rel) === true && gitIgnores(rel) === false)
      note(
        warned,
        `${rel}/ is gitignored but git already tracks files beneath it, which defeats any ` +
          `ignore rule; untrack them (git rm -r --cached ${rel}) or the sprint loop wedges at ` +
          `BASELINE/CHECKPOINT.`,
      );
  // The last probe has run; drop the probes' staged blank-config dir (a crash before this line
  // leaks one empty temp dir, which the OS owns).
  probes.dispose();
}

const board = scaffoldTarget('board');
// A hand-edited paths.board outside paths.stateDir passes repoPathProblem, so scaffoldTarget still
// resolves it, but the gitignore block only covers stateDir/wavesDir: the board would land
// untracked-but-visible and wedge the loop's BASELINE porcelain assert every wave. The doctor
// refuses this later (stateDirContainmentProblem over LIVE_STATE_PATH_KEYS), but without this warn
// init's own green "created" summary would misreport a wedging layout as ready. Best-effort warn,
// never a failure, matching init's contract; silent (null) when either path is absent/malformed,
// since those defects are already named under their own key by the doctor.
const boardOutsideState = isPlainObject(liveConfig['paths'])
  ? stateDirContainmentProblem(
      'board',
      liveConfig['paths']['board'],
      liveConfig['paths']['stateDir'],
    )
  : null;
if (boardOutsideState) note(warned, boardOutsideState);
if (existsSync(board.abs)) {
  note(skipped, `${board.rel} (already exists; left untouched)`);
} else {
  // An empty, ready-to-run board in the board.schema.md shape. starterBoard (board-io.mjs) is the
  // single owner of that shape, shared with the self-test harness, so the installed board and the
  // tested board cannot drift; the sprint/branch come from the config that governs the board.
  // writeJSONAtomic (fs-io.mjs) stages to a sibling tmp then renames, so a crash mid-write can
  // never leave a half-written board.json the existsSync guard above would then re-skip as
  // "already exists" instead of healing. Same serialization the engine's board writers use.
  mkdirSync(dirname(board.abs), { recursive: true });
  writeJSONAtomic(board.abs, starterBoard(configString('sprint'), configString('branch')));
  note(created, `${board.rel} (empty starter board)`);
}

// ── success summary + next steps ──────────────────────────────────────────────────────
console.log(`\ncc-autopilot scaffolded into ${CWD}\n`);
/** @type {Array<[string, string, string[]]>} */
const summarySections = [
  ['Created:', '+', created],
  ['Refreshed:', '~', refreshed],
  ['Skipped (safe to re-run):', '·', skipped],
  // Last so it sits nearest the next-steps text; advisory only (init still exits 0): the doctor
  // is the gate that refuses to run a wedged setup.
  ['Needs attention:', '!', warned],
];
for (const [header, bullet, items] of summarySections) {
  if (items.length === 0) continue;
  console.log(header);
  for (const m of items) console.log(`  ${bullet} ${m}`);
}

const modeHint =
  suggested === 'visual'
    ? 'This looks like a front-end app, so set "mode": "visual" (verify by rendering in a browser).'
    : suggested === 'code'
      ? 'This looks like a CLI/library, so set "mode": "code" (verify by running the gate suite, no browser).'
      : 'Set "mode": "visual" (browser-rendered verify) or "code" (gate-suite verify); leave it "auto" to let the doctor detect.';

// clients.mjs owns the step-1 on-ramp text (the plugin install), so init carries no client
// wording of its own.
console.log(`
Next steps:
${onboarding.step1}
  2. Pick a verify mode. ${modeHint}
  3. Fill in cc-autopilot.config.json (required):
       visual mode: sprint, branch, mode, app.url, app.start, panel.
       code mode:   sprint, branch, mode, sourceDir, code.surfaces, gates, panel.
     bar and doctrine ship a sensible STARTER default so the loop runs out of the box; author
     your own for a project-specific quality standard (the doctor nudges you until you do).
  4. Run the doctor to validate your config (it prints the resolved mode + reason):
       node cc-autopilot/scripts/check-config.mjs
  5. Visual mode only: start your dev server (whatever app.start points at). Code mode needs no server.
  6. Run the skill in Claude Code:
       /cc-autopilot

Heads up on git: this scaffold adds the whole vendored engine (the cc-autopilot/ tree of
scripts, judge agents, workflows, and docs) plus cc-autopilot.config.json, so your next
\`git status\` will show a large batch of new files. That is expected: the engine is meant to
be committed into your repo so the loop reproduces on other machines and in CI. The sprint's
operational state (notes/sprint/) is gitignored and stays out of your commits. The first
\`/cc-autopilot\` run commits this scaffold for you as one onboarding commit before wave 1;
commit it yourself first if you prefer.
`);

process.exit(0);
