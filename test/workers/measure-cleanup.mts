// Run separately with node --test test/workers/measure-cleanup.mts.
// Set CLEANUP_BASE to a clean predecessor checkout for the legacy comparison.
import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { example } from './address-fixture.mts'
import { runCLI } from '../../src/cli.mjs'

const day = 86400000
const expected = { expired: 60, idle: 240, superseded: 40, duplicate: 40, blocked: 40 }
const groups = Object.keys(expected) as (keyof typeof expected)[]
const labels = new Map<string, string>()
for (const group of groups) {
  for (let i = 0; i < expected[group]; i++) {
    labels.set(group === 'expired' && i === 0 ? 'build' : group + i, group)
  }
}
async function seed(t: TestContext) {
  const f = await example(t)
  t.mock.method(Date, 'now', () => f.advance(0))
  f.config.cleanup = { ownerSessionIds: [f.owner.sessionUuid] }
  f.config.policy.coordinatorSessionUuids = [f.owner.sessionUuid]
  f.update()
  const ids = ['build']
  function create(id: string, extra?: object) {
    ids.push(id)
    f.create(id, extra)
  }
  for (let i = 1; i < expected.expired; i++) {
    create('expired' + i)
    f.claim('expired' + i)
  }
  for (const group of ['idle', 'superseded'] as const) {
    for (let i = 0; i < expected[group]; i++) create(group + i)
  }
  create('question')
  f.store.commentTask('question', { text: 'Keep?', kind: 'question' }, f.fence('question'))
  create('review')
  f.store.commentTask('review', { text: '#review evidence' }, f.fence('review'))
  create('approval', { acceptance: { criterion: 'Verify', requiresAuthorAcceptance: true } })
  f.claim('approval')
  f.store.finishTask('approval', { verification: { ref: 'proof' } }, f.fence('approval'))
  create('operation')
  f.claim('operation')
  const run = { runId: 'running' }
  f.store.waitTask('operation', { run, inspection: { ...run, state: 'running' }, nextAction: 'Wait' }, f.fence('operation'))
  f.advance(31 * day)
  create('gate')
  f.store.cancelTask('gate', { reason: 'Obsolete' }, f.fence('gate'))
  for (let i = 0; i < 40; i++) {
    create('blocked' + i, { dependencies: ['gate'] })
    create('new' + i, { source: 'supersedes: superseded' + i })
    const title = 'Repeat ' + i
    create('original' + i, { title })
    f.advance(1)
    create('duplicate' + i, { title })
  }
  create('live')
  f.claim('live', f.agent)
  while (ids.length < 1500) create('fresh' + ids.length)
  assert.equal(new Set(ids).size, 1500)
  return { ...f, ids }
}

for (const legacy of [false, true]) {
  test(legacy ? 'Individual cancellations with a perfect external list' : 'Scan and five owner decisions', async t => {
    const f = await seed(t)
    const previous = process.env.CLEANUP_BASE
    const cli: typeof runCLI = legacy && previous
      ? (await import(pathToFileURL(resolve(previous, 'src/cli.mjs')).href)).runCLI : runCLI
    const before = new Map(f.ids.map(id => [id, f.store.getTask(id).revision]))
    const counts = { calls: 0, bytes: 0, max: 0 }
    const call = async (...argv: string[]) => {
      const result = await cli([...argv, '--project', f.root, '--agent-id', f.owner.sessionUuid, '--agent', f.owner.name])
      assert.ok(result)
      const size = Buffer.byteLength(result.output)
      counts.max = Math.max(counts.max, size)
      counts.bytes += size
      counts.calls++
      assert.ok(size <= 2048)
      const reply = JSON.parse(result.output)
      assert.ok(reply.ok, result.output)
      return reply
    }
    const started = performance.now()
    const observed = new Set<string>()
    if (legacy) {
      // Deliberately omit the cost of discovering, reading and matching old cards.
      for (const id of labels.keys()) {
        const card = f.store.getTask(id)
        await call('task', 'close-as-not-relevant', id, '--reason', 'Owner cleanup',
          '--request-id', randomUUID(), '--revision', String(card.revision), '--generation',
          String(card.assignmentGeneration), ...(card.assignment ? ['--assignment', card.assignment.id] : ['--unassigned']))
      }
    } else {
      const scan = randomUUID()
      const reply = await call('cleanup', 'scan', '--input', JSON.stringify({ request: scan }))
      assert.equal(reply.inspected, 1500)
      assert.deepEqual(reply.counts, expected)
      console.log('Scan only', { ...counts })
      for (const group of groups) {
        const result = await call('cleanup', 'close', '--input',
          JSON.stringify({ scan, group, request: randomUUID(), yes: true }))
        assert.equal(result.changed, expected[group], JSON.stringify(result))
        assert.equal(result.skipped, 0)
      }
    }
    const durationMs = Math.round(performance.now() - started)
    let protectedChanges = 0
    for (const id of f.ids) {
      const task = f.store.getTask(id)
      if (labels.has(id) && task.state === 'cancelled') observed.add(id)
      if (!labels.has(id) && task.revision !== before.get(id)) protectedChanges++
      if (!legacy && labels.has(id)) assert.ok(task.cancellation.explanation.includes(' / ' + labels.get(id) + ' / '))
    }
    console.log({ legacy, previousCheckout: !!(legacy && previous), total: f.ids.length,
      correct: observed.size, protectedChanges, durationMs, ...counts })
    assert.deepEqual(observed, new Set(labels.keys()))
    assert.equal(protectedChanges, 0)
  })
}
