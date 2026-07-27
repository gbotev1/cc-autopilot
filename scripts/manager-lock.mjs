// @ts-check
// Single-manager advisory lock: a PID file at `<stateDir>/.manager.lock`.
//
// orchestrator.md's single-manager, sequential-claim model ("Workers never touch the board",
// components run sequentially) is enforced here: every board
// read-check-write span runs under this lock, so a second concurrent manager fails fast with a
// clear conflict instead of silently clobbering the first write. This is a local CLI tool, not a
// distributed system, so the lock is deliberately lightweight: one PID file, staged with the
// holder's PID and hard-linked into place (link(2) refuses an existing target with the same
// cross-process atomicity as O_EXCL, so two processes can never both believe they created it,
// and the file is born already naming its holder, so no contender can ever observe it empty).

import {
  constants as fsConstants,
  copyFileSync,
  linkSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { codedError, isPidAlive } from './errors.mjs';

const LOCK_NAME = '.manager.lock';
// Each pass is one create attempt plus at most one stale reclaim. More misses than this means a
// live contender keeps winning the create: a genuine conflict, not staleness.
const MAX_ACQUIRE_ATTEMPTS = 3;

/** @param {string} stateDir @returns {string} */
export const lockPath = (stateDir) => join(stateDir, LOCK_NAME);

// How long a malformed (typically empty) lock file is presumed to be a concurrent acquisition
// mid-fill rather than stale residue. Generous next to the ms-scale fill, tiny next to a real
// stale lock's age (a crashed manager's lock survives minutes to days before someone retries).
const MALFORMED_LOCK_GRACE_MS = 2_000;

// Read the lock file and report whether the PID inside it is still live. Malformed/unreadable
// contents are treated as stale (safe to reclaim) rather than blocking forever on a corrupt file,
// except a very young malformed lock (see the grace above).
/** @param {string} path @returns {{ stale: boolean, pid: number|null }} */
function inspectLock(path) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return { stale: true, pid: null };
  }
  const pid = Number(raw.trim());
  if (!Number.isInteger(pid) || pid <= 0) {
    // Malformed contents USUALLY mean a stale/corrupt leftover, but on the no-hardlink
    // copyFileSync fallback the lock legitimately exists EMPTY for the instant between create
    // and fill (widened by IO latency on exactly the network mounts that trigger the fallback).
    // A very young malformed lock is therefore treated as a live acquisition in flight, not
    // stale: reclaiming it would let two managers win. Past the grace it is genuinely stale.
    // Math.abs: those same mounts stamp mtime with the SERVER's clock, so a skewed-ahead server
    // gives a stale lock a future mtime; a raw delta would then stay under the grace for the
    // whole skew and wedge every board command behind a crashed manager's empty lock. A future
    // mtime beyond the grace cannot be a create-fill window in flight, so it reads stale.
    try {
      if (Math.abs(Date.now() - statSync(path).mtimeMs) < MALFORMED_LOCK_GRACE_MS)
        return { stale: false, pid: null };
    } catch {
      // lock vanished mid-check: fall through to stale (the create retry handles the race)
    }
    return { stale: true, pid: null };
  }
  return { stale: !isPidAlive(pid), pid };
}

// Milliseconds between the Windows FILETIME epoch (1601-01-01 UTC) and the Unix epoch, used to
// rebase a FILETIME (100-ns ticks) onto epoch ms.
const FILETIME_EPOCH_OFFSET_MS = 11644473600000;

