// @ts-check
// selftest-harness.mjs: the one assertion + consumer-scaffold kit both selftest suites run on.
//
// selftest.mjs proves the end-to-end adoption path; selftest-coverage.mjs pins per-module
// behavior. Both build throwaway consumers under one temp root and assert through this shared
// surface (ok/bad/run/runFail/expect*/block/scaffold + the standard fixtures), so the suites
// cannot drift on how a consumer is laid out or how a check is counted. Each suite process
// owns one temp root; finish() prints the summary, sets the exit code, and removes it.

import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE_DIRS, ENGINE_DOCS, ENGINE_ROOT, makeEngineCopyFilter } from './engine.mjs';
import { starterBoard } from './board-io.mjs';
import { errorMessage } from './errors.mjs';

// Re-export the board-io starter so both suites build their board fixtures off the ONE runtime
// shape (starterBoard(sprint, branch)) instead of re-typing the object literal per file; a field
// added to the board shape lands in every fixture through this single import.
export { starterBoard };

// The engine repo root: the source every scaffolded consumer copies its engine from. An alias of
// engine.mjs's ENGINE_ROOT (the one owner of the root spelling), re-exported under the name the
// suites read.
export const ENGINE = ENGINE_ROOT;

// The two file readers every suite leans on, owned here so the byte-identical copies can't drift.
// readJson parses a JSON file; exampleConfig loads the shipped visual example config from ENGINE
// (the adoption path's subject), which several blocks scaffold consumers from. Unlike fs-io's
// readJSON (unknown; runtime callers must narrow), this test reader returns `any` on purpose:
// every file it reads is suite-authored fixture output, and the suites dot-access board and
// receipt fields freely, casting to Board inline only where the narrowing buys real checking.
/** @param {string} p @returns {any} */
export const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
/** @returns {Record<string, any>} */
export const exampleConfig = () => readJson(join(ENGINE, 'cc-autopilot.config.example.json'));
// readJson's write-side twin, the one JSON fixture writer: 2-space indent + trailing newline, the
// exact serialization the engine's writers (fs-io writeJSONAtomic) emit, so fixture files stay
// byte-compatible with engine-written ones. Fixture sites that deliberately write a DIFFERENT
// shape (compact one-liners, no trailing newline, invalid JSON) are negative controls and must
// keep their own writeFileSync instead of this helper.
/** @param {string} p @param {unknown} obj @returns {void} */
export const writeJson = (p, obj) => writeFileSync(p, JSON.stringify(obj, null, 2) + '\n');
// The suite's temp root; every scaffolded consumer lives under it, finish() removes it.
export const root = mkdtempSync(join(tmpdir(), 'cc-autopilot-selftest-'));

// Simulate the durable end-state of `wave-state.mjs claim` for tests that drive gen-fix-batch
// directly. The real flow always claims first (orchestrator.md, DISPATCH FIX): claim writes
// currentBatch AND locks exactly that component on the board as one transaction, and
// gen-fix-batch refuses a batch the board's locks do not back (the stale-batch guard). A test
// that skips the real claim must stamp both artifacts, or it exercises an impossible state.
/** @param {string} consumerDir @param {number} wave @param {string[]} cardIds */
export function fixtureClaim(consumerDir, wave, cardIds) {
  // Paths derive from STD_PATHS (the one owner of the scaffolded state layout), never re-typed:
  // a retuned layout must move these fixture writes with it in the same edit.
  const boardPath = join(consumerDir, STD_PATHS.board);
  const board = readJson(boardPath);
  board.locks = cardIds.map((cardId) => ({
    cardId,
    agent: 'fix-worker',
    since: '2026-01-01T00:00:00.000Z',
  }));
  writeJson(boardPath, board);
  writeJson(join(consumerDir, STD_PATHS.currentBatch), { wave, cardIds });
}
// Backstop for exits that bypass the suite's finally (e.g. the async EPIPE 'error' event when
// stdout is a closed pipe): 'exit' handlers still run there, so the root never litters tmpdir.
process.on('exit', () => rmSync(root, { recursive: true, force: true }));

