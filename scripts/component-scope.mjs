// @ts-check
// Snapshot and compare real working-tree content around one component dispatch. Gitignored paths
// never enter the snapshots, so they sit outside the scope check by design: build artifacts and
// caches cannot flag a component as out of scope. `git add -A` honors .gitignore only for files
// NOT already in the index, so workingTree enforces the invariant itself: it evicts every
// index-carried ignored path (staged with `add -f` mid-run, or tracked in HEAD) before
// write-tree. Without the eviction the two snapshots could DIVERGE on a mid-component live-index
// mutation (a hook's `git add -f build.log` lands in the assert copy but not the capture copy)
// and revert a correct component over a build artifact.

import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  utimesSync,
} from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import {
  assertContentionPath,
  isCanonicalContentionPath,
  normalizeLocalPath,
} from './contention.mjs';
import { sameIdSet } from './wave-state-core.mjs';
import { readJSON, writeJSONAtomic } from './fs-io.mjs';
import { runGit, SUBPROCESS_MAX_BUFFER } from './git-io.mjs';
import { isPlainObject, subprocessErrorMessage } from './errors.mjs';

const MANIFEST = 'component-scope.json';

/** The scope-snapshot file's absolute path for a stateDir. Exported so a claim transaction can
 *  snapshot and roll back this artifact alongside the board and batch file (wave-state.mjs). */
/** @param {string} stateDir @returns {string} */
export const componentScopePath = (stateDir) => join(stateDir, MANIFEST);

// The scope comparison is tree-facing, so its case fold follows the LOCAL filesystem: it uses the
// shared normalizeLocalPath (contention.mjs), NOT the contention key's unconditional fold, which
// on a case-sensitive filesystem would read a write to a case-twin path ('src/FOO.ts' beside the
// owned 'src/foo.ts') as in-scope and let it through.

// The single-command calls below (rev-parse, ls-tree, diff-tree) go through the shared runner
// (git-io.mjs runGit). workingTree keeps its own wrapper for the snapshot sequence because it
// runs three commands under one temp-index env and appends a no-commits-yet hint the
// single-command sites must not carry.

// Canonical form for comparing two absolute paths that name the same directory. `git rev-parse`
// emits forward slashes and the Windows LONG name, while a Node-built path (e.g. from tmpdir())
// can carry backslashes, different case, and the 8.3 SHORT name (`C:\Users\RUNNER~1` vs
// `C:/Users/runneradmin`). The short name is a different string, not a case variant, so only
// realpathSync.NATIVE fixes it: the JS realpathSync just walks symlinks and leaves `RUNNER~1`
// as-is, while the native one (GetFinalPathNameByHandle on Windows) expands it to the long name.
// The fold on top then reconciles separator and case. On Linux both steps are no-ops.
/** @param {string} p @returns {string} */
const canonicalDir = (p) => normalizeLocalPath(realpathSync.native(p));

// Snapshot trees and every scope path are git-toplevel-relative, which holds only when the
// config root IS the toplevel: from a nested root, `git add -A -- .` would stage a subtree while
// read-tree/diff-tree speak whole-tree paths, and the comparison would silently pass everything.
// `toplevel` is passed in (workingTree already holds it from its combined rev-parse) rather than
// re-spawned here.
/** @param {string} repo @param {string} toplevel @returns {void} */
function assertRepoIsGitToplevel(repo, toplevel) {
  if (canonicalDir(toplevel) !== canonicalDir(repo))
    throw new Error(
      `cc-autopilot: config root ${repo} is not the git toplevel (${toplevel}); component scoping compares toplevel-relative paths, so cc-autopilot.config.json must live at the repository root.`,
    );
}

