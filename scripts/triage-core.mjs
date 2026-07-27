// @ts-check
// Pure normalization, deduplication, and card allocation for triage. The kind/severity boundary
// clamps print coercion warnings to stderr; nothing else here does I/O.

import { isCanonicalContentionPath, normalizePath } from './contention.mjs';
import { legalVerifyTagsForMode } from './config-core.mjs';
import { isPlainObject } from './errors.mjs';
import { mintUniqueId } from './board-io.mjs';

/** @type {Record<'audit'|'panel-generate', { defaultKind: CardKind, evidenceLabel: string }>} */
const SOURCES = {
  audit: { defaultKind: 'bug', evidenceLabel: 'audit' },
  'panel-generate': { defaultKind: 'feature', evidenceLabel: 'generate' },
};

// Kind and severity route model tiers and batching priority downstream, so an off-enum value from
// a panel seat is clamped HERE, at the untrusted-input boundary, instead of flowing through and
// skewing that routing. Absent/null/empty values take the silent default (the item did not try to
// say anything); a present-but-unrecognized value is coerced with a stderr warning.
// CARD_KINDS is the single runtime owner of the kind enum: the KINDS lookup, the coercion warning
// text, and the selftest lock on the types.d.ts union + board.schema.md enum all derive from it, so
// the enum lives in exactly one place at runtime.
export const CARD_KINDS = /** @type {const} */ ([
  'bug',
  'task',
  'chore',
  'feature',
  'intuitiveness',
]);
/** @type {ReadonlySet<string>} */ const KINDS = new Set(CARD_KINDS);

// SEVERITY_LEVELS is the single runtime owner of the severity enum: clampSeverity derives its
// recognized set from this array, and the panel-workflow schema enums are baked from it (gen-panel.mjs)
// so a hand-copied ['high','med','low'] literal cannot drift from the coercion the intake boundary does.
export const SEVERITY_LEVELS = /** @type {const} */ (['high', 'med', 'low']);
/** @type {ReadonlySet<string>} */ const SEVERITIES = new Set(SEVERITY_LEVELS);

// GENERATE_KINDS is the generate-proposable SUBSET of CARD_KINDS: sprint-generate lets a seat propose
// only these greenfield kinds ('feature'/'intuitiveness'); the debt kinds ('bug'/'task'/'chore') are
// emitted by the audit path, which carries no kind (SOURCES.audit clamps to 'bug'). gen-panel.mjs bakes
// this into sprint-generate's kind enum so the panel prompt and CARD_KINDS cannot drift.
export const GENERATE_KINDS = /** @type {const} */ (['feature', 'intuitiveness']);
// Self-check on import (same fail-loud-on-import style as tags.mjs/statuses.mjs): GENERATE_KINDS is a
// derived subset, so a member that is not in CARD_KINDS is a typo that would bake an unproposable kind.
for (const kind of GENERATE_KINDS) {
  if (!KINDS.has(kind)) {
    throw new Error(`cc-autopilot: GENERATE_KINDS entry '${kind}' is not present in CARD_KINDS`);
  }
}

const SEVERITY_HIGH_ALIASES = new Set(['critical', 'blocker', 'p0']);

// `verify` routes the verdict downstream exactly like kind/severity route tiers and batching:
// verify-judges.mjs seats judges off it and IS_HARD_FIX_FN keys the model tier off its 'panel'
// tag, all by raw string tests, so an off-enum value ('tset', 'visual+test') would silently pull
// the wrong gate and the wrong tier with no diagnostic. Clamp it HERE, at the same untrusted-input
// boundary that clamps kind/severity, against the MODE-scoped legal set (legalVerifyTagsForMode,
// config-core.mjs, the single owner gen-panel.mjs also bakes into the panel-proposal schema). Unlike
// kind/severity there is no safe universal fallback value (the right default is per-mode), so an
// off-enum OR mode-illegal value folds to undefined with a stderr warning and the `?? defaultVerify`
// backstop at card mint fires.

/** @param {unknown} raw @param {string} where @returns {CardSeverity} */
function clampSeverity(raw, where) {
  if (raw === undefined || raw === null || raw === '') return 'med';
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (SEVERITIES.has(value)) return /** @type {CardSeverity} */ (value);
  if (SEVERITY_HIGH_ALIASES.has(value)) return 'high';
  if (value === 'medium') return 'med';
  console.error(
    `cc-autopilot: ${where} severity ${JSON.stringify(raw)} is not ${SEVERITY_LEVELS.join('/')}; coerced to med.`,
  );
  return 'med';
}

