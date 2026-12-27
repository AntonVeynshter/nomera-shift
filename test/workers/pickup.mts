import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { actor, fixture } from './fixture.mts'
import { example } from './address-fixture.mts'
import { TASK_OPERATION_REGISTRY } from '../../src/task-operations.mjs'

const prefix = TASK_OPERATION_REGISTRY.takeover.mcp.name.replace(/tasks_takeover$/, '')
const guide = (id: string, extra: object = {}) => ({
  id, tasks: ['job'], title: 'Prevent a retry', summary: 'Save the request before sending.',
  source: 'manual.md', category: 'solution', confidence: 'confirmed', evidence: ['test.log'], ...extra,
})
type Project = Awaited<ReturnType<typeof fixture>>
async function put(f: Project, item: object, expected = 0) {
  const result = await f.call('knowledge', 'put', { item, expected })
  assert.equal(result.ok, true, JSON.stringify(result))
}
for (const mode of ['cli', 'mcp']) {
  test(mode + ' claim, continue, renewal, vote and revision visibility', async t => {
    const f = await fixture(t), who = actor(), client = await f.mcp(who)
    await f.add('job', 'Run')
    await put(f, guide('retry'))
    const requestId = randomUUID()
    const claim = () => mode === 'cli'
      ? f.cli(['task', 'claim', 'job', '--revision', '1', '--request-id', requestId], who)
      : client(prefix + 'tasks_claim', { requestId, taskId: 'job', expectedRevision: 1, assignmentId: null, assignmentGeneration: 0 })
    const picked = await claim()
    assert.equal(picked.knowledge?.[0]?.id, 'retry', JSON.stringify(picked))
    assert.equal(picked.knowledge[0].why, 'task')
    assert.equal(picked.knowledge[0].source, 'manual.md')
    assert.equal((await claim()).replayed, true)
    assert.equal((await claim()).knowledge, undefined)
    const vote = (vote: string) => {
      const input = { task: 'job', id: 'retry', revision: 1, vote }
      return mode === 'cli' ? f.call('knowledge', 'feedback', input, who)
        : client(prefix + 'knowledge', { action: 'feedback', input: JSON.stringify(input) })
    }
    const receipt = await vote('helpful')
    assert.equal(receipt.recorded, true, JSON.stringify(receipt))
    assert.deepEqual(await vote('helpful'), receipt)
    assert.equal((await vote('irrelevant')).error.code, 'FEEDBACK_CONFLICT')
    assert.equal((await vote('other')).error.code, 'INVALID_INPUT')
    const brief = () => mode === 'cli' ? f.cli(['brief', '--task', 'job'], who) : client(prefix + 'brief', { task: 'job' })
    assert.equal((await brief()).knowledge?.[0]?.summary, undefined)
    assert.ok((await f.cli(['brief', '--task', 'job'], actor())).knowledge[0].summary)
    await put(f, guide('retry', { summary: 'Save the digest too.' }), 1)
    const next = mode === 'cli' ? await f.cli(['task', 'next'], who) : await client(prefix + 'tasks_next', {})
    assert.equal(next.knowledge?.[0]?.revision, 2, JSON.stringify(next))
    await put(f, guide('policy', { category: 'decision', confidence: 'owner' }))
    const id = picked.result.assignmentId, req = randomUUID()
    const renewed = mode === 'cli'
      ? await f.cli(['task', 'renew', 'job', '--revision', '2', '--assignment', id,
        '--generation', '1', '--renewal-number', '0', '--progress', 'Saved', '--evidence', 'log',
        '--next', 'Read response', '--request-id', req], who)
      : await client(prefix + 'tasks_renew', { taskId: 'job', expectedRevision: 2, assignmentId: id,
        assignmentGeneration: 1, renewalNumber: 0, progress: 'Saved', evidence: 'log', next: 'Read response', requestId: req })
    assert.equal(renewed.knowledge?.[0]?.id, 'policy', JSON.stringify(renewed))
    const policy = await brief()
    assert.equal(policy.knowledge?.[0]?.id, 'policy', JSON.stringify(policy))
    assert.equal((await brief()).knowledge?.[0]?.confidence, 'owner')
    await put(f, guide('new', { replaces: 'policy', confidence: 'owner', category: 'constraint' }))
    assert.deepEqual((await brief()).knowledge.map((h: { id: string }) => h.id), ['new'])
    assert.equal((await f.call('knowledge', 'withdraw', { id: 'new', expected: 1 })).ok, true)
    assert.equal((await brief()).knowledge?.[0]?.summary, undefined)
  })
  test(mode + ' takeover preserves restriction and receipt', async t => {
    const f = await example(t)
    f.advance(-7200000)
    f.create('job')
    f.claim('job', f.agent)
    f.advance(7200000)
    await put(f, guide('carry'))
    const who = actor(), client = await f.mcp(who), card = f.store.getTask('job'), requestId = randomUUID()
    const invoke = () => mode === 'cli'
      ? f.cli(['task', 'takeover', 'job', '--reason', 'Expired', '--next', 'Inspect',
        '--assignment', card.assignment.id, '--generation', String(card.assignmentGeneration),
        '--revision', String(card.revision), '--request-id', requestId], who)
      : client(prefix + 'tasks_takeover', { taskId: 'job', requestId, expectedRevision: card.revision,
        assignmentId: card.assignment.id, assignmentGeneration: card.assignmentGeneration, reason: 'Expired', next: 'Inspect' })
    const first = await invoke()
    assert.equal(first.knowledge?.[0]?.id, 'carry', JSON.stringify(first))
    const stop = await f.call('directive', 'publish', { id: 'pause', request: randomUUID(),
      scope: { kind: 'task', id: 'job' }, effect: 'stop', text: 'Do not continue' })
    assert.equal(stop.ok, true)
    const again = await invoke()
    assert.equal(again.directives.stopped, true)
    assert.equal(again.knowledge, undefined)
    assert.equal(first.eventSeq, again.eventSeq)
  })
  test(mode + ' role join and targeted continuation show fresh facts', async t => {
    const f = await fixture(t), who = actor(), client = await f.mcp(who)
    await f.add('job', 'Prepare')
    await put(f, guide('join', { confidence: 'observed', category: 'failure' }))
    const requestId = randomUUID()
    const joined = mode === 'cli' ? await f.cli(['role', 'join', '--request-id', requestId], who)
      : await client(prefix + 'roles_join', { requestId })
    assert.equal(joined.knowledge?.[0]?.unverified, true, JSON.stringify(joined))
    assert.equal(joined.knowledge[0].warning, true)
    await put(f, guide('role', { tasks: [], role: 'developer', category: 'constraint' }))
    const row = mode === 'cli' ? await f.cli(['role', 'next'], who) : await client(prefix + 'roles_next', { actor: who })
    assert.equal(row.knowledge?.[0]?.why, 'role', JSON.stringify(row))
    assert.equal((await f.cli(['brief', '--task', 'job'], who)).knowledge[0].id, 'role')
  })
}
test('Direct links do not need a query, generic word overlap is insufficient', async t => {
  const f = await fixture(t)
  await f.add('job', 'Create sidebar')
  await put(f, guide('noise', { tasks: [], title: 'Create invoice', summary: 'Only use archived payments' }))
  const read = () => f.call('knowledge', 'hints', { task: 'job' })
  assert.deepEqual((await read()).items, [])
  await put(f, guide('fix'))
  await put(f, guide('decision', { confidence: 'owner', category: 'decision' }))
  await put(f, guide('guess', { confidence: 'hypothesis' }))
  await put(f, guide('expired', { expires: '2000-01-01T00:00:00Z' }))
  assert.deepEqual((await read()).items.map((h: {id: string}) => h.id), ['decision', 'fix', 'guess'])
})

