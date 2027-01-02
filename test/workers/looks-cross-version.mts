// A project can contain cards from older clients and ordinary tasks from the CLI.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { createKey } from '../../src/workers/look-key.mjs'
import { test } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { taskStoreOptions } from '../../src/profile-composition.mjs'
import { openStore } from '../../src/store.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { detail } from '../../src/workers/look-overview.mjs'
import { addTask, answer } from '../../src/workers/look.mjs'
import { ready } from './looks-setup.mts'

test('a first attempt replaced by 0.3.0 accepts the points still shown on the page', async t => {
  const f = await ready(t), agent = await f.connect(), p = f.profile()
  const points = ['Light', 'Boat']
  const first = await agent('submit', { title: 'Pier', after: 'p1.png', points })
  assert.equal(first.ok, true, JSON.stringify(first))
  const changed = await agent('submit', { task: first.task, after: 'p2.png' })
  assert.equal(changed.attempt, 1, JSON.stringify(changed))
  assert.notEqual(changed.look, first.look)
  // The old client saves the replacement without the two newer fields.
  coordinate(p, true, createExecutionContext(), (db: DatabaseSync) => {
    const update = db.prepare("UPDATE meta SET value=json_remove(value,'$.points','$.kept') WHERE key=?")
    assert.equal(update.run('shift.look.card.' + changed.look).changes, 1)
  })
  const waiting = f.see().waiting[0]!
  assert.equal(waiting.look, changed.look)
  assert.deepEqual(waiting.points, points)
  const review = { decisions: points.map(point => ({ point, good: true })) }
  assert.equal(answer(p, { look: changed.look, choice: 'accept', review }, 'page').state, 'accepted')
  assert.equal(f.see().waiting.length, 0)
})

test('an accepted title cannot stand in for the same picture on a different task with that ID', async t => {
  const f = await ready(t), agent = await f.connect(), p = f.profile(), id = 'gate'
  const first = await agent('submit', { title: id, after: 'p1.png' })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.notEqual(first.task, id)
  assert.equal(answer(p, { look: first.look, choice: 'accept' }, 'page').state, 'accepted')
  const store = openStore({ ...taskStoreOptions(p), initialize: false, authorize: () => true })
  assert.ok('claimTask' in store)
  try {
    store.createTask({ id, title: 'Inspect gate', source: 'look', nextAction: 'Inspect gate',
      acceptance: { criterion: { type: 'manual', description: 'Inspect the picture.' }, requiresAuthorAcceptance: true } },
    { actor: f.owner, requestId: randomUUID() })
  } finally { store.close() }
  const later = await agent('submit', { task: id, after: 'p1.png' })
  assert.equal(later.state, 'waits for the person', JSON.stringify(later))
  assert.equal(later.task, id)
  assert.notEqual(later.look, first.look)
  assert.equal(f.see().waiting[0]!.look, later.look)
  const state = coordinate(p, false, createExecutionContext(), (db: DatabaseSync) =>
    db.prepare('SELECT state FROM task_meta WHERE task_id=?').get(id)?.state)
  assert.equal(state, 'awaiting_author')
})

test('task details credit the actual author even when an agent passes --source person', async t => {
  const f = await ready(t), p = f.profile()
  const real = addTask(p, 'A request from the page')
  const created = await f.cli(['task', 'create', '--id', 'other', '--title', 'Agent request',
    '--acceptance', 'No regressions', '--role', 'developer', '--request-id', randomUUID(), '--source', 'person'], f.fox)
  assert.equal(created.ok, true, JSON.stringify(created))
  const read = (id: string) => coordinate(p, false, createExecutionContext(), (db: DatabaseSync, now: number) => detail(db, now, '/r', id, p))
  assert.equal(read(real.task)?.requested, 'You')
  assert.equal(read('other')?.requested, f.fox.name)
})

test('enabling signature checks during a decision rolls the whole unsigned write back', async t => {
  const f = await ready(t), agent = await f.connect(), p = f.profile()
  const { task, look } = await agent('submit', { title: 'Review the door', after: 'p1.png' })
  // Enable the key as soon as the picture is read, between signature
  // validation and the native author decision. Use an ordinary project key.
  let enabled = false
  const changing = new Proxy(p, {
    get(target, prop, receiver) {
      if (prop === 'privateRoot' && !enabled) {
        enabled = true
        createKey(p, join(f.parent, 'demo.key'), createExecutionContext())
      }
      return Reflect.get(target, prop, receiver)
    },
  })
  const input = { look, choice: 'accept' as const, words: 'Add a window', review: { follow: true as const } }
  assert.throws(() => answer(changing, input, 'page'), /OWNER_KEY_INACTIVE/)
  assert.equal(enabled, true)
  coordinate(p, false, createExecutionContext(), (db: DatabaseSync) => {
    assert.equal(db.prepare('SELECT state FROM task_meta WHERE task_id=?').get(task)?.state, 'awaiting_author')
    assert.equal(db.prepare("SELECT count(*) AS n FROM task_meta WHERE task_id LIKE 'follow-%'").get()?.n, 0)
  })
  assert.equal(f.see().waiting[0]?.look, look)
  assert.throws(() => answer(p, input, 'page'), /SIGNATURE_REQUIRED/)
})
