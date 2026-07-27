#!/usr/bin/env node
// @ts-check
// assert-diff.mjs: the pre-commit revert backstop.
// Before the manager makes the wave's single commit, the working diff against the captured
// base must contain no path outside the union of the passing (kept) cards' files. Any extra
// path means a reverted card left residue, or an out-of-scope write slipped through, or a
// `git restore` missed a file: committing it would put unverified work into history. This
// enforces that invariant as a check (a non-zero exit that names the offending paths), so the
// manager cannot commit a divergent tree by accident. The REVERSE divergence (a kept file with
// no diff) has a sanctioned cause (wave-state.mjs verifying explicitly permits accepting an
// "already on HEAD" component with zero net tree change) but is ALSO exactly the shape of lost
// work (a component-revert `git restore` that swept a kept card's edit), and this script cannot
// tell the shapes apart (a best-estimate scope that over-declared a never-edited file is the
// third, equally benign one), so it BLOCKS until each such file is either restored or the
// manager explicitly confirms no edit was lost via the third arg: see MISSING below.
//
// It compares two sets of normalized paths:
//   actual  = `git diff --name-only <BASE>` (every tracked path the tree differs from base in)
//             union `git ls-files --others --exclude-standard` (untracked, not-ignored new files,
//             which the diff omits but which are still uncommitted residue)
//             union `git diff --name-only --cached <BASE>` (paths the INDEX differs from base in:
//             `git commit` records the index, not the worktree, so staged-only junk is exactly
//             what the wave commit would ship yet both worktree listings miss it)
//   expected = the JSON array argv (the kept cards' declared files plus reported filesTouched,
//              the union the manager already computes for the commit)
// Normalized so './src/x' and 'src/x' (and the '//', trailing-slash, whitespace, '..' spellings)
// never read as a spurious divergence. Unlike the contention key, normalization here is
// case-sensitive on a case-sensitive filesystem: the backstop must catch a case-distinct stray
// ('src/foo.ts' beside a kept 'src/Foo.ts') rather than fold it into the kept path
// (via the shared normalizeLocalPath, contention.mjs; see the import below).
//
// Usage (manager runs it at CHECKPOINT, right before `git commit`):
//   node cc-autopilot/scripts/assert-diff.mjs <BASE> '<expected-kept-files-json-array>' \
//     ['<confirmed-untouched-json-array>']
//   exit 0 = no path in the diff falls outside the kept union, and every kept file either has a
//            diff or is listed in the optional third arg (the files the manager CONFIRMED lost
//            no edit: an already-on-HEAD accept, or a best-estimate scope that over-declared a
//            file never actually edited); commit.
//   exit 1 = the tree carries paths OUTSIDE the kept union (prints UNEXPECTED: tracked residue,
//            restore vs BASE; STAGED: index residue a worktree-only restore misses, clear it with
//            a --staged --worktree restore; and UNTRACKED: a new file `git restore` cannot
//            remove, delete it),
//            OR a kept file has NO diff and was not confirmed (prints MISSING: a wiped kept
//            edit is lost work, so the backstop blocks until each such file is either restored
//            or explicitly acknowledged via the third arg).

import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { loadEnv } from './config.mjs';
import { DIFF_VERDICT_FILE } from './config-core.mjs';
import { workingTree } from './component-scope.mjs';
import { writeJSONAtomic } from './fs-io.mjs';
import { SUBPROCESS_MAX_BUFFER } from './git-io.mjs';
import { fail, parseJsonArg, resolveOrExit } from './cli.mjs';
import {
  assertContentionPath,
  isCanonicalContentionPath,
  normalizeLocalPath,
} from './contention.mjs';
import { errorMessage, subprocessErrorMessage, undialect } from './errors.mjs';

// Resolve the consumer env under resolveOrExit(..., 1), NOT a bare top-level loadEnv(): a
// config-load defect (a bad paths.*, a non-string sourceDir) throws inside loadEnv, and an uncaught
// throw here would exit 1 with a raw Node stack instead of this script's clean `✗ assert-diff` line.
// Exit 1 is already this backstop's failure code (a divergent tree, a bad BASE ref), so a config
// failure lands in the same class, just with the clean single-line diagnostic.
const { REPO, STATE_DIR } = resolveOrExit(loadEnv, 1);

