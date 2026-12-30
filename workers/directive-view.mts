// Read paths stay usable without loading the CLI, MCP or write-side validators.
import type { DatabaseSync } from 'node:sqlite'
import { capture } from './audience.mjs'
import type { Entry } from './directives.mjs'

type Target = { id: string; resource?: string | null; role?: string | null; assignment?: {
  holder?: { sessionUuid?: string } | null
} | null }
type Caller = { sessionUuid?: string } | null | undefined
type Query = { task?: string; role?: string; resource?: string; me?: boolean }
export type Status = 'active' | 'expired' | 'revoked' | 'superseded'
export type Current = Entry & { status: Status }
const prefix = 'shift.directive.'
export function writeEntry(db: DatabaseSync, item: Entry, tick?: () => void) {
  if (tick) capture(db, 'directive.' + item.version + '.' + item.id, item.scope, tick)
  const key = prefix + String(item.seq).padStart(16, '0')
  db.prepare('INSERT INTO meta(key,value) VALUES (?,?)').run(key, JSON.stringify(item))
  // This secondary index points to a single immutable version. Rebuild it on import.
  db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run('shift.head.' + item.id, key)
}

export function heads(db: DatabaseSync, tick: () => void): Entry[] {
  const events: Entry[] = []
  const rows = db.prepare(`SELECT h.key AS name, e.value AS body FROM meta h
    LEFT JOIN meta e ON e.key=h.value WHERE h.key >= ? AND h.key < ? ORDER BY h.value`)
  for (const row of rows.iterate('shift.head.', 'shift.head/')) {
    tick()
    const item = JSON.parse(String(row.body)) as Entry
    if (!item || row.name !== 'shift.head.' + item.id) throw new Error('Invalid directive index')
    events.push(item)
  }
  return events
}

export function journal(db: DatabaseSync, tick: () => void): Entry[] {
  const events: Entry[] = []
  const rows = db.prepare('SELECT key,value FROM meta WHERE key >= ? AND key < ? ORDER BY key')
  for (const row of rows.iterate(prefix, 'shift.directive/')) {
    tick()
    const item = JSON.parse(String(row.value)) as Entry
    if (item.seq !== events.length + 1 || row.key !== prefix + String(item.seq).padStart(16, '0'))
      throw new Error('Invalid directive sequence')
    events.push(item)
  }
  return events
}

export function editions(events: Entry[], now: number, history = false): Current[] {
  const latest = new Map<string, Entry>()
  for (const e of events) latest.set(e.id, e)
  const result: Current[] = []
  for (const e of events) {
    const current = latest.get(e.id) === e
    if (!current && !history) continue
    const status = !current ? 'superseded' : e.action === 'revoke' ? 'revoked'
      : e.expiresAt && Date.parse(e.expiresAt) <= now ? 'expired' : 'active'
    result.push({ ...e, status })
  }
  return result
}

export function matches(e: Current, actor?: Caller, task?: Target, query: Query = {}) {
  const s = e.scope
  const caller = (actor?.sessionUuid ?? task?.assignment?.holder?.sessionUuid)?.toLowerCase()
  switch (s.kind) {
    case 'project': return true
    // Tasks do not know their place. The look tool gives these to whoever works there.
    case 'place': return false
    case 'agent': return s.id === caller
    case 'group': return !!caller && s.agents.includes(caller)
    case 'role': return s.id === (task?.role ?? query.role)
    case 'resource': return s.id === (task?.resource ?? query.resource)
    case 'task': return s.id === (task?.id ?? query.task)
  }
}

export function applicable(items: Current[], actor?: Caller, tasks: Target[] = [], query: Query = {}) {
  return items.filter(e => matches(e, actor, undefined, query) ||
    tasks.some(task => matches(e, actor, task)))
}

export function stopped(items: Current[], actor?: Caller, task?: Target) {
  return items.some(e => e.status === 'active' && e.effect === 'stop' && matches(e, actor, task))
}