// Absence/empty folds silently (the item did not try to say anything, same rule as the
// trimmedToUndefined fold below); a present-but-off-enum value is a named coercion warning. A
// recognized value is stored in its canonical trimmed/lowercased spelling, matching clampKind.
// Arrays (Card.verify is string|string[]) clamp element-wise: every element must be an enum
// member or the whole value folds: a half-recognized combo would still misroute.
// The `legal` set is MODE-scoped (legalVerifyTagsForMode, config-core.mjs): a 'visual'/'test+visual'
// tag is unroutable in code mode (no browser), so in code mode it folds to undefined with a warning
// and the per-mode `?? defaultVerify` backstop fires, instead of persisting a tag verify-judges and
// IS_HARD_FIX_FN would then route the wrong verdict/tier off. gen-panel.mjs filters the same set out
// of its proposal schema; this clamp is the intake gate for hand-authored / cross-mode cards that
// bypass that schema, so both enforce ONE rule.
/** @param {unknown} raw @param {string} where @param {ReadonlySet<string>} legal @returns {string|string[]|undefined} */
function clampVerify(raw, where, legal) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const canonical = (/** @type {unknown} */ entry) =>
    typeof entry === 'string' ? entry.trim().toLowerCase() : '';
  if (typeof raw === 'string') {
    const value = canonical(raw);
    if (value === '') return undefined;
    if (legal.has(value)) return value;
  }
  if (Array.isArray(raw)) {
    if (raw.length === 0) return undefined; // [].join(' ') is '', defeating the ?? backstop
    const values = raw.map(canonical);
    if (values.every((value) => legal.has(value))) return values;
  }
  console.error(
    `cc-autopilot: ${where} verify ${JSON.stringify(raw)} is not one of ${[...legal].join('/')} (or an array of them) for this mode; dropped so the per-mode default applies.`,
  );
  return undefined;
}

/** @param {unknown} raw @param {CardKind} fallback @param {string} where @returns {CardKind} */
function clampKind(raw, fallback, where) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (KINDS.has(value)) return /** @type {CardKind} */ (value);
  console.error(
    `cc-autopilot: ${where} kind ${JSON.stringify(raw)} is not one of ${CARD_KINDS.join('/')}; coerced to bug.`,
  );
  return 'bug';
}

// The one intake rewrite normalizeItems applies to `files`: an ABSOLUTE path that sits inside
// `repoRoot` becomes its repo-relative form. Judges observing a live tree emit absolute paths
// routinely, and the old verbatim persistence surfaced the defect waves later, at claim time
// (found live on the first external pilot); it also blinded dedup, since an absolute spelling
// never file-intersects the relative spelling of the same scope. Conservative by construction:
// the prefix match is exact (after the same NFC + backslash fold every comparison in
// contention.mjs starts with), and the stripped remainder must pass isCanonicalContentionPath,
// gen-fix-batch's own acceptance rule, so the rewrite can never mint a key that gate would
// reject. Anything else returns undefined and the caller keeps the original spelling for the
// advisory warning path below.
/** @param {string} file @param {string|undefined} repoRoot @returns {string|undefined} */
function repoRelativeRewrite(file, repoRoot) {
  if (!repoRoot) return undefined;
  const fold = (/** @type {string} */ value) => value.normalize('NFC').replace(/\\/g, '/');
  const root = fold(repoRoot).replace(/\/+$/, '');
  if (root === '') return undefined;
  const path = fold(file);
  if (!path.startsWith(`${root}/`)) return undefined;
  const relative = path.slice(root.length + 1);
  return isCanonicalContentionPath(relative) ? relative : undefined;
}

const STOP_WORDS = new Set([
  'the',
  'a',
  'an',
  'of',
  'to',
  'in',
  'on',
  'and',
  'or',
  'for',
  'with',
  'your',
  'you',
  'is',
  'it',
  'at',
]);

const TITLE_OVERLAP_DUP = 0.6;

/**
 * @typedef {object} TriageItem
 * @property {string} title
 * @property {CardKind} kind
 * @property {CardSeverity} severity
 * @property {string|undefined} surface
 * @property {string} detail
 * @property {string[]} files
 * @property {string|string[]|undefined} verify
 * @property {'audit'|'panel-generate'} source
 * @property {string|undefined} seat
 * @property {string|undefined} why
 */

