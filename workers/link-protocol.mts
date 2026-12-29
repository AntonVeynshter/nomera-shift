import { z } from 'zod'

// Both entry points send exactly one versioned operation to a fixed host.
export const operation = z.enum(['brief', 'claim', 'report', 'arrive', 'directives', 'inbox', 'relay', 'respond', 'note'])
export const alias = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/)
export const project = z.string().min(1).max(128).regex(/^[^\p{Cc}]+$/u)
export const call = z.strictObject({
  action: operation,
  input: z.record(z.string(), z.unknown()).default({}),
})
export const packet = call.extend({ v: z.literal(1), project })
export type Call = z.infer<typeof call>
export type Reply = { ok: boolean } & Record<string, unknown>
export const maxInput = 32768
export const fail = (code: string, next = 'Stop. Check the project and your grant with its owner.') =>
  ({ ok: false, error: { code }, next })
export const uncertain = () => fail('LINK_UNAVAILABLE',
  'Stop. No local fallback. A write may have committed. Retry identical input with the same request ID.')
export function fits(value: object) {
  // Reserve space for the actual escaped text, the RPC ID, SDK metadata and LF.
  return Buffer.byteLength(JSON.stringify(JSON.stringify(value))) <= 1550
}
export function line(value: object) {
  return JSON.stringify(value) + '\n'
}
export function decode(s: string) {
  if (!s.endsWith('\n') || /[\r\n]/.test(s.slice(0, -1)) || Buffer.byteLength(s) > maxInput)
    throw new Error('Invalid frame')
  return JSON.parse(s) as unknown
}
export const command = 'shift-link-v1'
