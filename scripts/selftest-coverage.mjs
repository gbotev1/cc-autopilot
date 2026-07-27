#!/usr/bin/env node
// @ts-check
// selftest-coverage.mjs: the coverage companion to selftest.mjs.
//
// selftest.mjs proves the end-to-end adoption path. This file pins the per-module behaviors the
// happy-path run does not exercise: the pure helpers in config.mjs, the doctor's blocking guards,
// the triage dedup + clamp rules, the crash reaper's release-reason taxonomy, the archive
// replace-and-compact path, the wave-state verdict receipts + kept-files freeze, and the tier
// router in sprint-fix.js. The shared plumbing (ok/bad/run/runFail, the expect* asserts, block,
// scaffold, and the consumer fixtures) lives in selftest-harness.mjs. Every section runs under
// block(name, fn): SELFTEST_BLOCK=<name> runs one section alone, and a throw inside one section
// cannot zero the assertions of the rest.
//
// Run:  node scripts/selftest-coverage.mjs   (or `npm test`, which runs this after selftest.mjs)
// Exit 0 = every coverage block holds.

import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { join, relative } from 'node:path';
import {
  CODE_CONFIG,
  CODE_PKG,
  ENGINE,
  STD_PATHS,
  bad,
  block,
  capture,
  exampleConfig,
  expectEq,
  expectMatch,
  expectThrows,
  finish,
  git,
  gitInitCommit,
  importEngine,
  listenLoopback,
  ok,
  readJson,
  run,
  runFail,
  scaffold,
  fixtureClaim,
  starterBoard,
  statePath,
  gitTrack,
  writeBoard,
  writeJson,
} from './selftest-harness.mjs';
import { errorMessage } from './errors.mjs';
import { CARD_STATUSES, SETTLED } from './statuses.mjs';
import {
  BASELINE_GREEN_FILE,
  DIFF_VERDICT_FILE,
  GATE_VERDICT_FILE,
  JUDGE_MODEL,
  HARD_FIX_MODEL,
  EASY_FIX_MODEL,
  WIRED_PASS_DIR,
  panelFingerprint,
  wiredPassFileName,
} from './config-core.mjs';
import { CARD_KINDS, GENERATE_KINDS, SEVERITY_LEVELS } from './triage-core.mjs';
import { ENGINE_DIRS, ENGINE_DOCS, ENGINE_VERSION_FILE, isEngineTestFile } from './engine.mjs';
import { chunkArgs, SUBPROCESS_MAX_BUFFER } from './git-io.mjs';
import { workingTree } from './component-scope.mjs';

// Non-scaffold fixtures (bare dirs for init, the fake-git shim, the manager-lock stateDir) live
// under this local temp root; scaffold() consumers live under the harness's root.
const localRoot = mkdtempSync(join(tmpdir(), 'cc-autopilot-coverage-'));
// Backstop for exits that bypass the suite's finally (e.g. the async EPIPE 'error' event when
// stdout is a closed pipe): 'exit' handlers still run there, so the root never litters tmpdir.
// The same backstop selftest-harness.mjs registers for its own root.
process.on('exit', () => rmSync(localRoot, { recursive: true, force: true }));

// The settled statuses archive-done stubs off the live board; the every-status archive fixture
// (block archive-done, section J) derives its live-card set as the vocabulary minus these.
const SETTLED_SET = new Set(SETTLED);

// Exit-0 runs whose stderr matters (reconcile's spot-audit nag, triage's clamp warnings) need the
// two streams separated: run() returns stdout only and runFail() merges them.
// `env` merges OVER the parent env, exactly as the harness run() does: spawnSync's `env` REPLACES
// the child environment, so a partial override ({ HOME: fake }) would otherwise strip PATH.
/** @param {string[]} args @param {string} cwd @param {NodeJS.ProcessEnv} [env] @returns {{ status: number|null, stdout: string, stderr: string }} */
const spawnCapture = (args, cwd, env) => {
  const r = spawnSync('node', args, {
    cwd,
    env: env ? { ...process.env, ...env } : undefined,
    encoding: 'utf8',
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

/** @param {{ dir: string }} c @returns {string} */
const boardOf = (c) => statePath(c.dir, 'board.json');

const CLI_SRC = { 'src/cli.ts': 'export const run = () => 0;\nconst _use = run();\n' };

// The ONE minimal code-mode consumer config the coverage blocks scaffold from: sprint/branch
// default to the fixture name and `extra` spreads LAST, so a case's deliberate variation (a red
// gate, a verifyGates pair, a timeout) always wins. Owned here rather than re-typed per fixture
// because a config-contract change (a new required key, a renamed one) must be one edit, not a
// ~17-blob sweep whose missed sites fail miss-shaped. A fixture that must OMIT a factory key (an
// unresolvable-mode case dropping `mode`) deletes it after spreading, the same convention
// writeBoard documents; a config divergent beyond sprint/branch/gates keeps its own literal.
/** @param {string} name @param {Record<string, unknown>} [extra] @returns {Record<string, unknown>} */
const codeConfig = (name, extra = {}) => ({
  sprint: name,
  branch: name,
  mode: 'code',
  sourceDir: 'src/',
  paths: STD_PATHS,
  code: { surfaces: ['cli'] },
  gates: { test: "node -e 'process.exit(0)'" },
  panel: { audit: ['software-engineer'], generate: ['software-engineer'] },
  ...extra,
});

try {
  // ================================ BLOCK: config ================================
  await block('config', async () => {
    // The helpers under test are imported from a scaffolded consumer's copied engine (never the
    // engine source) so config.mjs loadEnv()/resolveMode read THAT consumer's config and
    // package.json. CODE_PKG gives the resolveMode(auto) -> 'code' path a real CLI package.json
    // at the consumer root; the other helpers are pure and take their inputs as arguments.
    // gitInitCommit is load-bearing: a faithful vendored consumer is a git repo, and the anchor
    // (findRepoRoot rule R1) is what keeps an IN-PROCESS import, whose process.cwd() is the
    // ENGINE checkout (itself a configured consumer), resolving THIS scaffold instead.
    const covC = scaffold('cov-config', { config: CODE_CONFIG, pkg: CODE_PKG, src: CLI_SRC });
    gitInitCommit(covC.dir);
    const cfgCov = await importEngine(covC.dir, 'config.mjs');
    const coreCov = await importEngine(covC.dir, 'config-core.mjs');
    const valCov = await importEngine(covC.dir, 'config-validation.mjs');
    const fsCov = await importEngine(covC.dir, 'fs-io.mjs');
    const errsCov = await importEngine(covC.dir, 'errors.mjs');
    const boardCov = await importEngine(covC.dir, 'board-io.mjs');
    const covRepo = cfgCov.loadEnv().REPO;
    // Tripwire for the anchor above. The expectation is realpath'd: import() symlink-resolves
    // the module URL, so the resolved REPO comes back in realpath form (/private/var on macOS)
    // while covC.dir keeps the tmpdir's /var spelling.
    expectEq(
      'config: the consumer copy resolves its own root (anchored by its .git), not the suite cwd',
      covRepo,
      realpathSync(covC.dir),
    );

    // ── (1) gateCmd: the {build,lint,test} -> "a && b && c" join. filter(Boolean) drops an
    //        unset/empty key so a missing gate never becomes `undefined &&` in the command.
    for (const [label, gates, want] of /** @type {[string, unknown, string][]} */ ([
      [
        'joins set gates with " && " and drops an empty key',
        { build: 'npm run build', lint: '', test: 'npm test' },
        'npm run build && npm test',
      ],
      ['gateCmd({}) is the empty string', {}, ''],
      ['gateCmd(undefined) is the empty string (the `gates ?? {}` guard)', undefined, ''],
    ]))
      expectEq(`gateCmd ${label}`, coreCov.gateCmd(gates), want);

    // ── (1a) resolveVerifySpine: the spine precedence (verifyRouting.spineUnlessTestOnly, else
    //         panel.verifySpine, else DEFAULT_SPINE) plus the non-string coercion. The two keys
    //         are planted with DIFFERENT seats so a reordered chain or a dropped type guard fails
    //         here; verify-judges and the doctor both route through this one owner.
    for (const [label, cfg, want] of /** @type {[string, Record<string, unknown>, string][]} */ ([
      ['both keys unset resolves to DEFAULT_SPINE', {}, coreCov.DEFAULT_SPINE],
      [
        'spineUnlessTestOnly wins over a DIFFERENT panel.verifySpine',
        { verifyRouting: { spineUnlessTestOnly: 'seat-a' }, panel: { verifySpine: 'seat-b' } },
        'seat-a',
      ],
      [
        'a non-string spineUnlessTestOnly falls through to panel.verifySpine',
        { verifyRouting: { spineUnlessTestOnly: 42 }, panel: { verifySpine: 'seat-b' } },
        'seat-b',
      ],
      [
        'a non-string panel.verifySpine falls through to DEFAULT_SPINE',
        { panel: { verifySpine: ['not', 'a', 'seat'] } },
        coreCov.DEFAULT_SPINE,
      ],
    ]))
      expectEq(`resolveVerifySpine ${label}`, coreCov.resolveVerifySpine(cfg), want);

    // ── (1b) validateConfig: the centralized field-type table. Every field's
    //         present-but-wrong-type is rejected from the one table and a valid config passes
    //         clean, so a field added without its guard (or a regressed guard) fails here.
    /** @param {Record<string, unknown>} cfg @returns {string[]} */
    const vc = (cfg) => valCov.validateConfig(cfg).fieldProblems;
    expectEq(
      'validateConfig: a valid config yields no field problems',
      vc({ sprint: 's', branch: 'b' }).length,
      0,
    );
    expectEq(
      'validateConfig: an empty config yields no field problems (absence is allowed; per-mode requiredness lives in the doctor)',
      vc({}).length,
      0,
    );
    // One planted bad value per kind, driven off the live CONFIG_FIELDS table so a newly added
    // field of a known kind is auto-covered.
    /** @type {Record<string, unknown>} */
    const badByKind = {
      string: 42,
      command: 42,
      number: 'not a number',
      array: { not: 'an array' },
      object: 'not an object',
    };
    let kindMiss = '';
    for (const field of valCov.CONFIG_FIELDS) {
      const badVal = badByKind[field.kind];
      if (badVal === undefined) continue; // unknown kind: the parity checks below pin the set
      const segs = field.path.split('.');
      /** @type {Record<string, unknown>} */
      const cfg = {};
      let cur = cfg;
      for (let i = 0; i < segs.length - 1; i++) {
        const nested = /** @type {Record<string, unknown>} */ ({});
        cur[segs[i]] = nested;
        cur = nested;
      }
      cur[segs[segs.length - 1]] = badVal;
      if (!vc(cfg).some((p) => p.includes(`config.${field.path}`))) {
        kindMiss = `${field.path} (kind ${field.kind}) not rejected for a planted bad value`;
        break;
      }
    }
    if (kindMiss === '')
      ok('validateConfig: every CONFIG_FIELDS row rejects a present-but-wrong-type value');
    else bad('validateConfig field-table gap', kindMiss);
    // Element-level checks: a non-string element of an of:'string' array/object is named by
    // index/key.
    const elemProbs = vc({
      app: { surfaces: ['/ok', 42] },
      guardrails: ['ok', {}],
      gates: { build: 5 },
    });
    if (
      elemProbs.some((p) => /app\.surfaces\[1\]/.test(p)) &&
      elemProbs.some((p) => /guardrails\[1\]/.test(p)) &&
      elemProbs.some((p) => /gates\.build/.test(p))
    )
      ok('validateConfig: non-string array elements and object values are named by index/key');
    else bad('validateConfig element checks missed one', JSON.stringify(elemProbs));
    expectMatch(
      'validateConfig fails a non-array app.surfaces',
      vc({ app: { surfaces: { '/': 1 } } }).join('\n'),
      /app\.surfaces must be an array/,
    );
    expectMatch(
      'validateConfig fails a string app.viewports',
      vc({ app: { viewports: 'desktop' } }).join('\n'),
      /app\.viewports must be an array/,
    );
    expectMatch(
      'validateConfig fails a non-string sourceDir',
      vc({ sourceDir: 5 }).join('\n'),
      /sourceDir must be a string/,
    );
    const unsafePaths = vc({
      sourceDir: '../outside',
      paths: { board: '/tmp/board.json' },
      app: { viewports: [null, { width: Infinity }, { label: 42 }] },
    });
    if (
      unsafePaths.some((m) => m.includes('sourceDir must be a non-empty repo-relative path')) &&
      unsafePaths.some((m) => m.includes('paths.board must be a non-empty repo-relative path')) &&
      unsafePaths.some((m) => m.includes('viewports[0] must be an object')) &&
      unsafePaths.some((m) => m.includes('viewports[1].width')) &&
      unsafePaths.some((m) => m.includes('viewports[2].label'))
    )
      ok('validateConfig rejects escaping paths and malformed viewport entries');
    else bad('validateConfig semantic path/viewport checks', JSON.stringify(unsafePaths));

    // ── (1c) live-state containment: every mutating paths.* key (LIVE_STATE_PATH_KEYS) must
    //        resolve INSIDE paths.stateDir, or the loop wedges (a board outside the one
    //        gitignored dir dirties BASELINE and reads as residue at every CHECKPOINT). The rule
    //        has one spelling (stateDirContainmentProblem) shared by this walk and pathOf.
    expectMatch(
      'validateConfig refuses a paths.board outside stateDir (split live state wedges the loop)',
      vc({ paths: { ...STD_PATHS, board: 'elsewhere/board.json' } }).join('\n'),
      /paths\.board[\s\S]*must resolve inside config\.paths\.stateDir/,
    );
    expectMatch(
      'the manager-written resume doc is live state too: a resume outside stateDir is refused',
      vc({ paths: { ...STD_PATHS, resume: 'RESUME.md' } }).join('\n'),
      /paths\.resume[\s\S]*must resolve inside config\.paths\.stateDir/,
    );
    expectMatch(
      'strict containment: a wavesDir ALIASING stateDir itself is refused (a dir is not inside itself)',
      vc({ paths: { ...STD_PATHS, wavesDir: 'notes/sprint' } }).join('\n'),
      /paths\.wavesDir[\s\S]*must resolve inside config\.paths\.stateDir/,
    );
    // Negative controls: the shipped nested layout passes clean; equivalent spellings never
    // defeat the lexical compare; the tracked orchestrator manual is deliberately NOT live state.
    expectEq(
      'the fully nested standard layout carries no containment problem',
      vc({
        paths: { ...STD_PATHS, resume: 'notes/sprint/RESUME.md', wavesDir: 'notes/sprint/waves' },
      }).length,
      0,
    );
    expectEq(
      "an equivalent spelling ('./notes//sprint/board.json') is contained, not refused",
      vc({ paths: { ...STD_PATHS, board: './notes//sprint/board.json' } }).length,
      0,
    );
    expectEq(
      'paths.orchestrator legally lives outside stateDir (the tracked engine manual, read-only)',
      vc({ paths: { ...STD_PATHS, orchestrator: 'cc-autopilot/orchestrator.md' } }).length,
      0,
    );
    // A malformed stateDir is named ONCE, under its own key: the containment rule stays silent
    // there so the doctor never reports one defect twice under two wordings.
    const brokenStateDirProbs = vc({ paths: { ...STD_PATHS, stateDir: '/abs/state' } });
    if (
      brokenStateDirProbs.length === 1 &&
      /paths\.stateDir must be a non-empty repo-relative path/.test(brokenStateDirProbs.join('\n'))
    )
      ok('a broken stateDir yields exactly its own problem, with no containment echoes');
    else bad('broken-stateDir double-report guard', JSON.stringify(brokenStateDirProbs));

    // pathOf is the resolution-time enforcer of the same rule: an engine script whose env load
    // resolves a split board must refuse with the pointed dialect line (runEntry folds it clean),
    // never run a wave BASELINE would wedge on. Spawned, because pathOf exits through loadEnv in
    // a process whose config is memoized at first touch.
    const splitC = scaffold('cov-split-live-state', {
      config: { ...CODE_CONFIG, paths: { ...STD_PATHS, board: 'board.json' } },
      pkg: CODE_PKG,
      src: CLI_SRC,
    });
    const splitRun = runFail(
      'archive-done refuses to resolve a paths.board outside stateDir',
      'node',
      [splitC.S('archive-done.mjs')],
      splitC.dir,
    );
    expectMatch(
      'the runtime refusal is the pointed containment diagnostic, not a raw stack',
      splitRun.out,
      /✗ cc-autopilot: config\.paths\.board[\s\S]*must resolve inside config\.paths\.stateDir/,
    );

    // ── (2) assertCardsArray: a missing `cards` array throws the pointed dialect diagnostic
    //        naming the path; a well-formed object is returned unchanged for chaining.
    expectThrows(
      'assertCardsArray({}, "/p") throws the "has no `cards` array" diagnostic naming the path',
      () => boardCov.assertCardsArray({}, '/p'),
      /cc-autopilot: \/p has no `cards` array/,
    );
    const acObj = { cards: [] };
    expectEq(
      'assertCardsArray({cards:[]}) returns the SAME object unchanged',
      boardCov.assertCardsArray(acObj, '/p') === acObj,
      true,
    );

    // ── (3) rewriteFence: throws on a missing marker, an inverted pair, and a duplicate OPEN or
    //        CLOSE; a single valid pair is spliced with the surrounding bytes preserved.
    const OPEN = '/* CC-OPEN */';
    const CLOSE = '/* CC-CLOSE */';
    const fenceP = statePath(covC.dir, 'fence.txt');
    for (const [label, contents, wantRe] of /** @type {[string, string, RegExp][]} */ ([
      [
        'a file with neither marker',
        'header\nno markers here\nfooter\n',
        /fence markers not found \(or inverted\).*fence\.txt/,
      ],
      [
        'an inverted pair (CLOSE before OPEN)',
        `pre\n${CLOSE}\nmid\n${OPEN}\npost\n`,
        /fence markers not found \(or inverted\)/,
      ],
      [
        'a duplicate OPEN marker',
        `pre\n${OPEN}\nold\n${OPEN}\nmore\n${CLOSE}\npost\n`,
        /duplicate OPEN fence marker.*fence\.txt/,
      ],
      [
        'a duplicate CLOSE marker',
        `pre\n${OPEN}\nold\n${CLOSE}\nmid\n${CLOSE}\npost\n`,
        /duplicate CLOSE fence marker.*fence\.txt/,
      ],
    ])) {
      writeFileSync(fenceP, contents);
      expectThrows(
        `rewriteFence refuses ${label}`,
        () => fsCov.rewriteFence(fenceP, OPEN, CLOSE, 'BODY', 'fence.txt'),
        wantRe,
      );
    }
    const before = 'head line\n';
    const after = '\ntail line\n';
    writeFileSync(fenceP, `${before}${OPEN}\nstale body\n${CLOSE}${after}`);
    fsCov.rewriteFence(fenceP, OPEN, CLOSE, 'fresh body', 'fence.txt');
    expectEq(
      'rewriteFence splices a single valid region and preserves the surrounding bytes',
      readFileSync(fenceP, 'utf8'),
      `${before}${OPEN}\nfresh body\n${CLOSE}${after}`,
    );

    // ── (3a) rewriteFence marker safety, BOTH directions of its outputPath === path condition.
    //        IN PLACE, a blockBody carrying its own marker line is refused: once spliced, the
    //        extra marker would make the NEXT regeneration's duplicate-marker check misdiagnose
    //        "a prior write was interrupted" and brick regen until hand-repair. Template ->
    //        DISTINCT output, the SAME body must be accepted and land verbatim: the output is
    //        never re-read by a later splice, so a quoted marker in a baked value is inert there.
    //        Pinning the allow direction keeps a future simplification from dropping the
    //        `outputPath === path` half and over-tightening the refusal onto the generators'
    //        template path (both engine generators write template -> distinct operational copy).
    const validFence = `${before}${OPEN}\nstale body\n${CLOSE}${after}`;
    for (const [markerName, marker] of /** @type {[string, string][]} */ ([
      ['OPEN', OPEN],
      ['CLOSE', CLOSE],
    ])) {
      writeFileSync(fenceP, validFence);
      expectThrows(
        `rewriteFence refuses an IN-PLACE rewrite whose body carries the ${markerName} marker`,
        () =>
          fsCov.rewriteFence(fenceP, OPEN, CLOSE, `a value quoting ${marker} inline`, 'fence.txt'),
        /refusing to rewrite fence\.txt in place.*contains a fence marker/,
      );
    }
    expectEq(
      'the refused in-place rewrite left the file byte-identical (thrown before any write)',
      readFileSync(fenceP, 'utf8'),
      validFence,
    );
    const fenceOutP = statePath(covC.dir, 'fence-out.txt');
    const markerBody = `a baked value quoting ${OPEN} and ${CLOSE} verbatim`;
    fsCov.rewriteFence(fenceP, OPEN, CLOSE, markerBody, 'fence.txt', fenceOutP);
    expectEq(
      'template -> distinct output accepts a marker-carrying body and writes the markers verbatim',
      readFileSync(fenceOutP, 'utf8'),
      `${before}${OPEN}\n${markerBody}\n${CLOSE}${after}`,
    );
    expectEq(
      'the distinct-output form leaves the template file byte-identical',
      readFileSync(fenceP, 'utf8'),
      validFence,
    );

    // ── (3b) rewriteFence identity guard: "in place" keys on the FILE, not the spelling. A
    //        relative outputPath naming the same file as the absolute template path is still an
    //        in-place rewrite; a raw-string compare lets it through and plants the marker that
    //        bricks the NEXT regeneration ("duplicate OPEN fence marker"). (On a runner whose
    //        temp root sits on another drive, relative() degenerates to the absolute spelling,
    //        where the refusal must fire all the more.) (3a) above is the negative control: a
    //        genuinely DISTINCT output still accepts a marker-carrying body.
    writeFileSync(fenceP, validFence);
    expectThrows(
      'rewriteFence refuses two spellings (relative vs absolute) of the same file',
      () =>
        fsCov.rewriteFence(
          fenceP,
          OPEN,
          CLOSE,
          `a value quoting ${OPEN} inline`,
          'fence.txt',
          relative(process.cwd(), fenceP),
        ),
      /refusing to rewrite fence\.txt in place.*contains a fence marker/,
    );
    expectEq(
      'the refused two-spelling rewrite left the file byte-identical',
      readFileSync(fenceP, 'utf8'),
      validFence,
    );

    // ── (3c) writeBytesAtomic file identity: the write lands on the target's PHYSICAL file. A
    //        symlinked target (a consumer whose .gitignore links into a dotfiles repo) must
    //        survive as a link, with the new bytes and the prior mode in its referent; a
    //        rename-over stage would replace the link with a regular file and strand the bytes.
    //        POSIX-only: symlink creation needs privilege on win32.
    if (process.platform !== 'win32') {
      const wbaReferent = statePath(covC.dir, 'wba-referent.txt');
      const wbaLink = statePath(covC.dir, 'wba-link.txt');
      writeFileSync(wbaReferent, 'old bytes\n');
      chmodSync(wbaReferent, 0o600);
      symlinkSync(wbaReferent, wbaLink);
      fsCov.writeBytesAtomic(wbaLink, 'new bytes\n');
      expectEq(
        'writeBytesAtomic through a symlink leaves the link a link',
        lstatSync(wbaLink).isSymbolicLink(),
        true,
      );
      expectEq(
        'the link referent carries the new bytes',
        readFileSync(wbaReferent, 'utf8'),
        'new bytes\n',
      );
      expectEq(
        'the referent keeps its prior file mode (0600) through the staged rename',
        (statSync(wbaReferent).mode & 0o777).toString(8),
        '600',
      );
    }
    // Negative control + staging hygiene, every platform: a plain-file overwrite still lands,
    // and the pid-suffixed staging tmp never survives a completed write.
    const wbaPlain = statePath(covC.dir, 'wba-plain.txt');
    fsCov.writeBytesAtomic(wbaPlain, 'first\n');
    fsCov.writeBytesAtomic(wbaPlain, 'second\n');
    expectEq(
      'writeBytesAtomic overwrites a plain file in place',
      readFileSync(wbaPlain, 'utf8'),
      'second\n',
    );
    expectEq(
      'no staging tmp survives a completed write',
      readdirSync(statePath(covC.dir))
        .filter((name) => name.startsWith('wba-plain.') && name !== 'wba-plain.txt')
        .join(', '),
      '',
    );
    // Stale-staging reclaim: a tmp stranded by a DEAD prior writer (SIGKILL or power loss
    // inside the stage window, where the failed-stage rmSync never ran) is swept by the NEXT
    // write to the same target, while a LIVE writer's tmp survives the sweep so a concurrent
    // in-flight stage is never clobbered. The live pid is this suite's own parent (alive for
    // the whole run); the dead pid is a just-reaped child, re-spawned on the astronomically
    // rare recycle where the reaped pid probes alive again.
    let deadPid = 0;
    for (let i = 0; i < 5 && !deadPid; i += 1) {
      const reaped = spawnSync('node', ['-e', '']).pid;
      if (reaped && !errsCov.isPidAlive(reaped)) deadPid = reaped;
    }
    const staleTmp = statePath(covC.dir, `wba-plain.txt.${deadPid}.tmp`);
    const liveTmp = statePath(covC.dir, `wba-plain.txt.${process.ppid}.tmp`);
    writeFileSync(staleTmp, 'stranded stage\n');
    writeFileSync(liveTmp, 'live stage\n');
    fsCov.writeBytesAtomic(wbaPlain, 'third\n');
    expectEq(
      "a dead writer's stranded staging tmp is reclaimed by the next write",
      existsSync(staleTmp),
      false,
    );
    expectEq(
      "a live writer's staging tmp survives the sweep untouched",
      readFileSync(liveTmp, 'utf8'),
      'live stage\n',
    );
    rmSync(liveTmp, { force: true });

    // ── (4) resolveMode: auto detects from the consumer package.json (CODE_PKG is a CLI shape);
    //        an authored app.url short-circuits to visual; an unknown declared mode throws the
    //        typed MODE_UNRESOLVED error.
    expectEq(
      'resolveMode({mode:"auto"}, <CLI consumer>) detects "code" from the CLI package.json',
      cfgCov.resolveMode({ mode: 'auto' }, covRepo),
      'code',
    );
    expectEq(
      'resolveMode({app:{url}}) short-circuits to "visual"',
      cfgCov.resolveMode({ app: { url: 'x' } }, covRepo),
      'visual',
    );
    const rm = capture(() => cfgCov.resolveMode({ mode: 'bogus' }, covRepo));
    if (rm.threw && rm.code === 'MODE_UNRESOLVED' && /cc-autopilot:.*is invalid/.test(rm.msg))
      ok('resolveMode({mode:"bogus"}) throws a typed MODE_UNRESOLVED error in the dialect');
    else bad('resolveMode bogus-mode throw', `threw=${rm.threw} code=${rm.code} msg=${rm.msg}`);
  });

  // ================================ BLOCK: config-root ================================
  await block('config-root', () => {
    // Repo-root precedence (config.mjs findRepoRoot), the ranking each test pins:
    //   R1  engine inside a git toplevel not rooted at $HOME: nearest config walking up from the
    //       engine wins, silently ....... T5 (vendored), T9 (self-hosting engine checkout), T10
    //       (monorepo ordering), T11 (local node_modules dependency), T13 (git-cloned vendored
    //       copy: the engine's own .git is looked through)
    //   R1a R1 miss, engine NOT under node_modules: pointed error naming the consumer checkout,
    //       cwd never adopted ......................... T6, T14 (the clone-vendored shape of T6)
    //   R1b R1 miss, engine under node_modules (a package manager placed it; Homebrew's prefix
    //       is a git checkout): degrade to the cwd witness, loudly ........................ T12
    //   R2  floating engine (no toplevel): the invocation cwd wins, silently ...... T1, T2, T3,
    //       and it beats the engine-dir walk when both could answer ..................... T8b
    //   R3  floating + cwd miss: the engine-dir walk rescues, loudly, fenced at
    //       node_modules ................................................... T7 (fence), T8 (note)
    //   R4  total miss: pointed error, naming an ignored $HOME config ...................... T4
    // A config AT $HOME never resolves (T1, T4), a .git AT $HOME never anchors (T3), and both
    // home fences hold when $HOME is spelled through a symlink (T15).
    //
    // Fixtures live under a realpath'd base: the spawned probes resolve their own location via
    // import.meta.url, which node symlink-resolves, so an un-realpath'd macOS tmpdir (/var is a
    // symlink to /private/var) would make the T6 error-message path assertion compare two
    // spellings of one directory. Every RESOLUTION assertion still compares sprint markers, never
    // absolute paths (win32 canonicalization would make path equality flaky in spawned children).
    const base = join(realpathSync(localRoot), 'cfg-root');
    // The npx cache shape: <home>/.npm/_npx/<hash>/node_modules/cc-autopilot/scripts.
    const CACHE_REL = join('.npm', '_npx', 'abc123', 'node_modules', 'cc-autopilot', 'scripts');
    // Copy the engine's scripts/ (the assert-diff block's precedent) and drop a probe beside
    // config.mjs that prints the resolved root's sprint marker; returns the probe path.
    /** @param {string} scriptsDir @returns {string} */
    const mkEngineCopy = (scriptsDir) => {
      cpSync(join(ENGINE, 'scripts'), scriptsDir, { recursive: true });
      const probe = join(scriptsDir, 'probe.mjs');
      writeFileSync(
        probe,
        "import { loadConfigEnv } from './config.mjs';\n" +
          'const { REPO, CONFIG } = loadConfigEnv();\n' +
          'console.log(JSON.stringify({ repo: REPO, sprint: CONFIG.sprint }));\n',
      );
      return probe;
    };
    // A marker config IS the consumer: loadConfigEnv never resolves paths.*, so no paths block
    // (or board/engine copy) is needed for the resolver itself to answer.
    /** @param {string} dir @param {string} marker @returns {string} */
    const mkConsumer = (dir, marker) => {
      mkdirSync(dir, { recursive: true });
      writeJson(join(dir, 'cc-autopilot.config.json'), { sprint: marker, branch: marker });
      return dir;
    };
    // os.homedir() reads HOME on POSIX and USERPROFILE on win32; setting BOTH makes every row
    // hermetic across the whole CI matrix, so this block needs no process.platform guard
    // anywhere (no signals, no shell:true, no exotic filenames; the fake .git anchors below are
    // plain empty directories, all the resolver's existsSync ever reads; T15's one symlink is
    // created as a 'junction', the directory-link kind win32 allows without elevation).
    /** @param {string} fakeHome @returns {NodeJS.ProcessEnv} */
    const envHome = (fakeHome) => ({ HOME: fakeHome, USERPROFILE: fakeHome });
    /** @param {string} out @returns {string} */
    const sprintOf = (out) => JSON.parse(out.trim()).sprint;

    // ── T1 (bug shape 1): the npx/registry layout floats outside any checkout, so the invocation
    // cwd is the one witness of the consumer; a stray config AT the fake $HOME must lose to it.
    const w1 = mkConsumer(join(base, 'w1'), 'stray-home');
    const probe1 = mkEngineCopy(join(w1, CACHE_REL));
    const app1 = mkConsumer(join(w1, 'projects', 'app'), 'app1');
    const t1 = run(
      'config-root T1: npx-cache probe runs from the consumer',
      'node',
      [probe1],
      app1,
      envHome(w1),
    );
    expectEq(
      'config-root T1: a stray config AT $HOME loses to the invocation cwd',
      sprintOf(t1),
      'app1',
    );

    // ── T2: same, for a stray config in the cache ANCESTRY (no config at the fake $HOME root).
    const w2 = join(base, 'w2');
    mkConsumer(join(w2, '.npm'), 'stray-cache');
    const probe2 = mkEngineCopy(join(w2, CACHE_REL));
    const app2 = mkConsumer(join(w2, 'projects', 'app'), 'app2');
    const t2 = run(
      'config-root T2: npx-cache probe runs from the consumer',
      'node',
      [probe2],
      app2,
      envHome(w2),
    );
    expectEq(
      'config-root T2: a stray config in the cache ancestry loses to the invocation cwd',
      sprintOf(t2),
      'app2',
    );

    // ── T3: a dotfiles home keeps its .git AT $HOME; that must never anchor the cache engine
    // (the home fence runs BEFORE the .git probe), so the cwd consumer still wins. The resolved
    // root alone cannot pin the ordering: with the fence AFTER the probe, $HOME anchors, the
    // anchored walk misses (home skip), and R1b degrades to the SAME cwd answer, only with the
    // fallback note on stderr. The silence check is therefore the load-bearing half: it tells
    // "never anchors" apart from "anchors then degrades", and pins that a first-class floating
    // R2 hit stays byte-silent.
    const w3 = mkConsumer(join(base, 'w3'), 'stray-dot');
    mkdirSync(join(w3, '.git'), { recursive: true });
    const probe3 = mkEngineCopy(join(w3, CACHE_REL));
    const app3 = mkConsumer(join(w3, 'proj', 'app'), 'app3');
    const t3 = spawnCapture([probe3], app3, envHome(w3));
    expectEq(
      'config-root T3: a .git AT $HOME never anchors; the cwd consumer wins',
      t3.status === 0 ? sprintOf(t3.stdout) : `status ${t3.status}: ${t3.stderr}`,
      'app3',
    );
    expectEq(
      'config-root T3: the floating cwd hit is silent (never anchored, so nothing degraded)',
      /repo root/.test(t3.stderr),
      false,
    );

    // ── T4: a consumer rooted AT $HOME is refused loudly, and the refusal names the ignored
    // home config so the owner learns why the file they can see is not being read.
    const t4 = runFail(
      'config-root T4: a consumer rooted AT $HOME is refused',
      'node',
      [probe1],
      w1,
      envHome(w1),
    );
    expectMatch(
      'config-root T4: the refusal is the total-miss error',
      t4.out,
      /no cc-autopilot\.config\.json found/,
    );
    expectMatch(
      'config-root T4: the refusal names the ignored $HOME config',
      t4.out,
      /never a repo root/,
    );

    // ── T5: the anchored vendored layout (a git-initted consumer carrying its engine copy)
    // resolves its OWN consumer from ANY invocation cwd, silently. The negative stderr check is
    // the permanent pin on the quiet rule: an anchored hit must never print a fallback note.
    const consumerV = mkConsumer(join(base, 'consumer-v'), 'vendored');
    const probeV = mkEngineCopy(join(consumerV, 'cc-autopilot', 'scripts'));
    gitInitCommit(consumerV);
    const otherC = mkConsumer(join(base, 'other'), 'other');
    const wEmpty = join(base, 'home-empty');
    mkdirSync(wEmpty, { recursive: true });
    const t5 = spawnCapture([probeV], otherC, envHome(wEmpty));
    expectEq(
      'config-root T5: an anchored vendored engine resolves its OWN consumer from a foreign cwd',
      t5.status === 0 ? sprintOf(t5.stdout) : `status ${t5.status}: ${t5.stderr}`,
      'vendored',
    );
    expectEq(
      'config-root T5: the anchored resolution is silent (no fallback note on stderr)',
      /repo root/.test(t5.stderr),
      false,
    );

    // ── T6 (bug shape 2): an anchored engine whose consumer FORGOT its config is the pointed
    // error, never a silent adoption of whatever configured directory the user stands in.
    const consumerB = join(base, 'consumer-b');
    const probeB = mkEngineCopy(join(consumerB, 'cc-autopilot', 'scripts'));
    gitInitCommit(consumerB);
    const t6 = runFail(
      'config-root T6: an anchored engine with no consumer config fails',
      'node',
      [probeB],
      otherC,
      envHome(wEmpty),
    );
    expectMatch(
      'config-root T6: the failure is the anchored-miss error',
      t6.out,
      /inside the git checkout/,
    );
    expectMatch(
      'config-root T6: the error points at the example config',
      t6.out,
      /cc-autopilot\.config\.example\.json/,
    );
    expectEq(
      'config-root T6: the error names the consumer checkout, not the cwd consumer',
      t6.out.includes(consumerB),
      true,
    );

    // ── T7: the floating engine-dir fallback is fenced at node_modules, so a stray config
    // planted in the cache ancestry (above node_modules) is unreachable even when the cwd walk
    // misses too: total-miss error, never a cache adoption.
    const w7 = join(base, 'w7');
    mkConsumer(join(w7, '.npm', '_npx', 'abc123'), 'stray-npx');
    const probe7 = mkEngineCopy(join(w7, CACHE_REL));
    const scratch7 = join(w7, 'scratch');
    mkdirSync(scratch7, { recursive: true });
    const t7 = runFail(
      'config-root T7: node_modules fences the floating engine-dir fallback',
      'node',
      [probe7],
      scratch7,
      envHome(w7),
    );
    expectMatch(
      'config-root T7: the cache-ancestry stray is unreachable (total-miss error)',
      t7.out,
      /no cc-autopilot\.config\.json found/,
    );

    // ── T8: a floating UN-gitted vendored copy invoked from an unconfigured cwd still rescues
    // via the engine-dir walk, and says so on stderr (owner element 3: the fallback that changed
    // the answer must be visible).
    const consumerU = mkConsumer(join(base, 'consumer-u'), 'floating');
    const probeU = mkEngineCopy(join(consumerU, 'cc-autopilot', 'scripts'));
    const scratch8 = join(base, 'scratch-u');
    mkdirSync(scratch8, { recursive: true });
    const t8 = spawnCapture([probeU], scratch8, envHome(wEmpty));
    expectEq(
      'config-root T8: a floating un-gitted vendored copy still resolves via the engine dir',
      t8.status === 0 ? sprintOf(t8.stdout) : `status ${t8.status}: ${t8.stderr}`,
      'floating',
    );
    expectMatch(
      'config-root T8: the engine-dir rescue prints the stderr note',
      t8.stderr,
      /repo root .*resolved from the engine directory/,
    );

    // ── T8b: the one layout where R2 and R3 could BOTH answer: the same floating un-gitted
    // vendored copy (its config sits above the engine dir), invoked from a DIFFERENT configured
    // directory. The invocation cwd is the witness of which consumer the user meant (owner rule:
    // cwd-primary when the engine floats), so the cwd consumer wins and the engine-dir walk
    // stays a rescue for a MISSED cwd only (T8). This is a deliberate change from the pre-rank
    // resolver, which let the vendored copy's config beat the cwd; the silence check pins that a
    // first-class R2 hit never prints the fallback note.
    const t8b = spawnCapture([probeU], otherC, envHome(wEmpty));
    expectEq(
      'config-root T8b: a configured cwd beats a floating vendored copy holding its own config',
      t8b.status === 0 ? sprintOf(t8b.stdout) : `status ${t8b.status}: ${t8b.stderr}`,
      'other',
    );
    expectEq(
      'config-root T8b: the cwd win is silent (the engine-dir walk never decided)',
      /repo root/.test(t8b.stderr),
      false,
    );

    // ── T9: the SELF-HOSTING engine checkout (the engine repo's own dev tree: a .git AND an
    // untracked live config at the engine package root, this very repo's shape) IS its own
    // consumer, so it anchors and resolves its OWN config even from a foreign configured cwd.
    // Hermetic on purpose: the real ENGINE checkout's live config is gitignored, so a fresh CI
    // checkout has none and any read of it (or spawn depending on it) goes red only off the dev
    // machine; the fixture builds the shape instead. The config-beside-.git here is also the pin
    // on the look-through conditional: an engine root WITHOUT a config is transparent (T13), one
    // WITH a config must anchor, or a foreign configured cwd would steal the dev checkout.
    const selfHost = mkConsumer(join(base, 'self-host'), 'self-hosted');
    const probeS = mkEngineCopy(join(selfHost, 'scripts'));
    mkdirSync(join(selfHost, '.git'), { recursive: true });
    const t9 = spawnCapture([probeS], otherC, envHome(wEmpty));
    expectEq(
      'config-root T9: a self-hosting engine checkout resolves its own config, never the cwd consumer',
      t9.status === 0 ? sprintOf(t9.stdout) : `status ${t9.status}: ${t9.stderr}`,
      'self-hosted',
    );

    // ── T10: monorepo ordering. Configs at packages/a AND packages/b inside one checkout; the
    // engine vendored under packages/a must resolve packages/a even when invoked from packages/b
    // (the anchored walk starts at the ENGINE, not the cwd).
    const mono = join(base, 'mono');
    const monoA = mkConsumer(join(mono, 'packages', 'a'), 'mono-a');
    const monoB = mkConsumer(join(mono, 'packages', 'b'), 'mono-b');
    const probeA = mkEngineCopy(join(monoA, 'cc-autopilot', 'scripts'));
    gitInitCommit(mono);
    const t10 = run(
      'config-root T10: monorepo probe runs from the OTHER package',
      'node',
      [probeA],
      monoB,
      envHome(wEmpty),
    );
    expectEq(
      'config-root T10: the nearest config above the engine copy wins over the cwd package',
      sprintOf(t10),
      'mono-a',
    );

    // ── T11: the local-dependency layout (<consumer>/node_modules/cc-autopilot inside the
    // consumer's checkout) stays anchored-primary: the node_modules fence applies ONLY to the
    // floating engine-dir fallback, never to the anchored walk, or this layout would break.
    const consumerD = mkConsumer(join(base, 'consumer-d'), 'localdep');
    const probeD = mkEngineCopy(join(consumerD, 'node_modules', 'cc-autopilot', 'scripts'));
    gitInitCommit(consumerD);
    const t11 = run(
      'config-root T11: local-dependency probe runs from a foreign cwd',
      'node',
      [probeD],
      otherC,
      envHome(wEmpty),
    );
    expectEq(
      'config-root T11: the checkout config wins (no node_modules fence on the anchored walk)',
      sprintOf(t11),
      'localdep',
    );

    // ── T12: the package-manager anchor discount. Homebrew keeps a git checkout at its prefix,
    // so a global install sits at <prefix>/lib/node_modules/cc-autopilot INSIDE a checkout that
    // is not a consumer: the anchored miss must degrade to the cwd witness, loudly, instead of
    // hard-erroring every macOS global install.
    const prefix = join(base, 'prefix');
    mkdirSync(join(prefix, '.git'), { recursive: true });
    const probeP = mkEngineCopy(join(prefix, 'lib', 'node_modules', 'cc-autopilot', 'scripts'));
    const t12 = spawnCapture([probeP], otherC, envHome(wEmpty));
    expectEq(
      'config-root T12: a global install inside a package-manager checkout degrades to the cwd witness',
      t12.status === 0 ? sprintOf(t12.stdout) : `status ${t12.status}: ${t12.stderr}`,
      'other',
    );
    expectMatch(
      'config-root T12: the anchor-discount fallback prints the stderr note',
      t12.stderr,
      /repo root .*invocation directory/,
    );

    // ── T13: the clone-vendored layout: `git clone` / `git submodule add` leaves the ENGINE
    // repo's own .git inside the copy at <consumer>/cc-autopilot. That .git proves nothing about
    // a consumer (the engine repo bans a committed live config, so an engine root without one is
    // never a consumer), and the anchored walk must look straight through it to the consumer's
    // config one level above, from any cwd, silently. The fake clone .git is created AFTER the
    // baseline commit so gitInitCommit's `git add -A` never sees an embedded-repo shape.
    const consumerG = mkConsumer(join(base, 'consumer-g'), 'clone-vendored');
    const probeG = mkEngineCopy(join(consumerG, 'cc-autopilot', 'scripts'));
    gitInitCommit(consumerG);
    mkdirSync(join(consumerG, 'cc-autopilot', '.git'), { recursive: true });
    const t13 = spawnCapture([probeG], otherC, envHome(wEmpty));
    expectEq(
      'config-root T13: a git-cloned vendored engine resolves the consumer above its own .git',
      t13.status === 0 ? sprintOf(t13.stdout) : `status ${t13.status}: ${t13.stderr}`,
      'clone-vendored',
    );
    expectEq(
      'config-root T13: the looked-through anchor resolves silently (no fallback note)',
      /repo root/.test(t13.stderr),
      false,
    );

    // ── T14: bug shape 2 in the clone-vendored layout: the consumer forgot its config. The
    // pointed error must name the CONSUMER checkout (the toplevel above the looked-through
    // clone), never the engine clone itself, or the "copy the example config to <top>"
    // remediation would root state paths inside the vendored engine. The `checkout at <dir>,`
    // spelling (comma included) is what discriminates: the clone dir sits under the consumer, so
    // a bare includes(consumerH) would match the engine path inside a WRONG message too.
    const consumerH = join(base, 'consumer-h');
    const probeH = mkEngineCopy(join(consumerH, 'cc-autopilot', 'scripts'));
    gitInitCommit(consumerH);
    mkdirSync(join(consumerH, 'cc-autopilot', '.git'), { recursive: true });
    const t14 = runFail(
      'config-root T14: a clone-vendored engine with no consumer config fails',
      'node',
      [probeH],
      otherC,
      envHome(wEmpty),
    );
    expectMatch(
      'config-root T14: the failure is the anchored-miss error',
      t14.out,
      /inside the git checkout/,
    );
    expectEq(
      'config-root T14: the error names the consumer checkout, not the engine clone',
      t14.out.includes(`checkout at ${consumerH},`),
      true,
    );

    // ── T15: a symlink-spelled $HOME (Fedora Silverblue's /home -> var/home, NFS automounts, a
    // junction-redirected win32 profile). Every directory the walks visit is realpath-spelled
    // (node symlink-resolves module paths; process.cwd() is getcwd, already canonical), so the
    // resolver must canonicalize home before comparing, or BOTH $HOME fences slide off: the
    // dotfiles .git at the REAL home anchors the cache engine and the anchored walk adopts the
    // stray config there, even from INSIDE a configured consumer. 'junction' keeps the fixture
    // unprivileged on win32 (the type argument is ignored elsewhere); the child gets the
    // symlink SPELLING as its home while every path it walks is the real one.
    const symReal = mkConsumer(join(base, 'sym-real'), 'sym-stray');
    mkdirSync(join(symReal, '.git'), { recursive: true });
    const symHome = join(base, 'sym-home');
    symlinkSync(symReal, symHome, 'junction');
    const probeY = mkEngineCopy(join(symReal, CACHE_REL));
    const appY = mkConsumer(join(symReal, 'proj', 'app'), 'sym-app');
    const t15 = spawnCapture([probeY], appY, envHome(symHome));
    expectEq(
      'config-root T15: a symlink-spelled $HOME still fences; the stray at the real home loses',
      t15.status === 0 ? sprintOf(t15.stdout) : `status ${t15.status}: ${t15.stderr}`,
      'sym-app',
    );
  });

  // ================================ BLOCK: cli ================================
  await block('cli', () => {
    // runEntry (cli.mjs): the top-level error contract of every board-touching entry script. A
    // thrown value folds into the clean `✗ <message>` + exit 1; the wrapper itself must survive a
    // nullish primitive throw (`throw null`), where a bare `.code` read raises a TypeError INSIDE
    // the catch, skips process.exit(1), and prints the raw stack this contract exists to prevent.
    // Spawned fixtures, because runEntry exits the process.
    const cliC = scaffold('cov-cli-run-entry', { config: CODE_CONFIG, pkg: CODE_PKG });
    writeFileSync(
      join(cliC.dir, 'throw-null.mjs'),
      "import { runEntry } from './cc-autopilot/scripts/cli.mjs';\nrunEntry(() => {\n  throw null;\n});\n",
    );
    const nullThrow = runFail(
      'runEntry folds a primitive `throw null` into the clean diagnostic',
      'node',
      ['throw-null.mjs'],
      cliC.dir,
    );
    expectEq(
      'the primitive throw exits exactly 1 (the folded contract exit, not a crash)',
      nullThrow.status,
      1,
    );
    expectMatch('the diagnostic is the pointed ✗ line (String(null))', nullThrow.out, /✗ null/);
    expectEq(
      'no raw TypeError stack escapes the wrapper',
      /TypeError|\n\s+at /.test(nullThrow.out),
      false,
    );
    // Negative control: a coded Error still routes through hintsByCode, so the nullish guard on
    // the `.code` read did not cost the indented follow-up hint line.
    writeFileSync(
      join(cliC.dir, 'throw-coded.mjs'),
      "import { runEntry } from './cc-autopilot/scripts/cli.mjs';\n" +
        'runEntry(\n' +
        '  () => {\n' +
        "    throw Object.assign(new Error('board is busy'), { code: 'MANAGER_LOCK_HELD' });\n" +
        '  },\n' +
        "  { MANAGER_LOCK_HELD: 'wait for the other manager to finish.' },\n" +
        ');\n',
    );
    const codedThrow = runFail(
      'runEntry keeps the coded-error hint path',
      'node',
      ['throw-coded.mjs'],
      cliC.dir,
    );
    expectMatch(
      'the coded throw prints the ✗ line plus the indented hintsByCode line',
      codedThrow.out,
      /✗ board is busy\n {2}wait for the other manager to finish\./,
    );
    expectEq('the coded throw exits exactly 1', codedThrow.status, 1);
  });

  // ================================ BLOCK: detect-mode ================================
  await block('detect-mode', async () => {
    // detect-mode.mjs owns the one set of project-type signal rules config.mjs (live resolver)
    // and init.mjs (scaffold-time suggestion) consult. Side-effect-free, so it is imported from a
    // scaffolded consumer's copied engine and called in-process.
    const dmC = scaffold('cov-detect-mode', {
      config: codeConfig('cov-dm'),
      pkg: { name: 'cov-dm', bin: { 'cov-dm': './cli.js' } },
    });
    const { detectMode, DEV_SERVER_RE } = await importEngine(dmC.dir, 'detect-mode.mjs');

    // (1) Classifier verdicts, one signal per case. Front-end wins on a tie; no signal returns
    // null rather than guessing. Emptiness is uniform (hasEntrypoint): a present-but-empty
    // bin/main/exports exposes nothing and carries NO signal, an empty exports object included.
    for (const [label, pkg, want] of /** @type {[string, unknown, 'visual'|'code'|null][]} */ ([
      ["a scripts.dev invoking a dev server -> 'visual'", { scripts: { dev: 'vite' } }, 'visual'],
      [
        "a front-end framework dependency (react) -> 'visual'",
        { dependencies: { react: '18' } },
        'visual',
      ],
      [
        "a front-end framework in devDependencies ONLY (astro) -> 'visual' (deps + devDeps merge before the membership test)",
        { devDependencies: { astro: '4' } },
        'visual',
      ],
      ["a non-empty `bin` with no dev server -> 'code'", { bin: { x: './x' } }, 'code'],
      ["a non-empty `main` with no dev server -> 'code'", { main: 'index.js' }, 'code'],
      [
        "a non-empty `exports` object with no dev server -> 'code'",
        { exports: { '.': './index.js' } },
        'code',
      ],
      [
        "bin + front-end dependency together -> 'visual' (front-end wins the tie)",
        { bin: { x: './x' }, dependencies: { react: '18' } },
        'visual',
      ],
      ['an empty package.json -> null (no guessing)', {}, null],
      ['a nullish package (no package.json) -> null', null, null],
      ['an empty `bin` object carries NO signal -> null', { bin: {} }, null],
      ['an empty `bin` string carries NO signal -> null', { bin: '' }, null],
      ["an empty `main` string ('') carries NO signal -> null", { main: '' }, null],
      ['`exports: null` carries NO signal -> null', { exports: null }, null],
      [
        'an empty `exports` object ({}) carries NO signal -> null (an empty entry point exposes nothing)',
        { exports: {} },
        null,
      ],
    ]))
      expectEq(`detectMode: ${label}`, detectMode(pkg), want);

    // (2) DEV_SERVER_RE precision: dev/serve commands match; a build or a bare bundler name must
    // not, or a CLI that merely depends on a bundler would be mis-detected as a front-end app.
    for (const [needle, want] of /** @type {[string, boolean][]} */ ([
      ['next dev', true],
      ['next build', false],
      ['webpack serve', true],
      ['webpack', false],
      ['vite', true],
      ['astro dev', true],
      ['astro build', false],
    ]))
      expectEq(`DEV_SERVER_RE.test(${JSON.stringify(needle)})`, DEV_SERVER_RE.test(needle), want);
  });

  // ================================ BLOCK: triage ================================
  await block('triage', async () => {
    // triage.mjs turns a convening's raw findings/proposals into deduped, file-scoped board
    // cards. Pins the dedup rule (same surface + title-token overlap >= 0.6 AND a shared file;
    // title+surface alone when either side has no file scope), the filed-card shape, the
    // panel-fingerprint staleness gate, and the kind/severity clamp boundary. A visual consumer
    // maps surface "/" to the example config's idPrefixBySurface prefix and resolves
    // DEFAULT_VERIFY "visual".
    const covTriageC = scaffold('cov-triage', { config: exampleConfig() });
    const COV_BOARD_P = boardOf(covTriageC);
    const COV_INPUT_P = statePath(covTriageC.dir, 'triage-input.json');
    // The staleness receipt every valid convening below must carry, recomputed exactly as this
    // consumer's own triage.mjs recomputes it: the VENDORED config-core + engine copies, so the
    // engineVersion witness is the consumer's (the scaffold ships no package.json or VERSION
    // marker under cc-autopilot/), never this checkout's package.json.
    const covCore = await importEngine(covTriageC.dir, 'config-core.mjs');
    const covEngine = await importEngine(covTriageC.dir, 'engine.mjs');
    const covFingerprint = covCore.panelFingerprint(
      readJson(join(covTriageC.dir, 'cc-autopilot.config.json')),
      covEngine.engineVersion(),
    );
    /** @param {unknown[]} cards @param {unknown} input @param {Record<string, unknown>} [extra] */
    const seed = (cards, input, extra) => {
      writeBoard(covTriageC.dir, cards, extra);
      // Thread the valid receipt into every object input that does not bring its own: the
      // fingerprint gate runs before everything else this block pins, so each fixture must pass
      // it to reach its subject. The negative controls (a non-object input, the fingerprint
      // cases in section 8) write their input shape verbatim.
      writeJson(
        COV_INPUT_P,
        typeof input === 'object' && input !== null && !Array.isArray(input)
          ? { fingerprint: covFingerprint, ...input }
          : input,
      );
    };
    /** @param {string} label @param {unknown[]} cards @param {unknown} input */
    const triage = (label, cards, input) => {
      seed(cards, input);
      const out = run(label, 'node', [covTriageC.S('triage.mjs')], covTriageC.dir);
      return { out, board: readJson(COV_BOARD_P) };
    };

    seed([], []);
    const nonObjectInput = runFail(
      'triage rejects a non-object convening input',
      'node',
      [covTriageC.S('triage.mjs')],
      covTriageC.dir,
    );
    if (nonObjectInput.status !== 0 && nonObjectInput.out.includes('must be a JSON object'))
      ok('triage rejects a non-object convening input before reading its fields');
    else bad('triage non-object input', `status=${nonObjectInput.status}\n${nonObjectInput.out}`);

    // (1) DEDUP SKIP vs the board: same surface, title overlap >= 0.6, the SAME file: skipped and
    // reported (cursor.skipped dupOf), never filed twice.
    const dupSkip = triage(
      'triage runs the board-collision fixture',
      [
        {
          id: 'ROOT-1',
          kind: 'bug',
          severity: 'med',
          surface: '/',
          title: 'Primary action has no visible focus state',
          detail: 'd',
          files: ['src/App.tsx'],
          status: 'todo',
          source: 'audit',
          verify: 'visual',
          blockedBy: [],
        },
      ],
      {
        wave: 1,
        findings: [
          {
            title: 'Primary action button has no visible focus state',
            severity: 'med',
            surface: '/',
            files: ['src/App.tsx'],
            verify: 'visual',
            seat: 'interface-craftsperson',
          },
        ],
        proposals: [],
      },
    );
    if (
      dupSkip.board.cards.length === 1 &&
      dupSkip.board.cursor.skipped.length === 1 &&
      dupSkip.board.cursor.skipped[0]?.dupOf === 'ROOT-1' &&
      /⚠ skipped 1/.test(dupSkip.out)
    )
      ok(
        'triage SKIPS a board-colliding finding: board.cards unchanged, cursor.skipped[0].dupOf names the existing id, stdout "⚠ skipped 1"',
      );
    else
      bad(
        'triage board-collision skip',
        `cards=${dupSkip.board.cards.length}, skipped=${JSON.stringify(dupSkip.board.cursor.skipped)}\n${dupSkip.out}`,
      );
    // The skip record renders through ONE venue-parameterized owner (skipLine, the blockReason
    // pattern): the cursor note and the board-log entry carry the IDENTICAL terse line (the two
    // hand-built joins had drifted on the spacing around ≈, so a grep of board.log for the
    // note's text missed the entry), and only the console adds the dup-status annotation.
    const dupLine = '"Primary action button has no visible focus state" ≈ ROOT-1';
    expectEq(
      'the cursor note and the board-log entry render the SAME skip line (one venue owner)',
      String(dupSkip.board.cursor.note).includes(dupLine) &&
        String(dupSkip.board.log.at(-1)?.msg ?? '').includes(dupLine),
      true,
    );
    expectMatch(
      'the console skip line adds the dup-status annotation',
      dupSkip.out,
      /≈ ROOT-1 \(already queued\)/,
    );

    // (1a) NON-LATIN DEDUP: title tokens come from Intl.Segmenter, not an ASCII strip. Under the
    // old [^a-z0-9 ] pass every non-Latin title tokenized to the EMPTY set, tokenOverlap's
    // empty-set guard returned 0 forever, and title dedup was permanently dead for those cards:
    // every audit re-filed already-fixed findings as new work against the done stubs archive-done
    // keeps for exactly this dedup. Cyrillic covers the space-separated scripts; Japanese covers
    // the unspaced CJK path the segmenter's dictionary handles.
    for (const [script, stubTitle, dupTitle] of [
      ['Cyrillic', 'Кнопка входа не работает', 'Кнопка входа не работает корректно'],
      ['Japanese', 'ログインボタンが機能しない', 'ログインボタンが機能しない問題'],
    ]) {
      const nonLatin = triage(
        `triage runs the ${script}-title collision fixture`,
        [
          {
            id: 'NL-1',
            kind: 'bug',
            severity: 'med',
            surface: '/',
            title: stubTitle,
            detail: 'd',
            files: ['src/App.tsx'],
            status: 'done',
            source: 'audit',
            verify: 'visual',
            blockedBy: [],
          },
        ],
        {
          wave: 1,
          findings: [
            {
              title: dupTitle,
              severity: 'med',
              surface: '/',
              files: ['src/App.tsx'],
              verify: 'visual',
              seat: 'interface-craftsperson',
            },
          ],
          proposals: [],
        },
      );
      if (nonLatin.board.cards.length === 1 && nonLatin.board.cursor.skipped[0]?.dupOf === 'NL-1')
        ok(`a ${script} title dedups against its done stub (segmenter tokens, not an ASCII strip)`);
      else
        bad(
          `triage ${script} dedup`,
          JSON.stringify({
            cards: nonLatin.board.cards.length,
            skipped: nonLatin.board.cursor.skipped,
          }),
        );
    }

    // (1b) WAVE MONOTONICITY: an explicit input wave BELOW the board's newest is a manager typo
    // that would silently rewind the counter (archive-done's log aging and the spot-audit cadence
    // both measure distance from it), so triage refuses it with a line naming both waves. Equal
    // re-runs and omission (mint newest + 1) stay legal. The witness is board-io newestWave (the
    // log-floored counter, unit-pinned in selftest-flow beside claimComponent's sibling guard).
    seed(
      [],
      {
        wave: 3,
        findings: [
          {
            title: 'Rewound wave probe',
            severity: 'low',
            surface: '/',
            files: ['src/App.tsx'],
            verify: 'visual',
            seat: 'interface-craftsperson',
          },
        ],
        proposals: [],
      },
      { cursor: { wave: 7 } },
    );
    const rewind = runFail(
      'triage refuses an explicit wave below the cursor',
      'node',
      [covTriageC.S('triage.mjs')],
      covTriageC.dir,
    );
    if (
      rewind.out.includes(`"wave" is 3, below the board's newest wave 7`) &&
      rewind.out.includes('never rewinds')
    )
      ok('triage refuses an explicit input wave below the cursor (the counter never rewinds)');
    else bad('triage wave-rewind guard', `status=${rewind.status}\n${rewind.out}`);

    // (1c) MID-WAVE REFILL GUARD: the refill overwrites cursor.phase/note and advances the wave,
    // so it takes claimComponent's quiescence gate (assertNoComponentInFlight, wave-state-core,
    // the shared owner of what "in flight" means): a held lock or a live cursor phase refuses,
    // pointing at finishing the wave or reconcile's crash repair, and the board is untouched. The
    // parked post-refill 'triage' phase stays legal (a repeat refill of the current wave).
    const refillInput = {
      findings: [
        {
          title: 'Mid-wave refill probe',
          severity: 'low',
          surface: '/',
          files: ['src/App.tsx'],
          verify: 'visual',
          seat: 'interface-craftsperson',
        },
      ],
      proposals: [],
    };
    seed(
      [{ id: 'INFLIGHT-1', status: 'claimed', title: 't', detail: 'd', files: ['src/App.tsx'] }],
      refillInput,
      {
        cursor: { wave: 2, phase: 'fix', note: 'fixing INFLIGHT-1' },
        locks: [{ cardId: 'INFLIGHT-1', agent: 'fix-worker', since: '2026-01-01T00:00:00.000Z' }],
      },
    );
    const midWaveLocks = runFail(
      'triage refuses a mid-wave refill while a lock is held',
      'node',
      [covTriageC.S('triage.mjs')],
      covTriageC.dir,
    );
    if (
      /cannot refill the board \(triage\) while locks exist/.test(midWaveLocks.out) &&
      /reconcile\.mjs/.test(midWaveLocks.out)
    )
      ok('the locked-board refill refusal points at finishing the wave or reconcile');
    else
      bad('mid-wave refill (locks) refusal', `status=${midWaveLocks.status}\n${midWaveLocks.out}`);
    const midWaveBoard = readJson(COV_BOARD_P);
    if (
      midWaveBoard.cards.length === 1 &&
      midWaveBoard.cursor.phase === 'fix' &&
      midWaveBoard.cursor.note === 'fixing INFLIGHT-1'
    )
      ok('the refused refill left the board unchanged (no card filed, crash forensics intact)');
    else bad('refused refill board state', JSON.stringify(midWaveBoard.cursor));

    seed([], refillInput, { cursor: { wave: 2, phase: 'verify', note: 'verifying' } });
    const midWavePhase = runFail(
      'triage refuses a refill while the cursor phase is in flight (no locks)',
      'node',
      [covTriageC.S('triage.mjs')],
      covTriageC.dir,
    );
    expectMatch(
      'the phase refusal names the live phase and the quiescent set',
      midWavePhase.out,
      /cannot refill the board \(triage\) while cursor phase is "verify" \(quiescent phases: "idle", "triage"\)/,
    );

    // NEGATIVE CONTROL: the parked post-refill 'triage' phase is quiescent by design, so a
    // repeat refill (the legal re-run of the current wave) files its card.
    seed([], refillInput, { cursor: { wave: 2, phase: 'triage', note: 'refilled' } });
    run(
      'triage refills again from the parked post-refill phase',
      'node',
      [covTriageC.S('triage.mjs')],
      covTriageC.dir,
    );
    expectEq('the repeat refill filed the probe card', readJson(COV_BOARD_P).cards.length, 1);

    // (2) IN-BATCH SELF-DEDUP: two colliding raw findings in ONE convening collapse to one filed
    // card; the second skips with dupOf naming the first's freshly assigned id.
    const selfDedup = triage('triage runs the in-batch collision fixture', [], {
      wave: 1,
      findings: [
        {
          title: 'Submit button lacks an accessible label',
          severity: 'med',
          surface: '/',
          files: ['src/Form.tsx'],
          verify: 'visual',
          seat: 'accessibility-advocate',
        },
        {
          title: 'Submit button has no accessible label',
          severity: 'med',
          surface: '/',
          files: ['src/Form.tsx'],
          verify: 'visual',
          seat: 'interface-craftsperson',
        },
      ],
      proposals: [],
    });
    if (
      selfDedup.board.cards.length === 1 &&
      selfDedup.board.cursor.skipped.length === 1 &&
      selfDedup.board.cursor.skipped[0]?.dupOf === selfDedup.board.cards[0]?.id &&
      /⚠ skipped 1/.test(selfDedup.out)
    )
      ok('triage SELF-DEDUPS two colliding raw findings in one batch into 1 filed card');
    else
      bad(
        'triage in-batch self-dedup',
        `cards=${selfDedup.board.cards.length}, skipped=${JSON.stringify(selfDedup.board.cursor.skipped)}\n${selfDedup.out}`,
      );

    // (3) NO-FILE-SCOPE STUB FALLBACK: a candidate with files:[] dedups against a done stub that
    // dropped its files on title+surface alone, so a shipped feature is not rebuilt every refill.
    const stubFallback = triage(
      'triage runs the archived-stub fixture',
      [
        {
          id: 'ROOT-1',
          kind: 'feature',
          severity: 'med',
          surface: '/',
          title: 'Add empty-state illustration',
          status: 'done',
          source: 'panel-generate',
          verify: 'visual',
          blockedBy: [],
        },
      ],
      {
        wave: 1,
        findings: [],
        proposals: [
          {
            title: 'Add an empty-state illustration',
            kind: 'feature',
            severity: 'med',
            surface: '/',
            files: [],
            why: 'orients a first-time user',
            seat: 'ux-designer',
          },
        ],
      },
    );
    if (
      stubFallback.board.cards.length === 1 &&
      stubFallback.board.cursor.skipped.length === 1 &&
      stubFallback.board.cursor.skipped[0]?.dupOf === 'ROOT-1' &&
      /\(already SHIPPED\)/.test(stubFallback.out)
    )
      ok(
        'triage falls back to title+surface dedup when a side has no file scope: nothing filed, stdout marks the dup "(already SHIPPED)"',
      );
    else
      bad(
        'triage stub fallback',
        `cards=${stubFallback.board.cards.length}, skipped=${JSON.stringify(stubFallback.board.cursor.skipped)}\n${stubFallback.out}`,
      );

    // (4) A NON-DUP FINDING IS FILED with the correct card shape: surface->prefix id (ROOT-N),
    // source "audit", status "todo", verify defaulting to "visual" when the finding declares none.
    const filed = triage(
      'triage runs the non-dup filing fixture',
      [
        {
          id: 'ROOT-1',
          kind: 'bug',
          severity: 'med',
          surface: '/settings',
          title: 'Unrelated existing card',
          status: 'todo',
          source: 'audit',
          verify: 'visual',
          files: ['src/Settings.tsx'],
          blockedBy: [],
        },
      ],
      {
        wave: 1,
        findings: [
          {
            title: 'Header logo is misaligned on load',
            severity: 'high',
            surface: '/',
            files: ['src/Header.tsx'],
            seat: 'interface-craftsperson',
          },
        ],
        proposals: [],
      },
    );
    const newCard = filed.board.cards.find((/** @type {Card} */ c) => c.id !== 'ROOT-1');
    if (
      filed.board.cards.length === 2 &&
      filed.board.cursor.skipped.length === 0 &&
      newCard &&
      typeof newCard.id === 'string' &&
      /^ROOT-\d+$/.test(newCard.id) &&
      newCard.source === 'audit' &&
      newCard.status === 'todo' &&
      newCard.verify === 'visual'
    )
      ok(
        'triage FILES a non-dup finding: id matches the surface prefix (ROOT-N), source "audit", status "todo", verify defaults to "visual"',
      );
    else
      bad(
        'triage non-dup filing shape',
        `cards=${filed.board.cards.length}, newCard=${JSON.stringify(newCard)}\n${filed.out}`,
      );

    // (5) File paths canonicalize before the shared-file test ('./src/x' and 'src/x' collide).
    const aliasDedup = triage(
      'triage runs the path-alias fixture',
      [
        {
          id: 'ROOT-1',
          title: 'Header logo is misaligned on load',
          surface: '/',
          files: ['src/Header.tsx'],
          status: 'todo',
        },
      ],
      {
        wave: 1,
        findings: [
          {
            title: 'Header logo remains misaligned on load',
            surface: '/',
            files: ['./src/Header.tsx'],
          },
        ],
        proposals: [],
      },
    );
    if (
      aliasDedup.board.cards.length === 1 &&
      aliasDedup.board.cursor.skipped[0]?.dupOf === 'ROOT-1'
    )
      ok('triage canonicalizes file paths before deduplication');
    else bad('triage path-alias dedup', JSON.stringify(aliasDedup.board.cards));

    // (6) CLAMP BOUNDARY: kind/severity/verify are enums downstream (tier routing, batch
    // priority, judge seating), so an off-enum value from a seat is coerced at triage with a
    // stderr warning; a recognized alias and an absent value clamp silently.
    seed([], {
      wave: 1,
      findings: [
        {
          title: 'Alias severity critical maps high',
          severity: 'critical',
          surface: '/',
          files: ['src/c1.ts'],
        },
        {
          title: 'Junk severity urgent coerces med',
          severity: 'urgent',
          surface: '/',
          files: ['src/c2.ts'],
        },
        {
          title: 'Junk kind polish coerces bug',
          kind: 'polish',
          surface: '/',
          files: ['src/c3.ts'],
        },
        {
          title: 'Junk verify tset drops to the per-mode default',
          verify: 'tset',
          surface: '/',
          files: ['src/c5.ts'],
        },
        {
          title: 'Recognized combo verify passes through canonicalized',
          verify: ' Visual+Panel ',
          surface: '/',
          files: ['src/c6.ts'],
        },
      ],
      proposals: [
        {
          title: 'Proposal without kind defaults feature',
          surface: '/',
          files: ['src/c4.ts'],
          why: 'w',
        },
      ],
    });
    const clamp = spawnCapture([covTriageC.S('triage.mjs')], covTriageC.dir);
    expectEq('triage clamp run exits 0 (warnings never block filing)', clamp.status, 0);
    const clampBoard = readJson(COV_BOARD_P);
    /** @param {string} title */
    const cardByTitle = (title) =>
      clampBoard.cards.find((/** @type {Card} */ c) => c.title === title);
    expectEq(
      'the recognized alias "critical" clamps to severity high',
      cardByTitle('Alias severity critical maps high')?.severity,
      'high',
    );
    expectEq(
      'an off-enum severity ("urgent") clamps to med',
      cardByTitle('Junk severity urgent coerces med')?.severity,
      'med',
    );
    expectEq(
      'an off-enum kind ("polish") clamps to bug',
      cardByTitle('Junk kind polish coerces bug')?.kind,
      'bug',
    );
    expectEq(
      'a proposal with no kind takes the panel-generate default (feature)',
      cardByTitle('Proposal without kind defaults feature')?.kind,
      'feature',
    );
    expectEq(
      'an off-enum verify ("tset") drops so the per-mode default (visual here) applies',
      cardByTitle('Junk verify tset drops to the per-mode default')?.verify,
      'visual',
    );
    expectEq(
      'a recognized verify combo is stored in its canonical trimmed/lowercased spelling',
      cardByTitle('Recognized combo verify passes through canonicalized')?.verify,
      'visual+panel',
    );
    expectMatch(
      'the verify clamp warns to stderr naming the enum and the drop',
      clamp.stderr,
      /verify "tset" is not one of visual\/test\/panel\/visual\+panel\/test\+visual \(or an array of them\) for this mode; dropped so the per-mode default applies/,
    );
    if (!clamp.stderr.includes('"visual+panel"') && !clamp.stderr.includes('" Visual+Panel "'))
      ok('the recognized verify combo clamps silently (no stderr warning)');
    else bad('recognized verify should clamp silently', clamp.stderr);
    expectMatch(
      'the severity clamp warns to stderr naming the value and the coercion',
      clamp.stderr,
      /severity "urgent" is not high\/med\/low; coerced to med/,
    );
    expectMatch(
      'the kind clamp warns to stderr naming the enum',
      clamp.stderr,
      /kind "polish" is not one of bug\/task\/chore\/feature\/intuitiveness; coerced to bug/,
    );
    if (!clamp.stderr.includes('"critical"'))
      ok('the recognized alias "critical" clamps silently (no stderr warning)');
    else bad('alias severity should clamp silently', clamp.stderr);

    // (7) Malformed findings are rejected with a controlled diagnostic, not a raw TypeError.
    for (const [label, finding, diagnostic] of /** @type {[string, unknown, string][]} */ ([
      ['a non-string title', { title: 42, files: [] }, 'non-empty string title'],
      ['a non-array files', { title: 'Valid title', files: 42 }, 'files must be an array'],
      [
        'a non-string file entry',
        { title: 'Valid title', files: [42] },
        'files must contain only strings',
      ],
    ])) {
      seed([], { wave: 1, findings: [finding], proposals: [] });
      const r = runFail(
        `triage rejects ${label}`,
        'node',
        [covTriageC.S('triage.mjs')],
        covTriageC.dir,
      );
      if (r.status !== 0 && r.out.includes(diagnostic))
        ok(`triage rejects ${label} with a controlled diagnostic`);
      else bad(`triage malformed ${label}`, `status=${r.status}\n${r.out}`);
    }

    // (8) PANEL-STALENESS GATE, fail CLOSED: the convening must carry the fingerprint gen-panel
    // baked into the panel workflows (the manager threads it from their results). An absent or
    // non-string receipt refuses as "no panel fingerprint" (a pre-upgrade convening, or a regen
    // between dispatch and triage, must never launder findings in), a present-but-wrong one as
    // "a stale panel fingerprint"; both name the gen-panel + re-convene remedy and leave the
    // board untouched. These write their input raw (no seed threading): the missing-receipt
    // shape IS the subject.
    const fpFinding = { title: 'Fingerprint probe', surface: '/', files: ['src/Fp.tsx'] };
    for (const [label, fpExtra, wording] of /** @type {[string, object, string][]} */ ([
      ['a missing fingerprint', {}, 'carries no panel fingerprint'],
      ['a non-string fingerprint', { fingerprint: 42 }, 'carries no panel fingerprint'],
      [
        'a stale fingerprint',
        { fingerprint: 'deadbeef'.repeat(8) },
        'carries a stale panel fingerprint',
      ],
    ])) {
      writeBoard(covTriageC.dir, []);
      writeJson(COV_INPUT_P, { wave: 1, findings: [fpFinding], proposals: [], ...fpExtra });
      const r = runFail(
        `triage refuses ${label}`,
        'node',
        [covTriageC.S('triage.mjs')],
        covTriageC.dir,
      );
      if (
        r.out.includes(wording) &&
        /Re-run node cc-autopilot\/scripts\/gen-panel\.mjs and re-convene the panel, then triage its output\./.test(
          r.out,
        ) &&
        readJson(COV_BOARD_P).cards.length === 0
      )
        ok(`triage refuses ${label} fail-closed: "${wording}", remedy names gen-panel.mjs`);
      else bad(`triage fingerprint gate (${label})`, `status=${r.status}\n${r.out}`);
    }

    // The receipt function itself (config-core.mjs panelFingerprint, the owner both gen-panel's
    // bake and triage's recompute call): both staleness axes move the hash. The ENGINE axis is
    // pinned HERE at the function level, never by rewriting a live checkout's version marker;
    // the config axis also runs end-to-end in selftest-flow's panel-fingerprint block.
    const fpConfig = { sprint: 'fp', bar: 'the bar' };
    const fpBase = panelFingerprint(fpConfig, '1.2.3');
    expectMatch('panelFingerprint returns a sha256 hex receipt', fpBase, /^[0-9a-f]{64}$/);
    expectEq(
      'panelFingerprint is deterministic for one config + engine version',
      panelFingerprint({ sprint: 'fp', bar: 'the bar' }, '1.2.3'),
      fpBase,
    );
    expectEq(
      'a config edit moves the fingerprint (the config staleness axis)',
      panelFingerprint({ sprint: 'fp', bar: 'a raised bar' }, '1.2.3') === fpBase,
      false,
    );
    expectEq(
      'an engine-version change moves the fingerprint (the engine staleness axis)',
      panelFingerprint(fpConfig, '1.2.4') === fpBase,
      false,
    );

    // (9) The PER-MODE verify default's CODE half: (4) above pins the visual default ('visual');
    // a code-mode consumer's unset verify must default to 'test' (config.mjs defaultVerify off
    // the resolved mode), the exact string the judge router and IS_HARD_FIX_FN then key off.
    // A fresh code-mode consumer, with the fingerprint recomputed from ITS vendored copies (the
    // covTriageC idiom above).
    const covTriageCodeC = scaffold('cov-triage-code', { config: codeConfig('cov-triage-code') });
    const codeCore = await importEngine(covTriageCodeC.dir, 'config-core.mjs');
    const codeEngine = await importEngine(covTriageCodeC.dir, 'engine.mjs');
    writeJson(statePath(covTriageCodeC.dir, 'triage-input.json'), {
      fingerprint: codeCore.panelFingerprint(
        readJson(join(covTriageCodeC.dir, 'cc-autopilot.config.json')),
        codeEngine.engineVersion(),
      ),
      wave: 1,
      findings: [
        {
          title: 'Code default verify probe',
          surface: 'cli',
          files: ['src/probe.ts'],
          seat: 'software-engineer',
        },
      ],
      proposals: [],
    });
    run(
      'code-mode triage files the unset-verify probe',
      'node',
      [covTriageCodeC.S('triage.mjs')],
      covTriageCodeC.dir,
    );
    expectEq(
      "code-mode triage intake defaults an unset verify to 'test'",
      readJson(boardOf(covTriageCodeC)).cards[0]?.verify,
      'test',
    );
  });

  // ================================ BLOCK: check-config ================================
  await block('check-config', () => {
    // The doctor's blocking guards, one table row per guard: each scaffolds its own consumer,
    // optionally corrupts it, and must exit EXACTLY 1 naming the quoted diagnostic (drawn
    // verbatim from check-config.mjs).
    const CODE_MIN = codeConfig('d');
    const { gates: _gates, ...CODE_MIN_NO_GATES } = CODE_MIN;
    /** @type {Array<{ name: string, config: Record<string, unknown>, mutate?: (dir: string) => void, expect: RegExp }>} */
    const doctorFails = [
      {
        name: 'code mode with code.surfaces:[]',
        config: { ...CODE_CONFIG, code: { surfaces: [] } },
        expect: /config\.code\.surfaces must list at least one surface/,
      },
      {
        name: 'code mode with gates:{} and verifyGates unset (a present-but-empty map is not a verdict source)',
        config: { ...CODE_MIN, gates: {} },
        expect: /config\.gates or config\.verifyGates must be non-empty in code mode/,
      },
      {
        name: 'code mode with gates and verifyGates both absent (no implicit npm defaults)',
        config: CODE_MIN_NO_GATES,
        expect: /must be non-empty in code mode/,
      },
      {
        // Nested INSIDE stateDir so only the parent-dir gate fires: a board outside stateDir is
        // the containment row below, and its pathOf throw would skip the parent-dir check.
        name: 'a paths.board whose parent dir is missing',
        config: { ...CODE_MIN, paths: { ...STD_PATHS, board: 'notes/sprint/nope/board.json' } },
        expect: /parent dir .* does not exist/,
      },
      {
        // The split-layout wedge: a board outside the one gitignored state dir passes BASELINE
        // once, then mutates every wave and reads as residue at every CHECKPOINT. The doctor must
        // refuse it at preflight with the containment message, not let the loop discover it.
        name: 'a paths.board resolving outside paths.stateDir (split live state)',
        config: { ...CODE_MIN, paths: { ...STD_PATHS, board: 'board.json' } },
        expect: /config\.paths\.board[\s\S]*must resolve inside config\.paths\.stateDir/,
      },
      {
        name: 'a corrupt board file ("{not json")',
        config: CODE_MIN,
        mutate: (dir) => writeFileSync(statePath(dir, 'board.json'), '{not json'),
        expect: /is not valid JSON/,
      },
      {
        name: 'a shapeless board ({"version":1}, no cards array)',
        config: CODE_MIN,
        mutate: (dir) =>
          writeFileSync(statePath(dir, 'board.json'), JSON.stringify({ version: 1 }) + '\n'),
        expect: /has no `cards` array/,
      },
      {
        name: 'a verifyRouting seat naming a non-existent agent',
        config: {
          ...CODE_CONFIG,
          verifyRouting: {
            panelArbiter: 'no-such-judge',
            byFile: [{ match: ['test', 'spec'], seat: 'software-engineer' }],
          },
        },
        expect: /verifyRouting seat "no-such-judge" has no matching agent/,
      },
      {
        // The case-typo'd sourceDir ("Src" over the scaffold's "src"): git pathspecs match
        // case-EXACTLY, so check-wired greps zero over the whole source scope, while a bare
        // existsSync answered true on macOS/Windows and the doctor certified the wedge
        // (git-io.mjs declaredDirProblem owns the verified lesson). The probe's twin search
        // runs on the tree's REAL directory entries, so this pointed both-spellings fail is
        // PLATFORM-UNIFORM: on case-sensitive Linux "Src" is also simply absent, but the case
        // twin "src" still names the typo.
        name: `a case-typo'd config.sourceDir ("Src" over a tree spelled "src")`,
        config: { ...CODE_MIN, sourceDir: 'Src' },
        expect: /config\.sourceDir "Src" is spelled "src" in the tree/,
      },
      {
        // The file-valued sourceDir: the path EXISTS (an exists-only probe stays green), but
        // check-wired greps it as a directory scope, so every CSS card's WIRED check aborted
        // with a raw `git grep` "Not a directory" while identifier cards sailed past.
        // Platform-independent, unlike the case row above.
        name: 'a file-valued config.sourceDir (src/cli.ts)',
        config: { ...CODE_MIN, sourceDir: 'src/cli.ts' },
        expect: /config\.sourceDir "src\/cli\.ts" is not a directory/,
      },
    ];
    for (const [index, { name, config, mutate, expect }] of doctorFails.entries()) {
      const c = scaffold(`cov-doctor-${index}`, { config, pkg: CODE_PKG, src: CLI_SRC });
      mutate?.(c.dir);
      const r = runFail(`doctor blocks: ${name}`, 'node', [c.S('check-config.mjs')], c.dir);
      if (r.status === 1 && expect.test(r.out))
        ok(`doctor exits exactly 1 and names the diagnostic for ${name}`);
      else bad(`doctor guard for ${name}`, `status=${r.status}\n${r.out}`);
    }

    // A PRIMITIVE verdict-gates value ("gates": "npm test", the whole map hand-typed as one
    // command string): the type walk names the problem, and the code-mode correctness-gate
    // check must degrade the non-object before its `in` reads ('test' in a string primitive
    // throws), which once killed the doctor with a raw TypeError BEFORE the report that already
    // named the fix printed: the never-crash-mid-report contract. Both authored spellings,
    // since resolveVerdictGates prefers verifyGates over gates.
    for (const [key, extra] of /** @type {[string, Record<string, unknown>][]} */ ([
      ['gates', { gates: 'npm test' }],
      ['verifyGates', { verifyGates: 'npm test' }],
    ])) {
      const c = scaffold(`cov-doctor-primitive-${key}`, {
        config: codeConfig(`dp-${key}`, extra),
        pkg: CODE_PKG,
        src: CLI_SRC,
      });
      const r = runFail(
        `doctor blocks a primitive config.${key}`,
        'node',
        [c.S('check-config.mjs')],
        c.dir,
      );
      if (
        r.status === 1 &&
        new RegExp(`config\\.${key} must be an object`).test(r.out) &&
        /blocking problem\(s\)/.test(r.out)
      )
        ok(`a primitive config.${key} exits 1 with the pointed type problem in the FULL report`);
      else bad(`doctor primitive ${key}`, `status=${r.status}\n${r.out}`);
      expectEq(
        `no raw TypeError stack escapes the doctor on a primitive ${key}`,
        /TypeError|Cannot use 'in' operator/.test(r.out),
        false,
      );
    }
    // Negative control: the factory's valid gates map on the same consumer shape passes the
    // doctor outright (exit 0, asserted by run()), so the coercion above never masks a real
    // verdict-source problem.
    const covGatesOkC = scaffold('cov-doctor-gates-ok', {
      config: codeConfig('dp-ok'),
      pkg: CODE_PKG,
      src: CLI_SRC,
    });
    run(
      'doctor passes the sibling consumer whose gates value is a real map',
      'node',
      [covGatesOkC.S('check-config.mjs')],
      covGatesOkC.dir,
    );

    // A REAL bundled judge used only as a routing seat resolves to an agent but is absent from
    // the panel: advisory (warn + exit 0), not a fail.
    const covRouteWarnC = scaffold('cov-doctor-route-warn-seat', {
      config: {
        ...CODE_CONFIG,
        panel: {
          audit: ['software-engineer', 'systems-simplifier'],
          generate: ['software-engineer'],
        },
        verifyRouting: { panelArbiter: 'test-coverage-auditor' },
      },
      pkg: CODE_PKG,
      src: CLI_SRC,
    });
    const covRouteWarnOut = run(
      'doctor passes (exit 0) when the only out-of-panel routing seat is a real judge',
      'node',
      [covRouteWarnC.S('check-config.mjs')],
      covRouteWarnC.dir,
    );
    expectMatch(
      'a real routing seat absent from the panel WARNS ("is not in config.panel"), not fails',
      covRouteWarnOut,
      /verifyRouting seat "test-coverage-auditor" is not in config\.panel/,
    );

    // The doctor names EVERY problem in ONE run: a malformed paths.* value must not preempt the
    // report (loadEnv's eager resolution throws on the first bad key; the doctor deliberately
    // avoids it), and an absent required paths key is a named blocking problem alongside every
    // other field error from the same pass.
    const { currentBatch: _covAggCB, ...covAggPaths } = STD_PATHS;
    const covAggC = scaffold('cov-doctor-aggregate', {
      config: { ...CODE_CONFIG, bar: 7, paths: { ...covAggPaths, board: 42 } },
      pkg: CODE_PKG,
      src: CLI_SRC,
    });
    const covAgg = runFail(
      'doctor aggregates every config problem in one run',
      'node',
      [covAggC.S('check-config.mjs')],
      covAggC.dir,
    );
    if (
      covAgg.status === 1 &&
      /config\.paths\.board must be a string/.test(covAgg.out) &&
      /config\.bar must be a string/.test(covAgg.out) &&
      /config\.paths\.currentBatch is required/.test(covAgg.out)
    )
      ok(
        'one doctor run names the bad paths.board type, the bad bar type, AND the missing paths.currentBatch (no first-error exit)',
      );
    else bad('doctor aggregate report', `status=${covAgg.status}\n${covAgg.out}`);

    // ── the stateDir gitignore gate's wedge verdicts (the three-verdict upgrade) ──────────
    // (a) TRACKED-FILES WEDGE: a hand-onboarded consumer whose .gitignore rule is right but
    // whose state files were committed before (or despite) it. Ignore rules never apply to a
    // path in the index, so the rules look green while the tracked board mutates every wave
    // and wedges BASELINE/CHECKPOINT; the doctor must block with the untrack remediation.
    const covTrackedC = scaffold('cov-doctor-tracked-state', {
      config: CODE_MIN,
      pkg: CODE_PKG,
      src: { '.gitignore': 'notes/sprint/\n', ...CLI_SRC },
    });
    gitInitCommit(covTrackedC.dir);
    // -f forces the add past the ignore rule, reproducing the by-hand commit.
    git(covTrackedC.dir, ['add', '-f', 'notes/sprint/board.json']);
    git(covTrackedC.dir, ['commit', '-q', '-m', 'tracked state file']);
    const covTracked = runFail(
      'doctor blocks tracked files under an otherwise-ignored state dir',
      'node',
      [covTrackedC.S('check-config.mjs')],
      covTrackedC.dir,
    );
    if (
      covTracked.status === 1 &&
      /files git already tracks beneath it[\s\S]*git rm -r --cached notes\/sprint/.test(
        covTracked.out,
      ) &&
      !/is not gitignored/.test(covTracked.out)
    )
      ok(
        'the tracked-files wedge is a blocking fail naming the untrack remediation (and the plain not-ignored fail stays silent: the rules are right)',
      );
    else bad('doctor tracked-state-dir wedge', `status=${covTracked.status}\n${covTracked.out}`);

    // (b) GLOBAL-EXCLUDES FALSE GREEN: no project rule at all; only this machine's global
    // excludes file covers the state dir. The doctor's effective verdict is green (this clone
    // does ignore it), so it must exit 0, but the project-rules-only probe exposes the machine
    // dependence and warns: every teammate/CI clone lacks the global excludes and wedges.
    const covGlobalC = scaffold('cov-doctor-global-excludes', {
      config: CODE_MIN,
      pkg: CODE_PKG,
      src: CLI_SRC,
    });
    gitInitCommit(covGlobalC.dir);
    // The baseline add -A tracked the state dir (no ignore rule exists yet); untrack it so ONLY
    // the machine-global shape under test remains (the working files stay, per the remediation).
    git(covGlobalC.dir, ['rm', '-r', '-q', '--cached', 'notes']);
    git(covGlobalC.dir, ['commit', '-q', '-m', 'untrack state dir']);
    // A staged machine-global gitconfig whose core.excludesFile covers the state dir, injected
    // via GIT_CONFIG_GLOBAL when spawning the doctor. Forward slashes on purpose: gitconfig
    // values treat backslash as an escape, so a raw win32 path would be misparsed on Windows.
    // Under localRoot like every other non-scaffold fixture, so the suite finally and the exit
    // backstop own its cleanup.
    const covGlobalHome = join(localRoot, 'cov-doctor-global');
    mkdirSync(covGlobalHome, { recursive: true });
    writeFileSync(join(covGlobalHome, 'excludes'), 'notes/sprint/\n');
    writeFileSync(
      join(covGlobalHome, 'gitconfig'),
      `[core]\n\texcludesFile = ${join(covGlobalHome, 'excludes').split('\\').join('/')}\n`,
    );
    const covGlobalOut = run(
      'doctor exits 0 when only a machine-global excludes file ignores the state dir',
      'node',
      [covGlobalC.S('check-config.mjs')],
      covGlobalC.dir,
      { GIT_CONFIG_GLOBAL: join(covGlobalHome, 'gitconfig') },
    );
    expectMatch(
      'the machine-global dependence is a WARN naming the teammate/CI wedge and the repo-rule remedy',
      covGlobalOut,
      /ignored only by this machine's global excludes[\s\S]*Add "notes\/sprint\/" to the repo's \.gitignore/,
    );

    // Negative control: a proper project rule and an untracked state dir; neither new verdict
    // fires and the doctor stays green (the gitignore gate's happy path IN a git repo).
    const covIgnoredC = scaffold('cov-doctor-ignored-clean', {
      config: CODE_MIN,
      pkg: CODE_PKG,
      src: { '.gitignore': 'notes/\n', ...CLI_SRC },
    });
    gitInitCommit(covIgnoredC.dir);
    const covIgnoredOut = run(
      'doctor exits 0 on a git consumer whose own rules ignore the untracked state dir',
      'node',
      [covIgnoredC.S('check-config.mjs')],
      covIgnoredC.dir,
    );
    expectEq(
      'neither the tracked-files fail nor the machine-global warn fires on the properly-ignored shape',
      /files git already tracks beneath it|ignored only by this machine's global excludes/.test(
        covIgnoredOut,
      ),
      false,
    );
  });

  // ================================ BLOCK: check-wired ================================
  await block('check-wired', () => {
    // The whole-token reference floor, the exit-2 "unknown" contract, the CSS branch, and the
    // wired-pass receipt. check-wired greps the TRACKED tree at REPO, so wired cases stage a git
    // tree; the exit-2 cwd case is deliberately left non-git.
    const CW_CONFIG = codeConfig('cw', { gates: { test: 'true' } });
    const CW_PKG = { name: 'cov-cw', version: '1.0.0', bin: { 'cov-cw': './cli.js' } };

    // ── Fake-`git` shim: forces runGrep's hard-to-reach catch branches. Real git on this host
    // supports `-P` and `-o`, and git-grep never exits 1 WITH non-empty stderr, so the
    // PCRE-unsupported detection, the pre-2.19 -o refusal (NO_ONLY_MATCHING), and the
    // status-1-with-stderr abort are otherwise unreachable. The shim intercepts just those
    // refusal shapes and delegates everything else to the real git.
    //
    // POSIX-only: the shim is a shebang script named `git` with no extension, and on Windows
    // execFileSync resolves executables via CreateProcess (.exe/.com only; a .cmd cannot be
    // spawned without a shell), so the real git would win the PATH race and the shim checks
    // would silently assert against the WRONG branch (observed as exit 0 on windows-latest).
    // The catch branches the shim forces are platform-independent JS, so the POSIX legs of
    // the CI matrix carry their coverage; the Windows legs skip exactly these checks.
    const GIT_SHIM_SUPPORTED = process.platform !== 'win32';
    const gitShimDir = join(localRoot, 'gitshim');
    mkdirSync(gitShimDir, { recursive: true });
    const gitShimPath = join(gitShimDir, 'git');
    writeFileSync(
      gitShimPath,
      [
        '#!/usr/bin/env node',
        "import { spawnSync } from 'node:child_process';",
        'const REAL_GIT = process.env.CW_REAL_GIT;',
        'const args = process.argv.slice(2);',
        'const mode = process.env.CW_GIT_SHIM_MODE;',
        "if (mode === 'no-pcre' && args.includes('-P')) {",
        '  process.stderr.write("fatal: cannot use Perl-compatible regexes when not compiled with USE_LIBPCRE\\n");',
        '  process.exit(128);',
        '}',
        "if (mode === 'status1-stderr' && args.includes('grep')) {",
        "  process.stderr.write('warning: non-empty stderr alongside a status-1 exit\\n');",
        '  process.exit(1);',
        '}',
        // The real pre-2.19 refusal prints the unknown-switch error PLUS the full usage dump,
        // and that dump itself LISTS '-P, --perl-regexp': reproduce both lines so this mode also
        // pins runGrepOut checking the -o refusal BEFORE the PCRE sniff (swapped order would
        // misread the dump as a missing-PCRE null and never reach the --count fallback).
        "if (mode === 'no-only-matching' && args.includes('-o')) {",
        '  process.stderr.write("error: unknown switch `o\'\\n" +',
        "    '    -P, --perl-regexp     use Perl-compatible regular expressions\\n');",
        '  process.exit(129);',
        '}',
        'const r = spawnSync(REAL_GIT, args, { stdio: "inherit" });',
        'process.exit(r.status ?? 1);',
        '',
      ].join('\n'),
    );
    chmodSync(gitShimPath, 0o755);
    const realGitPath = GIT_SHIM_SUPPORTED
      ? execFileSync('which', ['git'], { encoding: 'utf8' }).trim()
      : '';
    /** @param {string} mode @returns {NodeJS.ProcessEnv} */
    const gitShimEnv = (mode) => ({
      ...process.env,
      PATH: `${gitShimDir}:${process.env['PATH'] ?? ''}`,
      CW_REAL_GIT: realGitPath,
      CW_GIT_SHIM_MODE: mode,
    });

    // ── (1) whole-token reference floor (`-F -w`): `useFoo` is defined once and appears again
    // only inside the longer identifier `useFooBar`; `reallyWired` is defined and called as its
    // own whole token.
    const cwWiredC = scaffold('cov-wired', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: {
        'src/app.ts':
          'export const useFoo = () => null;\n' +
          'const _consume = useFooBar();\n' +
          'export const reallyWired = () => null;\n' +
          'const _u = reallyWired();\n',
      },
    });
    gitTrack(cwWiredC.dir);
    const CW = cwWiredC.S('check-wired.mjs');

    const cwSub = runFail(
      'check-wired flags the substring-only symbol',
      'node',
      [CW, JSON.stringify({ id: 'SUB-1', symbols: ['useFoo'] })],
      cwWiredC.dir,
    );
    if (
      cwSub.status === 1 &&
      cwSub.out.includes('dead stubs') &&
      cwSub.out.includes('1 hit, need >=2')
    )
      ok(
        'check-wired: `useFoo` referenced only inside `useFooBar` stays a dead stub (whole-token -F -w, 1 hit < floor 2, exit 1)',
      );
    else bad('check-wired substring floor', `status=${cwSub.status}\n${cwSub.out}`);

    const cwWired = run(
      'check-wired passes a symbol referenced as a whole token',
      'node',
      [CW, JSON.stringify({ id: 'WIRE-1', symbols: ['reallyWired'] })],
      cwWiredC.dir,
    );
    expectMatch(
      'check-wired: `reallyWired` (defined + called) clears the >=2 floor',
      cwWired,
      /wired/,
    );

    // ── (1b) batched counting parity: word-edged symbols share ONE `git grep -n -z -F -w` and
    // the per-needle line attribution must reproduce the per-symbol verdicts exactly, including
    // a substring pair inside the SAME batch (useFoo dead inside useFooBar; useFooBar itself
    // wired) and two needles sharing one line. A `$`-edged identifier is deliberately NOT
    // batchable (grep engines differ on word boundaries at a non-word edge character) and takes
    // the per-needle grep, mixed freely into the same card.
    const cwBatchC = scaffold('cov-wired-batch', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: {
        'src/app.ts':
          'export const useFoo = () => null;\n' +
          'export const useFooBar = () => alsoWired();\n' +
          'const _mix = useFooBar();\n' +
          'export const alsoWired = () => null;\n' +
          'export const $edge = 1;\n' +
          'const _e = $edge + 1;\n',
      },
    });
    gitTrack(cwBatchC.dir);
    const CWB = cwBatchC.S('check-wired.mjs');
    const cwBatchFail = runFail(
      'a batched multi-symbol card flags ONLY the dead substring symbol',
      'node',
      [CWB, JSON.stringify({ id: 'BATCH-1', symbols: ['useFoo', 'useFooBar', 'alsoWired'] })],
      cwBatchC.dir,
    );
    if (
      cwBatchFail.status === 1 &&
      /useFoo \(1 hit, need >=2/.test(cwBatchFail.out) &&
      !/useFooBar \(/.test(cwBatchFail.out) &&
      !/alsoWired \(/.test(cwBatchFail.out)
    )
      ok(
        'batched attribution matches per-symbol semantics: useFoo is the one stub; useFooBar and alsoWired (a shared-line reference) both pass',
      );
    else bad('check-wired batch parity', `status=${cwBatchFail.status}\n${cwBatchFail.out}`);
    const cwDollar = run(
      'a card mixing a batchable symbol with a `$`-edged (per-needle) symbol passes',
      'node',
      [CWB, JSON.stringify({ id: 'BATCH-2', symbols: ['$edge', 'alsoWired'] })],
      cwBatchC.dir,
    );
    expectMatch(
      'check-wired: `$edge` (per-needle fallback) and `alsoWired` (batched) both clear the floor',
      cwDollar,
      /all 2 symbol\(s\) present \+ referenced, wired/,
    );
    // ── (1b-overlap) a batchable needle with a NON-WORD interior ($) can self-overlap: on the
    // line `a$a$a` the candidates at index 0 and 2 both satisfy the word boundaries, but git's
    // `grep -o -F -w` counts non-overlapping matches, so the true count is 1. An every-index
    // walk would count 2 and pass this defined-once symbol over the >=2 floor: a dead stub
    // slipping the WIRED gate. Pin the parity: the batched count must read 1 hit and flag it.
    const cwOverlapC = scaffold('cov-wired-overlap', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: { 'src/overlap.ts': 'a$a$a\n' },
    });
    gitTrack(cwOverlapC.dir);
    const cwOverlap = runFail(
      'a self-overlapping $-interior symbol counts non-overlapping occurrences (git parity)',
      'node',
      [cwOverlapC.S('check-wired.mjs'), JSON.stringify({ id: 'OVERLAP-1', symbols: ['a$a'] })],
      cwOverlapC.dir,
    );
    if (cwOverlap.status === 1 && /a\$a \(1 hit, need >=2/.test(cwOverlap.out))
      ok('check-wired: `a$a` on the line `a$a$a` is 1 occurrence (dead stub), matching git');
    else bad('check-wired overlap parity', `status=${cwOverlap.status}\n${cwOverlap.out}`);
    // ── (1b-css-batch) two or more SIMPLE selectors share ONE batched `-o -P` grep with
    // longest-first alternation, attributed by match text; a prefix pair ('.pill'/'.pill-x')
    // must count exactly as separate per-needle greps would (the shorter's lookahead rejects
    // precisely where the longer matches), and a dead selector must be flagged from the batch's
    // own zero count, never fall through to a per-needle pass. On a git without PCRE the whole
    // set degrades to the per-needle path, so this pins behavior on either mechanism.
    const cwCssBatchC = scaffold('cov-wired-css-batch', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: {
        'src/a.css': '.pill{color:red}\n.pill-x{color:blue}\n',
        'src/b.css': '.card .pill{padding:0} .card .pill-x{margin:0}\n.ghost{display:none}\n',
      },
    });
    gitTrack(cwCssBatchC.dir);
    const cwCssBatch = runFail(
      'a batched simple-selector card flags ONLY the dead selector',
      'node',
      [
        cwCssBatchC.S('check-wired.mjs'),
        JSON.stringify({ id: 'CSSB-1', symbols: ['.pill', '.pill-x', '.ghost'] }),
      ],
      cwCssBatchC.dir,
    );
    if (
      cwCssBatch.status === 1 &&
      /\.ghost \(1 hit, need >=2/.test(cwCssBatch.out) &&
      !/\.pill \(/.test(cwCssBatch.out) &&
      !/\.pill-x \(/.test(cwCssBatch.out)
    )
      ok(
        'batched CSS counting matches per-selector semantics: .pill and .pill-x (a prefix pair) pass, .ghost is the one stub',
      );
    else bad('check-wired CSS batch parity', `status=${cwCssBatch.status}\n${cwCssBatch.out}`);

    // ── (1c) same-line define+use counts OCCURRENCES, not matched lines: a prettier-kept one-line
    // recursive arrow, its `$`-edged twin (the per-needle `git grep -o` path), and a stylesheet
    // reusing a class on one line must all clear the >=2 floor with a single matched line. Line
    // counting would read each as 1 hit and revert correctly-wired work forever; this pins the
    // occurrence semantics on all three counting paths (batched scan, per-needle -o, CSS -P/-o).
    const cwSameLineC = scaffold('cov-wired-sameline', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: {
        'src/rec.ts':
          'export const factorial = (n) => (n <= 1 ? 1 : n * factorial(n - 1));\n' +
          'export const $fib = (n) => (n < 2 ? n : $fib(n - 1));\n',
        'src/one.css': '.pill{color:red} .card .pill{color:blue}\n',
      },
    });
    gitTrack(cwSameLineC.dir);
    const cwSameLine = run(
      'check-wired passes same-line define+use symbols on every counting path (exit 0)',
      'node',
      [
        cwSameLineC.S('check-wired.mjs'),
        JSON.stringify({ id: 'SAME-1', symbols: ['factorial', '$fib', '.pill'] }),
      ],
      cwSameLineC.dir,
    );
    expectMatch(
      'check-wired: one-line recursion (batched + per-needle) and a same-line CSS reuse all count 2 occurrences',
      cwSameLine,
      /all 3 symbol\(s\) present \+ referenced, wired/,
    );

    // ── (1d) the grep scope is sourceDir UNIONED with the card's declared files: a card whose
    // wired work lives entirely outside sourceDir must pass via its own file scope, and the same
    // symbols WITHOUT the card scope prove the union (not a whole-tree grep) is what admits them.
    const cwOutsideC = scaffold('cov-wired-outside-src', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: {
        'src/app.ts': 'export const inSrc = 1;\n',
        'lib/report.ts': 'export const runReport = () => null;\nconst _r = runReport();\n',
      },
    });
    gitTrack(cwOutsideC.dir);
    const cwOutside = run(
      'check-wired passes a card wired entirely outside sourceDir via its declared files (exit 0)',
      'node',
      [
        cwOutsideC.S('check-wired.mjs'),
        JSON.stringify({ id: 'OUT-1', symbols: ['runReport'], files: ['lib/report.ts'] }),
      ],
      cwOutsideC.dir,
    );
    expectMatch(
      'check-wired: card files outside sourceDir join the grep scope',
      cwOutside,
      /all 1 symbol\(s\) present \+ referenced, wired/,
    );
    const cwOutsideNoScope = runFail(
      'the same symbols WITHOUT the card file scope stay invisible (exit 1: scope is a union, not whole-tree)',
      'node',
      [cwOutsideC.S('check-wired.mjs'), JSON.stringify({ id: 'OUT-2', symbols: ['runReport'] })],
      cwOutsideC.dir,
    );
    if (cwOutsideNoScope.status === 1 && cwOutsideNoScope.out.includes('UNWIRED'))
      ok(
        'check-wired: without the card scope the out-of-sourceDir symbol is not found (union, not whole-tree)',
      );
    else
      bad(
        'check-wired outside-src control',
        `status=${cwOutsideNoScope.status}\n${cwOutsideNoScope.out}`,
      );

    // ── (1e) newline-in-path record integrity: every counting path parses `-z` NUL records, so
    // a tracked FILENAME containing a newline can never split one match into extra counted lines
    // and fake the >=2 wired floor (nor hide a real pass). Without -z that safety leans on git
    // QUOTING control characters in paths (modern git does, under both core.quotePath settings);
    // the record form removes the dependence, and these checks pin the record parse itself.
    // POSIX-only: Windows filenames cannot contain a newline, so the fixture is uncreatable
    // there (and the shim leg below is POSIX-only anyway, see GIT_SHIM_SUPPORTED).
    if (process.platform !== 'win32') {
      // `dead$`/`wired$` end in '$' (not a word char), so isBatchable rejects them and they take
      // the PER-NEEDLE grep; isDefinable accepts them, so the floor is 2. Their word-edged twins
      // `deadTok`/`wiredTok` take the BATCHED path over the same tree, pinning per-needle/batch
      // parity on the adversarial filename. The wired pair's two occurrences sit on SEPARATE
      // lines so the pre-2.19 --count fallback (matched LINES) reads the same count of 2.
      const cwNlC = scaffold('cov-wired-newline-path', {
        config: CW_CONFIG,
        pkg: CW_PKG,
        src: {
          'src/nl\nname.ts':
            'export const dead$ = 1;\n' +
            'export const deadTok = 1;\n' +
            'export const wired$ = () => null;\n' +
            'const _w = wired$();\n' +
            'export const wiredTok = () => null;\n' +
            'const _t = wiredTok();\n',
        },
      });
      gitTrack(cwNlC.dir);
      const CWNL = cwNlC.S('check-wired.mjs');
      const cwNlDead = runFail(
        'a newline-named file cannot split one match into two counted records',
        'node',
        [CWNL, JSON.stringify({ id: 'NL-DEAD-1', symbols: ['dead$', 'deadTok'] })],
        cwNlC.dir,
      );
      if (
        cwNlDead.status === 1 &&
        /dead\$ \(1 hit, need >=2/.test(cwNlDead.out) &&
        /deadTok \(1 hit, need >=2/.test(cwNlDead.out)
      )
        ok(
          'check-wired: a defined-once symbol in a newline-named file reads exactly 1 hit on the per-needle AND batched paths (dead stub, never a fragment-inflated 2)',
        );
      else bad('check-wired newline-path dead stub', `status=${cwNlDead.status}\n${cwNlDead.out}`);
      const cwNlWired = run(
        'a genuinely wired symbol in a newline-named file still passes (exit 0)',
        'node',
        [CWNL, JSON.stringify({ id: 'NL-WIRE-1', symbols: ['wired$', 'wiredTok'] })],
        cwNlC.dir,
      );
      expectMatch(
        'check-wired: newline-named-file records parse to the true counts on both paths, not a reject-everything failure',
        cwNlWired,
        /all 2 symbol\(s\) present \+ referenced, wired/,
      );
      // The pre-2.19 `--count -z` fallback over the same adversarial filename: the shim refuses
      // -o with the real refusal's shape (unknown-switch error + a usage dump that itself lists
      // -P, so this leg also pins runGrepOut's load-bearing order of the -o check before the
      // PCRE sniff), and the fallback's parse-from-the-record-end must read the same verdicts.
      const cwNlFbDead = runFail(
        'the --count -z fallback reads the newline-named dead stub as exactly 1 hit',
        'node',
        [CWNL, JSON.stringify({ id: 'NL-FB-DEAD-1', symbols: ['dead$'] })],
        cwNlC.dir,
        gitShimEnv('no-only-matching'),
      );
      if (cwNlFbDead.status === 1 && /dead\$ \(1 hit, need >=2/.test(cwNlFbDead.out))
        ok(
          'check-wired: with -o refused (pre-2.19 shim) the --count -z fallback still counts the newline-named file correctly (1 hit, dead stub)',
        );
      else
        bad(
          'check-wired newline-path --count fallback',
          `status=${cwNlFbDead.status}\n${cwNlFbDead.out}`,
        );
      const cwNlFbWired = run(
        'the --count -z fallback still passes the wired newline-named case (exit 0)',
        'node',
        [CWNL, JSON.stringify({ id: 'NL-FB-WIRE-1', symbols: ['wired$'] })],
        cwNlC.dir,
        gitShimEnv('no-only-matching'),
      );
      expectMatch(
        'check-wired: the NO_ONLY_MATCHING degradation survives (line counts, floor still cleared)',
        cwNlFbWired,
        /all 1 symbol\(s\) present \+ referenced, wired/,
      );
    }

    // ── (1f) two-dimensional argv chunking: a card can declare hundreds of files (~35k+ chars of
    // `:(literal)` pathspecs), and the pathspec tail must be CHUNKED across `git grep` invocations
    // like the -e needle batches. Unchunked, that tail rode EVERY spawn and overflowed the Windows
    // 32767-char CreateProcess cap: every run exited 2 with a diagnostic naming `git grep` rather
    // than the oversized scope, the card could never earn its wired-pass receipt, and the wave
    // wedged indefinitely. The filler scope here (~30k chars) forces several pathspec chunks under
    // the real 8000-char budget, so the chunked path is exercised on every platform, not just
    // where the cap bites.
    //
    // First the budget owner itself: chunkArgs must reproduce the input exactly across chunks
    // (a dropped or reordered pathspec would silently narrow the WIRED scope), and `reserved`
    // (the fixed bytes riding every invocation) must shrink the per-chunk budget so the WHOLE
    // command line stays bounded.
    const wideArgs = Array.from({ length: 60 }, (_, i) => `arg-${'y'.repeat(395)}-${i}`);
    const plainChunks = chunkArgs(wideArgs);
    const shrunkChunks = chunkArgs(wideArgs, { reserved: 20000 });
    expectEq(
      'chunkArgs: concatenated chunks reproduce the input in order',
      plainChunks.flat().join('|'),
      wideArgs.join('|'),
    );
    expectEq(
      'chunkArgs: chunks under a reserved budget still reproduce the input in order',
      shrunkChunks.flat().join('|'),
      wideArgs.join('|'),
    );
    /** @param {string[][]} chunks @param {number} budget @returns {boolean} */
    const chunksWithin = (chunks, budget) =>
      chunks.every((c) => c.reduce((n, a) => n + a.length, 0) <= budget);
    if (plainChunks.length >= 3 && chunksWithin(plainChunks, 8000))
      ok('chunkArgs: default chunks stay within the 8000-char variable budget');
    else bad('chunkArgs default budget', JSON.stringify(plainChunks.map((c) => c.length)));
    if (shrunkChunks.length > plainChunks.length && chunksWithin(shrunkChunks, 4000))
      ok(
        'chunkArgs: reserved=20000 shrinks each chunk to the 4000 chars left under the whole-line bound',
      );
    else bad('chunkArgs reserved budget', JSON.stringify(shrunkChunks.map((c) => c.length)));
    expectEq('chunkArgs: zero args mean zero chunks (zero git calls)', chunkArgs([]).length, 0);
    // `perArg` counts each arg's fixed argv companion into the budget (batchedGrepCounts rides a
    // '-e' flag with every needle: 3 chars each). Measured on the args' own characters alone,
    // 4000 one-char needles fit one "8000" chunk whose real interleaved footprint is ~20000
    // chars, overstating the margin the two-dimension arithmetic promises (git-io.mjs); with
    // perArg the REAL footprint (arg + companion + separators) stays within the stated budget.
    const tinyArgs = Array.from({ length: 4000 }, () => 'a');
    const perArgChunks = chunkArgs(tinyArgs, { perArg: 3 });
    expectEq(
      'chunkArgs: perArg chunks reproduce the input in order',
      perArgChunks.flat().join(''),
      tinyArgs.join(''),
    );
    if (
      perArgChunks.length > chunkArgs(tinyArgs).length &&
      // The real '-e'-interleaved footprint: needle + '-e' flag + two argv separators per arg.
      perArgChunks.every((c) => c.reduce((n, a) => n + a.length + 4, 0) <= 8001)
    )
      ok('chunkArgs: perArg keeps each chunk argv-safe with its per-arg companions counted');
    else bad('chunkArgs perArg budget', JSON.stringify(perArgChunks.map((c) => c.length)));

    // Cross-chunk merging must SUM per-needle counts (pathspec chunks are disjoint path sets):
    // the two real files sit at opposite ends of the filler list, so the define and the use land
    // in DIFFERENT pathspec chunks on the batched (`crossChunk`) and per-needle (`$crossNeedle`,
    // a non-word edge) paths alike; a merge that kept only one chunk's count would read 1 and
    // revert this correctly wired card.
    const tsFillers = Array.from(
      { length: 400 },
      (_, i) => `filler/pad-${'x'.repeat(48)}-${String(i).padStart(3, '0')}.ts`,
    );
    const cwChunkC = scaffold('cov-wired-chunked-scope', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: {
        'src/app.ts': 'export const inSrc = 1;\n',
        'liba/first.ts': 'export const crossChunk = () => null;\nexport const $crossNeedle = 1;\n',
        // nestOnce/nestWired live under liba/sub for the prefix-nesting pair below; edgeWired
        // lives in liba/subx.ts, a string-prefix SIBLING of the liba/sub dir entry, which the
        // closure must compare on segment boundaries and keep.
        'liba/sub/deep.ts': 'export const nestOnce = 1;\nexport const nestWired = () => 0;\n',
        'liba/subx.ts': 'export const edgeWired = 1;\n',
        'libz/second.ts':
          'const _c = crossChunk();\nconst _n = $crossNeedle;\nconst _w = nestWired();\nconst _e = edgeWired;\n',
      },
    });
    gitTrack(cwChunkC.dir);
    const cwChunk = run(
      'check-wired completes a ~30k-char card file scope with correct counts (exit 0)',
      'node',
      [
        cwChunkC.S('check-wired.mjs'),
        JSON.stringify({
          id: 'CHUNK-1',
          symbols: ['crossChunk', '$crossNeedle'],
          files: ['liba/first.ts', ...tsFillers, 'libz/second.ts'],
        }),
      ],
      cwChunkC.dir,
    );
    expectMatch(
      'check-wired: a define+use split across two pathspec chunks sums to 2 on the batched AND per-needle paths',
      cwChunk,
      /all 2 symbol\(s\) present \+ referenced, wired/,
    );
    // The double-count control: a card file the SRC pathspec already covers gets NO `:(literal)`
    // of its own (nor a second one for a second spelling), because a file reachable through two
    // pathspecs in two DIFFERENT chunks would count its single define twice and fake the >=2
    // floor: a dead stub passing the gate.
    const cwChunkDead = runFail(
      'a defined-once symbol cannot double count across pathspec chunks',
      'node',
      [
        cwChunkC.S('check-wired.mjs'),
        JSON.stringify({
          id: 'CHUNK-2',
          symbols: ['inSrc'],
          files: [...tsFillers, 'src/app.ts', 'src/./app.ts'],
        }),
      ],
      cwChunkC.dir,
    );
    if (cwChunkDead.status === 1 && /inSrc \(1 hit, need >=2/.test(cwChunkDead.out))
      ok(
        'check-wired: a twice-spelled card file under sourceDir still counts its define exactly once (dead stub, not a chunk-inflated fake pass)',
      );
    else
      bad('check-wired chunked double-count', `status=${cwChunkDead.status}\n${cwChunkDead.out}`);
    // The prefix-nesting control: git matches a `:(literal)` DIRECTORY pathspec against every
    // descendant, so a card carrying a dir entry PLUS a descendant file entry ('liba/sub' and
    // 'liba/sub/deep.ts') reaches one subtree through two pathspecs; with ~28k of fillers between
    // them the pair lands in DIFFERENT chunks, and without the containment closure the single
    // define of `nestOnce` (referenced nowhere in scope) would count once per chunk, sum to 2,
    // and mint a wired-pass receipt for a PROVEN dead stub.
    const cwChunkNest = runFail(
      'a dir entry plus a descendant entry split across chunks cannot double count',
      'node',
      [
        cwChunkC.S('check-wired.mjs'),
        JSON.stringify({
          id: 'CHUNK-3',
          symbols: ['nestOnce'],
          files: ['liba/sub', ...tsFillers, 'liba/sub/deep.ts'],
        }),
      ],
      cwChunkC.dir,
    );
    if (cwChunkNest.status === 1 && /nestOnce \(1 hit, need >=2/.test(cwChunkNest.out))
      ok(
        'check-wired: a dir entry + descendant card file counts the single define exactly once (dead stub, not a chunk-inflated fake pass)',
      );
    else
      bad(
        'check-wired prefix-nested double-count',
        `status=${cwChunkNest.status}\n${cwChunkNest.out}`,
      );
    // The closure's coverage control: dropping the nested descendant must LOSE nothing. nestWired
    // (defined under the dir entry, used in libz/second.ts) still clears the floor through the
    // dir pathspec alone, and edgeWired (liba/subx.ts, a string-prefix sibling the segment-wise
    // comparison must NOT read as under liba/sub) keeps its own literal and still counts its
    // define.
    const cwChunkNestWired = run(
      'a wired symbol under the dir entry still counts after the closure (exit 0)',
      'node',
      [
        cwChunkC.S('check-wired.mjs'),
        JSON.stringify({
          id: 'CHUNK-4',
          symbols: ['nestWired', 'edgeWired'],
          files: ['liba/sub', ...tsFillers, 'liba/sub/deep.ts', 'liba/subx.ts', 'libz/second.ts'],
        }),
      ],
      cwChunkC.dir,
    );
    expectMatch(
      'check-wired: the containment closure keeps dir-entry coverage and segment-boundary siblings (both symbols wired)',
      cwChunkNestWired,
      /all 2 symbol\(s\) present \+ referenced, wired/,
    );
    // The CSS batch's style scope chunks the same way: the prefix-free selector pair splits its
    // define and compound reuse across style-pathspec chunks and must still sum to 2.
    const cssFillers = Array.from(
      { length: 400 },
      (_, i) => `filler/pad-${'x'.repeat(48)}-${String(i).padStart(3, '0')}.css`,
    );
    const cwCssChunkC = scaffold('cov-wired-chunked-css', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: {
        'src/app.ts': 'export const inSrc = 1;\n',
        'liba/a.css':
          '.split-sel { color: red; }\n.buddy-sel { color: blue; }\n.buddy-sel.on { margin: 0; }\n',
        'libz/b.css': '.split-sel.on { color: green; }\n',
      },
    });
    gitTrack(cwCssChunkC.dir);
    const cwCssChunk = run(
      'the batched CSS path sums selector counts across style-pathspec chunks (exit 0)',
      'node',
      [
        cwCssChunkC.S('check-wired.mjs'),
        JSON.stringify({
          id: 'CHUNK-CSS-1',
          symbols: ['.split-sel', '.buddy-sel'],
          files: ['liba/a.css', ...cssFillers, 'libz/b.css'],
        }),
      ],
      cwCssChunkC.dir,
    );
    expectMatch(
      'check-wired: `.split-sel` (define and reuse in different style-pathspec chunks) and `.buddy-sel` both clear the floor',
      cwCssChunk,
      /all 2 symbol\(s\) present \+ referenced, wired/,
    );

    // ── (2) the exit-2 "unknown, not a pass or a stub" contract (exact numeric code).
    for (const [label, cardJson, wantSub] of /** @type {[string, string, string][]} */ ([
      [
        'no symbols reported',
        JSON.stringify({ id: 'EMPTY-1', symbols: [] }),
        'WIRED verdict is unknown',
      ],
      [
        'a malformed symbol element',
        JSON.stringify({ id: 'BAD-1', symbols: [42] }),
        'non-empty strings',
      ],
      [
        'a malformed card-json arg',
        '{not valid json',
        'check-wired: the card-json arg: not valid JSON',
      ],
      ['a non-object card-json arg', '[]', 'check-wired: the card-json arg must be a JSON object'],
      [
        'a bare-string card.symbols (not null, not an array)',
        JSON.stringify({ id: 'STR-1', symbols: 'useFoo' }),
        'is not an array (got string)',
      ],
      // The halves are chosen so BOTH miscount modes would lie: `git grep -e` splits the pattern
      // on the newline, so the batched line-scan reads 0 (a false PROVEN-stub exit 1 that reverts
      // correct work) while the per-needle direction SUMS the halves (useFoo 1 + reallyWired 2 =
      // a fake pass). The guard must preempt both with the malformed-card exit 2, rendering the
      // control character visibly (JSON.stringify) so the mangle is diagnosable.
      [
        'a newline-fused symbols element (an LLM structured-output mangle)',
        JSON.stringify({ id: 'CTRL-NL-1', symbols: ['useFoo\nreallyWired'] }),
        'contains a control character (got "useFoo\\nreallyWired")',
      ],
      [
        'a tab-carrying symbols element',
        JSON.stringify({ id: 'CTRL-TAB-1', symbols: ['use\tFoo'] }),
        'contains a control character',
      ],
      [
        'symbols: null (falls through `!= null` to the benign no-symbols path, not the non-array branch)',
        JSON.stringify({ id: 'NULL-1', symbols: null }),
        'no symbols reported',
      ],
      // An id-less card must NOT exit 0 even against a fully wired tree: exit 0 promises the
      // card's own wired-pass file was written (the receipt code-mode accept consumes), and
      // recordWiredPass no-ops on a bad id, so a green line here would wedge accept behind a
      // "run check-wired.mjs first" refusal this very command keeps green without satisfying.
      [
        'a card JSON without an id (wired symbols, but no receipt is recordable)',
        JSON.stringify({ symbols: ['reallyWired'] }),
        'has no "id"',
      ],
      [
        'a whitespace-only card id',
        JSON.stringify({ id: '   ', symbols: ['reallyWired'] }),
        'has no "id"',
      ],
    ])) {
      const r = runFail(`check-wired exit-2 case: ${label}`, 'node', [CW, cardJson], cwWiredC.dir);
      if (r.status === 2 && r.out.includes(wantSub))
        ok(`check-wired exits exactly 2 on ${label} ("${wantSub}")`);
      else bad(`check-wired exit-2 case ${label}`, `status=${r.status}\n${r.out}`);
    }
    // The id-less runs above hit a tree where their symbol IS wired, so the exact-2 exits prove
    // the id guard fired before any verdict; the earlier WIRE-1 pass file still stands (nothing
    // phantom was recorded, nothing standing was voided).
    expectEq(
      'an id-less run neither records nor voids wired-pass receipts',
      existsSync(statePath(cwWiredC.dir, WIRED_PASS_DIR, wiredPassFileName('WIRE-1'))),
      true,
    );

    // A non-git cwd makes `git grep` itself fail: abort with the exact code 2, never a clean pass.
    const cwNoGitC = scaffold('cov-nogit', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: { 'src/app.ts': 'export const present = () => null;\nconst _u = present();\n' },
    });
    const cwNoGit = runFail(
      'check-wired aborts outside a git repo',
      'node',
      [cwNoGitC.S('check-wired.mjs'), JSON.stringify({ id: 'NG-1', symbols: ['present'] })],
      cwNoGitC.dir,
    );
    if (
      cwNoGit.status === 2 &&
      cwNoGit.out.includes('`git grep` failed') &&
      cwNoGit.out.includes('not a git repository')
    )
      ok('check-wired: a non-git cwd exits with the exact code 2 (unknown, not a clean pass)');
    else bad('check-wired non-git cwd', `status=${cwNoGit.status}\n${cwNoGit.out}`);

    // A vanished/typo'd sourceDir must land in the SAME exit-2 class, and it cannot be left to
    // the git-grep error handling: modern git grep exits 1 with EMPTY stderr on a nonexistent
    // pathspec dir (byte-identical to a clean zero-match), so without the up-front dir check the
    // scope silently narrows to the card's own files and a correctly-wired symbol whose second
    // reference lives under sourceDir reads as a dead stub, bounce-reverting its card every wave.
    const cwGoneSrcC = scaffold('cov-cw-gone-src', {
      config: { ...CW_CONFIG, sourceDir: 'vanished/' },
      pkg: CW_PKG,
      src: { 'src/app.ts': 'export const present = () => null;\nconst _u = present();\n' },
    });
    gitTrack(cwGoneSrcC.dir);
    const cwGoneSrc = runFail(
      'check-wired aborts on a nonexistent sourceDir',
      'node',
      [cwGoneSrcC.S('check-wired.mjs'), JSON.stringify({ id: 'GONE-1', symbols: ['present'] })],
      cwGoneSrcC.dir,
    );
    if (cwGoneSrc.status === 2 && cwGoneSrc.out.includes('does not exist'))
      ok(
        'check-wired: a missing config.sourceDir exits exactly 2 (could-not-run), never a silent dead-stub verdict',
      );
    else bad('check-wired missing sourceDir', `status=${cwGoneSrc.status}\n${cwGoneSrc.out}`);

    // ── (2a) a CASE-TYPO'D sourceDir ("Src" over a tree spelled "src") is the missing-dir
    // wedge's nastier twin: git pathspecs match case-EXACTLY even on a case-insensitive
    // filesystem (git-io.mjs declaredDirProblem owns the verified lesson), so the grep counts 0
    // across the whole source scope, while a bare existsSync guard answered TRUE on
    // macOS/Windows and let the run through to a false PROVEN-stub exit 1 that bounce-reverted
    // the card every wave (reproduced end-to-end on APFS). The probe's case-twin search runs on
    // the REAL directory entries, so the pointed both-spellings message is PLATFORM-UNIFORM: on
    // case-sensitive Linux "Src" fails the exists side too, but the twin "src" still names the
    // typo, and the fixture pins the same exit class + message everywhere.
    const cwCaseSrcC = scaffold('cov-cw-case-src', {
      config: { ...CW_CONFIG, sourceDir: 'Src' },
      pkg: CW_PKG,
      src: { 'src/app.ts': 'export const present = () => null;\nconst _u = present();\n' },
    });
    gitTrack(cwCaseSrcC.dir);
    const cwCaseSrc = runFail(
      "check-wired aborts on a case-typo'd sourceDir",
      'node',
      [cwCaseSrcC.S('check-wired.mjs'), JSON.stringify({ id: 'CASE-1', symbols: ['present'] })],
      cwCaseSrcC.dir,
    );
    if (
      cwCaseSrc.status === 2 &&
      cwCaseSrc.out.includes('is spelled "src" in the tree') &&
      cwCaseSrc.out.includes('Gate could not run')
    )
      ok(
        "check-wired: a case-typo'd sourceDir exits exactly 2 naming both spellings, never the case-blind grep-zero dead-stub exit 1",
      );
    else bad('check-wired case-typo sourceDir', `status=${cwCaseSrc.status}\n${cwCaseSrc.out}`);

    // ── (2b) a FILE-valued sourceDir ('src/app.ts' exists, so an exists-only guard stays
    // green) wedged asymmetrically before the directory-aware probe: identifier cards passed
    // while CSS cards drew the style globs' "could not open directory ...: Not a directory"
    // and aborted with a RAW diagnostic naming `git grep` instead of the config field. Both
    // card shapes must now exit exactly 2 with the pointed config.sourceDir message
    // (platform-independent: the shape needs no case-insensitive filesystem).
    const cwFileSrcC = scaffold('cov-cw-file-src', {
      config: { ...CW_CONFIG, sourceDir: 'src/app.ts' },
      pkg: CW_PKG,
      src: {
        'src/app.ts':
          'export const present = () => null;\nconst _u = present();\nconst c = ".pill";\n',
      },
    });
    gitTrack(cwFileSrcC.dir);
    for (const [label, cardJson] of /** @type {[string, string][]} */ ([
      ['an identifier card', JSON.stringify({ id: 'FSRC-1', symbols: ['present'] })],
      ['a CSS card', JSON.stringify({ id: 'FSRC-2', symbols: ['.pill'] })],
    ])) {
      const r = runFail(
        `check-wired aborts ${label} on a file-valued sourceDir`,
        'node',
        [cwFileSrcC.S('check-wired.mjs'), cardJson],
        cwFileSrcC.dir,
      );
      if (
        r.status === 2 &&
        r.out.includes('config.sourceDir must be a directory') &&
        !r.out.includes('`git grep` failed')
      )
        ok(
          `check-wired: ${label} on a file-valued sourceDir exits exactly 2 with the pointed config message, not a raw git-grep abort (and never a pass)`,
        );
      else bad(`check-wired file-valued sourceDir (${label})`, `status=${r.status}\n${r.out}`);
    }

    // ── (2c) the guarded PCRE sniff: a stderr-bearing `git grep` failure on a plain -F -w call
    // whose message happens to match the missing-PCRE regex (here: a card scope under
    // 'pcre/blob' where blob is a FILE, drawing "could not open directory 'pcre/blob/': Not a
    // directory" with exit 1; verified against real git, which emits the warning when the
    // chunk's pathspecs share that leading directory) must abort LOUDLY as exit 2. Unguarded,
    // the sniff returned null on it and batchedGrepCounts folded the null to '' (every symbol 0:
    // a false PROVEN-stub exit 1 reverting the correctly wired symbol). The filler paths force
    // the pathspec CHUNKING so the poisoned pathspecs ride a chunk without src/ (a chunk that
    // also holds src/ finds the symbol and exits 0 with a mere warning). POSIX-only, the same
    // platform split as the git shim above: the warning's shape and exit pairing are verified
    // against POSIX git, while Windows git's directory-walk error dialect is not, and a
    // dialect miss would fail this fixture on a behavior the guard (platform-independent JS,
    // carried by the POSIX legs) does not own.
    if (GIT_SHIM_SUPPORTED) {
      const cwPcreFillers = Array.from(
        { length: 200 },
        (_, i) => `pcre/blob/pad-${'x'.repeat(48)}-${String(i).padStart(3, '0')}.ts`,
      );
      const cwPcreC = scaffold('cov-cw-pcre-sniff', {
        config: CW_CONFIG,
        pkg: CW_PKG,
        src: {
          'src/app.ts': 'export const present = () => null;\nconst _u = present();\n',
          'pcre/blob': 'a plain file whose path segment matches the missing-PCRE sniff regex\n',
        },
      });
      gitTrack(cwPcreC.dir);
      const cwPcre = runFail(
        'check-wired aborts loudly when a -F -w grep fails with pcre-matching stderr',
        'node',
        [
          cwPcreC.S('check-wired.mjs'),
          JSON.stringify({ id: 'SNIFF-1', symbols: ['present'], files: cwPcreFillers }),
        ],
        cwPcreC.dir,
      );
      if (cwPcre.status === 2 && cwPcre.out.includes('`git grep` failed'))
        ok(
          'check-wired: pcre-matching stderr on a -F -w call is the loud exit-2 abort, never a false-null all-zero dead-stub exit 1',
        );
      else bad('check-wired guarded PCRE sniff', `status=${cwPcre.status}\n${cwPcre.out}`);
    }

    // ── (3) CSS branch: isCssClass routing, the two-scope count (STYLE_SCOPE + the lookbehind-
    // guarded CSS_SOURCE_SCOPE), the PCRE BEM-sibling end-anchor, and the -F -w fallback when
    // `-P` is unavailable.
    const cwCssC = scaffold('cov-css', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: {
        'src/app.css':
          '.my-class { color: red; }\n' +
          '.my-class-extended { color: blue; }\n' +
          '.wired-class { color: green; }\n' +
          '.wired-class.active { color: purple; }\n' +
          // `.card` never appears standalone, only as the BEM sibling: the PCRE count is a real 0.
          // `-F -w` (git treats '-' as a boundary) WOULD match it inside `.card-extended`, so a
          // silent falsy-fallthrough re-run would visibly change the count from 0 to 1.
          '.card-extended { color: teal; }\n' +
          // `.gapclass` has 1 legitimate CSS hit; app.ts spells the same text in a JS string
          // literal with real word boundaries, the shape an unscoped fallback WOULD count.
          '.gapclass { color: black; }\n',
        'src/app.ts':
          'const obj = { active: true };\n' +
          'const _u = obj.active;\n' +
          "const className = '.gapclass';\n" +
          'const _c = className;\n',
      },
    });
    gitTrack(cwCssC.dir);
    const CSS = cwCssC.S('check-wired.mjs');

    const cwCssDead = runFail(
      'check-wired flags the BEM-sibling-only class',
      'node',
      [CSS, JSON.stringify({ id: 'CSS-DEAD-1', symbols: ['.my-class'] })],
      cwCssC.dir,
    );
    if (
      cwCssDead.status === 1 &&
      cwCssDead.out.includes('dead stubs') &&
      cwCssDead.out.includes('.my-class (1 hit, need >=2')
    )
      ok(
        'check-wired: `.my-class` referenced only via the BEM sibling stays a dead stub (the PCRE end-anchor rejects `.my-class-extended`)',
      );
    else bad('check-wired BEM sibling', `status=${cwCssDead.status}\n${cwCssDead.out}`);

    const cwCssWired = run(
      'check-wired passes a CSS class reused in a compound selector',
      'node',
      [CSS, JSON.stringify({ id: 'CSS-WIRE-1', symbols: ['.wired-class'] })],
      cwCssC.dir,
    );
    expectMatch(
      'check-wired: `.wired-class` (defined + compound reuse) clears the floor via the CSS branch',
      cwCssWired,
      /wired/,
    );

    // A class name matching the `obj.active` JS property-access substring counts exactly 1 hit
    // (the real compound-selector use): app.ts IS in CSS_SOURCE_SCOPE now, but its `obj.active`
    // is lookbehind-rejected. The exact-1 pin separates "correctly guarded" from "unguarded but
    // coincidentally low".
    const cwCssConfounder = runFail(
      'check-wired excludes JS property access from a CSS count',
      'node',
      [CSS, JSON.stringify({ id: 'CSS-CONFOUND-1', symbols: ['.active'] })],
      cwCssC.dir,
    );
    if (cwCssConfounder.status === 1 && cwCssConfounder.out.includes('.active (1 hit, need >=2'))
      ok(
        'check-wired: `obj.active` in a JS file does not inflate the `.active` class count (exactly 1 hit, still a dead stub)',
      );
    else
      bad('check-wired CSS confounder', `status=${cwCssConfounder.status}\n${cwCssConfounder.out}`);

    // A genuine 0-hit PCRE result reads "0 hits": `p !== null` (not truthiness), so a real 0 is
    // never silently re-run through the -F -w fallback (which would count the BEM sibling and
    // report 1).
    const cwCssPcreZero = runFail(
      'check-wired reports a genuine 0-hit PCRE count',
      'node',
      [CSS, JSON.stringify({ id: 'CSS-PCRE-ZERO-1', symbols: ['.card'] })],
      cwCssC.dir,
    );
    if (cwCssPcreZero.status === 1 && cwCssPcreZero.out.includes('.card (0 hits, need >=2'))
      ok(
        'check-wired: `.card` (declared only as the BEM sibling) reports a genuine 0 PCRE hits, not a fallback-inflated 1',
      );
    else bad('check-wired PCRE zero', `status=${cwCssPcreZero.status}\n${cwCssPcreZero.out}`);

    // The three shim-forced checks below run only where the shim can actually intercept
    // (GIT_SHIM_SUPPORTED above); on Windows they would exercise the real git's `-P` path and
    // pass or fail for the wrong reason.
    if (GIT_SHIM_SUPPORTED) {
      // With `-P` forced unavailable, the fallback counts BOTH scopes like the PCRE path: the JS
      // string literal spelling '.gapclass' is a querySelector-shaped reference, so the class
      // (stylesheet define + string reference) legitimately clears the floor.
      const cwCssFallbackUnion = run(
        'check-wired CSS fallback counts the JS string-literal reference (exit 0)',
        'node',
        [CSS, JSON.stringify({ id: 'CSS-FALLBACK-UNION-1', symbols: ['.gapclass'] })],
        cwCssC.dir,
        gitShimEnv('no-pcre'),
      );
      expectMatch(
        'check-wired: with `-P` unavailable (fake-git shim) the -F -w fallback unions the style + source scopes, so `.gapclass` passes',
        cwCssFallbackUnion,
        /wired/,
      );
      // ...while the fallback's property-access line holds WITHOUT the PCRE lookbehind: `-w`
      // rejects a match preceded by a word char, so `obj.active` counts nothing in the source
      // scope (the style-scope compound `.wired-class.active` is also `-w`-rejected, a known
      // fallback undercount: fail-safe, it can only miss a reference, never mint one).
      const cwCssFallbackProp = runFail(
        'check-wired CSS fallback still excludes JS property access',
        'node',
        [CSS, JSON.stringify({ id: 'CSS-FALLBACK-PROP-1', symbols: ['.active'] })],
        cwCssC.dir,
        gitShimEnv('no-pcre'),
      );
      if (
        cwCssFallbackProp.status === 1 &&
        cwCssFallbackProp.out.includes('.active (0 hits, need >=2')
      )
        ok(
          'check-wired: the -F -w fallback reads `obj.active` as 0 hits for `.active` (property access never counts)',
        );
      else
        bad(
          'check-wired CSS fallback property access',
          `status=${cwCssFallbackProp.status}\n${cwCssFallbackProp.out}`,
        );

      // With the same shim, a genuinely-wired class still PASSES via the fallback: the
      // PCRE-unsupported stderr sniff triggers the portable retry instead of the exit-2 abort.
      const cwCssNoPcre = run(
        'check-wired retries without PCRE instead of aborting (exit 0)',
        'node',
        [CSS, JSON.stringify({ id: 'CSS-NO-PCRE-1', symbols: ['.wired-class'] })],
        cwCssC.dir,
        gitShimEnv('no-pcre'),
      );
      expectMatch(
        'check-wired: a git without PCRE falls back to -F -w and still passes a wired CSS class',
        cwCssNoPcre,
        /wired/,
      );

      // git grep status 1 WITH non-empty stderr must abort (exit 2), never read as the legitimate
      // "0 matches" shortcut (valid only when stderr is empty).
      const cwStatus1Stderr = runFail(
        'check-wired aborts on a status-1 exit that carries stderr',
        'node',
        [CW, JSON.stringify({ id: 'STATUS1-STDERR-1', symbols: ['reallyWired'] })],
        cwWiredC.dir,
        gitShimEnv('status1-stderr'),
      );
      if (
        cwStatus1Stderr.status === 2 &&
        cwStatus1Stderr.out.includes('`git grep` failed') &&
        cwStatus1Stderr.out.includes('non-empty stderr alongside a status-1 exit')
      )
        ok(
          'check-wired: `git grep` exit 1 WITH stderr is NOT the "0 hits" shortcut; the gate aborts loudly with exit 2',
        );
      else
        bad(
          'check-wired status-1 stderr',
          `status=${cwStatus1Stderr.status}\n${cwStatus1Stderr.out}`,
        );
    }

    // styleGlobsUnder's `**` glob covers a stylesheet NESTED under a subdirectory of SRC, not
    // just one at the SRC root.
    const cwNestedCssC = scaffold('cov-css-nested', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: {
        'src/styles/nested.css':
          '.nested-class { color: teal; }\n.nested-class.active { color: coral; }\n',
      },
    });
    gitTrack(cwNestedCssC.dir);
    const cwNestedCss = run(
      'check-wired finds a nested stylesheet (exit 0)',
      'node',
      [
        cwNestedCssC.S('check-wired.mjs'),
        JSON.stringify({ id: 'CSS-NESTED-1', symbols: ['.nested-class'] }),
      ],
      cwNestedCssC.dir,
    );
    expectMatch(
      "check-wired: styleGlobsUnder's `**` glob matches src/styles/nested.css, so `.nested-class` (defined + reused) passes",
      cwNestedCss,
      /wired/,
    );

    // ── (3b) CSS-in-JS: a class can live ONLY in non-style source (defined in a styled-components/
    // emotion template literal, referenced via a querySelector string), where a style-files-only
    // scope counted 0 forever: exit 1 (PROVEN dead stub) reverting correct work every wave, with
    // no in-band escape because even the skipWired presence floor was evaluated under the same
    // scoping, making the failure message's own remediation a dead end. The count now unions the
    // style scope with the non-style source scope under the property-access lookbehind (see
    // check-wired's CSS strategy note); these pin the union AND its anti-false-positive line.
    const cwCssJsC = scaffold('cov-css-in-js', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: {
        'src/theme.ts':
          'const styles = `\n' +
          '  .cjs-live { color: red; }\n' +
          '  .cjs-dead { color: blue; }\n' +
          '`;\n' +
          "const el = document.querySelector('.cjs-live');\n" +
          'const obj = { propish: 1 };\n' +
          'const _p = obj.propish;\n' +
          'const _s = styles && el;\n',
      },
    });
    gitTrack(cwCssJsC.dir);
    const CJS = cwCssJsC.S('check-wired.mjs');
    const cwCssJsWired = run(
      'check-wired passes a genuinely wired CSS-in-JS class (exit 0)',
      'node',
      [CJS, JSON.stringify({ id: 'CJS-WIRE-1', symbols: ['.cjs-live'] })],
      cwCssJsC.dir,
    );
    expectMatch(
      'check-wired: a class living only in JS counts where it lives (template-literal define + querySelector reference = 2 hits)',
      cwCssJsWired,
      /all 1 symbol\(s\) present \+ referenced, wired/,
    );
    const cwCssJsDead = runFail(
      'check-wired still flags a defined-but-unreferenced CSS-in-JS class',
      'node',
      [CJS, JSON.stringify({ id: 'CJS-DEAD-1', symbols: ['.cjs-dead'] })],
      cwCssJsC.dir,
    );
    if (cwCssJsDead.status === 1 && /\.cjs-dead \(1 hit, need >=2/.test(cwCssJsDead.out))
      ok(
        'check-wired: the wider CSS scope does not blunt the floor: a template-literal class nothing references is still a dead stub',
      );
    else bad('check-wired CSS-in-JS dead stub', `status=${cwCssJsDead.status}\n${cwCssJsDead.out}`);
    // Two simple selectors share the batched -o -P alternation: the source scope must feed that
    // path too, and attribution must flag ONLY the dead one.
    const cwCssJsBatch = runFail(
      'the batched CSS path counts CSS-in-JS hits (only the dead selector flagged)',
      'node',
      [CJS, JSON.stringify({ id: 'CJS-BATCH-1', symbols: ['.cjs-live', '.cjs-dead'] })],
      cwCssJsC.dir,
    );
    if (
      cwCssJsBatch.status === 1 &&
      /\.cjs-dead \(1 hit, need >=2/.test(cwCssJsBatch.out) &&
      !/\.cjs-live \(/.test(cwCssJsBatch.out)
    )
      ok(
        'check-wired: the CSS batch reads CSS-in-JS occurrences (.cjs-live passes, .cjs-dead is the one stub)',
      );
    else bad('check-wired CSS-in-JS batch', `status=${cwCssJsBatch.status}\n${cwCssJsBatch.out}`);
    const cwCssJsSkip = run(
      'skipWired presence is satisfiable where a JS-only class actually lives (exit 0)',
      'node',
      [CJS, JSON.stringify({ id: 'CJS-SKIP-1', symbols: ['.cjs-dead'], skipWired: true })],
      cwCssJsC.dir,
    );
    expectMatch(
      'check-wired: skipWired on a CSS-in-JS symbol works as documented (the remediation the failure message names is no longer a dead end)',
      cwCssJsSkip,
      /wired/,
    );
    // The anti-false-positive control: a JS property access alone must never satisfy the floor,
    // or the widened scope would let a dead class ride unrelated `obj.propish` accesses through
    // the gate (the exact confounder the old style-only scoping existed to block).
    const cwCssJsProp = runFail(
      'a JS property access alone still never counts as a class reference',
      'node',
      [CJS, JSON.stringify({ id: 'CJS-PROP-1', symbols: ['.propish'] })],
      cwCssJsC.dir,
    );
    if (cwCssJsProp.status === 1 && /\.propish \(0 hits, need >=2/.test(cwCssJsProp.out))
      ok(
        'check-wired: `obj.propish` in the widened source scope reads 0 hits for `.propish` (the lookbehind holds the anti-false-positive line)',
      );
    else
      bad(
        'check-wired CSS-in-JS property access',
        `status=${cwCssJsProp.status}\n${cwCssJsProp.out}`,
      );
    if (GIT_SHIM_SUPPORTED) {
      // The union survives the no-PCRE degradation: -F -w accepts the template define (preceded
      // by whitespace) and the quoted querySelector reference (preceded by a quote).
      const cwCssJsNoPcre = run(
        'a wired CSS-in-JS class still passes when this git lacks PCRE (exit 0)',
        'node',
        [CJS, JSON.stringify({ id: 'CJS-NO-PCRE-1', symbols: ['.cjs-live'] })],
        cwCssJsC.dir,
        gitShimEnv('no-pcre'),
      );
      expectMatch(
        'check-wired: the -F -w fallback counts CSS-in-JS occurrences too',
        cwCssJsNoPcre,
        /wired/,
      );
    }

    // ── (3c) THE STYLE/SOURCE PARTITION (check-wired's partition invariant): the two summed CSS
    // scopes must exactly partition the default scope. Two coverage gaps once fell between them,
    // each reading a wired class as a PROVEN dead stub (exit 1) that reverted verified work and
    // wedged its card deterministically: (a) a stylesheet reachable only through a card
    // DIRECTORY entry (the entry's own name carries no style extension, so the old style-file
    // card filter never admitted it to the style scope, while the exclude tail still stripped it
    // from the source scope); (b) a stylesheet under sourceDir with a non-lowercase extension
    // (src/App.CSS: the old ICASE exclude stripped it from the source scope, but the exact-case
    // src glob never admitted it to the style scope).
    const cwCssPartC = scaffold('cov-css-partition', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: {
        'src/App.CSS':
          '.upper-class { color: red; }\n' +
          '.upper-dead { color: black; }\n' +
          '.upper-host.upper-dead { color: gray; }\n',
        'src/upper.ts': "const el = document.querySelector('.upper-class');\nconst _e = el;\n",
        'src/solo.css': '.solo-class { color: red; }\n',
        'liba/sub/theme.css': '.pill { color: red; }\n.pill-dead { color: blue; }\n',
        'liba/sub/widget.ts': "const el = document.querySelector('.pill');\nconst _e = el;\n",
      },
    });
    gitTrack(cwCssPartC.dir);
    const CWPART = cwCssPartC.S('check-wired.mjs');
    // (a) the reviewer's exact repro shape: `.pill` is defined in a stylesheet whose ONLY route
    // into the default scope is the card's dir entry, and referenced in source under the same
    // entry. The dir entry's styleGlobsUnder globs must count the define, or the class reads
    // 1 hit (the querySelector reference alone) and the card bounce-reverts every wave; before
    // the partition fix this exact card exited 1 while the same tree with the files listed
    // individually exited 0.
    const cwCssPartDirWired = run(
      'a stylesheet reachable only through a card DIR entry counts in the style scope (exit 0)',
      'node',
      [
        CWPART,
        JSON.stringify({
          id: 'CSSPART-DIR-1',
          symbols: ['.pill'],
          files: ['liba/sub', 'liba/sub/widget.ts'],
        }),
      ],
      cwCssPartC.dir,
    );
    expectMatch(
      'check-wired: `.pill` (defined under the card dir entry, referenced beside it) clears the floor through the per-entry style globs',
      cwCssPartDirWired,
      /all 1 symbol\(s\) present \+ referenced, wired/,
    );
    // ...while the widened dir-entry coverage does not blunt the floor: defined-but-unreferenced
    // under the same entry is still exactly 1 hit, a dead stub.
    const cwCssPartDirDead = runFail(
      'a defined-but-unreferenced class under the card DIR entry is still a dead stub',
      'node',
      [
        CWPART,
        JSON.stringify({
          id: 'CSSPART-DIR-2',
          symbols: ['.pill-dead'],
          files: ['liba/sub', 'liba/sub/widget.ts'],
        }),
      ],
      cwCssPartC.dir,
    );
    if (cwCssPartDirDead.status === 1 && /\.pill-dead \(1 hit, need >=2/.test(cwCssPartDirDead.out))
      ok(
        'check-wired: `.pill-dead` under the dir entry reads exactly 1 hit (dead stub, not a glob-inflated pass)',
      );
    else
      bad(
        'check-wired partition dir-entry dead stub',
        `status=${cwCssPartDirDead.status}\n${cwCssPartDirDead.out}`,
      );
    // The batched -o -P path takes the same partitioned scopes: two simple selectors share one
    // alternation, and only the dead one may be flagged.
    const cwCssPartBatch = runFail(
      'the batched CSS path reads the dir-entry style globs (only the dead selector flagged)',
      'node',
      [
        CWPART,
        JSON.stringify({
          id: 'CSSPART-BATCH-1',
          symbols: ['.pill', '.pill-dead'],
          files: ['liba/sub', 'liba/sub/widget.ts'],
        }),
      ],
      cwCssPartC.dir,
    );
    if (
      cwCssPartBatch.status === 1 &&
      /\.pill-dead \(1 hit, need >=2/.test(cwCssPartBatch.out) &&
      !/\.pill \(/.test(cwCssPartBatch.out)
    )
      ok(
        'check-wired: the CSS batch counts the dir-entry stylesheet (.pill passes, .pill-dead is the one stub)',
      );
    else
      bad('check-wired partition batch', `status=${cwCssPartBatch.status}\n${cwCssPartBatch.out}`);
    // (b) the non-lowercase extension: src/App.CSS is missed by the exact-case src glob AND left
    // in the source scope by the exact-case exclude tail, so its plain selectors count there
    // under the property-access lookbehind. This leg pins the ACCEPTED-UNDERCOUNT design: the
    // stylesheet counts on the SOURCE side (define + querySelector reference = 2, wired), where
    // the old icase exclude read the same card as a 1-hit dead stub because App.CSS fell out of
    // both scopes.
    const cwCssPartUpper = run(
      'a stylesheet with a non-lowercase extension counts via the source scope (exit 0)',
      'node',
      [CWPART, JSON.stringify({ id: 'CSSPART-UP-1', symbols: ['.upper-class'] })],
      cwCssPartC.dir,
    );
    expectMatch(
      'check-wired: `.upper-class` (defined in src/App.CSS, referenced in src/upper.ts) clears the floor on the source side',
      cwCssPartUpper,
      /all 1 symbol\(s\) present \+ referenced, wired/,
    );
    // The undercount half of that design, pinned exactly: inside App.CSS the compound reuse
    // `.upper-host.upper-dead` is lookbehind-rejected (`.upper-dead` is preceded by a word
    // char), so `.upper-dead` reads only its plain define: 1 hit, fail-safe (a lowercase
    // stylesheet's bare-terminator style count would read the compound too). It can only miss a
    // reference, never mint one, and 1 is strictly better than the previous both-scopes ZERO.
    const cwCssPartUnder = runFail(
      'the accepted undercount: a compound reuse inside the non-lowercase stylesheet does not count',
      'node',
      [CWPART, JSON.stringify({ id: 'CSSPART-UP-2', symbols: ['.upper-dead'] })],
      cwCssPartC.dir,
    );
    if (cwCssPartUnder.status === 1 && /\.upper-dead \(1 hit, need >=2/.test(cwCssPartUnder.out))
      ok(
        'check-wired: `.upper-dead` in src/App.CSS reads exactly 1 hit (the compound spelling is lookbehind-rejected: documented fail-safe undercount)',
      );
    else
      bad(
        'check-wired partition undercount pin',
        `status=${cwCssPartUnder.status}\n${cwCssPartUnder.out}`,
      );
    // The no-double-count control, with ~30k of filler card files so the two routes would land
    // in DIFFERENT pathspec chunks (inside one invocation git unions pathspecs and can never
    // double count, so only a chunk split gives this control teeth): a class defined ONCE in a
    // stylesheet reachable BOTH through the src glob and a card listing (twice-spelled) must
    // count exactly once, or a dead selector would fake the >=2 floor.
    const cwCssPartOnce = runFail(
      'a stylesheet reachable via the src glob AND a card listing counts its define exactly once',
      'node',
      [
        CWPART,
        JSON.stringify({
          id: 'CSSPART-ONCE-1',
          symbols: ['.solo-class'],
          files: ['src/solo.css', ...cssFillers, 'src/./solo.css'],
        }),
      ],
      cwCssPartC.dir,
    );
    if (cwCssPartOnce.status === 1 && /\.solo-class \(1 hit, need >=2/.test(cwCssPartOnce.out))
      ok(
        'check-wired: `.solo-class` (src glob route + twice-spelled card listing, chunk-split) is exactly 1 hit, never a chunk-inflated pass',
      );
    else
      bad(
        'check-wired partition src double-count',
        `status=${cwCssPartOnce.status}\n${cwCssPartOnce.out}`,
      );
    // Same control for the dir-entry route: the dir entry's globs plus a card-listed descendant
    // stylesheet split across chunks must still count the single define once (maximalPaths keeps
    // only the ancestor, so the glob route is the ONLY route).
    const cwCssPartNest = runFail(
      'a dir entry plus its card-listed descendant stylesheet cannot double count across chunks',
      'node',
      [
        CWPART,
        JSON.stringify({
          id: 'CSSPART-NEST-1',
          symbols: ['.pill-dead'],
          files: ['liba/sub', ...cssFillers, 'liba/sub/theme.css'],
        }),
      ],
      cwCssPartC.dir,
    );
    if (cwCssPartNest.status === 1 && /\.pill-dead \(1 hit, need >=2/.test(cwCssPartNest.out))
      ok(
        'check-wired: the dir-entry glob route + a descendant card listing reads exactly 1 hit for the defined-once class',
      );
    else
      bad(
        'check-wired partition dir double-count',
        `status=${cwCssPartNest.status}\n${cwCssPartNest.out}`,
      );
    if (GIT_SHIM_SUPPORTED) {
      // The -F -w fallback takes the same partitioned scopes: the dir-entry shape must survive
      // a git without PCRE.
      const cwCssPartNoPcre = run(
        'the dir-entry stylesheet still counts when this git lacks PCRE (exit 0)',
        'node',
        [
          CWPART,
          JSON.stringify({
            id: 'CSSPART-NO-PCRE-1',
            symbols: ['.pill'],
            files: ['liba/sub', 'liba/sub/widget.ts'],
          }),
        ],
        cwCssPartC.dir,
        gitShimEnv('no-pcre'),
      );
      expectMatch(
        'check-wired: the -F -w fallback counts the dir-entry style globs too',
        cwCssPartNoPcre,
        /wired/,
      );
    }

    // ── (3d) BRACKET-DIR PATHSPEC ESCAPING: a card dir entry may carry wildmatch specials
    // ('app/[locale]'-style route dirs pass assertContentionPath by design), and every pathspec
    // built from it must match it as the LITERAL directory it names. Interpolated raw into the
    // per-entry style globs, the bracket dir was a live character class missing in BOTH
    // directions: stylesheets under the REAL dir fell out of both summed scopes (the raw glob
    // missed them while the exclude tail still stripped them from the source side), reading a
    // wired class as a 0-hit PROVEN dead stub reverted every wave, while single-char sibling
    // paths ('app/l') WERE matched, counting files outside the default scope toward the floor.
    const cwBracketC = scaffold('cov-wired-bracket-dir', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: {
        'src/app.ts': 'export const inSrc = 1;\n',
        'app/[locale]/theme.css': '.hero { color: red; }\n.hero-dead { color: black; }\n',
        'app/[locale]/glow.css': '.hero.on { color: gold; }\n',
        // The decoy: OUTSIDE the default scope (not under src/, not card-listed) but inside the
        // raw glob's accidental character-class reach. `.ghost` lives ONLY here, twice, so any
        // count above 0 proves the scope leaked onto the sibling dir.
        'app/l/other.css': '.ghost { color: blue; }\n.ghost.on { color: cyan; }\n',
      },
    });
    gitTrack(cwBracketC.dir);
    const CWBRACKET = cwBracketC.S('check-wired.mjs');
    // Coverage direction, per-needle path (one selector never batches): defined in theme.css and
    // reused in a second stylesheet under the same bracket dir. Before the escape this exact card
    // read 0 hits (a false PROVEN dead stub).
    const cwBracketWired = run(
      'a stylesheet under a bracket-bearing card dir entry counts (exit 0)',
      'node',
      [CWBRACKET, JSON.stringify({ id: 'BRACKET-1', symbols: ['.hero'], files: ['app/[locale]'] })],
      cwBracketC.dir,
    );
    expectMatch(
      'check-wired: `.hero` (defined + reused under the card dir entry `app/[locale]`) clears the floor through the escaped style globs',
      cwBracketWired,
      /all 1 symbol\(s\) present \+ referenced, wired/,
    );
    // ...and the widened literal coverage does not blunt the floor: the same tree with the class
    // referenced nowhere is still a dead stub. The batched -o -P path takes the same escaped
    // globs: two simple selectors share one alternation, and only the dead one may be flagged.
    const cwBracketBatch = runFail(
      'the batched CSS path reads the escaped bracket-dir globs (only the dead selector flagged)',
      'node',
      [
        CWBRACKET,
        JSON.stringify({
          id: 'BRACKET-2',
          symbols: ['.hero', '.hero-dead'],
          files: ['app/[locale]'],
        }),
      ],
      cwBracketC.dir,
    );
    if (
      cwBracketBatch.status === 1 &&
      /\.hero-dead \(1 hit, need >=2/.test(cwBracketBatch.out) &&
      !/\.hero \(/.test(cwBracketBatch.out)
    )
      ok(
        'check-wired: the CSS batch counts the bracket-dir stylesheets (.hero passes, .hero-dead is the one stub)',
      );
    else
      bad(
        'check-wired bracket-dir batch',
        `status=${cwBracketBatch.status}\n${cwBracketBatch.out}`,
      );
    // Leak direction: `.ghost` lives only in the decoy `app/l/other.css`, which no pathspec of
    // this card may reach; the raw character class read it as 2 hits and minted a wired pass for
    // a symbol the scope never contained.
    const cwBracketLeak = runFail(
      'a class living only under a single-char sibling dir counts ZERO through the bracket entry',
      'node',
      [
        CWBRACKET,
        JSON.stringify({ id: 'BRACKET-3', symbols: ['.ghost'], files: ['app/[locale]'] }),
      ],
      cwBracketC.dir,
    );
    if (cwBracketLeak.status === 1 && /\.ghost \(0 hits, need >=2/.test(cwBracketLeak.out))
      ok(
        'check-wired: `.ghost` (only in the decoy app/l/other.css) reads 0 hits, never a class-leaked pass',
      );
    else
      bad('check-wired bracket-dir leak', `status=${cwBracketLeak.status}\n${cwBracketLeak.out}`);
    if (GIT_SHIM_SUPPORTED) {
      // The -F -w fallback takes the same escaped globs: the bracket-dir shape must survive a
      // git without PCRE.
      const cwBracketNoPcre = run(
        'the bracket-dir stylesheet still counts when this git lacks PCRE (exit 0)',
        'node',
        [
          CWBRACKET,
          JSON.stringify({ id: 'BRACKET-NO-PCRE-1', symbols: ['.hero'], files: ['app/[locale]'] }),
        ],
        cwBracketC.dir,
        gitShimEnv('no-pcre'),
      );
      expectMatch(
        'check-wired: the -F -w fallback counts the escaped bracket-dir globs too',
        cwBracketNoPcre,
        /wired/,
      );
    }
    // The same hole from the OTHER interpolation site: sourceDir itself may be the bracket dir,
    // riding DEFAULT_SCOPE as a pathspec and styleGlobsUnder as a glob prefix. Raw, the plain
    // pathspec's wildcard fallback also matched single-char SIBLING paths in the class (git's
    // literal leading-directory match covered the real subtree, so only the leak direction was
    // live there); `:(literal)` magic neutralizes it.
    const cwBracketSrcC = scaffold('cov-wired-bracket-src', {
      config: codeConfig('cw-bracket-src', { sourceDir: 'app/[locale]', gates: { test: 'true' } }),
      pkg: CW_PKG,
      src: {
        'app/[locale]/theme.css': '.hero { color: red; }\n',
        'app/[locale]/glow.css': '.hero.on { color: gold; }\n',
        // A sibling FILE the raw class matches ('app/o': 'o' is in the class [locale]); the
        // identifier lives only here, twice, so any count above 0 proves the leak.
        'app/o': 'ghostToken ghostToken\n',
      },
    });
    gitTrack(cwBracketSrcC.dir);
    const cwBracketSrcWired = run(
      'a bracket-bearing sourceDir counts its own stylesheets (exit 0)',
      'node',
      [
        cwBracketSrcC.S('check-wired.mjs'),
        JSON.stringify({ id: 'BRACKET-SRC-1', symbols: ['.hero'] }),
      ],
      cwBracketSrcC.dir,
    );
    expectMatch(
      'check-wired: `.hero` under sourceDir `app/[locale]` clears the floor through the escaped src style globs',
      cwBracketSrcWired,
      /all 1 symbol\(s\) present \+ referenced, wired/,
    );
    const cwBracketSrcLeak = runFail(
      'an identifier living only in a single-char sibling file counts ZERO under the literal src pathspec',
      'node',
      [
        cwBracketSrcC.S('check-wired.mjs'),
        JSON.stringify({ id: 'BRACKET-SRC-2', symbols: ['ghostToken'] }),
      ],
      cwBracketSrcC.dir,
    );
    if (cwBracketSrcLeak.status === 1 && /ghostToken \(0 hits, need >=2/.test(cwBracketSrcLeak.out))
      ok(
        'check-wired: `ghostToken` (only in the sibling file app/o) reads 0 hits under `:(literal)` sourceDir, never a wildcard-fallback pass',
      );
    else
      bad(
        'check-wired bracket-src leak',
        `status=${cwBracketSrcLeak.status}\n${cwBracketSrcLeak.out}`,
      );

    // ── (4) skipWired relaxes the floor to mere presence and never excuses absence; only the
    // exact boolean true relaxes it.
    for (const [
      label,
      cardJson,
      wantStatus,
      wantSub,
    ] of /** @type {[string, string, number, string][]} */ ([
      [
        'skipWired still fails a wholly-absent (0-hit) symbol',
        JSON.stringify({ id: 'SKIP-ZERO-1', symbols: ['neverExistsAnywhere'], skipWired: true }),
        1,
        'neverExistsAnywhere (0 hits, need >=',
      ],
      [
        'skipWired relaxes a 1-hit (defined-only) symbol to a pass',
        JSON.stringify({ id: 'SKIP-ONE-1', symbols: ['useFoo'], skipWired: true }),
        0,
        'wired',
      ],
      [
        'skipWired: "true" (a truthy non-boolean) does NOT relax the floor (`=== true` is strict)',
        JSON.stringify({ id: 'SKIP-STR-1', symbols: ['useFoo'], skipWired: 'true' }),
        1,
        'useFoo (1 hit, need >=2',
      ],
      [
        'skipWired permits an explicit reviewed no-symbols skip',
        JSON.stringify({ id: 'SKIP-1', symbols: [], skipWired: true }),
        0,
        'explicitly skipped',
      ],
    ])) {
      if (wantStatus === 0) {
        const out = run(
          `check-wired skipWired case (exit 0): ${label}`,
          'node',
          [CW, cardJson],
          cwWiredC.dir,
        );
        if (out.includes(wantSub)) ok(`check-wired: ${label}`);
        else bad(`check-wired skipWired ${label}`, out);
      } else {
        const r = runFail(
          `check-wired skipWired case: ${label}`,
          'node',
          [CW, cardJson],
          cwWiredC.dir,
        );
        if (r.status === wantStatus && r.out.includes(wantSub)) ok(`check-wired: ${label}`);
        else bad(`check-wired skipWired ${label}`, `status=${r.status}\n${r.out}`);
      }
    }

    // ── (5) single-char identifiers are definable like any other: the grep is `-F -w`
    // word-anchored, so a one-char needle matches only the standalone token (never a Set/useState
    // substring), and the >=2 reference floor applies. A defined-once single-char export is
    // exactly the dead stub the gate exists to catch; a referenced one clears the floor.
    const cwSingleCharC = scaffold('cov-singlechar', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: { 'src/app.ts': 'const x = 1;\n' },
    });
    gitTrack(cwSingleCharC.dir);
    const cwSingleCharDead = runFail(
      'check-wired flags a defined-once single-char symbol as a dead stub (exit 1)',
      'node',
      [cwSingleCharC.S('check-wired.mjs'), JSON.stringify({ id: 'SINGLE-1', symbols: ['x'] })],
      cwSingleCharC.dir,
    );
    if (cwSingleCharDead.status === 1 && cwSingleCharDead.out.includes('UNWIRED'))
      ok('check-wired: a single-char symbol gets the same >=2 reference floor (1 hit = dead stub)');
    else
      bad(
        'check-wired single-char floor',
        `status=${cwSingleCharDead.status}\n${cwSingleCharDead.out}`,
      );
    const cwSingleCharWiredC = scaffold('cov-singlechar-wired', {
      config: CW_CONFIG,
      pkg: CW_PKG,
      src: { 'src/app.ts': 'const x = 1;\nconsole.log(x);\n' },
    });
    gitTrack(cwSingleCharWiredC.dir);
    const cwSingleCharWired = run(
      'check-wired passes a referenced single-char symbol (exit 0)',
      'node',
      [cwSingleCharWiredC.S('check-wired.mjs'), JSON.stringify({ id: 'SINGLE-2', symbols: ['x'] })],
      cwSingleCharWiredC.dir,
    );
    expectMatch(
      'check-wired: a defined-and-referenced single-char symbol clears the floor',
      cwSingleCharWired,
      /wired/,
    );

    // ── (6) runGrep runs in REPO, not process.cwd(): invoked from a nested subdirectory it must
    // still find the wired symbol.
    const cwFromNested = run(
      'check-wired resolves REPO from a nested cwd (exit 0)',
      'node',
      [CW, JSON.stringify({ id: 'CWD-1', symbols: ['reallyWired'] })],
      statePath(cwWiredC.dir, 'waves'),
    );
    expectMatch(
      'check-wired: a cwd other than REPO still finds the symbol (runGrep uses cwd: REPO)',
      cwFromNested,
      /wired/,
    );

    // ── (7) the wired-pass receipts: every exit-0 path writes the card's own file under
    // <stateDir>/wired-pass/ (the per-card receipt code-mode accept requires), disjoint per card
    // so sibling runs can never clobber each other; each carries the cardId echo and the
    // working-tree hash accept matches against the gate verdict's.
    /** @param {string} id @returns {string} */
    const cwReceiptPath = (id) => statePath(cwWiredC.dir, WIRED_PASS_DIR, wiredPassFileName(id));
    if (['WIRE-1', 'SKIP-ONE-1', 'SKIP-1', 'CWD-1'].every((id) => existsSync(cwReceiptPath(id))))
      ok(
        'check-wired records every exit-0 card (pass and reviewed-skip alike) as its own wired-pass file',
      );
    else bad('check-wired wired-pass receipts', readdirSync(statePath(cwWiredC.dir)).join(', '));
    const cwWireReceipt = readJson(cwReceiptPath('WIRE-1'));
    if (cwWireReceipt.cardId === 'WIRE-1' && /^[0-9a-f]{40}$/.test(String(cwWireReceipt.tree)))
      ok('a wired-pass receipt carries the cardId echo and the working-tree hash it vouches for');
    else bad('check-wired wired-pass receipt shape', JSON.stringify(cwWireReceipt));
    expectEq(
      'a failing check-wired run records no wired-pass file',
      existsSync(cwReceiptPath('SUB-1')),
      false,
    );
  });

  // ================================ BLOCK: verify-gates ================================
  await block('verify-gates', async () => {
    // The code-mode keep/revert verdict: gateCmd(resolveVerdictGates(CONFIG)) run at REPO, exit
    // code as the signal, plus the gate-verdict.json receipt accept consumes. Consumers whose run
    // reaches a green/red verdict get a gitInitCommit baseline: the receipt stamps the
    // working-tree hash, which needs a resolvable HEAD (the engine's own initial-commit
    // precondition); the could-not-run exits write no receipt and need none.

    // ── VG-1 empty-gates guard: gates:{} with verifyGates unset resolves the verdict source to a
    // present-but-empty map (the DEFAULT_GATES floor fires only when BOTH maps are absent), so
    // gateCmd joins to '' and the `if (!cmd)` guard fires before any shell runs. It exits 2
    // (could-not-run/UNKNOWN), NOT 1: no gate ran, so the component was never proven red, and exit 1
    // would revert correctly-fixed work over a gate-config typo. A stale receipt is invalidated up
    // front, so a run that ends without a verdict can never leave a prior pass behind.
    const vgEmptyC = scaffold('cov-vg-empty', {
      config: codeConfig('vge', { gates: {} }),
      pkg: { name: 'vge', bin: { vge: './vge.js' } },
    });
    const vgEmptyReceipt = statePath(vgEmptyC.dir, GATE_VERDICT_FILE);
    writeFileSync(
      vgEmptyReceipt,
      JSON.stringify({ cardIds: ['X-1'], pass: true, at: 'stale' }) + '\n',
    );
    const vgEmpty = runFail(
      'verify-gates empty-gates guard fires',
      'node',
      [vgEmptyC.S('verify-gates.mjs'), JSON.stringify(['X-1'])],
      vgEmptyC.dir,
    );
    if (
      vgEmpty.status === 2 &&
      vgEmpty.out.includes('no gate commands to run') &&
      vgEmpty.out.includes('the verdict is UNKNOWN')
    )
      ok(
        'verify-gates: gates:{} + no verifyGates exits 2 (could-not-run/UNKNOWN) with "no gate commands to run ... the verdict is UNKNOWN"',
      );
    else bad('verify-gates empty-gates guard', `status=${vgEmpty.status}\n${vgEmpty.out}`);
    expectEq(
      'a run that reaches no verdict leaves NO gate-verdict.json (the stale receipt is invalidated up front)',
      existsSync(vgEmptyReceipt),
      false,
    );

    // ── VG-1a --baseline could-not-run: the baseline form shares the whole exit-2 taxonomy, and
    // every such shape writes NOTHING (a baseline that could not run proves nothing about BASE,
    // so claim must keep refusing) while a stale baseline-green.json is still invalidated up
    // front (a previous wave's green must not vouch for a BASE this run failed to prove). The
    // empty-gates guard is the cheapest shape (it exits before any shell); the signal-death arm
    // below re-runs a mid-suite shape under --baseline. The green producer, the red exit-1, and
    // the claim consumer live in selftest-flow's baseline-receipt block.
    const vgEmptyBaseline = statePath(vgEmptyC.dir, BASELINE_GREEN_FILE);
    writeFileSync(vgEmptyBaseline, JSON.stringify({ tree: 'stale', at: 'stale' }) + '\n');
    const vgEmptyBl = runFail(
      'verify-gates --baseline hits the same empty-gates could-not-run guard',
      'node',
      [vgEmptyC.S('verify-gates.mjs'), '--baseline'],
      vgEmptyC.dir,
    );
    if (
      vgEmptyBl.status === 2 &&
      vgEmptyBl.out.includes('baseline: no gate commands to run') &&
      vgEmptyBl.out.includes('the verdict is UNKNOWN')
    )
      ok(
        'verify-gates: --baseline with no gate commands exits 2 (could-not-run/UNKNOWN), never a red or a green',
      );
    else
      bad(
        'verify-gates --baseline empty-gates guard',
        `status=${vgEmptyBl.status}\n${vgEmptyBl.out}`,
      );
    expectEq(
      'a could-not-run --baseline writes no baseline receipt (the stale green is invalidated up front)',
      existsSync(vgEmptyBaseline),
      false,
    );

    // ── VG-1b arg-shape guard: a valid-JSON-but-non-array cardIds arg (or non-string members,
    // or an EMPTY array: a locked component always carries at least one id) exits 2 BEFORE any
    // gate runs. Coercing to [] would burn a full green suite and then write a cardIds:[]
    // receipt that wave-state accept refuses against the locked component: a confusing receipt
    // mismatch instead of this pointed line. A MISSING arg is the same class (cli.mjs
    // parseJsonArg owns that refusal): defaulting it to '[]' once ran the whole suite for a
    // receipt nothing could consume.
    const vgShape = runFail(
      'verify-gates rejects a non-array cardIds arg before running gates',
      'node',
      [vgEmptyC.S('verify-gates.mjs'), JSON.stringify({ ids: ['X-1'] })],
      vgEmptyC.dir,
    );
    if (
      vgShape.status === 2 &&
      vgShape.out.includes('must be a non-empty JSON array of unique, non-empty card id strings')
    )
      ok(
        'verify-gates: a wrong-shape cardIds arg exits 2 (UNKNOWN, the gate never ran), never a coerced run',
      );
    else bad('verify-gates arg-shape guard', `status=${vgShape.status}\n${vgShape.out}`);
    const vgEmptyIds = runFail(
      'verify-gates rejects an empty cardIds array before running gates',
      'node',
      [vgEmptyC.S('verify-gates.mjs'), '[]'],
      vgEmptyC.dir,
    );
    if (
      vgEmptyIds.status === 2 &&
      vgEmptyIds.out.includes('must be a non-empty JSON array of unique, non-empty card id strings')
    )
      ok('verify-gates: cardIds [] exits 2 before any gate runs (no wasted suite, no [] receipt)');
    else bad('verify-gates empty-cardIds guard', `status=${vgEmptyIds.status}\n${vgEmptyIds.out}`);
    const vgNoArg = runFail(
      'verify-gates rejects a missing cardIds arg before running gates',
      'node',
      [vgEmptyC.S('verify-gates.mjs')],
      vgEmptyC.dir,
    );
    if (vgNoArg.status === 2 && vgNoArg.out.includes('missing'))
      ok('verify-gates: a forgotten cardIds arg exits 2 with a pointed missing-arg line');
    else bad('verify-gates missing-arg guard', `status=${vgNoArg.status}\n${vgNoArg.out}`);

    // ── VG-1c signal death: a suite killed by a signal (spawn's exit event reports status null
    // plus the signal: an OOM-reaped test runner, a crashed shell) never ran to completion, so it maps
    // to exit 2 (could-not-run/UNKNOWN) like the timeout, NEVER the proven-RED exit 1 whose
    // remediation reverts a correctly-fixed component. No red receipt may be written either.
    // POSIX-only: Windows has no POSIX signals, so a SIGKILL there surfaces as a numeric exit
    // status and the branch under test is unreachable; the POSIX CI legs carry this coverage.
    if (process.platform !== 'win32') {
      const vgSigC = scaffold('cov-vg-signal', {
        config: codeConfig('vgs', { gates: { test: 'node -e "process.kill(process.pid, 9)"' } }),
        pkg: { name: 'vgs', bin: { vgs: './vgs.js' } },
      });
      const vgSig = runFail(
        'verify-gates signal-death guard fires',
        'node',
        [vgSigC.S('verify-gates.mjs'), JSON.stringify(['SIG-1'])],
        vgSigC.dir,
      );
      if (
        vgSig.status === 2 &&
        vgSig.out.includes('terminated by a signal') &&
        vgSig.out.includes('the verdict is UNKNOWN')
      )
        ok(
          'verify-gates: a SIGKILLed suite exits 2 (could-not-run/UNKNOWN), never the proven-RED revert verdict',
        );
      else bad('verify-gates signal death', `status=${vgSig.status}\n${vgSig.out}`);
      expectEq(
        'a signal-killed run leaves NO gate-verdict.json (no red receipt for a run that proved nothing)',
        existsSync(statePath(vgSigC.dir, GATE_VERDICT_FILE)),
        false,
      );
      // The same suite under --baseline: a mid-suite could-not-run shape must land in the
      // identical exit-2 class and leave no baseline receipt (VG-1a pins the pre-shell shape).
      const vgSigBl = runFail(
        'verify-gates --baseline maps a signal-killed suite to could-not-run',
        'node',
        [vgSigC.S('verify-gates.mjs'), '--baseline'],
        vgSigC.dir,
      );
      if (
        vgSigBl.status === 2 &&
        vgSigBl.out.includes('baseline: gate suite was terminated by a signal') &&
        vgSigBl.out.includes('the verdict is UNKNOWN')
      )
        ok('verify-gates: a SIGKILLed --baseline suite exits 2 and proves nothing');
      else bad('verify-gates --baseline signal death', `status=${vgSigBl.status}\n${vgSigBl.out}`);
      expectEq(
        'the signal-killed --baseline run leaves NO baseline-green.json',
        existsSync(statePath(vgSigC.dir, BASELINE_GREEN_FILE)),
        false,
      );

      // ── VG-1d signal death, forked-shell shape: VG-1c's single command lets the shell exec it,
      // so the kill lands on the direct child and Node reports status null + signal. A COMPOUND
      // gate forces the shell to fork, and a forked shell SURVIVES its child's signal death,
      // reporting the POSIX 128+N convention (status 137, signal null) - the shape Linux CI sees
      // for VG-1c and the true shape of an OOM-reaped runner under any forking shell. That must
      // land in the same could-not-run/UNKNOWN class, never proven-RED: a plain status!==0 read
      // here once reverted possibly-correct components on OOM kills (caught on the Linux legs).
      const vgSigShC = scaffold('cov-vg-signal-shell', {
        config: codeConfig('vgss', {
          gates: { test: 'node -e "process.kill(process.pid, 9)" && exit 0' },
        }),
        pkg: { name: 'vgss', bin: { vgss: './vgss.js' } },
      });
      const vgSigSh = runFail(
        'verify-gates forked-shell signal-death guard fires',
        'node',
        [vgSigShC.S('verify-gates.mjs'), JSON.stringify(['SIG-1'])],
        vgSigShC.dir,
      );
      if (
        vgSigSh.status === 2 &&
        vgSigSh.out.includes('terminated by a signal') &&
        vgSigSh.out.includes('128+N') &&
        vgSigSh.out.includes('the verdict is UNKNOWN')
      )
        ok(
          'verify-gates: a shell-reported signal death (exit 137, the 128+N band) exits 2 (UNKNOWN), never the proven-RED revert verdict',
        );
      else
        bad('verify-gates forked-shell signal death', `status=${vgSigSh.status}\n${vgSigSh.out}`);
      expectEq(
        'a shell-reported signal death leaves NO gate-verdict.json (no red receipt for a run that proved nothing)',
        existsSync(statePath(vgSigShC.dir, GATE_VERDICT_FILE)),
        false,
      );
    }

    // ── VG-1e gate command not found: POSIX shells reserve exit 127 for "the command was not
    // found", so a typo'd or missing gate command is a CONFIG defect, not a suite that provably
    // ran red: 127 maps to exit 2 (could-not-run/UNKNOWN), never the proven-RED exit 1 whose
    // remediation irreversibly reverts correct work. The stale pass:true receipt pre-seed proves
    // BOTH the up-front invalidation and what this path writes (POSIX: no new receipt; a red
    // receipt for a run that proved nothing would be as wrong as the revert). win32 diverges,
    // pinned by its own branch below: 9009 is only cmd.exe's ERRORLEVEL for not-recognized, and
    // through node's shell spawn (cmd /d /s /c) windows-latest CI observed cmd itself exiting a
    // generic 1 for a not-found command, byte-identical to a red suite, so the taxonomy cannot
    // rescue that shape (1 must stay PROVEN-RED) and the protection is POSIX-first. The win32
    // branch accepts EITHER documented shape (9009 -> exit 2 when it surfaces, plain 1 -> red
    // with a pass:false receipt) and rejects everything else (a crash, exit 0, a raw stack), so
    // a future cmd.exe that starts surfacing 9009 stays green while any third shape fails loud.
    const vgNfC = scaffold('cov-vg-notfound', {
      config: codeConfig('vgnf', { gates: { test: 'cc-autopilot-selftest-no-such-cmd-31337' } }),
      pkg: { name: 'vgnf', bin: { vgnf: './vgnf.js' } },
    });
    // The win32 arm's generic-1 shape ends PROVEN-RED with a receipt, so it needs the baseline.
    gitInitCommit(vgNfC.dir);
    const vgNfReceipt = statePath(vgNfC.dir, GATE_VERDICT_FILE);
    writeFileSync(
      vgNfReceipt,
      JSON.stringify({ cardIds: ['NF-1'], pass: true, at: 'stale' }) + '\n',
    );
    const vgNf = runFail(
      'verify-gates not-found gate command fires the could-not-run guard',
      'node',
      [vgNfC.S('verify-gates.mjs'), JSON.stringify(['NF-1'])],
      vgNfC.dir,
    );
    const vgNfUnknown =
      vgNf.status === 2 &&
      vgNf.out.includes('could not be run') &&
      vgNf.out.includes('the verdict is UNKNOWN');
    if (process.platform !== 'win32') {
      if (vgNfUnknown)
        ok(
          'verify-gates: a not-found gate command (sh 127) exits 2 (could-not-run/UNKNOWN), never the proven-RED revert verdict',
        );
      else bad('verify-gates not-found gate command', `status=${vgNf.status}\n${vgNf.out}`);
      expectEq(
        'a not-found gate command leaves NO gate-verdict.json (stale pass invalidated, no new receipt written)',
        existsSync(vgNfReceipt),
        false,
      );
    } else {
      // Both documented win32 shapes (comment above): cmd surfacing 9009 lands in the
      // could-not-run class like POSIX 127; cmd's observed generic exit 1 is indistinguishable
      // from a red suite and must land on the PROVEN-RED path. Either way the stale pass:true
      // receipt is gone: replaced by pass:false on the red shape, absent on the UNKNOWN shape.
      const vgNfRed = vgNf.status === 1 && vgNf.out.includes('gate suite RED');
      if (vgNfUnknown || vgNfRed)
        ok(
          `verify-gates: a not-found gate command on win32 lands on a documented shape (${vgNf.status === 2 ? '9009 -> could-not-run/UNKNOWN' : 'cmd generic 1 -> PROVEN-RED, the documented POSIX-first limitation'})`,
        );
      else bad('verify-gates not-found gate command (win32)', `status=${vgNf.status}\n${vgNf.out}`);
      if (vgNfRed) {
        const receipt = existsSync(vgNfReceipt) ? readJson(vgNfReceipt) : null;
        expectEq(
          'the red shape replaces the stale pass:true receipt with pass:false (never leaves a stale green standing)',
          receipt === null ? 'missing' : `${receipt.pass}`,
          'false',
        );
      } else {
        expectEq(
          'the UNKNOWN shape leaves NO gate-verdict.json (stale pass invalidated, no new receipt written)',
          existsSync(vgNfReceipt),
          false,
        );
      }
    }

    // ── VG-1f gate command found but not executable: POSIX shells reserve exit 126 for "the
    // command exists but could not be executed" (a gate script missing its exec bit), the same
    // command-never-ran class as 127, so it maps to exit 2, never proven-RED. POSIX-only: Windows
    // has no exec bit and the 126 mapping is itself POSIX-gated, so the branch is unreachable
    // there; the win32 behavior (both documented shapes) is pinned by VG-1e's win32 branch.
    if (process.platform !== 'win32') {
      const vgNxC = scaffold('cov-vg-notexec', {
        config: codeConfig('vgnx', { gates: { test: './notexec.sh' } }),
        pkg: { name: 'vgnx', bin: { vgnx: './vgnx.js' } },
      });
      // Runtime fixture inside the consumer temp dir, never a committed file. mode 0o644 is
      // deterministic: umask can only CLEAR bits, so no exec bit can appear and the shell must
      // refuse with 126. verify-gates runs the suite at cwd REPO = the consumer dir, so the
      // relative ./notexec.sh resolves to this file.
      writeFileSync(join(vgNxC.dir, 'notexec.sh'), '#!/bin/sh\nexit 0\n', { mode: 0o644 });
      const vgNx = runFail(
        'verify-gates not-executable gate command fires the could-not-run guard',
        'node',
        [vgNxC.S('verify-gates.mjs'), JSON.stringify(['NX-1'])],
        vgNxC.dir,
      );
      if (
        vgNx.status === 2 &&
        vgNx.out.includes('not executable') &&
        vgNx.out.includes('the verdict is UNKNOWN')
      )
        ok(
          'verify-gates: a non-executable gate command (sh 126) exits 2 (could-not-run/UNKNOWN), never the proven-RED revert verdict',
        );
      else bad('verify-gates not-executable gate command', `status=${vgNx.status}\n${vgNx.out}`);
      expectEq(
        'a not-executable gate command leaves NO gate-verdict.json (no receipt for a run that proved nothing)',
        existsSync(statePath(vgNxC.dir, GATE_VERDICT_FILE)),
        false,
      );
    }

    // ── VG-1g deep-127 pin, platform-SPLIT (no guard; the win32 arm is the in-CI negative
    // control proving the 126/127 remap is POSIX-scoped). The gate is a suite that genuinely RAN
    // and chose exit 127 for itself (the double-quote node -e idiom is Windows-safe, see VG-2).
    // On POSIX that shape is indistinguishable from a not-found command, and the taxonomy
    // deliberately reads it UNKNOWN by failure-mode asymmetry: misfiling could-not-run as RED
    // irreversibly reverts correct work, while misfiling a rare deep red as UNKNOWN only costs
    // the manager an investigation. On win32 sh's 126/127 convention does not exist (cmd.exe's
    // analogue is the single 9009), so 127 stays a legitimate PROVEN-RED suite exit with a
    // pass:false receipt; making the remap unconditional across platforms fails the Windows legs.
    const vgDeepC = scaffold('cov-vg-deep127', {
      config: codeConfig('vgdp', { gates: { test: 'node -e "process.exit(127)"' } }),
      pkg: { name: 'vgdp', bin: { vgdp: './vgdp.js' } },
    });
    gitInitCommit(vgDeepC.dir); // the win32 arm ends PROVEN-RED with a receipt
    const vgDeep = runFail(
      'verify-gates classifies a suite-propagated exit 127 per platform',
      'node',
      [vgDeepC.S('verify-gates.mjs'), JSON.stringify(['DP-1'])],
      vgDeepC.dir,
    );
    if (process.platform !== 'win32') {
      if (vgDeep.status === 2 && vgDeep.out.includes('the verdict is UNKNOWN'))
        ok(
          'verify-gates: a deep-propagated 127 reads UNKNOWN on POSIX (asymmetry: never auto-revert on a could-not-run code)',
        );
      else bad('verify-gates deep-127 POSIX', `status=${vgDeep.status}\n${vgDeep.out}`);
      expectEq(
        'a POSIX 127 leaves NO gate-verdict.json',
        existsSync(statePath(vgDeepC.dir, GATE_VERDICT_FILE)),
        false,
      );
    } else {
      if (vgDeep.status === 1 && vgDeep.out.includes('gate suite RED'))
        ok(
          "verify-gates: exit 127 stays PROVEN-RED on win32 (cmd.exe reserves only 9009, not sh's 126/127)",
        );
      else bad('verify-gates deep-127 win32', `status=${vgDeep.status}\n${vgDeep.out}`);
      expectEq(
        'a win32 exit 127 writes the pass:false receipt',
        readJson(statePath(vgDeepC.dir, GATE_VERDICT_FILE)).pass,
        false,
      );
    }

    // ── VG-1h boundary pins (all platforms; these PASS on pre-remap code by design: they guard
    // the guard). The could-not-run code set is exactly {126, 127} on POSIX and {9009} on win32,
    // and the POSIX signal band starts strictly ABOVE 128, so a suite that chose exit 125 or 128
    // for itself is a PROVEN-RED verdict with a pass:false receipt on every platform. Mutation
    // controls: widening the could-not-run predicate to >= 125 fails the 125 case; loosening the
    // signal band to >= 128 fails the 128 case; a 9009-on-POSIX control is inexpressible because
    // POSIX exit statuses wrap at 8 bits.
    for (const n of [125, 128]) {
      const vgRedName = `cov-vg-red${n}`;
      const vgRedC = scaffold(vgRedName, {
        config: codeConfig(vgRedName, { gates: { test: `node -e "process.exit(${n})"` } }),
        pkg: { name: vgRedName, bin: { [vgRedName]: './cli.js' } },
      });
      gitInitCommit(vgRedC.dir); // a PROVEN-RED verdict writes the receipt
      const vgRed = runFail(
        `verify-gates keeps a suite-chosen exit ${n} PROVEN-RED`,
        'node',
        [vgRedC.S('verify-gates.mjs'), JSON.stringify([`RED-${n}`])],
        vgRedC.dir,
      );
      if (vgRed.status === 1 && vgRed.out.includes('gate suite RED'))
        ok(
          `verify-gates: exit ${n} stays the proven-RED revert verdict (the could-not-run set does not creep)`,
        );
      else bad(`verify-gates boundary exit ${n}`, `status=${vgRed.status}\n${vgRed.out}`);
      expectEq(
        `a suite exit ${n} writes the pass:false receipt`,
        readJson(statePath(vgRedC.dir, GATE_VERDICT_FILE)).pass,
        false,
      );
    }

    // ── VG-1i interrupt remap: a SIGTERM/SIGINT delivered to verify-gates ITSELF mid-suite is
    // forwarded to the suite's process group and must exit 2 (could-not-run/UNKNOWN), never the
    // conventional 130/143: those sit outside the documented 0/1/2 contract, and an undocumented
    // nonzero reads nearest to the proven-RED 1 that reverts correct work. POSIX-only: on Windows
    // process.kill with SIGTERM/SIGINT terminates the child without running its JS signal
    // listeners, so the behavior under test does not exist there; the POSIX CI legs carry it.
    // Driven through a runtime driver script so this block stays synchronous on the same runFail
    // everything else uses: the driver spawns verify-gates, waits for the gate suite's sentinel
    // file, signals verify-gates, and re-exits with verify-gates' own exit code. The handshake is
    // deterministic: verify-gates registers its signal handlers in the same synchronous tick that
    // spawns the suite, strictly before the gate process can exist, so the sentinel existing
    // proves the handlers are live.
    if (process.platform !== 'win32') {
      const vgIntC = scaffold('cov-vg-interrupt', {
        config: codeConfig('vgint', {
          // The sentinel write (landing in the consumer dir: the suite runs at cwd REPO) plus a
          // keep-alive, so verify-gates is provably mid-suite when the driver signals it.
          gates: {
            test: "node -e \"require('fs').writeFileSync('vg-int-started.txt',''); setInterval(function(){},1000)\"",
          },
        }),
        pkg: { name: 'vgint', bin: { vgint: './vgint.js' } },
      });
      const vgIntSentinel = join(vgIntC.dir, 'vg-int-started.txt');
      const vgIntDriver = join(vgIntC.dir, 'vg-interrupt-driver.mjs');
      writeFileSync(
        vgIntDriver,
        [
          '// vg-interrupt-driver.mjs (runtime fixture): spawn verify-gates, wait for the gate',
          "// suite's sentinel file, deliver the signal to verify-gates itself, and re-exit with",
          "// verify-gates' own exit code so the harness can assert on it.",
          "import { spawn } from 'node:child_process';",
          "import { existsSync, rmSync } from 'node:fs';",
          'const [vgPath, cardIdsJson, sig, sentinel] = process.argv.slice(2);',
          'rmSync(sentinel, { force: true });',
          "// stdio inherit so verify-gates' own stderr flows through to the harness pipes.",
          'const child = spawn(process.execPath, [vgPath, cardIdsJson], {',
          '  cwd: process.cwd(),',
          "  stdio: 'inherit',",
          '});',
          "child.on('exit', (code) => process.exit(code ?? 99));",
          'const startedAt = Date.now();',
          'const poll = setInterval(() => {',
          '  if (existsSync(sentinel)) {',
          '    clearInterval(poll);',
          '    child.kill(sig);',
          '    // A regression must never hang the suite: give the signal 15s, then SIGKILL so the',
          '    // harness reports a pointed exit status instead of timing out.',
          "    setTimeout(() => child.kill('SIGKILL'), 15000).unref();",
          '  } else if (Date.now() - startedAt > 15000) {',
          '    clearInterval(poll);',
          "    child.kill('SIGKILL');",
          '  }',
          '}, 50);',
          '',
        ].join('\n'),
      );
      for (const sig of ['SIGTERM', 'SIGINT']) {
        const conventional = sig === 'SIGINT' ? 130 : 143;
        const vgInt = runFail(
          `verify-gates interrupted by ${sig} exits 2, not the conventional ${conventional}`,
          'node',
          [
            vgIntDriver,
            vgIntC.S('verify-gates.mjs'),
            JSON.stringify(['INT-1']),
            sig,
            vgIntSentinel,
          ],
          vgIntC.dir,
        );
        if (
          vgInt.status === 2 &&
          vgInt.out.includes(`interrupted by ${sig}`) &&
          vgInt.out.includes('the verdict is UNKNOWN')
        )
          ok(
            `verify-gates: ${sig} mid-suite maps to exit 2 (could-not-run/UNKNOWN), never the out-of-contract ${conventional}`,
          );
        else bad(`verify-gates ${sig} interrupt`, `status=${vgInt.status}\n${vgInt.out}`);
        expectEq(
          `a ${sig}-interrupted run leaves NO gate-verdict.json`,
          existsSync(statePath(vgIntC.dir, GATE_VERDICT_FILE)),
          false,
        );
      }
    }

    // ── VG-1j SIGTERM-to-SIGKILL escalation at the timeout wall (POSIX-only: the escalation is
    // a process-group reap, and Windows has no process groups, so the wall there keeps its prior
    // shell-only kill). A gate child that TRAPS SIGTERM (the hung-dev-server shape) survives the
    // wall's group SIGTERM; the old escalation was an unref'd 10s timer silently discarded the
    // moment the intermediate shell's death let this process exit, so the trapping child stayed
    // orphaned holding its ports and every documented re-run collided with it. verify-gates now
    // refuses to exit until the group is confirmed dead, SIGKILLing it once the grace elapses:
    // the run must still exit 2 with the timeout diagnosis AND leave the trapping child dead.
    // CC_AUTOPILOT_KILL_GRACE_MS is the TEST-ONLY grace override that keeps this check fast.
    //
    // A pid recorded by a runtime fixture is VALIDATED before any process.kill (the signal-0
    // liveness pokes included): Number('') is 0, and signaling pid 0 targets THIS process's OWN
    // group (all three suites and the runner), so an empty or torn pid file would SIGKILL the
    // whole run mid-suite; a NaN/negative parse is a different wrong target. Same rule
    // manager-lock.mjs inspectLock applies to its lock file's pid (Number.isInteger && > 0).
    // Null means "no identifiable child": the fixture never wrote the file or died mid-write,
    // so there is nothing to poll and nothing to kill.
    /** @param {string} raw @returns {number | null} */
    const fixturePid = (raw) => {
      const pid = Number(raw.trim());
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    };
    // Shape-test the validation itself, platform-independent and with no real SIGKILL: '' and
    // '0' are exactly the empty/torn-file shapes the old bare Number() parse read as pid 0.
    expectEq("fixturePid('') rejects an empty pid file (never pid 0)", fixturePid(''), null);
    expectEq("fixturePid('0') rejects a zero pid (never the own group)", fixturePid('0'), null);
    expectEq("fixturePid('-9') rejects a negative pid", fixturePid('-9'), null);
    expectEq("fixturePid('junk') rejects a non-numeric pid", fixturePid('junk'), null);
    expectEq("fixturePid(' 4242 ') accepts a real pid", fixturePid(' 4242 '), 4242);
    if (process.platform !== 'win32') {
      const vgTrapC = scaffold('cov-vg-trap', {
        config: codeConfig('vgtrap', {
          // A 1.2s wall: the trapping suite below never finishes on its own, so the wall always
          // fires and the run is deterministic, just fast.
          gateTimeoutMinutes: 0.02,
          gates: { test: 'node vg-trap.cjs' },
        }),
        pkg: { name: 'vgtrap', bin: { vgtrap: './vgtrap.js' } },
      });
      writeFileSync(
        join(vgTrapC.dir, 'vg-trap.cjs'),
        [
          '// vg-trap.cjs (runtime fixture): trap SIGTERM and hang, the shape of a dev server',
          '// that survives the group SIGTERM at the timeout wall.',
          "process.on('SIGTERM', () => {});",
          "require('node:fs').writeFileSync('vg-trap.pid', String(process.pid));",
          'setInterval(() => {}, 1000);',
          '',
        ].join('\n'),
      );
      const vgTrap = runFail(
        'verify-gates confirms the timed-out group dead (SIGKILL at the grace) before exiting',
        'node',
        [vgTrapC.S('verify-gates.mjs'), JSON.stringify(['TRAP-1'])],
        vgTrapC.dir,
        { CC_AUTOPILOT_KILL_GRACE_MS: '1000' },
      );
      if (vgTrap.status === 2 && vgTrap.out.includes('did not finish within'))
        ok('verify-gates: the trapped-suite timeout still exits 2 with the timeout diagnosis');
      else bad('verify-gates trap timeout', `status=${vgTrap.status}\n${vgTrap.out}`);
      // The trapping child must be DEAD once verify-gates has exited (the SIGKILL goes out
      // before the exit); poll briefly for the ESRCH because the orphan's reaper (init) can lag
      // the kill by a scheduler tick. The pid goes through fixturePid (validated above) BEFORE
      // the poll: even the signal-0 poke targets the suite's own group when the parse yields 0.
      let vgTrapPidRaw = '';
      try {
        vgTrapPidRaw = readFileSync(join(vgTrapC.dir, 'vg-trap.pid'), 'utf8');
      } catch {
        // never written: the trap child died before its first statement ran
      }
      const vgTrapPid = fixturePid(vgTrapPidRaw);
      if (vgTrapPid === null) {
        // No identifiable child: an absent/empty/torn pid file means the trap fixture died
        // before durably recording itself, so there is nothing to poll and, above all, nothing
        // to kill (the old bare Number() parse read this shape as pid 0 and the liveness poke
        // below would have signaled the suite's own process group). Proceed: the timeout
        // assertions above already judged the run itself.
        ok(
          'vg-trap.pid holds no valid pid: the trapping child is already dead/unidentifiable (liveness poll skipped, nothing SIGKILLable)',
        );
      } else {
        let vgTrapDead = false;
        for (let i = 0; i < 60 && !vgTrapDead; i++) {
          try {
            process.kill(vgTrapPid, 0);
            await new Promise((resolve) => setTimeout(resolve, 50));
          } catch {
            vgTrapDead = true;
          }
        }
        if (vgTrapDead)
          ok(
            'the SIGTERM-trapping gate child was SIGKILLed within the grace (no orphan survives the verdict)',
          );
        else {
          // Never leave the orphan running on a red assertion: kill it so the suite stays clean.
          try {
            process.kill(vgTrapPid, 'SIGKILL');
          } catch {
            // already gone
          }
          bad('verify-gates trap escalation', `pid ${vgTrapPid} survived the SIGKILL escalation`);
        }
      }
    }

    // ── VG-2 generous maxBuffer: a GREEN gate writing >1MB to stdout stays GREEN (the shared
    // SUBPROCESS_MAX_BUFFER prevents an ENOBUFS false-RED). run() itself asserts the exit 0.
    const vgBigGate = `node -e "process.stdout.write(String.fromCharCode(120).repeat(2000000))"`;
    const vgBigC = scaffold('cov-vg-bigstdout', {
      config: codeConfig('vgb', { gates: { test: vgBigGate } }),
      pkg: { name: 'vgb', bin: { vgb: './vgb.js' } },
    });
    gitInitCommit(vgBigC.dir); // the green verdict writes the receipt
    const vgBig = run(
      'verify-gates survives a >1MB green gate (exit 0, no ENOBUFS)',
      'node',
      [vgBigC.S('verify-gates.mjs'), JSON.stringify(['BIG-2', 'BIG-1'])],
      vgBigC.dir,
    );
    expectMatch('verify-gates reports GREEN for the chatty gate', vgBig, /gate suite green/);
    // The green receipt: { cardIds sorted, pass: true, at: ISO }, the shape wave-state accept
    // set-compares against the locked component.
    const vgBigReceipt = readJson(statePath(vgBigC.dir, GATE_VERDICT_FILE));
    if (
      vgBigReceipt.pass === true &&
      JSON.stringify(vgBigReceipt.cardIds) === JSON.stringify(['BIG-1', 'BIG-2']) &&
      !Number.isNaN(Date.parse(vgBigReceipt.at))
    )
      ok(
        'a green verdict writes the gate-verdict.json receipt: cardIds SORTED, pass true, at an ISO stamp',
      );
    else bad('verify-gates green receipt', JSON.stringify(vgBigReceipt));

    // ── VG-3 verifyGates precedence over gates, both directions, so the verdict source (not the
    // greener bar) is what wins; the receipt records the verdict either way.
    for (const [
      label,
      name,
      gates,
      verifyGates,
      cardId,
      wantGreen,
    ] of /** @type {[string, string, GateMap, GateMap, string, boolean][]} */ ([
      [
        'gates RED + verifyGates GREEN is GREEN (verifyGates is the verdict source)',
        'cov-vg-precedence',
        { test: 'false' },
        { test: 'true' },
        'P-1',
        true,
      ],
      [
        'gates GREEN + verifyGates RED is RED (precedence is the source, not the greener bar)',
        'cov-vg-precedence-inv',
        { test: 'true' },
        { test: 'false' },
        'P-2',
        false,
      ],
    ])) {
      const c = scaffold(name, {
        config: codeConfig(name, { gates, verifyGates }),
        pkg: { name, bin: { [name]: './cli.js' } },
      });
      gitInitCommit(c.dir); // both precedence arms end in a verdict receipt
      const args = [c.S('verify-gates.mjs'), JSON.stringify([cardId])];
      if (wantGreen) {
        const out = run(`verify-gates: ${label}`, 'node', args, c.dir);
        if (out.includes('gate suite green') && out.includes('true') && !out.includes('false'))
          ok('the green verdict names the verifyGates command, never the gates one');
        else bad('verify-gates precedence output', out);
      } else {
        const r = runFail(`verify-gates: ${label}`, 'node', args, c.dir);
        if (r.status === 1 && r.out.includes('gate suite RED') && r.out.includes('false'))
          ok('the red verdict names the verifyGates command and exits exactly 1');
        else bad('verify-gates inverse precedence', `status=${r.status}\n${r.out}`);
      }
      const receipt = readJson(statePath(c.dir, GATE_VERDICT_FILE));
      if (
        receipt.pass === wantGreen &&
        JSON.stringify(receipt.cardIds) === JSON.stringify([cardId])
      )
        ok(`the gate-verdict.json receipt records pass:${wantGreen} for [${cardId}]`);
      else bad('verify-gates precedence receipt', JSON.stringify(receipt));
    }
  });

  // ================================ BLOCK: verify-judges ================================
  await block('verify-judges', async () => {
    // The visual judges-plan path (no --json): byFile as the primary routing signal, the
    // test-only empty-seats invariant, the defensive coercion guards, and the app.url
    // reachability probe. One byFile rule and NO byTitle table, so any seat beyond the spine is
    // provably the file rule firing. Every plan-emitting pin runs against a throwaway loopback
    // listener (the F51 probe refuses to plan against a dead app.url; its pass arm is exactly
    // these pins reaching the plan at all).
    /** @param {string} url @returns {Record<string, unknown>} */
    const vjConfig = (url) => ({
      sprint: 'vj',
      branch: 'vj',
      mode: 'visual',
      sourceDir: 'src/',
      paths: STD_PATHS,
      app: {
        url,
        surfaces: ['/'],
        viewports: [{ label: 'desktop', width: 1280 }],
      },
      panel: {
        audit: ['interface-craftsperson'],
        generate: ['interface-craftsperson'],
        verifySpine: 'interface-craftsperson',
      },
      verifyRouting: {
        spineUnlessTestOnly: 'interface-craftsperson',
        byFile: [{ match: ['test'], seat: 'software-engineer' }],
      },
    });
    const app = await listenLoopback();
    try {
      const vjC = scaffold('cov-verify-judges', { config: vjConfig(app.url) });
      const VJ = vjC.S('verify-judges.mjs');
      // Parse a printed judges plan and project its seat names; null when the output is not the
      // plan shape (each caller reports the raw output in its bad()).
      /** @param {string} out @returns {{ plan: any, seatNames: unknown[] } | null} */
      const judgesPlan = (out) => {
        try {
          const plan = JSON.parse(out);
          if (plan?.strategy !== 'judges' || !Array.isArray(plan.seats)) return null;
          return { plan, seatNames: plan.seats.map((/** @type {any} */ s) => s.seat) };
        } catch {
          return null;
        }
      };

      // (1) byFile primary routing: a card whose ONLY routing signal is its file (matching the
      // "test" fragment) under an unrelated title plans the spine seat PLUS the byFile seat.
      const byFileOut = run(
        'verify-judges routes a card by its FILE (byFile primary signal)',
        'node',
        [
          VJ,
          JSON.stringify({
            id: 'COV-FILE',
            title: 'Unrelated heading copy',
            files: ['src/foo.test.tsx'],
            verify: 'visual',
          }),
        ],
        vjC.dir,
      ).trim();
      const byFileSeats = new Set(judgesPlan(byFileOut)?.seatNames ?? []);
      if (byFileSeats.has('interface-craftsperson') && byFileSeats.has('software-engineer'))
        ok(
          `verify-judges byFile routing adds the file-routed seat to the spine: {${[...byFileSeats].join(', ')}}`,
        );
      else bad('verify-judges byFile routing', byFileOut);

      // (2) test-only empty invariant: a verify:"test" card matching no rule plans an EMPTY seats
      // array (its verdict is the gate suite; the fallback must not force the visual spine).
      const testOnlyOut = run(
        'verify-judges leaves a test-only card unrouted',
        'node',
        [
          VJ,
          JSON.stringify({
            id: 'COV-TEST',
            title: 'Unrelated heading copy',
            verify: 'test',
            files: ['src/x.ts'],
          }),
        ],
        vjC.dir,
      ).trim();
      expectEq(
        'verify-judges emits an EMPTY seats array for a verify:"test" card with no matching rule',
        judgesPlan(testOnlyOut)?.seatNames,
        [],
      );

      // (2b) test-only beats the routing tables: the SAME file that routed the byFile seat in (1)
      // ('test' fragment hit, the canonical shape of a test-only card's files) contributes NO seat
      // when the card is verify:"test". Its verdict is the gate suite, so a table hit must not
      // seat a gating browser judge for behavior with no rendered surface.
      const testOnlyRuledOut = run(
        'verify-judges leaves a test-only card unrouted even when a byFile rule matches',
        'node',
        [
          VJ,
          JSON.stringify({
            id: 'COV-TEST-RULED',
            title: 'Unrelated heading copy',
            verify: 'test',
            files: ['src/foo.test.tsx'],
          }),
        ],
        vjC.dir,
      ).trim();
      expectEq(
        'verify-judges emits an EMPTY seats array for a verify:"test" card WITH a matching byFile rule',
        judgesPlan(testOnlyRuledOut)?.seatNames,
        [],
      );

      // (3) defensive coercion: each malformed shape isolates one guard (Array.isArray on files,
      // typeof on verify, the non-string files-element filter) and must exit 0 with a clean
      // judges plan, never a TypeError.
      for (const { label, card } of [
        {
          label: 'files as a bare string (the Array.isArray guard)',
          card: {
            id: 'COV-COERCE-A',
            title: 'Unrelated heading copy',
            files: 'src/foo.test.tsx',
            verify: 'visual',
          },
        },
        {
          label: 'verify as an object (the typeof-verify guard)',
          card: {
            id: 'COV-COERCE-B',
            title: 'Unrelated heading copy',
            files: ['src/a.ts'],
            verify: { k: 1 },
          },
        },
        {
          label: 'verify as an array plus non-string file elements (the element filter)',
          card: {
            id: 'COV-COERCE-C',
            title: 'Unrelated heading copy',
            files: ['src/a.ts', 42, null],
            verify: ['panel', 'test'],
          },
        },
      ]) {
        const cout = run(
          `verify-judges survives ${label} (exit 0)`,
          'node',
          [VJ, JSON.stringify(card)],
          vjC.dir,
        );
        const coerced = judgesPlan(cout.trim());
        if (
          !/TypeError/.test(cout) &&
          coerced &&
          coerced.seatNames.every((s) => typeof s === 'string' && /^[a-z0-9-]+$/.test(s))
        )
          ok(
            `verify-judges coerces ${label} to a clean judges plan ({${coerced.seatNames.join(', ')}})`,
          );
        else bad(`verify-judges coerce ${label}`, cout);
      }

      // (3b) the routing TABLE shape is config-supplied too: a single rule object instead of a
      // one-element array (a plausible typo, and non-nullish, so `??` alone would keep it) once
      // crashed applyRules with a raw `rules is not iterable` TypeError on every card. Both
      // tables malformed at once (byFile a bare rule object, byTitle a bare string) must degrade
      // to "no hit, spine still routed": exit 0 and a clean spine-only judges plan, even though
      // the card's file and title would each hit its table were the table well-formed.
      const tableC = scaffold('cov-verify-judges-table', {
        config: {
          ...vjConfig(app.url),
          verifyRouting: {
            spineUnlessTestOnly: 'interface-craftsperson',
            byFile: { match: ['test'], seat: 'software-engineer' },
            byTitle: 'heading',
          },
        },
      });
      const tableOut = run(
        'verify-judges survives a non-array byFile/byTitle table (exit 0)',
        'node',
        [
          tableC.S('verify-judges.mjs'),
          JSON.stringify({
            id: 'COV-TABLE',
            title: 'Unrelated heading copy',
            files: ['src/foo.test.tsx'],
            verify: 'visual',
          }),
        ],
        tableC.dir,
      );
      expectEq(
        'the malformed tables degrade to "no hit": the spine is the only routed seat',
        judgesPlan(tableOut.trim())?.seatNames,
        ['interface-craftsperson'],
      );

      // (4) the app.url reachability probe: a dead server refuses the whole plan (exit 1) with
      // the do-not-revert wording, so judge failures against it can never read as card failures.
      // The dead URL is a just-released loopback port (bound by the OS, then closed), so the
      // refusal is a real connection failure on every platform, loopback only.
      const dead = await listenLoopback();
      await dead.close();
      const deadC = scaffold('cov-verify-judges-dead', { config: vjConfig(dead.url) });
      const probeRej = runFail(
        'verify-judges refuses to plan against an unreachable app.url',
        'node',
        [
          deadC.S('verify-judges.mjs'),
          JSON.stringify({
            id: 'COV-DEAD',
            title: 'Unrelated heading copy',
            files: ['src/a.ts'],
            verify: 'visual',
          }),
        ],
        deadC.dir,
      );
      expectEq('the probe refusal exits 1', probeRej.status, 1);
      expectMatch(
        'the refusal names the url and the restart remedy',
        probeRej.out,
        /config\.app\.url \(http:\/\/127\.0\.0\.1:\d+\) is unreachable; start the app \(config\.app\.start\)/,
      );
      expectMatch(
        'the refusal carries the do-not-revert wording',
        probeRej.out,
        /server faults, NOT card failures: nothing may be reverted on them/,
      );

      // (4b) the probe is scoped to plans that need an app: a verify:"test" card against the SAME
      // dead app.url short-circuits BEFORE the probe with the empty plan (exit 0). Its verdict is
      // the gate suite, so an app start it never needs must not wedge its verify step.
      const deadTestOnlyOut = run(
        'verify-judges skips the dead-server probe for a test-only card (exit 0)',
        'node',
        [
          deadC.S('verify-judges.mjs'),
          JSON.stringify({
            id: 'COV-DEAD-TEST',
            title: 'Unrelated heading copy',
            files: ['src/a.ts'],
            verify: 'test',
          }),
        ],
        deadC.dir,
      ).trim();
      expectEq(
        'the test-only card against a dead app.url still emits the EMPTY seats plan',
        judgesPlan(deadTestOnlyOut)?.seatNames,
        [],
      );
    } finally {
      await app.close();
    }
  });

  // ================================ BLOCK: gen-fix-batch ================================
  await block('gen-fix-batch', async () => {
    // The baked config block (nothing re-derived in the un-importable workflow), the client
    // guard, and every pre-codegen validation gate.
    // sprint and branch deliberately DIFFER (the bake assertions below prove each lands in its
    // own baked slot, never swapped), so branch overrides the factory's name-for-both default.
    const bakeConfig = codeConfig('cov-bake-label', {
      branch: 'cov-bake-branch',
      gates: { build: "node -e 'process.exit(0)'", test: "node -e 'process.exit(0)'" },
    });
    /** @param {{ dir: string }} c @param {unknown} batch */
    const writeBatch = (c, batch) => writeJson(statePath(c.dir, 'current-batch.json'), batch);
    /** @param {string} id @param {Record<string, unknown>} [o] */
    const readyCard = (id, o = {}) => ({
      id,
      severity: 'med',
      kind: 'chore',
      surface: 'cli',
      title: 't',
      detail: 'd',
      files: ['src/cli.ts'],
      verify: 'gates',
      status: 'todo',
      ...o,
    });

    // (0) SEQUENCING DIAGNOSTIC: gen-fix-batch run before `wave-state.mjs claim` ever wrote
    // current-batch.json. The top-level board/batch reads route through resolveOrFail like every
    // other resolution step in the generators, so this reports as the one pointed `✗ ...` line
    // the manager parses for, never a raw uncaught Node stack that hides the remediation.
    const noBatchC = scaffold('cov-gfb-nobatch', {
      config: bakeConfig,
      pkg: { name: 'cov-gfb-nobatch', bin: { 'cov-gfb-nobatch': './cli.js' } },
      src: { 'src/cli.ts': 'export const run = () => 0;\n' },
    });
    writeBoard(noBatchC.dir, [readyCard('NB-1')]);
    const noBatch = runFail(
      'gen-fix-batch refuses when current-batch.json does not exist yet',
      'node',
      [noBatchC.S('gen-fix-batch.mjs')],
      noBatchC.dir,
    );
    if (
      noBatch.status === 1 &&
      noBatch.out.includes('✗ cc-autopilot: cannot read') &&
      !/^\s+at /m.test(noBatch.out)
    )
      ok(
        'a missing current-batch.json reports the clean `✗ cannot read` line (exit 1), never a raw Node stack',
      );
    else bad('gen-fix-batch missing batch', `status=${noBatch.status}\n${noBatch.out}`);

    // (1) BAKED cfgBlock: the generated sprint-fix.js carries the resolved
    // GATE_CMD/BRANCH/MODE/SPRINT_LABEL and the FIX_RESULT schema, each recomputed from the
    // consumer's OWN copied engine (the single owners) so the assertion pins the generated bytes
    // to those owners, not hand-copied joins.
    const bakeC = scaffold('cov-bake', {
      config: bakeConfig,
      pkg: { name: 'cov-bake', bin: { 'cov-bake': './cli.js' } },
      src: { 'src/cli.ts': 'export const run = () => 0;\n' },
    });
    // The .git anchor is load-bearing for the IN-PROCESS bakeCfg.loadEnv() import below: the
    // suite's process.cwd() is the ENGINE checkout (itself a configured consumer), so without it
    // findRepoRoot's cwd witness would silently repoint the recomputation at ENGINE, whose npm
    // gates differ from bakeConfig's node -e gates (the GATE_CMD bake assertion would go red).
    // gen-fix-batch itself runs no git commands, so the init changes nothing it reads.
    gitInitCommit(bakeC.dir);
    writeBoard(bakeC.dir, [readyCard('BAKE-1')]);
    fixtureClaim(bakeC.dir, 3, ['BAKE-1']);
    run(
      'gen-fix-batch.mjs inlines the batch on the bake consumer',
      'node',
      [bakeC.S('gen-fix-batch.mjs')],
      bakeC.dir,
    );
    writeBatch(bakeC, { wave: 3, cardIds: ['toString'] });
    const prototypeId = runFail(
      'gen-fix-batch rejects a prototype-named batch id',
      'node',
      [bakeC.S('gen-fix-batch.mjs')],
      bakeC.dir,
    );
    if (prototypeId.status !== 0 && prototypeId.out.includes('unknown card ids: toString'))
      ok('gen-fix-batch treats prototype-like batch ids as missing Map keys');
    else bad('gen-fix-batch prototype id', `status=${prototypeId.status}\n${prototypeId.out}`);
    const bakeSrc = readFileSync(
      statePath(bakeC.dir, 'generated-workflows', 'sprint-fix.js'),
      'utf8',
    );
    const bakeCfg = await importEngine(bakeC.dir, 'config.mjs');
    const bakeCore = await importEngine(bakeC.dir, 'config-core.mjs');
    const fixResultsCov = await importEngine(bakeC.dir, 'fix-results.mjs');
    for (const [what, line] of /** @type {[string, string][]} */ ([
      [
        'the resolved gateCmd',
        `const GATE_CMD = ${JSON.stringify(bakeCore.gateCmd(bakeCore.resolveWorkerGates(bakeCfg.loadEnv().CONFIG)))}`,
      ],
      ['the configured BRANCH', 'const BRANCH = "cov-bake-branch"'],
      [
        'the resolved code-mode FIX_REALITY (the generator owns the per-mode fork)',
        'const FIX_REALITY = "A code fix is not real unless the gate suite proves it: wire the caller, never a dormant export."',
      ],
      ['the configured SPRINT_LABEL', 'const SPRINT_LABEL = "cov-bake-label"'],
      [
        'FIX_RESULT_SCHEMA verbatim (the single fix-result shape source)',
        `const FIX_RESULT = ${JSON.stringify(fixResultsCov.FIX_RESULT_SCHEMA)}`,
      ],
    ])) {
      if (bakeSrc.includes(line)) ok(`gen-fix-batch bakes ${what} into sprint-fix.js`);
      else bad(`sprint-fix.js is missing ${what}`, line);
    }
    // The schema object IS the validator's rule set: every enum status validates and an off-enum
    // status throws, so the worker's prompted shape and its result check cannot drift.
    expectEq(
      'FIX_RESULT_SCHEMA required keys',
      JSON.stringify(fixResultsCov.FIX_RESULT_SCHEMA.required),
      JSON.stringify(['cardId', 'status', 'summary', 'filesTouched', 'symbols']),
    );
    const schemaStatuses = fixResultsCov.FIX_RESULT_SCHEMA.properties.status.enum;
    expectEq(
      'FIX_RESULT_SCHEMA status enum',
      JSON.stringify(schemaStatuses),
      JSON.stringify(['fixed', 'blocked', 'wontfix']),
    );
    for (const status of schemaStatuses)
      expectEq(
        `validateFixResults accepts the schema-enum status "${status}"`,
        capture(() =>
          fixResultsCov.validateFixResults(
            [{ id: 'FR-1' }],
            [{ cardId: 'FR-1', status, summary: 's', filesTouched: ['src/a.ts'], symbols: ['x'] }],
          ),
        ).threw,
        false,
      );
    expectThrows(
      'validateFixResults rejects a status outside the schema enum',
      () =>
        fixResultsCov.validateFixResults(
          [{ id: 'FR-1' }],
          [{ cardId: 'FR-1', status: 'reverted', summary: 's', filesTouched: [], symbols: [] }],
        ),
      /invalid status/,
    );

    // (2) CLIENT GUARD: a declared codex (or any non-claude-code client) is refused before any
    // workflow is emitted.
    const codexBatchC = scaffold('cov-codex', {
      config: { ...bakeConfig, sprint: 'cov-codex', branch: 'cov-codex', client: 'codex' },
      pkg: { name: 'cov-codex', bin: { 'cov-codex': './cli.js' } },
      src: { 'src/cli.ts': 'export const run = () => 0;\n' },
    });
    const codexRej = runFail(
      'gen-fix-batch refuses client:"codex"',
      'node',
      [codexBatchC.S('gen-fix-batch.mjs')],
      codexBatchC.dir,
    );
    if (
      codexRej.status === 1 &&
      codexRej.out.includes('config.client "codex"') &&
      /not supported|unknown/.test(codexRej.out) &&
      !existsSync(statePath(codexBatchC.dir, 'generated-workflows', 'sprint-fix.js'))
    )
      ok(
        'gen-fix-batch refuses a declared codex client as unsupported (exit 1, no workflow emitted)',
      );
    else bad('gen-fix-batch codex guard', `status=${codexRej.status}\n${codexRej.out}`);

    // (3) pre-codegen validation gates, one consumer per row where the fixture shape differs.
    const waveC = scaffold('cov-wave', {
      config: { ...bakeConfig, sprint: 'cov-wave', branch: 'cov-wave' },
      pkg: { name: 'cov-wave', bin: { 'cov-wave': './cli.js' } },
      src: { 'src/cli.ts': 'export const run = () => 0;\n' },
    });
    writeBatch(waveC, { wave: '2', cardIds: ['ANY-1'] });
    const waveRej = runFail(
      'gen-fix-batch rejects a string wave',
      'node',
      [waveC.S('gen-fix-batch.mjs')],
      waveC.dir,
    );
    if (waveRej.status !== 0 && waveRej.out.includes('must be a non-negative integer'))
      ok('gen-fix-batch rejects a string wave ("2"): `wave` is interpolated into generated JS');
    else bad('gen-fix-batch wave validation', `status=${waveRej.status}\n${waveRej.out}`);

    // Scopeless cards: absent, null, and [] files alike have no contention key; all three are
    // named in ONE batched report.
    const scopelessC = scaffold('cov-scopeless', {
      config: { ...bakeConfig, sprint: 'cov-scopeless', branch: 'cov-scopeless' },
      pkg: { name: 'cov-scopeless', bin: { 'cov-scopeless': './cli.js' } },
      src: { 'src/cli.ts': 'export const run = () => 0;\n' },
    });
    writeBoard(scopelessC.dir, [
      readyCard('NOFILES-1', { files: [] }),
      readyCard('NOFILES-2', { files: null }),
      (() => {
        const { files: _files, ...rest } = readyCard('NOFILES-3');
        return rest;
      })(),
    ]);
    fixtureClaim(scopelessC.dir, 1, ['NOFILES-1', 'NOFILES-2', 'NOFILES-3']);
    const scopelessRej = runFail(
      'gen-fix-batch rejects scopeless cards',
      'node',
      [scopelessC.S('gen-fix-batch.mjs')],
      scopelessC.dir,
    );
    if (
      scopelessRej.status !== 0 &&
      /empty `files` scope/.test(scopelessRej.out) &&
      scopelessRej.out.includes('NOFILES-1') &&
      scopelessRej.out.includes('NOFILES-2') &&
      scopelessRej.out.includes('NOFILES-3')
    )
      ok(
        'gen-fix-batch rejects [] (NOFILES-1), null (NOFILES-2), AND absent (NOFILES-3) file scopes in one batched report',
      );
    else bad('gen-fix-batch scopeless cards', `status=${scopelessRej.status}\n${scopelessRej.out}`);

    // cardIds shape: absent, non-array, empty, and a non-string element all reject with the same
    // 'shape' diagnostic before any Map lookup. The message names all three malformed forms rather
    // than only the absent case, so it is not literally false for a present-but-empty/mistyped array.
    const cardIdsC = scaffold('cov-cardids', {
      config: { ...bakeConfig, sprint: 'cov-cardids', branch: 'cov-cardids' },
      pkg: { name: 'cov-cardids', bin: { 'cov-cardids': './cli.js' } },
      src: { 'src/cli.ts': 'export const run = () => 0;\n' },
    });
    for (const [label, batchBody] of /** @type {[string, unknown][]} */ ([
      ['cardIds absent', { wave: 1 }],
      ['cardIds a non-array (string)', { wave: 1, cardIds: 'CORE-1' }],
      ['cardIds an empty array', { wave: 1, cardIds: [] }],
      ['cardIds a non-string element', { wave: 1, cardIds: [42] }],
    ])) {
      writeBatch(cardIdsC, batchBody);
      const rej = runFail(
        `gen-fix-batch rejects ${label}`,
        'node',
        [cardIdsC.S('gen-fix-batch.mjs')],
        cardIdsC.dir,
      );
      if (rej.status !== 0 && rej.out.includes('non-empty cardIds array of strings'))
        ok(`gen-fix-batch rejects ${label} with the non-empty-array-of-strings diagnostic`);
      else bad(`gen-fix-batch ${label}`, `status=${rej.status}\n${rej.out}`);
    }

    // Unknown card ids: ALL unknowns are named (a batched report), never the known one.
    const unknownC = scaffold('cov-unknown-ids', {
      config: { ...bakeConfig, sprint: 'cov-unknown-ids', branch: 'cov-unknown-ids' },
      pkg: { name: 'cov-unknown-ids', bin: { 'cov-unknown-ids': './cli.js' } },
      src: { 'src/cli.ts': 'export const run = () => 0;\n' },
    });
    writeBoard(unknownC.dir, [readyCard('REAL-1')]);
    writeBatch(unknownC, { wave: 1, cardIds: ['REAL-1', 'GHOST-1', 'GHOST-2'] });
    const unknownRej = runFail(
      'gen-fix-batch rejects unknown card ids',
      'node',
      [unknownC.S('gen-fix-batch.mjs')],
      unknownC.dir,
    );
    if (
      unknownRej.status !== 0 &&
      /references unknown card ids/.test(unknownRej.out) &&
      unknownRej.out.includes('GHOST-1') &&
      unknownRej.out.includes('GHOST-2') &&
      !unknownRej.out.includes('REAL-1,')
    )
      ok('gen-fix-batch names ALL unknown batch ids (GHOST-1, GHOST-2) and not the known REAL-1');
    else bad('gen-fix-batch unknown ids', `status=${unknownRej.status}\n${unknownRej.out}`);

    // branch is baked as the BRANCH literal the worker compares HEAD against, so it gets its own
    // stricter present+string+non-blank gate (the free-text loop below is null-tolerant).
    for (const [label, branchValue] of /** @type {[string, unknown][]} */ ([
      ['branch undefined (key omitted)', undefined],
      ['branch null', null],
      ['branch an empty string', ''],
      ['branch whitespace-only', '   '],
      ['branch a non-string (number)', 42],
    ])) {
      const branchCfg = { ...bakeConfig, sprint: 'cov-branch', branch: branchValue };
      if (branchValue === undefined) delete branchCfg.branch;
      const branchC = scaffold(`cov-branch-${label.replace(/[^a-z0-9]+/gi, '-')}`, {
        config: branchCfg,
        pkg: { name: 'cov-branch', bin: { 'cov-branch': './cli.js' } },
        src: { 'src/cli.ts': 'export const run = () => 0;\n' },
      });
      writeBatch(branchC, { wave: 1, cardIds: ['ANY-1'] });
      const rej = runFail(
        `gen-fix-batch rejects ${label}`,
        'node',
        [branchC.S('gen-fix-batch.mjs')],
        branchC.dir,
      );
      if (rej.status !== 0 && rej.out.includes('config.branch must be a non-empty string'))
        ok(`gen-fix-batch rejects ${label} on branch's own non-empty gate`);
      else bad(`gen-fix-batch ${label}`, `status=${rej.status}\n${rej.out}`);
    }

    // The shared free-text type gate (validateConfig): non-string sprint/codeRules/bar would
    // JSON.stringify to a valid literal that renders "[object Object]" in the worker prompt;
    // all three are rejected by name in one run.
    const freetextC = scaffold('cov-freetext-types', {
      config: {
        ...bakeConfig,
        sprint: { not: 'a string' },
        branch: 'cov-freetext-types',
        codeRules: ['not', 'a', 'string'],
        bar: { also: 'not a string' },
      },
      pkg: { name: 'cov-freetext-types', bin: { 'cov-freetext-types': './cli.js' } },
      src: { 'src/cli.ts': 'export const run = () => 0;\n' },
    });
    writeBoard(freetextC.dir, [readyCard('FREETEXT-1')]);
    fixtureClaim(freetextC.dir, 1, ['FREETEXT-1']);
    const freetextRej = runFail(
      'gen-fix-batch rejects non-string free-text fields',
      'node',
      [freetextC.S('gen-fix-batch.mjs')],
      freetextC.dir,
    );
    if (
      freetextRej.status !== 0 &&
      /config\.sprint must be a string/.test(freetextRej.out) &&
      /config\.codeRules must be a string/.test(freetextRej.out) &&
      /config\.bar must be a string/.test(freetextRej.out)
    )
      ok('gen-fix-batch rejects non-string sprint/codeRules/bar by name before codegen');
    else bad('gen-fix-batch free-text types', `status=${freetextRej.status}\n${freetextRej.out}`);

    // A fence marker QUOTED in a card's text is inert and must bake fine: the generator splices
    // the tracked template into a distinct operational copy that no regeneration ever re-reads,
    // so a card about the generator itself (which legitimately quotes the marker lines) must not
    // be refused. The quoted marker lands inside a JS string literal in the generated copy.
    const OPENfx =
      '// \u2554\u2550\u2550\u2550 BATCH (regenerated each wave by gen-fix-batch.mjs; do not hand-edit) \u2550\u2550\u2550\u2557';
    const markerCardC = scaffold('cov-genfix-marker-card', {
      config: { ...bakeConfig, sprint: 'cov-genfix-marker-card', branch: 'cov-genfix-marker-card' },
      pkg: { name: 'cov-genfix-marker-card', bin: { 'cov-genfix-marker-card': './cli.js' } },
      src: { 'src/cli.ts': 'export const run = () => 0;\n' },
    });
    writeBoard(markerCardC.dir, [readyCard('MARKER-1', { detail: `pasted verbatim: ${OPENfx}` })]);
    fixtureClaim(markerCardC.dir, 1, ['MARKER-1']);
    const markerCardOut = run(
      'gen-fix-batch bakes a card that quotes the fence marker (inert in the operational copy)',
      'node',
      [markerCardC.S('gen-fix-batch.mjs')],
      markerCardC.dir,
    );
    expectMatch(
      'the marker-quoting card baked into the generated copy',
      markerCardOut,
      /inlined wave 1 batch into sprint-fix\.js: MARKER-1/,
    );

    // The contention gate is COHERENT with the normalizer: a dots-only segment ('.../x.ts'
    // normalizes to 'x.ts', so the displayed scope and the locked contention key would name
    // different files) and a drive-RELATIVE Windows path ('C:foo.ts', as rooted as 'C:/foo.ts')
    // are both rejected, every offending scope named in one pass.
    const badScopeC = scaffold('cov-genfix-bad-scopes', {
      config: { ...bakeConfig, sprint: 'cov-genfix-bad-scopes', branch: 'cov-genfix-bad-scopes' },
      pkg: { name: 'cov-genfix-bad-scopes', bin: { 'cov-genfix-bad-scopes': './cli.js' } },
      src: { 'src/cli.ts': 'export const run = () => 0;\n' },
    });
    writeBoard(badScopeC.dir, [
      readyCard('BADPATH-1', { files: ['.../x.ts'] }),
      readyCard('BADPATH-2', { files: ['C:foo.ts'] }),
    ]);
    fixtureClaim(badScopeC.dir, 1, ['BADPATH-1', 'BADPATH-2']);
    const badScopeRej = runFail(
      'gen-fix-batch rejects dots-only-segment and drive-relative scopes',
      'node',
      [badScopeC.S('gen-fix-batch.mjs')],
      badScopeC.dir,
    );
    if (
      badScopeRej.status !== 0 &&
      /not reliable contention keys/.test(badScopeRej.out) &&
      /BADPATH-1 → \.\.\.\/x\.ts/.test(badScopeRej.out) &&
      /BADPATH-2 → C:foo\.ts/.test(badScopeRej.out)
    )
      ok(
        "the '.../x.ts' (key would be 'x.ts') and 'C:foo.ts' (drive-relative) scopes are both refused by name in one pass",
      );
    else bad('gen-fix-batch bad-scope gate', `status=${badScopeRej.status}\n${badScopeRej.out}`);
  });

  // ================================ BLOCK: sprint-fix ================================
  await block('sprint-fix', () => {
    // The tier router in the GENERATED sprint-fix.js: a card is hard when its verify includes
    // "panel" (at ANY severity, since a panel verdict convenes judges) OR its severity is "high"
    // AND it has >HARD_FIX_FILE_FLOOR files or kind "task". Hard routes the worker to
    // HARD_FIX_MODEL, else EASY_FIX_MODEL (config-core.mjs, the model-tier owner). The policy
    // itself is isHardFix, baked INTO the fence from config-core.mjs's IS_HARD_FIX_FN (the single
    // owner); runComponent below the fence calls it, so this test slices BOTH out of the
    // generated file and drives the exact baked policy with stubs.
    const tierC = scaffold('cov-tier-router', {
      config: codeConfig('tier-sprint', {
        branch: 'tier-branch',
        gates: { build: 'npm run build', test: 'npm test' },
      }),
      pkg: {
        name: 'tier',
        version: '1.0.0',
        bin: { tier: './cli.js' },
        scripts: { build: 'tsc', test: 'node --test' },
      },
      src: CLI_SRC,
    });
    writeBoard(tierC.dir, [
      {
        id: 'SEED-1',
        severity: 'med',
        kind: 'chore',
        surface: '/',
        title: 't',
        detail: 'd',
        files: ['src/seed.ts'],
        verify: 'visual',
        status: 'todo',
      },
    ]);
    fixtureClaim(tierC.dir, 3, ['SEED-1']);
    run(
      'gen-fix-batch.mjs inlines a batch so the router test reads the GENERATED sprint-fix.js',
      'node',
      [tierC.S('gen-fix-batch.mjs')],
      tierC.dir,
    );
    const tierSrc = readFileSync(
      statePath(tierC.dir, 'generated-workflows', 'sprint-fix.js'),
      'utf8',
    );

    if (
      tierSrc.includes('const GATE_CMD = "npm run build && npm test"') &&
      tierSrc.includes('const SPRINT_LABEL = "tier-sprint"')
    )
      ok(
        'the fence inlines GATE_CMD ("npm run build && npm test") and SPRINT_LABEL ("tier-sprint")',
      );
    else bad('tier fence consts', 'GATE_CMD/SPRINT_LABEL not inlined as configured');

    // The fence bakes the fix tiers from config-core.mjs (the model-tier owner), so the dispatch
    // requests the owner's tier names; the router table below then proves the hard/easy split
    // routes to exactly these baked values.
    if (
      tierSrc.includes(`const HARD_FIX_MODEL = ${JSON.stringify(HARD_FIX_MODEL)}`) &&
      tierSrc.includes(`const EASY_FIX_MODEL = ${JSON.stringify(EASY_FIX_MODEL)}`)
    )
      ok(
        `the fence bakes HARD_FIX_MODEL (${HARD_FIX_MODEL}) and EASY_FIX_MODEL (${EASY_FIX_MODEL}) from config-core.mjs`,
      );
    else bad('tier fence models', 'HARD_FIX_MODEL/EASY_FIX_MODEL not baked from config-core.mjs');

    // Slice the BAKED verifyString out of the generated fence and evaluate it, so the router test
    // runs the exact coercion the worker runs (config-core.mjs via toString, no re-implementation).
    const vsStart = tierSrc.indexOf('const verifyString = ');
    const vsEnd = tierSrc.indexOf('\nfunction isHardFix', vsStart);
    /** @type {(verify: unknown, fallback?: string) => string} */
    let bakedVerifyString = () => '';
    if (vsStart !== -1 && vsEnd > vsStart) {
      bakedVerifyString = new Function(`${tierSrc.slice(vsStart, vsEnd)}\nreturn verifyString;`)();
      ok('the baked verifyString is extractable from the generated fence');
    } else bad('baked verifyString', `not found in sprint-fix.js (start=${vsStart}, end=${vsEnd})`);
    expectEq(
      'the baked verifyString joins an array verify with spaces',
      bakedVerifyString(['test', 'panel']),
      'test panel',
    );

    // Slice the BAKED isHardFix (config-core.mjs IS_HARD_FIX_FN) the same way: the router table
    // below then drives the exact policy source the generator shipped, not a re-implementation.
    const ihStart = tierSrc.indexOf('function isHardFix(card, verifyStr) {');
    const ihEnd = tierSrc.indexOf('\nconst FIX_RESULT', ihStart);
    /** @type {(card: Record<string, unknown>, verifyStr: string) => boolean} */
    let bakedIsHardFix = () => false;
    if (ihStart !== -1 && ihEnd > ihStart) {
      bakedIsHardFix = new Function(`${tierSrc.slice(ihStart, ihEnd)}\nreturn isHardFix;`)();
      ok('the baked isHardFix is extractable from the generated fence');
    } else bad('baked isHardFix', `not found in sprint-fix.js (start=${ihStart}, end=${ihEnd})`);

    const fnStart = tierSrc.indexOf('async function runComponent(comp) {');
    const fnEnd = tierSrc.indexOf('\nconst component = comps[0];', fnStart);
    if (fnStart === -1 || fnEnd === -1) {
      bad(
        'runComponent extraction',
        `stable boundaries not found (start=${fnStart}, end=${fnEnd})`,
      );
      return;
    }
    ok('runComponent() is extractable from the generated sprint-fix.js by its stable boundaries');
    const fnSrc = tierSrc.slice(fnStart, fnEnd).trim();
    /** @type {{ value: { prompt: string, opts: Record<string, unknown> } | null }} */
    const captured = { value: null };
    // Captures the dispatch synchronously (runComponent awaits AFTER calling agent()); the empty
    // cards reply later rejects inside runComponent, which each driver swallows.
    /** @param {string} prompt @param {Record<string, unknown>} opts */
    const agentStub = (prompt, opts) => {
      captured.value = { prompt, opts };
      return Promise.resolve({ cards: [] });
    };
    /** @returns {{ prompt: string, opts: Record<string, unknown> } | null} */
    const capturedCall = () =>
      /** @type {{ prompt: string, opts: Record<string, unknown> } | null} */ (captured.value);
    // Every free name the slice closes over is injected as a parameter. GATE_CMD and SPRINT_LABEL
    // get sentinel values so the prompt-content assertions prove THOSE exact values flow through;
    // verifyString and isHardFix are the baked copies sliced above; the tier names are the
    // config-core.mjs constants the fence-bake check above proved the generator shipped.
    const factory = new Function(
      'agent',
      'SPRINT_LABEL',
      'BRANCH',
      'BAR',
      'CODE_RULES',
      'GATE_CMD',
      'FIX_REALITY',
      'FIX_RESULT',
      'verifyString',
      'isHardFix',
      'HARD_FIX_MODEL',
      'EASY_FIX_MODEL',
      'validateFixResults',
      `${fnSrc}\nreturn runComponent;`,
    );
    const runComponent = factory(
      agentStub,
      'SPRINT_SENTINEL',
      'tier-branch',
      'THE BAR',
      '',
      'GATE_SENTINEL',
      'reality',
      {},
      bakedVerifyString,
      bakedIsHardFix,
      HARD_FIX_MODEL,
      EASY_FIX_MODEL,
      () => [],
    );
    /** @param {Record<string, unknown>} o */
    const rcard = (o) => ({
      id: 'X',
      severity: 'med',
      kind: 'chore',
      surface: '/',
      title: 't',
      detail: 'd',
      files: ['src/x.ts'],
      verify: ['visual'],
      ...o,
    });
    /** @param {unknown[]} comp @returns {string} */
    const modelFor = (comp) => {
      captured.value = null;
      /** @type {Promise<unknown>} */ (runComponent(comp)).catch(() => {});
      const c = capturedCall();
      return c && typeof c.opts['model'] === 'string' ? c.opts['model'] : '<agent-not-called>';
    };

    for (const [
      label,
      overrides,
      want,
    ] of /** @type {[string, Record<string, unknown>, string][]} */ ([
      [
        'high severity + verify includes "panel" -> the hard tier',
        { severity: 'high', verify: ['panel'] },
        HARD_FIX_MODEL,
      ],
      [
        'MED severity + verify includes "panel" -> the hard tier (a panel verdict is hard at ANY severity)',
        { severity: 'med', verify: ['panel'] },
        HARD_FIX_MODEL,
      ],
      [
        'high severity + files.length > 4 -> the hard tier',
        {
          severity: 'high',
          files: ['src/1.ts', 'src/2.ts', 'src/3.ts', 'src/4.ts', 'src/5.ts'],
        },
        HARD_FIX_MODEL,
      ],
      [
        'high severity + kind "task" -> the hard tier',
        { severity: 'high', kind: 'task' },
        HARD_FIX_MODEL,
      ],
      [
        'med severity + >4 files + kind "task" (no panel) -> the easy tier (severity gates the non-panel arms)',
        {
          severity: 'med',
          kind: 'task',
          files: ['src/1.ts', 'src/2.ts', 'src/3.ts', 'src/4.ts', 'src/5.ts', 'src/6.ts'],
        },
        EASY_FIX_MODEL,
      ],
      [
        'high severity alone (1 file, non-panel, kind chore) -> the easy tier (the OR clause is required too)',
        { severity: 'high', kind: 'chore', verify: ['visual'], files: ['src/only.ts'] },
        EASY_FIX_MODEL,
      ],
    ]))
      expectEq(`tier router: ${label}`, modelFor([rcard(overrides)]), want);

    // The dispatched prompt carries the resolved gate command, the owned-file list, and the
    // sprint label (the sentinel stubs prove the exact values flow through).
    captured.value = null;
    /** @type {Promise<unknown>} */ (
      runComponent([rcard({ id: 'P-1', files: ['src/one.ts', 'src/two.ts'] })])
    ).catch(() => {});
    const prompt = capturedCall()?.prompt ?? '';
    expectMatch('the worker prompt carries the resolved GATE_CMD', prompt, /GATE_SENTINEL/);
    if (prompt.includes('YOUR OWNED FILES') && prompt.includes('src/one.ts, src/two.ts'))
      ok('the worker prompt carries the owned-file list under "YOUR OWNED FILES"');
    else bad('worker prompt owned files', prompt.slice(0, 400));
    expectMatch('the worker prompt carries the SPRINT_LABEL', prompt, /SPRINT_SENTINEL/);
  });

  // ================================ BLOCK: sprint-audit ================================
  await block('sprint-audit', () => {
    // The audit dispatch line: every judge runs on the judge tier (JUDGE_MODEL, baked into the
    // fence from config-core.mjs), under agentType:<seat>, against the FINDINGS schema, tagged
    // phase:"Audit", with the per-seat label `audit:${seat}`. gen-panel regenerates the fence and
    // leaves the dispatch line verbatim.
    const covAuditC = scaffold('cov-audit', { config: CODE_CONFIG, pkg: CODE_PKG, src: CLI_SRC });
    run(
      'gen-panel.mjs regenerates the cov-audit consumer workflows',
      'node',
      [covAuditC.S('gen-panel.mjs')],
      covAuditC.dir,
    );
    const covAuditSrc = readFileSync(
      statePath(covAuditC.dir, 'generated-workflows', 'sprint-audit.js'),
      'utf8',
    );
    for (const [what, token] of /** @type {[string, string][]} */ ([
      // The dispatch requests the baked tier const, and the fence carries config-core.mjs's
      // JUDGE_MODEL value: together they pin that every judge runs on the owner's judge tier.
      ['model: JUDGE_MODEL (the baked tier const)', 'model: JUDGE_MODEL'],
      [
        `the baked JUDGE_MODEL value from config-core.mjs (${JUDGE_MODEL})`,
        `const JUDGE_MODEL = ${JSON.stringify(JUDGE_MODEL)}`,
      ],
      [
        'agentType from the baked dispatch map (the per-seat judge persona)',
        'agentType: SEAT_AGENT_TYPES[seat] ?? seat',
      ],
      ['schema: FINDINGS', 'schema: FINDINGS'],
      ["phase: 'Audit'", "phase: 'Audit'"],
      ['the per-seat label `audit:${seat}`', 'label: `audit:${seat}`'],
    ])) {
      if (covAuditSrc.includes(token)) ok(`sprint-audit.js dispatches each judge with ${what}`);
      else bad(`sprint-audit.js dispatch option ${what}`, `missing token: ${token}`);
    }
    // The baked dispatch map: every configured seat maps to its plugin-namespaced registry name
    // (clients.mjs seatAgentType via roster.mjs seatAgentTypes), since a bare-stem dispatch fails
    // in every plugin-installed session. The repo-override (bare) leg is pinned in the gen-panel
    // block, where a .claude/agents shadow file flips the mapping.
    const covAuditSeats = /** @type {string[]} */ (CODE_CONFIG.panel?.audit ?? []);
    const covAuditTypes = /const SEAT_AGENT_TYPES = (\{[^\n]*\})/.exec(covAuditSrc)?.[1];
    expectEq(
      'the baked SEAT_AGENT_TYPES maps every audit seat to its plugin-namespaced registry name',
      covAuditTypes,
      JSON.stringify(Object.fromEntries(covAuditSeats.map((s) => [s, `cc-autopilot:${s}`]))),
    );
    // Code mode bakes the mode-filtered verify enum (inside PANEL_ITEM_BASE): no browser, so no
    // visual-bearing entries.
    expectMatch(
      'the code-mode fence bakes the mode-filtered verify enum (no visual entries)',
      covAuditSrc,
      /"verify":\{"type":"string","enum":\["test","panel"\]\}/,
    );
    // The staleness receipt: the regenerated fence carries a REAL baked fingerprint (64-hex,
    // never the tracked template's '' placeholder) and the result threads the const verbatim,
    // so the manager can hand it to triage.mjs's refusal. The value binding (the fingerprint
    // triage actually accepts) is driven end-to-end in selftest-flow's panel-fingerprint block.
    expectMatch(
      'the generated fence bakes a real PANEL_FINGERPRINT receipt (sha256 hex, not the placeholder)',
      covAuditSrc,
      /const PANEL_FINGERPRINT = "[0-9a-f]{64}"/,
    );
    if (covAuditSrc.includes('fingerprint: PANEL_FINGERPRINT'))
      ok('sprint-audit.js returns the baked fingerprint verbatim in its result');
    else bad('sprint-audit result fingerprint', 'missing token: fingerprint: PANEL_FINGERPRINT');
  });

  // ================================ BLOCK: sprint-generate ================================
  await block('sprint-generate', () => {
    // The PROPOSALS schema contract and the visual regen header, both read from the generated
    // source (a workflow script cannot be imported).
    /** @param {unknown} a @param {unknown} b @returns {boolean} */
    const eqArr = (a, b) =>
      Array.isArray(a) && Array.isArray(b) && JSON.stringify(a) === JSON.stringify(b);
    const genVisualC = scaffold('cov-generate-visual', {
      config: exampleConfig(),
      src: { 'src/App.tsx': 'export const helloMarker = () => null;\n' },
    });
    run(
      'gen-panel.mjs regenerates the visual sprint-generate.js',
      'node',
      [genVisualC.S('gen-panel.mjs')],
      genVisualC.dir,
    );
    const genGenSrc = readFileSync(
      statePath(genVisualC.dir, 'generated-workflows', 'sprint-generate.js'),
      'utf8',
    );

    // The PROPOSALS schema slice closes over the baked enum consts (gen-panel.mjs bakes each as
    // a single `const NAME = [...]` line: SEVERITY_ENUM from triage-core SEVERITY_LEVELS,
    // KIND_ENUM from triage-core GENERATE_KINDS) plus the two shared object fragments
    // (PANEL_SCHEMA_TAIL, PANEL_ITEM_BASE). Parse them all and bind every one into the
    // evaluator; a missing binding would throw the moment the slice references it, silently
    // nulling proposalsItems and turning the pins below into false reds.
    /** @param {string} name @returns {unknown} */
    const bakedEnum = (name) => {
      const m = genGenSrc.match(new RegExp(`const ${name} = (\\[[^\\]]*\\])`));
      if (!m) return null;
      try {
        return new Function(`return (${m[1]})`)();
      } catch {
        return null;
      }
    };
    const bakedSeverityEnum = bakedEnum('SEVERITY_ENUM');
    const bakedKindEnum = bakedEnum('KIND_ENUM');
    /** @param {string} name @returns {unknown} */
    const bakedObject = (name) => {
      const m = genGenSrc.match(new RegExp(`const ${name} = (\\{.*\\})`));
      if (!m) return null;
      try {
        return new Function(`return (${m[1]})`)();
      } catch {
        return null;
      }
    };
    const bakedTail = bakedObject('PANEL_SCHEMA_TAIL');
    const bakedItemBase = bakedObject('PANEL_ITEM_BASE');
    // Slice the PROPOSALS object literal by brace-matching and evaluate it, so the assertions
    // read the real emitted schema.
    const propStart = genGenSrc.indexOf('const PROPOSALS = {');
    const propOpen = genGenSrc.indexOf('{', propStart);
    let propDepth = 0,
      propEnd = -1;
    for (let i = propOpen; i < genGenSrc.length && propEnd < 0; i++) {
      const ch = genGenSrc[i];
      if (ch === '{') propDepth++;
      else if (ch === '}' && --propDepth === 0) propEnd = i + 1;
    }
    let proposalsItems = null;
    if (propStart >= 0 && propEnd > propOpen) {
      try {
        proposalsItems =
          new Function(
            'SEVERITY_ENUM',
            'KIND_ENUM',
            'PANEL_SCHEMA_TAIL',
            'PANEL_ITEM_BASE',
            `return (${genGenSrc.slice(propOpen, propEnd)})`,
          )(bakedSeverityEnum, bakedKindEnum, bakedTail, bakedItemBase).properties?.proposals
            ?.items ?? null;
      } catch {
        proposalsItems = null;
      }
    }
    // The baked tail itself is the single-owner contract both panels spread: pin its two channels
    // and the per-panel noun so a regression in the generator (a dropped field, a wrong noun)
    // cannot hide behind the enum pins below.
    const tailObj =
      /** @type {{ escalations?: { description?: string }, biggestWeakness?: unknown } | null} */ (
        bakedTail
      );
    if (
      tailObj &&
      tailObj.biggestWeakness &&
      tailObj.escalations?.description?.includes('not a proposal')
    )
      ok(
        'sprint-generate PANEL_SCHEMA_TAIL carries escalations ("not a proposal") + biggestWeakness',
      );
    else bad('sprint-generate PANEL_SCHEMA_TAIL', JSON.stringify(tailObj));
    if (
      proposalsItems &&
      eqArr(proposalsItems.required, [
        'title',
        'kind',
        'detail',
        'why',
        'severity',
        'surface',
        'files',
      ])
    )
      ok(
        'sprint-generate PROPOSALS.items.required deep-equals ["title","kind","detail","why","severity","surface","files"]',
      );
    else bad('PROPOSALS.items.required', JSON.stringify(proposalsItems && proposalsItems.required));
    // Kind and severity are DERIVED from the triage-core runtime owners, not re-hardcoded here: a
    // hardcoded expectation would lock in the very vocabulary drift these pins exist to catch (a
    // kind/severity added to triage-core without regenerating the schema would still match the old
    // literal). GENERATE_KINDS owns the panel-generate proposal kinds; SEVERITY_LEVELS owns the
    // severity ladder. The verify.enum pin below reads the enum the baked PANEL_ITEM_BASE
    // fragment carries into the schema.
    if (proposalsItems && eqArr(proposalsItems.properties?.kind?.enum, [...GENERATE_KINDS]))
      ok(
        `sprint-generate PROPOSALS kind.enum deep-equals GENERATE_KINDS ${JSON.stringify([...GENERATE_KINDS])}`,
      );
    else
      bad(
        'PROPOSALS kind.enum',
        `schema=${JSON.stringify(proposalsItems && proposalsItems.properties?.kind?.enum)}, GENERATE_KINDS=${JSON.stringify([...GENERATE_KINDS])}`,
      );
    // GENERATE_KINDS must be a subset of CARD_KINDS: a proposal kind the triager can't file (not in
    // the card vocabulary) would clamp to bug at intake, so the generate schema can only offer kinds
    // the board actually carries.
    expectEq(
      'GENERATE_KINDS is a subset of CARD_KINDS (every proposable kind is a fileable card kind)',
      GENERATE_KINDS.filter((k) => !CARD_KINDS.includes(k)),
      [],
    );
    if (proposalsItems && eqArr(proposalsItems.properties?.severity?.enum, [...SEVERITY_LEVELS]))
      ok(
        `sprint-generate PROPOSALS severity.enum deep-equals SEVERITY_LEVELS ${JSON.stringify([...SEVERITY_LEVELS])}`,
      );
    else
      bad(
        'PROPOSALS severity.enum',
        `schema=${JSON.stringify(proposalsItems && proposalsItems.properties?.severity?.enum)}, SEVERITY_LEVELS=${JSON.stringify([...SEVERITY_LEVELS])}`,
      );
    const CANON_VERIFY = ['visual', 'test', 'panel', 'visual+panel', 'test+visual'];
    if (proposalsItems && eqArr(proposalsItems.properties?.verify?.enum, CANON_VERIFY))
      ok(
        'sprint-generate PROPOSALS verify.enum (via the baked PANEL_ITEM_BASE) is the canonical 5-value visual set',
      );
    else
      bad(
        'PROPOSALS verify.enum',
        `schema=${JSON.stringify(proposalsItems && proposalsItems.properties?.verify?.enum)}`,
      );
    // The baked item base also owns the dedup-key floor: surface must carry minLength 1 so an
    // empty-string surface cannot slip past triage's route bucketing.
    if (proposalsItems && proposalsItems.properties?.surface?.minLength === 1)
      ok(
        'sprint-generate PROPOSALS surface (via PANEL_ITEM_BASE) keeps the minLength 1 dedup floor',
      );
    else
      bad(
        'PROPOSALS surface.minLength',
        JSON.stringify(proposalsItems && proposalsItems.properties?.surface),
      );

    // The regenerated visual header: the visual GENERATION_FOCUS wording and NOT the code one.
    // The FOCUS is baked RESOLVED (gen-panel owns the per-mode fork), so which branch appears is
    // a true mode discriminator.
    const VISUAL_FOCUS =
      'Consider user workflows, accessibility, responsive behavior, feedback, recovery, and interface clarity only where the repository establishes a need.';
    const CODE_FOCUS =
      'Consider public APIs, commands, automation, diagnostics, failure recovery, maintainability, and developer workflows only where the repository establishes a need.';
    if (genGenSrc.includes(VISUAL_FOCUS) && !genGenSrc.includes(CODE_FOCUS))
      ok(
        'the regenerated visual sprint-generate.js carries the visual GENERATION_FOCUS wording and not the code one',
      );
    else
      bad(
        'visual sprint-generate regen',
        `visual focus=${genGenSrc.includes(VISUAL_FOCUS)}, code focus=${genGenSrc.includes(CODE_FOCUS)}`,
      );

    // The staleness receipt, mirrored from the sprint-audit pin: a real baked fingerprint in the
    // fence and the verbatim thread into the result, so BOTH panels hand triage the receipt.
    expectMatch(
      'the generated sprint-generate fence bakes a real PANEL_FINGERPRINT receipt',
      genGenSrc,
      /const PANEL_FINGERPRINT = "[0-9a-f]{64}"/,
    );
    if (genGenSrc.includes('fingerprint: PANEL_FINGERPRINT'))
      ok('sprint-generate.js returns the baked fingerprint verbatim in its result');
    else bad('sprint-generate result fingerprint', 'missing token: fingerprint: PANEL_FINGERPRINT');
  });

  // ================================ BLOCK: gen-panel ================================
  await block('gen-panel', () => {
    // Fail-loud mode/client resolution, the shared type gates driven through the generator, and
    // the JSON.stringify injection-safety contract.

    // (g.0) type-check siblings THROUGH gen-panel itself: verbs, a non-string guardrails element,
    // a non-array app.viewports, and a non-string exercise are all rejected by name in one run
    // (the shared validateConfig table, not a per-generator hand-roll). exercise is hardcoded
    // here rather than looped off CONFIG_FIELDS: a generic loop reading its planted value from
    // the same table a mutation deletes a row from can never catch that deletion.
    const genTypecheckC = scaffold('cov-genpanel-typecheck-siblings', {
      config: {
        ...CODE_CONFIG,
        verbs: 5,
        guardrails: ['fine', { not: 'a string' }],
        app: { viewports: 'desktop' },
        exercise: { not: 'a string' },
      },
      pkg: CODE_PKG,
      src: CLI_SRC,
    });
    const genTypecheck = runFail(
      'gen-panel rejects the four sibling type violations',
      'node',
      [genTypecheckC.S('gen-panel.mjs')],
      genTypecheckC.dir,
    );
    if (
      genTypecheck.status !== 0 &&
      /config\.verbs must be a string/.test(genTypecheck.out) &&
      /config\.guardrails\[1\] must be a string/.test(genTypecheck.out) &&
      /config\.app\.viewports must be an array/.test(genTypecheck.out) &&
      /config\.exercise must be a string shell command/.test(genTypecheck.out)
    )
      ok(
        'gen-panel rejects a non-string verbs, guardrails[1], a non-array app.viewports, AND a non-string exercise by name in one run',
      );
    else bad('gen-panel type siblings', `status=${genTypecheck.status}\n${genTypecheck.out}`);

    // (g.1) a genuinely unresolved mode (no mode, no app.url, no package.json) fails loud with
    // the MODE_UNRESOLVED wording and writes NO workflow file (gen-panel mkdirs the empty
    // generated-workflows dir before resolving, so the file's absence is the real assertion).
    const genUnresolvedC = scaffold('cov-genpanel-unresolved-mode', {
      config: {
        sprint: 'amb-gp',
        branch: 'amb-gp',
        paths: STD_PATHS,
        gates: { test: "node -e 'process.exit(0)'" },
        panel: { audit: ['software-engineer'], generate: ['software-engineer'] },
      },
    });
    const genUnresolved = runFail(
      'gen-panel fails loud on an unresolved mode',
      'node',
      [genUnresolvedC.S('gen-panel.mjs')],
      genUnresolvedC.dir,
    );
    const genUnresolvedWorkflowFile = join(
      genUnresolvedC.dir,
      'notes',
      'sprint',
      'generated-workflows',
      'sprint-audit.js',
    );
    if (
      genUnresolved.status !== 0 &&
      /cannot auto-detect mode/.test(genUnresolved.out) &&
      !existsSync(genUnresolvedWorkflowFile)
    )
      ok(
        'gen-panel: an unresolved mode FAILS LOUD (MODE_UNRESOLVED) and writes no sprint-audit.js, never silently defaulting',
      );
    else
      bad(
        'gen-panel unresolved mode',
        `status=${genUnresolved.status}, fileExists=${existsSync(genUnresolvedWorkflowFile)}\n${genUnresolved.out}`,
      );

    // (g.2) an unknown client on a CODE-mode consumer (where CLIENT is never read again after
    // resolution) still fails before the mode fork: client resolution is mode-independent.
    const genBadClientCodeC = scaffold('cov-genpanel-bad-client-code', {
      config: { ...CODE_CONFIG, client: 'bogus-client' },
      pkg: CODE_PKG,
      src: CLI_SRC,
    });
    const genBadClientCode = runFail(
      'gen-panel rejects an unknown client on a code consumer',
      'node',
      [genBadClientCodeC.S('gen-panel.mjs')],
      genBadClientCodeC.dir,
    );
    const genBadClientWorkflowFile = join(
      genBadClientCodeC.dir,
      'notes',
      'sprint',
      'generated-workflows',
      'sprint-audit.js',
    );
    if (
      genBadClientCode.status !== 0 &&
      /unknown/.test(genBadClientCode.out) &&
      /bogus-client/.test(genBadClientCode.out) &&
      !existsSync(genBadClientWorkflowFile)
    )
      ok(
        'gen-panel: an unknown client on a CODE-mode consumer FAILS LOUD before the mode fork (no workflow emitted)',
      );
    else
      bad(
        'gen-panel unknown client (code mode)',
        `status=${genBadClientCode.status}, fileExists=${existsSync(genBadClientWorkflowFile)}\n${genBadClientCode.out}`,
      );

    // (g.3) injection safety: a config value carrying a backtick, a ${...} interpolation, and a
    // stray quote stays INERT in the baked fence (JSON.stringify escapes it into a string
    // literal). The fence round-trips through new Function and the hostile string comes back as
    // exact data inside PRODUCT/BAR/SEATS.
    const HOSTILE = 'x`${globalThis.INJECTED = 1}"\\`survives';
    // The SEAT variant of the payload drops the quote and backslash (Windows forbids both in
    // filenames) and ships as a real .claude/agents stem: gen-panel now refuses a seat that
    // resolves to no agent (the doctor's bake-time twin, pinned in g.6 below), so the hostile
    // SEATS coverage needs a resolvable hostile name; sprint/bar keep the full payload.
    const HOSTILE_SEAT = 'x`${globalThis.INJECTED = 1}`seat';
    const genInjectC = scaffold('cov-genpanel-inject-safety', {
      config: {
        ...CODE_CONFIG,
        sprint: HOSTILE,
        bar: HOSTILE,
        panel: { audit: [HOSTILE_SEAT, 'software-engineer'], generate: ['software-engineer'] },
      },
      pkg: CODE_PKG,
      src: { ...CLI_SRC, [`.claude/agents/${HOSTILE_SEAT}.md`]: '# hostile-named agent fixture\n' },
    });
    run(
      'gen-panel.mjs regenerates a consumer whose config carries backtick/quote payloads',
      'node',
      [genInjectC.S('gen-panel.mjs')],
      genInjectC.dir,
    );
    const genInjectSrc = readFileSync(
      statePath(genInjectC.dir, 'generated-workflows', 'sprint-audit.js'),
      'utf8',
    );
    let genInjectEvalOk = false;
    let genInjectEvalErr = '';
    try {
      const fenceOpen = genInjectSrc.indexOf('PANEL CONFIG');
      const fenceClose = genInjectSrc.indexOf('════╝', fenceOpen);
      const fenceBody = genInjectSrc.slice(genInjectSrc.indexOf('\n', fenceOpen) + 1, fenceClose);
      const baked = new Function(`${fenceBody}\nreturn { AUDIT_FOCUS, PRODUCT, BAR, SEATS };`)();
      genInjectEvalOk =
        baked.PRODUCT === `the ${HOSTILE} project` &&
        baked.BAR === HOSTILE &&
        Array.isArray(baked.SEATS) &&
        baked.SEATS.includes(HOSTILE_SEAT) &&
        // The baked-resolved AUDIT_FOCUS doubles as the resolved-mode witness (no MODE is baked).
        baked.AUDIT_FOCUS.startsWith('Inspect correctness');
    } catch (e) {
      genInjectEvalErr = errorMessage(e);
    }
    const injectedGlobalSet =
      typeof (/** @type {{ INJECTED?: unknown }} */ (globalThis).INJECTED) !== 'undefined';
    if (genInjectEvalOk && !injectedGlobalSet && genInjectSrc.includes(JSON.stringify(HOSTILE)))
      ok(
        'gen-panel bakes a hostile backtick/interpolation/quote value INERT via JSON.stringify (round-trips as data, executes nothing)',
      );
    else
      bad(
        'gen-panel injection safety',
        `evalOk=${genInjectEvalOk}, evalErr=${genInjectEvalErr}, injectedGlobalSet=${injectedGlobalSet}`,
      );

    // (g.4) a fence marker QUOTED in a config value is inert and must bake fine: gen-panel
    // splices the tracked template into a distinct operational copy that no regeneration ever
    // re-reads, so the quoted marker sits inside a JS string literal in the generated file.
    const OPENp =
      '// \u2554\u2550\u2550\u2550 PANEL CONFIG (regenerated by gen-panel.mjs; do not hand-edit) \u2550\u2550\u2550\u2550\u2557';
    const genFenceC = scaffold('cov-genpanel-fence-scan', {
      config: {
        ...CODE_CONFIG,
        sprint: `marker ${OPENp} in sprint`,
        bar: `marker ${OPENp} in bar`,
      },
      pkg: CODE_PKG,
      src: CLI_SRC,
    });
    const genFence = run(
      'gen-panel bakes config values that quote the fence marker (inert in the operational copy)',
      'node',
      [genFenceC.S('gen-panel.mjs')],
      genFenceC.dir,
    );
    expectMatch(
      'the marker-quoting config regenerated both panel scripts',
      genFence,
      /Panel scripts regenerated from cc-autopilot\.config\.json/,
    );

    // (g.5) an absent config.panel.audit bakes SEATS as an empty array (the `?? []` default), and
    // the audit extraLines (BAR, GUARDRAILS) are still present. The zero-seat side is legal
    // config (the doctor only requires the audit+generate UNION), so generation succeeds, but it
    // must (a) warn to stderr and (b) bake a note that names config.panel.audit as the cause:
    // the workflow's own guard cannot tell a generated zero-seat copy from the ungenerated
    // template (both have SEATS []), and the template's "run gen-panel.mjs first" note sent the
    // autonomous manager into a regenerate-and-redispatch loop while the audit half of every
    // refill silently produced nothing.
    const genNoAuditC = scaffold('cov-genpanel-no-audit-seats', {
      config: (() => {
        const { panel, ...rest } = CODE_CONFIG;
        return { ...rest, panel: { generate: panel.generate } };
      })(),
      pkg: CODE_PKG,
      src: CLI_SRC,
    });
    const genNoAudit = spawnCapture([genNoAuditC.S('gen-panel.mjs')], genNoAuditC.dir);
    expectEq(
      'gen-panel.mjs exits 0 with config.panel.audit absent (a one-sided panel is legal config)',
      genNoAudit.status,
      0,
    );
    expectMatch(
      'gen-panel warns to stderr that the zero-seat panel returns no findings',
      genNoAudit.stderr,
      /⚠ sprint-audit\.js: config\.panel\.audit is empty/,
    );
    const genNoAuditSrc = readFileSync(
      statePath(genNoAuditC.dir, 'generated-workflows', 'sprint-audit.js'),
      'utf8',
    );
    if (
      genNoAuditSrc.includes('const SEATS = []') &&
      /const BAR = /.test(genNoAuditSrc) &&
      /const GUARDRAILS = /.test(genNoAuditSrc)
    )
      ok(
        'gen-panel: an absent config.panel.audit bakes `const SEATS = []`, with the BAR/GUARDRAILS extraLines still present',
      );
    else
      bad(
        'gen-panel absent panel.audit',
        `SEATS line: ${(genNoAuditSrc.match(/const SEATS = .*/) || ['<none>'])[0]}`,
      );
    if (
      genNoAuditSrc.includes(
        'const EMPTY_PANEL_NOTE = "config.panel.audit is empty (0 seats baked)',
      ) &&
      !genNoAuditSrc.includes('No panel config inlined')
    )
      ok(
        'the generated zero-seat copy bakes the accurate diagnosis (config.panel.audit is empty), not the template\'s "run gen-panel.mjs first" note',
      );
    else
      bad(
        'gen-panel zero-seat note',
        `${(genNoAuditSrc.match(/const EMPTY_PANEL_NOTE = .*/) || ['<none>'])[0]}`,
      );

    // (g.6) the doctor's seat-resolution twin at bake time (roster.mjs seatProblems, the one
    // owner of the resolution facts and message spellings): a panel seat resolving to no agent,
    // and the non-seatable synthesizer seated as a judge, are each refused BEFORE any workflow
    // is written, so a skipped doctor cannot bake a phantom seat that fails mid-convening.
    const genBogusSeatC = scaffold('cov-genpanel-bogus-seat', {
      config: {
        ...CODE_CONFIG,
        panel: { audit: ['no-such-judge-xyz'], generate: ['software-engineer'] },
      },
      pkg: CODE_PKG,
      src: CLI_SRC,
    });
    const genBogusSeat = runFail(
      'gen-panel refuses a panel seat with no matching agent',
      'node',
      [genBogusSeatC.S('gen-panel.mjs')],
      genBogusSeatC.dir,
    );
    if (
      genBogusSeat.status === 1 &&
      /panel seat "no-such-judge-xyz" has no matching agent \(a bundled judge or one of: /.test(
        genBogusSeat.out,
      ) &&
      !existsSync(statePath(genBogusSeatC.dir, 'generated-workflows', 'sprint-audit.js'))
    )
      ok("gen-panel refuses the bogus seat with the doctor's message shape and writes no workflow");
    else bad('gen-panel bogus seat', `status=${genBogusSeat.status}\n${genBogusSeat.out}`);
    // The seated synthesizer (the doctor's metaSeat pin, mirrored at bake time): it resolves on
    // disk, so existence alone would wave it through; the roster-derived non-seatable set
    // refuses it, and the per-side `where` names the exact config key.
    const genMetaSeatC = scaffold('cov-genpanel-meta-seat', {
      config: {
        ...CODE_CONFIG,
        panel: { audit: ['software-engineer'], generate: ['synthesizer'] },
      },
      pkg: CODE_PKG,
      src: CLI_SRC,
    });
    const genMetaSeat = runFail(
      'gen-panel refuses the synthesizer seated as a panel judge',
      'node',
      [genMetaSeatC.S('gen-panel.mjs')],
      genMetaSeatC.dir,
    );
    if (
      genMetaSeat.status === 1 &&
      /seat "synthesizer" is a non-seatable meta judge and must not appear in config\.panel\.generate/.test(
        genMetaSeat.out,
      )
    )
      ok('the non-seatable refusal names the exact panel side (config.panel.generate)');
    else bad('gen-panel seated synthesizer', `status=${genMetaSeat.status}\n${genMetaSeat.out}`);

    // (g.7) the repo-override leg of the dispatch map: a consumer .claude/agents/<seat>.md
    // shadows the bundled judge, so THAT seat bakes its BARE stem (the loose file registers bare
    // in the session registry) while an unshadowed seat stays plugin-namespaced. This is the
    // other half of the sprint-audit block's all-namespaced pin, flipped by the one I/O fact
    // roster.mjs seatAgentTypes reads.
    const genOverrideC = scaffold('cov-genpanel-agent-override', {
      config: {
        ...CODE_CONFIG,
        panel: {
          audit: ['software-engineer', 'product-distiller'],
          generate: ['software-engineer'],
        },
      },
      pkg: CODE_PKG,
      src: {
        ...CLI_SRC,
        '.claude/agents/software-engineer.md':
          '---\nname: software-engineer\n---\nlocal override\n',
      },
    });
    run(
      'gen-panel.mjs bakes the override consumer workflows',
      'node',
      [genOverrideC.S('gen-panel.mjs')],
      genOverrideC.dir,
    );
    const genOverrideSrc = readFileSync(
      statePath(genOverrideC.dir, 'generated-workflows', 'sprint-audit.js'),
      'utf8',
    );
    expectMatch(
      'a .claude/agents-shadowed seat bakes its BARE stem while the unshadowed seat stays namespaced',
      genOverrideSrc,
      /const SEAT_AGENT_TYPES = \{"software-engineer":"software-engineer","product-distiller":"cc-autopilot:product-distiller"\}/,
    );
  });

  // ================================ BLOCK: archive-done ================================
  await block('archive-done', () => {
    // Readback fidelity, idempotency, the merge + replace paths, and log compaction.
    /** @param {{ dir: string }} c */
    const archiveOf = (c) => statePath(c.dir, 'board.archive.json');

    // ── A. readback fidelity + live stub: a done card's heavy fields land in full in the
    // archive; the live board keeps only a stub (archived:true + STUB_FIELDS, no detail/result).
    const covA = scaffold('cov-archive-readback', { config: CODE_CONFIG, pkg: CODE_PKG });
    writeBoard(covA.dir, [
      {
        id: 'COVA-1',
        kind: 'chore',
        severity: 'med',
        surface: '/',
        title: 'a done card with weight',
        detail: 'the heavy detail body the stub must shed',
        result: { summary: 'fixed the thing', filesTouched: ['src/x.ts'] },
        evidence: ['screenshot.png'],
        files: ['src/x.ts'],
        verify: 'visual',
        status: 'done',
      },
    ]);
    const covAOut = run(
      'archive-done.mjs compacts a heavy done card',
      'node',
      [covA.S('archive-done.mjs')],
      covA.dir,
    );
    expectMatch(
      'archive-done reports 1 archived card',
      covAOut,
      /archived 1 done\/wontfix card\(s\)/,
    );
    const covArch = readJson(archiveOf(covA));
    const covAEntry = Array.isArray(covArch.cards)
      ? covArch.cards.find((/** @type {Card} */ c) => c.id === 'COVA-1')
      : undefined;
    if (covAEntry && covAEntry.detail && covAEntry.result?.summary === 'fixed the thing')
      ok('the archived entry RETAINS the heavy fields (detail + result.summary)');
    else bad('archive readback', JSON.stringify(covAEntry));
    const covALive = readJson(boardOf(covA));
    const covAStub = covALive.cards.find((/** @type {Card} */ c) => c.id === 'COVA-1');
    if (
      covAStub &&
      covAStub.archived === true &&
      !('detail' in covAStub) &&
      !('result' in covAStub)
    )
      ok('the live board keeps a STUB (archived:true, no detail, no result)');
    else bad('live stub shape', JSON.stringify(covAStub));
    if (covAStub && covAStub.surface === '/' && covAStub.title === 'a done card with weight')
      ok('the stub RETAINS surface and title (STUB_FIELDS) so the triager can dedup against it');
    else bad('stub dedup fields', JSON.stringify(covAStub));

    // ── B. idempotency: a second run on the now-stubbed board is a clean no-op (exit 0 via
    // run(), "Nothing to archive", archive length unchanged).
    const covArchLenBefore = readJson(archiveOf(covA)).cards.length;
    const covBOut = run(
      'a second archive-done run exits 0',
      'node',
      [covA.S('archive-done.mjs')],
      covA.dir,
    );
    expectMatch('the second run reports "Nothing to archive"', covBOut, /Nothing to archive/);
    expectEq(
      'the archive length is unchanged on the no-op run',
      readJson(archiveOf(covA)).cards.length,
      covArchLenBefore,
    );

    // ── C. merge path: a pre-existing archive is merged into, prior full cards preserved.
    const covC = scaffold('cov-archive-merge', { config: CODE_CONFIG, pkg: CODE_PKG });
    writeJson(archiveOf(covC), {
      note: 'Full done/wontfix cards compacted off board.json. The live board keeps a stub per id.',
      cards: [
        {
          id: 'COVC-PRIOR',
          kind: 'chore',
          severity: 'low',
          surface: '/',
          title: 'a prior wave card',
          detail: 'prior heavy detail to preserve',
          status: 'done',
        },
      ],
    });
    writeBoard(covC.dir, [
      {
        id: 'COVC-NEW',
        kind: 'chore',
        severity: 'med',
        surface: '/',
        title: 'a fresh done card',
        detail: 'new heavy detail',
        files: ['src/y.ts'],
        verify: 'visual',
        status: 'wontfix',
      },
    ]);
    run(
      'archive-done.mjs merges into a pre-existing archive',
      'node',
      [covC.S('archive-done.mjs')],
      covC.dir,
    );
    const covCArch = readJson(archiveOf(covC));
    const covCIds = covCArch.cards.map((/** @type {Card} */ c) => c.id);
    if (
      covCArch.cards.length === 2 &&
      covCIds.includes('COVC-PRIOR') &&
      covCIds.includes('COVC-NEW')
    )
      ok('the archive holds BOTH the prior and the newly-archived card (merged, not clobbered)');
    else bad('archive merge', `length=${covCArch.cards.length}, ids=${covCIds.join(', ')}`);
    const covCPrior = covCArch.cards.find((/** @type {Card} */ c) => c.id === 'COVC-PRIOR');
    expectEq(
      "the prior card's heavy detail survived the merge",
      covCPrior?.detail,
      'prior heavy detail to preserve',
    );

    // ── D. id-less cards: the compactor is STRICT (its keyed replace could lose a duplicate's
    // body), so a board whose cards lack ids is refused with a pointer at reconcile.mjs, the one
    // repair door. After reconcile assigns recovered ids, the same archive run compacts BOTH
    // cards in full (no undefined-id dedup collision, nothing silently lost).
    const covD = scaffold('cov-archive-idless', { config: CODE_CONFIG, pkg: CODE_PKG });
    writeBoard(covD.dir, [
      {
        kind: 'chore',
        severity: 'low',
        surface: '/',
        title: 'first id-less done card',
        detail: 'first heavy detail, must not be lost',
        status: 'done',
      },
      {
        kind: 'chore',
        severity: 'low',
        surface: '/',
        title: 'second id-less done card',
        detail: 'second heavy detail, must not be lost',
        status: 'done',
      },
    ]);
    const covDRefusal = runFail(
      'archive-done.mjs refuses a board with id-less cards',
      'node',
      [covD.S('archive-done.mjs')],
      covD.dir,
    );
    expectMatch(
      'the refusal is the clean dialect line naming the repair door (reconcile.mjs), not a raw stack',
      covDRefusal.out,
      /✗ cc-autopilot: .*duplicate or missing card id\(s\).*reconcile\.mjs/,
    );
    run(
      'reconcile.mjs repairs the id-less board (recovered ids)',
      'node',
      [covD.S('reconcile.mjs')],
      covD.dir,
    );
    expectEq(
      'reconcile assigned recovered-N ids to both id-less cards (status untouched)',
      readJson(boardOf(covD)).cards.map((/** @type {Card} */ c) => `${c.id}:${c.status}`),
      ['recovered-1:done', 'recovered-2:done'],
    );
    const covDOut = run(
      'archive-done.mjs archives the repaired cards',
      'node',
      [covD.S('archive-done.mjs')],
      covD.dir,
    );
    expectMatch(
      'both repaired cards are archived (2)',
      covDOut,
      /archived 2 done\/wontfix card\(s\)/,
    );
    const covDArch = readJson(archiveOf(covD));
    expectEq(
      'the FIRST id-less card is archived in full',
      covDArch.cards.find((/** @type {Card} */ c) => c.title === 'first id-less done card')?.detail,
      'first heavy detail, must not be lost',
    );
    expectEq(
      'the SECOND id-less card is ALSO archived in full (no undefined-id dedup collision)',
      covDArch.cards.find((/** @type {Card} */ c) => c.title === 'second id-less done card')
        ?.detail,
      'second heavy detail, must not be lost',
    );
    expectEq(
      'both id-less cards were stubbed off the live board',
      readJson(boardOf(covD)).cards.filter((/** @type {Card} */ c) => c.archived === true).length,
      2,
    );

    // ── E. re-archival REPLACES by id, never skips and never duplicates: a card full on the
    // board AND already present in the archive under the same id (a requeued-and-resettled card,
    // or a crash between the two writes) must end as ONE archive entry holding the BOARD's newer
    // copy, with the board card re-stubbed.
    const covE = scaffold('cov-archive-replace', { config: CODE_CONFIG, pkg: CODE_PKG });
    writeJson(archiveOf(covE), {
      note: 'Full done/wontfix cards compacted off board.json. The live board keeps a stub per id.',
      cards: [
        {
          id: 'COVE-1',
          kind: 'chore',
          severity: 'med',
          surface: '/',
          title: 'a resettled card',
          detail: 'stale archived copy from the first settle',
          status: 'done',
        },
      ],
    });
    writeBoard(covE.dir, [
      {
        id: 'COVE-1',
        kind: 'chore',
        severity: 'med',
        surface: '/',
        title: 'a resettled card',
        detail: 'fresh board copy from the second settle',
        status: 'done',
      },
    ]);
    run(
      'archive-done.mjs re-archives a card already present in the archive',
      'node',
      [covE.S('archive-done.mjs')],
      covE.dir,
    );
    const covEMatches = readJson(archiveOf(covE)).cards.filter(
      (/** @type {Card} */ c) => c.id === 'COVE-1',
    );
    expectEq(
      'the archive holds exactly ONE entry for the id (no duplicate push)',
      covEMatches.length,
      1,
    );
    expectEq(
      'the archived copy is REPLACED with the newer board card, not skipped',
      covEMatches[0]?.detail,
      'fresh board copy from the second settle',
    );
    const covEStub = readJson(boardOf(covE)).cards.find(
      (/** @type {Card} */ c) => c.id === 'COVE-1',
    );
    if (covEStub && covEStub.archived === true && !('detail' in covEStub))
      ok('the board card is re-stubbed on the replacing run');
    else bad('replace re-stub', JSON.stringify(covEStub));

    // ── F. isStub requires BOTH no-detail AND archived:true: (i) archived:true with detail still
    // present is re-compacted; (ii) a thin done card without the flag is archived, not mistaken
    // for a stub.
    const covF = scaffold('cov-archive-isstub-corners', { config: CODE_CONFIG, pkg: CODE_PKG });
    writeBoard(covF.dir, [
      {
        id: 'COVF-ARCHIVED-WITH-DETAIL',
        kind: 'chore',
        severity: 'med',
        surface: '/',
        title: 'archived flag set but detail still present',
        detail: 'must be re-compacted, not skipped',
        archived: true,
        status: 'done',
      },
      {
        id: 'COVF-THIN-NO-ARCHIVED-FLAG',
        kind: 'chore',
        severity: 'med',
        surface: '/',
        title: 'a hand-authored thin card with no detail and no archived flag',
        status: 'done',
      },
    ]);
    const covFOut = run(
      'archive-done.mjs compacts both isStub corners',
      'node',
      [covF.S('archive-done.mjs')],
      covF.dir,
    );
    expectMatch(
      'both corners are treated as non-stubs (2)',
      covFOut,
      /archived 2 done\/wontfix card\(s\)/,
    );
    const covFArch = readJson(archiveOf(covF));
    expectEq(
      '(i) the archived:true-but-has-detail card is re-compacted into the archive',
      covFArch.cards.find((/** @type {Card} */ c) => c.id === 'COVF-ARCHIVED-WITH-DETAIL')?.detail,
      'must be re-compacted, not skipped',
    );
    expectEq(
      '(ii) the thin done card lacking detail (and the flag) is archived, not mistaken for a stub',
      covFArch.cards.some((/** @type {Card} */ c) => c.id === 'COVF-THIN-NO-ARCHIVED-FLAG'),
      true,
    );
    const covFLive = readJson(boardOf(covF));
    const covFLiveA = covFLive.cards.find(
      (/** @type {Card} */ c) => c.id === 'COVF-ARCHIVED-WITH-DETAIL',
    );
    const covFLiveB = covFLive.cards.find(
      (/** @type {Card} */ c) => c.id === 'COVF-THIN-NO-ARCHIVED-FLAG',
    );
    if (
      covFLiveA?.archived === true &&
      !('detail' in (covFLiveA ?? {})) &&
      covFLiveB?.archived === true &&
      !('detail' in (covFLiveB ?? {}))
    )
      ok('the live board stubs both corner cards (archived:true, no detail)');
    else bad('isStub corner stubs', JSON.stringify([covFLiveA, covFLiveB]));

    // ── G. a present-but-corrupt archive (valid JSON, no cards array) surfaces the pointed
    // assertCardsArray diagnostic naming the archive path, not a raw TypeError.
    const covG = scaffold('cov-archive-corrupt', { config: CODE_CONFIG, pkg: CODE_PKG });
    writeBoard(covG.dir, [
      {
        id: 'COVG-1',
        kind: 'chore',
        severity: 'low',
        surface: '/',
        title: 'the archive read throws first',
        detail: 'x',
        status: 'done',
      },
    ]);
    writeJson(archiveOf(covG), { note: 'corrupted, no cards array' });
    const covGRes = runFail(
      'archive-done refuses a corrupt archive',
      'node',
      [covG.S('archive-done.mjs')],
      covG.dir,
    );
    if (
      covGRes.status !== 0 &&
      /cc-autopilot:/.test(covGRes.out) &&
      /has no `cards` array/.test(covGRes.out) &&
      covGRes.out.includes(archiveOf(covG))
    )
      ok('a corrupt board.archive.json throws the pointed diagnostic naming the archive path');
    else bad('corrupt archive diagnostic', `status=${covGRes.status}\n${covGRes.out}`);

    // ── H. crash-safe write order: the archive write precedes the board write in the source. A
    // clean run ends byte-identical under either order, so the call order is pinned against the
    // source text the scaffolded consumer runs.
    const covHSrc = readFileSync(covA.S('archive-done.mjs'), 'utf8');
    const covHArchiveWriteIdx = covHSrc.indexOf('writeJSONAtomic(BOARD_ARCHIVE');
    const covHBoardWriteIdx = covHSrc.indexOf('writeJSONAtomic(BOARD,');
    if (
      covHArchiveWriteIdx >= 0 &&
      covHBoardWriteIdx >= 0 &&
      covHArchiveWriteIdx < covHBoardWriteIdx
    )
      ok(
        'writeJSONAtomic(BOARD_ARCHIVE) is called BEFORE writeJSONAtomic(BOARD) (crash-safe order)',
      );
    else
      bad(
        'archive/board write order',
        `archiveIdx=${covHArchiveWriteIdx}, boardIdx=${covHBoardWriteIdx}`,
      );

    // ── I. log compaction: entries stamped more than LOG_KEEP_WAVES (10) waves behind the cursor
    // move to archive.log in order; entries at the cutoff, without a wave, or with a non-numeric
    // wave stay live rather than being guessed at.
    const covL = scaffold('cov-archive-log', { config: CODE_CONFIG, pkg: CODE_PKG });
    writeBoard(covL.dir, [], {
      cursor: { wave: 15, phase: 'idle', note: '' },
      log: [
        { wave: 1, phase: 'fix', msg: 'ancient entry ages out' },
        { wave: 4, phase: 'fix', msg: 'one below the cutoff ages out' },
        { wave: 5, phase: 'fix', msg: 'exactly at the cutoff stays' },
        { phase: 'fix', msg: 'no wave stamp stays' },
        { wave: 'x', phase: 'fix', msg: 'non-numeric wave stays' },
      ],
    });
    const covLOut = run(
      'archive-done.mjs compacts log entries older than the live tail',
      'node',
      [covL.S('archive-done.mjs')],
      covL.dir,
    );
    expectMatch(
      'stdout names the moved log entries and the cutoff wave',
      covLOut,
      /log: moved 2 entries older than wave 5 to the archive; 3 stay live/,
    );
    const covLArch = readJson(archiveOf(covL));
    expectEq(
      'the aged entries land in archive.log in order',
      JSON.stringify((covLArch.log ?? []).map((/** @type {{ msg?: string }} */ e) => e.msg)),
      JSON.stringify(['ancient entry ages out', 'one below the cutoff ages out']),
    );
    expectEq(
      'the live board keeps the at-cutoff, unstamped, and non-numeric entries in order',
      JSON.stringify(readJson(boardOf(covL)).log.map((/** @type {{ msg?: string }} */ e) => e.msg)),
      JSON.stringify([
        'exactly at the cutoff stays',
        'no wave stamp stays',
        'non-numeric wave stays',
      ]),
    );
    const covLAgain = run(
      'a second log-compaction run is a no-op',
      'node',
      [covL.S('archive-done.mjs')],
      covL.dir,
    );
    expectMatch(
      'the no-op names both empty sources (no full cards, no aged log entries)',
      covLAgain,
      /Nothing to archive: no full done\/wontfix cards on the board and no log entries older than the live tail/,
    );

    // ── J. a board carrying EVERY status at once: only done/wontfix are archived; every other
    // card comes back deep-equal to its original (byte-identical fixture, untouched by the pass).
    const covS = scaffold('cov-archive-all-status', { config: CODE_CONFIG, pkg: CODE_PKG });
    // Derive the non-archived statuses from statuses.mjs (the runtime owner) rather than re-listing
    // them: the whole vocabulary minus the two SETTLED terminals that archive-done stubs off. So a
    // status added to the owner automatically joins this every-status fixture.
    const liveStatuses = CARD_STATUSES.filter((status) => !SETTLED_SET.has(status));
    const liveCards = liveStatuses.map((status, i) => ({
      id: `KEEP-${i}`,
      kind: 'chore',
      severity: 'low',
      surface: '/',
      title: `live ${status} card`,
      detail: `live detail ${status}`,
      files: ['src/k.ts'],
      status,
    }));
    writeBoard(covS.dir, [
      ...liveCards,
      {
        id: 'GO-DONE',
        kind: 'chore',
        severity: 'low',
        surface: '/',
        title: 'done card goes',
        detail: 'archived detail',
        status: 'done',
      },
      {
        id: 'GO-WONTFIX',
        kind: 'chore',
        severity: 'low',
        surface: '/',
        title: 'wontfix card goes',
        detail: 'archived detail',
        status: 'wontfix',
      },
    ]);
    const covSOut = run(
      'archive-done.mjs runs against a board carrying every status at once',
      'node',
      [covS.S('archive-done.mjs')],
      covS.dir,
    );
    expectMatch(
      'only the done/wontfix pair is archived',
      covSOut,
      /archived 2 done\/wontfix card\(s\)/,
    );
    const covSLive = readJson(boardOf(covS));
    for (const original of liveCards) {
      const afterCard = covSLive.cards.find((/** @type {Card} */ c) => c.id === original.id);
      expectEq(
        `the ${original.status} card is untouched by archiving (deep-equal)`,
        JSON.stringify(afterCard),
        JSON.stringify(original),
      );
    }
    const covSArchIds = readJson(archiveOf(covS)).cards.map((/** @type {Card} */ c) => c.id);
    if (
      covSArchIds.includes('GO-DONE') &&
      covSArchIds.includes('GO-WONTFIX') &&
      covSArchIds.length === 2
    )
      ok('the archive holds exactly the done + wontfix pair');
    else bad('every-status archive ids', JSON.stringify(covSArchIds));
  });

  // ================================ BLOCK: reconcile ================================
  await block('reconcile', async () => {
    // The crash reaper: cursor parking, the no-op early-exit, the lock release-reason taxonomy,
    // blocked-card reaping with blockedBy stripping, keptFiles clearing, and the spot-audit nag.
    /** @param {string} sprint */
    const RECON_CFG = (sprint) => ({
      sprint,
      branch: sprint,
      mode: 'visual',
      paths: STD_PATHS,
      app: { url: 'http://x', surfaces: ['/'], viewports: [{ label: 'd', width: 1 }] },
      panel: { audit: ['interface-craftsperson'], generate: ['interface-craftsperson'] },
    });

    // (1) cursor parking + preservation: the spread keeps wave history and sibling-owned cursor
    // fields; only phase/note are overridden, and a reconcile log entry records the park.
    const covCursorC = scaffold('cov-reconcile-cursor', { config: RECON_CFG('cov-cursor') });
    writeBoard(
      covCursorC.dir,
      [{ id: 'STUCK-9', status: 'verifying', title: 't', detail: 'bounce note: keep me' }],
      {
        cursor: { wave: 7, phase: 'fix', note: 'crashed mid-fix', lastSpotAuditWave: 5 },
      },
    );
    run(
      'reconcile.mjs runs against a crashed board (cursor phase "fix", wave 7)',
      'node',
      [covCursorC.S('reconcile.mjs')],
      covCursorC.dir,
    );
    const covCursorRes = readJson(boardOf(covCursorC));
    expectEq(
      'reconcile parks the crashed cursor at phase "idle"',
      covCursorRes.cursor?.phase,
      'idle',
    );
    expectEq('reconcile PRESERVES cursor.wave (history)', covCursorRes.cursor?.wave, 7);
    expectEq(
      'reconcile PRESERVES cursor.lastSpotAuditWave (a sibling-owned cursor field)',
      covCursorRes.cursor?.lastSpotAuditWave,
      5,
    );
    expectMatch(
      'cursor.note records the prior phase',
      String(covCursorRes.cursor?.note ?? ''),
      /Prior phase was "fix"/,
    );
    const covReconLog = (covCursorRes.log ?? []).find(
      (/** @type {Record<string, unknown>} */ e) => e['phase'] === 'reconcile',
    );
    if (covReconLog && covReconLog.wave === 7 && /cursor "fix"→idle/.test(String(covReconLog.msg)))
      ok('reconcile appends a phase:"reconcile" log entry stamped wave 7 recording the park');
    else bad('reconcile park log entry', JSON.stringify(covReconLog));

    // (2) nothing-to-reconcile no-op: a clean board is left byte-identical (the early-exit runs
    // before any write) and exits 0 (asserted by run()).
    const covNoopC = scaffold('cov-reconcile-noop', { config: RECON_CFG('cov-noop') });
    writeBoard(
      covNoopC.dir,
      [
        { id: 'DONE-1', status: 'done', title: 't', detail: 'd' },
        { id: 'TODO-1', status: 'todo', title: 't', detail: 'd' },
      ],
      { cursor: { wave: 3, phase: 'idle', note: '' } },
    );
    const covNoopBefore = readFileSync(boardOf(covNoopC), 'utf8');
    const covNoopOut = run(
      'reconcile.mjs exits 0 on a clean board',
      'node',
      [covNoopC.S('reconcile.mjs')],
      covNoopC.dir,
    );
    expectMatch('reconcile reports "nothing to reconcile"', covNoopOut, /nothing to reconcile/);
    expectEq(
      'reconcile leaves the clean board bytes UNCHANGED',
      readFileSync(boardOf(covNoopC), 'utf8'),
      covNoopBefore,
    );

    // (3) release reasons: three FRESH locks (staleness is not the trigger) released purely on
    // card state, with the three distinct reasons in the log and stdout; a seeded keptFiles is
    // cleared alongside (the wave that accepted it is dead).
    const covReasonsC = scaffold('cov-reconcile-reasons', { config: RECON_CFG('cov-reasons') });
    const covFresh = new Date(Date.now() - 60 * 1000).toISOString();
    writeBoard(
      covReasonsC.dir,
      [
        { id: 'R-DONE', status: 'done', title: 't', detail: 'd' },
        { id: 'R-TODO', status: 'todo', title: 't', detail: 'd' },
      ],
      {
        cursor: { wave: 4, phase: 'idle', note: '', keptFiles: ['src/kept.ts'] },
        locks: [
          { cardId: 'R-DONE', agent: 'a', since: covFresh },
          { cardId: 'R-GONE', agent: 'b', since: covFresh },
          { cardId: 'R-TODO', agent: 'c', since: covFresh },
        ],
      },
    );
    // Seed EVERY receipt shape (the gate-verdict file, a wired-pass per-card file inside its
    // directory, and the diff-verdict file) so step 5's sweep is pinned on the whole
    // RECEIPT_FILES set, including the directory shape: an rmSync without
    // `recursive` throws on the dir and would abort the whole reap. The baseline-green receipt
    // is seeded too: it deliberately sits OUTSIDE RECEIPT_FILES (code-mode claim consumes it
    // mid-wave), so step 5 must name it explicitly or a dead wave's baseline green would exempt
    // the recovered session from re-proving its own BASE.
    writeFileSync(
      statePath(covReasonsC.dir, GATE_VERDICT_FILE),
      JSON.stringify({ cardIds: ['R-DONE'], pass: true, tree: '0'.repeat(40), at: covFresh }) +
        '\n',
    );
    mkdirSync(statePath(covReasonsC.dir, WIRED_PASS_DIR), { recursive: true });
    writeFileSync(
      statePath(covReasonsC.dir, WIRED_PASS_DIR, wiredPassFileName('R-DONE')),
      JSON.stringify({ cardId: 'R-DONE', tree: '0'.repeat(40) }) + '\n',
    );
    writeFileSync(
      statePath(covReasonsC.dir, DIFF_VERDICT_FILE),
      JSON.stringify({
        base: '0'.repeat(40),
        expected: ['src/kept.ts'],
        tree: '0'.repeat(40),
        at: covFresh,
      }) + '\n',
    );
    writeFileSync(
      statePath(covReasonsC.dir, BASELINE_GREEN_FILE),
      JSON.stringify({ tree: '0'.repeat(40), at: covFresh }) + '\n',
    );
    const covReasonsOut = run(
      'reconcile.mjs releases three fresh locks on done / absent / todo cards',
      'node',
      [covReasonsC.S('reconcile.mjs')],
      covReasonsC.dir,
    );
    expectEq(
      "reconcile step 5 swept the dead wave's gate-verdict receipt",
      existsSync(statePath(covReasonsC.dir, GATE_VERDICT_FILE)),
      false,
    );
    expectEq(
      "reconcile step 5 swept the dead wave's wired-pass receipt DIRECTORY (recursive rm)",
      existsSync(statePath(covReasonsC.dir, WIRED_PASS_DIR)),
      false,
    );
    expectEq(
      "reconcile step 5 swept the dead wave's diff-verdict receipt",
      existsSync(statePath(covReasonsC.dir, DIFF_VERDICT_FILE)),
      false,
    );
    expectEq(
      "reconcile step 5 swept the dead wave's baseline-green receipt (named explicitly, outside RECEIPT_FILES)",
      existsSync(statePath(covReasonsC.dir, BASELINE_GREEN_FILE)),
      false,
    );
    const covReasonsRes = readJson(boardOf(covReasonsC));
    expectEq('reconcile released ALL three fresh locks', (covReasonsRes.locks ?? []).length, 0);
    const covLogMsg = String(
      (covReasonsRes.log ?? []).find(
        (/** @type {Record<string, unknown>} */ e) => e['phase'] === 'reconcile',
      )?.msg ?? '',
    );
    expectMatch(
      'the done-card lock releases with reason "card done"',
      covLogMsg,
      /R-DONE:card done/,
    );
    expectMatch(
      'the absent-card lock releases with reason "card gone"',
      covLogMsg,
      /R-GONE:card gone/,
    );
    expectMatch(
      'the todo-card lock releases with reason "wave dead (card not in-flight)"',
      covLogMsg,
      /R-TODO:wave dead \(card not in-flight\)/,
    );
    if (
      covReasonsOut.includes('card done') &&
      covReasonsOut.includes('card gone') &&
      covReasonsOut.includes('wave dead (card not in-flight)')
    )
      ok('reconcile stdout names all three release reasons');
    else bad('release reasons stdout', covReasonsOut);
    expectEq(
      'reconcile clears cursor.keptFiles on a dead wave',
      'keptFiles' in (covReasonsRes.cursor ?? {}),
      false,
    );
    expectMatch(
      'the log entry records the keptFiles clearing',
      covLogMsg,
      /cleared 1 kept file\(s\)/,
    );
    expectMatch(
      'stdout explains the keptFiles clearing',
      covReasonsOut,
      /cleared cursor\.keptFiles \(1 file\(s\)\)/,
    );

    // (3b) a keptFiles-only board is NOT a no-op: accept parks the cursor at idle and drops the
    // locks, so a session dying between an accept and checkpoint leaves the freeze as the ONLY
    // dead-wave residue; reconcile must still clear it or the next wave's claims stay refused.
    const covKeptOnlyC = scaffold('cov-reconcile-kept-only', {
      config: RECON_CFG('cov-kept-only'),
    });
    writeBoard(covKeptOnlyC.dir, [{ id: 'K-DONE', status: 'done', title: 't', detail: 'd' }], {
      cursor: { wave: 5, phase: 'idle', note: '', keptFiles: ['src/kept.ts'] },
    });
    const covKeptOnlyOut = run(
      'reconcile.mjs reaps a keptFiles-only board (idle cursor, no locks, no stuck cards)',
      'node',
      [covKeptOnlyC.S('reconcile.mjs')],
      covKeptOnlyC.dir,
    );
    expectEq(
      'the keptFiles-only freeze is cleared',
      'keptFiles' in (readJson(boardOf(covKeptOnlyC)).cursor ?? {}),
      false,
    );
    expectMatch(
      'stdout reports the clearing (not "nothing to reconcile")',
      covKeptOnlyOut,
      /cleared cursor\.keptFiles \(1 file\(s\)\)/,
    );

    // (4) a `blocked` card whose SOLE blocker is still live on the board is left alone by BOTH
    // step 1 (blocked is not in STUCK) and step 1b (nothing dangling): a genuine stuck card
    // forces a real reconcile so the steps actually execute over it.
    const covLiveBlockC = scaffold('cov-reconcile-live-block', {
      config: RECON_CFG('cov-live-block'),
    });
    writeBoard(
      covLiveBlockC.dir,
      [
        { id: 'LIVE-BLOCKER', status: 'todo', title: 't', detail: 'd' },
        {
          id: 'LIVE-BLOCKED',
          status: 'blocked',
          title: 't',
          detail: 'held for a live dependency',
          blockedBy: ['LIVE-BLOCKER'],
        },
        { id: 'STUCK-LIVE', status: 'in-progress', title: 't', detail: 'force a real reconcile' },
      ],
      { cursor: { wave: 1, phase: 'idle', note: '' } },
    );
    const covLiveBlockOut = run(
      'reconcile.mjs runs with a live-blocked card present',
      'node',
      [covLiveBlockC.S('reconcile.mjs')],
      covLiveBlockC.dir,
    );
    const covLiveBlockCard = readJson(boardOf(covLiveBlockC)).cards.find(
      (/** @type {Card} */ c) => c.id === 'LIVE-BLOCKED',
    );
    if (
      covLiveBlockCard?.status === 'blocked' &&
      JSON.stringify(covLiveBlockCard.blockedBy) === JSON.stringify(['LIVE-BLOCKER'])
    )
      ok('reconcile LEAVES a blocked card alone when its blocker is still live (blockedBy intact)');
    else bad('live-blocked card', JSON.stringify(covLiveBlockCard));
    expectMatch(
      'stdout reports zero orphaned-block repairs',
      covLiveBlockOut,
      /no orphaned-block cards to repair/,
    );

    // (4b) a present-but-non-array blockedBy is the malformed shape claimComponent refuses
    // loudly; the repair door must not be the fail-open bypass (coercing it to [] would strip
    // the key or flip the card claimable, erasing the declared edge). reconcile warns and
    // leaves the card byte-identical; the stuck card forces a real reconcile as in (4).
    const covBadEdgeC = scaffold('cov-reconcile-bad-edge', {
      config: RECON_CFG('cov-bad-edge'),
    });
    writeBoard(
      covBadEdgeC.dir,
      [
        {
          id: 'BAD-EDGE',
          status: 'blocked',
          title: 't',
          detail: 'd',
          blockedBy: 'CORE-1',
        },
        { id: 'STUCK-EDGE', status: 'in-progress', title: 't', detail: 'force a real reconcile' },
      ],
      { cursor: { wave: 1, phase: 'idle', note: '' } },
    );
    const covBadEdge = spawnCapture([covBadEdgeC.S('reconcile.mjs')], covBadEdgeC.dir);
    expectEq(
      'reconcile exits 0 over a malformed blockedBy (repair is best-effort)',
      covBadEdge.status,
      0,
    );
    expectMatch(
      'stderr names the malformed edge and the hand-repair remedy',
      covBadEdge.stderr,
      /card BAD-EDGE has a malformed blockedBy[\s\S]*left untouched[\s\S]*board\.schema\.md/,
    );
    const covBadEdgeCard = readJson(boardOf(covBadEdgeC)).cards.find(
      (/** @type {Card} */ c) => c.id === 'BAD-EDGE',
    );
    if (covBadEdgeCard?.status === 'blocked' && covBadEdgeCard.blockedBy === 'CORE-1')
      ok('the malformed-blockedBy card is left untouched (no coerce, no strip, no status flip)');
    else bad('malformed-blockedBy card', JSON.stringify(covBadEdgeCard));

    // (5) unresolvable blocks are reaped AND stripped: a vanished blocker id and a wontfix
    // blocker both strip from blockedBy (deleting the key when nothing remains), and the card
    // resets to todo ONLY when no undone blocker survives, so the reaped card is actually
    // claimable; a card with a surviving undone sibling blocker keeps its `blocked` status (a
    // genuine dependency wait). The wontfix strip warns to stderr (a re-triage cue).
    const covDangleC = scaffold('cov-reconcile-dangling-block', {
      config: RECON_CFG('cov-dangle'),
    });
    writeBoard(
      covDangleC.dir,
      [
        {
          id: 'DANGLE-BLOCKED',
          status: 'blocked',
          title: 't',
          detail: 'blocker deleted out from under me',
          files: ['src/dangle.ts'],
          blockedBy: ['VANISHED-ID'],
          // Crash/hand-edit residue: the 1b reset must delete this alongside the status flip
          // (the same "a todo card must not carry a stale fixed result" rule step 1 and
          // requeueComponent enforce), or the re-queued card carries a prior attempt's `fixed`
          // outcome the next wave's readers treat as live.
          result: {
            cardId: 'DANGLE-BLOCKED',
            status: 'fixed',
            summary: 'stale prior attempt',
            filesTouched: ['src/dangle.ts'],
            symbols: ['dangleSym'],
          },
        },
        { id: 'WONT-BLOCKER', status: 'wontfix', title: 't', detail: 'd' },
        {
          id: 'WONT-BLOCKED',
          status: 'blocked',
          title: 't',
          detail: 'd',
          files: ['src/wont.ts'],
          blockedBy: ['WONT-BLOCKER'],
        },
        { id: 'LIVE-DEP', status: 'todo', title: 't', detail: 'd' },
        {
          id: 'MIXED-BLOCKED',
          status: 'blocked',
          title: 't',
          detail: 'd',
          files: ['src/mixed.ts'],
          blockedBy: ['VANISHED-2', 'LIVE-DEP'],
        },
        // The `todo` half of the unresolvable-blocker class: triage files cards as `todo` with
        // manager-set blockedBy edges, so a todo card whose blocker was later wontfixed (or
        // deleted) is exactly as stranded as a `blocked` one (claim eligibility requires every
        // edge `done`) while looking healthy; the 1b scan must strip it too, not only `blocked`.
        {
          id: 'TODO-DEAD',
          status: 'todo',
          title: 't',
          detail: 'filed by triage; the blocker was declined afterwards',
          files: ['src/todo-dead.ts'],
          blockedBy: ['WONT-BLOCKER'],
        },
        {
          id: 'TODO-LIVE',
          status: 'todo',
          title: 't',
          detail: 'd',
          files: ['src/todo-live.ts'],
          blockedBy: ['LIVE-DEP'],
        },
      ],
      { cursor: { wave: 2, phase: 'idle', note: '' } },
    );
    const covDangle = spawnCapture([covDangleC.S('reconcile.mjs')], covDangleC.dir);
    expectEq('reconcile exits 0 on the unresolvable-block board', covDangle.status, 0);
    const covDangleRes = readJson(boardOf(covDangleC));
    /** @param {string} id */
    const dangleCard = (id) => covDangleRes.cards.find((/** @type {Card} */ c) => c.id === id);
    const reaped = dangleCard('DANGLE-BLOCKED');
    if (
      reaped?.status === 'todo' &&
      reaped.detail === 'blocker deleted out from under me' &&
      !('blockedBy' in (reaped ?? {})) &&
      !('result' in (reaped ?? {}))
    )
      ok(
        'a vanished blocker resets the card to todo, preserves detail, STRIPS blockedBy entirely, and DELETES the stale result (no todo card carries a fixed result)',
      );
    else bad('dangling reap', JSON.stringify(reaped));
    const wontReaped = dangleCard('WONT-BLOCKED');
    if (wontReaped?.status === 'todo' && !('blockedBy' in (wontReaped ?? {})))
      ok('a wontfix blocker also resets the dependent to todo with blockedBy stripped');
    else bad('wontfix reap', JSON.stringify(wontReaped));
    expectMatch(
      'the wontfix strip warns to stderr with the re-triage cue',
      covDangle.stderr,
      /WONT-BLOCKED was blocked by wontfix card WONT-BLOCKER[\s\S]*Re-triage WONT-BLOCKED/,
    );
    const mixed = dangleCard('MIXED-BLOCKED');
    if (
      mixed?.status === 'blocked' &&
      JSON.stringify(mixed.blockedBy) === JSON.stringify(['LIVE-DEP'])
    )
      ok(
        'a mixed blockedBy strips only the vanished id, KEEPS the live sibling blocker, and stays `blocked` (an undone blocker is a genuine wait)',
      );
    else bad('mixed blockedBy strip', JSON.stringify(mixed));
    const todoDead = dangleCard('TODO-DEAD');
    if (todoDead?.status === 'todo' && !('blockedBy' in (todoDead ?? {})))
      ok(
        'a TODO card holding a wontfix blocker has the dead edge stripped (status stays todo; only `blocked` gets the flip)',
      );
    else bad('todo-card dead-edge strip', JSON.stringify(todoDead));
    // NEGATIVE CONTROL: a todo card whose only edge is LIVE is a healthy triage-authored
    // dependency the claim gate is meant to wait on; the scan must leave it alone entirely.
    const todoLive = dangleCard('TODO-LIVE');
    if (
      todoLive?.status === 'todo' &&
      JSON.stringify(todoLive.blockedBy) === JSON.stringify(['LIVE-DEP'])
    )
      ok('a todo card with a live blocker keeps its blockedBy intact (manager-owned dependency)');
    else bad('todo-card live edge preserved', JSON.stringify(todoLive));
    const covDangleLog = (covDangleRes.log ?? []).find(
      (/** @type {Record<string, unknown>} */ e) => e['phase'] === 'reconcile',
    );
    if (
      covDangleLog &&
      /DANGLE-BLOCKED:blocker gone \(VANISHED-ID\)→todo/.test(String(covDangleLog.msg))
    )
      ok('the reconcile log entry names the orphaned-block reap with the missing blocker id');
    else bad('dangling reap log entry', JSON.stringify(covDangleLog));
    expectMatch(
      'stdout names the dangling reap',
      covDangle.stdout,
      /blocked → todo \(blocker gone: VANISHED-ID\)/,
    );
    // Claimable afterwards, through the real transition: claimComponent accepts the reaped card
    // and refuses the mixed one (its surviving live blocker is not done).
    const wsCore = await importEngine(covDangleC.dir, 'wave-state-core.mjs');
    const claimReaped = capture(() =>
      wsCore.claimComponent(covDangleRes, ['DANGLE-BLOCKED'], 3, new Date().toISOString()),
    );
    if (!claimReaped.threw) ok('the reaped card is claimable afterwards (the strip unblocks it)');
    else bad('reaped card claim', claimReaped.msg);
    const claimTodoDead = capture(() =>
      wsCore.claimComponent(covDangleRes, ['TODO-DEAD'], 3, new Date().toISOString()),
    );
    if (!claimTodoDead.threw)
      ok('the repaired todo card is claimable afterwards (it no longer rots on the dead edge)');
    else bad('repaired todo card claim', claimTodoDead.msg);
    expectThrows(
      'the mixed card stays gated by its surviving live blocker (still `blocked`, so claim refuses on status)',
      () => wsCore.claimComponent(covDangleRes, ['MIXED-BLOCKED'], 3, new Date().toISOString()),
      /is blocked, not todo/,
    );

    // (5b) the met-dependency flip: a `done` blocker satisfies claim eligibility by the schema's
    // own definition, so a `blocked` card whose remaining blockers are ALL done flips to todo
    // here instead of waiting on a manager hand-flip nothing prompts across sessions (it would
    // strand `blocked` forever). Done ids STAY in blockedBy (claim re-checks them as done, so
    // provenance survives); the stale result is deleted through the same resetCardToTodo owner as
    // step 1; and the venues name 'blockers done' rather than 'no blockers'. Restraint holds: a
    // blocked card keeping ONE undone blocker stays parked even beside a done sibling, and a mix
    // of done and dead edges flips only because no undone blocker remains after the strip. A done
    // blocker compacted to an archive stub (id+status survive compaction) still counts as done.
    const covMetC = scaffold('cov-reconcile-blockers-done', { config: RECON_CFG('cov-met') });
    writeBoard(
      covMetC.dir,
      [
        { id: 'DONE-DEP', status: 'done', title: 't', detail: 'd' },
        // The archive-stub shape archive-done.mjs leaves on the live board: no detail, flagged
        // archived; its id+status are what the flip's status snapshot reads.
        {
          id: 'STUB-DEP',
          status: 'done',
          title: 't',
          surface: '/',
          kind: 'chore',
          severity: 'low',
          archived: true,
        },
        { id: 'UNDONE-DEP', status: 'todo', title: 't', detail: 'd' },
        {
          id: 'MET-BLOCKED',
          status: 'blocked',
          title: 't',
          detail: 'parked until the blocker landed',
          files: ['src/met.ts'],
          blockedBy: ['DONE-DEP'],
          // Crash/hand-edit residue: the flip must delete this alongside the status reset (the
          // same "a todo card must not carry a stale fixed result" rule as step 1 and requeue).
          result: {
            cardId: 'MET-BLOCKED',
            status: 'fixed',
            summary: 'stale prior attempt',
            filesTouched: ['src/met.ts'],
            symbols: ['metSym'],
          },
        },
        {
          id: 'STUB-BLOCKED',
          status: 'blocked',
          title: 't',
          detail: 'd',
          files: ['src/stub.ts'],
          blockedBy: ['STUB-DEP'],
        },
        {
          id: 'MIXED-MET',
          status: 'blocked',
          title: 't',
          detail: 'd',
          files: ['src/mixed-met.ts'],
          blockedBy: ['DONE-DEP', 'VANISHED-MET'],
        },
        {
          id: 'HELD-MET',
          status: 'blocked',
          title: 't',
          detail: 'd',
          files: ['src/held.ts'],
          blockedBy: ['DONE-DEP', 'UNDONE-DEP'],
        },
      ],
      { cursor: { wave: 3, phase: 'idle', note: '' } },
    );
    const covMet = spawnCapture([covMetC.S('reconcile.mjs')], covMetC.dir);
    expectEq('reconcile exits 0 on the met-dependency board', covMet.status, 0);
    const covMetRes = readJson(boardOf(covMetC));
    /** @param {string} id */
    const metCard = (id) => covMetRes.cards.find((/** @type {Card} */ c) => c.id === id);
    const met = metCard('MET-BLOCKED');
    if (
      met?.status === 'todo' &&
      met.detail === 'parked until the blocker landed' &&
      JSON.stringify(met.blockedBy) === JSON.stringify(['DONE-DEP']) &&
      !('result' in (met ?? {}))
    )
      ok(
        'a blocked card whose sole blocker is done flips to todo, KEEPS the done id in blockedBy (provenance), preserves detail, and DELETES the stale result',
      );
    else bad('met-dependency flip', JSON.stringify(met));
    const stubMet = metCard('STUB-BLOCKED');
    if (
      stubMet?.status === 'todo' &&
      JSON.stringify(stubMet.blockedBy) === JSON.stringify(['STUB-DEP'])
    )
      ok('a done blocker compacted to an archive stub still counts as done for the flip');
    else bad('stub-blocker flip', JSON.stringify(stubMet));
    const mixedMet = metCard('MIXED-MET');
    if (
      mixedMet?.status === 'todo' &&
      JSON.stringify(mixedMet.blockedBy) === JSON.stringify(['DONE-DEP'])
    )
      ok(
        'a mix of done and dead edges flips: the vanished id strips, the done id stays, status goes todo',
      );
    else bad('mixed done+dead flip', JSON.stringify(mixedMet));
    const heldMet = metCard('HELD-MET');
    if (
      heldMet?.status === 'blocked' &&
      JSON.stringify(heldMet.blockedBy) === JSON.stringify(['DONE-DEP', 'UNDONE-DEP'])
    )
      ok(
        'a blocked card keeping one undone blocker stays blocked even beside a done sibling (the restraint holds)',
      );
    else bad('undone-blocker restraint', JSON.stringify(heldMet));
    const covMetLog = (covMetRes.log ?? []).find(
      (/** @type {Record<string, unknown>} */ e) => e['phase'] === 'reconcile',
    );
    if (covMetLog && /MET-BLOCKED:blockers done \(DONE-DEP\)→todo/.test(String(covMetLog.msg)))
      ok(
        "the reconcile log entry names 'blockers done' with the met blocker id (not 'no blockers')",
      );
    else bad('blockers-done log entry', JSON.stringify(covMetLog));
    expectMatch(
      "stdout names the met-dependency flip as 'blockers done'",
      covMet.stdout,
      /MET-BLOCKED: blocked → todo \(blockers done: DONE-DEP\)/,
    );
    // Claimable afterwards WITH the kept done ids, through the real transition: claim re-checks
    // blockedBy against the done set, so the preserved provenance can never re-wedge the card.
    // wsCore is (5)'s engine import; claimComponent is pure over the board it is handed.
    const claimMet = capture(() =>
      wsCore.claimComponent(covMetRes, ['MET-BLOCKED'], 4, new Date().toISOString()),
    );
    if (!claimMet.threw)
      ok('the flipped card is claimable with its kept done ids (claim re-checks them as done)');
    else bad('met-flip claim', claimMet.msg);
    // Idempotency: the kept done ids must not re-trigger the repair on the next preflight.
    expectMatch(
      'a second reconcile run after the met-dependency flip is a clean no-op',
      run(
        'reconcile.mjs re-run after the met-dependency flip',
        'node',
        [covMetC.S('reconcile.mjs')],
        covMetC.dir,
      ),
      /nothing to reconcile/,
    );

    // (6) orphanedBlockResets alone forces a write: it is really one of the ANDed nothingToDo
    // terms, not silently dropped.
    const covIsolateC = scaffold('cov-reconcile-isolate-orphan', {
      config: RECON_CFG('cov-isolate'),
    });
    writeBoard(
      covIsolateC.dir,
      [{ id: 'ISO-DANGLE', status: 'blocked', title: 't', detail: 'd', blockedBy: ['GONE-ID'] }],
      { cursor: { wave: 1, phase: 'idle', note: '' } },
    );
    const covIsolateBefore = readFileSync(boardOf(covIsolateC), 'utf8');
    const covIsolateOut = run(
      'reconcile.mjs runs where ONLY an orphaned-block reap is pending',
      'node',
      [covIsolateC.S('reconcile.mjs')],
      covIsolateC.dir,
    );
    if (
      readFileSync(boardOf(covIsolateC), 'utf8') !== covIsolateBefore &&
      !covIsolateOut.includes('nothing to reconcile')
    )
      ok('reconcile WRITES the board when orphanedBlockResets is the only pending term');
    else bad('lone orphaned-block reap', covIsolateOut);

    // (7) hadLiveCursor keys off `'phase' in cursor && !== 'idle'`, not truthiness: a
    // falsy-but-present phase ('' or 0) still parks.
    for (const [label, phaseVal] of /** @type {[string, string | number][]} */ ([
      ['empty-string', ''],
      ['zero', 0],
    ])) {
      const covFalsyC = scaffold(`cov-reconcile-falsy-phase-${label}`, {
        config: RECON_CFG(`cov-falsy-${label}`),
      });
      writeBoard(
        covFalsyC.dir,
        [{ id: `FALSY-${label}`, status: 'in-progress', title: 't', detail: 'd' }],
        { cursor: { wave: 9, phase: phaseVal, note: 'crashed with a blank/zero phase' } },
      );
      run(
        `reconcile.mjs runs against a FALSY-BUT-PRESENT phase (${JSON.stringify(phaseVal)})`,
        'node',
        [covFalsyC.S('reconcile.mjs')],
        covFalsyC.dir,
      );
      const covFalsyRes = readJson(boardOf(covFalsyC));
      expectEq(
        `phase ${JSON.stringify(phaseVal)} counts as LIVE and parks to idle`,
        covFalsyRes.cursor?.phase,
        'idle',
      );
      const covFalsyLog = (covFalsyRes.log ?? []).find(
        (/** @type {Record<string, unknown>} */ e) => e['phase'] === 'reconcile',
      );
      if (covFalsyLog && new RegExp(`cursor "${phaseVal}"→idle`).test(String(covFalsyLog.msg)))
        ok(`the log entry records the falsy prior phase ${JSON.stringify(phaseVal)}→idle`);
      else bad('falsy phase log entry', JSON.stringify(covFalsyLog));
    }

    // (8) spot-audit cadence: every case runs a genuinely clean idle board, so the ONLY effect is
    // the stderr nag (or its absence): stdout still reports the no-op (the warn runs before the
    // early-exit) and the board stays byte-identical.
    for (const [
      name,
      cadence,
      cursor,
      wantStderr,
      wantSilent,
    ] of /** @type {[string, unknown, Record<string, unknown>, RegExp[], RegExp[]][]} */ ([
      [
        'a non-finite cadence ("ten") warns and falls back to the default 10 for the due math',
        'ten',
        { wave: 10, phase: 'idle', note: '' },
        [/config\.spotAuditEveryNWaves is not a finite number/, /"ten"/, /human spot-audit DUE/],
        [],
      ],
      [
        'the explicit opt-out (0) never warns, however large `since` is',
        0,
        { wave: 999, phase: 'idle', note: '' },
        [],
        [/spot-audit/, /spotAuditEveryNWaves/],
      ],
      [
        'the due boundary is >= (since === cadence warns)',
        3,
        { wave: 5, lastSpotAuditWave: 2, phase: 'idle', note: '' },
        [/human spot-audit DUE \(3 waves since last; cadence is every 3\)/],
        [],
      ],
      [
        'one wave below the boundary stays silent (since === cadence - 1)',
        3,
        { wave: 5, lastSpotAuditWave: 3, phase: 'idle', note: '' },
        [],
        [/human spot-audit DUE/],
      ],
      [
        'non-numeric wave AND lastSpotAuditWave both coerce to 0 via cursorStamp (finite since, no NaN nag)',
        5,
        { wave: 'wave12', lastSpotAuditWave: 'n/a', phase: 'idle', note: '' },
        [],
        [/NaN/, /human spot-audit DUE/],
      ],
      [
        'a due gap on an otherwise-clean board still nags (the warn runs before the early-exit)',
        2,
        { wave: 5, lastSpotAuditWave: 0, phase: 'idle', note: '' },
        [/human spot-audit DUE/],
        [],
      ],
    ])) {
      const c = scaffold(`cov-reconcile-audit-${name.replace(/[^a-z0-9]+/gi, '-').slice(0, 48)}`, {
        config: { ...RECON_CFG('cov-audit'), spotAuditEveryNWaves: cadence },
      });
      writeBoard(c.dir, [], { cursor });
      const beforeBytes = readFileSync(boardOf(c), 'utf8');
      const res = spawnCapture([c.S('reconcile.mjs')], c.dir);
      expectEq(`spot-audit case exits 0: ${name}`, res.status, 0);
      expectMatch(
        `the clean board still reports the no-op: ${name}`,
        res.stdout,
        /nothing to reconcile/,
      );
      expectEq(
        `the nag never forces a board write: ${name}`,
        readFileSync(boardOf(c), 'utf8'),
        beforeBytes,
      );
      for (const re of wantStderr) expectMatch(`stderr carries ${re} for: ${name}`, res.stderr, re);
      for (const re of wantSilent) {
        if (!re.test(res.stderr)) ok(`stderr stays silent on ${re} for: ${name}`);
        else bad(`spot-audit unexpected stderr for: ${name}`, res.stderr);
      }
    }

    // (9) readBoard lenience + step-0 identity repair: reconcile loads a duplicate-id board and
    // renames the LATER copy (the first occurrence keeps the id, so blockedBy references keep
    // resolving to the retained card). The wontfix-masked-by-duplicate case is the load-bearing
    // one: without the repair, the status snapshot collapses last-wins ('DUP-ID' => 'todo'), the
    // orphaned-block step sees no declined blocker, and HELD-1 is stranded `blocked` forever: the
    // exact corruption the reaper exists to repair.
    const covDupC = scaffold('cov-reconcile-dup-ids', { config: RECON_CFG('cov-dup') });
    writeBoard(
      covDupC.dir,
      [
        { id: 'DUP-ID', status: 'wontfix', title: 'first copy (declined)', detail: 'declined' },
        { id: 'DUP-ID', status: 'todo', title: 'second copy', detail: 'later duplicate' },
        {
          id: 'HELD-1',
          status: 'blocked',
          blockedBy: ['DUP-ID'],
          title: 'held by the declined blocker',
        },
      ],
      { cursor: { wave: 1, phase: 'idle', note: '' } },
    );
    const covDupOut = run(
      'reconcile.mjs ACCEPTS a duplicate-id board (exit 0)',
      'node',
      [covDupC.S('reconcile.mjs')],
      covDupC.dir,
    );
    expectMatch(
      'the summary names the id repair (DUP-ID → DUP-ID-dup2)',
      covDupOut,
      /DUP-ID → DUP-ID-dup2/,
    );
    const covDupRes = readJson(boardOf(covDupC));
    expectEq(
      'the duplicate is renamed (first occurrence keeps the id) and the wontfix-held card is reaped to todo',
      covDupRes.cards.map((/** @type {Card} */ c) => `${c.id}:${c.status}`),
      ['DUP-ID:wontfix', 'DUP-ID-dup2:todo', 'HELD-1:todo'],
    );
    expectEq(
      'the reaped card carries no dangling blockedBy',
      'blockedBy' in (covDupRes.cards[2] ?? {}),
      false,
    );
    expectMatch(
      'a second reconcile run after the repair is a clean no-op',
      run(
        'reconcile.mjs re-run after the id repair',
        'node',
        [covDupC.S('reconcile.mjs')],
        covDupC.dir,
      ),
      /nothing to reconcile/,
    );

    // (8) shape repairs: a non-array `locks` ({}) and a non-object `cursor` are the hand-edit /
    // bad-merge corruption class every OTHER board command refuses (and copyBoard raw-crashes
    // on), so the repair door must load and mend both, not die on `board.locks is not iterable`
    // or `'phase' in "..."` with no repair and no breadcrumb.
    const covShapeC = scaffold('cov-reconcile-shape', { config: RECON_CFG('cov-shape') });
    writeBoard(covShapeC.dir, [{ id: 'SHAPE-1', status: 'todo', title: 't', detail: 'd' }], {
      locks: {},
      cursor: 'crashed mid-edit',
    });
    const covShapeOut = run(
      'reconcile.mjs ACCEPTS a board with non-array locks and a non-object cursor (exit 0)',
      'node',
      [covShapeC.S('reconcile.mjs')],
      covShapeC.dir,
    );
    expectMatch(
      'the summary names both shape repairs',
      covShapeOut,
      /locks was not an array[\s\S]*cursor was not an object/,
    );
    const covShapeRes = readJson(boardOf(covShapeC));
    expectEq(
      'the repaired board carries an ARRAY locks again',
      Array.isArray(covShapeRes.locks) && covShapeRes.locks.length === 0,
      true,
    );
    expectEq(
      'the corrupt cursor is removed (parked as idle by absence; the next writer recreates it)',
      'cursor' in covShapeRes,
      false,
    );
    expectMatch(
      'the reconcile log entry records the shape repair',
      String(
        (covShapeRes.log ?? []).find(
          (/** @type {Record<string, unknown>} */ e) => e['phase'] === 'reconcile',
        )?.msg ?? '',
      ),
      /repaired board shape/,
    );
    expectMatch(
      'a second run after the shape repair is a clean no-op',
      run(
        'reconcile.mjs re-run after the shape repair',
        'node',
        [covShapeC.S('reconcile.mjs')],
        covShapeC.dir,
      ),
      /nothing to reconcile/,
    );

    // (10) reconcile-then-claim: reconcile clears the BOARD of a dead wave but never touches the
    // TREE, and it also clears cursor.keptFiles, so every byte of the crashed wave sits as dirt
    // outside the freeze at the next claim. The settled-baseline gate must refuse that claim
    // (machine-enforcing the recover-before-new-wave rule: the residue would otherwise be baked
    // into the new scope snapshot as baseline) until the residue is restored, then claim green.
    const covResidueC = scaffold('cov-reconcile-residue', {
      config: CODE_CONFIG,
      pkg: CODE_PKG,
      src: { '.gitignore': 'notes/\n', 'src/r.ts': 'export const r = 1;\n' },
    });
    gitInitCommit(covResidueC.dir);
    writeBoard(
      covResidueC.dir,
      [
        {
          id: 'RES-1',
          kind: 'bug',
          severity: 'med',
          surface: 'cli',
          title: 't',
          detail: 'd',
          files: ['src/r.ts'],
          verify: 'test',
          status: 'claimed',
        },
      ],
      {
        cursor: { wave: 1, phase: 'fix', note: 'crashed mid-fix' },
        locks: [{ cardId: 'RES-1', agent: 'fix-worker', since: '2026-01-01T00:00:00.000Z' }],
      },
    );
    // The dead worker's half-finished edit, still dirty in the tree when the session died.
    writeFileSync(join(covResidueC.dir, 'src', 'r.ts'), 'export const r = 2; // residue\n');
    run(
      'reconcile.mjs reaps the dead wave (board only; the tree keeps its residue)',
      'node',
      [covResidueC.S('reconcile.mjs')],
      covResidueC.dir,
    );
    // Code-mode claim also demands the baseline-green receipt (selftest-flow drives the real
    // --baseline producer), and reconcile just swept any prior one, so seed it here: the pin
    // under test must stay the settled-baseline residue gate, not the baseline-receipt gate.
    writeJson(statePath(covResidueC.dir, BASELINE_GREEN_FILE), {
      tree: 'seeded',
      at: '2026-01-01T00:00:00.000Z',
    });
    const covResidueClaim = runFail(
      'the post-reconcile claim is refused while the residue is still dirty',
      'node',
      [covResidueC.S('wave-state.mjs'), 'claim', '2', JSON.stringify(['RES-1'])],
      covResidueC.dir,
    );
    expectMatch(
      'the refusal names the residue path and the board/tree ownership split',
      covResidueClaim.out,
      /cannot claim: the tree carries uncommitted changes outside cursor\.keptFiles: src\/r\.ts[\s\S]*reconcile\.mjs clears the board but never touches the tree/,
    );
    expectEq(
      'the refused claim left the reaped card todo with no lock',
      `${readJson(boardOf(covResidueC)).cards[0]?.status}/${(readJson(boardOf(covResidueC)).locks ?? []).length}`,
      'todo/0',
    );
    git(covResidueC.dir, ['restore', '--source=HEAD', '--', 'src/r.ts']);
    run(
      'the same claim goes green once the residue is restored',
      'node',
      [covResidueC.S('wave-state.mjs'), 'claim', '2', JSON.stringify(['RES-1'])],
      covResidueC.dir,
    );
    expectEq(
      'the recovered claim locked the component',
      readJson(boardOf(covResidueC)).locks?.[0]?.cardId,
      'RES-1',
    );
  });

  // ================================ BLOCK: wave-state ================================
  await block('wave-state', async () => {
    // The component lifecycle CLI: code-mode accept demands the verify receipts, accepted files
    // freeze until checkpoint, and visual accept stays trust-based. claim snapshots the working
    // tree (component-scope), so each consumer is a real git toplevel with a commit.
    const wsC = scaffold('cov-wave-state', {
      config: CODE_CONFIG,
      pkg: CODE_PKG,
      src: {
        // The gitignored state dir is the production invariant (doctor-enforced) and load-bearing
        // for the receipt tree binding: board and receipt writes must stay outside the
        // working-tree hash, or every state write would drift the tree accept compares against.
        '.gitignore': 'notes/\n',
        'src/a.ts': 'export const a = 1;\n',
        'src/b.ts': 'export const b = 1;\n',
        'src/extra-touched.ts': 'export const t = 1;\n',
      },
    });
    gitInitCommit(wsC.dir);
    // WS-B's scope spells WS-A's file in a different case + leading './': the freeze must catch
    // it through the normalized contention key. WS-A declares a second file it will report
    // touched but never edit: the freeze must cover the whole declared scope either way, while
    // a report OUTSIDE the declared set is a contention breach (pinned below).
    writeBoard(wsC.dir, [
      {
        id: 'WS-A',
        kind: 'chore',
        severity: 'med',
        surface: 'cli',
        title: 'a',
        detail: 'd',
        files: ['src/a.ts', 'src/extra-touched.ts'],
        verify: 'test',
        status: 'todo',
        blockedBy: [],
      },
      {
        id: 'WS-B',
        kind: 'chore',
        severity: 'med',
        surface: 'cli',
        title: 'b',
        detail: 'd',
        files: ['./SRC/A.ts'],
        verify: 'test',
        status: 'todo',
        blockedBy: [],
      },
    ]);
    const WS = wsC.S('wave-state.mjs');
    // Code-mode claim demands the baseline-green receipt (its refusal and the real --baseline
    // producer are pinned in selftest-flow); seed it the way the gate/wired receipts below are
    // seeded, so this block's pins stay about the accept/checkpoint lifecycle.
    const seedBaselineGreen = () =>
      writeJson(statePath(wsC.dir, BASELINE_GREEN_FILE), {
        tree: 'seeded',
        at: new Date().toISOString(),
      });
    seedBaselineGreen();
    run(
      'wave-state claim locks the WS-A component',
      'node',
      [WS, 'claim', '1', JSON.stringify(['WS-A'])],
      wsC.dir,
    );
    const afterClaim = readJson(boardOf(wsC));
    expectEq(
      'claim sets the card claimed and writes the lock',
      `${afterClaim.cards[0]?.status}/${afterClaim.locks?.[0]?.cardId}`,
      'claimed/WS-A',
    );
    // The orchestrator's contention rule, enforced at beginVerification: a reported filesTouched
    // entry OUTSIDE the component's owned (declared) set is a contention breach, refused before
    // the board moves, never silently frozen into keptFiles (where it would also widen
    // assert-diff's kept union so genuine residue at that path reads as expected).
    const wsBreach = runFail(
      'verifying refuses a filesTouched report outside the owned set',
      'node',
      [
        WS,
        'verifying',
        JSON.stringify([
          {
            cardId: 'WS-A',
            status: 'fixed',
            summary: 's',
            filesTouched: ['src/a.ts', 'src/phantom.ts'],
            symbols: ['a'],
          },
        ]),
      ],
      wsC.dir,
    );
    if (
      wsBreach.status === 1 &&
      wsBreach.out.includes("filesTouched outside its component's owned file set: src/phantom.ts")
    )
      ok('a phantom filesTouched path is a contention breach (refused, board unchanged)');
    else bad('filesTouched breach refusal', `status=${wsBreach.status}\n${wsBreach.out}`);
    expectEq(
      'the breach refusal left the card claimed',
      readJson(boardOf(wsC)).cards[0]?.status,
      'claimed',
    );
    run(
      'wave-state verifying records the fix results',
      'node',
      [
        WS,
        'verifying',
        JSON.stringify([
          {
            cardId: 'WS-A',
            status: 'fixed',
            summary: 's',
            filesTouched: ['src/a.ts', 'src/extra-touched.ts'],
            symbols: ['a'],
          },
        ]),
      ],
      wsC.dir,
    );

    const gateReceipt = statePath(wsC.dir, GATE_VERDICT_FILE);
    const wiredDir = statePath(wsC.dir, WIRED_PASS_DIR);
    /** @param {unknown} body */
    const writeGateReceipt = (body) => writeJson(gateReceipt, body);
    /** @param {string} id @param {unknown} body */
    const writeWiredReceipt = (id, body) => {
      mkdirSync(wiredDir, { recursive: true });
      writeJson(join(wiredDir, wiredPassFileName(id)), body);
    };
    // The hand-written receipts below stamp the REAL current tree (the state dir is gitignored
    // and src never changes in this sequence, so one hash holds for the whole lifecycle),
    // exactly what the real producers would write.
    const wsTree = workingTree(wsC.dir, statePath(wsC.dir));
    const acceptArgs = [WS, 'accept', JSON.stringify(['WS-A'])];

    const noReceipt = runFail(
      'code accept refuses without a gate verdict receipt',
      'node',
      acceptArgs,
      wsC.dir,
    );
    if (noReceipt.status === 1 && noReceipt.out.includes('requires a gate verdict receipt'))
      ok('code-mode accept refuses on trust alone: no gate-verdict.json, no accept (exit 1)');
    else bad('accept without receipts', `status=${noReceipt.status}\n${noReceipt.out}`);

    writeGateReceipt({ cardIds: ['WS-B'], pass: true, at: new Date().toISOString() });
    const wrongIds = runFail(
      'code accept refuses a receipt for a different component',
      'node',
      acceptArgs,
      wsC.dir,
    );
    if (
      wrongIds.status === 1 &&
      wrongIds.out.includes('covers [WS-B], not the locked component [WS-A]')
    )
      ok('accept demands the receipt cardIds set-equal the locked component');
    else bad('accept receipt mismatch', `status=${wrongIds.status}\n${wrongIds.out}`);

    writeGateReceipt({ cardIds: ['WS-A'], pass: false, at: new Date().toISOString() });
    const redReceipt = runFail(
      'code accept refuses a red gate verdict',
      'node',
      acceptArgs,
      wsC.dir,
    );
    if (redReceipt.status === 1 && redReceipt.out.includes('receipt is red'))
      ok('accept refuses a pass:false receipt (revert and requeue instead)');
    else bad('accept red receipt', `status=${redReceipt.status}\n${redReceipt.out}`);

    // The tree binding fails closed on a receipt that PROVES nothing about the current bytes: a
    // tree-less receipt (hand-edited, or from an engine predating the binding) and a receipt
    // whose tree no longer matches the working tree (an owned-file edit after the gates passed)
    // both refuse with the re-run remedy, before any WIRED question is asked.
    writeGateReceipt({ cardIds: ['WS-A'], pass: true, at: new Date().toISOString() });
    const noTree = runFail(
      'code accept refuses a gate receipt without a tree hash',
      'node',
      acceptArgs,
      wsC.dir,
    );
    if (noTree.status === 1 && noTree.out.includes('carries no working-tree hash'))
      ok('accept fails closed on a tree-less gate receipt (re-run verify-gates)');
    else bad('accept tree-less receipt', `status=${noTree.status}\n${noTree.out}`);
    writeGateReceipt({
      cardIds: ['WS-A'],
      pass: true,
      tree: '0'.repeat(40),
      at: new Date().toISOString(),
    });
    const drift = runFail(
      'code accept refuses a gate receipt for a different tree',
      'node',
      acceptArgs,
      wsC.dir,
    );
    if (drift.status === 1 && drift.out.includes('working tree changed after gates passed'))
      ok('accept refuses tree drift: a post-gates edit cannot ship under the old green receipt');
    else bad('accept tree drift', `status=${drift.status}\n${drift.out}`);

    writeGateReceipt({ cardIds: ['WS-A'], pass: true, tree: wsTree, at: new Date().toISOString() });
    const noWired = runFail(
      'code accept refuses without a WIRED pass',
      'node',
      acceptArgs,
      wsC.dir,
    );
    if (noWired.status === 1 && noWired.out.includes('no WIRED pass recorded for WS-A'))
      ok('accept demands a per-card wired-pass receipt for every locked card');
    else bad('accept without wired pass', `status=${noWired.status}\n${noWired.out}`);

    // A wired pass recorded against a DIFFERENT tree than the gate verdict: an edit between the
    // per-card WIRED checks and the gate run (or a gate suite that rewrites tracked files) means
    // the pass vouched for other bytes, so accept must refuse and name the re-run remedy.
    writeWiredReceipt('WS-A', { cardId: 'WS-A', tree: '0'.repeat(40) });
    const wiredDrift = runFail(
      'code accept refuses a WIRED pass recorded against a different tree than the gates',
      'node',
      acceptArgs,
      wsC.dir,
    );
    if (
      wiredDrift.status === 1 &&
      wiredDrift.out.includes('recorded against a different tree') &&
      wiredDrift.out.includes('Re-run check-wired.mjs')
    )
      ok('accept refuses a wired-vs-gates tree mismatch, naming the likely cause and the remedy');
    else bad('accept wired tree mismatch', `status=${wiredDrift.status}\n${wiredDrift.out}`);

    writeWiredReceipt('WS-A', { cardId: 'WS-A', tree: wsTree });
    run('code accept succeeds once both receipts cover the component', 'node', acceptArgs, wsC.dir);
    expectEq('accept consumes (deletes) the gate receipt', existsSync(gateReceipt), false);
    expectEq('accept consumes (deletes) the wired-pass dir', existsSync(wiredDir), false);
    const afterAccept = readJson(boardOf(wsC));
    expectEq(
      'the accepted card is done',
      afterAccept.cards.find((/** @type {Card} */ c) => c.id === 'WS-A')?.status,
      'done',
    );
    expectEq(
      'accept freezes the whole declared scope into cursor.keptFiles (normalized, sorted), edited or not',
      JSON.stringify(afterAccept.cursor?.keptFiles),
      JSON.stringify(['src/a.ts', 'src/extra-touched.ts']),
    );

    const keptRefusal = runFail(
      'claim refuses a scope frozen by an accepted card',
      'node',
      [WS, 'claim', '1', JSON.stringify(['WS-B'])],
      wsC.dir,
    );
    if (
      keptRefusal.status === 1 &&
      /card WS-B scope \.\/SRC\/A\.ts is kept by done card WS-A/.test(keptRefusal.out) &&
      /checkpoint/.test(keptRefusal.out)
    )
      ok(
        'claim refuses a kept-file intersection through the normalized key, naming the file, the done owner, and the checkpoint remedy',
      );
    else bad('kept-files claim refusal', `status=${keptRefusal.status}\n${keptRefusal.out}`);

    // checkpoint: run right after the wave commit; demands the green diff-verdict receipt the
    // pre-commit assert-diff writes (src never changed in this lifecycle, so both kept files are
    // legitimately diff-less already-on-HEAD accepts and the green takes the confirmed-untouched
    // third arg), then clears the freeze and sweeps any leftover verdict receipt (a component
    // verified but then reverted).
    writeGateReceipt({ cardIds: ['WS-A'], pass: true, at: new Date().toISOString() });
    run(
      'assert-diff greens the kept union (already-on-HEAD, confirmed untouched)',
      'node',
      [
        wsC.S('assert-diff.mjs'),
        'HEAD',
        JSON.stringify(['src/a.ts', 'src/extra-touched.ts']),
        JSON.stringify(['src/a.ts', 'src/extra-touched.ts']),
      ],
      wsC.dir,
    );
    run('wave-state checkpoint clears the freeze', 'node', [WS, 'checkpoint'], wsC.dir);
    const afterCheckpoint = readJson(boardOf(wsC));
    expectEq(
      'checkpoint removes cursor.keptFiles',
      'keptFiles' in (afterCheckpoint.cursor ?? {}),
      false,
    );
    expectEq('checkpoint sweeps a leftover verdict receipt', existsSync(gateReceipt), false);
    expectEq(
      'checkpoint consumes the diff-verdict receipt',
      existsSync(statePath(wsC.dir, DIFF_VERDICT_FILE)),
      false,
    );
    seedBaselineGreen(); // checkpoint retired wave 1's baseline receipt; wave 2 re-earns it
    run(
      'the kept scope is claimable again after checkpoint',
      'node',
      [WS, 'claim', '2', JSON.stringify(['WS-B'])],
      wsC.dir,
    );

    // checkpoint's dirty-kept probe must read kept paths as LITERAL pathspecs: square brackets
    // pass assertContentionPath (only `*`/`?` are refused there) and `[id].ts`-style route
    // filenames are ubiquitous, so without `literal` magic a bracket-bearing kept file is a live
    // wildmatch class that also matches dirty SIBLINGS (src/i.ts under src/[id].ts) and refuses
    // the checkpoint over a file nobody kept.
    const wsLitC = scaffold('cov-checkpoint-literal', {
      config: CODE_CONFIG,
      pkg: CODE_PKG,
      src: { '.gitignore': 'notes/\n', 'src/[id].ts': 'export const id = 1;\n' },
    });
    gitInitCommit(wsLitC.dir);
    writeFileSync(join(wsLitC.dir, 'src', 'i.ts'), 'export const i = 1;\n'); // dirty sibling
    writeBoard(wsLitC.dir, [], {
      cursor: { wave: 1, phase: 'idle', note: '', keptFiles: ['src/[id].ts'] },
    });
    // The diff-verdict receipts here are SEEDED (the gate-verdict seeding idiom): the dirty
    // sibling is this fixture's deliberate residue, which a real assert-diff green would refuse,
    // and the pin under test is the literal-pathspec dirty probe, not the receipt gate (the
    // wave-state block above drives the real producer). Each seed stamps the CURRENT tree, so
    // only the probe under test decides the outcome.
    const seedLitDiffReceipt = () =>
      writeJson(statePath(wsLitC.dir, DIFF_VERDICT_FILE), {
        base: 'HEAD',
        expected: ['src/[id].ts'],
        tree: workingTree(wsLitC.dir, statePath(wsLitC.dir)),
        at: new Date().toISOString(),
      });
    seedLitDiffReceipt();
    run(
      'checkpoint with a bracket-bearing kept file ignores a dirty sibling (literal pathspec)',
      'node',
      [wsLitC.S('wave-state.mjs'), 'checkpoint'],
      wsLitC.dir,
    );
    expectEq(
      'the bracket-file checkpoint cleared the freeze',
      'keptFiles' in (readJson(boardOf(wsLitC)).cursor ?? {}),
      false,
    );
    // NEGATIVE CONTROL: literal magic still sees the kept file itself when IT is the dirty one.
    writeFileSync(join(wsLitC.dir, 'src', '[id].ts'), 'export const id = 2;\n');
    writeBoard(wsLitC.dir, [], {
      cursor: { wave: 1, phase: 'idle', note: '', keptFiles: ['src/[id].ts'] },
    });
    seedLitDiffReceipt();
    const litDirty = runFail(
      'checkpoint still refuses when the bracket-bearing kept file itself is dirty',
      'node',
      [wsLitC.S('wave-state.mjs'), 'checkpoint'],
      wsLitC.dir,
    );
    expectMatch(
      'the refusal names the bracket file, not a sibling',
      litDirty.out,
      /kept file\(s\) still uncommitted[\s\S]*src\/\[id\]\.ts/,
    );
    // The receipt-gate refusal's pasteable re-run single-quotes the kept-set JSON for a POSIX
    // shell, so an embedded quote must ride the '\'' idiom (assert-diff.mjs reportMissing owns
    // the rationale): an apostrophe-bearing kept path, which assertContentionPath legally
    // admits, must not silently truncate the suggestion at the quote. The refusal fires before
    // any git probe, so the quote-bearing file never needs to exist on disk.
    writeBoard(wsLitC.dir, [], {
      cursor: { wave: 1, phase: 'idle', note: '', keptFiles: ["src/user's-guide.ts"] },
    });
    rmSync(statePath(wsLitC.dir, DIFF_VERDICT_FILE), { force: true });
    const quotedKept = runFail(
      'checkpoint with a quote-bearing kept file refuses without a receipt',
      'node',
      [wsLitC.S('wave-state.mjs'), 'checkpoint'],
      wsLitC.dir,
    );
    if (
      quotedKept.status === 1 &&
      quotedKept.out.includes(`assert-diff.mjs $BASE '["src/user'\\''s-guide.ts"]'`)
    )
      ok("the printed re-run escapes the kept path's quote via the '\\'' idiom (not truncated)");
    else
      bad(
        'quote-bearing kept path re-run escaping',
        `status=${quotedKept.status}\n${quotedKept.out}`,
      );

    // Visual-mode accept demands the per-card WIRED receipts too (no gate verdict exists, so
    // each pass binds to the working tree at accept time); the judge verdict stays the
    // manager's. The gitignored state dir keeps the receipt writes outside the tree hash the
    // receipts vouch for.
    const wsVisC = scaffold('cov-wave-state-visual', {
      config: {
        sprint: 'wsv',
        branch: 'wsv',
        mode: 'visual',
        paths: STD_PATHS,
        app: { url: 'http://x', surfaces: ['/'], viewports: [{ label: 'd', width: 1 }] },
        panel: { audit: ['interface-craftsperson'], generate: ['interface-craftsperson'] },
      },
      src: { '.gitignore': 'notes/\n', 'src/v.ts': 'export const v = 1;\n' },
    });
    gitInitCommit(wsVisC.dir);
    writeBoard(wsVisC.dir, [
      {
        id: 'VIS-1',
        kind: 'chore',
        severity: 'med',
        surface: '/',
        title: 'v',
        detail: 'd',
        files: ['src/v.ts'],
        verify: 'visual',
        status: 'todo',
        blockedBy: [],
      },
    ]);
    const WSV = wsVisC.S('wave-state.mjs');
    run('visual claim', 'node', [WSV, 'claim', '1', JSON.stringify(['VIS-1'])], wsVisC.dir);
    run(
      'visual verifying',
      'node',
      [
        WSV,
        'verifying',
        JSON.stringify([
          {
            cardId: 'VIS-1',
            status: 'fixed',
            summary: 's',
            filesTouched: ['src/v.ts'],
            symbols: ['v'],
          },
        ]),
      ],
      wsVisC.dir,
    );
    run(
      'check-wired records the visual per-card pass (skipWired valve: v is defined once by design)',
      'node',
      [wsVisC.S('check-wired.mjs'), JSON.stringify({ id: 'VIS-1', skipWired: true })],
      wsVisC.dir,
    );
    run(
      'visual accept succeeds with the WIRED receipt (the browser verdict stays the manager judgment)',
      'node',
      [WSV, 'accept', JSON.stringify(['VIS-1'])],
      wsVisC.dir,
    );
    expectEq(
      'visual accept settles the card done',
      /** @type {Board} */ (readJson(boardOf(wsVisC))).cards.find((c) => c.id === 'VIS-1')?.status,
      'done',
    );

    // accept FAILS CLOSED on an unresolvable mode: the receipt gate keys off modeOrThrow(), so an
    // auto-mode consumer whose mode signals are gone at accept time (no config.mode, no app.url,
    // no package.json) must REFUSE the accept, never silently take the visual trust-path and
    // record the component done with no receipt check.
    // The factory's `mode` is DELETED after spreading (the writeBoard omission convention):
    // an auto-mode config with no app.url and no package.json is exactly the unresolvable shape
    // under test.
    const { mode: _wsuMode, ...wsUnresConfig } = codeConfig('wsu', { bar: 'b' });
    const wsUnresC = scaffold('cov-ws-unresolved-mode', {
      config: wsUnresConfig,
      src: CLI_SRC,
    });
    writeBoard(
      wsUnresC.dir,
      [
        {
          id: 'UM-1',
          kind: 'bug',
          severity: 'med',
          surface: 'cli',
          title: 'unresolved-mode accept target',
          detail: 'd',
          files: ['src/cli.ts'],
          verify: 'test',
          status: 'verifying',
        },
      ],
      {
        cursor: { wave: 1, phase: 'verify', note: '' },
        locks: [{ cardId: 'UM-1', agent: 'fix-worker', since: '2026-01-01T00:00:00.000Z' }],
      },
    );
    const wsUnres = runFail(
      'accept refuses when the mode cannot be resolved (fail closed, not the visual trust-path)',
      'node',
      [wsUnresC.S('wave-state.mjs'), 'accept', JSON.stringify(['UM-1'])],
      wsUnresC.dir,
    );
    if (wsUnres.status === 1 && /cannot auto-detect mode/.test(wsUnres.out))
      ok('the refusal is the clean MODE_UNRESOLVED dialect line (set config.mode explicitly)');
    else bad('unresolved-mode accept refusal', `status=${wsUnres.status}\n${wsUnres.out}`);
    const wsUnresBoard = /** @type {Board} */ (readJson(boardOf(wsUnresC)));
    if (wsUnresBoard.cards[0]?.status === 'verifying' && (wsUnresBoard.locks ?? []).length === 1)
      ok('the refused accept left the board untouched (card verifying, lock held)');
    else bad('unresolved-mode accept board state', JSON.stringify(wsUnresBoard));

    // Legacy/hand-edited-board tolerance (wave-state-core normalizedCardFiles): a card's
    // effective file set is declared files UNION worker-reported result.filesTouched. On boards
    // THIS engine wrote the union adds nothing (beginVerification refuses an out-of-declared
    // report, pinned above), so the reported half only ever widens the set on a board the engine
    // did NOT write: hand-edited, or from an engine predating that refusal. Freezing the WIDER
    // set fails closed (a later claim over the reported path refuses instead of overwriting kept
    // work), and a non-string entry from the hand edit is dropped, never a crash mid-transition.
    // The fixture stamps the verifying state directly (lock + result on the card) precisely
    // because the engine's own verifying path can no longer produce this shape.
    const wsHandC = scaffold('cov-ws-handedit-report', {
      config: {
        sprint: 'wsh',
        branch: 'wsh',
        mode: 'visual',
        paths: STD_PATHS,
        app: { url: 'http://x', surfaces: ['/'], viewports: [{ label: 'd', width: 1 }] },
        panel: { audit: ['interface-craftsperson'], generate: ['interface-craftsperson'] },
      },
      src: {
        // The gitignored state dir keeps the WIRED receipt below outside the tree hash it
        // vouches for (the same load-bearing shape as the visual consumer above).
        '.gitignore': 'notes/\n',
        'src/decl.ts': 'export const d = 1;\n',
        'src/extra-reported.ts': 'export const e = 1;\n',
      },
    });
    gitInitCommit(wsHandC.dir);
    writeBoard(
      wsHandC.dir,
      [
        {
          id: 'HE-1',
          kind: 'chore',
          severity: 'med',
          surface: '/',
          title: 'hand-edited legacy card',
          detail: 'd',
          files: ['src/decl.ts'],
          verify: 'visual',
          status: 'verifying',
          // Hand-stamped result: './SRC/Extra-Reported.ts' is OUTSIDE the declared set and
          // spelled in a './' + case variant: the persisted entry keeps that case-PRESERVED
          // spelling ('SRC/Extra-Reported.ts') while the claim freeze below still matches a
          // case-twin scope through the case-folded contention key; 42 is the corruption
          // normalizedCardFiles must drop silently.
          result: {
            cardId: 'HE-1',
            status: 'fixed',
            summary: 's',
            filesTouched: ['./SRC/Extra-Reported.ts', 42],
            symbols: [],
          },
        },
        {
          id: 'HE-2',
          kind: 'chore',
          severity: 'med',
          surface: '/',
          title: 'claims the reported path next',
          detail: 'd',
          files: ['src/extra-reported.ts'],
          verify: 'visual',
          status: 'todo',
          blockedBy: [],
        },
      ],
      {
        cursor: { wave: 1, phase: 'verify', note: '' },
        locks: [{ cardId: 'HE-1', agent: 'fix-worker', since: '2026-01-01T00:00:00.000Z' }],
      },
    );
    const WSH = wsHandC.S('wave-state.mjs');
    run(
      "check-wired records HE-1's per-card pass (skipWired valve: the hand-stamped result reports no symbols)",
      'node',
      [wsHandC.S('check-wired.mjs'), JSON.stringify({ id: 'HE-1', skipWired: true })],
      wsHandC.dir,
    );
    run(
      'accept survives a hand-edited filesTouched (out-of-declared path + non-string entry)',
      'node',
      [WSH, 'accept', JSON.stringify(['HE-1'])],
      wsHandC.dir,
    );
    expectEq(
      'keptFiles freezes declared UNION reported in the declared case-preserved spelling, the non-string entry dropped',
      JSON.stringify(readJson(boardOf(wsHandC)).cursor?.keptFiles),
      JSON.stringify(['SRC/Extra-Reported.ts', 'src/decl.ts']),
    );
    const wsHandClaim = runFail(
      'the frozen reported path refuses a later case-twin claim',
      'node',
      [WSH, 'claim', '1', JSON.stringify(['HE-2'])],
      wsHandC.dir,
    );
    if (
      wsHandClaim.status === 1 &&
      /card HE-2 scope src\/extra-reported\.ts is kept by done card HE-1/.test(wsHandClaim.out)
    )
      ok(
        'the freeze holds case-insensitively over a case-preserved entry, and keptFileOwner resolves the owner through the reported (non-declared) half of the union',
      );
    else bad('hand-edited kept-claim refusal', `status=${wsHandClaim.status}\n${wsHandClaim.out}`);

    // Checked-out-branch gate: claim is the one machine gate comparing the manager's actual
    // checkout to config.branch (every later step operates on work already sitting on that
    // HEAD), so a fresh session parked on the default branch must wedge at the first claim
    // instead of dispatching, verifying, and committing the whole wave onto main or a stale
    // branch. The gate runs before the lock and the board read, so a refusal leaves the board
    // byte-untouched. Visual mode keeps the fixture lean (no baseline receipt to seed); the
    // gate itself is mode-invariant (it fires before the mode fork).
    const wsBranchC = scaffold('cov-ws-branch-gate', {
      config: {
        sprint: 'wsb',
        branch: 'wsb',
        mode: 'visual',
        paths: STD_PATHS,
        app: { url: 'http://x', surfaces: ['/'], viewports: [{ label: 'd', width: 1 }] },
        panel: { audit: ['interface-craftsperson'], generate: ['interface-craftsperson'] },
      },
      src: { '.gitignore': 'notes/\n', 'src/g.ts': 'export const g = 1;\n' },
    });
    gitInitCommit(wsBranchC.dir); // aligns HEAD to config.branch 'wsb' (the harness rule)
    writeBoard(wsBranchC.dir, [
      {
        id: 'BR-1',
        kind: 'chore',
        severity: 'med',
        surface: '/',
        title: 'g',
        detail: 'd',
        files: ['src/g.ts'],
        verify: 'visual',
        status: 'todo',
        blockedBy: [],
      },
    ]);
    const branchClaimArgs = [wsBranchC.S('wave-state.mjs'), 'claim', '1', JSON.stringify(['BR-1'])];
    git(wsBranchC.dir, ['checkout', '-q', '-B', 'other']);
    const branchBoardBytes = readFileSync(join(wsBranchC.dir, STD_PATHS.board), 'utf8');
    const wrongBranch = runFail(
      'claim refuses when git HEAD differs from config.branch',
      'node',
      branchClaimArgs,
      wsBranchC.dir,
    );
    expectMatch(
      'the refusal names both branches and the switch/fix-config remedies',
      wrongBranch.out,
      /git HEAD is 'other' but config\.branch is 'wsb'[\s\S]*git switch wsb[\s\S]*cc-autopilot\.config\.json, then re-claim/,
    );
    expectEq(
      'the wrong-branch refusal left the board byte-untouched',
      readFileSync(join(wsBranchC.dir, STD_PATHS.board), 'utf8'),
      branchBoardBytes,
    );
    git(wsBranchC.dir, ['checkout', '-q', 'wsb']);
    run(
      'the same claim goes green once HEAD matches config.branch',
      'node',
      branchClaimArgs,
      wsBranchC.dir,
    );
    // Detached HEAD refuses too; the gate fires before the board read, so the component the
    // green claim just locked never masks it with a quiescence refusal.
    git(wsBranchC.dir, ['checkout', '-q', '--detach']);
    const detachedHead = runFail(
      'claim refuses on a detached HEAD',
      'node',
      branchClaimArgs,
      wsBranchC.dir,
    );
    expectMatch(
      'the detached refusal names config.branch and the check-out remedy',
      detachedHead.out,
      /git HEAD is detached or unreadable \([\s\S]*\); the wave runs on config\.branch 'wsb'\. Check out that branch, then re-claim/,
    );

    // StateDir-gitignore gate (the doctor's runtime twin): claim re-checks the two wedge shapes
    // the doctor's preflight catches (an un-ignored state dir; files git already tracks beneath
    // it, where ignore rules never apply) with the doctor's remediations, BEFORE the
    // settled-baseline dirty-tree gate, so a hand-onboarded consumer that skipped the doctor
    // refuses with its own diagnosis at the first claim instead of wedging BASELINE/CHECKPOINT
    // mid-wave. One consumer walks the whole remediation path: refused un-ignored, refused
    // tracked once the rule lands, green once untracked. Visual mode keeps the fixture lean (no
    // baseline receipt to seed); the gate is mode-invariant (it fires before the mode fork).
    const wsIgnC = scaffold('cov-ws-gitignore-gate', {
      config: {
        sprint: 'wsi',
        branch: 'wsi',
        mode: 'visual',
        paths: STD_PATHS,
        app: { url: 'http://x', surfaces: ['/'], viewports: [{ label: 'd', width: 1 }] },
        panel: { audit: ['interface-craftsperson'], generate: ['interface-craftsperson'] },
      },
      // No .gitignore on purpose: the baseline `add -A` then both leaves the state dir
      // un-ignored AND tracks its files, so the two refusals can be walked in order.
      src: { 'src/i.ts': 'export const i = 1;\n' },
    });
    gitInitCommit(wsIgnC.dir);
    writeBoard(wsIgnC.dir, [
      {
        id: 'IGN-1',
        kind: 'chore',
        severity: 'med',
        surface: '/',
        title: 'i',
        detail: 'd',
        files: ['src/i.ts'],
        verify: 'visual',
        status: 'todo',
        blockedBy: [],
      },
    ]);
    const ignClaimArgs = [wsIgnC.S('wave-state.mjs'), 'claim', '1', JSON.stringify(['IGN-1'])];
    const unignoredClaim = runFail(
      'claim refuses while the state dir is not gitignored',
      'node',
      ignClaimArgs,
      wsIgnC.dir,
    );
    expectMatch(
      'the refusal names the wedge and the add-the-rule-then-re-claim remediation',
      unignoredClaim.out,
      /the state dir notes\/sprint is not gitignored; every wave's board churn will wedge BASELINE\/CHECKPOINT[\s\S]*Add "notes\/sprint\/" to \.gitignore, then re-claim/,
    );
    expectEq(
      'the un-ignored state dir gets its own diagnosis, never the settled-baseline dirty-paths list',
      /uncommitted changes outside cursor\.keptFiles/.test(unignoredClaim.out),
      false,
    );
    // The rule lands (committed, so it is not itself residue), but the baseline commit already
    // tracked the state files: ignore rules never apply to the index, so claim still refuses,
    // now with the untrack remediation.
    writeFileSync(join(wsIgnC.dir, '.gitignore'), 'notes/\n');
    git(wsIgnC.dir, ['add', '.gitignore']);
    git(wsIgnC.dir, ['commit', '-q', '-m', 'ignore the state dir']);
    const trackedClaim = runFail(
      'claim refuses while git still tracks files beneath the ignored state dir',
      'node',
      ignClaimArgs,
      wsIgnC.dir,
    );
    expectMatch(
      'the refusal names the untrack-commit-re-claim remediation',
      trackedClaim.out,
      /the state dir notes\/sprint has tracked files beneath it; git rm -r --cached notes\/sprint, commit, then re-claim/,
    );
    git(wsIgnC.dir, ['rm', '-r', '-q', '--cached', 'notes']);
    git(wsIgnC.dir, ['commit', '-q', '-m', 'untrack the state dir']);
    run(
      'the same claim goes green on the properly ignored, untracked shape',
      'node',
      ignClaimArgs,
      wsIgnC.dir,
    );
    expectEq(
      'the recovered claim locked the component',
      readJson(boardOf(wsIgnC)).locks?.[0]?.cardId,
      'IGN-1',
    );

    // Claim-time enum clamp (claimComponent's per-card guards, the hand-edit boundary):
    // orchestrator step 3 has the manager hand-edit severity/verify on the board between triage
    // and claim, so the intake clamp (triage-core.mjs) guards the wrong door alone; an off-enum
    // verify would silently skip the panel-arbiter signoff and the Opus hard-fix tier (both key
    // off the raw string), and off-enum kind/severity silently skew tier routing and priority.
    // A PRESENT off-enum value refuses, never coerces, naming the card, the value, the enum,
    // and the fix-the-board remedy; absent fields and the full cross-mode enum (composite tags
    // included) stay claim-legal. Pure-core pins (the reconcile block's claimComponent idiom):
    // the CLI surfaces these through runEntry's clean diagnostic.
    const wsCore = await importEngine(wsC.dir, 'wave-state-core.mjs');
    /** @param {Record<string, unknown>} fields */
    const enumClaim = (fields) =>
      wsCore.claimComponent(
        {
          ...starterBoard('inv', 'inv'),
          cards: [
            { id: 'EN-1', title: 't', detail: 'd', files: ['src/e.ts'], status: 'todo', ...fields },
          ],
        },
        ['EN-1'],
        1,
        new Date().toISOString(),
      );
    expectThrows(
      "claim refuses a hand-edited off-enum kind ('polish')",
      () => enumClaim({ kind: 'polish' }),
      /card EN-1 kind "polish" is not one of bug\/task\/chore\/feature\/intuitiveness; fix the card on the board, then re-claim\./,
    );
    expectThrows(
      "claim refuses severity 'critical': the intake alias never survives triage onto the board, so at claim it is a hand-edit typo",
      () => enumClaim({ severity: 'critical' }),
      /card EN-1 severity "critical" is not one of high\/med\/low; fix the card on the board, then re-claim\./,
    );
    expectThrows(
      "claim refuses an off-enum string verify ('pannel')",
      () => enumClaim({ verify: 'pannel' }),
      /card EN-1 verify "pannel" is not one of visual\/test\/panel\/visual\+panel\/test\+visual; fix the card on the board, then re-claim\./,
    );
    expectThrows(
      'claim refuses an off-enum verify array element, naming the element',
      () => enumClaim({ verify: ['test', 'pannel'] }),
      /card EN-1 verify "pannel" is not one of visual\/test\/panel\/visual\+panel\/test\+visual/,
    );
    const enumGreen = capture(() =>
      enumClaim({ kind: 'feature', severity: 'low', verify: 'test+visual' }),
    );
    if (!enumGreen.threw)
      ok(
        "legal enum values claim green, composite verify tags ('test+visual') included (the clamp is the mode-agnostic union)",
      );
    else bad('legal-enum claim', enumGreen.msg);
    const enumAbsent = capture(() => enumClaim({}));
    if (!enumAbsent.threw)
      ok(
        'absent kind/severity/verify stay claim-legal (intake owns defaulting; older hand-filed cards keep loading)',
      );
    else bad('absent-enum-fields claim', enumAbsent.msg);
  });

  // ================================ BLOCK: component-scope ================================
  await block('component-scope', async () => {
    // The tree-facing scope check around one component dispatch: snapshot, edit, compare. Any
    // change to a tracked path outside ownedFiles must refuse: modification, deletion, and the
    // unowned half of a rename alike.
    const csC = scaffold('cov-component-scope', {
      config: CODE_CONFIG,
      pkg: CODE_PKG,
      src: {
        'src/owned.ts': 'export const owned = 1;\n',
        'src/other.ts': 'export const other = 1;\n',
      },
    });
    gitInitCommit(csC.dir);
    const cs = await importEngine(csC.dir, 'component-scope.mjs');
    const stateDir = statePath(csC.dir);
    const snap = () =>
      cs.captureComponentScope({
        repo: csC.dir,
        stateDir,
        cardIds: ['CS-1'],
        ownedFiles: ['src/owned.ts'],
      });
    const check = () => cs.assertComponentScope({ repo: csC.dir, stateDir, cardIds: ['CS-1'] });

    // In-scope modification: reported as changed, not refused.
    snap();
    writeFileSync(join(csC.dir, 'src', 'owned.ts'), 'export const owned = 2;\n');
    expectEq(
      'an in-scope modification passes and is reported in the changed list',
      JSON.stringify(check()),
      JSON.stringify(['src/owned.ts']),
    );

    // Out-of-scope MODIFICATION of a tracked file.
    snap();
    writeFileSync(join(csC.dir, 'src', 'other.ts'), 'export const other = 2;\n');
    expectThrows(
      'an out-of-scope MODIFICATION of a tracked file is refused, naming the file',
      check,
      /outside its owned scope: src\/other\.ts/,
    );
    writeFileSync(join(csC.dir, 'src', 'other.ts'), 'export const other = 1;\n');

    // DELETION of an unowned tracked file: a delete is a tree change too.
    snap();
    rmSync(join(csC.dir, 'src', 'other.ts'));
    expectThrows(
      'a DELETION of an unowned tracked file is refused, naming the file',
      check,
      /outside its owned scope: src\/other\.ts/,
    );
    writeFileSync(join(csC.dir, 'src', 'other.ts'), 'export const other = 1;\n');

    // RENAME of an owned file to an unowned path: diff-tree reports both sides; the owned old
    // path is in scope, the unowned new path must refuse.
    snap();
    renameSync(join(csC.dir, 'src', 'owned.ts'), join(csC.dir, 'src', 'renamed.ts'));
    const renameErr = capture(check);
    if (
      renameErr.threw &&
      /outside its owned scope: src\/renamed\.ts/.test(renameErr.msg) &&
      !renameErr.msg.includes('src/owned.ts')
    )
      ok(
        'a RENAME of an owned file to an unowned path is refused naming ONLY the unowned new path',
      );
    else bad('rename scope refusal', `threw=${renameErr.threw} msg=${renameErr.msg}`);
    renameSync(join(csC.dir, 'src', 'renamed.ts'), join(csC.dir, 'src', 'owned.ts'));

    // IGNORED-STAGED divergence: the snapshot seeds its temp index from the LIVE index, so an
    // ignored path force-staged mid-component (a hook's `git add -f build.log`) reaches the
    // assert-side seed but not the capture-side one; without workingTree's eviction that seed
    // divergence reads as an out-of-scope edit and reverts a correct component. The tree must be
    // a pure function of working tree + ignore rules: only the owned edit may surface.
    writeFileSync(join(csC.dir, '.gitignore'), 'build.log\n');
    snap();
    writeFileSync(join(csC.dir, 'build.log'), 'artifact\n');
    git(csC.dir, ['add', '-f', '--', 'build.log']);
    writeFileSync(join(csC.dir, 'src', 'owned.ts'), 'export const owned = 3;\n');
    expectEq(
      'an ignored file force-staged mid-component never enters the scope verdict (only the owned edit surfaces)',
      JSON.stringify(check()),
      JSON.stringify(['src/owned.ts']),
    );
    git(csC.dir, ['rm', '-q', '--cached', '--', 'build.log']);
    rmSync(join(csC.dir, 'build.log'));

    // changedSinceCapture: the requeue door's restore witness (wave-state.mjs refuses the requeue
    // while it returns residue). The stateDir filter first: operational state (receipts, the
    // batch file, the manifest itself) churns between claim and settle by design, so a dirty
    // state-dir file must never read as unrestored residue and block the requeue.
    snap();
    writeFileSync(join(stateDir, 'gate-verdict.json'), '{"pass":false}\n');
    expectEq(
      'a dirty state-dir file does not read as requeue residue (the stateDir filter holds)',
      JSON.stringify(cs.changedSinceCapture({ repo: csC.dir, stateDir, cardIds: ['CS-1'] })),
      JSON.stringify([]),
    );
    // An edit outside the state dir IS the residue the requeue door refuses on.
    writeFileSync(join(csC.dir, 'src', 'owned.ts'), 'export const owned = 4;\n');
    expectEq(
      'a live tree edit is returned as requeue residue, named repo-relative',
      JSON.stringify(cs.changedSinceCapture({ repo: csC.dir, stateDir, cardIds: ['CS-1'] })),
      JSON.stringify(['src/owned.ts']),
    );
    writeFileSync(join(csC.dir, 'src', 'owned.ts'), 'export const owned = 3;\n');
    // Fail CLOSED on a snapshot the guard cannot read: the locks are still held at requeue time,
    // so a re-claim cannot rebuild it; the refusal names reconcile.mjs as the escape.
    writeFileSync(cs.componentScopePath(stateDir), '{"tree": 42}\n');
    expectThrows(
      'a malformed manifest fails the requeue guard closed, naming reconcile.mjs',
      () => cs.changedSinceCapture({ repo: csC.dir, stateDir, cardIds: ['CS-1'] }),
      /scope snapshot is missing or malformed[\s\S]*reconcile\.mjs/,
    );
    rmSync(cs.componentScopePath(stateDir));
    expectThrows(
      'a missing manifest fails the requeue guard closed, naming reconcile.mjs',
      () => cs.changedSinceCapture({ repo: csC.dir, stateDir, cardIds: ['CS-1'] }),
      /scope snapshot is missing or malformed[\s\S]*reconcile\.mjs/,
    );

    // RACILY-CLEAN protection under the copied-index seeding: a same-size rewrite whose stat
    // data still matches the cached index entry (git's racy window: the write landed in the same
    // second as the last live-index write) must STILL reach the snapshot. The temp-index copy
    // inherits the live stat cache for speed, and a fresh-mtime copy makes git read every entry
    // as safely old and trust the stale cached hash, so workingTree restores the live index's
    // own timestamps onto the copy and git's racy content-check fires exactly as on the live
    // index. The window is forced deterministically instead of raced: core.trustctime off (ctime
    // cannot be pinned from userland), the file's mtime pinned to one fixed second before AND
    // after the rewrite (stat-identical to the cached entry), and the live index's mtime pinned
    // to that same second (entry mtime >= index mtime is git's racy test).
    git(csC.dir, ['config', 'core.trustctime', 'false']);
    const racyPast = new Date(Date.now() - 3600 * 1000);
    const racyOwned = join(csC.dir, 'src', 'owned.ts');
    writeFileSync(racyOwned, 'export const owned = 5;\n');
    utimesSync(racyOwned, racyPast, racyPast);
    git(csC.dir, ['add', '-A']);
    git(csC.dir, ['commit', '-q', '-m', 'racy base']);
    utimesSync(join(csC.dir, '.git', 'index'), racyPast, racyPast);
    snap();
    writeFileSync(racyOwned, 'export const owned = 6;\n'); // same byte length as 'owned = 5'
    utimesSync(racyOwned, racyPast, racyPast);
    expectEq(
      'a stat-invisible same-size rewrite (the racily-clean window) still reaches the snapshot',
      JSON.stringify(check()),
      JSON.stringify(['src/owned.ts']),
    );
    git(csC.dir, ['restore', '--source=HEAD', '--', 'src/owned.ts']);

    // A path git would C-QUOTE must survive the scope comparison as its raw spelling. `-c
    // core.quotePath=false` suppresses only the non-ASCII octal escaping; git still C-quotes any
    // path holding a double quote, a backslash, or a control character, and assertContentionPath
    // deliberately admits quote-bearing scopes. Under the quoted spelling the changed path fails
    // isCanonicalContentionPath, so an edit to a file the component's own card DECLARED read as
    // 'outside its owned scope' with a widen-the-scope remedy that cannot fix it: the component
    // bounces forever. The `-z` listing (NUL cannot occur in a path, so git never quotes) is what
    // pins it. Both spellings are asserted together so a regression on either half is caught.
    // POSIX-only: win32 forbids `"` in filenames outright.
    if (process.platform !== 'win32') {
      const quoted = 'src/we"ird.ts';
      const unicode = 'src/café.ts';
      writeFileSync(join(csC.dir, quoted), 'export const q = 1;\n');
      writeFileSync(join(csC.dir, unicode), 'export const u = 1;\n');
      git(csC.dir, ['add', '-A']);
      git(csC.dir, ['commit', '-q', '-m', 'quote-bearing and unicode paths']);
      cs.captureComponentScope({
        repo: csC.dir,
        stateDir,
        cardIds: ['CS-1'],
        ownedFiles: ['src/owned.ts', quoted, unicode],
      });
      writeFileSync(join(csC.dir, quoted), 'export const q = 2;\n');
      writeFileSync(join(csC.dir, unicode), 'export const u = 2;\n');
      expectEq(
        'an owned path git would C-quote (and a non-ASCII one) stay IN scope, raw-spelled',
        JSON.stringify(check().slice().sort()),
        JSON.stringify([unicode, quoted].sort()),
      );
      git(csC.dir, ['restore', '--source=HEAD', '--', '.']);
    }

    // Nested repo (gitlink) refusal runs on EVERY snapshot, capture and assert alike. Mid-run is
    // the case that matters: capture here is gitlink-free, the "worker" then embeds a repo, and the
    // ASSERT-side workingTree must refuse rather than pass the gitlink off as a tree change whose
    // contents diff-tree cannot see. (Needs a commit inside: `git add -A` records an embedded repo
    // as a gitlink only when its HEAD resolves.)
    snap();
    const embedded = join(csC.dir, 'vendor', 'embedded');
    mkdirSync(embedded, { recursive: true });
    writeFileSync(join(embedded, 'lib.ts'), 'export const lib = 1;\n');
    gitInitCommit(embedded);
    expectThrows(
      'a nested repo embedded AFTER capture is refused at assert time, naming the gitlink path',
      check,
      /nested git repositor.*vendor\/embedded/,
    );
    // And a pre-existing one is refused at capture, so a blind baseline is never snapshotted.
    expectThrows(
      'a pre-existing nested repo is refused at capture time',
      snap,
      /nested git repositor.*vendor\/embedded/,
    );
    rmSync(join(csC.dir, 'vendor'), { recursive: true, force: true });

    // A SYMLINK (mode 120000) is opaque to the scope check in the same way and is refused by the
    // same guard: git stores the link TEXT, never the referent's bytes, so a worker writing through
    // an owned path that is a symlink changes the referent while the tree hash stays IDENTICAL. The
    // escape is total: invisible to diff-tree, to assert-diff, and to `git status` alike, and the
    // referent can sit outside the repo entirely (the `../../` spelling below), which is arbitrary
    // file write dressed as an in-scope edit. Pinned at both doors like the gitlink above.
    // POSIX-only: symlink creation needs privilege on win32.
    if (process.platform !== 'win32') {
      snap();
      const linkPath = join(csC.dir, 'src', 'aliased.ts');
      symlinkSync('../../outside-referent.ts', linkPath);
      expectThrows(
        'a symlink dropped AFTER capture is refused at assert time, naming the link path',
        check,
        /contains a symlink.*src\/aliased\.ts/,
      );
      expectThrows(
        'a pre-existing symlink is refused at capture time, so no blind baseline is snapshotted',
        snap,
        /contains a symlink.*src\/aliased\.ts/,
      );
      rmSync(linkPath);
    }

    // ── Warning-flood stderr survival: every git call in workingTree's snapshot sequence carries
    // the shared SUBPROCESS_MAX_BUFFER, because execFileSync's default 1MB cap bounds STDERR too.
    // The trigger shape: a skip-worktree flag flips the seeding to read-tree (a whole-tree
    // re-hash on EVERY snapshot), and core.autocrlf=true then emits one "LF will be replaced by
    // CRLF" warning per hashed LF file, overflowing the default cap on a large repo. The ENOBUFS
    // killed the `add -A` child and misread as a generic git-snapshot failure, wedging every
    // snapshot consumer (claim, verifying, requeue, accept, the receipt tree stamps) on that
    // machine. autocrlf flips only AFTER the baseline commit (gitInitCommit pins it off), so the
    // snapshot's own hashing is what meets the conversion warnings. 9500 files at ~81-char paths
    // clear 1MiB under BOTH git warning wordings (the 2.37+ "in the working copy of" form and the
    // older short one), and the probe below asserts the overflow really happens rather than
    // trusting the arithmetic: a git that stops warning would otherwise turn this pin vacuous.
    const floodC = scaffold('cov-scope-warn-flood', {
      config: CODE_CONFIG,
      pkg: CODE_PKG,
      src: CLI_SRC,
    });
    gitInitCommit(floodC.dir);
    git(floodC.dir, ['config', 'core.autocrlf', 'true']);
    git(floodC.dir, ['update-index', '--skip-worktree', '--', 'src/cli.ts']);
    const floodPad = 'x'.repeat(50);
    for (let i = 0; i < 9500; i++)
      writeFileSync(
        join(floodC.dir, 'src', `crlf-warning-flood-${floodPad}-${String(i).padStart(4, '0')}.ts`),
        'export const x = 1;\n',
      );
    // The fixture self-check: an add -A against a throwaway index (outside the repo, so the
    // probe never litters the tree it measures) must flood MORE stderr than the 1MB default cap,
    // proving the snapshot below survives a genuine overflow and not a quiet git.
    const floodProbeIndex = join(localRoot, 'cov-scope-warn-flood-probe-index');
    const floodProbe = spawnSync('git', ['add', '-A', '--', '.'], {
      cwd: floodC.dir,
      env: { ...process.env, GIT_INDEX_FILE: floodProbeIndex },
      encoding: 'utf8',
      maxBuffer: SUBPROCESS_MAX_BUFFER,
    });
    rmSync(floodProbeIndex, { force: true });
    if (floodProbe.status === 0 && floodProbe.stderr.length > 1024 * 1024)
      ok(
        `the autocrlf flood fixture overflows execFileSync's 1MB default stderr cap (${floodProbe.stderr.length} bytes of add -A warnings)`,
      );
    else
      bad(
        'warning-flood fixture',
        `status=${floodProbe.status} stderr=${floodProbe.stderr.length} bytes`,
      );
    let floodTree = '';
    const floodSnap = capture(() => {
      floodTree = workingTree(floodC.dir, statePath(floodC.dir));
    });
    if (!floodSnap.threw && /^[0-9a-f]{40}$/.test(floodTree))
      ok(
        'workingTree survives >1MB of add -A warning stderr on the read-tree seeding path (no ENOBUFS wedge)',
      );
    else
      bad(
        'warning-flood snapshot',
        floodSnap.threw ? floodSnap.msg : `tree=${JSON.stringify(floodTree)}`,
      );
  });

  // ================================ BLOCK: init ================================
  await block('init', () => {
    // The installer contract: the two refusals (no package.json; cwd at the engine repo), the
    // first-run layout, and idempotency. init reads process.cwd() as the consumer root and copies
    // the engine from its own location, so every case runs init.mjs FROM THE ENGINE SOURCE with
    // cwd pointed at a hand-built consumer dir (scaffold() would pre-seed the layout under test).
    const INIT_SRC = join(ENGINE, 'scripts', 'init.mjs');

    // (1a) refusal, no package.json: exit 1 with the documented diagnostic, nothing littered.
    const initNoPkgDir = join(localRoot, 'cov-init-no-pkg');
    mkdirSync(initNoPkgDir, { recursive: true });
    const noPkg = runFail(
      'init refuses a dir with no package.json',
      'node',
      [INIT_SRC],
      initNoPkgDir,
    );
    if (
      noPkg.status === 1 &&
      /no package\.json in/.test(noPkg.out) &&
      !existsSync(join(initNoPkgDir, 'cc-autopilot'))
    )
      ok('init refuses a dir with no package.json (exit 1, no cc-autopilot/ littered)');
    else bad('init no-package.json refusal', `status=${noPkg.status}\n${noPkg.out}`);

    // (1b) refusal, cwd at the engine repo: scaffolding the engine into itself would recurse
    // onto the source.
    const selfInit = runFail('init refuses the engine repo itself', 'node', [INIT_SRC], ENGINE);
    if (
      selfInit.status === 1 &&
      /refusing to scaffold the engine into its own repo/.test(selfInit.out)
    )
      ok('init refuses cwd === the engine repo (exit 1)');
    else bad('init engine-self refusal', `status=${selfInit.status}\n${selfInit.out}`);

    // (2) first-run contract in a fresh package.json dir.
    const initFreshDir = join(localRoot, 'cov-init-fresh');
    mkdirSync(initFreshDir, { recursive: true });
    writeJson(join(initFreshDir, 'package.json'), { name: 'cov-init-consumer', version: '1.0.0' });
    run('init scaffolds a fresh package.json consumer', 'node', [INIT_SRC], initFreshDir);

    // (2a) starter board shape: version 1, an idle cursor, an empty cards array.
    /** @type {{ version?: number, cursor?: { phase?: string }, cards?: unknown[] } | null} */
    let initBoard;
    try {
      initBoard = readJson(statePath(initFreshDir, 'board.json'));
    } catch {
      initBoard = null;
    }
    if (
      initBoard &&
      initBoard.version === 1 &&
      initBoard.cursor?.phase === 'idle' &&
      Array.isArray(initBoard.cards) &&
      initBoard.cards.length === 0
    )
      ok(
        'the seeded board.json is a schema-correct empty board (version 1, idle cursor, cards [])',
      );
    else bad('init starter board', JSON.stringify(initBoard));

    // (2b) the seeded config byte-equals the shipped example (cpSync, not a re-serialize).
    expectEq(
      'the seeded cc-autopilot.config.json byte-equals cc-autopilot.config.example.json',
      readFileSync(join(initFreshDir, 'cc-autopilot.config.json'), 'utf8'),
      readFileSync(join(ENGINE, 'cc-autopilot.config.example.json'), 'utf8'),
    );

    // (2c) the engine docs + scripts land under cc-autopilot/. The doc set is engine.mjs's
    // ENGINE_DOCS (the same list init vendors from), so this assertion can't drift from what init
    // actually copies.
    const missingDoc = ENGINE_DOCS.find((f) => !existsSync(join(initFreshDir, 'cc-autopilot', f)));
    const initScriptsDir = join(initFreshDir, 'cc-autopilot', 'scripts');
    const initHasScripts =
      existsSync(join(initScriptsDir, 'check-config.mjs')) &&
      existsSync(join(initScriptsDir, 'config.mjs')) &&
      existsSync(join(initFreshDir, 'cc-autopilot', 'workflows'));
    if (!missingDoc && initHasScripts)
      ok('the engine doc set and the scripts/ + workflows/ trees landed under cc-autopilot/');
    else
      bad(
        'init engine payload',
        `missingDoc=${missingDoc || 'none'}, hasScripts=${initHasScripts}`,
      );

    // (2d) the test-only engine files (every selftest* suite/harness plus tags.mjs) never land
    // in the vendored copy: a consumer never runs them and its own gates must not sweep them.
    // The classifier is engine.mjs's isEngineTestFile (the same filter init applies), so this
    // assertion tests exactly the files init drops rather than a hand-copied pattern that could drift.
    const vendoredTestFiles = readdirSync(initScriptsDir).filter(isEngineTestFile);
    expectEq(
      'no test-only engine file (selftest*.mjs, tags.mjs) is vendored into cc-autopilot/scripts/',
      vendoredTestFiles.join(', '),
      '',
    );

    // (2e) the state dir is gitignored by the scaffold. Load-bearing: BASELINE asserts a clean
    // porcelain and the CHECKPOINT diff assert requires nothing outside the kept union, so an
    // untracked (or worse, committed) state dir wedges the loop from wave one. The wavesDir
    // (notes/sprint/waves) nests inside the stateDir, so exactly one entry lands. This fixture
    // is NOT a git repo, so it also pins the check-ignore degradation path: git cannot answer
    // (exit 128), the lexical fallback finds no covering line, and init appends as always.
    const freshIgnore = readFileSync(join(initFreshDir, '.gitignore'), 'utf8');
    if (/^notes\/sprint\/$/m.test(freshIgnore) && !freshIgnore.includes('notes/sprint/waves'))
      ok(
        'init creates .gitignore with the state dir (notes/sprint/); the nested wavesDir is covered by the ancestor entry',
      );
    else bad('init state-dir gitignore', freshIgnore);

    // (2f) an existing broader ignore already covering the state dir (a hand-written `notes/`)
    // suppresses the append entirely: idempotent against consumer conventions, byte-identical
    // file. Also a non-git dir, so the skip verdict comes from the lexical fallback matcher
    // (the ancestor-key walk), pinning that the degradation still honors consumer conventions.
    const initCoveredDir = join(localRoot, 'cov-init-covered');
    mkdirSync(initCoveredDir, { recursive: true });
    writeFileSync(
      join(initCoveredDir, 'package.json'),
      JSON.stringify({ name: 'cov-init-covered' }) + '\n',
    );
    writeFileSync(join(initCoveredDir, '.gitignore'), '# app\nnotes/\n');
    const coveredOut = run(
      'init runs on a consumer whose .gitignore already covers the state dir',
      'node',
      [INIT_SRC],
      initCoveredDir,
    );
    expectEq(
      'an ancestor ignore entry (notes/) suppresses the append (bytes untouched)',
      readFileSync(join(initCoveredDir, '.gitignore'), 'utf8'),
      '# app\nnotes/\n',
    );
    expectMatch(
      'the summary reports the ignore as already present',
      coveredOut,
      /sprint state dir already ignored/,
    );

    // (2f-npm) the PUBLISHED tarball drops the same test-only scripts the vendored copy does. The
    // package.json `files` allowlist globs the whole scripts/ tree, so without a negation the
    // selftest suites (selftest-coverage.mjs alone is ~420 KB) would ship in `npm install`. npm's
    // `files` field takes precedence over any root .npmignore, so the exclusion lives as `!`-negation
    // entries IN `files` (the one mechanism npm honors here). The consumer-facing exclusion is
    // already pinned at (2d) for the init-vendored copy; this pins the npm-publish path to the SAME
    // isEngineTestFile classifier so the two on-ramps stay lean together. Pure file read (no
    // `npm pack` shell-out): every isEngineTestFile entry under scripts/ must be matched by a
    // `!scripts/...` negation, and no consumer script may be.
    const filesField = /** @type {string[]} */ (
      readJson(join(ENGINE, 'package.json'))['files'] ?? []
    );
    const scriptNegations = filesField
      .filter((f) => f.startsWith('!scripts/'))
      .map((f) => f.slice('!scripts/'.length));
    // Translate each `!scripts/<glob>` into a predicate over a scripts/ basename. Only the trailing
    // `*` wildcard is used (selftest*.mjs), so a minimal glob-to-regex is honest.
    /** @param {string} name @returns {boolean} */
    const excludedByFiles = (name) =>
      scriptNegations.some((g) =>
        new RegExp('^' + g.replace(/[.]/g, '\\$&').replace(/\*/g, '.*') + '$').test(name),
      );
    const scriptNames = readdirSync(join(ENGINE, 'scripts'));
    const testFilesShipped = scriptNames
      .filter(isEngineTestFile)
      .filter((n) => !excludedByFiles(n));
    const consumerFilesDropped = scriptNames
      .filter((n) => !isEngineTestFile(n))
      .filter(excludedByFiles);
    if (testFilesShipped.length === 0 && consumerFilesDropped.length === 0)
      ok(
        'package.json `files` negations exclude exactly the test-only scripts (match isEngineTestFile, the init filter)',
      );
    else
      bad(
        'package.json files test-only parity',
        `test files still shipped: [${testFilesShipped.join(', ')}]; wrongly-dropped consumer files: [${consumerFilesDropped.join(', ')}]`,
      );

    // (2f-board) init WARNS (never fails) when a hand-edited paths.board falls outside paths.stateDir.
    // scaffoldTarget still resolves it (repoPathProblem passes), and the gitignore block covers only
    // stateDir/wavesDir, so without this warn init's green "created" summary would misreport a layout
    // the doctor later refuses (BASELINE wedges on the untracked board every wave). Seed a config with
    // the board at the repo root and assert the containment message lands under "Needs attention:".
    const initBoardDir = join(localRoot, 'cov-init-board-outside');
    mkdirSync(initBoardDir, { recursive: true });
    writeJson(join(initBoardDir, 'package.json'), { name: 'cov-init-board', version: '1.0.0' });
    writeJson(join(initBoardDir, 'cc-autopilot.config.json'), {
      ...CODE_CONFIG,
      paths: { ...STD_PATHS, board: 'board.json' },
    });
    const boardOutsideOut = run(
      'init runs on a consumer whose board sits outside the state dir',
      'node',
      [INIT_SRC],
      initBoardDir,
    );
    if (
      /Needs attention:/.test(boardOutsideOut) &&
      /config\.paths\.board[\s\S]*must resolve inside config\.paths\.stateDir/.test(boardOutsideOut)
    )
      ok('init warns (not fails) when paths.board sits outside paths.stateDir');
    else bad('init board-containment warn', boardOutsideOut);

    // (2g)-(2i) IN a git repo, coverage is git's verdict (check-ignore), not a line scan. The
    // probes below assert what git itself concludes, with the same neutralized global/system
    // config the init probe uses: without it, a developer-machine global gitignore matching
    // notes/ would flip these fixtures (and check-ignore falls back to the DEFAULT
    // $XDG_CONFIG_HOME/git/ignore even when GIT_CONFIG_GLOBAL is blanked, hence the explicit
    // core.excludesFile override on top). Neutralization redirects to a staged ZERO-BYTE FILE,
    // mirroring init's probe: os.devNull is \\.\nul on Windows, a device-namespace path git
    // cannot open as an explicit config file, so a devNull redirect made every probe exit 128
    // there (the windows-latest CI failure this file's first cut shipped).
    // `extra` selects the verdict under test: [] is the default index-consulting verdict (what
    // `git add` would do), ['--no-index'] the rules-only verdict init keys its append on.
    const blankGitConfig = join(localRoot, 'blank-git-config');
    writeFileSync(blankGitConfig, '');
    /** @param {string} dir @param {string[]} [extra] @returns {number | null} git check-ignore status for the state dir */
    const checkIgnoreStatus = (dir, extra = []) =>
      spawnSync(
        'git',
        [
          '-c',
          `core.excludesFile=${blankGitConfig}`,
          'check-ignore',
          '-q',
          ...extra,
          '--',
          'notes/sprint',
        ],
        {
          cwd: dir,
          stdio: 'ignore',
          env: {
            ...process.env,
            GIT_CONFIG_GLOBAL: blankGitConfig,
            GIT_CONFIG_SYSTEM: blankGitConfig,
          },
        },
      ).status;
    /** @param {string} name @param {string} gitignore @returns {string} a git-repo consumer dir */
    const initGitConsumer = (name, gitignore) => {
      const dir = join(localRoot, name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ name }) + '\n');
      writeFileSync(join(dir, '.gitignore'), gitignore);
      gitInitCommit(dir);
      return dir;
    };

    // (2g) the negation wedge: a hand-edited .gitignore holding the state-dir entry followed by
    // its own negation (`notes/sprint/` then `!notes/sprint/`) leaves the dir TRACKABLE (last
    // match wins, so git add would commit the sprint state and wedge every CHECKPOINT), yet a
    // lexical matcher sees the positive line and reads it as coverage. init must ask git and
    // append a fresh entry, whose EOF position wins as the new last match and re-ignores the dir.
    const initWedgeDir = initGitConsumer('cov-init-wedge', 'notes/sprint/\n!notes/sprint/\n');
    expectEq(
      'ground truth: the negated .gitignore leaves the state dir NOT ignored (check-ignore exits 1)',
      checkIgnoreStatus(initWedgeDir),
      1,
    );
    const wedgeOut = run(
      'init runs on the negation-wedge consumer',
      'node',
      [INIT_SRC],
      initWedgeDir,
    );
    expectEq(
      'init appends a fresh state-dir entry after the negation (git, not a line scan, is the oracle)',
      readFileSync(join(initWedgeDir, '.gitignore'), 'utf8'),
      'notes/sprint/\n!notes/sprint/\n' +
        '# cc-autopilot sprint state (operational; must stay out of wave commits)\nnotes/sprint/\n',
    );
    expectMatch(
      'the summary reports the appended entry',
      wedgeOut,
      /\.gitignore \(\+ notes\/sprint\//,
    );
    expectEq(
      'the EOF append wins as the new last match: git now reports the state dir ignored',
      checkIgnoreStatus(initWedgeDir),
      0,
    );
    // Idempotence through the oracle: the re-run probe now answers "ignored", so a second init
    // appends nothing.
    const wedgeBytes = readFileSync(join(initWedgeDir, '.gitignore'), 'utf8');
    expectMatch(
      'a re-run on the repaired wedge consumer reports the state dir as already ignored',
      run('init re-runs on the repaired wedge consumer', 'node', [INIT_SRC], initWedgeDir),
      /sprint state dir already ignored/,
    );
    expectEq(
      'the re-run appends nothing (bytes identical)',
      readFileSync(join(initWedgeDir, '.gitignore'), 'utf8'),
      wedgeBytes,
    );

    // (2h) oracle agreement on the ancestor-plus-ineffective-negation shape: `notes/` then
    // `!notes/sprint/` STILL ignores the dir (git cannot re-include under an excluded parent
    // directory), so init must skip the append, the same verdict the lexical ancestor walk
    // happens to reach for this shape.
    const initNegDir = initGitConsumer('cov-init-negated-under-parent', 'notes/\n!notes/sprint/\n');
    expectEq(
      'ground truth: a negation under an excluded parent is ineffective (check-ignore exits 0)',
      checkIgnoreStatus(initNegDir),
      0,
    );
    expectMatch(
      'init skips the append when the negation is ineffective',
      run('init runs on the ineffective-negation consumer', 'node', [INIT_SRC], initNegDir),
      /sprint state dir already ignored/,
    );
    expectEq(
      'the ineffective-negation .gitignore stays byte-identical',
      readFileSync(join(initNegDir, '.gitignore'), 'utf8'),
      'notes/\n!notes/sprint/\n',
    );

    // (2i) glob coverage the lexical matcher cannot see: `notes/**` ignores everything under
    // notes/, so the oracle skips the append where a line scan (no glob ever normalizes to a
    // plain dir key) would add a redundant entry.
    const initGlobDir = initGitConsumer('cov-init-glob', 'notes/**\n');
    expectMatch(
      'init skips the append when a glob already ignores the state dir',
      run('init runs on the glob-covered consumer', 'node', [INIT_SRC], initGlobDir),
      /sprint state dir already ignored/,
    );
    expectEq(
      'the glob-covered .gitignore stays byte-identical',
      readFileSync(join(initGlobDir, '.gitignore'), 'utf8'),
      'notes/**\n',
    );

    // (2j) tracked files beneath the state dir (the exact wedged population the ignore block
    // exists to prevent): git never ignores a path already in the index, so the default
    // check-ignore verdict answers "not ignored" here no matter what rules exist, and an init
    // keyed on that verdict would append one more identical entry on EVERY run (the verdict
    // never flips). Keyed on the rules verdict (--no-index) it must leave the file byte-identical
    // and instead WARN that the tracked files defeat the ignore: untracking is the consumer's
    // history-affecting call, not init's.
    const initTrackedDir = initGitConsumer('cov-init-tracked', 'notes/sprint/\n');
    mkdirSync(join(initTrackedDir, 'notes', 'sprint'), { recursive: true });
    writeFileSync(join(initTrackedDir, 'notes', 'sprint', 'board.json'), '{}\n');
    // -f forces the add past the ignore entry, reproducing a consumer who committed the state
    // dir before (or despite) the ignore landed.
    git(initTrackedDir, ['add', '-f', 'notes/sprint/board.json']);
    git(initTrackedDir, ['commit', '-q', '-m', 'tracked state dir']);
    expectEq(
      'ground truth: tracked files beneath defeat the ignore (default check-ignore exits 1)',
      checkIgnoreStatus(initTrackedDir),
      1,
    );
    expectEq(
      'ground truth: the ignore RULES still cover the dir (check-ignore --no-index exits 0)',
      checkIgnoreStatus(initTrackedDir, ['--no-index']),
      0,
    );
    const trackedOut = run(
      'init runs on the tracked-state-dir consumer',
      'node',
      [INIT_SRC],
      initTrackedDir,
    );
    expectEq(
      'no duplicate entry lands: the rules already cover the dir (bytes untouched)',
      readFileSync(join(initTrackedDir, '.gitignore'), 'utf8'),
      'notes/sprint/\n',
    );
    expectMatch(
      'init warns that tracked files defeat the ignore, with the untrack remediation',
      trackedOut,
      /git already tracks files beneath it[\s\S]*git rm -r --cached notes\/sprint/,
    );
    run('init re-runs on the tracked-state-dir consumer', 'node', [INIT_SRC], initTrackedDir);
    expectEq(
      'a re-run appends nothing either: init converges at zero growth on the tracked shape',
      readFileSync(join(initTrackedDir, '.gitignore'), 'utf8'),
      'notes/sprint/\n',
    );

    // (2k) a deeper .gitignore outranks the root file for paths beneath it, so after a hand edit
    // like notes/.gitignore holding `!sprint/` NO root-level entry can ever take effect: an EOF
    // append changes nothing, and a naive "append whenever not ignored" grows the root file by
    // one futile copy per run forever. init must withdraw the ineffective entry (root bytes
    // restored), warn that the deeper rule is the blocker, and stay at zero growth on re-runs.
    const initDeepNegDir = initGitConsumer('cov-init-deeper-negation', '# app\n');
    mkdirSync(join(initDeepNegDir, 'notes'), { recursive: true });
    writeFileSync(join(initDeepNegDir, 'notes', '.gitignore'), '!sprint/\n');
    const deepOut = run(
      'init runs on the deeper-negation consumer',
      'node',
      [INIT_SRC],
      initDeepNegDir,
    );
    expectEq(
      'the futile entry is withdrawn: the root .gitignore stays byte-identical',
      readFileSync(join(initDeepNegDir, '.gitignore'), 'utf8'),
      '# app\n',
    );
    expectMatch(
      'init warns that a deeper .gitignore defeats any root entry',
      deepOut,
      /a \.gitignore deeper in the tree outranks it/,
    );
    expectEq(
      'ground truth: the dir indeed stays un-ignorable from the root file (check-ignore exits 1)',
      checkIgnoreStatus(initDeepNegDir),
      1,
    );
    run('init re-runs on the deeper-negation consumer', 'node', [INIT_SRC], initDeepNegDir);
    expectEq(
      'a re-run converges at zero growth (root .gitignore still byte-identical)',
      readFileSync(join(initDeepNegDir, '.gitignore'), 'utf8'),
      '# app\n',
    );

    // (3) idempotency: a re-run reports the config + board as already-existing and never clobbers
    // a hand-edited config.
    const handEdited =
      JSON.stringify({ hand: 'edited', marker: 'cov-init-sentinel' }, null, 2) + '\n';
    writeFileSync(join(initFreshDir, 'cc-autopilot.config.json'), handEdited);
    const reinitOut = run('re-running init is safe', 'node', [INIT_SRC], initFreshDir);
    if (
      /cc-autopilot\.config\.json \(already exists; left untouched\)/.test(reinitOut) &&
      /notes\/sprint\/board\.json \(already exists; left untouched\)/.test(reinitOut)
    )
      ok('a re-run reports the config + board as "already exists; left untouched"');
    else bad('init re-run skip report', reinitOut);
    expectEq(
      'the re-run preserves a hand-edited config verbatim',
      readFileSync(join(initFreshDir, 'cc-autopilot.config.json'), 'utf8'),
      handEdited,
    );
    expectMatch(
      'the re-run reports the state-dir ignore as already covered',
      reinitOut,
      /sprint state dir already ignored/,
    );
    expectEq(
      'the re-run appends no duplicate ignore entry',
      (readFileSync(join(initFreshDir, '.gitignore'), 'utf8').match(/notes\/sprint\//g) ?? [])
        .length,
      1,
    );

    // (4) TRUE REPLACE: files a newer engine version dropped are pruned from the vendored copy.
    // Plant a stale script and a stale judge in the existing scaffold and re-run init; both must
    // be gone (a stale agents/*.md would otherwise keep convening forever via the doctor's
    // readdir roster scan), and the summary must say the trees were replaced.
    const staleScript = join(initFreshDir, 'cc-autopilot', 'scripts', 'OLD-REMOVED.mjs');
    const staleAgent = join(initFreshDir, 'cc-autopilot', 'agents', 'stale-judge.md');
    writeFileSync(staleScript, '// dropped in a newer engine version\n');
    writeFileSync(staleAgent, '---\nname: stale-judge\ndescription: gone\n---\n');
    const pruneOut = run(
      're-running init replaces the engine trees',
      'node',
      [INIT_SRC],
      initFreshDir,
    );
    if (
      !existsSync(staleScript) &&
      !existsSync(staleAgent) &&
      /stale engine files removed/.test(pruneOut)
    )
      ok('a re-run PRUNES files absent from the new engine (scripts and agents) and says so');
    else
      bad(
        'init engine prune',
        `staleScript=${existsSync(staleScript)} staleAgent=${existsSync(staleAgent)}\n${pruneOut}`,
      );

    // (5) containment refusal: init run from a SUBDIRECTORY of the engine checkout would copy
    // the engine into its own tree (the per-subdir copies dodge Node's whole-tree self-copy
    // guard), so it must refuse like the exact-root case. The consumer's vendored engine copy
    // stands in as the "engine checkout" so the real repo tree is never touched.
    const nestedDir = join(initFreshDir, 'cc-autopilot', 'cov-nested');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(nestedDir, 'package.json'), JSON.stringify({ name: 'nested' }) + '\n');
    const nested = runFail(
      'init refuses a cwd INSIDE the engine checkout',
      'node',
      [join(initFreshDir, 'cc-autopilot', 'scripts', 'init.mjs')],
      nestedDir,
    );
    if (
      nested.status === 1 &&
      /refusing to scaffold the engine into its own repo/.test(nested.out) &&
      !existsSync(join(nestedDir, 'cc-autopilot'))
    )
      ok('init refuses cwd inside the engine tree (exit 1, nothing littered)');
    else bad('init containment refusal', `status=${nested.status}\n${nested.out}`);
    rmSync(nestedDir, { recursive: true, force: true });

    // (6) self-refresh refusal: running init FROM the vendored copy at the consumer root
    // (`node cc-autopilot/scripts/init.mjs`) makes the refresh destination the running engine
    // itself, so the rm-before-copy loop would delete the engine's own scripts/ tree before
    // cpSync could read it back. init must refuse BEFORE any rm (nothing deleted), pointing at
    // `npx cc-autopilot init`. The containment refusal in (5) is the sibling shape (cwd INSIDE
    // the engine); here cwd is the consumer root, which that guard deliberately allows.
    const vendoredInit = join(initFreshDir, 'cc-autopilot', 'scripts', 'init.mjs');
    const selfRefresh = runFail(
      'init refuses to refresh the engine from its own vendored copy',
      'node',
      [vendoredInit],
      initFreshDir,
    );
    if (
      selfRefresh.status === 1 &&
      /refusing to refresh the engine from its own vendored copy/.test(selfRefresh.out) &&
      /npx cc-autopilot init/.test(selfRefresh.out) &&
      existsSync(vendoredInit) &&
      existsSync(join(initFreshDir, 'cc-autopilot', 'scripts', 'check-config.mjs')) &&
      existsSync(join(initFreshDir, 'cc-autopilot', 'workflows'))
    )
      ok('the vendored self-refresh refusal fires before any rm (engine tree fully intact)');
    else
      bad('init vendored self-refresh refusal', `status=${selfRefresh.status}\n${selfRefresh.out}`);

    // (7) exists-skip honesty: a pre-staged INVALID-JSON config (a truncated earlier seed, a
    // botched hand edit) must never earn the green "already exists; left untouched" line: init's
    // scaffold reads degrade it to {} and the doctor refuses it, so the skip would report a
    // broken setup as healthy on every re-run. init warns naming the parse failure and leaves
    // the bytes alone. The hand-edited VALID config in (3) above is the negative control (it
    // keeps the green skip line).
    const initBadJsonDir = join(localRoot, 'cov-init-bad-json');
    mkdirSync(initBadJsonDir, { recursive: true });
    writeFileSync(
      join(initBadJsonDir, 'package.json'),
      JSON.stringify({ name: 'cov-init-bad-json' }) + '\n',
    );
    const truncatedConfig = '{ "sprint": "s1", "bran';
    writeFileSync(join(initBadJsonDir, 'cc-autopilot.config.json'), truncatedConfig);
    const badJsonOut = run(
      'init runs beside an invalid-JSON config (warn, exit 0: init stays best-effort)',
      'node',
      [INIT_SRC],
      initBadJsonDir,
    );
    expectMatch(
      'the summary warns that the existing config is unusable, naming the parse failure',
      badJsonOut,
      /Needs attention:[\s\S]*cc-autopilot\.config\.json already exists but is unusable:[\s\S]*not valid JSON/,
    );
    expectEq(
      'the green "already exists; left untouched" config line is withheld for the unusable config',
      /cc-autopilot\.config\.json \(already exists; left untouched\)/.test(badJsonOut),
      false,
    );
    expectEq(
      'the invalid config is left byte-identical (warn, never overwrite)',
      readFileSync(join(initBadJsonDir, 'cc-autopilot.config.json'), 'utf8'),
      truncatedConfig,
    );

    // (7b) same honesty for VALID JSON that is not an object: `[]` parses cleanly but every
    // config consumer (loadConfig's assertJsonObject, the doctor) refuses it, so the green skip
    // line would be just as dishonest as it was for the truncated file above.
    const initNonObjDir = join(localRoot, 'cov-init-nonobject');
    mkdirSync(initNonObjDir, { recursive: true });
    writeFileSync(
      join(initNonObjDir, 'package.json'),
      JSON.stringify({ name: 'cov-init-nonobject' }) + '\n',
    );
    writeFileSync(join(initNonObjDir, 'cc-autopilot.config.json'), '[]\n');
    const nonObjOut = run(
      'init runs beside a valid-JSON non-object config (warn, exit 0: init stays best-effort)',
      'node',
      [INIT_SRC],
      initNonObjDir,
    );
    expectMatch(
      'the summary warns that the non-object config is unusable, naming the shape failure',
      nonObjOut,
      /Needs attention:[\s\S]*cc-autopilot\.config\.json already exists but is unusable:[\s\S]*must be a JSON object/,
    );
    expectEq(
      'the green "already exists; left untouched" line is withheld for the non-object config',
      /cc-autopilot\.config\.json \(already exists; left untouched\)/.test(nonObjOut),
      false,
    );
    expectEq(
      'the non-object config is left byte-identical (warn, never overwrite)',
      readFileSync(join(initNonObjDir, 'cc-autopilot.config.json'), 'utf8'),
      '[]\n',
    );

    // (8) the withdrawal rewrite respects a SYMLINKED .gitignore (a consumer whose root ignore
    // file links into a dotfiles repo). The withdrawal is the one path that REWRITES the whole
    // file, and a rename-over stage would replace the link with a regular file and strand the
    // withdrawn entry in the link's referent (which appendFileSync had followed). The deeper
    // negation forces the withdrawal regardless of whether git honors a symlinked root
    // .gitignore (2.32+ refuses to read ignore files through links, so the appended entry can
    // never take effect either way). POSIX-only: symlink creation needs privilege on win32;
    // (2k) above is the regular-file control for the same withdrawal.
    if (process.platform !== 'win32') {
      const initLinkDir = join(localRoot, 'cov-init-symlink-ignore');
      mkdirSync(join(initLinkDir, 'notes'), { recursive: true });
      writeFileSync(
        join(initLinkDir, 'package.json'),
        JSON.stringify({ name: 'cov-init-symlink-ignore' }) + '\n',
      );
      const ignoreReferent = join(initLinkDir, 'dotfiles-gitignore');
      writeFileSync(ignoreReferent, '# app\n');
      symlinkSync(ignoreReferent, join(initLinkDir, '.gitignore'));
      writeFileSync(join(initLinkDir, 'notes', '.gitignore'), '!sprint/\n');
      gitInitCommit(initLinkDir);
      const linkOut = run(
        'init runs on the symlinked-.gitignore consumer',
        'node',
        [INIT_SRC],
        initLinkDir,
      );
      expectMatch(
        'the futile entry is withdrawn with the warning, as on a regular file',
        linkOut,
        /the entry was withdrawn/,
      );
      expectEq(
        '.gitignore is still a symlink after the withdrawal rewrite',
        lstatSync(join(initLinkDir, '.gitignore')).isSymbolicLink(),
        true,
      );
      expectEq(
        'the link referent is restored byte-identical (no stranded entry)',
        readFileSync(ignoreReferent, 'utf8'),
        '# app\n',
      );
    }

    // (9) THE NPX LAYOUT: the engine root itself living under a node_modules path (the npx
    // cache behind the documented `npx cc-autopilot init` on-ramp, a local dependency, a global
    // package manager install). The copy filter's installer-only ban must test each entry
    // RELATIVE to the payload root: matched against the ABSOLUTE spelling it rejected every
    // entry of its own payload, so init printed success while vendoring an engine with NO
    // scripts/workflows/agents (only the docs, copied outside the filter), and a re-run's
    // rm-before-copy destroyed a previously-working scaffold. Every other init case here runs
    // from the checkout (no node_modules segment), which is exactly why CI stayed green over
    // the broken on-ramp; this stages a real engine copy at <tmp>/node_modules/cc-autopilot
    // and drives ITS init.mjs from a consumer dir.
    const npxEngine = join(localRoot, 'node_modules', 'cc-autopilot');
    for (const d of ENGINE_DIRS) cpSync(join(ENGINE, d), join(npxEngine, d), { recursive: true });
    for (const f of [...ENGINE_DOCS, 'package.json']) cpSync(join(ENGINE, f), join(npxEngine, f));
    // Negative-control seed: a stray node_modules INSIDE a payload dir must STILL be dropped
    // even though the payload root now carries a node_modules segment of its own.
    mkdirSync(join(npxEngine, 'scripts', 'node_modules', 'stray-dep'), { recursive: true });
    writeFileSync(join(npxEngine, 'scripts', 'node_modules', 'stray-dep', 'index.js'), '// x\n');
    const npxConsumer = join(localRoot, 'cov-init-npx-consumer');
    mkdirSync(npxConsumer, { recursive: true });
    writeJson(join(npxConsumer, 'package.json'), { name: 'cov-init-npx', version: '1.0.0' });
    run(
      'init runs from an engine root under node_modules (the npx-cache layout)',
      'node',
      [join(npxEngine, 'scripts', 'init.mjs')],
      npxConsumer,
    );
    const npxVendored = join(npxConsumer, 'cc-autopilot');
    // Trees plus a spot-check of key files per tree, so a filter regression that vendors the
    // dirs empty cannot pass on existsSync(dir) alone; the doc set rides outside the filter.
    const npxMissing = [
      ...ENGINE_DIRS,
      'scripts/init.mjs',
      'scripts/check-config.mjs',
      'scripts/wave-state.mjs',
      'workflows/sprint-audit.js',
      'agents/software-engineer.md',
      ...ENGINE_DOCS,
    ].filter((rel) => !existsSync(join(npxVendored, ...rel.split('/'))));
    expectEq(
      'the npx-layout init vendors a COMPLETE engine (scripts/workflows/agents + key files + docs)',
      npxMissing.join(', '),
      '',
    );
    expectEq(
      'the installer-only ban still fires on a node_modules tree INSIDE the payload (relative to the root, not dead)',
      existsSync(join(npxVendored, 'scripts', 'node_modules')),
      false,
    );
    expectEq(
      'the test-only filter still holds from the npx layout (no selftest*.mjs/tags.mjs vendored)',
      readdirSync(join(npxVendored, 'scripts')).filter(isEngineTestFile).join(', '),
      '',
    );

    // (9a) `--version` from the vendored copy: init vendors ENGINE_DIRS + docs + the VERSION
    // marker but never package.json, so engineVersion() must answer from the marker (its
    // vendored-layout fallback) instead of degrading a healthy install to 'unknown'.
    const realVersion = readJson(join(ENGINE, 'package.json')).version;
    expectEq(
      '--version from the vendored engine copy prints the real version (the VERSION-marker fallback)',
      run(
        'check-config --version runs from the vendored engine copy',
        'node',
        [join(npxVendored, 'scripts', 'check-config.mjs'), '--version'],
        npxConsumer,
      ).trim(),
      realVersion,
    );
    // Degradation control: with the marker gone (and still no package.json) the flag reports
    // 'unknown' rather than crashing or inventing a version.
    rmSync(join(npxVendored, ENGINE_VERSION_FILE), { force: true });
    expectEq(
      '--version degrades to "unknown" when neither package.json nor the VERSION marker exists',
      run(
        'check-config --version runs with no version source at all',
        'node',
        [join(npxVendored, 'scripts', 'check-config.mjs'), '--version'],
        npxConsumer,
      ).trim(),
      'unknown',
    );
  });

  // ================================ BLOCK: assert-diff ================================
  await block('assert-diff', () => {
    // normalizePath parity: EXPECTED (manager argv) and ACTUAL (git diff) run through the SAME
    // normalization, so a './'-prefixed or case-variant spelling of the one edited file must read
    // as a match, and a truly different file must still diverge. assert-diff resolves REPO via
    // config.mjs, so a minimal consumer (engine scripts + a config) is all it needs.
    const covDir = join(localRoot, 'cov-assert-diff-parity');
    mkdirSync(join(covDir, 'cc-autopilot'), { recursive: true });
    mkdirSync(join(covDir, 'src'), { recursive: true });
    cpSync(join(ENGINE, 'scripts'), join(covDir, 'cc-autopilot', 'scripts'), { recursive: true });
    writeJson(join(covDir, 'cc-autopilot.config.json'), {
      sprint: 'cov',
      branch: 'cov',
      mode: 'visual',
      paths: STD_PATHS,
      app: { url: 'http://x', surfaces: ['/'], viewports: [{ label: 'd', width: 1 }] },
      panel: { audit: ['interface-craftsperson'], generate: ['interface-craftsperson'] },
    });
    mkdirSync(statePath(covDir), { recursive: true });
    /** @param {string} s */
    const covS = (s) => join(covDir, 'cc-autopilot', 'scripts', s);
    // The gitignored state dir is the production invariant (doctor-enforced) and load-bearing
    // here: a green run writes the diff-verdict receipt into it, and an unignored receipt would
    // read as untracked residue in every later run of this sequence (and drift the receipt's own
    // working-tree hash).
    writeFileSync(join(covDir, '.gitignore'), 'notes/\n');
    writeFileSync(join(covDir, 'src', 'App.tsx'), 'export const helloMarker = () => null;\n');
    gitInitCommit(covDir);
    const covDiffReceipt = statePath(covDir, DIFF_VERDICT_FILE);
    writeFileSync(
      join(covDir, 'src', 'App.tsx'),
      'export const helloMarker = () => null; // edited\n',
    );

    // (1a) leading-'./' spelling matches the git-reported path: exit 0 "safe to commit".
    const covDotSlash = run(
      "assert-diff accepts the leading-'./' spelling of the one edited file",
      'node',
      [covS('assert-diff.mjs'), 'HEAD', JSON.stringify(['./src/App.tsx'])],
      covDir,
    );
    if (/safe to commit/.test(covDotSlash) && /exactly the 1 kept file/.test(covDotSlash))
      ok(
        "EXPECTED './src/App.tsx' normalizes to the git-reported 'src/App.tsx' (no false divergence)",
      );
    else bad('assert-diff dot-slash parity', covDotSlash);
    // The green exit writes the diff-verdict receipt (the gate-verdict pattern): the kept union
    // exactly as passed (checkpoint refolds both sides) plus the working-tree hash the green
    // vouched for, which is what lets checkpoint refuse a post-assert edit or a wrong union.
    const covReceipt = readJson(covDiffReceipt);
    if (
      covReceipt.base === 'HEAD' &&
      JSON.stringify(covReceipt.expected) === JSON.stringify(['./src/App.tsx']) &&
      /^[0-9a-f]{40}$/.test(String(covReceipt.tree))
    )
      ok('the green run wrote the diff-verdict receipt (base, expected as passed, tree hash)');
    else bad('assert-diff green receipt shape', JSON.stringify(covReceipt));

    // (1b) case variant: folded to a match ONLY on a case-insensitive FS (macOS/Windows), where
    // both spellings name one real file; on a case-sensitive FS they are distinct files and the
    // backstop must diverge (a kept 'src/Foo.ts' must not mask a stray 'src/foo.ts').
    const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';
    if (CASE_INSENSITIVE_FS) {
      const covCase = run(
        'assert-diff folds the case-variant spelling on a case-insensitive FS',
        'node',
        [covS('assert-diff.mjs'), 'HEAD', JSON.stringify(['src/app.tsx'])],
        covDir,
      );
      if (/safe to commit/.test(covCase) && /exactly the 1 kept file/.test(covCase))
        ok("EXPECTED 'src/app.tsx' folds to the git-reported 'src/App.tsx' (same real file)");
      else bad('assert-diff case fold', covCase);
    } else {
      const covCase = runFail(
        'assert-diff diverges on the case-variant spelling on a case-sensitive FS',
        'node',
        [covS('assert-diff.mjs'), 'HEAD', JSON.stringify(['src/app.tsx'])],
        covDir,
      );
      if (covCase.status === 1 && /does NOT match the kept file set/.test(covCase.out))
        ok(
          "EXPECTED 'src/app.tsx' is a DISTINCT file from 'src/App.tsx' here (exit 1, stray caught)",
        );
      else bad('assert-diff case divergence', `status=${covCase.status}\n${covCase.out}`);
    }

    // (1c) negative control: a genuinely different file diverges (exit 1) with the edited path
    // UNEXPECTED and the expected path MISSING, so the parity passes are real matches. The
    // receipt is removed first so the exit-1 runs below prove a red writes NO receipt (a red
    // proves nothing checkpoint may consume).
    rmSync(covDiffReceipt, { force: true });
    const covMismatch = runFail(
      'assert-diff diverges on a truly different EXPECTED file',
      'node',
      [covS('assert-diff.mjs'), 'HEAD', JSON.stringify(['./src/Other.tsx'])],
      covDir,
    );
    if (
      covMismatch.status === 1 &&
      /does NOT match the kept file set/.test(covMismatch.out) &&
      /src\/app\.tsx/i.test(covMismatch.out) &&
      /src\/other\.tsx/i.test(covMismatch.out)
    )
      ok("a truly different EXPECTED 'src/Other.tsx' still diverges (exit 1, both paths named)");
    else bad('assert-diff negative control', `status=${covMismatch.status}\n${covMismatch.out}`);
    expectEq(
      'a red assert-diff run writes NO diff-verdict receipt',
      existsSync(covDiffReceipt),
      false,
    );

    // (1d) MISSING blocks until acknowledged: restore the tree to HEAD so the kept file has NO
    // diff. That shape is EITHER the sanctioned "already on HEAD" accept (wave-state.mjs
    // verifying permits a zero-net-tree-change accept) or a WIPED kept edit (lost work), and the
    // backstop cannot tell the two apart, so an unacknowledged missing file must exit 1 (a
    // warning-only pass would leave the lost-work case with no machine gate at the last stop
    // before the commit). The sanctioned case stays unwedged through the explicit third-arg
    // acknowledgment: re-running with the file confirmed exits 0.
    writeFileSync(join(covDir, 'src', 'App.tsx'), 'export const helloMarker = () => null;\n');
    const covMissingOnly = spawnCapture(
      [covS('assert-diff.mjs'), 'HEAD', JSON.stringify(['src/App.tsx'])],
      covDir,
    );
    if (
      covMissingOnly.status === 1 &&
      /✗ MISSING/.test(covMissingOnly.stderr) &&
      /already on HEAD/.test(covMissingOnly.stderr) &&
      /re-run with those files acknowledged as the third arg/.test(covMissingOnly.stderr)
    )
      ok(
        'a kept file with no diff and no acknowledgment exits 1 (MISSING blocks; lost work cannot slip the backstop)',
      );
    else
      bad(
        'assert-diff missing-unacknowledged',
        `status=${covMissingOnly.status}\nstdout:${covMissingOnly.stdout}\nstderr:${covMissingOnly.stderr}`,
      );
    expectEq(
      'the MISSING block (exit 1) writes NO diff-verdict receipt either',
      existsSync(covDiffReceipt),
      false,
    );
    const covMissingConfirmed = spawnCapture(
      [
        covS('assert-diff.mjs'),
        'HEAD',
        JSON.stringify(['src/App.tsx']),
        JSON.stringify(['src/App.tsx']),
      ],
      covDir,
    );
    if (
      covMissingConfirmed.status === 0 &&
      /confirmed untouched/.test(covMissingConfirmed.stdout) &&
      /safe to commit/.test(covMissingConfirmed.stdout)
    )
      ok(
        'the same missing file confirmed via the third arg exits 0 (the already-on-HEAD accept is not a checkpoint wedge)',
      );
    else
      bad(
        'assert-diff missing-confirmed',
        `status=${covMissingConfirmed.status}\nstdout:${covMissingConfirmed.stdout}\nstderr:${covMissingConfirmed.stderr}`,
      );
    expectEq(
      'the confirmed-untouched green (exit 0, no diff at all) still writes the diff-verdict receipt',
      existsSync(covDiffReceipt),
      true,
    );
    // An acknowledgment outside the kept set is a manager mistake (nothing it could exempt) and
    // refuses loudly rather than being silently ignored.
    const covBogusConfirm = runFail(
      'a confirmed-untouched entry outside the kept set is refused',
      'node',
      [
        covS('assert-diff.mjs'),
        'HEAD',
        JSON.stringify(['src/App.tsx']),
        JSON.stringify(['src/Other.tsx']),
      ],
      covDir,
    );
    if (
      covBogusConfirm.status === 1 &&
      /confirmed-untouched entry is not in the kept file set: src\/other\.tsx/i.test(
        covBogusConfirm.out,
      )
    )
      ok('assert-diff refuses a confirmed-untouched entry that is not a kept file');
    else
      bad('assert-diff bogus confirm', `status=${covBogusConfirm.status}\n${covBogusConfirm.out}`);

    // (1e) BASE==HEAD gate: assert-diff is the PRE-commit gate and the wave commit is the last
    // step, so a BASE that no longer IS HEAD means a commit landed after the capture (the
    // commit-is-last contract broke, or assert-diff is being re-run post-commit where its
    // verdict proves nothing about the next commit). git never refuses either shape, so the
    // two-commit scaffold must exit 1 naming both shas, the `git log BASE..HEAD` forensic, the
    // no-blind-recapture rule, AND the reset-soft reopen: checkpoint's diff-verdict gate sends
    // every slipped wave here post-commit, so a refusal that only forbade moves would pair with
    // that gate into a circular wedge. The sha-spelled BASE==HEAD control stays exit 0.
    const covBase = git(covDir, ['rev-parse', 'HEAD']).trim();
    writeFileSync(join(covDir, 'src', 'App.tsx'), 'export const helloMarker = () => 1; // wave\n');
    git(covDir, ['add', '-A']);
    git(covDir, ['commit', '-q', '-m', 'wave commit']);
    rmSync(covDiffReceipt, { force: true });
    const covStaleBase = runFail(
      'assert-diff refuses when BASE is not HEAD (a commit landed after BASE was captured)',
      'node',
      [covS('assert-diff.mjs'), covBase, JSON.stringify([])],
      covDir,
    );
    if (
      covStaleBase.status === 1 &&
      /BASE [0-9a-f]{40} is not HEAD [0-9a-f]{40}/.test(covStaleBase.out) &&
      new RegExp(`git log ${covBase}\\.\\.HEAD`).test(covStaleBase.out) &&
      /do not blind-recapture BASE/.test(covStaleBase.out) &&
      /do not run assert-diff after the wave commit/.test(covStaleBase.out) &&
      new RegExp(`git reset --soft ${covBase}`).test(covStaleBase.out)
    )
      ok(
        'the BASE!=HEAD refusal names both shas, the git-log forensic, both do-nots, and the reset-soft reopen',
      );
    else bad('assert-diff BASE!=HEAD', `status=${covStaleBase.status}\n${covStaleBase.out}`);
    expectEq(
      'the BASE!=HEAD refusal writes NO diff-verdict receipt',
      existsSync(covDiffReceipt),
      false,
    );
    // Control: a sha-spelled BASE that IS HEAD stays green (clean tree, empty kept union), so
    // the refusal above keys on the commit landing, not on passing a raw sha.
    const covHeadGreen = run(
      'assert-diff stays green when the sha-spelled BASE IS HEAD',
      'node',
      [covS('assert-diff.mjs'), git(covDir, ['rev-parse', 'HEAD']).trim(), JSON.stringify([])],
      covDir,
    );
    expectMatch('the BASE==HEAD control reports safe to commit', covHeadGreen, /safe to commit/);
    // The printed recovery must actually unwedge (loud, not circular): reset --soft reopens the
    // wave commit with every committed byte still in the index and worktree, the re-run is a
    // real pre-commit green over the kept union (the staged kept edit folds in, no false
    // STAGED), and the re-commit restores the committed shape for (1f).
    rmSync(covDiffReceipt, { force: true });
    git(covDir, ['reset', '--soft', covBase]);
    const covReopened = run(
      'the refusal-printed reset-soft reopen re-greens the gate pre-commit',
      'node',
      [covS('assert-diff.mjs'), covBase, JSON.stringify(['src/App.tsx'])],
      covDir,
    );
    expectMatch('the reopened run reports safe to commit', covReopened, /safe to commit/);
    expectEq(
      'the reopened green re-wrote the diff-verdict receipt',
      existsSync(covDiffReceipt),
      true,
    );
    git(covDir, ['commit', '-q', '-m', 'wave commit (reopened)']);

    // (1f) INDEX channel: `git commit` records the INDEX, not the worktree, so junk staged while
    // the worktree matches BASE (`git status` 'MM': a stray worker `git add`, then the standard
    // worktree-only `git restore --source=$BASE` remediation) is invisible to the worktree diff
    // AND the untracked listing yet is exactly what the wave commit would ship. The backstop must
    // read the index vs BASE too: exit 1 under the STAGED header (and ONLY that header, proving
    // the worktree listings truly cannot see the path), naming the --staged --worktree restore
    // that clears both sides, and writing NO receipt. Running that exact remediation restores the
    // green, and the sanctioned pre-staged shape (a kept file `git add`ed before assert-diff)
    // folds into the kept union with no false positive.
    const covWave = 'export const helloMarker = () => 1; // wave\n';
    writeFileSync(join(covDir, 'src', 'App.tsx'), 'export const helloMarker = () => 9; // junk\n');
    git(covDir, ['add', '--', 'src/App.tsx']);
    writeFileSync(join(covDir, 'src', 'App.tsx'), covWave);
    rmSync(covDiffReceipt, { force: true });
    const covStagedOnly = runFail(
      'assert-diff refuses staged-only junk the worktree diff cannot see',
      'node',
      [covS('assert-diff.mjs'), 'HEAD', JSON.stringify([])],
      covDir,
    );
    if (
      covStagedOnly.status === 1 &&
      /STAGED/.test(covStagedOnly.out) &&
      !/UNEXPECTED/.test(covStagedOnly.out) &&
      /src\/App\.tsx/.test(covStagedOnly.out) &&
      /--staged --worktree/.test(covStagedOnly.out)
    )
      ok(
        'staged-only junk (worktree at BASE) exits 1 under STAGED alone, naming the index-clearing restore',
      );
    else
      bad('assert-diff staged-only junk', `status=${covStagedOnly.status}\n${covStagedOnly.out}`);
    expectEq(
      'the STAGED refusal writes NO diff-verdict receipt',
      existsSync(covDiffReceipt),
      false,
    );
    git(covDir, ['restore', '--source=HEAD', '--staged', '--worktree', '--', 'src/App.tsx']);
    const covStagedClear = run(
      'the named remediation (--staged --worktree restore) restores the green',
      'node',
      [covS('assert-diff.mjs'), 'HEAD', JSON.stringify([])],
      covDir,
    );
    expectMatch('the cleared index reads safe to commit again', covStagedClear, /safe to commit/);
    writeFileSync(join(covDir, 'src', 'App.tsx'), 'export const helloMarker = () => 10; // kept\n');
    git(covDir, ['add', '--', 'src/App.tsx']);
    const covPreStaged = run(
      'a kept file pre-staged for the commit stays green (folds into the kept union)',
      'node',
      [covS('assert-diff.mjs'), 'HEAD', JSON.stringify(['src/App.tsx'])],
      covDir,
    );
    expectMatch('the pre-staged kept file reads safe to commit', covPreStaged, /safe to commit/);
  });

  // ================================ BLOCK: manager-lock ================================
  await block('manager-lock', async () => {
    // The single-manager advisory lock wave-state takes around each board span. Pure fs logic,
    // driven in-process against a throwaway stateDir: exclusive create-first acquire, live-holder
    // rejection, stale reclaim, idempotent release.
    const ml = await import(pathToFileURL(join(ENGINE, 'scripts', 'manager-lock.mjs')).href);
    const lockDir = join(localRoot, 'cov-manager-lock');
    mkdirSync(lockDir, { recursive: true });

    // (1) acquire: creates the PID file, returns its path, and the file names THIS process.
    const acquired = ml.acquireManagerLock(lockDir);
    if (acquired === ml.lockPath(lockDir) && existsSync(acquired))
      ok('acquireManagerLock creates the .manager.lock PID file and returns its path');
    else bad('manager-lock first acquire', String(acquired));
    expectEq(
      'the lock file holds the acquiring pid',
      readFileSync(acquired, 'utf8').trim(),
      String(process.pid),
    );

    // (2) live-holder rejection: a second acquire while a LIVE pid holds the lock throws the
    // documented conflict.
    expectThrows(
      'a second acquire while a LIVE pid holds the lock throws the documented conflict',
      () => ml.acquireManagerLock(lockDir),
      /another manager session appears to be active/,
    );

    // (2b) recycled-PID diagnostic: a lock file OLDER than its live holder's process start cannot
    // have been written by that process (a writer starts before it writes), so the conflict
    // message adds the recycled-PID hint. Fabricate the shape by backdating the live lock's mtime
    // to well before this test process started; the verdict (held) must not change: the hint
    // only refines the message, never reclaims a live-pid lock.
    const past = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(acquired, past, past);
    const recycledConflict = capture(() => ml.acquireManagerLock(lockDir));
    expectEq('a live-pid lock older than its holder still refuses', recycledConflict.threw, true);
    expectMatch(
      'the conflict on a lock predating its live holder names the likely PID recycle',
      recycledConflict.msg,
      /PID was likely recycled/,
    );

    // (3) release + re-acquire.
    ml.releaseManagerLock(acquired);
    expectEq('releaseManagerLock removes the lock file', existsSync(acquired), false);
    expectEq(
      'acquire succeeds again after release',
      capture(() => ml.releaseManagerLock(ml.acquireManagerLock(lockDir))).threw,
      false,
    );

    // (4) stale reclaim is create-first: the winner recreates the lock under its OWN pid. A lock
    // naming a dead pid and a lock with malformed contents are both reclaimed, never a wedge.
    writeFileSync(ml.lockPath(lockDir), String(2 ** 31 - 1));
    const reclaimAttempt = capture(() => {
      const reclaimed = ml.acquireManagerLock(lockDir);
      const holder = readFileSync(reclaimed, 'utf8').trim();
      ml.releaseManagerLock(reclaimed);
      if (holder !== String(process.pid)) throw new Error(`lock held pid ${holder} after reclaim`);
    });
    if (!reclaimAttempt.threw)
      ok('a DEAD-pid lock is reclaimed and the fresh create names the winning pid');
    else bad('dead-pid reclaim', reclaimAttempt.msg);
    // A FRESH malformed lock is presumed to be a concurrent acquisition mid-fill (the
    // no-hardlink copy fallback legitimately creates-then-fills, and reclaiming inside that
    // window would seat two managers), so it conflicts; once OLDER than the grace it is genuine
    // corruption/residue and is reclaimed. utimesSync backdates past the grace deterministically.
    writeFileSync(ml.lockPath(lockDir), 'not-a-pid');
    expectEq(
      'a FRESH malformed lock is treated as a concurrent acquisition (conflict, not reclaim)',
      capture(() => ml.acquireManagerLock(lockDir)).threw,
      true,
    );
    utimesSync(ml.lockPath(lockDir), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expectEq(
      'a MALFORMED (non-numeric) lock older than the grace is reclaimed as stale',
      capture(() => ml.releaseManagerLock(ml.acquireManagerLock(lockDir))).threw,
      false,
    );

    // (5) idempotent release: safe from a finally block even after a failed acquire.
    expectEq(
      'releaseManagerLock is idempotent (no throw when the lock is already gone)',
      capture(() => {
        ml.releaseManagerLock(ml.lockPath(lockDir));
        ml.releaseManagerLock(ml.lockPath(lockDir));
      }).threw,
      false,
    );

    // (6) ownership-checked release: a lock this process did NOT write is left in place. If an
    // operator removed a live lock by hand and a successor manager re-locked the same path, the
    // predecessor's release must not delete the successor's live lock (that would re-open the
    // door to a third concurrent manager); it leaves the file with a stderr note instead.
    writeFileSync(ml.lockPath(lockDir), String(process.ppid));
    ml.releaseManagerLock(ml.lockPath(lockDir));
    expectEq(
      'releaseManagerLock leaves a lock naming another pid in place',
      readFileSync(ml.lockPath(lockDir), 'utf8').trim(),
      String(process.ppid),
    );
    rmSync(ml.lockPath(lockDir), { force: true });

    // (6b) the ownership compare TRIMS: a lock naming THIS pid through stray whitespace (a
    // hand-restored file) must still read as ours and be removed; a dropped trim would take the
    // foreign-leave branch above and strand the holder's own lock.
    writeFileSync(ml.lockPath(lockDir), ` ${process.pid}\n`);
    ml.releaseManagerLock(ml.lockPath(lockDir));
    expectEq(
      'releaseManagerLock recognizes its own pid through surrounding whitespace',
      existsSync(ml.lockPath(lockDir)),
      false,
    );
  });
} finally {
  rmSync(localRoot, { recursive: true, force: true });
  finish();
}
