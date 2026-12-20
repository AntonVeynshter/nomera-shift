import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { writeFileSync, mkdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import * as fc from 'fast-check'
import { fixture, actor } from './fixture.mts'
import { race } from './race.mts'
import { setup, reply } from './mock.mts'
import { loadProject } from '../../src/profile-composition.mjs'
import { toolsForCaller } from '../../src/workers/gateway.mjs'
import { chunks } from '../../src/workers/projection.mjs'

const memoryTool = toolsForCaller().find((tool) => tool.name.endsWith('_knowledge'))!.name
const briefTool = memoryTool.replace(/_knowledge$/, '_brief')
type Project = Awaited<ReturnType<typeof fixture>>
type Model = Awaited<ReturnType<typeof setup>>
export const card = (id: string, summary: string, extra: object = {}) => ({
  id,
  title: summary,
  category: 'procedure',
  source: 'log',
  summary,
  ...extra,
})
export const access =
  (f: Project) =>
  async (action: string, data: object = {}) => {
    let x = await f.call('knowledge', action, data)
    assert.ok(x.ok, JSON.stringify(x))
    if (!x.encoding) return x
    let body = x.text
    while (x.nextOffset !== null) {
      x = await f.cli([
        'knowledge',
        action,
        '--input',
        JSON.stringify(data),
        '--offset',
        String(x.nextOffset),
        '--snapshot',
        x.snapshot,
      ])
      assert.ok(x.ok, JSON.stringify(x))
      body += x.text
    }
    return JSON.parse(body)
  }
function dbOf(f: Project) {
  const db = new DatabaseSync(loadProject(f.root, { purpose: 'task', capability: 'task' }).dbPath)
  f.beforeCleanup.add(() => db.close())
  return db
}
export function local(f: Model) {
  const opt = {
    role: 'knowledge-manager',
    model: 'workstation',
    version: 'first',
    budget: { day: 500000, month: 1000000 },
  }
  f.c.memory = { embed: { ...opt, dimensions: 3 }, extract: { ...opt } }
  f.c.providers[0].rpm = 10000
  f.mock((url, init) => {
    if (!url.endsWith('embeddings'))
      return reply(url, [{ from: 'Tool:River', relation: 'uses', to: 'Resource:Delta', confidence: 0.72 }])
    const { input, dimensions } = JSON.parse(String(init.body))
    return Response.json({
      usage: { prompt_tokens: input.length * 2 },
      data: input
        .map((v: string, index: number) => ({
          index,
          embedding: Array.from({ length: dimensions }, (_, i) =>
            Number(i === (/River|stream/.test(v) ? 0 : 1)),
          ),
        }))
        .reverse(),
    })
  })
}
test('Legacy short hashes, gap accounting, transactional replay and migration', async (t) => {
  const f = await fixture(t),
    k = access(f)
  const short = '00' + 'a'.repeat(6)
  await f.add('package', 'Ship ' + short + 'b'.repeat(32))
  await k('init')
  assert.ok((await k('coverage')).lag > 0)
  const page = await k('index')
  const db = dbOf(f)
  assert.ok(page.events > 0)
  assert.ok((await k('search', { q: short })).items.length > 0)
  await k('put', { item: card('literal', short), expected: 0 })
  assert.equal((await k('search', { q: short.toUpperCase() })).items[0].id, 'literal')
  const ref = 'auto:event:' + page.cursor
  db.prepare('DELETE FROM knowledge_current WHERE id=?').run(ref)
  db.prepare('DELETE FROM knowledge_versions WHERE id=?').run(ref)
  assert.equal((await k('coverage')).gaps[0].ref, ref)
  assert.equal((await k('retry', { ref })).changed, true)
  assert.equal((await k('retry', { ref })).changed, false)
  assert.equal((await k('coverage')).gaps.length, 0)
  const first = await k('build', { limit: 1 })
  assert.ok(first.hasMore)
  await k('build')
  assert.equal((await k('build')).written, 0)
  db.exec('DROP TABLE memory_edges')
  assert.equal((await k('hybrid', { q: short })).items[0].id, 'literal')
  assert.ok((await k('build', { reset: true })).written > 0)
  assert.equal((await f.call('knowledge', 'build', {}, actor())).ok, false)
  assert.equal((await f.call('knowledge', 'hybrid', { q: short, project: 'other' })).ok, false)
  const results = await race(
    f,
    Array.from({ length: 6 }, () => ['knowledge', 'build', '--input', '{}']),
  )
  assert.ok(
    results.every((x) => x.ok),
    JSON.stringify(results),
  )
})
test('Temporal evidence, graph impact, provenance, recall, advice and role changes', async (t) => {
  const f = await fixture(t),
    k = access(f)
  await f.add('start', 'Repair connector')
  await f.add('next', 'Repair connector')
  await k('put', {
    expected: 0,
    item: card('original', 'Connector stop', {
      confidence: 'owner',
      category: 'decision',
      evidence: ['order'],
    }),
  })
  const stamp = (await k('show', { id: 'original' })).item.at
  await k('put', {
    expected: 0,
    item: card('active', 'Connector restart', {
      category: 'decision',
      confidence: 'owner',
      evidence: ['notice'],
      replaces: 'original',
      tasks: ['start'],
    }),
  })
  await k('put', {
    expected: 0,
    item: card('fix', 'Connector reconnect', {
      category: 'solution',
      confidence: 'confirmed',
      evidence: ['proof'],
      files: ['client.ts'],
      tasks: ['start'],
      links: [
        { from: 'Task:next', relation: 'depends_on', to: 'Task:start' },
        { from: 'Task:start', relation: 'depends_on', to: 'Task:next' },
      ],
    }),
  })
  await k('put', {
    expected: 0,
    item: card('failure', 'Connector timed out', {
      agent: 'author',
      version: 'a',
      category: 'failure',
      tasks: ['start'],
      role: 'developer',
    }),
  })
  await k('build')
  assert.equal((await k('hybrid', { q: 'Connector', asOf: stamp })).items[0].id, 'original')
  const now = await k('hybrid', { q: 'Connector', attempt: 'Connector' })
  assert.equal(now.items[0].id, 'active')
  assert.ok(!JSON.stringify(now.items).includes('Connector stop'))
  assert.deepEqual(now.items.find((x: { id: string }) => x.id === 'failure').warning.alternatives, ['fix'])
  const graph = await k('graph', { from: 'Task:next', direction: 'out', to: 'Task:start' })
  assert.equal(graph.path[0].source, 'fix')
  assert.ok(graph.cycles.length)
  assert.ok(
    (await k('graph', { from: 'File:client.ts', impact: true, depth: 5 })).affected.includes('Task:next'),
  )
  const who = actor(),
    cli = await f.cli(['brief', '--task', 'next'], who)
  assert.ok(cli.knowledge?.length || cli.knowledgeRef)
  const mcp = await f.mcp(who)
  const args = { q: 'Connector', agent: 'author', role: 'developer', version: 'a', limit: 1 }
  assert.deepEqual(
    await mcp(memoryTool, { action: 'hybrid', input: JSON.stringify(args) }),
    await k('hybrid', args),
  )
  const order = {
    id: 'pause',
    request: randomUUID(),
    scope: { kind: 'project' },
    text: 'Hold',
    effect: 'stop',
  }
  assert.ok((await f.call('directive', 'publish', order)).ok)
  assert.equal((await k('hybrid', { q: 'Connector' })).directives[0].effect, 'stop')
  assert.ok(
    (await f.call('directive', 'revoke', { id: 'pause', previous: 1, request: randomUUID(), reason: 'Done' }))
      .ok,
  )
  assert.deepEqual((await k('hybrid', { q: 'Connector' })).directives, [])
  await k('withdraw', { id: 'fix', expected: 1 })
  assert.equal((await k('graph', { from: 'File:client.ts' })).edges.length, 0)
  assert.ok(!JSON.stringify(await k('hybrid', { q: 'reconnect' })).includes('Connector reconnect'))
})
test('Mock inference, batch deduplication, safe model switch, cost controls and quarantine', async (t) => {
  const f = await setup(t),
    k = access(f)
  local(f)
  await f.configure()
  for (const id of ['one', 'two']) await k('put', { item: card(id, 'River Delta'), expected: 0 })
  await k('build')
  const preview = await k('estimate')
  assert.equal(preview.missing, 1)
  assert.equal(f.calls.length, 0)
  assert.equal((await k('embed')).processed, 1)
  assert.equal((await k('embed')).processed, 0)
  assert.equal(f.calls.length, 1)
  await k('encode', { q: 'stream' })
  const results = await k('hybrid', { q: 'stream', mode: 'vector' })
  assert.equal(results.items.length, 2)
  await k('extract')
  assert.equal((await k('graph', { from: 'Tool:River' })).edges.length, 0)
  assert.equal((await k('graph', { from: 'Tool:River', hypotheses: true })).edges[0].method, 'hypothesis')
  f.c.memory.embed.dimensions = 4
  await f.configure()
  assert.equal((await k('estimate')).missing, 1)
  await k('embed')
  assert.deepEqual((await k('hybrid', { q: 'stream', mode: 'vector' })).items, [])
  f.c.memory.embed.budget.day = 0
  f.c.providers[0].requestFee = 10
  await f.configure()
  const denied = await f.call('knowledge', 'encode', { q: 'probe' })
  assert.equal(denied.error.code, 'MEMORY_BUDGET')
  f.c.memory.embed.budget.day = 10
  await f.configure()
  f.mock(() => {
    throw Error('offline')
  })
  assert.equal((await f.call('knowledge', 'encode', { q: 'probe' })).ok, false)
  assert.equal((await f.call('knowledge', 'encode', { q: 'probe' })).ok, false)
  assert.equal((await k('search', { q: 'Delta' })).items.length, 2)
  assert.equal((await k('hybrid', { q: 'Delta' })).items.length, 2)
  for (const id of ['one', 'two']) await k('withdraw', { id, expected: 1 })
  assert.equal(dbOf(f).prepare('SELECT count(*) n FROM memory_cache').get()?.n, 0)
})
test('Removal of a source grant immediately affects graph and search before another build', async (t) => {
  const f = await fixture(t),
    k = access(f)
  mkdirSync(join(f.root, 'docs'))
  const path = join(f.root, 'docs', 'notes.md')
  writeFileSync(path, 'VisibleCanary')
  f.config.sourceRead = { roots: ['docs'] }
  f.config.knowledge.files = ['docs/notes.md']
  f.update()
  await k('index')
  await k('build')
  const graph = () => k('graph', { from: 'File:docs/notes.md' })
  assert.ok((await graph()).edges.length)
  unlinkSync(path)
  assert.equal((await graph()).edges.length, 0)
  assert.equal((await k('hybrid', { q: 'VisibleCanary' })).items.length, 0)
})
test('Chunking preserves scalar boundaries across generated edit histories', () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom('a', 'b', '?', '.', String.fromCodePoint(128578)), {
        minLength: 1,
        maxLength: 130,
      }),
      (a) => {
        const s = a.join('').repeat(50),
          all = chunks(s)
        assert.equal(all.join(''), s)
        assert.ok(all.every((x) => x.length <= 1200 && !/[\ud800-\udfff]/u.test(x)))
      },
    ),
    { seed: 2031, numRuns: 120 },
  )
})

