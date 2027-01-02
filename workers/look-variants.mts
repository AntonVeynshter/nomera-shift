import { z } from 'zod'
import { check, type Profile } from './core.mjs'
import { keep, type Made, type Media } from './look-media.mjs'

export const variantName = z.string().trim().min(1).max(40).regex(/^[^\p{Cc}]+$/u)
export const options = z.array(z.strictObject({ name: variantName, file: z.string().min(1).max(1024) }))
  .min(2).max(4).refine(items => new Set(items.map(i => i.name.normalize('NFC').toLowerCase())).size === items.length)
export type Variant = { name: string; media: Media }
export type ArrivedVariant = { name: string; media: Media & { made: Made } }
export const audio = (m?: Media) => !!m?.mime.startsWith('audio/')

export function alternatives(p: Profile, ctx: object, inputs: z.infer<typeof options> | undefined,
  sent?: ArrivedVariant[], cwd?: string, external?: boolean) {
  if (!inputs) return
  if (sent) check(sent.length === inputs.length, 'CHECK_VARIANTS')
  const seen = new Set<string>()
  const rows = inputs.map(({ name, file }, i) => {
    if (sent) check(sent[i]?.name === name, 'CHECK_VARIANTS')
    const { digest, mime, bytes, made } = sent ? sent[i]!.media : keep(p, file, ctx, cwd, external)
    check(!seen.has(digest), 'SAME_VARIANT')
    seen.add(digest)
    return { name, media: { digest, mime, bytes }, made }
  })
  check(rows.every(row => audio(row.media) === audio(rows[0]!.media)), 'MIXED_MEDIA')
  return rows
}
