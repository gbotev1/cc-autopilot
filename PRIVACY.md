# Privacy Policy

**Effective date: July 29, 2026**

This policy covers `cc-autopilot`, a Claude Code plugin and companion npm engine published at [github.com/gbotev1/cc-autopilot](https://github.com/gbotev1/cc-autopilot).

## What cc-autopilot collects

Nothing. `cc-autopilot` collects no personal data, no usage data, and no telemetry. It has no servers, no analytics, and no accounts. Because nothing is collected, there is nothing to access, export, or delete.

## What cc-autopilot does with your data

Everything runs locally on your machine, inside your own repository:

- The judge agents, fixers, and engine scripts read and write files only in the repository you point them at.
- The sprint board, receipts, and logs are plain files in your repository or working directory. They never leave your machine unless you commit and push them yourself.
- In visual mode, the browser judges drive a browser against the app your config points at, normally one running on your own machine.

## What Claude Code does

`cc-autopilot` runs inside [Claude Code](https://claude.com/claude-code). Like anything you do in Claude Code, the content the agents read (source files, board cards, gate output, screenshots of your locally running app) is sent to Anthropic's API to be processed by the model. That handling is governed by Anthropic's own terms, not by this plugin:

- [Anthropic Privacy Policy](https://www.anthropic.com/legal/privacy)
- [Anthropic Commercial Terms of Service](https://www.anthropic.com/legal/commercial-terms)

`cc-autopilot` adds no data collection on top of what Claude Code itself does.

## Third parties

None. The plugin integrates with no third-party services. The optional npm engine (`npx cc-autopilot init`) is fetched from the public npm registry like any package, subject to [npm's privacy policy](https://docs.npmjs.com/policies/privacy).

## Changes

Any change to this policy will be made in this file, in this repository, with the effective date updated. The git history is the changelog.

## Contact

For any questions about this policy, please open an issue on the repository. For anything sensitive, use a private GitHub security advisory instead, as described in [SECURITY.md](SECURITY.md).
