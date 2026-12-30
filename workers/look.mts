// One round of work: take a task, show the result, get the person's answer.
// Every look belongs to an ordinary task. Showing it is the task's technical finish, the answer is
// its author decision, so dependencies, history and `task list` keep working as before.
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { createExecutionContext } from '../execution-context.mjs'
import { independentReviewPolicy, isManualCriterion } from '../manual-review-policy.mjs'
import { taskStoreOptions } from '../profile-composition.mjs'
import { assignmentExpiryMs } from '../roles.mjs'
import { openStore } from '../store.mjs'
import { authorizeTaskOperation } from '../task-operations.mjs'
import { bytes, check, digest, guard, label, taskKey, Told, type Actor, type DB, type Profile, type Store, type Task } from './core.mjs'
import { coordinate, type Work } from './coordination.mjs'
import { meta, person, put, signer, verified, type Choice } from './look-key.mjs'
import { keep, read, where, type Made, type Media } from './look-media.mjs'
import { inspect, type Edit } from './look-honest.mjs'
import { hand } from './look-rules.mjs'

// A place on the picture in shares of its width and height. For a video also the second of the frame.
export type Mark = { x: number; y: number; w: number; h: number; t?: number; words: string }
export type Answer = { choice: Choice; words?: string; at: number; by: string; how: 'page' | 'terminal'; signed: boolean; signature?: string
  marks?: Mark[]; marked?: Media }
export type Card = {
  look: string; task: string; title: string; place?: string; build?: string; note?: string
  before?: Media; after?: Media; by: Actor; at: number; attempt: number; answer?: Answer; replaced?: string
  unseen?: string; doubts?: string[]; compare?: boolean; again?: boolean
}
export type Message = { task: string; words: string; at: number; readBy?: string }
type Full = Task & { assignment?: (Task['assignment'] & { renewalNumber: number; claimedAt?: string; renewedAt?: string }) | null }
type LookStore = Store & {
  nextTask(filters: object): Full | null
  finishTask(id: string, input: object, ctx: object): unknown
  recordAuthorAcceptance(id: string, input: object, ctx: object): unknown
  editTask(id: string, input: object, ctx: object): unknown
  resolveQuestion(id: string, question: string, input: object, ctx: object): unknown
}
const words = z.string().trim().min(1).max(500).regex(/^[^\p{Cc}]+$/u)
const share = z.number().min(0).max(1)
const marking = z.array(z.strictObject({ x: share, y: share, w: share, h: share, t: z.number().min(0).max(86400).optional(),
  words: z.string().trim().min(1).max(200).regex(/^[^\p{Cc}]+$/u) }).refine(m => m.x + m.w <= 1.001 && m.y + m.h <= 1.001)).min(1).max(8)
// Everything the person said about one submission, as one text.
export const spoken = (a: { words?: string; marks?: Mark[] }) =>
  [a.words, ...(a.marks ?? []).map((m, i) => (i + 1) + ') ' + m.words)].filter(Boolean).join(' ')
const lookId = z.string().regex(/^look-[a-f0-9]{16}$/)
const cardKey = 'shift.look.card.', latestKey = 'shift.look.latest.', sayKey = 'shift.look.say.', topKey = 'shift.look.top'
const open = ['open', 'in_progress', 'waiting', 'blocked']

export const card = (db: DB, id: string) => meta<Card>(db, cardKey + id)
export const latest = (db: DB, task: string) => {
  const id = meta<string>(db, latestKey + task)
  return id ? card(db, id) : undefined
}
export function range<T>(db: DB, prefix: string) {
  return db.prepare('SELECT key,value FROM meta WHERE key>=? AND key<?').all(prefix, prefix.slice(0, -1) + '/')
    .map(r => [String(r.key), JSON.parse(String(r.value)) as T] as const)
}
export const cards = (db: DB) => range<Card>(db, cardKey).map(r => r[1])
// A task can also be decided or reopened by other commands. Then its pictures no longer wait.
export const stillWaits = (db: DB, c: Card) => !c.answer && !c.replaced &&
  db.prepare('SELECT state FROM task_meta WHERE task_id=?').get(c.task)?.state === 'awaiting_author'
