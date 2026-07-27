#!/usr/bin/env node
// @ts-check
// check-wired.mjs: the WIRED check. A green build does not mean a feature renders: a fix
// can drop its component edits while leaving a dangling export, and the build stays green
// because an unused export does not trip noUnusedLocals, so the feature ships as a dead
// stub. This is the cheap pre-check that catches that class before the visual gate: grep
// the working tree for a card's expected new symbols (selectors/exports/identifiers the
// fix added). Every symbol the worker reported must appear in the source dir, and any
// definable symbol (a CSS selector, a real exportable identifier) must be referenced
// somewhere (appear more than once: defined and used), not just defined once, or it is a
// stub.
//
// Usage (manager runs per card after fix, before verify):
//   node cc-autopilot/scripts/check-wired.mjs '<card-json-with-symbols>'
//   exit 0 = all symbols present + referenced; exit 1 = a stub (prints which);
//   exit 2 = the gate could not run (`git grep` itself failed: not a git repo, a
//   bad SRC dir, etc.) so the result is unknown, NOT a clean pass or a stub.
//   Set `skipWired: true` on the card JSON to relax the reference floor to mere
//   presence, for symbols intentionally referenced only at their definition.
//   On exit 0 the pass is recorded as <stateDir>/wired-pass/<card>.json carrying
//   { cardId, tree, at }, the per-card receipt wave-state.mjs accept requires in BOTH modes
//   (accept deletes the whole directory on success); `tree` is the working-tree hash at pass
//   time (component-scope.mjs workingTree), which accept requires to match the tree it accepts
//   (the gate verdict's tree in code mode, the working tree at accept time in visual mode), so a
//   pass vouches only for the exact tree it checked. A card JSON without an id
//   therefore exits 2 (no pass could be recorded for accept to consume).
//   Every run first removes the card's prior pass file, so only the LATEST run's verdict
//   stands: a red or could-not-run rerun can never leave an earlier pass vouching for the card.
//
// The grep scope is config.sourceDir (default src/; config.app.sourceDir as a fallback) UNIONED
// with the card's own declared `files`: a card whose scope lives outside sourceDir (lib/, bin/)
// would otherwise grep to zero hits and be reverted as a "dead stub" every wave, no matter how
// correctly it wired. Card paths and sourceDir are appended as `:(literal)` pathspecs so they can
// never act as globs or pathspec magic, and the style globs wildmatch-escape their interpolated
// directory prefix (see wildmatchLiteral): every path this script feeds a pathspec is matched as
// the literal path it names. CSS-shaped symbols count across BOTH the style files and the non-style
// source of that scope (each half under its own precision guard, see the CSS strategy note at
// `grep`): a class living only in CSS-in-JS (a styled-components template defining it, a
// querySelector string referencing it) is countable where it actually lives, and the skipWired
// presence floor is satisfiable wherever the symbol exists. The pathspec list itself is CHUNKED
// across invocations alongside the needle batches (see runGrepOut): a card declaring hundreds of
// files must not overflow the Windows argv cap on every spawn and wedge the wave.

import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { loadEnv } from './config.mjs';
import { fail, parseJsonObjectArg, resolveOrExit } from './cli.mjs';
import { chunkArgs, declaredDirProblem, SUBPROCESS_MAX_BUFFER } from './git-io.mjs';
import { WIRED_PASS_DIR, wiredPassFileName } from './config-core.mjs';
import { CONTROL_CHARS, repoRelSegments, strictlyUnderSegments } from './contention.mjs';
import { errorMessage, subprocessErrorMessage } from './errors.mjs';
import { writeJSONAtomic } from './fs-io.mjs';
import { workingTree } from './component-scope.mjs';

// Resolve the consumer env under resolveOrExit(..., 2), NOT a bare top-level loadEnv(): any
// config-load defect (a paths.* value escaping the repo, a non-string sourceDir, an absent key)
// throws inside loadEnv, and an uncaught throw here would exit 1 with a raw stack, which for this
// script masquerades as a "stub" verdict (exit 1) instead of its documented exit-2 "gate could not
// run" contract. Exit 2 keeps a config typo in the could-not-run class: the WIRED verdict is
// UNKNOWN, not a false dead-stub that reverts the card.
const { REPO, STATE_DIR, sourceDir: SRC } = resolveOrExit(loadEnv, 2);

// The wired-pass receipt (CONTRACT with wave-state.mjs, dir + filename encoding owned by
// config-core.mjs): one file PER CARD under <stateDir>/wired-pass/. accept in BOTH modes refuses
// a component unless EVERY locked cardId has a pass file whose tree matches the tree being
// accepted (the gate verdict's in code mode, the working tree at accept time in visual mode),
// then deletes the directory; checkpoint clears leftovers. Per-card files, NOT one shared JSON,
// because the shared file was a lock-free read-modify-write: two check-wired runs for sibling
// cards of one component racing each other lost a pass last-writer-wins, and accept then refused
// a correctly verified component. Disjoint files cannot race by construction (writeJSONAtomic's
// pid-suffixed stage covers even two racing runs of the SAME card). Every run invalidates the
// card's prior pass file up front (mirroring verify-gates' receipt handling), so a run that ends
// red (exit 1) or without a verdict (exit 2) can never leave an earlier pass standing.
const WIRED_PASS_PATH = join(STATE_DIR, WIRED_PASS_DIR);
/** @param {string} id @returns {string} */
const wiredPassPathFor = (id) => join(WIRED_PASS_PATH, wiredPassFileName(id));
// Both callers pass card.id AFTER the exit-2 no-id guard below, so the id is a non-empty string
// by construction; a silent skip here would be exactly the green-line-with-no-receipt wedge that
// guard exists to prevent. Receipt IO must land in the documented exit-2 could-not-run class: an
// fs or tree-hash failure here says nothing about whether the symbols are wired, and an uncaught
// throw would exit 1, this script's PROVEN-stub verdict, bounce-reverting a correctly wired card
// over an IO hiccup.
/** @param {string} id @returns {void} */
const recordWiredPass = (id) => {
  let tree;
  try {
    // The tree binding: stamp the working-tree hash this pass actually checked (workingTree runs
    // through a temp index, so the user's staging area is untouched). accept refuses unless this
    // matches the tree it accepts (the gate verdict's in code mode, the working tree at accept
    // time in visual mode), so an edit landing after this check can never ship under a pass that
    // vouched for different bytes.
    tree = workingTree(REPO, STATE_DIR);
  } catch (e) {
    fail(
      `${id}: could not hash the working tree for the WIRED pass receipt (${errorMessage(e)}); cannot wire-check. Gate could not run.`,
      2,
    );
  }
  try {
    mkdirSync(WIRED_PASS_PATH, { recursive: true });
    writeJSONAtomic(wiredPassPathFor(id), { cardId: id, tree, at: new Date().toISOString() });
  } catch (e) {
    fail(
      `check-wired: could not write the wired-pass receipt at ${wiredPassPathFor(id)} (${errorMessage(e)}); cannot wire-check. Gate could not run. Fix the state dir (permissions/space) and re-run.`,
      2,
    );
  }
};
/** @param {string} id @returns {void} */
const removeWiredPass = (id) => {
  try {
    rmSync(wiredPassPathFor(id), { force: true });
  } catch (e) {
    // force only silences ENOENT; an EACCES-class failure would leave the stale pass standing
    // for a run whose verdict may come back red, so it must abort in the could-not-run class.
    fail(
      `check-wired: could not invalidate the prior wired-pass receipt at ${wiredPassPathFor(id)} (${errorMessage(e)}); cannot wire-check. Gate could not run. Fix the state dir (permissions/space) and re-run.`,
      2,
    );
  }
};

