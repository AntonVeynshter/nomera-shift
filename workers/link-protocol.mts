import { z } from 'zod'

// Both entry points send exactly one versioned operation to a fixed host.
const tasks = ['brief', 'claim', 'report', 'arrive', 'directives', 'inbox', 'relay', 'respond', 'note'] as const
// What a shared page needs. Accepting, returning and rules are not here, so no request can name them.
export const lookOperations = ['next', 'submit', 'list', 'show', 'turn', 'rules', 'send', 'answers', 'doing', 'suggest', 'take', 'renew', 'release', 'queue'] as const
// Used by the client program itself: pieces of pictures, client hooks and a first check of the link.
const inner = ['picture', 'event', 'about'] as const
export const operation = z.enum([...tasks, ...lookOperations, ...inner])
export const offered = [...tasks, ...lookOperations]
export const isLook = (c: Call) => !(tasks as readonly string[]).includes(c.action) || (c.action === 'note' && !('line' in c.input))
export const alias = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/)
export const project = z.string().min(1).max(128).regex(/^[^\p{Cc}]+$/u)
// Several sessions on one computer share its grant. Each gets its own name under it, never one of the host's.
const caller = z.strictObject({ kind: z.enum(['claude', 'codex']), session: z.string().min(1).max(200).regex(/^[^\p{Cc}]+$/u) })
export type Caller = z.infer<typeof caller>
export const call = z.strictObject({
  action: operation,
  input: z.record(z.string(), z.unknown()).default({}),
  client: caller.optional(),
})
export const packet = call.extend({ v: z.literal(1), project })
export type Call = z.infer<typeof call>
export type Reply = { ok: boolean } & Record<string, unknown>
export const maxInput = 32768
// Only pieces of pictures are larger. They go into a file and never into a conversation.
export const piece = 512 * 1024
export const maxPiece = 720 * 1024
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
export function decode(s: string, limit = maxInput) {
  if (!s.endsWith('\n') || /[\r\n]/.test(s.slice(0, -1)) || Buffer.byteLength(s) > limit)
    throw new Error('Invalid frame')
  return JSON.parse(s) as unknown
}
// The only files that travel back: copies with the person's marks, by the name the host gave them.
export const markedName = /^marked-[0-9a-f]{16}\.(?:jpg|png)$/
export const command = 'shift-link-v1'