export const top = (db: DB) => meta<string>(db, topKey)

function store<T>(p: Profile, ctx: object, run: (s: LookStore) => T,
  { human = false, look = '', commit }: { human?: boolean; look?: string; commit?: Work<void> } = {}) {
  const s = openStore({
    ...taskStoreOptions(p), initialize: false, operationContext: ctx,
    rolePolicies: Object.fromEntries((p.roles ?? []).map(r => [r.id, r])),
    // The person's own actions are admitted here, never through an agent tool.
    authorize: (a: { action: string }) => human
      ? ['create', 'author_acceptance', 'comment', 'edit', 'question_resolve'].includes(a.action)
      : ['create', 'claim', 'takeover', 'renew', 'comment', 'finish'].includes(a.action) && authorizeTaskOperation(p, a),
    verifyEvidence: (a: { verification: { ref?: string } }) => !!look && a.verification.ref === look,
    ...(commit && { sessionCommit: (_: unknown, ...args: Parameters<Work<void>>) => commit(...args) }),
  }) as LookStore
  try { return run(s) } finally { s.close() }
}
const fence = (t: Full, actor: Actor, requestId: string) => ({
  actor, requestId, expectedRevision: t.revision, assignmentId: t.assignment?.id ?? null, assignmentGeneration: t.assignmentGeneration })
const same = (a?: string, b?: string) => !!a && a.toLowerCase() === b?.toLowerCase()
const looked = (t: Task) => {
  const criterion = (t.acceptance as { criterion?: unknown })?.criterion
  return isManualCriterion(criterion) && !independentReviewPolicy(criterion)
}

// Make the caller the live holder, whatever happened to an earlier assignment.
function hold(s: LookStore, t: Full, actor: Actor): Full {
  const now = Date.now(), until = t.assignment ? assignmentExpiryMs(t.assignment) : 0
  if (t.assignment && same(t.assignment.holder.sessionUuid, actor.sessionUuid) && until > now) return t
  check(!t.assignment || until <= now, 'TASK_HELD_BY_ANOTHER')
  const ctx = fence(t, actor, 'look-hold-' + randomUUID())
  if (!t.assignment) s.claimTask(t.id, {}, ctx)
  else s.takeoverTask(t.id, { reason: 'The earlier assignment ran out', nextAction: t.nextAction || t.title }, ctx)
  return s.getTask(t.id) as Full
}

