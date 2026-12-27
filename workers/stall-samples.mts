// Optional, task-local observations. The caller owns the native transaction.
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import type { NativeEvent, Profile, Task } from './core.mjs'

type Card = Pick<Task, 'id' | 'assignmentGeneration' | 'revision' | 'nextAction' | 'blocker'> & {
  createdAt?: string
  assignment?: { id?: string; renewalNumber?: number; renewedAt?: string }
}
type Stamp = { operation: string; at: string; requestId: string }
type Count = { key: string; count: number; since: string; at: string }
type Hit = Count & { seq: number }
type Plan = Count & { number: number; request: string }
type Sample = { assignment: string; revision: number; plan?: Plan; hits: Hit[] }
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const taskKey = (t: Card) => hash([t.id, t.createdAt])
const assignment = (t: Card) => hash([t.assignmentGeneration, t.assignment?.id])
const planKey = (t: Card) => typeof t.nextAction === 'string' && t.nextAction.trim()
  ? hash(t.nextAction.trim().replace(/\s+/gu, ' ')) : undefined

// Protect a complete numeric diagnostic before removing path tokens.
// A sentence or log separator can touch the next word. A filename suffix,
// query, hyphen or further path segment is part of the path instead.
const slashCode = /(^|[\s=:\p{Ps}\p{Pi}"'<|—])([a-z][\w.-]*)\/(\d+(?:\.\d+)*)(?!\.[\p{L}\p{N}_]|\?[\w.-]+=)(?=$|[\s\p{Terminal_Punctuation}…\p{Pe}\p{Pf}"'>|—])[\p{Terminal_Punctuation}…\p{Pe}\p{Pf}"'>]*/gu
const pathStart = String.raw`(?:[a-z]:|[\p{L}\p{N}_.-]*)[\\/]`
// Pair delimiters so a path with spaces ends at its own closing mark.
const enclosedPath = new RegExp('(?:' + [
  ['"', '"'], ["'", "'"], ['«', '»'], ['“', '”'], ['‘', '’'],
  ['\\[', '\\]'], ['\\(', '\\)'], ['\\{', '\\}'], ['<', '>'],
].map(([open, close]) => open + pathStart + '[^' + close + '\\r\\n]*' + close).join('|') +
  ')[\\p{Terminal_Punctuation}…]*', 'gu')
const path = new RegExp(String.raw`(?:^|[\s=:\p{Ps}\p{Pi}"'<|—])` + pathStart + String.raw`[^\s,;\p{Pe}\p{Pf}"'>|]*`, 'gu')

// Keep status codes and diagnostic numbers. A string of volatile tokens
// alone is not a diagnosis. Do not retain normalized or raw error text here.
function signature(value: string, dotted = false) {
  const body = value.toLowerCase()
    .replace(slashCode, dotted ? ' $2 $3. ' : ' $2 $3 ')
    .replace(enclosedPath, ' ')
    .replace(path, ' ')
    .replace(/\b\d{4}-\d\d-\d\d(?:[t ]\d\d:\d\d(?::\d\d(?:[.,]\d+)?)?(?:z|[+-]\d\d:?\d\d)?)?/gu, ' ')
    .replace(/\b\d{1,2}:\d\d(?::\d\d(?:[.,]\d+)?)?\b/gu, ' ')
    .replace(/\b(?:pid|process(?:\s+id)?)\s*[:=#-]?\s*\d+\b/gu, ' ')
    .replace(/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b|\b[0-9a-f]{12,}\b/gu, ' ')
    .replace(/\b(?:request|trace|attempt|run|job)(?:[\s_-]?id)?\s*[:=#]\s*[\w-]{6,}/gu, ' ')
    .replace(/[\s()[\]{}:,;|—]+/gu, ' ').trim()
  return /[\p{L}\d]/u.test(body) ? hash(body) : undefined
}

export function errorKey(value: unknown) {
  return typeof value === 'string' ? signature(value) : undefined
}

// Early writers kept a period after a slash code. Only reuse an actual
// stored hit for that diagnostic, never a key that lost the whole code.
// Keep the original key on subsequent writes so the old reader still sees
// the streak. Do not sum two histories or sample anything during a read.
function observedKey(value: unknown, hits: Hit[]) {
  const key = errorKey(value)
  if (!key || !hits.length || typeof value !== 'string' || !value.includes('/')) return key
  const dotted = signature(value, true)
  return hits.find(h => h.key === key || h.key === dotted)?.key ?? key
}

function decode(raw: unknown, t: Card): Sample | undefined {
  if (typeof raw !== 'string') return
  try {
    const s = JSON.parse(raw) as Sample
    if (s.assignment === assignment(t) && s.revision <= t.revision && Array.isArray(s.hits)) return s
  } catch { /* Missing optional evidence must not fabricate a streak. */ }
}

export function observeTask(db: DatabaseSync, t: Card, stamp: Stamp, event: NativeEvent | null) {
  const d = event?.details
  const changed = (d?.stateAfter === 'blocked' && d.stateBefore !== 'blocked') ||
    (Array.isArray(d?.changedFields) && d.changedFields.includes('blocker'))
  const renew = stamp.operation === 'renew'
  // A holder can change the plan between eventless renewals. Observe the
  // committed postimage on every intervening revision of an active streak.
  if (!renew && !changed && !t.assignment?.renewalNumber) return
  db.exec('CREATE TABLE IF NOT EXISTS shift_observations_v1 (task TEXT PRIMARY KEY, body TEXT NOT NULL) WITHOUT ROWID')
  const id = taskKey(t)
  const raw = db.prepare('SELECT body FROM shift_observations_v1 WHERE task=?').get(id)?.body
  const sample: Sample = decode(raw, t) ?? { assignment: assignment(t), revision: t.revision, hits: [] }
  if (!renew && !changed && !sample.plan) return
  const previousRevision = renew ? t.revision : t.revision - 1
  if (sample.plan && (sample.revision !== previousRevision || sample.plan.key !== planKey(t)))
    delete sample.plan
  sample.revision = t.revision
  const at = stamp.at
  if (renew) {
    const key = planKey(t), number = t.assignment?.renewalNumber
    const prior = key && number && sample.plan?.key === key && sample.plan.number === number - 1
      ? sample.plan : undefined
    sample.plan = key && number ? {
      key, number, request: stamp.requestId, at, since: prior?.since ?? at, count: (prior?.count ?? 0) + 1,
    } : undefined
  }
  if (event && changed) {
    const key = observedKey(t.blocker, sample.hits)
    if (key) {
      const prior = sample.hits.find(h => h.key === key)
      const hit = { key, at, since: prior?.since ?? at, count: (prior?.count ?? 0) + 1, seq: event.seq }
      sample.hits = [hit, ...sample.hits.filter(h => h.key !== key)].slice(0, 8)
    }
  }
  db.prepare('INSERT INTO shift_observations_v1 VALUES(?,?) ON CONFLICT(task) DO UPDATE SET body=excluded.body')
    .run(id, JSON.stringify(sample))
}

// Re-check native fences before using optional observations from another read handle.
export function observations<T>(p: Profile, read: (lookup: (t: Card) => Sample | undefined) => T): T {
  let db: DatabaseSync | undefined
  let lookup: (t: Card) => Sample | undefined = () => undefined
  try {
    try {
      db = new DatabaseSync(p.dbPath, { readOnly: true, timeout: 50 })
      db.exec('BEGIN')
      if (db.prepare("SELECT value FROM meta WHERE key='projectId'").get()?.value === p.projectId &&
          db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='shift_observations_v1'").get()) {
        const get = db.prepare('SELECT body FROM shift_observations_v1 WHERE task=?')
        lookup = t => decode(get.get(taskKey(t))?.body, t)
      }
    } catch { /* Old or missing observation storage. The native read remains authoritative. */ }
    return read(lookup)
  } finally { db?.close() }
}

export function counters(t: Card, s?: Sample) {
  const n = t.assignment?.renewalNumber
  const plan = s?.plan && s.revision === t.revision && s.plan.number === n && s.plan.at === t.assignment?.renewedAt && s.plan.key === planKey(t)
    ? s.plan : undefined
  const key = s && observedKey(t.blocker, s.hits)
  const hit = key ? s?.hits.find(h => h.key === key) : undefined
  return { plan, hit }
}

// Reuse the selector's read-only SQLite snapshot, including on old projects.
export function nextSignals(db: DatabaseSync, t?: Card) {
  const relay = !!db.prepare('SELECT 1 FROM meta WHERE key >= ? AND key < ? LIMIT 1')
    .get('shift.relay.', 'shift.relay/')
  if (!t) return { relay }
  let sample: Sample | undefined
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='shift_observations_v1'").get()) {
      sample = decode(db.prepare('SELECT body FROM shift_observations_v1 WHERE task=?').get(taskKey(t))?.body, t)
    }
  } catch { /* Missing evidence leaves the native advice intact. */ }
  return { relay, counts: counters(t, sample) }
}
