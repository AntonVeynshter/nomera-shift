import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { react } from '../../src/workers/client.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { lookCall } from '../../src/workers/link-look.mjs'
import { call } from '../../src/workers/link-protocol.mjs'
import { closure, decide } from '../../src/workers/look-decision.mjs'
import { put } from '../../src/workers/look-key.mjs'
import { addTask, answer, raise, say } from '../../src/workers/look.mjs'
import { ready, type Any } from './looks-setup.mts'

const ctx = createExecutionContext
async function room(t: TestContext) {
  const f = await ready(t), agent = await f.connect(), other = await f.connect(f.owl), p = f.profile()
  const read = async (id: string) => (await f.cli(['task', 'show', id])).task
  async function press(action: 'close' | 'restore', task: string, look?: string) {
    return decide(p, { do: action, task, look, revision: (await read(task)).revision })
  }
  return { ...f, agent, other, p, read, press }
}

test('closing a return suppresses stale work, including unsent notices, and restores the original response', async t => {
  const f = await room(t)
  const { task, look } = await f.agent('submit', { title: 'Lantern', after: 'p1.png' })
  answer(f.p, { look, choice: 'return', words: 'Use amber' }, 'page')
  say(f.p, task, 'Keep the frame')
  raise(f.p, task)
  await f.press('close', task, look)
  const reply = await f.agent('answers')
  assert.deepEqual(reply.items, [])
  assert.deepEqual(reply.wishes, [])
  assert.equal(reply.closed[0].task, task)
  assert.equal(reply.closed[0].state, 'closed by the person')
  assert.deepEqual(await f.agent('answers'), reply)
  assert.doesNotMatch(JSON.stringify(await f.other('answers')), /Lantern|amber|frame|closed/)
  assert.equal((await f.agent('list')).count, 0)
  assert.equal((await f.agent('list', { all: true })).items[0].state, 'closed by the person')
  assert.equal((await f.agent('show', { look })).state, 'closed by the person')
  assert.equal((await f.other('show', { look })).ok, false)
  const opening = JSON.stringify(react('codex', f.p, f.fox, { event: 'SessionStart', again: undefined, reason: undefined, tool: undefined, thing: undefined }, ctx()))
  assert.match(opening, /person closed/)
  assert.doesNotMatch(opening, /sent back|Use amber|Keep the frame|Waiting for an agent/)
  assert.equal(react('codex', f.p, f.fox, { event: 'UserPromptSubmit', again: undefined, reason: undefined, tool: undefined, thing: undefined }, ctx()), undefined)
  for (const agent of [f.agent, f.other]) assert.equal((await agent('next')).nothing, true)
  await f.press('restore', task, look)
  assert.equal((await f.agent('answers')).closed, undefined)
  const back = await f.agent('next')
  assert.equal(back.personSaid, 'Use amber')
  assert.equal(back.person[0].words, 'Keep the frame')
})

test('the holder hears about a closure even before a first picture, through both short and full interfaces', async t => {
  const f = await room(t), { task } = addTask(f.p, 'Level the path')
  assert.equal((await f.agent('next')).task, task)
  await f.press('close', task)
  const reply = await f.call('look', 'answers', {}, f.fox)
  assert.equal(reply.closed[0].task, task)
  const short = execFileSync(process.execPath, [resolve('bin/nomera-shift.mjs'), 'look', 'answers',
    '--agent', f.fox.name, '--agent-id', f.fox.sessionUuid], { cwd: f.root, encoding: 'utf8', windowsHide: true })
  assert.ok(Buffer.byteLength(short) <= 2048)
  assert.deepEqual(JSON.parse(short), reply)
  assert.deepEqual(await f.agent('answers'), reply)
  assert.equal((await f.other('answers')).closed, undefined)
  assert.equal((await f.agent('next')).nothing, true)
  assert.equal((await f.read(task)).state, 'cancelled')
})

test('only the author and current holder see a returned task close', async t => {
  const f = await room(t)
  const { task, look } = await f.agent('submit', { title: 'Bridge', after: 'p1.png' })
  answer(f.p, { look, choice: 'return', words: 'One more span' }, 'page')
  raise(f.p, task)
  assert.equal((await f.other('next')).task, task)
  await f.press('close', task, look)
  for (const agent of [f.agent, f.other]) assert.equal((await agent('answers')).closed[0].task, task)
  assert.equal((await f.call('look', 'answers', {}, f.owner)).closed, undefined)
})

test('a delayed link reply cannot claim closed work is still in progress', async t => {
  const f = await room(t), { task } = addTask(f.p, 'Brighten the stairs')
  const ask = (action: string, input: object): Promise<Any> => lookCall(f.p, f.fox, true,
    { client: undefined, ...call.parse({ action, input, client: { kind: 'codex', session: 'remote' } }) }, ctx())
  const next = { request: randomUUID() }, event = { event: 'SessionStart', request: randomUUID() }
  assert.equal((await ask('next', next)).task, task)
  assert.match(JSON.stringify(await ask('event', event)), /middle of/)
  await f.press('close', task)
  const retry = await ask('next', next)
  assert.deepEqual([retry.state, retry.replayed], ['closed by the person', true])
  assert.doesNotMatch(JSON.stringify(await ask('event', event)), /middle of/)
  assert.equal((await ask('answers', {})).closed[0].task, task)
  assert.equal((await ask('next', { request: randomUUID() })).nothing, true)
})

test('a previous page record cannot be mistaken for an ordinary cancellation by an older client', async t => {
  const f = await room(t), task = 'ordinary'
  await f.add(task, 'Check the fixtures')
  coordinate(f.p, true, ctx(), (db: DatabaseSync) => put(db, 'shift.look.closed.' + task,
    { task, action: 'earlier-decision', at: 1, holder: f.fox }))
  const cancelled = await f.cli(['task', 'close-as-not-relevant', task, '--reason', 'Covered elsewhere',
    '--revision', '1', '--unassigned', '--generation', '0', '--request-id', randomUUID()])
  assert.equal(cancelled.ok, true, JSON.stringify(cancelled))
  assert.equal(coordinate(f.p, false, ctx(), (db: DatabaseSync) => closure(db, task)), undefined)
  assert.equal((await f.agent('answers')).closed, undefined)
})