const submission = z.strictObject({
  task: taskKey.optional(), new: z.literal(true).optional(), title: label.optional(), place: label.optional(), build: label.optional(),
  note: words.optional(), unseen: words.optional(), before: z.string().min(1).max(1024).optional(), after: z.string().min(1).max(1024).optional(),
})
// Pictures that arrived over a link are already here, with their age and the edits made over there.
export type Arrived = { before?: Media & { made: Made }; after?: Media & { made: Made }; edits: Edit[]; room: number }
export function submit(p: Profile, actor: Actor, raw: unknown, ctx: object = createExecutionContext(), cwd?: string, sent?: Arrived) {
  const a = submission.parse(raw)
  check(a.task || a.title, 'TITLE_NEEDED')
  check(!(a.task && a.new), 'TASK_OR_NEW')
  check(a.after || a.unseen, 'PICTURE_NEEDED')
  const kept = sent ? [sent.before, sent.after] : [a.before, a.after].map(name => name === undefined ? undefined : keep(p, name, ctx, cwd))
  const [before, after] = kept.map(m => m && { digest: m.digest, mime: m.mime, bytes: m.bytes })
  // The same task and pictures are the same submission, so a lost reply can simply be repeated.
  const parts = [p.projectId, actor.sessionUuid.toLowerCase(), a.task ?? a.title, before?.digest, after?.digest, ...(a.unseen ? [a.unseen] : [])]
  let id = 'look-' + digest(parts).slice(0, 16)
  const task = a.task ?? 'show-' + digest(parts).slice(0, 12)
  // Sent back with a question: the same pictures with another note are the answer, not a repeated call.
  const asked = coordinate(p, false, ctx, db => card(db, id))
  if (asked?.answer?.choice === 'return' && a.note && a.note !== asked.note) id = 'look-' + digest([...parts, asked.look, a.note]).slice(0, 16)
  const prior = coordinate(p, false, ctx, db => {
    if (!a.task && !a.new) {
      const held = db.prepare("SELECT metadata_json AS j FROM task_meta WHERE state='in_progress'").all()
        .map(r => JSON.parse(String(r.j)) as Full).filter(t => same(t.assignment?.holder.sessionUuid, actor.sessionUuid))
      check(!held.length, 'WHICH_TASK')
    }
    const current = latest(db, task)
    return { mine: card(db, id), current, waits: !!current && stillWaits(db, current) }
  })
  const reply = (c: Card, replayed = false) => ({ look: c.look, task: c.task, state: 'waits for the person', attempt: c.attempt,
    ...(replayed && { replayed }), ...(c.doubts?.length && { personAlsoReads: c.doubts }), next: 'Take other work with next. The answer comes back to this task.' })
  if (prior.mine && !prior.mine.replaced && (prior.mine.answer || prior.waits)) return prior.mine.answer
    ? { look: id, task, state: prior.mine.answer.choice === 'accept' ? 'accepted' : 'sent back', words: clip(spoken(prior.mine.answer), 900) || undefined,
      next: prior.mine.answer.choice === 'accept' ? 'Take other work with next.' : 'Change the work, then submit new pictures.' }
    : reply(prior.mine, true)
  check(!prior.mine, 'SEND_NEW_PICTURE')
  const place = a.place ?? prior.current?.place
  const seen = inspect(p, actor, ctx, { task, last: prior.current, before, after, made: kept[1]?.made, unseen: a.unseen, build: a.build, note: a.note, ...(sent && { edits: sent.edits }) })
  // The person's standing rules come before the picture does. Each session is stopped by a rule only once.
  const { rules, more } = hand(p, actor, ctx, place, sent?.room ?? 1300, true)
  if (rules.length || more) throw new Told('RULES_FIRST', 'The person has standing rules for this. Check your work against them, then submit again: ' +
    rules.map((r, i) => (i + 1) + ') ' + r).join(' ') + (more ? ' There are ' + more + ' more, call rules.' : ''))
  const base = { look: id, task, place, build: a.build, note: a.note, unseen: a.unseen, ...seen, before, after, by: { sessionUuid: actor.sessionUuid, name: actor.name } }
  guard({ ...base, title: a.title, doubts: undefined })
  let saved: Card | undefined
  const write = (title: string): Work<void> => (db, now) => {
    const last = latest(db, task)
    if (last && !last.answer) put(db, cardKey + last.look, { ...last, replaced: id })
    saved = { ...base, title, at: now, attempt: (last?.attempt ?? 0) + (last && !last.answer ? 0 : 1) }
    put(db, cardKey + id, saved)
    put(db, latestKey + task, id)
  }
  // The person has not answered yet: newer pictures take the place of the older ones.
  if (prior.current && prior.waits) {
    check(same(prior.current.by.sessionUuid, actor.sessionUuid), 'TASK_HELD_BY_ANOTHER')
    coordinate(p, true, ctx, (db, ...rest) => {
      const now = latest(db, task)
      check(now && !now.answer && now.look === prior.current!.look, 'ANSWERED_MEANWHILE')
      write(a.title ?? now.title)(db, ...rest)
    })
    return reply(saved!)
  }
  const ref = 'look:' + id
  if (!a.task) store(p, ctx, s => s.createTask({ id: task, title: a.title, source: 'look', nextAction: a.title,
    acceptance: { criterion: { type: 'manual', description: 'The person accepts what they see.' }, requiresAuthorAcceptance: true } },
  { actor, requestId: 'create-' + task }))
  const held = store(p, ctx, s => {
    const t = s.getTask(task) as Full
    check(t, 'TASK_NOT_FOUND')
    check(open.includes(t.state), t.state === 'awaiting_author' ? 'WAITS_FOR_ANOTHER_DECISION' : 'TASK_FINISHED')
    check(looked(t), 'TASK_CHECKED_OTHERWISE')
    return hold(s, t, actor)
  })
  store(p, ctx, s => s.finishTask(task, { verification: { type: 'look', ref }, awaitAuthor: true },
    fence(held, actor, 'show-' + id)), { look: ref, commit: write(a.title ?? held.title) })
  return reply(saved ?? coordinate(p, false, ctx, db => card(db, id)!))
}

