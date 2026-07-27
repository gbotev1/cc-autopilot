#!/usr/bin/env node
// @ts-check
// verify-judges.mjs: route a card to the right verify judge(s).
//
// Maps a card to the judges who can see its declared failure modes: usually 1, often 2, rarely
// 3, never the whole panel. Verify runs per-card and sequentially, so cost matters. The
// signal is the card's files (what it actually touches) first, then a few high-precision
// title cues, not loose keyword matching on the whole detail blob (which name-drops
// many things tangentially and over-fires).
//
// The routing tables are project-specific, read from config.verifyRouting:
//   spineUnlessTestOnly : the seat every non-test card gets
//   panelArbiter        : the scope/essence arbiter a 'panel'-tagged card additionally pulls
//   byFile[]            : { match:[fragments], seat }, applied when a card file includes a fragment
//   byTitle[]           : { match:[words], seat }, high-precision title cues
//
// Usage (the manager runs this per card before the verify step):
//   node cc-autopilot/scripts/verify-judges.mjs '<card-json>'
//   → prints the judges verdict-plan { strategy:'judges', seats:[{ seat, agentType, model, prompt, advisory }] }
//
// The manager dispatches one verify agent per seat with the EXACT agentType, prompt, and model
// printed (the gen-fix-batch printed-dispatch idiom: nothing is left to re-derive or drift;
// `agentType` is the registry-resolvable subagent_type from roster.mjs seatAgentTypes, since
// plugin-shipped judges register namespaced while `seat` stays the bare stem) and treats the
// card as passing only if all its gating judges pass; an `advisory: true` entry (the panel
// arbiter) is an opinion that never gates the verdict. Each prompt is built HERE from ONLY the
// card's title/detail/surface, config.app.url, the configured viewports, config.bar, and the
// blind-protocol sentence: card.result (the worker's summary/filesTouched) is structurally never
// read, so judge blindness holds by construction of the emitted text, not by manager discipline.
// Before emitting the plan the script probes config.app.url (stdlib fetch, 3s timeout; ANY http
// response counts as up: reachability, not health) and exits 1 when it is unreachable, because
// judge failures against a dead server are server faults, not card failures. A pure test-only
// card short-circuits BEFORE the probe and the routing tables with the empty seats plan: its
// verdict is the gate suite, so no browser judge may route to it and no app needs to be up.
//
// Mode seam (visual vs code-only verify): this script is the one place "what is the
// verdict source" is decided. In visual mode the output is the judges verdict-plan above. In code mode
// the verdict source is the gate suite, not a browser judge, so code mode ALWAYS prints the
// verdict-plan { strategy:'gates', arbiterSeats } the manager hands to verify-gates.mjs, then
// exits 0 regardless of the `--json` flag, since code mode has exactly one verdict shape
// (`--json` is the documented invocation; a bare invocation emits the same plan, never a visual
// judges plan for an app with no running surface). The gate commands are not in the plan: verify-gates.mjs
// recomputes resolveVerdictGates(CONFIG) itself, so emitting them here would be a dead field
// that could silently drift from what actually runs. The mode is read once from config.mjs (the
// memoized resolvedMode() accessor: 'visual'|'code'|null); a null/visual mode keeps the judges path.
//
//   node cc-autopilot/scripts/verify-judges.mjs --json '<card-json>'   (code mode)
//   → prints {"strategy":"gates","arbiterSeats":[{ seat, agentType }, ...]}

import { loadEnv, resolvedMode } from './config.mjs';
import { fail, parseJsonObjectArg, resolveOrExit } from './cli.mjs';
import {
  JUDGE_MODEL,
  resolveVerifySpine,
  verifyConvenesPanel,
  verifyIsTestOnly,
  verifyString,
  viewportsPhrase,
} from './config-core.mjs';
import { observeBrowserVerify } from './clients.mjs';
import { seatAgentTypes } from './roster.mjs';

