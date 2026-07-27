#!/usr/bin/env node
// @ts-check
// gen-fix-batch.mjs: inline a wave's batch into sprint-fix.js (board-file handoff).
//
// Workflow scripts can't read files at runtime and `args` isn't threaded, so the batch must
// be a literal in the dispatched script. The tracked workflows/sprint-fix.js is an immutable
// template: each wave the fenced block is spliced into an operational copy under
// <stateDir>/generated-workflows/, and that copy is what gets dispatched.
//
// Flow each wave:
//   1. Manager writes <currentBatch>: { "wave": N, "cardIds": ["CORE-2", ...] }
//   2. node cc-autopilot/scripts/gen-fix-batch.mjs
//   3. Dispatch the generated scriptPath printed by this command.
//
// The script pulls the full card objects from the board (so the dispatched workflow is
// self-contained), validates non-conflicting file scopes (no two cards share a file, the
// contention invariant), and splices the wave and cards literals into the operational copy.

import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { loadEnv, modeOrThrow, clientOrThrow, validateConfigOrExit } from './config.mjs';
import { fail, resolveOrFail } from './cli.mjs';
import { readJSON, assertJsonObject, rewriteFence } from './fs-io.mjs';
import { readBoardStrict, assertWaveInt } from './board-io.mjs';
import { cardIdListProblem, lockedCardIds, sameIdSet } from './wave-state-core.mjs';
import {
  gateCmd,
  IS_HARD_FIX_FN,
  HARD_FIX_MODEL,
  EASY_FIX_MODEL,
  resolveWorkerGates,
  verifyString,
} from './config-core.mjs';
import { ENGINE_ROOT } from './engine.mjs';
import { errorMessage, undialect } from './errors.mjs';
import { validateFixResults, FIX_RESULT_SCHEMA } from './fix-results.mjs';
import {
  COMPONENTS_FN,
  assertComponentsFileDisjoint,
  assertContentionPath,
  connectedComponents,
} from './contention.mjs';

const { CONFIG, BOARD, CURRENT_BATCH, GENERATED_WORKFLOWS } = resolveOrFail(loadEnv);

// ENGINE_ROOT (engine.mjs) is the one owner of the engine-root spelling; deriving it again from
// import.meta.url here would be a second copy of the <engine>/workflows layout fact.
const fixTemplate = join(ENGINE_ROOT, 'workflows', 'sprint-fix.js');
const fixPath = join(GENERATED_WORKFLOWS, 'sprint-fix.js');
mkdirSync(GENERATED_WORKFLOWS, { recursive: true });

// cli.mjs's fail/resolveOrFail own the pointed `✗ ...` + exit-1 failure shape every validation
// step below reports through (shared with gen-panel.mjs), so the message and the exit contract
// have one owner and the two generators cannot drift on the dialect.

// Resolve the client before generating: sprint-fix.js is run by the manager's Workflow tool, a
// claude-code dispatch, so an unsupported config.client must refuse here rather than emit a
// workflow set that implies a dispatch the engine does not have. clientOrThrow maps an absent
// client to the default and throws on anything but claude-code; route the throw through
// resolveOrFail so it reports as the CLI dialect, not a raw stack.
resolveOrFail(clientOrThrow);

/** @typedef {{ wave?: unknown, cardIds?: unknown }} CurrentBatch */
// Both reads run under resolveOrFail, like every other resolution step in this generator: a
// missing/duplicate-id board or an absent current-batch.json (gen-fix-batch run before
// `wave-state.mjs claim` wrote it) throws the cc-autopilot dialect, and a bare top-level call
// would let that throw escape as a raw Node stack instead of the pointed `✗ ...` line the
// generators' contract promises (and the manager parses for).
const board = resolveOrFail(() => readBoardStrict(BOARD));
const batch = /** @type {CurrentBatch} */ (
  resolveOrFail(() => assertJsonObject(readJSON(CURRENT_BATCH), CURRENT_BATCH))
);
// Ids must be present and unique (the clustering path needs it). A Map expresses the keyed lookup
// directly and does not confuse inherited object properties such as `toString` with real card ids.
const byId = new Map(board.cards.map((c) => [c.id, c]));

// Validate `wave` up front: it is interpolated into generated JS below, so a non-integer (or a
// string carrying JS) would be an injection hole or a crash. assertWaveInt owns the rule and its
// throw (board-io.mjs); the clean number is interpolated below. Still `unknown` on CurrentBatch
// (assertWaveInt is the one validator).
const wave = resolveOrFail(() => assertWaveInt(batch.wave, CURRENT_BATCH));

