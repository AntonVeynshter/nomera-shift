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
import type { Translate } from './look-language.mjs'
import { coordinate, type Work } from './coordination.mjs'
import { meta, person, put, signer, verified, type Choice } from './look-key.mjs'
import { keep, read, where, type Made, type Media } from './look-media.mjs'
import { inspect, type Edit } from './look-honest.mjs'
import { captureFor, prepareCapture, type Capture } from './look-capture-store.mjs'
import { alternatives, audio, options, type ArrivedVariant, type Variant } from './look-variants.mjs'
import { context, link, origin, snapshot } from './look-origin.mjs'
import { deliver, delivery } from './look-late.mjs'
import { hand } from './look-rules.mjs'
import { endState } from './look-notices.mjs'
import { carry, guidance, points, reviewSchema, validateReview, type Review } from './look-points.mjs'

// A place on the picture in shares of its width and height. For a video also the second of the frame.
export type Mark = { x: number; y: number; w: number; h: number; t?: number; words: string; point?: string }
export type Answer = { choice: Choice; words?: string; at: number; by: string; how: 'page' | 'terminal'; signed: boolean; signature?: string
  marks?: Mark[]; marked?: Media; review?: Review; followUp?: string }
export type Card = {
  late?: { task: string; at: number }
  look: string; task: string; title: string; place?: string; build?: string; note?: string
  before?: Media; after?: Media; variants?: Variant[]; by: Actor; at: number; attempt: number; answer?: Answer; replaced?: string
  reopened?: { at: number; by: string; words: string; signed: boolean; signature?: string }
  points?: string[]; kept?: string[]; unseen?: string; doubts?: string[]; compare?: boolean; again?: boolean
}
// The most recent instruction is what the agent needs. History still reads the original answer.
export const currentAnswer = (c?: Card): Answer | undefined => c?.reopened
  ? { ...c.reopened, choice: 'return', how: 'page' } : c?.answer
export type Message = { task: string; words: string; at: number; readBy?: string; to?: string; look?: string }
export type Full = Task & { assignment?: (Task['assignment'] & { renewalNumber: number; claimedAt?: string; renewedAt?: string }) | null }
type LookStore = Store & {
  nextTask(filters: object): Full | null
  finishTask(id: string, input: object, ctx: object): unknown
  cancelTask(id: string, input: object, ctx: object): unknown
  reopenTask(id: string, input: object, ctx: object): unknown
  recordAuthorAcceptance(id: string, input: object, ctx: object): unknown
  editTask(id: string, input: object, ctx: object): unknown
  resolveQuestion(id: string, question: string, input: object, ctx: object): unknown
}
const words = z.string().trim().min(1).max(500).regex(/^[^\p{Cc}]+$/u)
const share = z.number().min(0).max(1)
export const marking = z.array(z.strictObject({ x: share, y: share, w: share, h: share, t: z.number().min(0).max(86400).optional(),
  words: z.string().trim().min(1).max(200).regex(/^[^\p{Cc}]+$/u), point: label.optional() }).refine(m => m.x + m.w <= 1.001 && m.y + m.h <= 1.001)).min(1).max(8)
// Everything the person said about one submission, as one text.
export const spoken = (a: { words?: string; marks?: Mark[]; review?: Review }, tr?: Translate) =>
  [guidance(a.review, tr), a.words, ...(a.marks ?? []).map((m, i) => (i + 1) + ') ' + (m.point ? m.point + ': ' : '') + (m.t !== undefined ? (tr ? tr('sec', m.t) : m.t + ' s') + ': ' : '') + m.words)].filter(Boolean).join(' ')
const lookId = z.string().regex(/^look-[a-f0-9]{16}$/)
// Older clients can send an after picture without knowing about an attached request.
// Restore that reference on reads and keep the original submission unchanged.
function withOriginal(db: DB, c: Card) {
  if (!c.before) {
    const ref = captureFor(db, c.task)
    if (ref) return { ...c, before: ref.picture, compare: undefined }
  }
  return c
}
const cardKey = 'shift.look.card.', latestKey = 'shift.look.latest.', sayKey = 'shift.look.say.', topKey = 'shift.look.top'
const open = ['open', 'in_progress', 'waiting', 'blocked']

