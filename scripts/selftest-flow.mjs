#!/usr/bin/env node
// @ts-check
// selftest-flow.mjs: the executable spec for the manager-procedure invariants.
//
// selftest.mjs proves the adoption path and selftest-coverage.mjs pins per-module behavior.
// This file drives the cross-script FLOWS orchestrator.md assigns to the manager: the
// red-verdict revert (component-granular `git restore` against the captured BASE), the
// wave-state.mjs component lifecycle as real subprocesses (batch file + scope snapshot,
// out-of-scope refusal, the code-mode verdict receipts, the kept-files wave freeze and its
// checkpoint), the engine-owned wontfix decline (reason machine-required, settled-stub dedup),
// the wave-state-core guard set, the single-manager lock races, the
// panel-fingerprint staleness cycle (gen-panel bake → threaded triage-input → refusal after a
// config edit → regenerate and re-thread), and FIX_RESULT schema parity between fix-results.mjs
// and the generated sprint-fix.js.
//
// Run:  node scripts/selftest-flow.mjs          (or `npm test`, which prints it last)
// One block: SELFTEST_BLOCK=<name> node scripts/selftest-flow.mjs
// Exit 0 = every flow invariant holds.

import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CODE_CONFIG,
  CODE_PKG,
  ENGINE,
  STD_PATHS,
  statePath,
  bad,
  block,
  capture,
  expectEq,
  expectMatch,
  expectThrows,
  finish,
  git,
  gitInitCommit,
  ok,
  readJson,
  run,
  runFail,
  scaffold,
  starterBoard,
  writeBoard,
  writeJson,
} from './selftest-harness.mjs';
import {
  acceptComponent,
  beginVerification,
  claimComponent,
  clearKeptFiles,
  requeueComponent,
} from './wave-state-core.mjs';
import { newestWave, appendLog } from './board-io.mjs';
import { acquireManagerLock, lockPath, releaseManagerLock } from './manager-lock.mjs';
import { FIX_RESULT_SCHEMA } from './fix-results.mjs';
import {
  BASELINE_GREEN_FILE,
  DEFAULT_GATES,
  DIFF_VERDICT_FILE,
  EASY_FIX_MODEL,
  gateCmd,
  GATE_VERDICT_FILE,
  HARD_FIX_MODEL,
  JUDGE_MODEL,
  verifyString,
  WIRED_PASS_DIR,
  wiredPassFileName,
} from './config-core.mjs';
import { CARD_STATUSES, CURSOR_PHASES } from './statuses.mjs';
import { STARTER_DEFAULTS, starterDefaultWarnings } from './config-validation.mjs';
import { componentScopePath } from './component-scope.mjs';

const NOW = new Date().toISOString();

// The engine repo root comes from the harness's ENGINE (itself engine.mjs's ENGINE_ROOT, the one
// owner of the root spelling): the two owner documents the drift locks read (types.d.ts,
// board.schema.md) resolve against it. The scaffolded consumers copy these files verbatim, so
// pinning the source of truth here pins every copy.

