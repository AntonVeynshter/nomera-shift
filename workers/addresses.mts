// A projection over the permanent request journal. No runtime framework or auxiliary database.
import type { DatabaseSync } from 'node:sqlite'
import type { NativeEvent } from './core.mjs'

export type Edition = {
  kind: 'publish' | 'replace'
  previous?: number
  to: string[]
  result: string
  next: string
  evidence?: string[]
  artifacts?: string[]
  commit?: string
  sha256?: string
  version?: string
  durable?: boolean
}
export type Update =
  | Edition
  | { kind: 'withdraw'; previous: number; to: string[]; reason: string }
  | { kind: 'read'; previous: number; to: string[] }
  | {
      kind: 'link'
      previous: number
      to: string[]
      proof: number
      stage: 'started' | 'completed' | 'technical'
    }
export type Recipient = {
  task: string
  read?: { by: string; seq: number; assignment: string }
  work?: {
    stage: 'started' | 'completed' | 'technical'
    proof: number
    by: string
    acceptedByOwner?: number
    invalidated?: number
  }
}
export type Delivery = {
  seq: number
  at: string
  source: string
  sender: string
  edition: Edition
  recipients: Recipient[]
  state: 'current' | 'withdrawn' | 'replaced'
  endedBy?: number
  history: number[]
}
type Review = { reset: number | null; accepted: number | null }

// The request prefix uses the existing BINARY unique index even in older stores.
// Also require the operation column. A normal comment cannot forge a delivery.
// Each linked proof is invalidated on the first subsequent rejection or reopen.
export function deliveries(db: DatabaseSync, tick: () => void): Delivery[] {
  const versions = new Map<number, Delivery>()
  // Order the indexed subset. Ordering by the rowid directly can select a scan
  // of the entire project journal in order to avoid a temporary sort.
  const rows = db.prepare(`SELECT json,task_id FROM events WHERE request_id >= ?
    AND request_id < ? AND operation='handoff' ORDER BY +seq`)
  let review: ReturnType<DatabaseSync['prepare']> | undefined
  for (const raw of rows.iterate('handoff:', 'handoff;')) {
    tick()
    const event = JSON.parse(String(raw.json)) as NativeEvent
    const a = event.details.address as Update
    const { seq, taskId, at, actor } = event
    const old = a.previous && versions.get(a.previous)
    if (old) {
      old.history.push(seq)
      if (a.kind === 'withdraw' || a.kind === 'replace') {
        old.state = a.kind === 'withdraw' ? 'withdrawn' : 'replaced'
        old.endedBy = seq
      } else {
        const recipient = old.recipients.find((r) => r.task === taskId)
        if (recipient && a.kind === 'read')
          recipient.read = {
            by: actor.sessionUuid,
            seq,
            assignment: event.details.assignmentBefore as string,
          }
        if (recipient && a.kind === 'link') {
          review ??= db.prepare(`SELECT
            min(seq) FILTER (WHERE operation IN ('reopen','cancel') OR
              (operation='author_acceptance' AND json_extract(json,'$.details.decision')='rejected')) AS reset,
            min(seq) FILTER (WHERE operation='author_acceptance' AND
              json_extract(json,'$.details.decision')='accepted') AS accepted
            FROM events WHERE task_id=? AND seq>?`)
          const { reset, accepted } = review.get(raw.task_id!, a.proof) as Review
          recipient.work = {
            by: actor.sessionUuid,
            stage: a.stage,
            proof: a.proof,
            ...(reset
              ? { invalidated: reset }
              : accepted && a.stage === 'technical'
                ? { acceptedByOwner: accepted }
                : {}),
          }
        }
      }
    }
    if (a.kind === 'publish' || a.kind === 'replace') {
      versions.set(seq, {
        seq,
        source: taskId,
        at,
        sender: actor.sessionUuid,
        edition: a,
        recipients: a.to.map((task) => ({ task })),
        state: 'current',
        history: [seq],
      })
    }
  }
  return [...versions.values()]
}
export function addresses(records: Delivery[]) {
  const map = new Map<string, Delivery[]>()
  for (const d of records) {
    if (d.state !== 'current') continue
    for (const task of d.edition.to) {
      const entries = map.get(task) ?? []
      entries.push(d)
      map.set(task, entries)
    }
  }
  return map
}
export function notice(list: Delivery[] | undefined, task: string, assignment?: string) {
  if (!list?.length) return undefined
  const first =
    list.find(
      (x) => x.recipients.find((r) => r.task === task)?.read?.assignment !== assignment || !assignment,
    ) ?? list[0]!
  const recipient = first.recipients.find((r) => r.task === task)!
  const crop = (s: string) => Array.from(s).slice(0, 100).join('')
  return {
    count: list.length,
    seq: first.seq,
    source: first.source,
    next: crop(first.edition.next),
    seen: !!assignment && recipient.read?.assignment === assignment,
    more: 'handoff inbox',
  }
}
export function addressedTo(
  ev: NativeEvent,
  input: { task?: string; role?: string; me?: boolean },
  byId: Map<string, { role?: string; assignment?: { holder?: { sessionUuid?: string } } }>,
  actor?: { sessionUuid?: string },
) {
  if (ev.action !== 'handoff') return false
  const a = ev.details.address as Update
  return a.to.some((key) => {
    const target = byId.get(key)
    return (
      (input.task && input.task === key) ||
      (input.role && input.role === target?.role) ||
      (input.me && actor?.sessionUuid && actor.sessionUuid === target?.assignment?.holder?.sessionUuid)
    )
  })
}
