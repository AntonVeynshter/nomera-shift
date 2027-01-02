import assert from 'node:assert/strict'
import { createPrivateKey, sign } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { answer, card } from '../../src/workers/look.mjs'
import { openPage } from '../../src/workers/look-app.mjs'
import { createKey } from '../../src/workers/look-key.mjs'
import { where } from '../../src/workers/look-media.mjs'
import { ready } from './looks-setup.mts'

const points = ['Light', 'Boat']
const mixed = { decisions: [
  { point: 'Light', good: true, words: 'Keep the glow' },
  { point: 'Boat', good: false, words: 'Farther away' },
] }
const done = { decisions: points.map(point => ({ point, good: true })) }
const mark = { x: 0.1, y: 0.2, w: 0.3, h: 0.4, words: 'Move it here', point: 'Boat' }

async function project(t: TestContext) {
  const f = await ready(t), agent = await f.connect()
  const web = await openPage(f.profile()), { origin, hostname } = new URL(web.url)
  f.beforeCleanup.add(web.close)
  assert.equal(hostname, '127.0.0.1')
  const post = async (body: object) => {
    const response = await fetch(web.url + '/do', {
      method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body),
    })
    assert.equal(response.status, 200)
    return await response.json() as { ok: boolean; say?: string }
  }
  const saved = (id: string) => coordinate(f.profile(), false, createExecutionContext(), (db: Parameters<typeof card>[0]) => card(db, id)!)
  const state = async (task: string) => (await f.cli(['task', 'show', task])).task.state
  return { ...f, agent, post, saved, state }
}

test('the person can keep one point and mark another, including across a replacement picture', async t => {
  const { agent, post, see, state, saved, call, fox } = await project(t)
  const sent = await call('look', 'submit', { title: 'Pier', points, after: 'p1.png' }, fox)
  assert.deepEqual(see().waiting[0]!.points, points)
  const mixedReply = { do: 'return', look: sent.look, review: mixed, words: 'Try again', marks: [mark] }
  assert.equal((await post(mixedReply)).ok, true)
  assert.equal((await post(mixedReply)).ok, true)
  assert.equal((await post({ ...mixedReply, review: { decisions: [
    { point: 'Light', good: false, words: 'Darker' }, mixed.decisions[1],
  ] } })).ok, false)
  assert.equal(await state(sent.task), 'open')
  assert.deepEqual(saved(sent.look).answer?.marks, [mark])
  const next = await agent('next')
  assert.equal(next.task, sent.task)
  for (const word of ['Light', 'Boat', 'Farther away', 'Try again']) assert.ok(next.personSaid.includes(word), next.personSaid)
  assert.ok(Buffer.byteLength(JSON.stringify(next)) <= 2048)
  const second = await agent('submit', { task: sent.task, after: 'p2.png' })
  assert.equal(second.attempt, 2)
  assert.deepEqual(see().waiting[0]!.points, ['Boat'])
  const newer = await agent('submit', { task: sent.task, after: 'p3.png' })
  assert.equal(newer.attempt, 2)
  const waiting = see().waiting[0]!
  assert.match(waiting.kept!.join(' '), /Light/)
  assert.deepEqual(waiting.points, ['Boat'])
  const yes = { do: 'accept', review: { decisions: [{ point: 'Boat', good: true }] } }
  assert.equal((await post({ ...yes, look: second.look })).ok, false)
  assert.equal((await post({ ...yes, look: newer.look })).ok, true)
  assert.equal(await state(sent.task), 'completed')
  assert.equal(see().waiting.length, 0)
})

test('only the person can decide and the answer must match the points on the card', async t => {
  const { agent, post, connect, owl, call, fox, see, saved } = await project(t)
  const input = { title: 'Pier', after: 'p1.png' }
  for (const bad of [[], [''], ['  '], ['Light', 'Light'], ['a', 'b', 'c', 'd', 'e', 'f', 'g'], [{ point: 'Light', good: true }]])
    assert.equal((await agent('submit', { ...input, points: bad })).ok, false)
  for (const extra of [{ kept: ['Light'] }, { review: done }, { answer: { choice: 'accept' } }])
    assert.equal((await agent('submit', { ...input, points, ...extra })).ok, false)
  assert.equal(see().waiting.length, 0)
  const sent = await agent('submit', { ...input, points }), other = await connect(owl)
  for (const action of ['accept', 'return', 'rule']) {
    assert.equal((await agent(action, { look: sent.look, review: done })).error.code, 'PERSON_ONLY')
    assert.equal((await call('look', action, { look: sent.look, review: done }, fox)).error.code, 'PERSON_ONLY')
  }
  assert.equal((await other('submit', { task: sent.task, after: 'p2.png', points })).error.code, 'TASK_HELD_BY_ANOTHER')
  const request = { do: 'accept', look: sent.look }
  for (const decisions of [[], done.decisions.slice(0, 1), [...done.decisions].reverse(),
    [done.decisions[0], done.decisions[0]], [done.decisions[0], { point: 'Fog', good: true }], mixed.decisions])
    assert.equal((await post({ ...request, review: { decisions } })).ok, false)
  assert.equal((await post({ ...request, do: 'return', review: mixed, marks: [{ ...mark, point: 'Fog' }] })).ok, false)
  assert.equal(saved(sent.look).answer, undefined)
  assert.equal((await post({ ...request, review: done })).ok, true)
  const six = ['a', 'b', 'c', 'd', 'e', 'f']
  assert.equal((await agent('submit', { ...input, title: 'Six details', points: six })).ok, true)
  assert.deepEqual(see().waiting[0]!.points, six)
})