// Resolve the consumer env under resolveOrExit(..., 1), NOT a bare top-level loadEnv(): a
// config-load defect (a bad paths.*, a non-string sourceDir) throws inside loadEnv, and an uncaught
// throw here would exit 1 with a raw Node stack instead of this script's clean `✗ ...` line. Exit 1
// is this script's failure code (a malformed card-json arg), so a config failure lands in the same
// class with the clean diagnostic. resolvedMode() below is the SAFE accessor (never throws: an
// unresolved mode is null, which the judges path handles and the doctor separately blocks), so
// only loadEnv needs the guard.
const { CONFIG, REPO } = resolveOrExit(loadEnv, 1);
const MODE = resolvedMode();

const R = CONFIG.verifyRouting ?? {};
// `??` only guards null/undefined: a non-string value (a typo'd object/number) would flow into
// the plan below as a bogus seat name, so coerce to undefined like the other routing fields. The
// doctor also catches these via CONFIG_FIELDS; this is the guard for a doctor-skipped run.
const panelArbiter = typeof R.panelArbiter === 'string' ? R.panelArbiter : undefined;
// config-core.mjs owns the spine precedence and its non-string guards (shared with the doctor's
// membership check, so the seat routed here is the seat the doctor vouches for).
const SPINE = resolveVerifySpine(CONFIG);

// `--json` may sit in any argv slot; the card is the first non-flag argument. Code mode does
// not branch on the flag (it always emits the gates plan), so the card just needs the
// flag filtered out; the flag itself is documented but otherwise inert. No `?? '{}'` default:
// a forgotten or quoting-mangled card once defaulted to {} and this script exited 0 with a
// bare-spine judges plan (or an arbiter-less gates plan) for a card nobody passed; cli.mjs's
// parseJsonArg owns the absent-argv refusal, so absence is the same pointed exit-1 as bad JSON.
const argv = process.argv.slice(2);
const card = /** @type {Card} */ (
  parseJsonObjectArg(
    argv.find((a) => a !== '--json'),
    'verify-judges: the card-json arg',
    1,
  )
);
// A non-string card.verify (array/object combo) has no .includes and throws a raw TypeError
// on the verdict path. config-core.mjs verifyString owns the coercion (shared with the fix
// worker so the two can't drift): a string passes through, an array-of-tags joins to a
// space-separated string, anything else falls back to 'visual' (a card with no verdict still
// routes to the rendering spine).
const verify = verifyString(card.verify, 'visual');

// Code mode: exactly one verdict shape, the gates verdict-plan (the header's mode seam).
// A 'panel'-tagged card still pulls the configured arbiter as an advisory source read (no
// browser). Visual mode (and an unresolved null mode: the doctor catches that) falls through
// to the judges path below; nothing here runs in visual mode. The plan reads only `verify`
// above, so the seat-routing signals (files/title) are computed after this exit, on the one
// path that routes by them.
if (MODE === 'code') {
  // Each arbiter entry carries its registry-resolvable dispatch type beside the bare seat name
  // (roster.mjs seatAgentTypes, the shared owner with the visual plan below and gen-panel's bake),
  // so the manager's advisory source read dispatches from the plan, never from a re-derived name.
  const arbiters = verifyConvenesPanel(verify) && panelArbiter ? [panelArbiter] : [];
  const arbiterTypes = seatAgentTypes({ repo: REPO, seats: arbiters });
  const plan = {
    strategy: 'gates',
    arbiterSeats: arbiters.map((seat) => ({ seat, agentType: arbiterTypes[seat] })),
  };
  console.log(JSON.stringify(plan));
  process.exit(0);
}

// Test-only short-circuit (visual path, BEFORE the probe and the routing tables): a verify:'test'
// card's verdict is the gate suite, not a browser judge, so the ENTIRE judges path is moot for it.
// Exempting only the spine-add below is not enough: a byFile/byTitle hit would still seat a
// GATING browser judge for behavior with no rendered surface (the shipped example routes on
// 'test'/'.test.' file fragments, the canonical shape of a test-only card's files), and the
// manager's "pass iff ALL gating judges pass" would revert correct work on a verdict the judge
// cannot observe. The app.url probe is equally moot: a verdict that needs no running app must not
// be refused behind an app start. Emit the deliberate EMPTY seats plan here, at the one mode seam.
if (verifyIsTestOnly(verify)) {
  console.log(JSON.stringify({ strategy: 'judges', seats: [] }));
  process.exit(0);
}

