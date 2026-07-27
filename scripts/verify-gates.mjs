#!/usr/bin/env node
// @ts-check
// verify-gates.mjs: the code-mode per-component verdict (visual mode verifies each card through
// the browser; that has no analogue without a rendered surface). Runs the project's gate suite at
// the repo root and turns its exit code into the keep/revert signal: green keeps the whole
// component, red reverts its file set vs $BASE and re-queues its cards. It joins the verdict gates
// via the shared config-core.mjs gateCmd(); when verifyGates is unset this is byte-for-byte the command
// the fix worker ran (an authored verifyGates intentionally makes it stricter or leaner: see the
// verdict-source note below). Its added signal over the worker's own green bar is cross-component
// integration breakage that surfaces once independently-fixed components coexist.
//
// Verdict source = resolveVerdictGates(CONFIG) = config.verifyGates ?? config.gates ?? DEFAULT_GATES
// (verifyGates lets a project use a stricter or leaner verdict set than the worker's green-bar
// precondition). The DEFAULT_GATES floor is load-bearing: when both gate maps are unset the worker
// bakes DEFAULT_GATES, so the verdict must too; otherwise it would run an empty command and revert
// work that passed the worker's own green bar. gateCmd's filter(Boolean) drops any unset key so a
// missing gate never becomes `undefined &&` in the command.
//
// Usage (the manager runs this once per component, after the WIRED check, in the keep/revert loop;
// the --baseline form runs once per wave at preflight, on the clean BASE tree: see below):
//   node cc-autopilot/scripts/verify-gates.mjs '<component-cardIds-json>'
//   node cc-autopilot/scripts/verify-gates.mjs --baseline
//   exit 0 = gates green, keep the component; exit 1 = PROVEN red: the suite itself ran to
//   completion and failed a gate, revert + re-queue;
//   exit 2 = the gate could not run to completion, so it was never proven green OR red and the
//   verdict is UNKNOWN: the suite hit the config.gateTimeoutMinutes wall (default 30; the wall
//   SIGTERMs the suite's process group and this script does not exit until the group is confirmed
//   dead, escalating to SIGKILL once the grace elapses, so a SIGTERM-trapping grandchild such as
//   a hung dev server cannot outlive the verdict holding its port), OR was
//   killed by a signal before finishing (an OOM-reaped runner, a crashed shell; a forked shell
//   reports these as exit 128+N), OR the gate command itself could not be run by the shell
//   (POSIX reserves 127 command-not-found and 126 found-but-not-executable; cmd.exe's analogue
//   is its single 9009 not-recognized code, honored when it surfaces, though cmd /c often
//   reports a not-found command as a plain exit 1 that necessarily stays red, so this
//   protection is POSIX-first): a typo'd or missing gate command is a config
//   defect, not a red suite; the same codes can propagate from a tool missing deep inside a
//   suite that ran, and they still read UNKNOWN because reverting on them would destroy
//   correct work while a misfiled red only costs a manual look, OR verify-gates itself was
//   interrupted by SIGINT/SIGTERM/SIGHUP (the signal is forwarded to the suite's process
//   group and this script exits 2 only after the group is confirmed dead or SIGKILLed at the
//   grace, never the conventional 130/143 that a reader of the
//   0/1/2 contract could misfile as red), OR the run never started or settled cleanly (a spawn
//   failure, a missing/malformed cardIds arg, a receipt that could not be unlinked or
//   written), OR config resolution itself failed (a bad paths.*, a non-string sourceDir, a
//   malformed gates map) before any gate ran. A config typo is NOT a red gate, so it must NOT
//   revert passing work; the manager keeps the component and fixes the config instead. An exit
//   that bypasses these branches entirely (a SIGKILL or OOM of this script itself) can produce
//   neither mapping, so the manager treats ANY exit other than 0 or 1 as this could-not-run
//   class; exit 1 is the only exit that ever justifies a revert.
//   The card ids name which cards a failure critique should re-queue AND are recorded in the
//   <stateDir>/gate-verdict.json receipt ({ cardIds, pass, tree, at }) that wave-state.mjs accept
//   requires in code mode (accept deletes it on success; checkpoint clears leftovers). `tree` is
//   the working-tree hash at receipt-write time (component-scope.mjs workingTree): accept refuses
//   unless the tree it sees still matches, so the receipt vouches only for the exact bytes the
//   suite ran against, never for whatever tree exists at accept time.
//
// --baseline (in place of the cardIds arg; the flag is not valid JSON, so the two grammars cannot
// collide) is the once-per-wave code-mode preflight proof that the wave's BASE suite is green:
// with a pre-existing red suite every component's verdict comes back red for reasons its worker
// never touched, and the manager bounce-reverts correct work wave after wave with misleading
// critiques. It is the IDENTICAL suite run (verdict source, timeout wall, process-group reaping,
// 0/1/2 exit taxonomy) but it never touches gate-verdict.json (no up-front unlink, no
// writeVerdict): instead it invalidates any previous <stateDir>/baseline-green.json up front and,
// on green ONLY, writes { tree, at } there. That receipt is what wave-state.mjs claim requires
// (presence-only) before any code-mode component may be claimed; checkpoint and reconcile delete
// it, so every wave re-earns it, while accept/requeue leave it standing (mid-wave claims need no
// re-run). Red exits 1 with the failing tail: resolve the baseline first, before any component is
// claimed. Every could-not-run shape exits 2 and writes nothing, exactly as above.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnv, validateConfigOrExit } from './config.mjs';
import { fail, parseJsonArg, resolveOrExit } from './cli.mjs';
import {
  BASELINE_GREEN_FILE,
  DEFAULT_GATE_TIMEOUT_MINUTES,
  finiteConfigNumber,
  resolveVerdictGates,
  gateCmd,
  GATE_VERDICT_FILE,
} from './config-core.mjs';
import { errorMessage } from './errors.mjs';
import { writeJSONAtomic } from './fs-io.mjs';
import { canonicalCardIds, cardIdListProblem } from './wave-state-core.mjs';
import { workingTree } from './component-scope.mjs';