// The person's answer. `how` says where it was pressed, `signed` whether a key confirmed it.
export function answer(p: Profile, raw: { look: string; choice: Choice; words?: string; signature?: string; marks?: Mark[]; marked?: Media },
  how: Answer['how'], ctx: object = createExecutionContext()) {
  const id = lookId.parse(raw.look), choice = z.enum(['accept', 'return']).parse(raw.choice)
  const marks = raw.marks?.length ? marking.parse(raw.marks) : undefined
  const text = choice === 'return' && (raw.words || !marks) ? words.parse(raw.words ?? '') : undefined
  check(choice === 'return' || !(raw.words || marks), 'WORDS_WITH_ACCEPT')
  const all = spoken({ words: text, marks })
  guard({ text, marks })
  const { c, by, signed } = coordinate(p, true, ctx, db => {
    const c = card(db, id), key = signer(db, p)
    check(c, 'LOOK_NOT_FOUND')
    check(!c.replaced, 'NEWER_PICTURE')
    if (key) verified(p, key, id, choice, text, raw.signature, marks)
    return { c, by: person(db, p), signed: !!key }
  })
  const reply = { look: id, task: c.task, state: choice === 'accept' ? 'accepted' : 'sent back', title: c.title, to: c.by.name }
  if (c.answer) {
    check(c.answer.choice === choice && c.answer.words === text && digest(c.answer.marks ?? []) === digest(marks ?? []), 'ALREADY_ANSWERED')
    return { ...reply, replayed: true }
  }
  if (c.after) read(p, c.after)
  if (c.before) read(p, c.before)
  store(p, ctx, s => {
    const t = s.getTask(c.task) as Full
    check(t?.state === 'awaiting_author', 'TASK_MOVED_ON')
    s.recordAuthorAcceptance(c.task, { decision: choice === 'accept' ? 'accepted' : 'rejected',
      evidence: 'look:' + id + (all ? ' ' + all : ''), ...(all && { nextAction: all }) }, fence(t, by, 'answer-' + id))
  }, { human: true, commit: (db, now) => {
    const current = card(db, id)!
    check(!current.replaced, 'NEWER_PICTURE')
    check(!current.answer, 'ALREADY_ANSWERED')
    put(db, cardKey + id, { ...current, answer: { choice, words: text, ...(marks && { marks, marked: raw.marked }), at: now, by: by.sessionUuid, how, signed,
      ...(signed && { signature: raw.signature }) } })
  } })
  return reply
}