// A 0.3.0 client can submit a new picture without copying the extra fields.
// Restore inherited labels in memory only. Leave its original record readable.
export function card(db: DB, id: string): Card | undefined {
  const c = meta<Card>(db, cardKey + id)
  if (!c || c.points || c.kept) return c && withOriginal(db, c)
  // Replacing an unanswered first attempt keeps its number. Older clients
  // omitted the review fields even though the previous card had them.
  if (c.attempt === 1 && !db.prepare("SELECT 1 FROM meta WHERE key>=? AND key<? AND instr(value,?) AND json_extract(value,'$.replaced')=? LIMIT 1")
    .get(cardKey, cardKey.slice(0, -1) + '/', id, id)) return withOriginal(db, c)
  return cards(db).find(item => item.look === id) ?? withOriginal(db, c)
}
export const latest = (db: DB, task: string) => {
  const id = meta<string>(db, latestKey + task)
  return id ? card(db, id) : undefined
}
export function range<T>(db: DB, prefix: string) {
  return db.prepare('SELECT key,value FROM meta WHERE key>=? AND key<?').all(prefix, prefix.slice(0, -1) + '/')
    .map(r => [String(r.key), JSON.parse(String(r.value)) as T] as const)
}
export function cards(db: DB): Card[] {
  const all = range<Card>(db, cardKey).map(r => withOriginal(db, r[1])), prior = new Map<string, Card>()
  // Follow explicit replacement links even when both writes have the same timestamp.
  const byLook = new Map(all.map(c => [c.look, c])), replacements = new Set(all.map(c => c.replaced))
  for (const first of all.filter(c => !replacements.has(c.look)).sort((a, b) => a.attempt - b.attempt || a.at - b.at)) {
    let c: Card | undefined = first
    while (c && c.task === first.task && byLook.delete(c.look)) {
      const last = prior.get(c.task)
      if (!c.points && !c.kept && last && (last.points || last.kept || last.answer?.review)) Object.assign(c, carry(last))
      prior.set(c.task, c)
      c = c.replaced ? byLook.get(c.replaced) : undefined
    }
  }
  return all
}
// A task can also be decided or reopened by other commands. Then its pictures no longer wait.
export const stillWaits = (db: DB, c: Card) => !c.answer && !c.replaced &&
  db.prepare('SELECT state FROM task_meta WHERE task_id=?').get(c.task)?.state === 'awaiting_author'
export const top = (db: DB) => meta<string>(db, topKey)

export function store<T>(p: Profile, ctx: object, run: (s: LookStore) => T,
  { human = false, look = '', commit, restoreWaiting = false }: { human?: boolean; restoreWaiting?: boolean; look?: string; commit?: Work<void> } = {}) {
  const s = openStore({
    ...taskStoreOptions(p), initialize: false, operationContext: ctx, personDecision: human, restoreWaiting,
    rolePolicies: Object.fromEntries((p.roles ?? []).map(r => [r.id, r])),
    // The person's own actions are admitted here, never through an agent tool.
    authorize: (a: { action: string }) => human
      ? ['create', 'cancel', 'author_acceptance', 'reopen', 'comment', 'edit', 'question_resolve'].includes(a.action)
      : ['create', 'claim', 'takeover', 'renew', 'comment', 'finish'].includes(a.action) && authorizeTaskOperation(p, a),
    verifyEvidence: (a: { verification: { ref?: string } }) => !!look && a.verification.ref === look,
    ...(commit && { sessionCommit: (_: unknown, ...args: Parameters<Work<void>>) => commit(...args) }),
  }) as LookStore
  try { return run(s) } finally { s.close() }
}
export const fence = (t: Pick<Task, 'revision' | 'assignmentGeneration'> & { assignment?: Task['assignment'] | null }, actor: Actor, requestId: string) => ({
  actor, requestId, expectedRevision: t.revision, assignmentId: t.assignment?.id ?? null, assignmentGeneration: t.assignmentGeneration })
const same = (a?: string, b?: string) => !!a && a.toLowerCase() === b?.toLowerCase()
const looked = (t: Task) => {
  const criterion = (t.acceptance as { criterion?: unknown })?.criterion
  return isManualCriterion(criterion) && !independentReviewPolicy(criterion)
}

// Make the caller the live holder, whatever happened to an earlier assignment.
export function hold(s: LookStore, t: Full, actor: Actor): Full {
  const now = Date.now(), until = t.assignment ? assignmentExpiryMs(t.assignment) : 0
  if (t.assignment && same(t.assignment.holder.sessionUuid, actor.sessionUuid) && until > now) return t
  check(!t.assignment || until <= now, 'TASK_HELD_BY_ANOTHER')
  const ctx = fence(t, actor, 'look-hold-' + randomUUID())
  if (!t.assignment) s.claimTask(t.id, {}, ctx)
  else s.takeoverTask(t.id, { reason: 'The earlier assignment ran out', nextAction: t.nextAction || t.title }, ctx)
  return s.getTask(t.id) as Full
}

const submission = z.strictObject({
  variants: options.optional(), points: points.optional(), task: taskKey.optional(), new: z.literal(true).optional(), title: label.optional(), place: label.optional(), build: label.optional(),
  note: words.optional(), unseen: words.optional(), before: z.string().min(1).max(1024).optional(), after: z.string().min(1).max(1024).optional(),
})
export function parseSubmission(raw: unknown) {
  const a = submission.parse(raw)
  check(a.task || a.title, 'TITLE_NEEDED')
  check(!(a.task && a.new), 'TASK_OR_NEW')
  check(a.after || a.unseen || a.variants, 'PICTURE_NEEDED')
  check(!a.variants || !(a.before || a.after || a.unseen || a.points), 'CHECK_VARIANTS')
  return a
}
// A generated task can survive a stop after create or claim. Older versions left
// only the native journal. Never infer ownership from a title or a show- prefix.
function unfinished(db: DB, task: string, title: string, actor: Actor) {
  const row = db.prepare('SELECT json FROM tasks WHERE id=?').get(task)
  if (!row) return
  const t = JSON.parse(String(row.json)) as Full
  check(!t.assignment || same(t.assignment.holder.sessionUuid, actor.sessionUuid), 'TASK_HELD_BY_ANOTHER')
  const [first, ...later] = db.prepare('SELECT operation,request_id,actor_id FROM events WHERE task_id=? ORDER BY seq').all(task)
  check(t.source === 'look' && t.title === title && t.nextAction === title &&
    first?.operation === 'create' && first.request_id === 'create-' + task && same(String(first.actor_id), actor.sessionUuid) &&
    (later.length ? t.state === 'in_progress' && t.assignment : t.state === 'open' && !t.assignment) &&
    later.every(e => (e.operation === 'claim' || e.operation === 'takeover') && String(e.request_id).startsWith('look-hold-') &&
      same(String(e.actor_id), actor.sessionUuid)), 'WHICH_TASK')
  return t.revision
}

