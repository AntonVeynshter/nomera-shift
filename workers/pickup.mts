// Keep optional dependencies lazy for projects without memory.
import { createRequire } from 'node:module'
import type { Actor, Profile } from './core.mjs'
const load = createRequire(import.meta.url)
type Response = {
  ok?: boolean; replayed?: boolean; operation?: string; target?: { id?: string }
  task?: { id?: string; selectionReason?: { action?: string } }
  selection?: { action?: string; taskId?: string }
}
type Fits = (v: object) => boolean
type Wire = { content: { text: string }[]; isError?: boolean }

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
export function pickupLine(p: Profile, actor: Actor, source: Response, output: string) {
  if (!p || !(source.operation || source.selection || source.task?.selectionReason)) return output
  try {
    const body = JSON.parse(output) as Response
    const value = enrich(p, actor, source, body, v => Buffer.byteLength(JSON.stringify(v) + '\n') <= 1792)
    return value === body ? output : JSON.stringify(value) + '\n'
  } catch { return output }
}
export function pickupWire(p: Profile, actor: Actor, response: Wire, fits: (r: Wire) => boolean) {
  if (!p || response.isError) return response
  try {
    const body = JSON.parse(response.content[0]!.text) as Response
    const encode = (v: object) => ({ ...response, content: [{ ...response.content[0]!, text: JSON.stringify(v) }] })
    const value = enrich(p, actor, body, body, v => fits(encode(v)))
    return value === body ? response : encode(value)
  } catch { return response }
}