// Resolve the consumer env under resolveOrExit(..., 2), NOT a bare top-level loadEnv(): any
// config-load defect (a paths.* value escaping the repo, a non-string sourceDir, an absent key)
// throws inside loadEnv, and an uncaught throw here would exit 1 with a raw stack. But this
// script's exit 1 means a PROVEN-RED verdict (the manager reverts the component vs $BASE and
// re-queues its cards), so a mere config typo mid-sprint would destroy correctly-fixed work. Exit
// 2 is the could-not-run class instead (the same class the gate-timeout below and check-wired.mjs
// use): the verdict is UNKNOWN, the manager does NOT revert.
const { REPO, CONFIG, STATE_DIR } = resolveOrExit(loadEnv, 2);

// --baseline mode (header above): the flag occupies the cardIds argv slot, and the two grammars
// cannot collide because a cardIds arg is JSON and '--baseline' is not.
const BASELINE = process.argv[2] === '--baseline';

// The receipt this run owns (CONTRACT with wave-state.mjs, filenames owned by config-core.mjs):
// accept in code mode refuses a component unless the gate verdict exists with pass:true and
// cardIds set-equal to the locked component, then deletes it; claim in code mode refuses unless
// the baseline-green receipt exists; checkpoint clears leftovers of both. Each mode invalidates
// ITS OWN receipt up front and never touches the other's: a baseline run must not void a
// component's pending gate verdict, and a component run must not void the wave's baseline (claim
// still consumes it for later components this wave). Every run invalidates before any LATER
// guard can exit: the could-not-run exits below (config validation, the cardIds arg guards) fire
// on re-runs whose tree may have changed since the receipt was written, so exiting through any
// of them with the old receipt standing would leave a stale green pass behind. The one exit that
// can precede the unlink is the loadEnv resolve above (the receipt PATH is not knowable without
// a resolvable config; guessing a state dir would be worse), and that survival is safe by
// construction for the verdict (it binds the working-tree hash, so accept can only consume a
// survivor for the exact bytes the gates actually verified) and acceptable for the baseline (a
// run that cannot even resolve its config changed nothing about whether BASE was proven green).
// The unlink itself maps an fs failure to exit 2 (could-not-run), never an uncaught exit 1 that
// would read as a PROVEN-RED verdict.
const VERDICT_PATH = join(STATE_DIR, GATE_VERDICT_FILE);
const BASELINE_PATH = join(STATE_DIR, BASELINE_GREEN_FILE);
const OWNED_RECEIPT = BASELINE ? BASELINE_PATH : VERDICT_PATH;
try {
  if (existsSync(OWNED_RECEIPT)) unlinkSync(OWNED_RECEIPT);
} catch (e) {
  fail(
    `verify-gates: could not invalidate the previous ${BASELINE ? 'baseline' : 'gate'} receipt at ${OWNED_RECEIPT} (${errorMessage(e)}); the gate did not run, so the verdict is UNKNOWN. Fix the state dir (permissions/space) and re-run.`,
    2,
  );
}

