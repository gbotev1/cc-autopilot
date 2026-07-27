# `cc-autopilot.config.json`: the consumer contract

One file at the **consumer repo root**. It holds everything project-specific the engine needs; the engine (scripts + orchestrator + skill) reads it and stays generic. A fresh project copies `cc-autopilot/cc-autopilot.config.example.json` to its repo root as `cc-autopilot.config.json` and fills it in. Discovery: the engine resolves the nearest `cc-autopilot.config.json` walking up from the vendored engine copy when that copy lives inside your repo, and from your invocation directory when running the registry-installed bins. A config in your home directory itself is always ignored: a home directory is never a repo root.

> **Scope of v1 (deliberate).** `cc-autopilot` v1 ships **two modes selected by `config.mode`**:
> a **visual** mode (a web app verified through a browser by a judge panel) and a **code** mode
> (a CLI / library / service verified by the gate suite, with judges that read SOURCE instead of
> a rendered surface). The AUDIT/GENERATE judge panel is CORE to both; only the verify *verdict
> source* differs (browser judges vs gate exit code). Truly pluggable / custom verify strategies
> remain a future question.

## `mode`: which verify the sprint runs

- `mode` (`"auto" | "visual" | "code"`, optional, default `"auto"`): selects the verify *verdict source* for the whole sprint. Resolved **once** at config-load (no mid-sprint switching) and printed by the doctor with its one-line reason.
  - `"visual"`: the running app is the verify spine; judges read the browser per card.
  - `"code"`: there is no running app; the per-component verdict is the gate suite and the audit/generate judges read SOURCE (see `code`, `verifyGates`, `exercise`).
  - `"auto"` (the default): the doctor detects the mode from `config` + the consumer `package.json`, in this priority order:
    1. a non-empty `app.url` → **visual** (an authored app.url is unbreakable owner intent);
    2. else a `package.json` with a front-end signal (a `dev`/`start` script launching `vite`/`next dev`/`webpack serve`/`react-scripts`/`astro dev`/`remix`/`nuxt`/`svelte`, or a front-end framework in dependencies) → **visual**;
    3. else a `package.json` with a `bin`, or `main`/`exports` and no dev-server script → **code**;
    4. else (no `package.json`, or genuinely ambiguous) the doctor **fails** with `"set config.mode explicitly to 'visual' or 'code'"`. Auto never silently picks: a false-code would ship unrendered work, so ambiguity is resolved by asking the owner.

  An explicit `"visual"`/`"code"` short-circuits all detection.

## `client`: which agent runtime drives the sprint

- `client` (`"claude-code"`, optional, default `"claude-code"`): which agent runtime drives the panel and the fix loop. Resolved **once** at config-load (a pure declared-or-default lookup, with no filesystem detection) and printed by the doctor. `"claude-code"` is the only value that validates; anything else is a blocking doctor fail, and the generators refuse to run.

  `scripts/clients.mjs` is the single owner of every client-specific fact: the browser-observation wording the visual ENV bakes in (`observeBrowser`) and the **agent-resolution facts** (`agentResolution: { ext, builtins, dirs }`) the doctor reads to resolve a panel seat to a real agent:

  - `ext`: the filename extension a seat's agent lives in (`.md`).
  - `builtins`: runtime agent names that exist without a file (the four Claude built-ins).
  - `dirs({ engineRoot, repo })`: the directories that hold a seat's agent definition (engine `agents/` + repo `.claude/agents/`).

## Top level