// Validate `config.branch` up front: it is baked into sprint-fix.js as the BRANCH literal below, and
// the worker compares git HEAD against it to confirm it is on the right branch. JSON.stringify(undefined)
// returns the JS value undefined, not the string "undefined", so an absent or blank branch would bake
// the literal `const BRANCH = undefined`: the worker then compares HEAD against undefined and always
// reports the wrong branch. The branch is required (silently defaulting could dispatch onto the wrong
// branch), so fail loud here.
if (typeof CONFIG.branch !== 'string' || CONFIG.branch.trim() === '') {
  fail(
    `config.branch must be a non-empty string (it is baked into sprint-fix.js as the BRANCH the fix worker dispatches onto), got ${JSON.stringify(CONFIG.branch)}. Set it in cc-autopilot.config.json.`,
  );
}

const rawCardIds = batch.cardIds ?? [];
// The id-list rule is wave-state-core.mjs's cardIdListProblem (the id-set vocabulary owner);
// the two failure classes keep their own message here.
const idsProblem = cardIdListProblem(rawCardIds);
if (idsProblem === 'shape') {
  // 'shape' fires for all three malformed forms cardIdListProblem rejects: a missing/non-array
  // cardIds, a present-but-empty array, and an array with a non-string element. Name all three so
  // the message is not literally false when the array is present but empty or mistyped.
  fail(
    `${CURRENT_BATCH} needs a non-empty cardIds array of strings. Write { "wave": N, "cardIds": ["id", ...] } first.`,
  );
}
const cardIds = /** @type {string[]} */ (rawCardIds);
if (idsProblem === 'duplicate') {
  fail(`${CURRENT_BATCH} has duplicate cardIds. List each card exactly once.`);
}
const missing = cardIds.filter((id) => !byId.has(id));
if (missing.length) {
  fail(`batch references unknown card ids: ${missing.join(', ')}`);
}

// Reader-side claim invariant: the batch is a durable handoff from `wave-state.mjs claim`, which
// locks exactly this component on the board. A batch whose cardIds do NOT match the board's current
// locks is stale residue (a rolled-back or crashed claim, a hand-edited batch), and dispatching it
// would fix a phantom component the board never locked. `claim` writes the board lock and this batch
// file as one transaction, so the two must agree; when they don't, refuse and point at the repair
// door (re-claim, or reconcile a dead wave) rather than baking a dispatch off stale state. This is
// the generator-side mirror of wave-state-core.mjs assertLockedComponent.
const lockedIds = lockedCardIds(board);
if (!sameIdSet(lockedIds, cardIds)) {
  fail(
    `${CURRENT_BATCH} cardIds [${[...cardIds].join(', ')}] do not match the board's locked component ` +
      `[${lockedIds.join(', ') || '(none)'}]; this batch is stale (a rolled-back or crashed claim). ` +
      `Re-run \`wave-state.mjs claim\` for the component you want, or reconcile.mjs if the wave is dead, ` +
      `before regenerating.`,
  );
}

const cards = cardIds.map((id) => {
  const c = byId.get(id);
  if (!c) throw new Error(`cc-autopilot: batch card ${id} disappeared after validation.`);
  // A non-string `files` entry has no contention key; dropping it silently would shrink the
  // card's sole-writer scope and could fuse or split components wrongly. Refuse loudly, naming
  // the card and the index to repair on the board.
  const rawFiles = Array.isArray(c.files) ? c.files : [];
  for (const [index, f] of rawFiles.entries()) {
    if (typeof f !== 'string')
      fail(
        `card ${id} files[${index}] is not a string (got ${typeof f}); repair the board entry before batching.`,
      );
  }
  return {
    id,
    severity: c.severity,
    kind: c.kind,
    surface: c.surface,
    title: c.title,
    detail: c.detail,
    files: /** @type {string[]} */ (rawFiles),
    verify: c.verify,
  };
});

// A card with no `files` is a contention hole. It can't be assigned to a file-disjoint
// component, so a sole-writer guarantee is meaningless for it. Catch it before dispatch.
const scopeless = cards.filter((c) => !c.files?.length);
if (scopeless.length) {
  fail(
    `these cards have an empty \`files\` scope (no contention key): ${scopeless.map((c) => c.id).join(', ')}. Add their file scope on the board before batching.`,
  );
}

