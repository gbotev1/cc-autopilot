// @ts-check
// Canonical file identity and connected-component clustering for sole-writer dispatch.
//
// SCOPE OF THE IDENTITY GUARANTEE: the contention key is a purely LEXICAL canonicalization of the
// path string (it never touches the filesystem). This is deliberate and load-bearing: the key must
// be computable from a card's declared scope alone (no repo checkout at triage/plan time) and must
// embed into workflow files verbatim via normalizePath.toString() (COMPONENTS_FN below), which
// cannot do I/O. The cost is that the key cannot see through filesystem-level ALIASES: two lexically
// distinct paths that resolve to one real file via a symlinked or hard-linked directory
// ('linkdir/x.ts' vs 'realdir/x.ts' where linkdir -> realdir) get DIFFERENT keys and so land in
// different sole-writer components, which could then both edit the one backing file. cc-autopilot's
// model assumes card scopes name files by their real, in-repo path (a normal source tree has no
// symlinked directories crossing component boundaries); a repo that routes editable source through
// intra-repo symlinks is outside that assumption. assertContentionPath enforces the LEXICAL half of
// the guarantee (the displayed path and its key always name the same file, see the strict-key check
// there); it does not, and by design cannot here, resolve symlinks.

/** @typedef {{ id: string, files?: string[] }} ScopedCard */

// The local filesystem's case behavior: macOS and Windows development filesystems treat two
// case-spellings as one real file; Linux keeps them distinct. Tree-facing callers
// (assert-diff.mjs, component-scope.mjs) key their case fold off this.
const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32';

/**
 * Compile a path canonicalizer for identity comparisons on the supported development filesystems.
 * Every build shares this one source template (the slash/NFC/'.'-'..'/trailing-dot-space walk) and
 * differs ONLY in whether the final case fold runs and whether the LOSSY steps run, so two builds
 * can never disagree about which real file a path names beyond the transforms they were asked for.
 * The compiled function has no free variables (the options are baked in as source), so its
 * toString() is a complete, named `function normalizePath` declaration that generators can embed in
 * workflow files, which cannot import.
 *
 * `lossless` (default false) drops the three whitespace/dot-collapsing steps: the outer .trim(), the
 * per-segment .trim(), and the trailing '[. ]+' strip. The lossy default is the file-identity key
 * (two spellings of the same real file collapse); the lossless form preserves every byte except the
 * genuinely-equivalent '', '.', '//', and '..' collapses, so assertContentionPath can compare the
 * two and reject a scope whose lossy key would name a DIFFERENT file than the path shown. Deriving
 * both from this one template is load-bearing: the strict-vs-key comparison only holds if the two
 * walks stay identical apart from those three steps, which a shared source guarantees.
 * Module-local by design: normalizePath, normalizeLocalPath, normalizeDeclaredPath, and
 * strictContentionKey below are the four owned builds, and exporting the factory would invite a
 * caller to compile a fifth divergent walk, re-opening exactly the drift this module centralizes.
 * @param {{ caseFold: boolean, lossless?: boolean }} options
 * @returns {(value: unknown) => string}
 */
function makeNormalizePath({ caseFold, lossless = false }) {
  const trimInput = lossless ? '' : '.trim()';
  const trimSegment = lossless ? 'rawSegment' : 'rawSegment.trim()';
  const stripTrailing = lossless ? '' : "\n    segment = segment.replace(/[. ]+$/, '');";
  const source = `function normalizePath(value) {
  const input = String(value).normalize('NFC').replace(/\\\\/g, '/')${trimInput};
  const rooted = input.startsWith('/');
  const segments = [];
  for (const rawSegment of input.split('/')) {
    let segment = ${trimSegment};
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }${stripTrailing}
    if (segment) segments.push(segment);
  }
  const joined = (rooted && segments.length ? '/' : '') + segments.join('/');
  return ${caseFold ? 'joined.toLowerCase()' : 'joined'};
}`;
  return /** @type {(value: unknown) => string} */ (new Function(`return (${source});`)());
}

// The contention key folds case UNCONDITIONALLY: two case-spellings of one file must share a
// sole writer even when the batch is authored on Linux and applied on macOS, so the key must be
// filesystem-independent. Tree-facing comparisons (assert-diff.mjs, component-scope.mjs) build
// their variant from the same factory with the fold conditional on CASE_INSENSITIVE_FS; the
// conditional fold is their ONE intended divergence from this key.
export const normalizePath = makeNormalizePath({ caseFold: true });

