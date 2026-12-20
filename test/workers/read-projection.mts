import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { openStore } from '../../src/store.mjs'
import { taskStoreOptions } from '../../src/profile-composition.mjs'
import { actor } from './fixture.mts'
import { example, reportData } from './address-fixture.mts'

type View = {
  ok?: boolean
  error?: { code?: string }
  revision?: number
  assignment?: { holderId?: string; holder?: { sessionUuid?: string } }
  holder?: { sessionUuid?: string }
  holderId?: string
  addressed?: { seq: number }
  task?: View
  items?: View[]
}

// Exercise a real second native connection, not a substituted task or query.
// A coherent metadata reader has no COMMIT before its handoff query. In that
// case place the writer at its only COMMIT and require the complete old view.
async function overlap(read: () => Promise<View>, mutate: () => void) {
  const exec = DatabaseSync.prototype.exec
  const prepare = DatabaseSync.prototype.prepare
  let commits = 0, beforeQuery: number | undefined, target = 0
  let armed = false, ran = false, busy = false
  try {
    DatabaseSync.prototype.prepare = function (sql: string) {
      if (!busy && !armed && /SELECT json,task_id FROM events WHERE request_id/.test(sql))
        beforeQuery ??= commits
      return prepare.call(this, sql)
    }
    DatabaseSync.prototype.exec = function (sql: string) {
      const result = exec.call(this, sql)
      if (!busy && /^\s*COMMIT/i.test(sql)) {
        commits++
        if (armed && !ran && commits === target) {
          ran = true
          busy = true
          try { mutate() } finally { busy = false }
        }
      }
      return result
    }
    const calibration = await read()
    assert.equal(calibration.ok, true)
    assert.notEqual(beforeQuery, undefined, 'The actual addressed query must be observed')
    target = Math.max(1, beforeQuery!)
    commits = 0
    armed = true
    const result = await read()
    assert.equal(ran, true, 'The second connection must actually commit its changes')
    return { result, beforeQuery, target }
  } finally {
    DatabaseSync.prototype.exec = exec
    DatabaseSync.prototype.prepare = prepare
  }
}

for (const api of ['task', 'brief', 'mcp', 'personal'] as const)
  test('Composed ' + api + ' read never attaches a successor packet to the previous holder', async (t) => {
    const f = await example(t)
    const old = f.agent, successor = actor()
    f.create('consumer', { role: 'reviewer' })
    f.claim('consumer', old)
    const original = f.store.getTask('consumer')
    const mcp = api === 'mcp' ? await f.mcp(old) : undefined
    const read = () => mcp ? mcp('shift_tasks_show', { taskId: 'consumer' }) : f.cli(
      api === 'task' ? ['task', 'show', 'consumer'] : api === 'personal' ? ['brief', '--me'] : ['brief', '--task', 'consumer'], old,
    )
    let transferred = 0, published = 0
    const observed = await overlap(read, () => {
      transferred = f.store.transferTask('consumer', { to: successor, reason: 'Rotate the fixture holder' }, f.fence('consumer', old)).eventSeq
      published = f.store.recordHandoff('build', { kind: 'publish', to: ['consumer'], result: 'Successor delivery', next: 'Inspect the new edition' }, {
        ...f.fence('build'), requestId: 'handoff:' + randomUUID(),
      }).eventSeq
    })
    const current = f.store.getTask('consumer')
    assert.equal(current.assignment.holder.sessionUuid, successor.sessionUuid)
    assert.ok(published > transferred && transferred > 0)
    if (observed.result.ok !== true) {
      assert.ok(api === 'brief' || api === 'personal')
      assert.equal(observed.result.error?.code, 'BRIEF_STALE', JSON.stringify(observed.result))
      return
    }
    const result = observed.result.task ?? observed.result.items?.[0] ?? observed.result
    const staleHolder = [result.assignment?.holderId, result.assignment?.holder?.sessionUuid, result.holder?.sessionUuid, result.holderId].includes(old.sessionUuid)
    const mixed = result.addressed?.seq === published && (staleHolder || result.revision === original.revision)
    assert.equal(mixed, false, 'The reported combined state must have existed')
    if (api !== 'personal') {
      const completeOld = result.revision === original.revision && result.addressed === undefined
      const completeNew = result.revision === current.revision && result.addressed?.seq === published
      assert.ok(completeOld || completeNew, 'Return a complete before-or-after view, never a partial mixture')
    } else if (observed.result.items?.length) {
      assert.equal(result.holderId, old.sessionUuid)
      assert.equal(result.addressed, undefined)
    }
    t.diagnostic(JSON.stringify({ api, ...observed, transferred, published }))
  })

