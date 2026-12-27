import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { assignmentExpiryMs, hasUnreconciledRun, leaseFacts } from '../roles.mjs'
import { canonicalJson } from '../canonical-json.mjs'
import { check, sha, type Actor, type Profile, type Task } from './core.mjs'
import { readClaim } from './file-state.mjs'
import { editions, heads, stopped, type Current } from './directive-view.mjs'

const day = 86400000
export const group = z.enum(['superseded', 'duplicate', 'blocked', 'expired', 'idle'])
export type Group = z.infer<typeof group>
const settings = z.strictObject({
  ownerSessionIds: z.array(z.uuid()).max(256).default([]),
  idleDays: z.number().int().min(1).max(36500).default(30),
  expiredDays: z.number().int().min(1).max(36500).default(7),
})
export function policy(p: Profile & { cleanup?: unknown }) {
  return settings.parse(p.cleanup ?? {})
}

export type Card = Task & { createdAt: string }
type RecordView = { task: Card; native: string; comments: number | null }
type Link = { id: string; native: string; revision: number; state: string }
export type Candidate = {
  task: string
  group: Group
  evidence: string
  revision: number
  native: string
  generation: number
  assignment: string | null
  links: Link[]
}
export type Scan = {
  at: number
  actor: string
  idleDays: number
  expiredDays: number
  inspected: number
  rows: Candidate[]
}
const terminal = (t: Card) => ['completed', 'cancelled'].includes(t.state)
const link = ({ task, native }: RecordView): Link =>
  ({ id: task.id, native, revision: task.revision, state: task.state })
const key = (t: Card) => sha(canonicalJson({
  title: t.title, source: t.source, role: t.role ?? null, resource: t.resource ?? null,
  criterion: t.acceptance, next: t.nextAction, dependencies: [...(t.dependencies ?? [])].sort(),
}))
const paused = (orders: Current[], actor: Actor, t: Card) =>
  stopped(orders, actor, t) || stopped(orders, t.assignment?.holder, t)

function protectedWork(db: DatabaseSync, view: RecordView, orders: Current[], actor: Actor, at: number) {
  const { task: t, comments } = view
  const lease = leaseFacts(t, at).state
  if (!['open', 'in_progress', 'blocked'].includes(t.state) ||
      !['unassigned', 'expired'].includes(lease) || hasUnreconciledRun(t) ||
      t.currentTechnicalReview?.decision === 'accepted' || t.lastVerified || t.evidence ||
      t.revision >= Number.MAX_SAFE_INTEGER - 1 ||
      t.assignmentGeneration >= Number.MAX_SAFE_INTEGER - 2 ||
      paused(orders, actor, t) || readClaim(db, t.id, true) ||
      !Number.isSafeInteger(comments) || comments === null || comments < 0) return true
  if (comments === 0) return false
  let seen = 0
  for (const row of db.prepare('SELECT json FROM task_comments WHERE task_id=?').iterate(t.id)) {
    const note = JSON.parse(String(row.json)) as { kind: string; resolved?: boolean; text: string }
    if (note.kind === 'question' ? note.resolved !== true :
        note.kind !== 'note' || /^\s*#review\b/i.test(note.text)) return true
    seen++
  }
  return seen !== comments
}

export function observe(db: DatabaseSync, at: number, tick: () => void, actor: Actor,
  { idleDays, expiredDays }: ReturnType<typeof policy>): Scan {
  const orders = editions(heads(db, tick), at)
  const all = new Map<string, RecordView>()
  const originals = new Map<string, RecordView>()
  const replacements = new Map<string, RecordView>()
  const cards = db.prepare('SELECT native_revision,json,comments_count FROM tasks ORDER BY id')
  for (const row of cards.iterate()) {
    tick()
    const task = JSON.parse(String(row.json)) as Card
    const view = { task, native: String(row.native_revision),
      comments: row.comments_count === null ? null : Number(row.comments_count) }
    all.set(task.id, view)
    if (task.state === 'cancelled') continue
    const fingerprint = key(task)
    const earlier = originals.get(fingerprint)
    if (!earlier || task.createdAt < earlier.task.createdAt) originals.set(fingerprint, view)
    for (const line of task.source.split(/\r?\n/)) {
      const match = /^supersedes:\s*(.+?)\s*$/i.exec(line)
      if (!match) continue
      const previous = replacements.get(match[1]!)
      if (!previous || previous.task.createdAt < task.createdAt) replacements.set(match[1]!, view)
    }
  }

  const rows: Candidate[] = []
  for (const view of all.values()) {
    tick()
    const t = view.task
    if (terminal(t) || protectedWork(db, view, orders, actor, at)) continue
    const replacement = replacements.get(t.id)
    const original = originals.get(key(t))
    const deps = (t.dependencies ?? []).map(id => all.get(id))
    const expiry = assignmentExpiryMs(t.assignment)
    const updated = Date.parse(t.updatedAt)
    if (!Number.isFinite(updated) || updated > at) continue
    const add = (reason: Group, evidence: string, links: Link[] = []) => {
      rows.push({ task: t.id, revision: t.revision, native: view.native, group: reason,
        assignment: t.assignment?.id ?? null, generation: t.assignmentGeneration, evidence, links })
    }
    if (replacement && replacement.task.createdAt > t.createdAt) {
      add('superseded', 'Newer source names this task', [link(replacement)])
    } else if (original && original !== view) {
      add('duplicate', 'Same work and criterion', [link(original)])
    } else if (deps.length && deps.every(d => d && terminal(d.task)) &&
        (t.state === 'blocked' || t.blocker || deps.some(d => d?.task.state === 'cancelled'))) {
      add('blocked', 'All prerequisites terminal', deps.map(d => link(d!)))
    } else if (Number.isFinite(expiry) && expiry <= at - expiredDays * day) {
      add('expired', 'Lease ended ' + new Date(expiry).toISOString())
    } else if (updated <= at - idleDays * day) {
      add('idle', 'Last update ' + t.updatedAt)
    }
  }
  return { at, actor: actor.sessionUuid, inspected: all.size, idleDays, expiredDays, rows }
}

export function nativeRevision(db: DatabaseSync, task: string) {
  return db.prepare('SELECT native_revision FROM tasks WHERE id=?').get(task)?.native_revision
}

// The native writer has just advanced its own row, before file release, event
// and receipt publication. Throwing here rolls the entire item back.
export function guardCommit(db: DatabaseSync, at: number, tick: () => void, actor: Actor,
  scan: Scan, candidate: Candidate, before: Card, expected: string, undo: boolean) {
  const next = String(BigInt(expected) + 1n)
  check(nativeRevision(db, candidate.task) === next, 'CHANGED')
  check(at >= scan.at, 'CLOCK_BEHIND')
  check(!readClaim(db, candidate.task, true), 'PENDING_REVIEW')
  check(!paused(editions(heads(db, tick), at), actor, before), 'DIRECTIVE_STOP')
  if (!undo) {
    check(['expired', 'unassigned'].includes(leaseFacts(before, at).state), 'PROTECTED')
    for (const item of candidate.links) {
      tick()
      check(nativeRevision(db, item.id) === item.native, 'RELATED_CHANGED')
    }
  }
  return next
}
