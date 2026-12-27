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
