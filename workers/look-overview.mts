// The page reads the native task projection and journal. No second task store.
import { assignmentExpiryMs } from '../roles.mjs'
import type { DB, NativeEvent, Profile, Task } from './core.mjs'
import { language, type Translate } from './look-language.mjs'
import { proposal } from './look-suggest.mjs'
import { carry } from './look-points.mjs'
import { origin, relations } from './look-origin.mjs'
import { closure, ledger, taskToken } from './look-decision.mjs'
import { humanIds, meta, signer, token, type Signer } from './look-key.mjs'
import { cards, latest, spoken, type Card } from './look.mjs'
import { captureFor } from './look-capture-store.mjs'
import { currentActivity, type Active } from './look-now.mjs'
import type { Attempt, HistoryItem, TaskDetail } from './look-history.mjs'
import type { Media } from './look-media.mjs'

export type Summary = { task: string; title: string; state: string; at: number; who?: string
  revision: number; look?: string; token?: string; closed?: number; proposal?: ReturnType<typeof proposal> }
export type Overview = { tasks: Summary[]; agents: Active[]; history: HistoryItem[] }
type RecordTask = Task & { createdAt: string; assignment?: (Task['assignment'] & { renewedAt?: string }) | null }
const status: Record<string, string> = { awaiting_author: 'Waiting for you', in_progress: 'In progress',
  waiting: 'Stuck', blocked: 'Stuck', open: 'Not started', completed: 'Done', cancelled: 'Cancelled' }
function summary(db: DB, t: RecordTask, now: number, last?: Card, p?: Profile, key?: Signer): Summary {
  const closed = t.state === 'cancelled' ? closure(db, t.id) : undefined
  const look = last?.look
  const who = t.assignment?.holder.name ?? last?.by.name
  const stuck = (t.state === 'in_progress' && (!t.assignment || assignmentExpiryMs(t.assignment) <= now)) ||
    (t.state === 'open' && !!t.blocker)
  const state = stuck ? 'Stuck' : status[t.state] ?? 'Not started'
  return { task: t.id, title: t.title, state, revision: t.revision, look, closed: closed?.at, proposal: proposal(db, t.id),
    ...(key && p && { token: taskToken(p, key, t.id, t.revision, look) }), at: Math.max(Date.parse(t.updatedAt) || 0,
    Date.parse(t.assignment?.renewedAt ?? '') || 0, last?.answer?.at ?? last?.at ?? 0), who }
}