/**
 * @param {unknown[]} items
 * @param {'audit'|'panel-generate'} source
 * @param {string} inputLabel
 * @param {ReadonlySet<string>} legalVerify the mode-scoped legal verify tags (legalVerifyTagsForMode)
 * @param {string|undefined} repoRoot the resolved repo root; absolute file scopes inside it rewrite to repo-relative
 * @returns {TriageItem[]}
 */
function normalizeItems(items, source, inputLabel, legalVerify, repoRoot) {
  return items.map((item, index) => {
    if (!isPlainObject(item))
      throw new Error(
        `cc-autopilot: ${inputLabel} is malformed: ${source} item ${index} must be an object.`,
      );
    const value = /** @type {Record<string, unknown>} */ (item);
    if (typeof value['title'] !== 'string' || value['title'].trim() === '')
      throw new Error(
        `cc-autopilot: ${inputLabel} is malformed: ${source} item ${index} must have a non-empty string title.`,
      );
    if (value['files'] !== undefined && !Array.isArray(value['files']))
      throw new Error(
        `cc-autopilot: ${inputLabel} is malformed: ${source} item ${index} files must be an array when present.`,
      );
    if (Array.isArray(value['files']) && value['files'].some((file) => typeof file !== 'string'))
      throw new Error(
        `cc-autopilot: ${inputLabel} is malformed: ${source} item ${index} files must contain only strings.`,
      );
    const where = `${inputLabel}: ${source} item ${index}`;
    // The one sanctioned intake repair, before the advisory probe: an absolute path inside the
    // repo root rewrites to its repo-relative contention key (repoRelativeRewrite above owns the
    // rule and its rationale). Each rewrite is noted on stderr so the scope review can audit it.
    const files = /** @type {string[]} */ (value['files'] ?? []).map((file) => {
      const rewritten = repoRelativeRewrite(file, repoRoot);
      if (rewritten === undefined) return file;
      console.error(
        `cc-autopilot: ${where} file ${JSON.stringify(file)} is absolute but inside the repo; rewritten to ${JSON.stringify(rewritten)}.`,
      );
      return rewritten;
    });
    // Advisory only, same boundary as the kind/severity clamps: everything the rewrite above
    // could not repair is persisted VERBATIM (orchestrator.md step 3 has the manager tighten
    // scopes between triage and batch), so a path that would fail gen-fix-batch's hard
    // assertContentionPath gate is named HERE, where it enters, instead of surfacing several
    // manager steps later at batch time. Warn, never reject: the manager review step exists to
    // fix exactly this. isCanonicalContentionPath is that gate's own rule in its non-throwing
    // form (contention.mjs owns both so they cannot drift), which is all an advisory probe
    // needs: no throw to catch and discard.
    for (const file of files)
      if (!isCanonicalContentionPath(file))
        console.error(
          `cc-autopilot: ${where} file ${JSON.stringify(file)} is not a reliable contention key; tighten it during scope review or gen-fix-batch will reject the batch.`,
        );

    // An optional string that arrives EMPTY (or whitespace-only) is folded to undefined here, at the
    // one intake door, so the `?? default` backstops downstream (surface -> defaultSurface; verify
    // applies the same fold inside clampVerify) actually fire. Without this fold an explicit ''
    // counts as "present" and defeats the nullish coalesce: an empty surface would route to the
    // empty Set (skipping dedup). Title is non-empty by validation above and detail is display text
    // where '' is a valid "no detail", so neither is folded.
    const trimmedToUndefined = (/** @type {unknown} */ raw) => {
      if (typeof raw !== 'string') return undefined;
      const trimmed = raw.trim();
      // Return the TRIMMED value, not raw: a whitespace-padded surface ('cli ') would otherwise
      // persist verbatim onto the board and miss every exact-match lookup downstream (the
      // idPrefixBySurface key, dedup route bucketing).
      return trimmed === '' ? undefined : trimmed;
    };
    return {
      title: value['title'],
      kind: clampKind(value['kind'], SOURCES[source].defaultKind, where),
      severity: clampSeverity(value['severity'], where),
      surface: trimmedToUndefined(value['surface']),
      detail: typeof value['detail'] === 'string' ? value['detail'] : '',
      files,
      verify: clampVerify(value['verify'], where, legalVerify),
      source,
      seat: typeof value['seat'] === 'string' ? value['seat'] : undefined,
      why: typeof value['why'] === 'string' ? value['why'] : undefined,
    };
  });
}