// exit 2 (not 1): a malformed OR absent card arg means the gate could not run, the same
// "unknown, not a clean pass or a stub" class as a `git grep` failure below (cli.mjs's
// parseJsonArg owns the absent-argv refusal, so no `?? '{}'` default here).
const card = /** @type {Card} */ (
  parseJsonObjectArg(process.argv[2], 'check-wired: the card-json arg', 2)
);
// The exit-0 contract (header) records the card's own wired-pass file, and code-mode accept
// refuses without it. A card JSON with an absent/empty id is therefore malformed: exiting 0 on it
// would print a green WIRED line while recordWiredPass silently no-ops, wedging accept behind a
// "run check-wired.mjs first" refusal that re-running this very command keeps green without ever
// satisfying. Same could-not-run class (exit 2) as every other malformed-card path here.
if (typeof card.id !== 'string' || card.id.trim() === '') {
  fail(
    `check-wired: the card JSON has no "id" (got ${JSON.stringify(card.id)}), so no WIRED pass can be recorded for accept to consume; cannot wire-check. Gate could not run.`,
    2,
  );
}
// Void the card's prior pass before any verdict path: every exit below except 0 must leave no
// pass standing for this card.
removeWiredPass(card.id);
// A vanished, case-typo'd, or file-valued sourceDir must land in the documented exit-2
// could-not-run class, and none of the three can be left to runGrepOut's error handling:
//   - vanished OR case-typo'd: modern git grep exits 1 with EMPTY stderr when a pathspec
//     directory does not exist, byte-identical to a clean zero-match, and git pathspecs match
//     case-EXACTLY even on a case-insensitive filesystem (git-io.mjs declaredDirProblem owns the
//     verified lesson), so the grep would silently narrow its scope to the card's own files and
//     read a correctly-wired symbol (whose second reference lives elsewhere under sourceDir) as a
//     dead stub, bounce-reverting the card every wave. The case shape is the nastier twin: a bare
//     existsSync answers TRUE for "Src" over a tree spelled "src" on macOS/Windows, so only a
//     case-exact probe catches it before the grep goes zero.
//   - a FILE-valued sourceDir ("src/index.ts"): the style globs below emit
//     `:(glob)src/index.ts/**/*.css`, and `git grep --untracked` warns "could not open directory
//     ...: Not a directory" on stderr, which runGrepOut escalates to a raw exit-2 diagnostic
//     naming `git grep` instead of the config field, wedging every CSS card with no pointed
//     message while identifier cards sail past.
// Probe up front, where the diagnosis is exact, via the shared case-exact directory-aware probe
// (git-io.mjs declaredDirProblem; the doctor's sourceDir preflight consumes the same owner, so
// the two sites cannot drift).
//
// DECISION (exact-case pathspecs, no `:(icase)`): with the probe guaranteeing the declared
// spelling matches the tree, `:(literal)${SRC}` and the styleGlobsUnder globs stay case-EXACT.
// `:(icase)` would add nothing here and would silently WIDEN the scope on a case-sensitive
// filesystem: a case-twin directory (`SRC/` beside `src/`) would join the grep scope and its
// hits would count toward the wired floor. wave-state.mjs checkpoint's `:(literal,icase)` is the
// deliberate contrast: its kept-file spellings are stored declarations that CANNOT be
// probe-guaranteed against the tree, so icase is its only sound choice.
{
  const srcProblem = declaredDirProblem(REPO, SRC);
  if (srcProblem !== null) {
    const detail =
      srcProblem.kind === 'case'
        ? `is spelled ${JSON.stringify(srcProblem.real)} in the tree, and git pathspecs match case-exactly even where the filesystem does not, so every grep under it would count 0`
        : srcProblem.kind === 'not-dir'
          ? `is not a directory under ${REPO} (config.sourceDir must be a directory; a symlink to one does not count: git never tracks through symlinks)`
          : `does not exist under ${REPO}`;
    fail(
      `${card.id}: config.sourceDir ${JSON.stringify(SRC)} ${detail}; cannot wire-check. Gate could not run. Fix sourceDir in cc-autopilot.config.json.`,
      2,
    );
  }
}
// `?? []` below only guards null/undefined. A present-but-non-array card.symbols (a single
// symbol written as a bare string 'useFoo' instead of ['useFoo']) would clear the
// `symbols.length === 0` guard (length 6) and then the `for (const sym of symbols)` loop would
// iterate the STRING character-by-character ('u','s','e',...), grep single-char needles, and
// emit a bogus wired/unwired verdict. A bare string is a malformed card (the worker is meant to
// return symbols as an array), so the safe contract is exit 2 (gate could not run: unknown, NOT
// a clean pass or a stub): the same code parseJsonArg uses for a malformed card arg above.
if (card.symbols != null && !Array.isArray(card.symbols)) {
  fail(
    `${card.id}: card.symbols is not an array (got ${typeof card.symbols}); cannot wire-check. Gate could not run.`,
    2,
  );
}
const symbols = card.symbols ?? [];
if (symbols.length === 0) {
  if (card.skipWired === true) {
    recordWiredPass(card.id);
    console.log(`⚠ ${card.id}: WIRED check explicitly skipped by card policy.`);
    process.exit(0);
  }
  fail(
    `${card.id}: no symbols reported; WIRED verdict is unknown. Report symbols or set skipWired:true on the reviewed card.`,
    2,
  );
}
if (symbols.some((/** @type {unknown} */ symbol) => typeof symbol !== 'string' || symbol === '')) {
  fail(
    `${card.id}: card.symbols must contain only non-empty strings; cannot wire-check. Gate could not run.`,
    2,
  );
}
// A control character inside a symbol is the same malformed-card class as the shapes above (exit
// 2, could-not-run), NOT a countable needle: no legitimate identifier or selector carries one, and
// `git grep -e` SPLITS a pattern on an embedded newline into SEPARATE patterns, so a newline-fused
// symbol (an LLM structured-output mangle like "useFoo\nuseBar") would silently count something
// other than the symbol: 0 in the batched line-scan (a false PROVEN-stub exit 1 that reverts
// correct work), or the SUM of its halves per-needle (a fake pass). CONTROL_CHARS (contention.mjs)
// owns the range; JSON.stringify renders the offending character visibly in the refusal.
const controlCarrier = symbols.find((/** @type {string} */ symbol) => CONTROL_CHARS.test(symbol));
if (controlCarrier !== undefined) {
  fail(
    `${card.id}: card.symbols contains a control character (got ${JSON.stringify(controlCarrier)}); a fused or mangled symbol cannot be counted as itself; cannot wire-check. Gate could not run.`,
    2,
  );
}

// Escape a needle into a PCRE literal so a symbol containing regex metachars (a CSS selector
// with '.', a '$' in a JS identifier) matches itself, not a pattern. Used only for the boundary-
// aware `-P` form below; the plain `-F` fallback needs no escaping (it is already literal).
/** @param {string} s @returns {string} */
const pcreLiteral = (s) => s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

