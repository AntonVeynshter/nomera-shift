import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { timing } from '../../src/workers/look-timing.mjs'
import { addTask } from '../../src/workers/look.mjs'
import { page } from './looks-close.mts'

test('closing a return removes it from response averages and leaves the first-pass denominator unchanged', async t => {
  const f = await page(t)
  const metrics = () => coordinate(f.profile(), false, createExecutionContext(), timing)
  const a = await f.agent('submit', { title: 'Sand', after: 'p1.png' })
  assert.ok((await f.post({ do: 'accept', look: a.look })).ok)
  const before = metrics()
  assert.equal(before.firstPass, 1)
  const b = await f.agent('submit', { title: 'Rock', after: 'p2.png' })
  assert.ok((await f.post({ do: 'return', look: b.look, words: 'More contrast' })).ok)
  assert.equal(metrics().answers, 2)
  assert.ok((await f.post(await f.press(b.task))).ok)
  const after = metrics()
  for (const key of ['accepted', 'firstPass', 'answers', 'averageWaitMs', 'averageAttempts', 'averageLeadMs'] as const)
    assert.equal(after[key], before[key])
  const counts = () => f.see().week.days.reduce((n: number, d: { returned: number }) => n + d.returned, 0)
  assert.equal(counts(), 0)
  assert.ok((await f.post(await f.press(b.task, 'restore'))).ok)
  assert.equal(metrics().answers, 2)
  assert.equal(counts(), 1)
})

test('links work in both directions for two open requests without a review history', async t => {
  const f = await page(t), { task } = addTask(f.profile(), 'Prepare the sails')
  const { created } = await f.post({ ...await f.press(task, 'derive'), kind: 'task', words: 'Check the ropes' })
  assert.ok(created)
  type Related = { task: string; title: string; role: string }
  const history = (await f.list()).history as { task: string; outcome: string; related?: Related[] }[]
  for (const [id, direction, expected] of [[task, 'new', created], [created, 'from', task]] as const) {
    const row = history.find(h => h.task === id)!
    assert.equal(row.related?.[0]?.role, direction)
    assert.equal(row.related?.[0]?.task, expected)
    const details = await (await fetch(f.web.url + '/task?task=' + id)).json() as { related: Related[] }
    assert.deepEqual(details.related, row.related)
  }
  assert.ok((await f.post(await f.press(task))).ok)
  assert.equal((await f.agent('next')).task, created)
})

test('ordinary technical cancellations never appear as the person closing a task', async t => {
  const f = await page(t)
  await f.add('technical', 'Check the storage')
  const result = await f.cli(['task', 'close-as-not-relevant', 'technical', '--reason', 'Already checked',
    '--revision', '1', '--unassigned', '--generation', '0', '--request-id', randomUUID()])
  assert.ok(result.ok)
  const history = (await f.list()).history.filter(h => h.task === 'technical')
  assert.deepEqual(history.map(h => h.outcome), ['cancelled'])
  assert.equal(history[0]?.restore, undefined)
  assert.equal((await f.post(await f.press('technical', 'restore'))).ok, false)
})
