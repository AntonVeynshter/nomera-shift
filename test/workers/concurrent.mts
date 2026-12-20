import test from 'node:test'
import assert from 'node:assert/strict'
import { race } from './race.mts'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { example, reportData } from './address-fixture.mts'
import { setup } from './mock.mts'
test('Two clients deliver once and only one of two competing replacements commits', async (t) => {
  const f = await example(t)
  f.create('target')
  const cmd = (action: string, data: object) => [
    'handoff',
    action,
    '--input',
    JSON.stringify(f.input('build', data)),
  ]
  const send = cmd('publish', { ...reportData, to: ['target'] })
  const results = await race(f, [send, send])
  assert.deepEqual(results.map((x) => x.replayed).sort(), [false, true], JSON.stringify(results))
  const previous = results[0].seq
  assert.ok(previous && results[1].seq === previous)
  const changes = await race(
    f,
    ['second', 'third'].map((version) => cmd('replace', { ...reportData, version, previous })),
  )
  assert.equal(changes.filter((x) => x.ok).length, 1, JSON.stringify(changes))
  assert.equal(changes.find((x) => !x.ok)?.error?.code, 'REVISION_CONFLICT', JSON.stringify(changes))
  const log = f.store.handoffs()
  assert.equal(log.length, 2)
  assert.equal(log[0].endedBy, log[1].seq)
  assert.equal((await f.read('inbox', { task: 'target' })).total, 1)
})
test('Concurrent recovery counts one release and leaves the ledger unchanged', async (t) => {
  const f = await setup(t)
  const b = f.c.bindings[2]
  Object.assign(b, { execution: 'claim', retries: 1, delayMs: 1000, models: ['responses'] })
  await f.add('job', 'Interrupted release', b.role)
  await f.configure()
  f.mock(() => new Response('', { status: 429, headers: { 'retry-after': '0' } }))
  const id = await f.run(b.role, 'job')
  assert.equal((await f.tick()).results[0].state, 'queued')
  await f.ai('disable', { role: b.role })
  const db = new DatabaseSync(join(f.root, '.nomera-shift', 'usage', 'ledger.sqlite'))
  try {
    assert.equal(
      db.prepare("UPDATE worker_runs SET state='failed',writer=NULL WHERE id=?").run(id).changes,
      1,
    )
  } finally {
    db.close()
  }
  const before = await f.cli(['brief', '--task', 'job'])
  const money = (await f.ai('expenses', { role: b.role })).limits[0]
  const results = await race(f, [
    ['ai', 'tick'],
    ['ai', 'tick'],
  ])
  assert.deepEqual(results.map((x) => x.recovered).sort(), [0, 1], JSON.stringify(results))
  const after = await f.cli(['brief', '--task', 'job'])
  assert.equal(after.revision, before.revision + 1)
  assert.equal(after.holder, null)
  assert.equal((await f.tick()).recovered, 0)
  const end = (await f.ai('expenses', { role: b.role })).limits[0]
  assert.deepEqual([end.spent, end.held], [money.spent, money.held])
})
