// An interruption between native commits must leave one resumable submission.
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { taskStoreOptions } from '../../src/profile-composition.mjs'
import { openStore } from '../../src/store.mjs'
import { digest, sha } from '../../src/workers/core.mjs'
import { addTask } from '../../src/workers/look.mjs'
import { call } from '../../src/workers/link-protocol.mjs'
import { lookCall } from '../../src/workers/link-look.mjs'
import { handIn } from '../../src/workers/look-far.mjs'
import { dot, ready, type Any } from './looks-setup.mts'

type Call = ReturnType<typeof call.parse>

async function project(t: TestContext) {
  const f = await ready(t), root = join(f.parent, 'second')
  mkdirSync(root)
  writeFileSync(join(root, 'first.png'), dot(65))
  writeFileSync(join(root, 'second.png'), dot(93))
  const request = 'send-once', title = 'Light on the pier'
  let frame: Call
  const host = (args: Call) => lookCall(f.profile(), f.fox, true, { ...args, client: args.client }, createExecutionContext())
  const send = (change: object = {}) => handIn(async (raw: unknown) => {
    const packet = call.parse(raw)
    if (packet.action === 'submit') frame = packet
    return host(packet)
  }, { request, title, after: 'first.png', points: ['Lamp'], ...change }, { root }) as Promise<Any>
  const db = new DatabaseSync(f.profile().dbPath)
  f.beforeCleanup.add(() => db.close())
  const rows = () => db.prepare('SELECT task_id,state FROM task_meta ORDER BY task_id').all().map(row => [row.task_id, row.state])
  const events = () => db.prepare('SELECT operation FROM events WHERE task_id IS NOT NULL ORDER BY seq').all().map(row => row.operation)
  const pending = () => db.prepare("SELECT key FROM meta WHERE key LIKE 'shift.look.start.%'").all().length
  async function interrupt(stage: 'claim' | 'finish', change: object = {}) {
    // The failed native transaction must roll back its task row and all its
    // metadata. Earlier transactions are real and remain on disk for retry.
    db.exec("CREATE TRIGGER stop_send BEFORE INSERT ON events WHEN NEW.operation='" + stage +
      "' BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END")
    try { assert.equal((await send(change)).ok, false) }
    finally { db.exec('DROP TRIGGER stop_send') }
    assert.equal(f.see().waiting.length, 0)
    assert.equal(rows().length, 1)
    assert.equal(pending(), 1)
    assert.deepEqual(events(), stage === 'claim' ? ['create'] : ['create', 'claim'])
    return String(rows()[0]![0])
  }
  return { ...f, db, send, repeat: () => host(frame) as Promise<Any>, interrupt, rows, events, pending }
}

for (const stage of ['claim', 'finish'] as const) {
  test('the original linked submission resumes after an interrupted ' + stage, async t => {
    const f = await project(t), id = await f.interrupt(stage)
    assert.deepEqual(f.rows(), [[id, stage === 'claim' ? 'open' : 'in_progress']])
    for (const change of [{ after: 'second.png' }, { points: ['Boat'] }, { title: 'Other' }])
      assert.equal((await f.send(change)).error.code, 'REQUEST_CONFLICT')
    // A restarted client may have lost its request number. The same task
    // cannot quietly become a different review while it has no card yet.
    for (const change of [{ points: ['Boat'] }, { note: 'Other note' }])
      assert.equal((await f.send({ request: 'different', ...change })).error.code, 'REQUEST_CONFLICT')
    if (stage === 'finish') {
      assert.equal((await f.send({ request: 'other', after: 'second.png' })).error.code, 'WHICH_TASK')
    }
    const result = await f.send()
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.deepEqual([result.task, result.attempt], [id, 1])
    const again = await f.send()
    assert.deepEqual([again.task, again.look, again.replayed], [id, result.look, true])
    assert.deepEqual(f.rows(), [[id, 'awaiting_author']])
    assert.deepEqual(f.events(), ['create', 'claim', 'finish'])
    assert.equal(f.pending(), 0)
    const page = f.see()
    assert.equal(page.waiting.length, 1)
    assert.deepEqual(page.waiting[0]!.points, ['Lamp'])
  })
}

