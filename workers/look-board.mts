// Turns project records into the few plain sentences the page shows.
// Nothing here counts calls, lines or commits, and nothing compares agents with each other.
import { basename } from 'node:path'
import { assignmentExpiryMs } from '../roles.mjs'
import type { Actor, DB, Profile, Task } from './core.mjs'
import { cards, currentAnswer, range, spoken, top, type Card } from './look.mjs'
import { proposal } from './look-suggest.mjs'
import { taskToken } from './look-decision.mjs'
import { meta, signer, token } from './look-key.mjs'
import { language, type Translate } from './look-language.mjs'
import { names } from './look-turns.mjs'
import { allQueues, describe, expired, front, loadQueue, mine, type Queue } from './queue-state.mjs'
import type { Board, Line, Shared, Week } from './look-view.mjs'

// `ended`: this session has already ended once while it stood in a line.
export type Seen = { at: number; name: string; ended?: true }
export const seenKey = 'shift.look.seen.'
type Row = Task & { assignment?: (Task['assignment'] & { renewedAt?: string; claimedAt?: string }) | null }
const minute = 60000, day = 86400000
const same = (a?: string, b?: string) => !!a && a.toLowerCase() === b?.toLowerCase()
const cut = (s: string, n: number) => { const c = Array.from(s); return c.length > n ? c.slice(0, n - 1).join('') + '…' : s }
const order = ['next', 'second', 'third', 'fourth', 'fifth']
const lineUp = (n: number, tr: Translate) => tr.lang !== 'en' ? tr('inLine', n + 1) : n === 0 ? 'next in line' : (order[n] ?? n + 1 + 'th') + ' in line'
export function length(ms: number) {
  const min = Math.round(ms / minute)
  if (min < 1) return 'under a minute'
  if (min < 60) return min + (min === 1 ? ' minute' : ' minutes')
  const h = Math.floor(min / 60), rest = min % 60
  return h >= 48 ? Math.round(h / 24) + ' days' : h + ' h' + (rest ? ' ' + rest + ' min' : '')
}

function question(db: DB, task: string) {
  for (const r of db.prepare('SELECT json FROM task_comments WHERE task_id=? ORDER BY ordinal DESC LIMIT 50').all(task)) {
    const c = JSON.parse(String(r.json)) as { kind?: string; text?: string; resolved?: boolean }
    if (c.kind === 'question' && !c.resolved && c.text) return c.text
  }
}

function lines(db: DB, now: number, queues: Queue[], sent: Map<string, Card>, tr: Translate) {
  const read = (state: string, limit: number) => db.prepare('SELECT metadata_json AS j FROM task_meta WHERE state=? ORDER BY priority,created_ms LIMIT ?')
    .all(state, limit).map(r => JSON.parse(String(r.j)) as Row)
  const heard = (t: Row) => {
    const a = t.assignment, seen = a && meta<Seen>(db, seenKey + a.holder.sessionUuid.toLowerCase())?.at
    return Math.max(seen || 0, ...[a?.renewedAt, a?.claimedAt].map(x => x ? Date.parse(x) || 0 : 0))
  }
  const busy: Line[] = []
  let hidden = 0
  for (const t of [...read('in_progress', 200), ...read('waiting', 100), ...read('blocked', 100)]) {
    const seen = heard(t), until = t.assignment ? assignmentExpiryMs(t.assignment) : 0
    // Work nobody touched for a week is history, not something in progress.
    if (Math.max(seen, Date.parse(t.updatedAt) || 0) < now - 7 * day) { hidden++; continue }
    const line: Line = { task: t.id, title: t.title, who: t.assignment?.holder.name, state: 'work', says: tr('working'), ...(seen && { seen }) }
    const asks = question(db, t.id)
    const at = queues.map(q => ({ q, n: q.line.findIndex(e => mine(e, t.assignment?.holder ?? { sessionUuid: '', name: '' })) })).find(x => x.n >= 0)
    const stuck = asks ? tr('asks', cut(asks, 160))
      : t.blocker ? tr('blocked', typeof t.blocker === 'string' && !/^[A-Z_]+$/.test(t.blocker) ? cut(t.blocker.replaceAll('_', ' '), 100) : tr('seeTask'))
      : !t.assignment ? tr('nobody')
      : until <= now ? tr('stopped')
      : at ? tr('waitsFor', at.q.name, lineUp(at.n, tr))
      : seen && now - seen > 30 * minute ? tr('quiet') : ''
    if (stuck) Object.assign(line, { state: 'stuck', says: stuck })
    else {
      const said = db.prepare("SELECT json_extract(json,'$.assignment.progress') AS p FROM tasks WHERE id=?").get(t.id)?.p
      if (said && said !== 'Still working') line.says = cut(String(said), 70)
    }
    busy.push(line)
  }
  busy.sort((a, b) => Number(b.state === 'stuck') - Number(a.state === 'stuck') || (b.seen ?? 0) - (a.seen ?? 0))
  for (const t of read('awaiting_author', 200)) if (!sent.has(t.id) && Date.parse(t.updatedAt) > now - 7 * day)
    busy.push({ task: t.id, title: t.title, who: t.assignment?.holder.name, state: 'you', says: tr('waitDecision') })
  const first = top(db), all = Number(db.prepare("SELECT count(*) AS n FROM task_meta WHERE state='open'").get()!.n)
  const free = read('open', 500).filter(t => !t.assignment)
  const rank = (t: Row) => t.id === first ? 0 : currentAnswer(sent.get(t.id))?.choice === 'return' ? 1 : 2
  free.sort((a, b) => rank(a) - rank(b))
  const room = Math.max(5, 14 - busy.length)
  const next = free.slice(0, room).map((t): Line => {
    const said = currentAnswer(sent.get(t.id)), back = said?.choice === 'return' ? said : undefined
    const wait = !back && (t.dependencies ?? []).map(id => db.prepare('SELECT title,state FROM task_meta WHERE task_id=?').get(id))
      .find(r => r && r.state !== 'completed')
    return { task: t.id, title: t.title, state: 'next', ...(t.id === first && { top: true }),
      says: back ? tr('sentBack', cut(spoken(back, tr), 80)) : wait ? tr('afterTask', cut(String(wait.title), 50))
        : t.id === first ? tr('first') : tr('notStarted') }
  })
  const shown = busy.slice(0, 40)
  return { work: [...shown, ...next], more: Math.max(0, all - next.length) + hidden + busy.length - shown.length }
}