// Pictures that arrived over a link are already here, with their age and the edits made over there.
export type Arrived = {
  variants?: ArrivedVariant[]; before?: Media & { made: Made }; after?: Media & { made: Made }
  edits: Edit[]; room: number; onCreate?: (db: DB) => void
}
export function submit(p: Profile, actor: Actor, raw: unknown, ctx: object = createExecutionContext(), cwd?: string, sent?: Arrived, external = false) {
  const a = parseSubmission(raw)
  if (sent) check(!!a.variants === !!sent.variants, 'CHECK_VARIANTS')
  const choices = alternatives(p, ctx, a.variants, sent?.variants, cwd, external)
  const variants = choices?.map(({ name, media }) => ({ name, media }))
  const kept = sent ? [sent.before, sent.after] : [a.before, a.after].map(name => name === undefined ? undefined : keep(p, name, ctx, cwd, external))
  const [provided, after] = kept.map(m => m && { digest: m.digest, mime: m.mime, bytes: m.bytes })
  const reference = a.task ? coordinate(p, false, ctx, db => captureFor(db, a.task!)) : undefined
  check(!reference || !provided || reference.picture.digest === provided.digest, 'PERSON_BEFORE')
  check(!reference || after, 'AFTER_NEEDED')
  const before = reference?.picture ?? provided
  check(!before || !after || audio(before) === audio(after), 'MIXED_MEDIA')
  // The same task and pictures are the same submission, so a lost reply can simply be repeated.
  const parts = [p.projectId, actor.sessionUuid.toLowerCase(), a.task ?? a.title, before?.digest, after?.digest, ...(a.unseen ? [a.unseen] : []),
    ...(variants ? [variants.map(v => [v.name, v.media.digest])] : [])]
  let id = 'look-' + digest(a.points ? [...parts, a.points] : parts).slice(0, 16)
  const task = a.task ?? 'show-' + digest(parts).slice(0, 12)
  // Sent back with a question: the same pictures with another note are the answer, not a repeated call.
  const asked = coordinate(p, false, ctx, db => {
    const old = card(db, id)
    if (!old || old.task === task || old.late?.task === task) return old
    // The original identifier format used one slot for both a title and an
    // explicit task ID. Preserve past receipts but separate this pair of tasks.
    id = 'look-' + digest(['shift-look-task', task, id]).slice(0, 16)
    return card(db, id)
  })
  check(!asked || asked.task === task || asked.late?.task === task, 'REQUEST_CONFLICT')
  if (asked && asked.task === task && currentAnswer(asked)?.choice === 'return' && a.note && a.note !== asked.note) id = 'look-' + digest([...parts, asked.look, a.note]).slice(0, 16)
  // The task ID deliberately omits review points. Bind the full intent to the
  // create transaction until finish stores the picture in its own transaction.
  const start = 'shift.look.start.' + task
  const fingerprint = digest([parts, a.points, a.place, a.build, a.note])
  const started = (db: DB) => {
    const original = meta<string>(db, start)
    check(a.task || original === undefined || original === fingerprint, 'REQUEST_CONFLICT')
    return original !== undefined
  }
  const prior = coordinate(p, false, ctx, db => {
    const current = latest(db, task)
    const resume = !a.task && !current ? unfinished(db, task, a.title!, actor) : undefined
    if (resume !== undefined) started(db)
    if (!a.task && !a.new) {
      const held = db.prepare("SELECT metadata_json AS j FROM task_meta WHERE state='in_progress'").all()
        .map(r => JSON.parse(String(r.j)) as Full).filter(t => same(t.assignment?.holder.sessionUuid, actor.sessionUuid))
      check(!held.length || (resume !== undefined && held.length === 1 && held[0]!.id === task), 'WHICH_TASK')
    }
    const mine = card(db, id)
    return { mine, state: endState(db, mine?.task ?? task), current, waits: !!current && stillWaits(db, current), resume }
  })
  const reply = (c: Card, replayed = false) => ({ look: c.look, task: c.task, state: 'waits for the person', attempt: c.attempt,
    ...(replayed && { replayed }), ...(c.doubts?.length && { personAlsoReads: c.doubts }), next: 'Take other work with next. The answer comes back to this task.' })
  check(!prior.mine || prior.mine.task === task || prior.mine.late?.task === task, 'REQUEST_CONFLICT')
  if (prior.mine && prior.state) return { look: id, task: prior.mine.task, state: prior.state, replayed: true }
  if (prior.mine?.late?.task === task) {
    const earlier = currentAnswer(prior.mine)
    return earlier || prior.mine.replaced
      ? { look: id, task: prior.mine.task, state: prior.mine.replaced ? 'replaced' : earlier?.choice === 'accept' ? 'accepted' : 'sent back', replayed: true }
      : reply(prior.mine, true)
  }
  const decision = currentAnswer(prior.mine)
  if (prior.mine && !prior.mine.replaced && (decision || prior.waits)) return decision
    ? { look: id, task, state: decision.choice === 'accept' ? 'accepted' : 'sent back', words: clip(spoken(decision), 900) || undefined,
      next: decision.choice === 'accept' ? 'Take other work with next.' : 'Change the work, then submit new pictures.' }
    : reply(prior.mine, true)
  check(!prior.mine, 'SEND_NEW_PICTURE')
  if (prior.state && prior.current && same(prior.current.by.sessionUuid, actor.sessionUuid)
    && prior.current.after && after?.digest === prior.current.after.digest && (!a.note || prior.current.note === a.note)) {
    return { look: prior.current.look, task, state: prior.state, replayed: true }
  }
  const place = a.place ?? prior.current?.place
  const inherited = !prior.current && a.task ? coordinate(p, false, ctx, db => origin(db, task)) : undefined
  const carried = carry(prior.current, a.points)
  if (inherited?.kept.length) carried.kept = inherited.kept
  check(!variants || !carried.points, 'CHECK_VARIANTS')
  const context = { task, last: prior.current, before, photo: !!reference, unseen: a.unseen, build: a.build, note: a.note, ...(sent && { edits: sent.edits }) }
  const findings = choices?.map(v => inspect(p, actor, ctx, { ...context, after: v.media, made: v.made }))
  const seen = findings ? { doubts: [...new Set(findings.flatMap(item => item.doubts ?? []))],
    ...(findings.some(v => v.again) && { again: true as const }) }
    : inspect(p, actor, ctx, { ...context, after, made: kept[1]?.made })
  // The person's standing rules come before the picture does. Each session is stopped by a rule only once.
  const { rules, more } = hand(p, actor, ctx, place, sent?.room ?? 1300, true)
  if (rules.length || more) throw new Told('RULES_FIRST', 'The person has standing rules for this. Check your work against them, then submit again: ' +
    rules.map((r, i) => (i + 1) + ') ' + r).join(' ') + (more ? ' There are ' + more + ' more, call rules.' : ''))
  const base = { ...carried, ...(variants && { variants }), look: id, task, place, build: a.build, note: a.note, unseen: a.unseen, ...seen, before, after, by: { sessionUuid: actor.sessionUuid, name: actor.name } }
  guard({ ...base, title: a.title, doubts: undefined })
  let saved: Card | undefined
  const write = (title: string): Work<void> => (db, now) => {
    const last = latest(db, task)
    check(!meta(db, cardKey + id), 'REQUEST_CONFLICT')
    check(last?.look === prior.current?.look && currentAnswer(last)?.at === currentAnswer(prior.current)?.at, 'ANSWERED_MEANWHILE')
    if (started(db)) db.prepare('DELETE FROM meta WHERE key=?').run(start)
    if (last && !last.answer) put(db, cardKey + last.look, { ...last, replaced: id })
    saved = { ...base, title, at: now, attempt: (last?.attempt ?? 0) + (last && !last.answer ? 0 : 1) }
    put(db, cardKey + id, saved)
    put(db, latestKey + task, id)
  }
  const late = () => {
    const ticket = a.task && coordinate(p, false, ctx, db => delivery(db, task, id, actor))
    return ticket ? reply(deliver(p, actor, ctx, ticket, base, sent?.onCreate)) : undefined
  }
  const arrived = late()
  if (arrived) return arrived
  try {
    // The person has not answered yet: newer pictures take the place of the older ones.
    if (prior.current && prior.waits) {
      check(same(prior.current.by.sessionUuid, actor.sessionUuid), 'TASK_HELD_BY_ANOTHER')
      coordinate(p, true, ctx, (db, ...rest) => {
        const now = latest(db, task)
        check(now && stillWaits(db, now) && now.look === prior.current!.look, 'ANSWERED_MEANWHILE')
        write(a.title ?? now.title)(db, ...rest)
      })
      return reply(saved!)
    }
    const ref = 'look:' + id
    if (!a.task && prior.resume === undefined) store(p, ctx, s => s.createTask({ id: task, title: a.title, source: 'look', nextAction: a.title,
      acceptance: { criterion: { type: 'manual', description: 'The person accepts what they see.' }, requiresAuthorAcceptance: true } },
    { actor, requestId: 'create-' + task }), { commit(db) {
      put(db, start, fingerprint)
      sent?.onCreate?.(db)
    } })
    const held = store(p, ctx, s => {
      const t = s.getTask(task) as Full
      check(t, 'TASK_NOT_FOUND')
      check(prior.resume === undefined || t.revision === prior.resume, 'TASK_MOVED_ON')
      check(open.includes(t.state), t.state === 'awaiting_author' ? 'WAITS_FOR_ANOTHER_DECISION' : 'TASK_FINISHED')
      check(looked(t), 'TASK_CHECKED_OTHERWISE')
      return hold(s, t, actor)
    }, { commit(db) { started(db) } })
    store(p, ctx, s => s.finishTask(task, { verification: { type: 'look', ref }, awaitAuthor: true },
      fence(held, actor, 'show-' + id)), { look: ref, commit: write(a.title ?? held.title) })
    return reply(saved ?? coordinate(p, false, ctx, db => card(db, id)!))
  } catch (error) {
    // Cancellation can commit between reading the card and replacing it, or
    // between claiming the task and recording its technical verification.
    const crossed = late()
    if (crossed) return crossed
    throw error
  }
}

