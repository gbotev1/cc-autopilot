# Security

`cc-autopilot` is a developer tool. It drives a local web app, convenes an LLM judge panel, and acts on your working tree: it runs the gate commands configured in `cc-autopilot.config.json` and lets agents edit and `git restore` files in the repo it is pointed at. That power is the point, and it means **you own the trust boundary**. Review your config and the judge agents before you run a wave, and run it only against a repo and an app you trust.

## Trust model

The boundary is concrete, and the code already honors it.

Trusted, and treated as owner-authored code that runs with the engine's privileges:

- the `gates` / `verifyGates` commands in `cc-autopilot.config.json`,
- the `app.start` and exercise commands (baked into prompts and run by the workflow tooling, not by these scripts),
- the bar and branch baked into the generated workflow JS,
- the `agents/*.md` judge bodies, rendered into prompts.

A hostile config or a hostile judge `.md` is remote-code-execution by design: this is a tool you point at your OWN repo, so anything you author for it runs as you, and that is explicitly out of scope.

Untrusted, and hardened accordingly:

- board card file scopes and symbols, the card content fields (title, detail, surface) inlined into the generated workflow, and the git BASE ref.

The hardening that keeps each of these out of an execution path:

- **Git arguments never touch a shell.** The card-supplied symbol (`check-wired`) and the BASE ref (`assert-diff`) flow through `execFileSync`, not a shell, so a `$`, backtick, or `;` in either is an inert byte that is never expanded. That holds repo-wide: every git invocation in the codebase, not just these two, passes its arguments as a shell-free argv array (`execFileSync`, or `spawnSync` where a non-throwing exit status is what the caller needs; never `shell: true`). The BASE ref is refused outright if it begins with `-` (no real revision does), so a crafted ref like `--output=/abs/path` cannot be parsed as a git option (the guard stands in for `--end-of-options`, which git only grew in 2.24 while the engine keeps older gits in support), and the symbol is passed as the value of `git grep`'s `-e <needle>`, so a needle beginning with a dash is read as a pattern rather than a flag.
- **Only two engine subprocess sites use a shell or a command-string interpreter, and neither carries an untrusted field.** The first is `verify-gates`'s gate-pipeline `spawn` with `shell: true`: it runs only the config-authored `a && b && c` command, which the model above already trusts (the shell IS the `&&` operator there), never an untrusted field. The second is `manager-lock`'s stale-lock probe, which on the lock-conflict path runs `powershell.exe -Command` (Windows) or `ps` (POSIX) via `execFileSync` to read the lock-holder's process start time. Both interpolate only the lock file's PID, and the PID is `Number()`-parsed and rejected unless it is a positive integer (`Number.isInteger(pid) && pid > 0`) before it reaches either call, so nothing but digits can land in the PowerShell command string. (The self-test suites, which are excluded from the npm package but published here, additionally run `node -e` on fixed engine-authored program literals with no interpolation at all.)
- **Code generation goes through `JSON.stringify`.** Every untrusted field injected into the generated workflow JS is `JSON.stringify`-encoded, the correct escaping for a JS string literal, so card content cannot break out into code.
- **Card scopes cannot leave the repo, and the rule is enforced everywhere a scope is consumed.** `assertContentionPath` (in `contention.mjs`) rejects any scope carrying a glob wildcard (`*` or `?`), or that is a directory (trailing slash), rooted, drive-prefixed (`C:` or `C:/`), backslash-bearing, `..`-bearing, or a dots-only segment, so a card scope cannot point outside the repo-relative tree. Bracket character classes are deliberately admitted, because `app/[locale]`-style route directories are ubiquitous and legitimate; every git site that consumes a scope neutralizes them as literal path characters (`:(literal)` pathspecs and an explicit wildmatch escape), so they never act as patterns. This is not a single gate in the batcher: the same validator runs at every point a card scope is used, including when the card is claimed (`wave-state-core`), when its scope snapshot is captured (`component-scope`), at the pre-commit backstop (`assert-diff`), and in the batcher itself (`gen-fix-batch`). `component-scope` additionally re-checks at runtime, by diffing the working-tree snapshot, that a component edited no file outside its owned set, so a scope that passed validation still cannot be used to touch an unowned path.
- **Entries the snapshot cannot see through are refused, not skipped.** The runtime scope check compares two git tree hashes, so any entry whose tree record is not the bytes a worker reaches through it would let a write pass invisibly. Two kinds qualify and both are refused at snapshot time, on every snapshot: a **gitlink** (a nested repo, whose tree records only a commit hash) and a **symlink** (whose tree records the link text, never the referent, so a write through it could land anywhere on disk, including outside the repo). Refusing beats under-covering: the engine cannot verify content it cannot diff.
- **The board is data, never code.** Board and card content is only ever `JSON.parse`d and then rendered into prompt strings or `JSON.stringify`-encoded literals; it is never `eval`d or otherwise executed. The one dynamic-code site in the shipped runtime, `contention.mjs`'s `new Function` path-normalizer, compiles a fixed engine-authored template selected by boolean options (`caseFold`, `lossless`) and interpolates no board, card, or config value. (The self-test harnesses compile engine-authored source fixtures the same way; none compiles board content, and none ships in the npm package.)

A card field embedding the literal regen fence marker is inert, not just non-executable. Both generators (`gen-fix-batch`, `gen-panel`) read an immutable tracked template under the engine's `workflows/` and splice the wave's block into a *distinct* operational copy under the state dir's `generated-workflows/`; the next regen re-reads the template again, never the operational copy, so a marker baked into a card value is never re-scanned by a later splice and cannot make a subsequent rewrite fail. `rewriteFence` backs this with two separate refusals: a *template* carrying duplicated markers is refused on any splice, and a marker inside the generated *block* is refused when the rewrite is in place (same physical file in and out), which the engine generators never do. Combined with the `JSON.stringify` encoding above, a fence marker in card content is harmless text inside a string literal with no effect on this or any future generation. The board is owner-curated state regardless, so even that is not an external attack surface.

## What is outside the boundary

Three assumptions the model rests on, stated plainly rather than left implicit:

- **The state directory is trusted local state.** The engine keys `accept` on receipts written under the gitignored state dir, each bound to the working-tree hash it verified. Anyone who can write there can forge a green receipt, so the state dir deserves the same trust as the repo itself. It is a local working directory, not a shared or network-mounted one.
- **Installing the package runs no code of ours.** There are no `preinstall`/`postinstall` lifecycle scripts; the only executables are the two `bin` entries you invoke deliberately (`cc-autopilot init` and the doctor), and the runtime has no third-party dependencies at all. The `prepublishOnly` gate runs on the publisher's machine, never yours.
- **CI runs untrusted contributions with no secrets.** The workflow triggers on `pull_request` (never `pull_request_target`) with a read-only `contents: read` token on GitHub-hosted runners, so a fork's pull request cannot reach repository secrets or write to the repo.

## Reporting a vulnerability

If you find a security issue in the engine itself (for example, config or board input that causes an unintended command to run, or a path escape outside the configured repo):

1. Open a private GitHub security advisory on this repository (Security → Advisories → Report a vulnerability). This is the preferred path: it keeps the report confidential until a fix ships.
2. If advisories are unavailable to you, open a regular GitHub issue with enough to reproduce, and leave out anything sensitive.

Please don't disclose publicly until a fix is available. We'll acknowledge, confirm, and follow up on a reasonable timeline. There's no bug-bounty program.

