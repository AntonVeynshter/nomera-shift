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
  person?: boolean
  // Let one turn pass. The place stays, but nobody waits for this session until it asks again.
  away?: number
  missed?: true
  // Said when it will be here again. Others may use the resource until then. Close to that time it becomes `due`.
  back?: number
  due?: number
}
export type Owner = Entry & {
  until: number | null
  from?: number
  limit?: number
  renewed?: number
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
  // The ticket the offer belongs to, and whether somebody already let this free resource pass.
  to?: string
  passed?: true
  // After a miss only tickets already waiting share the next confirmation window.
  waitingTickets?: string[]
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
// Only the time spent in line, so the owner can see what sharing costs. No names and no counts.
export function waited(db: DatabaseSync, entry: Entry, at: number) {
  const ms = at - Date.parse(entry.since)
  if (!(ms > 0)) return
  const key = 'shift.wait.' + iso(at).slice(0, 10)
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(key)
  const sum = row ? (JSON.parse(String(row.value)) as { ms: number }).ms : 0
  db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, JSON.stringify({ at, ms: sum + ms }))
}
const keepAway = 2 * 86400000
export const front = (q: Queue) => (q.offer !== null && q.line.find(e => e.ticket === q.to)) || q.line.find(e => !e.away)
// Keep explicit reservations and native task claims on the same admission rule.
// Joining the line and immediately asking again must not bypass existing waiters.
function offeredTo(q: Queue, id?: string) {
  if (q.offer === null) return true
  if (!id) return false
  if (session(front(q)?.actor) === id) return true
  const tickets = q.waitingTickets
  return !!tickets && q.line.some(e => !e.away && session(e.actor) === id && tickets.includes(e.ticket))
}
export const openTo = (q: Queue, a: Actor) => !q.owner && offeredTo(q, session(a))
// The next announced return among these places.
export const booked = (line: Entry[]) => line.reduce<Entry | undefined>((a, e) => e.back && !(a && a.back! <= e.back) ? e : a, undefined)
function offerNext(q: Queue, from: number, freed = from) {
  delete q.waitingTickets
  q.offer = null
  const first = front(q)
  q.to = first?.ticket
  if (first) q.offer = (first.due ? Math.max(freed, first.due) : Math.max(from, Date.parse(first.since))) + q.offerMs
}
// Asking again means being here again. With `back` the place is kept for that time instead.
export function returning(entry: Entry, now = 0, back?: number) {
  delete entry.away
  delete entry.back
  if (back === undefined) return
  if (!(back > now && back <= now + 86400000)) fail('BACK_WITHIN_A_DAY', 'Give a time within the next 24 hours.')
  delete entry.due
  entry.back = back
  entry.away = now
}
// Leaving a place passes a running offer on with a full window.
export function leave(q: Queue, entry: Entry, at: number) {
  const offered = q.offer !== null && front(q) === entry
  q.line.splice(q.line.indexOf(entry), 1)
  if (offered) {
    const tickets = q.waitingTickets
    const next = tickets && q.line.find(e => !e.away && tickets.includes(e.ticket))
    if (next) { q.to = next.ticket; q.offer = at + q.offerMs }
    else offerNext(q, at)
  }
}
export function occupy(q: Queue, entry: Entry, from: number, leaseMs: number, maxMs: number) {
  const { away, missed, back, due, ...rest } = entry, at = q.line.indexOf(entry)
  // Only announced returns of those who stand in front limit a turn. Whoever waited in line gets a full one.
  const limit = Math.min(from + maxMs, booked(at < 0 ? q.line : q.line.slice(0, at))?.back ?? Infinity)
  if (q.line.includes(entry)) q.line.splice(q.line.indexOf(entry), 1)
  q.offer = null
  delete q.to
  delete q.passed
  delete q.waitingTickets
  q.owner = { ...rest, from, until: Math.min(from + leaseMs, limit), limit }
}
// Longer, but never beyond the limit that was named at the first moment. False when nothing is left to add.
export function extend(q: Queue, at: number, leaseMs: number, maxMs: number) {
  const owner = q.owner!
  owner.from ??= (owner.until ?? at) - leaseMs
  owner.limit ??= owner.from + maxMs
  const until = Math.min(at + leaseMs, owner.limit)
  if (until <= (owner.until ?? 0)) return false
  owner.until = until
  return true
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
      delete q.passed
      delete q.waitingTickets
    }
    q.nativeRevision = revision
  }
  return q
}