// The person's answer. `how` says where it was pressed, `signed` whether a key confirmed it.
export function answer(p: Profile, raw: { look: string; choice: Choice; words?: string; signature?: string; marks?: Mark[]; marked?: Media; review?: Review },
  how: Answer['how'], ctx: object = createExecutionContext()) {
  const id = lookId.parse(raw.look), choice = z.enum(['accept', 'return']).parse(raw.choice)
  const marks = raw.marks?.length ? marking.parse(raw.marks) : undefined
  const text = raw.words ? words.parse(raw.words) : undefined
  const review = raw.review && reviewSchema.parse(raw.review)
  const all = spoken({ words: text, marks, review })
  guard({ text, marks, review })
  const { c, by, key } = coordinate(p, true, ctx, db => {
    const c = card(db, id), key = signer(db, p)
    check(c, 'LOOK_NOT_FOUND')
    check(!c.replaced, 'NEWER_PICTURE')
    check(!c.reopened, 'TASK_MOVED_ON')
    if (key) verified(p, key, id, choice, text, raw.signature, marks, review)
    validateReview(c, choice, review, text, marks)
    return { c, by: person(db, p), key }
  })
  const signed = !!key
  const followUp = review?.follow ? 'follow-' + digest([id, by.sessionUuid, text]).slice(0, 20) : undefined
  const reply = { ...(followUp && { followUp }), look: id, task: c.task, state: choice === 'accept' ? 'accepted' : 'sent back', title: c.title, to: c.by.name }
  if (c.answer) {
    check(c.answer.choice === choice && c.answer.words === text &&
      digest([c.answer.marks, c.answer.review]) === digest([marks, review]), 'ALREADY_ANSWERED')
    if (c.answer.followUp) createFollowUp(p, c, ctx)
    return { ...reply, replayed: true }
  }
  for (const v of c.variants ?? []) read(p, v.media)
  if (c.after) read(p, c.after)
  if (c.before) read(p, c.before)
  store(p, ctx, s => {
    const t = s.getTask(c.task) as Full
    check(t?.state === 'awaiting_author', 'TASK_MOVED_ON')
    s.recordAuthorAcceptance(c.task, { decision: choice === 'accept' ? 'accepted' : 'rejected',
      evidence: 'look:' + id + (all ? ' ' + all.slice(0, 9500) : ''), ...(all && { nextAction: all.slice(0, 9500) }) },
    fence(t, by, 'answer-' + id + (review ? '-' + digest([choice, text, marks, review]).slice(0, 16) : '')))
  }, { human: true, commit: (db, now) => {
    const current = card(db, id)!
    check(!current.replaced, 'NEWER_PICTURE')
    check(!current.answer, 'ALREADY_ANSWERED')
    check(digest([key]) === digest([signer(db, p)]), 'OWNER_KEY_INACTIVE')
    if (followUp) put(db, pendingKey + id, id)
    put(db, cardKey + id, { ...current, answer: { choice, words: text, ...(review && { review }), ...(followUp && { followUp }), ...(marks && { marks, marked: raw.marked }), at: now, by: by.sessionUuid, how, signed,
      ...(signed && { signature: raw.signature }) } })
  } })
  if (followUp) createFollowUp(p, coordinate(p, false, ctx, db => card(db, id)!), ctx)
  return reply
}

