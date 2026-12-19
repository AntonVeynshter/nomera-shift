import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { setup, reply, report } from './mock.mts'
import { actor } from './fixture.mts'

test('Secret echo, operator redaction and changing policies are rejected before disclosure', async (t) => {
  const f = await setup(t),
    b = f.c.bindings[1]
  b.models = ['responses']
  b.sources = ['task']
  b.tools = ['publish']
  f.c.redact = ['restricted-corpus']
  await f.add('private', 'restricted-corpus')
  await f.add('safe', 'Public task')
  await f.configure()
  assert.equal((await f.ai('preview', { role: b.role, task: 'private' })).error.code, 'CONFIDENTIAL_CONTENT')
  await f.run(b.role, 'private')
  await f.tick()
  assert.equal(f.calls.length, 0)
  f.mock((url) => reply(url, report(process.env.SHIFT_AI_KEY_SAMPLE)))
  const id = await f.run(b.role, 'safe')
  await f.tick()
  const result = await f.ai('results', { id })
  assert.equal(result.error, 'SENSITIVE_CONTENT')
  assert.equal(result.result, null)
  assert.equal((await f.cli(['brief', '--task', 'safe'])).lastNote, null)
  f.config.usage.prices[1].perMillion.inputTokens = '300'
  f.update()
  assert.equal((await f.ai('tick')).error.code, 'RECONFIGURE_REQUIRED')
  assert.equal(f.calls.length, 1)
  const ordinary = await f.mcp(actor())
  assert.equal((await ordinary('shift_ai', { action: 'configure' })).ok, false)
})
test('Validate reasoning, cache partition and cost without double charging', async (t) => {
  const f = await setup(t),
    b = f.c.bindings[1]
  b.models = ['responses']
  b.sources = ['task']
  b.tools = []
  Object.assign(f.config.usage.prices[1], {
    mode: 'split-cache',
    perMillion: {
      uncachedInputTokens: '2',
      cacheReadTokens: '1',
      cacheWriteTokens: '3',
      outputTokens: '8',
    },
  })
  f.update()
  await f.configure()
  await f.add('one', 'Cache test')
  const id = await f.run(b.role, 'one')
  await f.tick()
  const charge = (await f.ai('results', { id })).attempts[0]
  assert.equal(charge.measured.cacheReadTokens, '10')
  assert.equal(charge.measured.reasoningTokens, '6')
  assert.equal(charge.spent, 350)
  f.mock(() =>
    Response.json({ status: 'completed', output: [], usage: { input_tokens: -3, output_tokens: 1 } }),
  )
  const invalid = await f.run(b.role, 'one')
  await f.tick()
  assert.equal((await f.ai('results', { id: invalid })).state, 'unknown')
  assert.equal(f.calls.length, 2)
})
test('A rejected free operation never falls back to paid inference', async (t) => {
  const f = await setup(t),
    b = f.c.bindings[1]
  b.fallbacks = ['messages']
  b.retries = 2
  await f.add('case', 'No paid fallback')
  await f.configure()
  f.mock(() => new Response('', { status: 429 }))
  const id = await f.run(b.role, 'case')
  await f.tick()
  assert.equal((await f.ai('results', { id })).state, 'failed')
  assert.equal(f.calls.length, 1)
})
test('Explicit endpoint probe is read only and never retries a failed POST or follows a redirect', async (t) => {
  const f = await setup(t),
    b = f.c.bindings[1]
  b.models = ['responses']
  b.tools = []
  await f.add('sample', 'No replay')
  await f.configure()
  f.mock((url, init) => {
    if (url.endsWith('/models')) {
      assert.equal(init.body, undefined)
      return Response.json({ data: [{ id: f.c.providers[1].model }] })
    }
    return new Response('untrusted error text', { status: 503 })
  })
  assert.equal((await f.ai('probe', { model: 'responses' })).listed, true)
  const request = randomUUID()
  const id = await f.run(b.role, 'sample', request)
  await f.tick()
  assert.equal((await f.ai('results', { id })).state, 'unknown')
  assert.equal(await f.run(b.role, 'sample', request), id)
  await f.tick()
  assert.equal(f.calls.length, 2)
})
test('Automatic researcher avoids a known fix and cannot emit its own search terms', async (t) => {
  const f = await setup(t),
    b = f.c.bindings[1]
  b.trigger = ['blocked']
  b.tools = []
  await f.add('one', 'ExampleHeaderException')
  await f.configure()
  const entry = await f.call('knowledge', 'put', {
    expected: 0,
    item: {
      id: 'known',
      title: 'ExampleHeaderException',
      summary: 'Check bounds.',
      source: 'review',
      confidence: 'confirmed',
      category: 'solution',
      evidence: ['review-1'],
    },
  })
  assert.equal(entry.ok, true)
  const edited = await f.cli([
    'task',
    'edit',
    'one',
    '--changes',
    '{"blocker":"ExampleHeaderException"}',
    '--revision',
    '1',
    '--request-id',
    randomUUID(),
  ])
  assert.equal(edited.ok, true)
  await f.tick()
  assert.equal((await f.ai('diagnose', { role: b.role })).last, 'blocked:SOLUTION_AVAILABLE')
  assert.equal(f.calls.length, 0)
})
test('Manual overrun stops dispatch until an explicit reviewed configuration, with no replay', async (t) => {
  const f = await setup(t)
  const b = f.c.bindings[1]
  b.models = ['responses']
  b.tools = []
  await f.add('invoice', 'Inspect invoice')
  await f.configure()
  f.mock(() => {
    throw new Error('dropped')
  })
  const id = await f.run(b.role, 'invoice')
  await f.tick()
  const a = (await f.ai('results', { id })).attempts[0]
  assert.equal(
    (await f.ai('resolve', { attempt: a.id, chargedMicros: a.hold + 1, evidence: 'reviewed charge' })).ok,
    true,
  )
  const other = await f.run(b.role, 'invoice')
  await f.configure()
  assert.equal((await f.ai('status')).overrun, true)
  assert.equal((await f.tick()).results.length, 0)
  assert.equal(f.calls.length, 1)
  f.mock((url) => reply(url))
  assert.equal((await f.ai('configure', { acknowledgeOverrun: 'operator pricing review' })).ok, true)
  assert.equal((await f.tick()).results[0].id, other)
  assert.equal(f.calls.length, 2)
  assert.equal((await f.ai('results', { id })).state, 'unknown')
  assert.ok((await f.ai('expenses', { role: b.role })).limits[0].spent > a.hold)
})
test('Operator can withdraw generated knowledge without silent resurrection on the next run', async (t) => {
  const f = await setup(t)
  const b = f.c.bindings[1]
  b.tools = ['remember']
  await f.add('note', 'Reusable observations')
  await f.configure()
  const extract = async () => {
    await f.run(b.role, 'note')
    assert.equal((await f.tick()).results[0].state, 'done')
    return (await f.call('knowledge', 'search', { category: 'research' })).items
  }
  const [item] = await extract()
  assert.equal(item.confidence, 'hypothesis')
  const args = { id: item.id, expected: item.revision }
  assert.equal((await f.call('knowledge', 'withdraw', args, actor())).ok, false)
  assert.equal((await f.call('knowledge', 'withdraw', args)).ok, true)
  assert.equal((await extract()).length, 0)
  assert.equal((await f.call('knowledge', 'history', { id: item.id })).items[0].state, 'withdrawn')
})
