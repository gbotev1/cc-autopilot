// @ts-check
export const meta = {
  name: 'sprint-fix',
  description:
    'Internal phase, dispatched by the manager during a wave; not run directly. cc-autopilot FIX phase (single-tree model). Each connected component is one sole-writer agent editing the REAL tree on HEAD, cards sequential within. Components run one at a time (no worktrees, since the board already guarantees file-disjoint components). NO dev server, NO browser. Verify is a SEPARATE per-card phase the manager runs post-fix on the single running app.',
  phases: [
    {
      title: 'Fix',
      detail: 'one sole-writer agent per component, editing the real tree on HEAD, sequential',
    },
  ],
};

// ════════════════════════════════════════════════════════════════════════════
// BOARD-FILE HANDOFF (read cc-autopilot/orchestrator.md first)
//
// `args` is not threaded into workflow scripts here, so the batch
// (and the project config: BRANCH/BAR/GATE_CMD) can't be passed at call time. The
// manager generates an operational copy under <stateDir>/generated-workflows/ each wave from the
// consumer's config + board, then dispatches that printed scriptPath. This tracked file is a template.
//
// Regen each wave (Bash, AFTER writing <currentBatch>):
//   node cc-autopilot/scripts/gen-fix-batch.mjs
//
// currentBatch shape: { wave: N, cardIds: ["CORE-2", ...] }
//
// ── SINGLE-TREE MODEL ────────────────────────────────────────────────────────
// Workers edit the one real working tree on the live HEAD. The batcher guarantees that
// distinct components share no files, so file collisions are impossible by construction
// (gen-fix-batch.mjs hard-fails if two components share a file). Because the agents share one
// filesystem, components run sequentially here (one sole writer at a time); cards within a
// component are sequential too. The manager then verifies each card using the configured mode's
// verdict source (orchestrator §6).
// ════════════════════════════════════════════════════════════════════════════

// ╔═══ BATCH (regenerated each wave by gen-fix-batch.mjs; do not hand-edit) ═══╗
// PLACEHOLDER: empty batch. The manager regenerates this block each wave from your
// cc-autopilot.config.json + the board:  node cc-autopilot/scripts/gen-fix-batch.mjs
const BRANCH = "quality-review"
const BAR = ""
const CODE_RULES = ""
const GATE_CMD = "npm run build && npm run lint && npm test"
const SPRINT_LABEL = "quality-review"
const FIX_REALITY = "PLACEHOLDER: gen-fix-batch.mjs bakes the per-mode fix-reality reminder here."
const HARD_FIX_MODEL = "opus"
const EASY_FIX_MODEL = "sonnet"
/**
 * @param {string | string[] | undefined} verify
 * @param {string} [fallback]
 * @returns {string}
 */
const verifyString = (verify, fallback = 'visual') =>
  typeof verify === 'string' ? verify : Array.isArray(verify) ? verify.join(' ') : fallback
/** @param {Card[]} _cards @param {unknown} _value @returns {FixResult[]} */
function validateFixResults(_cards, _value) {
  throw new Error('sprint-fix.js: validateFixResults() not generated; run gen-fix-batch.mjs first')
}
/**
 * @param {Card[]} _cards
 * @returns {Card[][]}
 */
function components(_cards) {
  throw new Error('sprint-fix.js: components() not generated; run gen-fix-batch.mjs first')
}
/** @param {Card} _card @param {string} _verifyStr @returns {boolean} */
function isHardFix(_card, _verifyStr) {
  throw new Error('sprint-fix.js: isHardFix() not generated; run gen-fix-batch.mjs first')
}
// PLACEHOLDER mirror of fix-results.mjs FIX_RESULT_SCHEMA (the single source, sharing its status
// enum and required keys with validateFixResults); gen-fix-batch.mjs bakes the real schema here.
const FIX_RESULT = {
  type: 'object',
  required: ['cardId', 'status', 'summary', 'filesTouched', 'symbols'],
  properties: {
    cardId: { type: 'string' },
    status: { type: 'string', enum: ['fixed', 'blocked', 'wontfix'] },
    summary: { type: 'string' },
    filesTouched: { type: 'array', items: { type: 'string' } },
    symbols: {
      type: 'array',
      items: { type: 'string' },
      description:
        'the NEW selectors/exports/identifiers this card adds, so the manager can grep the tree to confirm the change is WIRED (a green build does not mean a feature renders)',
    },
    needsFiles: {
      type: 'array',
      items: { type: 'string' },
      description: 'files OUTSIDE scope the fix needed; do NOT edit them',
    },
  },
}
const WAVE = 0
/** @type {Card[]} */
const CARDS = []
// ╚════════════════════════════════════════════════════════════════════════════╝

phase('Fix');

if (CARDS.length === 0) {
  /** @type {FixWorkflowResult} */
  const empty = {
    mode: 'fix',
    wave: WAVE,
    results: [],
    note: 'No batch inlined. Write the currentBatch file then run node cc-autopilot/scripts/gen-fix-batch.mjs before dispatching.',
  };
  void empty; // referenced by the workflow wrapper's top-level return below
  // @ts-expect-error top-level return is legal in the workflow-engine wrapper
  return empty;
}