// The canonical engine copy every consumer is scaffolded FROM: ENGINE's scripts/, workflows/, and
// agents/ trees plus the ENGINE_DOCS set, minus the test-only files (isEngineTestFile) and the
// installer-only node_modules/.git/.claude-plugin (the exact payload init.mjs vendors). It is built
// ONCE, lazily on the first scaffold(), into a dot-prefixed dir under the suite root (no scaffold
// name is dot-prefixed, so it never collides with a consumer). Without it, every scaffold() re-copied
// ENGINE's whole unfiltered scripts/ (~575 KB, half of it the selftest*.mjs files a consumer never
// runs) plus workflows/ and agents/, ~80 times per suite run; copying from this filtered tree instead
// drops both the redundant volume and the test-file bloat. Each consumer still gets its OWN cpSync'd
// copy from here, so a test that mutates its engine copy stays isolated from every other consumer.
const ENGINE_CANONICAL = join(root, '.engine');
let _canonicalBuilt = false;
/** @returns {string} the canonical filtered engine tree, built on first call */
function canonicalEngine() {
  if (!_canonicalBuilt) {
    // The SAME payload spec init.mjs vendors, read from its owner (engine.mjs ENGINE_DIRS +
    // makeEngineCopyFilter, rooted at ENGINE exactly as init roots it at its own engine root):
    // the suites certify the exact tree a consumer receives, so the two copiers must not each
    // hand-type the dirs list or the test-only/installer-only filter.
    const engineCopyFilter = makeEngineCopyFilter(ENGINE);
    for (const d of ENGINE_DIRS)
      cpSync(join(ENGINE, d), join(ENGINE_CANONICAL, d), {
        recursive: true,
        filter: engineCopyFilter,
      });
    for (const f of ENGINE_DOCS) cpSync(join(ENGINE, f), join(ENGINE_CANONICAL, f));
    _canonicalBuilt = true;
  }
  return ENGINE_CANONICAL;
}

let passed = 0;
let failed = 0;

/** @param {string} label @returns {void} */
export function ok(label) {
  passed += 1;
  console.log(`  ✓ ${label}`);
}

/** @param {string} label @param {string} [detail] @returns {void} */
export function bad(label, detail) {
  failed += 1;
  console.error(`  ✗ ${label}${detail ? `: ${detail}` : ''}`);
}

// execFileSync throws a child_process error carrying the subprocess status/stdout/stderr
// (strings under encoding:'utf8'); TS sees a thrown value as `unknown`, so cast through the
// structural shape the helpers below read.
/** @param {unknown} error @returns {{ status?: number | null; stdout?: unknown; stderr?: unknown }} */
const execFailure = (error) =>
  /** @type {{ status?: number | null; stdout?: unknown; stderr?: unknown }} */ (error);

/** @param {unknown} e @returns {string} */
const execErr = (e) => {
  const x = execFailure(e);
  return String(x.stderr || x.stdout || (e instanceof Error ? e.message : e));
};