// The original answer remains signed in place. Only the current accepted card
// can reopen its native task. Stale history cannot undo later work.
const change = z.strictObject({ look: lookId, words, signature: z.string().max(200).optional() })
export function reopen(p: Profile, raw: unknown, ctx: object = createExecutionContext()) {
  const { look, words: text, signature } = change.parse(raw)
  guard({ text })
  const { c, by, key } = coordinate(p, true, ctx, db => {
    const c = card(db, look), key = signer(db, p)
    check(c?.answer?.choice === 'accept' && !c.replaced, 'TASK_MOVED_ON')
    if (key) verified(p, key, look, 'reopen', text, signature)
    check(latest(db, c.task)?.look === look, 'NEWER_PICTURE')
    return { c, by: person(db, p), key }
  })
  const reply = { look, task: c.task, state: 'sent back' }
  if (c.reopened) {
    check(c.reopened.words === text && c.reopened.by === by.sessionUuid, 'TASK_MOVED_ON')
    return { ...reply, replayed: true }
  }
  store(p, ctx, s => {
    const task = s.getTask(c.task) as Full & { authorAcceptance?: { decision: string; evidence: string } }
    check(task?.state === 'completed' && task.authorAcceptance?.decision === 'accepted' &&
      task.authorAcceptance.evidence.split(' ', 1)[0] === 'look:' + look, 'TASK_MOVED_ON')
    // Older versions created a dependency for this specific follow-up. Remove
    // only that generated edge, leaving unrelated project dependencies intact.
    const child = c.answer?.followUp
    if (child && coordinate(p, false, ctx, db => meta(db, 'shift.look.parent.' + child) === look)) {
      const follow = s.getTask(child)
      if (follow && follow.source === 'person' && open.includes(follow.state) && follow.dependencies?.includes(c.task)) {
        const dependencies = follow.dependencies.filter(id => id !== c.task)
        store(p, ctx, edit => edit.editTask(child, { dependencies }, fence(follow, by, 'detach-' + look + '-' + follow.revision)), { human: true })
      }
    }
    s.reopenTask(c.task, { reason: text, nextAction: text }, fence(task, by, 'reopen-' + look + '-' + digest(text).slice(0, 16)))
  }, { human: true, commit(db, at) {
    const current = latest(db, c.task)
    check(current?.look === look && !current.reopened && current.answer?.choice === 'accept', 'TASK_MOVED_ON')
    check(digest([key]) === digest([signer(db, p)]), 'OWNER_KEY_INACTIVE')
    put(db, cardKey + look, { ...current, reopened: { at, by: by.sessionUuid, words: text, signed: !!key, ...(key && { signature }) } })
  } })
  return reply
}