test('Allowlisted Git export, long documents, revisions and advisory routes use one service', async (t) => {
  const f = await fixture(t),
    k = access(f)
  mkdirSync(join(f.root, 'docs'))
  const commit = '1a2b3c4d'.repeat(5)
  writeFileSync(join(f.root, 'docs', 'version.log'), commit + '\tRepair discovery')
  const note = join(f.root, 'docs', 'report.md')
  writeFileSync(note, 'Archive '.repeat(8100) + 'VisibleTail')
  f.config.sourceRead = { roots: ['docs'] }
  f.config.knowledge.adapters = [
    { kind: 'git', path: 'docs/version.log' },
    { kind: 'report', path: 'docs/report.md' },
  ]
  f.update()
  await f.add('work', 'Repair discovery')
  await k('index')
  const got = await k('search', { q: 'VisibleTail' })
  assert.ok(got.items[0]?.id)
  assert.equal((await k('search', { q: '1a2b3c4d' })).items[0].category, 'git')
  await k('build')
  assert.ok((await k('graph', { from: 'Commit:' + commit })).edges.length)
  const changed = await f.cli(['changes', '--task', 'work'])
  assert.ok(changed.ok, JSON.stringify(changed))
  assert.ok(changed.knowledgeRef)
  assert.equal((await k('index')).written, 0)
  writeFileSync(note, 'Shorter revision')
  assert.deepEqual((await k('search', { q: 'VisibleTail' })).items, [])
  await k('index')
  assert.deepEqual((await k('search', { q: 'VisibleTail' })).items, [])
  f.config.knowledge.adapters = []
  f.update()
  assert.deepEqual((await k('graph', { from: 'Commit:' + commit })).edges, [])
})
test('Concurrent budget reservations, independent inference switches, one-call fallback and recovery', async (t) => {
  const f = await setup(t),
    k = access(f)
  local(f)
  f.c.providers[0].parallel = 4
  f.c.bindings[0].parallel = 4
  f.c.providers[0].requestFee = 10
  f.c.memory.embed.budget.day = 10
  await f.configure()
  await k('put', { item: card('source', 'River Delta'), expected: 0 })
  await k('build')
  const ask = async (q: string) => f.call('knowledge', 'encode', { q })
  let release!: () => void
  const gate = new Promise<void>((yes) => {
    release = yes
  })
  f.mock(async () => {
    await gate
    return Response.json({ usage: { prompt_tokens: 2 }, data: [{ index: 0, embedding: [1, 0, 0] }] })
  })
  const first = ask('one')
  for (let i = 0; i < 100 && !f.calls.length; i++) await new Promise((r) => setTimeout(r, 5))
  try {
    assert.equal((await ask('two')).error.code, 'MEMORY_BUDGET')
    assert.equal(f.calls.length, 1)
  } finally {
    release()
  }
  assert.ok((await first).ok)
  const fallback = await k('recall', { q: 'River' })
  assert.equal(fallback.fallback, 'MEMORY_BUDGET')
  assert.equal(fallback.items[0].id, 'source')
  local(f)
  await f.configure()
  assert.ok((await ask('two')).ok)
  assert.equal((await k('extract')).processed, 1)
  const before = f.calls.length
  f.c.memory.embed.model = 'responses'
  f.c.bindings[0].models.push('responses')
  await f.configure()
  const estimate = await k('estimate')
  assert.ok(estimate.denied)
  assert.equal((await k('embed')).processed, 0)
  assert.equal(f.calls.length, before)
})
test('A replacement agent sees the verified repair and the prior failed attempt after a checkpoint', async (t) => {
  const f = await fixture(t),
    k = access(f)
  await f.add('case', 'Recover connector')
  const writer = actor(),
    reader = actor()
  for (const [id, category, summary] of [
    ['one', 'failure', 'Connector timed out'],
    ['two', 'solution', 'Recover connector with a fresh handle'],
  ]) {
    await k('put', {
      expected: 0,
      item: card(id, summary, {
        category,
        tasks: ['case'],
        confidence: 'confirmed',
        evidence: ['test-output'],
        agent: writer.sessionUuid,
      }),
    })
  }
  await k('build')
  const mcp = await f.mcp(reader)
  const brief = await mcp(briefTool, { task: 'case' })
  assert.equal(brief.knowledge.length, 2)
  assert.ok(brief.knowledge.some((x: { warning?: boolean }) => x.warning))
  const next = await mcp(memoryTool, {
    action: 'hybrid',
    input: JSON.stringify({ context: 'case', q: 'connector' }),
  })
  assert.equal(next.items.find((x: { id: string }) => x.id === 'one').warning.alternatives[0], 'two')
  t.diagnostic('Second session recovered one repair and one advisory in its task brief. No model request.')
})

test('Reading a long operator recall does not dispatch again on continuation', async (t) => {
  const f = await setup(t),
    k = access(f)
  local(f)
  await f.configure()
  await k('put', { item: card('long', 'River Delta', { summary: 'River '.repeat(510) }), expected: 0 })
  await k('build')
  await k('embed')
  const count = f.calls.length
  const result = await k('recall', { q: 'stream' })
  assert.equal(result.items[0].id, 'long')
  assert.equal(f.calls.length, count + 1)
})