// Word segmentation for the dedup tokens. Intl.Segmenter (Node >= 22 ships full ICU), NOT an
// ASCII regex strip: the old `[^a-z0-9 ]` pass deleted every non-ASCII character, so any
// non-Latin title (CJK, Cyrillic, Greek) tokenized to the EMPTY set, tokenOverlap's empty-set
// guard returned 0 forever, and title dedup was permanently dead for those cards (every audit
// re-filed already-fixed findings as new work). The 'und' locale word segmenter handles both the
// space-separated scripts and the unspaced ones (CJK), and `isWordLike` drops the
// punctuation/whitespace segments the regex used to strip.
const WORD_SEGMENTER = new Intl.Segmenter('und', { granularity: 'word' });

/** @param {unknown} value @returns {Set<string>} */
function titleTokens(value) {
  if (typeof value !== 'string') return new Set();
  const tokens = new Set();
  for (const { segment, isWordLike } of WORD_SEGMENTER.segment(value.toLowerCase())) {
    if (!isWordLike || STOP_WORDS.has(segment)) continue;
    // The short-word noise filter applies to ASCII only: 'is'/'to'-class fillers are what it
    // exists to drop, while a 1-2 character CJK segment is a real content word.
    if (segment.length <= 2 && /^[\x20-\x7e]+$/.test(segment)) continue;
    tokens.add(segment);
  }
  return tokens;
}

/** @param {Set<string>} left @param {Set<string>} right @returns {number} */
function tokenOverlap(left, right) {
  if (!left.size || !right.size) return 0;
  let matches = 0;
  for (const token of left) if (right.has(token)) matches++;
  return matches / Math.min(left.size, right.size);
}

// A surface is a comma-list of routes; two cards share a surface when their route sets intersect.
// Split once per card (the pool precomputes this beside titleTokens/files) and compare with
// `intersects` below, so the dedup scan never re-splits a surface string per candidate.
/** @param {unknown} surface @returns {Set<string>} */
function routes(surface) {
  return new Set(
    String(surface ?? '')
      .split(',')
      .map((route) => route.trim().toLowerCase())
      .filter(Boolean),
  );
}

/** @param {{ files?: unknown }} card @returns {Set<string>} */
function filesOf(card) {
  if (!Array.isArray(card.files)) return new Set();
  return new Set(
    card.files
      .filter(/** @type {(file: unknown) => file is string} */ ((file) => typeof file === 'string'))
      .map(normalizePath),
  );
}

/** @param {Set<string>} left @param {Set<string>} right @returns {boolean} */
function intersects(left, right) {
  for (const value of left) if (right.has(value)) return true;
  return false;
}

/**
 * @param {object} options
 * @param {Card[]} options.existingCards
 * @param {unknown[]} options.findings
 * @param {unknown[]} options.proposals
 * @param {string} options.inputLabel
 * @param {'visual'|'code'} options.mode the resolved sprint mode (scopes which verify tags are legal)
 * @param {string} options.defaultSurface
 * @param {string} options.defaultVerify
 * @param {(item: Pick<TriageItem, 'surface' | 'kind'>) => string} options.prefixFor
 * @param {string} [options.repoRoot] the resolved repo root; an absolute file scope inside it rewrites to repo-relative at intake
 * @returns {{ added: Card[], skipped: Array<{ title: string, dupOf?: string, dupStatus?: string }>, findingCount: number, proposalCount: number }}
 */
