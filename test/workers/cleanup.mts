import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { TASK_OPERATION_REGISTRY } from '../../src/task-operations.mjs'
import { example } from './address-fixture.mts'

const day = 86400000
const request = () => ({ request: randomUUID() })
const confirm = (scan: string, group: string) => ({ scan, group, yes: true, ...request() })

async function lab(t: TestContext, cli: boolean) {
  const f = await example(t)
  t.mock.method(Date, 'now', () => f.advance(0))
  f.config.cleanup = { ownerSessionIds: [f.owner.sessionUuid], idleDays: 10, expiredDays: 3 }
  f.config.policy.coordinatorSessionUuids = [f.owner.sessionUuid]
  f.update()
  const owner = await f.mcp()
  const agent = await f.mcp(f.agent)
  const call = async (action: string, input: object, as = f.owner) => {
    const reply = cli ? await f.call('cleanup', action, input, as)
      : await (as === f.owner ? owner : agent)('shift_cleanup', { action, input: JSON.stringify(input) })
    assert.ok(Buffer.byteLength(JSON.stringify(reply) + '\n') <= 2048)
    return reply
  }
  return { ...f, call, ownerTool: owner }
}

for (const mode of ['CLI', 'MCP']) {
  test(mode + ' cleanup groups verifiable evidence, protects live work and reopens only its own cancellations', async t => {
    const f = await lab(t, mode === 'CLI')
    const card = (id: string) => f.store.getTask(id)
    for (const id of ['old', 'replaced', 'question', 'review', 'running', 'paused']) f.create(id)
    f.store.commentTask('old', { text: 'Archived evidence' }, f.fence('old'))
    f.store.commentTask('question', { text: 'Which result?', kind: 'question' }, f.fence('question'))
    f.store.commentTask('review', { text: '#review Please check' }, f.fence('review'))
    f.claim('running')
    const run = { runId: 'live' }
    f.store.waitTask('running', { run, inspection: { ...run, state: 'running' }, nextAction: 'Wait' }, f.fence('running'))
    f.create('approval', { acceptance: { criterion: 'Verify', requiresAuthorAcceptance: true } })
    f.claim('approval')
    f.store.finishTask('approval', { verification: { ref: 'proof' } }, f.fence('approval'))
    const stop = await f.cli(['directive', 'publish', '--input', JSON.stringify({ ...request(), id: 'pause',
      scope: { kind: 'task', id: 'paused' }, effect: 'stop', text: 'Keep for inspection' })])
    assert.ok(stop.ok, JSON.stringify(stop))
    f.advance(11 * day)
    f.create('new', { source: 'supersedes: replaced' })
    f.create('first', { title: 'Identical work' })
    f.advance(1)
    f.create('second', { title: 'Identical work' })
    f.create('gate')
    f.create('blocked', { dependencies: ['gate'] })
    f.store.cancelTask('gate', { reason: 'Unneeded' }, f.fence('gate'))
    f.create('held')
    f.claim('held', f.agent)
    const input = request()
    const preview = await f.call('scan', input, f.agent)
    assert.ok(preview.ok, JSON.stringify(preview))
    assert.deepEqual(preview.counts, { idle: 1, expired: 1, blocked: 1, duplicate: 1, superseded: 1 })
    assert.equal(preview.examples.duplicate.related, 'first')
    assert.equal(preview.examples.superseded.related, 'new')
    assert.equal(preview.examples.blocked.related, 'gate')
    assert.equal((await f.call('scan', input, f.agent)).replayed, true)
    const scan = input.request
    const list = await f.call('list', { scan, group: 'expired' })
    assert.equal(list.rows[0].task, 'build')
    assert.equal(card('old').state, 'open')
    const close = confirm(scan, 'idle')
    for (const yes of [false, undefined, 'true', 1]) assert.equal((await f.call('close', { ...close, yes })).ok, false)
    assert.equal((await f.call('close', close, f.agent)).error.code, 'OWNER_REQUIRED')
    assert.equal((await f.call('close', { ...close, tasks: ['old'] })).ok, false)
    assert.equal(card('old').state, 'open')
    const closed = await f.call('close', close)
    assert.equal(closed.changed, 1, JSON.stringify(closed))
    assert.equal(card('old').cancellation.reason, 'not_relevant')
    assert.equal(card('old').comments[0].text, 'Archived evidence')
    assert.equal((await f.call('close', close)).replayed, true)
    assert.equal((await f.call('close', { ...close, group: 'blocked' })).error.code, 'REQUEST_CONFLICT')
    const next = mode === 'CLI' ? await f.cli(['task', 'next']) :
      await f.ownerTool(TASK_OPERATION_REGISTRY.claim.mcp.name.replace(/claim$/, 'next'), {})
    assert.ok(next.ok, JSON.stringify(next))
    assert.notEqual(next.task?.id, 'old')
    const undo = { batch: close.request, ...request() }
    assert.equal((await f.call('undo', undo, f.agent)).error.code, 'OWNER_REQUIRED')
    const back = await f.call('undo', undo)
    assert.equal(back.changed, 1, JSON.stringify(back))
    assert.equal((await f.call('undo', undo)).replayed, true)
    assert.equal(card('old').state, 'open')
    assert.equal(card('old').comments[0].text, 'Archived evidence')
    assert.equal(card('old').nextAction, 'Wait for the build')
    assert.equal((await f.call('close', close)).replayed, true)
    assert.equal(card('old').state, 'open')
    for (const name of ['blocked', 'duplicate', 'expired', 'superseded']) {
      const result = await f.call('close', confirm(scan, name))
      assert.equal(result.changed, 1, JSON.stringify(result))
    }
    assert.equal(card('build').assignment, null)
    for (const task of ['held', 'approval', 'running', 'question', 'review', 'paused', 'new', 'first'])
      assert.notEqual(card(task).state, 'cancelled')
  })

  test(mode + ' cleanup skips intervening changes, unsafe selections and changed evidence', async t => {
    const f = await lab(t, mode === 'CLI')
    for (const id of ['a', 'b', 'c', 'd', 'e']) f.create(id)
    f.advance(10 * day - 1)
    assert.equal((await f.call('scan', request())).counts.idle, 0)
    f.advance(1)
    f.create('replacement', { source: 'supersedes: d' })
    const { scan } = await f.call('scan', request())
    f.store.editTask('a', { title: 'Active' }, f.fence('a'))
    f.store.commentTask('b', { kind: 'question', text: 'Why?' }, f.fence('b'))
    f.claim('c', f.agent)
    f.store.editTask('replacement', { source: 'Different work' }, f.fence('replacement'))
    const pick = { ...request(), scan, tasks: ['a', 'b', 'c', 'd', 'e'], yes: true }
    for (const tasks of [['a', 'unknown'], ['a', 'a'], []])
      assert.equal((await f.call('close', { ...pick, tasks })).ok, false)
    const result = await f.call('close', pick)
    assert.equal(result.skipped, 4, JSON.stringify(result))
    assert.equal(result.first.code, 'CHANGED')
    assert.equal(result.changed, 1)
    const report = await f.call('list', { batch: pick.request })
    assert.equal(report.rows.find((row: { task: string }) => row.task === 'd').code, 'RELATED_CHANGED')
    assert.equal(f.store.getTask('c').assignment.holder.sessionUuid, f.agent.sessionUuid)
    f.store.reopenTask('e', { reason: 'Independent recovery' }, f.fence('e'))
    f.store.cancelTask('e', { reason: 'Different reason' }, f.fence('e'))
    const back = await f.call('undo', { ...request(), batch: pick.request })
    assert.equal(back.skipped, 1)
    assert.equal(f.store.getTask('e').cancellation.explanation, 'Different reason')
  })
}