- `sprint` (string): slug for this sprint, mirrored into `board.json`'s `sprint`.
- `branch` (string): the git branch the sprint runs on (work happens here).
- `pushBranch` (string): branch the manager may auto-push each wave. Usually `=== branch`.
- `protectedBranch` (string): never pushed without explicit human approval (e.g. `main`).
- `sourceDir` (string, optional, default `src/`): the dir `check-wired.mjs` greps to confirm a card's new symbols are present + referenced (unioned with the checked card's own declared `files`, so a card scoped outside this dir still counts), and the dir code-mode judges read. Both modes need it, so it is top-level. `app.sourceDir` is an accepted fallback; top-level wins. It must name a real DIRECTORY (not a file, and not a symlink to one: git never tracks through symlinks), spelled CASE-EXACTLY as the tree spells it: git pathspecs match case-exactly even on a case-insensitive filesystem, so a case typo (`Src` over a tree spelled `src`) greps zero across the whole source scope. The doctor blocks a case-typo'd or file-valued value at preflight, and `check-wired.mjs` refuses it as could-not-run (exit 2).
- `staleLockMinutes` (number, optional, default 30): labels WHY a lock was released, nothing more. `reconcile.mjs` runs only on a confirmed-dead wave and releases EVERY lock it sees regardless of age; a lock on a not-in-flight card whose `{since}` stamp is older than this is additionally tagged `stale` in the printed release reason. It never changes whether a lock is released.
- `spotAuditEveryNWaves` (number, optional, default 10; set 0 to disable): how often, in waves, `reconcile.mjs` prints the recommended human-spot-audit reminder that guards against Goodhart drift (see the spot-audit cadence in `orchestrator.md`). It only warns and never blocks, so the loop stays autonomous. The owner hand-sets `cursor.lastSpotAuditWave` to the current wave to reset the cadence after actually doing one.

## `paths`: where state lives (all repo-relative)

- `stateDir`: the sprint's working dir (board, batch, waves, resume).
- `board`: the single source of truth (`board.schema.md`).
- `boardArchive`: where `archive-done.mjs` parks heavy fields of `done` cards.
- `currentBatch`: the board-file handoff, `{ wave, cardIds }`. Written by `wave-state.mjs claim` as part of claiming a component (never hand-written); `gen-fix-batch.mjs` reads it.
- `triageInput`: merged panel output `{ wave, fingerprint, findings, proposals }` for `triage.mjs`. `fingerprint` is the panel-staleness receipt the generated workflows return (baked by `gen-panel.mjs` from the exact config + engine version); `triage.mjs` refuses the file when it is missing or no longer matches the live config + engine, so a convening baked before a config edit or engine update is re-generated and re-convened instead of silently ingested.
- `resume`: the where-are-we-now doc a fresh session reads first.
- `wavesDir`: per-wave logs (`wave-NN.md`).
- `orchestrator`: the operating manual the manager session reads to drive the loop.

Every **live-state** path (`board`, `boardArchive`, `currentBatch`, `triageInput`, `resume`,
`wavesDir`) must resolve **inside `stateDir`**: these files change during every wave, and only the
one gitignored state dir keeps that churn out of the loop's BASELINE/CHECKPOINT porcelain asserts
(a board outside it would read as residue and wedge the loop). The doctor refuses a config that
points any of them elsewhere, and the engine scripts refuse to resolve it at runtime. The
gitignore requirement itself is dual-enforced the same way: the doctor checks it at preflight
(including the tracked-files and machine-global-excludes verdicts), and `wave-state.mjs claim`
re-checks the two wedge shapes (an un-ignored state dir; files git already tracks beneath it)
before every claim, so a skipped doctor refuses loudly at the first claim with the same
remediation instead of wedging BASELINE/CHECKPOINT mid-wave.
`orchestrator` is the exception: it names the tracked engine manual (`cc-autopilot/orchestrator.md`),
which never changes during a sprint, so it lives outside the state dir.

Generated workflow copies are written under `<stateDir>/generated-workflows/`. The tracked files in
`cc-autopilot/workflows/` are immutable templates and never receive project config or card payloads.

## `app`: the running surface under sprint

