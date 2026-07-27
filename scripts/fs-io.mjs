// @ts-check
// fs-io.mjs: pure filesystem + JSON helpers. No config resolution and no import-time side
// effects, so any module (engine script, self-test, generator) can import these without a
// cc-autopilot.config.json existing anywhere.

import {
  closeSync,
  fchmodSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { causedError, isPidAlive, isPlainObject } from './errors.mjs';

// Error dialect: every thrown message in cc-autopilot is prefixed `cc-autopilot: ` so a
// failure is greppable and clearly from this engine rather than a dependency.

// Read a file and JSON-parse it, or throw the cc-autopilot dialect for the read or parse failure.
// The read+parse try/catch pair and its two dialect messages have a single owner here (the config
// load, the board readers, and the batch reader all route through it) instead of being cloned per
// call site.
/** @param {string} p @returns {unknown} the parsed JSON; callers must validate or narrow it */
export const readJSON = (p) => {
  let raw;
  try {
    raw = readFileSync(p, 'utf8');
  } catch (e) {
    throw causedError(`cc-autopilot: cannot read ${p}`, e);
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw causedError(`cc-autopilot: ${p} is not valid JSON`, e);
  }
};

/** @param {unknown} value @param {string} label @returns {Record<string, unknown>} */
export const assertJsonObject = (value, label) => {
  if (!isPlainObject(value)) throw new Error(`cc-autopilot: ${label} must be a JSON object.`);
  return value;
};

// Canonical PHYSICAL identity for a path that may not exist yet: realpath the file itself when it
// exists (a symlinked spelling resolves to its referent, a relative spelling to its absolute one),
// else realpath the parent and rejoin the basename (a not-yet-created file has no realpath of its
// own, but its rename/compare identity is its real parent plus name). A missing parent falls
// through to the raw path so the caller's own read/write surfaces the true ENOENT, not this helper.
/** @param {string} p @returns {string} */
const physicalPath = (p) => {
  try {
    return realpathSync(p);
  } catch {
    try {
      return join(realpathSync(dirname(p)), basename(p));
    } catch {
      return p;
    }
  }
};

// Atomic + durable write primitive: stage the bytes to a per-process sibling tmp, fsync it, then
// rename onto the target's PHYSICAL path (rename is atomic within a filesystem). The stage/rename
// pair means a crash mid-write can never leave a half-written file, and the fsync-before-rename
// means an OS crash cannot persist the rename ahead of the data and leave a truncated board.json
// with no git copy to recover from (the state dir is mandatorily gitignored). Resolving the
// physical target first makes a SYMLINKED target survive with its link intact: the rename lands on
// the link's referent instead of replacing the link with a regular file and stranding the bytes in
// its old target. An existing target's file mode is carried onto the staged tmp so the write never
// resets permissions. The pid-suffixed tmp keeps two processes writing the same target from
// clobbering one shared staging file mid-rename. The one identity this primitive cannot preserve
// is a HARD link: rename replaces the target's directory entry by construction, so other names for
// the same inode keep the old bytes. Single owner of the stage-then-rename dance; writeJSONAtomic
// and rewriteFence below both build on it, and wave-state.mjs's claim rollback restores through
// it, so the atomicity guarantee has one implementation instead of a hand-copied tmp/rename pair
// at each site.
// Reclaim staging tmps stranded by DEAD prior writers of this target: a SIGKILL or power loss
// inside the stage window leaves `<target>.<pid>.tmp` behind, and nothing else ever deletes it
// (the failed-stage rmSync below only covers a throw in the LIVE process). Outside the
// gitignored state dir (init's .gitignore rewrite) that residue is untracked porcelain that
// wedges the loop's clean-tree BASELINE, so the next write to the same target sweeps it. The
// probe is the same dead-PID reading as the manager lock (isPidAlive): a live pid, an EPERM
// foreign-owner pid, and a non-pid-shaped name all keep their file, so a concurrent writer's
// in-flight stage is never clobbered. A recycled pid can shield a stale tmp until its new owner
// dies; that residue stays safe to delete by hand, same as before this sweep existed.
/** @param {string} target @returns {void} */
const reclaimDeadStagingTmps = (target) => {
  const dir = dirname(target);
  const prefix = `${basename(target)}.`;
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return; // missing/unreadable parent: the stage's own openSync surfaces the true error
  }
  for (const name of entries) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    const pidText = name.slice(prefix.length, -'.tmp'.length);
    if (!/^\d+$/.test(pidText)) continue;
    const pid = Number(pidText);
    if (pid !== process.pid && !isPidAlive(pid)) rmSync(join(dir, name), { force: true });
  }
};