// Compact for an agent: [left, top, width, height] in shares, then the words.
const placed = (m: Mark) => ({ at: [m.x, m.y, m.w, m.h], ...(m.t !== undefined && { second: m.t }), words: m.words })
export const clip = (text: string, room: number) => {
  if (Buffer.byteLength(text) <= room) return text
  const c = Array.from(text)
  while (Buffer.byteLength(c.join('')) > room) c.length = Math.floor(c.length * 0.9)
  return c.join('') + '…'
}
const brief = (c: Card) => ({ look: c.look, task: c.task, title: c.title, attempt: c.attempt,
  state: c.replaced ? 'replaced' : !c.answer ? 'waits for the person' : c.answer.choice === 'accept' ? 'accepted' : 'sent back',
  ...(c.answer && { words: c.answer.words, ...(c.answer.marks && { marks: c.answer.marks.map(placed) }), answered: c.answer.how + (c.answer.signed ? ', signed' : ', without a signature') }) })
export function list(p: Profile, raw: unknown, ctx: object) {
  const a = z.strictObject({ all: z.boolean().default(false) }).parse(raw)
  return coordinate(p, false, ctx, db => {
    const items = cards(db).filter(c => !c.replaced && (a.all || stillWaits(db, c))).sort((x, y) => y.at - x.at)
    return { count: items.length, items: items.map(brief) }
  })
}
const copy = (p: Profile, m: Media, far: boolean) => far ? m.file : where(p, m)
export function show(p: Profile, raw: unknown, ctx: object, far = false) {
  const a = z.strictObject({ look: lookId }).parse(raw)
  return coordinate(p, false, ctx, db => {
    const c = card(db, a.look)
    check(c, 'LOOK_NOT_FOUND')
    return { ...brief(c), place: c.place, build: c.build, note: c.note, unseen: c.unseen, personAlsoReads: c.doubts, from: c.by.name,
      before: c.before, after: c.after, marked: c.answer?.marked && copy(p, c.answer.marked, far) }
  })
}

// Words from the person that this session has not seen yet, for work it does or did last.
// Only as many as fit into the reply. The others stay unread for the next one.
export function unread(db: DB, actor: Actor, mark: boolean, room = 8000) {
  const found: { task: string; words: string }[] = []
  for (const [key, m] of range<Message>(db, sayKey)) {
    if (m.readBy) continue
    const row = db.prepare('SELECT metadata_json AS j FROM task_meta WHERE task_id=?').get(m.task)
    const holder = row && (JSON.parse(String(row.j)) as Full).assignment?.holder.sessionUuid
    if (!same(holder, actor.sessionUuid) && !(!holder && same(latest(db, m.task)?.by.sessionUuid, actor.sessionUuid))) continue
    const item = { task: m.task, words: m.words }
    if (bytes([...found, item]) > room) {
      // Even one message alone can be too long for a short reply. Its beginning is better than silence.
      if (found.length || room < 500) break
      item.words = clip(m.words, room - 200)
    }
    if (mark) put(db, key, { ...m, readBy: actor.sessionUuid })
    found.push(item)
  }
  return found
}
export function messages(p: Profile, actor: Actor, ctx: object, room?: number) {
  if (!coordinate(p, false, ctx, db => unread(db, actor, false, room).length)) return []
  return coordinate(p, true, ctx, db => unread(db, actor, true, room))
}

