// Strict source for src/workers. Rebuild with npm run build:workers.
import { createHash } from 'node:crypto'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { sensitiveSourceRule } from '../source-policy.mjs'
import { openStore } from '../store.mjs'
import { taskStoreOptions, loadProject } from '../profile-composition.mjs'
import { authorizeTaskOperation } from '../task-operations.mjs'
import { z } from 'zod'

export type Actor = { sessionUuid: string; name: string; role?: string }
export type NativeEvent = {
  seq: number
  id: string
  taskId: string
  action: string
  at: string
  actor: Actor
  afterRevision: number
  details: Record<string, unknown>
}
export type Role = { id: string; instructions?: string; capacity?: number }
export type Task = {
  id: string
  title: string
  role: string | null
  source: string
  state: string
  revision: number
  acceptance: object
  comments: { kind: string; text: string; createdAt: string; resolution?: unknown }[]
  blocker: unknown
  assignmentGeneration: number
  assignment?: { id: string; holder: Actor; expiresAt: string }
  evidence: unknown
  lastConfirmed: unknown
  lastVerified: unknown
  currentTechnicalReview?: {
    decision: string
    ref: string
    rationale: string
    reviewer: Actor
    artifact: { ref: string; sha256: string }
  }
  run?: object
  runHistory?: object[]
  nextAction: string
  updatedAt: string
  dependencies?: string[]
  resource?: string
}
export type Profile = {
  root: string
  projectId: string
  privateRoot: string
  dbPath: string
  roles?: Role[]
  knowledge?: unknown
  usage?: { prices?: object[] }
  sourceRead?: object
  resolvedArtifactRoots?: unknown[]
}
type Receipt = {
  requestId: string
  operation: string
  actorId: string
  projectId: string
  target: { kind: string; id: string }
  result?: { assignmentId?: string; assignmentGeneration?: number }
}
export interface Store {
  getRequestEvidence(id: string): { receipt?: { result: Receipt }; committed?: Receipt }
  getTask(id: string): Task
  readSnapshot<T>(read: () => T): T
  directives(history?: boolean): import('./directive-view.mjs').Current[]
  recordDirective(input: object, actor: Actor): { seq: number; version: number; replayed: boolean }
  handoffs(): import('./addresses.mjs').Delivery[]
  recordHandoff(id: string, input: object, ctx: object, options: {includeOutcome: true}): {
    result: {eventSeq: number; revision: number}; replayed: boolean
  }
  getRoleContext(ids: string[]): { rolePolicy: { header: unknown; roles: Role[] }; tasks: Task[] }
  events(input: { afterSeq?: number; beforeSeq?: number | null; taskId?: string; limit: number }): {
    items: NativeEvent[]
    nextSeq: number
    hasMore: boolean
  }
  claimTask(id: string, input: object, ctx: object, options?: {includeOutcome: true}): unknown
  takeoverTask(id: string, input: object, ctx: object): unknown
  renewTask(id: string, input: object, ctx: object): unknown
  releaseTask(id: string, input: object, ctx: object, options: {includeOutcome: true}): {replayed: boolean}
  createTask(input: object, ctx: object): unknown
  commentTask(id: string, input: object, ctx: object): unknown
  close(): void
}
export class Refusal extends Error {}
// A refusal that already says in plain words what happened and what to do.
export class Told extends Refusal {
  readonly say: string
  constructor(code: string, say: string) { super(code); this.say = say }
}
export function check(value: unknown, reason: string): asserts value {
  if (!value) throw new Refusal(reason)
}
export type SemanticStage = 'preflight' | 'transport' | 'response' | 'usage' | 'decode' | 'validate' | 'publish'
export type SemanticTrace = { stage: SemanticStage; providerRequestId: string | null }

