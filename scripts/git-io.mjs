// @ts-check
// git-io.mjs: the single owner of the engine's git-subprocess idiom. The runner shape
// (execFileSync git + cwd + utf8 + stdio ignore/pipe/pipe + the generous maxBuffer + the
// `cc-autopilot: \`git <label>\` failed in <repo>` dialect wrap with cause), the Windows argv-cap
// chunking, and the subprocess buffer cap each used to be spelled per-site (component-scope,
// wave-state, check-wired, with SUBPROCESS_MAX_BUFFER homed in config.mjs), and the copies drifted
// byte-parallel: a fix to one spelling never reached the others, and the argv-cap knowledge lived
// in one caller while another built unbounded command lines with the same exposure. Everything
// here is git-shaped I/O with no config resolution, so importing it never requires a
// cc-autopilot.config.json. The gitignore probe pair (makeIgnoreProbes) lives here for the same
// reason: init.mjs and check-config.mjs both key load-bearing verdicts on `git check-ignore`,
// and the probe's platform lessons must not drift between them. Likewise the declared-directory
// probe (declaredDirProblem): check-wired.mjs's could-not-run guard and the doctor's sourceDir
// preflight both key verdicts on it, and the git-pathspec case-exactness lesson it owns must not
// fork per site.
//
// Deliberate divergence: assert-diff.mjs keeps its two inline git calls. Its contract is the CLI
// fail() path (a `✗ assert-diff: ...` line + exit 1, script-prefixed dialect), not this module's
// thrown cc-autopilot wrap, so routing it through runGit would change its pinned messages.