// The tree-facing variant, owned here so the two callers cannot hand-build divergent copies. It
// folds case only on a case-insensitive filesystem (CASE_INSENSITIVE_FS): tree-facing comparisons
// (assert-diff.mjs, component-scope.mjs) must read two case-spellings as one file exactly when the
// local filesystem does, so a case-distinct stray is caught on Linux and reconciled on macOS. This
// is the deliberate divergence from the key variant above (which folds unconditionally): copying
// the key variant onto a Linux checkout would fold Foo.tsx and foo.tsx into one path and let a
// case-twin stray through, while copying the local variant into the contention key would let two
// Linux-authored case-twins claim separate sole writers that then collide on a macOS apply.
export const normalizeLocalPath = makeNormalizePath({ caseFold: CASE_INSENSITIVE_FS });

// The persistence variant: the same lossy walk as the contention key but case-PRESERVED, for the
// one place a normalized path is STORED rather than compared: cursor.keptFiles (wave-state-core.mjs
// acceptComponent). Once archive-done.mjs stubs the done cards (stripping files/result), that union
// is the manager's only on-board copy of the wave's kept files, and it feeds tree-facing
// comparisons that are case-sensitive on Linux (assert-diff's kept union at CHECKPOINT, e.g. on a
// crash-resumed wave), where a case-FOLDED 'src/app.tsx' would never match the tree's real
// 'src/App.tsx': the verified edit would read as UNEXPECTED residue plus a MISSING kept file, and
// the printed remediation would revert verified work. So case information must survive
// persistence; every COMPARISON against the stored entries folds both sides through normalizePath
// (the key variant) at compare time instead, keeping the claim freeze case-insensitive.
export const normalizeDeclaredPath = makeNormalizePath({ caseFold: false });

// The input normalization escapesRepo below requires ("a forward-slashed, trimmed path"): its
// startsWith('/'), drive-prefix, and '..'-segment guards all assume backslashes are already
// forward slashes and outer whitespace is stripped, so a caller normalizing differently (or not
// at all) silently defeats containment. Every caller also REUSES the normalized string after the
// check (pathOf resolves it, the validators re-test it), so this returns the normalized value
// rather than normalizing inside escapesRepo and discarding it. Single owner: the callers
// (assertContentionPath here, config.mjs pathOf, config-validation.mjs's sourceDir/paths checks,
// check-wired.mjs, init.mjs)
// must not hand-copy the idiom, or the containment rule and its inputs drift per site.
/** @param {unknown} value @returns {string} the forward-slashed, trimmed path escapesRepo expects */
export const normalizeRepoRel = (value) => String(value).replace(/\\/g, '/').trim();

// Shared by assertContentionPath (exact-file scopes) and config-validation.mjs's directory-path
// checks: a path that is rooted (leading '/'), a Windows drive-letter prefix, or carries a literal
// '..' segment can escape the repository no matter what else is true of it, so both callers reject
// on exactly these three conditions. The drive guard matches ANY leading `X:` (with or without a
// slash): `C:foo.ts` is a drive-RELATIVE Windows path, just as outside the repo as `C:/foo.ts`. A
// POSIX file literally named `C:foo.ts` is indistinguishable from that drive-relative form, so it
// is rejected too: the deliberate cost of a filesystem-independent key. Each caller layers its OWN
// additional, non-shared constraints on top (assertContentionPath also rejects
// globs/trailing-slash/backslash, which are invalid for an exact file but legitimate in a
// directory path; config-validation.mjs's paths are directories, so it does not).
/** @param {string} trimmed a forward-slashed, trimmed path @returns {boolean} */
export const escapesRepo = (trimmed) =>
  trimmed.startsWith('/') ||
  /^[A-Za-z]:/.test(trimmed) ||
  trimmed.split('/').some((segment) => segment.trim() === '..');

// Canonical segment form of a repo-relative path, for segment-wise identity and containment
// compares: normalizeRepoRel's backslash-fold + trim (above; never a hand-copied spelling), then
// the no-op segments ('', '.') dropped so two spellings of one path ('src/./a.ts', 'src//a.ts',
// './notes/board.json') key equal. Everything else, a '..' segment included, passes through
// verbatim: each consumer's own gate rejects the escape class before comparing (escapesRepo via
// repoPathProblem for config paths; check-wired's scope keying tolerates it as an ordinary
// segment). Owned here beside normalizeRepoRel (the walk both consumers wrap) with
// strictlyUnderSegments below: check-wired.mjs (grep-scope pathspec keying) and
// config-validation.mjs (the live-state containment rule) once carried byte-parallel private
// copies of the pair, which is exactly the drift this module exists to centralize.
/** @param {string} value @returns {string[]} */
export const repoRelSegments = (value) =>
  normalizeRepoRel(value)
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.');