// PROBE (visual path only, before any plan is emitted): a judge can only fail honestly against a
// LIVE app, so an unreachable config.app.url must refuse the whole plan rather than let judge
// failures against a dead server read as card failures and revert correct work. ANY http response
// counts as up (reachability, not health: a 500 page is still a real surface to judge); only a
// connection failure or the 3s wall refuses. A missing/empty app.url skips the probe: the doctor
// owns that fail, and probing '' would just misreport it as unreachability.
const APP_URL = typeof CONFIG.app?.url === 'string' ? CONFIG.app.url : '';
if (APP_URL !== '') {
  try {
    await fetch(APP_URL, { signal: AbortSignal.timeout(3000) });
  } catch {
    fail(
      `verify-judges: config.app.url (${APP_URL}) is unreachable; start the app (config.app.start) ` +
        'and re-run. Judge failures against a dead server are server faults, NOT card failures: ' +
        'nothing may be reverted on them.',
    );
  }
}

// A truthy non-array card.files (a bare string) has no .map and throws a raw TypeError,
// and a non-string element throws on .toLowerCase(). Coerce defensively so malformed
// input yields a clean empty-routing result instead of crashing.
/** @type {unknown[]} */
const rawFiles = Array.isArray(card.files) ? card.files : [];
const files = rawFiles
  .filter(/** @type {(f: unknown) => f is string} */ ((f) => typeof f === 'string'))
  .map((f) => f.toLowerCase());
const cardTitle = typeof card.title === 'string' ? card.title : '';
const title = cardTitle.toLowerCase();

// A routing rule's match[] is config-supplied: a non-string element (e.g. a typo like
// match:[42]) has no .toLowerCase and throws a raw TypeError, crashing the routing step.
// Skip non-string fragments so a malformed table degrades to "no hit" instead of crashing.
/** @param {unknown[]} frags @returns {boolean} */
const fileHits = (frags) =>
  files.some((f) => frags.some((x) => typeof x === 'string' && f.includes(x.toLowerCase())));
/** @param {unknown[]} words @returns {boolean} */
const titleHas = (words) =>
  words.some((w) => typeof w === 'string' && title.includes(w.toLowerCase()));

/** @type {Set<string>} */
const seats = new Set();

// Spine: anything that renders gets the spine seat. Every card reaching here renders: the pure
// test-only card (config-core.mjs owns that tag semantics beside the VERIFY_ENUM vocabulary)
// already exited above with the empty plan, so the add is unconditional.
seats.add(SPINE);

// Apply a routing table: each rule contributes its seat when its match[] hits via `matches`.
// One helper for both tables (they differ only in the predicate) so the rule shape can't drift.
/** @param {RoutingRule[]|undefined} rules @param {(frags: unknown[]) => boolean} matches */
const applyRules = (rules, matches) => {
  // The table itself is config-supplied too: a single rule object instead of a one-element
  // array (a plausible typo the doctor may not have seen) is non-nullish, so `??` alone would
  // keep it and for...of would throw a raw `rules is not iterable`. Coerce non-arrays to []
  // so a malformed table degrades to "no hit, spine still routed", like every guard below.
  for (const rule of Array.isArray(rules) ? rules : []) {
    // A null/non-object rule element (a malformed table entry) would throw on .seat/.match
    // access; skip it. And `match` is config-supplied: a non-array (a bare string 'src/app'
    // instead of ['src/app'], a plausible typo the doctor does NOT validate) would reach
    // fileHits/titleHas and throw `frags.some/words.some is not a function`. Coerce to []
    // so a malformed match degrades to "no hit" instead of crashing the per-card routing,
    // consistent with how this file degrades malformed input to a clean empty result above.
    // `seat` is config-supplied too: a truthy non-string (a number, an object) would flow into
    // the emitted plan as garbage, so only a non-empty string seat routes.
    if (!rule || typeof rule !== 'object') continue;
    if (
      typeof rule.seat === 'string' &&
      rule.seat !== '' &&
      matches(Array.isArray(rule.match) ? rule.match : [])
    )
      seats.add(rule.seat);
  }
};