import { execFileSync, spawnSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { repoRelSegments } from './contention.mjs';
import { subprocessErrorMessage } from './errors.mjs';

// The generous shared cap for git/grep subprocess output (check-wired, assert-diff,
// component-scope, wave-state), applied per piped stream: execFileSync's 1MB default bounds
// stderr as well as stdout. A whole-tree `git ls-tree -r -z` on a ~12k-file repo, or a common
// symbol grepped over a large tree, already exceeds the default on stdout, and a whole-tree
// `add -A` re-hash emits a per-file conversion warning under core.autocrlf that exceeds it on
// stderr; either overflow throws ENOBUFS and would wedge every claim/verifying (or misreport
// every symbol as a dead stub) on exactly the large repos the engine should handle.
export const SUBPROCESS_MAX_BUFFER = 256 * 1024 * 1024;

// One git runner for single-command calls: stdout piped back, a failure wrapped in the
// cc-autopilot dialect naming the command. Runs in `repo`, not the process cwd (the manager may
// invoke the engine scripts from anywhere), and execFileSync is shell-free, so an argument
// containing $, backtick, or \\ can never be expanded. component-scope's workingTree keeps its own
// wrapper for the snapshot sequence because it runs three commands under one temp-index env and
// appends a no-commits-yet hint the single-command sites must not carry.
/** @param {string} repo @param {string[]} args @param {string} label @returns {string} */
export function runGit(repo, args, label) {
  try {
    return execFileSync('git', args, {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: SUBPROCESS_MAX_BUFFER,
    });
  } catch (e) {
    throw new Error(
      `cc-autopilot: \`git ${label}\` failed in ${repo}: ${subprocessErrorMessage(e)}`,
      { cause: e },
    );
  }
}

// ── the gitignore probes ────────────────────────────────────────────────────────────────
// One owner, two consumers: init.mjs's scaffold-time .gitignore block and the doctor's
// (check-config.mjs) stateDir preflight both key load-bearing verdicts on `git check-ignore`,
// and the probe's hard-won platform lessons (below) must not fork per site (they once did, as
// two deliberately-separate implementations, and the doctor's copy missed the wedge shapes the
// init pair already caught). The factory answers three DIFFERENT questions about one
// repo-relative path:
//   rulesIgnore(rel):      "would a .gitignore edit change this?": the ignore RULES alone
//                          (--no-index), with the machine's global/system excludes neutralized,
//                          so the verdict comes from the PROJECT's own rules. init keys its
//                          append-vs-skip on it; the doctor uses it to catch an ignore that
//                          holds only on this machine.
//   gitIgnores(rel):       the same neutralized probe WITH the index consulted. The index is
//                          the only input --no-index removes, so rulesIgnore(rel) === true
//                          plus gitIgnores(rel) === false means files are already TRACKED
//                          beneath rel, a defeat no ignore rule can lift (git never ignores a
//                          path in the index).
//   effectiveIgnores(rel): "will THIS clone actually ignore it?": nothing neutralized, the
//                          machine's global/system excludes included. The doctor's blocking
//                          gate reads this one (a consumer is wedged by what git DOES here,
//                          whatever source the rule came from).
// Each returns true (ignored), false (not ignored), or null (git could not answer: exit 128
// outside a repo, or no git binary on PATH), and never throws: every caller owns its own
// degradation for the null verdict.
//
// The neutralization, and its platform lessons: check-ignore consults the user's global
// excludes and the system config, and a developer-machine global ignore covering the probed
// dir would otherwise leak into the project-rules verdicts, hiding on every OTHER clone the
// wedge the callers exist to prevent. GIT_CONFIG_GLOBAL/GIT_CONFIG_SYSTEM (git 2.32+; every
// supported runner ships newer) redirect both config files, and core.excludesFile overrides
// the DEFAULT global excludes path ($XDG_CONFIG_HOME/git/ignore) git still falls back to when
// no config names one. The redirect target is a staged ZERO-BYTE FILE, not os.devNull: git
// treats these as explicit paths that must be readable, and on Windows devNull is the \\.\nul
// device-namespace form git cannot open, so every probe would exit 128 and a caller's null
// degradation would silently take over on exactly one platform (the shape that shipped broken
// to windows-latest CI). The repo's own .git/info/exclude remains consulted: an accepted
// residual, since it is per-clone state someone set up deliberately, and git offers no switch
// to exclude it from the probe.
//
// Caller obligation (the dir-only-rule subtlety): git only matches a dir-only rule (the
// trailing-slash `notes/sprint/` form init scaffolds) against a directory that EXISTS, so
// either probe the dir after materializing it (init mkdirs the state dirs first) or probe a
// contained CHILD path, which matches the rule lexically whether or not the dir exists (the
// doctor's fresh-clone shape, where git never created the ignored dir).
//
// dispose() removes the staged blank-config dir; call it after the last probe (a crash before
// then leaks one empty temp dir, which the OS owns).
/**
 * @param {string} repo the repo root the probes run against
 * @returns {{
 *   rulesIgnore: (rel: string) => boolean | null,
 *   gitIgnores: (rel: string) => boolean | null,
 *   effectiveIgnores: (rel: string) => boolean | null,
 *   dispose: () => void,
 * }}
 */
export function makeIgnoreProbes(repo) {
  const blankGitConfigDir = mkdtempSync(join(tmpdir(), 'cc-autopilot-ignore-'));
  const blankGitConfig = join(blankGitConfigDir, 'blank-git-config');
  writeFileSync(blankGitConfig, '');
  /** @param {string[]} args @param {NodeJS.ProcessEnv} [env] @returns {boolean | null} */
  const verdict = (args, env) => {
    const probe = spawnSync('git', args, { stdio: 'ignore', ...(env ? { env } : {}) });
    if (probe.status === 0) return true;
    if (probe.status === 1) return false;
    return null;
  };
  /** @param {string} rel @param {string[]} extra @returns {boolean | null} */
  const neutralized = (rel, extra) =>
    verdict(
      [
        '-c',
        `core.excludesFile=${blankGitConfig}`,
        '-C',
        repo,
        'check-ignore',
        '-q',
        ...extra,
        '--',
        rel,
      ],
      // Merge over the parent env: spawnSync's `env` REPLACES the child environment, so a bare
      // two-var object would strip PATH and turn every probe into a spawn failure.
      { ...process.env, GIT_CONFIG_GLOBAL: blankGitConfig, GIT_CONFIG_SYSTEM: blankGitConfig },
    );
  return {
    rulesIgnore: (rel) => neutralized(rel, ['--no-index']),
    gitIgnores: (rel) => neutralized(rel, []),
    // No env override: the child inherits the parent's, global/system excludes and all.
    effectiveIgnores: (rel) => verdict(['-C', repo, 'check-ignore', '-q', '--', rel]),
    dispose: () => rmSync(blankGitConfigDir, { recursive: true, force: true }),
  };
}

// ── the declared-directory probe ────────────────────────────────────────────────────────
// One owner, two consumers: check-wired.mjs's could-not-run sourceDir guard and the doctor's
// (check-config.mjs) sourceDir preflight both key load-bearing verdicts on "does the tree really
// have this declared directory, spelled exactly this way?", and the answer must be CASE-EXACT and
// DIRECTORY-AWARE, which a bare fs.existsSync is neither:
//   - CASE (the lesson for the next author of a git scope): git pathspecs match index paths
//     case-EXACTLY even on a case-insensitive filesystem with core.ignorecase=true (verified
//     against real git on APFS: `:(literal)Src` matches NOTHING against a tree spelled `src`,
//     exiting 1 with EMPTY stderr, byte-identical to a clean zero-match), while existsSync on
//     macOS/Windows answers true for ANY case spelling. A case-typo'd declaration therefore
//     passes an exists probe and then greps ZERO across its whole scope: check-wired reads a
//     correctly wired symbol as a PROVEN dead stub (exit 1) and the manager bounce-reverts
//     verified work every wave. (The trailing-slash spelling `:(literal)Src/` happens to count on
//     APFS because git's --untracked directory walk opens `Src` through the case-insensitive
//     filesystem; that is platform luck, not contract, and Linux greps zero either way.) So any
//     pathspec built from a DECLARED spelling must either be probed case-exactly against the tree
//     first (this probe) or carry `:(icase)` like wave-state.mjs checkpoint's `:(literal,icase)`
//     kept-file pathspecs, whose stored spellings CANNOT be probe-guaranteed (a declaration may
//     legitimately differ in case from the tree on a case-insensitive filesystem while naming the
//     same real file). Related prior art: component-scope.mjs canonicalDir compares two ABSOLUTE
//     paths via realpathSync.native; this probe deliberately readdir-walks the DECLARED segments
//     instead, so it answers for the declared spelling itself and never leans on native-realpath
//     case semantics or a symlinked tmpdir prefix.
//   - DIRECTORY: a declared dir that exists as a plain FILE sends `:(glob)<entry>/**/*.<ext>`
//     style globs under a non-directory, and `git grep --untracked` then warns "could not open
//     directory ...: Not a directory" on stderr (verified against real git), which a grep runner
//     escalates to a raw could-not-run diagnostic naming `git grep` instead of the config field
//     that caused it. lstat, NOT stat, mirroring check-wired's isDirEntry: git sees a symlink as
//     a blob (it never tracks through one), so a symlink-to-directory would grep zero over the
//     whole scope, the same silent wedge in different clothes.
// The walk readdirs each declared segment's parent and compares against the REAL entries: an
// exact-case hit descends; otherwise a case-folded twin is a 'case' problem carrying the tree's
// real spelling. The twin verdict fires on case-SENSITIVE filesystems too: the declared dir does
// not exist there, but an existing case twin is affirmative evidence of a spelling typo, so a
// caller can print the same pointed both-spellings message on every platform. No twin at all is
// 'missing'. Each caller owns its own severity and message dialect for the three kinds.
/** @typedef {{ kind: 'missing' | 'not-dir' } | { kind: 'case', real: string }} DeclaredDirProblem */
/**
 * @param {string} repo the root the declaration is relative to
 * @param {string} declared the declared repo-relative directory (e.g. config.sourceDir)
 * @returns {DeclaredDirProblem | null} null when the declaration names a real directory case-exactly
 */
export function declaredDirProblem(repo, declared) {
  // repoRelSegments (contention.mjs, the shared canonical segment walk): backslashes folded,
  // no-op '' and '.' segments dropped, so './src/' probes as ['src'], the same keying every
  // other path consumer uses. Zero segments (sourceDir '.', the repo root) skip the loop and
  // fall through to the directory check on the root itself.
  const segments = repoRelSegments(declared);
  const realSegments = [];
  let mismatch = false;
  for (const segment of segments) {
    /** @type {string[]} */
    let entries;
    try {
      entries = readdirSync(join(repo, ...realSegments));
    } catch {
      // The parent itself is unreadable or not a directory, so no spelling of `segment` exists
      // under it: the declared directory is missing (a mid-path FILE lands here too).
      return { kind: 'missing' };
    }
    if (entries.includes(segment)) {
      realSegments.push(segment);
      continue;
    }
    // NFC-fold both sides before comparing: macOS readdir can hand back decomposed (NFD)
    // spellings, and a pure toLowerCase would then miss a twin that differs only in
    // normalization form. The fold is for FINDING the twin; the reported spelling is the
    // tree's own, verbatim.
    const folded = segment.normalize('NFC').toLowerCase();
    const twin = entries.find((entry) => entry.normalize('NFC').toLowerCase() === folded);
    if (twin === undefined) return { kind: 'missing' };
    mismatch = true;
    realSegments.push(twin);
  }
  if (mismatch) return { kind: 'case', real: realSegments.join('/') };
  try {
    if (!lstatSync(join(repo, ...segments)).isDirectory()) return { kind: 'not-dir' };
  } catch {
    // The final lstat can only fail if the entry vanished between the readdir and here (or the
    // walk was empty and `repo` itself is gone): the missing class either way.
    return { kind: 'missing' };
  }
  return null;
}

// Variable-length argument lists (pathspecs, grep needles) are CHUNKED across invocations:
// Windows CreateProcess caps the whole command line at 32767 chars, so a call site that feeds
// hundreds of board-derived args must not ride one unbounded argv. Zero args means zero chunks,
// so a caller looping over the result makes zero git calls for an empty list.
//
// `reserved` budgets the WHOLE command line, not just this list: it is the joined length of
// everything ELSE riding every invocation of these chunks (the command prefix, a fixed pathspec
// tail, another already-chunked dimension such as a grep's -e needle batch). The per-chunk budget
// shrinks so reserved + chunk stays under 24000, leaving the rest of the 32767 cap as margin for
// argv separators and an oversized single arg (which always goes out alone). A caller chunking
// TWO dimensions of one command line (check-wired's needle batches x its card-derived pathspecs)
// therefore chunks the first with reserved 0 (bounded at 8000) and the second with `reserved`
// covering the first dimension's chunk plus every fixed part, so the sum can never reach the cap.
//
// `perArg` is the fixed argv overhead each arg carries onto the line BESIDE its own characters
// (check-wired's needle batches ride a '-e' flag per needle: 3 chars of flag + separator each).
// It must be counted into the budget PER ARGUMENT, not folded into `reserved`: measured on the
// args' own characters alone, thousands of 1-2 char needles fit one "8000" chunk whose real
// interleaved footprint is ~2.5x that (4000 one-char needles: ~20000 chars), and the 24000
// arithmetic above would overstate the remaining margin. With perArg counted, a chunk's REAL
// footprint (args + companions + separators) stays within the stated budget. Omitting perArg
// keeps today's exact behavior for companion-free callers (pathspec lists).
/** @param {string[]} args @param {{ reserved?: number, perArg?: number }} [opts] @returns {string[][]} chunks whose joined length stays argv-safe */
export const chunkArgs = (args, { reserved = 0, perArg = 0 } = {}) => {
  // 8000 chars of variable args per call leaves a wide margin under the 32767-char cap alongside
  // the fixed command prefix; a `reserved` large enough to eat the whole budget floors at 1 so a
  // pathological caller still gets one-arg chunks (git then reports the true oversized-arg error)
  // instead of an infinite zero-progress loop.
  const budget = Math.max(1, Math.min(8000, 24000 - reserved));
  /** @type {string[][]} */
  const chunks = [];
  /** @type {string[]} */
  let current = [];
  let length = 0;
  for (const arg of args) {
    const cost = arg.length + perArg;
    if (current.length && length + cost > budget) {
      chunks.push(current);
      current = [];
      length = 0;
    }
    current.push(arg);
    length += cost + 1;
  }
  if (current.length) chunks.push(current);
  return chunks;
};
