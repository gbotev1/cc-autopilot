// @ts-check
// cli.mjs: argv parsing for the CLI entry scripts. These print a pointed `✗ <label>` line and
// exit the process directly, so they belong to entry scripts only; library modules throw the
// cc-autopilot dialect instead (fs-io.mjs readJSON) and never exit for their caller.

import { errorMessage } from './errors.mjs';
import { assertJsonObject } from './fs-io.mjs';

// Parse a JSON argv value, or print a pointed `✗ <label>: ...` line and exit with `code`.
// Single owner of the parse-an-argv-with-a-clean-error idiom the entry scripts (assert-diff,
// check-wired, verify-gates, verify-judges) share. Unlike readJSON (which throws the
// cc-autopilot dialect for a file read deep in a call stack), this is for a CLI arg: it prints the
// `✗ ` line the self-test greps and exits the process directly, so the exit code is the script's
// own (1 for most; 2 for check-wired's gate-could-not-run contract). The full label is passed by
// each call site so its message is reproduced verbatim.
//
// An ABSENT argv is handled here, in the owner, not defaulted per call site: a `?? '[]'`/`?? '{}'`
// at the caller turns a forgotten argument into a valid empty value the script then RUNS with
// (verify-gates once ran its whole suite to write a cardIds:[] receipt no accept could match;
// verify-judges once printed a plan for a card nobody passed), so absence must be the same
// pointed refusal as unparseable JSON.
/** @param {string | undefined} raw @param {string} label @param {number} [code] @returns {unknown} */
export const parseJsonArg = (raw, label, code = 1) => {
  if (raw === undefined) {
    console.error(`✗ ${label}: missing (no argv value was passed).`);
    process.exit(code);
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    console.error(`✗ ${label}: not valid JSON: ${errorMessage(e)}`);
    process.exit(code);
  }
};

// The OBJECT-shape variant. There is deliberately NO parseJsonArrayArg sibling: the two
// array-arg sites (verify-gates' cardIds, assert-diff's kept-files) share only the one
// Array.isArray line and diverge on everything after it: verify-gates requires string members
// up front (that CARD-ID-LIST rule is wave-state-core.mjs's cardIdListProblem, owned beside the
// id-set vocabulary, not an arg-parsing fact) and appends its verdict-is-UNKNOWN sentence, while
// assert-diff deliberately defers element validation to assertContentionPath's richer path rule
// (a strict string-array owner here would change its behavior). A shared owner would need
// variant params for the element predicate and message tail, which costs more than the few
// inline lines it saves. The owned idiom is the JSON-parse-and-exit half above; each array-arg
// site keeps its own shape check and message.
/** @param {string | undefined} raw @param {string} label @param {number} [code] @returns {Record<string, unknown>} */
export const parseJsonObjectArg = (raw, label, code = 1) => {
  const value = parseJsonArg(raw, label, code);
  try {
    return assertJsonObject(value, label);
  } catch (error) {
    console.error(`✗ ${errorMessage(error)}`);
    process.exit(code);
  }
};

// Print a pointed `✗ <message>` line and exit: the shared CLI-failure primitive of every entry
// script. Owned here beside parseJsonArg so the fail-and-exit contract the self-test greps has
// one owner (the multi-line verdict REPORTS in assert-diff/check-wired/verify-gates still spell
// their own `✗ ` report lines; this owns the exit primitive, not every ✗). `code` defaults to 1 (the generators' could-not-generate class);
// the verdict scripts pass 2, their could-not-run/UNKNOWN class, the same caller-chosen-code
// precedent parseJsonArg set.
/** @param {string} msg @param {number} [code] @returns {never} */
export const fail = (msg, code = 1) => {
  console.error(`✗ ${msg}`);
  process.exit(code);
};

// Run a resolution step, folding its throw into the pointed `✗ ` line + exit 1. The generators
// run many small resolve-or-die steps (mode, client, surfaces, env) and each wants the same
// one-line report instead of a raw stack. A shorthand for resolveOrExit(fn, 1), not a second
// try/catch spelling of it: the fold idiom has one implementation below.
/** @template T @param {() => T} fn @returns {T} */
export const resolveOrFail = (fn) => resolveOrExit(fn, 1);

// Like resolveOrFail, but exits with a CALLER-CHOSEN code instead of resolveOrFail's hardwired 1.
// This is the config-resolution phase of a NON-generator entry script (verify-gates, check-wired,
// assert-diff, verify-judges, reconcile): loadEnv()/loadConfigEnv()/modeOrThrow()/
// validateConfigOrExit run at the very top, and any config-load defect (a paths.* value escaping
// the repo, a non-string sourceDir, an absent key, an unresolvable mode) throws there. Without this
// wrapper that throw escapes uncaught and Node exits 1 with a raw stack, which for a script whose
// own exit contract reserves 1 for a PROVEN-RED verdict (verify-gates reverts + re-queues on 1) is
// a false red that destroys correctly-fixed work on a mere config typo. So the whole config phase
// must land in the script's could-not-run class instead: verify-gates/check-wired map it to exit 2
// (gate could not run, verdict UNKNOWN, manager does NOT revert), assert-diff/verify-judges/
// reconcile to their own exit 1 (their 1 already means "could not run", not a proven-red verdict).
// Owned here beside fail/resolveOrFail so the `✗ ` prefix the self-test greps has one owner and no
// entry script re-spells the try/catch-config-load-then-exit idiom (the reconcile/verify-gates
// footgun this fixes came from doing it inline, or NOT at all, per script).
/** @template T @param {() => T} fn @param {number} code @returns {T} */
export const resolveOrExit = (fn, code) => {
  try {
    return fn();
  } catch (e) {
    return fail(errorMessage(e), code);
  }
};

// The top-level error contract for a board-touching entry script: run `main`, and turn any
// throw (a held manager lock, a corrupt board, a bad config) into the clean `✗ <message>`
// diagnostic plus exit 1, never a raw Node stack. `hintsByCode` adds an indented follow-up line
// keyed on the thrown error's `code` (e.g. MANAGER_LOCK_HELD) for callers with extra context to
// offer; the coded message itself already explains the conflict, so most callers pass nothing.
// `main` must do its own process.exit only OUTSIDE any withManagerLock span (an exit skips the
// lock release); a plain throw anywhere is safe and lands here.
/** @param {() => void} main @param {Record<string, string>} [hintsByCode] @returns {void} */
export const runEntry = (main, hintsByCode = {}) => {
  try {
    main();
  } catch (error) {
    // errorMessage String()s a non-Error, so `throw null` reports as `✗ null`. The `?.` on the
    // `.code` read is load-bearing for the same case: a bare property read off a nullish thrown
    // value throws a TypeError inside this catch, crashing the wrapper itself with the raw stack
    // (and no exit-1) this contract exists to prevent (selftest-harness capture() documents the
    // same guard for the in-process probe).
    console.error(`✗ ${errorMessage(error)}`);
    const code = /** @type {{ code?: unknown } | null | undefined} */ (error)?.code;
    const hint = typeof code === 'string' ? hintsByCode[code] : undefined;
    if (hint) console.error(`  ${hint}`);
    process.exit(1);
  }
};