// Exact repository-relative files are the only reliable contention keys. Collect every invalid
// scope so the owner can repair the whole batch in one pass.
const badScopes = cards.flatMap((c) =>
  (c.files ?? []).flatMap((/** @type {string} */ f) => {
    try {
      assertContentionPath(f, `card scope`);
      return [];
    } catch (e) {
      return [`${c.id} → ${f}: ${undialect(errorMessage(e))}`];
    }
  }),
);
if (badScopes.length) {
  fail(
    `these card file scopes are not reliable contention keys (a glob, directory, absolute/rooted/drive-prefixed, backslash, '..'-bearing, or dots-only-segment scope):\n  ${badScopes.join(
      '\n  ',
    )}\nUse exact repo-relative file paths on the board before batching.`,
  );
}

// Cards connected by shared files form one sole-writer component. contention.mjs also provides the
// self-contained source embedded in sprint-fix.js, so engine and workflow grouping stay identical.
const componentCards = connectedComponents(cards);
const components = componentCards.map((comp) => comp.map((c) => c.id));

// Verify the output invariant independently before dispatching agents: the union-find already
// guarantees cross-component file disjointness by construction, so contention.mjs's
// assertComponentsFileDisjoint only catches a regression in that guarantee (two sole-writer
// agents colliding on one file); it never re-derives the grouping.
resolveOrFail(() => assertComponentsFileDisjoint(componentCards));

// Verification is honest only when the working tree contains kept work from earlier components
// plus ONE unverified component. The workflow cannot pause midway and hand control back to the manager,
// so a generated dispatch must contain exactly one connected component. Accepting several here
// would let sprint-fix.js edit all of them before the manager verifies the first, making a later
// component part of an earlier component's verdict. Report the computed grouping so the manager
// can split currentBatch without re-deriving contention.
if (componentCards.length !== 1) {
  console.error(
    `✗ current batch contains ${cards.length} cards in ${componentCards.length} file-disjoint components. ` +
      'Dispatch and verify exactly one component at a time.',
  );
  for (const [index, ids] of components.entries())
    console.error(`  component ${index + 1}: ${ids.join(', ')}`);
  console.error('Rewrite currentBatch with one listed component, regenerate, dispatch, and verify it before the next component.');
  process.exit(1);
}

// Inject the project-specific BRANCH + BAR + gate commands + the shared components()
// function alongside the batch (the same reason the batch is inlined: `args` isn't
// threaded into workflow scripts and the script can't read config or import at run time).
// GATE_CMD is the resolved command, not the raw GATES map plus a hand-copied join in the
// workflow: config-core.mjs gateCmd() is the single owner of the `a && b && c` join the verify
// verdict must match, so its output is baked here, leaving no re-derivation to drift in the
// un-importable workflow. The gate map it joins comes from resolveWorkerGates(CONFIG), the
// worker-side owner (config-core.mjs), which shares DEFAULT_GATES with the verdict's floor
// (resolveVerdictGates: verifyGates ?? gates ?? DEFAULT_GATES), so the worker's gates and the
// verdict's gates cannot diverge.
// validateConfigOrExit (config.mjs, shared with gen-panel.mjs) type-checks EVERY config field
// before baking: a non-string bar/codeRules/sprint/branch (etc.) would JSON.stringify to a valid
// literal so generation would exit 0 yet the worker prompt renders '[object Object]'.
// (Branch's non-empty check stays above; this is the present-but-wrong-type gate.)
validateConfigOrExit(CONFIG);

// Injection safety: every value below is baked via JSON.stringify, which emits a DOUBLE-QUOTED JS
// string literal. That is load-bearing: inside `"..."` a backtick, a `${...}`, and a stray quote
// are all inert (JSON escapes the quote/backslash/newline), so no card text or config string can
// break out of its literal or inject code into the generated workflow. (A box-drawing fence
// marker inside a value is inert too: the splice writes the tracked template's content to the
// distinct operational copy no regeneration ever re-reads.) If a value here is ever baked
// unquoted (raw interpolation), this guarantee is void. Keep everything going through
// JSON.stringify.
// The per-mode "a fix is not real unless..." reminder, resolved at bake time like every other
// per-mode wording (gen-panel.mjs owns ENV and the FOCUS strings the same way): the template
// interpolates the baked const, so the fork lives here instead of as a MODE ternary inside the
// un-importable workflow, and no MODE value needs baking at all.
const FIX_REALITY =
  resolveOrFail(modeOrThrow) === 'code'
    ? 'A code fix is not real unless the gate suite proves it: wire the caller, never a dormant export.'
    : 'A visual fix is not real unless it RENDERS (wire the caller + add the CSS; never a dormant prop).';