> **Visual mode only.** In **code mode** there is no running app, so the whole `app` block may
> be omitted; `url`, `start`, `surfaces`, and `viewports` are not required (the doctor wraps those
> requirements in `if (MODE === 'visual')`). The code-mode analogues are `code.surfaces` (what
> the panel sweeps) and `exercise` (what the judges run to observe behavior).

- `url` (visual: required): where the dev server serves (the verify spine; the manager keeps ONE running). A non-empty `url` also forces `mode: visual` under auto-detect. `verify-judges.mjs` probes it (any HTTP response counts as up: reachability, not health) before emitting its per-card judge spec and refuses (exit 1) when it is unreachable, so judge failures against a dead server read as server faults, never card failures.
- `start` (visual): command to start it if absent.
- `sourceDir` (string, optional): fallback for the top-level `sourceDir`. If both are set, top-level wins. Default `src/`. The same rules apply: a real directory, spelled case-exactly as the tree spells it.
- `surfaces` (string[], visual: required): routes the panel sweeps and the id-prefix map keys off.
- `viewports` (`{label,width}[]`, visual): every viewport each card must read right at (judges test ALL of them; e.g. a mobile width of 390 plus a desktop width).

## `gates`: the green-bar commands run after every fix and at checkpoint

- An OPEN set of named commands the worker runs and keeps green; a red one is a FAIL. The fix worker joins ALL of them with `&&` (`Object.values(gates)`), so you can drop a key (e.g. no `lint`) or add one (e.g. `typecheck`) freely; there is no required build/lint/test triple. (A common convention is to fold the type-check into `build`.)
- **When both `gates` and `verifyGates` are absent, a built-in default floor applies** (`build`/`lint`/`test` as `npm run build`, `npm run lint`, `npm test`), for the worker AND the verify verdict alike, so neither can ever run an empty command. The floor is a runtime safety net, not a configuration style: the code-mode doctor still requires an authored gate map, because generic npm defaults can make an unrelated project look configured.
- **In code mode `gates` IS the verify verdict source** (`verifyGates` overrides it; see below), not only the worker's green-bar precondition: it is the per-component verify verdict, so make it a faithful proxy for correctness (include `test`/`typecheck`, not just `build`).

## Code-mode fields

These apply when `mode` resolves to `code`; they are ignored in visual mode. In code mode the doctor **requires** `code.surfaces` and a non-empty `gates`/`verifyGates`, and **warns** if `exercise` is absent.

- `code.surfaces` (string[], required in code mode): the logical units the panel sweeps and `idPrefixBySurface` keys off (e.g. `["cli", "lib:parser"]`): the code-mode analogue of `app.surfaces`. Each is a module/command path, not a route.
- `verifyGates` (`{name:cmd}`, optional): the pass/fail set used as the per-component verify verdict. The verdict source chain is `verifyGates`, else `gates`, else the built-in default floor (see `gates` above); the worker's own green bar resolves `gates`, else `verifyGates`, else the same floor, so neither side can ever run an empty command. Set `verifyGates` when the verdict should differ from the worker's gates (e.g. `typecheck` + `test`, dropping a slow `build`); the doctor warns (advisory only) when it is unset or byte-equal to `gates`, because re-running the worker's own gate is the weakest verdict signal.
- `gateTimeoutMinutes` (number, optional, default 30): the wall-clock budget `verify-gates.mjs` gives one verdict run of the gate suite. A suite still running at the wall gets its process group SIGTERMed, escalated to SIGKILL if it lingers past a short grace, and the script exits 2 only once the group is confirmed dead (so a hung runner cannot survive holding ports and collide with the re-run): the verdict is UNKNOWN (neither pass nor fail), so investigate the hung gate or raise the budget rather than reverting the component. A non-positive or non-numeric value falls back to the default.
- `exercise` (string, optional): a command that demonstrates the CLI/lib for the audit/generate judges (e.g. `node dist/cli.js --help`). It replaces "look at the running app." The doctor warns if it is absent.

## `codeRules`: the repo's code conventions (optional)

