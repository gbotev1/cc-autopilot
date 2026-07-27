// @ts-check
// Small, typed helpers for values and errors crossing JSON, filesystem, and CLI boundaries.

// The generic plain-object predicate (an object that is not null and not an array). Homed in
// this dependency-free leaf so the other leaf modules (fs-io.mjs, engine.mjs) and the config
// stack can all narrow untrusted JSON through one owner without importing config vocabulary
// just for a value predicate.
/** @param {unknown} v @returns {v is Record<string, unknown>} */
export const isPlainObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** @param {unknown} error @returns {string} */
export const errorMessage = (error) => (error instanceof Error ? error.message : String(error));

// execFileSync/spawnSync throw an Error augmented with the subprocess's `stderr` (Buffer or
// string) and `status`; the message text a caller actually wants is the subprocess's own stderr
// when it printed one (a git/grep failure explains itself there), falling back to the base Error
// message only when stderr is empty (e.g. the executable itself couldn't be spawned).
/** @param {unknown} error @returns {string} */
export const subprocessErrorMessage = (error) => {
  // Contract: unknown in, string out. A nullish/primitive throw has no stderr to read.
  if (typeof error !== 'object' || error === null) return errorMessage(error);
  const e = /** @type {{ stderr?: Buffer | string; message?: string }} */ (error);
  return e.stderr?.toString().trim() || e.message || errorMessage(error);
};

// The liveness probe behind every dead-PID reclaim decision (manager-lock's stale lock,
// fs-io's stranded staging tmps). Homed in this dependency-free leaf for the same reason as
// isPlainObject: both consumers are leaves themselves, and the ESRCH/EPERM reading below is
// errno interpretation, exactly this module's trade.
/** @param {number} pid @returns {boolean} true iff `pid` names a still-running process */
export function isPidAlive(pid) {
  try {
    // Signal 0 sends nothing; it only probes whether the process exists and is
    // signalable, throwing ESRCH (no such process) or EPERM (exists, owned by
    // someone else, still alive) otherwise. EPERM must count as alive.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
}

// Strip the `cc-autopilot: ` dialect prefix off a message being re-printed under a caller's own
// pointed line (assert-diff's expected-files walk, gen-fix-batch's scope sweep already name their
// script). The prefix is a cross-file contract, so the strip lives here beside errorMessage
// rather than as per-site regexes that go silently stale if the prefix ever changes.
/** @param {string} message @returns {string} */
export const undialect = (message) => message.replace(/^cc-autopilot: /, '');

/** @param {string} message @param {string} code @returns {Error & { code: string }} */
export const codedError = (message, code) => Object.assign(new Error(message), { code });

/** @param {string} message @param {unknown} cause @returns {Error} */
export const causedError = (message, cause) =>
  new Error(`${message}: ${errorMessage(cause)}`, { cause });