// The wall-clock start of the process currently holding `pid`, as epoch ms. On POSIX it parses
// `ps -o lstart=` (an absolute start date Date.parse reads on macOS/Linux); on Windows it asks
// PowerShell for the process StartTime as a FILETIME (a locale-invariant integer, unlike a
// formatted date string that Date.parse would misread under a non-US culture). Null when unknown
// (unsupported platform, the pid gone between checks, unparseable output). Runs on the CONFLICT
// path only, never on a clean acquire, so the subprocess costs nothing in the happy path.
/** @param {number} pid @returns {number|null} epoch ms, or null when unknown */
function processStartMs(pid) {
  try {
    if (process.platform === 'win32') {
      // -NoProfile so a user PowerShell profile cannot prepend output or slow startup; ToFileTimeUtc
      // yields 100-ns ticks since 1601 as a bare integer. A missing pid throws inside PowerShell,
      // printing nothing to stdout (errors are swallowed by stdio ignore), so out is '' -> null.
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`,
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();
      const fileTime = Number(out);
      if (!Number.isFinite(fileTime) || fileTime <= 0) return null;
      return fileTime / 10000 - FILETIME_EPOCH_OFFSET_MS;
    }
    // LC_ALL=C pins lstart to the English C-locale format Date.parse reads. Without it ps
    // formats the month name per the inherited locale (macOS/BSD localize lstart), Date.parse
    // returns NaN on e.g. 'juil.', and the PID-reuse refinement silently never fires on any
    // non-English machine: exactly the operator this diagnostic exists for is the one who
    // never sees it.
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, LC_ALL: 'C' },
    }).trim();
    const started = Date.parse(out);
    return Number.isNaN(started) ? null : started;
  } catch {
    return null;
  }
}

// lstart has second granularity and both clocks live on the same host, so a same-process
// comparison lands within a couple of seconds of the truth; anything past this margin is a
// different process, not jitter.
const PID_REUSE_TOLERANCE_MS = 10 * 1000;

// isPidAlive (kill 0) cannot tell the original manager from an unrelated process that later
// reused its PID, so a crashed manager whose PID is recycled reads as a live holder and wedges
// every acquire. The discriminating evidence: the original holder wrote the lock AFTER it
// started, so its start time can never postdate the lock file: a live `pid` that started after
// the file's mtime cannot be the writer. Deliberately a DIAGNOSTIC refinement only (it sharpens
// heldError's message, never the stale verdict): auto-reclaiming on an identity mismatch would
// let any false "recycled" read (a wall-clock step between the holder's start and this
// inspection, an exotic ps output) hand the lock to a second live manager, the exact failure
// this lock exists to prevent, while the false-live wedge it mitigates already has a loud,
// one-command manual recovery in the error text. The human stays the authority on reclaim.
/** @param {string} path @param {number} pid @returns {boolean} */
function pidLooksRecycled(path, pid) {
  try {
    const lockBorn = statSync(path).mtimeMs;
    const started = processStartMs(pid);
    return started !== null && started > lockBorn + PID_REUSE_TOLERANCE_MS;
  } catch {
    return false; // lock vanished mid-check: the conflict message stays unrefined
  }
}

// The friendly conflict every loser of the lock gets (never a raw EEXIST errno). Coded so a
// caller with its own stake in liveness (reconcile refuses to reap a live wave) can tell this
// apart from an I/O failure without matching on message text. When the live holder demonstrably
// started after the lock was created, the message names the PID-reuse likelihood so the operator
// is not left auditing a process that never was a manager.
/** @param {string} path @param {number|null} pid @returns {Error & { code: string }} */
const heldError = (path, pid) =>
  codedError(
    `cc-autopilot: another manager session appears to be active (lock ${path}` +
      (pid === null
        ? ' is being recreated by a concurrent session'
        : ` held by running process ${pid}`) +
      `). Only one manager may touch the board at a time; if that session is truly gone, ` +
      `remove the stale lock file and retry.` +
      (pid !== null && pidLooksRecycled(path, pid)
        ? ` Note: process ${pid} started AFTER this lock file was created, so it cannot be the ` +
          `process that wrote it: the PID was likely recycled onto an unrelated process after ` +
          `the original manager died. If no manager session of yours is running, remove the lock ` +
          `file and retry.`
        : ''),
    'MANAGER_LOCK_HELD',
  );

/**
 * Acquire the single-manager lock for `stateDir`, writing this process's PID into it.
 * Throws the coded MANAGER_LOCK_HELD conflict if another manager session is still running.
 * A stale lock (naming a dead PID, or unreadable/malformed) is reclaimed atomically.
 * @param {string} stateDir
 * @returns {string} the lock file path (pass to releaseManagerLock when done)
 */
export function acquireManagerLock(stateDir) {
  const path = lockPath(stateDir);
  // The lock owns its directory: on a fresh checkout the stateDir may not exist yet, and openSync
  // 'wx' would throw a raw ENOENT that every lock-first caller (reconcile/triage/archive-done/
  // wave-state) surfaces as an opaque stack. Create it here so the caller sees the friendly
  // conflict path, never a missing-dir errno.
  mkdirSync(stateDir, { recursive: true });
  for (let attempt = 1; attempt <= MAX_ACQUIRE_ATTEMPTS; attempt++) {
    // Create FIRST (link refuses an existing target, the same atomicity as O_EXCL), then handle
    // EEXIST: an exists-check before the create would let two processes both see the same stale
    // lock, both unlink it, and both believe they won the fresh create. The PID is staged to a
    // per-claimer sibling and hard-linked in, NOT written after an openSync('wx') create: the
    // create-then-write pair leaves an instant where the lock exists EMPTY, inspectLock reads
    // empty as malformed and therefore stale, and a contender arriving inside that instant would
    // reclaim a live lock and let two managers run concurrently, the exact failure this module
    // exists to prevent. The link makes the lock file only ever exist carrying its holder's PID.
    const staged = `${path}.claim.${process.pid}`;
    try {
      writeFileSync(staged, String(process.pid));
      try {
        linkSync(staged, path);
      } catch (error) {
        // Filesystems without hard links (exFAT/FAT32 checkouts, some SMB/network or container
        // bind mounts) refuse link with EPERM/ENOTSUP/friends, and without a fallback EVERY
        // board command on such a checkout dies forever on a raw errno. Fall back to an
        // exclusive COPY of the staged file: COPYFILE_EXCL keeps the refuse-existing atomicity
        // (EEXIST flows to the handler below exactly like linkSync's), at the cost of a
        // microscopic create-then-fill window the link path exists to avoid, accepted only
        // where links cannot work at all.
        const code = /** @type {NodeJS.ErrnoException} */ (error).code;
        if (
          code !== 'EPERM' &&
          code !== 'ENOTSUP' &&
          code !== 'EOPNOTSUPP' &&
          code !== 'ENOSYS' &&
          code !== 'EINVAL'
        )
          throw error;
        copyFileSync(staged, path, fsConstants.COPYFILE_EXCL);
      }
      return path;
    } catch (error) {
      // Only the exclusive create (linkSync, or the no-hardlink copy fallback) raises EEXIST
      // here (writeFileSync's default 'w' truncates, never refuses), so swallowing it cannot
      // mask a staging failure.
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EEXIST') throw error;
    } finally {
      // The staged file's only job is to donate its inode to the link; remove it whether the
      // link won or lost (on a win, `path` keeps the inode alive). The write sits INSIDE the
      // try so even a failed write (ENOSPC mid-stage) reaches this cleanup instead of leaking
      // a .claim orphan into the tracked stateDir.
      rmSync(staged, { force: true });
    }
    const { stale, pid } = inspectLock(path);
    if (!stale) throw heldError(path, pid);
    // Stale (dead PID, or unreadable/malformed contents). Reclaim atomically: rename the stale
    // file to a per-claimer name first. rename succeeds for exactly one contender, so two
    // processes can never both consume the same stale lock and then both win the retried create.
    const claimed = `${path}.stale.${process.pid}.${attempt}`;
    try {
      renameSync(path, claimed);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
      continue; // another contender reclaimed it first; retry the create
    }
    // The rename moves whatever sits at `path` NOW, which is not necessarily the file just
    // inspected: between the inspection and the rename another contender can finish its own
    // reclaim and win a fresh LIVE lock there. Re-inspect what was actually claimed; only a
    // still-stale claim may be consumed. A live one is put back (best-effort: its holder
    // releases by the original path) and this acquire loses the conflict.
    const claimedLock = inspectLock(claimed);
    if (!claimedLock.stale) {
      try {
        renameSync(claimed, path);
      } catch {
        // put-back is best-effort; the conflict below is thrown either way
      }
      throw heldError(path, claimedLock.pid);
    }
    unlinkSync(claimed);
  }
  throw heldError(path, inspectLock(path).pid);
}

/**
 * Release a lock acquired by acquireManagerLock. Idempotent and safe to call from a
 * finally block even if acquisition failed or the file was already removed. Only removes a
 * lock this process wrote: if an operator removed a LIVE lock by hand (against the conflict
 * text's only-when-truly-gone instruction) and a successor manager re-locked the same path, an
 * unconditional unlink here would delete the successor's live lock and re-open the door to a
 * third concurrent manager. A lock naming another PID is left in place with a stderr note.
 * @param {string} path
 */
export function releaseManagerLock(path) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') return; // already gone: idempotent no-op
    throw error;
  }
  if (raw.trim() !== String(process.pid)) {
    console.error(
      `cc-autopilot: not removing lock ${path}: it names process ${raw.trim() || '(nothing)'}, not this manager (pid ${process.pid}). It was likely removed and re-acquired out-of-band; leaving it to its holder.`,
    );
    return;
  }
  try {
    unlinkSync(path);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
  }
}

/**
 * Run `fn` under the single-manager lock: acquire, run, release in a finally so a throwing `fn`
 * never strands the lock. `fn` must not call process.exit() while holding the lock: an exit
 * skips the finally and leaves the (soon-stale) lock file behind.
 * @template T
 * @param {string} stateDir
 * @param {() => T} fn
 * @returns {T}
 */
export function withManagerLock(stateDir, fn) {
  const path = acquireManagerLock(stateDir);
  try {
    return fn();
  } finally {
    releaseManagerLock(path);
  }
}