// The card's own file scope, joined to the grep's pathspecs (see the header note): each path is
// claim-validated as an exact repo-relative file, and the `:(literal)` magic prefix makes git
// treat it as a verbatim path even if it carries a glob character, so board data can never widen
// or redirect the search. repoRelSegments (contention.mjs) owns the canonical segment walk (the
// backslash-fold + trim plus the no-op '', '.' segment drop, so two spellings of one file
// ('src/./a.ts', 'src//a.ts') key equal); a hand-copied spelling here would desync the WIRED
// gate's pathspec keying from every other path consumer. That canonical keying is LOAD-BEARING for the pathspec
// chunking below: chunks must be DISJOINT path sets (per-needle counts SUM across them), and one
// file reachable through two pathspecs living in two DIFFERENT chunks would count its hits twice,
// faking the >=2 wired floor for a defined-once symbol. THREE overlap shapes must therefore be
// closed out before chunking, all keyed on the same canonical exact-case segments:
//   - exact duplicates: two spellings of one path collapse through the Set over segment joins;
//   - under-SRC coverage: a card file the SRC pathspec already covers gets no `:(literal)` of its
//     own (pre-chunking it was harmlessly "covered twice" inside one invocation, where git unions
//     pathspecs);
//   - prefix nesting: git matches a `:(literal)` DIRECTORY pathspec against every descendant, so
//     a card dir entry plus a descendant entry ('liba/sub' and 'liba/sub/x.ts') are two pathspecs
//     reaching one file; maximalPaths keeps only the ancestors (the closure below).
// The segment walk (repoRelSegments) and the strict-containment test shared by the under-SRC
// rule and the nesting closure (strictlyUnderSegments: whole segments, so 'liba/subx' is not
// under 'liba/sub'; strict, so equal paths are not under each other and the closure can never
// drop both members of a pair) are contention.mjs's, shared with config-validation.mjs's
// containment rule: one owner, so the two sites cannot drift.
const SRC_SEGS = repoRelSegments(SRC);
// Segment-wise prefix test so 'src2/a.ts' never reads as under 'src/'. sourceDir may legitimately
// be the repo root ('.'), whose zero segments prefix every path.
/** @param {string} p @returns {boolean} */
const underSrc = (p) => {
  const segs = repoRelSegments(p);
  return SRC_SEGS.every((s, i) => segs[i] === s);
};
// The prefix-nesting closure: keep only the MAXIMAL paths (drop every strict descendant of
// another entry; the ancestor's `:(literal)` pathspec already covers it, so dropping the
// descendant loses no coverage). Inputs are the canonical segment joins above, so the comparison
// is exact-case on segment boundaries, the same keying the Set dedup and underSrc use.
/** @param {string[]} paths @returns {string[]} */
const maximalPaths = (paths) => {
  const entries = paths.map((p) => ({ p, segs: p.split('/') }));
  return entries
    .filter((e) => !entries.some((o) => o !== e && strictlyUnderSegments(e.segs, o.segs)))
    .map((e) => e.p);
};
// KNOWN EXPOSURE (documented, not handled): card `files` entries keep their DECLARED case, and
// the `:(literal)` pathspecs built from them match case-exactly (the same git fact the sourceDir
// probe above closes for config). Nothing upstream guarantees a card file's case against the
// tree: claim validates lexically (assertContentionPath) and component-scope's ownership check
// compares through a case-folded key, so a case-typo'd outside-sourceDir entry ('lib/App.ts' over
// a tree 'lib/app.ts') contributes nothing to the scope on ANY platform, and a symbol wired only
// there under-counts (skipWired is the in-band escape). It is NOT fixed with `:(icase)` because
// the whole scope-keying above (the Set dedup, underSrc, maximalPaths) is exact-case, and icase
// pathspecs over exact-case keys would let two case-spellings of one file land in two DISJOINT
// chunks that both match it, double counting toward the >=2 floor, on top of the case-twin
// scope-widening on case-sensitive filesystems (see the sourceDir DECISION above).
const CARD_FILES = [
  ...new Set(
    (Array.isArray(card.files) ? card.files : [])
      .filter((f) => typeof f === 'string' && f.trim() !== '')
      .map((f) => repoRelSegments(f).join('/')),
  ),
].filter((p) => p !== '');
const CARD_SCOPE_FILES = maximalPaths(CARD_FILES).filter((p) => !underSrc(p));
const CARD_FILE_PATHSPECS = CARD_SCOPE_FILES.map((p) => `:(literal)${p}`);
// SRC itself is an entry of the chunked set, so the closure covers it symmetrically: a card
// DIRECTORY entry that strictly CONTAINS sourceDir already reaches everything the SRC pathspec
// would (the under-SRC rule above handles the other direction), and keeping both would double
// count the SRC subtree across chunks exactly like a nested card pair.
const srcCoveredByCardDir = CARD_SCOPE_FILES.some((p) =>
  strictlyUnderSegments(SRC_SEGS, p.split('/')),
);

// A grep SCOPE: `paths` is the variable, board-sized pathspec list, CHUNKED across invocations by
// runGrepOut (git-io.mjs chunkArgs owns the Windows argv-cap rationale); `fixed` rides EVERY chunk
// intact (the style-extension exclusions of CSS_SOURCE_SCOPE below), so it is part of the reserved
// argv budget, never the chunked list. Each scope's `paths` are pairwise-disjoint path sets by
// construction (the dedup + under-SRC + nesting-closure rules above), which is what lets chunk
// outputs merge as a plain sum/union.
/** @typedef {{ paths: string[], fixed?: string[] }} GrepScope */
// The default scope: the configured source dir plus the card's declared files outside it. SRC
// rides under the SAME `:(literal)` magic as the card files: a PLAIN pathspec is also a live
// wildmatch position, and while git's literal leading-directory match still covers the real
// subtree of a bracket-bearing sourceDir ('app/[locale]', the route-dir class wildmatchLiteral
// below exists for), the wildcard fallback ALSO matches sibling paths inside the character class
// (verified against real git: raw 'app/[locale]' matches a file 'app/o'), counting hits OUTSIDE
// the configured scope toward the wired floor. `:(literal)` on a directory matches every
// descendant, with the trailing-slash ('src/'), './'-prefixed, and repo-root ('.') sourceDir
// spellings all verified against real git.
/** @type {GrepScope} */
const DEFAULT_SCOPE = {
  paths: [...(srcCoveredByCardDir ? [] : [`:(literal)${SRC}`]), ...CARD_FILE_PATHSPECS],
};

// A sentinel distinct from the PCRE `null` below: this git predates `--only-matching` (-o,
// git 2.19). The count paths downgrade to the line-count fallback when they see it.
const NO_ONLY_MATCHING = Symbol('git grep lacks -o/--only-matching');

