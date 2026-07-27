// @ts-check
// roster.mjs: the single owner of the panel roster's per-agent role facts, and of the
// seat-resolution check built on them (seatProblems below). Importing this module performs I/O
// ONLY when a reader calls readRoster(dir) or seatProblems(); the parsing helpers are pure.
//
// Each agents/*.md file declares its own role in frontmatter via one key, panelMode, so the
// judge-vs-meta distinction and the code-vs-visual partition are OWNED by the agent file, not
// hand-mirrored in the doctor, the selftest, the example configs, and the schema prose. Add an
// agent file with a panelMode line and it slots into the right bucket everywhere with no other
// edit; misfile one and the selftest's partition lock names the seat.
//
//   panelMode: both    a panel judge applicable in BOTH code and visual mode (reads source
//                      and needs no rendered surface).
//   panelMode: visual  a panel judge applicable in VISUAL mode only (needs a rendered
//                      surface: render, layout, a11y, i18n, and so on).
//   panelMode: meta    a non-seatable META agent (the synthesizer): it ships in agents/ so it
//                      resolves on disk, but it is NOT a panel judge and must never seat.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  agentResolution,
  engineRosterDirs,
  repoAgentOverridesDir,
  seatAgentType,
} from './clients.mjs';
import { codedError } from './errors.mjs';

// The frontmatter key each agent uses to declare its role, and its accepted values. Module-local:
// consumers read the roster through the exports below (the doctor via readRoster; the selftest via
// readRoster and applicableSeats), never these internals.
const ROLE_KEY = 'panelMode';
const ROLE_BOTH = 'both';
const ROLE_VISUAL = 'visual';
const ROLE_META = 'meta';
const ROLE_VALUES = new Set([ROLE_BOTH, ROLE_VISUAL, ROLE_META]);

// Parse a `key: value` out of a markdown YAML frontmatter fence, hand-rolled (no YAML dep, matching
// the engine's node-only stance). Normalize CRLF first: a Windows checkout hands back \r\n, which
// would defeat the \n-anchored fence regex. Returns the trimmed first value for `key`, or null when
// the fence or the key is absent. The contract here is just a well-formed single-line key: value.
/** @param {string} md @param {string} key @returns {string|null} */
const frontmatterValue = (md, key) => {
  const fence = md.replace(/\r\n?/g, '\n').match(/^---\n([\s\S]*?)\n---/);
  if (!fence) return null;
  const line = (fence[1] ?? '').match(new RegExp(`^${key}:[ \\t]*(\\S.*)$`, 'm'));
  return line ? (line[1] ?? '').trim() : null;
};

// Read every agents/*.md in `dir` and partition the stems by their declared panelMode. Throws a
// coded error (naming the offending file) when an agent omits panelMode or declares a value outside
// {both, visual, meta}, so a new or edited agent file cannot silently fall out of the roster. This
// is the single derivation the doctor and the selftest both consume; nothing downstream re-lists a
// seat by hand.
/** @param {string} agentsDir @returns {{ bothModeSeats: string[], visualOnlySeats: string[], nonSeatable: string[], stems: string[] }} */
export const readRoster = (agentsDir) => {
  const stems = readdirSync(agentsDir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => f.slice(0, -'.md'.length))
    .sort();
  /** @type {string[]} */ const bothModeSeats = [];
  /** @type {string[]} */ const visualOnlySeats = [];
  /** @type {string[]} */ const nonSeatable = [];
  for (const stem of stems) {
    const role = frontmatterValue(readFileSync(join(agentsDir, `${stem}.md`), 'utf8'), ROLE_KEY);
    if (role === null)
      throw codedError(
        `agents/${stem}.md is missing its "${ROLE_KEY}:" frontmatter line (one of ${[...ROLE_VALUES].join(', ')}); every agent must declare its roster role.`,
        'ROSTER_ROLE_MISSING',
      );
    if (!ROLE_VALUES.has(role))
      throw codedError(
        `agents/${stem}.md declares ${ROLE_KEY}: "${role}", not one of ${[...ROLE_VALUES].join(', ')}.`,
        'ROSTER_ROLE_INVALID',
      );
    if (role === ROLE_META) nonSeatable.push(stem);
    else if (role === ROLE_VISUAL) visualOnlySeats.push(stem);
    else bothModeSeats.push(stem);
  }
  return { bothModeSeats, visualOnlySeats, nonSeatable, stems };
};