// Platform-aware normalize: the backstop compares actual git paths against the kept expected set,
// so whether two case-spellings ('src/foo.ts' vs 'src/Foo.ts') read as one path must match the
// filesystem the backstop runs on. That is exactly the shared normalizeLocalPath (contention.mjs):
//   - case-insensitive filesystem (macOS/Windows): the two spellings name one real file, so folding
//     case is correct. Not folding would spuriously read the manager's 'src/app.tsx' as missing
//     when git reports 'src/App.tsx' (the same file), falsely blocking a legitimate commit.
//   - case-sensitive filesystem (Linux CI): they are two distinct files, so the comparison stays
//     case-sensitive; otherwise a kept 'src/Foo.ts' would mask a stray 'src/foo.ts' and the residue
//     would read as safe to commit.
// The walk's NFC fold is load-bearing here: git on macOS defaults core.precomposeunicode=true (it
// re-precomposes tree paths to NFC), so normalizing the expected side keeps an NFD-spelled kept
// 'café.ts' equal to the NFC path git reports for the same APFS file.

const BASE = process.argv[2];
if (!BASE)
  fail(
    "assert-diff: missing BASE ref. Usage: assert-diff.mjs <BASE> '<files-json>' ['<confirmed-untouched-json>']",
  );
// BASE is manager-composed argv, so a crafted value like `--output=/abs/path` must never be
// parsed as a git OPTION (that one is a real arbitrary file write, not just an error). Refuse a
// leading '-' up front instead of passing `--end-of-options`: that flag only exists since git
// 2.24, while check-wired.mjs's fallbacks deliberately keep pre-2.19 gits in support, so the
// pre-commit backstop must not be the one script demanding a newer git (on 2.19-2.23 every
// CHECKPOINT would fail with a raw `unknown option` usage error regardless of the tree). No real
// revision begins with '-'.
if (BASE.startsWith('-'))
  fail(
    `assert-diff: BASE ${JSON.stringify(BASE)} is not a revision (a leading '-' would be read as a git option). Pass the captured $BASE commit.`,
  );

// BASE must still BE HEAD: this backstop is the PRE-commit gate and the wave commit is the LAST
// step of the wave, so any commit between the BASE capture and this run means the ordering
// contract was already broken (a wave commit landed without a green assert-diff, or assert-diff
// is being re-run after the commit, where `git diff BASE` reads the committed kept work itself
// and the verdict says nothing about what the NEXT commit would carry). git never refuses either
// shape, so resolve both refs up front (`rev-parse --verify`; the leading-dash guard above
// already blocked the option-injection shape) and refuse loudly instead of producing a verdict
// about the wrong span of history. The refusal must also NAME the recovery: checkpoint's
// diff-verdict gate sends every slipped wave here post-commit (its rerun remediation), so a
// message that only forbids moves would pair with that gate into a circular wedge with no
// documented exit. `git reset --soft BASE` is the sanctioned reopen: it moves HEAD back without
// touching the index or worktree, so every committed byte stays in place for a real pre-commit
// re-run, and the wave's captured BASE stays valid for its reverts.
/** @param {string} ref @returns {string} */
const resolveSha = (ref) => {
  try {
    return execFileSync('git', ['rev-parse', '--verify', ref], {
      cwd: REPO,
      encoding: 'utf8',
      maxBuffer: SUBPROCESS_MAX_BUFFER,
    }).trim();
  } catch (e) {
    // An unknown/ambiguous BASE (or a non-repo cwd) has stderr and must abort loudly, in this
    // script's own dialect, before any diff is read.
    return fail(
      `assert-diff: \`git rev-parse --verify ${ref}\` failed in ${REPO}: ${subprocessErrorMessage(e)}`,
    );
  }
};
const baseSha = resolveSha(BASE);
const headSha = resolveSha('HEAD');
if (baseSha !== headSha)
  fail(
    `assert-diff: BASE ${baseSha} is not HEAD ${headSha}: assert-diff is the PRE-commit gate and the wave commit is the last step, so a commit landed after BASE was captured. Inspect \`git log ${BASE}..HEAD\`: if it holds THIS wave's work the commit-is-last contract was broken; do not blind-recapture BASE (this wave's reverts already used it) and do not run assert-diff after the wave commit. The one sanctioned recovery, when that span is ONLY this wave's commit(s): reopen them with \`git reset --soft ${BASE}\` (the tree and index keep every committed byte), re-run this gate to exit 0, then re-commit; a span holding FOREIGN commits needs a human decision first.`,
  );