for (const mode of ['CLI', 'MCP']) {
  test(mode + ' cleanup fences renewal without revision, new stops and policy changes', async t => {
    const f = await lab(t, mode === 'CLI')
    f.create('pause')
    const before = f.fence('build')
    f.advance(11 * day)
    const { scan } = await f.call('scan', request())
    const close = confirm(scan, 'expired')
    f.config.cleanup.expiredDays = 30
    f.update()
    assert.equal((await f.call('close', close)).error.code, 'THRESHOLDS_CHANGED')
    f.config.cleanup.expiredDays = 3
    f.update()
    f.advance(-11 * day + 100)
    f.store.renewTask('build', { progress: 'Fresh result', nextAction: 'Verify', evidence: 'log' }, before)
    assert.equal(f.store.getTask('build').revision, before.expectedRevision)
    f.advance(11 * day)
    const stale = await f.call('close', close)
    assert.equal(stale.first.code, 'CHANGED', JSON.stringify(stale))
    assert.equal(f.store.getTask('build').assignment.progress, 'Fresh result')
    const stop = await f.cli(['directive', 'publish', '--input', JSON.stringify({ ...request(), id: 'preserve',
      scope: { kind: 'task', id: 'pause' }, effect: 'stop', text: 'Keep for inspection' })])
    assert.equal(stop.ok, true)
    const result = await f.call('close', confirm(scan, 'idle'))
    assert.equal(result.first.code, 'DIRECTIVE_STOP', JSON.stringify(result))
    assert.equal(f.store.getTask('pause').state, 'open')
  })

  test(mode + ' cleanup pages large results and rejects a different owner without native rights', async t => {
    const f = await lab(t, mode === 'CLI')
    for (let i = 0; i < 12; i++) f.create('entry-' + String(i).padStart(2, '0'))
    f.advance(11 * day)
    const { scan } = await f.call('scan', request())
    const page = await f.call('list', { scan, group: 'idle', limit: 2 })
    assert.equal(page.total, 12)
    assert.equal(page.nextStart, 2)
    const last = await f.call('list', { scan, group: 'idle', start: 10 })
    assert.equal(last.nextStart, null)
    assert.equal(last.rows[0].task, 'entry-10')
    f.config.cleanup.ownerSessionIds = [f.agent.sessionUuid]
    f.update()
    const result = await f.call('close', confirm(scan, 'expired'), f.agent)
    assert.equal(result.first.code, 'NOT_AUTHORIZED', JSON.stringify(result))
    assert.equal(f.store.getTask('build').state, 'in_progress')
  })
}