// Two entry kinds are OPAQUE to the diff-tree scope check, in the same way and for the same
// reason: the snapshot tree records something OTHER than the bytes a worker can reach through the
// path, so an edit through it leaves the tree hash unchanged and the scope gate sees nothing.
//
//   - A gitlink (mode 160000) is a NESTED git repository (a submodule or an embedded stray .git):
//     `git add -A` records only its commit hash, so a worker editing files INSIDE it (without
//     committing there) leaves that hash unchanged and the edit invisible.
//   - A symlink (mode 120000) is stored as a blob of the LINK TEXT, never the referent's content:
//     git never tracks THROUGH a symlink. A worker told to edit an owned path that IS a symlink
//     writes to the referent, so the link text (and therefore the tree) is unchanged while
//     arbitrary bytes land wherever it points, INCLUDING outside the repo entirely (`../../x`, an
//     absolute path). That defeats the sole-writer containment guarantee at its root: the write is
//     invisible to this scope check, to assert-diff, and to `git status` alike.
//
// cc-autopilot's single-working-tree model has no way to verify content behind either one, so
// refuse loudly at snapshot time rather than silently under-covering the scope. `git ls-tree -r`
// lists gitlinks as `commit` type entries and symlinks as blobs with mode 120000.
/** @param {string} repo @param {string} tree @returns {void} */
function assertNoOpaqueEntries(repo, tree) {
  const raw = runGit(repo, ['ls-tree', '-r', '-z', tree], 'ls-tree');
  // Each NUL-terminated record is `<mode> <type> <object>\t<path>`. The mode is the 1st
  // space-delimited token and the type the 2nd (the mode/type/object head has no tab and git emits
  // no size column without -l), so a split(' ', 2) read gets both directly.
  /** @type {string[]} */
  const nested = [];
  /** @type {string[]} */
  const links = [];
  for (const record of raw.split('\0')) {
    if (!record) continue;
    const head = record.split(' ', 2);
    const path = record.slice(record.indexOf('\t') + 1);
    if (head[1] === 'commit') nested.push(path);
    else if (head[0] === '120000') links.push(path);
  }
  if (nested.length)
    throw new Error(
      `cc-autopilot: the working tree contains nested git repositor${nested.length === 1 ? 'y' : 'ies'} (submodule or embedded .git) at: ${nested.join(', ')}. cc-autopilot's single-tree scope check cannot see writes inside a nested repo, so an out-of-scope edit there would escape verification. Remove the nested repo (or convert its files into this repo) before running the engine.`,
    );
  if (links.length)
    throw new Error(
      `cc-autopilot: the working tree contains ${links.length === 1 ? 'a symlink' : 'symlinks'} at: ${links.join(', ')}. git stores a symlink as the link TEXT, never the referent's content, so a write through one is invisible to the scope check and can land outside the repo entirely. cc-autopilot cannot guarantee sole-writer containment over a tree with symlinks in it. Remove them (or gitignore them) before running the engine.`,
    );
}