// No `?? '[]'` default: a forgotten expected-files arg is a manager typo, not a declaration that
// zero files are kept; cli.mjs's parseJsonArg owns the absent-argv refusal.
const expectedRaw = parseJsonArg(process.argv[3], 'assert-diff: the expected-files arg', 1);
if (!Array.isArray(expectedRaw))
  fail('assert-diff: the expected-files arg must be a JSON array of paths.');

// `git diff --name-only <BASE> --` with cwd:REPO (not the process cwd; the manager may invoke
// this from anywhere). execFileSync avoids a shell entirely so a BASE or path containing a
// shell metacharacter can't be expanded or mangled. BASE can never be parsed as a git option:
// the leading-dash guard above already refused that shape (the pre-2.24-git-compatible stand-in
// for `--end-of-options`). The trailing `--` separates the revision from pathspecs. A diff of
// names stays well under any buffer cap (it is paths, not content), but use the generous shared
// maxBuffer anyway.
// `-z` is load-bearing for the SET comparison below: it is the ONLY spelling that makes git emit
// raw, unmangled path bytes. With the default output form, git C-quotes and octal-escapes any
// non-ASCII path ("src/caf\303\251.ts"), which normalizeLocalPath never decodes, so a kept Unicode
// file (expected as the literal 'src/café.ts') reads as MISSING and a legitimate commit is falsely
// blocked, while a non-ASCII stray never collapses against an expected entry and the residue check
// misses it. `-c core.quotePath=false` fixes ONLY the non-ASCII half: git still C-quotes any path
// containing a double quote, a backslash, or a control character regardless of that setting, and
// assertContentionPath deliberately admits quote-bearing scopes (wave-state.mjs shell-escapes for
// exactly that). Under -z the record separator is NUL, which cannot occur in a path, so no quoting
// is ever applied and both sides key identically for every legal filename.
// `--no-renames` is load-bearing too: git detects renames by default and --name-only then lists
// only the destination path of a rename pair, hiding the vanished source path from the set
// comparison. As delete+add, BOTH paths must be accounted for in the kept union.
let raw;
try {
  raw = execFileSync('git', ['diff', '--name-only', '--no-renames', '-z', BASE, '--'], {
    cwd: REPO,
    encoding: 'utf8',
    maxBuffer: SUBPROCESS_MAX_BUFFER,
  });
} catch (e) {
  // A bad BASE ref (unknown commit) or a non-repo cwd has stderr and must abort loudly,
  // not masquerade as an empty diff (which would falsely pass when EXPECTED is also empty).
  fail(`assert-diff: \`git diff --name-only ${BASE}\` failed in ${REPO}: ${subprocessErrorMessage(e)}`);
}

// `git diff` lists only tracked changes, so a brand-new untracked file (one a reverted or
// out-of-scope card created, that `git restore` cannot delete) is invisible to the diff and would
// pass this backstop as residue, then land in the commit. List untracked, not-ignored files too
// (`--exclude-standard` honors .gitignore so genuine build artifacts don't false-fail) and union
// them into `actual` so the "tree is exactly the kept union" invariant covers added files.
let untracked = '';
try {
  untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard', '-z'], {
    cwd: REPO,
    encoding: 'utf8',
    maxBuffer: SUBPROCESS_MAX_BUFFER,
  });
} catch (e) {
  fail(
    `assert-diff: \`git ls-files --others --exclude-standard\` failed in ${REPO}: ${subprocessErrorMessage(e)}`,
  );
}