function decisions(db: DB, rows: Map<string, Summary>, all: Card[], tr: Translate, only?: string) {
  const list: HistoryItem[] = []
  for (const c of all) if (c.answer) list.push({ task: c.task, title: c.title, at: c.answer.at, who: c.by.name,
    outcome: c.answer.choice === 'accept' ? 'accepted' : 'returned', words: c.answer.review?.variant ? c.answer.words : spoken(c.answer, tr) || undefined, choice: c.answer.review?.variant, look: c.look })
  // Technical completion is a history item only if no author decision was required.
  const sql = "SELECT json FROM events WHERE operation IN ('finish','technical_acceptance','author_acceptance','reopen','cancel')"
  const events = only ? db.prepare(sql + ' AND task_id=?').all(only) : db.prepare(sql).all()
  for (const e of events) {
    const { taskId, actor, action, at, details: d } = JSON.parse(String(e.json)) as NativeEvent
    const row = rows.get(taskId)
    if (!row) continue
    const base = { task: taskId, title: row.title, at: Date.parse(at), who: actor?.name }
    if (action === 'cancel' || action === 'reopen') {
      const request = String(d.requestId)
      const event = meta<{ task: string; do: string; words?: string }>(db, ledger + request)
      if (action === 'cancel') {
        const mine = event?.task === taskId && (event.do === 'close' || event.do === 'derive')
        const active = mine && row.closed && closure(db, taskId)?.action === request
        list.push({ ...base, outcome: mine ? 'closed' : 'cancelled', who: mine ? undefined : base.who,
          words: mine && event.do === 'close' ? event.words : undefined,
          ...(active && { restore: { revision: row.revision, token: row.token, look: row.look } }) })
      } else if (event?.task === taskId && event.do === 'restore') list.push({ ...base, who: undefined, outcome: 'restored' })
      else list.push({ ...base, outcome: 'reopened', words: String(d.reason ?? '') })
    }
    else if (action === 'author_acceptance') {
      if (!String(d.evidence ?? '').startsWith('look:look-')) list.push({ ...base,
        outcome: d.decision === 'accepted' ? 'accepted' : 'returned', words: String(d.evidence ?? '') })
    } else if (d.stateAfter === 'completed') list.push({ ...base, outcome: 'finished' })
  }
  // Bind both directions once per history read. Older follow-ups already
  // have a distinct acceptance entry, even without a separate creation event.
  const related = new Map<string, NonNullable<HistoryItem['related']>>()
  const lookup = (task: string) => rows.get(task)?.title ?? db.prepare('SELECT title FROM task_meta WHERE task_id=?').get(task)?.title
  const add = (id: string, role: 'from' | 'new', task: string, title: string) => {
    const links = related.get(id) ?? []
    links.push({ role, task, title })
    related.set(id, links)
  }
  const previous = new Set(all.flatMap(c => c.answer?.review?.follow && c.answer.followUp ? [c.answer.followUp] : []))
  for (const [child, parent] of relations(db)) {
    if (only && child !== only && parent !== only) continue
    const a = lookup(parent), b = lookup(child)
    if (typeof a !== 'string' || typeof b !== 'string') continue
    add(parent, 'new', child, b)
    add(child, 'from', parent, a)
    const from = origin(db, child)
    if (!from || previous.has(child)) continue
    if (!only || only === child) list.push({ task: child, title: b, at: from.at, outcome: 'derived' })
    if ((!only || only === parent) && !list.some(h => h.task === parent))
      list.push({ task: parent, title: a, at: from.at, outcome: 'source' })
  }
  for (const row of list) {
    const links = related.get(row.task)
    if (links) row.related = links
  }
  return list.sort((a, b) => b.at - a.at)
}
export function overview(db: DB, now: number, tr = language(), p?: Profile): Overview {
  const key = p && signer(db, p)
  const all = cards(db), last = new Map<string, Card>(), rows = new Map<string, Summary>()
  for (const c of all) if (!c.replaced && c.at >= (last.get(c.task)?.at ?? 0)) last.set(c.task, c)
  for (const row of db.prepare('SELECT metadata_json AS j FROM task_meta').all()) {
    const t = JSON.parse(String(row.j)) as RecordTask
    rows.set(t.id, summary(db, t, now, last.get(t.id), p, key))
  }
  return { tasks: [...rows.values()].sort((a, b) => b.at - a.at), agents: currentActivity(db, now, tr), history: decisions(db, rows, all, tr) }
}