// Run one LOGICAL `git grep`, returning its raw stdout. `args` is the match-mode flags +
// needle(s). `scope` (default `DEFAULT_SCOPE`) supplies the pathspecs appended after `--`; the
// CSS branch overrides it (see `grep` below). Runs in REPO, not the process cwd: the manager may
// invoke this from anywhere, and a wrong cwd would find 0 hits for every symbol and falsely report
// every card as a dead stub. execFileSync is shell-free, so a card-supplied needle containing $,
// backtick, or \\ can't be expanded; the pathspecs are engine-fixed exclude globs, the
// wildmatch-escaped per-entry style globs (wildmatchLiteral), and the `:(literal)`-neutralized
// sourceDir + card file paths, so they can't expand or escape either.
//
// The scope's `paths` list is board-sized (a card can declare hundreds of files, ~35k+ chars of
// pathspecs), so it is CHUNKED across invocations with everything ELSE on the command line (the
// match args, the fixed tail) passed to chunkArgs as the reserved budget: the Windows argv cap
// covers the WHOLE line, and an unchunked pathspec tail once overflowed it on every spawn no
// matter how the -e needles were batched, so the card could never earn its wired-pass receipt and
// the wave wedged behind a diagnostic naming `git grep` instead of the oversized scope. Chunk
// outputs CONCATENATE: every consumer parses newline-terminated `-z` records (or --count records),
// and the chunks are DISJOINT path sets (see GrepScope above), so per-needle counts sum and
// per-(path,line) records union with no double count.
//
// Returns '' on a clean zero-match, null when git rejects the `-P` form itself (a git built
// without PCRE), and NO_ONLY_MATCHING when git rejects `-o`, so each caller can fall back (git's
// capability is constant across chunks, so a mid-stream signal simply reruns the whole scope on
// the fallback form; nothing partial is kept).
// `--untracked` searches not-yet-tracked files too: a fix that CREATES a file defines its symbols
// there, and an index-only grep would read every new-file fix as a dead stub, reverting it forever.
/** @param {string[]} args @param {GrepScope} [scope] @returns {string | null | symbol} */
const runGrepOut = (args, scope = DEFAULT_SCOPE) => {
  const fixed = scope.fixed ?? [];
  const reserved = ['git', 'grep', '--untracked', ...args, '--', ...fixed].reduce(
    (n, a) => n + a.length + 1,
    0,
  );
  let out = '';
  for (const paths of chunkArgs(scope.paths, { reserved })) {
    try {
      out += execFileSync('git', ['grep', '--untracked', ...args, '--', ...paths, ...fixed], {
        cwd: REPO,
        encoding: 'utf8',
        // A common symbol over a large tree can exceed the 1MB default and throw ENOBUFS,
        // which would misreport every symbol as a dead stub.
        maxBuffer: SUBPROCESS_MAX_BUFFER,
      });
    } catch (err) {
      // execFileSync throws a child_process error carrying the subprocess `status` and `stderr`
      // (plus the base Error `message`); cast through the structural shape we read.
      const e = /** @type {{ status?: number; stderr?: Buffer | string; message?: string }} */ (
        err
      );
      // git grep exits 1 with NO output when there are zero matches; that's a legit
      // "0 hits" for this chunk, not an error.
      if (e.status === 1 && !e.stderr?.toString().trim()) continue;
      // An ancient git (pre-2.19) rejects `-o` as an unknown switch; signal the caller to retry
      // with the line-count form rather than aborting the whole gate. This check runs BEFORE the
      // PCRE test below, which order is load-bearing: the unknown-switch refusal prints git's full
      // usage dump, and that dump LISTS '-P, --perl-regexp ... Perl-compatible', so the PCRE regex
      // matches it and would misclassify every -o rejection as a missing-PCRE null, making the
      // line-count fallback unreachable and turning the null into a false dead-stub verdict.
      if (args.includes('-o') && /unknown (switch|option)/i.test(e.stderr?.toString() ?? ''))
        return NO_ONLY_MATCHING;
      // `-P` on a git built without PCRE fails with a stderr naming PCRE/-P support; signal the
      // caller to retry with the portable form rather than aborting the whole gate. GUARDED on
      // the invocation actually carrying `-P`, exactly like the `-o` sniff above: the sniff regex
      // is a loose match over arbitrary stderr, and a stderr-bearing failure on a plain `-F -w`
      // call can coincidentally satisfy it (verified against real git: a card scope under a
      // repo path with a 'pcre' segment yields "warning: could not open directory 'pcre/...':
      // Not a directory" with exit 1). Unguarded, that failure returned null, which
      // batchedGrepCounts folded to '' and counted EVERY symbol 0: a false PROVEN-stub exit 1
      // reverting correct work, instead of the loud exit-2 abort below.
      if (args.includes('-P') && /pcre|perl-compatible|-P\b/i.test(e.stderr?.toString() ?? ''))
        return null;
      // Any OTHER failure (not a git repo, bad SRC) has stderr and must abort loudly.
      return fail(`check-wired: \`git grep\` failed in ${REPO}: ${subprocessErrorMessage(e)}`, 2);
    }
  }
  return out;
};

// Count OCCURRENCES of one needle: `git grep -o` prints one record per match, so a symbol defined
// and referenced on the SAME line (a prettier-kept one-line recursive arrow, a single-line
// stylesheet reusing a class) counts 2 and clears the >=2 floor. `--count` sums matched LINES,
// which undercounts exactly that define+use-on-one-line shape into a false dead-stub revert, so
// it survives only as the fallback for a pre-2.19 git without `-o` (one downgrade flips the whole
// process; strictly the old floor, an undercount that can never fake a pass). null when the `-P`
// form is unsupported (see runGrepOut).
//
// Both forms run with -z (the -o form with -n too) and parse NUL-delimited records, the SAME
// record shape the batched paths below parse, so per-needle/batch parity is literal, not merely
// numeric. The -z form exists to remove a path-QUOTING dependence: without it, a filename
// containing a newline stays one output line only because git escapes control characters in
// paths (modern git prints "a\nb.js", under both core.quotePath settings), and any git that ever
// let the raw newline through would split one match into two counted lines, faking the >=2 wired
// floor for a defined-once symbol. With -z the raw newline lands INSIDE the record's path field:
// a fragment line carries no NUL, is recognizable as not-a-record, and counts nothing, so the
// verdict never leans on quoting behavior.
let onlyMatchingSupported = true;
// PCRE support, learned once process-wide exactly like `-o` above: the first null from a `-P`
// invocation (runGrepOut's guarded sniff) flips this, and every later CSS count goes straight to
// the portable `-F -w` form instead of re-attempting a doomed `-P` spawn per needle per scope.
// The per-needle path (grep) and the batched path (batchedCssCounts) share the flag, so
// whichever runs first teaches the other.
let pcreSupported = true;
/** @param {string[]} args @param {GrepScope} [scope] @returns {number | null} */
const runGrep = (args, scope = DEFAULT_SCOPE) => {
  if (onlyMatchingSupported) {
    const out = runGrepOut(['-n', '-z', '-o', ...args], scope);
    if (out === null) return null;
    if (typeof out === 'string')
      // One true record per match: `path NUL lineno NUL text`, terminated by a newline. A newline
      // INSIDE the path spreads the record over several output lines, but only its tail line
      // carries both NULs (a path fragment cannot contain NUL, and neither the lineno nor the -o
      // match text can contain a newline), so counting exactly-3-field lines counts exactly the
      // matches. Fail-closed either way: a malformed line can only undercount, never inflate.
      return out.split('\n').filter((line) => line.split('\0').length === 3).length;
    onlyMatchingSupported = false; // NO_ONLY_MATCHING: fall through to the line-count form
  }
  // --count composes with -z (verified: one `path NUL count` record per line, a newline-named
  // path again spilling only NUL-less fragment lines), so the count is parsed from the record
  // END: the text after the line's last NUL. A NUL-less line is a path fragment (or git noise)
  // and is skipped; the previous `line.split(':').pop()` parse would have read a purely-numeric
  // fragment (a file named 'x\n7') as a count and inflated the floor. -z long predates -o
  // (git 1.4 vs 2.19), so requiring it adds no new degradation to this pre-2.19 fallback.
  const out = runGrepOut(['--count', '-z', ...args], scope);
  if (typeof out !== 'string') return null;
  return (
    out
      .split('\n')
      .filter((l) => l.includes('\0'))
      .map((l) => Number(l.split('\0').pop()))
      // A non-numeric tail (an odd git warning, malformed output) yields NaN; coalesce to 0 so
      // it can never read as "above the floor" and let a genuine dead stub pass the gate.
      .reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0)
  );
};

