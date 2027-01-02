import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { put } from '../../src/workers/look-key.mjs'
import { timing } from '../../src/workers/look-timing.mjs'

const task = 'ask-12345678', original = 'look-0000000000000001'
const at = (seconds: number) => Date.UTC(2026, 3, 10, 12) + seconds * 1000
const actor = (name: string) => ({ name, sessionUuid: randomUUID() })
function project(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE task_meta(metadata_json TEXT);' +
    'CREATE TABLE events(seq INTEGER PRIMARY KEY,operation TEXT,json TEXT)')
  const owner = actor('Person'), fox = actor('Fox'), owl = actor('Owl')
  put(db, 'shift.look.human', { id: owner.sessionUuid })
  const card = (look: string, fields: object) => put(db, 'shift.look.card.' + look, { task, look, ...fields })
  const event = (action: string, by: object, seconds: number, details: object) =>
    db.prepare('INSERT INTO events(operation,json) VALUES(?,?)').run(action, JSON.stringify({
      taskId: task, actor: by, action, at: new Date(at(seconds)).toISOString(), details,
    }))
  function state(state: string) {
    db.prepare('INSERT OR REPLACE INTO task_meta(rowid,metadata_json) VALUES(1,?)').run(
      JSON.stringify({ id: task, title: 'Bridge', state }))
  }
  const first = { by: fox, attempt: 1, at: at(20), answer: { choice: 'accept', at: at(40) } }
  event('create', owner, 0, {})
  event('claim', fox, 10, { assignmentAfter: 'first' })
  event('technical_acceptance', fox, 20, { assignmentBefore: 'first' })
  event('author_acceptance', owner, 40, { assignmentBefore: 'first' })
  card(original, first)
  state('completed')
  return { owner, owl, first, event, card, state, read: () => timing(db, at(600)) }
}

test('reopening keeps the old review and separates new work from waiting and replacing a submission', t => {
  const { owner, owl, first, event, card, state, read } = project(t)
  const before = read()
  assert.deepEqual([before.accepted, before.firstPass, before.leadSamples, before.averageLeadMs], [1, 1, 1, 40000])
  card(original, { ...first, reopened: { by: owner.sessionUuid, words: 'Move the light', at: at(80) } })
  event('reopen', owner, 80, { assignmentBefore: 'first' })
  state('open')
  const open = read()
  assert.deepEqual([open.answers, open.averageWaitMs, open.accepted, open.leadSamples, open.averageAttempts], [1, 20000, 0, 0, null])
  assert.equal(open.tasks[0]!.ms, 10000)
  // Even a native completion without another reviewed submission cannot revive the old acceptance.
  state('completed')
  assert.equal(read().accepted, 0)
  event('claim', owl, 90, { assignmentAfter: 'second' })
  event('technical_acceptance', owl, 100, { assignmentBefore: 'second' })
  state('awaiting_author')
  const last = 'look-0000000000000003'
  card('look-0000000000000002', { by: owl, at: at(100), attempt: 2, replaced: last })
  const pending = { by: owl, at: at(110), attempt: 2 }
  card(last, pending)
  assert.equal(read().answers, 1)
  card(last, { ...pending, answer: { choice: 'accept', at: at(120) } })
  event('author_acceptance', owner, 120, { assignmentBefore: 'second' })
  state('completed')
  const stats = read(), row = stats.tasks[0]!
  assert.deepEqual([stats.accepted, stats.firstPass, stats.averageAttempts], [1, 0, 2])
  assert.deepEqual([stats.answers, stats.averageWaitMs, stats.leadSamples, stats.averageLeadMs], [2, 15000, 1, 120000])
  assert.deepEqual([row.runs, row.attempts, row.submissions, row.ms], [2, 2, 3, 20000])
  assert.deepEqual(stats.agents.map(r => [r.name, r.runs, r.attempts, r.submissions, r.ms]),
    [['Fox', 1, 1, 1, 10000], ['Owl', 1, 1, 2, 10000]])
  assert.deepEqual(read(), stats)
})

test('a native reopen invalidates the exact old acceptance and a later attempt wins despite a clock change', t => {
  const { owner, owl, event, card, read } = project(t)
  event('reopen', owner, 80, { previousAcceptance: { authorAcceptance: { evidence: 'look:' + original + ' Nice' } } })
  assert.equal(read().accepted, 0)
  card('look-0000000000000004', { by: owl, attempt: 2, at: at(18), answer: { choice: 'accept', at: at(30) } })
  const after = read()
  assert.deepEqual([after.accepted, after.answers, after.averageAttempts, after.averageLeadMs], [1, 2, 2, 30000])
})
