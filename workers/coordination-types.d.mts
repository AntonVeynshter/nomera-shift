declare module '*roles.mjs' {
  export function hasUnreconciledRun(task: object): boolean
  export function holdsResource(task: object, at: number): boolean
  export function assignmentExpiryMs(assignment: unknown): number
}
declare module '*sqlite-client.mjs' {
  export function createSqliteClient(options: object): {
    call<T>(op: 'coordination', input: {
      write: boolean
      work: (db: import('node:sqlite').DatabaseSync, now: number, tick: () => void, until: (deadline: number) => void) => T
    }, options: object): T
    close(): void
  }
}
declare module '*execution-context.mjs' {
  export function requireExecutionBudget(context: object): number
}
declare module '*canonical-json.mjs' {
  export function canonicalJson(value: unknown): string
}
declare module '*source-policy.mjs' {
  export function privateSourceReason(candidate: string): string | null
  export function resolveSourceDeniedPaths(root: string, values: string[], runtime: object): string[]
}
declare module '*execution-context.mjs' {
  export function createExecutionContext(options: { deadlineMs: number }): object
}
declare module '*version.mjs' {
  export const VERSION: string
}