function precedence(paused: boolean, partial = false) {
  if (paused) return 'Pause work. Older resume text in next is stale.'
  if (partial) return 'Some tasks are paused. Check each task brief.'
  return 'No directive stop. Ignore stale stop text in next. Check task gates.'
}

export function compact(d: ReturnType<typeof summary>) {
  return d && { stopped: d.stopped, action: d.action, count: d.count, seq: d.seq, status: d.status,
    ...(d.latest && { latest: d.latest }), see: 'directive list' }
}

// Keep the highest priority live instruction visible alongside the most recent
// change, even if a more recent, independent instruction has been revoked.
export function summary(items: Current[]) {
  if (!items.length) return undefined
  const latest = items[items.length - 1]!
  const active = items.filter(e => e.status === 'active')
  const stop = active.findLast(e => e.effect === 'stop')
  const first = stop ?? active.at(-1) ?? latest
  const chars = Array.from(first.reason ?? first.text)
  return {
    stopped: !!stop, action: precedence(!!stop), count: active.length, seq: first.seq, id: first.id,
    version: first.version, status: first.status, scope: first.scope.kind,
    ...(first.status === 'active' && { effect: first.effect }),
    ...(first.status !== 'expired' && { text: chars.slice(0, 68).join('') + (chars.length > 68 ? '...' : '') }),
    ...(latest !== first && { latest: { seq: latest.seq, status: latest.status } }),
    see: 'directive list',
  }
}

export function taskNotice(rows: Current[], actor: Caller, task: Target) {
  return summary(rows.filter(e => matches(e, actor, task)))
}

// A project/role overview can include a stop for only one of its tasks.
// Never present that stop as a prohibition on unrelated tasks.
export function overview(rows: Current[], actor: Caller, tasks: Target[], query: Query = {}) {
  return selectionSummary(applicable(rows, actor, tasks, query), actor, tasks, query)
}

// An unfiltered list is also a catalog. Preserve its rows even when a stop
// applies only to another caller, without making it a project-wide stop.
export function selectionSummary(selected: Current[], actor: Caller, tasks: Target[], query: Query = {}) {
  const info = summary(selected)
  if (!info || query.task) return info
  const globalStop = selected.some(e => matches(e, actor, undefined, query) &&
    e.status === 'active' && e.effect === 'stop')
  const paused = globalStop || (tasks.length > 0 && tasks.every(t => stopped(selected, actor, t)))
  return { ...info, stopped: paused, action: precedence(paused, info.stopped),
    scopedStops: selected.filter(e => !matches(e, actor, undefined, query) &&
      e.status === 'active' && e.effect === 'stop').length }
}

type Delivery = { count: number; seq: number; seen: boolean; more: string }
type Notice = NonNullable<ReturnType<typeof summary>>

// Fit the pair as a unit. The adapter measures the complete wire envelope,
// including the original request ID, before accepting any representation.
export function withNotices<T extends object>(base: T, instruction: Notice | undefined,
  delivery: Delivery | undefined, fits: (value: object) => boolean): object {
  if (!instruction && !delivery) return base
  const orders = instruction ? [instruction, compact(instruction), {
    stopped: instruction.stopped, status: instruction.status, seq: instruction.seq, see: instruction.see,
  }] : [undefined]
  const messages = delivery ? [delivery, {
    count: delivery.count, seq: delivery.seq, seen: delivery.seen, more: delivery.more,
  }, { count: delivery.count, see: 'brief' }] : [undefined]
  for (const directives of orders) {
    for (const addressed of messages) {
      const candidate = { ...base, ...(directives && { directives }), ...(addressed && { addressed }) }
      if (fits(candidate)) return candidate
    }
  }
  // The adapter must reject an indivisible response, never drop a warning.
  return { ...base, directives: instruction, addressed: delivery }
}
