import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { addTask, answer } from '../../src/workers/look.mjs'
import { put } from '../../src/workers/look-key.mjs'
import { timing } from '../../src/workers/look-timing.mjs'
import { ready } from './looks-setup.mts'

test('the real journal separates replacement submissions, returns and work starts', async t => {
  const { connect, profile, fox } = await ready(t)
  const read = () => coordinate(profile(), false, createExecutionContext(), timing)
  const empty = read()
  assert.deepEqual([empty.averageAttempts, empty.averageWaitMs, empty.averageLeadMs, empty.queueMs], [null, null, null, null])
  const tool = await connect(), request = addTask(profile(), 'Light the walkway')
  assert.equal((await tool('next')).task, request.task)
  const send = async (after: string) => tool('submit', { task: request.task, after })
  const a = await send('p1.png'), replace = await send('p2.png')
  assert.equal(a.attempt, 1)
  assert.equal(replace.attempt, 1)
  answer(profile(), { look: replace.look, choice: 'return', words: 'Dimmer' }, 'page')
  const returned = read()
  assert.equal(returned.answers, 1)
  assert.equal(returned.accepted, 0)
  assert.equal(returned.averageAttempts, null)
  assert.equal((await tool('next')).task, request.task)
  const b = await send('p3.png')
  assert.equal(b.attempt, 2)
  answer(profile(), { look: b.look, choice: 'accept' }, 'page')
  const separate = await tool('submit', { title: 'Light the walkway', after: 'p4.png' })
  answer(profile(), { look: separate.look, choice: 'accept' }, 'page')
  const stats = read()
  assert.deepEqual([stats.accepted, stats.firstPass, stats.averageAttempts, stats.answers], [2, 1, 1.5, 3])
  assert.equal(stats.leadSamples, 1)
  assert.ok(stats.averageLeadMs !== null && stats.averageLeadMs >= 0)
  assert.equal(stats.enough, false)
  assert.equal(stats.tasks.length, 2)
  const task = stats.tasks.find((r: { id: string | null }) => r.id === request.task)!
  assert.deepEqual([task.runs, task.attempts, task.submissions], [2, 2, 3])
  assert.equal(stats.agents.length, 1)
  const agent = stats.agents[0]!
  assert.deepEqual([agent.id, agent.name, agent.runs, agent.attempts, agent.submissions], [fox.sessionUuid, fox.name, 3, 3, 4])
  assert.deepEqual(read(), stats)
})

// A fixed clock for overlapping assignments, old projects and day boundaries.
const epoch = Date.UTC(2025, 3, 2, 12)
const stamp = (seconds: number) => epoch + seconds * 1000
const iso = (seconds: number) => new Date(stamp(seconds)).toISOString()
const who = (name: string) => ({ name, sessionUuid: randomUUID() })
function clock(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE task_meta(metadata_json TEXT);' +
    'CREATE TABLE events(seq INTEGER PRIMARY KEY,operation TEXT,json TEXT)')
  const owner = who('Person'), owl = who('Owl')
  put(db, 'shift.look.human', { id: owner.sessionUuid })
  function task(id: string, state: string, assignment?: object) {
    db.prepare('INSERT INTO task_meta VALUES(?)').run(JSON.stringify({ id, state, assignment, title: 'A pier', createdAt: iso(0) }))
  }
  function event(taskId: string, actor: object, action: string, seconds: number, details: object) {
    db.prepare('INSERT INTO events(operation,json) VALUES(?,?)').run(action, JSON.stringify({ taskId, actor, action, at: iso(seconds), details }))
  }
  return { db, task, event, owner, owl, read: () => timing(db, stamp(300000)) }
}

test('activity intervals overlap only once per agent and never include time waiting for a decision', t => {
  const { db, task, event, owl, owner, read } = clock(t)
  const first = { id: 'a', holder: owl, claimedAt: iso(5), renewedAt: iso(8) }
  task('a', 'completed', first)
  event('a', owl, 'claim', 5, { assignmentAfter: 'a' })
  event('a', owl, 'claim', 7, { continued: true, assignmentBefore: 'a', assignmentAfter: 'a' })
  event('a', owl, 'technical_acceptance', 20, { assignmentBefore: 'a', assignmentAfter: 'a' })
  event('a', owner, 'author_acceptance', 230, { assignmentBefore: 'a', assignmentAfter: 'a' })
  task('b', 'in_progress', { id: 'b', holder: owl, claimedAt: iso(11), renewedAt: iso(23) })
  put(db, 'shift.look.doing.' + owl.sessionUuid, { task: 'b', assignment: 'b', name: 'Owl', since: stamp(23), at: stamp(29) })
  task('c', 'in_progress', { id: 'c', holder: owl, claimedAt: iso(50) })
  const stats = read()
  assert.deepEqual(stats.tasks.map(r => [r.runs, r.ms]), [[1, 15000], [1, 18000], [1, null]])
  assert.equal(stats.agents[0]!.runs, 3)
  assert.equal(stats.agents[0]!.ms, 24000)
  assert.equal(stats.agents.length, 1)
})

test('handoff attributes each interval to its own holder, preserving separate agents with the same name', t => {
  const { task, event, owl, read } = clock(t)
  const second = who('Owl')
  task('one', 'in_progress', { id: 'new', holder: second, claimedAt: iso(20), renewedAt: iso(25) })
  event('one', owl, 'transfer', 20, { assignmentBefore: 'old', assignmentAfter: 'new',
    previousAssignment: { id: 'old', holder: owl, claimedAt: iso(10) } })
  const stats = read()
  assert.equal(stats.tasks[0]!.runs, 2)
  assert.equal(stats.tasks[0]!.ms, 15000)
  assert.equal(stats.agents.length, 2)
  assert.equal(stats.agents.find(r => r.id === owl.sessionUuid)!.ms, 10000)
  assert.equal(stats.agents.find(r => r.id === second.sessionUuid)!.ms, 5000)
})

test('daily queue totals, measured decision times and request times use different sample sizes', t => {
  const { db, task, event, owner, owl, read } = clock(t)
  for (const [i, offset] of [0, 100, 172800].entries()) {
    const id = 'task' + i, look = 'card' + i
    task(id, 'completed')
    event(id, i ? owner : owl, 'create', offset, {})
    put(db, 'shift.look.card.' + look, { task: id, look, by: owl, attempt: 1, at: stamp(offset + 10),
      answer: { choice: 'accept', at: stamp(offset + 20 + i * 10) } })
  }
  put(db, 'shift.wait.2025-04-02', { at: stamp(42), ms: 3100 })
  put(db, 'shift.wait.2025-04-03', { at: stamp(86442), ms: 900 })
  put(db, 'shift.wait.2025-04-04', { at: stamp(172842), ms: -12 })
  const stats = read()
  assert.equal(stats.enough, true)
  assert.deepEqual([stats.answers, stats.averageWaitMs], [3, 20000])
  assert.deepEqual([stats.leadSamples, stats.averageLeadMs], [2, 35000])
  assert.deepEqual([stats.queueDays, stats.queueMs], [2, 4000])
  assert.equal(stats.agents[0]!.ms, null)
  assert.equal(stats.agents[0]!.runs, 0)
})
