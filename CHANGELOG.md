# Changelog

All notable changes to cc-autopilot are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project aims to follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html). This file is the human record of what changed.

## [Unreleased]

Stay tuned.

## [0.3.0] - 2026-07-27

The initial public release of `cc-autopilot`: a Claude Code plugin plus a dependency-free Node 22 engine that runs a perpetual panel of judge agents to audit, fix, and build a codebase, verifying every change through a browser or a gate suite before it commits. Highlights of what this release ships:

- **Two core invariants, machine-enforced.** One writer per file by construction (union-find clustering with a hard-fail on any shared file), and no unverified-failing change in a commit (per-card revert, WIRED dead-stub checks, and tree-bound accept receipts in code mode).
- **A 22-seat judge panel plus a synthesizer**, each a single sharp lens, convened per mode (all 22 in visual mode, the 13 surface-independent seats in code mode).
- **Two verify modes on one engine:** visual (browser-judged, one card at a time) and code (your gate suite, run per component), with `"auto"` mode resolution that stops with a clear error rather than guessing.
- **A two-track install:** the plugin via the marketplace, the engine scaffolded into a consumer repo by `npx cc-autopilot init`, with a config doctor, panel generator, and an end-to-end self-test as the executable spec.
- **An enforcement ledger** recording the deliberate enforce-or-decline ruling for every normative claim in the manual and schemas.

[Unreleased]: https://github.com/gbotev1/cc-autopilot/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/gbotev1/cc-autopilot/releases/tag/v0.3.0