// Both listings above read the WORKTREE, but `git commit` records the INDEX: a staged-only
// divergence (a stray worker `git add`, then the standard worktree-only `git restore
// --source=$BASE` remediation, leaving `git status` 'MM') is invisible to the diff AND to
// `ls-files --others` (a staged path is tracked), yet it is exactly what the wave commit would
// ship. List the index against BASE too (`--cached`; the -z and --no-renames rationale
// above applies unchanged). No false-positive surface in the sanctioned flow: the index equals
// HEAD (proved to be BASE above) at assert-diff time, so this listing is empty, and a kept file
// the manager pre-staged for the commit folds into the kept union like any other kept diff.
let staged = '';
try {
  staged = execFileSync('git', ['diff', '--name-only', '--no-renames', '--cached', '-z', BASE, '--'], {
    cwd: REPO,
    encoding: 'utf8',
    maxBuffer: SUBPROCESS_MAX_BUFFER,
  });
} catch (e) {
  fail(
    `assert-diff: \`git diff --name-only --cached ${BASE}\` failed in ${REPO}: ${subprocessErrorMessage(e)}`,
  );
}

// The expected paths are LLM/manager-authored, so a '..'-bearing entry like 'src/x/../b.tsx'
// would silently collapse under normalization to 'src/b.tsx' and could mask a genuine stray
// 'src/b.tsx' in the tree. Validate each
// entry through contention.mjs's assertContentionPath, the owner of the exact, plain,
// repo-relative file-scope rule, which rejects any glob, directory, absolute/rooted, backslash,
// or '..'-bearing entry. It throws the cc-autopilot error dialect; catch it here to print our own
// `✗ assert-diff` line (undialect strips the engine prefix the label already implies) and exit
// non-zero rather than let a raw Node stack escape.
for (const f of expectedRaw) {
  try {
    assertContentionPath(f, 'assert-diff: expected-files entry');
  } catch (e) {
    fail(undialect(errorMessage(e)));
  }
}

// The optional third arg: kept files the manager has CONFIRMED lost no edit, exempting exactly
// those files from the MISSING block below. Two shapes are legitimately diff-less and
// confirmable: the card was accepted "already on HEAD" (a zero-net-tree-change accept), or the
// card's declared files were a best-estimate OVER-declaration and this file was simply never
// edited (board.schema.md defines card.files as a best estimate). Explicit and per-file:
// absence confirms nothing. Validated like the expected entries so a mangled acknowledgment can
// never widen the exemption.
const confirmedRawArg =
  process.argv[4] === undefined
    ? []
    : parseJsonArg(process.argv[4], 'assert-diff: the confirmed-untouched arg', 1);
if (!Array.isArray(confirmedRawArg))
  fail('assert-diff: the confirmed-untouched arg must be a JSON array of kept file paths.');
for (const f of confirmedRawArg) {
  try {
    assertContentionPath(f, 'assert-diff: confirmed-untouched entry');
  } catch (e) {
    fail(undialect(errorMessage(e)));
  }
}

// Re-key both sides with the local-filesystem normalize so a case-distinct stray is caught
// on a case-sensitive filesystem instead of collapsing into a kept path of differing case.
// Untracked and staged paths keep their origin tags: `git restore` cannot remove a file git
// never tracked, and a worktree-only restore never touches the index, so their remediations are
// different and they print under their own headers below.
// Normalize each raw git path to its local key ONCE, tagging its origin, then derive every set below
// from these pairs so no path is re-split or re-normalized.
// All three listings above run with `-z`, so records are NUL-separated (with a trailing NUL) and
// each path is the raw byte spelling git holds: splitting on '\0' is what keeps a quote-bearing or
// non-ASCII filename intact, and a newline INSIDE a filename (legal on POSIX) no longer splits one
// path into two phantom entries.
const changedPaths = [
  ...raw.split('\0').filter(Boolean).map((p) => ({ key: normalizeLocalPath(p), raw: p, untracked: false, staged: false })),
  ...untracked.split('\0').filter(Boolean).map((p) => ({ key: normalizeLocalPath(p), raw: p, untracked: true, staged: false })),
  ...staged.split('\0').filter(Boolean).map((p) => ({ key: normalizeLocalPath(p), raw: p, untracked: false, staged: true })),
];
// `actual` keys the MISSING probe only, and a kept edit counts as PRESENT only when the WORKTREE
// carries it: the verify gates and the diff-verdict receipt's workingTree hash both read the
// worktree, so a kept path whose sole divergence is staged still reads MISSING (the verified
// bytes are gone from the tree; whatever the index holds, nobody verified it).
const actual = new Set(changedPaths.filter((p) => !p.staged).map((p) => p.key));
const expected = new Set(expectedRaw.map(normalizeLocalPath));
const confirmedUntouched = new Set(confirmedRawArg.map(normalizeLocalPath));
// A confirmed entry outside the kept set is a manager mistake (there is nothing it could
// exempt), so refuse it loudly rather than silently ignoring the acknowledgment.
const bogusConfirmed = [...confirmedUntouched].filter((p) => !expected.has(p)).sort();
if (bogusConfirmed.length)
  fail(
    `assert-diff: confirmed-untouched entr${bogusConfirmed.length === 1 ? 'y is' : 'ies are'} not in the kept file set: ${bogusConfirmed.join(', ')}.`,
  );

