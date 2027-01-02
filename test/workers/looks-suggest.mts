import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { lookCall } from '../../src/workers/link-look.mjs'
import { call } from '../../src/workers/link-protocol.mjs'
import { dismissSuggestion, suggestion } from '../../src/workers/look-suggest.mjs'
import { addTask, answer } from '../../src/workers/look.mjs'
import { ready } from './looks-setup.mts'

const ctx = createExecutionContext

test('a short suggestion has one identity, no lease, and a durable refusal shared with MCP and other sessions', async t => {
  const f = await ready(t), agent = await f.connect(), p = f.profile()
  const { task } = addTask(p, 'Cover the well'), reason = 'The cover was fitted.'
  const read = () => coordinate(p, false, ctx(), (db: DatabaseSync) => suggestion(db, task))
  const refuse = (id: string) => coordinate(p, true, ctx(), (db: DatabaseSync) => dismissSuggestion(db, task, id))
  const before = (await f.cli(['task', 'show', task])).task
  const result = execFileSync(process.execPath, [resolve('bin/nomera-shift.mjs'), 'look', 'suggest', task, reason,
    '--agent', f.fox.name, '--agent-id', f.fox.sessionUuid], { cwd: f.root, encoding: 'utf8', windowsHide: true })
  assert.ok(Buffer.byteLength(result) <= 2048)
  const first = JSON.parse(result)
  assert.equal(first.state, 'suggested', result)
  const saved = read()!
  assert.equal(saved.reason, reason)
  assert.deepEqual(saved.by, f.fox)
  const replay = await agent('suggest', { task, reason })
  assert.equal(replay.replayed, true)
  assert.deepEqual(read(), saved)
  const changed = { task, reason: 'A new path avoids the well' }
  assert.equal((await agent('suggest', changed)).error.code, 'SUGGESTION_PENDING')
  assert.throws(() => refuse('stale'), /TASK_MOVED_ON/)
  refuse(saved.id)
  assert.equal(read(), undefined)
  const again = await f.call('look', 'suggest', { task, reason: 'THE COVER  was fitted!' }, f.owl)
  assert.equal(again.state, 'declined')
  assert.equal(read(), undefined)
  assert.equal((await agent('suggest', changed)).state, 'suggested')
  refuse(saved.id)
  assert.equal(read()?.reason, changed.reason)
  const after = (await f.cli(['task', 'show', task])).task
  assert.deepEqual([after.state, after.revision, after.assignment], [before.state, before.revision, before.assignment])
})

test('only the right worker can suggest on assigned work and a new submission retires an old suggestion', async t => {
  const f = await ready(t), agent = await f.connect(), other = await f.connect(f.owl), p = f.profile()
  const { task } = addTask(p, 'Light the trail')
  assert.equal((await agent('next')).task, task)
  const data = { task, reason: 'Daylight is enough' }
  assert.equal((await other('suggest', data)).error.code, 'TASK_HELD_BY_ANOTHER')
  const read = () => coordinate(p, false, ctx(), (db: DatabaseSync) => suggestion(db, task))
  for (const bad of [{ ...data, reason: ' ' }, { ...data, reason: 'x'.repeat(501) }, { ...data, close: true }, { ...data, actor: f.owl }])
    assert.equal((await agent('suggest', bad)).ok, false)
  assert.equal(read(), undefined)
  assert.equal((await agent('suggest', data)).state, 'suggested')
  const sent = await agent('submit', { task, after: 'p1.png' })
  assert.equal(sent.state, 'waits for the person')
  assert.equal(read(), undefined)
  assert.equal((await agent('suggest', data)).state, 'suggested')
  assert.ok(read())
  answer(p, { look: sent.look, choice: 'accept' }, 'page')
  assert.equal(read(), undefined)
  assert.equal((await agent('suggest', data)).error.code, 'TASK_FINISHED')
  for (const action of ['close', 'derive', 'restore', 'batch', 'dismiss', 'rule', 'accept', 'return']) {
    assert.equal((await agent(action, data)).error.code, 'PERSON_ONLY')
    assert.equal((await f.call('look', action, data, f.fox)).error.code, 'PERSON_ONLY')
    assert.equal(call.safeParse({ action, input: data }).success, false)
  }
})

test('a linked read grant cannot propose, a work grant can retry, neither can decide', async t => {
  const f = await ready(t), p = f.profile(), { task } = addTask(p, 'Measure a gap')
  const action = 'suggest', input = { task, reason: 'The measurements are in the report', request: randomUUID() }
  const offer = (work: boolean) => lookCall(p, f.fox, work, { client: undefined, ...call.parse({ action, input }) }, ctx())
  assert.equal((await offer(false)).ok, false)
  assert.equal((await offer(true)).state, 'suggested')
  assert.equal((await offer(true)).replayed, true)
  const entry = coordinate(p, false, ctx(), (db: DatabaseSync) => suggestion(db, task))
  assert.equal(entry?.reason, input.reason)
  assert.equal((await f.cli(['task', 'show', task])).task.state, 'open')
})

test('cleanup skips protected duplicates without blocking a normal cancellation in the same batch', async t => {
  const f = await ready(t)
  f.config.cleanup = { ownerSessionIds: [f.owner.sessionUuid] }
  f.update()
  const p = f.profile()
  const wishes = [addTask(p, 'Colour the roof'), addTask(p, 'Colour the roof')]
  await f.add('technical-a', 'Refresh the index')
  await f.add('technical-b', 'Refresh the index')
  const preview = await f.call('cleanup', 'scan', { request: randomUUID() })
  assert.equal(preview.counts.duplicate, 2, JSON.stringify(preview))
  const result = await f.call('cleanup', 'close', { scan: preview.scan, group: 'duplicate', yes: true, request: randomUUID() })
  assert.deepEqual([result.changed, result.skipped, result.first?.code], [1, 1, 'NOT_AUTHORIZED'], JSON.stringify(result))
  for (const wish of wishes) assert.equal((await f.cli(['task', 'show', wish.task])).task.state, 'open')
})
