// @ts-check
// engine.mjs: side-effect-free helpers for locating the engine package and reading its version.
//
// These are ENGINE-package facts (the package the installer ships in), distinct from the
// consumer config config.mjs resolves. The entry scripts (init.mjs, check-config.mjs) answer
// `--help`/`--version` through here before resolving any consumer env, so the flags stay
// usable anywhere, configured repo or not.

import { fileURLToPath } from 'node:url';
import { basename, dirname, join, relative } from 'node:path';
import { readFileSync } from 'node:fs';
import { readJSON } from './fs-io.mjs';
import { isPlainObject } from './errors.mjs';

// <engine>/scripts/engine.mjs → <engine>: the package the installer ships in, not the consumer repo.
export const ENGINE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

// The directory name the engine is vendored under inside a consumer repo (<repo>/cc-autopilot/).
// Owned here so the installer (init's copy target), the agent-roster resolution (the vendored
// agents/ the doctor must read even when it runs from the registry install), and any future
// vendored-layout reader spell the one layout fact once.
export const VENDORED_ENGINE_DIRNAME = 'cc-autopilot';

// The vendored engine's version-marker filename: init writes it into the scaffold and the
// doctor reads it back for its `engine:` line, so the two sides must share one spelling or a
// rename silently blanks the diagnostic behind the doctor's existsSync guard.
export const ENGINE_VERSION_FILE = 'VERSION';

// The shipped example configs, keyed by the mode init's scaffold hint suggests. ENGINE_DOCS
// below derives from this map, so the copy/preflight list and init's mode-pick cannot drift on
// a filename (a rename synced in one but not the other would pass the corrupt-install preflight
// and then misdiagnose or raw-crash the seed copy).
export const EXAMPLE_CONFIG_BY_MODE = Object.freeze({
  visual: 'cc-autopilot.config.example.json',
  code: 'cc-autopilot.config.code-example.json',
});

// The engine's shipped payload, as engine-package facts: the doc set that rides alongside the
// scripts/, workflows/, and agents/ trees, and the filter marking a scripts/ entry as test-only.
// These live here (the engine-package-fact owner) rather than in init.mjs so init, the self-test
// harness, and the coverage suite all read one list instead of re-typing it and drifting; init is
// an entry script nothing may import FROM (its top-level body runs on import), so the shared facts
// cannot live there.
//
// The docs a consumer runs against: orchestrator + the two schema references + the enforcement
// ledger orchestrator.md cross-references + both example configs (init seeds the mode-matching
// one). Copied alongside ENGINE's scripts/workflows/agents. The ledger rides along because the
// manual points the manager at it by name (orchestrator.md: the drop-re-litigated-findings rule
// cites enforcement-ledger.md OR-3); a consumer that vendored the manual but not the ledger would
// carry a manual referencing a file absent from its own tree.
export const ENGINE_DOCS = Object.freeze([
  'orchestrator.md',
  'board.schema.md',
  'config.schema.md',
  'enforcement-ledger.md',
  ...Object.values(EXAMPLE_CONFIG_BY_MODE),
]);

// Test-only entries a consumer never runs; keeping them out of the vendored copy keeps the
// consumer tree lean and its own gates (lint/format sweeps) off engine test fixtures. Every
// selftest*.mjs file (suites + harness) is test-only by repo convention, so match the basename
// pattern rather than a hand-list a new suite could miss; tags.mjs is the one non-pattern entry.
/** @param {string} name @returns {boolean} */
export const isEngineTestFile = (name) => /^selftest.*\.mjs$/.test(name) || name === 'tags.mjs';

// The payload TREES a consumer runs against, beside ENGINE_DOCS above: the three dirs the
// installer vendors under cc-autopilot/ and the self-test harness mirrors into its canonical
// scaffold source. One owner so a tree added or renamed here lands in both copies at once,
// instead of the installer and the harness silently vendoring different payloads while CI
// stays green.
export const ENGINE_DIRS = /** @type {const} */ (['scripts', 'workflows', 'agents']);

// The per-entry copy filter both ENGINE_DIRS copiers apply, built per copy root: drop the
// test-only files (isEngineTestFile) and any installer-only tree (node_modules, .git,
// .claude-plugin) that strayed inside a payload dir. A FACTORY because cpSync hands its filter
// ABSOLUTE source paths, so the installer-only ban must test the path RELATIVE to the payload
// root: matched against the absolute spelling, an engine that itself lives under a node_modules
// path (the npx cache behind the documented `npx cc-autopilot init` on-ramp, a local dependency)
// rejected its own source root and silently vendored an engine with no scripts/workflows/agents
// (only the docs, copied outside the filter). Backslashes normalize to '/' so the anchors also
// match on Windows, where cpSync hands the filter native (backslash-separated) paths.
/** @param {string} payloadRoot the copy's source root (the engine root) @returns {(path: string) => boolean} */
export const makeEngineCopyFilter = (payloadRoot) => (path) =>
  !isEngineTestFile(basename(path)) &&
  !/(^|\/)(node_modules|\.git|\.claude-plugin)(\/|$)/.test(
    relative(payloadRoot, path).replace(/\\/g, '/'),
  );

// The engine's own package.json, parsed. A missing or unreadable file degrades to `{}` rather
// than crashing the caller, so the `--version` flag and init's Node-version check stay usable
// even outside a configured repo.
/** @returns {EnginePackage} */
export const enginePkg = () => {
  try {
    const value = readJSON(join(ENGINE_ROOT, 'package.json'));
    return isPlainObject(value) ? /** @type {EnginePackage} */ (value) : {};
  } catch {
    return {};
  }
};

// The cc-autopilot version: the engine package.json's `version`, falling back to the vendored
// VERSION marker (init copies ENGINE_DIRS + ENGINE_DOCS + VERSION into a consumer, never
// package.json, so a vendored copy has ONLY the marker to answer `--version` from), and
// degrading to 'unknown' when neither file is present and readable.
/** @returns {string} */
export const engineVersion = () => {
  const fromPkg = enginePkg().version;
  if (typeof fromPkg === 'string' && fromPkg !== '') return fromPkg;
  try {
    const marker = readFileSync(join(ENGINE_ROOT, ENGINE_VERSION_FILE), 'utf8').trim();
    if (marker !== '') return marker;
  } catch {
    // no marker either (a source checkout with a garbled package.json): fall through
  }
  return 'unknown';
};

// Shared --help/--version handling for the entry scripts (init.mjs, check-config.mjs): both must
// answer these flags before resolving any consumer env, and both print the same version source,
// so the argv check and exit-0 contract have one owner instead of being cloned per script.
/** @param {string[]} args @param {string} usage @returns {void} */
export const handleHelpVersion = (args, usage) => {
  if (args.includes('--help') || args.includes('-h')) {
    console.log(usage);
    process.exit(0);
  }
  if (args.includes('--version') || args.includes('-v')) {
    console.log(engineVersion());
    process.exit(0);
  }
};