export type Mine = { task: string; title: string; why: 'continue' | 'sent back' | 'first in line' | 'next'; words?: string; back?: Card }
// What this session should do, without taking anything.
export function advice(db: DB, actor: Actor): Mine | undefined {
  const rows = (state: string) => db.prepare('SELECT metadata_json AS j FROM task_meta WHERE state=? ORDER BY priority,created_ms')
    .all(state).map(r => JSON.parse(String(r.j)) as Full)
  const back = (t: Full) => { const c = latest(db, t.id); return c?.answer?.choice === 'return' ? c : undefined }
  const said = (c?: Card) => c && { words: spoken(c.answer!), back: c }
  const held = rows('in_progress').find(t => same(t.assignment?.holder.sessionUuid, actor.sessionUuid) && assignmentExpiryMs(t.assignment) > Date.now())
  if (held) return { task: held.id, title: held.title, why: 'continue', ...said(back(held)) }
  const free = rows('open').filter(t => !t.assignment && !t.blocker)
  const returned = free.filter(back)
  const one = returned.find(t => same(back(t)!.by.sessionUuid, actor.sessionUuid)) ?? returned[0]
  if (one) return { task: one.id, title: one.title, why: 'sent back', ...said(back(one)) }
  const first = free.find(t => t.id === top(db))
  if (first) return { task: first.id, title: first.title, why: 'first in line' }
}
export function next(p: Profile, actor: Actor, raw: unknown, ctx: object, far?: number) {
  const all = far ?? 1750, part = far ? 300 : 700
  z.strictObject({}).parse(raw)
  const pick = coordinate(p, false, ctx, db => advice(db, actor))
  const chosen = store(p, ctx, s => {
    let t = pick && s.getTask(pick.task) as Full
    if (!t) t = s.nextTask({ actor, includeExpired: true }) as Full | null ?? undefined
    return t && hold(s, t, actor)
  })
  const reply = (body: object, place?: string) => {
    const said = messages(p, actor, ctx, all - bytes(body)), full = said.length ? { ...body, person: said } : body
    const { rules, more } = hand(p, actor, ctx, place, Math.max(0, Math.min(800, all - bytes(full))))
    return { ...full, ...(rules.length && { rules }), ...(more && { moreRules: more + '. Call rules.' }) }
  }
  if (!chosen) return reply({ nothing: true, next: 'No open task. Ask the person what to do, or show finished work with submit.' })
  const criterion = (chosen.acceptance as { criterion?: string | { description?: string } }).criterion
  const short = (text?: string) => text && (bytes(text) <= part ? text : Array.from(text).slice(0, far ? 80 : 200).join('') + '… (task show has all of it)')
  const plan = [pick?.words, chosen.title, ''].includes(chosen.nextAction) ? undefined : short(chosen.nextAction)
  const back = pick?.back, sent = back?.answer, marks: object[] = []
  for (const m of sent?.marks ?? []) if (bytes([...marks, placed(m)]) <= (far ? 420 : 750)) marks.push(placed(m))
  const cut = (sent?.marks?.length ?? 0) - marks.length
  const place = back?.place ?? coordinate(p, false, ctx, db => latest(db, chosen.id)?.place)
  return reply({ task: chosen.id, title: marks.length || far ? clip(chosen.title, 200) : short(chosen.title), why: pick?.why ?? 'next', personSaid: sent ? sent.words && (marks.length || far ? clip(sent.words, far && marks.length ? 200 : 400) : sent.words) : undefined, ...(far && back && { look: back.look }),
    ...(marks.length && { marks, marksAt: 'left, top, width, height as shares of the picture after' }),
    ...(cut && { moreMarks: cut + '. See show ' + back!.look }), ...(sent?.marked && { picture: copy(p, sent.marked, !!far) }), plan,
    accept: pick?.words ? undefined : short(typeof criterion === 'string' ? criterion : criterion?.description), until: chosen.assignment!.expiresAt,
    next: looked(chosen) ? 'Do the work, then submit {task, before, after}.' : far ? 'This task is checked by a file or a review on the other computer. Do the work and report it with note.' : 'Finish it with task verify and task finish.' }, place)
}