/** @param {string} s @returns {boolean} */
const isCssClass = (s) => s.startsWith('.');

// Style-file pathspecs for one DIRECTORY entry of the default scope: every common stylesheet
// extension, each as a `:(glob)` pattern under the entry. `**` matches zero or more leading
// segments, so it covers both a file directly under the entry (`src/app.css`) and a nested one
// (`src/styles/app.css`). The trailing slash on the default SRC ('src/') is stripped so the join
// is a clean 'src/**/*.css', not 'src//**/*.css' (git tolerates the double slash, but the clean
// form is what we document).
//
// Multiple pathspecs are OR'd by git, NOT AND'd: this is why we can't pass `[entry, '*.css']` to
// intersect them (that would still match every file under the entry, JS included). Each glob must
// itself carry the entry prefix AND the extension so the union of them is exactly "style files
// under the entry". git glob matching is EXACT-CASE, which the partition invariant below leans
// on: these globs and CSS_SOURCE_SCOPE's `:(glob,exclude)` tail must select by the SAME spelling.
const STYLE_EXTS = ['css', 'scss', 'sass', 'less', 'styl'];
// Wildmatch-escape an interpolated directory prefix so a `:(glob)` pathspec matches it as the
// LITERAL directory it names while the appended /**/*.<ext> suffix stays a live glob:
// neutralize the wildmatch specials ([ ] * ? \). Square brackets are the live hazard:
// assertContentionPath deliberately admits them ('app/[locale]'-style route dirs are ubiquitous),
// and interpolated RAW the entry becomes a character class that misses in BOTH directions
// (verified against real git): ':(glob)app/[locale]/**/*.css' does NOT match
// 'app/[locale]/theme.css' (the real subtree's stylesheets fall out of the style scope while the
// exclude tail still strips them from the source scope, so a wired class counts 0: a false
// PROVEN dead stub, reverted every wave) and DOES match 'app/l/other.css' (files outside the
// scope counted toward the wired floor). Same bracket-dir lesson as wave-state.mjs checkpoint's
// `:(literal,icase)` kept-file pathspecs; here the suffix must stay a glob, so the prefix is
// escaped instead of literal-quoted. The escape MUST be character-class wrapping ('[' -> '[[]',
// ']' -> '[]]', '*' -> '[*]', '?' -> '[?]'), NEVER backslashes: git for Windows normalizes
// backslashes in pathspecs to forward slashes before matching, so the natural spelling
// ':(glob)app/\[locale\]/**' silently loses its escapes there and reverts to the raw-class
// behavior above in BOTH directions (the windows-latest CI failure shape; see the portability
// ledger in CONTRIBUTING.md). The class spelling matches identically on POSIX (a class of one
// metacharacter is that literal character in wildmatch, with ']' literal as a class's first
// member) and contains no backslash for Windows to rewrite. A literal '\' in the base still
// escapes as '[\\]'; that character cannot appear in a Windows path, so the one
// backslash-bearing output only ever runs where backslashes survive as pattern characters.
/** @param {string} s @returns {string} */
const wildmatchLiteral = (s) =>
  s.replace(/[[\]*?\\]/g, (c) => (c === '\\' ? '[\\\\]' : c === ']' ? '[]]' : `[${c}]`));
/** @param {string} entry @returns {string[]} */
const styleGlobsUnder = (entry) => {
  const base = entry.replace(/\/+$/, ''); // drop trailing slash(es) so the glob is entry/**/*.ext
  return STYLE_EXTS.map((ext) => `:(glob)${wildmatchLiteral(base)}/**/*.${ext}`);
};
// Exact-case extension test: the same spelling the globs above and the exclude tail below match
// by, so the three selectors can never disagree on which side of the partition a file lands.
/** @param {string} p @returns {boolean} */
const hasStyleExt = (p) => STYLE_EXTS.some((ext) => p.endsWith(`.${ext}`));
// Directory-vs-file classification for a card scope entry, off the working tree (the tree
// `git grep --untracked` searches). The distinction is LOAD-BEARING in both directions: a glob
// emitted under an entry that exists as a plain FILE makes `git grep --untracked` print a
// "could not open directory ...: Not a directory" WARNING (verified against real git), which
// runGrepOut reads as a hard failure (any stderr beside status 1), exit-2-wedging the gate; and
// a `:(literal)` emitted for a style-NAMED directory would overlap that same entry's globs
// across pathspec chunks (a literal dir pathspec matches every descendant), double counting its
// style files. lstat, NOT stat: git sees a symlink as a blob (it never tracks through one), so a
// symlink-to-directory must classify as a file here, or its style-named blob would fall out of
// BOTH scopes (globs under it match nothing in git's view while the exclude tail still strips
// it from the source side). A nonexistent entry classifies as a file, which is safe: its
// `:(literal)` (or no pathspec at all) matches nothing with EMPTY stderr, the ordinary
// zero-match shape (verified; the stderr warning above is specific to an EXISTING
// non-directory).
/** @param {string} p @returns {boolean} */
const isDirEntry = (p) => {
  try {
    return lstatSync(join(REPO, p)).isDirectory();
  } catch {
    return false;
  }
};

