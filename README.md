# cc-autopilot

[![ci](https://github.com/gbotev1/cc-autopilot/actions/workflows/ci.yml/badge.svg)](https://github.com/gbotev1/cc-autopilot/actions/workflows/ci.yml)
[![license: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![node >=22](https://img.shields.io/badge/node-%3E%3D22-43853d.svg)](package.json)
[![npm](https://img.shields.io/npm/v/cc-autopilot.svg)](https://www.npmjs.com/package/cc-autopilot)

> AI writes code faster than you can read it. That leaves two bad options: review every diff and
> become the bottleneck, or merge on faith and ship whatever the model produced.

`cc-autopilot` is the third option. A panel of judge agents reads your project, fixes what's broken, builds what's missing, and verifies every change through a browser or your gate suite before it commits. Failing work is reverted, not merged. When the board drains, the panel refills it, and the loop runs until you stop it. It ships as a [Claude Code](https://claude.com/claude-code) plugin: point it at your repo or your running app.

It doesn't replace review of your architecture. It enforces a bar you author on the work you would otherwise merge unread.

Two invariants are what make leaving it unattended defensible:

- **One writer per file.** Each fixer owns a file-disjoint slice of the tree, so no two can ever touch the same file. Guaranteed by construction, not by convention.
- **Nothing unverified reaches git.** Anything that fails live verification is `git restore`d before the commit lands, so history never carries an unverified-failing change. In code mode this is machine-enforced, not merely instructed: `accept` refuses a component unless it can produce receipts proving the gates ran green over exactly the locked cards, against a working tree whose hash matches the one `accept` is looking at right now. Edit a file after the gates passed and the receipt no longer describes the tree, so it is void and the run happens again. Visual mode gets the same revert rule but not the same proof: a browser judgment can't be re-checked from a file, so there the manager's verify loop enforces it.

```
AUDIT/GENERATE → TRIAGE → BATCH → FIX → VERIFY → REVIEW → COMMIT (perpetual loop)
```

Want to run it now? Skip to [Quick start](#quick-start). Otherwise, let's see how a single wave would run:

## One wave, start to finish

**1. The panel finds the work.** A panel of judge agents sweeps your running app, hunting for debt and proposing net-new features in a single pass. Each finding becomes a card carrying its best guess at the files it touches. This is the first entry on the virtual sprint board:

```json
{
  "id": "CORE-014",
  "kind": "task",
  "title": "Invalid configuration fails without an actionable error",
  "files": ["src/config.ts", "src/errors.ts"],
  "status": "todo"
}
```

**2. The batcher proves the fixers can't collide.** The rule is simple: cards that share a file go to one agent, cards that share none go to different agents. This grouping is the [contention invariant](#the-two-core-ideas), and it works because each card declares exact, complete files. The engine treats what a worker actually touched as authoritative and rejects any write outside the files it was given.

```
CORE-014  {config.ts, errors.ts} ─┐
                                  ├─ share errors.ts ──► component A (one agent owns both cards)
CORE-021  {parser.ts, errors.ts} ─┘
CORE-019  {public-api.ts}       ──── no shared file ──► component B (a different agent)
```

**3. The fixers edit the one real tree.** No worktrees, no stale base, no diff to reapply. Each component's sole writer edits the live HEAD.

**4. The manager grades each fix, and reverts what fails.** The browser judges in visual mode, the gate suite in code mode. Everything is held to your [bar](#the-panel-is-your-definition-of-quality).

| Card | Verdict | What happens |
|---|---|---|
| CORE-014 | PASS | kept, committed |
| CORE-021 | PASS | kept, committed |
| CORE-019 | FAIL | `git restore`d before anything commits |

**5. The queue refills itself.** When it drains, the panel reconvenes and refills the sprint board. The loop runs until you stop it.

That's the whole product. Everything below is reference.

## The two core ideas

These are what make `cc-autopilot` more than just a clever prompt.

**One writer per file.** Picture each card as a dot, with a line between any two that share a file. The graph splits into islands, with no file bridging two of them. The engine hands each island to one agent, the sole writer of every file in it. Since two islands can never share a file, no two agents can ever write to the same file.

`gen-fix-batch.mjs` builds those islands with union-find, then **hard-fails the wave if any two share a file**. It rejects fuzzy scopes too: a glob or a bare directory is refused, because the contention key has to name concrete files or the disjointness proof is meaningless.

One detail worth calling out, because it is the kind of thing that rots silently: the grouping report you read and the code that does the grouping share a path normalizer, generated from `normalizePath.toString()`, and a self-test asserts the two are byte-identical. The explanation cannot drift from the logic that ran. Full mechanics in [`orchestrator.md`](orchestrator.md).

**Nothing unverified reaches git.** Fixes edit the real tree on the live HEAD. Then, separately, the manager verifies each one, and a failing change is `git restore`d before anything commits. Unjudged work stays unstaged until it passes, so it never reaches history.

### Why not just run Claude in a loop?

Because a bare loop has neither invariant and no bar. Two looped agents will eventually edit the same file, and the loser's work silently vanishes; here that collision is impossible by construction. A loop commits whatever the model produced; here every change is verified live, against the real app or the real gate suite, and reverted on failure before anything commits. And a loop grades its own homework; here a separate judge panel holds every change to a written standard you author.

## The panel is your definition of quality

The panel doesn't encode some universal "good." **It represents your project's definition of quality.** `cc-autopilot` ships **22 judge agents** in `agents/` rather than baking one in, plus a `synthesizer` that fuses their verdicts into a roadmap. Each judge is one sharp lens, named in `config.panel` and backed by a single `agents/<name>.md` file, so adding your own is easy. The roster is a starting point: reshape it to your project and your taste.

The spine in both modes is `software-engineer` (correctness, state, edge cases) and `product-distiller` (what earns its place, what to cut), and the starter presets build out from there to the full panel your mode supports. Which judges apply depends on the mode:

| Mode | Default panel |
|---|---|
| **visual** (browser) | all 22 judges |
| **code** (gate suite) | the 13 that don't need a rendered surface. The 9 that do sit out: interface craft, UX, a11y, render latency, art direction, i18n, and similar. |

The presets convene everything applicable so nothing is missed out of the box; drop any seat you don't want firing on every card. The full roster, the exact visual-vs-code applicability, and per-card routing are in [`config.schema.md`](config.schema.md).

### A proxy, not an oracle

The bar is a non-deterministic LLM-judge panel running in a loop that manufactures its own work, so it's naturally subject to Goodhart's Law: optimize a proxy hard enough and it stops measuring the real thing. `cc-autopilot` doesn't pretend otherwise. Four checks bound what the panel can pass through:

- **The WIRED check kills dead code.** A fix can add an export or a CSS class that builds fine but nothing calls, shipping a feature that exists on disk and not on screen. Every new symbol must be referenced, not just declared.
- **Per-card revert** keeps unverified-failing work out of git.
- **Guardrails** stop the panel relitigating questions you've already closed.
- **A human spot-audit reminder** fires once the gap since your last recorded audit reaches 10 waves (the default; set 0 to silence), and keeps firing until you record that you did one.

The first three are automatic. The last one only warns, never blocking the loop, because what it's asking for is your eyes, and no check can fake those.

The honesty goes one level deeper. Every normative claim in the operating manual and the schemas is inventoried in [`enforcement-ledger.md`](enforcement-ledger.md), which records for each one whether it is machine-refused at a named owner (and pinned by a named self-test) or deliberately left as prose at a stated price. When a claim can't be honestly enforced, the ledger says so and explains why, instead of dressing a suggestion up as a guarantee. That ledger is also self-defending: an audit finding that relitigates a settled entry is dropped, exactly like a guardrail.

## Quick start

Two tracks: a **plugin** (the `/cc-autopilot` skill and the judge agents, installed once into Claude Code) and the **engine** (the Node scripts and config, scaffolded into your repo). Install the plugin first and then the engine.

**Track A: install the plugin.** In Claude Code:

```
/plugin marketplace add gbotev1/cc-autopilot
/plugin install cc-autopilot@cc-autopilot
```

Reload (or restart Claude Code) to activate the skill and judges. They install globally, so every repo on your machine gets them.

**Track B: scaffold the engine.** From your repo root, `npx cc-autopilot init` lays down the engine under `cc-autopilot/`, a `cc-autopilot.config.json` at your repo root, and a starter board. Re-running is safe: your config and board are never overwritten (the engine directory is refreshed; see [Updating](#updating)).

**Then, in order:**

1. **Fill in `cc-autopilot.config.json`.** The branch, your app's URL plus surfaces plus viewports (or, in code mode, the source dir and gate commands), and the `panel`. Every field is documented in [`config.schema.md`](config.schema.md).

   Three fields are the ones you actually author over time. **`bar`** is your quality standard. **`doctrine`** is the set of product invariants the panel must build with rather than against. **`guardrails`** are questions you've already closed and the panel must never reopen. `bar` and `doctrine` ship a generic starter so a fresh scaffold runs out of the box, and the doctor nudges you to replace them; `guardrails` ships empty and fills up as you tell the panel no.
2. **Run the doctor:** `node cc-autopilot/scripts/check-config.mjs` validates the config, resolves the mode, and tells you exactly what to fix if something is off. (Also available as `npx -p cc-autopilot cc-autopilot-doctor`.)
3. **Bake the config into the panel:** `node cc-autopilot/scripts/gen-panel.mjs` (once now, then after any config change).
4. **Visual mode only:** start your dev server (whatever `config.app.start` points at).
5. **Run it:** `/cc-autopilot`. For the perpetual loop, run it under `/loop`, Claude Code's built-in recurring-run skill: `/loop /cc-autopilot`. Stop it whenever you like, Ctrl-C included: nothing mid-wave ever commits, and the next run's crash reaper resets the board.

Read [Requirements](#requirements) and [Cost](#cost) before you start.

## Updating

Re-run `npx cc-autopilot@latest init` from your repo root. The vendored engine under `cc-autopilot/` (scripts, workflows, agents, and the doc set) is overwritten with the new version; your `cc-autopilot.config.json` and board are preserved. Re-run `gen-panel.mjs` afterward so the generated workflows pick up the refreshed engine.

## See it run before you trust it

The repo ships an end-to-end self-test, the closest thing to a working demo. No mocks. `npm test` stands up a throwaway consumer repo in a temp dir, copies the engine in, and drives the real tools:

```
gen-panel → doctor → triage → gen-fix-batch (clustering) → archive
```

It asserts the real behavior at each stage: the doctor passes on a well-formed consumer, triage turns raw panel output into collision-free cards, file-disjoint cards split into sole-writer components (the contention invariant, on real data), and a finished card compacts off the board. It also proves the refusals: a stale receipt, an edit landing after the gates passed, a scope that tries to leave the repo, and a tree entry the snapshot can't see through each have to fail in the exact way the design promises. Exit 0 means the adoption path runs clean on a fresh repo. These assertions are the engine's executable spec: the contract any change must keep green.

## Two modes, one engine

`config.mode` selects the verify strategy and defaults to `"auto"`:

- **visual:** a web app, verified through a browser by the panel one card at a time.
- **code:** a CLI, library, or service with no rendered surface. The panel reads source and exercises the tool; the verdict is your gate suite, run per component.

In `"auto"`, the doctor reads your app URL and `package.json` and prints what it resolved and why; when the signals are ambiguous it **stops with a clear error** rather than guess wrong for a whole sprint.

## Clients

If mode is the verify strategy, `config.client` is the agent runtime. The engine targets **Claude Code**: `"claude-code"` is the only value that validates, and the default when the field is absent. Every client-specific fact (the browser-observation wording, how panel seats resolve to agent files) lives behind one import point, `scripts/clients.mjs`, so adding a second runtime is a contained change rather than a grep across the engine. Details in [`config.schema.md`](config.schema.md).

## Requirements

- **Claude Code** and **Opus access.** Judges and hard fixes run on Opus by name, dropping to Sonnet for mechanical fixes to keep cost down.
- **Node 22+** (dependency-free plain ESM at runtime). Linux, macOS, and Windows are all supported: CI runs the full self-test suite on all three, on Node 22 and 24.
- A **git** repo (the per-card revert uses `git restore`).
- A **dev server you can run locally** (visual mode) or a **gate suite** (code mode).
- The **chrome-devtools MCP server**, visual mode only. Code projects need no browser integration. The MCP browser profile is shared per machine: if another session's automation browser is already holding it, the manager's first browser call can refuse to launch until that orphaned Chrome is closed (the orchestrator manual documents the recovery).

> **Windows caveat, code mode.** A missing or mistyped gate command should read as "could not run" (verdict UNKNOWN, work kept), not as a failing suite. `cmd.exe` usually reports a missing command with the same exit code as a genuine gate failure, so on Windows a `gates`/`verifyGates` typo can read as red and revert work that was fine. Double-check your gate commands there. POSIX shells get the full protection.

## Cost

This is a perpetual panel loop that doesn't self-throttle on spend. Each wave convenes a panel and verifies per card, and the `/loop` cadence runs it indefinitely, so the token bill grows for as long as you let it. For a rough sense of scale: a full visual refill convenes all 22 panel judges (each in both audit and generate), plus the synthesizer and the per-card Opus verify seats, so measure your first wave's spend before you `/loop` it. You own the dial: set the cadence, and interrupt whenever you want.

## Publishing and license

This repo is both the plugin and its own single-plugin marketplace: point `/plugin marketplace add` at any fork to self-host.

Contributions are welcome: [CONTRIBUTING.md](CONTRIBUTING.md) has the house rules and the gate suite. The trust model and how to report a vulnerability are in [SECURITY.md](SECURITY.md), and release history is in [CHANGELOG.md](CHANGELOG.md).

Licensed under the [Apache License 2.0](LICENSE): use, modify, and redistribute in open or closed work,
with an explicit patent grant. Retain the `NOTICE` attribution.

## Disclosure

`cc-autopilot` was built by George Botev with heavy AI assistance. I wrote the design, the invariants, and the enforcement model; most of the code was AI-generated against that spec and reviewed by me. The parts I'd point at as mine are the ones this README spends its time on: deciding that file-disjointness had to be proven by construction rather than asked for nicely, that a verification receipt is worthless unless it's stamped with the tree it vouches for, and that [`enforcement-ledger.md`](enforcement-ledger.md) had to record every claim the code does *not* enforce.

It wasn't built by `cc-autopilot` itself. Yet.