test('Native composed reads retain one snapshot while another connection changes the holder and journal', async (t) => {
  const f = await example(t)
  f.create('receiver')
  f.claim('receiver', f.agent)
  const reader = openStore({ ...taskStoreOptions(f.p), initialize: false, readOnly: true })
  assert.ok('readSnapshot' in reader)
  f.beforeCleanup.add(() => reader.close())
  const successor = actor()
  let published = 0
  const view = reader.readSnapshot(() => {
    const task = reader.getTask('receiver')
    f.store.transferTask('receiver', { to: successor, reason: 'Interleave a real writer' }, f.fence('receiver', f.agent))
    published = f.store.recordHandoff('build', { kind: 'publish', ...reportData, to: ['receiver'] }, {
      ...f.fence('build'), requestId: 'handoff:' + randomUUID(),
    }).eventSeq
    return { task, packets: reader.handoffs() }
  })
  assert.equal(view.task.assignment.holder.sessionUuid, f.agent.sessionUuid)
  assert.deepEqual(view.packets, [])
  assert.equal(reader.getTask('receiver').assignment.holder.sessionUuid, successor.sessionUuid)
  assert.equal(reader.handoffs()[0]?.seq, published)
})

test('Snapshot callbacks reject async work and do not leave a reader transaction open', async (t) => {
  const f = await example(t)
  assert.throws(() => f.store.readSnapshot(() => Promise.resolve('invalid')), { code: 'ASYNC_HOOK' })
  assert.equal(f.store.getTask('build').id, 'build')
  assert.throws(() => f.store.readSnapshot(null), { code: 'INVALID_INPUT' })
  assert.equal(f.store.readSnapshot(() => f.store.getTask('build')).id, 'build')
})

for (const action of ['show', 'outbox'] as const)
  test('Sender ' + action + ' never presents a withdrawn edition as available to its later successor', async (t) => {
    const f = await example(t)
    f.create('consumer')
    f.claim('consumer', f.agent)
    const packet = await f.mutate('publish', 'build', { ...reportData, to: ['consumer'] })
    const successor = actor()
    const prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec
    let querySeen = false, injected = false, withdrawn = 0, transferred = 0
    let result
    try {
      DatabaseSync.prototype.prepare = function (sql: string) {
        if (/SELECT json,task_id FROM events WHERE request_id/.test(sql)) querySeen = true
        return prepare.call(this, sql)
      }
      DatabaseSync.prototype.exec = function (sql: string) {
        const value = exec.call(this, sql)
        if (querySeen && !injected && /^\s*COMMIT/i.test(sql)) {
          injected = true
          withdrawn = f.store.recordHandoff('build', { kind: 'withdraw', previous: packet, reason: 'Retract the fixture packet' }, {
            ...f.fence('build'), requestId: 'handoff:' + randomUUID(),
          }).eventSeq
          transferred = f.store.transferTask('consumer', { to: successor, reason: 'Rotate after withdrawal' }, f.fence('consumer', f.agent)).eventSeq
        }
        return value
      }
      result = await f.call('handoff', action, action === 'show' ? { seq: packet } : { task: 'build' })
    } finally {
      DatabaseSync.prototype.prepare = prepare
      DatabaseSync.prototype.exec = exec
    }
    assert.equal(result.ok, true, JSON.stringify(result))
    assert.ok(injected && packet < withdrawn && withdrawn < transferred)
    const seen = result.item ?? result.items?.[0]
    if (!seen) {
      assert.equal(action, 'outbox')
      assert.deepEqual(result.items, [])
    } else {
      const person = seen.recipients[0]
      const completeOld = seen.state === 'current' && person.holder === f.agent.sessionUuid && person.available === true
      const completeNew = seen.state === 'withdrawn' && person.holder === successor.sessionUuid && person.available === false
      assert.ok(completeOld || completeNew, 'Only a complete before-or-after view is valid')
    }
    const refreshed = (await f.read('show', { seq: packet })).item
    assert.equal(refreshed.state, 'withdrawn')
    assert.equal(refreshed.recipients[0].holder, successor.sessionUuid)
    assert.equal(refreshed.recipients[0].available, false)
  })
