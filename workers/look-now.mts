// One row per session, even when it holds several tasks or stands in several lines.
// Reading the page must never refresh an assignment or confirm a turn.
import { z } from 'zod'
import { assignmentTimeMs, holderUuid, leaseFacts } from '../roles.mjs'
import { check, guard, label, taskKey, type Actor, type DB } from './core.mjs'
import { range } from './look.mjs'
import { meta, put } from './look-key.mjs'
import { language, type Translate } from './look-language.mjs'
import { seenKey, type Seen } from './look-board.mjs'
import { advance, allQueues, expired, loadQueue } from './queue-state.mjs'

export type Active = {
  who: string; task?: string; title?: string; doing?: string; machine?: string
  since?: number; seen?: number; waiting?: string; stuck?: string
}
type Assignment = { id: string; holder: Actor; claimedAt?: string; renewedAt?: string; expiresAt?: string }
type Row = {
  id: string; state: string; title: string; assignment?: Assignment | null; blocker?: string
  dependencies?: string[]; lastHolderWork?: { at: string }
}
const report = z.strictObject({
  text: z.string().trim().min(1).max(500).regex(/^[^\p{Cc}]+$/u), task: taskKey.optional(), machine: label.optional(),
})
type Statement = z.infer<typeof report>
type Update = Statement & { name: string; at: number; since: number; assignment?: string }
const prefix = 'shift.look.doing.', minute = 60000, day = 86400000
const working = "state IN ('open','in_progress','waiting','blocked')"
const time = (stamp?: string) => assignmentTimeMs(stamp) || 0

// An update cannot claim a task or follow it to a new holder, even after a transfer back.
export function doing(db: DB, now: number, actor: Actor, statement: Statement): void {
  const id = holderUuid(actor), name = label.parse(actor.name), input = report.parse(statement)
  check(id, 'INVALID_INPUT')
  guard({ name, ...input })
  const rows = input.task
    ? db.prepare('SELECT metadata_json FROM task_meta WHERE task_id=?').all(input.task)
    : db.prepare("SELECT metadata_json FROM task_meta WHERE " + working +
      " AND lower(json_extract(metadata_json,'$.assignment.holder.sessionUuid'))=?").all(id)
  const candidates = rows.map(r => JSON.parse(String(r.metadata_json)) as Row)
  if (input.task) {
    const t = candidates[0]
    check(t, 'TASK_NOT_FOUND')
    check(!['completed', 'cancelled', 'awaiting_author'].includes(t.state), 'TASK_FINISHED')
    check(!t.assignment || holderUuid(t.assignment.holder) === id, 'TASK_HELD_BY_ANOTHER')
  }
  const live = candidates.filter(t => t.assignment?.id && leaseFacts(t, now).state === 'live')
  check(!input.task || live.length, 'TAKE_THE_TASK_FIRST')
  check(live.length <= 1, 'WHICH_TASK')
  const task = live[0]?.id, assignment = live[0]?.assignment?.id
  const key = prefix + id, previous = meta<Update>(db, key)
  if (!previous) for (const [k, update] of range<Update>(db, prefix))
    if (update.at < now - 8 * day) db.prepare('DELETE FROM meta WHERE key=?').run(k)
  const same = previous && previous.task === task && previous.assignment === assignment && previous.text === input.text &&
    previous.machine === input.machine && now - previous.at < 30 * minute
  put(db, key, { ...input, name, task, assignment, at: now, since: same ? previous.since : now })
}

const session = /\b(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|(?:ask|look|show|follow)-[a-f0-9]{8,20})\b/gi
function plain(value: unknown) {
  if (typeof value !== 'string') return
  const text = value.replace(session, '').replace(/\s+/g, ' ').trim()
  return text ? Array.from(text).slice(0, 500).join('') : undefined
}
function obstacle(t: Row, tr: Translate) {
  if (t.blocker === 'reconciliation_required') return tr('previousRun')
  if (t.blocker === 'operation_failed') return tr('failedRun')
  if (t.blocker || t.state === 'blocked') {
    const words = plain(t.blocker)
    return words && !/^[A-Z][A-Z_]+$/.test(words) ? words.replaceAll('_', ' ') : tr('blockedWork')
  }
}

// Preserve the two-argument callback: coordinate supplies its own third argument.
export function active(db: DB, now: number): Active[] { return currentActivity(db, now, language()) }