- A string injected verbatim into the fix-worker prompt (e.g. "tokens/partials only", import rules). Leave empty to fall back to "follow the repo's existing conventions". This is the seam that keeps a consumer's house style out of the generic engine.

## The judge-prompt injections (verbatim into audit/generate/verify prompts)

- `bar` (string): the visual/quality standard every card is held to. Ships a generic STARTER default (like the judge roster), so a fresh scaffold runs out of the box; the doctor warns (advisory only, never blocks) while it is still the untouched default, because the panel is only as sharp as the bar you give it. Author your own for a project-specific standard.
- `doctrine` (string): the product invariants the panel builds WITH (stated positively). Also ships a conservative STARTER default (preserve existing behavior/interfaces/architecture unless a card changes them) with the same advisory nudge as `bar`.
- `guardrails` (string[], optional): closed questions the sprint must NOT relitigate; a judge that flags one is wrong, so the manager drops it to `wontfix`. Ships empty; add your own settled decisions.
- `verbs` (string, optional): the product's verb table / copy canon for register. Ships empty.
- `codeRules` (string, optional): repo code conventions injected verbatim into the fix-worker prompt. Ships empty; an empty value falls back to "follow the repo's existing conventions".

## `panel`: the judge seats (agents/*.md filename stems)

- `audit` (string[]): seats convened to hunt debt.
- `generate` (string[]): seats convened to propose net-new work.

Every seat must resolve to a real agent (a bundled judge, a repo `.claude/agents/*.md` stem, or a
runtime built-in) and must not be the non-seatable `synthesizer` (see below). This is enforced
twice from one owner (`scripts/roster.mjs` `seatProblems`): the doctor refuses at preflight, and
`gen-panel.mjs` refuses again at bake time, so a skipped doctor cannot bake a phantom or meta
seat into the generated workflows and fail mid-convening.

A seat name is NOT dispatched verbatim: the session's agent registry namespaces plugin-shipped
agents as `cc-autopilot:<seat>`, while a repo `.claude/agents/*.md` and the runtime built-ins
register by bare stem. The engine resolves each seat to its registry name at the dispatch seams
(`gen-panel.mjs` bakes the map into the panel workflows; `verify-judges.mjs` prints it per plan
entry as `agentType`), so config, board, and receipts always carry the bare stem and the
namespace never leaks into your files. A repo `.claude/agents/<seat>.md` shadows the bundled
judge of the same stem: the engine then dispatches the bare stem, so YOUR file runs. After
adding or removing such an override, re-run `gen-panel.mjs` (the same regenerate-after-change
contract as any config edit).
- `verifySpine` (string, visual only): the seat added to every visual card's verify (e.g. `interface-craftsperson`). The spine is a visual-mode concept; in code mode the "spine" is the gate suite, so `verify-judges.mjs` returns the `gates` strategy and ignores this seat for the verdict (a `verify: "panel"` card can still pull `panelArbiter` as an advisory SOURCE read).

> **Two starter presets ship.** `cc-autopilot.config.example.json` is the web/visual preset and
> `cc-autopilot.config.code-example.json` is the code preset; copy the one that matches your mode
> and edit its `panel` from there. Each preset convenes EVERY judge applicable to its mode by
> default (visual: all 22; code: the 13 that work without a rendered surface), so nothing is missed
> out of the box. Trim `panel.audit`/`panel.generate` to taste: drop a seat whose lens your product
> doesn't need on every card (a single-locale app can drop `i18n-steward`, a library can drop the
> render seats) to cut cost and noise. `verifyRouting` then narrows which seats gate a given card.

### The 22 panel judges, plus the synthesizer (core vs specialist)

