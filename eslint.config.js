// Minimal ESLint flat config. Recommended rules only, not pedantic.
//
//   scripts/**/*.mjs   plain Node ESM, run with `node`. These get the full lint.
//   workflows/**/*.js  dispatched by the Claude Code workflow engine, which evaluates
//                      each file inside a wrapper that injects `agent`/`Workflow` and
//                      permits a top-level `return`. The files mix `export const meta`
//                      (module syntax) with that top-level `return` (function syntax),
//                      which no standard parser sourceType accepts standalone, so they are
//                      ignored here. The `lint` script still names `workflows` (with
//                      --no-error-on-unmatched-pattern) so the command stays honest if they
//                      ever become plain modules.
import js from '@eslint/js';

const nodeGlobals = {
  process: 'readonly',
  console: 'readonly',
  Buffer: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  fetch: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  queueMicrotask: 'readonly',
  structuredClone: 'readonly',
  TextEncoder: 'readonly',
  TextDecoder: 'readonly',
  AbortController: 'readonly',
  AbortSignal: 'readonly',
};

// Never flag caught errors or `_`-prefixed args/vars that are intentionally ignored.
const unusedVars = [
  'error',
  { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
];

export default [
  {
    ignores: ['node_modules/**', 'workflows/**'],
  },
  {
    files: ['scripts/**/*.mjs'],
    ...js.configs.recommended,
    linterOptions: {
      reportUnusedDisableDirectives: 'error',
    },
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...nodeGlobals },
    },
    rules: {
      ...js.configs.recommended.rules,
      'no-unused-vars': unusedVars,
    },
  },
];