// Count references to `needle` with a whole-token match, not a bare substring. A plain `-F`
// (fixed-string) count lets `useFoo` match `useFooBar`, so a dead export that is a substring of an
// unrelated identifier would clear the >=2 reference floor and let a stub pass. Strategy by symbol
// shape:
//   - JS identifiers: `-F -w` anchors both ends on word boundaries, so `useFoo` does not match
//     `useFooBar`. This is the common, high-value case (the floor-2 comment's own `useFooPanel`).
//   - CSS selectors ('.x-y'): counted over TWO scopes whose counts SUM (they exactly partition
//     the default scope, see THE STYLE/SOURCE PARTITION below), each under its own precision
//     guard, because a class legitimately lives in stylesheets AND in non-style source (a
//     CSS-in-JS template literal defining it, a querySelector string referencing it).
//     A style-files-only scope once made a CSS-in-JS card count 0 forever: a PROVEN-stub exit 1
//     reverting correct work every wave, with no in-band escape because even the skipWired
//     presence floor was evaluated under the same scoping. The confounders, per scope:
//       (a) Property-access inflation in source: a JS property access `obj.active` contains the
//           substring '.active', so a naive count of needle `.active` over ALL of SRC also counts
//           every `obj.active` in the JS, and a dead class (defined once in CSS, referenced
//           nowhere) would clear the >=2 floor purely on unrelated property accesses: the exact
//           dead stub this gate exists to catch. Inside a STYLESHEET `.active` is ALWAYS a
//           selector, never a property access, so STYLE_SCOPE needs no leading anchor and every
//           real selector form (`.active`, `a.active`, `.foo.active`) counts. In the NON-STYLE
//           source half (CSS_SOURCE_SCOPE) a fixed-width negative lookbehind rejects a match
//           preceded by an identifier char or a call/index/optional-chain tail (`obj.active`,
//           `get().active`, `arr[i].active`, `obj?.active`), while the string/template selector
//           spellings ('.active' quoted, backtick-embedded CSS-in-JS, `&.active`) stay countable.
//           A compound selector INSIDE a JS string ('.foo.active') is rejected too: an accepted
//           undercount, the fail-safe direction (it can only miss a reference, never mint one),
//           and stylesheet compounds still count via STYLE_SCOPE.
//       (b) BEM-sibling overcount: git treats '-' as a word boundary, so `-w` would still match
//           `.my-class-extended` for needle `.my-class`. A PCRE (`-P`) match anchoring the END on
//           a CSS token terminator (not another name char or hyphen) stops a longer BEM sibling
//           from counting. Falls back to `-F -w` on both scopes if this git lacks PCRE, never
//           failing the gate: `-w`'s own edge rule keeps the leading side of (a) honest in the
//           fallback (`obj.active` is rejected because the char before the match is a word char);
//           it loses only the BEM-sibling precision of (b) and the `).`/`].`/`?.` closer rejects.
// Hoist the scope lists out of the per-symbol loop: they are SRC/card-derived and constant across
// every CSS needle.
//
// ── THE STYLE/SOURCE PARTITION ──────────────────────────────────────────────────────────
// INVARIANT (load-bearing for the two-scope sum in `grep` and batchedCssCounts): STYLE_SCOPE and
// CSS_SOURCE_SCOPE must exactly PARTITION the default scope: every file reachable through
// DEFAULT_SCOPE's pathspecs is counted in exactly ONE of the two summed scopes, and nothing
// outside DEFAULT_SCOPE is counted in either. A coverage GAP (a file in neither) reads a
// genuinely wired selector as a dead stub, and exit 1 is this script's PROVEN verdict: the
// manager reverts the verified work and the card wedges deterministically. An OVERLAP (a file
// in both) double counts one definition, faking the >=2 floor for a selector referenced nowhere.
//
// The construction makes the two sides mirror by shared spelling: both select by the SAME
// exact-case STYLE_EXTS extensions. STYLE_SCOPE is the style-extension restriction of
// DEFAULT_SCOPE's own entries: per DIRECTORY entry (SRC when the under-SRC/srcCoveredByCardDir
// rules keep it, plus every card dir entry, dir-vs-file decided by isDirEntry), the
// styleGlobsUnder globs; per card FILE entry whose own name carries an exact-case style
// extension, its `:(literal)` unchanged (a card file without one needs no style pathspec: the
// exclude tail below leaves it on the source side). CSS_SOURCE_SCOPE is DEFAULT_SCOPE minus the
// same exact-case extensions, as a fixed `:(glob,exclude)` tail riding every pathspec chunk. So
// for any file F reachable through DEFAULT_SCOPE: F named *.<ext> exact-case under a directory
// entry -> that entry's glob counts it, the exclude tail strips it from the source side (once in
// STYLE); F a card FILE entry named *.<ext> exact-case -> its literal counts it, the exclude
// strips it (once in STYLE); every other F, a stylesheet with a non-lowercase extension
// (src/App.CSS) included -> no style pathspec matches it and the exclude tail does not strip it
// (once in SOURCE).
//
// The non-lowercase-extension leg is the ACCEPTED residue of the exact-case mirror: src/App.CSS
// counts on the SOURCE side, under the property-access lookbehind guard (below), so its plain
// selectors (`.foo { ... }`) count while compound spellings (`.foo.active`) do not: a fail-safe
// undercount (it can only miss a reference, never mint one), strictly better than the previous
// shape, where an ICASE exclude stripped such a file from the source scope while the exact-case
// globs never admitted it to the style scope, so it counted ZERO everywhere. The previous
// shape's other gap closes the same way: a stylesheet reachable only through a card DIRECTORY
// entry (the entry's own name carries no style extension, so the old card-file filter never
// admitted it) is now covered by that entry's styleGlobsUnder globs. And dropping icase revokes
// nothing it was protecting: it existed so a card-listed 'src/A.CSS' (then a STYLE literal)
// could not ALSO be reached through the SRC pathspec on the source side, but with the card-file
// filter ALSO exact-case now, src/A.CSS gets no STYLE literal at all (and is dropped from
// CARD_SCOPE_FILES by the under-SRC rule like any other SRC-covered card file), so it counts
// exactly once, on the source side, through SRC: no double count from any entry class.
//
// CHUNK DISJOINTNESS (LOAD-BEARING: STYLE_SCOPE.paths is chunked, and per-needle counts SUM
// across chunks, so its entries must stay pairwise-disjoint): the underlying entries are
// pairwise disjoint subtrees by DEFAULT_SCOPE's own construction (maximalPaths keeps only
// ancestors; underSrc and srcCoveredByCardDir close SRC-vs-card-dir nesting in both directions;
// reused here, never respelled), so globs under different entries match disjoint sets; the
// per-extension globs under ONE entry are disjoint because no filename ends in two of the
// extensions; and a literal file entry is itself a maximal, outside-SRC entry no other entry's
// glob can reach, while isDirEntry keeps any one entry from carrying a literal AND globs at
// once (the style-NAMED-directory shape, where the literal would match every descendant the
// globs also match).
/** @type {GrepScope} */
const STYLE_SCOPE = {
  paths: [
    ...(srcCoveredByCardDir ? [] : styleGlobsUnder(SRC)),
    ...CARD_SCOPE_FILES.flatMap((p) =>
      isDirEntry(p) ? styleGlobsUnder(p) : hasStyleExt(p) ? [`:(literal)${p}`] : [],
    ),
  ],
};
// The non-style half of the partition: the default scope MINUS every exact-case style extension,
// as a fixed `:(exclude)` tail riding every pathspec chunk. EXACT-CASE (no icase), mirroring the
// styleGlobsUnder globs and the hasStyleExt literal filter character for character: an icase
// exclude here is exactly how src/App.CSS once vanished from both scopes (stripped here, never
// admitted there), the partition invariant's coverage-gap failure mode.
const STYLE_EXCLUDE_PATHSPECS = STYLE_EXTS.map((ext) => `:(glob,exclude)**/*.${ext}`);
/** @type {GrepScope} */
const CSS_SOURCE_SCOPE = { paths: DEFAULT_SCOPE.paths, fixed: STYLE_EXCLUDE_PATHSPECS };
// The (a) property-access guard for CSS_SOURCE_SCOPE, fixed-width so PCRE1 and PCRE2 builds both
// take it. Prepended to the per-needle pattern and the batched alternation alike.
const CSS_SOURCE_LOOKBEHIND = '(?<![\\w$)\\]?])';

// A `-F -w` count can never legitimately be null: runGrepOut's capability sniffs are guarded on
// the invocation carrying `-P`/`-o`, so `-F -w` either counts or aborts loudly inside runGrep.
// ENFORCE that instead of casting over it: the old `/** @type {number} */` casts let an
// unexpected null flow into `hits < floor`, where it coerces to 0 and exits 1, this script's
// PROVEN-stub verdict, bounce-reverting a correctly wired card. An invariant break must land in
// the documented exit-2 could-not-run class.
/** @param {number | null} count @param {string} needle @returns {number} */
const countOrAbort = (count, needle) => {
  if (count === null)
    fail(
      `check-wired: the -F -w count for ${JSON.stringify(needle)} returned no verdict (a capability sniff fired on a flag the invocation never carried); cannot wire-check. Gate could not run.`,
      2,
    );
  return count;
};

