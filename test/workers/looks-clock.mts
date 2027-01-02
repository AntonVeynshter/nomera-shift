import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { inspect } from '../../src/workers/look-honest.mjs'
import { store } from '../../src/workers/look-media.mjs'
import { dot, ready } from './looks-setup.mts'

test('file clock rounding preserves evidence of two edits around a picture', async t => {
  const { profile, fox } = await ready(t)
  const p = profile(), after = store(p, dot(165)), saved = Date.now() - 15000
  const examine = (first: number, last = 2400, touched = 0) => inspect(p, fox, createExecutionContext(), {
    task: 'lamp', after, made: { saved, touched: saved + touched },
    edits: [{ path: 'lamp.ts', at: saved + last, times: [saved + first, saved + last] }],
  })
  for (const skew of [-10, 0, 0.1, 3, 10, 15.6, 16])
    assert.throws(() => examine(skew), /PICTURE_BEFORE_LAST_CHANGE/)
  // A genuinely later first edit, a recent copy and an ambiguous edit do
  // not establish that the work changed on both sides of the picture.
  assert.doesNotThrow(() => examine(45))
  assert.doesNotThrow(() => examine(0, 2400, 2300))
  assert.doesNotThrow(() => examine(4, 1950))
})