const noting = z.strictObject({ task: taskKey, text: words, ask: z.boolean().default(false) })
export function note(p: Profile, actor: Actor, raw: unknown, ctx: object, request: string = randomUUID(), room = 1700) {
  const a = noting.parse(raw)
  guard(a)
  store(p, ctx, s => {
    const t = s.getTask(a.task) as Full
    check(t, 'TASK_NOT_FOUND')
    check(same(t.assignment?.holder.sessionUuid, actor.sessionUuid), 'TAKE_THE_TASK_FIRST')
    if (a.ask) return s.commentTask(t.id, { kind: 'question', text: a.text }, fence(t, actor, 'ask-' + request))
    return s.renewTask(t.id, { progress: a.text, evidence: 'note' },
      { ...fence(t, actor, 'note-' + request), expectedRenewalNumber: t.assignment!.renewalNumber })
  })
  const said = messages(p, actor, ctx, room)
  return { task: a.task, saved: a.ask ? 'question' : 'progress', ...(said.length && { person: said }) }
}
// Quiet renewal while a client is visibly working, so a long job does not lose its task.
export function stayAlive(p: Profile, actor: Actor, ctx: object) {
  const due = coordinate(p, false, ctx, (db, now) => db.prepare("SELECT metadata_json AS j FROM task_meta WHERE state='in_progress'").all()
    .map(r => JSON.parse(String(r.j)) as Full).filter(t => same(t.assignment?.holder.sessionUuid, actor.sessionUuid)).filter(t => {
      const until = assignmentExpiryMs(t.assignment), from = Date.parse(t.assignment!.renewedAt ?? t.assignment!.claimedAt ?? '')
      return until > now && (until - now) * 2 < until - from
    }).map(t => t.id))
  for (const id of due) store(p, ctx, s => {
    const t = s.getTask(id) as Full
    s.renewTask(id, { progress: 'Still working', evidence: 'client activity' },
      { ...fence(t, actor, 'alive-' + randomUUID()), expectedRenewalNumber: t.assignment!.renewalNumber })
  })
}

// What the person can start from the page or their own terminal.
export function addTask(p: Profile, text: string, ctx: object = createExecutionContext()) {
  const title = words.parse(text)
  guard(title)
  const by = coordinate(p, true, ctx, db => person(db, p)), id = 'ask-' + randomUUID().slice(0, 8)
  store(p, ctx, s => s.createTask({ id, title, source: 'person', nextAction: title,
    acceptance: { criterion: { type: 'manual', description: 'The person accepts what they see.' }, requiresAuthorAcceptance: true } },
  { actor: by, requestId: 'create-' + id }), { human: true })
  return { task: id, title }
}
export function raise(p: Profile, task: string, ctx: object = createExecutionContext()) {
  const { by, old } = coordinate(p, true, ctx, db => ({ by: person(db, p), old: top(db) }))
  store(p, ctx, s => {
    const move = (id: string, priority: number) => {
      const t = s.getTask(id) as Full & { priority: number }
      if (t && open.includes(t.state) && t.priority !== priority) s.editTask(id, { priority }, fence(t, by, 'top-' + randomUUID()))
      return t
    }
    check(open.includes(move(task, 0)?.state ?? ''), 'TASK_FINISHED')
    if (old && old !== task) move(old, 1)
  }, { human: true })
  coordinate(p, true, ctx, db => put(db, topKey, task))
  return { task }
}
export function say(p: Profile, task: string, raw: string, ctx: object = createExecutionContext()) {
  const text = words.parse(raw)
  guard(text)
  const by = coordinate(p, true, ctx, db => person(db, p))
  store(p, ctx, s => {
    let t = s.getTask(task) as Full
    check(t && open.includes(t.state), 'TASK_FINISHED')
    const asked = t.comments.filter(c => c.kind === 'question' && !(c as { resolved?: boolean }).resolved) as { id?: string }[]
    // One open question: these words are its answer.
    if (asked.length === 1 && asked[0]!.id) s.resolveQuestion(task, asked[0]!.id, { resolution: text }, fence(t, by, 'reply-' + randomUUID()))
    else s.commentTask(task, { kind: 'note', text: 'Person: ' + text }, fence(t, by, 'say-' + randomUUID()))
  }, { human: true })
  coordinate(p, true, ctx, (db, now) => put(db, sayKey + String(now).padStart(15, '0') + '.' + randomUUID().slice(0, 8), { task, words: text, at: now }))
  return { task }
}
