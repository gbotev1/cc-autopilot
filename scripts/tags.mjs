#!/usr/bin/env node
// @ts-check
// tags.mjs: the project's discovery keywords, in one place.
//
// Three surfaces advertise this project: the npm keywords, the Claude plugin manifest, and the
// GitHub topics. This module owns the canonical list. The two in-repo surfaces (npm keywords,
// plugin manifest) are pure projections over it and the self-test rejects their drift; the GitHub
// surface (topics + the About description, whose in-repo owner is package.json) is applied
// manually (`--gh` prints the sync commands), so the live repo is only as current as the last
// sync.
import { pathToFileURL } from 'node:url';
import { enginePkg } from './engine.mjs';

// The canonical ordered keyword list. npm keywords get the full set (npm has no topic cap and
// rewards breadth); the narrower surfaces filter this down.
export const TAGS = [
  'claude-code-plugin',
  'claude-code',
  'claude',
  'anthropic',
  'ai-agents',
  'autonomous-agents',
  'coding-agent',
  'multi-agent',
  'subagents',
  'agent-orchestration',
  'agentic',
  'autonomous',
  'code-review',
  'code-quality',
  'llm',
  'llm-judge',
  'judge-panel',
  'parallel-agents',
  'automation',
  'developer-tools',
  'orchestrator',
  'claude-code-skill',
];

// The GitHub topics projection. GitHub caps a repo at 20 topics, so the canonical list is trimmed
// to fit: 'automation' is too generic to rank in GitHub topic discovery, and 'autonomous' is an
// adjective fully covered by 'autonomous-agents' (which stays). Dropping both leaves exactly 20
// topics, the GitHub cap, with the high-traffic 'llm' in the set.
const GH_DROP = new Set(['automation', 'autonomous']);
export function topics() {
  return TAGS.filter((t) => !GH_DROP.has(t));
}

// The Claude plugin manifest keyword set: this project's Claude/Anthropic identity plus the
// shared engine terms.
const CLAUDE_KEEP = new Set([
  'claude-code-plugin',
  'claude-code',
  'claude',
  'anthropic',
  'multi-agent',
  'agent-orchestration',
  'judge-panel',
  'llm-judge',
  'parallel-agents',
  'code-review',
  'code-quality',
  'autonomous',
]);
export function claudeKeywords() {
  return TAGS.filter((t) => CLAUDE_KEEP.has(t));
}

// Self-check (runs on import, cheap): every projection filters TAGS by set membership, so a set
// entry naming a string absent from TAGS contributes nothing silently. A typo'd (or orphaned by a
// TAGS edit) CLAUDE_KEEP entry quietly shrinks the manifest's keywords; a typo'd GH_DROP entry
// quietly stops dropping and pushes topics() past GitHub's 20-topic cap. Assert every member of
// every keep/drop set exists in TAGS so the single-source guarantee can't rot unnoticed.
const TAG_SET = new Set(TAGS);
const KEEP_SETS = { CLAUDE_KEEP, GH_DROP };
for (const [name, set] of Object.entries(KEEP_SETS)) {
  for (const t of set) {
    if (!TAG_SET.has(t)) {
      throw new Error(`cc-autopilot: ${name} entry '${t}' is not present in TAGS`);
    }
  }
}

// CLI tail: `node scripts/tags.mjs` prints a report of the three surfaces; `--gh` prints the
// ready-to-run gh commands that sync the GitHub repo (About description + topics) to the in-repo
// owners.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--gh')) {
    // Print a REPLACING sync. `gh repo edit --add-topic` is additive, which once let topics
    // removed from TAGS (the codex set) linger on the live repo after a sync; the topics PUT
    // endpoint replaces the whole set, so pasting these lines makes the live repo exactly match
    // the in-repo owners. The repo slug and the About description derive from package.json so
    // this file never duplicates either (the self-test pins the other description copies to
    // package.json and holds it under GitHub's 350-char About cap). enginePkg (engine.mjs) is
    // the one owner of the engine package.json read; its missing-file degrade to {} lands in
    // the pointed no-slug refusal below rather than a raw ENOENT.
    const pkg = enginePkg();
    const slug = String(pkg.repository?.url ?? '').match(/github\.com[/:]([^/]+\/[^/.]+)/)?.[1];
    if (!slug)
      throw new Error('cc-autopilot: package.json repository.url does not name a GitHub repo');
    // The About is emitted inside shell double quotes, where `"`, `$`, `\` and backticks still
    // expand; a description containing one would corrupt the paste, so refuse loudly instead.
    const about = String(pkg.description ?? '');
    if (!about || /["$\\`]/.test(about))
      throw new Error(
        'cc-autopilot: package.json description is empty or contains a shell-expanding character (", $, \\, backtick); reword it or rework the --gh quoting',
      );
    const flags = topics()
      .map((t) => `-f "names[]=${t}"`)
      .join(' ');
    console.log(`gh repo edit ${slug} --description "${about}"`);
    console.log(`gh api -X PUT repos/${slug}/topics ${flags}`);
  } else {
    console.log(
      [
        `npm keywords      (${TAGS.length}): ${TAGS.join(', ')}`,
        `github topics     (${topics().length}): ${topics().join(', ')}`,
        `claude manifest   (${claudeKeywords().length}): ${claudeKeywords().join(', ')}`,
      ].join('\n'),
    );
  }
}
