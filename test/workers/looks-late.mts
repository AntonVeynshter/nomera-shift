import assert from 'node:assert/strict'
import { test } from 'node:test'
import { addTask } from '../../src/workers/look.mjs'
import { page } from './looks-close.mts'

test('late work goes to one separate card even after retries, acceptance and restoration', async t => {
  const f = await page(t), other = await f.connect(f.owl)
  const { task } = addTask(f.profile(), 'Hang the bell')
  assert.equal((await f.agent('next')).task, task)
  assert.ok((await f.post(await f.press(task))).ok)
  const closed = (await f.row(task)).closed
  assert.ok(closed)
  const data = { task, before: 'p1.png', after: 'p2.png', points: ['Paint', 'Rope'] }
  assert.equal((await other('submit', data)).ok, false)
  assert.equal(f.see().waiting.length, 0)
  const result = await f.agent('submit', data)
  assert.ok(result.look, JSON.stringify(result))
  assert.notEqual(result.task, task)
  const late = f.see().waiting[0]!
  assert.equal(late.late?.task, task)
  assert.equal(late.late?.at, closed)
  assert.deepEqual(late.points, data.points)
  assert.ok(late.before && late.after)
  assert.equal((await f.agent('submit', data)).look, result.look)
  assert.equal((await f.list()).tasks.length, 2)
  assert.equal(f.see().waiting.length, 1)
  assert.equal((await f.row(task)).state, 'Cancelled')
  assert.equal((await f.agent('next')).nothing, true)
  const review = { decisions: data.points.map(point => ({ point, good: true })) }
  assert.ok((await f.post({ do: 'accept', look: result.look, review })).ok)
  assert.equal((await f.row(task)).state, 'Cancelled')
  assert.ok((await f.post(await f.press(task, 'restore'))).ok)
  const replay = await f.agent('submit', data)
  assert.equal(replay.state, 'accepted')
  assert.equal(replay.task, result.task)
  assert.equal(f.see().waiting.length, 0)
  assert.equal((await f.list()).tasks.length, 2)
})

test('old pictures of a cancelled return never ask the agent to work again', async t => {
  const f = await page(t), other = await f.connect(f.owl)
  const old = { title: 'Bell build', after: 'p1.png' }
  const { task, look } = await f.agent('submit', old)
  assert.ok((await f.post({ do: 'return', look, words: 'Raise the roof' })).ok)
  assert.ok((await f.post(await f.press(task))).ok)
  for (const original of [old, { task, after: old.after }]) {
    const replay = await f.agent('submit', original)
    assert.equal(replay.state, 'closed by the person')
  }
  assert.equal(f.see().waiting.length, 0)
  const data = { task, after: 'p3.png' }
  assert.equal((await other('submit', data)).ok, false)
  const receipt = await f.agent('submit', data)
  assert.equal(receipt.look, f.see().waiting[0]!.look)
  assert.equal(f.see().waiting[0]!.late?.task, task)
  assert.equal((await f.row(task)).state, 'Cancelled')
  assert.ok((await f.post(await f.press(task, 'restore'))).ok)
  assert.equal((await f.agent('next')).personSaid, 'Raise the roof')
})

test('closing as a replacement arrives preserves the new picture under either ordering', async t => {
  const f = await page(t)
  const { task } = await f.agent('submit', { title: 'Footbridge', after: 'p1.png' })
  const close = await f.press(task), data = { task, after: 'p2.png' }
  const [decision, result] = await Promise.all([f.post(close), f.agent('submit', data)])
  const current = f.see().waiting
  assert.equal(current.length, 1)
  assert.equal(current[0]!.look, result.look, JSON.stringify(result))
  if (decision.ok) {
    assert.equal((await f.row(task)).state, 'Cancelled')
    assert.notEqual(task, result.task)
    assert.equal(current[0]!.late?.task, task)
  } else {
    assert.equal(task, result.task)
    assert.equal(current[0]!.late, undefined)
  }
  assert.equal((await f.agent('submit', data)).look, result.look)
  assert.equal(f.see().waiting.length, 1)
})

test('merely proposing a close gives no right to submit as the person who was working', async t => {
  const f = await page(t), { task } = addTask(f.profile(), 'Use a wooden frame')
  assert.equal((await f.agent('suggest', { task, reason: 'Done in the workshop' })).state, 'suggested')
  assert.ok((await f.post(await f.press(task))).ok)
  assert.equal((await f.agent('answers')).closed[0].task, task)
  assert.equal((await f.agent('submit', { task, after: 'p1.png' })).ok, false)
  assert.equal(f.see().waiting.length, 0)
})
