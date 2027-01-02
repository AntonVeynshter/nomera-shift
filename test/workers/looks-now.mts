import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { person, put } from '../../src/workers/look-key.mjs'
import { active, doing } from '../../src/workers/look-now.mjs'
import { addTask, say } from '../../src/workers/look.mjs'
import { use } from '../../src/workers/look-turns.mjs'
import { ready } from './looks-setup.mts'

async function room(t: TestContext) {
  const f = await ready(t)
  const read = () => coordinate(f.profile(), false, createExecutionContext(), active)
  const write = (actor: typeof f.fox, body: object) =>
    coordinate(f.profile(), true, createExecutionContext(), (db: DatabaseSync, now: number) => doing(db, now, actor, body))
  return { ...f, read, write }
}

test('Now shows the holder and current progress, only while the same assignment lasts', async t => {
  const { profile, read, write, fox, owl, connect } = await room(t)
  assert.deepEqual(read(), [])
  const { task } = addTask(profile(), 'Close the gate')
  const call = await connect()
  assert.throws(() => write(fox, { text: 'Not yet', task }), /TAKE_THE_TASK_FIRST/)
  assert.equal((await call('next')).task, task)
  assert.equal((await call('note', { task, text: 'Moving the hinge' })).ok, true)
  assert.equal(read()[0]?.doing, 'Moving the hinge')
  assert.equal(read()[0]?.machine, undefined)
  assert.throws(() => write(owl, { task, text: 'Not my task' }), /TASK_HELD_BY_ANOTHER/)
  assert.throws(() => write(fox, { text: 'Hidden', task, answer: 'accept' }))
  assert.throws(() => write(fox, { text: 'Hidden', task, rule: 'always' }))
  assert.throws(() => write(fox, { text: 'Not here', task: 'gone' }), /TASK_NOT_FOUND/)
  write(fox, { text: 'Checking the handle', machine: 'Studio' })
  const rows = read(), line = rows[0]!
  assert.equal(rows.length, 1)
  assert.equal(line.task, task)
  assert.equal(line.title, 'Close the gate')
  assert.equal(line.who, 'Fox')
  assert.equal(line.machine, 'Studio')
  assert.equal(line.doing, 'Checking the handle')
  assert.ok(line.seen && line.since && line.since <= line.seen)
  assert.deepEqual(read(), rows)
  assert.equal((await call('note', { task, text: 'Which hand?', ask: true })).ok, true)
  assert.equal(read()[0]?.stuck, 'Which hand?')
  say(profile(), task, 'Left')
  assert.equal(read()[0]?.stuck, undefined)
  assert.equal((await call('submit', { task, after: 'p1.png' })).ok, true)
  assert.deepEqual(read(), [])
  assert.throws(() => write(fox, { task, text: 'Late' }), /TASK_FINISHED/)
})

test('Now combines a queue, a heartbeat and one report without listing the person or exposing identifiers', async t => {
  const { profile, read, write, fox, owl } = await room(t)
  const ctx = createExecutionContext
  const by = coordinate(profile(), true, ctx(), (db: DatabaseSync, now: number) => {
    put(db, 'shift.look.seen.' + owl.sessionUuid, { name: owl.name, at: now })
    put(db, 'shift.look.seen.' + randomUUID(), { name: 'Past', at: now - 86400000 })
    return person(db, profile())
  })
  assert.equal(use(profile(), fox, 'Editor', 'Checking the map', ctx()).ok, true)
  assert.equal(use(profile(), owl, 'Editor', 'Building', ctx()).ok, false)
  assert.equal(use(profile(), by, 'Editor', 'Checking', ctx(), { person: true }).ok, false)
  write(owl, { text: 'Checking ' + randomUUID() + ' material', machine: 'Desk' })
  const rows = read()
  assert.equal(rows.length, 2)
  assert.equal(rows.find((r: { who: string }) => r.who === 'Fox')?.doing, 'Checking the map')
  const bird = rows.find((r: { who: string }) => r.who === 'Owl')!
  assert.equal(bird.machine, 'Desk')
  assert.equal(bird.doing, 'Checking material')
  assert.equal(bird.waiting, 'Editor (2 in line)')
  assert.doesNotMatch(JSON.stringify(rows), /[a-f0-9]{8}-[a-f0-9]{4}|Person|Past/i)
  assert.deepEqual(read(), rows)
})

test('Now follows one current assignment, not a previous report after a change of holder', () => {
  const db = new DatabaseSync(':memory:'), now = Date.now()
  try {
    db.exec('CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE tasks(id TEXT PRIMARY KEY, json TEXT);' +
      'CREATE TABLE task_meta(task_id TEXT PRIMARY KEY, title TEXT, state TEXT, priority INTEGER, created_ms INTEGER, metadata_json TEXT);' +
      'CREATE TABLE task_dependencies(task_id TEXT, dependency_id TEXT); CREATE TABLE task_comments(task_id TEXT, ordinal INTEGER, json TEXT)')
    const actor = { name: 'Swan', sessionUuid: randomUUID() }, other = { name: 'Goose', sessionUuid: randomUUID() }
    const task = { id: 'key', title: 'Key', state: 'in_progress', dependencies: ['door'], assignment: {
      id: randomUUID(), holder: actor, expiresAt: new Date(now + 60000).toISOString(), claimedAt: new Date(now).toISOString(),
    } }
    db.prepare('INSERT INTO task_meta VALUES (?,?,?,?,?,?)').run('key', 'Key', task.state, 1, now, JSON.stringify(task))
    db.prepare('INSERT INTO task_meta VALUES (?,?,?,?,?,?)').run('door','Door','open', 1, now, '{}')
    db.prepare('INSERT INTO task_dependencies VALUES (?,?)').run('key','door')
    doing(db, now, actor, { task: 'key', text: 'Changing the key', machine: 'Workbench' })
    assert.equal(active(db,now)[0]?.waiting, 'Door')
    task.assignment.holder = other
    task.assignment.id = randomUUID()
    db.prepare("UPDATE task_meta SET metadata_json=? WHERE task_id='key'").run(JSON.stringify(task))
    assert.deepEqual(active(db, now).map((row: { who: string }) => row.who), ['Goose'])
    task.assignment.holder = actor
    task.assignment.id = randomUUID()
    db.prepare("UPDATE task_meta SET metadata_json=? WHERE task_id='key'").run(JSON.stringify(task))
    assert.equal(active(db, now)[0]?.doing, undefined)
    assert.equal(active(db, now)[0]?.machine, undefined)
    assert.equal(active(db, now + 60001)[0]?.stuck, 'No longer confirmed')
    put(db, 'shift.look.seen.' + actor.sessionUuid, { at: now + 60000, name: actor.name, ended: true })
    assert.equal(active(db, now + 3600000)[0]?.seen, now + 60000)
    assert.deepEqual(active(db, now + 8 * 86400000), [])
  } finally { db.close() }
})
