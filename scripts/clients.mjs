// @ts-check
// clients.mjs: the single source for client-specific facts. Side-effect-free.
//
// claude-code is the single supported client. Consumers import every client fact from here,
// so the engine scripts stay free of client-specific wording.

import { join } from 'node:path';
import { DEFAULT_CLIENT } from './config-core.mjs';
import { VENDORED_ENGINE_DIRNAME } from './engine.mjs';
import { codedError } from './errors.mjs';

// The chrome-devtools observation sentence both visual paragraphs below share (the wording that
// drives the chrome-devtools MCP), factored so the two exports cannot drift on it.
/** @param {string} viewports @returns {string} */
const lookAtRunningApp = (viewports) =>
  `Do NOT start a server. Use the chrome-devtools tools to LOOK at the running app at ${viewports}.`;

// The visual-mode environment paragraph gen-panel.buildEnv() bakes into the generated panel
// workflows.
/** @param {{ app: string, viewports: string }} args */
export const observeBrowser = ({ app, viewports }) =>
  `The project is available at ${app} in a representative state. ` + lookAtRunningApp(viewports);

// The per-card verify variant verify-judges.mjs builds into each emitted judge prompt: the same
// client wording, minus the representative-state clause, which describes the seeded panel sweep
// rather than a single card's post-fix surface.
/** @param {{ app: string, viewports: string }} args */
export const observeBrowserVerify = ({ app, viewports }) =>
  `The app under verify is running at ${app}. ` + lookAtRunningApp(viewports);

// The engine-roster candidates, most-preferred first: the consumer's VENDORED engine roster
// (the copy that actually drives the sprint) over the running package's own agents/. The two
// differ only for the registry-installed bins, which execute from the npx cache and would
// otherwise judge seats against a roster version the consumer never vendored. Pure facts (this
// module does no I/O): a preferring consumer (check-config.mjs's readNonSeatable) picks the
// first candidate that exists; agentResolution.dirs below reads both additively.
/** @param {{ engineRoot: string, repo: string }} args @returns {[preferred: string, fallback: string]} */
export const engineRosterDirs = ({ engineRoot, repo }) => [
  join(repo, VENDORED_ENGINE_DIRNAME, 'agents'),
  join(engineRoot, 'agents'),
];

// The consumer's local agent-override dir: a repo .claude/agents/<seat>.md is both a resolvable
// seat file (agentResolution.dirs below) and the one consumer location whose agents register by
// BARE stem in the session registry (seatAgentType below), so the spelling is owned here once.
/** @param {string} repo @returns {string} */
export const repoAgentOverridesDir = (repo) => join(repo, '.claude', 'agents');

// Seats resolve to .md agent files in the engine's bundled agents/ and the consumer's
// .claude/agents/, plus the four Claude built-in agent names. A config panel seat is the
// agents/*.md filename stem, so the seat name matches the on-disk file verbatim.
/** @type {AgentResolution} */
export const agentResolution = Object.freeze({
  ext: '.md',
  builtins: Object.freeze(['general-purpose', 'claude', 'Explore', 'Plan']),
  dirs: (/** @type {{ engineRoot: string, repo: string }} */ { engineRoot, repo }) => [
    // The running package's own roster, the consumer's VENDORED engine roster (both spelled by
    // engineRosterDirs above, which owns the vendored-over-package rationale), and the consumer's
    // local overrides. All are read ADDITIVELY here (no preference), in this printed order.
    // Deduped so the vendored invocation (engineRoot IS <repo>/cc-autopilot) lists each dir once.
    ...new Set([
      join(engineRoot, 'agents'),
      ...engineRosterDirs({ engineRoot, repo }),
      repoAgentOverridesDir(repo),
    ]),
  ],
});

// ── Seat name vs dispatch type ─────────────────────────────────────────────────────────
// A config seat is an agents/*.md filename stem, and it stays the bare stem EVERYWHERE the engine
// persists or prints it (config, board, receipts, prompts, labels). But the session's AGENT
// REGISTRY is namespaced: an agent shipped by the installed plugin registers as
// `cc-autopilot:<stem>`, while a consumer's .claude/agents/*.md and the runtime built-ins register
// by bare stem. Dispatching a bundled judge by its bare stem therefore fails with "agent type not
// found" in every plugin-installed session (the live-install class this fix came from), so the
// namespace is applied ONLY at the dispatch seams that emit a subagent_type (gen-panel's baked
// workflow map, verify-judges' printed plans). A repo-local override wins bare: a consumer who
// shadows a bundled judge with their own .claude/agents/<seat>.md gets THEIR file dispatched.
// Pure: the caller supplies the override fact (roster.mjs seatAgentTypes owns that existsSync).
const PLUGIN_AGENT_PREFIX = 'cc-autopilot:';
/** @param {{ seat: string, repoOverride: boolean }} args @returns {string} */
export const seatAgentType = ({ seat, repoOverride }) =>
  repoOverride || agentResolution.builtins.includes(seat) ? seat : PLUGIN_AGENT_PREFIX + seat;

// The printed next-steps text (init.mjs's success summary).
export const onboarding = Object.freeze({
  // Step 1 of the printed next steps: install the plugin that ships the judge agents + skill.
  step1: `  1. Install the plugin (it ships the judge agents + the /cc-autopilot skill, which
     init does NOT copy). If you have not already:
       /plugin marketplace add gbotev1/cc-autopilot   (then install the cc-autopilot plugin)`,
});

// Pure declared-or-default-or-throw client resolution: config.client, or DEFAULT_CLIENT when
// absent, or a typed throw (CLIENT_UNRESOLVED) on anything else. No I/O, no detection (a client
// is an owner choice, never inferred). config.mjs's clientOrThrow delegates here, so the
// resolution and its dialect errors live here, callable without a configured repo.
/** @param {Config|null|undefined} config @returns {ClientName} */
export function resolveClientName(config) {
  const c = config?.client ?? DEFAULT_CLIENT;
  if (c === DEFAULT_CLIENT) return c;
  if (c === 'codex')
    throw codedError(
      'cc-autopilot: config.client "codex" is not supported: Codex client support was removed ' +
        `before the first public release, so no released version carries it (the single ` +
        `supported client is "${DEFAULT_CLIENT}"). Set client to "${DEFAULT_CLIENT}".`,
      'CLIENT_UNRESOLVED',
    );
  throw codedError(
    `cc-autopilot: config.client "${c}" is unknown; the single supported client is "${DEFAULT_CLIENT}".`,
    'CLIENT_UNRESOLVED',
  );
}