// Long enough to name what broke, short enough to keep the re-queue critique readable.
const FAILURE_TAIL_LINES = 20;

// Type-check EVERY config field before building the gate command, via the shared
// validateConfigOrExit() (config.mjs): the same gate the doctor and both generators run, so the
// checked field set cannot drift per caller. Without it a malformed gates map (e.g. gates.build
// = true) reaches gateCmd unvalidated and silently becomes a no-op shell command instead of a
// pointed doctor-style error. Exit 2 (not the default 1), the same could-not-run mapping the
// loadEnv resolve above uses: a config-validation failure could not run the gate, so its verdict
// is UNKNOWN, never a proven red that reverts passing work.
validateConfigOrExit(CONFIG, 2);

// exit 2 (not 1): a malformed or absent cardIds arg means the gate never ran, the same
// could-not-run class as the config-load and config-validation failures above and
// check-wired.mjs's malformed card arg. This script's exit 1 is a PROVEN-RED verdict that
// reverts the component vs $BASE, and the manager (an LLM emitting this command) can
// realistically mangle or drop the JSON, so an arg error must read as UNKNOWN, never as a red
// that destroys passing work. (cli.mjs's parseJsonArg owns the absent-argv refusal, so no
// `?? '[]'` default here: a forgotten arg once ran the whole suite to a cardIds:[] receipt.)
// A --baseline run has no component and no cardIds, so the whole parse is skipped there.
/** @type {string[]} */
let cardIds = [];
if (!BASELINE) {
  const cardIdsArg = parseJsonArg(process.argv[2], 'verify-gates: the cardIds arg', 2);
  // Reject a valid-JSON-but-wrong-shape arg (an object, a string, an EMPTY array, non-string
  // members) BEFORE any gate runs. A locked component always carries at least one card id, so []
  // is as wrong as an object: letting it through would run the whole suite green and then write a
  // receipt with cardIds:[], which wave-state accept refuses against the locked component: a full
  // gate run wasted on an arg typo, surfaced as a confusing receipt mismatch instead of this
  // pointed line. The id-list rule is wave-state-core.mjs's cardIdListProblem (rejectBlank: this
  // arg is the one site that also refuses whitespace-only ids), NOT a cli.mjs arg helper: see the
  // no-parseJsonArrayArg note beside parseJsonObjectArg for why the array-arg sites keep their
  // parse and message per-site.
  if (cardIdListProblem(cardIdsArg, { rejectBlank: true }) !== null) {
    fail(
      `verify-gates: the cardIds arg must be a non-empty JSON array of unique, non-empty card id strings, got ${JSON.stringify(cardIdsArg)}. The gate did not run; the verdict is UNKNOWN.`,
      2,
    );
  }
  cardIds = /** @type {string[]} */ (cardIdsArg);
}
// Non-empty by the guard above, so `where` always names the ids; a baseline run has no ids, so
// its diagnoses lead with the literal word instead.
const where = BASELINE ? 'baseline' : `component [${cardIds.join(', ')}]`;

// Record the verdict receipt (invalidated up front, right after loadEnv above). Receipt IO says
// nothing about the suite's own verdict, so an fs failure here must not escape as an uncaught
// exit 1 (this script's PROVEN-RED class): a GREEN run whose receipt cannot be written maps to
// exit 2 (accept needs the receipt, so the component is not keep-able yet; the verdict is
// UNKNOWN until the state dir is fixed and the suite re-run), while a RED run's verdict already
// stands on its own (accept only ever consumes pass:true, and the stale receipt is gone), so the
// caller proceeds to its red diagnosis + exit 1 with just a warning here.
/** @param {boolean} pass @returns {void} */
const writeVerdict = (pass) => {
  try {
    // The tree binding, stamped at write time (right after the suite settled): accept refuses
    // unless the tree at accept time still equals this hash AND every wired receipt's tree
    // matches it, so an owned-file edit landing between a green suite and accept can never ship
    // unverified bytes under this receipt. workingTree (component-scope.mjs) hashes through a
    // temp index, so the user's staging area is untouched; its failures (a repo with no commits,
    // a non-toplevel root, a nested repo) land in this same catch, which already maps receipt
    // trouble to the honest class per verdict (green -> exit 2, red -> warn and stand).
    const tree = workingTree(REPO, STATE_DIR);
    mkdirSync(STATE_DIR, { recursive: true });
    writeJSONAtomic(VERDICT_PATH, {
      cardIds: canonicalCardIds(cardIds),
      pass,
      tree,
      at: new Date().toISOString(),
    });
  } catch (e) {
    if (!pass) {
      console.error(
        `⚠ verify-gates: could not record the red verdict receipt at ${VERDICT_PATH} (${errorMessage(e)}); the red verdict below still stands.`,
      );
      return;
    }
    fail(
      `${where}: gate suite green, but the verdict receipt could not be written at ${VERDICT_PATH} (${errorMessage(e)}), so accept cannot consume this pass; the gate could not run to completion and the verdict is UNKNOWN. Fix the state dir (permissions/space) and re-run.`,
      2,
    );
  }
};