// Only internal refusals have trusted codes. Provider and parser exceptions can
// contain input text, credentials and arbitrary error.code values.
function semanticCode(stage: SemanticStage, e: unknown, kind: 'embed' | 'extract') {
  if (e instanceof Refusal && /^(?:HTTP_[1-5]\d\d|[A-Z][A-Z_]{1,63})$/.test(e.message)) return e.message
  if (e instanceof Error && ['TimeoutError', 'AbortError'].includes(e.name)) return 'PROVIDER_TIMEOUT'
  if (stage === 'transport') return 'PROVIDER_UNAVAILABLE'
  if (stage === 'response') return 'INVALID_RESPONSE'
  if (stage === 'usage') return 'USAGE_UNCERTAIN'
  if (stage === 'decode') {
    if (e instanceof SyntaxError) return 'INVALID_JSON'
    if (e instanceof z.ZodError) return kind === 'extract' ? 'INVALID_EXTRACTION' : 'INVALID_VECTOR'
  }
  return 'OPERATION_FAILED'
}
export class SemanticFailure extends Refusal {
  readonly detail: SemanticTrace & { run: string; code: string }
  constructor(run: string, trace: SemanticTrace, error: unknown, kind: 'embed' | 'extract') {
    const code = semanticCode(trace.stage, error, kind)
    super(code)
    this.detail = { run, code, ...trace }
  }
}
export function reason(e: unknown) {
  if (e instanceof Refusal) return e.message
  if (e instanceof z.ZodError) return 'INVALID_INPUT'
  if (e instanceof Error && 'code' in e && typeof e.code === 'string' && /^[A-Z0-9_]{2,64}$/.test(e.code))
    return e.code
  return 'OPERATION_FAILED'
}
export const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex')
export const digest = (obj: unknown) => sha(JSON.stringify(obj))
export const bytes = (obj: unknown) => Buffer.byteLength(JSON.stringify(obj))
export const now = () => new Date().toISOString()
export const label = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[^\p{Cc}]+$/u)
// Native task identities are exact keys, not display labels. Refuse unsupported
// keys explicitly instead of normalizing a different legitimate recipient.
export const taskKey = z.string().min(1).max(200).regex(/^[^\p{Cc}]+$/u)
  .refine((value) => value.trim().length > 0)
export const id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/)
export const text = z.string().trim().min(1).max(4000)
export const integer = (max: number, min = 0) => z.number().int().min(min).max(max)
export const envKeys = /^(?:SHIFT_AI_KEY_[A-Z0-9_]+|OPENAI_API_KEY|ANTHROPIC_API_KEY)$/
export function guard(data: unknown) {
  const inspected = JSON.stringify(data)
  check(
    !sensitiveSourceRule(inspected) &&
      !/(?:\b(?:sk|ghp|github_pat|xox[baprs])[-_][a-z0-9_-]{10,}|-----BEGIN [^"]*PRIVATE KEY|\bbearer\s+\S+|(?:api[_ -]?key|password|access[_ -]?token|authorization|client[_ -]?secret)[\\"]*\s*[:=]|https?:\/\/[^/\s"]+@)/i.test(
        inspected,
      ),
    'SENSITIVE_CONTENT',
  )
  for (const key of Object.keys(process.env).filter((k) => envKeys.test(k))) {
    const value = process.env[key]
    check(!value || !inspected.includes(JSON.stringify(value).slice(1, -1)), 'SENSITIVE_CONTENT')
  }
}
export function admin(actor: Actor) {
  check(process.env.SHIFT_WORKER_ADMIN === actor.sessionUuid, 'OWNER_LAUNCH_REQUIRED')
}
export const reload = (p: Profile) => loadProject(p.root, { purpose: 'task', capability: 'task' })
export function native<T>(p: Profile, fn: (s: Store) => T, write = false, addressed = false): T {
  const store = openStore({
    ...taskStoreOptions(p),
    readOnly: !write,
    initialize: false,
    rolePolicies: Object.fromEntries((p.roles ?? []).map((r) => [r.id, r])),
    authorize: (arg: { action: string; actor?: Actor }) =>
      arg.action === 'directive' ? addressed && !!arg.actor &&
        (process.env.SHIFT_WORKER_ADMIN === arg.actor.sessionUuid ||
          authorizeTaskOperation(p, { ...arg, action: 'reassign' })) :
      (addressed ? ['handoff', 'comment', 'reassign'] : ['claim', 'release', 'comment', 'create'])
        .includes(arg.action) && authorizeTaskOperation(p, arg),
  })
  try {
    return write ? fn(store) : store.readSnapshot(() => fn(store))
  } finally {
    store.close()
  }
}
export function roles(p: Profile) {
  const { rolePolicy } = native(p, (s) => s.getRoleContext([]))
  return rolePolicy.header ? rolePolicy.roles : (p.roles ?? [])
}
export function task(p: Profile, key: string) {
  const t = native(p, (s) => s.getTask(key))
  check(t, 'TASK_NOT_FOUND')
  return t
}
export type DB = DatabaseSync
export const row = <T,>(db: DB, sql: string, ...args: SQLInputValue[]) =>
  db.prepare(sql).get(...args) as T | undefined
export const rows = <T,>(db: DB, sql: string, ...args: SQLInputValue[]) => db.prepare(sql).all(...args) as T[]
export const execute = (db: DB, sql: string, ...args: SQLInputValue[]) => db.prepare(sql).run(...args).changes
export function atomic<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (e) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw e
  }
}