export function triageCards({
  existingCards,
  findings,
  proposals,
  inputLabel,
  mode,
  defaultSurface,
  defaultVerify,
  prefixFor,
  repoRoot,
}) {
  // The mode-scoped legal verify set, built once (legalVerifyTagsForMode owns the rule, shared with
  // gen-panel.mjs's proposal schema) and threaded into both normalizeItems passes so a code-mode
  // sprint never persists a browser-only verify tag onto a card.
  const legalVerify = new Set(legalVerifyTagsForMode(mode));
  const candidates = [
    ...normalizeItems(findings, 'audit', inputLabel, legalVerify, repoRoot),
    ...normalizeItems(proposals, 'panel-generate', inputLabel, legalVerify, repoRoot),
  ];
  const usedIds = new Set(existingCards.map((card) => card.id));
  const nextId = (/** @type {string} */ prefix) => mintUniqueId(usedIds, `${prefix}-`);

  // One dedup-pool entry per existing card. `routes` stays eager: it is cheap and the match
  // predicate consults it for EVERY candidate. `titleTokens` (an Intl.Segmenter pass) and
  // `files` (a compiled normalizePath walk per file) are memoized thunks instead, computed on
  // the first route hit: the predicate short-circuits on route intersection, so on a mature
  // board most pool entries (the whole archived-stub tail, retained precisely to sit in this
  // pool) are never tokenized at all. The memo keeps the per-entry invariant the comment below
  // relies on: work runs at most once per entry, never per candidate.
  /** @param {Card} card @returns {{ card: Card, routes: Set<string>, titleTokens: () => Set<string>, files: () => Set<string> }} */
  const poolEntry = (card) => {
    /** @type {Set<string>|null} */ let tokens = null;
    /** @type {Set<string>|null} */ let cardFiles = null;
    return {
      card,
      routes: routes(card.surface),
      titleTokens: () => (tokens ??= titleTokens(card.title)),
      files: () => (cardFiles ??= filesOf(card)),
    };
  };
  const pool = existingCards.map(poolEntry);
  /** @type {Card[]} */
  const added = [];
  /** @type {Array<{ title: string, dupOf?: string, dupStatus?: string }>} */
  const skipped = [];

  // A candidate scans the pool linearly and takes the FIRST entry (pool insertion order) that
  // clears all three dedup predicates: shared surface routes, title-token overlap at or above the
  // threshold, and either card lacking files OR their files intersecting. Every predicate compares
  // the candidate's sets against the pool entry's precomputed ones (titleTokens/files/routes): the
  // board grows monotonically (archive-done stubs settled cards in place, keeping their surface
  // for exactly this dedup), so per-entry work must not be re-derived per candidate. Freshly
  // minted cards are appended to the pool below so later candidates in this convening dedup
  // against them too.
  for (const candidate of candidates) {
    const candidateSurface = candidate.surface ?? defaultSurface;
    const candidateTitleTokens = titleTokens(candidate.title);
    const candidateFiles = filesOf(candidate);
    const candidateRoutes = routes(candidateSurface);

    const match = pool.find(
      (entry) =>
        intersects(candidateRoutes, entry.routes) &&
        tokenOverlap(candidateTitleTokens, entry.titleTokens()) >= TITLE_OVERLAP_DUP &&
        !(candidateFiles.size && entry.files().size && !intersects(candidateFiles, entry.files())),
    );
    const duplicate = match?.card;

    if (duplicate) {
      skipped.push({
        title: candidate.title,
        ...(duplicate.id === undefined ? {} : { dupOf: duplicate.id }),
        ...(duplicate.status === undefined ? {} : { dupStatus: duplicate.status }),
      });
      continue;
    }

    /** @type {Card} */
    const card = {
      // The id-prefix decision reads exactly two fields (the surface-defaulted surface and the
      // kind); pass them explicitly rather than a whole-item clone that hides the dependency.
      id: nextId(prefixFor({ surface: candidateSurface, kind: candidate.kind })),
      kind: candidate.kind,
      severity: candidate.severity,
      surface: candidateSurface,
      title: candidate.title,
      detail: candidate.detail,
      evidence: `[${SOURCES[candidate.source].evidenceLabel}/${candidate.seat ?? '?'}]${candidate.why ? ` ${candidate.why}` : ''}`,
      files: candidate.files,
      status: 'todo',
      source: candidate.source,
      verify: candidate.verify ?? defaultVerify,
      blockedBy: [],
    };
    added.push(card);
    // Append the freshly minted card to the pool so later candidates in THIS convening dedup against
    // it too. It joins at the end, after every existing card, so an existing match still wins the
    // first-match scan. The candidate's sets are already computed, so seed the entry's memo thunks
    // with them (the minted card's routes derive from the effective, defaulted surface).
    pool.push({
      card,
      routes: candidateRoutes,
      titleTokens: () => candidateTitleTokens,
      files: () => candidateFiles,
    });
  }

  return {
    added,
    skipped,
    findingCount: findings.length,
    proposalCount: proposals.length,
  };
}