// Advance from actual deadlines, not from the time of the next reader.
// A pure read projects elapsed time without writing or renewing a place.
export function advance(q: Queue, at: number) {
  at = Math.max(q.seen, at)
  pass(q, at)
  if (q.line.some(e => e.away && at - e.away > keepAway)) q.line = q.line.filter(e => !e.away || at - e.away <= keepAway)
}
function pass(q: Queue, at: number) {
  // Transfers keep the task ID but change the holder. Apply this invariant
  // on reads of older queues too, before charging time to a waiting session.
  const holder = q.owner?.task ? q.owner.actor : undefined
  if (holder) {
    const entry = q.line.find(e => mine(e, holder))
    if (entry) leave(q, entry, at)
  }
  if (q.owner && !expired(q, at)) return
  let start = q.owner?.until ?? at, freed = q.owner ? start : q.seen
  if (q.owner?.task && q.owner.run === null) q.owner = null
  for (const e of q.line) if (e.back && at >= e.back - q.offerMs) {
    e.due = e.back
    delete e.back
    delete e.away
  }
  // A booked return at the head of the line still has its own promised time.
  if (q.waitingTickets && q.line.find(e => !e.away)?.due) offerNext(q, start, freed)
  for (;;) {
    if (q.offer === null) {
      if (q.passed && !q.owner && !front(q)?.due) return
      offerNext(q, start, freed)
    }
    const first = front(q)
    if (!first || q.offer === null) { q.offer = null; return }
    if (at < q.offer) return
    start = freed = q.offer
    q.offer = null
    delete q.to
    if (q.waitingTickets) {
      // No response from the whole group. Do not spend one window per silent ticket.
      delete q.waitingTickets
      return
    }
    q.passed = true
    first.away = start
    delete first.due
    // The first time the place stays. Twice in a row means the end of the line.
    if (first.missed) {
      delete first.missed
      q.line.push(...q.line.splice(q.line.indexOf(first), 1))
    } else first.missed = true
    if (!q.owner && !front(q)?.due) {
      // Use the deadline, never the reader's clock, so polling cannot prolong the offer.
      // Inspection of an expired owner stays strictly one person at a time.
      const tickets = q.line.filter(e => !e.away).map(e => e.ticket)
      if (tickets.length && at < start + q.offerMs) {
        q.waitingTickets = tickets
        q.to = tickets[0]
        q.offer = start + q.offerMs
      }
      return
    }
  }
}
export function describe(q: Queue, actor: Actor, now: number) {
  const at = Math.max(q.seen, now)
  advance(q, at)
  const held = q.owner
  const stale = expired(q, at)
  const index = q.line.findIndex(e => mine(e, actor))
  const own = mine(held, actor)
  const first = front(q), away = q.line.filter(e => e.away).length, later = booked(q.line)
  const turn = index >= 0 && (stale ? !first || mine(first, actor) : openTo(q, actor))
  const status = held?.run ? 'operation' : stale ? 'expired_unverified'
    : held ? held.until === null ? 'unknown' : 'held' : q.offer ? 'offered' : 'free'
  const state = own && !stale ? held?.task ? 'task' : 'owned'
    : turn ? stale ? 'check' : 'confirm'
    : index >= 0 ? 'queued' : stale && !first ? 'check' : status
  return {
    resource: q.name, state, status,
    ...(own && !held?.task && { ticket: held?.ticket }),
    ...(index >= 0 && { ticket: q.line[index]!.ticket, position: index + 1, ...(q.line[index]!.missed && { missed: true }) }),
    ...(held && {
      holder: held.actor, reason: held.reason, until: held.until === null ? null : iso(held.until),
      ...(held.renewed && { renewed: held.renewed }), ...(held.limit && { latest: iso(held.limit) }),
      ...(held.priority && { priority: held.priority }),
      ...(held.task && { task: held.task }),
      ...(held.run && { run: held.run, next: 'Inspect the existing task run. Wait or resume to reconcile.' }),
      ...(stale && { check: held.ticket, next: 'Verify the previous work stopped, then take with checked.' }),
    }),
    waiting: q.line.length - away, ...(away && { away }), ...(later && { keptFor: { name: later.actor.name, at: iso(later.back!) } }),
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
  return offeredTo(q, sessionId)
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
    if (!stale) {
      q.offer = null
      delete q.passed
      delete q.waitingTickets
    }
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
