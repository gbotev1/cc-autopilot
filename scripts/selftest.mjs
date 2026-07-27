#!/usr/bin/env node
// @ts-check
// selftest.mjs: prove the whole adoption path works, end to end, in a throwaway repo.
//
// The standalone cc-autopilot repo is the source you copy into `<your-repo>/cc-autopilot/`.
// Its own scripts therefore can't be doctored in place (the example config describes the
// consumer layout, where the engine is nested under `cc-autopilot/`). So this test builds
// realistic consumers in a temp dir via the shared harness (selftest-harness.mjs), copies the
// engine in as `cc-autopilot/`, drops the example config + a starter board, and runs the real
// tools against it. Set SELFTEST_BLOCK=<name>[,<name>] to run a subset of the blocks below.
//
// Run:  node scripts/selftest.mjs   (or `npm test`)
// Exit 0 = the engine runs clean against a fresh consumer.

import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ENGINE,
  root,
  ok,
  bad,
  run,
  runFail,
  expectEq,
  expectMatch,
  expectThrows,
  block,
  scaffold,
  STD_PATHS,
  statePath,
  CODE_CONFIG,
  CODE_PKG,
  finish,
  fixtureClaim,
  git,
  gitInitCommit,
  gitTrack,
  importEngine,
  listenLoopback,
  readJson,
  exampleConfig,
  starterBoard,
  writeBoard,
  writeJson,
} from './selftest-harness.mjs';
import { errorMessage } from './errors.mjs';
import { DIFF_VERDICT_FILE, GATE_VERDICT_FILE, WIRED_PASS_DIR, wiredPassFileName } from './config-core.mjs';
// The engine copy of the tag projections (selftest lives in the engine's scripts/, so './tags.mjs'
// is the published source). Imported here so the keyword-surface assertions pin every surface to it.
import { TAGS, topics, claudeKeywords } from './tags.mjs';
import { validateFixResults, FIX_RESULT_SCHEMA } from './fix-results.mjs';
import { CONFIG_FIELDS } from './config-validation.mjs';
import {
  acceptComponent,
  beginVerification,
  claimComponent,
  clearKeptFiles,
  requeueComponent,
} from './wave-state-core.mjs';
import { triageCards, CARD_KINDS } from './triage-core.mjs';
import { assertComponentScope, captureComponentScope } from './component-scope.mjs';
import {
  DEFAULT_GATES,
  DEFAULT_GATE_TIMEOUT_MINUTES,
  DEFAULT_SPINE,
  DEFAULT_SPOT_AUDIT_EVERY_N_WAVES,
  DEFAULT_STALE_LOCK_MINUTES,
  EASY_FIX_MODEL,
  HARD_FIX_FILE_FLOOR,
  HARD_FIX_MODEL,
  JUDGE_MODEL,
  commandRunsCorrectnessGate,
  gateCmd,
} from './config-core.mjs';
import { readRoster, applicableSeats } from './roster.mjs';

console.log(`selftest in ${root}`);

// readJson + exampleConfig now come from the harness (the single owner), imported above.

// A board-card FIXTURE: card-like, but a free-form `status` (the tests seat a test-only 'ready'),
// so it is not the strict `Card` union. Downstream readers (components()/grouping) only touch
// id + files; the loose record models that honestly without claiming the strict board type.
/** @typedef {{ id?: string, files: string[], [k: string]: unknown }} CardFixture */
/** @param {string} id @param {string[]} files @param {Record<string, unknown>} [extra] @returns {CardFixture & { id: string }} */
const card = (id, files, extra = {}) => ({ id, severity: 'med', kind: 'chore', surface: '/', title: id, detail: 'd', files, verify: 'visual', status: 'ready', ...extra });