/** @param {string} filePath @param {string | NodeJS.ArrayBufferView} data @returns {void} */
export const writeBytesAtomic = (filePath, data) => {
  const target = physicalPath(filePath);
  reclaimDeadStagingTmps(target);
  const tmp = `${target}.${process.pid}.tmp`;
  /** @type {number | undefined} */
  let mode;
  try {
    mode = statSync(target).mode;
  } catch {
    // no existing target: the tmp keeps writeFileSync's default creation mode
  }
  const fd = openSync(tmp, 'w', mode);
  try {
    try {
      writeFileSync(fd, data);
      // fchmod, not open's mode argument alone: open applies the mode only when it CREATES the
      // file, so a stale tmp left by a crashed prior run would otherwise keep that run's mode.
      if (mode !== undefined) fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  } catch (e) {
    // A failed stage (ENOSPC mid-write, an unrenameable tmp) must not strand the staging file:
    // for a target OUTSIDE the gitignored state dir (init's .gitignore rewrite), the residue
    // shows as untracked porcelain and wedges the loop's clean-tree BASELINE. A SIGKILL/power
    // loss inside the stage window can still strand the tmp (inherent to stage-then-rename);
    // reclaimDeadStagingTmps above sweeps that residue on the next write to the same target.
    rmSync(tmp, { force: true });
    throw e;
  }
  // Make the rename itself durable: without a parent-dir fsync an OS crash can roll back the
  // directory entry after the data persisted. Best-effort only: dir fsync is not portable on
  // Windows (opening a directory fd fails there), and the rename stays atomic without it.
  try {
    const dirFd = openSync(dirname(target), 'r');
    try {
      fsyncSync(dirFd);
    } finally {
      closeSync(dirFd);
    }
  } catch {
    // see above: non-portable on Windows; the write is still atomic, just less crash-durable
  }
};

// Atomic write: serialize to JSON and stage-then-rename via writeBytesAtomic so a crash mid-write
// can never leave a half-written board/archive. Returns the serialized bytes so a caller can
// size/report the write without re-stringifying the whole object a second time.
/** @param {string} p @param {unknown} obj @returns {string} the serialized bytes written */
export const writeJSONAtomic = (p, obj) => {
  const serialized = JSON.stringify(obj, null, 2) + '\n';
  writeBytesAtomic(p, serialized);
  return serialized;
};

// Rewrite the region BETWEEN two fence markers in a file (the board-file handoff
// mechanism). One shared helper so gen-fix-batch.mjs and gen-panel.mjs can't drift in
// how they splice. It is robust against any prior single- or multi-line block. `lastIndexOf`
// on OPEN guards against an orphaned second marker left by a prior aborted write. The write goes
// through writeBytesAtomic (stage to a sibling tmp then rename, atomic within a filesystem) so a
// crash mid-write can never leave a truncated workflow file the next run misreads as corrupt.
/** @param {string} path @param {string} OPEN @param {string} CLOSE @param {string} blockBody @param {string} [label] @param {string} [outputPath] @returns {void} */
export const rewriteFence = (path, OPEN, CLOSE, blockBody, label = path, outputPath = path) => {
  const src = readFileSync(path, 'utf8');
  const open = src.indexOf(OPEN);
  const close = src.indexOf(CLOSE);
  if (open === -1 || close === -1 || close < open) {
    throw new Error(
      `cc-autopilot: fence markers not found (or inverted) in ${label}; restore them before regenerating.`,
    );
  }
  for (const [marker, at, name] of /** @type {const} */ ([
    [OPEN, open, 'OPEN'],
    [CLOSE, close, 'CLOSE'],
  ])) {
    if (src.lastIndexOf(marker) !== at) {
      throw new Error(
        `cc-autopilot: duplicate ${name} fence marker in ${label}: a prior write was interrupted. Restore the file before regenerating.`,
      );
    }
  }
  // Marker safety applies only to an IN-PLACE rewrite: there, a blockBody carrying its own
  // marker line would be re-read by the NEXT regeneration and hit the duplicate-marker refusal
  // above ("a prior write was interrupted"), a wrong diagnosis that bricks regen until
  // hand-repair. Both engine generators write template -> distinct operational copy, where the
  // output is never re-read by a later splice, so a quoted marker inside a baked value (a card
  // about the generator itself, say) is inert and must NOT be refused. "Same file" is canonical
  // physical identity (physicalPath), never a raw string compare: a relative-vs-absolute or
  // symlinked spelling of one file is still an in-place rewrite, and letting it through would
  // plant the very marker the next regeneration misreads.
  if (
    physicalPath(outputPath) === physicalPath(path) &&
    (blockBody.includes(OPEN) || blockBody.includes(CLOSE))
  ) {
    throw new Error(
      `cc-autopilot: refusing to rewrite ${label} in place: the generated block itself contains a fence marker line, which would corrupt the next regeneration. Reword the value carrying the marker.`,
    );
  }
  const block = `${OPEN}\n${blockBody}\n${CLOSE}`;
  writeBytesAtomic(outputPath, src.slice(0, open) + block + src.slice(close + CLOSE.length));
};
