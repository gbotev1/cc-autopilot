// Ambient declarations for the Claude Code workflow runtime.
//
// workflows/*.js are NOT plain modules: the workflow engine evaluates each inside a wrapper that
// injects `agent`/`parallel`/`pipeline`/`phase`/`log`/`workflow`/`args`/`budget` and permits a
// top-level `return`. eslint ignores these files for that reason (see eslint.config.js). TypeScript
// (checkJs) CAN read them as modules, so we declare the injected globals here as ambient names and
// relax the top-level-return rule per file with a `// @ts-nocheck`-free path: the `export {}` below
// keeps this a module-scoped ambient file that `tsconfig.include` picks up.
//
// These mirror the Workflow tool's documented surface. Schema-shaped results flow through agent()'s
// generic, inferred from the annotated binding at each call site; no ambient `any` is allowed to
// bypass workflow checks.

declare global {
  /** Spawn a subagent; a `schema` option makes the result the validated object of that shape. */
  function agent<T>(prompt: string, opts: AgentOptions & { schema: object }): Promise<T>;
  /** Spawn a subagent; without a `schema` the result is the raw text reply. */
  function agent(prompt: string, opts?: AgentOptions): Promise<string>;

  /** Run thunks concurrently (a barrier); each rejected thunk resolves to null. */
  function parallel<T>(thunks: Array<() => Promise<T>>): Promise<Array<T | null>>;

  /** Run each item through all stages independently (no barrier between stages). */
  function pipeline<T, R>(
    items: readonly T[],
    ...stages: Array<(prev: unknown, item: T, i: number) => R | Promise<R>>
  ): Promise<R[]>;

  /** Start a new progress phase; subsequent agent() calls group under it. */
  function phase(title: string): void;

  /** Emit a progress line to the user. */
  function log(message: string): void;

  /** Run another workflow inline as a sub-step. */
  function workflow(nameOrRef: string | { scriptPath: string }, args?: unknown): Promise<unknown>;

  /** The value passed as the Workflow `args` input, verbatim (undefined if not provided). */
  const args: unknown;

  /** The turn's token budget directive. */
  const budget: {
    total: number | null;
    spent(): number;
    remaining(): number;
  };

  /** An item a judge could not settle without an owner ruling, tagged with its seat. */
  interface SeatEscalation {
    seat: string;
    item: string;
  }

  /** A judge's single biggest-weakness note, tagged with its seat. */
  interface SeatWeakness {
    seat: string;
    note: string;
  }

  /**
   * sprint-audit.js top-level return. `note` is set only by the inert-template guard.
   * `fingerprint` is the panel-staleness receipt gen-panel.mjs baked into the dispatched copy
   * (config-core.mjs panelFingerprint over the exact config + engine version); the manager
   * threads it into the merged triage-input, where triage.mjs refuses a missing or stale one.
   */
  interface AuditWorkflowResult {
    mode: 'audit';
    surfaces: string[];
    seats: string[];
    findings: Record<string, unknown>[];
    escalations: SeatEscalation[];
    weaknesses: SeatWeakness[];
    fingerprint: string;
    note?: string;
  }

  /**
   * sprint-generate.js top-level return. `note` is set only by the inert-template guard.
   * `fingerprint` carries the same panel-staleness receipt as AuditWorkflowResult's.
   */
  interface GenerateWorkflowResult {
    mode: 'generate';
    surfaces: string[];
    seats: string[];
    proposals: Record<string, unknown>[];
    escalations: SeatEscalation[];
    weaknesses: SeatWeakness[];
    fingerprint: string;
    note?: string;
  }

  /** sprint-fix.js top-level return. `note` is set only by the empty-batch placeholder guard. */
  interface FixWorkflowResult {
    mode: 'fix';
    wave: number;
    results: FixResult[];
    note?: string;
  }
}

interface AgentOptions {
  label?: string;
  phase?: string;
  schema?: object;
  model?: string;
  effort?: string;
  isolation?: 'worktree';
  agentType?: string;
}

export {};