// A hung gate must not hang the whole sprint, but timing out is NOT a red verdict either: the
// suite was never proven red, so it maps to exit 2 (gate could not run, verdict UNKNOWN), the
// same could-not-run class check-wired.mjs uses. Generous default; override via
// config.gateTimeoutMinutes for a slower suite. finiteConfigNumber (config-core.mjs, shared with
// reconcile's two numerics) owns the coercion and the default; `positive` because a 0 would
// disable the wall and a negative would crash the runner, neither a meaningful timeout.
const GATE_TIMEOUT_MINUTES = finiteConfigNumber(
  CONFIG['gateTimeoutMinutes'],
  DEFAULT_GATE_TIMEOUT_MINUTES,
  'gateTimeoutMinutes',
  { positive: true },
);

// resolveVerdictGates so the verdict inherits the DEFAULT_GATES floor the worker bakes from: when
// verifyGates is unset this re-runs the same source the worker used (an identical-or-stricter
// command), never an empty one that reverts passing work.
const cmd = gateCmd(resolveVerdictGates(CONFIG)); // the shared gate-pipeline join from config-core.mjs
if (!cmd) {
  // Reachable when the resolved gate map has every value empty: an authored verifyGates (or gates)
  // whose commands are all '' (each empty string passes validateConfig's `of: 'string'` type check,
  // so the doctor does not reject it). The all-UNSET case floors to DEFAULT_GATES and cannot reach
  // here; this is the all-EMPTY case. Exit 2, NOT 1: no gate ran, so the component was never proven
  // red, and this script's exit 1 means a PROVEN-RED verdict that reverts the component vs $BASE and
  // re-queues its cards. Reverting correctly-fixed work because the gates were misconfigured to run
  // nothing is exactly the config-typo-must-not-revert class every other branch here maps to exit 2
  // (the could-not-run/UNKNOWN verdict; the manager keeps the component and fixes the gate config).
  fail(
    `${where}: no gate commands to run (config.verifyGates/gates resolved to all-empty values); the gate could not run, so the verdict is UNKNOWN, not a fail. Set a non-empty gate command or remove the empty entries.`,
    2,
  );
}

// Run the pipeline with spawn in its OWN process group (POSIX; detached sets a new group) so the
// timeout below can reach the suite's GRANDCHILDREN: an exec-style timeout signals only the
// direct shell, orphaning the actual test-runner processes, which then keep ports/locks held so
// the documented "re-run the suite" remediation collides with the orphans and times out again,
// forever. cwd:REPO (not the process cwd; the manager may invoke this from anywhere). shell:true
// because gateCmd is an `a && b && c` pipeline and the shell provides the && operator; this is
// safe because gateCmd is config-authored, not untrusted input. (By contrast, check-wired.mjs is
// shell-free because its input is a card-supplied symbol that must never reach a shell.) Windows
// has no process groups, so the kill there still reaches only the shell (the prior behavior).
// Output is collected with a rolling tail cap: only the failing tail feeds the re-queue
// critique, and a verbose suite must neither misreport as red (the old ENOBUFS hazard) nor bloat
// memory without bound.
const POSIX = process.platform !== 'win32';
// SIGTERM-to-SIGKILL grace. CC_AUTOPILOT_KILL_GRACE_MS is a TEST-ONLY override (the selftest
// pins the escalation with a ~1s grace so a deliberately SIGTERM-trapping fixture does not stall
// the suite 10s); operators tune the wall itself via config.gateTimeoutMinutes, never this.
const KILL_GRACE_MS = (() => {
  const raw = Number(process.env['CC_AUTOPILOT_KILL_GRACE_MS']);
  return Number.isFinite(raw) && raw > 0 ? raw : 10_000;
})();
const KILL_POLL_MS = 50;
const PIPE_DRAIN_GRACE_MS = 1_000;
const TAIL_CAP_BYTES = 4 * 1024 * 1024;