function shared(p: Profile, db: DB, now: number, you: Actor | undefined, queues: Queue[], tr: Translate): Shared[] {
  const wanted = new Set(names(p))
  for (const q of queues) if (q.owner || q.line.length) wanted.add(q.name)
  const nobody = { sessionUuid: '', name: '' }
  return [...wanted].map(name => {
    const q = queues.find(x => x.name === name) ?? loadQueue(db, name, now, minute)
    const place = you ? q.line.findIndex(e => mine(e, you)) : -1, gone = expired(q, now)
    // Those who missed a turn keep their place, but nobody waits for them.
    const others = q.line.filter(e => (!you || !mine(e, you)) && !e.away).map(e => e.actor.name)
    const longer = q.owner?.renewed && q.owner.limit ? tr('extended', new Date(q.owner.limit).toLocaleTimeString(tr.lang, { hour: '2-digit', minute: '2-digit' })) : ''
    const since = q.owner?.since ? Date.parse(q.owner.since) : undefined
    const next = others.length ? tr('nextPeople', others.slice(0, 2).join(', ')) + (others.length > 2 ? tr('morePeople', others.length - 2) : '') : undefined
    if (you && mine(q.owner, you) && !gone) return { name, says: tr('yours'), since, mine: 'held', next: others.length
      ? tr(others.length === 1 ? 'waitOne' : 'waitMany', others.length) : undefined }
    if (q.owner && gone) return { name, says: tr('stoppedCheck', q.owner.actor.name), since,
      mine: front(q) && !(you && mine(front(q), you)) ? 'no' : 'check', next }
    if (q.owner) return { name, says: place >= 0 ? tr('almostDone', q.owner.actor.name, lineUp(place, tr)) : tr('using', q.owner.actor.name) + longer,
      since, mine: place >= 0 ? 'line' : 'no', next }
    describe(q, you ?? nobody, now)
    return q.offer ? { name, says: tr('almostTaking', front(q)!.actor.name), mine: place >= 0 ? 'line' : 'no' } : { name, says: tr('free'), mine: 'no' }
  })
}