// The one spawn both assertion runners share: run() and runFail() differ ONLY in how they
// interpret the exit (ok on 0 vs ok on non-zero), so the invocation itself (cwd, env merge,
// encoding, stdio triple) lives once here and cannot drift between them. Throws exactly what
// execFileSync throws; each caller owns its ok/bad reading of the outcome.
/** @param {string} cmd @param {string[]} args @param {string} cwd @param {NodeJS.ProcessEnv} [env] @returns {string} the child's stdout */
const execCaptured = (cmd, args, cwd, env) =>
  execFileSync(cmd, args, {
    cwd,
    // Merge over the parent env instead of passing the caller's object raw: execFileSync's
    // `env` REPLACES the child environment, so a partial override ({ MY_FLAG: '1' }) would
    // strip PATH/HOME and surface as an opaque spawn failure blamed on the script under test.
    env: env ? { ...process.env, ...env } : undefined,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

/**
 * Run a command expected to exit 0: ok(label) and return its stdout, or bad(label) with the
 * captured diagnostics and return ''.
 * @param {string} label
 * @param {string} cmd
 * @param {string[]} args
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function run(label, cmd, args, cwd, env) {
  try {
    const out = execCaptured(cmd, args, cwd, env);
    ok(label);
    return out;
  } catch (e) {
    bad(label, execErr(e));
    return '';
  }
}

/**
 * Run a command expected to exit non-zero (a guardrail firing); never throws. ok(label) on a
 * non-zero exit; bad(label) when the command exits 0 (the guardrail did not fire) or never ran.
 * Returns { status, out }: the exit status (-1 when the process produced none, so an exact
 * `expectEq(status, 1)` can never false-pass on a spawn failure) and the merged stdout+stderr
 * for message assertions.
 * @param {string} label
 * @param {string} cmd
 * @param {string[]} args
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ status: number, out: string }}
 */
export function runFail(label, cmd, args, cwd, env) {
  try {
    const out = execCaptured(cmd, args, cwd, env);
    bad(label, `expected a non-zero exit, got 0\n${out}`);
    return { status: 0, out };
  } catch (e) {
    const x = execFailure(e);
    const out = `${x.stdout || ''}${x.stderr || ''}`;
    if (typeof x.status === 'number' && x.status !== 0) {
      ok(label);
      return { status: x.status, out };
    }
    bad(label, `command did not run to an exit status: ${execErr(e)}`);
    return { status: -1, out };
  }
}

// Run fn() and describe how it terminated: { threw, msg, code } where code is the thrown value's
// own `code` property coerced to a string (or '' when it has none). The `'code' in error` guard is
// load-bearing: a plain `String(error.code)` reads a property off the thrown value, which itself
// throws a TypeError inside this catch when the value is null/undefined, turning a clean "did it
// throw?" probe into a crash. Both suites capture typed engine errors (MODE_UNRESOLVED,
// MANAGER_LOCK_HELD) through this, so the guard keeps a throw-null case reporting instead of
// re-throwing.
/** @param {() => unknown} fn @returns {{ threw: boolean, msg: string, code: string }} */
export function capture(fn) {
  try {
    fn();
    return { threw: false, msg: '', code: '' };
  } catch (error) {
    return {
      threw: true,
      msg: errorMessage(error),
      code:
        typeof error === 'object' && error !== null && 'code' in error
          ? String(/** @type {{ code?: unknown }} */ (error).code)
          : '',
    };
  }
}

// Setup, not an assertion: this git helper PREPARES a fixture tree. Routing setup commands
// through the harness run() would record a failure and return '' WITHOUT stopping, so a failed
// preparation lets a block's later asserts run against a wrongly-prepared tree and pass for the
// wrong reason (the suite still goes red, but on a misleading downstream check). A throw aborts
// the block at the real failure; block() catches it and reports the crash. Returns stdout for
// setups that read it (rev-parse baselines).
/** @param {string} dir @param {string[]} args @returns {string} the command's stdout */
export function git(dir, args) {
  try {
    return execCaptured('git', args, dir);
  } catch (e) {
    throw new Error(`setup: git ${args.join(' ')} failed in ${dir}: ${execErr(e)}`, { cause: e });
  }
}

// Track-without-commit fixture: `git init` + `git add -A`, for suites exercising code paths
// that only need tracked (or --untracked-visible) files with no baseline commit (check-wired's
// grep scope). Owned here beside gitInitCommit so a fixture hardening (the autocrlf class that
// motivated collapsing the per-suite init identities) lands once for every suite.
/** @param {string} dir @returns {void} */
export function gitTrack(dir) {
  git(dir, ['init', '-q']);
  git(dir, ['add', '-A']);
}

// The one git baseline fixture: init a repo, set a deterministic identity, pin core.autocrlf off,
// stage everything, and commit a baseline. THROWS on any failure (via the setup git() above) so a
// silent git-setup failure can never poison the downstream assertions that assume a real toplevel
// with HEAD (component-scope snapshots, restore-based reverts). core.autocrlf=false is harmless
// where a suite doesn't restore, and load-bearing where it does: under a machine-level
// core.autocrlf=true (the Windows runners) a `git restore --source` smudges LF fixtures to CRLF
// and leaves the paths permanently porcelain-dirty. The identity string is arbitrary (no
// assertion pins it), so all three former per-suite identities collapse to one here.
/** @param {string} dir @returns {void} */
export function gitInitCommit(dir) {
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 'autopilot@selftest']);
  git(dir, ['config', 'user.name', 'autopilot-selftest']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'baseline']);
  // Align HEAD to the consumer's config.branch when the fixture carries one: `wave-state.mjs
  // claim` machine-refuses a checkout that differs from config.branch, and `git init`'s default
  // branch name is machine-dependent (init.defaultBranch), so without this every CLI-level claim
  // would refuse on any runner whose default is not the fixture's branch. checkout -B is
  // create-or-reset at HEAD (platform-neutral, a no-op rename when the names already match). A
  // missing or deliberately malformed config, or one without a usable branch, keeps the ambient
  // default: those fixtures never claim.
  /** @type {unknown} */
  let branch;
  try {
    branch = JSON.parse(readFileSync(join(dir, 'cc-autopilot.config.json'), 'utf8'))?.branch;
  } catch {
    branch = undefined;
  }
  if (typeof branch === 'string' && branch.trim() !== '')
    git(dir, ['checkout', '-q', '-B', branch]);
}