// The seat-resolution check, owned here beside the roster facts it derives from: does every
// configured seat resolve to a real agent, and is none of them a non-seatable meta agent? Two
// consumers, one spelling (the dual-enforcement precedent of the stateDir containment rule):
// check-config.mjs (the doctor) runs it at preflight over the panel AND verifyRouting seat sets,
// and gen-panel.mjs runs it again at bake time per panel side, so a skipped doctor still refuses
// a phantom or meta seat at generation instead of an Opus wave failing mid-run on it. The facts
// come from clients.mjs (agentResolution: the additive agent dirs, the file extension, the
// runtime built-ins; engineRosterDirs: the vendored-over-package roster preference) and from
// readRoster above (the panelMode: meta set: those agents ship in agents/, so the readdir ADDS
// them to the known set and existence alone would wave them through). The roster read degrades
// to an empty meta set when the dir is absent or a file is malformed, and a missing agent-dir
// tree degrades the existence check to `noAgentDirsWarning` (resolution is then unknowable, not
// proven wrong), so each caller warns instead of failing there.
//
// `seatNoun` and `where` keep the two callers' message dialects on one spelling: the noun opens
// the no-matching-agent problem ("panel seat" / "verifyRouting seat"), and `where` names the
// config key the non-seatable refusal points at. `unresolvable` echoes the seats that drew a
// no-matching-agent problem, so the doctor's panel-membership warn can skip exactly those.
/**
 * @param {{ engineRoot: string, repo: string, seats: Iterable<string>, seatNoun: string, where: string }} args
 * @returns {{ problems: string[], unresolvable: Set<string>, noAgentDirsWarning: string | null }}
 */
export const seatProblems = ({ engineRoot, repo, seats, seatNoun, where }) => {
  const { ext, builtins, dirs } = agentResolution;
  const agentDirs = dirs({ engineRoot, repo });
  const known = new Set(builtins);
  let anyAgentsDir = false;
  for (const dir of agentDirs) {
    if (!existsSync(dir)) continue;
    anyAgentsDir = true;
    for (const f of readdirSync(dir)) if (f.endsWith(ext)) known.add(f.slice(0, -ext.length));
  }
  /** @type {Set<string>} */
  let nonSeatable;
  try {
    // The preferred candidate that exists wins (engineRosterDirs owns the preference rationale).
    const [vendored, packaged] = engineRosterDirs({ engineRoot, repo });
    nonSeatable = new Set(readRoster(existsSync(vendored) ? vendored : packaged).nonSeatable);
  } catch {
    nonSeatable = new Set();
  }
  /** @type {string[]} */
  const problems = [];
  /** @type {Set<string>} */
  const unresolvable = new Set();
  for (const s of seats) {
    // A non-seatable meta seat (synthesizer) resolves on disk, so it is flagged explicitly
    // regardless of whether the agent dirs were found.
    if (nonSeatable.has(s))
      problems.push(
        `seat "${s}" is a non-seatable meta judge and must not appear in ${where} (config.schema.md: the synthesizer runs after a convening to synthesize the panel's verdicts; it is not a panel seat).`,
      );
    if (anyAgentsDir && !known.has(s)) {
      unresolvable.add(s);
      problems.push(
        `${seatNoun} "${s}" has no matching agent (a bundled judge or one of: ${agentDirs.join(', ')}).`,
      );
    }
  }
  return {
    problems,
    unresolvable,
    noAgentDirsWarning: anyAgentsDir
      ? null
      : `no agent dirs found (${agentDirs.join(', ')}); cannot verify panel seats resolve to real ${ext} agents.`,
  };
};

// The seat-to-dispatch-type map for a seat list: the subagent_type each configured seat actually
// registers under in a plugin-installed session (clients.mjs seatAgentType owns the rule; this
// wrapper owns the one I/O fact it needs, whether the consumer shadows the seat with a repo
// .claude/agents/<seat>.md). Both dispatch emitters consume it (gen-panel.mjs bakes it into the
// panel workflows, verify-judges.mjs prints it in the verdict plans), so the namespace rule is
// spelled once and a bare-stem dispatch of a bundled judge cannot regress at one emitter only.
/** @param {{ repo: string, seats: Iterable<string> }} args @returns {Record<string, string>} */
export const seatAgentTypes = ({ repo, seats }) => {
  /** @type {Record<string, string>} */
  const types = {};
  for (const seat of seats)
    types[seat] = seatAgentType({
      seat,
      repoOverride: existsSync(join(repoAgentOverridesDir(repo), seat + agentResolution.ext)),
    });
  return types;
};

// The seats a preset convenes for a given verify mode, derived from a parsed roster: code mode
// convenes the both-mode judges only (no rendered surface), visual mode convenes those plus the
// visual-only judges. One derivation so the example configs and the schema prose are pinned to it
// rather than re-listing the buckets.
/** @param {{ bothModeSeats: string[], visualOnlySeats: string[] }} roster @param {'code'|'visual'} mode @returns {string[]} */
export const applicableSeats = ({ bothModeSeats, visualOnlySeats }, mode) =>
  mode === 'visual' ? [...bothModeSeats, ...visualOnlySeats] : [...bothModeSeats];
