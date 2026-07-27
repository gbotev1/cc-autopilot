// @ts-check
// detect-mode.mjs: the project-type signal rules, in one place.
//
// Both config.mjs (the live resolver, run at env resolution) and init.mjs (the scaffold-time
// suggestion, pre-config) classify a consumer's package.json as a front-end app vs a
// CLI/library. This module owns those rules so the two cannot drift. It does no config
// loading or repo-root lookup, so it can run before any cc-autopilot.config.json exists.

// Front-end = a dev/start script invoking one of these runners, OR one of these frameworks
// in dependencies/devDependencies.
export const DEV_SERVER_RE =
  /\b(vite|next\s+dev|webpack(-dev-server|\s+serve)|react-scripts|astro\s+dev|remix|nuxt|svelte)\b/i;

const FRONTEND_DEPS = [
  'react',
  'vue',
  'svelte',
  '@angular/core',
  'solid-js',
  'preact',
  'next',
  'nuxt',
  'astro',
  '@remix-run/react',
];

/** @param {PackageShape} pkg */
const hasDevServer = (pkg) => {
  const s = pkg.scripts ?? {};
  return DEV_SERVER_RE.test(`${s['dev'] ?? ''} ${s['start'] ?? ''}`);
};

/** @param {PackageShape} pkg */
const hasBin = (pkg) =>
  typeof pkg.bin === 'string'
    ? pkg.bin.length > 0
    : Boolean(pkg.bin && typeof pkg.bin === 'object' && Object.keys(pkg.bin).length > 0);

// A present-but-empty entry point ('' main, {} exports) exposes nothing and carries NO
// signal; a bare truthiness test would let an empty exports object classify as code.
/** @param {unknown} v @returns {boolean} */
const hasEntrypoint = (v) => {
  if (typeof v === 'string') return v.length > 0;
  if (typeof v === 'object' && v !== null) return Object.keys(v).length > 0;
  return Boolean(v);
};

// The shared classifier: 'visual' | 'code' | null (null = no clear signal). Front-end wins
// over CLI/lib on a tie. Returns null rather than guessing when nothing matches.
/**
 * @param {PackageShape | null | undefined} pkg
 * @returns {'visual' | 'code' | null}
 */
export function detectMode(pkg) {
  return detectModeReason(pkg).mode;
}

// Same classification as detectMode, plus WHICH specific signal fired, so a caller that
// wants to explain the result (the doctor's mode: line) can report the real detected signal
// instead of re-guessing at it from the outside. Single owner of both the classification and
// its explanation, so they can never drift apart the way a hand-duplicated explanation would.
/**
 * @param {PackageShape | null | undefined} pkg
 * @returns {{ mode: 'visual' | 'code' | null, reason: string | null }} reason is null only when mode is null
 */
export function detectModeReason(pkg) {
  if (!pkg) return { mode: null, reason: null };
  // Front-end signals first, so front-end wins on a tie: a dev-server script (a `dev`/`start`
  // that invokes a dev-server runner), then a front-end framework in dependencies/devDependencies.
  if (hasDevServer(pkg))
    return { mode: 'visual', reason: 'a dev/start script invokes a dev-server runner' };
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  if (FRONTEND_DEPS.some((d) => d in deps))
    return { mode: 'visual', reason: 'a front-end framework dependency is present' };
  // Then CLI/library signals. A non-empty `bin` field is decisive on its own; an empty `bin`
  // ({} or '') is a valid-but-pointless npm field and carries NO signal. Otherwise a non-empty
  // `main`/`exports` counts as code, but only with no dev-server script (already ruled out above:
  // hasDevServer returned early, so it is known false here).
  if (hasBin(pkg)) return { mode: 'code', reason: 'package.json has a non-empty `bin`' };
  if (hasEntrypoint(pkg.main) || hasEntrypoint(pkg.exports))
    return { mode: 'code', reason: 'package.json has `main`/`exports`, no dev-server script' };
  return { mode: null, reason: null };
}
