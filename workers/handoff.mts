import { z } from 'zod'
import {
  check,
  guard,
  id,
  label,
  taskKey,
  text,
  native,
  type Actor,
  type NativeEvent,
  type Profile,
  type Task,
} from './core.mjs'
import { taskNotice } from './directive-view.mjs'
import type { Delivery, Update } from './addresses.mjs'

const seq = z.number().int().positive()
const report = {
  result: text,
  next: text,
  version: label.optional(),
  commit: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/i)
    .optional(),
  sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/i)
    .optional(),
  evidence: z.array(label).max(16).optional(),
  artifacts: z.array(label).max(16).optional(),
  durable: z.boolean().optional(),
}
const mutation = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('publish'), ...report, to: z.array(taskKey).min(1).max(32) }),
  z.strictObject({ kind: z.literal('replace'), previous: seq, ...report }),
  z.strictObject({ kind: z.literal('withdraw'), previous: seq, reason: text }),
  z.strictObject({ kind: z.literal('read'), previous: seq }),
  z.strictObject({ kind: z.literal('link'), previous: seq, proof: seq }),
])
type Fence = { actor: Actor; requestId: string; assignmentId: string | null }
type View = {
  deliveries: () => Delivery[]
  task: (key: string) => Task
  event: (n: number) => NativeEvent | undefined
}

// Invoked inside the native mutation snapshot after durable replay detection.
// Sender decisions and recipient receipts conflict with the source revision.
// A pointer never grants launch, task mutation or review rights.
export function planAddress(task: Task, input: unknown, ctx: Fence, view: View): Update {
  const a = mutation.parse(input)
  guard(a)
  check(/^handoff:[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,95}$/.test(ctx.requestId), 'INVALID_REQUEST_ID')
  if (a.kind === 'publish') {
    check(new Set(a.to).size === a.to.length && !a.to.includes(task.id), 'DUPLICATE_ADDRESS')
    for (const key of a.to) {
      const t = view.task(key)
      check(!['cancelled', 'completed', 'awaiting_author'].includes(t.state), 'RECIPIENT_CLOSED')
    }
    return a
  }
  const old = view.deliveries().find((x) => x.seq === a.previous)
  check(old && old.state === 'current', 'INACTIVE_HANDOFF')
  if (a.kind === 'replace' || a.kind === 'withdraw') {
    check(old.source === task.id, 'WRONG_SOURCE')
    return { ...a, to: old.edition.to }
  }
  const recipient = old.recipients.find((r) => r.task === task.id)
  check(recipient, 'NOT_ADDRESSED')
  view.task(old.source)
  if (a.kind === 'read') {
    check(recipient.read?.assignment !== ctx.assignmentId, 'ALREADY_READ')
    return { ...a, to: [old.source] }
  }
  const proof = view.event(a.proof)
  check(
    proof &&
      proof.seq === a.proof &&
      proof.taskId === task.id &&
      a.proof > old.seq &&
      proof.actor.sessionUuid === ctx.actor.sessionUuid &&
      proof.details.assignmentBefore === ctx.assignmentId,
    'WRONG_PROOF',
  )
  const observed = (proof.details.observation as { state?: string } | undefined)?.state
  const stage =
    proof.action === 'technical_acceptance'
      ? 'technical'
      : !['wait', 'resume'].includes(proof.action)
        ? null
        : observed === 'running'
          ? 'started'
          : observed === 'completed'
            ? 'completed'
            : null
  check(stage, 'WORK_NOT_CONFIRMED')
  check(!recipient.work || recipient.work.proof < proof.seq, 'STALE_PROOF')
  return { ...a, to: [old.source], stage }
}
const envelope = z.strictObject({
  request: id,
  task: taskKey,
  revision: seq,
  generation: z.number().int().nonnegative(),
  assignment: label.nullable(),
  data: z.record(z.string(), z.unknown()),
})
const list = z.strictObject({
  task: taskKey,
  after: seq.optional(),
  limit: z.number().int().min(1).max(32).default(8),
  history: z.boolean().default(false),
})
export function handoff(p: Profile, actor: Actor, action: string, value: unknown) {
  if (['inbox', 'outbox', 'show'].includes(action))
    return native(p, (store) => {
      const describe = (d: Delivery) => ({
        ...d,
        recipients: d.recipients.map((r) => {
          const card = store.getTask(r.task)
          return {
            ...r,
            available: d.state === 'current',
            taskState: card.state,
            holder: card.assignment?.holder.sessionUuid ?? null,
            expiresAt: card.assignment?.expiresAt,
            readOnCurrentAssignment: !!r.read && r.read.assignment === card.assignment?.id,
          }
        }),
      })
      if (action === 'show') {
        const query = z.strictObject({ seq }).parse(value)
        const item = store.handoffs().find((x) => x.seq === query.seq)
        check(item, 'HANDOFF_NOT_FOUND')
        return { item: describe(item) }
      }
      const query = list.parse(value)
      const task = store.getTask(query.task)
      const directives = taskNotice(store.directives(), actor, task)
      const matches = store
        .handoffs()
        .filter(
          (d) =>
            (query.history || d.state === 'current') &&
            (action === 'outbox' ? d.source === query.task : d.edition.to.includes(query.task)),
        )
      const rows = matches.filter((d) => d.seq > (query.after ?? 0))
      const items = rows.slice(0, query.limit)
      return {
        task: query.task,
        ...(directives && { directives }),
        total: matches.length,
        items: action === 'outbox' ? items.map(describe) : items,
        nextAfter: rows.length > items.length ? items.at(-1)!.seq : null,
      }
    })
  const a = envelope.parse(value)
  const input = mutation.parse({ ...a.data, kind: action })
  const requestId = 'handoff:' + a.request
  const { result, replayed } = native(
    p,
    (store) =>
      store.recordHandoff(
        a.task,
        input,
        {
          actor,
          requestId,
          expectedRevision: a.revision,
          assignmentId: a.assignment,
          assignmentGeneration: a.generation,
        },
        { includeOutcome: true },
      ),
    true,
    true,
  )
  return { requestId, seq: result.eventSeq, revision: result.revision, replayed }
}