test('A checkpoint with a single shared word per field is weak evidence', async t => {
  const f = await fixture(t)
  await f.add('job', 'Upload attachments')
  await put(f, guide('footer', { tasks: [], title: 'Upload styles', summary: 'No attachments in the archive' }))
  assert.deepEqual((await f.call('knowledge', 'hints', { task: 'job' })).items, [])
})
test('Memory is optional and role-independent calls remain available', async t => {
  const f = await fixture(t)
  await f.add('job', 'Test')
  const row = await f.cli(['task', 'claim', 'job', '--revision', '1', '--request-id', randomUUID()])
  assert.equal(row.ok, true)
  assert.equal(row.knowledge, undefined)
  await put(f, guide('item'))
  f.config.knowledge.enabled = false
  f.update()
  const client = await f.mcp()
  assert.equal((await client(prefix + 'brief', { task: 'job' })).knowledge, undefined)
  assert.equal((await f.cli(['task', 'next'])).knowledge, undefined)
})

for (const mode of ['cli', 'mcp']) test(mode + ' live notice precedes memory on direct claim', async t => {
  const f = await fixture(t), who = actor(), client = await f.mcp(who)
  await f.add('job', 'Run')
  await put(f, guide('retry', { summary: 'Check the record. '.repeat(130) }))
  const notice = await f.call('directive', 'publish', { id: 'release', request: randomUUID(),
    scope: { kind: 'task', id: 'job' }, effect: 'notice', text: 'Keep the earlier copy' })
  assert.equal(notice.ok, true)
  const requestId = randomUUID()
  const row = mode === 'cli'
    ? await f.cli(['task', 'claim', 'job', '--revision', '1', '--request-id', requestId], who)
    : await client(prefix + 'tasks_claim', { requestId, taskId: 'job', expectedRevision: 1,
      assignmentId: null, assignmentGeneration: 0 })
  assert.equal(row.directives?.text, 'Keep the earlier copy', JSON.stringify(row))
  assert.equal(row.knowledge?.[0]?.id, 'retry')
  assert.equal(row.committed, true)
})

