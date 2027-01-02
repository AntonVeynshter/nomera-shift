// Statistics read the same snapshot as the usage page. A start is a new task
// assignment. A recorded interval ends at the last confirmed activity, never
// at a guessed session end or the time the person finally answered.
import { assignmentTimeMs, holderUuid } from '../roles.mjs'
import type { Actor, DB, NativeEvent } from './core.mjs'
import { cards, range, type Card } from './look.mjs'
import { meta } from './look-key.mjs'

export type TimingRow = {
  // For joining measurements only. The page receives the display name.
  id: string | null; name: string; runs: number; attempts: number; submissions: number; ms: number | null
}
export type Timing = {
  accepted: number; firstPass: number; averageAttempts: number | null
  answers: number; averageWaitMs: number | null; leadSamples: number; averageLeadMs: number | null
  queueDays: number; queueMs: number | null; enough: boolean; tasks: TimingRow[]; agents: TimingRow[]
}
type Assignment = { id: string; holder: Actor; claimedAt?: string; renewedAt?: string }
type Entry = {
  id: string; title: string; state: string; createdAt: string; assignment?: Assignment | null
  lastHolderWork?: { at: string }
}
type Work = { task: string; by?: Actor; start?: number; last?: number; finish?: number }
type Interval = [number, number]
type Counts = TimingRow & { spans: Interval[] }
const codes = /\b(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|(?:session|ask|look|show|follow)-[a-f0-9]{8,20})\b/gi
const plain = (s: string, fallback: string) => s.replace(codes, '').replace(/\s+/g, ' ').trim() || fallback
const average = (sum: number, n: number) => n ? sum / n : null
const blank = (id: string, name: string): Counts => ({ id, name, runs: 0, attempts: 0, submissions: 0, ms: null, spans: [] })

// Two concurrent jobs for one agent must not double its time.
function rows(data: Map<string, Counts>): TimingRow[] {
  return [...data.values()].map(({ spans, ...row }) => {
    let end = 0
    for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
      row.ms = (row.ms ?? 0) + Math.max(0, to - Math.max(end, from))
      end = Math.max(end, to)
    }
    return row
  }).sort((a, b) => a.name.localeCompare(b.name))
}