// A throwaway loopback HTTP listener for the app.url reachability probe (verify-judges.mjs):
// any response counts as up (reachability, not health), so the body is irrelevant. It MUST live
// in its own child process: the suites spawn the script under test with execFileSync, which
// blocks this process's event loop for the whole probe, so an in-process listener could accept
// the TCP handshake but never RESPOND, and every probe against it would eat the full fetch
// timeout and fail. Loopback-only and port-0 (the OS picks a free port), so it is
// platform-neutral and cannot collide across suites. Callers scaffold their consumer with `url`
// and MUST `await close()` before the block ends; the child also self-exits when its stdin ends
// (this process died), so a crashed suite cannot leak a listener. A probe-refusal fixture gets
// its dead URL the same way: listen, record the URL, close, then probe the now-unbound port.
/** @returns {Promise<{ url: string, close: () => Promise<void> }>} */
export async function listenLoopback() {
  const child = spawn(
    process.execPath,
    [
      '-e',
      "const srv = require('node:http').createServer((_req, res) => res.end('ok'));" +
        "srv.listen(0, '127.0.0.1', () => console.log(srv.address().port));" +
        "process.stdin.resume(); process.stdin.on('end', () => process.exit(0));",
    ],
    { stdio: ['pipe', 'pipe', 'ignore'] },
  );
  const stdout = child.stdout;
  if (!stdout) throw new Error('listenLoopback: the listener child has no stdout pipe');
  // The child prints its bound port once listening; that first line is the readiness signal.
  const [firstChunk] = await once(stdout, 'data');
  return {
    url: `http://127.0.0.1:${String(firstChunk).trim()}`,
    close: async () => {
      child.kill();
      await once(child, 'exit');
    },
  };
}

// Render a value for a failure message, capped so a byte-identity miss on a whole generated
// file cannot flood the log.
/** @param {unknown} v @returns {string} */
const show = (v) => {
  // JSON.stringify returns undefined for a function/symbol value; String() covers those.
  const s = v === undefined ? 'undefined' : (JSON.stringify(v) ?? String(v));
  return s.length > 400 ? `${s.slice(0, 400)}...[${s.length} chars]` : s;
};

/**
 * Assert equality: Object.is for primitives, JSON round-trip for arrays/objects.
 * @param {string} label @param {unknown} got @param {unknown} want @returns {boolean}
 */
export function expectEq(label, got, want) {
  const same =
    Object.is(got, want) ||
    (typeof got === 'object' &&
      got !== null &&
      typeof want === 'object' &&
      want !== null &&
      JSON.stringify(got) === JSON.stringify(want));
  if (same) ok(label);
  else bad(label, `got ${show(got)}, want ${show(want)}`);
  return same;
}

/**
 * Assert a regex matches the (string-coerced) value.
 * @param {string} label @param {unknown} got @param {RegExp} regex @returns {boolean}
 */
export function expectMatch(label, got, regex) {
  const text = typeof got === 'string' ? got : String(got);
  if (regex.test(text)) {
    ok(label);
    return true;
  }
  bad(label, `${regex} did not match:\n${text}`);
  return false;
}

/**
 * Assert fn() throws synchronously with a message matching regex.
 * @param {string} label @param {() => unknown} fn @param {RegExp} regex @returns {boolean}
 */
export function expectThrows(label, fn, regex) {
  /** @type {unknown} */
  let returned;
  try {
    returned = fn();
  } catch (e) {
    const msg = errorMessage(e);
    if (regex.test(msg)) {
      ok(label);
      return true;
    }
    bad(label, `threw, but ${regex} did not match: ${msg}`);
    return false;
  }
  const thenable =
    typeof returned === 'object' &&
    returned !== null &&
    typeof (/** @type {{ then?: unknown }} */ (returned).then) === 'function';
  bad(label, thenable ? 'fn returned a promise; expectThrows is synchronous' : 'did not throw');
  return false;
}

/**
 * Run one named suite section, timing it. SELFTEST_BLOCK=<name>[,<name>...] runs only the named
 * sections (unset runs everything). A crash inside fn counts as one failed check instead of
 * aborting the suite, so every other section still reports.
 * @param {string} name @param {() => void | Promise<void>} fn @returns {Promise<void>}
 */
