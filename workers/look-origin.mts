// The link is a snapshot of what the person saw when they made the request.
// It never grants access to the rest of the source task, or blocks selection.
import { check, digest, reason, type DB, type Profile, type Actor } from './core.mjs'
import { coordinate } from './coordination.mjs'
import { captureFor } from './look-capture-store.mjs'
import { humanIds, meta, person, put, signer } from './look-key.mjs'
import { carry, type Review } from './look-points.mjs'
import { addRule } from './look-rules.mjs'
import { card, clip, range, store, type Card, type Message, type Mark } from './look.mjs'
import { where, type Media } from './look-media.mjs'
import { createExecutionContext } from '../execution-context.mjs'

type Origin = {
  task: string; title: string; look?: string; at: number; words: string[]; kept: string[]
  before?: Media; after?: Media; marked?: Media; versions?: Card['variants']
}
type Plan = { action: string; kind: 'task' | 'rule'; title: string; by: Actor; key: string; from: Origin }
const pending = 'shift.look.derive.', source = 'shift.look.origin.'
export const childId = (action: string) => 'follow-' + digest(action).slice(0, 20)

export function snapshot(db: DB, task: string, last: Card | undefined, at: number,
  extra?: { review?: Review; marks?: Mark[]; marked?: Media }): Origin {
  const title = db.prepare('SELECT title FROM task_meta WHERE task_id=?').get(task)?.title
  check(typeof title === 'string', 'TASK_NOT_FOUND')
  const original = captureFor(db, task), base = meta<Origin>(db, source + task)
  const said = range<Message>(db, 'shift.look.say.').map(r => r[1]).filter(m => m.task === task && m.at <= at)
  const authors = humanIds(db)
  const notes = db.prepare('SELECT json,created_ms FROM task_comments WHERE task_id=? ORDER BY ordinal').all(task)
    .filter(r => Number(r.created_ms) <= at)
    .map(r => JSON.parse(String(r.json)) as { text?: string; author?: Actor })
    .filter(c => c.text?.startsWith('Person: ') && authors.has(c.author?.sessionUuid.toLowerCase() ?? ''))
  const remarks = (answer?: { words?: string; marks?: Mark[]; review?: Review }) => [
    answer?.words, ...(answer?.marks ?? []).map(m => m.words),
    ...(answer?.review?.decisions ?? []).map(d => d.words && d.point + ' — ' + d.words),
    answer?.review?.variant,
  ]
  const past = range<Card>(db, 'shift.look.card.').map(([, c]) => c)
    .filter(c => c.task === task && c.answer && c.answer.at <= at).sort((a, b) => a.attempt - b.attempt)
  const words = [...new Set([...(base?.words ?? []), ...past.flatMap(c =>
    [...remarks(c.answer), c.reopened && c.reopened.at <= at ? c.reopened.words : undefined]),
    ...said.map(m => m.words), ...notes.map(c => c.text!.slice(8)), ...remarks(extra)].filter((w): w is string => !!w))]
  const kept = [...new Set([...(base?.kept ?? []), ...(carry(last).kept ?? []), ...(extra?.review?.keep ? [extra.review.keep] : []),
    ...(extra?.review?.decisions ?? []).filter(d => d.good).map(d => d.point)])]
  return { task, title, look: last?.look, at, words, kept, before: last?.before ?? original?.picture ?? base?.before,
    after: last?.after ?? base?.after, marked: extra?.marked ?? last?.answer?.marked ?? original?.marked ?? base?.marked,
    versions: last?.variants ?? base?.versions }
}

export function link(db: DB, child: string, from: Origin) {
  put(db, source + child, from)
  if (from.look) put(db, 'shift.look.parent.' + child, from.look)
}

export function origin(db: DB, child: string) {
  const known = meta<Origin>(db, source + child)
  if (known) return known
  const look = meta<string>(db, 'shift.look.parent.' + child), parent = look && card(db, look)
  if (parent && parent.answer?.followUp === child) return snapshot(db, parent.task, parent, parent.answer.at)
}