// unexpected: in the tree but not a kept file, meaning residue (a reverted card not fully
// restored, an out-of-scope write, or a stray new file). A stray whose RAW git path is not a
// canonical contention path (a whitespace/dot/control variant like 'src/a.ts ' beside a kept
// 'src/a.ts') would fold onto the kept key via normalizeLocalPath and pass as safe-to-commit, so an
// undeclared, unverified file reaches history. Kept files are all validated canonical (expectedRaw
// runs through assertContentionPath above), so a non-canonical actual path can never legitimately be
// a kept file: flag its record directly as unexpected regardless of what its key folds to. missing:
// a kept file with no diff, meaning the card's edit never landed (or was wiped). Either way the
// commit is not exactly the kept union.
//
// Partition and print by each record's OWN raw path and origin, NOT by its folded key: a
// non-canonical stray ('src/a.ts ') folds to a key ('src/a.ts') that a legitimate tracked kept file
// may also carry, so a key-keyed lookup would misclassify the stray's origin and, worse, print the
// innocent kept file's name under a "delete this file" header while never surfacing the real stray.
// Dedup on the raw path (each distinct on-disk file reported once) so the operator sees the exact
// path git reported and its correct tracked/untracked remediation.
const seenRaw = new Set();
const unexpectedRecords = changedPaths
  .filter((p) => !expected.has(p.key) || !isCanonicalContentionPath(p.raw))
  .filter((p) => !seenRaw.has(p.raw) && seenRaw.add(p.raw))
  .sort((a, b) => a.raw.localeCompare(b.raw));
// Route staged paths by RAW path across ALL records, not by the surviving deduped record's own
// tag: a doubly-dirty path (staged junk AND a worktree edit, 'MM') dedups to its worktree record,
// but its remediation must still clear the index, so any raw path the --cached listing named
// prints under STAGED, whose one restore command (--staged --worktree) fixes both sides at once.
// Worktree-only strays keep the lighter worktree restore under UNEXPECTED.
const stagedRaw = new Set(changedPaths.filter((p) => p.staged).map((p) => p.raw));
const unexpectedStaged = unexpectedRecords.filter((p) => stagedRaw.has(p.raw)).map((p) => p.raw);
const unexpectedTracked = unexpectedRecords
  .filter((p) => !p.untracked && !stagedRaw.has(p.raw))
  .map((p) => p.raw);
const unexpectedUntracked = unexpectedRecords
  .filter((p) => p.untracked && !stagedRaw.has(p.raw))
  .map((p) => p.raw);
const missing = [...expected].filter((p) => !actual.has(p)).sort();
const unconfirmedMissing = missing.filter((p) => !confirmedUntouched.has(p));
const confirmedMissing = missing.filter((p) => confirmedUntouched.has(p));