export async function block(name, fn) {
  const only = process.env['SELFTEST_BLOCK'];
  if (
    only &&
    !only
      .split(',')
      .map((part) => part.trim())
      .includes(name)
  ) {
    console.log(`── block ${name}: skipped (SELFTEST_BLOCK=${only})`);
    return;
  }
  console.log(`── block ${name}`);
  const started = Date.now();
  try {
    await fn();
  } catch (e) {
    bad(`block ${name} crashed`, e instanceof Error ? (e.stack ?? e.message) : String(e));
  }
  console.log(`── block ${name}: ${Date.now() - started} ms`);
}

// config.mjs loadEnv() resolves BOARD/BOARD_ARCHIVE/CURRENT_BATCH/TRIAGE_INPUT/STATE_DIR eagerly
// on its first call via pathOf(), which throws if any key is unset. Every scaffolded config
// therefore needs the full paths block so any engine script's env load succeeds and its own
// logic runs.
export const STD_PATHS = {
  stateDir: 'notes/sprint',
  board: 'notes/sprint/board.json',
  boardArchive: 'notes/sprint/board.archive.json',
  currentBatch: 'notes/sprint/current-batch.json',
  triageInput: 'notes/sprint/triage-input.json',
};

// Absolute path under a scaffolded consumer's state dir, derived from STD_PATHS (the one owner
// of the scaffolded layout): statePath(dir) is the state dir itself; extra segments join under
// it. The suites must never re-type the 'notes/sprint' layout per call site: a retuned layout
// would otherwise be a ~50-edit sweep whose missed sites false-pass every existsSync-negation
// assertion.
/** @param {string} dir @param {...string} parts @returns {string} */
export const statePath = (dir, ...parts) => join(dir, STD_PATHS.stateDir, ...parts);

// The one board-fixture writer, built off starterBoard (the runtime owner of the empty-board
// shape) through writeJson (the engine serialization): `extra` overrides the top-level fields a
// case cares about (sprint/branch, cursor, locks, log), and `cards` is spread LAST so a fixture's
// card list always wins. Cards stay unknown[] so fixtures can model malformed/id-less boards. A
// field added to the board shape lands in every fixture through starterBoard, never a re-typed
// literal; a fixture that must OMIT a field starterBoard supplies (a deliberately malformed
// board) deletes the key after spreading, or keeps its own raw write as a negative control.
// sprint/branch default to the neutral 'inv' placeholder: no engine code reads board.sprint or
// board.branch (only config.sprint is validated), so fixtures stay valid without matching their
// scaffold's config; a case that asserts on either passes them via `extra`.
/** @param {string} dir @param {unknown[]} cards @param {Record<string, unknown>} [extra] @returns {void} */
export const writeBoard = (dir, cards, extra = {}) =>
  writeJson(join(dir, STD_PATHS.board), { ...starterBoard('inv', 'inv'), ...extra, cards });

// The code-mode panel + routing config reused across code-mode checks. Seats are drawn from the
// bundled judges so they resolve; panelArbiter is in the panel (a verify:"panel" card pulls it as
// an advisory SOURCE read in code mode). gates AND verifyGates are present so the doctor's
// "there must be a verdict source" requirement is met and the gate-suite checks read a real
// command set.
export const CODE_CONFIG = {
  sprint: 'cli-sprint',
  branch: 'cli-sprint',
  mode: 'code',
  sourceDir: 'src/',
  paths: STD_PATHS,
  code: { surfaces: ['cli', 'lib:parser'] },
  exercise: 'node dist/cli.js --help',
  gates: { build: "node -e 'process.exit(0)'", test: "node -e 'process.exit(0)'" },
  verifyGates: { test: "node -e 'process.exit(0)'" },
  bar: 'The code-quality + API-ergonomics standard.',
  panel: {
    audit: ['software-engineer', 'systems-simplifier', 'product-distiller', 'english-professor'],
    generate: ['software-engineer', 'systems-simplifier', 'product-distiller'],
  },
  verifyRouting: {
    panelArbiter: 'product-distiller',
    byFile: [{ match: ['test', 'spec'], seat: 'software-engineer' }],
  },
};

// A consumer in CODE shape: a `bin` (CLI signal) + build/test scripts, so the package stays a
// faithful CLI shape even when the config sets mode explicitly.
export const CODE_PKG = {
  name: 'my-cli',
  version: '1.0.0',
  bin: { 'my-cli': './dist/cli.js' },
  scripts: { build: 'tsc', test: 'node --test' },
};