// Keep the same native card and transport while adding a matching memory item.
// Exercise both sides of the compact checkpoint boundary, including the wire envelope.
for (const mode of ['cli', 'mcp']) {
  test(mode + ' H1 optional guidance cannot evict a checkpoint or its proof', async t => {
    const f = await example(t)
    const client = await f.mcp()
    const read = (task: string) => mode === 'cli'
      ? f.cli(['brief', '--task', task]) : client(prefix + 'brief', { task })
    const ids = Array.from({ length: 28 }, (_, i) => 'upload-' + String(i).padStart(2, '0'))
    const samples = []
    for (const [i, id] of ids.entries()) {
      f.create(id, { title: 'Preview '.repeat(280), nextAction: 'Verify the PDF' })
      f.claim(id)
      f.store.renewTask(id, { progress: 'Saved ' + 'x'.repeat(i * 35), evidence: 'log/output.txt' }, f.fence(id))
      const before = await read(id)
      assert.ok(before.ok && before.progress, JSON.stringify(before))
      samples.push(before)
    }
    assert.ok(samples.some(s => s.progress.evidence))
    assert.ok(samples.some(s => s.progress.seeDetail))
    await put(f, guide('checkpoint', { tasks: ids, confidence: 'owner', category: 'constraint' }))
    const lost: string[] = []
    for (const before of samples) {
      const after = await read(before.id)
      assert.ok(after.ok && after.detail, JSON.stringify(after))
      assert.ok(Buffer.byteLength(JSON.stringify(after) + '\n') <= 2048)
      for (const key of ['progress', 'nextAction', 'blocker', 'restrictions', 'run', 'verification']) {
        if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) lost.push(before.id + '/' + key)
      }
    }
    assert.deepEqual(lost, [])
  })
  test(mode + ' H2 a shared source label cannot extend another task policy', async t => {
    const f = await fixture(t)
    const client = await f.mcp()
    const label = 'editorial desk'
    for (const id of ['job', 'other']) await f.add(id, 'Check', 'developer', ['--source', label])
    await put(f, guide('local-only', { tasks: ['other'], category: 'constraint', confidence: 'owner', source: label }))
    const hints = async (task: string) => mode === 'cli' ? f.call('knowledge', 'hints', { task })
      : client(prefix + 'knowledge', { action: 'hints', input: JSON.stringify({ task }) })
    assert.equal((await hints('other')).items[0]?.why, 'task')
    const brief = mode === 'cli' ? await f.cli(['brief', '--task', 'job']) : await client(prefix + 'brief', { task: 'job' })
    assert.equal(brief.knowledge, undefined, JSON.stringify(brief))
    assert.deepEqual((await hints('job')).items, [])
    const requestId = randomUUID()
    const picked = mode === 'cli' ? await f.cli(['task', 'claim', 'job', '--revision', '1', '--request-id', requestId])
      : await client(prefix + 'tasks_claim', { requestId, taskId: 'job', expectedRevision: 1, assignmentId: null, assignmentGeneration: 0 })
    assert.equal(picked.ok, true)
    assert.equal(picked.knowledge, undefined)
  })
}

test('Task scope outranks a shared file, resource or tag while reusable guidance still applies', async t => {
  const f = await fixture(t)
  await f.add('job', 'Check #paper', 'developer', ['--source', 'site/forms.ts', '--resource', 'printer'])
  await f.add('original', 'Check')
  const shared = { source: 'site/forms.ts', files: ['site/forms.ts'], related: ['#paper', 'resource:printer'] }
  await put(f, guide('foreign', { ...shared, tasks: ['original'], confidence: 'owner', category: 'decision' }))
  await put(f, guide('parent-rule', { tasks: ['original'], confidence: 'owner', category: 'constraint' }))
  await put(f, guide('reuse', { ...shared, tasks: [] }))
  await put(f, guide('unrelated', { source: 'site/forms.ts', tasks: [] }))
  await f.add('child', 'Check', 'developer', ['--source', 'parent:original'])
  const read = async (task: string) => (await f.call('knowledge', 'hints', { task })).items
    .map((h: { id: string; why: string }) => h.id + '/' + h.why).sort()
  assert.deepEqual(await read('job'), ['reuse/file'])
  assert.deepEqual(await read('child'), ['foreign/parent', 'parent-rule/parent'])
})