// A follow-up is an ordinary task with a reference to the original. The durable
// intent is saved with the answer. A lost reply or a restart can finish it exactly once.
const pendingKey = 'shift.look.follow.'
function createFollowUp(p: Profile, parent: Card, ctx: object) {
  const a = parent.answer!, id = a.followUp!, title = a.words!
  const by = coordinate(p, false, ctx, db => {
    if (!meta(db, pendingKey + parent.look)) return
    const owner = person(db, p)
    check(a.by === owner.sessionUuid && a.choice === 'accept' && !!a.review?.follow, 'TASK_MOVED_ON')
    return owner
  })
  if (!by) return
  store(p, ctx, s => s.createTask({ id, title, source: 'person', nextAction: title,
    acceptance: { criterion: { type: 'manual', description: 'The person accepts what they see.' }, requiresAuthorAcceptance: true } },
  { actor: by, requestId: 'create-' + id }), { human: true, commit: db => {
    db.prepare('DELETE FROM meta WHERE key=?').run(pendingKey + parent.look)
    link(db, id, snapshot(db, parent.task, parent, a.at))
  } })
}
export function recoverFollowUps(p: Profile) {
  const pending = coordinate(p, false, createExecutionContext(), db => range<string>(db, pendingKey).map(([, id]) => card(db, id)))
  for (const c of pending) if (c?.answer?.followUp) createFollowUp(p, c, createExecutionContext())
}

// Compact for an agent: [left, top, width, height] in shares, then the words.
const placed = (m: Mark) => ({ at: [m.x, m.y, m.w, m.h], ...(m.t !== undefined && { second: m.t }), words: m.words, ...(m.point && { point: m.point }) })
export const clip = (text: string, room: number) => {
  if (Buffer.byteLength(text) <= room) return text
  const c = Array.from(text)
  while (Buffer.byteLength(c.join('')) > room) c.length = Math.floor(c.length * 0.9)
  return c.join('') + '…'
}
export const brief = (c: Card, db?: DB) => {
  const answer = currentAnswer(c)
  return { look: c.look, task: c.task, title: c.title, attempt: c.attempt, points: c.points, kept: c.kept,
    ...(c.variants && { variants: c.variants.map(v => v.name) }),
    state: (db && endState(db, c.task)) ?? (c.replaced ? 'replaced' : !answer ? 'waits for the person' : answer.choice === 'accept' ? 'accepted' : 'sent back'),
    ...(c.reopened && { reopened: true }),
    ...(answer && { words: answer.words, review: answer.review, followUp: answer.followUp, ...(answer.marks && { marks: answer.marks.map(placed) }), answered: answer.how + (answer.signed ? ', signed' : ', without a signature') }) }
}
export function list(p: Profile, actor: Actor, raw: unknown, ctx: object) {
  const a = z.strictObject({ all: z.boolean().default(false) }).parse(raw)
  return coordinate(p, false, ctx, db => {
    const items = cards(db).filter(c => same(c.by.sessionUuid, actor.sessionUuid) && !c.replaced && (a.all || stillWaits(db, c))).sort((x, y) => y.at - x.at)
    return { count: items.length, items: items.map(c => brief(c, db)) }
  })
}
function holderOf(db: DB, task: string) {
  const row = db.prepare('SELECT metadata_json AS j FROM task_meta WHERE task_id=?').get(task)
  return row && (JSON.parse(String(row.j)) as Full).assignment?.holder.sessionUuid
}
const copy = (p: Profile, m: Media, far: boolean) => far ? m.file : where(p, m)
export function show(p: Profile, actor: Actor, raw: unknown, ctx: object, far = false) {
  const a = z.strictObject({ look: lookId }).parse(raw)
  return coordinate(p, false, ctx, db => {
    const c = card(db, a.look)
    const own = c && (same(c.by.sessionUuid, actor.sessionUuid) || same(holderOf(db, c.task), actor.sessionUuid))
    check(own, 'LOOK_NOT_FOUND')
    return { ...brief(c, db), place: c.place, build: c.build, note: c.note, unseen: c.unseen, personAlsoReads: c.doubts, from: c.by.name,
      before: c.before, after: c.after, marked: !c.reopened && c.answer?.marked ? copy(p, c.answer.marked, far) : undefined }
  })
}