// The vendored engine-script layout has ONE owner: a consumer's engine script lives at
// <dir>/cc-autopilot/scripts/<name>. scaffold()'s S accessor and importEngine both derive from
// this helper, so a relocated vendor layout is a one-line change here, not a per-suite sweep.
/** @param {string} dir @param {string} script @returns {string} */
const engineScript = (dir, script) => join(dir, 'cc-autopilot', 'scripts', script);

// In-process import of a consumer's vendored engine module: the suites import from the consumer
// COPY (never the engine source) so the copied tree is what's exercised. Takes the consumer DIR,
// not the scaffold object, because some importing consumers are hand-built dirs scaffold() never
// laid out; scaffold consumers pass c.dir.
/** @param {string} dir @param {string} script @returns {Promise<any>} */
export const importEngine = (dir, script) => import(pathToFileURL(engineScript(dir, script)).href);

// scaffold(name, {config, pkg, src}) lays out <root>/<name>/ as a consumer: the engine under
// cc-autopilot/ (scripts + workflows + the doc set the doctor reads, agents/ included so panel
// seats resolve through the vendored roster exactly as they do post-init), an EMPTY
// .claude/agents/ (a real consumer has no loose agent copies: the plugin ships the judges into
// the session registry, not the repo; a test that needs a repo override plants its own file via
// src), the standard state dir + starter board, an optional package.json (omit to model a
// non-Node project), and src files (nested paths supported).
// Returns { dir, S } where S(script) is the absolute path to an engine script for run()/runFail().
/**
 * @param {string} name
 * @param {{ config: Config | Record<string, unknown>, pkg?: Record<string, unknown>, src?: Record<string, string> }} opts
 * @returns {{ dir: string, S: (s: string) => string }}
 */
export function scaffold(name, { config, pkg, src = {} }) {
  const dir = join(root, name);
  const CANON = canonicalEngine();
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, STD_PATHS.stateDir, 'waves'), { recursive: true });
  mkdirSync(join(dir, '.claude', 'agents'), { recursive: true });
  // Copy each consumer's engine FROM the canonical filtered tree, not ENGINE: the same payload
  // init vendors (the full ENGINE_DIRS trees, agents/ included, plus the ENGINE_DOCS set under
  // cc-autopilot/), already stripped of the test-only files, and each consumer still gets its
  // own independent copy so a test may mutate its engine tree without touching another
  // consumer's. The vendored agents/ tree is load-bearing: the doctor's roster reads (the
  // vendored seat dir, the non-seatable meta set) resolve through it, so omitting it would
  // certify a tree that differs from the one init installs. NOTHING lands in .claude/agents/:
  // a real consumer's judges live in the plugin's session registry (dispatched namespaced, the
  // seatAgentTypes contract), and planting loose copies here once modeled that wrong, hiding
  // the bare-stem dispatch failure every live plugin install actually hit.
  for (const d of ENGINE_DIRS)
    cpSync(join(CANON, d), join(dir, 'cc-autopilot', d), { recursive: true });
  for (const f of ENGINE_DOCS) cpSync(join(CANON, f), join(dir, 'cc-autopilot', f));
  writeJson(join(dir, 'cc-autopilot.config.json'), config);
  if (pkg) writeJson(join(dir, 'package.json'), pkg);
  for (const [rel, body] of Object.entries(src)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  // The board-io starter board is the single source for the empty-board shape (sprint 'inv',
  // branch 'inv' as every scaffolded consumer used before), serialized through writeJson (the
  // same 2-space + trailing newline way the engine writes boards). The path derives from
  // STD_PATHS, the one owner of the scaffolded state layout the suites join against.
  writeJson(join(dir, STD_PATHS.board), starterBoard('inv', 'inv'));
  return { dir, S: (s) => engineScript(dir, s) };
}

/**
 * Print the suite summary, set the process exit code, and remove the temp root. Call it once,
 * in a finally, so the root is removed even when the suite body throws.
 * @returns {void}
 */
export function finish() {
  rmSync(root, { recursive: true, force: true });
  const total = passed + failed;
  if (failed) {
    console.error(`\n✗ FAILED: ${failed} of ${total} checks failed.`);
    process.exitCode = 1;
  } else {
    console.log(`\n✓ passed: all ${total} checks green.`);
    process.exitCode = 0;
  }
}