/** @param {number} ms @returns {Promise<void>} */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// After killTree(SIGTERM), this script must NOT exit until the suite's process group is confirmed
// dead: a SIGTERM-trapping grandchild (a hung dev server) survives the group SIGTERM, and any
// escalation left to an unref'd timer is silently discarded the moment this process exits, so the
// orphan keeps its ports and every documented "re-run the suite" remediation collides with it and
// times out again, forever. Poll kill(-pgid, 0) (any refusal, ESRCH included, reads as
// group-empty: the group holds only our own descendants, so EPERM cannot occur) until the group
// empties or `deadline` passes, then SIGKILL the whole group before returning. POSIX-only by the
// same fact that scopes the group kill itself: Windows has no process groups, so the kill there
// still reaches only the shell (the prior, unchanged semantics). Async on purpose: at
// settle time the direct child is already reaped (Node emits 'exit' post-waitpid), so the poll
// observes only genuinely-live group members, and the event loop stays free to reap stragglers.
/** @param {number | undefined} pid @param {number} deadline @returns {Promise<void>} */
const reapSuiteGroup = async (pid, deadline) => {
  if (!POSIX || typeof pid !== 'number') return;
  for (;;) {
    try {
      process.kill(-pid, 0);
    } catch {
      return; // ESRCH: every group member is gone
    }
    if (Date.now() >= deadline) break;
    await sleep(Math.min(KILL_POLL_MS, Math.max(1, deadline - Date.now())));
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // the group emptied between the last poll and the kill
  }
};
/**
 * @returns {Promise<{ status: number|null, signal: NodeJS.Signals|null, timedOut: boolean, spawnError: Error|null, stdout: string, stderr: string }>}
 */
