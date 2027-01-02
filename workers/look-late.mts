// A delivery that crossed a person's cancellation gets its own review task.
// Keep the original action and submission identity across retries and restores.
import { check, digest, type Actor, type DB, type Profile } from './core.mjs'
import { coordinate } from './coordination.mjs'
import { activeClosure } from './look-access.mjs'
import type { Closure } from './look-decision.mjs'
import { meta, put } from './look-key.mjs'
import { card, fence, hold, store, type Card, type Full } from './look.mjs'

type Ticket = { at: number; task: string; title: string; action: string }
const prefix = 'shift.look.late.'
const key = (task: string, look: string) => prefix + digest([task, look])

export function delivery(db: DB, task: string, look: string, actor: Actor) {
  const started = meta<Ticket>(db, key(task, look))
  if (started) return started
  const ended = activeClosure<Closure>(db, task)
  if (!ended) return
  const allowed = [ended.holder, ended.author].some(a => a && a.sessionUuid.toLowerCase() === actor.sessionUuid.toLowerCase())
  check(allowed, 'TASK_HELD_BY_ANOTHER')
  const title = db.prepare("SELECT title FROM task_meta WHERE task_id=? AND state='cancelled'").get(task)?.title
  check(typeof title === 'string', 'TASK_MOVED_ON')
  return { task, title, action: ended.action, at: ended.at }
}

export function deliver(p: Profile, actor: Actor, ctx: object, ticket: Ticket,
  contents: Omit<Card, 'at' | 'title' | 'attempt'>, onCreate?: (db: DB) => void) {
  const { task: original, look } = contents, record = key(original, look)
  const task = 'late-' + digest([original, look]).slice(0, 20), ref = 'look:' + look
  const find = (db: DB) => {
    const known = card(db, look)
    check(!known || (known.task === task && known.late?.task === original), 'REQUEST_CONFLICT')
    return known
  }
  const done = () => coordinate(p, false, ctx, find)
  const receipt = done()
  if (receipt) return receipt
  const started = coordinate(p, false, ctx, db => meta<Ticket>(db, record))
  if (!started) store(p, ctx, s => s.createTask({ id: task, title: ticket.title, source: 'look', nextAction: ticket.title,
    acceptance: { criterion: { type: 'manual', description: 'The person accepts what they see.' }, requiresAuthorAcceptance: true } },
  { actor, requestId: 'create-' + task }), { commit(db) {
    check(activeClosure<Closure>(db, original)?.action === ticket.action && !find(db), 'TASK_MOVED_ON')
    put(db, record, ticket)
    onCreate?.(db)
  } })
  try {
    const held = store(p, ctx, s => {
      const t = s.getTask(task) as Full
      check(t && ['open', 'in_progress'].includes(t.state), 'TASK_MOVED_ON')
      return hold(s, t, actor)
    })
    store(p, ctx, s => s.finishTask(task, { verification: { type: 'look', ref }, awaitAuthor: true },
      fence(held, actor, 'show-' + look)), { look: ref, commit(db, at) {
      check(!find(db), 'REQUEST_CONFLICT')
      const row: Card = { ...contents, task, at, title: ticket.title, attempt: 1, late: { task: original, at: ticket.at } }
      put(db, 'shift.look.card.' + look, row)
      put(db, 'shift.look.latest.' + task, look)
    } })
  } catch (error) {
    // The other sender may already have completed the same receipt.
    if (!done()) throw error
  }
  return done()!
}
