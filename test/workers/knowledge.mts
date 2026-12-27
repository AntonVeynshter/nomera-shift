import './hybrid.mts'
import './hybrid-fixes.mts'
import './semantic.mts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, mkdirSync, unlinkSync, rmdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { actor, fixture } from './fixture.mts'
import { toolsForCaller } from '../../src/workers/gateway.mjs'
test('Knowledge lifecycle, ranking, conflicts, UTF-8, bound MCP, brief and access', async (t) => {
  const f = await fixture(t)
  const k = (op: string, data: object = {}) => f.call('knowledge', op, data)
  await f.add('t-01', 'RangeError in readHeader')
  const term = 'Überprüfung-Ø-測'
  const sample = {
    id: 'api-1',
    title: 'RangeError in readHeader',
    summary: 'Check header length ' + term,
    topic: 'limit',
    claim: '64',
    category: 'decision',
    source: 'maintainer',
    tasks: ['t-01'],
    version: '1.2.3',
    confidence: 'owner',
    evidence: ['decision.md'],
  }
  const put = (item: object) => k('put', { item, expected: 0 })
  assert.equal((await put(sample)).revision, 1)
  assert.equal((await put(sample)).error.code, 'REVISION_CONFLICT')
  assert.equal((await f.call('knowledge', 'withdraw', { id: 'api-1', expected: 1 }, actor())).ok, false)
  assert.equal((await put({ ...sample, id: 'less', confidence: 'hypothesis', claim: '32' })).ok, true)
  const hits = await k('search', { q: term, version: '1.2.3', task: 't-01', category: 'decision' })
  assert.equal(hits.items[0].id, 'api-1')
  assert.deepEqual(hits.items[0].conflicts, ['less'])
  assert.equal((await k('search', { q: '" OR * ~' })).items.length, 0)
  const ask = await f.mcp(actor())
  assert.equal(
    (await ask('shift_knowledge', { action: 'search', input: '{"q":"readHeader"}' })).items[0].id,
    'api-1',
  )
  assert.equal(
    (await ask('shift_knowledge', { action: 'withdraw', input: '{"id":"api-1","expected":1}' })).ok,
    false,
  )
  const brief = await ask('shift_brief', { task: 't-01' })
  assert.equal(brief.knowledge[0].id, 'api-1')
  assert.equal((await put({ ...sample, id: 'api-2', replaces: 'api-1' })).ok, true)
  assert.equal((await k('history', { id: 'api-1' })).items.length, 2)
  assert.equal((await k('show', { id: 'api-1' })).item.state, 'superseded')
  assert.equal((await k('withdraw', { id: 'less', expected: 1 })).ok, true)
  assert.equal((await k('search', { q: 'readHeader' })).items.length, 1)
  assert.equal((await k('search', { q: 'unrelated' })).items.length, 0)
  f.config.knowledge.enabled = false
  f.update()
  assert.equal((await f.cli(['brief', '--task', 't-01'])).knowledge, undefined)
  assert.equal((await k('search')).ok, false)
})
test('Incremental index respects current grants, content, revoked and missing sources', async (t) => {
  const f = await fixture(t)
  const k = (op: string, data: object = {}) => f.call('knowledge', op, data)
  await f.add('task-2', 'Check ExampleAPI')
  const file = join(f.root, 'docs', 'design.md')
  mkdirSync(join(f.root, 'docs'))
  writeFileSync(file, 'ExampleAPI architecture and buffer rollover')
  f.config.sourceRead = { roots: ['docs'] }
  f.config.knowledge = { enabled: true, directories: ['docs'], decisions: ['docs/design.md'] }
  f.update()
  assert.equal((await k('index')).written, 3)
  assert.equal((await k('index')).written, 0)
  const q = () => k('search', { q: 'rollover' })
  const doc = (await q()).items[0]
  assert.equal(doc.confidence, 'owner')
  f.config.knowledge.decisions = []
  f.update()
  assert.equal((await q()).items.length, 0)
  assert.equal((await k('index')).written, 1)
  assert.equal((await q()).items[0].confidence, 'observed')
  f.config.sourceRead.deniedPaths = ['docs/design.md']
  f.update()
  assert.equal((await q()).items.length, 0)
  delete f.config.sourceRead.deniedPaths
  f.update()
  writeFileSync(file, 'Edited ExampleAPI rollover')
  assert.equal((await k('index')).written, 1)
  unlinkSync(file)
  assert.equal((await q()).items.length, 0)
  assert.equal((await k('index')).written, 1)
  assert.equal((await k('show', { id: doc.id })).state, 'missing-or-changed')
  process.env.SHIFT_AI_KEY_SAMPLE = 'fixture-value-only'
  const result = await k('put', {
    expected: 0,
    item: {
      id: 'unsafe',
      category: 'x',
      title: 'sample',
      source: 'test',
      summary: process.env.SHIFT_AI_KEY_SAMPLE,
    },
  })
  assert.equal(result.error.code, 'SENSITIVE_CONTENT')
  assert.ok(!JSON.stringify(result).includes(process.env.SHIFT_AI_KEY_SAMPLE))
})

for (const transport of ['CLI', 'MCP']) {
  test(transport + ' knowledge reads survive a missing unrelated artifact directory', async (t) => {
    const f = await fixture(t)
    const dir = join(f.root, 'retired-artifacts')
    mkdirSync(dir)
    f.config.artifactRoots.push('retired-artifacts')
    f.update()
    const item = {
      id: 'help-1', title: 'Find the handbook', summary: 'Check the handbook',
      category: 'procedure', source: 'maintainer',
    }
    assert.equal((await f.call('knowledge', 'put', { item, expected: 0 })).ok, true)
    assert.equal((await f.call('knowledge', 'build')).ok, true)
    rmdirSync(dir)
    const ask = transport === 'MCP' ? await f.mcp(actor()) : undefined
    const tool = toolsForCaller().find(candidate => candidate.name.endsWith('_knowledge'))!.name
    const read = (action: string, input: object) => ask
      ? ask(tool, { action, input: JSON.stringify(input) })
      : f.call('knowledge', action, input, actor())
    for (const action of ['hybrid', 'search']) {
      const result = await read(action, action === 'hybrid' ? { q: 'handbook', mode: 'fts' } : { q: 'handbook' })
      assert.ok(result.ok, JSON.stringify(result))
      assert.equal(result.items[0].id, item.id)
    }
    assert.equal((await read('show', { id: item.id })).item.summary, item.summary)
    assert.equal((await read('coverage', {})).error.code, 'OWNER_LAUNCH_REQUIRED')
    const write = await f.call('knowledge', 'put', { item, expected: 1 })
    assert.equal(write.error.code, 'LOCAL_IO_ENOENT')
    if (ask) {
      const owner = await f.mcp(f.owner)
      const blocked = await owner(tool, { action: 'put', input: JSON.stringify({ item, expected: 1 }) })
      assert.equal(blocked.error.code, 'MCP_PROJECT_UNAVAILABLE')
      assert.equal((await read('history', { id: item.id })).items.length, 1)
    }
    assert.equal(existsSync(dir), false)
    f.config.knowledge.enabled = false
    f.update()
    assert.equal((await read('show', { id: item.id })).error.code, 'KNOWLEDGE_DISABLED')
  })
}