// `components()` is generated from scripts/contention.mjs, the same implementation used by the
// batcher's pre-dispatch report.
const comps = components(CARDS);
if (comps.length !== 1) {
  throw new Error(
    `sprint-fix.js: expected exactly one file-connected component, got ${comps.length}; regenerate with one component`,
  );
}
// GATE_CMD (fenced block above) is the resolved gate pipeline (`a && b && c`), baked by
// gen-fix-batch.mjs from config-core.mjs's shared gateCmd(): the same join verify-gates.mjs runs,
// so when verifyGates is unset the verify verdict re-runs the byte-identical command (an authored
// verifyGates makes the verdict run a stricter/leaner set by design). No re-derivation or alias
// here (the workflow can't import); the single owner is config-core.mjs and the worker prompt
// below interpolates the baked const directly.

// The "a fix is not real unless..." reminder (FIX_REALITY, fenced block above) is
// mode-conditional: visual fixes must render on the running app; code fixes must be proven by
// the gate suite. gen-fix-batch.mjs owns that fork and bakes the resolved wording, the same way
// gen-panel.mjs owns ENV and the FOCUS strings; no MODE value reaches this template.

// A component's model is explicit, never inherited: the hard tier if any card is hard (a
// panel-tagged verify at ANY severity, since a panel verdict convenes judges; or a high-sev
// multi-file/task card), else the easy tier for a cheap mechanical run. The hard policy itself is
// isHardFix, and the two tier names are HARD_FIX_MODEL/EASY_FIX_MODEL, all baked into the fenced
// block from config-core.mjs (the single owner of the routing rule, its file floor, and the tier
// vocabulary, which orchestrator.md's prose is selftest-pinned to), so tuning the boundary or a
// tier is one edit there, never a drift between this template, the manual, and the tests.
// Requesting the tier by name (not omitting model) guarantees the quality tier no
// matter what model the manager's session runs on.
/**
 * @param {Card[]} comp
 * @returns {Promise<FixResult[]>}
 */
async function runComponent(comp) {
  const files = [...new Set(comp.flatMap((c) => /** @type {string[]} */ (c.files ?? [])))];
  // verifyString (baked from config-core.mjs by gen-fix-batch, the single owner shared with
  // verify-judges) collapses a string|array verify to a string; fallback '' so a missing verify
  // simply doesn't match 'panel'. Keeps the worker in lockstep with the router.
  const hard = comp.some((c) => isHardFix(c, verifyString(c.verify, '')));
  const cardList = comp
    .map(
      (c) =>
        `• CARD ${c.id} [${c.severity}/${c.kind}]: ${c.title}\n  ${c.detail}\n  Surface: ${c.surface}`,
    )
    .join('\n\n');
  /** @type {{ cards?: unknown }} */
  const reply = await agent(
    `You are a focused implementation worker on the ${SPRINT_LABEL} sprint. You edit the ONE real working tree (NOT a worktree) on the live branch tip. You OWN this set of files and will fix the cards below, ONE AT A TIME, as the sole writer (no other agent touches these files this wave).

STEP 1, CONFIRM YOU ARE ON HEAD: run \`git rev-parse --abbrev-ref HEAD\`. It must be ${BRANCH}. You are already on the live tip (no worktree, no stale base, no reset needed). Build on CURRENT code (prior sprint waves already exist; do NOT rebuild anything already present). If a file already implements a card, that card is already done; report it (status:fixed, summary "already on HEAD"), don't rebuild.

STEP 2, for EACH card, make ADDITIVE, surgical edits to the exact symbol/selector it names. NEVER rewrite a whole file/component. If you need a file NOT in your owned scope, STOP that card and report it in needsFiles (do not edit it). If a card has a 'WAVE N CRITIQUE/FAIL/NOTE' section, that is prior feedback; address it.

YOUR OWNED FILES (the ONLY files you may edit): ${files.join(', ')}

CARDS (do them in order, sole writer):
${cardList}

THE BAR: ${BAR}

DO NOT start a dev server. DO NOT use chrome/browser tools; visual verification is a separate phase the manager runs on the shared server. DO NOT commit (the manager commits the wave). Your job is the code edits + self-checks ONLY.
Rules: match surrounding idiom; ${CODE_RULES || "follow the repo's existing conventions (no one-off values)"}; after your edits run \`${GATE_CMD}\` and keep them green (a red suite is a FAIL, so update any test your change breaks); extend a colocated test when behavior changes. ${FIX_REALITY} For EACH card, in \`symbols\` list the NEW selectors/exports/identifiers it adds so the manager can grep-confirm it is wired. Do NOT write a reported symbol's name in a comment: the WIRED gate counts textual references, so a comment mention would fake the wiring. Return ONE result object PER CARD in a top-level array.`,
    {
      label: `fix:${comp.map((c) => c.id).join('+')}`,
      phase: 'Fix',
      schema: {
        type: 'object',
        required: ['cards'],
        properties: { cards: { type: 'array', items: FIX_RESULT } },
      },
      agentType: 'general-purpose',
      model: hard ? HARD_FIX_MODEL : EASY_FIX_MODEL,
    },
  );
  return validateFixResults(comp, reply.cards);
}

const component = comps[0];
if (!component) throw new Error('sprint-fix.js: generated component is missing');
const results = await runComponent(component);

/** @type {FixWorkflowResult} */
const result = { mode: 'fix', wave: WAVE, results };
void result; // referenced by the workflow wrapper's top-level return below
// @ts-expect-error top-level return is legal in the workflow-engine wrapper
return result;
