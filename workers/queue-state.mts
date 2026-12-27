// The native task table remains authoritative for assignments and runs.
// This read path also runs in minimal CLI installations, without the gateway.
import type { DatabaseSync } from 'node:sqlite'
import { hasUnreconciledRun, holdsResource, assignmentExpiryMs } from '../roles.mjs'
import { fail } from '../errors.mjs'
import type { Actor } from './core.mjs'

type Native = {
  id: string
  title: string
  state: string
  assignment?: { id?: string; holder?: Actor; expiresAt?: string } | null
  run?: { runId: string; state: string } | null
}
export type Entry = {
  ticket: string
  actor: Actor
  reason: string
  priority?: string
  since: string
}
export type Owner = Entry & {
  until: number | null
  task?: string
  run?: Native['run']
}
export type Queue = {
  name: string
  nativeRevision: string | null
  seen: number
  offerMs: number
  owner: Owner | null
  line: Entry[]
  offer: number | null
}
const prefix = 'shift.resource.'
export const iso = (ms: number) => new Date(ms).toISOString()
const session = (a?: Actor) => a?.sessionUuid.toLowerCase()
export const mine = (e: Entry | null | undefined, a: Actor) => !!e && session(e.actor) === session(a)
export function stored(db: DatabaseSync, name: string): Queue | undefined {
  const item = db.prepare('SELECT value FROM meta WHERE key=?').get(prefix + name)
  if (item) return JSON.parse(String(item.value)) as Queue
}
// Compare the *original* assignment with time witnessed by this resource's
// writers. The waiter may already have confirmed and replaced the owner.
export function guardResourceLease(db: DatabaseSync, task: { resource?: string; assignment?: unknown }) {
  if (!task.resource) return
  const q = stored(db, task.resource)
  if (q && assignmentExpiryMs(task.assignment) <= q.seen)
    fail('CLOCK_BEHIND', 'The resource queue already observed expiry. Check resource list before resuming.')
}
export function save(db: DatabaseSync, q: Queue) {
  db.prepare('INSERT INTO meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(prefix + q.name, JSON.stringify(q))
}
export function allQueues(db: DatabaseSync): Queue[] {
  return db.prepare('SELECT value FROM meta WHERE key>=? AND key<? ORDER BY key')
    .all(prefix, 'shift.resource/').map(item => JSON.parse(String(item.value)) as Queue)
}
export function expired(q: Queue, at: number) {
  return !!q.owner && q.owner.until !== null && q.owner.until <= at && !q.owner.run
}
function nativeOwner(task: Native): Owner {
  const expiry = assignmentExpiryMs(task.assignment)
  return {
    actor: task.assignment?.holder ?? { sessionUuid: '', name: 'Unknown' },
    ticket: task.assignment?.id ?? task.run?.runId ?? task.id,
    reason: task.title,
    since: '',
    task: task.id,
    until: Number.isFinite(expiry) ? expiry : null,
    ...(task.run && { run: hasUnreconciledRun(task) ? task.run : null }),
  }
}
function existing(db: DatabaseSync, name: string, at: number) {
  const last = db.prepare('SELECT json FROM resources WHERE id=?').get(name)
  const previous = last && (JSON.parse(String(last.json)) as {taskId: string | null}).taskId
  let stale: Owner | null = null
  for (const row of db.prepare('SELECT metadata_json FROM task_meta WHERE resource=?').iterate(name)) {
    const task = JSON.parse(String(row.metadata_json)) as Native
    if (holdsResource(task, at)) return nativeOwner(task)
    if (task.id === previous && task.assignment && !task.run &&
        !['completed','cancelled','awaiting_author'].includes(task.state)) stale = nativeOwner(task)
  }
  return stale
}
export function loadQueue(db: DatabaseSync, name: string, at: number, offerMs: number): Queue {
  const q: Queue = stored(db, name) ?? { name, nativeRevision: null, seen: 0, offerMs,
    owner: null, line: [], offer: null }
  // Old clients preserve our keys but know nothing about the queue. Detect
  // native writes across a drained rollback and subsequent upgrade.
  const row = db.prepare('SELECT native_revision FROM resources WHERE id=?').get(name)
  const revision = row ? String(row.native_revision) : null
  if (revision !== q.nativeRevision || (!row && !q.owner)) {
    const actual = existing(db, name, at)
    if (actual || q.owner?.task) {
      q.owner = actual
      q.offer = null
    }
    q.nativeRevision = revision
  }
  return q
}

// Advance from actual deadlines, not from the time of the next reader.
// A pure read projects elapsed time without writing or renewing a place.
export function advance(q: Queue, at: number) {
  at = Math.max(q.seen, at)
  // Transfers keep the task ID but change the holder. Apply this invariant
  // on reads of older queues too, before charging time to a waiting session.
  const holder = q.owner?.task ? q.owner.actor : undefined
  if (holder) {
    const index = q.line.findIndex(entry => mine(entry, holder))
    if (index >= 0) q.line.splice(index, 1)
    if (index === 0 && q.offer !== null) q.offer = q.line.length ? at + q.offerMs : null
  }
  if (q.owner && !expired(q, at)) return
  const start = q.owner?.until ?? at
  if (q.owner?.task && q.owner.run === null) q.owner = null
  while (q.line.length) {
    q.offer ??= Math.max(start, Date.parse(q.line[0]!.since)) + q.offerMs
    if (at < q.offer) return
    const end: number = q.offer
    q.line.shift()
    q.offer = q.line.length ? Math.max(end, Date.parse(q.line[0]!.since)) + q.offerMs : null
  }
  q.offer = null
}
export function describe(q: Queue, actor: Actor, now: number) {
  const at = Math.max(q.seen, now)
  advance(q, at)
  const held = q.owner
  const stale = expired(q, at)
  const index = q.line.findIndex(e => mine(e, actor))
  const own = mine(held, actor)
  const first = q.line[0]
  const status = held?.run ? 'operation' : stale ? 'expired_unverified'
    : held ? held.until === null ? 'unknown' : 'held' : first ? 'offered' : 'free'
  const state = own && !stale ? held?.task ? 'task' : 'owned'
    : index === 0 && q.offer ? stale ? 'check' : 'confirm'
    : index >= 0 ? 'queued' : stale && !first ? 'check' : status
  return {
    resource: q.name, state, status,
    ...(own && !held?.task && { ticket: held?.ticket }),
    ...(index >= 0 && { ticket: q.line[index]!.ticket, position: index + 1 }),
    ...(held && {
      holder: held.actor, reason: held.reason, until: held.until === null ? null : iso(held.until),
      ...(held.priority && { priority: held.priority }),
      ...(held.task && { task: held.task }),
      ...(held.run && { run: held.run, next: 'Inspect the existing task run. Wait or resume to reconcile.' }),
      ...(stale && { check: held.ticket, next: 'Verify the previous work stopped, then take with checked.' }),
    }),
    waiting: q.line.length,
    ...(first && { nextHolder: first.actor, ...(first.priority && { nextPriority: first.priority }) }),
    ...(q.offer && { confirmBy: iso(q.offer) }),
    ...(now < q.seen && { clock: 'behind' }),
  }
}

export function personalQueue(db: DatabaseSync, actor: Actor | undefined, now: number) {
  if (!actor?.sessionUuid) return
  const items = []
  for (const q of allQueues(db)) {
    advance(q, now)
    if (!mine(q.owner, actor) && !q.line.some(entry => mine(entry, actor))) continue
    const { resource, state, position, confirmBy, until } = describe(q, actor, now)
    items.push({ resource, state, position, confirmBy, until })
  }
  if (!items.length) return
  items.sort((a,b) => (a.confirmBy ?? '~').localeCompare(b.confirmBy ?? '~'))
  return { count: items.length, ...items[0], more: 'resource list' }
}
function permits(q: Queue, sessionId: string | undefined, at: number) {
  if (at < q.seen || expired(q, at)) return false
  if (q.owner) return !q.owner.task && session(q.owner.actor) === sessionId
  return !q.line.length || session(q.line[0]!.actor) === sessionId
}
export function queueBlocks(db: DatabaseSync, name: string, actor: Actor | undefined, task: string, at: number) {
  const q = stored(db, name)
  if (!q) return false
  advance(q, at)
  if (q.owner?.task === task && !expired(q, Math.max(at, q.seen))) return false
  return !permits(q, session(actor), at)
}

// Called inside the final native writer transaction, after all task CAS checks.
// The task projection has already been updated. Refusals roll it back with the event.
export function nativeQueueChange(db: DatabaseSync, name: string, taskId: string | null, revision: string, clock: () => number,
  fail: (code: string, message: string, fields: object) => never) {
  const q = stored(db, name)
  if (!q) return
  const at = clock()
  advance(q, at)
  if (taskId !== null) {
    const row = db.prepare('SELECT metadata_json FROM task_meta WHERE task_id=?').get(taskId)
    if (!row) fail('NATIVE_STATE_CONFLICT','Missing resource owner.',{ resource: name })
    const task = JSON.parse(String(row.metadata_json)) as Native
    const next = nativeOwner(task)
    const same = q.owner?.task === taskId
    // A neutral update can project the old seat as live on a slow clock.
    // It may refresh metadata but must neither clear the offer nor confer
    // new custody. This check also covers transfers and run transitions.
    const stale = same && expired(q, Math.max(q.seen, at))
    if (stale && (q.owner?.ticket !== next.ticket || q.owner.until !== next.until || next.run))
      fail('RESOURCE_BUSY','Inspect the expired reservation first.',{ resource: name })
    if (!same) {
      if (!permits(q, session(next.actor), at))
        fail('RESOURCE_BUSY','Check resource list for the current reservation.',{ resource: name })
    }
    q.owner = next
    if (!stale) q.offer = null
  } else if (q.owner?.task) {
    const row = db.prepare('SELECT metadata_json FROM task_meta WHERE task_id=?').get(q.owner.task)
    const task = row && JSON.parse(String(row.metadata_json)) as Native & { resource?: string }
    // A neutral note after lease expiry is not evidence that the program stopped.
    if (!task || task.resource !== name || !task.assignment || task.run ||
        ['completed','cancelled','awaiting_author'].includes(task.state)) {
      if (at < q.seen && expired(q, q.seen))
        fail('CLOCK_BEHIND','The resource queue already observed expiry.',{ resource: name })
      q.owner = null
    }
  }
  q.seen = Math.max(at, q.seen)
  q.nativeRevision = revision
  advance(q, at)
  save(db,q)
}

// This is a fresh notice on the outer response. Never edit a stored receipt.
export function withQueue<T>(outcome: T, read: () => unknown) {
  try {
    const queue = read()
    return queue ? { ...outcome, queue } : outcome
  } catch {
    return { ...outcome, queue: { unknown: true, more: 'resource list' } }
  }
}