/** @param {string} needle @returns {number} */
const grep = (needle) => {
  if (isCssClass(needle)) {
    // Consult (and teach) the process-wide pcreSupported flag: without it, a PCRE-less git paid
    // a doomed `-P` spawn per CSS needle (per scope) before every fallback.
    if (pcreSupported) {
      const style = runGrep(['-P', '-e', `${pcreLiteral(needle)}(?![\\w-])`], STYLE_SCOPE);
      if (style !== null) {
        // The two scopes exactly partition the default scope (THE STYLE/SOURCE PARTITION above),
        // so the sum counts each occurrence exactly once.
        const source = runGrep(
          ['-P', '-e', `${CSS_SOURCE_LOOKBEHIND}${pcreLiteral(needle)}(?![\\w-])`],
          CSS_SOURCE_SCOPE,
        );
        if (source !== null) return style + source;
      }
      // null from either scope: this git lacks PCRE, a capability constant for the whole
      // process, so remember it (nothing partial is kept; the fallback recounts both scopes).
      pcreSupported = false;
    }
    // CSS fallback when `-P` is unavailable: `-F -w` over the same two scopes (see (b) above for
    // what the fallback keeps and loses).
    return (
      countOrAbort(runGrep(['-F', '-w', '-e', needle], STYLE_SCOPE), needle) +
      countOrAbort(runGrep(['-F', '-w', '-e', needle], CSS_SOURCE_SCOPE), needle)
    );
  }
  // JS identifiers: word-boundary fixed-string over the source dir + the card's files (the
  // default scope).
  return countOrAbort(runGrep(['-F', '-w', '-e', needle]), needle);
};

// Floor 2 keys off reference vs definition by hit count, not symbol shape: at floor 1
// a camelCase dead export (`export const useFooPanel` nothing imports) would pass, while a
// defined-once UPPER_SNAKE constant must not false-fail. So every definable symbol (CSS selector
// or JS identifier, single-char included: the grep is `-F -w` word-anchored, so even a one-char
// needle like `S` matches only the standalone token, never a `Set`/`useState` substring, and the
// >=2 floor is as sound for it as for any longer name) needs >= 2 hits. Only a symbol that is
// neither a selector nor an identifier (an odd token whose word boundaries git can't anchor)
// stays at the presence-only floor of 1.
//
// This greps a string; it does not parse an AST or consult an exports table, so it cannot prove
// the second hit is a real use, nor that a symbol is exported. A symbol that by design appears
// only once (a write-only or registered-by-string export) trips this; mark such a card
// `skipWired: true` to relax the floor to mere presence.
/** @param {string} s @returns {boolean} */
const isDefinable = (s) => isCssClass(s) || /^[A-Za-z_$][\w$]*$/.test(s);

// ── Batched counting for the common case ────────────────────────────────────────────────
// The per-symbol grep() above spawns one git subprocess per needle; for a card reporting S
// symbols that is S serial forks whose spawn+tree-walk cost dwarfs the matching. Symbols whose
// EDGE characters are word characters ([A-Za-z0-9_]) can instead share a `git grep -n -z -F -w`
// with repeated -e needles, attributing each matched line to its needle(s) here: for such
// needles `-w` is unambiguous (the character adjacent to a match must not be a word character),
// so the JS-side scan reproduces git's verdict exactly. Anything else keeps the per-needle grep,
// where git's own engine owns the boundary semantics: CSS selectors (the -P lookahead + fallback
// dance) and the rare `$`-edged identifier (grep engines differ on boundaries at a non-word edge
// character, and a wrong count here flips a keep/revert verdict). The batch counts OCCURRENCES
// per needle (every word-anchored match on a line, not just the line), the same quantity the
// per-needle `git grep -o` records count, and both paths parse the same `-n -z` NUL-record
// stream (see runGrep for the path-quoting hazard that form removes), so the two paths agree by
// construction; the self-test pins that parity on adversarial fixtures, a newline-named file
// included. (On a pre-2.19 git the per-needle path degrades to line counts (see runGrep), so
// only there can the two shapes' floors differ, and only as an undercount.)
/** @param {string} ch @returns {boolean} */
const isWordChar = (ch) => /^[A-Za-z0-9_]$/.test(ch);
/** @param {string} s @returns {boolean} */
const isBatchable = (s) => !isCssClass(s) && isWordChar(s[0] ?? '') && isWordChar(s.slice(-1));
// How many times does `needle` appear in `text` with no word character adjacent on either side?
// Exactly git's `-F -w` rule for a word-char-edged needle, counted per occurrence so a symbol
// defined and used on ONE line still counts twice (the same-line define+use the floor must see).
// The walk mirrors git's two advance rules so the counts agree by construction: a COUNTED match
// advances past its own end (`git grep -o` records non-overlapping matches; the needle's EDGES
// are word chars, but an interior non-word char ($, -, .) lets a later candidate start inside a
// counted match and still satisfy both boundaries, e.g. needle `a$a` on the line `a$a$a`, which
// git counts once and an every-index walk would count twice, letting a symbol defined exactly
// once fake the >=2 wired floor), while a boundary-REJECTED candidate advances one char (git
// retries from the next position, so a later overlapping candidate can still legitimately match).
/** @param {string} text @param {string} needle @returns {number} */
const wordMatchCountInLine = (text, needle) => {
  let count = 0;
  let i = text.indexOf(needle);
  while (i !== -1) {
    const before = i === 0 ? '' : (text[i - 1] ?? '');
    const after = text[i + needle.length] ?? '';
    const matched = !(before && isWordChar(before)) && !(after && isWordChar(after));
    if (matched) count++;
    i = text.indexOf(needle, matched ? i + needle.length : i + 1);
  }
  return count;
};
/** @param {string[]} needles @returns {Map<string, number>} occurrence count per needle */
const batchedGrepCounts = (needles) => {
  /** @type {Map<string, number>} */
  const counts = new Map(needles.map((n) => [n, 0]));
  // The needle list is CHUNKED so each -e batch stays argv-safe (git-io.mjs chunkArgs owns the
  // Windows argv-cap rationale); the scope's pathspecs are the SECOND chunked dimension, owned by
  // runGrepOut, which reserves each needle chunk's length out of the pathspec budget so the whole
  // line stays under the cap. Each needle chunk's lines are scanned for that chunk's needles
  // ONLY, and the merge across chunks is a plain union: the deduped needles partition across
  // chunks, every line containing needle B word-anchored is matched by B's own -e in B's chunk
  // (so B loses no line by not being scanned against another chunk's output), and scanning B only
  // in its own chunk means a line matching needles from two chunks can never count B twice.
  // (Across PATHSPEC chunks the union argument is runGrepOut's: disjoint path sets, so the
  // concatenated record stream carries each matched line exactly once.)
  //
  // perArg 3: every needle rides with its own '-e' companion ('-e' + a separator), and chunkArgs
  // must count those chars into the budget per needle, or thousands of short symbols would fit
  // one "8000" chunk whose real interleaved footprint far exceeds it (git-io.mjs owns the
  // arithmetic).
  for (const chunk of chunkArgs(needles, { perArg: 3 })) {
    // -z NUL-separates path/lineno from the line text, so a needle occurring in a FILE PATH (or a
    // path containing ':') can never be miscounted as a reference; only the matched text is scanned.
    // A newline INSIDE a path sheds only NUL-less fragment lines, whose slice(2) record text is
    // empty and counts nothing (the same record rule runGrep applies per needle).
    const out = runGrepOut(['-n', '-z', '-F', '-w', ...chunk.flatMap((n) => ['-e', n])]);
    // A -F -w invocation carries neither -P nor -o, and runGrepOut's capability sniffs are
    // guarded on those flags, so `out` is always a string here ('' is a clean zero-match).
    // ENFORCED, not assumed: this line once folded an unguarded-sniff null to '' and counted
    // every symbol in the chunk 0, a false PROVEN-stub exit 1 that reverted correct work, so an
    // invariant break must abort in the exit-2 could-not-run class instead of reading as zero.
    if (typeof out !== 'string')
      fail(
        'check-wired: a -F -w `git grep` returned a capability sentinel (a sniff fired on a flag the invocation never carried); cannot wire-check. Gate could not run.',
        2,
      );
    for (const line of out.split('\n')) {
      if (!line) continue;
      const text = line.split('\0').slice(2).join('\0');
      // A git `-w -F` line matched SOME needle, but most of the chunk's needles are not on it. No
      // presence pre-check is needed: wordMatchCountInLine's first statement is `indexOf(needle)`,
      // which fast-returns 0 for an absent needle at the same cost a `text.includes` guard would pay,
      // and adding the guard would only re-scan the line a second time for the needles that ARE
      // present (the hot case). Let the count walk short-circuit on its own indexOf.
      for (const needle of chunk)
        counts.set(needle, (counts.get(needle) ?? 0) + wordMatchCountInLine(text, needle));
    }
  }
  return counts;
};
const batchedHits = batchedGrepCounts([...new Set(symbols)].filter(isBatchable));

