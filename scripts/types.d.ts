// Shared ambient type definitions for the cc-autopilot engine.
//
// These model the two JSON documents the engine reads (cc-autopilot.config.json and the board)
// plus the client facts. They are the SINGLE source of the shapes that flow outward to every
// script: config.mjs annotates CONFIG with `Config` and readBoard() returns `Board`, so a caller
// dereferencing a field gets the real type (and a typo'd field name or a wrong-typed read becomes
// a tsc error, not a runtime crash). Authored as ambient `.d.ts` so every .mjs sees them without
// an import; the runtime files stay dependency-free plain JS.
//
// Fields are mostly optional because the config is consumer-authored and validated at the boundary by
// config.mjs validateConfig(): the types describe the SHAPE the engine reads, while validateConfig
// enforces that a PRESENT value has the right type. `unknown`/index signatures appear where the value
// is genuinely free-form (LLM/board input) so reads are forced through a guard.

export {};

declare global {
  interface PackageShape {
    scripts?: Record<string, string>;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    bin?: string | Record<string, string>;
    main?: unknown;
    exports?: unknown;
  }

  interface EnginePackage {
    version?: string;
    description?: string;
    engines?: { node?: string };
    repository?: { url?: string };
  }

  // ── cc-autopilot.config.json ────────────────────────────────────────────────────────────────
  type VerifyMode = 'auto' | 'visual' | 'code';
  type ClientName = 'claude-code';

  /** A {name: shell-command} gate map. */
  type GateMap = Record<string, string>;

  interface Viewport {
    width?: number;
    label?: string;
  }

  interface AppConfig {
    url?: string;
    start?: string;
    sourceDir?: string;
    surfaces?: string[];
    viewports?: Viewport[];
  }

  interface CodeConfig {
    surfaces?: string[];
  }

  interface PanelConfig {
    audit?: string[];
    generate?: string[];
    verifySpine?: string;
  }

  interface RoutingRule {
    match?: string[];
    seat?: string;
  }

  interface VerifyRouting {
    spineUnlessTestOnly?: string;
    panelArbiter?: string;
    byFile?: RoutingRule[];
    byTitle?: RoutingRule[];
  }

  interface Config {
    sprint?: string;
    branch?: string;
    pushBranch?: string;
    protectedBranch?: string;
    bar?: string;
    doctrine?: string;
    verbs?: string;
    codeRules?: string;
    exercise?: string;
    sourceDir?: string;
    mode?: VerifyMode;
    client?: ClientName;
    gates?: GateMap;
    verifyGates?: GateMap;
    guardrails?: string[];
    idPrefixBySurface?: Record<string, string>;
    panel?: PanelConfig;
    verifyRouting?: VerifyRouting;
    app?: AppConfig;
    code?: CodeConfig;
    paths?: Record<string, string>;
    staleLockMinutes?: number;
    spotAuditEveryNWaves?: number;
    gateTimeoutMinutes?: number;
    [key: string]: unknown; // tolerate forward-compatible extra keys
  }

  // ── the board (notes/sprint/board.json) ─────────────────────────────────────────────────────
  type CardStatus =
    | 'todo'
    | 'claimed'
    | 'in-progress'
    | 'fixed'
    | 'verifying'
    | 'blocked'
    | 'done'
    | 'wontfix';

  type CardKind = 'bug' | 'task' | 'chore' | 'feature' | 'intuitiveness';
  type CardSeverity = 'high' | 'med' | 'low';

  /** A board card. Most fields optional because cards arrive from LLM panel output and hand edits;
   *  readers guard each field. A compacted archive stub carries only id/kind/severity/surface/
   *  title/status + archived:true (the heavy fields are dropped; see archive-done.mjs). */
  interface Card {
    id?: string;
    kind?: CardKind;
    severity?: CardSeverity;
    surface?: unknown; // may be a non-string from malformed input; primarySurface() coerces
    title?: unknown; // guarded by tokens()/string checks
    detail?: string;
    evidence?: string;
    files?: unknown; // expected string[]; readers coerce a non-array defensively
    verify?: string | string[];
    symbols?: unknown; // expected string[]; check-wired guards
    status?: CardStatus;
    source?: string;
    blockedBy?: string[];
    archived?: boolean;
    skipWired?: boolean;
    result?: { summary?: string; [k: string]: unknown };
    [key: string]: unknown;
  }

  type CursorPhase = 'idle' | 'audit' | 'triage' | 'fix' | 'verify' | 'review';

  /** A lock is engine-authored (claimComponent), never hand-edited, so its fields are required. */
  interface Lock {
    cardId: string;
    agent: string;
    since: string;
  }

  interface Cursor {
    wave?: number;
    phase?: CursorPhase;
    note?: string;
    lastSpotAuditWave?: number;
    /** Files owned by cards done this wave; claims must not touch them until checkpoint clears it. */
    keptFiles?: string[];
    skipped?: Array<{ title?: string; dupOf?: string; dupStatus?: string }>;
    [key: string]: unknown;
  }

  interface Board {
    version?: number;
    sprint?: string;
    branch?: string;
    updatedAt?: string | null;
    cursor?: Cursor;
    locks?: Lock[];
    cards: Card[];
    log?: Array<Record<string, unknown>>;
    [key: string]: unknown;
  }

  interface FixResult {
    cardId: string;
    status: 'fixed' | 'blocked' | 'wontfix';
    summary: string;
    filesTouched: string[];
    symbols: string[];
    needsFiles?: string[];
  }

  // ── the client facts (clients.mjs) ──────────────────────────────────────────────────────────
  interface AgentResolution {
    ext: string;
    builtins: readonly string[];
    dirs: (paths: { engineRoot: string; repo: string }) => string[];
  }
}