export function detail(db: DB, now: number, route: string, id: string, p?: Profile, tr = language()): TaskDetail | undefined {
  const row = db.prepare('SELECT json FROM tasks WHERE id=?').get(id)
  if (!row) return
  const t = JSON.parse(String(row.json)) as RecordTask
  const all = cards(db).filter(c => c.task === id).sort((a, b) => b.at - a.at)
  const item = summary(db, t, now, latest(db, id), p, p && signer(db, p)), people = new Set<string>()
  const shot = (m: Media) => ({ src: route + '/shot/' + m.digest, video: m.mime.startsWith('video/'), ...(m.mime.startsWith('audio/') && { audio: true }) })
  const original = captureFor(db, id)
  const reference = original && { before: shot(original.picture), marked: original.marked && shot(original.marked), area: original.area }
  const key = p && signer(db, p), accepted = t.state === 'completed' && latest(db, id)?.look
  const attempts = all.map((c): Attempt => {
    people.add(c.by.name)
    return { look: c.look, at: c.at, by: c.by.name, attempt: c.attempt, replaced: !!c.replaced, note: c.note ?? c.unseen,
      ...(c.reopened && { reopened: { words: c.reopened.words, at: c.reopened.at } }),
      ...(accepted === c.look && c.answer?.choice === 'accept' && !c.reopened &&
        { reopen: { look: c.look, ...(p && key && { token: token(p, key, c.look) }) } }),
      place: c.place, build: c.build, points: c.points, kept: c.kept,
      variants: c.variants?.map(v => ({ name: v.name, shot: shot(v.media) })), choice: c.answer?.review?.variant,
      before: c.before && shot(c.before), after: c.after && shot(c.after), marked: c.answer?.marked && shot(c.answer.marked),
      marks: c.answer?.marks, reply: c.answer?.words, words: c.answer?.review?.variant ? c.answer.words : c.answer && spoken({ ...c.answer, marks: undefined }, tr),
      outcome: c.answer ? c.answer.choice === 'accept' ? 'Accepted' : 'Sent back' : undefined }
  })
  let requested: string | undefined
  for (const e of db.prepare('SELECT json FROM events WHERE task_id=? ORDER BY seq').all(id)) {
    const event = JSON.parse(String(e.json)) as NativeEvent
    if (event.action === 'create') {
      const by = event.actor?.sessionUuid?.toLowerCase()
      requested = t.source === 'person' && by && humanIds(db).has(by) ? tr('you') : event.actor?.name
    }
    if (['claim', 'takeover', 'technical_acceptance'].includes(event.action) && event.actor?.name) people.add(event.actor.name)
  }
  if (t.assignment?.holder.name) people.add(t.assignment.holder.name)
  const notes = db.prepare('SELECT json,created_ms FROM task_comments WHERE task_id=? ORDER BY ordinal').all(id).flatMap(r => {
    const c = JSON.parse(String(r.json)) as { text?: string; author?: { name?: string }; resolution?: { text?: string; at?: string; by?: { name?: string } } }
    return c.text ? [{ at: Number(r.created_ms), who: c.author?.name, words: c.text },
      ...(c.resolution?.text ? [{ at: Date.parse(c.resolution.at ?? '') || Number(r.created_ms), who: c.resolution.by?.name, words: c.resolution.text }] : [])] : []
  })
  const originalWork = origin(db, id)
  const inherited = originalWork && { title: originalWork.title, words: originalWork.words, kept: originalWork.kept,
    before: originalWork.before && shot(originalWork.before), after: originalWork.after && shot(originalWork.after),
    marked: originalWork.marked && shot(originalWork.marked),
    versions: originalWork.versions?.map(v => ({ name: v.name, shot: shot(v.media) })) }
  const related: TaskDetail['related'] = db.prepare('SELECT task_id, title FROM task_meta WHERE task_id IN (SELECT dependency_id FROM task_dependencies WHERE task_id=? UNION SELECT task_id FROM task_dependencies WHERE dependency_id=?)')
    .all(id, id).map(r => ({ task: String(r.task_id), title: String(r.title) }))
  for (const [child, parent] of relations(db)) {
    if (child !== id && parent !== id) continue
    const task = child === id ? parent : child
    const title = db.prepare('SELECT title FROM task_meta WHERE task_id=?').get(task)?.title
    if (typeof title !== 'string') continue
    const role = child === id ? 'from' : 'new'
    const found = related.find(r => r.task === task)
    if (found) found.role = role
    else related.push({ task, title, role })
  }
  const criterion = (t.acceptance as { criterion?: { description?: string } }).criterion
  const description = criterion?.description === 'The person accepts what they see.' ? undefined : criterion?.description
  return { ...item, requested, reference, origin: inherited,
    kept: [...new Set([...(originalWork?.kept ?? []), ...(carry(latest(db, id)).kept ?? [])])], created: Date.parse(t.createdAt), people: [...people], description, notes, attempts, related,
    history: decisions(db, new Map([[id, item]]), all, tr, id) }
}
