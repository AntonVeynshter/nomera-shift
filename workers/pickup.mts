// Keep optional dependencies lazy for projects without memory.
import { createRequire } from 'node:module'
import type { Actor, Profile, Store, Task } from './core.mjs'
const load = createRequire(import.meta.url)
type Response = {
  scope?: string; id?: string
  ok?: boolean; replayed?: boolean; operation?: string; target?: { id?: string }
  task?: { id?: string; selectionReason?: { action?: string } }
  selection?: { action?: string; taskId?: string }
}
type Fits = (v: object) => boolean
type Wire = { content: { text: string }[]; isError?: boolean }

export function sampleWork(p: Profile, actor: Actor, source: Response) {
  try {
    if (!actor || source.ok === false || source.replayed || !p?.root) return
    const id = source.target?.id ?? source.task?.id ?? (source.scope === 'task' ? source.id : undefined)
    if (!id) return
    const { capture } = load('./recovery.mjs') as typeof import('./recovery.mjs')
    return capture(p, actor, id)
  } catch { return 'SNAPSHOT_FAILED' }
}

export function withObservation(body:object, status:string|undefined, fits:Fits) {
  if(!status)return body
  const result={...body,worktreeStatus:status}
  if(fits(result))return result
  if('scope' in body && body.scope==='task'){
    // Keep the task, restrictions, work, verification, blockers and next action intact.
    // Reclaim space only from absent optional fields on a full task brief.
    const short: Record<string,unknown>={...result}
    for(const field of ['lastNote','role','resource','lastConfirmed']) {
      if(short[field]!==null)continue
      delete short[field]
      if(fits(short))return short
    }
  }
  return body
}

function enrich(p: Profile, actor: Actor, source: Response, body: Response, fits: Fits) {
  if (!actor || !body.ok || body.replayed || source.replayed) return body
  const selection = source.selection ?? source.task?.selectionReason
  const id = ['claim', 'renew', 'takeover', 'role-join', 'edit'].includes(source.operation ?? '')
    ? source.target?.id : selection?.action === 'continue' ? source.task?.id ?? source.selection?.taskId : undefined
  if (!id || !p) return body
  const memory = enabled(p) && source.operation !== 'edit'
  if (!memory && !['renew', 'edit'].includes(source.operation ?? '') && selection?.action !== 'continue') return body
  const { native } = load('./core.mjs') as typeof import('./core.mjs')
  const { taskNotice, compact } = load('./directive-view.mjs') as typeof import('./directive-view.mjs')
  const { t, notice, repeat } = native(p, store => {
    const t = store.getTask(id)
    const orders = store.directives()
    let repeat
    try {
      const { repeatAdvice } = load('./stalls.mjs') as typeof import('./stalls.mjs')
      repeat = repeatAdvice(p, store, actor, t, orders)
    } catch { /* An optional observation cannot invalidate a committed response. */ }
    return { t, notice: taskNotice(orders, actor, t), repeat }
  })
  if (t.assignment?.holder?.sessionUuid !== actor.sessionUuid) return body
  let result: object = body
  if (notice?.status === 'active' && !('directives' in body)) {
    const full = { ...body, directives: notice }
    const short = { ...body, directives: compact(notice) }
    if (!fits(short) && !fits(full)) return body
    result = fits(full) ? full : short
  }
  if (repeat && fits({ ...result, repeat })) result = { ...result, repeat }
  if (!memory) return result
  try {
    const { candidates, deliver } = load('./hint-delivery.mjs') as typeof import('./hint-delivery.mjs')
    return deliver(p, actor, id, candidates(p, t), result, fits)
  } catch { return result }
}
const enabled = (p?: Profile) => (p?.knowledge as { enabled?: boolean })?.enabled === true
function delivery(p: Profile, actor: Actor, value: object, fits: Fits) {
  if (!actor || !p) return value
  try {
    const { ordinary } = load('./directive-receipts.mjs') as typeof import('./directive-receipts.mjs')
    return ordinary(p, actor, value, fits)
  } catch { return value }
}
export function pickupLine(p: Profile, actor: Actor, source: Response, output: string, reading = false) {
  if (!p || !reading && !(source.operation || source.selection || source.task?.selectionReason)) return output
  try {
    const body = JSON.parse(output) as Response
    const fits = (v: object) => Buffer.byteLength(JSON.stringify(v) + '\n') <= 1792
    // A personal task recommendation must not launch Git or save a checkout.
    // Holder briefs and actual work still sample the worktree.
    const advisory=reading && source.selection!==undefined
    const status=body.ok && !body.replayed && !advisory ? sampleWork(p,actor,reading ? body : source) : undefined
    const base = enrich(p, actor, source, body, fits)
    // Native mutation receipts must match an exact replay, even after the checkout changes.
    const observed=source.operation || body.operation ? base : withObservation(base,status,fits)
    const response = reading || 'directives' in base ? delivery(p, actor, observed, fits) : observed
    return response === body ? output : JSON.stringify(response) + '\n'
  } catch { return output }
}
export function pickupWire(p: Profile, actor: Actor, response: Wire, fits: (r: Wire) => boolean, reading = false) {
  if (!p || response.isError) return response
  try {
    const body = JSON.parse(response.content[0]!.text) as Response
    const encode = (v: object) => ({ ...response, content: [{ ...response.content[0]!, text: JSON.stringify(v) }] })
    const accepts = (v: object) => fits(encode(v))
    const status=sampleWork(p,actor,body)
    const base = reading ? body : enrich(p, actor, body, body, accepts)
    const observed=body.operation ? base : withObservation(base,status,accepts)
    const value = reading || ('directives' in base && body.operation) ? delivery(p, actor, observed, accepts) : observed
    return value === body ? response : encode(value)
  } catch { return response }
}

