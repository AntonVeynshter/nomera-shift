import { z } from 'zod'
import { check, label } from './core.mjs'
import type { Card, Mark } from './look.mjs'
import { audio, variantName } from './look-variants.mjs'
import type { Translate } from './look-language.mjs'
import type { Choice } from './look-key.mjs'

const clean = (s: string) => s.normalize('NFC').toLowerCase()
export const points = z.array(label).min(1).max(6).refine(a => new Set(a.map(clean)).size === a.length)
export const reviewSchema = z.strictObject({
  decisions: z.array(z.strictObject({ point: label, good: z.boolean(), words: label.optional() })).min(1).max(6).optional(),
  keep: z.string().trim().min(1).max(500).regex(/^[^\p{Cc}]+$/u).optional(),
  follow: z.literal(true).optional(),
  variant: variantName.optional(),
})
export type Review = z.infer<typeof reviewSchema>

// The agent supplies labels only. Once the person has answered, the next card inherits
// unfinished points even if the agent leaves them out or replaces an unanswered card.
export function carry(last: Card | undefined, offered?: string[]) {
  // Reconsider the latest acceptance, preserving parts approved in earlier rounds.
  const prior = last?.reopened ? undefined : last?.answer?.review
  const kept = [...new Set([...(last?.kept ?? []), ...(prior?.keep ? [prior.keep] : []),
    ...(prior?.decisions ?? []).filter(d => d.good).map(d => d.point)])]
  const locked = new Set(kept.map(clean)), pending = new Map<string, string>()
  for (const point of [...(last?.points ?? []), ...(offered ?? [])]) {
    const key = clean(point)
    if (!locked.has(key) && !pending.has(key)) pending.set(key, point)
  }
  check(pending.size <= 6, 'TOO_MANY_POINTS')
  return { ...(pending.size && { points: [...pending.values()] }), ...(kept.length && { kept }) }
}

export function validateReview(c: Card, choice: Choice, review?: Review, words?: string, marks?: Mark[]) {
  const list = c.points ?? [], decisions = review?.decisions
  check(!marks?.some(m => m.point && !list.includes(m.point)), 'CHECK_POINTS')
  const sound = audio(c.after ?? c.variants?.[0]?.media)
  if (sound) check(!marks?.some(m => m.t === undefined || m.x || m.y || m.w || m.h), 'SOUND_MARKS')
  if (c.variants) {
    check(!decisions && !review?.keep && !review?.follow && (sound || !marks?.length), 'CHOOSE_VARIANT')
    if (choice === 'accept') check(c.variants.some(v => v.name === review?.variant), 'CHOOSE_VARIANT')
    else {
      check(!review?.variant, 'CHOOSE_VARIANT')
      check(words || marks?.length, 'WORDS_NEEDED')
    }
    return
  }
  check(!review?.variant, 'CHOOSE_VARIANT')
  if (review?.follow) {
    check(choice === 'accept' && !!words && !decisions?.some(d => !d.good), 'FOLLOW_WORDS')
    if (!decisions) return
  }
  if (list.length) {
    check(decisions && decisions.length === list.length &&
      decisions.every((d, i) => d.point === list[i]) && !review?.keep, 'CHECK_POINTS')
    check((choice === 'accept') === decisions.every(d => d.good), 'CHECK_POINTS')
  } else {
    check(!decisions && (!review || !!review.keep), 'CHECK_POINTS')
    check(choice !== 'return' || !!words || !!marks?.length, 'WORDS_NEEDED')
    check(sound || choice !== 'accept' || !(words || marks), 'WORDS_WITH_ACCEPT')
  }
}

export function guidance(review?: Review, tr?: Translate) {
  if (review?.variant) return 'Chosen: ' + review.variant
  const keep = review?.keep ? [review.keep] : [], change: string[] = []
  for (const d of review?.decisions ?? []) (d.good ? keep : change).push(d.point + (d.words ? ' (' + d.words + ')' : ''))
  if (tr) return [keep.length && tr('keepPoints', keep.join(', ')), change.length && tr('fixPoints', change.join(', '))].filter(Boolean).join('. ')
  return [keep.length && 'Keep unchanged: ' + keep.join(', '), change.length && 'Fix: ' + change.join(', ')].filter(Boolean).join('. ')
}