export function currentActivity(db: DB, now: number, tr: Translate): Active[] {
  const people = new Set([
    meta<{ id: string }>(db, 'shift.look.human')?.id?.toLowerCase(),
    meta<{ ownerId: string }>(db, 'shift.look.signer')?.ownerId?.toLowerCase(),
    meta<{ projectOwner?: { binding?: { ownerId: string } } }>(db, 'rolePolicyHeader')?.projectOwner?.binding?.ownerId?.toLowerCase(),
  ])
  const rows = new Map<string, Active>()
  function agentRow(id: string, name: string, seen: number) {
    const item = rows.get(id) ?? { who: plain(name) ?? tr('agent') }
    if (seen > (item.seen ?? 0)) { item.seen = seen; item.who = plain(name) ?? tr('agent') }
    rows.set(id, item)
    return item
  }
  const updates = new Map<string, Update>()
  for (const [key, u] of range<Update>(db, prefix)) {
    const id = holderUuid({ sessionUuid: key.slice(prefix.length) })
    if (!id || u.at < now - 7 * day) continue
    updates.set(id, u)
    if (!u.task && u.at > now - 30 * minute) {
      const row = agentRow(id, u.name, u.at)
      row.machine = plain(u.machine)
      row.doing = plain(u.text)
      row.since = u.since
    }
  }

  // Pick the freshest live assignment before reading comments and progress.
  // Never count another person's edit to the task as activity by its holder.
  const selected = new Map<string, { task: Row; live: boolean; seen: number; update?: Update }>()
  for (const r of db.prepare('SELECT metadata_json FROM task_meta WHERE ' + working + ' ORDER BY priority,created_ms,task_id').iterate()) {
    const task = JSON.parse(String(r.metadata_json)) as Row, a = task.assignment
    const id = holderUuid(a?.holder)
    if (!a || !id || people.has(id)) continue
    const saved = updates.get(id), live = leaseFacts(task, now).state === 'live'
    const update = saved?.task === task.id && saved.assignment === a.id ? saved : undefined
    const seen = Math.max(time(a.claimedAt), time(a.renewedAt), time(task.lastHolderWork?.at), update?.at ?? 0)
    if (!live && seen < now - 7 * day) continue
    const prior = selected.get(id)
    if (!prior || (live !== prior.live ? live : seen > prior.seen)) selected.set(id, { task, live, seen, update })
  }

  const progress = db.prepare("SELECT json_extract(json,'$.assignment.progress') AS text FROM tasks WHERE id=?")
  const question = db.prepare("SELECT json_extract(json,'$.text') AS text FROM task_comments WHERE task_id=? " +
    "AND json_extract(json,'$.kind')='question' AND NOT coalesce(json_extract(json,'$.resolved'),0) " +
    "AND lower(json_extract(json,'$.author.sessionUuid'))=? ORDER BY ordinal DESC LIMIT 1")
  const dependency = db.prepare("SELECT m.title FROM task_dependencies d LEFT JOIN task_meta m ON m.task_id=d.dependency_id " +
    "WHERE d.task_id=? AND (m.state IS NULL OR m.state<>'completed') ORDER BY d.dependency_id LIMIT 1")
  for (const [id, { task, live, seen, update }] of selected) {
    const a = task.assignment!, row = agentRow(id, a.holder.name, seen)
    row.task = task.id
    row.title = plain(task.title)
    row.since = time(a.claimedAt) || undefined
    row.machine = plain(update?.machine)
    const note = plain(progress.get(task.id)?.text)
    row.doing = note && note !== 'Still working' && (!update || time(a.renewedAt) > update.at) ? note : plain(update?.text)
    const ask = plain(question.get(task.id, id)?.text)
    const after = task.dependencies?.length ? dependency.get(task.id) : undefined
    row.waiting = after ? plain(after.title) ?? tr('otherTask') : task.state === 'waiting' ? tr('pending') : undefined
    row.stuck = ask || obstacle(task, tr) || (!live ? tr('unconfirmed') : undefined)
  }

  for (const stored of allQueues(db)) {
    const q = loadQueue(db, stored.name, now, stored.offerMs)
    advance(q, now)
    const owner = q.owner, id = holderUuid(owner?.actor)
    if (owner && id && !owner.person && !owner.task && !expired(q, now)) {
      const from = owner.from ?? time(owner.since), row = agentRow(id, owner.actor.name, from)
      row.since ??= from || undefined
      row.doing ??= plain(owner.reason) ?? plain(q.name)
    }
    let position = 0
    for (const entry of q.line) {
      if (entry.away) continue
      position++
      const id = holderUuid(entry.actor)
      if (!id || entry.person) continue
      const since = time(entry.since), row = agentRow(id, entry.actor.name, since)
      row.since ??= since || undefined
      const wait = (plain(q.name) ?? tr('sharedResource')) + tr('lineNum', position)
      row.waiting = row.waiting ? row.waiting + ', ' + wait : wait
    }
  }
  // A quiet session can still have a more recent heartbeat than its task or queue.
  // The client's ended flag records a previous visit, not a confirmed shutdown.
  for (const [key, seen] of range<Seen>(db, seenKey)) {
    const id = holderUuid({ sessionUuid: key.slice(seenKey.length) })
    if (id && (rows.has(id) || seen.at > now - 30 * minute)) agentRow(id, seen.name, seen.at)
  }
  for (const [id, row] of rows) {
    if (people.has(id)) rows.delete(id)
    else if (row.seen && now - row.seen >= 30 * minute) row.stuck ??= tr('noUpdates')
  }
  return [...rows.values()].sort((a, b) => (b.seen ?? 0) - (a.seen ?? 0) || a.who.localeCompare(b.who))
}