const cfgBlock =
  `const BRANCH = ${JSON.stringify(CONFIG.branch)}\n` +
  `const BAR = ${JSON.stringify(CONFIG.bar ?? '')}\n` +
  `const CODE_RULES = ${JSON.stringify(CONFIG.codeRules ?? '')}\n` +
  `const GATE_CMD = ${JSON.stringify(gateCmd(resolveWorkerGates(CONFIG)))}\n` +
  `const SPRINT_LABEL = ${JSON.stringify(CONFIG.sprint ?? 'quality-review')}\n` +
  `const FIX_REALITY = ${JSON.stringify(FIX_REALITY)}\n` +
  // The fix model tiers derive from config-core.mjs, the model-tier owner beside IS_HARD_FIX_FN:
  // baked so the template's hard/easy dispatch requests the owner's tier names, never hand-spelled
  // model literals that drift from the routing policy they pair with.
  `const HARD_FIX_MODEL = ${JSON.stringify(HARD_FIX_MODEL)}\n` +
  `const EASY_FIX_MODEL = ${JSON.stringify(EASY_FIX_MODEL)}\n` +
  // Bake config-core.mjs verifyString via .toString() (same mechanism as COMPONENTS_FN): the workflow
  // can't import, and this is the single owner of the verify string|array→string coercion the
  // worker's `hard` check runs, so baking it keeps the worker in lockstep with verify-judges.mjs.
  `const verifyString = ${verifyString.toString()}\n` +
  // The hard-fix model router, baked from config-core.mjs's IS_HARD_FIX_FN (a source string, not
  // a .toString(): the floor is a named constant a live function would capture as a free variable
  // its stringified copy loses). One owner for the routing rule the template's runComponent calls,
  // the orchestrator.md prose, and the selftest fixture.
  `${IS_HARD_FIX_FN}\n` +
  // FIX_RESULT is fix-results.mjs's FIX_RESULT_SCHEMA, the single owner of the fix-result shape:
  // the worker's output schema AND the embedded validateFixResults (which reads its status enum
  // and key sets from this object by the name FIX_RESULT) both bind to this baked const, so the
  // shape the worker is shown and the checks its result must pass cannot drift. It must be baked
  // BEFORE validateFixResults, whose body references it.
  `const FIX_RESULT = ${JSON.stringify(FIX_RESULT_SCHEMA)}\n` +
  `const validateFixResults = ${validateFixResults.toString()}\n` +
  `${COMPONENTS_FN}\n`;
const blockBody = `${cfgBlock}const WAVE = ${JSON.stringify(wave)}\nconst CARDS = ${JSON.stringify(cards, null, 2)}`;

const OPEN = '// ╔═══ BATCH (regenerated each wave by gen-fix-batch.mjs; do not hand-edit) ═══╗';
const CLOSE = '// ╚════════════════════════════════════════════════════════════════════════════╝';

// A fence marker quoted inside a card's text or a config value is INERT here: this splices the
// tracked TEMPLATE's fence and writes the result to the distinct operational copy under
// GENERATED_WORKFLOWS, which no regeneration ever re-reads (the next run reads the immutable
// template again), so the baked marker sits harmlessly inside a JS string literal. A card ABOUT
// the generator may therefore quote the marker lines verbatim; only a hand-edited TEMPLATE with
// duplicated markers is a real hazard, and rewriteFence's own source-side duplicate-marker
// guards refuse that.
resolveOrFail(() => rewriteFence(fixTemplate, OPEN, CLOSE, blockBody, 'sprint-fix.js', fixPath));

console.log(`✓ inlined wave ${wave} batch into sprint-fix.js: ${cardIds.join(', ')}`);
// Singular by construction: the exactly-one-component guard above already exited on any other
// count, so a plural summary here would misread as a multi-component dispatch being possible.
console.log(
  `  ${cards.length} cards → 1 file-disjoint component (one sole-writer agent): [${(components[0] ?? []).join(', ')}]`,
);
console.log(
  `  dispatch with: Workflow({ scriptPath: '${fixPath}' })`,
);