export const originMedia = (db: DB) => range<Origin>(db, source).flatMap(([, from]) =>
  [from.before, from.after, from.marked, ...(from.versions ?? []).map(v => v.media)].filter((m): m is Media => !!m))

export function relations(db: DB) {
  const all = new Map<string, string>()
  for (const [k, v] of range<Origin>(db, source)) all.set(k.slice(source.length), v.task)
  const old = 'shift.look.parent.'
  for (const [k, look] of range<string>(db, old)) {
    const child = k.slice(old.length)
    if (all.has(child)) continue
    const parent = meta<Card>(db, 'shift.look.card.' + look)
    if (parent?.answer?.followUp === child) all.set(child, parent.task)
  }
  return all
}

export function instruction(from: Origin, title: string) {
  return [title, 'From ' + from.task + ': ' + from.title, ...from.words,
    from.kept.length ? 'Keep unchanged: ' + from.kept.join(', ') : ''].filter(Boolean).join(' ').slice(0, 9800)
}

export function remoteImage(m?: Media) {
  if (!m) return
  const ext = m.mime === 'image/png' ? '.png' : m.mime === 'image/jpeg' ? '.jpg' : undefined
  return m.file ?? (ext && 'marked-' + m.digest.slice(0, 16) + ext)
}

export function context(p: Profile, from: Origin, far: boolean) {
  const file = (m?: Media) => m && (far ? remoteImage(m) : where(p, m))
  return { fromTask: from.task, fromLook: from.look, original: clip(from.title, 160),
    keep: from.kept.length ? clip(from.kept.join(', '), 200) : undefined,
    words: from.words.length ? clip(from.words.join(' '), 360) : undefined,
    originalBefore: file(from.before), originalAfter: file(from.after), originalMarked: file(from.marked),
    versions: from.versions?.map(v => ({ name: v.name, file: file(v.media) })) }
}

// Save the intention in the transaction that decided the original. Restarting
// after a stop can finish it without applying the original decision twice.
export function plan(db: DB, input: Plan) { put(db, pending + input.action, input) }
export function finishPlan(p: Profile, action: string, ctx: object) {
  const read = (db: DB) => {
    const item = meta<Plan>(db, pending + action)
    if (!item) return
    check(digest([signer(db, p)]) === item.key && person(db, p).sessionUuid === item.by.sessionUuid, 'OWNER_KEY_INACTIVE')
    return item
  }
  const item = coordinate(p, false, ctx, read)
  if (!item) return
  const { kind, title, from, by } = item
  const done = (db: DB) => db.prepare('DELETE FROM meta WHERE key=?').run(pending + action)
  if (kind === 'rule') {
    const { id } = addRule(p, by, title, undefined, ctx)
    coordinate(p, true, ctx, db => {
      if (!read(db)) return
      put(db, 'shift.look.ruleSource.' + action, { id, task: from.task })
      done(db)
    })
    return
  }
  const id = childId(action)
  store(p, ctx, s => s.createTask({ id, title, source: 'person', nextAction: instruction(from, title),
    acceptance: { criterion: { type: 'manual', description: 'The person accepts what they see.' }, requiresAuthorAcceptance: true } },
  { actor: by, requestId: 'create-' + id }), { human: true, commit(db) {
    check(read(db), 'TASK_MOVED_ON')
    link(db, id, from)
    done(db)
  } })
}
export function recoverPlans(p: Profile) {
  const rows = coordinate(p, false, createExecutionContext(), db => range<Plan>(db, pending).map(([, item]) => item.action))
  for (const action of rows) {
    // A changed key or a full rule list must leave the page reachable for recovery.
    try { finishPlan(p, action, createExecutionContext()) }
    catch (error) {
      if (!['OWNER_KEY_INACTIVE', 'TOO_MANY_RULES'].includes(reason(error))) throw error
    }
  }
}
