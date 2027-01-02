// An agent can give a reason. Only the page can dismiss a suggestion or
// turn it into a decision. A proposal takes neither the task nor a lease.
import { z } from 'zod'
import { holderUuid } from '../roles.mjs'
import { check, digest, guard, label, taskKey, Told, type Actor, type DB, type Profile, type Task } from './core.mjs'
import { coordinate } from './coordination.mjs'
import { humanIds, meta, put } from './look-key.mjs'
import { card, latest } from './look.mjs'

type Suggestion = { id: string; reason: string; by: Actor; at: number }
type Saved = Suggestion & { through: number; look?: string }
const prefix = 'shift.look.suggestion.'
const dismissed = (task: string, id: string) => 'shift.look.dismissed.' + digest([task, id])
const input = z.strictObject({
  task: taskKey, reason: z.string().trim().min(1).max(500).regex(/^[^\p{Cc}]+$/u),
})

// A decision or a new submission makes a pending suggestion out of date.
// Normal progress, notes and lease renewals do not hide it.
export function suggestion(db: DB, task: string): Suggestion | undefined {
  const saved = meta<Saved>(db, prefix + task)
  if (!saved || saved.look !== meta<string>(db, 'shift.look.latest.' + task)) return
  if (db.prepare("SELECT 1 FROM events WHERE task_id=? AND seq>? AND operation IN ('cancel','reopen','author_acceptance','finish','technical_acceptance') LIMIT 1")
    .get(task, saved.through)) return
  return { id: saved.id, at: saved.at, by: saved.by, reason: saved.reason }
}

// Called inside the same verified page transaction as the person's reply.
// A stale tab must never dismiss a different suggestion.
export function dismissSuggestion(db: DB, task: string, id: string) {
  const key = dismissed(task, id)
  if (meta(db, key)) return
  check(suggestion(db, task)?.id === id, 'TASK_MOVED_ON')
  put(db, key, true)
  db.prepare('DELETE FROM meta WHERE key=?').run(prefix + task)
}

export function suggest(p: Profile, actor: Actor, raw: unknown, ctx: object) {
  const { task, reason } = input.parse(raw), sessionUuid = holderUuid(actor), name = label.parse(actor.name)
  check(sessionUuid && name.normalize('NFKC').toLowerCase() !== 'person', 'INVALID_INPUT')
  const by = { name, sessionUuid }
  guard({ by, task, reason })
  // Dismissals follow the reason across sessions, punctuation and casing.
  const plain = reason.normalize('NFKC').toLowerCase().replace(/\p{Cf}/gu, '').replaceAll('\u0451', '\u0435').replace(/[\p{P}\p{Z}\s]+/gu, ' ').trim()
  check(plain, 'INVALID_INPUT')
  const id = digest([task, plain])
  return coordinate(p, true, ctx, (db, at) => {
    check(!humanIds(db).has(sessionUuid), 'INVALID_INPUT')
    const row = db.prepare('SELECT metadata_json AS j FROM task_meta WHERE task_id=?').get(task)
    check(row, 'TASK_NOT_FOUND')
    const t = JSON.parse(String(row.j)) as Task
    check(!['completed', 'cancelled'].includes(t.state), 'TASK_FINISHED')
    const last = latest(db, task), parent = meta<string>(db, 'shift.look.parent.' + task)
    const recipient = t.assignment?.holder ?? last?.by ?? (parent ? card(db, parent)?.by : undefined)
    check(!recipient || holderUuid(recipient) === sessionUuid, 'TASK_HELD_BY_ANOTHER')
    if (meta(db, dismissed(task, id))) return { task, state: 'declined', next: 'Keep working. The person already declined this reason.' }
    const current = suggestion(db, task)
    if (current && current.id !== id)
      throw new Told('SUGGESTION_PENDING', 'The person already has a suggestion for this task. Leave the decision to them.')
    if (!current) {
      const through = Number(db.prepare('SELECT max(seq) AS n FROM events WHERE task_id=?').get(task)!.n)
      put(db, prefix + task, { id, reason, by, at, through, look: last?.look } satisfies Saved)
    }
    return { task, state: 'suggested', ...(current && { replayed: true }), next: 'The task is still open. Only the person can close it.' }
  })
}
export function proposal(db: DB, task: string) {
  const item = suggestion(db, task)
  return item && { id: item.id, by: item.by.name, reason: item.reason }
}