// Extract the single-quoted members of a TypeScript string-literal union from a .d.ts source, given
// a regex that captures the union body in group 1. Returns them in source order, or null if the
// anchor did not match. Kept as one extractor so the CardStatus and FixResult.status pins share the
// quoted-member parse and cannot diverge on how a union text is read.
/** @param {string} source @param {RegExp} anchor @returns {string[] | null} */
const unionMembers = (source, anchor) => {
  const decl = anchor.exec(source);
  if (!decl || decl[1] === undefined) return null;
  const members = decl[1].match(/'([^']+)'/g);
  return members ? members.map((m) => m.slice(1, -1)) : [];
};
// The CardStatus top-level alias (`type CardStatus = 'a' | ... ;`).
const CARD_STATUS_UNION = /type\s+CardStatus\s*=([^;]*);/;
// The CursorPhase top-level alias (`type CursorPhase = 'a' | ... ;`).
const CURSOR_PHASE_UNION = /type\s+CursorPhase\s*=([^;]*);/;
// The FixResult.status property union. Anchor on the `status:` key whose value is a quoted-literal
// union (Card.status?: CardStatus is a bare type reference, so requiring a leading quote skips it).
const FIX_STATUS_UNION = /\bstatus\s*:\s*('[^;]*);/;

/** @param {string} id @param {string[]} files @param {Partial<Card>} [extra] @returns {Card} */
const todoCard = (id, files, extra = {}) => ({
  id,
  kind: 'bug',
  severity: 'med',
  surface: 'cli',
  title: `title ${id}`,
  detail: `detail ${id}`,
  files,
  verify: 'test',
  status: 'todo',
  ...extra,
});

// Build an IN-PROCESS flow board fixture off the ONE runtime starter shape (board-io
// starterBoard), overriding only the cards and, when a case needs them, the locks/cursor: the
// wave-state-core guard blocks pass these Board objects directly. File-backed board fixtures go
// through the harness writeBoard instead. A field added to the board shape flows in through
// starterBoard, not a re-typed literal here.
/** @param {Card[]} cards @param {{ locks?: Lock[], cursor?: Cursor }} [state] @returns {Board} */
const boardOf = (cards, state = {}) => ({
  ...starterBoard('flow', 'flow'),
  ...(state.cursor ? { cursor: state.cursor } : {}),
  ...(state.locks ? { locks: state.locks } : {}),
  cards,
});

/** @param {string} dir @returns {Board} */
const readBoardFile = (dir) => /** @type {Board} */ (readJson(join(dir, STD_PATHS.board)));

/** @param {Board} board @param {string} id @returns {Card|undefined} */
const cardOf = (board, id) => board.cards.find((card) => card.id === id);

// Commit the scaffolded consumer as the wave baseline (via the shared gitInitCommit fixture, which
// pins identity + core.autocrlf and throws on failure) and return BASE, the sha every documented
// revert restores against (never ambient HEAD).
/** @param {string} dir @returns {string} */
const gitBaseline = (dir) => {
  gitInitCommit(dir);
  return git(dir, ['rev-parse', 'HEAD']).trim();
};

/** @param {string} dir @returns {string} */
const porcelain = (dir) => run('git status --porcelain', 'git', ['status', '--porcelain'], dir);

// Code-mode claim requires the presence-only baseline-green receipt (verify-gates.mjs --baseline
// writes it on a green BASE run; the baseline-receipt block drives that real producer). Every
// other code-mode block SEEDS it, the same way the gate-verdict fixtures are seeded, so the
// claims under test exercise their own pin rather than the baseline gate. checkpoint sweeps the
// receipt, so a block that claims again after a checkpoint re-seeds.
/** @param {string} dir @returns {void} */
const seedBaselineGreen = (dir) =>
  writeFileSync(
    statePath(dir, BASELINE_GREEN_FILE),
    JSON.stringify({ tree: 'seeded', at: NOW }) + '\n',
  );

try {
  // ================================ BLOCK: revert-path ================================
  // orchestrator.md VERIFY fail/revert: a red verdict restores the UNION of declared `files` +
  // reported `filesTouched` against the captured BASE, at COMPONENT granularity when cards share
  // files, then requeues the component with a critique. The state dir is gitignored (the
  // checkpoint diff assert requires operational state outside the wave diff), so a correct
  // restore leaves the porcelain EMPTY.
  await block('revert-path', () => {
    const consumer = scaffold('flow-revert', {
      config: CODE_CONFIG,
      pkg: CODE_PKG,
      src: {
        '.gitignore': 'notes/\n',
        'src/a.js': 'export const alpha = 1;\n',
        'src/helper.js': 'export const helper = 2;\n',
        'src/shared.js': 'export const shared = 3;\n',
        'src/m1.js': 'export const m1 = 4;\n',
        'src/m2.js': 'export const m2 = 5;\n',
      },
    });
    writeBoard(consumer.dir, [
      todoCard('R-1', ['src/a.js']),
      todoCard('M-1', ['src/shared.js', 'src/m1.js']),
      todoCard('M-2', ['src/shared.js', 'src/m2.js']),
    ]);
    const BASE = gitBaseline(consumer.dir);
    expectMatch('BASE is a commit sha', BASE, /^[0-9a-f]{40}$/);
    seedBaselineGreen(consumer.dir); // requeue leaves the receipt standing, so one seed serves the block

    // Single-card component: the worker edits the declared file plus one extra file that exists
    // only in its reported filesTouched, then the verdict comes back red (simulated).
    run(
      'claim R-1',
      'node',
      [consumer.S('wave-state.mjs'), 'claim', '1', JSON.stringify(['R-1'])],
      consumer.dir,
    );
    writeFileSync(join(consumer.dir, 'src/a.js'), 'export const alpha = 100; // red\n');
    writeFileSync(join(consumer.dir, 'src/helper.js'), 'export const helper = 200; // red\n');
    // The requeue door refuses an UNRESTORED tree (restore-then-requeue is machine-enforced, not
    // choreography): with the worker's edits still dirty, requeue names the residue and changes
    // nothing, so the failed bytes cannot ride the released locks into the next claim's snapshot.
    const dirtyRequeue = runFail(
      'requeue with the worker edits still dirty is refused',
      'node',
      [
        consumer.S('wave-state.mjs'),
        'requeue',
        JSON.stringify(['R-1']),
        'gates red: alpha regressed',
      ],
      consumer.dir,
    );
    expectEq('the unrestored-requeue refusal exits 1', dirtyRequeue.status, 1);
    expectMatch(
      'the refusal names the residue paths and the restore remedy',
      dirtyRequeue.out,
      /cannot requeue: the tree still differs from the claim-time snapshot at: src\/a\.js, src\/helper\.js[\s\S]*git restore --source=\$BASE/,
    );
    const stillHeld = readBoardFile(consumer.dir);
    expectEq(
      'the refused requeue left the card claimed',
      cardOf(stillHeld, 'R-1')?.status,
      'claimed',
    );
    expectEq('the refused requeue left the lock held', (stillHeld.locks ?? []).length, 1);
    git(consumer.dir, ['restore', `--source=${BASE}`, '--', 'src/a.js', 'src/helper.js']);
    expectEq(
      'tree is porcelain-clean after the declared+touched union restore',
      porcelain(consumer.dir).trim(),
      '',
    );
    run(
      'requeue R-1 with the red critique',
      'node',
      [
        consumer.S('wave-state.mjs'),
        'requeue',
        JSON.stringify(['R-1']),
        'gates red: alpha regressed',
      ],
      consumer.dir,
    );
    const afterSingle = readBoardFile(consumer.dir);
    expectEq('R-1 is back to todo', cardOf(afterSingle, 'R-1')?.status, 'todo');
    expectMatch(
      'R-1 detail carries the VERIFY FAIL critique',
      String(cardOf(afterSingle, 'R-1')?.detail),
      /VERIFY FAIL: gates red: alpha regressed/,
    );
    expectEq('requeue released the R-1 lock', (afterSingle.locks ?? []).length, 0);

    // A no-edit bounce ("already on HEAD") passes the restore guard trivially: the tree equals
    // the claim-time snapshot, so requeue proceeds with nothing to restore.
    run(
      're-claim R-1 for a no-edit bounce',
      'node',
      [consumer.S('wave-state.mjs'), 'claim', '1', JSON.stringify(['R-1'])],
      consumer.dir,
    );
    run(
      'a no-edit bounce requeues clean',
      'node',
      [consumer.S('wave-state.mjs'), 'requeue', JSON.stringify(['R-1']), 'already on HEAD'],
      consumer.dir,
    );
    expectEq(
      'the no-edit bounce released its lock',
      (readBoardFile(consumer.dir).locks ?? []).length,
      0,
    );

    // Multi-card shared-file component: a per-card restore would strand sibling edits, so the
    // documented restore unit is the whole component's file union.
    run(
      'claim the shared-file component M-1+M-2',
      'node',
      [consumer.S('wave-state.mjs'), 'claim', '1', JSON.stringify(['M-1', 'M-2'])],
      consumer.dir,
    );
    writeFileSync(join(consumer.dir, 'src/shared.js'), 'export const shared = 300; // red\n');
    writeFileSync(join(consumer.dir, 'src/m1.js'), 'export const m1 = 400; // red\n');
    writeFileSync(join(consumer.dir, 'src/m2.js'), 'export const m2 = 500; // red\n');
    git(consumer.dir, ['restore', `--source=${BASE}`, '--', 'src/shared.js', 'src/m1.js']);
    expectMatch(
      'a per-card restore (M-1 files only) leaves the sibling edit dirty',
      porcelain(consumer.dir),
      /src\/m2\.js/,
    );
    git(consumer.dir, [
      'restore',
      `--source=${BASE}`,
      '--',
      'src/shared.js',
      'src/m1.js',
      'src/m2.js',
    ]);
    expectEq(
      'tree is porcelain-clean after the component-union restore',
      porcelain(consumer.dir).trim(),
      '',
    );
    run(
      'requeue the whole component',
      'node',
      [consumer.S('wave-state.mjs'), 'requeue', JSON.stringify(['M-1', 'M-2']), 'component red'],
      consumer.dir,
    );
    const afterMulti = readBoardFile(consumer.dir);
    expectEq('M-1 is back to todo', cardOf(afterMulti, 'M-1')?.status, 'todo');
    expectEq('M-2 is back to todo', cardOf(afterMulti, 'M-2')?.status, 'todo');
    expectMatch(
      'both siblings carry the component critique',
      `${cardOf(afterMulti, 'M-1')?.detail}\n${cardOf(afterMulti, 'M-2')?.detail}`,
      /VERIFY FAIL: component red[\s\S]*VERIFY FAIL: component red/,
    );
  });

  // ================================ BLOCK: wave-state-cli ================================
  // The component lifecycle as subprocesses against a real git consumer: claim writes the batch
  // file + scope snapshot and holds one component at a time; verifying refuses an out-of-scope
  // edit with the board still claimed; code-mode accept demands the verify-gates + check-wired
  // receipts, consumes them, and freezes the accepted union in cursor.keptFiles; checkpoint
  // clears the freeze; a red WIRED rerun and a requeue each void the receipts they cover, so a
  // bounced attempt can never lend its green to a later accept.
  await block('wave-state-cli', () => {
    const B_SRC = 'export const beta = 2;\n';
    const consumer = scaffold('flow-cli', {
      config: CODE_CONFIG,
      pkg: CODE_PKG,
      src: {
        '.gitignore': 'notes/\n',
        'src/a.js': 'export const alpha = 1;\n',
        'src/b.js': B_SRC,
        'src/extra.js': 'export const extra = 3;\n',
      },
    });
    // W-1 declares a second file (src/extra.js) it will REPORT touched but never edit: the
    // kept-files freeze must cover the whole declared scope either way, while a filesTouched
    // report OUTSIDE the declared set is a contention breach (pinned below).
    writeBoard(consumer.dir, [
      todoCard('W-1', ['src/a.js', 'src/extra.js']),
      todoCard('W-2', ['src/b.js']),
      todoCard('W-3', ['src/a.js']),
      todoCard('W-4', ['src/extra.js']),
    ]);
    const BASE = gitBaseline(consumer.dir);
    seedBaselineGreen(consumer.dir);
    /** @param {string} label @param {string[]} args @returns {string} */
    const waveState = (label, args) =>
      run(label, 'node', [consumer.S('wave-state.mjs'), ...args], consumer.dir);
    /** @param {string} label @param {string[]} args @returns {{ status: number, out: string }} */
    const waveStateFail = (label, args) =>
      runFail(label, 'node', [consumer.S('wave-state.mjs'), ...args], consumer.dir);

    waveState('claim W-1', ['claim', '1', JSON.stringify(['W-1'])]);
    const batch = readJson(join(consumer.dir, STD_PATHS.currentBatch));
    expectEq(
      'claim wrote the currentBatch file',
      JSON.stringify(batch),
      JSON.stringify({ wave: 1, cardIds: ['W-1'] }),
    );
    const scope = /** @type {{ tree?: unknown, cardIds?: unknown, ownedFiles?: unknown }} */ (
      readJson(componentScopePath(statePath(consumer.dir)))
    );
    expectEq(
      'claim snapshotted the component scope',
      JSON.stringify({ cardIds: scope.cardIds, ownedFiles: scope.ownedFiles }),
      JSON.stringify({ cardIds: ['W-1'], ownedFiles: ['src/a.js', 'src/extra.js'] }),
    );
    expectMatch('the scope snapshot carries a tree hash', String(scope.tree), /^[0-9a-f]{40}$/);
    const claimed = readBoardFile(consumer.dir);
    expectEq('the claimed card is claimed', cardOf(claimed, 'W-1')?.status, 'claimed');
    expectEq('claim holds one lock', (claimed.locks ?? []).length, 1);

    const second = waveStateFail('a second claim is refused while locks exist', [
      'claim',
      '1',
      JSON.stringify(['W-2']),
    ]);
    expectMatch(
      'the refusal names the locks guard',
      second.out,
      /cannot claim a component while locks exist/,
    );

    // Checkpoint's sibling precondition: a held lock means the wave is not settled, so lifting
    // the freeze (and sweeping receipts) now would run the checkpoint out of order even before
    // any commit question arises.
    const lockedCheckpoint = waveStateFail('checkpoint is refused while a component is locked', [
      'checkpoint',
    ]);
    expectMatch(
      'the refusal names the locked component and the settle-first remedy',
      lockedCheckpoint.out,
      /cannot checkpoint while a component is locked \(W-1\)[\s\S]*accept or requeue/,
    );

    // Worker edits: the real fix on the owned file plus one out-of-scope write. The scope check
    // compares actual tree content against the claim snapshot, independent of what is reported.
    writeFileSync(
      join(consumer.dir, 'src/a.js'),
      'export const flowWiredSym = () => 1;\nexport const alphaUse = flowWiredSym();\n',
    );
    writeFileSync(join(consumer.dir, 'src/b.js'), 'export const beta = 99; // out of scope\n');
    const results = JSON.stringify([
      {
        cardId: 'W-1',
        status: 'fixed',
        summary: 'wired alpha',
        filesTouched: ['src/a.js', 'src/extra.js'],
        symbols: ['flowWiredSym'],
      },
    ]);
    const outOfScope = waveStateFail('verifying is refused on an out-of-scope edit', [
      'verifying',
      results,
    ]);
    expectEq('the out-of-scope refusal exits 1', outOfScope.status, 1);
    expectMatch(
      'the refusal names the out-of-scope file',
      outOfScope.out,
      /outside its owned scope: src\/b\.js/,
    );
    const stillClaimed = readBoardFile(consumer.dir);
    expectEq(
      'the board is still claimed after the refusal',
      cardOf(stillClaimed, 'W-1')?.status,
      'claimed',
    );
    expectEq('the lock survives the refusal', (stillClaimed.locks ?? []).length, 1);

    writeFileSync(join(consumer.dir, 'src/b.js'), B_SRC);

    // The REPORT-side twin of the tree check above: a filesTouched entry outside the component's
    // owned (declared) set is a contention breach even when nothing on disk was edited there (a
    // hallucinated report would otherwise freeze the phantom path into keptFiles and widen
    // assert-diff's kept union), refused with the board unchanged.
    const breachResults = JSON.stringify([
      {
        cardId: 'W-1',
        status: 'fixed',
        summary: 'wired alpha',
        filesTouched: ['src/a.js', 'src/b.js'],
        symbols: ['flowWiredSym'],
      },
    ]);
    const breach = waveStateFail('verifying is refused on an out-of-scope filesTouched report', [
      'verifying',
      breachResults,
    ]);
    expectMatch(
      'the breach refusal names the out-of-scope reported file',
      breach.out,
      /filesTouched outside its component's owned file set: src\/b\.js/,
    );
    expectEq(
      'the board is still claimed after the breach refusal',
      cardOf(readBoardFile(consumer.dir), 'W-1')?.status,
      'claimed',
    );

    const verifying = waveState('verifying with a fully-fixed result set', ['verifying', results]);
    expectMatch(
      'verifying reports the actual changed files',
      verifying,
      /actual changed files: src\/a\.js/,
    );
    expectEq(
      'the card moved to verifying',
      cardOf(readBoardFile(consumer.dir), 'W-1')?.status,
      'verifying',
    );

    // Code-mode accept refuses to run on trust alone: the receipts prove verify-gates and
    // check-wired ran green for THIS locked component.
    const GATE_VERDICT = statePath(consumer.dir, GATE_VERDICT_FILE);
    const WIRED_DIR = statePath(consumer.dir, WIRED_PASS_DIR);
    /** @param {string} id @returns {string} */
    const wiredPassOf = (id) => statePath(consumer.dir, WIRED_PASS_DIR, wiredPassFileName(id));
    const acceptArgs = ['accept', JSON.stringify(['W-1'])];
    const noReceipt = waveStateFail('accept is refused without a gate verdict receipt', acceptArgs);
    expectMatch(
      'the refusal points at verify-gates',
      noReceipt.out,
      /requires a gate verdict receipt/,
    );
    writeFileSync(GATE_VERDICT, JSON.stringify({ cardIds: ['W-9'], pass: true, at: NOW }) + '\n');
    const wrongIds = waveStateFail(
      'accept is refused when the receipt covers another component',
      acceptArgs,
    );
    expectMatch(
      'the refusal names both id sets',
      wrongIds.out,
      /covers \[W-9\], not the locked component \[W-1\]/,
    );
    writeFileSync(GATE_VERDICT, JSON.stringify({ cardIds: ['W-1'], pass: false, at: NOW }) + '\n');
    const redReceipt = waveStateFail('accept is refused on a red verdict receipt', acceptArgs);
    expectMatch('the refusal says the receipt is red', redReceipt.out, /verdict receipt is red/);
    expectEq(
      'the card is still verifying after every refusal',
      cardOf(readBoardFile(consumer.dir), 'W-1')?.status,
      'verifying',
    );

    // The real producer halves: verify-gates writes the verdict receipt, check-wired the wired one.
    run(
      'verify-gates runs green for the component',
      'node',
      [consumer.S('verify-gates.mjs'), JSON.stringify(['W-1'])],
      consumer.dir,
    );
    const verdict = /** @type {{ cardIds?: unknown, pass?: unknown, at?: unknown }} */ (
      readJson(GATE_VERDICT)
    );
    expectEq(
      'verify-gates wrote the receipt cardIds',
      JSON.stringify(verdict.cardIds),
      JSON.stringify(['W-1']),
    );
    expectEq('verify-gates wrote pass true', verdict.pass, true);
    expectEq(
      'the receipt timestamp is an ISO date',
      Number.isNaN(Date.parse(String(verdict.at))),
      false,
    );
    const unwired = waveStateFail('accept is refused without a WIRED pass', acceptArgs);
    expectMatch(
      'the refusal names the unwired card',
      unwired.out,
      /no WIRED pass recorded for W-1/,
    );
    run(
      'check-wired passes the wired symbol',
      'node',
      [consumer.S('check-wired.mjs'), JSON.stringify({ id: 'W-1', symbols: ['flowWiredSym'] })],
      consumer.dir,
    );
    const wired = /** @type {{ cardId?: unknown, tree?: unknown }} */ (
      readJson(wiredPassOf('W-1'))
    );
    expectEq("check-wired recorded the card's own pass file", wired.cardId, 'W-1');
    expectMatch(
      "the wired pass is stamped with the gate receipt's tree (the unchanged-tree accept below consumes it)",
      String(wired.tree),
      /^[0-9a-f]{40}$/,
    );

    waveState('accept succeeds with both receipts', acceptArgs);
    const done = readBoardFile(consumer.dir);
    expectEq('the accepted card is done', cardOf(done, 'W-1')?.status, 'done');
    expectEq('accept released the lock', (done.locks ?? []).length, 0);
    expectEq(
      'accept freezes the whole declared scope into keptFiles, edited or not',
      JSON.stringify(done.cursor?.keptFiles),
      JSON.stringify(['src/a.js', 'src/extra.js']),
    );
    expectEq('accept consumed the gate verdict receipt', existsSync(GATE_VERDICT), false);
    expectEq('accept consumed the wired-pass receipts', existsSync(WIRED_DIR), false);
    // The baseline-green receipt is NOT consumed by accept (it is outside RECEIPT_FILES on
    // purpose): the wave's BASE was proven green once, so the mid-wave claims below (W-2 and the
    // settled-baseline positive control) proceed without re-running --baseline.
    expectEq(
      'accept leaves the baseline-green receipt standing (mid-wave claims need no re-run)',
      existsSync(statePath(consumer.dir, BASELINE_GREEN_FILE)),
      true,
    );

    // Kept-files freeze: the accepted work is uncommitted until the wave commit, so a claim over
    // any of the declared scope (edited or not) is refused until checkpoint.
    const keptDeclared = waveStateFail('a claim over a kept declared file is refused', [
      'claim',
      '2',
      JSON.stringify(['W-3']),
    ]);
    expectMatch(
      'the refusal names the kept file and its done card',
      keptDeclared.out,
      /W-3 scope src\/a\.js is kept by done card W-1/,
    );
    const keptUnedited = waveStateFail('a claim over a kept unedited declared file is refused', [
      'claim',
      '2',
      JSON.stringify(['W-4']),
    ]);
    expectMatch(
      'the unedited half of the declared scope is frozen too',
      keptUnedited.out,
      /W-4 scope src\/extra\.js is kept by done card W-1/,
    );

    // Settled-baseline gate: mid-wave, the ONLY sanctioned uncommitted state is cursor.keptFiles
    // (the accepted edit to src/a.js is dirty and kept here). Any OTHER dirt at claim time would
    // be silently absorbed into the next component's scope snapshot as baseline, blinding the
    // out-of-scope gate, so claim refuses it naming the paths, with the board byte-unchanged.
    const boardBeforeDirtyClaim = readFileSync(join(consumer.dir, STD_PATHS.board), 'utf8');
    writeFileSync(join(consumer.dir, 'src/b.js'), 'export const beta = 3; // unsanctioned\n');
    const dirtyTracked = waveStateFail('claim is refused over a tracked edit outside keptFiles', [
      'claim',
      '2',
      JSON.stringify(['W-2']),
    ]);
    expectMatch(
      'the refusal names the dirty path, the settle-first remedy, and the reconcile boundary',
      dirtyTracked.out,
      /cannot claim: the tree carries uncommitted changes outside cursor\.keptFiles: src\/b\.js\.[\s\S]*settle it first[\s\S]*reconcile\.mjs clears the board but never touches the tree/,
    );
    if (!dirtyTracked.out.includes('src/a.js'))
      ok('the kept-file dirt (src/a.js) is never named as unsanctioned');
    else bad('kept dirt named in the settled-baseline refusal', dirtyTracked.out);
    expectEq(
      'the refused claim left the board byte-unchanged',
      readFileSync(join(consumer.dir, STD_PATHS.board), 'utf8'),
      boardBeforeDirtyClaim,
    );
    git(consumer.dir, ['restore', '--source=HEAD', '--', 'src/b.js']);
    // The untracked half of the residue class, inside a brand-new directory: the -uall status
    // walk names the stray per-FILE (a collapsed `src/newdir/` record would garble the remedy).
    mkdirSync(join(consumer.dir, 'src/newdir'), { recursive: true });
    writeFileSync(join(consumer.dir, 'src/newdir/stray.js'), 'export const stray = 1;\n');
    const dirtyUntracked = waveStateFail('claim is refused over an untracked new file', [
      'claim',
      '2',
      JSON.stringify(['W-2']),
    ]);
    expectMatch(
      'the refusal names the untracked file per-file (the -uall walk)',
      dirtyUntracked.out,
      /uncommitted changes outside cursor\.keptFiles: src\/newdir\/stray\.js/,
    );
    rmSync(join(consumer.dir, 'src/newdir'), { recursive: true, force: true });
    // POSITIVE CONTROL: keptFiles-only dirt is the accepted mid-wave state, so a disjoint
    // component claims right over it; a no-edit bounce settles the pin claim (W-2 plays no
    // further part in this block).
    waveState('a mid-wave claim with keptFiles-only dirt succeeds', [
      'claim',
      '1',
      JSON.stringify(['W-2']),
    ]);
    // Checkpoint refusal ORDERING, pinned in the exact mid-wave state where it matters: kept
    // files from W-1's accept AND W-2's live lock. The claim above swept the diff-verdict
    // receipt, so the receipt gate is unsatisfiable here, and firing it first would print an
    // assert-diff remediation whose UNEXPECTED listing points at restoring the in-flight
    // component's edits; the locks refusal (assertCheckpointUnlocked) must win and name the
    // settle-first remedy instead.
    const midWave = waveStateFail(
      'a mid-wave checkpoint over kept files and a live lock is refused on the lock',
      ['checkpoint'],
    );
    expectMatch(
      'the mid-wave refusal names the locked component and the settle-first remedy',
      midWave.out,
      /cannot checkpoint while a component is locked \(W-2\)[\s\S]*accept or requeue/,
    );
    if (!midWave.out.includes('assert-diff'))
      ok('the shadowed receipt remediation (assert-diff re-run) is never printed mid-wave');
    else bad('mid-wave checkpoint printed the assert-diff remediation', midWave.out);
    waveState('the pin claim settles with a no-edit bounce', [
      'requeue',
      JSON.stringify(['W-2']),
      'settled-baseline pin: no-edit bounce',
    ]);

    // Diff-verdict receipt gate (mode-invariant): checkpoint may lift the freeze only over a
    // kept set assert-diff proved green on the exact tree being committed. git itself never
    // refuses a wave commit made without that run, so checkpoint is where the skip wedges: no
    // receipt, a receipt for a different union, and a post-assert edit each refuse with the
    // board's freeze intact, naming the re-run. The receipts here are REAL assert-diff greens
    // (the producer, not a seeded stand-in); src/extra.js was declared but never edited, so the
    // full-union green takes the confirmed-untouched third arg.
    const DIFF_VERDICT = statePath(consumer.dir, DIFF_VERDICT_FILE);
    const noDiffReceipt = waveStateFail(
      'checkpoint with kept files refuses without a diff-verdict receipt',
      ['checkpoint'],
    );
    expectMatch(
      'the refusal names the missing receipt, the exact assert-diff re-run for the kept set, and the post-commit reopen',
      noDiffReceipt.out,
      /requires a green diff-verdict receipt[\s\S]*assert-diff\.mjs \$BASE '\["src\/a\.js","src\/extra\.js"\]'[\s\S]*git reset --soft \$BASE/,
    );
    run(
      'assert-diff greens a SUBSET union (a real receipt checkpoint must still refuse)',
      'node',
      [consumer.S('assert-diff.mjs'), BASE, JSON.stringify(['src/a.js'])],
      consumer.dir,
    );
    const subsetReceipt = waveStateFail(
      'checkpoint refuses a receipt whose kept set does not match cursor.keptFiles',
      ['checkpoint'],
    );
    expectMatch(
      'the mismatch refusal names the wrong union and the re-run',
      subsetReceipt.out,
      /diff-verdict receipt's kept set does not match cursor\.keptFiles[\s\S]*assert-diff\.mjs \$BASE/,
    );
    run(
      'assert-diff greens the full kept union (src/extra.js confirmed untouched)',
      'node',
      [
        consumer.S('assert-diff.mjs'),
        BASE,
        JSON.stringify(['src/a.js', 'src/extra.js']),
        JSON.stringify(['src/extra.js']),
      ],
      consumer.dir,
    );
    expectEq(
      'the green assert-diff wrote the diff-verdict receipt',
      existsSync(DIFF_VERDICT),
      true,
    );
    // A post-assert edit voids the green: the receipt's tree no longer matches the recomputed
    // working tree, so checkpoint demands a re-run instead of lifting the freeze over bytes
    // assert-diff never saw. Restoring the exact asserted bytes restores the hash (the receipt
    // binds content, not mtimes), so the sequence below leaves the green consumable again.
    const aAsserted = readFileSync(join(consumer.dir, 'src/a.js'), 'utf8');
    writeFileSync(join(consumer.dir, 'src/a.js'), `${aAsserted}// post-assert edit\n`);
    const staleTree = waveStateFail(
      'checkpoint refuses when the tree changed after assert-diff passed',
      ['checkpoint'],
    );
    expectMatch(
      'the stale-tree refusal demands the assert-diff re-run',
      staleTree.out,
      /working tree changed after assert-diff passed[\s\S]*assert-diff\.mjs \$BASE/,
    );
    writeFileSync(join(consumer.dir, 'src/a.js'), aAsserted);

    // Checkpoint ORDERING is machine-enforced, commit-first: the accepted edit to src/a.js is
    // still uncommitted here, so a checkpoint now would lift the freeze while the very work it
    // protects sits dirty in the tree (the next claim could hand src/a.js to a new sole-writer).
    // The refusal names the dirty kept file and the commit remedy, and the board keeps its freeze
    // (negative control); after the wave commit the same command passes.
    writeFileSync(GATE_VERDICT, JSON.stringify({ cardIds: ['W-1'], pass: true, at: NOW }) + '\n');
    const early = waveStateFail('checkpoint is refused before the wave commit', ['checkpoint']);
    expectMatch(
      'the refusal names the dirty kept file and the commit-first remedy',
      early.out,
      /kept file\(s\) still uncommitted[\s\S]*src\/a\.js[\s\S]*commit the wave, then checkpoint/,
    );
    const stillFrozen = readBoardFile(consumer.dir);
    expectEq(
      'the refused checkpoint left the freeze in place',
      JSON.stringify(stillFrozen.cursor?.keptFiles),
      JSON.stringify(['src/a.js', 'src/extra.js']),
    );
    expectEq(
      'the refused checkpoint did not sweep the leftover receipt (nothing was cleared)',
      existsSync(GATE_VERDICT),
      true,
    );
    git(consumer.dir, ['add', '-A']);
    git(consumer.dir, ['commit', '-q', '-m', 'wave 1']);
    // The post-commit wedge and its printed recovery, END TO END: a wave committed without the
    // green run is the exact slip the gate exists to catch, and it always fires with HEAD
    // already off $BASE (checkpoint's slot is after the commit), where the plain re-run leg is
    // unsatisfiable (assert-diff's own guard refuses BASE!=HEAD). The remediation must
    // therefore name the reset-soft reopen, and following it verbatim must lift the wedge:
    // reset --soft keeps every committed byte in the tree and index, the re-run is a real
    // pre-commit green, and the re-commit + checkpoint below consume it. Simulate the slip by
    // deleting the receipt; the refusal sweeps nothing (GATE_VERDICT stays for the sweep pin).
    rmSync(DIFF_VERDICT, { force: true });
    const wedged = waveStateFail(
      'checkpoint refuses post-commit when no green assert-diff run ever happened',
      ['checkpoint'],
    );
    expectMatch(
      'the post-commit refusal names the reset-soft reopen (the plain re-run cannot succeed here)',
      wedged.out,
      /git reset --soft \$BASE/,
    );
    git(consumer.dir, ['reset', '--soft', BASE]);
    run(
      'the reopened commit re-greens assert-diff pre-commit (the printed recovery, verbatim)',
      'node',
      [
        consumer.S('assert-diff.mjs'),
        BASE,
        JSON.stringify(['src/a.js', 'src/extra.js']),
        JSON.stringify(['src/extra.js']),
      ],
      consumer.dir,
    );
    git(consumer.dir, ['commit', '-q', '-m', 'wave 1']);
    // The commit changed HEAD but not the working tree, so the pre-commit green still matches.
    waveState('checkpoint after the wave commit consumes the pre-commit diff-verdict green', [
      'checkpoint',
    ]);
    const cleared = readBoardFile(consumer.dir);
    expectEq('checkpoint cleared cursor.keptFiles', 'keptFiles' in (cleared.cursor ?? {}), false);
    expectEq('checkpoint swept the leftover verdict receipt', existsSync(GATE_VERDICT), false);
    expectEq('checkpoint swept the diff-verdict receipt', existsSync(DIFF_VERDICT), false);
    // Checkpoint is one of the two doors that retire the baseline-green receipt (reconcile is
    // the other): the next wave must re-earn its own BASE green rather than ride this wave's.
    expectEq(
      'checkpoint swept the baseline-green receipt (every wave re-earns its baseline)',
      existsSync(statePath(consumer.dir, BASELINE_GREEN_FILE)),
      false,
    );
    // A zero-kept checkpoint is the argless receipts-only sweep: nothing was accepted, so there
    // is no kept union for assert-diff to have asserted and no receipt is demanded.
    waveState('a zero-kept checkpoint needs no diff-verdict receipt', ['checkpoint']);
    seedBaselineGreen(consumer.dir); // the sweep above retired wave 1's receipt; wave 2 re-earns it
    waveState('the kept file is claimable again after checkpoint', [
      'claim',
      '2',
      JSON.stringify(['W-3']),
    ]);

    // Receipt lifecycle across a bounce: gates green + wired pass, then a red WIRED rerun voids
    // the card's pass (accept must not ride the earlier green), and requeue voids BOTH receipts,
    // so the re-claimed attempt has to earn fresh ones.
    writeFileSync(
      join(consumer.dir, 'src/a.js'),
      'export const flowWiredSym = () => 2;\nexport const alphaUse = flowWiredSym();\n',
    );
    const retryResults = JSON.stringify([
      {
        cardId: 'W-3',
        status: 'fixed',
        summary: 'retry alpha',
        filesTouched: ['src/a.js'],
        symbols: ['flowWiredSym'],
      },
    ]);
    waveState('verifying the retry component', ['verifying', retryResults]);
    run(
      'verify-gates runs green for the retry',
      'node',
      [consumer.S('verify-gates.mjs'), JSON.stringify(['W-3'])],
      consumer.dir,
    );
    run(
      'check-wired passes the retry symbol',
      'node',
      [consumer.S('check-wired.mjs'), JSON.stringify({ id: 'W-3', symbols: ['flowWiredSym'] })],
      consumer.dir,
    );
    const stubRerun = runFail(
      'a red check-wired rerun (dead stub) exits 1',
      'node',
      [consumer.S('check-wired.mjs'), JSON.stringify({ id: 'W-3', symbols: ['flowDeadStubSym'] })],
      consumer.dir,
    );
    expectEq('the stub rerun is a confirmed stub, not could-not-run', stubRerun.status, 1);
    expectEq(
      "the red rerun removed the card's wired-pass file",
      existsSync(wiredPassOf('W-3')),
      false,
    );
    const rodeGreen = waveStateFail('accept cannot ride the pre-stub wired pass', [
      'accept',
      JSON.stringify(['W-3']),
    ]);
    expectMatch(
      'the refusal names the unwired card',
      rodeGreen.out,
      /no WIRED pass recorded for W-3/,
    );
    run(
      'check-wired re-passes the wired symbol',
      'node',
      [consumer.S('check-wired.mjs'), JSON.stringify({ id: 'W-3', symbols: ['flowWiredSym'] })],
      consumer.dir,
    );
    // The requeue door refuses an unrestored tree, so the documented revert precedes the bounce:
    // restore the worker edit against this wave's baseline (HEAD here, the wave 1 commit).
    git(consumer.dir, ['restore', '--source=HEAD', '--', 'src/a.js']);
    waveState('requeue the bounced component', ['requeue', JSON.stringify(['W-3']), 'judge red']);
    expectEq('requeue voided the gate verdict receipt', existsSync(GATE_VERDICT), false);
    expectEq('requeue voided the wired-pass receipts', existsSync(WIRED_DIR), false);
    waveState('re-claim the bounced card', ['claim', '2', JSON.stringify(['W-3'])]);
    waveState('verifying the re-claimed component', ['verifying', retryResults]);
    const freshNeeded = waveStateFail('accept after the bounce demands fresh receipts', [
      'accept',
      JSON.stringify(['W-3']),
    ]);
    expectMatch(
      'the refusal points at verify-gates (no stale receipt survived the bounce)',
      freshNeeded.out,
      /requires a gate verdict receipt/,
    );
  });

  // ================================ BLOCK: wontfix-decline ================================
  // The engine-owned wontfix transition: `wave-state.mjs wontfix '<cardIds-json>' '<reason>'` is
  // the one door that settles a declined card (formerly the manager's ONE hand-edit into raw
  // board JSON: unserialized, shape-unchecked, reason optional). The reason is machine-required
  // and lands in result.summary in the fix-results vocabulary; todo and blocked cards decline
  // mid-wave without touching the live component's cursor/locks; a settled or in-flight card
  // refuses with the board byte-unchanged; the write is lock-serialized like every board
  // command; and the settled stub dedups a later refill (dupStatus wontfix).
  await block('wontfix-decline', () => {
    const consumer = scaffold('flow-wontfix', {
      config: CODE_CONFIG,
      pkg: CODE_PKG,
      src: {
        '.gitignore': 'notes/\n',
        'src/a.js': 'export const alpha = 1;\n',
        'src/b.js': 'export const beta = 2;\n',
        'src/c.js': 'export const gamma = 3;\n',
        'src/d.js': 'export const delta = 4;\n',
        'src/e.js': 'export const epsilon = 5;\n',
      },
    });
    writeBoard(consumer.dir, [
      todoCard('D-1', ['src/a.js']),
      todoCard('D-2', ['src/b.js']),
      todoCard('D-3', ['src/c.js'], { status: 'done' }),
      todoCard('D-4', ['src/d.js'], { status: 'blocked', blockedBy: ['D-2'] }),
      todoCard('D-5', ['src/e.js']),
    ]);
    gitBaseline(consumer.dir);
    seedBaselineGreen(consumer.dir);
    /** @param {string} label @param {string[]} args @returns {string} */
    const waveState = (label, args) =>
      run(label, 'node', [consumer.S('wave-state.mjs'), ...args], consumer.dir);
    /** @param {string} label @param {string[]} args @returns {{ status: number, out: string }} */
    const waveStateFail = (label, args) =>
      runFail(label, 'node', [consumer.S('wave-state.mjs'), ...args], consumer.dir);

    // The reason is machine-required: a whitespace-only reason refuses before any card is
    // touched, and an ABSENT reason argv degrades to '' at the CLI and takes the same refusal.
    const blank = waveStateFail('a whitespace-only wontfix reason is refused', [
      'wontfix',
      JSON.stringify(['D-1']),
      '   ',
    ]);
    expectMatch(
      'the refusal demands a non-empty reason',
      blank.out,
      /a non-empty wontfix reason is required/,
    );
    const absent = waveStateFail('an absent wontfix reason is refused', [
      'wontfix',
      JSON.stringify(['D-1']),
    ]);
    expectMatch(
      'the absent-reason refusal is the same guard',
      absent.out,
      /a non-empty wontfix reason is required/,
    );
    // Unknown ids take selectedCards' existing refusal.
    const unknown = waveStateFail('an unknown card id is refused', [
      'wontfix',
      JSON.stringify(['GHOST']),
      'because',
    ]);
    expectMatch(
      'the refusal names the unknown id',
      unknown.out,
      /unknown component card id "GHOST"/,
    );

    // Live-component protection is per-card, not a quiescence gate: with D-2 claimed and locked,
    // declining IT refuses naming the requeue-first choreography, declining a settled card
    // refuses naming its status, and neither refusal changes a board byte.
    waveState('claim D-2 (the live component the guards protect)', [
      'claim',
      '1',
      JSON.stringify(['D-2']),
    ]);
    const boardBefore = readFileSync(join(consumer.dir, STD_PATHS.board), 'utf8');
    const inFlightRefusal = waveStateFail('wontfix of the locked in-flight card is refused', [
      'wontfix',
      JSON.stringify(['D-2']),
      'not worth fixing',
    ]);
    expectMatch(
      'the refusal names the requeue-first remedy',
      inFlightRefusal.out,
      /card D-2 is in flight; requeue the component first, then wontfix it\./,
    );
    const settledRefusal = waveStateFail('wontfix of an already-done card is refused', [
      'wontfix',
      JSON.stringify(['D-3']),
      'redundant',
    ]);
    expectMatch(
      'the refusal names the settled status',
      settledRefusal.out,
      /card D-3 is already done\./,
    );
    expectEq(
      'every refusal left the board byte-unchanged',
      readFileSync(join(consumer.dir, STD_PATHS.board), 'utf8'),
      boardBefore,
    );

    // Success MID-WAVE on cards unrelated to the live component: todo and blocked are the legal
    // sources, settled in one atomic write that touches neither cursor nor locks.
    const cursorBefore = JSON.stringify(readBoardFile(consumer.dir).cursor);
    const REASON = 'guardrail: dark mode is a closed question';
    waveState('wontfix declines a todo and a blocked card mid-wave', [
      'wontfix',
      JSON.stringify(['D-1', 'D-4']),
      REASON,
    ]);
    const declined = readBoardFile(consumer.dir);
    expectEq('the todo card settled as wontfix', cardOf(declined, 'D-1')?.status, 'wontfix');
    expectEq(
      'a blocked card is a legal decline source',
      cardOf(declined, 'D-4')?.status,
      'wontfix',
    );
    expectEq(
      'the decline reason is machine-recorded in the fix-results result shape',
      JSON.stringify(cardOf(declined, 'D-1')?.result),
      JSON.stringify({
        cardId: 'D-1',
        status: 'wontfix',
        summary: REASON,
        filesTouched: [],
        symbols: [],
      }),
    );
    expectEq('the decline left the live component locked', (declined.locks ?? []).length, 1);
    expectEq(
      'the decline left the cursor untouched (mid-wave forensics survive)',
      JSON.stringify(declined.cursor),
      cursorBefore,
    );
    expectEq(
      'the write nulled updatedAt (the wrapping session stamps it)',
      declined.updatedAt,
      null,
    );
    // A re-decline is refused too: settling twice would clobber the recorded rationale.
    const twice = waveStateFail('wontfix of an already-wontfix card is refused', [
      'wontfix',
      JSON.stringify(['D-1']),
      'again',
    ]);
    expectMatch('the refusal names the wontfix status', twice.out, /card D-1 is already wontfix\./);

    // The standard held-manager-lock race: a live foreign holder refuses the whole command, and
    // the identical decline succeeds once the lock is gone (proving the lock was what refused).
    writeFileSync(lockPath(statePath(consumer.dir)), String(process.pid));
    const raced = waveStateFail('wontfix under a held manager lock is refused', [
      'wontfix',
      JSON.stringify(['D-5']),
      'raced',
    ]);
    expectMatch(
      'the refusal is the single-manager conflict',
      raced.out,
      /another manager session appears to be active/,
    );
    expectEq(
      'the raced card is untouched',
      cardOf(readBoardFile(consumer.dir), 'D-5')?.status,
      'todo',
    );
    rmSync(lockPath(statePath(consumer.dir)), { force: true });
    waveState('the same decline succeeds once the lock is released', [
      'wontfix',
      JSON.stringify(['D-5']),
      'raced',
    ]);

    // The settled stub dedups the next refill: settle the wave (no-edit bounce), stub the
    // declined cards off the live board, then triage a same-surface same-title finding. The
    // triager skips it as a dup of the wontfix stub (dupStatus wontfix) instead of re-filing it.
    waveState('the live component settles with a no-edit bounce', [
      'requeue',
      JSON.stringify(['D-2']),
      'wontfix pin: no-edit bounce',
    ]);
    run(
      'archive-done stubs the settled cards',
      'node',
      [consumer.S('archive-done.mjs')],
      consumer.dir,
    );
    const archived = /** @type {{ cards: Card[] }} */ (
      readJson(join(consumer.dir, STD_PATHS.boardArchive))
    );
    expectEq(
      'the archive holds the declined card in full, reason intact',
      archived.cards.find((card) => card.id === 'D-1')?.result?.summary,
      REASON,
    );
    const stub = cardOf(readBoardFile(consumer.dir), 'D-1');
    expectEq('the live board keeps a stub for the declined card', stub?.archived, true);
    expectEq('the stub keeps its wontfix status for the dedup pool', stub?.status, 'wontfix');
    run(
      'gen-panel bakes the fences (the fingerprint triage demands)',
      'node',
      [consumer.S('gen-panel.mjs')],
      consumer.dir,
    );
    const fingerprint =
      readFileSync(statePath(consumer.dir, 'generated-workflows', 'sprint-audit.js'), 'utf8').match(
        /const PANEL_FINGERPRINT = "([0-9a-f]{64})"/,
      )?.[1] ?? '';
    writeJson(join(consumer.dir, STD_PATHS.triageInput), {
      wave: 2,
      fingerprint,
      findings: [
        {
          title: 'title D-1',
          severity: 'med',
          surface: 'cli',
          files: ['src/a.js'],
          verify: 'test',
          seat: 'software-engineer',
        },
      ],
      proposals: [],
    });
    const cardsBeforeRefill = readBoardFile(consumer.dir).cards.length;
    const triaged = run(
      'a refill dedups against the wontfix stub',
      'node',
      [consumer.S('triage.mjs')],
      consumer.dir,
    );
    expectMatch(
      'the console skip names the dup and its wontfix status',
      triaged,
      /≈ D-1 \(wontfix\)/,
    );
    const refilled = readBoardFile(consumer.dir);
    expectEq(
      'the skip record carries dupStatus wontfix',
      refilled.cursor?.skipped?.[0]?.dupStatus,
      'wontfix',
    );
    expectEq('the duplicate finding filed no new card', refilled.cards.length, cardsBeforeRefill);
  });

  // ================================ BLOCK: receipt-tree-binding ================================
  // The verdict receipts vouch for a TREE, not just a card set: verify-gates and check-wired both
  // stamp the working-tree hash they ran against, and code-mode accept recomputes the hash and
  // refuses on any mismatch. Driven end to end with the REAL producers: a green gate followed by
  // an owned-file edit is refused (the receipt's proof is void), a re-run of gates alone exposes
  // the wired-vs-gates mismatch (the WIRED pass predates the new tree), a fresh WIRED pass makes
  // the unchanged tree acceptable again, and two check-wired runs for SIBLING cards launched
  // CONCURRENTLY both survive (per-card receipt files cannot lose a pass last-writer-wins the way
  // the old shared read-modify-write JSON did) so accept covers both.
  await block('receipt-tree-binding', async () => {
    const consumer = scaffold('flow-tree-bind', {
      config: CODE_CONFIG,
      pkg: CODE_PKG,
      src: {
        '.gitignore': 'notes/\n',
        'src/a.js': 'export const alpha = 1;\n',
        'src/shared.js': 'export const shared = 1;\n',
      },
    });
    writeBoard(consumer.dir, [
      todoCard('T-1', ['src/a.js']),
      todoCard('S-1', ['src/shared.js']),
      todoCard('S-2', ['src/shared.js']),
    ]);
    const BASE = gitBaseline(consumer.dir);
    seedBaselineGreen(consumer.dir);
    /** @param {string} label @param {string[]} args @returns {string} */
    const waveState = (label, args) =>
      run(label, 'node', [consumer.S('wave-state.mjs'), ...args], consumer.dir);
    /** @param {string} label @param {string[]} args @returns {{ status: number, out: string }} */
    const waveStateFail = (label, args) =>
      runFail(label, 'node', [consumer.S('wave-state.mjs'), ...args], consumer.dir);

    // ── (1) tree drift: green gates, then an OWNED-file edit, then accept → refused.
    waveState('claim T-1', ['claim', '1', JSON.stringify(['T-1'])]);
    writeFileSync(
      join(consumer.dir, 'src/a.js'),
      'export const treeBoundSym = () => 1;\nexport const alphaUse = treeBoundSym();\n',
    );
    waveState('verifying T-1', [
      'verifying',
      JSON.stringify([
        {
          cardId: 'T-1',
          status: 'fixed',
          summary: 'wired alpha',
          filesTouched: ['src/a.js'],
          symbols: ['treeBoundSym'],
        },
      ]),
    ]);
    run(
      'check-wired passes T-1 (stamps the pre-edit tree)',
      'node',
      [consumer.S('check-wired.mjs'), JSON.stringify({ id: 'T-1', symbols: ['treeBoundSym'] })],
      consumer.dir,
    );
    run(
      'verify-gates runs green (stamps the pre-edit tree)',
      'node',
      [consumer.S('verify-gates.mjs'), JSON.stringify(['T-1'])],
      consumer.dir,
    );
    // The edit is INSIDE the owned scope, so the scope gate has nothing to say about it; only
    // the receipt tree binding stands between these unverified bytes and `done`.
    writeFileSync(
      join(consumer.dir, 'src/a.js'),
      'export const treeBoundSym = () => 2;\nexport const alphaUse = treeBoundSym();\n',
    );
    const drift = waveStateFail('accept is refused after a post-gates owned-file edit', [
      'accept',
      JSON.stringify(['T-1']),
    ]);
    expectMatch(
      'the drift refusal names the cause and the re-run remedy',
      drift.out,
      /working tree changed after gates passed[\s\S]*re-run verify-gates\.mjs/,
    );
    // NEGATIVE CONTROL: the refusal consumed nothing; the board stays verifying and the receipts
    // stand for the re-run to replace.
    expectEq(
      'the refused accept left the card verifying',
      cardOf(readBoardFile(consumer.dir), 'T-1')?.status,
      'verifying',
    );
    expectEq(
      'the refused accept did not consume the gate receipt',
      existsSync(statePath(consumer.dir, GATE_VERDICT_FILE)),
      true,
    );

    // ── (2) wired-vs-gates mismatch: re-running the GATES alone stamps the new tree, but the
    // WIRED pass still vouches for the pre-edit tree, so accept refuses naming the stale half.
    run(
      'verify-gates re-runs green on the edited tree',
      'node',
      [consumer.S('verify-gates.mjs'), JSON.stringify(['T-1'])],
      consumer.dir,
    );
    const wiredStale = waveStateFail('accept is refused while the WIRED pass predates the gates', [
      'accept',
      JSON.stringify(['T-1']),
    ]);
    expectMatch(
      'the mismatch refusal names the likely cause and the check-wired re-run',
      wiredStale.out,
      /WIRED pass for T-1 was recorded against a different tree[\s\S]*Re-run check-wired\.mjs/,
    );

    // ── (3) unchanged tree: a fresh WIRED pass on the same tree the gates stamped → accepted.
    run(
      'check-wired re-passes T-1 on the edited tree',
      'node',
      [consumer.S('check-wired.mjs'), JSON.stringify({ id: 'T-1', symbols: ['treeBoundSym'] })],
      consumer.dir,
    );
    waveState('accept succeeds once every receipt matches the current tree', [
      'accept',
      JSON.stringify(['T-1']),
    ]);
    // The pre-commit assert-diff green writes the diff-verdict receipt the post-commit
    // checkpoint demands (the real producer, run in its documented commit-is-last slot).
    run(
      'assert-diff greens the kept set before the wave commit',
      'node',
      [consumer.S('assert-diff.mjs'), BASE, JSON.stringify(['src/a.js'])],
      consumer.dir,
    );
    git(consumer.dir, ['add', '-A']);
    git(consumer.dir, ['commit', '-q', '-m', 'wave 1']);
    waveState('checkpoint clears the freeze for the sibling lifecycle', ['checkpoint']);
    seedBaselineGreen(consumer.dir); // checkpoint retired the receipt; the wave-2 claim re-earns it

    // ── (4) sibling cards, CONCURRENT wired passes: both per-card receipts survive and one
    // accept consumes both. The old shared wired-pass.json lost one of these two passes
    // last-writer-wins under exactly this interleaving.
    waveState('claim the shared-file component S-1+S-2', [
      'claim',
      '2',
      JSON.stringify(['S-1', 'S-2']),
    ]);
    writeFileSync(
      join(consumer.dir, 'src/shared.js'),
      'export const sibAlpha = () => 1;\nexport const sibBeta = () => sibAlpha();\nexport const sibUse = sibBeta();\n',
    );
    waveState('verifying S-1+S-2', [
      'verifying',
      JSON.stringify([
        {
          cardId: 'S-1',
          status: 'fixed',
          summary: 'sib alpha',
          filesTouched: ['src/shared.js'],
          symbols: ['sibAlpha'],
        },
        {
          cardId: 'S-2',
          status: 'fixed',
          summary: 'sib beta',
          filesTouched: ['src/shared.js'],
          symbols: ['sibBeta'],
        },
      ]),
    ]);
    run(
      'verify-gates runs green for the sibling component',
      'node',
      [consumer.S('verify-gates.mjs'), JSON.stringify(['S-1', 'S-2'])],
      consumer.dir,
    );
    /** @param {string} id @param {string} symbol @returns {Promise<{ code: number|null, out: string }>} */
    const spawnWired = (id, symbol) =>
      new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          [consumer.S('check-wired.mjs'), JSON.stringify({ id, symbols: [symbol] })],
          { cwd: consumer.dir, stdio: ['ignore', 'pipe', 'pipe'] },
        );
        let out = '';
        child.stdout.on('data', (chunk) => (out += chunk));
        child.stderr.on('data', (chunk) => (out += chunk));
        child.on('close', (code) => resolve({ code, out }));
      });
    // Both spawned BEFORE either is awaited: a genuinely concurrent pair, the interleaving that
    // clobbered the shared-file receipt.
    const [sibA, sibB] = await Promise.all([
      spawnWired('S-1', 'sibAlpha'),
      spawnWired('S-2', 'sibBeta'),
    ]);
    expectEq('concurrent check-wired S-1 exits 0', sibA.code, 0);
    expectEq('concurrent check-wired S-2 exits 0', sibB.code, 0);
    for (const id of ['S-1', 'S-2'])
      expectEq(
        `the concurrent runs left ${id}'s wired-pass file standing (no lost update)`,
        existsSync(statePath(consumer.dir, WIRED_PASS_DIR, wiredPassFileName(id))),
        true,
      );
    waveState('accept covers both sibling passes', ['accept', JSON.stringify(['S-1', 'S-2'])]);
  });

  // ================================ BLOCK: baseline-receipt ================================
  // orchestrator.md preflight (code mode): the wave's BASE suite must be proven green ONCE before
  // any component is claimed, because with a pre-existing red suite every component's verdict
  // comes back red for reasons its worker never touched and the manager bounce-reverts correct
  // work with misleading critiques. `verify-gates.mjs --baseline` is that proof: the identical
  // suite run and exit taxonomy, but its receipt is <stateDir>/baseline-green.json ({ tree, at },
  // written on green ONLY, never touching gate-verdict.json), and code-mode claim refuses while
  // it is absent. Presence-only, no tree binding (accept leaves it standing, so mid-wave claims
  // need no re-run; the wave-state-cli block pins that half plus the checkpoint sweep). Visual
  // mode is untouched: no baseline receipt exists there and none is demanded.
  await block('baseline-receipt', () => {
    // ── Red BASE: claim refuses naming --baseline, and a red --baseline writes nothing, exits 1,
    // and voids any stale green (invalidated up front) while sparing gate-verdict.json.
    // The double-quote node -e idiom is the Windows-safe red: under cmd.exe a single-quoted
    // script reaches node WITH its quotes, evaluates as a bare string-literal expression, and
    // exits 0, turning the intended red into a false green.
    const RED_GATES = { test: 'node -e "process.exit(1)"' };
    const red = scaffold('flow-baseline-red', {
      config: { ...CODE_CONFIG, gates: RED_GATES, verifyGates: RED_GATES },
      pkg: CODE_PKG,
      src: { '.gitignore': 'notes/\n', 'src/a.js': 'export const alpha = 1;\n' },
    });
    writeBoard(red.dir, [todoCard('BL-1', ['src/a.js'])]);
    gitBaseline(red.dir);
    const redBaselinePath = statePath(red.dir, BASELINE_GREEN_FILE);
    const noReceipt = runFail(
      'code-mode claim refuses without a baseline receipt',
      'node',
      [red.S('wave-state.mjs'), 'claim', '1', JSON.stringify(['BL-1'])],
      red.dir,
    );
    expectMatch(
      'the refusal names the receipt path and the --baseline remedy',
      noReceipt.out,
      /code mode claim requires a green baseline receipt \([^)]*baseline-green\.json\)[\s\S]*verify-gates\.mjs --baseline on the clean BASE tree first[\s\S]*red baseline must be resolved/,
    );
    const refused = readBoardFile(red.dir);
    expectEq('the refused claim left the card todo', cardOf(refused, 'BL-1')?.status, 'todo');
    expectEq('the refused claim took no lock', (refused.locks ?? []).length, 0);
    // A stale gate verdict must SURVIVE a baseline run (--baseline never touches
    // gate-verdict.json: the two receipts answer different questions), and a stale baseline
    // green must NOT survive a red re-run (invalidated up front, before the suite runs).
    const redGateVerdict = statePath(red.dir, GATE_VERDICT_FILE);
    writeFileSync(
      redGateVerdict,
      JSON.stringify({ cardIds: ['BL-1'], pass: true, at: NOW }) + '\n',
    );
    writeFileSync(redBaselinePath, JSON.stringify({ tree: 'stale', at: NOW }) + '\n');
    const redRun = runFail(
      'a red --baseline is the PROVEN-RED exit',
      'node',
      [red.S('verify-gates.mjs'), '--baseline'],
      red.dir,
    );
    expectEq('the red baseline exits 1', redRun.status, 1);
    expectMatch(
      'the red diagnosis names the baseline and the resolve-first remedy',
      redRun.out,
      /baseline: gate suite RED[\s\S]*Resolve the baseline first/,
    );
    expectEq(
      'a red --baseline writes no baseline receipt (the stale green was invalidated up front)',
      existsSync(redBaselinePath),
      false,
    );
    expectEq('--baseline never touches gate-verdict.json', existsSync(redGateVerdict), true);
    const stillRefused = runFail(
      'claim still refuses after the red baseline (the red must be resolved, not retried around)',
      'node',
      [red.S('wave-state.mjs'), 'claim', '1', JSON.stringify(['BL-1'])],
      red.dir,
    );
    expectMatch(
      'the post-red refusal is the same baseline line',
      stillRefused.out,
      /green baseline receipt/,
    );

    // ── Green BASE: --baseline writes { tree, at } (the real producer) and claim proceeds.
    const green = scaffold('flow-baseline-green', {
      config: CODE_CONFIG,
      pkg: CODE_PKG,
      src: { '.gitignore': 'notes/\n', 'src/a.js': 'export const alpha = 1;\n' },
    });
    writeBoard(green.dir, [todoCard('BL-2', ['src/a.js'])]);
    gitBaseline(green.dir);
    run(
      'a green --baseline writes the baseline receipt',
      'node',
      [green.S('verify-gates.mjs'), '--baseline'],
      green.dir,
    );
    const receipt = /** @type {{ tree?: unknown, at?: unknown }} */ (
      readJson(statePath(green.dir, BASELINE_GREEN_FILE))
    );
    expectMatch('the receipt stamps the working tree', String(receipt.tree), /^[0-9a-f]{40}$/);
    expectEq(
      'the receipt timestamp is an ISO date',
      Number.isNaN(Date.parse(String(receipt.at))),
      false,
    );
    expectEq(
      'a green --baseline writes no gate verdict',
      existsSync(statePath(green.dir, GATE_VERDICT_FILE)),
      false,
    );
    run(
      'claim proceeds with the baseline receipt standing',
      'node',
      [green.S('wave-state.mjs'), 'claim', '1', JSON.stringify(['BL-2'])],
      green.dir,
    );

    // ── Visual mode is untouched: claim demands no baseline receipt there.
    const visual = scaffold('flow-baseline-visual', {
      config: {
        sprint: 'flow-bl-vis',
        branch: 'flow-bl-vis',
        mode: 'visual',
        paths: STD_PATHS,
        app: { url: 'http://x', surfaces: ['/'], viewports: [{ label: 'd', width: 1 }] },
        panel: { audit: ['interface-craftsperson'], generate: ['interface-craftsperson'] },
      },
      // The gitignored state dir is claim's own machine-enforced precondition now (the doctor's
      // runtime twin), so this fixture needs the production shape like every other claim fixture.
      src: { '.gitignore': 'notes/\n', 'src/v.js': 'export const v = 1;\n' },
    });
    writeBoard(visual.dir, [todoCard('BLV-1', ['src/v.js'], { surface: '/', verify: 'visual' })]);
    gitBaseline(visual.dir);
    run(
      'a visual-mode claim needs no baseline receipt',
      'node',
      [visual.S('wave-state.mjs'), 'claim', '1', JSON.stringify(['BLV-1'])],
      visual.dir,
    );
  });

  // ================================ BLOCK: claim-transaction ================================
  // A claim writes three coupled artifacts (board lock, batch file, scope snapshot) as one
  // transaction: if any write fails it rolls ALL of them back, so a failed claim leaves zero
  // residue (F1a). And gen-fix-batch.mjs refuses a batch whose cardIds do not match the board's
  // locked component (F1b), so a stale batch left by a rolled-back or crashed claim can never
  // dispatch a phantom component.
  await block('claim-transaction', () => {
    const consumer = scaffold('flow-claim-txn', {
      config: CODE_CONFIG,
      pkg: CODE_PKG,
      src: {
        '.gitignore': 'notes/\n',
        'src/a.js': 'export const alpha = 1;\n',
        'src/b.js': 'export const beta = 2;\n',
      },
    });
    writeBoard(consumer.dir, [todoCard('C-1', ['src/a.js']), todoCard('C-2', ['src/b.js'])]);
    gitBaseline(consumer.dir);
    seedBaselineGreen(consumer.dir);
    /** @param {string} label @param {string[]} args @returns {{ status: number, out: string }} */
    const waveStateFail = (label, args) =>
      runFail(label, 'node', [consumer.S('wave-state.mjs'), ...args], consumer.dir);

    // (F1a) Force the batch write to fail mid-claim: make current-batch.json a NON-EMPTY directory
    // so writeJSONAtomic's rename onto it throws after the board write has already landed. The
    // rollback must then restore the pre-claim board (no lock, card still todo) and leave no scope
    // snapshot beside it.
    mkdirSync(statePath(consumer.dir, 'current-batch.json'), { recursive: true });
    writeFileSync(statePath(consumer.dir, 'current-batch.json/keep'), 'x');
    const boardBefore = readFileSync(join(consumer.dir, STD_PATHS.board), 'utf8');
    const failedClaim = waveStateFail('a claim whose batch write fails is refused', [
      'claim',
      '1',
      JSON.stringify(['C-1']),
    ]);
    expectEq('the failed claim exits non-zero', failedClaim.status, 1);
    expectEq(
      'the failed claim rolled the board back to its pre-claim bytes (no lock, card still todo)',
      readFileSync(join(consumer.dir, STD_PATHS.board), 'utf8'),
      boardBefore,
    );
    expectEq(
      'the failed claim left no scope snapshot beside the board',
      existsSync(componentScopePath(statePath(consumer.dir))),
      false,
    );
    const rolledBack = readBoardFile(consumer.dir);
    expectEq(
      'the card is still todo after the rollback',
      cardOf(rolledBack, 'C-1')?.status,
      'todo',
    );
    expectEq('the rollback left no locks', (rolledBack.locks ?? []).length, 0);

    // Clear the sabotage so a real claim can write the batch, then prove (F1b) the reader-side
    // invariant: a batch that no longer matches the board's locked component is refused by
    // gen-fix-batch. Claim C-1 for real, then overwrite the batch to name C-2 (the stale-batch
    // shape a rolled-back claim would leave), and confirm the generator refuses to dispatch it.
    rmSync(statePath(consumer.dir, 'current-batch.json'), { recursive: true, force: true });
    run(
      'claim C-1 for real',
      'node',
      [consumer.S('wave-state.mjs'), 'claim', '1', JSON.stringify(['C-1'])],
      consumer.dir,
    );
    writeFileSync(
      join(consumer.dir, STD_PATHS.currentBatch),
      JSON.stringify({ wave: 1, cardIds: ['C-2'] }) + '\n',
    );
    const stale = runFail(
      'gen-fix-batch refuses a batch that does not match the locked component',
      'node',
      [consumer.S('gen-fix-batch.mjs')],
      consumer.dir,
    );
    expectMatch(
      'the refusal names the batch/lock mismatch and points at re-claim/reconcile',
      stale.out,
      /do not match the board's locked component \[C-1\][\s\S]*Re-run `wave-state\.mjs claim`/,
    );
  });

  // ================================ BLOCK: guard-throws ================================
  // wave-state-core.mjs imported directly: every transition guard refuses with its dialect
  // message, so a malformed board or a wrong-order command can never mutate state.
  await block('guard-throws', () => {
    /** @param {string} cardId @returns {Lock} */
    const lockOf = (cardId) => ({ cardId, agent: 'fix-worker', since: NOW });

    expectThrows(
      'claim is refused while locks exist',
      () =>
        claimComponent(
          boardOf(
            [todoCard('HELD', ['src/h.js'], { status: 'claimed' }), todoCard('X', ['src/x.js'])],
            { locks: [lockOf('HELD')] },
          ),
          ['X'],
          1,
          NOW,
        ),
      /cannot claim a component while locks exist/,
    );
    expectThrows(
      'claim is refused while a component is in flight (cursor phase fix)',
      () =>
        claimComponent(
          boardOf([todoCard('X', ['src/x.js'])], { cursor: { wave: 1, phase: 'fix', note: '' } }),
          ['X'],
          1,
          NOW,
        ),
      /cannot claim a component while cursor phase is "fix"/,
    );
    // The post-refill door: TRIAGE parks phase 'triage' as its crash-legibility marker, and BATCH
    // claims directly from it. A claim must succeed here without a reconcile detour, or the crash
    // reaper becomes a routine step of every healthy wave against its dead-wave-only contract.
    expectEq(
      'claim succeeds from the post-triage phase (BATCH follows TRIAGE with no reconcile detour)',
      claimComponent(
        boardOf([todoCard('X', ['src/x.js'])], { cursor: { wave: 1, phase: 'triage', note: '' } }),
        ['X'],
        1,
        NOW,
      ).cursor?.phase,
      'fix',
    );
    expectThrows(
      'claim is refused for a non-todo card',
      () =>
        claimComponent(boardOf([todoCard('X', ['src/x.js'], { status: 'done' })]), ['X'], 1, NOW),
      /card X is done, not todo/,
    );
    expectThrows(
      'claim is refused for a card with unresolved blockers',
      () =>
        claimComponent(
          boardOf([todoCard('X', ['src/x.js'], { blockedBy: ['GONE'] })]),
          ['X'],
          1,
          NOW,
        ),
      /card X has unresolved blockers: GONE/,
    );
    // A NON-ARRAY blockedBy (a hand-edited bare string) must refuse loudly, never coerce to []:
    // that coercion failed OPEN, erasing the dependency edge and claiming the card with its
    // blocker unmet. The refusal names the card, the actual value, and the expected shape.
    expectThrows(
      'claim refuses a hand-edited non-array blockedBy instead of erasing the dependency',
      () =>
        claimComponent(
          boardOf([
            todoCard(
              'X',
              ['src/x.js'],
              /** @type {Partial<Card>} */ (/** @type {unknown} */ ({ blockedBy: 'CORE-1' })),
            ),
          ]),
          ['X'],
          1,
          NOW,
        ),
      /card X blockedBy is "CORE-1", not an array; it must be a string\[\] of card ids/,
    );
    // NEGATIVE CONTROL: the guard rejects only a wrong SHAPE. An absent blockedBy already passes
    // through every healthy claim in this block (todoCard carries none); the explicit empty array
    // is the other legal spelling.
    expectEq(
      'a card with an explicit empty blockedBy still claims',
      claimComponent(boardOf([todoCard('X', ['src/x.js'], { blockedBy: [] })]), ['X'], 1, NOW)
        .cards[0]?.status,
      'claimed',
    );
    expectThrows(
      'claim is refused for a card without a file scope',
      () => claimComponent(boardOf([todoCard('X', [])]), ['X'], 1, NOW),
      /card X has no file scope/,
    );
    expectThrows(
      'claim is refused for cards spanning multiple components',
      () =>
        claimComponent(
          boardOf([todoCard('X', ['src/x.js']), todoCard('Y', ['src/y.js'])]),
          ['X', 'Y'],
          1,
          NOW,
        ),
      /span multiple file-disjoint components/,
    );

    // The counter's SECOND writer: a claim wave below the board's newest is refused, mirroring
    // triage's mint guard (pinned in selftest-coverage); both writers read board-io newestWave,
    // so the rewind witness cannot drift per writer. Equal waves pass by design (every claim
    // within a wave passes the wave triage minted); the healthy claims above exercise that.
    expectThrows(
      "a claim wave below the board's newest is refused (the counter never rewinds)",
      () =>
        claimComponent(
          boardOf([todoCard('X', ['src/x.js'])], { cursor: { wave: 7, phase: 'idle', note: '' } }),
          ['X'],
          3,
          NOW,
        ),
      /claim wave 3 is below the board's newest wave 7/,
    );

    // newestWave (board-io.mjs) is that witness. Its two load-bearing properties: the log floors
    // a corrupted cursor (the log is the surviving counter witness on the hand-damaged boards
    // reconcile exists to repair), and the derivation is a loop, so the six-figure log a long
    // checkpoint-free stretch accumulates cannot blow a Math.max spread inside the very
    // archive-done run that would compact it.
    const corruptedCursorBoard = /** @type {Board} */ (
      /** @type {unknown} */ ({
        ...starterBoard('flow', 'flow'),
        cursor: { wave: 'wave12', phase: 'idle', note: '' },
        log: [{ wave: 9, phase: 'triage', msg: 'stamped before the cursor was corrupted' }],
      })
    );
    expectEq(
      'newestWave floors a corrupted cursor by the log waves',
      newestWave(corruptedCursorBoard),
      9,
    );
    const hugeLog = Array.from({ length: 200000 }, (_, i) => ({
      wave: i % 42,
      phase: 'triage',
      msg: 'x',
    }));
    expectEq(
      'newestWave survives a 200k-entry log (a loop, never a spread)',
      newestWave({ ...starterBoard('flow', 'flow'), log: hugeLog }),
      41,
    );
    // appendLog (board-io.mjs) is the one owner of the log-append shape: a hand-edited non-array
    // log is replaced (matching the readers, which treat it as empty) so the append always lands
    // instead of crashing the writer with a raw TypeError.
    const nonArrayLogBoard = /** @type {Board} */ (
      /** @type {unknown} */ ({ ...starterBoard('flow', 'flow'), log: { corrupt: true } })
    );
    appendLog(nonArrayLogBoard, { wave: 1, phase: 'triage', msg: 'append lands' });
    expectEq(
      'appendLog repairs a hand-edited non-array log and lands the append',
      Array.isArray(nonArrayLogBoard.log) && nonArrayLogBoard.log.length,
      1,
    );

    const claimedBoard = boardOf([todoCard('X', ['src/x.js'], { status: 'claimed' })], {
      locks: [lockOf('X')],
      cursor: { wave: 1, phase: 'fix', note: '' },
    });
    expectThrows(
      'a non-fixed result set cannot enter verification',
      () =>
        beginVerification(claimedBoard, [
          { cardId: 'X', status: 'blocked', summary: 'stuck', filesTouched: [], symbols: [] },
        ]),
      /cannot enter verification with non-fixed results: X:blocked/,
    );
    expectThrows(
      'accept is refused for a non-verifying card',
      () => acceptComponent(claimedBoard, ['X']),
      /every accepted card must be in verifying status/,
    );

    const verifyingBoard = boardOf(
      [
        todoCard('X', ['src/s.js'], { status: 'verifying' }),
        todoCard('Y', ['src/s.js'], { status: 'verifying' }),
      ],
      { locks: [lockOf('X'), lockOf('Y')], cursor: { wave: 1, phase: 'verify', note: '' } },
    );
    expectThrows(
      'a partial-component accept is refused',
      () => acceptComponent(verifyingBoard, ['X']),
      /must exactly match the locked component/,
    );
    expectThrows(
      'a partial-component requeue is refused',
      () => requeueComponent(verifyingBoard, ['Y'], 'red'),
      /must exactly match the locked component/,
    );
    expectThrows(
      'an empty requeue critique is refused',
      () => requeueComponent(verifyingBoard, ['X', 'Y'], '   '),
      /non-empty requeue critique/,
    );

    // clearKeptFiles (the checkpoint transition) enforces the commit-first ordering as pure
    // refusals: a held lock means the wave is not settled, and a dirty kept path (the git fact
    // the CLI computes and passes in) means the kept work is not yet durable, so lifting the
    // freeze on either would let the next claim overwrite accepted-but-unverified-in-git work.
    expectThrows(
      'checkpoint (clearKeptFiles) is refused while a component is locked',
      () => clearKeptFiles(verifyingBoard),
      /cannot checkpoint while a component is locked \(X\+Y\)[\s\S]*accept or requeue/,
    );
    const frozenBoard = boardOf([todoCard('X', ['src/x.js'], { status: 'done' })], {
      cursor: { wave: 1, phase: 'idle', note: '', keptFiles: ['src/x.js'] },
    });
    expectThrows(
      'checkpoint (clearKeptFiles) is refused while a kept path is dirty vs HEAD',
      () => clearKeptFiles(frozenBoard, ['src/x.js']),
      /kept file\(s\) still uncommitted \(dirty vs HEAD\): src\/x\.js[\s\S]*commit the wave, then checkpoint/,
    );
    // NEGATIVE CONTROL: with no lock and no dirty kept path the freeze lifts.
    expectEq(
      'checkpoint (clearKeptFiles) lifts the freeze on a settled, committed board',
      'keptFiles' in (clearKeptFiles(frozenBoard, []).cursor ?? {}),
      false,
    );
  });

  // ================================ BLOCK: manager-lock-races ================================
  // The single-manager PID-file lock under contention: a live foreign holder is a conflict, a
  // dead holder is reclaimed atomically through the rename path, and the EEXIST loser gets the
  // friendly coded conflict rather than a raw errno.
  await block('manager-lock-races', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cc-autopilot-flow-lock-'));
    try {
      const path = lockPath(dir);

      // The parent process is live and is not this process: a genuinely foreign holder.
      writeFileSync(path, String(process.ppid));
      const foreign = capture(() => acquireManagerLock(dir));
      expectEq('a live foreign holder is rejected', foreign.threw, true);
      expectMatch(
        'the conflict names the live pid',
        foreign.msg,
        new RegExp(`held by running process ${process.ppid}\\b`),
      );
      expectEq(
        'the conflict carries the MANAGER_LOCK_HELD code',
        foreign.code,
        'MANAGER_LOCK_HELD',
      );
      rmSync(path, { force: true });

      // Stale reclaim: the dead-pid file is consumed through the rename path, the winner's own
      // pid lands in a fresh lock, and no .stale intermediate survives.
      writeFileSync(path, String(2 ** 31 - 1));
      const reclaimed = acquireManagerLock(dir);
      expectEq('a dead-pid lock is reclaimed', reclaimed, path);
      expectEq(
        'the reclaimed lock names this process',
        readFileSync(path, 'utf8').trim(),
        String(process.pid),
      );
      expectEq(
        'the rename path leaves no .stale residue',
        readdirSync(dir).filter((name) => name.includes('.stale.')).length,
        0,
      );

      // With a live holder in place, the loser of the wx create gets the friendly conflict.
      const loser = capture(() => acquireManagerLock(dir));
      expectEq('the EEXIST loser is rejected', loser.threw, true);
      expectEq('the loser never sees a raw EEXIST', loser.msg.includes('EEXIST'), false);
      expectMatch(
        'the loser gets the single-manager message',
        loser.msg,
        /Only one manager may touch the board at a time/,
      );
      releaseManagerLock(reclaimed);
      expectEq('release removes the lock file', existsSync(path), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ============================== BLOCK: reconcile-live-lock ==============================
  // reconcile's load-bearing safety refusal: a live manager lock means the wave is NOT dead, so
  // reconcile (whose whole job is repairing a CONFIRMED-dead wave) must refuse rather than mutate
  // a still-running wave's board. The lock primitive is pinned in manager-lock-races above and the
  // generic held-lock hint via wave-state wontfix in wave-state-cli; NEITHER exercises reconcile,
  // whose refusal carries its OWN reconcile-specific hint ("this wave is NOT dead") and whose
  // regression (dropping withManagerLock, or the hint) would silently let reconcile corrupt a live
  // wave. Seed a live foreign-pid lock, run the real reconcile, and assert refusal + board untouched.
  await block('reconcile-live-lock', () => {
    const consumer = scaffold('flow-reconcile-lock', { config: CODE_CONFIG, pkg: CODE_PKG });
    const boardBefore = readFileSync(join(consumer.dir, STD_PATHS.board), 'utf8');
    // process.ppid is live and not this process: a genuinely foreign holder, same idiom as
    // manager-lock-races. (String(process.pid) would be reclaimed as our own; ppid is a true peer.)
    writeFileSync(lockPath(statePath(consumer.dir)), String(process.ppid));
    const refused = runFail(
      'reconcile refuses under a live manager lock',
      'node',
      [consumer.S('reconcile.mjs')],
      consumer.dir,
    );
    expectMatch(
      'the refusal is reconcile-specific (this wave is NOT dead), not the generic conflict',
      refused.out,
      /this wave is NOT dead; reconcile only reaps a confirmed-dead wave/,
    );
    expectEq(
      'reconcile left the board byte-identical (a live wave is never mutated)',
      readFileSync(join(consumer.dir, STD_PATHS.board), 'utf8'),
      boardBefore,
    );
    rmSync(lockPath(statePath(consumer.dir)), { force: true });
    run(
      'the same reconcile succeeds once the lock is released (proving the lock was what refused)',
      'node',
      [consumer.S('reconcile.mjs')],
      consumer.dir,
    );
  });

  // ================================ BLOCK: panel-fingerprint ================================
  // The panel-staleness receipt end-to-end: gen-panel bakes panelFingerprint(config,
  // engineVersion()) into both panel fences, the workflows return it, the manager threads it
  // into the merged triage-input, and triage recomputes and refuses a mismatch. Drive the real
  // cycle on one consumer: generate and thread the GENERATED copy's fingerprint (read off the
  // fence, exactly the value the workflow result carries), triage files; edit the config, the
  // SAME input is now refused naming gen-panel.mjs; regenerate and re-thread, triage files again.
  await block('panel-fingerprint', () => {
    const fpC = scaffold('flow-panel-fingerprint', { config: CODE_CONFIG, pkg: CODE_PKG });
    const FP_BOARD = statePath(fpC.dir, 'board.json');
    /** @param {string} file @returns {string} the fence's baked receipt, '' when absent */
    const bakedFingerprint = (file) =>
      readFileSync(statePath(fpC.dir, 'generated-workflows', file), 'utf8').match(
        /const PANEL_FINGERPRINT = "([0-9a-f]{64})"/,
      )?.[1] ?? '';
    /** @param {string} fingerprint @returns {void} */
    const threadInput = (fingerprint) =>
      writeJson(statePath(fpC.dir, 'triage-input.json'), {
        wave: 1,
        fingerprint,
        findings: [
          {
            title: 'CLI crashes on a bad flag',
            severity: 'med',
            surface: 'cli',
            files: ['src/cli.ts'],
            verify: 'test',
            seat: 'software-engineer',
          },
        ],
        proposals: [],
      });

    run('gen-panel bakes the first-generation fences', 'node', [fpC.S('gen-panel.mjs')], fpC.dir);
    const fp1 = bakedFingerprint('sprint-audit.js');
    expectMatch('the generated audit fence carries a sha256 receipt', fp1, /^[0-9a-f]{64}$/);
    expectEq(
      'both panel fences carry the SAME receipt (one fingerprint per generation)',
      bakedFingerprint('sprint-generate.js'),
      fp1,
    );

    threadInput(fp1);
    run(
      'triage accepts the convening threading the generated fingerprint',
      'node',
      [fpC.S('triage.mjs')],
      fpC.dir,
    );
    expectEq('the fresh convening filed its card', readJson(FP_BOARD).cards.length, 1);

    // A config edit AFTER the convening: the baked panel audited under the old doctrine, so the
    // SAME input (same receipt) must refuse rather than launder the stale findings onto the board.
    writeJson(join(fpC.dir, 'cc-autopilot.config.json'), {
      ...CODE_CONFIG,
      bar: 'A raised bar the baked panel never judged against.',
    });
    const stale = runFail(
      'triage refuses the same convening after a config edit',
      'node',
      [fpC.S('triage.mjs')],
      fpC.dir,
    );
    expectMatch(
      'the refusal names the stale receipt and the gen-panel + re-convene remedy',
      stale.out,
      /carries a stale panel fingerprint[\s\S]*Re-run node cc-autopilot\/scripts\/gen-panel\.mjs and re-convene the panel/,
    );
    expectEq('the refused convening filed nothing new', readJson(FP_BOARD).cards.length, 1);

    // Regenerate under the edited config: the receipt moves with it, and the re-threaded
    // convening files again (fresh board so the filing cannot hide behind a dedup skip).
    run('gen-panel regenerates under the edited config', 'node', [fpC.S('gen-panel.mjs')], fpC.dir);
    const fp2 = bakedFingerprint('sprint-audit.js');
    expectEq('the config edit moved the baked receipt', fp2 === fp1, false);
    writeBoard(fpC.dir, []);
    threadInput(fp2);
    run(
      'triage accepts the re-threaded convening after regeneration',
      'node',
      [fpC.S('triage.mjs')],
      fpC.dir,
    );
    expectEq('the re-convened panel filed its card', readJson(FP_BOARD).cards.length, 1);
  });

  // ================================ BLOCK: fix-result-parity ================================
  // fix-results.mjs FIX_RESULT_SCHEMA is the single owner of the fix-result shape. The generated
  // sprint-fix.js must bake it byte-identically as `const FIX_RESULT = ...` so the schema the
  // worker is prompted with and the checks its result must pass can never drift.
  await block('fix-result-parity', () => {
    const consumer = scaffold('flow-parity', {
      config: CODE_CONFIG,
      pkg: CODE_PKG,
      src: { 'src/cli.ts': 'export const run = () => 0;\nconst _use = run();\n' },
    });
    // gen-fix-batch asserts the batch cardIds match the board's locked component (the reader-side
    // claim invariant), so the fixture writes the board already locked on P-1, mirroring a real
    // `wave-state.mjs claim`, before writing the matching batch. A direct write (not a claim
    // subprocess) keeps this block focused on schema parity without a git baseline.
    writeBoard(consumer.dir, [todoCard('P-1', ['src/cli.ts'], { status: 'claimed' })], {
      locks: [{ cardId: 'P-1', agent: 'fix-worker', since: NOW }],
      cursor: { wave: 3, phase: 'fix', note: '' },
    });
    writeFileSync(
      join(consumer.dir, STD_PATHS.currentBatch),
      JSON.stringify({ wave: 3, cardIds: ['P-1'] }) + '\n',
    );
    const generated = run(
      'gen-fix-batch inlines the wave',
      'node',
      [consumer.S('gen-fix-batch.mjs')],
      consumer.dir,
    );
    expectMatch('the generator reports the inlined wave', generated, /inlined wave 3 batch/);
    const generatedPath = join(
      consumer.dir,
      STD_PATHS.stateDir,
      'generated-workflows',
      'sprint-fix.js',
    );
    const baked = readFileSync(generatedPath, 'utf8').match(/^const FIX_RESULT = (.+)$/m)?.[1];
    if (baked === undefined) {
      bad(
        'the generated sprint-fix.js carries a baked FIX_RESULT const',
        'no `const FIX_RESULT = ...` line found',
      );
      return;
    }
    ok('the generated sprint-fix.js carries a baked FIX_RESULT const');
    expectEq(
      'the baked schema is byte-identical to FIX_RESULT_SCHEMA',
      baked,
      JSON.stringify(FIX_RESULT_SCHEMA),
    );
    const parsed =
      /** @type {{ required?: string[], properties?: { status?: { enum?: string[] } } }} */ (
        JSON.parse(baked)
      );
    expectEq(
      'required-keys parity with the exported schema',
      JSON.stringify(parsed.required),
      JSON.stringify(FIX_RESULT_SCHEMA.required),
    );
    expectEq(
      'status-enum parity with the exported schema',
      JSON.stringify(parsed.properties?.status?.enum),
      JSON.stringify(FIX_RESULT_SCHEMA.properties.status.enum),
    );

    // The two out-of-runtime copies of the fix-result status enum: the types.d.ts FixResult.status
    // union (connected to the runtime only by an unchecked cast in fix-results.mjs) and the
    // board.schema.md result enum (connected by nothing). Pin BOTH texts to the schema's status
    // enum, the single runtime owner, so a status added to the schema without touching the
    // doc/type (or vice versa) fails here instead of shipping three spellings.
    const fixStatuses = FIX_RESULT_SCHEMA.properties.status.enum;
    const typesSrc = readFileSync(join(ENGINE, 'scripts', 'types.d.ts'), 'utf8');
    expectEq(
      'types.d.ts FixResult.status union matches the runtime fix-result status list',
      JSON.stringify(unionMembers(typesSrc, FIX_STATUS_UNION)),
      JSON.stringify([...fixStatuses]),
    );
    // board.schema.md line 34 spells the enum as double-quoted `"fixed"|"blocked"|"wontfix"` inside
    // the result object; pull the quoted members after the `status:` key on that line.
    const schemaSrc = readFileSync(join(ENGINE, 'board.schema.md'), 'utf8');
    const schemaResultEnum = /result[^\n]*status:\s*((?:"[^"]+"\s*\|?\s*)+)/.exec(schemaSrc)?.[1];
    const schemaResultStatuses = (schemaResultEnum?.match(/"([^"]+)"/g) ?? []).map((m) =>
      m.slice(1, -1),
    );
    expectEq(
      'board.schema.md result enum matches the runtime fix-result status list',
      JSON.stringify(schemaResultStatuses),
      JSON.stringify([...fixStatuses]),
    );

    // ── Template placeholder drift-pins ─────────────────────────────────────────────────
    // The TRACKED templates document the same contracts the generators bake, but only the
    // GENERATED fences are pinned above and in selftest-coverage, so a retuned owner (a new
    // FIX_RESULT field, a new model tier, a reworded verifyString) would silently leave the
    // shipped, reviewed template text lying with no failing check. Pin each placeholder to its
    // owner, the same lock the orchestrator.md prose pins use.
    const fixTemplateSrc = readFileSync(join(ENGINE, 'workflows', 'sprint-fix.js'), 'utf8');
    // The FIX_RESULT placeholder is a JS object literal (single quotes), so brace-slice and
    // evaluate it, then compare canonical JSON against the runtime owner.
    const tplStart = fixTemplateSrc.indexOf('const FIX_RESULT = {');
    const tplOpen = fixTemplateSrc.indexOf('{', tplStart);
    let tplDepth = 0,
      tplEnd = -1;
    for (let i = tplOpen; i < fixTemplateSrc.length && tplEnd < 0; i++) {
      const ch = fixTemplateSrc[i];
      if (ch === '{') tplDepth++;
      else if (ch === '}' && --tplDepth === 0) tplEnd = i + 1;
    }
    /** @type {unknown} */
    let tplFixResult = null;
    if (tplStart >= 0 && tplEnd > tplOpen) {
      try {
        tplFixResult = new Function(`return (${fixTemplateSrc.slice(tplOpen, tplEnd)})`)();
      } catch {
        tplFixResult = null;
      }
    }
    expectEq(
      "the sprint-fix.js template's FIX_RESULT placeholder mirrors FIX_RESULT_SCHEMA",
      JSON.stringify(tplFixResult),
      JSON.stringify(FIX_RESULT_SCHEMA),
    );
    // The template's verifyString is a byte-copy of the config-core owner (the workflow sandbox
    // cannot import); compare modulo whitespace so formatting alone never trips the pin.
    /** @param {string} s @returns {string} */
    const stripWs = (s) => s.replace(/\s+/g, '');
    const tplVerify = /const verifyString = ([\s\S]*?)\n\/\*\*/.exec(fixTemplateSrc)?.[1] ?? '';
    expectEq(
      "the sprint-fix.js template's verifyString copy matches the config-core owner",
      stripWs(tplVerify),
      stripWs(verifyString.toString()),
    );
    // Model tiers and the default gate pipeline: single string placeholders mirroring
    // config-core's owners.
    /** @param {string} src @param {string} name @returns {string | undefined} */
    const tplConst = (src, name) => new RegExp(`const ${name} = "([^"]+)"`).exec(src)?.[1];
    expectEq(
      "the sprint-fix.js template's HARD_FIX_MODEL placeholder matches config-core",
      tplConst(fixTemplateSrc, 'HARD_FIX_MODEL'),
      HARD_FIX_MODEL,
    );
    expectEq(
      "the sprint-fix.js template's EASY_FIX_MODEL placeholder matches config-core",
      tplConst(fixTemplateSrc, 'EASY_FIX_MODEL'),
      EASY_FIX_MODEL,
    );
    expectEq(
      "the sprint-fix.js template's GATE_CMD placeholder matches gateCmd(DEFAULT_GATES)",
      tplConst(fixTemplateSrc, 'GATE_CMD'),
      gateCmd(DEFAULT_GATES),
    );
    for (const tpl of ['sprint-audit.js', 'sprint-generate.js']) {
      const src = readFileSync(join(ENGINE, 'workflows', tpl), 'utf8');
      expectEq(
        `the ${tpl} template's JUDGE_MODEL placeholder matches config-core`,
        tplConst(src, 'JUDGE_MODEL'),
        JUDGE_MODEL,
      );
    }
  });

  // ================================ BLOCK: starter-defaults ================================
  // The doctor NUDGES (warns, never blocks) a config whose bar/doctrine still hold the shipped
  // starter default (check-config.mjs → starterDefaultWarnings), matched against the exact strings
  // in STARTER_DEFAULTS. That nudge is only correct if those strings are byte-identical to what the
  // examples actually ship: an example edit that retuned the default would silently disable the
  // nudge (a fresh scaffold would sail past with no reminder to author its own). Pin both shipped
  // examples to STARTER_DEFAULTS, and prove the nudge fires end-to-end on the pristine example.
  await block('starter-defaults', () => {
    for (const exampleFile of [
      'cc-autopilot.config.example.json',
      'cc-autopilot.config.code-example.json',
    ]) {
      const example = readJson(join(ENGINE, exampleFile));
      // Both examples ship the SAME starter default (one shared standard), verbatim.
      for (const [field, def] of Object.entries(STARTER_DEFAULTS)) {
        expectEq(`${exampleFile} ${field} is the exact starter default`, example[field], def);
      }
      // The optional prose fields ship EMPTY (not instructional placeholder text), so a fresh
      // scaffold injects nothing spurious into judge prompts and the doctor stays warning-light.
      expectEq(`${exampleFile} codeRules ships empty`, example.codeRules, '');
      expectEq(`${exampleFile} verbs ships empty`, example.verbs, '');
      expectEq(
        `${exampleFile} guardrails ships empty`,
        JSON.stringify(example.guardrails),
        JSON.stringify([]),
      );
      // End-to-end: the pristine example (exactly what init seeds) nudges on BOTH bar and doctrine,
      // and nothing else: the nudge is advisory, so this is the full set the doctor warns about here.
      const nudged = starterDefaultWarnings(example)
        .map((m) => m.match(/^config\.(\w+)/)?.[1])
        .sort();
      expectEq(
        `${exampleFile}: starterDefaultWarnings nudges exactly bar+doctrine`,
        JSON.stringify(nudged),
        JSON.stringify(['bar', 'doctrine']),
      );
    }
  });

  // ================================ BLOCK: status-owner ================================
  // statuses.mjs CARD_STATUSES is the runtime owner of the board's CardStatus vocabulary; the
  // types.d.ts CardStatus union is its compile-time twin. A .d.ts vanishes at runtime, so nothing
  // but this lock keeps the two from drifting: a member added to the union without touching the
  // runtime owner (or vice versa) fails here.
  await block('status-owner', () => {
    const typesSrc = readFileSync(join(ENGINE, 'scripts', 'types.d.ts'), 'utf8');
    const declared = unionMembers(typesSrc, CARD_STATUS_UNION);
    if (declared === null) {
      bad('types.d.ts declares a CardStatus union', 'no `type CardStatus =` found');
      return;
    }
    ok('types.d.ts declares a CardStatus union');
    expectEq(
      'the CardStatus union text matches the runtime CARD_STATUSES owner (order included)',
      JSON.stringify(declared),
      JSON.stringify([...CARD_STATUSES]),
    );
    // board.schema.md's card-status line spells the enum as backticked members on the
    // `- \`status\`:` bullet; pin it to the runtime owner order-included, the same doc lock the
    // cursor-phase and fix-result enums get (the manager LLM reads the doc as law, so a drifted
    // or re-ordered doc enum ships misinformation with no failing check).
    const schemaSrc = readFileSync(join(ENGINE, 'board.schema.md'), 'utf8');
    const statusLine = /- `status`: ([^(\n]+)/.exec(schemaSrc)?.[1] ?? '';
    const schemaStatuses = (statusLine.match(/`([^`]+)`/g) ?? []).map((m) => m.slice(1, -1));
    expectEq(
      'the board.schema.md status enum matches the runtime CARD_STATUSES owner (order included)',
      JSON.stringify(schemaStatuses),
      JSON.stringify([...CARD_STATUSES]),
    );
  });

  // ================================ BLOCK: phase-owner ================================
  // statuses.mjs CURSOR_PHASES is the runtime owner of the cursor's phase vocabulary, with two
  // out-of-runtime copies: the types.d.ts CursorPhase union (compile-time twin) and the
  // board.schema.md cursor line's double-quoted phase enum (connected by nothing). Pin BOTH texts
  // to the runtime owner, the same lock the CardStatus and FixResult.status vocabularies get, so a
  // phase added or renamed in one spelling without the others fails here instead of shipping a
  // doc/type/runtime three-way drift.
  await block('phase-owner', () => {
    const typesSrc = readFileSync(join(ENGINE, 'scripts', 'types.d.ts'), 'utf8');
    const declared = unionMembers(typesSrc, CURSOR_PHASE_UNION);
    if (declared === null) {
      bad('types.d.ts declares a CursorPhase union', 'no `type CursorPhase =` found');
      return;
    }
    ok('types.d.ts declares a CursorPhase union');
    expectEq(
      'the CursorPhase union text matches the runtime CURSOR_PHASES owner (order included)',
      JSON.stringify(declared),
      JSON.stringify([...CURSOR_PHASES]),
    );
    // board.schema.md's cursor line spells the enum as double-quoted `phase: "idle"|"audit"|...`;
    // pull the quoted members after the `phase:` key (the same shape the result-enum pin reads).
    const schemaSrc = readFileSync(join(ENGINE, 'board.schema.md'), 'utf8');
    const schemaPhaseEnum = /\bphase:\s*((?:"[^"]+"\s*\|?\s*)+)/.exec(schemaSrc)?.[1];
    const schemaPhases = (schemaPhaseEnum?.match(/"([^"]+)"/g) ?? []).map((m) => m.slice(1, -1));
    expectEq(
      'the board.schema.md cursor phase enum matches the runtime CURSOR_PHASES owner',
      JSON.stringify(schemaPhases),
      JSON.stringify([...CURSOR_PHASES]),
    );
  });

  // ================================ BLOCK: dash-ban ================================
  // CONTRIBUTING.md bans em and en dashes (U+2013, U+2014) in code, comments, and docs. CI enforces
  // the ban with a git-grep step, but that step only runs on push: a commit authored against the
  // four local npm gates sails green locally and lands a red build. Twin the gate here so `npm test`
  // catches a banned dash before it commits (the CI step stays authoritative on the checkout).
  // The banned characters are spelled as escapes so this block passes its own scan, and the
  // binary skip mirrors grep -I: any file carrying a NUL byte is not text.
  await block('dash-ban', () => {
    const banned = /[\u2013\u2014]/;
    const tracked = git(ENGINE, ['ls-files', '-z']).split('\0').filter(Boolean);
    /** @type {string[]} */
    const hits = [];
    for (const file of tracked) {
      const bytes = readFileSync(join(ENGINE, file));
      if (bytes.includes(0)) continue;
      const lines = bytes.toString('utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (banned.test(lines[i] ?? '')) hits.push(`${file}:${i + 1}`);
      }
    }
    expectEq(
      'no em or en dashes in any tracked file (the CONTRIBUTING.md ban, twinned from CI)',
      JSON.stringify(hits),
      JSON.stringify([]),
    );
  });
} finally {
  finish();
}
