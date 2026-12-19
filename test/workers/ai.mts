import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { actor } from './fixture.mts'
import { setup, reply, report } from './mock.mts'
import { readUsage } from '../../src/usage-ledger.mjs'
import { loadProject } from '../../src/profile-composition.mjs'

test('Four wires, manual idempotency, binding selection, real usage reader and caller MCP', async (t) => {
  const f = await setup(t)
  const b = f.c.bindings[1]
  b.models = ['responses', 'messages', 'compatible', 'workstation']
  b.tools = []
  b.sources = ['task']
  await f.add('demo', 'Validate four endpoints')
  await f.configure()
  const client = await f.mcp()
  assert.equal((await client('shift_ai', { action: 'status' })).ok, true)
  const request = randomUUID()
  const a = await f.ai('run', { role: b.role, task: 'demo', request })
  assert.equal(a.ids.length, 4)
  assert.deepEqual((await f.ai('run', { role: b.role, task: 'demo', request })).ids, a.ids)
  for (const id of a.ids) {
    const summary = await f.tick()
    assert.equal(summary.results[0].state, 'done', JSON.stringify(summary))
    const result = await f.ai('results', { id })
    assert.equal(result.result.summary, report().summary)
  }
  assert.equal(f.calls.length, 4)
  assert.equal((await f.tick()).results.length, 0)
  const p = loadProject(f.root, { purpose: 'task', capability: 'task' })
  const view = readUsage(p, { client: 'worker' })
  assert.equal(view.matchedRecords, 4)
  const metrics = (provider: string) =>
    view.records.find((e: { provider: string }) => e.provider === provider).metrics
  assert.equal(metrics('anthropic').cacheWriteTokens.value, '5')
  assert.equal(metrics('openai').reasoningTokens.value, '6')
  assert.equal(metrics('openai').outputTokens.value, '20')
  const costs = await f.ai('expenses', { role: b.role })
  assert.equal(costs.limits[0].spent, 1080)
  assert.equal(costs.providerBalance, null)
  assert.equal((await f.ai('bind', { role: b.role, model: 'compatible' })).ok, true)
  const second = await client('shift_ai', {
    action: 'run',
    input: JSON.stringify({ role: b.role, task: 'demo', request: randomUUID() }),
  })
  assert.equal(second.ids.length, 1)
  await f.tick()
  assert.equal(f.calls.at(-1)!.url, 'https://example.invalid/v1/chat/completions')
  assert.equal((await f.call('ai', 'status', {}, actor())).ok, false)
  const secret = process.env.SHIFT_AI_KEY_SAMPLE!
  for (const path of [p.dbPath, join(dirname(p.dbPath), 'usage', 'ledger.sqlite')])
    assert.equal(readFileSync(path).includes(secret), false)
  assert.ok(!JSON.stringify(f.calls).includes(secret))
})
test('Unknown paid outcome remains reserved across process restart and requires evidence', async (t) => {
  const f = await setup(t)
  const b = f.c.bindings[1]
  b.models = ['messages']
  b.retries = 2
  b.fallbacks = ['responses']
  await f.add('demo', 'Inspect timeout')
  await f.configure()
  f.mock(() => {
    throw new Error(process.env.SHIFT_AI_KEY_SAMPLE)
  })
  const id = await f.run(b.role, 'demo')
  await f.tick()
  await f.tick()
  const outcome = await f.ai('results', { id })
  assert.equal(outcome.state, 'unknown', JSON.stringify(outcome))
  assert.equal(f.calls.length, 1)
  assert.ok(!JSON.stringify(outcome).includes(process.env.SHIFT_AI_KEY_SAMPLE!))
  assert.ok((await f.ai('expenses', { role: b.role })).limits[0].held > 0)
  const resolve = { attempt: outcome.attempts[0].id, chargedMicros: 450, evidence: 'billing record' }
  assert.equal((await f.ai('resolve', resolve)).ok, true)
  assert.equal((await f.ai('resolve', resolve)).ok, false)
  const cost = (await f.ai('expenses', { role: b.role })).limits[0]
  assert.equal(cost.spent, 450)
  assert.equal(cost.held, 0)
})
test('Arbitrary native role, explicit approval, strict bonus refusal, cancellation, dry preview', async (t) => {
  const f = await setup(t)
  f.config.roles.push({ id: 'extra', title: 'Extra' })
  f.update()
  const b = { ...f.c.bindings[1], role: 'extra', models: ['responses'], external: false }
  f.c.bindings.push(b)
  await f.add('sample', 'Preflight', b.role)
  await f.configure()
  const p = await f.ai('preview', { role: b.role, task: 'sample' })
  assert.equal(p.ok, true, JSON.stringify(p))
  assert.equal(p.requests[0].refusal, 'EXTERNAL_ACCESS_DENIED')
  assert.equal(f.calls.length, 0)
  b.external = true
  f.c.mode = 'bonus-only'
  await f.configure()
  const key = await f.run(b.role, 'sample')
  await f.tick()
  assert.equal((await f.ai('results', { id: key })).error, 'BONUS_GUARANTEE_UNAVAILABLE')
  f.c.mode = 'approved'
  await f.configure()
  const id = await f.run(b.role, 'sample')
  assert.equal((await f.ai('cancel', { id })).state, 'cancelled')
  await f.tick()
  assert.equal(f.calls.length, 0)
  await f.ai('disable', { role: b.role })
  assert.equal((await f.ai('diagnose', { role: b.role })).enabled, false)
  await f.ai('enable', { role: b.role })
  assert.equal((await f.ai('diagnose', { role: b.role })).enabled, true)
})
test('Invalid reply and invented sources cannot produce comments or technical acceptance', async (t) => {
  const f = await setup(t)
  await f.add('demo', 'Review the patch')
  await f.configure()
  f.mock((url) => reply(url, report('unsupported', ['https://example.invalid/unknown'])))
  const id = await f.run('researcher', 'demo')
  await f.tick()
  const result = await f.ai('results', { id })
  assert.equal(result.error, 'UNSUPPORTED_CITATION')
  assert.equal(result.result, null)
  assert.equal(result.attempts[0].state, 'measured')
  assert.equal((await f.cli(['brief', '--task', 'demo'])).lastNote, null)
})
