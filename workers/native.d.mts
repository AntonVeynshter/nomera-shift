// Narrow contracts at the existing ESM boundary. No runtime adapters.
declare module '*roles.mjs' {
  export function assignmentTimeMs(value: unknown): number
  export function holderUuid(value: unknown): string | undefined
  export function leaseFacts(task: object, now: number): { state: 'live' | 'expired' | 'unknown' | 'unassigned' }
  export function assignmentConfirmationTimes(assignment: unknown, intervalMs: number): { lastConfirmationAt: string | null }
}

declare module '*store.mjs' {
  export function openStore(options: object): import('./core.mjs').Store
}
declare module '*profile-composition.mjs' {
  export function taskStoreOptions(p: object): object
  export function loadProject(root: string, options: object): import('./core.mjs').Profile
}
declare module '*task-operations.mjs' {
  export function authorizeTaskOperation(p: object, input: object, options?: {directTaskClaim: true}): boolean
}
declare module '*source-policy.mjs' {
  export function sensitiveSourceRule(text: string): string | null
}
declare module '*source-read.mjs' {
  export function readValidatedSourceFile(
    p: object,
    opts: { path: string; sha256?: string },
  ): { bytes: Buffer; sha256: string }
}
declare module '*source-list.mjs' {
  export function listSourcePage(
    p: object,
    opts: object,
  ): { entries: { name: string; type: string }[]; nextOffset: number | null; snapshot: string }
}
declare module '*brief.mjs' {
  export function readBrief(
    p: object,
    input: { task: string },
    actor: object,
    ctx: object,
    fits: (v: unknown) => boolean,
  ): object
}
declare module '*errors.mjs' {
  export function fail(code: string, message: string): never
}
declare module '*execution-context.mjs' {
  export function isExecutionControlError(error: unknown): boolean
  export function createExecutionContext(): object
}
declare module '*usage-ledger.mjs' {
  export function validateUsageProfile(
    p: object,
    options: { required: true },
  ): { projectId: string; maxEvents: number; maxLedgerBytes: number }
  export function openLedger(config: object, options: object): import('node:sqlite').DatabaseSync
  export function sanitizeEvent(input: object, config: object, source: object): object
}
declare module '*usage-normalize.mjs' {
  export function normalizeUsage(
    provider: string,
    input: object,
  ): {
    metrics: Record<string, { value: string | null; quality: string }>
    warnings: string[]
    schema: string
  }
  export function metric(n: number): { value: string; quality: string }
}
declare module '*usage-cost.mjs' {
  export function estimateEventCost(
    event: object,
    prices: object[],
  ): { amount: string | null; currency: string | null; priceId?: string }
}
declare module '*artifacts.mjs' {
  export function hashConfinedArtifact(p: object, ref: string): { sha256: string; bytes: number }
  export function selectArtifactScope(
    p: object,
    ref: string,
  ): { lexicalPath: string; root: { declared: string; real: string } }
}
