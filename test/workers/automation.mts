import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { setup, reply, report } from './mock.mts'
import { fixture } from './fixture.mts'

test('Operator ceilings and bound MCP controls cannot expand a trusted grant', async (t) => {
  const f = await setup(t)
  const b = f.c.bindings[1]
  b.models = ['responses', 'messages']
  b.trigger = ['question', 'blocked']
  await f.configure()
  const mcp = await f.mcp()
  const use = (action: string, data: object) => mcp('shift_ai', { action, input: JSON.stringify(data) })
  assert.equal(
    (await use('bind', { role: b.role, tools: ['create'] })).error.code,
    'PERMISSION_OUTSIDE_POLICY',
  )
  assert.equal(
    (await use('budget', { scope: 'project', day: 99999999, month: 12 })).error.code,
    'BUDGET_OUTSIDE_POLICY',
  )
  assert.equal((await use('budget', { scope: 'role', target: b.role, day: 100, month: 500 })).ok, true)
  assert.equal((await use('provider', { model: 'messages', enabled: false })).ok, true)
  assert.equal((await use('bind', { role: b.role, model: 'messages' })).ok, false)
  assert.equal(
    (await use('bind', { role: b.role, sources: ['task'], tools: [], trigger: ['blocked'], steps: 1 })).ok,
    true,
  )
  const d = await use('diagnose', { role: b.role })
  assert.deepEqual(d.sources, ['task'])
  assert.deepEqual(d.trigger, ['blocked'])
  await f.add('demo', 'Check budget settings')
  await f.run(b.role, 'demo')
  assert.equal((await f.tick()).results[0].error, 'BUDGET_EXHAUSTED')
  assert.equal(f.calls.length, 0)
})
test('Automatic question, answer, resource, repeat, decision and review deliveries have stable cursors', async (t) => {
  const f = await setup(t)
  const b = f.c.bindings[2]
  b.trigger = ['question', 'answer', 'released', 'repeated-error', 'decision', 'review']
  b.tools = []
  await f.add('one', 'First trace', 'developer', ['--resource', 'sample'])
  await f.add('two', 'Other trace')
  await f.configure()
  async function mutate(...args: string[]) {
    const r = await f.cli(['task', ...args, '--request-id', randomUUID()])
    assert.equal(r.ok, true, JSON.stringify(r))
    return r
  }
  async function signal(type: string) {
    const summary = await f.tick()
    assert.equal(summary.results.length, 1, JSON.stringify(summary))
    assert.equal(summary.results[0].state, 'done')
    const sent = JSON.parse(f.calls.at(-1)!.body)
    assert.equal(JSON.parse(sent.messages[1].content).trigger, type)
    assert.equal((await f.tick()).results.length, 0)
  }
  const q = await mutate('comment', 'one', '--text', 'Can we reuse this?', '--question')
  await signal('question')
  await mutate('question-resolve', 'one', q.result.commentId, '--text', 'Use the same trace.')
  await signal('answer')
  const claim = await mutate('claim', 'one')
  await mutate(
    'release',
    'one',
    '--revision',
    String(claim.revision),
    '--assignment',
    claim.result.assignmentId,
    '--generation',
    String(claim.result.assignmentGeneration),
    '--reason',
    'Resource released',
    '--next',
    'Review trace',
  )
  await signal('released')
  await mutate('comment', 'two', '--text', '#review inspect this')
  await signal('review')
  for (const key of ['one', 'two']) {
    const rev = (await f.cli(['brief', '--task', key])).revision
    await mutate('edit', key, '--revision', String(rev), '--changes', '{"blocker":"Repeated fixture error"}')
  }
  await signal('repeated-error')
  const decision = await f.call('knowledge', 'put', {
    expected: 0,
    item: {
      id: 'rule',
      title: 'Approved method',
      summary: 'Use the approved trace',
      category: 'decision',
      tasks: ['two'],
      source: 'directive',
      confidence: 'owner',
      evidence: ['order'],
    },
  })
  assert.equal(decision.ok, true)
  await signal('decision')
  assert.equal(f.calls.length, 6)
})
test('Standalone knowledge watch works without keys or a model configuration', async (t) => {
  const f = await fixture(t)
  await f.add('alpha', 'WatchIndex')
  const pending = f.call('knowledge', 'watch', { intervalMs: 250 })
  await delay(50)
  assert.equal((await f.call('knowledge', 'stop')).ok, true)
  assert.equal((await pending).stopped, true)
  const result = await f.call('knowledge', 'search', { q: 'WatchIndex' })
  assert.equal(result.items[0].source, 'alpha')
})
test('Strict cross review rejects unknown attribution and skips the known producer in either direction', async (t) => {
  const f = await setup(t),
    b = f.c.bindings[3]
  b.cross = true
  b.models = ['responses', 'messages']
  b.tools = []
  await f.add('one', 'Cross review')
  await f.configure()
  const run = () => f.ai('run', { task: 'one', role: b.role, request: randomUUID() })
  assert.equal((await run()).error.code, 'AUTHOR_UNKNOWN')
  f.c.authors = [{ task: 'one', family: 'anthropic', revision: 1 }]
  await f.configure()
  f.mock((url) => reply(url, { ...report(), verdict: 'pass' }))
  assert.equal((await run()).ids.length, 1)
  await f.tick()
  assert.match(f.calls[0]!.url, /responses$/)
})
test('Foreground worker observes stop and provider unavailability leaves the task CLI usable', async (t) => {
  const f = await setup(t)
  await f.add('case', 'No provider key')
  f.c.bindings[0].models = ['responses']
  await f.configure()
  delete process.env.SHIFT_AI_KEY_SAMPLE
  const id = await f.run('knowledge-manager', 'case')
  const active = f.ai('serve', { intervalMs: 250 })
  await delay(100)
  assert.equal((await f.ai('stop')).stopped, true)
  assert.equal((await active).stopped, true)
  assert.equal((await f.ai('results', { id })).error, 'CREDENTIAL_UNAVAILABLE')
  assert.equal(f.calls.length, 0)
  assert.equal((await f.cli(['brief', '--task', 'case'])).ok, true)
})
test('Queued cross review revalidates the author and revision before dispatch', async (t) => {
  const f = await setup(t)
  const b = f.c.bindings[3]
  b.cross = true
  b.models = ['responses', 'messages']
  b.tools = []
  f.c.authors = [
    { task: 'change', family: 'anthropic', revision: 1 },
    { task: 'change', family: 'openai', revision: 2 },
  ]
  await f.add('change', 'First version')
  await f.configure()
  f.mock((url) => reply(url, { ...report(), verdict: 'pass' }))
  const id = await f.run(b.role, 'change')
  const edit = await f.cli([
    'task',
    'edit',
    'change',
    '--revision',
    '1',
    '--changes',
    '{"title":"Second version"}',
    '--request-id',
    randomUUID(),
  ])
  assert.equal(edit.ok, true, JSON.stringify(edit))
  await f.tick()
  assert.equal(f.calls.length, 0)
  assert.equal((await f.ai('results', { id })).error, 'STALE_AUTHOR')
  await f.run(b.role, 'change')
  assert.equal((await f.tick()).results[0].state, 'done')
  assert.match(f.calls[0]!.url, /messages$/)
})
test('Cancelling backoff releases only the native claim owned by that worker', async (t) => {
  const f = await setup(t)
  const b = f.c.bindings[2]
  b.execution = 'claim'
  b.retries = 1
  b.delayMs = 1000
  await f.add('held', 'Wait for a retry', b.role)
  await f.configure()
  f.mock(() => new Response('', { status: 429 }))
  const id = await f.run(b.role, 'held')
  assert.equal((await f.tick()).results[0].state, 'queued')
  assert.equal((await f.ai('cancel', { id })).state, 'cancelled')
  assert.equal((await f.cli(['brief', '--task', 'held'])).assignment, 'unassigned')
  assert.equal((await f.tick()).results.length, 0)
  assert.equal(f.calls.length, 1)
})