export function week(all: Card[], waits: { at: number; ms: number }[], now: number, tr = language()): Week {
  const start = new Date(now)
  start.setHours(0, 0, 0, 0)
  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(start)
    d.setDate(d.getDate() - 6 + i)
    return { from: d.getTime(), day: d.toLocaleDateString(tr.lang === 'en' ? 'en-US' : tr.lang, { weekday: 'short' }), accepted: 0, returned: 0 }
  })
  const done = all.filter(c => c.answer && c.answer.at >= days[0]!.from)
  for (const c of done) days.findLast(d => d.from <= c.answer!.at)![c.answer!.choice === 'accept' ? 'accepted' : 'returned']++
  const queued = waits.filter(w => w.at >= days[0]!.from).reduce((n, w) => n + w.ms, 0)
  const span = (ms: number) => {
    if (tr.lang === 'en') return length(ms)
    const n = Math.round(ms / minute)
    return n < 1 ? tr('lessMinute') : n < 60 ? tr('minuteSpan', n) : n < 2880
      ? tr('hourSpan', Math.floor(n / 60)) + (n % 60 ? ' ' + tr('minuteSpan', n % 60) : '')
      : tr('daySpan', Math.round(n / 1440))
  }
  const line = queued >= minute ? tr('queueTotal', span(queued)) : ''
  const yes = days.reduce((n, d) => n + d.accepted, 0), no = done.length - yes
  const enough = done.length >= 3 && days.filter(d => d.accepted + d.returned).length >= 2
  const works = (n: number) => n + (n === 1 ? ' work' : ' works')
  const mean = done.reduce((n, c) => n + c.answer!.at - c.at, 0) / (done.length || 1)
  return { enough, days: days.map(({ day, accepted, returned }) => ({ day, accepted, returned })),
    says: tr.lang !== 'en' ? (enough ? tr('weekSummary', yes, no, span(mean)) : done.length ? tr('tooFew', done.length) : tr('noAnswers')) + line
      : enough ? 'You accepted ' + works(yes) + ' and sent ' + (no || 'none') + ' back. Work waited ' + length(mean) + ' for your answer on average.' + line
      : (done.length ? 'Only ' + (done.length === 1 ? 'one answer' : done.length + ' answers') + ' so far, too few for a summary.'
        : 'No answers yet. A summary appears after a few days of work.') + line }
}

export function board(p: Profile, db: DB, now: number, route: string, you?: Actor, tr = language()): Board {
  const all = cards(db), by = signer(db, p)
  const cancelled = new Set(db.prepare("SELECT task_id FROM task_meta WHERE state='cancelled'").all().map(row => row.task_id))
  const sent = new Map<string, Card>(), returns = new Map<string, Card>()
  for (const c of [...all].sort((a, b) => a.at - b.at)) {
    if (!c.replaced) sent.set(c.task, c)
    if (currentAnswer(c)?.choice === 'return') returns.set(c.task, { ...c, answer: currentAnswer(c) })
  }
  const queues = allQueues(db).map(q => { const full = loadQueue(db, q.name, now, minute); describe(full, { sessionUuid: '', name: '' }, now); return full })
  const shot = (m: NonNullable<Card['after']>) => ({ src: route + '/shot/' + m.digest, video: m.mime.startsWith('video/'), ...(m.mime.startsWith('audio/') && { audio: true }) })
  const awaiting = new Map(db.prepare("SELECT task_id, json_extract(metadata_json,'$.revision') AS revision FROM task_meta WHERE state='awaiting_author'")
    .all().map(row => [String(row.task_id), Number(row.revision)]))
  const waiting = [...sent.values()].filter(c => !c.answer && awaiting.has(c.task)).sort((a, b) => a.at - b.at).map(c => {
    const last = returns.get(c.task)
    const revision = awaiting.get(c.task)!
    return { task: c.task, revision, late: c.late, proposal: proposal(db, c.task), ...(by && { taskToken: taskToken(p, by, c.task, revision, c.look) }),
      look: c.look, title: c.title, from: c.by.name, place: c.place, build: c.build, note: c.note, at: c.at, attempt: c.attempt,
      points: c.points, kept: c.kept, unseen: c.unseen, doubts: c.doubts, compare: c.compare,
      ...(c.variants && { variants: c.variants.map(v => ({ name: v.name, shot: shot(v.media) })) }),
      ...(c.before && { before: shot(c.before) }), ...(c.after && { after: shot(c.after) }), lastWords: last?.answer?.review ? spoken({ ...last.answer, marks: undefined }, tr) : last?.answer?.words, lastSpots: last?.answer!.marks,
      ...(last?.answer!.marked && { lastShot: shot(last.answer.marked) }), ...(by && { token: token(p, by, c.look) }) }
  })
  const waits = range<{ at: number; ms: number }>(db, 'shift.wait.').map(r => r[1])
  return { project: p.projectId.startsWith('project-') ? basename(p.root) : p.projectId.replaceAll('-', ' '), now, signed: !!by, ...(by && { ruleToken: token(p, by, 'rules') }), waiting,
    ...lines(db, now, queues, sent, tr), shared: shared(p, db, now, you && !same(you.sessionUuid, '') ? you : undefined, queues, tr), week: week(all.filter(c => !cancelled.has(c.task)), waits, now, tr) }
}