// File-driven routing: the file a card edits is the truest signal of its subject.
applyRules(R.byFile, fileHits);
// Title cues (high-precision words only, drawn from the card's own one-line summary).
applyRules(R.byTitle, titleHas);

// The one blind judge prompt every routed seat dispatches with, built from ONLY the card's
// title/detail/surface, config.app.url, the configured viewports, config.bar, and the
// blind-protocol sentence (the header's blindness-by-construction contract). clients.mjs owns
// the browser-observation wording and config-core.mjs's viewportsPhrase the viewport naming,
// both shared with gen-panel's baked ENV so the two prompt surfaces cannot drift. Every free-text
// value is interpolated via JSON.stringify (the generators' injection-inert rule: inside a
// double-quoted literal a stray quote/backtick/newline is escaped, so card or config text cannot
// masquerade as prompt structure). The coercions match this file's degrade-not-crash idiom: a
// non-string detail/surface/bar reads as '', never a raw '[object Object]' crash or bake.
const detail = typeof card.detail === 'string' ? card.detail : '';
const surface = typeof card.surface === 'string' ? card.surface : '';
const bar = typeof CONFIG.bar === 'string' ? CONFIG.bar : '';
const prompt =
  `${observeBrowserVerify({ app: APP_URL, viewports: viewportsPhrase(CONFIG.app?.viewports) })} ` +
  `The card under verify: title ${JSON.stringify(cardTitle)}, surface ${JSON.stringify(surface)}, ` +
  `expected behavior ${JSON.stringify(detail)}. ` +
  `Hold it to the bar: ${JSON.stringify(bar)}. ` +
  'Describe what you actually see at each viewport; you have not been told what was changed, ' +
  'so report observations, not confirmations.';

// The judges verdict-plan, mirroring code mode's plan JSON above: one entry per routed seat,
// each carrying the exact agentType, prompt, and model to dispatch. `agentType` is the
// registry-resolvable subagent_type (roster.mjs seatAgentTypes, shared with gen-panel's baked
// map): plugin-shipped judges register namespaced, so dispatching the bare `seat` stem would fail
// in every plugin-installed session. `model` is JUDGE_MODEL from config-core.mjs (the model-tier
// owner): judgment is where the bar lives, so every seat runs the judge tier regardless of the
// manager's session model. Never empty, by construction: the pure test-only card deliberately
// emitted its EMPTY seats array at the short-circuit above (its verdict is the gate suite, not a
// rendering judge; the manager runs the test gate, not a judge), so every card here took the
// unconditional spine-add, and nothing removes from `seats`.
const AGENT_TYPES = seatAgentTypes({
  repo: REPO,
  seats: [...seats, ...(panelArbiter ? [panelArbiter] : [])],
});
/** @type {{ seat: string, agentType: string, model: string, prompt: string, advisory: boolean }[]} */
const judgeSeats = [...seats].map((seat) => ({
  seat,
  agentType: /** @type {string} */ (AGENT_TYPES[seat]),
  model: JUDGE_MODEL,
  prompt,
  advisory: false,
}));

// A 'panel'-gated card pulls the scope/essence arbiter, if one is configured, as an ADVISORY
// opinion: its entry is flagged and its prompt says so up front, so this seat can never gate the
// verdict (the same advisory-only contract as code mode's arbiterSeats). An arbiter seat ALREADY
// routed above (as the spine or through a table hit) stays a gating entry instead: the seat
// earned a gating role on its own signals, and one seat dispatches exactly once.
if (verifyConvenesPanel(verify) && panelArbiter && !seats.has(panelArbiter))
  judgeSeats.push({
    seat: panelArbiter,
    agentType: /** @type {string} */ (AGENT_TYPES[panelArbiter]),
    model: JUDGE_MODEL,
    prompt: `ADVISORY source read: this opinion never gates the verdict. ${prompt}`,
    advisory: true,
  });

console.log(JSON.stringify({ strategy: 'judges', seats: judgeSeats }));