for (const mode of ['CLI', 'MCP']) {
  test(mode + ' cleanup resumes a failed item without duplicating a committed cancellation', async t => {
    const f = await lab(t, mode === 'CLI')
    for (const id of ['one', 'two']) f.create(id)
    f.advance(11 * day)
    const { scan } = await f.call('scan', request())
    const close = confirm(scan, 'idle')
    const db = new DatabaseSync(f.p.dbPath)
    try {
      // Fail the second item after the native row write. Both the row and
      // its outcome must roll back, while the first cancellation survives.
      db.exec(`CREATE TRIGGER interrupt_second BEFORE INSERT ON meta
        WHEN NEW.key LIKE 'shift.cleanup.item.%' AND instr(NEW.value, '"task":"two"') > 0
        BEGIN SELECT RAISE(ABORT, 'fixture interruption'); END`)
      const failed = await f.call('close', close)
      assert.equal(failed.ok, false)
      assert.equal(f.store.getTask('one').state, 'cancelled')
      assert.equal(f.store.getTask('two').state, 'open')
      const progress = await f.call('list', { batch: close.request })
      assert.equal(progress.complete, false)
      assert.deepEqual(progress.rows.map((r: { state: string }) => r.state), ['closed', 'pending'])
      db.exec('DROP TRIGGER interrupt_second')
    } finally { db.close() }
    const result = await f.call('close', close)
    assert.equal(result.changed, 2, JSON.stringify(result))
    for (const id of ['one', 'two']) {
      const events = f.store.events({}).items.filter((e: { taskId: string }) => e.taskId === id)
      assert.equal(events.filter((e: { action: string }) => e.action === 'cancel').length, 1)
    }
    const back = await f.call('undo', { batch: close.request, ...request() })
    assert.equal(back.changed, 2)
  })
}