test('without points, what to keep and what to change travel together', async t => {
  const { agent, post, see, state } = await project(t)
  const sent = await agent('submit', { title: 'Pier', after: 'p1.png' })
  const review = { keep: 'Soft shadows' }
  assert.equal((await post({ do: 'return', look: sent.look, words: 'Move the boat', review })).ok, true)
  const next = await agent('next')
  assert.match(next.personSaid, /Soft shadows/)
  assert.match(next.personSaid, /Move the boat/)
  const again = await agent('submit', { task: sent.task, after: 'p2.png' })
  assert.match(see().waiting[0]!.kept!.join(' '), /Soft shadows/)
  assert.equal((await post({ do: 'accept', look: again.look, review: { keep: 'New position' } })).ok, true)
  assert.equal(await state(sent.task), 'completed')
})

test('accepting and asking for more links exactly one new task even after a lost reply', async t => {
  const { agent, post, see, state, saved } = await project(t)
  const sent = await agent('submit', { title: 'Pier', after: 'p1.png', points })
  const request = { do: 'accept', look: sent.look, review: { follow: true } }
  assert.equal((await post(request)).ok, false)
  const words = 'Add a row of posts'
  assert.equal((await post({ ...request, words })).ok, true)
  assert.equal((await post({ ...request, words })).ok, true)
  assert.equal((await post({ ...request, words: 'Something else' })).ok, false)
  const id = saved(sent.look).answer?.followUp
  assert.ok(id && id !== sent.task)
  assert.equal(await state(sent.task), 'completed')
  assert.equal(await state(id), 'open')
  assert.deepEqual(see().work.map((w: { task: string; title: string }) => [w.task, w.title]), [[id, words]])
  assert.equal((await agent('next')).task, id)
})

test('two opposing answers arriving together leave one decision and a matching task', async t => {
  const { agent, post, saved, state } = await project(t)
  const { look, task } = await agent('submit', { title: 'Pier', points, after: 'p1.png' })
  const [yes, no] = await Promise.all([
    post({ do: 'accept', look, review: done }),
    post({ do: 'return', look, review: mixed }),
  ])
  assert.notEqual(yes.ok, no.ok)
  assert.equal(saved(look).answer?.choice, yes.ok ? 'accept' : 'return')
  assert.equal(await state(task), yes.ok ? 'completed' : 'open')
})

test('a damaged stored picture blocks the whole answer before creating a follow-up', async t => {
  const { agent, profile, post, saved, state, see } = await project(t)
  const { look, task } = await agent('submit', { title: 'Pier', points, after: 'p1.png' })
  const file = where(profile(), saved(look).after!), original = readFileSync(file)
  writeFileSync(file, original.subarray(0, 12))
  assert.equal((await post({ do: 'accept', look, review: { follow: true }, words: 'Add fog' })).ok, false)
  assert.equal(saved(look).answer, undefined)
  assert.equal(await state(task), 'awaiting_author')
  assert.equal(see().work.length, 0)
  writeFileSync(file, original)
  assert.equal((await post({ do: 'accept', look, review: done })).ok, true)
})

test('the signature covers the decisions and each mark assignment while old signatures still work', async t => {
  const { agent, post, profile, parent, see } = await project(t)
  const { look, task } = await agent('submit', { title: 'Pier', after: 'p1.png', points })
  const { file } = createKey(profile(), join(parent, 'review.pem'), createExecutionContext())
  const key = createPrivateKey(readFileSync(file))
  const by = (data: unknown[]) => sign(null, Buffer.from(JSON.stringify(data)), key).toString('base64url')
  const token = see().waiting[0]!.token!, words = 'Please revise'
  const reply = { do: 'return', look, words, review: mixed, marks: [mark] }
  const signature = by([token, 'return', words, [mark], mixed])
  assert.equal((await post(reply)).ok, false)
  assert.equal((await post({ ...reply, signature: by([token, 'return', words, [mark]]) })).ok, false)
  assert.equal((await post({ ...reply, signature, marks: [{ ...mark, point: 'Light' }] })).ok, false)
  assert.equal((await post({ ...reply, signature, review: { decisions: [
    { ...mixed.decisions[0], words: 'Keep the colour' }, mixed.decisions[1],
  ] } })).ok, false)
  assert.equal((await post({ ...reply, signature })).ok, true)
  await agent('next')
  const again = await agent('submit', { task, after: 'p2.png' })
  const approved = { decisions: [{ point: 'Boat', good: true }] }
  assert.equal((await post({ do: 'accept', look: again.look, review: approved,
    signature: by([see().waiting[0]!.token, 'accept', '', [], approved]) })).ok, true)
  const old = await agent('submit', { title: 'Old format', after: 'p3.png' })
  const legacy = by([see().waiting[0]!.token, 'accept', ''])
  assert.equal(answer(profile(), { look: old.look, choice: 'accept', signature: legacy }, 'page').state, 'accepted')
})
