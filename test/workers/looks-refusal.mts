import assert from 'node:assert/strict'
import { sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { createKey, signedText } from '../../src/workers/look-key.mjs'
import { page } from './looks-close.mts'

test('only a signed refusal dismisses this exact suggestion without answering the waiting card', async t => {
  const f = await page(t), key = join(f.parent, 'refusal.key')
  createKey(f.profile(), key, createExecutionContext())
  const { task, look } = await f.agent('submit', { title: 'Rocks', after: 'p1.png' })
  const input = { task, reason: 'The path is clear' }
  assert.equal((await f.agent('suggest', input)).state, 'suggested')
  const item = f.see().waiting[0]!, proposal = item.proposal!
  assert.equal(proposal.by, f.fox.name)
  assert.equal(proposal.reason, input.reason)
  const detail = async () => await (await fetch(f.web.url + '/task?task=' + task)).json() as {proposal?: typeof proposal}
  assert.deepEqual((await detail()).proposal, proposal)
  const dismiss = { ...await f.press(task, 'dismiss'), proposal: proposal.id }
  const bytes = Buffer.from(signedText(item.taskToken!, 'dismiss', '', [], { proposal: proposal.id }))
  const signature = sign(null, bytes, readFileSync(key)).toString('base64url')
  assert.equal((await f.post(dismiss)).ok, false)
  assert.equal((await f.post({ ...dismiss, proposal: '0'.repeat(64), signature })).ok, false)
  assert.equal((await f.post({ ...dismiss, signature })).ok, true)
  assert.equal((await detail()).proposal, undefined)
  assert.equal((await f.agent('suggest', { task, reason: 'The PATH is clear!' })).state, 'declined')
  assert.equal((await f.agent('suggest', { task, reason: 'A new route is open' })).state, 'suggested')
  assert.equal((await f.post({ ...dismiss, signature })).replayed, true)
  assert.equal(f.see().waiting[0]!.look, look)
  assert.equal(f.see().waiting[0]!.proposal?.reason, 'A new route is open')
})