// ── Batched counting for SIMPLE CSS selectors ─────────────────────────────────────────
// The identifier batch above cannot host CSS needles (they need the -P lookahead form, not
// -F -w), but simple class selectors ('.'+[\w-]+ only) can share a `git grep -o -P` by
// alternating the escaped needles longest-first under the same (?![\w-]) terminator: a style
// card reporting N selectors otherwise pays N serial fork+tree-scan subprocesses per WIRED run.
// Attribution is exact: the lookahead is zero-width, so each -o record's match text IS one
// needle verbatim. Parity with N separate greps holds for the SIMPLE shape only: interiors are
// all word/hyphen chars and every needle starts with '.', so two needles' matches can only
// overlap when they start at the same position (a prefix pair like '.pill'/'.pill-x'), where
// longest-first alternation decides exactly as the per-needle greps would (the longer matches
// iff present with its terminator, and precisely there the shorter's own lookahead would have
// rejected). A COMPOUND selector ('.a.b') breaks that argument (its interior '.' lets another
// needle's match start mid-span, and the alternation's non-overlapping scan would swallow it),
// so anything non-simple keeps the per-needle path, as does the whole set when this git lacks
// -P or -o (runGrepOut's null/NO_ONLY_MATCHING signals) or when there is only one selector
// (nothing to batch).
//
// The needle list is CHUNKED so each alternation pattern stays argv-safe (git-io.mjs chunkArgs
// owns the Windows argv-cap rationale; runGrepOut chunks the pathspec dimension against each
// pattern's reserved length). The cross-chunk merge is a plain union: the deduped needles
// partition across chunks, each chunk's -o records are that chunk's needles verbatim, and a
// prefix pair SPLIT across chunks still decides per-needle-exactly because every chunk's
// pattern carries the (?![\w-]) terminator (the shorter needle's own chunk rejects the longer
// sibling's span just as its per-needle lookahead would).
/** @param {string} s @returns {boolean} */
const isSimpleCssClass = (s) => /^\.[\w-]+$/.test(s);
/** @param {string[]} needles @returns {Map<string, number>} counts for the batched needles */
const batchedCssCounts = (needles) => {
  /** @type {Map<string, number>} */
  const counts = new Map();
  if (needles.length < 2) return counts;
  // Already learned (a doomed -P attempt earlier in this process): go straight to the
  // per-needle path, which consults the same flag and takes -F -w without another spawn.
  if (!pcreSupported) return counts;
  // perArg 1: each simple needle joins the alternation pattern with exactly one char of overhead
  // beyond chunkArgs's per-arg separator allowance: pcreLiteral escapes only the leading '.' (the
  // simple shape's interior is [\w-], escape-free), and the '|' joiner is the separator char the
  // budget already counts. So the counted budget equals the pattern's real contribution and the
  // chunk stays within the bound the two-dimension arithmetic assumes (git-io.mjs).
  for (const chunk of chunkArgs(needles, { perArg: 1 })) {
    const alternation =
      '(?:' +
      [...chunk]
        .sort((a, b) => b.length - a.length)
        .map(pcreLiteral)
        .join('|') +
      ')(?![\\w-])';
    for (const needle of chunk) counts.set(needle, 0);
    // The same two-scope sum as the per-needle CSS path in `grep`: the style scope under the bare
    // terminator, the non-style source scope under the property-access lookbehind (zero-width, so
    // each -o record's match text is still one needle verbatim). The scopes exactly partition the
    // default scope (THE STYLE/SOURCE PARTITION above), so accumulating both record streams
    // counts each occurrence exactly once.
    for (const [pattern, scope] of /** @type {[string, GrepScope][]} */ ([
      [alternation, STYLE_SCOPE],
      [CSS_SOURCE_LOOKBEHIND + alternation, CSS_SOURCE_SCOPE],
    ])) {
      // -n -z like the identifier batch: NUL-separated path/lineno/match records, so a needle
      // inside a FILE PATH can never be miscounted; the match text is the record's third field. A
      // newline INSIDE a path sheds only NUL-less fragment lines, whose empty record text equals
      // no needle.
      const out = runGrepOut(['-n', '-z', '-o', '-P', '-e', pattern], scope);
      // no -P / no -o on this git: per-needle fallback for the WHOLE set (an empty map, exactly
      // the all-or-nothing shape the unbatched code took), not a partial one earlier chunks or
      // the sibling scope seeded. Record WHICH capability was missing on the shared flags, so
      // the per-needle path never re-attempts the same doomed spawn (git's capability is
      // constant across the process).
      if (typeof out !== 'string') {
        if (out === null) pcreSupported = false;
        else onlyMatchingSupported = false;
        return new Map();
      }
      for (const line of out.split('\n')) {
        if (!line) continue;
        const match = line.split('\0').slice(2).join('\0');
        const count = counts.get(match);
        if (count !== undefined) counts.set(match, count + 1);
      }
    }
  }
  return counts;
};
const batchedCssHits = batchedCssCounts([...new Set(symbols)].filter(isSimpleCssClass));

const skip = card.skipWired === true;
const stubs = [];
for (const sym of symbols) {
  const hits = batchedHits.get(sym) ?? batchedCssHits.get(sym) ?? grep(sym);
  // The effective floor, computed once so the message can never contradict the check: floor 2
  // for a definable export/selector (must be defined AND referenced; hits count occurrences, so
  // a same-line define+use clears it), floor 1 for a token that is neither a selector nor an
  // identifier (presence only), and skipWired relaxes every symbol to presence.
  const floor = skip ? 1 : isDefinable(sym) ? 2 : 1;
  if (hits < floor) {
    stubs.push(
      skip
        ? `${sym} (${hits} hits, need >=1: skipWired relaxes the reference floor, but the symbol must still be present)`
        : `${sym} (${hits} hit${hits === 1 ? '' : 's'}, need >=${floor}: defined but not wired? set skipWired:true on the card if this symbol is intentionally referenced only at its definition)`,
    );
  }
}

if (stubs.length) {
  console.error(`✗ ${card.id} appears UNWIRED; these symbols are dead stubs:`);
  for (const s of stubs) console.error(`    ${s}`);
  console.error(
    `  A green build does not mean it renders. Inspect the tree before the visual gate.`,
  );
  process.exit(1);
}

recordWiredPass(card.id);
console.log(`✓ ${card.id}: all ${symbols.length} symbol(s) present + referenced, wired.`);