const runGateSuite = () =>
  new Promise((resolvePromise) => {
    const child = spawn(cmd, {
      cwd: REPO,
      shell: true,
      detached: POSIX,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    /** @param {NodeJS.Signals} sig */
    const killTree = (sig) => {
      try {
        if (POSIX && typeof child.pid === 'number') process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        // ESRCH and friends: the group/process is already gone; close settles the result.
      }
    };
    let timedOut = false;
    let interrupted = false;
    // Stamped when the wall forwards SIGTERM: the group reap in settle() measures its
    // SIGKILL-escalation grace from the moment the SIGTERM actually went out, not from settle.
    let termSentAt = 0;
    /** @type {NodeJS.Timeout | undefined} */
    let escalation;
    // Clamp to Node's 2^31-1 ms timer cap: setTimeout OVERFLOWS past it and fires after 1ms, so
    // an operator who "disables" the wall with a huge gateTimeoutMinutes (the script's own
    // raise-the-timeout remediation) would instead kill every suite almost instantly.
    const wallMs = Math.min(GATE_TIMEOUT_MINUTES * 60_000, 2 ** 31 - 1);
    const wall = setTimeout(() => {
      // A suite that already EXITED is not hung, it is draining its pipes (settle waits out the
      // short 'close' grace below, which does not clear this timer): marking it timed-out here
      // would misfile a completed run's real verdict (green included) as could-not-run/UNKNOWN.
      if (child.exitCode !== null || child.signalCode !== null) return;
      timedOut = true;
      termSentAt = Date.now();
      killTree('SIGTERM');
      // A DIRECT CHILD (the shell) that itself traps SIGTERM never emits 'exit', so settle's
      // post-exit group reap would never start: this timer covers exactly that pre-settle
      // window. REF'd on purpose (an unref'd timer here is silently discarded at process exit,
      // the very hole the settle-side reap closes) and cleared in settle, whose reap owns the
      // grandchild escalation from there.
      escalation = setTimeout(() => killTree('SIGKILL'), KILL_GRACE_MS);
    }, wallMs);
    // The detached suite runs in its OWN group, so a Ctrl-C/SIGTERM/SIGHUP delivered to
    // verify-gates no longer reaches it implicitly (under execSync it shared the group):
    // forward the signal to the whole suite group, then exit only once the group is confirmed
    // dead (reapSuiteGroup: poll, then SIGKILL at the grace), or the runner is orphaned holding
    // ports and every re-run collides with it. A bare forward-and-exit had the same hole the
    // wall path had: a SIGTERM-trapping grandchild survived the forward and this process was
    // already gone before any escalation could reach it. `interrupted` parks settle(), so the
    // main flow can never race this handler to a competing "terminated by a signal" diagnosis;
    // this fail is the one exit on the interrupt path. Exit 2, NOT the conventional 130/143:
    // the manager is an LLM reading this exit against the documented 0/1/2 contract, and an
    // undocumented nonzero reads nearest to the PROVEN-RED 1 that reverts correct work. An
    // interrupted suite was never proven green OR red, which is by definition the
    // could-not-run class; the receipt is invalidated up front on every run, so no stale
    // green survives this path either. On win32 process.kill(SIGTERM/SIGHUP) terminates the
    // process without running JS listeners (registering them is harmless there, and the reap
    // is a no-op without POSIX groups), and the handlers stay live through the settle window,
    // so a signal landing after the suite settles still exits 2: the fail-safe keep direction
    // (a green receipt already written is harmless: the manager sees exit 2, and any re-run
    // invalidates the receipt first).
    for (const sig of /** @type {NodeJS.Signals[]} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) {
      process.on(sig, () => {
        interrupted = true;
        killTree(sig);
        void reapSuiteGroup(child.pid, Date.now() + KILL_GRACE_MS).then(() => {
          fail(
            `${where}: interrupted by ${sig} while the gate suite was running (\`${cmd}\`); the signal was forwarded to the suite's process group and the group's death was confirmed (SIGKILL after ${KILL_GRACE_MS}ms if it lingered). The gate did not run to completion, so the verdict is UNKNOWN, not a fail. Re-run when the interruption is resolved.`,
            2,
          );
        });
      });
    }
    /** @param {{ chunks: Buffer[], total: number }} buf @returns {(chunk: Buffer) => void} */
    const keepTail = (buf) => (chunk) => {
      buf.chunks.push(chunk);
      buf.total += chunk.length;
      while (buf.total > TAIL_CAP_BYTES && buf.chunks.length > 1) {
        buf.total -= /** @type {Buffer} */ (buf.chunks.shift()).length;
      }
    };
    const out = { chunks: /** @type {Buffer[]} */ ([]), total: 0 };
    const err = { chunks: /** @type {Buffer[]} */ ([]), total: 0 };
    child.stdout?.on('data', keepTail(out));
    child.stderr?.on('data', keepTail(err));
    /** @type {Error|null} */
    let spawnError = null;
    let settled = false;
    /** @param {number|null} status @param {NodeJS.Signals|null} signal */
    const settle = (status, signal) => {
      // `interrupted` parks the main flow for good: the signal handler above owns the one exit
      // (it must confirm the group's death first), so resolving here would race it to a wrong
      // "terminated by a signal" diagnosis.
      if (settled || interrupted) return;
      settled = true;
      clearTimeout(wall);
      clearTimeout(escalation);
      // Destroy the pipe streams: a leaked grandchild that inherited them would otherwise keep
      // the handles alive past this script's last statement and block process exit.
      child.stdout?.destroy();
      child.stderr?.destroy();
      const result = {
        status,
        signal,
        timedOut,
        spawnError,
        stdout: Buffer.concat(out.chunks).toString('utf8'),
        stderr: Buffer.concat(err.chunks).toString('utf8'),
      };
      // On the timed-out path the direct child settled, but the GROUP may still hold a
      // SIGTERM-trapping grandchild: resolve only after the group is confirmed dead (SIGKILL at
      // the grace, measured from the wall's SIGTERM), so process exit can never discard the
      // escalation the way the old unref'd timer did.
      if (timedOut) void reapSuiteGroup(child.pid, termSentAt + KILL_GRACE_MS).then(() => resolvePromise(result));
      else resolvePromise(result);
    };
    child.on('error', (e) => {
      // A spawn failure (no shell) may never reach 'close'; settle here so the script cannot hang.
      spawnError = e;
      settle(null, null);
    });
    // Settle on 'exit' (the child itself ended), NOT only on 'close': 'close' additionally waits
    // for the stdio pipes to shut, and a leaked grandchild that inherited them (a daemonized dev
    // server the group kill cannot reach once it starts its own session, or any grandchild on
    // Windows) holds them open FOREVER, hanging this script past its own timeout wall, on green
    // suites included. After exit, give the pipes a short drain grace so a normally-exiting
    // suite's tail output still lands, then settle with whatever arrived.
    child.on('exit', (status, signal) => {
      const drain = setTimeout(() => settle(status, signal), PIPE_DRAIN_GRACE_MS);
      child.on('close', () => {
        clearTimeout(drain);
        settle(status, signal);
      });
    });
  });
const suite = await runGateSuite();

if (suite.spawnError) {
  fail(
    `${where}: could not start the gate suite (\`${cmd}\`): ${errorMessage(suite.spawnError)}. The gate could not run, so the verdict is UNKNOWN.`,
    2,
  );
}
// Timed out BEFORE the signal branch: the wall kill itself ends the child by signal, and that
// shape must read as the timeout diagnosis, not a mysterious external kill. By the time this
// fires, settle's group reap has already confirmed the suite's process group dead (or SIGKILLed
// it at the grace), so the re-run remediation cannot collide with a surviving orphan.
if (suite.timedOut) {
  fail(
    `${where}: gate suite did not finish within ${GATE_TIMEOUT_MINUTES} minutes (\`${cmd}\`); its process group has been terminated. The gate could not run to completion, so the verdict is UNKNOWN, not a fail. Investigate the hung gate or raise config.gateTimeoutMinutes.`,
    2,
  );
}
// A suite terminated by a SIGNAL (an OOM-killed test runner, a crashed shell, an operator
// Ctrl-C reaching the child) never ran to completion, so it proved nothing: the same
// could-not-run class as the timeout above, NOT a red verdict. Signal death has TWO shapes
// here because the suite runs under shell:true. If the kill lands on the direct child (a shell
// that exec'd its single command, macOS's sh does this), Node reports status null + the signal
// name. If an intermediate shell SURVIVES its child's signal death (Linux's dash forks), the
// shell exits with the POSIX 128+N convention and the signal slot is null, so a plain
// status!==0 read would misfile an OOM kill as a proven RED and revert a possibly-correct
// component. The shell reserves TWO bands for exits the suite did not choose for itself: 128+N
// for signal death (this branch) and 126/127 for could-not-exec (the next branch), so the red
// branch below only ever sees exit codes a suite chose for itself. POSIX-only: Windows has no
// signal convention and its status codes can exceed 128 legitimately.
const shellSignalDeath = POSIX && suite.status != null && suite.status > 128;
if (suite.status == null || shellSignalDeath) {
  const sigDesc = suite.signal ?? (shellSignalDeath ? `exit ${suite.status}, the shell's 128+N convention for signal ${/** @type {number} */ (suite.status) - 128}` : 'unknown');
  fail(
    `${where}: gate suite was terminated by a signal (${sigDesc}) before completing (\`${cmd}\`); the gate could not run to completion, so the verdict is UNKNOWN, not a fail. Check for an OOM-killed runner or an external kill, then re-run.`,
    2,
  );
}
// The suite's failing tail serves BOTH nonzero diagnoses below: for the could-not-run codes it
// is the shell's own line naming WHICH command was missing or not executable (the actionable
// config fix), and for the red branch it is the failing gate's output that feeds the re-queue
// critique. Capture BOTH streams (not the first truthy one) so a gate that reports failures on
// stdout isn't masked by whitespace-only stderr. (fail() above never returns, so suite.status
// is a non-null number from here down.)
const tail = [suite.stdout, suite.stderr]
  .map((s) => s.trim())
  .filter(Boolean)
  .join('\n')
  .split('\n')
  .slice(-FAILURE_TAIL_LINES)
  .join('\n');
// POSIX shells reserve two small codes for "the command line itself never ran": 127 (the
// command was not found) and 126 (found but not executable). cmd.exe's analogue is its single
// 9009 "not recognized as an internal or external command" code: a point value, never a band,
// which is consistent with (not a contradiction of) the signal-band reasoning above that
// Windows status codes above 128 are legitimate suite exits; that is why only 9009 moves class
// on win32 while 126/127 stay red there. The win32 mapping is BEST-EFFORT, not a guarantee:
// 9009 is cmd.exe's ERRORLEVEL for a not-recognized command, but through this spawn path
// (cmd /d /s /c) windows-latest CI observed cmd itself exiting a generic 1 for a not-found
// command, byte-identical to a red suite, and 1 must stay PROVEN-RED (it is also the universal
// red-suite code), so on Windows a gate typo can still read red; the mapping catches the
// shapes that do surface 9009 (a .bat forwarding ERRORLEVEL, a tool exiting it) and the full
// protection is POSIX-only. A gate command the shell could not even execute is a
// config defect (a typo in config.verifyGates/gates, a tool missing from PATH), NOT a suite
// that PROVABLY RAN to a red verdict, so it maps to the same exit-2 could-not-run/UNKNOWN
// class as every branch above; exit 1 is reserved for a suite that provably ran red. Honest
// ambiguity: the same codes can propagate from DEEP inside a suite that genuinely ran (an npm
// script whose inner tool is missing exits 127, and the outer shell forwards it); they still
// read UNKNOWN by failure-mode asymmetry, because misfiling could-not-run as RED irreversibly
// reverts correct work while misfiling a rare deep red as UNKNOWN only costs the manager an
// investigation. POSIX exit statuses wrap at 8 bits, so 9009 cannot even surface there; 126
// and 127 sit below 128, so this branch never shadows the POSIX signal band above; status 128
// exactly and 1-125 stay PROVEN-RED below. This fires BEFORE writeVerdict(false), so no
// receipt is written on this path, matching every other exit-2 path.
const gateCommandNotRunnable = POSIX
  ? suite.status === 126 || suite.status === 127
  : suite.status === 9009;
if (gateCommandNotRunnable) {
  const meaning =
    suite.status === 127
      ? 'the shell could not find the command'
      : suite.status === 126
        ? 'the command exists but is not executable'
        : 'cmd.exe does not recognize the command';
  fail(
    `${where}: the gate command itself could not be run (\`${cmd}\` exited ${suite.status}: ${meaning}).${tail ? `\n${tail}` : ''}\nNo gate was proven green or red, so the verdict is UNKNOWN, not a fail. Fix the config.verifyGates/gates command (a typo, or a tool missing from PATH), or install the missing tool if the failure came from inside the suite, then re-run; do NOT revert the component.`,
    2,
  );
}
if (suite.status !== 0) {
  // A red BASELINE writes nothing: the stale green was invalidated up front, and there is no
  // red-baseline consumer (claim keys off PRESENCE, so absence already refuses). A red component
  // run records pass:false for accept's is-it-red refusal, as before.
  if (!BASELINE) writeVerdict(false);
  console.error(`✗ ${where}: gate suite RED (\`${cmd}\` exited ${suite.status}).`);
  if (tail) console.error(tail);
  console.error(
    BASELINE
      ? `  Resolve the baseline first: with a red BASE suite every component's verdict comes back red for reasons its worker never touched, so no component may be claimed until this suite is green (then re-run verify-gates.mjs --baseline to record it).`
      : `  Revert this component vs $BASE and re-queue its cards with this gate failure.`,
  );
  process.exit(1);
}

if (BASELINE) {
  // The green baseline receipt claim consumes (config-core.mjs BASELINE_GREEN_FILE). Presence is
  // the whole contract: the tree is recorded for a human reading the receipt, never checked
  // (mid-wave claims legally run on a tree carrying kept work, so a tree binding would refuse
  // them). Receipt IO says nothing about the suite's own verdict, so an fs failure maps to
  // writeVerdict's green-but-unwritable class: claim needs the receipt, so a green whose receipt
  // cannot land is exit 2 (could-not-run/UNKNOWN), never an uncaught exit 1 that reads red.
  try {
    const tree = workingTree(REPO, STATE_DIR);
    mkdirSync(STATE_DIR, { recursive: true });
    writeJSONAtomic(BASELINE_PATH, { tree, at: new Date().toISOString() });
  } catch (e) {
    fail(
      `${where}: gate suite green, but the baseline receipt could not be written at ${BASELINE_PATH} (${errorMessage(e)}), so claim cannot consume this pass; the gate could not run to completion and the verdict is UNKNOWN. Fix the state dir (permissions/space) and re-run.`,
      2,
    );
  }
  console.log(
    `✓ ${where}: gate suite green (\`${cmd}\`). Baseline receipt written (${BASELINE_PATH}); code-mode components may be claimed.`,
  );
} else {
  writeVerdict(true);
  console.log(`✓ ${where}: gate suite green (\`${cmd}\`). Keep the component.`);
}
