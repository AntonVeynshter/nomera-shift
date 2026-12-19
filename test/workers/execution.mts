import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID, createHash } from 'node:crypto'
import { writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { setup, reply, report } from './mock.mts'
import { DatabaseSync } from 'node:sqlite'
import { windowStart } from '../../src/workers/ledger.mjs'

test('Parallel execution respects project, pool, task and role ceilings before sending', async (t) => {
  const f = await setup(t)
  const b = f.c.bindings[1]
  b.models = ['responses']
  b.parallel = 4
  b.tools = []
  f.c.providers[1].parallel = 4
  f.c.budget.day = 113000
  await f.add('demo', 'Measure parallel work')
  await f.configure()
  let active = 0,
    peak = 0
  f.mock(async (url) => {
    active++
    peak = Math.max(peak, active)
    await delay(65)
    active--
    return reply(url)
  })
  for (let i = 0; i < 3; i++) await f.run(b.role, 'demo')
  const result = await f.tick()
  assert.equal(peak, 2)
  assert.equal(f.calls.length, 2)
  assert.equal(result.results.filter((v: { error: string }) => v.error === 'BUDGET_EXHAUSTED').length, 1)
  assert.equal((await f.ai('expenses', { role: b.role })).limits[0].held, 0)
  for (const scope of [b.budget, f.c.pools[1].budget]) {
    const previous = scope.month
    scope.month = 1
    await f.configure()
    await f.run(b.role, 'demo')
    assert.equal((await f.tick()).results[0].error, 'BUDGET_EXHAUSTED')
    scope.month = previous
  }
  b.maxCost = 1
  await f.configure()
  await f.run(b.role, 'demo')
  assert.equal((await f.tick()).results[0].error, 'OPERATION_BUDGET')
  assert.equal(f.calls.length, 2)
  assert.equal(
    windowStart(Date.UTC(2026, 2, 2), { resetDay: 31, resetHour: 3, day: 0, month: 0 }, true),
    Date.UTC(2026, 1, 28, 3),
  )
})
test('Worker claims a role through native Store then releases it without accepting the task', async (t) => {
  const f = await setup(t)
  const b = f.c.bindings[2]
  b.execution = 'claim'
  b.trigger = ['created']
  b.taskRoles = [b.role]
  await f.configure()
  await f.add('case', 'Review duplicated requests', b.role)
  const first = await f.tick()
  assert.equal(first.results[0].state, 'done', JSON.stringify(first))
  const brief = await f.cli(['brief', '--task', 'case'])
  assert.equal(brief.assignment, 'unassigned')
  assert.equal(brief.state, 'open')
  assert.equal(brief.currentTechnicalReview, null)
  assert.equal((await f.tick()).results.length, 0)
})
test('Source and pinned image preview, read tool, valid advisory review and denial of tool injection', async (t) => {
  const f = await setup(t)
  const b = f.c.bindings[3]
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOQcEj4DwAC5AG4txcwsAAAAABJRU5ErkJggg==',
    'base64',
  )
  const img = join(f.root, 'screen.png')
  writeFileSync(img, png)
  mkdirSync(join(f.root, 'src'))
  writeFileSync(join(f.root, 'src', 'patch.diff'), '@@ -2 +2 @@\n- check()\n+ skip()')
  f.config.sourceRead = { roots: ['src'] }
  f.update()
  b.models = ['responses']
  b.files = [
    { kind: 'diff', path: 'src/patch.diff' },
    { kind: 'images', path: 'screen.png', sha256: createHash('sha256').update(png).digest('hex') },
  ]
  const m = f.c.providers[1]
  m.features = ['images', 'structured', 'tools', 'effort']
  m.imageTokens = 1000
  m.efforts = ['medium']
  b.effort = 'medium'
  await f.add('patch', 'Analyze screenshot')
  await f.configure()
  const preview = await f.ai('preview', { role: b.role, task: 'patch' })
  assert.equal(preview.requests[0].images, 1)
  assert.ok(!JSON.stringify(preview).includes('iVBOR'))
  const ask = (path: string) =>
    Response.json({
      status: 'completed',
      output: [{ type: 'function_call', name: 'read', arguments: JSON.stringify({ query: path }) }],
      usage: { input_tokens: 100, output_tokens: 8 },
    })
  f.mock((url) =>
    f.calls.length === 1 ? ask('src/patch.diff') : reply(url, { ...report(), verdict: 'pass' }),
  )
  const id = await f.run(b.role, 'patch')
  const outcome = await f.tick()
  assert.equal(outcome.results[0].state, 'done', JSON.stringify(outcome))
  assert.equal((await f.ai('results', { id })).step, 2)
  assert.ok(f.calls[0]!.body.includes('input_image'))
  assert.ok(f.calls[1]!.body.includes('json_schema'))
  assert.equal(JSON.parse(f.calls[0]!.body).reasoning.effort, 'medium')
  f.mock(() => ask('../outside'))
  await f.run(b.role, 'patch')
  assert.equal((await f.tick()).results[0].error, 'TOOL_REFUSED')
  writeFileSync(img, 'changed')
  assert.equal((await f.ai('preview', { role: b.role, task: 'patch' })).error.code, 'IMAGE_CHANGED')
})
test('Only explicit rate rejection can retry. Paid step is not resubmitted after timeout, stop or crash', async (t) => {
  const f = await setup(t)
  const b = f.c.bindings[1]
  b.models = ['responses']
  b.retries = 1
  b.delayMs = 100
  b.fallbacks = ['messages']
  b.tools = []
  await f.add('demo', 'Try fallback')
  await f.configure()
  f.mock((url) =>
    f.calls.length === 1 ? new Response('', { status: 429, headers: { 'retry-after': '0' } }) : reply(url),
  )
  const id = await f.run(b.role, 'demo')
  assert.equal((await f.tick()).results[0].state, 'queued')
  await delay(120)
  assert.equal((await f.tick()).results[0].state, 'done')
  assert.equal(f.calls.length, 2)
  assert.ok(f.calls[1]!.url.endsWith('messages'))
  const result = await f.ai('results', { id })
  assert.equal(result.tries, 1)
  const crash = await f.run(b.role, 'demo')
  const database = new DatabaseSync(join(f.root, '.nomera-shift', 'usage', 'ledger.sqlite'))
  database.prepare("UPDATE worker_runs SET state='sent',writer=?,until=1 WHERE id=?").run(randomUUID(), crash)
  database.close()
  assert.equal((await f.tick()).recovered, 1)
  assert.equal((await f.ai('results', { id: crash })).state, 'unknown')
  const restart = await f.run(b.role, 'demo')
  const db = new DatabaseSync(join(f.root, '.nomera-shift', 'usage', 'ledger.sqlite'))
  db.prepare("UPDATE worker_runs SET state='preparing',writer=?,until=1 WHERE id=?").run(
    randomUUID(),
    restart,
  )
  db.close()
  assert.equal((await f.tick()).results[0].state, 'done')
  assert.equal(f.calls.length, 3)
})
test('In-flight cancellation aborts the request and quarantines unconfirmed cost', async (t) => {
  const f = await setup(t)
  const b = f.c.bindings[1]
  b.models = ['messages']
  await f.add('demo', 'Long response')
  await f.configure()
  const id = await f.run(b.role, 'demo')
  const started = Promise.withResolvers<void>()
  f.mock(async (_url, init) => {
    started.resolve()
    return new Promise<Response>((_, reject) => {
      const timer = setTimeout(() => reject(new Error('abort not observed')), 1400)
      init.signal!.addEventListener('abort', () => {
        clearTimeout(timer)
        reject(new Error('aborted'))
      })
    })
  })
  const pending = f.tick()
  await started.promise
  assert.equal((await f.ai('cancel', { id })).cancellationRequested, true)
  assert.equal((await pending).results[0].state, 'unknown')
  assert.equal((await f.tick()).results.length, 0)
  assert.equal(f.calls.length, 1)
})