test('an older interrupted link can use its journal when the client has lost the request number', async t => {
  const f = await project(t)
  const id = await f.interrupt('finish', { points: undefined })
  // An older project contains only the task, native claim and linked request.
  f.db.exec("DELETE FROM meta WHERE key LIKE 'shift.look.start.%'")
  f.db.prepare("UPDATE meta SET value=json_remove(json_set(value,'$.at',?),'$.stage') WHERE key LIKE 'shift.link.done.%'").run(Date.now())
  assert.equal((await f.repeat()).error.code, 'STILL_RUNNING')
  f.db.exec("UPDATE meta SET value=json_set(value,'$.at',0) WHERE key LIKE 'shift.link.done.%'")
  assert.equal((await f.send({ points: ['Different'] })).error.code, 'REQUEST_CONFLICT')
  const result = await f.send({ request: 'after-restart', points: undefined })
  assert.equal(result.task, id, JSON.stringify(result))
  assert.equal(result.ok, true)
  assert.deepEqual(f.events(), ['create', 'claim', 'finish'])
  assert.equal(f.see().waiting.length, 1)
})

test('an interrupted submission never takes a live assignment from another agent', async t => {
  const f = await project(t), id = await f.interrupt('claim')
  const other = await f.connect(f.owl)
  assert.equal((await other('next')).task, id)
  assert.equal((await f.send()).error.code, 'TASK_HELD_BY_ANOTHER')
  assert.equal((await other('next')).task, id)
  assert.deepEqual(f.rows(), [[id, 'in_progress']])
  assert.deepEqual(f.events(), ['create', 'claim'])
  assert.equal(f.see().waiting.length, 0)
})

test('a matching generated name alone does not prove a pending submission', async t => {
  const f = await project(t), p = f.profile(), title = 'Light on the pier'
  const id = 'show-' + digest([p.projectId, f.fox.sessionUuid.toLowerCase(), title, undefined, sha(dot(65))]).slice(0, 12)
  const store = openStore({ ...taskStoreOptions(p), initialize: false, authorize: () => true })
  assert.ok('claimTask' in store)
  try {
    store.createTask({ id, title, source: 'look', nextAction: title, acceptance: 'Check the lamp' },
      { actor: f.fox, requestId: 'ordinary' })
  } finally { store.close() }
  const agent = await f.connect()
  assert.equal((await agent('next')).task, id)
  assert.equal((await f.send()).error.code, 'WHICH_TASK')
  assert.deepEqual(f.rows(), [[id, 'in_progress']])
  assert.equal(f.see().waiting.length, 0)
})

test('another assignment still requires an explicit task and remains untouched', async t => {
  const f = await project(t), id = await f.interrupt('finish'), p = f.profile()
  const other = addTask(p, 'Inspect the boat').task
  const store = openStore({ ...taskStoreOptions(p), initialize: false, authorize: () => true })
  assert.ok('claimTask' in store)
  try {
    const task = store.getTask(other)
    store.claimTask(other, {}, { actor: f.fox, requestId: 'another-claim', expectedRevision: task.revision,
      assignmentId: null, assignmentGeneration: task.assignmentGeneration })
  } finally { store.close() }
  assert.equal((await f.send()).error.code, 'WHICH_TASK')
  assert.equal(f.see().waiting.length, 0)
  const result = await f.send({ request: 'explicit', task: id })
  assert.equal(result.task, id, JSON.stringify(result))
  assert.deepEqual(f.rows().find(row => row[0] === other), [other, 'in_progress'])
  assert.deepEqual(f.rows().find(row => row[0] === id), [id, 'awaiting_author'])
  assert.equal(f.see().waiting.length, 1)
})
