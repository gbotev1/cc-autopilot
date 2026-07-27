# Contributing

`cc-autopilot` is a small, single-purpose engine. Keep changes small and in the grain of what's here.

## Run the tests

```bash
npm test     # selftest.mjs (end-to-end) + selftest-coverage.mjs + selftest-flow.mjs (manager-flow invariants)
```

The selftest is the contract every change must satisfy. It builds a throwaway consumer repo in a temp dir, copies the engine in, and drives the real tools end to end (gen-panel → doctor → triage → gen-fix-batch → archive) against it. A correct change keeps it green; if you touch the engine, extend it to cover what you changed.

## Run the type checker

```bash
npm run typecheck
```

The source remains plain Node ESM in `.mjs` and `.js` files. TypeScript is a development-only checker: `allowJs` and `checkJs` validate every source file with strict null, optional-property, index-access, unused-code, and unchecked-index checks, while `noEmit` ensures the command never compiles or rewrites the shipped source. Treat parsed JSON and caught values as `unknown` until runtime checks narrow them. Do not use `any` to bypass a boundary. Add or refine JSDoc types when changing engine data shapes, and keep `scripts/types.d.ts` and `workflows/workflow-globals.d.ts` aligned with the runtime contracts they describe.

## Run the doctor

```bash
node scripts/check-config.mjs     # or: npm run doctor
cc-autopilot-doctor               # the installed bin, same script
```

The doctor validates a consumer's `cc-autopilot.config.json` against itself and the repo before a wave runs. Exit 0 means ready; exit 1 prints the blocking problems and stops.

## Repo layout in one breath

A deterministic `.mjs` engine under `scripts/`, `.js` workflow orchestration under `workflows/`, and `.md` contracts at the root. Keep pure domain logic in focused modules such as `contention.mjs`; keep filesystem and process orchestration in the single-shot CLI scripts. `orchestrator.md` is the operating manual, while `board.schema.md` and `config.schema.md` define the persisted contracts.

## House conventions

- **Dependency-free ESM.** No runtime deps. Development-only tooling such as TypeScript, ESLint, and Prettier belongs in `devDependencies` and must not be imported by shipped source. Plain `.mjs` runs directly against the Node 22 standard library (the `engines.node` floor; Node 20 is end-of-life).
- **Match the surrounding idiom.** Read the neighboring file before you write: same naming, same comment voice, same error style. The engine reads as one hand; keep it that way.
- **Functional, not class-based.** No classes, no `this`. Behavior is plain exported functions and frozen-object registries; state lives in board and config files and is passed explicitly. Keep pure algorithms importable and testable. When a workflow cannot import one, generate its embedded adapter from the same function source, as `contention.mjs` does.
- **No em dashes or en dashes anywhere.** A colon is the only acceptable substitution; otherwise rewrite the sentence. This holds in code, comments, and docs, and CI enforces it: the build fails on any em or en dash in the tree.
- **Keep the contracts honest.** If you change a board field or a config key, update `board.schema.md` / `config.schema.md` in the same change. The doctor and the schema are the source of truth a consumer reads.
- **Honor the enforcement ledger.** `enforcement-ledger.md` records the deliberate enforce-or-decline ruling for every normative claim in the manual and the schemas; consult it before filing or acting on a finding, because a review or audit pass that re-litigates a ledger entry is dropped, and new evidence that genuinely reprices an entry edits the entry first, files the finding second.

## Windows and git portability ledger

CI runs the suite on ubuntu, macos, and windows because this engine leans on git and shell semantics that genuinely diverge across them, and every divergence so far was written on macOS and caught only by windows-latest. This repo's history gets squashed, so commit messages do not survive as documentation: every Windows-only CI failure gets an entry here plus a selftest pin that runs on windows-latest, so the same divergence cannot be silently re-introduced.

- **git cannot open `os.devNull` as an explicit config path on Windows** (the `\\.\nul` device-namespace form): every `check-ignore` probe exits 128 and the gitignore oracle silently degrades to the lexical fallback. Neutralize git config by staging a zero-byte temp file instead, identical behavior on all three OSes. Owner: `git-io.mjs` (`makeIgnoreProbes`); pins: the doctor/init ignore-probe tests.
- **cmd.exe reports a not-found gate command as a generic exit 1**, not its 9009 ERRORLEVEL, so the could-not-run rescue (exit 2) cannot distinguish it from a proven-red suite there. The taxonomy stays POSIX-first with 9009 mapped best-effort, and the limitation is stated in `verify-gates.mjs`, `orchestrator.md`, and the README. Owner: `verify-gates.mjs`; pin: VG-1e.
- **git for Windows normalizes backslashes in pathspecs to forward slashes before matching**, so backslash-escaping wildmatch specials (`:(glob)app/\[locale\]/**`) silently loses its escapes there: the real bracket subtree reads as a false dead stub while sibling paths leak into the wired floor. Escape by character-class wrapping instead (`[[]`, `[]]`, `[*]`, `[?]`), which contains no backslash for Windows to rewrite and matches identically on POSIX. Owner: `check-wired.mjs` (`wildmatchLiteral`); pins: the bracket-dir wired tests.

## Proposing a judge

A judge is a panel seat: an `agents/<name>.md` agent with a sharp, single lens, plus its name wired into `config.panel` (and `verifyRouting` if it gates verification). Add the agent file, keep its lens distinct from the existing seats, and follow the shape of the starter judges. The doctor warns if a routed seat is missing from the panel, so close that loop.

## Proposing a fix

Open an issue or PR with the smallest change that fixes one thing. Keep `npm test` green, run the doctor if you touched config handling, and state in the PR which environment fact or contract your change rests on.

## Publishing

`npm run prepublishOnly` chains every gate (test, lint, typecheck, format check, plugin validation). Plugin validation needs the `claude` CLI; where it is absent the script prints a skip and continues (the same guarded skip CI uses), so run it on a machine with the CLI before tagging a release.