`cc-autopilot` ships 22 panel judges in `agents/` (they ship in the plugin), plus the non-seatable `synthesizer` meta judge (23 agent files total). The starter presets convene every judge applicable to their mode (visual: all 22; code: the 13 that work without a rendered surface). The tiers below are a TRIM guide, not what ships: they rank the judges from the always-keep spine outward, so you know what to drop FIRST when you trim a preset for cost or noise. The two universal-spine seats are the last you'd ever cut; the domain specialists are the first.

The **universal spine** (useful in BOTH modes) is `software-engineer` plus `product-distiller`: correctness substance plus the scope/essence arbiter. Every preset is built around that pair, and it is the part you never trim.

**CORE-VISUAL 5** (the broadly-useful visual core, the last seats you'd trim from a visual panel):

- `software-engineer`: code correctness, debt, and the engineering substance of a card. Test honesty belongs to `test-coverage-auditor`.
- `ux-designer`: flows, navigation, discoverability, first-run.
- `accessibility-advocate`: keyboard, ARIA, contrast, focus, screen-reader behavior.
- `interface-craftsperson`: visual craft, layout, and pixel-level finish (also the visual-only verify spine).
- `product-distiller`: scope and essence; the arbiter of what a card is really for.

**CORE-CODE 4** (the broadly-useful code core, the last seats you'd trim from a code panel): `software-engineer`, `product-distiller`, `systems-simplifier`, `english-professor`. This is the universal spine plus the two recommended-first code specialists. The shipped code preset convenes all 13 code-applicable judges; if you trim it, keep these four.

**SPECIALIST 17** (the first seats to trim when a domain doesn't apply). `english-professor` and `systems-simplifier` are the two most broadly useful first add-ons (and the CODE starter folds both in), but neither is promoted to a mandatory core tier: `english-professor` adds nit-noise on every card by default, and `systems-simplifier` overlaps `software-engineer`.

- `english-professor`: copy, voice, and tone. The likeliest first add-on for copy-heavy surfaces and the recommended-first code specialist; opt-in, not core, because it adds nit-noise by default.
- `systems-simplifier`: code economy and the laws of software engineering. The other recommended-first code specialist; opt-in, not core, because it overlaps `software-engineer`. Runtime performance belongs to `performance-engineer` and `latency-render`.
- `security-auditor`: auth, secrets, input trust, and injection surfaces. Recommended-first in BOTH modes, routed by risk (the file/title cues that name a sensitive surface).
- `docs-onboarding-steward`: README, reference docs, and the first-five-minutes path. BOTH modes; routed to the docs surface.
- `release-engineer`: the toolchain and the path to ship; the clean-checkout dev loop, build reproducibility, CI health, packaging, and release mechanics. BOTH modes; self-suppresses when the repo has no toolchain surface.
- `performance-engineer`: runtime memory and speed; allocation, complexity, and hot paths. BOTH modes; routed by risk.
- `latency-render`: browser render performance; paint, reflow, and frame budget. Visual-only.
- `test-coverage-auditor`: coverage gaps and test value; whether the suite actually proves the behavior. BOTH modes.
- `observability-steward`: logs, metrics, traces, and failure visibility. For service-shaped products only; self-suppresses when the product has no operational surface.
- `i18n-steward`: translation, locale, and formatting correctness. For multi-locale products only.
- `artistic-visionary`: bold aesthetic direction when a surface needs a distinctive look.
- `behavioral-psychologist`: motivation without manipulation; compulsion, guilt, and dark patterns.
- `fixture-curator`: realistic demo/seed data when empty or fake states undersell the product.
- `growth-strategist`: sharing, invites, referrals, and acquisition loops.
- `information-theorist`: information density, hierarchy, and signal-to-noise on dense screens.
- `privacy-identity-steward`: privacy, consent, identity, and data-handling surfaces.
- `metaphor-integrity`: whether acts the product calls significant carry proportional weight, and whether its metaphors hold.

Plus the META seat (NOT one of the 22 panel judges, but the 23rd agent file):

- `synthesizer`: the META / synthesis seat. It runs AFTER a convening to fold the panel's verdicts into a roadmap. It is NOT a panel seat and must NEVER appear in `audit` or `generate` (nor in any `verifyRouting` array); it is not counted among the 22 panel judges.

## `idPrefixBySurface`: stable card-id prefixes

Maps a surface route → an id prefix (e.g. `/settings → SET`). `triage.mjs` keys a new card's id off the first segment of its surface; unmapped surfaces fall back to a kind-derived prefix. In code mode the keys are `code.surfaces` logical units (e.g. `cli → CLI`) instead of routes.

## `verifyRouting`: route a card to its verify judges (`verify-judges.mjs`)

- `spineUnlessTestOnly` (string): the seat every non-test card gets. The spine resolves as `spineUnlessTestOnly`, else `panel.verifySpine`, else the built-in default `interface-craftsperson` (a bundled judge), so omitting both still yields a spine seat.
- `panelArbiter` (string, optional): the seat added when a card's `verify` includes `panel` (the scope/essence arbiter; e.g. `product-distiller`).
- `byFile` (`{match[],seat}[]`): if a card's `files` (lowercased) include any `match` fragment, add `seat`. The file a card edits is the truest signal of its subject.
- `byTitle` (`{match[],seat}[]`): high-precision title cues that add a seat.

Every `seat` named here should also appear in `config.panel`; `check-config.mjs` warns if not.

> **Known limitation: case-folded path normalization.** The same lowercasing applied to a card's
> `files` here is also what shapes the file-scope contention key the scheduler uses for
> file-disjointness. The path normalization LOWERCASES, deliberately shaped for the
> case-insensitive default filesystem on macOS and Windows. On a case-SENSITIVE filesystem two
> files that differ only in case would collapse to one contention key and be treated as the same
> file. This is an accepted trade-off (correct on the common FS, conservative on the rare one: it
> over-serializes rather than letting two writers collide), not a bug.

A card's verify seat set is the union of all matches (never the whole panel, because verify runs per-card and sequentially, so cost matters). Empty → just the spine.

> **Specialists are explicit project policy.** The starter presets contain no domain-specific
> specialist routing. When adding one, add its seat to the relevant panel array and add narrow
> `byFile`/`byTitle` cues grounded in that repository. Useful combinations include:
>
> - rendered interfaces: accessibility, latency-render, i18n, or artistic direction;
> - libraries and CLIs: tests, documentation, security, or performance;
> - services: security, observability, performance, or privacy;
> - collaborative or content systems: privacy, behavioral, growth, fixture, or metaphor review.
>
> These are recipes, not detection rules. An absent capability should never be inferred from the
> starter config.

## A code-mode example

The shipped `cc-autopilot.config.example.json` is the **visual** example. A code-only project (a CLI / library / service) sets `mode: "code"`, omits the `app` block, and points the engine at its source, its surfaces, and its gate suite (the verify verdict source). A minimal fully-commented code-mode config:

```jsonc
{
  "sprint": "quality-review",
  "branch": "quality-review",
  "mode": "code",
  "sourceDir": "src/",
  "code": { "surfaces": ["core", "public-interface"] }, // logical units the panel sweeps
  "exercise": "npm test",                           // how judges observe real behavior
  "gates":       { "build": "npm run build", "typecheck": "tsc --noEmit", "test": "npm test" },
  "verifyGates": { "typecheck": "tsc --noEmit", "test": "npm test" },  // the per-component verdict
  "bar": "...the code-quality + API-ergonomics standard...",
  "panel": {
    "audit":    ["software-engineer", "systems-simplifier", "product-distiller", "english-professor"],
    "generate": ["software-engineer", "systems-simplifier", "product-distiller"]
  },
  "verifyRouting": { "panelArbiter": "product-distiller",
                     "byFile": [{ "match": ["test", "spec"], "seat": "software-engineer" }] }
  // no "app" block; chrome-devtools not required
}
```