export function timing(db: DB, now: number): Timing {
  const valid = (t: number) => Number.isSafeInteger(t) && t > 0 && t <= now
  const owners = new Set([
    meta<{ id: string }>(db, 'shift.look.human')?.id?.toLowerCase(),
    meta<{ ownerId: string }>(db, 'shift.look.signer')?.ownerId?.toLowerCase(),
    meta<{ projectOwner?: { binding?: { ownerId: string } } }>(db, 'rolePolicyHeader')?.projectOwner?.binding?.ownerId?.toLowerCase(),
  ])
  const tasks = new Map<string, Counts>(), agents = new Map<string, Counts>()
  function agent(by?: Actor) {
    const id = holderUuid(by)
    if (!id || !by || owners.has(id)) return
    if (!agents.has(id)) agents.set(id, blank(id, plain(by.name, 'Agent')))
    return agents.get(id)!
  }
  const starts = new Map<string, Work>()
  function work(task: string, id: string) {
    const key = JSON.stringify([task, id])
    if (!starts.has(key)) starts.set(key, { task })
    return starts.get(key)!
  }
  function touch(w: Work, at: number) {
    if (valid(at)) w.last = Math.max(w.last ?? 0, at)
  }
  function observe(task: string, a?: Assignment | null, marker?: string) {
    if (!a?.id) return
    const w = work(task, a.id), start = assignmentTimeMs(a.claimedAt)
    if (valid(start)) w.start = start
    if (a.holder) w.by = a.holder
    touch(w, assignmentTimeMs(a.renewedAt))
    touch(w, assignmentTimeMs(marker))
  }
  const cancelled = new Set<string>(), completed = new Set<string>(), requested = new Map<string, number>(), withdrawn = new Map<string, string>()
  for (const row of db.prepare('SELECT metadata_json FROM task_meta').iterate()) {
    const t = JSON.parse(String(row.metadata_json)) as Entry
    tasks.set(t.id, blank(t.id, plain(t.title, 'Task')))
    if (t.state === 'completed') completed.add(t.id)
    if (t.state === 'cancelled') cancelled.add(t.id)
    observe(t.id, t.assignment, t.lastHolderWork?.at)
  }
  // Archived assignments retain the previous holder and checkpoint. A transfer
  // is recorded by the sender, so never use that actor as the new recipient.
  const relevant = "('create','claim','takeover','transfer','reassign','release','wait','resume','launch','comment'," +
    "'question_resolve','handoff','finish','technical_acceptance','author_acceptance','cancel','reopen')"
  for (const row of db.prepare('SELECT json FROM events WHERE operation IN ' + relevant + ' ORDER BY seq').iterate()) {
    const { taskId, actor, action, details: d, at: date } = JSON.parse(String(row.json)) as NativeEvent
    if (!tasks.has(taskId) || !d) continue
    const at = assignmentTimeMs(date)
    if (action === 'create') {
      const by = holderUuid(actor)
      if (by && owners.has(by) && valid(at)) requested.set(taskId, at)
      continue
    }
    // Native reopen commands can predate the card marker. The owner's evidence
    // names the reviewed replacement even if the technical finish used an older picture.
    if (action === 'reopen') {
      const prior = d.previousAcceptance as { authorAcceptance?: { evidence?: unknown } } | undefined
      const ref = prior?.authorAcceptance?.evidence
      if (typeof ref === 'string' && ref.startsWith('look:')) withdrawn.set(taskId, ref.slice(5).split(' ', 1)[0]!)
    }
    observe(taskId, d.previousAssignment as Assignment | undefined)
    const before = d.assignmentBefore, after = d.assignmentAfter
    if (typeof after === 'string' && after !== before && !d.continued &&
      ['claim', 'takeover', 'transfer', 'reassign'].includes(action)) {
      const w = work(taskId, after)
      if (valid(at)) w.start = at
      if (action === 'claim' || action === 'takeover') w.by = actor
    }
    if (typeof before !== 'string' || !valid(at)) continue
    const w = work(taskId, before)
    if (action === 'technical_acceptance' || action === 'finish') {
      w.by ??= actor
      w.finish = at
    }
    if (w.by && holderUuid(w.by) === holderUuid(actor) &&
      !['author_acceptance', 'reassign', 'cancel', 'reopen', 'takeover', 'claim'].includes(action)) touch(w, at)
  }

  type Report = { name: string; at: number; since: number; task?: string; assignment?: string }
  const prefix = 'shift.look.doing.'
  for (const [key, r] of range<Report>(db, prefix)) {
    const by = { name: r.name, sessionUuid: key.slice(prefix.length) }
    const a = agent(by)
    if (!a || !valid(r.at)) continue
    if (r.task && r.assignment) {
      const w = work(r.task, r.assignment)
      if (holderUuid(w.by) === a.id) touch(w, r.at)
    } else if (valid(r.since) && r.since < r.at) a.spans.push([r.since, r.at])
  }
  for (const w of starts.values()) {
    if (w.start === undefined) continue
    const end = w.finish ?? w.last
    for (const row of [tasks.get(w.task), agent(w.by)]) if (row) {
      row.runs++
      if (end !== undefined && end >= w.start) row.spans.push([w.start, end])
    }
  }

  let answers = 0, wait = 0, firstPass = 0, attempts = 0, accepted = 0, lead = 0, leadSamples = 0
  const days = new Set<string>(), latest = new Map<string, Card>()
  for (const c of cards(db)) {
    if (!tasks.has(c.task) || !valid(c.at)) continue
    for (const row of [tasks.get(c.task), agent(c.by)]) if (row) {
      row.submissions++
      // Replacements before the first answer are still the same attempt.
      if (!c.replaced) row.attempts++
    }
    if (c.replaced || cancelled.has(c.task)) continue
    const prior = latest.get(c.task)
    // The attempt sequence survives clock adjustments between submissions.
    if (!prior || c.attempt > prior.attempt || (c.attempt === prior.attempt && c.at > prior.at)) latest.set(c.task, c)
    if (c.answer && valid(c.answer.at) && c.answer.at >= c.at) {
      wait += c.answer.at - c.at
      answers++
    }
  }
  // Keep response times for tasks that were not cancelled. Only a current acceptance ends the original request.
  for (const c of latest.values()) {
    if (c.reopened || withdrawn.get(c.task) === c.look) continue
    if (!completed.has(c.task) || c.answer?.choice !== 'accept' || !valid(c.answer.at) ||
      c.answer.at < c.at || !Number.isSafeInteger(c.attempt) || c.attempt < 1) continue
    accepted++
    if (c.attempt === 1) firstPass++
    attempts += c.attempt
    days.add(new Date(c.answer.at).toDateString())
    const from = requested.get(c.task)
    if (from !== undefined && from <= c.at) { lead += c.answer.at - from; leadSamples++ }
  }
  // The queue records one total per day. There are no per-person durations.
  const waits = range<{ at: number; ms: number }>(db, 'shift.wait.')
    .map(([, w]) => w).filter(w => valid(w.at) && Number.isSafeInteger(w.ms) && w.ms > 0)
  return {
    accepted, firstPass, averageAttempts: average(attempts, accepted),
    answers, averageWaitMs: average(wait, answers), leadSamples, averageLeadMs: average(lead, leadSamples),
    queueDays: waits.length, queueMs: waits.length ? waits.reduce((sum, w) => sum + w.ms, 0) : null,
    enough: accepted >= 3 && days.size >= 2, tasks: rows(tasks), agents: rows(agents),
  }
}
