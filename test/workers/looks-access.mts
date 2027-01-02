import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { openStore } from '../../src/store.mjs'
import { taskStoreOptions } from '../../src/profile-composition.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { createKey } from '../../src/workers/look-key.mjs'
import { addTask, answer } from '../../src/workers/look.mjs'
import { call } from '../../src/workers/link-protocol.mjs'
import { ready } from './looks-setup.mts'

async function room(t: TestContext) {
  const f = await ready(t), agent = await f.connect(), full = await f.mcp(f.fox)
  const read = async (id: string) => (await f.cli(['task', 'show', id], f.fox)).task
  const attempt = async (id: string, operation = 'close-as-not-relevant') => {
    const task = await read(id), fence = {
      taskId: id, expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.generation ?? 0, requestId: randomUUID(), reason: 'Done already',
    }
    const result = await f.cli(['task', operation, id, '--reason', fence.reason, '--request-id', randomUUID(),
      '--revision', String(fence.expectedRevision), '--generation', String(fence.assignmentGeneration),
      ...(fence.assignmentId ? ['--assignment', fence.assignmentId] : ['--unassigned'])], f.fox)
    const other = await full('shift_tasks_' + operation.replaceAll('-', '_'), fence)
    for (const r of [result, other]) {
      assert.equal(r.ok, false, JSON.stringify(r))
      assert.equal(r.error?.code ?? r.code, 'NOT_AUTHORIZED', JSON.stringify(r))
    }
    const after = await read(id)
    assert.equal(after.state, task.state)
    assert.equal(after.revision, task.revision)
  }
  return { ...f, agent, full, attempt, read }
}

test('even a holder cannot cancel a human request or a shown task through either task interface', async t => {
  const f = await room(t), p = f.profile()
  const { task } = addTask(p, 'Move the landing')
  await f.attempt(task)
  assert.equal((await f.agent('next')).task, task)
  await f.attempt(task)
  const sent = await f.agent('submit', { task, after: 'p1.png' })
  await f.attempt(task)
  await f.attempt(task, 'reopen')
  answer(p, { look: sent.look, choice: 'return', words: 'One step higher' }, 'page')
  await f.attempt(task)
  const own = await f.agent('submit', { new: true, title: 'Lamp', after: 'p2.png' })
  await f.attempt(own.task)
  answer(p, { look: own.look, choice: 'accept' }, 'page')
  await f.attempt(own.task, 'reopen')
  for (const action of ['close-as-not-relevant', 'cancel', 'close', 'reopen', 'accept', 'return', 'rule'])
    assert.equal(call.safeParse({ action, input: { task } }).success, false)
})

test('old requests stay protected after a source edit and a forged source label is an ordinary task', async t => {
  const f = await room(t), p = f.profile()
  const { task } = addTask(p, 'Trim the hedge')
  coordinate(p, true, createExecutionContext(), (db: DatabaseSync) => {
    db.prepare('DELETE FROM meta WHERE key=?').run('shift.look.requested.' + task)
  })
  const edit = await f.cli(['task', 'edit', task, '--revision', '1', '--request-id', randomUUID(),
    '--changes', JSON.stringify({ source: 'other' })], f.fox)
  assert.equal(edit.ok, true, JSON.stringify(edit))
  await f.attempt(task)
  await f.add('other', 'Technical cleanup', 'developer', ['--source', 'person'])
  const result = await f.cli(['task', 'close-as-not-relevant', 'other', '--revision', '1', '--request-id', randomUUID(),
    '--generation', '0', '--unassigned', '--reason', 'Already cleaned'], f.fox)
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal((await f.read('other')).state, 'cancelled')
})

test('a configured author session cannot bypass the signing key on a shown task', async t => {
  const f = await room(t), p = f.profile()
  const { task } = await f.agent('submit', { title: 'Door handle', after: 'p1.png' })
  // A broad task hook alone cannot make an unlisted agent an author.
  const store = openStore({ ...taskStoreOptions(p), initialize: false, authorize: () => true })
  assert.ok('recordAuthorAcceptance' in store)
  try {
    const row = store.getTask(task)
    assert.throws(() => store.recordAuthorAcceptance(task, { decision: 'accepted', evidence: 'verbal' }, {
      actor: f.fox, requestId: randomUUID(), expectedRevision: row.revision, assignmentId: row.assignment.id,
      assignmentGeneration: row.assignmentGeneration,
    }), { code: 'NOT_AUTHORIZED' })
  } finally { store.close() }
  f.config.acceptance.authorSessionIds = [f.fox.sessionUuid]
  f.update()
  createKey(p, join(f.parent, 'test.key'), createExecutionContext())
  const card = await f.read(task)
  for (const decision of ['accepted', 'rejected']) {
    const r = await f.cli(['task', 'author-accept', task, '--decision', decision, '--evidence', 'verbal',
      '--revision', String(card.revision), '--assignment', card.assignment.id, '--generation', String(card.generation),
      '--request-id', randomUUID()], f.fox)
    assert.equal(r.error?.code ?? r.code, 'NOT_AUTHORIZED', JSON.stringify(r))
  }
  assert.equal(f.see().waiting.length, 1)
})