// Hash the CURRENT working tree to a git tree object without touching the real index: all three
// git steps run against a temp GIT_INDEX_FILE, so the user's staging area is never modified.
// `add -A` also captures untracked (non-ignored) files, so a brand-new file enters the snapshot.
// Exported for the verdict-receipt tree binding: verify-gates.mjs and check-wired.mjs stamp this
// hash into their receipts and wave-state.mjs accept recomputes it, so a receipt can only ever
// vouch for the exact tree it verified. Gitignored paths never enter the hash (the header
// invariant), which is what lets the receipts themselves live in the mandatorily-gitignored
// state dir without every receipt write invalidating the previous receipt's tree.
/** @param {string} repo @param {string} stateDir @returns {string} */
export function workingTree(repo, stateDir) {
  // One rev-parse answers both facts below (each result on its own line, in argument order):
  // the toplevel for the scoping invariant and the live index path for the seeding. Two spawns
  // here were pure overhead on a path that runs twice per component lifecycle.
  const revParse = runGit(
    repo,
    ['rev-parse', '--show-toplevel', '--git-path', 'index'],
    'rev-parse --show-toplevel --git-path index',
  ).split('\n');
  assertRepoIsGitToplevel(repo, (revParse[0] ?? '').trim());
  mkdirSync(stateDir, { recursive: true });
  const index = join(stateDir, `.scope-index-${process.pid}-${Date.now()}`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  // Seed the temp index by COPYING the repo's live index when one exists, not `read-tree HEAD`:
  // read-tree builds entries with no stat cache, so the `add -A` below re-reads and re-hashes
  // every tracked file's content on every snapshot (two full-tree hashes per component
  // lifecycle, the dominant engine cost on the large repos this module is tuned for). The
  // copied index inherits the live stat cache, letting git skip unchanged files, and `add -A`
  // fully syncs the index to the working tree either way, so write-tree's output is the same
  // tree. A repo with no index file yet falls back to the read-tree seeding.
  const liveIndexRel = (revParse[1] ?? '').trim();
  const liveIndex = isAbsolute(liveIndexRel) ? liveIndexRel : join(repo, liveIndexRel);
  // The live index also carries skip-worktree / assume-unchanged ENTRY FLAGS, which `add -A`
  // honors: a working-tree edit at a flagged path would enter neither snapshot, so an
  // out-of-scope write there would slip the scope gate entirely. Flags are rare local config;
  // scan the LIVE index up front (metadata only, no hashing; the copy would be byte-identical,
  // so the verdict transfers, and these two reads run BEFORE the snapshot try so runGit gives an
  // ls-files failure its own pointed dialect instead of the snapshot wrapper's). ls-files -v
  // tags skip-worktree 'S'/'s' and lowercases assume-unchanged entries; a clean cached entry is
  // 'H'. When any flag exists, take the flag-free (slower, full-rehash) read-tree seeding rather
  // than silently narrowing the gate.
  const cleanIndex =
    existsSync(liveIndex) &&
    !runGit(repo, ['ls-files', '-v', '-z'], 'ls-files -v')
      .split('\0')
      .some((entry) => {
        const tag = entry.charAt(0);
        return tag !== '' && (tag === 'S' || tag !== tag.toUpperCase());
      });
  // Every git call in the snapshot sequence carries the shared SUBPROCESS_MAX_BUFFER:
  // execFileSync's default 1MB cap bounds stderr as well as stdout, and on the read-tree seeding
  // path `add -A` re-hashes the whole tree, where one per-file conversion warning
  // (core.autocrlf's "LF will be replaced by CRLF", ~130 bytes each) overflows the default on
  // exactly the large repos this module is tuned for. The overflow's ENOBUFS kills the child, the
  // catch below would misreport it as a git snapshot failure, and because the flag that forces
  // the seeding path persists in the live index, EVERY snapshot consumer (claim, verifying,
  // requeue, accept, and each receipt's tree stamp) would stay wedged on that machine.
  let tree;
  try {
    if (cleanIndex) {
      copyFileSync(liveIndex, index);
      // The copy must also keep the LIVE index file's own timestamps: git's racily-clean
      // protection content-checks an entry DESPITE matching stat data only when the entry's
      // mtime is not older than the index file's mtime (the write raced the index), and
      // copyFileSync gives the copy a fresh mtime, under which every entry reads as safely old.
      // A same-size rewrite landing in the same second as the last live-index write then passes
      // the stat match un-rechecked and write-tree emits the stale cached hash: the snapshot
      // vouches for bytes that are not in the tree (a receipt-consumer then accepts or refuses
      // on the wrong tree). Restoring the source's atime/mtime makes the racy check fire exactly
      // as it would reading the live index, which is the semantics git itself deems safe.
      const liveIndexStat = statSync(liveIndex);
      utimesSync(index, liveIndexStat.atime, liveIndexStat.mtime);
    } else
      execFileSync('git', ['read-tree', 'HEAD'], {
        cwd: repo,
        env,
        stdio: 'pipe',
        maxBuffer: SUBPROCESS_MAX_BUFFER,
      });
    execFileSync('git', ['add', '-A', '--', '.'], {
      cwd: repo,
      env,
      stdio: 'pipe',
      maxBuffer: SUBPROCESS_MAX_BUFFER,
    });
    // Enforce the header invariant on BOTH seeding paths: `add -A` never ADDS an ignored file,
    // but it keeps updating one the seed already carried (a live index holding a hook's
    // `add -f build.log`, or a HEAD that tracks an ignored path). Evict those so the snapshot
    // tree is a pure function of the working tree + ignore rules, never of live-index history;
    // otherwise capture and assert could seed differently and misread the divergence as an
    // out-of-scope edit. ls-files -ci lists exactly the index entries matching ignore rules
    // (metadata only, no hashing); -z on both ends keeps odd filenames intact. Tracked-ignored
    // strays this exempts from the scope gate are still caught at the commit door: assert-diff
    // reads the REAL index against BASE, where such a change surfaces as unexpected residue.
    const ignored = execFileSync('git', ['ls-files', '-ci', '--exclude-standard', '-z'], {
      cwd: repo,
      env,
      encoding: 'utf8',
      maxBuffer: SUBPROCESS_MAX_BUFFER,
    })
      .split('\0')
      .filter(Boolean);
    if (ignored.length)
      execFileSync('git', ['update-index', '--force-remove', '-z', '--stdin'], {
        cwd: repo,
        env,
        stdio: ['pipe', 'ignore', 'pipe'],
        input: ignored.map((file) => `${file}\0`).join(''),
        maxBuffer: SUBPROCESS_MAX_BUFFER,
      });
    tree = execFileSync('git', ['write-tree'], {
      cwd: repo,
      env,
      encoding: 'utf8',
      maxBuffer: SUBPROCESS_MAX_BUFFER,
    }).trim();
  } catch (e) {
    throw new Error(
      `cc-autopilot: git snapshot (read-tree/add/write-tree) failed in ${repo}: ${subprocessErrorMessage(e)} (a repository with no commits yet cannot resolve HEAD; make an initial commit before running the engine)`,
      { cause: e },
    );
  } finally {
    if (existsSync(index)) unlinkSync(index);
  }
  // Run AFTER the snapshot try/catch so its own pointed message is not re-wrapped as a git-snapshot
  // failure. The opaque-entry scan runs on EVERY snapshot (capture AND assert), not capture-only:
  // nothing stops a worker from embedding a repo or dropping a symlink mid-run, and one landing at
  // an OWNED path would pass the diff-tree scope check as an ordinary owned change while its real
  // content stays invisible to every later diff (at a non-owned path it surfaces as a scope
  // violation either way). One `ls-tree` per snapshot is cheap next to the read-tree/add/write-tree
  // above.
  assertNoOpaqueEntries(repo, tree);
  return tree;
}

/**
 * @param {{ repo: string, stateDir: string, cardIds: string[], ownedFiles: string[] }} options
 */
export function captureComponentScope({ repo, stateDir, cardIds, ownedFiles }) {
  for (const file of ownedFiles) assertContentionPath(file, 'component owned file');
  const manifest = {
    tree: workingTree(repo, stateDir),
    cardIds: [...cardIds],
    ownedFiles: [...new Set(ownedFiles.map(normalizeLocalPath))],
  };
  // The atomic write door (fs-io.writeJSONAtomic): stage-then-rename so a crash mid-write can never
  // strand a half-written scope snapshot beside a claimed board. This was the one live-sprint state
  // file written raw; routing it here keeps every operational write behind the same atomic door.
  writeJSONAtomic(componentScopePath(stateDir), manifest);
}

// The one spelling of the claim-time manifest read + validation, shared by the two doors that
// compare the live tree against the snapshot (assertComponentScope at `verifying`,
// changedSinceCapture at `requeue`): both must agree on what a well-formed snapshot IS, or one
// door could refuse a manifest the other accepts. Both fail CLOSED, but the remedies differ
// (verifying can re-claim; requeue holds the component's locks, so a re-claim is impossible and
// reconcile.mjs is the escape), so each caller passes its own refusal text: `malformed` for a
// wrong shape, `mismatched` for a wrong id set, and `missing` to intercept an unreadable or
// unparseable file (omitted, readJSON's own cannot-read dialect surfaces).
/**
 * @param {string} stateDir
 * @param {string[]} cardIds
 * @param {{ missing?: string, malformed: string, mismatched: string }} refusals
 * @returns {{ tree: string, cardIds: string[], ownedFiles: string[] }}
 */
function readScopeManifest(stateDir, cardIds, refusals) {
  const path = componentScopePath(stateDir);
  /** @type {unknown} */
  let value;
  try {
    value = readJSON(path);
  } catch (error) {
    if (refusals.missing === undefined) throw error;
    throw new Error(refusals.missing, { cause: error });
  }
  if (
    !isPlainObject(value) ||
    typeof value['tree'] !== 'string' ||
    !Array.isArray(value['cardIds']) ||
    value['cardIds'].some((/** @type {unknown} */ id) => typeof id !== 'string') ||
    !Array.isArray(value['ownedFiles']) ||
    value['ownedFiles'].some((/** @type {unknown} */ file) => typeof file !== 'string')
  )
    throw new Error(refusals.malformed);
  const manifest = {
    tree: value['tree'],
    cardIds: /** @type {string[]} */ (value['cardIds']),
    ownedFiles: /** @type {string[]} */ (value['ownedFiles']),
  };
  if (!sameIdSet(cardIds, manifest.cardIds)) throw new Error(refusals.mismatched);
  return manifest;
}

// Diff the claim-time snapshot tree against the CURRENT working tree and drop the operational
// state dir (receipts, the batch file, and the manifest itself churn there between claim and
// settle by design, so they are outside the scope question). Shared by the two doors above so
// the diff spelling and the stateDir filter cannot drift between them.
/** @param {string} repo @param {string} stateDir @param {string} tree @returns {string[]} */
function changedSinceTree(repo, stateDir, tree) {
  const current = workingTree(repo, stateDir);
  // `-z` (not `-c core.quotePath=false`) is what guarantees raw path bytes here. quotePath=false
  // suppresses only the non-ASCII octal-escaping; git still C-quotes any path containing a double
  // quote, a backslash, or a control character, and assertContentionPath deliberately admits
  // quote-bearing scopes. A quoted spelling fails isCanonicalContentionPath in assertComponentScope,
  // so a worker's edit to a file its OWN card declared and owns would read as out of scope and the
  // component would bounce forever on a "widen the scope" remedy that cannot fix it. Under -z the
  // separator is NUL, which no path can contain, so no quoting is ever applied.
  const raw = runGit(
    repo,
    ['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', tree, current],
    'diff-tree',
  );
  const statePath = normalizeLocalPath(relative(repo, stateDir));
  return raw
    .split('\0')
    .filter(Boolean)
    .filter((file) => {
      const key = normalizeLocalPath(file);
      return key !== statePath && !key.startsWith(`${statePath}/`);
    });
}

/**
 * @param {{ repo: string, stateDir: string, cardIds: string[] }} options
 * @returns {string[]} actual changed repo-relative paths outside operational state
 */
export function assertComponentScope({ repo, stateDir, cardIds }) {
  const manifest = readScopeManifest(stateDir, cardIds, {
    malformed: 'cc-autopilot: component scope snapshot is malformed; claim the component again.',
    mismatched: 'cc-autopilot: component scope snapshot does not match the locked component.',
  });
  const changed = changedSinceTree(repo, stateDir, manifest.tree);
  const owned = new Set(manifest.ownedFiles);
  // A changed path that is NOT a canonical contention path (a whitespace/dot/control variant like
  // 'src/a.ts ' beside the owned 'src/a.ts') would fold onto an owned key via normalizeLocalPath and
  // pass as in-scope, letting an undeclared, unverified stray reach the wave commit. Owned files are
  // all validated canonical (captureComponentScope asserts them), so a non-canonical actual path can
  // never legitimately BE an owned file: treat it as out-of-scope regardless of what it folds to.
  const outside = changed.filter(
    (file) => !isCanonicalContentionPath(file) || !owned.has(normalizeLocalPath(file)),
  );
  if (outside.length)
    throw new Error(
      `cc-autopilot: component edited files outside its owned scope: ${outside.join(', ')}. Revert and requeue it with a widened scope.`,
    );
  return changed;
}

/**
 * Changed repo-relative paths (outside operational state) between the claim-time scope snapshot
 * and the CURRENT working tree: the requeue door's restore witness. wave-state.mjs `requeue`
 * calls this before releasing anything and refuses while the list is non-empty, so the documented
 * restore-then-requeue ordering is machine-enforced: an unrestored bounce would release the locks
 * over failed bytes, and the NEXT claim's snapshot would bake them in as invisible kept work that
 * pollutes every later verdict. A no-edit ("already on HEAD") bounce passes trivially (the tree
 * equals the snapshot), and kept work from earlier components is IN the snapshot tree, so it
 * never reads as residue. A missing or malformed manifest fails CLOSED: the locks are still held
 * at requeue time, so a re-claim cannot rebuild the snapshot; reconcile.mjs is the escape for a
 * hand-cleared stateDir.
 * @param {{ repo: string, stateDir: string, cardIds: string[] }} options
 * @returns {string[]} changed repo-relative paths outside operational state
 */
export function changedSinceCapture({ repo, stateDir, cardIds }) {
  const refusal =
    'cc-autopilot: component scope snapshot is missing or malformed; the requeue guard cannot ' +
    "verify the tree was restored. Restore the component's files by hand, then run reconcile.mjs " +
    '(the wave cannot settle without a snapshot).';
  const manifest = readScopeManifest(stateDir, cardIds, {
    missing: refusal,
    malformed: refusal,
    mismatched: refusal,
  });
  return changedSinceTree(repo, stateDir, manifest.tree);
}