// MISSING blocks: a kept file with no diff is either the sanctioned "already on HEAD" accept
// (wave-state.mjs verifying permits a zero-net-tree-change accept, whose declared files then
// legitimately have no diff) or a WIPED kept edit (a component-revert `git restore` that swept a
// kept card's work), and this script cannot tell the two apart. A warning-only downgrade would
// leave the lost-work case with no machine gate at the last stop before the commit (an
// exit-code-keyed manager would commit and permanently drop the verified fix while its card
// stays done), so each missing file must be either restored or EXPLICITLY confirmed via the
// third arg; both benign causes (already-on-HEAD accept, over-declared scope) stay unblocked
// through exactly that per-file acknowledgment.
const reportMissing = () => {
  if (unconfirmedMissing.length) {
    console.error(
      `✗ MISSING (a kept card's file with no diff vs ${BASE}): either that card was accepted "already on HEAD" (fine) or its edit was WIPED (lost work; do NOT commit until restored):`,
    );
    for (const p of unconfirmedMissing) console.error(`    ${p}`);
    // The suggested command is pasteable into a POSIX shell, so the JSON arg is single-quoted
    // with embedded single quotes escaped via the '\'' idiom: a kept path containing a quote (a
    // spelling assertContentionPath legally admits) must not silently truncate the suggestion.
    const shQuoted = `'${JSON.stringify(unconfirmedMissing).replace(/'/g, `'\\''`)}'`;
    console.error(
      `  For each file: restore the vanished edit, or, after confirming NO edit was lost (the card was accepted already-on-HEAD, or its best-estimate scope over-declared this file and it was never edited), re-run with those files acknowledged as the third arg: assert-diff.mjs ${BASE} '<kept-files-json>' ${shQuoted}`,
    );
  }
  if (confirmedMissing.length)
    console.log(
      `· ${confirmedMissing.length} kept file(s) confirmed untouched (no diff expected): ${confirmedMissing.join(', ')}`,
    );
};

if (unexpectedRecords.length === 0 && unconfirmedMissing.length === 0) {
  reportMissing();
  // The diff-verdict receipt, the gate-verdict pattern (config-core.mjs RECEIPT_FILES):
  // wave-state.mjs checkpoint refuses to lift the kept-files freeze unless this green covered
  // exactly cursor.keptFiles on the exact tree being committed, so a wave committed without this
  // gate (or edited after it passed) wedges loudly at checkpoint instead of reaching the push
  // silently. workingTree (component-scope.mjs) binds the receipt to the tree the green vouched
  // for: a commit never changes the working tree, so this pre-commit hash still matches at the
  // post-commit checkpoint, while any post-assert edit mismatches there and demands a re-run.
  // The receipt lives in the mandatorily-gitignored state dir, so writing it never perturbs the
  // hash (gitignored paths are excluded from workingTree). Exit-0 path ONLY (the
  // confirmed-untouched green included): a red run proves nothing checkpoint may consume. A
  // write failure is exit 1: the green cannot be consumed, so reporting success would strand the
  // manager at checkpoint with no explanation.
  const receiptPath = join(STATE_DIR, DIFF_VERDICT_FILE);
  try {
    writeJSONAtomic(receiptPath, {
      base: BASE,
      expected: expectedRaw,
      tree: workingTree(REPO, STATE_DIR),
      at: new Date().toISOString(),
    });
  } catch (e) {
    fail(
      `assert-diff: diff green, but the diff-verdict receipt could not be written at ${receiptPath} (${errorMessage(e)}), so checkpoint cannot consume this pass. Fix the state dir (permissions/space) and re-run.`,
    );
  }
  console.log(
    `✓ diff vs ${BASE} is exactly the ${expected.size} kept file(s)${confirmedMissing.length ? ` (${confirmedMissing.length} confirmed untouched)` : ''}; safe to commit.`,
  );
  process.exit(0);
}

console.error(`✗ diff vs ${BASE} does NOT match the kept file set; do NOT commit yet.`);
if (unexpectedTracked.length) {
  console.error(`  UNEXPECTED (in the tree, not a kept card's file: restore vs ${BASE}):`);
  for (const p of unexpectedTracked) console.error(`    ${p}`);
}
if (unexpectedStaged.length) {
  console.error(
    `  STAGED (in the index, not a kept card's file: \`git commit\` records the index, so a worktree-only restore cannot clear it; run \`git restore --source=${BASE} --staged --worktree -- <path>\`, which also removes a staged file ${BASE} never had):`,
  );
  for (const p of unexpectedStaged) console.error(`    ${p}`);
}
if (unexpectedUntracked.length) {
  console.error(
    `  UNTRACKED (new file, not a kept card's file: \`git restore\` cannot remove it; delete the file):`,
  );
  for (const p of unexpectedUntracked) console.error(`    ${p}`);
}
reportMissing();
console.error(
  `  Resolve until \`git diff --name-only ${BASE}\` and its \`--cached\` twin carry nothing outside the kept union (and every kept file's diff is present or confirmed), then commit.`,
);
process.exit(1);