// Segment-wise STRICT containment over repoRelSegments output: is `child` a strict descendant of
// `ancestor`? Comparing whole segments keeps 'liba/subx' out of 'liba/sub' (a string prefix is
// not an ancestor), and strictness (the child must be LONGER) keeps equal paths out of each
// other, so check-wired's nesting closure can never drop both members of an equal pair and
// config-validation's containment rule refuses a live-state path equal to the state dir itself.
/** @param {string[]} child @param {string[]} ancestor @returns {boolean} */
export const strictlyUnderSegments = (child, ancestor) =>
  child.length > ancestor.length && ancestor.every((segment, i) => child[i] === segment);

// The STRICT canonical form: the SAME slash/NFC/'.'-'..'/'//' walk as normalizePath (built from the
// one shared makeNormalizePath template, not a hand-copied fourth walk), but with `lossless` set so
// the three lossy steps (outer .trim(), per-segment .trim(), trailing '[. ]+' strip) are skipped. It
// collapses ONLY the genuinely-equivalent spellings ('', '.', '//', '..'), so any byte normalizePath
// would silently discard survives here. assertContentionPath rejects a scope whose key (normalizePath,
// lossy) differs from this strict form: when they diverge, the displayed scope and the contention key
// name DIFFERENT files, so a distinct on-disk stray ('src/a.ts ' beside the owned 'src/a.ts') would
// fold onto the owned key and slip past every path-keyed gate (component-scope's owned-set check,
// assert-diff's kept-set check) into the wave commit. It is case-preserving (caseFold:false): the fold
// is orthogonal to this structural check. Sharing the template is what keeps the strict-vs-key
// comparison honest, since the two walks can only ever differ by those three intended steps.
const strictContentionKey = makeNormalizePath({ caseFold: false, lossless: true });

// Control characters (C0 range plus DEL) have no place in a repo-relative file scope: a NUL is
// preserved verbatim into the contention key (so it names a path that can never be diffed), while
// a tab/newline/CR is stripped by normalizePath's segment .trim() and collapses the scope onto a
// neighbour's key. Neither the strict-key comparison below nor the glob/backslash checks catch an
// INTERIOR control char that both forms preserve identically, so reject them explicitly. Exported
// as the single owner of the class: check-wired.mjs's card.symbols guard refuses the same range
// (no legitimate identifier or selector carries one, and `git grep -e` SPLITS an embedded newline
// into separate patterns, silently changing what is counted).
// eslint-disable-next-line no-control-regex
export const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

/**
 * Require an exact repository-relative file path suitable for contention analysis.
 * @param {string} path
 * @param {string} [label]
 * @returns {string}
 */
export function assertContentionPath(path, label = 'path') {
  if (!isCanonicalContentionPath(path))
    throw new Error(
      `cc-autopilot: ${label} "${path}" is not a plain repo-relative file path (it is a glob, directory, absolute/rooted/drive-prefixed, backslash, '..'-bearing, dots-only-segment, control-character, or whitespace-padded scope whose contention key would name a different file), so it has no reliable contention key. Use an exact repo-relative file path.`,
    );
  return path;
}

/**
 * Non-throwing form of assertContentionPath's rule: does `path` name a file whose contention key
 * (normalizePath) reliably names that same file? A path fails when a lossy normalization step would
 * rewrite it (leading/trailing/interior whitespace, a trailing dot, a control char) so the key
 * folds onto a DIFFERENT real file's key, or when it is not an exact repo-relative file at all
 * (glob/directory/absolute/backslash/'..'). The tree-facing gates (component-scope.mjs,
 * assert-diff.mjs) call this on every actual on-disk path git reports: a changed file that is NOT
 * canonical can never legitimately equal a validated owned/kept entry, so folding it via
 * normalizeLocalPath would let a distinct stray ('src/a.ts ' beside the owned 'src/a.ts') pass as
 * in-scope; treating a non-canonical actual path as out-of-scope closes that hole at the comparison
 * site the same way assertContentionPath closes it at the declaration site. Single owner of the
 * rule so the throwing and predicate forms cannot drift.
 * @param {string} path
 * @returns {boolean}
 */