try {
  // ── the two shared consumers every block leans on ─────────────────────────────────────
  // A VISUAL consumer running the as-shipped example config (the adoption path's subject) and a
  // CODE-mode CLI consumer. Spawned engine scripts resolve these consumers from their invocation
  // cwd (a scaffold is not a git repo, so its engine copy floats); a git-initted scaffold
  // resolves via config.mjs's engine-anchored rule instead. Either way sibling consumers resolve
  // wholly independent configs and modes.
  const visualC = scaffold('my-app', {
    config: exampleConfig(),
    src: { 'src/App.tsx': 'export const helloMarker = () => null;\n' },
  });
  const consumer = visualC.dir;
  const S = visualC.S;
  const codeC = scaffold('my-cli', {
    config: CODE_CONFIG,
    pkg: CODE_PKG,
    src: { 'src/cli.ts': 'export const run = () => 0;\nconst _use = run();\n' },
  });

  // ── pure state machine + validators (engine imports, no subprocess) ────────────────────
  await block('pure', () => {
    const expectedResults = [{ id: 'RESULT-1' }, { id: 'RESULT-2' }];
    const validResults = expectedResults.map(({ id }) => ({
      cardId: id,
      status: 'fixed',
      summary: 'done',
      filesTouched: [`src/${id}.ts`],
      symbols: [`symbol${id.replace('-', '')}`],
    }));
    if (validateFixResults(expectedResults, validResults) === validResults)
      ok('fix-result validation accepts one complete result per component card');
    else bad('fix-result validation did not preserve a valid result array');
    expectThrows(
      'fix-result validation rejects omitted component cards',
      () => validateFixResults(expectedResults, [validResults[0]]),
      /omitted results for: RESULT-2/,
    );

    // Deliberately PARTIAL, to prove the wave-state transitions tolerate a lean board: derive the
    // full shape from starterBoard, then strip the optional metadata (sprint/branch/updatedAt/log)
    // and the cursor's note. The omission is the point of this fixture, so it is built by deletion
    // from the canonical shape rather than re-typed, and stays in lockstep with it otherwise.
    /** @type {Board} */
    const lifecycleBoard = {
      ...starterBoard('life', 'life'),
      cursor: { wave: 0, phase: 'idle' },
      cards: [
        { id: 'LIFE-1', status: 'todo', title: 'first', detail: 'detail', files: ['src/shared.ts'], blockedBy: [] },
        { id: 'LIFE-2', status: 'todo', title: 'second', detail: 'detail', files: ['src/shared.ts'], blockedBy: [] },
      ],
    };
    // Strip the optional metadata this leniency fixture intentionally lacks (all optional on Board).
    delete lifecycleBoard.sprint;
    delete lifecycleBoard.branch;
    delete lifecycleBoard.updatedAt;
    delete lifecycleBoard.log;
    const claimed = claimComponent(lifecycleBoard, ['LIFE-1', 'LIFE-2'], 4, '2026-06-29T12:00:00.000Z');
    // filesTouched deliberately reports an ALIAS spelling of the declared scope so the kept-files
    // union below proves both sides dedupe through one case-folded contention key while the
    // first-seen (declared) spelling is what persists.
    const verifying = beginVerification(
      claimed,
      ['LIFE-1', 'LIFE-2'].map((cardId) => ({
        cardId,
        status: 'fixed',
        summary: 'fixed',
        filesTouched: ['./src/Shared.ts'],
        symbols: [`wired${cardId.replace('-', '')}`],
      })),
    );
    const accepted = acceptComponent(verifying, ['LIFE-1', 'LIFE-2']);
    if (
      lifecycleBoard.cards.every((c) => c.status === 'todo') &&
      claimed.cards.every((c) => c.status === 'claimed') &&
      verifying.cards.every((c) => c.status === 'verifying') &&
      accepted.cards.every((c) => c.status === 'done') &&
      accepted.locks?.length === 0 &&
      accepted.cursor?.phase === 'idle'
    )
      ok('wave-state transitions enforce claim, verify, and accept without mutating prior states');
    else bad('wave-state lifecycle produced an invalid status, lock, or cursor transition');
    expectEq(
      'accept freezes the accepted files (declared scope + reported filesTouched, normalized) as cursor.keptFiles',
      accepted.cursor?.keptFiles,
      ['src/shared.ts'],
    );

    // Kept-files wave invariant: until checkpoint, a NEW claim over a kept file (in any spelling)
    // is refused, naming the file and the done card that owns it.
    /** @type {Board} */
    const keptBoard = {
      ...accepted,
      cards: [
        ...accepted.cards.map((c) => ({ ...c })),
        { id: 'LIFE-3', status: 'todo', title: 'third', detail: 'detail', files: ['./SRC/Shared.ts'], blockedBy: [] },
      ],
    };
    expectThrows(
      'claim refuses a scope kept by a done card (names the file + owner + checkpoint remedy)',
      () => claimComponent(keptBoard, ['LIFE-3'], 4, '2026-06-29T12:05:00.000Z'),
      /LIFE-3 scope \.\/SRC\/Shared\.ts is kept by done card LIFE-1[\s\S]*checkpoint/,
    );
    const unfrozen = clearKeptFiles(keptBoard);
    if (
      claimComponent(unfrozen, ['LIFE-3'], 5, '2026-06-29T12:10:00.000Z').cards.find((c) => c.id === 'LIFE-3')?.status ===
      'claimed'
    )
      ok('clearKeptFiles (the checkpoint transition) lifts the freeze so the file is claimable again');
    else bad('clearKeptFiles did not lift the kept-files freeze');

    // Case identity in the persisted union: keptFiles entries carry the DECLARED spelling
    // (case-PRESERVED), never the case-folded contention key. Once archive-done stubs the done
    // cards, the union is the manager's only on-board copy of the kept files, and assert-diff's
    // kept comparison is case-sensitive on Linux, so a folded 'src/app.tsx' would misread a real
    // 'src/App.tsx' edit as residue plus a missing kept file. Dedup still runs through the folded
    // key (the reported case-twin adds no second entry), and the claim freeze still refuses
    // case-INSENSITIVELY against the preserved spelling.
    /** @type {Board} */
    const casedBoard = {
      ...starterBoard('case', 'case'),
      cards: [{ id: 'CASE-1', status: 'todo', title: 'cased', detail: 'detail', files: ['src/App.tsx'], blockedBy: [] }],
    };
    const casedAccepted = acceptComponent(
      beginVerification(
        claimComponent(casedBoard, ['CASE-1'], 1, '2026-06-29T12:00:00.000Z'),
        [{ cardId: 'CASE-1', status: 'fixed', summary: 'fixed', filesTouched: ['./src/APP.tsx'], symbols: ['wiredCASE1'] }],
      ),
      ['CASE-1'],
    );
    expectEq(
      "accept persists the DECLARED case-preserved spelling ('src/App.tsx', not the folded key), the reported case-twin deduped through the folded key",
      casedAccepted.cursor?.keptFiles,
      ['src/App.tsx'],
    );
    /** @type {Board} */
    const casedKeptBoard = {
      ...casedAccepted,
      cards: [
        ...casedAccepted.cards.map((c) => ({ ...c })),
        { id: 'CASE-2', status: 'todo', title: 'twin', detail: 'detail', files: ['src/app.tsx'], blockedBy: [] },
      ],
    };
    expectThrows(
      'the claim freeze still refuses a case-twin scope against the case-preserved kept entry',
      () => claimComponent(casedKeptBoard, ['CASE-2'], 1, '2026-06-29T12:05:00.000Z'),
      /CASE-2 scope src\/app\.tsx is kept by done card CASE-1[\s\S]*checkpoint/,
    );

    const requeued = requeueComponent(verifying, ['LIFE-1', 'LIFE-2'], 'gate failed');
    if (
      requeued.cards.every((c) => c.status === 'todo' && c.detail?.includes('VERIFY FAIL: gate failed')) &&
      requeued.locks?.length === 0
    )
      ok('wave-state requeues a failed component as one unit with its critique');
    else bad('wave-state did not requeue the failed component atomically');
    const sliced = claimComponent(lifecycleBoard, ['LIFE-1'], 5, '2026-06-29T12:00:00.000Z');
    if (sliced.cards.find((c) => c.id === 'LIFE-1')?.status === 'claimed')
      ok('wave-state permits a deliberate reviewable slice of a larger board component');
    else bad('wave-state did not claim a deliberate component slice');

    const fallbackDedup = triageCards({
      existingCards: [{ id: 'ROOT-1', title: 'Improve command output', surface: 'cli', files: ['src/cli.ts'] }],
      findings: [{ title: 'Improve command output', files: ['src/cli.ts'], detail: 'duplicate without surface' }],
      proposals: [],
      inputLabel: 'test input',
      mode: 'visual',
      defaultSurface: 'cli',
      defaultVerify: 'test',
      prefixFor: () => 'ROOT',
    });
    if (fallbackDedup.added.length === 0 && fallbackDedup.skipped[0]?.dupOf === 'ROOT-1')
      ok('triage applies the default surface before duplicate detection');
    else bad('triage filed a duplicate whose missing surface should have defaulted');

    // An EXPLICIT empty (or whitespace-only) surface must dedup EXACTLY like an omitted one: the
    // intake door folds both to undefined so `?? defaultSurface` fires. Before that fold an empty
    // surface routed to the empty Set, skipping dedup and re-filing an identical queued card.
    const emptySurfaceDedup = triageCards({
      existingCards: [{ id: 'ROOT-1', title: 'Improve command output', surface: 'cli', files: ['src/cli.ts'] }],
      findings: [{ title: 'Improve command output', surface: '   ', files: ['src/cli.ts'], detail: 'duplicate with a whitespace-only surface' }],
      proposals: [],
      inputLabel: 'test input',
      mode: 'visual',
      defaultSurface: 'cli',
      defaultVerify: 'test',
      prefixFor: () => 'ROOT',
    });
    if (emptySurfaceDedup.added.length === 0 && emptySurfaceDedup.skipped[0]?.dupOf === 'ROOT-1')
      ok('triage folds an empty/whitespace surface to the default before dedup (empty === omitted)');
    else bad('triage filed a duplicate whose empty-string surface should have defaulted like an omitted one');

    // The same intake fold covers verify: an EMPTY verify string (or empty array) must fall back to
    // defaultVerify, never reach the card as a blank strategy that would defeat the router.
    const emptyVerify = triageCards({
      existingCards: [],
      findings: [{ title: 'A genuinely fresh finding here', surface: 'cli', files: ['src/fresh.ts'], verify: '' }],
      proposals: [{ title: 'Another genuinely fresh proposal', surface: 'cli', files: ['src/fresh2.ts'], verify: [] }],
      inputLabel: 'test input',
      mode: 'visual',
      defaultSurface: 'cli',
      defaultVerify: 'test',
      prefixFor: () => 'ROOT',
    });
    if (emptyVerify.added.length === 2 && emptyVerify.added.every((c) => c.verify === 'test'))
      ok('triage folds an empty verify string/array to defaultVerify (no blank strategy reaches the card)');
    else bad(`triage let an empty verify through instead of defaulting: ${JSON.stringify(emptyVerify.added.map((c) => c.verify))}`);

    // Mode-scoped verify legality (legalVerifyTagsForMode, config-core.mjs): a browser-only tag
    // ('visual'/'test+visual') is unroutable in code mode, so the intake clamp must DROP it and let
    // the per-mode defaultVerify backstop fire, instead of persisting a tag the code-mode router
    // cannot honor. Visual mode keeps the same tag. Pins the single-owner rule shared with gen-panel.
    const codeModeVisualVerify = triageCards({
      existingCards: [],
      findings: [
        { title: 'A code-mode finding with a visual tag', surface: 'cli', files: ['src/cm.ts'], verify: 'visual' },
        { title: 'A code-mode finding with a test+visual tag', surface: 'cli', files: ['src/cm2.ts'], verify: 'test+visual' },
      ],
      proposals: [],
      inputLabel: 'test input',
      mode: 'code',
      defaultSurface: 'cli',
      defaultVerify: 'test',
      prefixFor: () => 'CM',
    });
    if (codeModeVisualVerify.added.length === 2 && codeModeVisualVerify.added.every((c) => c.verify === 'test'))
      ok('triage drops a browser-only verify tag in code mode and applies the per-mode default');
    else bad(`triage let a visual verify tag persist in code mode: ${JSON.stringify(codeModeVisualVerify.added.map((c) => c.verify))}`);

    // defaultVerify is DELIBERATELY 'test' (not 'visual'): if the mode-clamp wrongly dropped the
    // legal 'visual' tag it would fold to undefined and fall back to defaultVerify, so a matching
    // default would make this assertion pass whether the tag was kept OR dropped. With the default
    // distinct from the tag under test, a wrongful drop yields 'test' != 'visual' and fails loud.
    const visualModeVisualVerify = triageCards({
      existingCards: [],
      findings: [{ title: 'A visual-mode finding with a visual tag', surface: '/', files: ['src/vm.ts'], verify: 'visual' }],
      proposals: [],
      inputLabel: 'test input',
      mode: 'visual',
      defaultSurface: '/',
      defaultVerify: 'test',
      prefixFor: () => 'VM',
    });
    if (visualModeVisualVerify.added.length === 1 && visualModeVisualVerify.added[0]?.verify === 'visual')
      ok('triage keeps a visual verify tag in visual mode (mode-scoped legality, not a blanket ban)');
    else bad(`triage wrongly dropped a legal visual verify tag in visual mode: ${JSON.stringify(visualModeVisualVerify.added.map((c) => c.verify))}`);

    // The absolute-scope intake rewrite (found live: judges observing a running tree emit absolute
    // paths, which the verbatim persistence surfaced waves later, at claim time). Inside the repo
    // root: rewritten to the repo-relative contention key, in both slash and backslash spellings.
    // Outside it: kept verbatim for the scope review (the advisory warning path), never guessed at.
    const absoluteScopes = triageCards({
      existingCards: [],
      findings: [
        { title: 'Rewrite an absolute scope sitting under the repository root', surface: 'cli', files: ['/repo/src/styles.css'] },
        { title: 'Keep a foreign absolute scope verbatim for review', surface: 'cli', files: ['/elsewhere/src/other.css'] },
        { title: 'Fold a backslashed Windows spelling before the prefix match', surface: 'cli', files: ['\\repo\\src\\win.css'] },
      ],
      proposals: [],
      inputLabel: 'test input',
      mode: 'code',
      defaultSurface: 'cli',
      defaultVerify: 'test',
      prefixFor: () => 'ABS',
      repoRoot: '/repo',
    });
    const absoluteFiles = absoluteScopes.added.map((c) => /** @type {string[]} */ (c.files)[0]);
    if (absoluteFiles[0] === 'src/styles.css' && absoluteFiles[2] === 'src/win.css')
      ok('triage rewrites an absolute file scope inside the repo root to its repo-relative contention key (slash and backslash spellings)');
    else bad(`triage did not rewrite absolute-inside-repo scopes: ${JSON.stringify(absoluteFiles)}`);
    if (absoluteFiles[1] === '/elsewhere/src/other.css')
      ok('triage keeps a foreign absolute scope verbatim (warned, left for the scope review)');
    else bad(`triage mangled a scope it cannot safely rewrite: ${JSON.stringify(absoluteFiles[1])}`);
    const noRootScopes = triageCards({
      existingCards: [],
      findings: [{ title: 'Persist an absolute scope untouched when no repo root is threaded', surface: 'cli', files: ['/repo/src/styles.css'] }],
      proposals: [],
      inputLabel: 'test input',
      mode: 'code',
      defaultSurface: 'cli',
      defaultVerify: 'test',
      prefixFor: () => 'ABS',
    });
    if (/** @type {string[]} */ (noRootScopes.added[0]?.files ?? [])[0] === '/repo/src/styles.css')
      ok('triage leaves absolute scopes untouched when no repoRoot is provided (pure-core callers opt in)');
    else bad(`triage rewrote a scope without a repoRoot to anchor the rewrite: ${JSON.stringify(noRootScopes.added[0]?.files)}`);

    // First-match dedup: when two queued cards both qualify, the FIRST in pool order wins (the
    // linear scan's dupOf), and a freshly minted card joins the pool so a later identical candidate
    // in the same convening dedups against it. Both pin the exact-matching semantics of the scan.
    const firstMatch = triageCards({
      existingCards: [
        { id: 'FIRST-1', title: 'Fix the parser edge case', surface: 'cli', files: ['src/parser.ts'] },
        { id: 'SECOND-1', title: 'Fix the parser edge case', surface: 'cli', files: ['src/parser.ts'] },
      ],
      findings: [
        { title: 'Fix the parser edge case', surface: 'cli', files: ['src/parser.ts'] },
        { title: 'Fix the parser edge case', surface: 'cli', files: ['src/parser.ts'] },
      ],
      proposals: [],
      inputLabel: 'test input',
      mode: 'visual',
      defaultSurface: 'cli',
      defaultVerify: 'test',
      prefixFor: () => 'DUP',
    });
    if (firstMatch.added.length === 0 && firstMatch.skipped.every((s) => s.dupOf === 'FIRST-1'))
      ok('triage dedup takes the first pool-order match and re-dedups later candidates against it');
    else bad(`triage dedup did not resolve to the first pool-order match: ${JSON.stringify(firstMatch.skipped)}`);

    // CARD_KINDS is the single runtime owner of the kind enum (triage-core.mjs). Pin the two docs
    // that restate it as prose to that array so a kind added or renamed at the source fails HERE
    // until both docs are updated, the same text-extraction lock the README/schema counts use.
    const kindUnion = CARD_KINDS.map((k) => `'${k}'`).join(' | ');
    const typesDts = readFileSync(join(ENGINE, 'scripts', 'types.d.ts'), 'utf8');
    if (typesDts.includes(`type CardKind = ${kindUnion};`))
      ok('types.d.ts CardKind union matches CARD_KINDS (single kind-enum owner)');
    else bad(`types.d.ts CardKind union has drifted from CARD_KINDS (expected \`type CardKind = ${kindUnion};\`)`);
    const boardSchemaMd = readFileSync(join(ENGINE, 'board.schema.md'), 'utf8');
    const kindSchemaEnum = CARD_KINDS.map((k) => `\`${k}\``).join(' | ');
    if (boardSchemaMd.includes(`- \`kind\`: ${kindSchemaEnum}.`))
      ok('board.schema.md kind enum matches CARD_KINDS (single kind-enum owner)');
    else bad(`board.schema.md kind enum has drifted from CARD_KINDS (expected \`- \\\`kind\\\`: ${kindSchemaEnum}.\`)`);

    // The documented numeric defaults and default gate commands are derived from their
    // config-core.mjs owners (never re-typed as literals here), the same text-extraction lock the
    // kind/result enums and judge counts use: tune a default at the owner and this fails until the
    // schema prose is updated too, so the docs cannot lie about live behavior.
    const configSchemaMd = readFileSync(join(ENGINE, 'config.schema.md'), 'utf8');
    const schemaDefaultClaims = [
      [`\`staleLockMinutes\` (number, optional, default ${DEFAULT_STALE_LOCK_MINUTES})`, 'staleLockMinutes default'],
      [`\`spotAuditEveryNWaves\` (number, optional, default ${DEFAULT_SPOT_AUDIT_EVERY_N_WAVES};`, 'spotAuditEveryNWaves default'],
      [`\`gateTimeoutMinutes\` (number, optional, default ${DEFAULT_GATE_TIMEOUT_MINUTES})`, 'gateTimeoutMinutes default'],
      [`\`${DEFAULT_GATES.build}\`, \`${DEFAULT_GATES.lint}\`, \`${DEFAULT_GATES.test}\``, 'default gate commands'],
    ];
    const schemaDefaultBad = schemaDefaultClaims.filter(([phrase]) => !configSchemaMd.includes(phrase ?? ''));
    if (schemaDefaultBad.length === 0)
      ok('config.schema.md documented defaults match their config-core.mjs owners (numeric defaults + default gate commands)');
    else
      bad(
        'config.schema.md documented defaults have drifted from config-core.mjs',
        `stale phrases: ${schemaDefaultBad.map(([, label]) => label).join(', ')}`,
      );

    // Every field the validator knows (CONFIG_FIELDS, the one validation table) must be a field
    // config.schema.md documents, so a validator field cannot be added or renamed without the doc
    // following. The forward direction only (validated => documented): the reverse would demand a
    // hand-maintained allowlist for the paths.* subkeys the generic {path:'paths'} row covers.
    // Match on the backtick-quoted leaf name (the schema's own convention for a field), the same
    // text-extraction lock the defaults above use.
    const configFieldLeaves = [...new Set(CONFIG_FIELDS.map((f) => f.path.split('.').pop()))];
    const undocumentedFields = configFieldLeaves.filter((leaf) => !configSchemaMd.includes(`\`${leaf}\``));
    if (undocumentedFields.length === 0)
      ok('every CONFIG_FIELDS validator field is documented (backtick-named) in config.schema.md');
    else
      bad(
        'config.schema.md is missing a field the validator enforces',
        `undocumented CONFIG_FIELDS leaves: ${undocumentedFields.join(', ')}`,
      );

    // LOG_KEEP_WAVES has no config knob, so the archive-done.mjs constant and the board.schema.md
    // sentence are the only two statements of the log-compaction horizon. Extract the constant
    // from the SOURCE text (importing archive-done.mjs would execute the script) and pin the
    // schema sentence to it.
    const archiveDoneSrc = readFileSync(join(ENGINE, 'scripts', 'archive-done.mjs'), 'utf8');
    const logKeepWaves = /const LOG_KEEP_WAVES = (\d+);/.exec(archiveDoneSrc)?.[1];
    if (!logKeepWaves) bad('archive-done.mjs no longer declares `const LOG_KEEP_WAVES = <n>;` (the pin below needs it)');
    else if (boardSchemaMd.includes(`more than ${logKeepWaves} waves behind the cursor`))
      ok(`board.schema.md log-compaction horizon matches archive-done.mjs LOG_KEEP_WAVES (${logKeepWaves})`);
    else bad(`board.schema.md log-compaction horizon has drifted from archive-done.mjs LOG_KEEP_WAVES (${logKeepWaves})`);

    // The hard-fix routing floor: config-core.mjs HARD_FIX_FILE_FLOOR is the single owner (baked
    // into the workflow via IS_HARD_FIX_FN), and orchestrator.md restates it as prose. Pin the
    // sentence so tuning the floor cannot leave the operator manual describing the old boundary.
    const orchestratorMd = readFileSync(join(ENGINE, 'orchestrator.md'), 'utf8');
    if (orchestratorMd.includes(`spans more than ${HARD_FIX_FILE_FLOOR} files`))
      ok(`orchestrator.md hard-fix file floor matches config-core.mjs HARD_FIX_FILE_FLOOR (${HARD_FIX_FILE_FLOOR})`);
    else bad(`orchestrator.md hard-fix prose has drifted from HARD_FIX_FILE_FLOOR (${HARD_FIX_FILE_FLOOR}): expected "spans more than ${HARD_FIX_FILE_FLOOR} files"`);

    // The model-tier policy: config-core.mjs owns the tier names (JUDGE_MODEL baked into both
    // panel dispatches, HARD_FIX_MODEL/EASY_FIX_MODEL into the fix dispatch), and orchestrator.md
    // restates the policy as prose. The verify-seat and synthesizer dispatches are hand-authored
    // per that manual (no generated workflow enforces them), so the prose snippet the operator
    // copies is pinned here to the owner, the same treatment HARD_FIX_FILE_FLOOR gets above. The
    // fix-tier sentences name the tiers capitalized, so those pins compare case-folded.
    const orchestratorFolded = orchestratorMd.toLowerCase();
    const tierProsePins = /** @type {const} */ ([
      [orchestratorMd.includes(`model: '${JUDGE_MODEL}'`), `the judge/synthesizer dispatch snippet \`model: '${JUDGE_MODEL}'\``],
      [orchestratorFolded.includes(`**${HARD_FIX_MODEL.toLowerCase()}** for **hard fixes**`), `the hard-fix tier sentence (${HARD_FIX_MODEL})`],
      [orchestratorFolded.includes(`**${EASY_FIX_MODEL.toLowerCase()}** for everything else`), `the easy-fix tier sentence (${EASY_FIX_MODEL})`],
    ]);
    const tierProseBad = tierProsePins.filter(([held]) => !held);
    if (tierProseBad.length === 0)
      ok('orchestrator.md model-policy prose matches the config-core.mjs tier owners (JUDGE_MODEL, HARD_FIX_MODEL, EASY_FIX_MODEL)');
    else
      bad(
        'orchestrator.md model-policy prose has drifted from the config-core.mjs tier owners',
        `stale: ${tierProseBad.map(([, label]) => label).join('; ')}`,
      );

    // commandRunsCorrectnessGate's token-boundary rule (config-core.mjs): a runner counts only as a
    // whole shell token (or a colon-delimited npm-script segment), never as a substring of a flag or
    // path. Each pair below pins one boundary decision the regex encodes, so loosening or tightening
    // the character classes fails HERE with the command that regressed.
    const runnerCases = /** @type {const} */ ([
      ['npm test', true, 'a plain runner token'],
      ['go test ./...', true, 'the two-word `go test` via the bare token'],
      ['node --test', true, 'the flag-form `--test` alternative'],
      ['npm run test:unit', true, 'a colon-namespaced npm script (test:unit)'],
      ['yarn ci:test', true, 'a colon-namespaced npm script (ci:test)'],
      ['tsc --noEmit', true, 'a typecheck runner token'],
      ['webpack --config webpack.test-fixtures.js', false, 'a runner word inside a dotted path'],
      ['esbuild --no-test-shims', false, 'a runner word inside a hyphenated flag'],
      ['node tools/tsc-helpers', false, 'a runner word inside a slashed path'],
    ]);
    const runnerBad = runnerCases.filter(([cmd, expected]) => commandRunsCorrectnessGate(cmd) !== expected);
    if (runnerBad.length === 0)
      ok(`commandRunsCorrectnessGate token boundaries hold across ${runnerCases.length} pinned commands (shell separators + colon count, '.', '/', '-' do not)`);
    else
      bad(
        'commandRunsCorrectnessGate token-boundary regression',
        runnerBad.map(([cmd, expected, why]) => `${JSON.stringify(cmd)} expected ${expected} (${why})`).join('; '),
      );
  });

  // ── the adoption path: gen-panel → doctor → triage → gen-fix-batch → archive ──────────
  await block('adoption', () => {
    const auditTemplatePath = join(consumer, 'cc-autopilot', 'workflows', 'sprint-audit.js');
    const fixTemplatePath = join(consumer, 'cc-autopilot', 'workflows', 'sprint-fix.js');
    const auditTemplate = readFileSync(auditTemplatePath, 'utf8');
    const fixTemplate = readFileSync(fixTemplatePath, 'utf8');

    run('gen-panel.mjs inlines the panel config', 'node', [S('gen-panel.mjs')], consumer);
    if (readFileSync(auditTemplatePath, 'utf8') === auditTemplate)
      ok('gen-panel leaves the tracked workflow template unchanged');
    else bad('gen-panel modified the tracked workflow template');
    run('check-config.mjs (the doctor) passes on a well-formed consumer', 'node', [S('check-config.mjs')], consumer);

    // The panel-staleness receipt: gen-panel just baked it into the generated copies, and the
    // manager threads the workflows' returned fingerprint into the merged triage-input, so this
    // fixture reads it off the generated fence exactly where the workflow result carries it from.
    const genAuditSrc = readFileSync(statePath(consumer, 'generated-workflows', 'sprint-audit.js'), 'utf8');
    const fingerprint = genAuditSrc.match(/const PANEL_FINGERPRINT = "([0-9a-f]{64})"/)?.[1] ?? '';
    writeJson(statePath(consumer, 'triage-input.json'), {
      wave: 1,
      fingerprint,
      findings: [
        { title: 'Primary action has no visible focus state', detail: 'The main button shows no focus ring; keyboard users lose their place.', severity: 'med', surface: '/', files: ['src/App.tsx'], verify: 'visual', seat: 'interface-craftsperson' },
      ],
      proposals: [
        { title: 'Add a one-line explanation of what the view does', kind: 'intuitiveness', detail: 'The initial view shows controls with no context; add a short descriptive line.', why: 'orients a first-time user', severity: 'med', surface: '/', files: ['src/Panel.tsx'], verify: 'visual', seat: 'ux-designer' },
      ],
    });
    const triageOut = run('triage.mjs files convening output as collision-free cards', 'node', [S('triage.mjs')], consumer);
    const board = readJson(statePath(consumer, 'board.json'));
    if (board['cards'].length === 2) ok(`triage created 2 cards (${board['cards'].map((/** @type {Card} */ c) => c.id).join(', ')})`);
    else bad(`triage created ${board['cards'].length} cards, expected 2\n${triageOut}`);

    // gen-fix-batch: a wave's batch inlines into sprint-fix.js; a multi-component batch is refused
    // loudly, with the computed grouping so the manager can re-batch without re-deriving contention.
    const ids = board['cards'].map((/** @type {Card} */ c) => c.id);
    fixtureClaim(consumer, 1, ids);
    const splitBatch = runFail('gen-fix-batch refuses a multi-component dispatch', 'node', [S('gen-fix-batch.mjs')], consumer);
    expectEq('the multi-component refusal exits 1', splitBatch.status, 1);
    expectMatch(
      'the refusal reports the split and lists each component for re-batching',
      splitBatch.out,
      /2 file-disjoint components[\s\S]*Dispatch and verify exactly one component at a time[\s\S]*component 1: [\s\S]*component 2: [\s\S]*Rewrite currentBatch with one listed component/,
    );
    fixtureClaim(consumer, 1, [ids[0]]);
    const fixOut = run('gen-fix-batch.mjs inlines one isolated component', 'node', [S('gen-fix-batch.mjs')], consumer);
    if (readFileSync(fixTemplatePath, 'utf8') === fixTemplate)
      ok('gen-fix-batch leaves the tracked workflow template unchanged');
    else bad('gen-fix-batch modified the tracked workflow template');
    const fixSrc = readFileSync(statePath(consumer, 'generated-workflows', 'sprint-fix.js'), 'utf8');
    if (fixSrc.includes(ids[0]) && fixSrc.includes('const WAVE = 1')) ok('sprint-fix.js carries the inlined wave-1 batch');
    else bad('sprint-fix.js did not get the inlined batch');
    if (fixOut.includes('1 cards → 1 file-disjoint component'))
      ok('the isolated component is the sole generated dispatch unit');
    else bad(`expected one generated component:\n${fixOut}`);
    // FIX_RESULT single source: the baked fence const must be fix-results.mjs FIX_RESULT_SCHEMA
    // verbatim, so the shape the worker is shown and the embedded validator's enum/key sets are
    // one object.
    if (fixSrc.includes(`const FIX_RESULT = ${JSON.stringify(FIX_RESULT_SCHEMA)}`))
      ok('sprint-fix.js bakes fix-results.mjs FIX_RESULT_SCHEMA verbatim (one owner of the worker result shape)');
    else bad('the generated FIX_RESULT const does not match fix-results.mjs FIX_RESULT_SCHEMA');

    // archive-done: a done card compacts off the live board.
    const b2 = readJson(statePath(consumer, 'board.json'));
    b2['cards'][0].status = 'done';
    b2['cards'][0].result = { summary: 'fixed', filesTouched: ['src/App.tsx'] };
    b2['locks'] = []; // mirror accept: a done card's lock is released before archive compacts it
    writeJson(statePath(consumer, 'board.json'), b2);
    run('archive-done.mjs compacts done cards off the live board', 'node', [S('archive-done.mjs')], consumer);
    const b3 = readJson(statePath(consumer, 'board.json'));
    const stub = b3['cards'].find((/** @type {Card} */ c) => c.id === ids[0]);
    if (stub && !stub.detail) ok('the done card is now a light stub on the live board');
    else bad('archive-done did not compact the done card to a stub');
  });

  // ── INVARIANT COVERAGE ─────────────────────────────────────────────────────────────────
  // The adoption block drives the disjoint-file case. This block exercises the two invariants:
  // the contention invariant (cards on the same real file fuse into one sole-writer component,
  // including across path aliases) and the scope-quality guard (ambiguous globs/dirs are
  // rejected), plus the wired-stub gate and the verify routing. Each case writes its own board +
  // batch fixture, runs the real engine script against the consumer, and asserts the documented
  // behavior AND the exit-1 contract.
  await block('contention', () => {
    // Board fixtures go through the harness writeBoard (starterBoard-based, loose cards), so
    // these contention fixtures can model malformed/id-less boards and a board-shape change
    // still lands here.
    /** @param {string[]} cardIds */
    const fixtureBatch = (cardIds) => fixtureClaim(consumer, 1, cardIds);

    // SAME-FILE COLLISION FUSES: two cards listing the identical file must collapse to one
    // sole-writer component (the core of the contention invariant).
    writeBoard(consumer, [card('FUSE-1', ['src/Shared.tsx']), card('FUSE-2', ['src/Shared.tsx'])]);
    fixtureBatch(['FUSE-1', 'FUSE-2']);
    const fuseOut = run('gen-fix-batch.mjs clusters same-file cards', 'node', [S('gen-fix-batch.mjs')], consumer);
    if (fuseOut.includes('2 cards → 1 file-disjoint component')) ok('same-file cards fuse into 1 sole-writer component');
    else bad(`expected 2 cards → 1 component for same-file collision:\n${fuseOut}`);

    // PATH-ALIAS COLLISION IS CAUGHT: files differing only by a leading './' and case must fuse
    // into one component, proving normalizePath collapses the spellings to one contention key.
    writeBoard(consumer, [card('ALIAS-1', ['src/Aliased.tsx']), card('ALIAS-2', ['./src/aliased.tsx'])]);
    fixtureBatch(['ALIAS-1', 'ALIAS-2']);
    const aliasOut = run('gen-fix-batch.mjs normalizes aliased file scopes', 'node', [S('gen-fix-batch.mjs')], consumer);
    if (aliasOut.includes('2 cards → 1 file-disjoint component')) ok('path-alias cards fuse into 1 component (normalization works)');
    else bad(`expected 2 cards → 1 component for path-alias collision:\n${aliasOut}`);

    // TRANSITIVE FUSION: A shares a file with B, B shares a different file with C, and A and C
    // share nothing directly. Union-find merges all three into one component (the chain is
    // connected); a pairwise/bucket grouping would wrongly split A and C from B.
    writeBoard(consumer, [
      card('CHAIN-A', ['src/x.ts', 'src/a.ts']),
      card('CHAIN-B', ['src/x.ts', 'src/y.ts']),
      card('CHAIN-C', ['src/y.ts', 'src/c.ts']),
    ]);
    fixtureBatch(['CHAIN-A', 'CHAIN-B', 'CHAIN-C']);
    const chainOut = run('gen-fix-batch.mjs transitively fuses a 3-card chain', 'node', [S('gen-fix-batch.mjs')], consumer);
    if (chainOut.includes('3 cards → 1 file-disjoint component')) ok('transitive chain A-x-B-y-C fuses into 1 component (union-find, not bucketing)');
    else bad(`expected 3 cards → 1 component for transitive fusion:\n${chainOut}`);

    // MULTI-FILE DISJOINT SPLIT: two cards each listing two files, sharing none, must stay
    // separate (proves the multi-file path does not over-merge) and be refused as one dispatch.
    writeBoard(consumer, [card('MF-1', ['src/p.ts', 'src/q.ts']), card('MF-2', ['src/r.ts', 'src/s.ts'])]);
    fixtureBatch(['MF-1', 'MF-2']);
    const mfOut = runFail('gen-fix-batch refuses a 2-component multi-file dispatch', 'node', [S('gen-fix-batch.mjs')], consumer);
    expectEq('the multi-file split refusal exits 1', mfOut.status, 1);
    expectMatch('the refusal reports the 2-component grouping', mfOut.out, /2 file-disjoint components/);

    // AMBIGUOUS-SCOPE REJECTED: a glob or a directory scope is not an exact contention key, so
    // gen-fix-batch must exit 1 with a pointed message. Cover a glob, a trailing-slash directory,
    // and the trimmed forms: the `endsWith('/')` and '..'-segment guards run on TRIMMED strings
    // (matching normalizePath), so whitespace padding cannot smuggle a directory or a '..' past
    // the batcher while normalizePath collapses it to a different real key.
    /** @type {Array<[string, string[], RegExp, string]>} */
    const rejectedScopes = [
      ['GLOB-1', ['src/*.css'], /glob, directory/, 'a glob file scope'],
      ['DIR-1', ['src/components/'], /glob, directory/, 'a directory file scope'],
      ['DIRWS-1', ['src/components/ '], /glob, directory/, 'a trailing-whitespace directory scope'],
      ['DOTWS-1', ['src/ .. /x.ts'], /repo-relative/, "a whitespace-padded '..' segment scope"],
      // A plain FILE whose name is a whitespace/dot variant of a real sibling ('src/a.ts ' beside
      // 'src/a.ts'): normalizePath folds it onto the sibling's key, so without the strict-key guard
      // an undeclared on-disk stray would slip past the scope + commit gates. The batcher must
      // refuse the scope so its displayed path and contention key can never name different files.
      ['WSFILE-1', ['src/a.ts '], /repo-relative/, 'a trailing-whitespace file scope'],
      ['WSFILE-2', ['src/a.ts.'], /repo-relative/, 'a trailing-dot file scope'],
      ['WSFILE-3', ['src/ /a.ts'], /repo-relative/, 'a whitespace-only-segment file scope'],
      ['CTRL-1', ['src/a\tb.ts'], /repo-relative/, 'a control-character file scope'],
      ['NR-1', ['/abs/x.css'], /repo-relative/, 'an absolute scope'],
      ['NR-2', ['..\\\\esc.css'], /repo-relative/, "a backslash-'..' escape scope"],
      ['NR-3', ['src/../../esc.css'], /repo-relative/, "an embedded-'..' escape scope"],
      ['NR-4', ['\\\\rooted.css'], /repo-relative/, 'a UNC-rooted scope'],
    ];
    for (const [id, files, message, label] of rejectedScopes) {
      writeBoard(consumer, [card(id, files)]);
      fixtureBatch([id]);
      const rejected = runFail(`gen-fix-batch rejects ${label} (${files[0]})`, 'node', [S('gen-fix-batch.mjs')], consumer);
      expectEq(`${label} refusal exits 1`, rejected.status, 1);
      expectMatch(`${label} refusal carries the pointed message`, rejected.out, message);
    }

    // DUPLICATE/MISSING CARD ID REJECTED on the clustering path: two cards sharing an id would
    // collapse in byId and break the contention key, so assertUniqueIds (which gen-fix-batch
    // wraps readBoard with) must fail loud. readBoard itself stays lenient so the crash reaper
    // can still load a messy board; this asserts the clustering-path guard.
    writeBoard(consumer, [card('DUP-1', ['src/a.css']), card('DUP-1', ['src/b.css'])]);
    fixtureBatch(['DUP-1']);
    const dupRej = runFail('gen-fix-batch rejects a duplicate card id on the clustering path', 'node', [S('gen-fix-batch.mjs')], consumer);
    expectEq('the duplicate-id refusal exits 1', dupRej.status, 1);
    expectMatch('the duplicate-id refusal names the duplication', dupRej.out, /duplicate/);
    writeBoard(consumer, [{ files: ['src/a.css'] }]);
    fixtureBatch(['MISSING-1']);
    const missingIdRej = runFail('gen-fix-batch rejects a card without an id on the clustering path', 'node', [S('gen-fix-batch.mjs')], consumer);
    expectEq('the missing-id refusal exits 1', missingIdRej.status, 1);
    expectMatch('the missing-id refusal names the missing id', missingIdRej.out, /missing card id/);

    // CHECK-WIRED CATCHES A DEAD STUB. A symbol defined but never referenced (1 hit) is a dead
    // stub → exit 1; a symbol defined and used (>=2 hits) passes → exit 0. check-wired greps with
    // `git grep --untracked`, so a fix that CREATES a file must pass on its symbols BEFORE any
    // `git add`: commit a baseline FIRST (a pass records a wired receipt stamped with the
    // working-tree hash, and hashing a repo whose index does not exist yet needs a resolvable
    // HEAD, the same initial-commit precondition the engine's claim/verify lifecycle already
    // carries), then drop the symbols into a brand-new UNTRACKED file and exercise both verdicts,
    // then stage everything and exercise them against the tracked tree.
    gitInitCommit(consumer);
    // A NEW file, absent from the baseline commit, so both symbols live ONLY in an untracked
    // file until the `git add -A` below.
    writeFileSync(
      join(consumer, 'src', 'WiredFixture.tsx'),
      'export const wiredSymbol = () => null;\nconst _use = wiredSymbol();\nexport const deadStubXyz = () => null;\n',
    );
    const untrackedWired = run(
      'check-wired passes a wired symbol in an UNTRACKED new file (no git add)',
      'node',
      [S('check-wired.mjs'), JSON.stringify({ id: 'WIRE-U', symbols: ['wiredSymbol'] })],
      consumer,
    );
    expectMatch('the untracked wired symbol is reported wired (exit 0)', untrackedWired, /wired/);
    const untrackedDead = runFail(
      'check-wired flags a dead stub in an UNTRACKED new file (no git add)',
      'node',
      [S('check-wired.mjs'), JSON.stringify({ id: 'DEAD-U', symbols: ['deadStubXyz'] })],
      consumer,
    );
    expectEq('the untracked dead stub exits 1 (not the exit-2 could-not-run class)', untrackedDead.status, 1);
    expectMatch('the untracked dead stub is named', untrackedDead.out, /dead stub/);
    // The wired-pass receipts record ONLY exit-0 cards, one file per card: the pass above wrote
    // WIRE-U's receipt (cardId echoed inside, tree stamped as a 40-hex hash), the dead stub left
    // none.
    const wireUReceipt = readJson(statePath(consumer, WIRED_PASS_DIR, wiredPassFileName('WIRE-U')));
    expectEq('check-wired records the passing card in its per-card receipt', wireUReceipt.cardId, 'WIRE-U');
    expectMatch('the wired receipt carries the working-tree hash', String(wireUReceipt.tree), /^[0-9a-f]{40}$/);
    expectEq(
      'a failing check-wired run records no per-card receipt',
      existsSync(statePath(consumer, WIRED_PASS_DIR, wiredPassFileName('DEAD-U'))),
      false,
    );
    git(consumer, ['add', '-A']);
    const deadRej = runFail(
      'check-wired flags a defined-but-unreferenced symbol in the TRACKED tree',
      'node',
      [S('check-wired.mjs'), JSON.stringify({ id: 'DEAD-1', symbols: ['deadStubXyz'] })],
      consumer,
    );
    expectEq('the tracked dead stub exits 1', deadRej.status, 1);
    expectMatch('the tracked dead stub is named', deadRej.out, /dead stub/);
    const wiredOut = run(
      'check-wired passes a genuinely-wired symbol in the TRACKED tree',
      'node',
      [S('check-wired.mjs'), JSON.stringify({ id: 'WIRE-1', symbols: ['wiredSymbol'] })],
      consumer,
    );
    expectMatch('the tracked wired symbol is reported wired (exit 0)', wiredOut, /wired/);

  });

  // ── VISUAL JUDGES PLAN ─────────────────────────────────────────────────────────────────
  // verify-judges.mjs in visual mode emits a baked blind dispatch spec mirroring code mode's plan
  // JSON: { strategy:'judges', seats:[{ seat, model, prompt, advisory }] }, each prompt built from
  // the card + config only (never the worker's result, so judge blindness holds by construction).
  // The plan is only emitted once the app.url reachability probe passes, so every fixture here
  // serves a throwaway loopback listener (the probe's refusal arm is pinned in selftest-coverage).
  await block('judges-plan', async () => {
    const app = await listenLoopback();
    try {
      const BAR_TEXT = 'Crisp and minimal; reads right at every configured viewport.';
      const planC = scaffold('judges-plan', {
        config: {
          ...exampleConfig(),
          bar: BAR_TEXT,
          app: { url: app.url, start: 'npm run dev', surfaces: ['/'], viewports: [{ label: 'mobile', width: 390 }, { label: 'desktop', width: 1280 }] },
        },
      });
      const VJ = planC.S('verify-judges.mjs');
      const SUMMARY = 'worker-summary text that must never reach a judge';
      // An accessibility-titled visual card must pull the spine seat plus the a11y seat (per the
      // example config's byTitle table), proving per-card routing widens beyond the spine when the
      // title cues warrant it. It carries a worker `result` so the blindness pin below is real.
      const a11yCard = { id: 'ROOT-9', title: 'Improve keyboard focus and contrast', surface: '/', detail: 'Focus rings stay visible; text contrast reaches 4.5:1.', files: ['src/App.tsx'], verify: 'visual', result: { summary: SUMMARY, filesTouched: ['src/App.tsx'] } };
      const planOut = run('verify-judges.mjs emits the judges plan for a visual card', 'node', [VJ, JSON.stringify(a11yCard)], planC.dir).trim();
      let plan;
      try { plan = JSON.parse(planOut); } catch { plan = null; }
      if (plan && plan.strategy === 'judges' && Array.isArray(plan.seats)) ok('the visual output is the { strategy:"judges", seats:[...] } plan');
      else bad(`verify-judges did not emit the judges plan; got "${planOut}"`);
      /** @type {{ seat?: unknown, agentType?: unknown, model?: unknown, prompt?: unknown, advisory?: unknown }[]} */
      const planSeats = plan?.seats ?? [];
      const seats = new Set(planSeats.map((s) => s.seat));
      if (seats.has('interface-craftsperson') && seats.has('accessibility-advocate')) ok(`verify-judges routes the a11y card to {${[...seats].join(', ')}}`);
      else bad(`verify-judges did not route to the expected seat set; got "${planOut}"`);
      // The baked prompt: the bar verbatim, every viewport label, the client observation wording,
      // and the blind-protocol sentence, all built HERE so the manager has nothing to re-derive.
      const spinePrompt = String(planSeats[0]?.prompt ?? '');
      const promptPins = /** @type {const} */ ([
        [spinePrompt.includes(BAR_TEXT), 'the configured bar text'],
        [spinePrompt.includes('390px') && spinePrompt.includes('1280px'), 'every configured viewport label'],
        [spinePrompt.includes('chrome-devtools'), 'the clients.mjs observation wording'],
        [spinePrompt.includes('Describe what you actually see at each viewport; you have not been told what was changed, so report observations, not confirmations.'), 'the blind-protocol sentence'],
        [spinePrompt.includes(a11yCard.title), "the card's title"],
      ]);
      const promptBad = promptPins.filter(([held]) => !held);
      if (promptBad.length === 0) ok('the emitted judge prompt carries the bar, every viewport label, the observation wording, and the blind sentence');
      else bad('the emitted judge prompt is missing baked content', `missing: ${promptBad.map(([, label]) => label).join('; ')}; prompt: ${spinePrompt}`);
      // Blindness by construction: the worker's result.summary appears in NO seat's prompt.
      if (planSeats.length > 0 && planSeats.every((s) => !String(s.prompt).includes(SUMMARY))) ok('a result-carrying card leaks no worker summary into any judge prompt (blind by construction)');
      else bad('a judge prompt leaked the worker summary (blindness broke)', planOut);
      // The model tier: every seat runs JUDGE_MODEL (config-core.mjs, the model-tier owner).
      if (planSeats.length > 0 && planSeats.every((s) => s.model === JUDGE_MODEL)) ok(`every emitted seat carries model: ${JUDGE_MODEL} (JUDGE_MODEL, the config-core.mjs tier owner)`);
      else bad('an emitted seat does not carry JUDGE_MODEL', planOut);
      // The dispatch type: every emitted entry carries the registry-resolvable agentType beside
      // its bare seat stem (bundled judges register plugin-namespaced; dispatching the bare stem
      // fails in every plugin-installed session, the live-install class this pin came from).
      if (planSeats.length > 0 && planSeats.every((s) => s.agentType === `cc-autopilot:${s.seat}`)) ok('every emitted seat carries its plugin-namespaced agentType (cc-autopilot:<seat>)');
      else bad('an emitted seat is missing its plugin-namespaced agentType', planOut);
      // The arbiter free rider: a 'panel'-tagged card pulls the configured arbiter as an ADVISORY
      // entry (flagged + prefixed so it can never gate); the routed seats stay gating.
      const panelOut = run('verify-judges.mjs on a visual panel card carries the advisory arbiter', 'node', [VJ, JSON.stringify({ ...a11yCard, id: 'ROOT-10', verify: 'visual+panel' })], planC.dir).trim();
      let panelPlan;
      try { panelPlan = JSON.parse(panelOut); } catch { panelPlan = null; }
      /** @type {{ seat?: unknown, prompt?: unknown, advisory?: unknown }[]} */
      const panelSeats = panelPlan?.seats ?? [];
      const arbiter = panelSeats.find((s) => s.seat === 'product-distiller');
      if (arbiter && arbiter.advisory === true && String(arbiter.prompt).startsWith('ADVISORY source read: this opinion never gates the verdict')) ok('the panel arbiter entry is advisory: true with the ADVISORY prompt prefix');
      else bad(`the panel arbiter entry is not marked advisory; got "${panelOut}"`);
      if (panelSeats.filter((s) => s.seat !== 'product-distiller').every((s) => s.advisory === false)) ok('every non-arbiter seat stays gating (advisory: false)');
      else bad(`a non-arbiter seat was marked advisory; got "${panelOut}"`);
      // The test-only invariant survives the new shape: a verify:"test" card matching no rule
      // still emits an EMPTY seats array (its verdict is the gate suite, not a rendering judge).
      const testOnlyOut = run('verify-judges.mjs still emits an empty seats array for a test-only card', 'node', [VJ, JSON.stringify({ id: 'ROOT-11', title: 'Tidy the parser unit suite', files: ['src/parser.ts'], verify: 'test' })], planC.dir).trim();
      let testOnlyPlan;
      try { testOnlyPlan = JSON.parse(testOnlyOut); } catch { testOnlyPlan = null; }
      expectEq('the test-only card yields { strategy:"judges", seats: [] }', testOnlyPlan, { strategy: 'judges', seats: [] });
    } finally {
      await app.close();
    }
  });

  // ── CODE-MODE ARM ──────────────────────────────────────────────────────────────────────
  // The blocks above prove the visual adoption path. This one proves the dual-mode verify: a
  // `mode:"code"` consumer routes its verdict to the gate suite (not a browser judge) and writes
  // the verdict receipt, the doctor enforces the code-mode requirements, the panel prompts read
  // source instead of looking at a running app, and the mode-invariant WIRED check still fires
  // per card.
  await block('code-mode', () => {
    // (pass) explicit mode:"code" + no app.url → the doctor passes AND reports code mode.
    const c1Out = run('doctor passes on a code consumer (explicit mode:"code")', 'node', [codeC.S('check-config.mjs')], codeC.dir);
    expectMatch('doctor reports `mode: code`', c1Out, /mode:\s*code\b/);
    // (fail) no app.url, no Node front-end signal, and no explicit mode (no package.json at all:
    // a Python/Rust/Go CLI) → the doctor fails, demanding an explicit mode.
    const ambiguousC = scaffold('ambiguous', {
      config: {
        sprint: 'amb', branch: 'amb', // no `mode`, no `app.url`
        paths: STD_PATHS,
        gates: { test: "node -e 'process.exit(0)'" },
        panel: { audit: ['software-engineer'], generate: ['software-engineer'] },
      },
      // pkg omitted on purpose: a non-Node project, so resolveMode cannot detect a shape.
    });
    const c1Fail = runFail('doctor fails an ambiguous consumer (no mode/url/package.json)', 'node', [ambiguousC.S('check-config.mjs')], ambiguousC.dir);
    expectMatch('the ambiguous-mode failure demands an explicit mode', c1Fail.out, /set config\.mode explicitly/);
    const ambiguousGen = runFail('gen-panel fails closed on an unresolved mode (no visual fallback)', 'node', [ambiguousC.S('gen-panel.mjs')], ambiguousC.dir);
    expectMatch('the fail-closed message names the detection gap', ambiguousGen.out, /cannot auto-detect mode/);

    // The as-shipped example (mode:"auto", app.url present) still resolves VISUAL via auto.
    const exampleC = scaffold('visual-example', { config: exampleConfig() });
    const c2Out = run('the as-shipped example resolves visual', 'node', [exampleC.S('check-config.mjs')], exampleC.dir);
    expectMatch('example config resolves `mode: visual (auto: app.url present)`', c2Out, /mode:\s*visual\s*\(auto: app\.url present\)/);
    // Visual mode STILL requires app.url: a visual config with the url removed fails on exactly
    // that requirement (mode:"visual" is explicit so detection cannot divert the failure).
    const visualNoUrlC = scaffold('visual-no-url', {
      config: {
        sprint: 'vis', branch: 'vis', mode: 'visual',
        paths: STD_PATHS,
        app: { surfaces: ['/'], viewports: [{ label: 'desktop', width: 1280 }] }, // url REMOVED
        panel: { audit: ['interface-craftsperson'], generate: ['interface-craftsperson'] },
      },
    });
    const c2Fail = runFail('doctor fails a visual consumer without app.url', 'node', [visualNoUrlC.S('check-config.mjs')], visualNoUrlC.dir);
    expectMatch('the visual-mode failure names the url requirement', c2Fail.out, /config\.app\.url is required/);

    // The shipped code preset passes its own doctor. Loads cc-autopilot.config.code-example.json
    // verbatim (not a hand-built config) so the shipped artifact cannot drift from the schema/doctor.
    // The example ships a real STARTER-DEFAULT bar/doctrine (usable out of the box, overridable like
    // the judge roster), so the doctor's still-default nudge is a WARNING, never a block: the config
    // is ready to run as shipped. Those two nudges are the ONLY warnings the pristine preset may
    // emit, so pin the warning set exactly: any warning beyond them is drift on the shipped artifact
    // that the old warning-free assertion used to catch.
    const codeExampleC = scaffold('code-example', {
      config: readJson(join(ENGINE, 'cc-autopilot.config.code-example.json')),
      pkg: { name: 'codeex', bin: { codeex: './cli.js' } },
    });
    const c2cOut = run('the shipped code preset passes the doctor', 'node', [codeExampleC.S('check-config.mjs')], codeExampleC.dir);
    const c2cWarned = c2cOut
      .split('\n')
      .filter((l) => l.includes('⚠'))
      .map((l) => /config\.(\w+) is still the starter default/.exec(l)?.[1] ?? l.trim())
      .sort();
    expectEq(
      'the shipped code preset warns exactly the two starter-default nudges, nothing else',
      JSON.stringify(c2cWarned),
      JSON.stringify(['bar', 'doctrine']),
    );

    // The stateDir-gitignored preflight: in a git repo WITHOUT the ignore rule the doctor blocks
    // (the un-ignored state dir would wedge BASELINE/CHECKPOINT), and on a FRESH-CLONE shape
    // (the committed .gitignore carries the dir-only rule but the ignored dir itself was never
    // materialized, since git does not create ignored dirs) it must NOT false-fail: check-ignore
    // only matches a trailing-slash rule against an existing dir, so the probe asks about a
    // child path instead.
    const ignConfig = { sprint: 'ign', branch: 'ign', mode: 'code', sourceDir: 'src/', paths: STD_PATHS, code: { surfaces: ['cli'] }, gates: { test: 'true' }, panel: { audit: ['software-engineer'], generate: ['software-engineer'] } };
    const ignPkg = { name: 'ign', bin: { ign: './cli.js' } };
    const unignoredC = scaffold('gitignore-missing', { config: ignConfig, pkg: ignPkg, src: { 'src/cli.ts': 'export const r = 0;\n' } });
    gitInitCommit(unignoredC.dir);
    const unignoredOut = runFail('doctor blocks a git repo whose stateDir is not gitignored', 'node', [unignoredC.S('check-config.mjs')], unignoredC.dir);
    expectMatch('the gitignore failure names the rule to add', unignoredOut.out, /not gitignored[\s\S]*Add "notes\/sprint\/" to \.gitignore/);
    const freshCloneC = scaffold('gitignore-fresh-clone', { config: ignConfig, pkg: ignPkg, src: { '.gitignore': 'notes/\n', 'src/cli.ts': 'export const r = 0;\n' } });
    gitInitCommit(freshCloneC.dir);
    rmSync(join(freshCloneC.dir, 'notes'), { recursive: true, force: true });
    const freshCloneOut = runFail('doctor on a fresh-clone shape fails only on the absent parent dir', 'node', [freshCloneC.S('check-config.mjs')], freshCloneC.dir);
    expectEq('a properly ignored but not-yet-materialized stateDir is NOT reported as un-ignored', /not gitignored/.test(freshCloneOut.out), false);
    expectMatch('the fresh-clone failure is the accurate parent-dir remediation', freshCloneOut.out, /does not exist \(create it before the first wave\)/);

    // The non-seatable meta-seat gate: the synthesizer ships in the vendored agents/ (so it
    // resolves on disk) yet is NOT a panel judge; a config seating it must be a blocking fail,
    // resolved through the consumer's vendored roster.
    const metaSeatC = scaffold('meta-seat', {
      config: { ...ignConfig, panel: { audit: ['synthesizer'], generate: ['software-engineer'] } },
      pkg: ignPkg,
      src: { 'src/cli.ts': 'export const r = 0;\n' },
    });
    const metaSeatOut = runFail('doctor blocks the synthesizer seated as a panel judge', 'node', [metaSeatC.S('check-config.mjs')], metaSeatC.dir);
    expectMatch('the refusal names the non-seatable meta judge', metaSeatOut.out, /"synthesizer" is a non-seatable meta judge/);

    // The verdict: verify-gates.mjs runs the gate suite at the repo root and turns its exit code
    // into the keep/revert signal AND the gate-verdict.json receipt wave-state accept requires.
    const greenC = scaffold('gates-green', {
      config: { sprint: 'g', branch: 'g', mode: 'code', sourceDir: 'src/', paths: STD_PATHS, code: { surfaces: ['cli'] }, gates: { test: 'true' }, panel: { audit: ['software-engineer'], generate: ['software-engineer'] } },
      pkg: { name: 'g', bin: { g: './g.js' } },
    });
    // A verdict receipt stamps the working-tree hash, so the verdict consumers need a real git
    // baseline (the engine's own initial-commit precondition; a timeout/could-not-run exit
    // writes no receipt and needs none).
    gitInitCommit(greenC.dir);
    const c3Green = run('verify-gates exits 0 on a green gate', 'node', [greenC.S('verify-gates.mjs'), JSON.stringify(['G-1'])], greenC.dir);
    expectMatch('the green verdict says to keep the component', c3Green, /gate suite green/);
    const greenVerdict = readJson(statePath(greenC.dir, GATE_VERDICT_FILE));
    expectEq(
      'a green run writes the gate-verdict receipt ({ cardIds sorted, pass: true })',
      { cardIds: greenVerdict['cardIds'], pass: greenVerdict['pass'] },
      { cardIds: ['G-1'], pass: true },
    );
    expectMatch('the receipt carries an ISO timestamp', String(greenVerdict['at']), /^\d{4}-\d{2}-\d{2}T/);
    expectMatch('the receipt carries the working-tree hash it vouches for', String(greenVerdict['tree']), /^[0-9a-f]{40}$/);
    const redC = scaffold('gates-red', {
      config: { sprint: 'r', branch: 'r', mode: 'code', sourceDir: 'src/', paths: STD_PATHS, code: { surfaces: ['cli'] }, gates: { test: 'false' }, panel: { audit: ['software-engineer'], generate: ['software-engineer'] } },
      pkg: { name: 'r', bin: { r: './r.js' } },
    });
    gitInitCommit(redC.dir);
    const c3Red = runFail('verify-gates exits non-zero on a red gate', 'node', [redC.S('verify-gates.mjs'), JSON.stringify(['R-1'])], redC.dir);
    expectEq('the red verdict exits 1 (a proven fail, not the exit-2 could-not-run class)', c3Red.status, 1);
    expectMatch('the red verdict says to revert + re-queue', c3Red.out, /gate suite RED/);
    const redVerdict = readJson(statePath(redC.dir, GATE_VERDICT_FILE));
    expectEq(
      'a red run still writes its receipt ({ pass: false }) so accept refuses on it',
      { cardIds: redVerdict['cardIds'], pass: redVerdict['pass'] },
      { cardIds: ['R-1'], pass: false },
    );

    // Code prompt: gen-panel.mjs on the code consumer injects the no-browser, read-source env
    // into the generated workflows, and drops the chrome-devtools "LOOK at the running app" line.
    run('gen-panel.mjs regenerates the code-consumer workflows', 'node', [codeC.S('gen-panel.mjs')], codeC.dir);
    const auditSrc = readFileSync(statePath(codeC.dir, 'generated-workflows', 'sprint-audit.js'), 'utf8');
    const generateSrc = readFileSync(statePath(codeC.dir, 'generated-workflows', 'sprint-generate.js'), 'utf8');
    // The FOCUS strings are baked RESOLVED (gen-panel owns the per-mode fork), so their presence
    // is a true mode discriminator: only the code-mode branch may appear in a code regeneration.
    const codePromptIsNeutral =
      auditSrc.includes('There is NO running app') &&
      auditSrc.includes('Inspect correctness, public interfaces, failure behavior') &&
      !auditSrc.includes('Inspect behavior, interaction, accessibility') &&
      generateSrc.includes('Consider public APIs, commands, automation, diagnostics') &&
      !generateSrc.includes('Consider user workflows, accessibility');
    if (codePromptIsNeutral && !auditSrc.includes('LOOK at the running app') && !generateSrc.includes('LOOK at the running app'))
      ok('code-mode audit and generate prompts contain source/gate guidance without visual-only assumptions');
    else bad(`code-mode prompt was not generated correctly:\n${auditSrc.split('\n').slice(18, 27).join('\n')}`);

    // Routing: verify-judges.mjs --json on a code-mode card returns the gates verdict-plan; a
    // verify:"panel" card additionally carries the configured arbiter as an advisory SOURCE-read seat.
    const c5PlainOut = run('verify-judges --json returns the gates plan on a code card', 'node', [codeC.S('verify-judges.mjs'), '--json', JSON.stringify({ id: 'CLI-1', title: 'tidy the parser', files: ['src/cli.ts'], verify: 'test' })], codeC.dir).trim();
    let c5Plain;
    try { c5Plain = JSON.parse(c5PlainOut); } catch { c5Plain = null; }
    if (c5Plain && c5Plain.strategy === 'gates' && c5Plain.arbiterSeats?.length === 0)
      ok('code card → {"strategy":"gates", arbiterSeats:[]}');
    else bad(`verify-judges --json did not return the gates plan; got "${c5PlainOut}"`);
    // The code-mode plan is BYTE-unchanged by the visual judges plan (same keys, same order, no
    // prompt/model/probe leakage): the gates verdict shape is a manager contract, not a display.
    expectEq('the code-mode gates plan bytes are unchanged', c5PlainOut, '{"strategy":"gates","arbiterSeats":[]}');
    const c5PanelOut = run('verify-judges --json on a panel card carries arbiterSeats', 'node', [codeC.S('verify-judges.mjs'), '--json', JSON.stringify({ id: 'CLI-2', title: 'reshape the public API', files: ['src/cli.ts'], verify: 'panel' })], codeC.dir).trim();
    let c5Panel;
    try { c5Panel = JSON.parse(c5PanelOut); } catch { c5Panel = null; }
    if (c5Panel && c5Panel.strategy === 'gates' && c5Panel.arbiterSeats?.some((/** @type {{ seat?: unknown }} */ a) => a.seat === 'product-distiller'))
      ok('verify:"panel" code card includes arbiterSeats (the advisory SOURCE-read arbiter)');
    else bad(`verify-judges --json on a panel card did not include arbiterSeats; got "${c5PanelOut}"`);
    expectEq('the code-mode panel-card plan is the exact dispatch spec (seat + namespaced agentType)', c5PanelOut, '{"strategy":"gates","arbiterSeats":[{"seat":"product-distiller","agentType":"cc-autopilot:product-distiller"}]}');

    // WIRED still per-card in code mode: check-wired.mjs is mode-invariant.
    writeFileSync(join(codeC.dir, 'src', 'cli.ts'), 'export const run = () => 0;\nconst _use = run();\nexport const deadStubXyz = () => null;\n');
    gitTrack(codeC.dir);
    const c6Dead = runFail('check-wired flags a dead stub under mode:"code"', 'node', [codeC.S('check-wired.mjs'), JSON.stringify({ id: 'DEAD-C', symbols: ['deadStubXyz'] })], codeC.dir);
    expectMatch('the code-mode dead stub is named', c6Dead.out, /dead stub/);

    // check-wired honors a non-default TOP-LEVEL sourceDir (config.app.sourceDir is only a
    // fallback): this consumer sets top-level "sourceDir": "lib/" and NO app.sourceDir, and puts
    // both symbols in lib/ (not src/).
    const wiredC = scaffold('lib-sourcedir', {
      config: {
        sprint: 'lib', branch: 'lib', mode: 'code',
        sourceDir: 'lib/', // top-level only; NO app.sourceDir alias on purpose
        paths: STD_PATHS,
        code: { surfaces: ['lib:core'] },
        gates: { test: "node -e 'process.exit(0)'" },
        panel: { audit: ['software-engineer'], generate: ['software-engineer'] },
      },
      pkg: { name: 'my-lib', version: '1.0.0', main: './dist/index.js' },
    });
    mkdirSync(join(wiredC.dir, 'lib'), { recursive: true });
    writeFileSync(
      join(wiredC.dir, 'lib', 'index.ts'),
      'export const wiredSymbol = () => null;\nconst _use = wiredSymbol();\nexport const deadStubXyz = () => null;\n',
    );
    gitTrack(wiredC.dir);
    const m1Wired = run('check-wired passes a wired symbol under top-level sourceDir:"lib/"', 'node', [wiredC.S('check-wired.mjs'), JSON.stringify({ id: 'LIB-1', symbols: ['wiredSymbol'] })], wiredC.dir);
    expectMatch('the lib/ wired symbol is reported wired (top-level sourceDir precedence)', m1Wired, /wired/);
    const m1Dead = runFail('check-wired flags a dead stub in the top-level sourceDir (lib/)', 'node', [wiredC.S('check-wired.mjs'), JSON.stringify({ id: 'LIB-2', symbols: ['deadStubXyz'] })], wiredC.dir);
    expectMatch('the lib/ dead stub is named', m1Dead.out, /dead stub/);
  });

  // ── VERDICT RECEIPTS: code-mode accept runs on proof, not trust ────────────────────────
  // wave-state.mjs accept in code mode refuses unless gate-verdict.json (pass:true, cardIds
  // set-equal to the locked component) and the per-card wired-pass/ receipts (every locked cardId) prove the
  // verdicts ran green for THIS component; on success it deletes both. checkpoint sweeps
  // leftovers and clears the kept-files freeze. Visual accept is receipt-gated on the WIRED leg
  // only: the judge verdict stays the manager's, but every locked card needs a wired pass bound
  // to the exact tree being accepted, consumed on success like code mode's.
  await block('receipts', () => {
    const rcptC = scaffold('receipts', {
      config: { sprint: 'rc', branch: 'rc', mode: 'code', sourceDir: 'src/', paths: STD_PATHS, code: { surfaces: ['cli'] }, gates: { test: 'true' }, panel: { audit: ['software-engineer'], generate: ['software-engineer'] } },
      pkg: { name: 'rc', bin: { rc: './rc.js' } },
      // The gitignored state dir is the production invariant (the doctor blocks a git repo
      // without it) and now load-bearing for the receipt tree binding: receipts and board writes
      // must stay outside the working-tree hash, or every receipt write would invalidate the
      // previous receipt's tree and accept could never match.
      src: { '.gitignore': 'notes/\n', 'src/cli.ts': 'export const run = () => 0;\nconst _use = run();\n' },
    });
    // checkpoint asserts the kept paths are clean vs HEAD (the commit-first ordering), so the
    // consumer needs a real baseline commit; src/cli.ts is never edited after it, so the kept
    // path reads committed and the checkpoint below passes.
    gitInitCommit(rcptC.dir);
    const boardP = statePath(rcptC.dir, 'board.json');
    const gateVerdictP = statePath(rcptC.dir, GATE_VERDICT_FILE);
    const wiredPassP = statePath(rcptC.dir, WIRED_PASS_DIR, wiredPassFileName('RC-1'));
    writeBoard(rcptC.dir, [{ id: 'RC-1', status: 'verifying', title: 'rc', detail: 'd', files: ['src/cli.ts'], verify: 'test', skipWired: true, result: { cardId: 'RC-1', status: 'fixed', summary: 'ok', filesTouched: ['src/cli.ts'], symbols: ['run'] } }], {
      sprint: 'rc', branch: 'rc',
      cursor: { wave: 1, phase: 'verify', note: '' },
      locks: [{ cardId: 'RC-1', agent: 'fix-worker', since: '2026-06-29T12:00:00.000Z' }],
    });
    const acceptNoReceipt = runFail('code-mode accept refuses without a gate-verdict receipt', 'node', [rcptC.S('wave-state.mjs'), 'accept', JSON.stringify(['RC-1'])], rcptC.dir);
    expectEq('the receiptless accept exits 1', acceptNoReceipt.status, 1);
    expectMatch('the refusal points at verify-gates', acceptNoReceipt.out, /gate verdict receipt[\s\S]*verify-gates/);
    writeJson(gateVerdictP, { cardIds: ['RC-1'], pass: false, at: '2026-06-29T12:01:00.000Z' });
    const acceptRed = runFail('code-mode accept refuses a RED gate-verdict receipt', 'node', [rcptC.S('wave-state.mjs'), 'accept', JSON.stringify(['RC-1'])], rcptC.dir);
    expectMatch('the red-receipt refusal says revert + requeue, not accept', acceptRed.out, /receipt is red/);
    run('verify-gates writes the green verdict receipt for the locked component', 'node', [rcptC.S('verify-gates.mjs'), JSON.stringify(['RC-1'])], rcptC.dir);
    const acceptNoWired = runFail('code-mode accept still refuses without a WIRED pass receipt', 'node', [rcptC.S('wave-state.mjs'), 'accept', JSON.stringify(['RC-1'])], rcptC.dir);
    expectMatch('the refusal names the unwired card', acceptNoWired.out, /no WIRED pass recorded for RC-1/);
    run('check-wired records the WIRED pass receipt (skipWired card)', 'node', [rcptC.S('check-wired.mjs'), JSON.stringify({ id: 'RC-1', skipWired: true })], rcptC.dir);
    run('accept succeeds once both receipts prove the verdicts', 'node', [rcptC.S('wave-state.mjs'), 'accept', JSON.stringify(['RC-1'])], rcptC.dir);
    expectEq('accept consumed (deleted) both receipts', [existsSync(gateVerdictP), existsSync(wiredPassP)], [false, false]);
    const acceptedBoard = readJson(boardP);
    expectEq(
      'accept marked the card done and froze its files as cursor.keptFiles',
      { status: acceptedBoard['cards'][0].status, kept: acceptedBoard['cursor'].keptFiles },
      { status: 'done', kept: ['src/cli.ts'] },
    );
    // checkpoint (run right after the wave commit): demands the green diff-verdict receipt the
    // pre-commit assert-diff writes (RC-1 was accepted already-on-HEAD, so its kept file is
    // legitimately diff-less and the green takes the confirmed-untouched third arg), then clears
    // the freeze and sweeps any leftover receipt (e.g. from a component verified but reverted).
    writeJson(gateVerdictP, { cardIds: ['RC-9'], pass: true, at: '2026-06-29T12:02:00.000Z' });
    run('assert-diff greens the kept set (already-on-HEAD, confirmed untouched) and writes the diff-verdict receipt', 'node', [rcptC.S('assert-diff.mjs'), 'HEAD', JSON.stringify(['src/cli.ts']), JSON.stringify(['src/cli.ts'])], rcptC.dir);
    run('wave-state checkpoint clears keptFiles and sweeps leftover receipts', 'node', [rcptC.S('wave-state.mjs'), 'checkpoint'], rcptC.dir);
    const checkpointed = readJson(boardP);
    expectEq('checkpoint cleared cursor.keptFiles', 'keptFiles' in checkpointed['cursor'], false);
    expectEq('checkpoint deleted the leftover gate-verdict receipt', existsSync(gateVerdictP), false);
    expectEq('checkpoint consumed the diff-verdict receipt', existsSync(statePath(rcptC.dir, DIFF_VERDICT_FILE)), false);

    // Visual-mode accept: the judge verdict stays the manager's (no machine verdict exists), but
    // the WIRED leg is receipt-gated in BOTH modes: every locked card needs a wired pass bound to
    // the exact tree being accepted (no gate verdict exists to bind to), and accept consumes the
    // receipts on success, so a pass is single-use here too. The gitignored state dir is
    // load-bearing exactly as above: the receipt write itself must stay outside the tree hash
    // the receipt vouches for.
    const visAcceptC = scaffold('visual-accept', {
      config: { sprint: 'va', branch: 'va', mode: 'visual', paths: STD_PATHS, app: { url: 'http://x', surfaces: ['/'], viewports: [{ label: 'd', width: 1 }] }, panel: { audit: ['interface-craftsperson'], generate: ['interface-craftsperson'] } },
      src: { '.gitignore': 'notes/\n', 'src/App.tsx': 'export const vaWired = () => null;\nconst _use = vaWired();\n' },
    });
    gitInitCommit(visAcceptC.dir);
    writeBoard(visAcceptC.dir, [{ id: 'VA-1', status: 'verifying', title: 'va', detail: 'd', files: ['src/App.tsx'], verify: 'visual', result: { cardId: 'VA-1', status: 'fixed', summary: 'ok', filesTouched: ['src/App.tsx'], symbols: ['vaWired'] } }], {
      sprint: 'va', branch: 'va',
      cursor: { wave: 1, phase: 'verify', note: '' },
      locks: [{ cardId: 'VA-1', agent: 'fix-worker', since: '2026-06-29T12:00:00.000Z' }],
    });
    const vaAccept = [visAcceptC.S('wave-state.mjs'), 'accept', JSON.stringify(['VA-1'])];
    const vaCard = JSON.stringify({ id: 'VA-1', files: ['src/App.tsx'], symbols: ['vaWired'] });
    const vaNoWired = runFail('visual-mode accept refuses without a WIRED pass receipt', 'node', vaAccept, visAcceptC.dir);
    expectMatch('the visual refusal names the unwired card and the check-wired remedy', vaNoWired.out, /no WIRED pass recorded for VA-1[\s\S]*check-wired\.mjs/);
    run('check-wired records the visual WIRED pass', 'node', [visAcceptC.S('check-wired.mjs'), vaCard], visAcceptC.dir);
    // An owned-file edit landing AFTER the WIRED check: the pass now vouches for different
    // bytes, so accept must refuse with the re-run remedy (tree-binding, not run ordering, is
    // what makes the gate sound).
    writeFileSync(join(visAcceptC.dir, 'src', 'App.tsx'), 'export const vaWired = () => null;\nconst _use = vaWired();\n// post-check edit\n');
    const vaDrift = runFail('visual-mode accept refuses a WIRED pass recorded against a different tree', 'node', vaAccept, visAcceptC.dir);
    expectMatch('the visual tree-mismatch refusal carries the re-run remedy', vaDrift.out, /WIRED pass for VA-1 was recorded against a different tree[\s\S]*Re-run check-wired\.mjs/);
    run('check-wired re-records the pass on the edited tree', 'node', [visAcceptC.S('check-wired.mjs'), vaCard], visAcceptC.dir);
    run('visual-mode accept succeeds once the WIRED pass matches the tree being accepted', 'node', vaAccept, visAcceptC.dir);
    expectEq(
      'visual accept consumed (deleted) the wired-pass receipts',
      existsSync(statePath(visAcceptC.dir, WIRED_PASS_DIR, wiredPassFileName('VA-1'))),
      false,
    );
    expectEq(
      "accept persisted VA-1's DECLARED spelling into cursor.keptFiles ('src/App.tsx', case-preserved, never the folded key)",
      readJson(statePath(visAcceptC.dir, 'board.json')).cursor?.keptFiles,
      ['src/App.tsx'],
    );
  });

  // ── client-driver seam ─────────────────────────────────────────────────────────────────
  // The browser-observation wording is owned by the client registry (scripts/clients.mjs);
  // gen-panel routes the visual env through it. With config.client absent the default client
  // (claude-code) must produce the same bytes as an explicit declaration, and the registry must
  // be the single owner of that wording. Import from the consumer copy so the copied engine is
  // what's exercised.
  await block('client', async () => {
    run('CLIENT: gen-panel regenerates the visual consumer workflows', 'node', [S('gen-panel.mjs')], consumer);
    // 1) DEFAULT BYTE-IDENTITY: the visual consumer's sprint-audit.js (config.client absent)
    //    carries the chrome-devtools wording AND the visual AUDIT_FOCUS (the baked-resolved
    //    per-mode focus, so its presence proves the mode resolved visual).
    const visAudit = readFileSync(statePath(consumer, 'generated-workflows', 'sprint-audit.js'), 'utf8');
    if (visAudit.includes('Use the chrome-devtools tools to LOOK at the running app') && visAudit.includes('Inspect behavior, interaction, accessibility'))
      ok('CLIENT: default (client absent) visual sprint-audit.js keeps the chrome-devtools wording (registry routing is byte-preserving)');
    else bad('CLIENT: routing the visual ENV through the registry changed the default-client wording');
    // 2) CLIENT WORDING OWNER: clients.mjs observeBrowser is the single owner of the visual phrasing.
    const clients = await importEngine(consumer, 'clients.mjs');
    const ccWording = clients.observeBrowser({ app: 'http://x', viewports: '1px' });
    if (ccWording.includes('chrome-devtools') && ccWording.includes('LOOK at the running app'))
      ok('CLIENT: clients.mjs observeBrowser is the single owner of the visual wording');
    else bad(`CLIENT: observeBrowser does not yield the chrome-devtools wording: ${ccWording}`);
    // 3) AGENT-RESOLUTION FACTS: the doctor reads clients.mjs agentResolution to resolve panel
    //    seats: .md files in the running engine's agents/, the consumer's VENDORED
    //    cc-autopilot/agents (distinct only for the registry-installed bins, which execute from
    //    the npx cache), and the repo .claude/agents/, plus the four Claude built-in agent
    //    names; a duplicate dir (the vendored invocation) is deduped. path.join emits the
    //    platform separator, so compare '/'-normalized.
    const res = clients.agentResolution;
    const resDirs = res.dirs({ engineRoot: '/E', repo: '/R' }).map((/** @type {string} */ d) => d.replace(/\\/g, '/'));
    const resDirsVendored = res.dirs({ engineRoot: '/R/cc-autopilot', repo: '/R' }).map((/** @type {string} */ d) => d.replace(/\\/g, '/'));
    if (
      res.ext === '.md' &&
      ['general-purpose', 'claude', 'Explore', 'Plan'].every((b) => res.builtins.includes(b)) &&
      JSON.stringify(resDirs) === JSON.stringify(['/E/agents', '/R/cc-autopilot/agents', '/R/.claude/agents']) &&
      JSON.stringify(resDirsVendored) === JSON.stringify(['/R/cc-autopilot/agents', '/R/.claude/agents'])
    )
      ok('CLIENT: agentResolution is correct (.md in engine agents/ + vendored cc-autopilot/agents + repo .claude/agents/, deduped when vendored, 4 built-ins)');
    else bad(`CLIENT: agentResolution facts wrong (ext=${res.ext}, builtins=${JSON.stringify(res.builtins)}, dirs=${JSON.stringify(resDirs)}, vendoredDirs=${JSON.stringify(resDirsVendored)})`);
    // 3b) ONBOARDING SLUG: the printed step-1 marketplace slug must match package.json
    //     repository.url (the source tags.mjs derives its copies from): a repo move that
    //     updates package.json but not this printed on-ramp would point new users at a dead
    //     marketplace, with no failing check.
    const enginePkgJson = readJson(join(ENGINE, 'package.json'));
    const repoSlug =
      String(enginePkgJson.repository?.url ?? '').match(/github\.com[/:]([^/]+\/[^/.]+)/)?.[1] ?? '';
    expectEq(
      'CLIENT: onboarding step1 names the package.json marketplace slug',
      repoSlug !== '' && clients.onboarding.step1.includes(`marketplace add ${repoSlug}`),
      true,
    );

    // 4) RESOLVED-CLIENT DEFAULT: absence resolves to the declared default. clientOrThrow() is
    //    config.mjs's client accessor (the one the doctor and both generators use; it throws only
    //    on an explicitly-unsupported client); DEFAULT_CLIENT is owned by config-core.mjs.
    //    A DEDICATED git-anchored scaffold, not the shared visualC: this import runs IN-PROCESS,
    //    where process.cwd() is the ENGINE checkout (itself a configured consumer), and visualC
    //    only becomes a git repo mid-suite (block 'contention'), so under SELFTEST_BLOCK=client
    //    the shared consumer is unanchored and the import would silently resolve ENGINE, whose
    //    config also has no client key: a silent wrong-root pass. visualC itself must stay
    //    non-git: the doctor run in block 'adoption' expects exit 0, and a scaffold has no
    //    .gitignore, so a git-initted visualC would turn its stateDir gitignore probe blocking.
    const clientC = scaffold('client-default', { config: exampleConfig() });
    gitInitCommit(clientC.dir);
    const cfgVis = await importEngine(clientC.dir, 'config.mjs');
    const coreVis = await importEngine(clientC.dir, 'config-core.mjs');
    if (cfgVis.clientOrThrow() === 'claude-code' && coreVis.DEFAULT_CLIENT === 'claude-code')
      ok('CLIENT: config.client absent resolves to the claude-code default');
    else bad(`CLIENT: absent config.client did not resolve to claude-code (clientOrThrow=${cfgVis.clientOrThrow()}, DEFAULT_CLIENT=${coreVis.DEFAULT_CLIENT})`);
    // 5) A DECLARED "codex" FAILS WITH THE POINTED REMOVAL MESSAGE: not the generic unknown-name
    //    line. The message must say Codex support was removed and name the supported client, so a
    //    consumer declaring codex gets the fix, not a shrug. No release ever shipped the Codex
    //    driver, so the message must NOT suggest pinning one.
    expectThrows(
      'CLIENT: config.client "codex" throws the pointed removal message (names the removal + the supported client, no pin suggestion)',
      () => clients.resolveClientName({ client: 'codex' }),
      /cc-autopilot:[\s\S]*Codex client support was removed[\s\S]*Set client to "claude-code"/,
    );
    let codexMsg = '';
    try {
      clients.resolveClientName({ client: 'codex' });
    } catch (e) {
      codexMsg = errorMessage(e);
    }
    expectEq(
      'CLIENT: the codex removal message never suggests pinning a release',
      /pin cc-autopilot/.test(codexMsg),
      false,
    );
    // 6) RESOLVER HONORS AN EXPLICIT CLIENT, AND REJECTS AN UNKNOWN DECLARED ONE. resolveClientName
    //    (clients.mjs) is the one resolver clientOrThrow (the doctor's path) delegates to: an
    //    explicit "claude-code" must resolve to it (not just absence), and a declared unknown
    //    client must throw in the cc-autopilot dialect.
    expectEq('CLIENT: resolveClientName honors an EXPLICIT client:"claude-code"', clients.resolveClientName({ client: 'claude-code' }), 'claude-code');
    expectThrows(
      'CLIENT: resolveClientName throws the cc-autopilot-dialect error on an explicitly-unknown client',
      () => clients.resolveClientName({ client: 'nope-client' }),
      /cc-autopilot:[\s\S]*unknown/,
    );
    // 7) EXPLICIT-vs-ABSENT BYTE-IDENTITY: a consumer that sets client:"claude-code" explicitly
    //    must generate the same workflow bytes as one that omits it, EXCEPT the baked
    //    PANEL_FINGERPRINT line: the staleness receipt hashes the raw config, and adding the
    //    explicit key IS a config edit, so the receipt legitimately moves while every
    //    client-routed byte stays identical. Neutralize exactly that one line before comparing.
    const explicitClientC = scaffold('explicit-client', {
      config: { ...exampleConfig(), client: 'claude-code' },
      src: { 'src/App.tsx': 'export const helloMarker = () => null;\n' },
    });
    run('gen-panel.mjs regenerates the explicit-client consumer', 'node', [explicitClientC.S('gen-panel.mjs')], explicitClientC.dir);
    const explicitAudit = readFileSync(statePath(explicitClientC.dir, 'generated-workflows', 'sprint-audit.js'), 'utf8');
    /** @param {string} src @returns {string} */
    const noFingerprint = (src) => src.replace(/const PANEL_FINGERPRINT = "[0-9a-f]{64}"/, 'const PANEL_FINGERPRINT = ""');
    if (noFingerprint(explicitAudit) === noFingerprint(visAudit))
      ok('CLIENT: client:"claude-code" set EXPLICITLY yields byte-identical sprint-audit.js to omitting it, fingerprint line aside (default does not diverge)');
    else bad('CLIENT: explicit client:"claude-code" produced different bytes than the absent-client default (the default path diverged)');
    if (explicitAudit !== visAudit)
      ok('CLIENT: the explicit-client config edit moved ONLY the baked fingerprint (the staleness receipt hashes the raw config)');
    else bad('CLIENT: adding an explicit client key did not move the baked fingerprint (the receipt missed a config edit)');
    // 8) DOCTOR BLOCKS A DECLARED codex CLIENT: the config keeps its `client` field, but only
    //    claude-code validates. A consumer still declaring codex must get the doctor's blocking
    //    fail carrying the removal message, end to end through a real doctor subprocess.
    const codexDoctorC = scaffold('codex-doctor', { config: { ...CODE_CONFIG, client: 'codex' }, pkg: CODE_PKG, src: { 'src/cli.ts': 'export const run = () => 0;\nconst _use = run();\n' } });
    const codexDoctor = runFail('CLIENT: the doctor BLOCKS client:"codex"', 'node', [codexDoctorC.S('check-config.mjs')], codexDoctorC.dir);
    if (/Codex client support was removed/.test(codexDoctor.out) && /blocking problem/.test(codexDoctor.out) && /client: unresolved/.test(codexDoctor.out))
      ok('CLIENT: the codex block carries the removal message (blocking report, client line unresolved)');
    else bad(`CLIENT: the doctor did not block a codex client with the removal message:\n${codexDoctor.out}`);
    // 9) GENERATOR REJECTS A DECLARED codex CLIENT at config load, the same removal message, so a
    //    consumer that skips the doctor still cannot generate workflows for a removed runtime.
    const codexGen = runFail('CLIENT: gen-panel REFUSES client:"codex"', 'node', [codexDoctorC.S('gen-panel.mjs')], codexDoctorC.dir);
    const codexAuditExists = existsSync(statePath(codexDoctorC.dir, 'generated-workflows', 'sprint-audit.js'));
    if (/Codex client support was removed/.test(codexGen.out) && !codexAuditExists)
      ok('CLIENT: the gen-panel refusal carries the removal message (no workflow set emitted)');
    else bad(`CLIENT: gen-panel did not refuse the codex client (auditExists=${codexAuditExists}):\n${codexGen.out}`);
    // 10) GENERATOR REJECTS AN UNKNOWN CLIENT: an unknown client must not be coerced to
    //     claude-code and generate claude-code wording when the doctor is skipped.
    const bogusGenC = scaffold('bogus-gen', {
      config: { ...exampleConfig(), client: 'bogus-client' },
      src: { 'src/App.tsx': 'export const helloMarker = () => null;\n' },
    });
    const bogusGen = runFail('CLIENT: gen-panel FAILS LOUD on an unknown client', 'node', [bogusGenC.S('gen-panel.mjs')], bogusGenC.dir);
    expectMatch('CLIENT: the unknown-client refusal is in the cc-autopilot dialect and names the client', bogusGen.out, /cc-autopilot:[\s\S]*"bogus-client" is unknown/);
    // 10b) DOCTOR FAILS CLEAN ON AN UNKNOWN CLIENT (no raw stack trace): the seat-resolution
    //      section still runs best-effort against the default descriptor instead of crashing.
    const bogusDoctor = runFail('CLIENT: doctor fails (cleanly) on an unknown client', 'node', [bogusGenC.S('check-config.mjs')], bogusGenC.dir);
    const bogusDoctorStack = /\n\s+at .*check-config\.mjs/.test(bogusDoctor.out);
    if (
      /unknown/.test(bogusDoctor.out) && /bogus-client/.test(bogusDoctor.out) &&
      /blocking problem/.test(bogusDoctor.out) && /client: unresolved/.test(bogusDoctor.out) && !bogusDoctorStack
    )
      ok('CLIENT: doctor FAILS CLEAN on an unknown client (blocking report + seat section ran, not a raw stack trace)');
    else bad(`CLIENT: doctor did not fail clean on an unknown client (rawStack=${bogusDoctorStack}):\n${bogusDoctor.out}`);
    // 11) DOCTOR RESOLVES CLAUDE-CODE SEATS: a panel seat naming a real bundled judge resolves
    //     AND a bogus seat fails, proving seat resolution reads the clients.mjs agentResolution facts.
    const seatResolveC = scaffold('seat-resolve', {
      config: { ...exampleConfig(), panel: { audit: ['software-engineer', 'no-such-judge-xyz'], generate: ['software-engineer'] } },
      src: { 'src/App.tsx': 'export const helloMarker = () => null;\n' },
    });
    const seatResolve = runFail('CLIENT: doctor fails a panel with a bogus seat', 'node', [seatResolveC.S('check-config.mjs')], seatResolveC.dir);
    if (/no-such-judge-xyz/.test(seatResolve.out) && !/software-engineer.*no matching agent|no matching agent.*software-engineer/.test(seatResolve.out))
      ok('CLIENT: doctor resolves real .md seats and fails the bogus one');
    else bad(`CLIENT: doctor seat resolution failed:\n${seatResolve.out}`);
  });

  // ── normalization: one path canonicalizer, embedded byte-for-byte ─────────────────────
  // The generated workflow embeds the same canonicalizer the engine runs. The README's parity
  // claim is literal: the normalizePath source inside COMPONENTS_FN must be BYTE-IDENTICAL to
  // normalizePath.toString(), and the behavioral battery below proves the embedded copy behaves
  // identically on adversarial spellings (alias, case, '.'/'..', NFD-vs-NFC, trailing dot/space).
  await block('normalize', async () => {
    const contention = await importEngine(consumer, 'contention.mjs');
    const componentsSrc = contention.COMPONENTS_FN;
    const embedStart = componentsSrc.indexOf('function normalizePath');
    const embedEnd = componentsSrc.indexOf('const cluster =');
    const embedded = embedStart >= 0 && embedEnd > embedStart ? componentsSrc.slice(embedStart, embedEnd).trim() : '';
    expectEq(
      'COMPONENTS_FN embeds normalizePath BYTE-IDENTICALLY to normalizePath.toString() (the README parity claim)',
      embedded,
      contention.normalizePath.toString(),
    );
    const injectedNorm = new Function(`${embedded}; return normalizePath`)();
    const normBattery = [
      './SRC//X/',
      'a\\b//c/',
      'components\\Button.tsx',
      'src//a.css',
      'src/sub/../X.tsx',
      'src/./a.css',
      'a/b/../../c.ts',
      'src/Cafe\u0301.tsx', // an NFD spelling; the key is its NFC fold (escaped so nothing can silently re-normalize the source)
      'src/x.ts.',
      'src/x.ts. .',
      'src/sub. /y.ts',
    ];
    const normDrift = normBattery.filter((p) => contention.normalizePath(p) !== injectedNorm(p));
    expectEq(`the embedded normalizePath behaves identically on all ${normBattery.length} adversarial spellings`, normDrift, []);
    // Run the WHOLE components() on crafted cards whose files differ only by a spelling
    // normalizePath collapses; identical canonicalization means they FUSE to one.
    const fuseFn = new Function(`${contention.COMPONENTS_FN}; return components`)();
    const fuseSplits = normBattery.filter(
      (p) => fuseFn([{ id: 'A', files: [p] }, { id: 'B', files: [contention.normalizePath(p)] }]).length !== 1,
    );
    expectEq('components() fuses each adversarial spelling with its normalized form into 1 component', fuseSplits, []);
    // Spelling PAIRS naming one real file must fuse to ONE sole-writer component: alias, case,
    // '.'/'..' detours, NFD-vs-NFC, and Windows-style trailing dot/space spellings.
    /** @type {Array<[string, string]>} */
    const spellingPairs = [
      ['src/x.ts', 'src/sub/../x.ts'],
      ['src/x.ts', 'src/./x.ts'],
      ['src/x.ts', 'SRC\\X.TS'],
      ['src/caf\u00e9.ts', 'src/Cafe\u0301.ts'], // the same file in NFC and NFD
      ['src/x.ts', 'src/x.ts.'],
      ['src/x.ts', './src/x.ts '],
    ];
    const unfused = spellingPairs
      .filter(([a, b]) => fuseFn([{ id: 'A', files: [a] }, { id: 'B', files: [b] }]).length !== 1)
      .map(([a, b]) => `${JSON.stringify(a)} vs ${JSON.stringify(b)}`);
    expectEq('components() fuses every spelling pair naming one real file (alias, case, dot-segment, NFD/NFC, trailing dot/space)', unfused, []);

    // EXACT-OUTPUT PIN: the documented canonicalization (slash fold, './'+'//' cleanup, '.'/'..'
    // resolution, NFC, per-segment trailing dot/space strip, case fold) asserted as literal
    // expected bytes, so a semantic change to normalizePath is a RED test, not a silent re-key
    // of every board scope.
    /** @type {Array<[string, string]>} */
    const exactTable = [
      ['src/x.ts', 'src/x.ts'],
      ['./src/x.ts', 'src/x.ts'],
      ['src//x.ts', 'src/x.ts'],
      ['SRC\\X.TS', 'src/x.ts'],
      ['components\\Button.tsx', 'components/button.tsx'],
      ['./SRC//X/', 'src/x'],
      ['a\\b//c/', 'a/b/c'],
      ['UPPER/Mixed/File.TSX', 'upper/mixed/file.tsx'],
      ['a/', 'a'],
      ['/a', '/a'],
      ['/', ''],
      ['//', ''],
      ['', ''],
      ['a/..', ''], // resolves to the repo root: a valid, deterministic key
      ['../x.ts', 'x.ts'], // a dangling leading '..' is dropped deterministically
      ['src/sub/../x.ts', 'src/x.ts'],
      ['src/./x.ts', 'src/x.ts'],
      ['a/b/../../x.ts', 'x.ts'],
      [' src/x.ts', 'src/x.ts'],
      ['src/x.ts.', 'src/x.ts'],
      ['src/x.ts. .', 'src/x.ts'],
      ['src/sub. /y.ts', 'src/sub/y.ts'],
      ['src/Cafe\u0301.ts', 'src/caf\u00e9.ts'], // NFD input, NFC key
      ['src/CAF\u00c9.ts', 'src/caf\u00e9.ts'], // NFC input, same key
    ];
    const exactBad = exactTable
      .filter(([input, want]) => contention.normalizePath(input) !== want)
      .map(([input, want]) => `${JSON.stringify(input)} -> ${JSON.stringify(contention.normalizePath(input))}, want ${JSON.stringify(want)}`);
    expectEq(`normalizePath matches its documented output on all ${exactTable.length} pinned spellings`, exactBad, []);

    // PROPERTY: components() keeps the global contention invariant on random card sets. A seeded
    // PRNG makes every failure reproducible from the printed seed. Each set draws random card ids
    // and 1-4 file scopes from a pool laced with alias/case/'.'/'..'/NFD/trailing-dot spellings so
    // normalization is on the hot path. The invariant, asserted on the engine's own normalizePath:
    // no normalized file appears under two output components. components() returns a partition of
    // the cards, so that single check proves both halves (disjoint file sets across components and
    // every shared-file pair co-located are the same fact).
    const PROP_SEED = 0x9e3779b1; // fixed: reproducible falsification, not Math.random
    let propRng = PROP_SEED >>> 0;
    const rand = () => { propRng |= 0; propRng = (propRng + 0x6d2b79f5) | 0; let t = Math.imul(propRng ^ (propRng >>> 15), 1 | propRng); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    /** @param {number} n */
    const pri = (n) => Math.floor(rand() * n);
    const PROP_POOL = [
      'src/a.ts', './src/a.ts', 'src/A.ts', 'src/sub/../a.ts', 'src/a.ts.', 'src/a.ts .',
      'src/./b.css', 'SRC\\b.css', 'components\\Button.tsx', 'a/b/../c.ts', './c.ts',
      'src/cafe\u0301.ts', 'src/caf\u00e9.ts', // the same real file in NFD and NFC
    ];
    const PROP_RUNS = 2000;
    /** @type {string|null} */
    let propFail = null;
    for (let i = 0; i < PROP_RUNS && !propFail; i++) {
      /** @type {Array<{ id: string, files: string[] }>} */
      const cards = [];
      for (let c = 0, n = 1 + pri(5); c < n; c++) {
        /** @type {string[]} */
        const files = [];
        for (let f = 0, fn = 1 + pri(4); f < fn; f++) files.push(PROP_POOL[pri(PROP_POOL.length)] ?? '');
        cards.push({ id: `P${i}-${c}`, files });
      }
      const comps = fuseFn(cards);
      // components() returns bare card arrays, and every generated card here carries `files`, so
      // index straight through: the test asserts the real return shape, not a defensive variant.
      /** @param {Array<{ files: string[] }>} comp */
      const keysOf = (comp) => new Set(comp.flatMap((c) => c.files.map((p) => contention.normalizePath(p))));
      const sets = comps.map(keysOf);
      // Map each normalized file to its component index; a file appearing under two indices is a
      // partition breach (the same file owned by two sole-writer components). One linear pass.
      const idx = new Map();
      for (let ci = 0; ci < sets.length && !propFail; ci++)
        for (const k of sets[ci]) {
          if (idx.has(k) && idx.get(k) !== ci)
            propFail = `normalized file ${JSON.stringify(k)} split across components ${idx.get(k)} and ${ci}`;
          idx.set(k, ci);
        }
      if (propFail) propFail += `\n    minimal offending card set: ${JSON.stringify(cards)}`;
    }
    if (!propFail) ok(`property: components() kept ${PROP_RUNS} random card sets globally file-disjoint (seed ${PROP_SEED})`);
    else bad(`property: components() VIOLATED the contention invariant (seed ${PROP_SEED})`, propFail);
  });

  // ── regen-diff: regenerated workflows are idempotent ───────────────────────────────────
  // The committed fenced blocks are generated artifacts, so regeneration must be deterministic:
  // a fresh regen of an already-regenerated tree yields the same bytes (else a "no-op"
  // gen-panel/gen-fix-batch would churn the diff every wave).
  await block('regen', () => {
    const regenC = scaffold('regen', {
      config: exampleConfig(),
      src: { 'src/App.tsx': 'export const helloMarker = () => null;\n' },
    });
    const auditP = statePath(regenC.dir, 'generated-workflows', 'sprint-audit.js');
    const genP = statePath(regenC.dir, 'generated-workflows', 'sprint-generate.js');
    const fixP = statePath(regenC.dir, 'generated-workflows', 'sprint-fix.js');
    run('REGEN: gen-panel.mjs (first pass)', 'node', [regenC.S('gen-panel.mjs')], regenC.dir);
    const auditA = readFileSync(auditP, 'utf8');
    const genA = readFileSync(genP, 'utf8');
    run('REGEN: gen-panel.mjs (second pass)', 'node', [regenC.S('gen-panel.mjs')], regenC.dir);
    if (readFileSync(auditP, 'utf8') === auditA && readFileSync(genP, 'utf8') === genA)
      ok('REGEN: gen-panel is idempotent (sprint-audit.js + sprint-generate.js are byte-identical on a second regen)');
    else bad('REGEN: gen-panel is NOT idempotent (a second pass changed the generated workflow bytes)');
    // A KNOWN (non-empty) batch: an empty cardIds set exits non-zero by design, so seat one card.
    const regenBoard = readJson(statePath(regenC.dir, 'board.json'));
    regenBoard['cards'] = [card('RGN-1', ['src/App.tsx'])];
    writeJson(statePath(regenC.dir, 'board.json'), regenBoard);
    fixtureClaim(regenC.dir, 1, ['RGN-1']);
    run('REGEN: gen-fix-batch.mjs (first pass)', 'node', [regenC.S('gen-fix-batch.mjs')], regenC.dir);
    const fixA = readFileSync(fixP, 'utf8');
    run('REGEN: gen-fix-batch.mjs (second pass)', 'node', [regenC.S('gen-fix-batch.mjs')], regenC.dir);
    if (readFileSync(fixP, 'utf8') === fixA)
      ok('REGEN: gen-fix-batch is idempotent (sprint-fix.js is byte-identical on a second regen of the same batch)');
    else bad('REGEN: gen-fix-batch is NOT idempotent (a second pass changed sprint-fix.js bytes)');
    // The regenerated sprint-fix.js must carry the live components() (the normalizing body from
    // COMPONENTS_FN), not the committed placeholder that throws. Extract it from the fence and
    // prove it normalizes: an alias+case spelling pair must fuse to one component (the throwing
    // stub would instead throw on call, so a clean fusion is itself proof the live body landed).
    const fixGen = readFileSync(fixP, 'utf8');
    if (fixGen.includes('components() not generated')) bad('REGEN: regenerated sprint-fix.js still carries the throwing placeholder components()');
    else ok('REGEN: regenerated sprint-fix.js dropped the throwing placeholder components()');
    const compStart = fixGen.indexOf('function components(cards)');
    const compBody = fixGen.slice(compStart, fixGen.indexOf('const WAVE', compStart)).trim();
    const regenComponents = new Function(`${compBody}; return components`)();
    if (regenComponents([{ id: 'A', files: ['src/Aliased.tsx'] }, { id: 'B', files: ['./src/aliased.tsx'] }]).length === 1)
      ok('REGEN: the components() in the regenerated sprint-fix.js normalizes alias and case variants');
    else bad('REGEN: the regenerated sprint-fix.js components() did not normalize an alias+case file pair into one component');
  });

  // ── starter presets + single-source defaults ───────────────────────────────────────────
  await block('presets', async () => {
    // Each preset convenes every judge applicable to its mode by default (a consumer drops the
    // seats they don't want). The code panel is the mode-agnostic judges; the visual panel is
    // those plus the visual-only seats. Every routed verify seat must still belong
    // to the panel. The partition is NOT re-listed here: roster.mjs reads each agents/*.md and
    // returns the buckets from its `panelMode` frontmatter, so this whole block derives from the
    // agent files. A judge added, removed, or MISFILED (bucket-swapped) changes these buckets, and
    // the per-mode preset checks below then fail because the shipped example configs no longer
    // match the derived bucket for their mode: the config lists and the schema prose are pinned to
    // the frontmatter, not to a literal copied alongside them.
    const visualPreset = exampleConfig();
    const codePreset = readJson(join(ENGINE, 'cc-autopilot.config.code-example.json'));
    const roster = readRoster(join(ENGINE, 'agents'));
    const { bothModeSeats, visualOnlySeats, nonSeatable } = roster;
    /** @param {string[]} arr */
    const sortedSet = (arr) => [...new Set(arr)].sort();
    /** @param {string[]} a @param {string[]} b */
    const sameSeats = (a, b) => JSON.stringify(sortedSet(a)) === JSON.stringify(sortedSet(b));
    /** @param {Config} preset */
    const panelContainsRoutes = (preset) => {
      const panel = new Set([...(preset.panel?.audit ?? []), ...(preset.panel?.generate ?? [])]);
      const routing = preset.verifyRouting ?? {};
      const routed = [
        routing.spineUnlessTestOnly,
        routing.panelArbiter,
        ...(routing.byFile ?? []).map((r) => r.seat),
        ...(routing.byTitle ?? []).map((r) => r.seat),
      ].filter(/** @returns {s is string} */ (/** @type {string | undefined} */ s) => Boolean(s));
      return routed.every((seat) => panel.has(seat));
    };
    const visualApplicable = applicableSeats(roster, 'visual');
    const codeApplicable = applicableSeats(roster, 'code');
    if (
      sameSeats(visualPreset['panel'].audit, visualApplicable) &&
      sameSeats(visualPreset['panel'].generate, visualApplicable) &&
      sameSeats(codePreset['panel'].audit, codeApplicable) &&
      sameSeats(codePreset['panel'].generate, codeApplicable) &&
      panelContainsRoutes(visualPreset) &&
      panelContainsRoutes(codePreset)
    )
      ok(`starter presets convene the full mode-applicable panel (visual=${visualApplicable.length}, code=${codeApplicable.length}) and route no undeclared specialists`);
    else bad('starter preset full-panel contract failed: inspect panel arrays vs the panelMode-derived roster and verifyRouting seats');

    // config.schema.md states the judge counts as hand-typed prose. Those numbers are derived
    // facts (panel = the mode-applicable roster, code = the both-mode subset, total = panel + the
    // synthesizer meta seat); pin each documented phrase to the set it describes so the prose
    // cannot rot. The expected counts are computed, never written as literals here, so this guard
    // cannot itself go stale.
    const schemaMd = readFileSync(join(ENGINE, 'config.schema.md'), 'utf8');
    const panelCount = visualApplicable.length;
    const codeApplicableCount = codeApplicable.length;
    const totalAgentCount = readdirSync(join(ENGINE, 'agents')).filter((f) => f.endsWith('.md')).length;
    const schemaCountClaims = [
      [`ships ${panelCount} panel judges`, 'panel-judge count'],
      [`(${totalAgentCount} agent files total)`, 'total agent-file count'],
      [`visual: all ${panelCount}; code: the ${codeApplicableCount} that work without a rendered surface`, 'per-mode applicable counts'],
      [`convenes all ${codeApplicableCount} code-applicable judges`, 'code-applicable count'],
    ];
    const schemaCountBad = schemaCountClaims.filter(([phrase]) => !schemaMd.includes(phrase ?? ''));
    if (schemaCountBad.length === 0)
      ok(`config.schema.md judge counts match the roster (${panelCount} panel + synthesizer = ${totalAgentCount} files; ${codeApplicableCount} code-applicable)`);
    else
      bad(
        `config.schema.md judge counts have drifted from the roster (panel=${panelCount}, code-applicable=${codeApplicableCount}, total=${totalAgentCount})`,
        `stale phrases: ${schemaCountBad.map(([, label]) => label).join(', ')}`,
      );

    // PARTITION lock (the upgrade over a union-only check). readRoster already covers the WHOLE
    // agents/ roster exactly: it reads every *.md and throws on any file missing or misdeclaring
    // `panelMode`, so its three buckets partition the disk stems with nothing dropped and nothing
    // double-counted. The remaining risk a union check misses is a bucket SWAP (a judge moved from
    // both to visual, or vice versa): that keeps the union identical but changes which mode the
    // seat applies to. Two independent pins now catch it. First, the derived buckets are pinned to
    // the shipped example configs by the per-mode sameSeats() checks above: a swapped seat makes
    // the code preset (which still lists it) disagree with the shrunken bothModeSeats bucket.
    // Second, the config.schema.md per-seat mode TAGS are pinned to the same frontmatter here, so a
    // swap that (wrongly) updated both configs but not the prose is still caught. Each schema line
    // that tags a seat "BOTH modes" or "Visual-only" must agree with that seat's panelMode bucket.
    expectEq(
      'readRoster partitions the full agents/ roster (both + visual + meta covers every stem, once)',
      sortedSet([...bothModeSeats, ...visualOnlySeats, ...nonSeatable]),
      sortedSet(roster.stems),
    );
    // Extract every "- `seat`: ... BOTH modes|Visual-only ..." line from the schema and check the
    // tag against the frontmatter bucket. Not every seat carries an explicit tag (only the ones
    // whose prose states a mode), so this pins the tags that EXIST rather than requiring one per
    // seat; a tag that contradicts the roster is the drift we catch.
    const bothSet = new Set(bothModeSeats);
    const visualSet = new Set(visualOnlySeats);
    /** @type {string[]} */
    const schemaTagBad = [];
    for (const line of schemaMd.split('\n')) {
      const seatMatch = line.match(/^- `([a-z0-9-]+)`:/);
      if (!seatMatch) continue;
      const seat = seatMatch[1] ?? '';
      if (/Visual-only/.test(line) && !visualSet.has(seat))
        schemaTagBad.push(`${seat} tagged Visual-only but panelMode is not visual`);
      if (/BOTH modes/.test(line) && !bothSet.has(seat))
        schemaTagBad.push(`${seat} tagged BOTH modes but panelMode is not both`);
    }
    if (schemaTagBad.length === 0)
      ok('config.schema.md per-seat mode tags (BOTH modes / Visual-only) agree with the panelMode roster');
    else bad('config.schema.md per-seat mode tags disagree with the panelMode roster', schemaTagBad.join('; '));

    // README.md states the same derived counts as flagship prose; pin its phrases to the same
    // computed values (the config.schema.md lock above covers one sibling doc; the front page
    // must not be the one place a roster change can leave stale numbers).
    const readmeMd = readFileSync(join(ENGINE, 'README.md'), 'utf8');
    const readmeCountClaims = [
      [`ships **${panelCount} judge agents**`, 'roster size'],
      [`all ${panelCount} judges`, 'visual panel count'],
      [
        `the ${codeApplicableCount} that don't need a rendered surface. The ${panelCount - codeApplicableCount} that do sit out`,
        'per-mode split',
      ],
      [`convenes all ${panelCount} panel judges`, 'cost-paragraph count'],
    ];
    const readmeCountBad = readmeCountClaims.filter(([phrase]) => !readmeMd.includes(phrase ?? ''));
    if (readmeCountBad.length === 0)
      ok(
        `README.md judge counts match the roster (${panelCount} panel; ${codeApplicableCount} code-applicable)`,
      );
    else
      bad(
        `README.md judge counts have drifted from the roster (panel=${panelCount}, code-applicable=${codeApplicableCount})`,
        `stale phrases: ${readmeCountBad.map(([, label]) => label).join(', ')}`,
      );

    // DEFAULT_GATES single source, proven FUNCTIONALLY (a comment mentioning the constant cannot
    // satisfy this): a consumer with NO gates/verifyGates must bake gateCmd(DEFAULT_GATES) into
    // the worker, the same floor resolveVerdictGates gives verify-gates.
    const noGatesC = scaffold('default-gates', {
      config: { sprint: 'ng', branch: 'ng', mode: 'code', sourceDir: 'src/', paths: STD_PATHS, code: { surfaces: ['cli'] }, panel: { audit: ['software-engineer'], generate: ['software-engineer'] } },
      pkg: { name: 'ng', bin: { ng: './ng.js' } },
      src: { 'src/cli.ts': 'export const run = () => 0;\n' },
    });
    writeBoard(noGatesC.dir, [card('NG-1', ['src/cli.ts'], { verify: 'test', surface: 'cli' })], { sprint: 'ng', branch: 'ng' });
    fixtureClaim(noGatesC.dir, 1, ['NG-1']);
    run('gen-fix-batch generates for a consumer with NO gates configured', 'node', [noGatesC.S('gen-fix-batch.mjs')], noGatesC.dir);
    const ngFix = readFileSync(statePath(noGatesC.dir, 'generated-workflows', 'sprint-fix.js'), 'utf8');
    if (ngFix.includes(`const GATE_CMD = ${JSON.stringify(gateCmd(DEFAULT_GATES))}`))
      ok('an unset gates map bakes gateCmd(DEFAULT_GATES) into the worker (the floor is consumed, not just exported)');
    else bad('the generated GATE_CMD does not come from the DEFAULT_GATES floor');
    // DEFAULT_SPINE single source, proven the same way: with NO verifyRouting and NO
    // panel.verifySpine, a visual card routes to exactly the DEFAULT_SPINE seat. The judges plan
    // is only emitted once the app.url probe passes, so the fixture serves a loopback listener.
    const app = await listenLoopback();
    try {
      const spineC = scaffold('default-spine', {
        config: { sprint: 'ds', branch: 'ds', mode: 'visual', paths: STD_PATHS, app: { url: app.url, surfaces: ['/'], viewports: [{ label: 'd', width: 1 }] }, panel: { audit: ['interface-craftsperson'], generate: ['interface-craftsperson'] } },
      });
      const spineOut = run('verify-judges resolves seats with NO verifyRouting configured', 'node', [spineC.S('verify-judges.mjs'), JSON.stringify({ id: 'SP-1', title: 'tidy spacing', files: ['src/App.tsx'], verify: 'visual' })], spineC.dir);
      let spinePlan;
      try { spinePlan = JSON.parse(spineOut); } catch { spinePlan = null; }
      expectEq('the unconfigured route is exactly the DEFAULT_SPINE seat', (spinePlan?.seats ?? []).map((/** @type {{ seat?: unknown }} */ s) => s.seat), [DEFAULT_SPINE]);
    } finally {
      await app.close();
    }
  });

  // ── plugin manifest + frontmatter parity ───────────────────────────────────────────────
  await block('plugin', () => {
    // Read from the engine (the source of the published plugin), not a consumer copy. The
    // SKILL.md must have a parseable YAML frontmatter fence carrying name + description, and
    // each bundled judge in agents/ must have exactly one name + one description line, or the
    // plugin won't register cleanly. Hand-parse the fence (no YAML dep, matching the engine's
    // node-only stance): the contract here is just well-formed key/value frontmatter.
    /** @param {string} md */
    const frontmatter = (md) => {
      // Normalize CRLF before matching: on a Windows checkout git hands back \r\n line endings,
      // which would defeat the \n-anchored fence regex and report every file as malformed.
      const m = md.replace(/\r\n?/g, '\n').match(/^---\n([\s\S]*?)\n---/);
      if (!m) return null;
      const fence = m[1] ?? ''; // group 1 is always present when the fence matched
      return {
        names: (fence.match(/^name:[ \t]*\S.*$/gm) ?? []).length,
        descriptions: (fence.match(/^description:[ \t]*\S.*$/gm) ?? []).length,
      };
    };
    const skillFm = frontmatter(readFileSync(join(ENGINE, 'skills', 'cc-autopilot', 'SKILL.md'), 'utf8'));
    if (skillFm && skillFm.names === 1 && skillFm.descriptions === 1) ok('skills/cc-autopilot/SKILL.md has parseable YAML frontmatter with exactly one name + one description');
    else bad(`SKILL.md frontmatter is malformed; got ${JSON.stringify(skillFm)} (expected one name + one description)`);
    const agentFiles = readdirSync(join(ENGINE, 'agents')).filter((f) => f.endsWith('.md')).sort();
    const agentBad = [];
    for (const f of agentFiles) {
      const fm = frontmatter(readFileSync(join(ENGINE, 'agents', f), 'utf8'));
      if (!fm || fm.names !== 1 || fm.descriptions !== 1) agentBad.push(`${f}=${JSON.stringify(fm)}`);
    }
    if (agentFiles.length === 23 && agentBad.length === 0)
      ok(`all ${agentFiles.length} agents/*.md have exactly one name + one description in their frontmatter`);
    else bad(`agent frontmatter contract failed (count=${agentFiles.length}, expected 23; offenders: ${agentBad.join(', ') || 'none'})`);

    // VERSION PARITY: package.json and .claude-plugin/plugin.json must be string-equal, so a
    // future version bump must touch both together.
    const pkgVersion = readJson(join(ENGINE, 'package.json'))['version'];
    const claudePluginVersion = readJson(join(ENGINE, '.claude-plugin', 'plugin.json'))['version'];
    if (pkgVersion && pkgVersion === claudePluginVersion)
      ok(`version parity: package.json === .claude-plugin (both "${pkgVersion}")`);
    else bad(`version parity broken: package.json="${pkgVersion}", .claude-plugin="${claudePluginVersion}" (both must be string-equal)`);
    // KEYWORD-SURFACE PARITY: scripts/tags.mjs is the single source of truth for the discovery
    // surfaces; each manifest's keywords must deep-equal its pure projection over TAGS, and the
    // GitHub topics projection must stay at the 20-topic cap.
    expectEq(`package.json keywords deep-equals tags.mjs TAGS (${TAGS.length} canonical)`, readJson(join(ENGINE, 'package.json'))['keywords'], TAGS);
    expectEq(`.claude-plugin/plugin.json keywords deep-equals tags.mjs claudeKeywords() (${claudeKeywords().length})`, readJson(join(ENGINE, '.claude-plugin', 'plugin.json'))['keywords'], claudeKeywords());
    expectEq('tags.mjs topics() is exactly 20 (the GitHub topic cap)', topics().length, 20);
    // DESCRIPTION-SURFACE PARITY: package.json owns the one canonical project description; the
    // plugin manifest, both marketplace entries, and the GitHub About (synced by tags.mjs --gh)
    // are copies. The About once drifted to claim Codex support precisely because nothing pinned
    // the copies, so pin every in-repo copy to the owner and hold the owner under GitHub's
    // 350-char About cap so the printed sync can never be rejected.
    const pkgDescription = readJson(join(ENGINE, 'package.json'))['description'];
    const marketplace = readJson(join(ENGINE, '.claude-plugin', 'marketplace.json'));
    expectEq('.claude-plugin/plugin.json description equals the package.json owner', readJson(join(ENGINE, '.claude-plugin', 'plugin.json'))['description'], pkgDescription);
    expectEq('.claude-plugin/marketplace.json description equals the package.json owner', marketplace['description'], pkgDescription);
    expectEq('.claude-plugin/marketplace.json plugins[0].description equals the package.json owner', marketplace['plugins'][0]['description'], pkgDescription);
    if (typeof pkgDescription === 'string' && pkgDescription.length > 0 && pkgDescription.length <= 350)
      ok(`the description fits GitHub's 350-char About cap (${pkgDescription.length})`);
    else bad(`the description is empty or exceeds GitHub's 350-char About cap (length=${pkgDescription?.length})`);
  });

  // ── reconcile.mjs (the crash reaper) ───────────────────────────────────────────────────
  await block('reaper', () => {
    // A wave that crashed mid-flight leaves cards stuck in claimed/in-progress, a lock with an
    // old {since}, and possibly a kept-files freeze from components it accepted before dying.
    // reconcile resets the card to todo (preserving detail), releases the lock, and clears
    // cursor.keptFiles (the dead wave's uncommitted-keep freeze protects nothing).
    const reconC = scaffold('reconcile', { config: { sprint: 'r', branch: 'r', mode: 'visual', paths: STD_PATHS, app: { url: 'http://x', surfaces: ['/'], viewports: [{ label: 'd', width: 1 }] }, panel: { audit: ['interface-craftsperson'], generate: ['interface-craftsperson'] } } });
    writeBoard(reconC.dir, [{ id: 'STK-1', status: 'in-progress', title: 't', detail: 'keep me' }], {
      sprint: 'r', branch: 'r',
      cursor: { wave: 7, phase: 'fix', note: 'crashed', keptFiles: ['src/x.ts'] },
      locks: [{ cardId: 'STK-1', agent: 'x', since: '2000-01-01T00:00:00.000Z' }],
    });
    run('reconcile.mjs runs against a crashed board', 'node', [reconC.S('reconcile.mjs')], reconC.dir);
    const reconBoard = readJson(statePath(reconC.dir, 'board.json'));
    const stk = reconBoard['cards'].find((/** @type {Card} */ c) => c.id === 'STK-1');
    if (stk?.status === 'todo' && stk.detail === 'keep me') ok('reconcile reset the stuck card to todo (detail preserved)');
    else bad(`reconcile did not reset the stuck card correctly: ${JSON.stringify(stk)}`);
    expectEq('reconcile released the stale lock', reconBoard['locks'] ?? [], []);
    expectEq('reconcile cleared cursor.keptFiles (the dead wave\'s freeze is void)', 'keptFiles' in reconBoard['cursor'], false);

    // reconcile runs ONLY on a confirmed-dead wave (orchestrator.md preflight), so a FRESH lock is
    // NOT a live worker (it is a worker that died recently) and a mid-flight (STUCK) card reset to
    // `todo` must have its lock RELEASED regardless of freshness, or that `todo` card stays locked
    // against its own files and can never be batched (the orphaned-lock deadlock). Two locks here
    // (one fresh, one stale, both on in-flight cards) assert BOTH are reaped.
    const reconC2 = scaffold('reconcile-keep', { config: { sprint: 'r', branch: 'r', mode: 'visual', paths: STD_PATHS, app: { url: 'http://x', surfaces: ['/'], viewports: [{ label: 'd', width: 1 }] }, panel: { audit: ['interface-craftsperson'], generate: ['interface-craftsperson'] } } });
    const freshSince = new Date(Date.now() - 60 * 1000).toISOString(); // 1 min ago: within the 30-min default, yet still reaped (the wave is dead)
    writeBoard(reconC2.dir, [
      { id: 'LIVE-1', status: 'in-progress', title: 'live', detail: 'd' },
      { id: 'OLD-1', status: 'in-progress', title: 'old', detail: 'd' },
    ], {
      sprint: 'r', branch: 'r',
      cursor: { wave: 7, phase: 'fix', note: 'crashed' },
      locks: [
        { cardId: 'LIVE-1', agent: 'live', since: freshSince },
        { cardId: 'OLD-1', agent: 'old', since: '2000-01-01T00:00:00.000Z' },
      ],
    });
    run('reconcile.mjs runs against a board with a fresh + a stale lock on mid-flight cards', 'node', [reconC2.S('reconcile.mjs')], reconC2.dir);
    const reconBoard2 = readJson(statePath(reconC2.dir, 'board.json'));
    const keptIds = (reconBoard2['locks'] ?? []).map((/** @type {Lock} */ l) => l.cardId);
    const live1 = reconBoard2['cards'].find((/** @type {Card} */ c) => c.id === 'LIVE-1');
    if (keptIds.length === 0 && live1?.status === 'todo')
      ok('reconcile RELEASES even a fresh lock on a mid-flight card (the wave is dead, the card is reset to todo, no orphaned lock survives)');
    else bad(`reconcile left an orphaned lock or did not reset the mid-flight card; kept: ${JSON.stringify(reconBoard2['locks'])}, LIVE-1: ${JSON.stringify(live1)}`);
  });

  // ── assert-diff.mjs (the revert backstop) + component-scope snapshots ─────────────────
  await block('backstops', () => {
    // Given a baseline commit and the expected kept file set, assert-diff exits 0 when the tree
    // diff equals the set and exits 1 when it diverges. A git repo with one committed baseline.
    const adDir = join(root, 'assert-diff');
    mkdirSync(join(adDir, 'cc-autopilot'), { recursive: true });
    cpSync(join(ENGINE, 'scripts'), join(adDir, 'cc-autopilot', 'scripts'), { recursive: true });
    writeJson(join(adDir, 'cc-autopilot.config.json'), { sprint: 'a', branch: 'a', mode: 'visual', paths: STD_PATHS, app: { url: 'http://x', surfaces: ['/'], viewports: [{ label: 'd', width: 1 }] }, panel: { audit: ['interface-craftsperson'], generate: ['interface-craftsperson'] } });
    /** @param {string} s */
    const adS = (s) => join(adDir, 'cc-autopilot', 'scripts', s);
    writeFileSync(join(adDir, 'touched.txt'), 'base\n'); // tracked at baseline, so a later edit shows in git diff
    // The shared baseline fixture (init + identity + core.autocrlf off + add -A + commit), which
    // THROWS on failure. The former local wrapper swallowed git errors, so a broken git setup would
    // silently leave no baseline and every assert-diff assertion below would fail for the wrong
    // reason; gitInitCommit surfaces the real failure instead.
    gitInitCommit(adDir);
    writeFileSync(join(adDir, 'touched.txt'), 'edit\n'); // modify the tracked file
    run('assert-diff exits 0 when the tree diff equals the kept set', 'node', [adS('assert-diff.mjs'), 'HEAD', JSON.stringify(['touched.txt'])], adDir);
    runFail('assert-diff exits non-zero when the tree diff diverges from the kept set', 'node', [adS('assert-diff.mjs'), 'HEAD', JSON.stringify(['other.txt'])], adDir);
    // UNTRACKED-RESIDUE REGRESSION GUARD: `git diff` lists only tracked changes, so a brand-new
    // untracked file (residue a reverted card created, that `git restore` can't delete) would be
    // invisible and let unverified work into the commit. assert-diff unions
    // `git ls-files --others --exclude-standard`, so an untracked file not in the kept set must fail.
    writeFileSync(join(adDir, 'untracked-residue.txt'), 'new\n'); // never `git add`ed
    const adUntracked = runFail('assert-diff exits non-zero on an untracked new file outside the kept set', 'node', [adS('assert-diff.mjs'), 'HEAD', JSON.stringify(['touched.txt'])], adDir);
    expectMatch('the untracked residue is named (caught, not committed)', adUntracked.out, /untracked-residue\.txt/);
    rmSync(join(adDir, 'untracked-residue.txt'), { force: true }); // clean up so later assertions see a clean tree
    // SECURITY REGRESSION GUARD: BASE is untrusted, so a crafted `--output=<path>` ref must not be
    // parsed as a git option and write a file. assert-diff's leading-dash guard refuses that shape
    // before git ever runs: the crafted BASE must fail and leave no file behind.
    const adPwn = join(adDir, 'PWNED.txt');
    runFail('assert-diff rejects a leading-dash BASE as a revision', 'node', [adS('assert-diff.mjs'), `--output=${adPwn}`, JSON.stringify([])], adDir);
    expectEq('the crafted --output BASE wrote no file (no arbitrary file write)', existsSync(adPwn), false);

    const scopeState = statePath(adDir);
    captureComponentScope({ repo: adDir, stateDir: scopeState, cardIds: ['SCOPE-1'], ownedFiles: ['touched.txt'] });
    writeFileSync(join(adDir, 'touched.txt'), 'component edit\n');
    const scopedChanges = assertComponentScope({ repo: adDir, stateDir: scopeState, cardIds: ['SCOPE-1'] });
    expectEq('component scope snapshot accepts actual edits within the owned set', scopedChanges, ['touched.txt']);
    captureComponentScope({ repo: adDir, stateDir: scopeState, cardIds: ['SCOPE-1'], ownedFiles: ['touched.txt'] });
    writeFileSync(join(adDir, 'scope-outside.txt'), 'unexpected\n');
    expectThrows(
      'component scope snapshot rejects actual out-of-scope edits',
      () => assertComponentScope({ repo: adDir, stateDir: scopeState, cardIds: ['SCOPE-1'] }),
      /scope-outside\.txt/,
    );
  });
} finally {
  finish();
}
