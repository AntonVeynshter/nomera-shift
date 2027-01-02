// A card keeps the original response for history. A cancellation supersedes
// that response for work selection, delivery and the agent's current view.
import { holderUuid } from '../roles.mjs'
import { digest, type Actor, type DB } from './core.mjs'
import { activeClosure } from './look-access.mjs'
import type { Closure } from './look-decision.mjs'

const closed = 'closed by the person'

export function endState(db: DB, task: string) {
  if (db.prepare('SELECT state FROM task_meta WHERE task_id=?').get(task)?.state !== 'cancelled') return
  return activeClosure(db, task) ? closed : 'cancelled'
}

export function closedFor(db: DB, actor: Actor) {
  const who = holderUuid(actor)
  if (!who) return []
  const rows = db.prepare("SELECT t.task_id,t.title FROM task_meta t JOIN meta m ON m.key='shift.look.closed.' || t.task_id WHERE t.state='cancelled'").all()
  return rows.flatMap(row => {
    const task = String(row.task_id), entry = activeClosure<Closure>(db, task)
    if (!entry || ![entry.holder, entry.author, entry.proposer].some(a => holderUuid(a) === who)) return []
    return [{ key: 'shift.look.told.closed.' + digest([who, entry.action]),
      notice: { task, title: String(row.title), state: closed, at: entry.at } }]
  }).sort((a, b) => b.notice.at - a.notice.at)
}