export function isCanonicalContentionPath(path) {
  const trimmed = normalizeRepoRel(path);
  const key = normalizePath(path);
  // Ordered cheapest-first so the OR short-circuits before the expensive strict-key walk. The
  // strict-key term is LAST (bar nothing cheaper): the key (normalizePath, lossy) must name the SAME
  // file as the strict canonical form (strictContentionKey, the same walk with the lossy steps
  // skipped), or a lossy operation (a trailing space/dot, an interior whitespace-only segment,
  // leading/trailing whitespace, or a segment the normalizer erases entirely like '...') has
  // silently rewritten the path so a distinct stray could fold onto this key undetected. Compare
  // through the shared walk so the fold does not create a spurious mismatch: strictContentionKey is
  // case-preserving, so lowercase it before comparing to isolate the STRUCTURAL divergence. (This
  // subsumes the older erased-segment/dots-only guard: an erased segment always makes them diverge.)
  const invalid =
    /[*?]/.test(path) ||
    CONTROL_CHARS.test(path) ||
    trimmed.endsWith('/') ||
    path.includes('\\') ||
    escapesRepo(trimmed) ||
    key === '' ||
    key !== strictContentionKey(path).toLowerCase();
  return !invalid;
}

/**
 * Group cards by transitive file overlap using union-find with path compression and union by size.
 * @param {ScopedCard[]} cards
 * @returns {ScopedCard[][]}
 */
export function connectedComponents(cards) {
  const parent = new Map(cards.map((card) => [card.id, card.id]));
  const size = new Map(cards.map((card) => [card.id, 1]));

  /** @param {string} id @returns {string} */
  const find = (id) => {
    const directParent = parent.get(id);
    if (directParent === undefined) throw new Error(`cc-autopilot: unknown card id "${id}".`);
    let root = directParent;
    while (parent.get(root) !== root) {
      const next = parent.get(root);
      if (next === undefined) throw new Error(`cc-autopilot: broken component parent for "${id}".`);
      root = next;
    }
    let current = id;
    while (parent.get(current) !== root) {
      const next = parent.get(current);
      if (next === undefined) break;
      parent.set(current, root);
      current = next;
    }
    return root;
  };

  /** @param {string} left @param {string} right */
  const union = (left, right) => {
    let leftRoot = find(left);
    let rightRoot = find(right);
    if (leftRoot === rightRoot) return;
    if ((size.get(leftRoot) ?? 1) < (size.get(rightRoot) ?? 1))
      [leftRoot, rightRoot] = [rightRoot, leftRoot];
    parent.set(rightRoot, leftRoot);
    size.set(leftRoot, (size.get(leftRoot) ?? 1) + (size.get(rightRoot) ?? 1));
  };

  const firstOwner = new Map();
  for (const card of cards) {
    for (const file of card.files ?? []) {
      const key = normalizePath(file);
      const owner = firstOwner.get(key);
      if (owner === undefined) firstOwner.set(key, card.id);
      else union(card.id, owner);
    }
  }

  /** @type {Map<string, ScopedCard[]>} */
  const groups = new Map();
  for (const card of cards) {
    const root = find(card.id);
    const group = groups.get(root);
    if (group) group.push(card);
    else groups.set(root, [card]);
  }
  return [...groups.values()];
}

/**
 * Assert that no canonicalized file is claimed by two DIFFERENT components (cards within one
 * component legitimately share files; that overlap is exactly what fused them). The union-find in
 * connectedComponents guarantees this by construction, so a throw here means the clustering or
 * the card scopes regressed, never a condition a well-formed batch can reach.
 * @param {ScopedCard[][]} componentCards
 * @returns {void}
 */
export function assertComponentsFileDisjoint(componentCards) {
  /** @type {Map<string, { component: ScopedCard[], cardId: string }>} */
  const fileOwner = new Map();
  for (const component of componentCards) {
    for (const card of component) {
      for (const file of card.files ?? []) {
        const key = normalizePath(file);
        const owner = fileOwner.get(key);
        if (owner && owner.component !== component) {
          throw new Error(
            `cc-autopilot: contention invariant violated: components [${owner.component
              .map((c) => c.id)
              .join(', ')}] and [${component
              .map((c) => c.id)
              .join(
                ', ',
              )}] both write ${key} (via ${owner.cardId} and ${card.id}). Two sole-writer agents would collide on the same file. This is a bug in the clustering or the card scopes.`,
          );
        }
        fileOwner.set(key, { component, cardId: card.id });
      }
    }
  }
}

// Workflow files cannot import modules, so generators embed a self-contained adapter.
// normalizePath's toString() is a NAMED function declaration, so interpolating it as a statement
// hoists `normalizePath` inside components(), and the baked connectedComponents body (which calls
// normalizePath directly) binds to that hoisted declaration.
export const COMPONENTS_FN = `function components(cards) {
  ${normalizePath.toString()}
  const cluster = ${connectedComponents.toString()}
  return cluster(cards)
}`;
