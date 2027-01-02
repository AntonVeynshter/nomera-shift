// The last check runs under the same writer as the decision. Store callers,
// including cleanup and linked workers, cannot substitute a name, a label,
// a task option or an assignment for the person's page.
import type { DB, Task } from './core.mjs'
import type { Work } from './coordination.mjs'

type SessionCommit = (task: Task, ...args: Parameters<Work<void>>) => void
type Options = { personDecision?: boolean; sessionCommit?: SessionCommit; authorSessionIds?: readonly string[] }
type Fail = (code: string, message: string) => never
const requested = 'shift.look.requested.'

export function meta<T>(db: DB, key: string): T | undefined {
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(key)
  return row && JSON.parse(String(row.value)) as T
}

const owner = (db: DB) => meta<{ projectOwner?: { binding?: { ownerId?: string } } }>(db, 'rolePolicyHeader')?.projectOwner
const signing = (db: DB) => meta<{ ownerId?: string }>(db, 'shift.look.signer')

// Historical attribution only. These IDs do not authorize any present action.
export function humanIds(db: DB) {
  const values = [meta<{ id: string }>(db, 'shift.look.human')?.id, signing(db)?.ownerId, owner(db)?.binding?.ownerId]
  return new Set(values.flatMap(value => value ? [value.toLowerCase()] : []))
}

// Older versions can reopen or cancel a task without updating page metadata.
// Match the native decision even if the task was edited after it was closed.
export function activeClosure<T extends { action: string }>(db: DB, task: string) {
  const saved = meta<T>(db, 'shift.look.closed.' + task)
  if (!saved) return
  const last = db.prepare("SELECT request_id FROM events WHERE task_id=? AND operation IN ('cancel','reopen') ORDER BY seq DESC LIMIT 1").get(task)
  return last?.request_id === saved.action ? saved : undefined
}

function onPage(db: DB, task: Task) {
  if (db.prepare('SELECT 1 FROM meta WHERE key IN (?,?) LIMIT 1')
    .get('shift.look.latest.' + task.id, requested + task.id) || activeClosure(db, task.id)) return true
  // Earlier versions stored no marker. Use the immutable creation event even
  // after a source edit. An agent's --source person alone means nothing.
  const row = db.prepare("SELECT actor_id, json_extract(json,'$.actor.name') AS name FROM events WHERE task_id=? AND operation='create' LIMIT 1").get(task.id)
  return !!row && (row.name === 'Person' || task.source === 'person') && humanIds(db).has(String(row.actor_id).toLowerCase())
}

export function decisionGuard(operation: string, actor: string, options: Options, fail: Fail): { sessionCommit?: SessionCommit } {
  const { personDecision, sessionCommit } = options
  if (personDecision === true && operation === 'create') return { sessionCommit(task, db, ...args) {
    // Preserve provenance through later changes of the project's signing key.
    if (task.source === 'person') db.prepare('INSERT INTO meta(key,value) VALUES (?,?)').run(requested + task.id, 'true')
    sessionCommit?.(task, db, ...args)
  } }
  if (personDecision === true || !['cancel', 'reopen', 'author_acceptance'].includes(operation))
    return sessionCommit ? { sessionCommit } : {}
  return { sessionCommit(task, db, ...args) {
    // Keep an explicitly configured author session on unsigned projects.
    // Once a key exists, every decision on the page needs its signature.
    const author = operation === 'author_acceptance' && options.authorSessionIds?.some(id => id.toLowerCase() === actor.toLowerCase())
    if ((!author || owner(db) || signing(db)) && onPage(db, task))
      fail('NOT_AUTHORIZED', 'Only the person can decide this task on the page.')
    sessionCommit?.(task, db, ...args)
  } }
}