// Words from the person that this session has not seen yet, for work it does or did last.
// Only as many as fit into the reply. The others stay unread for the next one.
export function unread(db: DB, actor: Actor, mark: boolean, room = 8000) {
  const found: { task: string; words: string }[] = []
  for (const [key, m] of range<Message>(db, sayKey)) {
    if (same(m.readBy, actor.sessionUuid)) continue
    const row = db.prepare('SELECT state,metadata_json AS j FROM task_meta WHERE task_id=?').get(m.task)
    if (!row || row.state === 'cancelled') continue
    const assignment = (JSON.parse(String(row.j)) as Full).assignment
    const holder = assignment?.holder.sessionUuid, last = latest(db, m.task)
    // Whoever takes over returned work needs all of the words since it was shown, also those its author has read.
    const heir = same(holder, actor.sessionUuid) && currentAnswer(last)?.choice === 'return' && !same(last!.by.sessionUuid, actor.sessionUuid)
    if (m.readBy && !(heir && m.at > last!.at)) continue
    if (!heir && m.to && !same(m.to, actor.sessionUuid)) continue
    if (!heir && !m.to && assignment?.claimedAt && Date.parse(assignment.claimedAt) > m.at) {
      const sender = latest(db, m.task)?.by
      if (sender && !same(sender.sessionUuid, actor.sessionUuid)) continue
      if (db.prepare("SELECT 1 FROM events WHERE task_id=? AND (operation IN ('transfer','reassign') OR (operation IN ('claim','takeover') AND lower(actor_id)<>?)) LIMIT 1")
        .get(m.task, actor.sessionUuid.toLowerCase())) continue
    }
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
// The person answers after hours, often when the chat that sent the work is gone. Its author
// goes first while there is a sign of life, then the work is open to everybody again.
const quiet = 30 * 60000
function present(db: DB, id: string, now: number) {
  const event = db.prepare('SELECT at FROM events WHERE lower(actor_id)=? ORDER BY seq DESC LIMIT 1').get(id)?.at
  const signs = ['seen', 'doing'].map(kind => meta<{ at: number }>(db, 'shift.look.' + kind + '.' + id)?.at ?? 0)
  return now - Math.max(Date.parse(String(event)) || 0, ...signs) < quiet
}
// What this session should do, without taking anything.
export function advice(db: DB, actor: Actor, now = Date.now()): Mine | undefined {
  const rows = (state: string) => db.prepare('SELECT metadata_json AS j FROM task_meta WHERE state=? ORDER BY priority,created_ms')
    .all(state).map(r => JSON.parse(String(r.j)) as Full)
  const back = (t: Full) => { const c = latest(db, t.id); return currentAnswer(c)?.choice === 'return' ? c : undefined }
  const said = (c?: Card) => c && { words: spoken(currentAnswer(c)!), back: c }
  const held = rows('in_progress').find(t => same(t.assignment?.holder.sessionUuid, actor.sessionUuid) && assignmentExpiryMs(t.assignment) > Date.now())
  if (held) return { task: held.id, title: held.title, why: 'continue', ...said(back(held)) }
  const free = rows('open').filter(t => !t.assignment && !t.blocker)
  const returned = free.filter(back), here = new Map<string, boolean>()
  const gone = (t: Full) => {
    const id = back(t)!.by.sessionUuid.toLowerCase()
    if (!here.has(id)) here.set(id, present(db, id, now))
    return !here.get(id)
  }
  const one = returned.find(t => same(back(t)!.by.sessionUuid, actor.sessionUuid))
    ?? returned.find(t => t.id === top(db)) ?? returned.find(gone)
  if (one) return { task: one.id, title: one.title, why: 'sent back', ...said(back(one)) }
  const first = free.find(t => t.id === top(db) && !back(t))
  if (first) return { task: first.id, title: first.title, why: 'first in line' }
}
export function next(p: Profile, actor: Actor, raw: unknown, ctx: object, far?: number) {
  const all = far ?? 1750, part = far ? 300 : 700
  z.strictObject({}).parse(raw)
  let pick = coordinate(p, false, ctx, (db, now) => advice(db, actor, now))
  const chosen = store(p, ctx, s => {
    let t = pick && s.getTask(pick.task) as Full
    if (t && !open.includes(t.state)) { pick = undefined; t = undefined }
    if (!t) t = s.nextTask({ actor, includeExpired: true }) as Full | null ?? undefined
    if (t && !pick) {
      // Skip another agent's reply. Unrelated new requests still need a worker.
      const candidate = coordinate(p, false, ctx, db => {
        const previous = latest(db, t!.id)
        if (!previous?.answer || same(previous.by.sessionUuid, actor.sessionUuid)) return t
        for (const r of db.prepare("SELECT metadata_json AS j FROM task_meta WHERE state='open' ORDER BY priority,created_ms").iterate()) {
          const item = JSON.parse(String(r.j)) as Full
          if (!item.assignment && !item.blocker && !item.role && !item.dependencies?.length && !latest(db, item.id)) return item
        }
      })
      t = candidate
    }
    const held = t && hold(s, t, actor)
    return held && held.state === 'in_progress' ? held : undefined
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
  const back = pick?.back, sent = currentAnswer(back), marks: object[] = []
  for (const m of sent?.marks ?? []) if (bytes([...marks, placed(m)]) <= (far ? 420 : 750)) marks.push(placed(m))
  const cut = (sent?.marks?.length ?? 0) - marks.length
  const feedback = sent?.review || back?.kept?.length ? [
    back?.kept?.length ? 'Keep unchanged: ' + back.kept.join(', ') : '', guidance(sent?.review), sent?.words,
  ].filter(Boolean).join('. ') : sent?.words
  const place = back?.place ?? coordinate(p, false, ctx, db => latest(db, chosen.id)?.place)
  const reference = coordinate(p, false, ctx, db => captureFor(db, chosen.id))
  const picked = { task: chosen.id, title: marks.length || far || reference ? clip(chosen.title, 200) : short(chosen.title), why: pick?.why ?? 'next', personSaid: feedback, ...((far || sent?.review || back?.kept?.length) && back && { look: back.look }),
    ...(marks.length && { marks, marksAt: 'left, top, width, height as shares of the picture after' }),
    ...(reference && { before: copy(p, reference.picture, !!far), area: reference.area,
      ...(reference.marked && !sent?.marked && { picture: copy(p, reference.marked, !!far) }) }),
    ...(cut && { moreMarks: cut + '. See show ' + back!.look }), ...(sent?.marked && { picture: copy(p, sent.marked, !!far) }), plan,
    accept: pick?.words ? undefined : short(typeof criterion === 'string' ? criterion : criterion?.description), until: chosen.assignment!.expiresAt,
    next: reference ? 'Your before picture is attached. Submit just task and after.' : looked(chosen) ? 'Do the work, then submit {task, before, after}.' : far ? 'This task is checked by a file or a review on the other computer. Do the work and report it with note.' : 'Finish it with task verify and task finish.' }
  // Prefer the complete answer when it fits. Link the original even when one long
  // caption or the escaped text of one mark uses up most of the reply.
  const room = Math.max(850, all - 30)
  if (reference && bytes(picked) > room) {
    picked.plan = undefined
    picked.accept = undefined
    picked.title = clip(chosen.title, 130)
    if (!back && bytes(picked) > room) picked.picture = undefined
  }
  if (bytes(picked) > room && back) {
    picked.look = back.look
    picked.title = clip(chosen.title, 130)
    picked.plan = undefined
    while (marks.length && bytes(picked) > room && marks.length > 1) marks.pop()
    if (marks.length < (sent?.marks?.length ?? 0)) picked.moreMarks = ((sent?.marks?.length ?? 0) - marks.length) + '. See show ' + back.look
    while (picked.personSaid && bytes(picked) > room && Buffer.byteLength(picked.personSaid) > 90)
      picked.personSaid = clip(picked.personSaid, Math.floor(Buffer.byteLength(picked.personSaid) * 0.8))
    if (bytes(picked) > room && marks.length) {
      marks.length = 0
      picked.moreMarks = (sent?.marks?.length ?? 0) + '. See show ' + back.look
    }
    if (bytes(picked) > room) picked.picture = undefined
  }
  const source = coordinate(p, false, ctx, db => origin(db, chosen.id))
  if (source) {
    const details = context(p, source, !!far)
    if (!back) {
      picked.plan = undefined
      picked.accept = undefined
    }
    const short = { fromTask: source.task, fromLook: source.look }
    for (const extra of [details, { ...details, versions: undefined, original: undefined, words: undefined },
      { ...short, keep: details.keep }, short]) {
      if (bytes({ ...picked, ...extra }) <= room) {
        Object.assign(picked, extra)
        break
      }
    }
  }
  return reply(picked, place)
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
export function addTask(p: Profile, text: string, ctx: object = createExecutionContext(), capture?: { request: string; input: Capture }) {
  const title = words.parse(text)
  guard(title)
  const by = coordinate(p, true, ctx, db => person(db, p))
  const id = capture ? prepareCapture(p, ctx, capture.request, title, capture.input) : 'ask-' + randomUUID().slice(0, 8)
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
  let to: string | undefined
  store(p, ctx, s => {
    const t = s.getTask(task) as Full
    check(t && open.includes(t.state), 'TASK_FINISHED')
    to = t.assignment?.holder.sessionUuid
    const asked = t.comments.filter(c => c.kind === 'question' && !(c as { resolved?: boolean }).resolved) as { id?: string }[]
    // One open question: these words are its answer.
    if (asked.length === 1 && asked[0]!.id) s.resolveQuestion(task, asked[0]!.id, { resolution: text }, fence(t, by, 'reply-' + randomUUID()))
    else s.commentTask(task, { kind: 'note', text: 'Person: ' + text }, fence(t, by, 'say-' + randomUUID()))
  }, { human: true, commit: (db, now) => {
    const last = latest(db, task)
    put(db, sayKey + String(now).padStart(15, '0') + '.' + randomUUID().slice(0, 8),
      { task, words: text, at: now, to: to ?? last?.by.sessionUuid, look: last?.look })
  } })
  return { task }
}