// Keep selection and optional observations in the same read transaction. The
// request owns the selector object. No store, profile or full card goes on the wire.
type Orders = import('./directive-view.mjs').Current[]
type Signals = ReturnType<typeof import('./stall-samples.mjs').nextSignals>
type Choice = { task: Task | null; selection?: { action: string } }
type Collect = (store: Store, choice: Choice, orders: Orders, signals: (task?: Task) => Signals) => void
const observers = new WeakMap<object, Collect>()

export function observeNext(query: object, ...args: Parameters<Collect>) {
  observers.get(query)?.(...args)
}

export function nextPickup(p: Profile, actor: Actor) {
  let messages = false
  let held: Task | undefined
  let repeat: object | undefined
  const collect: Collect = (store, choice, orders, read) => {
    const task = choice.selection?.action === 'continue' ? choice.task : null
    const signals = read(task ?? undefined)
    messages = orders.length > 0 || signals.relay
    if (!task || task.assignment?.holder.sessionUuid !== actor.sessionUuid) return
    held = task
    try {
      const { repeatAdvice } = load('./stalls.mjs') as typeof import('./stalls.mjs')
      repeat = repeatAdvice(p, store, actor, task, orders, signals.counts)
    } catch { /* Optional evidence cannot invalidate the selected task. */ }
  }
  return {
    select<T>(query: object, read: () => T) {
      observers.set(query, collect)
      try { return read() } finally { observers.delete(query) }
    },
    present(response: Wire, fits: (r: Wire) => boolean) {
      if (response.isError || (!messages && !held)) return response
      try {
        const body = JSON.parse(response.content[0]!.text) as Response
        const encode = (v: object) => ({ ...response, content: [{ ...response.content[0]!, text: JSON.stringify(v) }] })
        const accepts = (v: object) => fits(encode(v))
        let result: object = body
        if (held && body.task?.id === held.id && body.selection?.action === 'continue') {
          // Advisory selection uses the existing snapshot, without a recovery write.
          if (repeat && accepts({ ...body, repeat })) result = { ...body, repeat }
          if (enabled(p)) {
            try {
              const { candidates, deliver } = load('./hint-delivery.mjs') as typeof import('./hint-delivery.mjs')
              result = deliver(p, actor, held.id, candidates(p, held), result, accepts)
            } catch { /* Keep selection, restrictions and delivery on a hint failure. */ }
          }
        }
        if (messages) result = delivery(p, actor, result, accepts)
        return result === body ? response : encode(result)
      } catch { return response }
    },
  }
}
