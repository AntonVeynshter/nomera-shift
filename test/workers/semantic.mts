import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { digest } from '../../src/workers/core.mjs'
import { loadProject } from '../../src/profile-composition.mjs'
import { setup } from './mock.mts'
import { toolsForCaller } from '../../src/workers/gateway.mjs'

const role = 'knowledge-manager'
const providerRequestId = 'req_0123456789abcdef0123456789abcdef'
const usage = { input_tokens: 100, output_tokens: 20 }
const examples = [
  ['The tool Compass uses the resource Magnet for navigation.', 'Compass', 'Magnet'],
  ['The tool Violin uses the resource Rosin for playing music.', 'Violin', 'Rosin'],
  ['Tool:Telescope uses Resource:Lens.', 'Telescope', 'Lens'],
]
const edge = (from: string, to: string) => ({
  from: { type: 'Tool', span: from },
  relation: 'uses',
  to: { type: 'Resource', span: to },
  confidence: 0.9,
})
function response(text: string, extra: object = {}, id = providerRequestId) {
  return Response.json({
    id: 'resp_do_not_use_as_request_id',
    status: 'completed',
    output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
    usage,
    ...extra,
  }, { headers: { 'x-request-id': id } })
}
const tool = (group: string) => toolsForCaller().find((x) => x.name.endsWith('_' + group))!.name
async function project(t: TestContext, sentences = [examples[1][0]], grant = true) {
  const f = await setup(t)
  const model = 'responses'
  f.c.providers[1].model = f.config.usage.prices.find(
    (x: { id: string }) => x.id === 'tariff-responses',
  ).model = 'gpt-4.1-mini'
  f.update()
  f.c.bindings[0].models.push(model)
  f.c.memory = { extract: { role, model, version: 'v1', budget: { day: 500000, month: 1000000 } } }
  await f.configure()
  const k = (op: string, data = {}) => f.call('knowledge', op, data)
  for (const [i, summary] of sentences.entries()) {
    const item = { id: 'source-' + i, title: summary, category: 'procedure', summary, source: 'log' }
    assert.equal((await k('put', { expected: 0, item })).ok, true)
  }
  assert.equal((await k('build')).ok, true)
  const estimate = await k('estimate', { kind: 'extract' })
  assert.equal(estimate.ok, true, JSON.stringify(estimate))
  assert.equal(f.calls.length, 0)
  if (grant) {
    f.c.memory.extract.grant = estimate.hashes
    await f.configure()
  }
  const last = async () => {
    const id = (await f.ai('status')).recent[0].id
    const result = await f.ai('results', { id })
    assert.equal(result.ok, true)
    assert.equal(result.attempts.length, 1)
    return result
  }
  return { ...f, k, last, estimate }
}

for (const [sentence, from, to] of examples) {
  test('Responses extraction keeps exact spans as hypotheses for ' + from, async (t) => {
    const f = await project(t, [sentence])
    const mcp = await f.mcp()
    f.mock(() => response(JSON.stringify({ edges: [edge(from, to)] })))
    const result = from === 'Violin'
      ? await mcp(tool('knowledge'), { action: 'extract' })
      : await f.k('extract')
    const payload = JSON.parse(f.calls[0].body)
    assert.match(f.calls[0].url, /\/responses$/)
    assert.equal(payload.model, 'gpt-4.1-mini')
    assert.equal(payload.store, false)
    assert.equal(payload.tools, undefined)
    assert.ok(JSON.parse(payload.input[0].content[0].text).passage.includes(sentence))
    assert.ok(payload.text?.format, 'Responses requires a dedicated strict format')
    const { type, strict, schema } = payload.text.format
    assert.equal(type, 'json_schema')
    assert.equal(strict, true)
    assert.equal(schema.type, 'object')
    assert.deepEqual(schema.required, ['edges'])
    const link = schema.properties.edges.items
    for (const obj of [schema, link, link.properties.from, link.properties.to]) {
      assert.equal(obj.additionalProperties, false)
      assert.deepEqual(obj.required, Object.keys(obj.properties))
    }
    assert.ok(link.properties.relation.enum.includes('uses'))
    assert.ok(link.properties.from.properties.type.enum.includes('Tool'))
    assert.equal(result.processed, 1, JSON.stringify(result))
    const graph = { from: 'Tool:' + from, to: 'Resource:' + to }
    assert.equal((await f.k('graph', graph)).edges.length, 0)
    const visible = await mcp(tool('knowledge'), {
      action: 'graph', input: JSON.stringify({ ...graph, hypotheses: true }),
    })
    assert.equal(visible.path[0].method, 'hypothesis')
    assert.equal(visible.path[0].relation, 'uses')
    assert.equal(visible.path[0].confidence, 0.9)
    assert.equal((await f.k('extract')).networkRequests, 0)
    assert.equal(f.calls.length, 1)
    const saved = await f.last()
    assert.equal(saved.state, 'done')
    assert.equal(saved.attempts[0].providerRequestId, providerRequestId)
    assert.equal(saved.attempts[0].spent, 360)
  })
}

test('A complete empty list is cacheable and asserts no links', async (t) => {
  const f = await project(t)
  f.mock(() => response('{"edges":[]}'))
  assert.equal((await f.k('extract')).processed, 1)
  assert.equal((await f.k('extract')).networkRequests, 0)
  assert.equal((await f.k('graph', { from: 'Tool:Violin', hypotheses: true })).edges.length, 0)
  assert.equal(f.calls.length, 1)
})

const good = edge('Violin', 'Rosin')
const invalid = [
  ['EMPTY_RESPONSE', 'decode', '   ', {}],
  ['INVALID_JSON', 'decode', 'broken payload user@example.org', {}],
  ['INVALID_EXTRACTION', 'decode', '[{"from":"Violin","relation":"uses","to":"Rosin","confidence":1}]', {}],
  ['INVALID_EXTRACTION', 'decode', JSON.stringify({ edges: [{ ...good, confidence: 'secret' }] }), {}],
  ['INVALID_EXTRACTION', 'decode', JSON.stringify({ edges: [good], extra: 'user@example.org' }), {}],
  ['INVALID_EXTRACTION', 'decode', JSON.stringify({ edges: [{ ...good, relation: 'executes' }] }), {}],
  ['INVALID_EXTRACTION', 'decode', JSON.stringify({ edges: [{ ...good, confidence: 1.1 }] }), {}],
  ['INVALID_EXTRACTION', 'decode', JSON.stringify({ edges: Array(17).fill(good) }), {}],
  ['INVALID_EXTRACTION', 'decode', JSON.stringify({ edges: [good, { ...good, to: { type: 'Unknown', span: 'Rosin' } }] }), {}],
  ['UNSUPPORTED_ENTITY', 'validate', JSON.stringify({ edges: [good, edge('Violin', 'WAX')] }), {}],
  ['UNSUPPORTED_ENTITY', 'validate', JSON.stringify({ edges: [edge('Violin', 'rosin')] }), {}],
  ['INCOMPLETE_EXTRACTION', 'decode', '{"edges":[]}', { status: 'incomplete' }],
  ['PROVIDER_REFUSAL', 'decode', '', {
    output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'user@example.org' }] }],
  }],
] as const
for (const [i, [code, stage, answer, extra]] of invalid.entries()) {
  test('Measured usage survives rejected output ' + i + ' ' + code, async (t) => {
    const f = await project(t)
    f.mock(() => response(answer, extra))
    const mcp = await f.mcp()
    const result = i % 2 ? await mcp(tool('knowledge'), { action: 'extract' }) : await f.k('extract')
    const saved = await f.last()
    const attempt = saved.attempts[0]
    const inspected = await mcp(tool('ai'), { action: 'results', input: JSON.stringify({ id: saved.id }) })
    assert.deepEqual(inspected, saved)
    t.diagnostic(JSON.stringify({ code: result.error?.code, state: saved.state, error: saved.error,
      attempt: attempt.state, spent: attempt.spent, stage: attempt.stage }))
    assert.equal(saved.state, 'failed')
    assert.equal(saved.error, code)
    assert.equal(attempt.state, 'measured')
    assert.equal(attempt.spent, 360)
    assert.equal(attempt.stage, stage)
    assert.equal(attempt.providerRequestId, providerRequestId)
    assert.deepEqual(result.error, { code, stage, providerRequestId, run: saved.id })
    const expenses = await f.ai('expenses', { role })
    assert.equal(expenses.limits[0].held, 0)
    assert.equal(expenses.limits[0].spent, 360)
    assert.doesNotMatch(JSON.stringify({ result, saved, expenses }), /Violin|Rosin|secret|example\.org|resp_do_not/)
    assert.equal((await f.k('estimate', { kind: 'extract' })).missing, 1)
    assert.equal((await f.k('graph', { from: 'Tool:Violin', hypotheses: true })).edges.length, 0)
    assert.equal(f.calls.length, 1)
  })
}

const uncertain = [
  ['PROVIDER_TIMEOUT', 'transport', () => { throw new DOMException('secret', 'TimeoutError') }],
  ['USAGE_UNCERTAIN', 'usage', () => response('{"edges":[]}', { usage: { input_tokens: 20 } })],
  ['USAGE_UNCERTAIN', 'usage', () => response('not json', { usage: null })],
  ['INVALID_RESPONSE', 'response', () => new Response('broken', { headers: { 'x-request-id': providerRequestId } })],
  ['HTTP_502', 'transport', () => new Response('secret', { status: 502, headers: { 'x-request-id': providerRequestId } })],
] as const
for (const [i, [code, stage, mock]] of uncertain.entries()) {
  test('Uncertain charge blocks CLI and MCP repeat ' + i + ' ' + code, async (t) => {
    const f = await project(t)
    f.mock(mock)
    // Pin the pre-structured space so upgrading cannot bypass an outstanding hold.
    assert.equal(f.estimate.space, 'b4edcd6eff45e8280081224005f23620189a5a3edacb2a0c6c3811eccf957566')
    const result = await f.k('extract')
    const saved = await f.last()
    const attempt = saved.attempts[0]
    const mcp = await f.mcp()
    assert.equal((await mcp(tool('knowledge'), { action: 'extract' })).error.code, 'UNRESOLVED_CHARGES')
    assert.equal((await f.k('extract')).error.code, 'UNRESOLVED_CHARGES')
    assert.equal(f.calls.length, 1)
    assert.equal(saved.state, 'unknown')
    assert.equal(attempt.state, 'unknown')
    assert.equal(attempt.spent, null)
    assert.ok(attempt.hold > 0)
    assert.equal((await f.ai('expenses', { role })).limits[0].held, attempt.hold)
    assert.equal(saved.error, code)
    assert.equal(result.error.code, code)
    assert.equal(attempt.stage, stage)
    assert.equal(attempt.providerRequestId, code === 'PROVIDER_TIMEOUT' ? null : providerRequestId)
    assert.doesNotMatch(JSON.stringify({ result, saved }), /secret|broken|resp_do_not/)
  })
}

test('Request ID cannot contain a provider message or credentials', async (t) => {
  const f = await project(t)
  f.mock(() => response('', {}, 'req_sk-testfakecredential123/user@example.org'))
  const result = await f.k('extract')
  const saved = await f.last()
  assert.equal(saved.attempts[0].providerRequestId, null)
  assert.doesNotMatch(JSON.stringify({ result, saved }), /testfakecredential|example\.org|resp_do_not/)
})

test('Estimate and extract deny two distinct ungranted passages across six copies', async (t) => {
  const pair = examples.slice(0, 2).map(([text]) => text)
  const f = await project(t, [...pair, pair[0]], false)
  const result = await f.k('extract')
  t.diagnostic(JSON.stringify({ estimate: f.estimate.denied, extract: result.denied, calls: f.calls.length }))
  assert.equal(f.estimate.denied, 2)
  assert.equal(f.estimate.hashes.length, 2)
  assert.equal(result.denied, 2)
  assert.equal(result.processed, 0)
  assert.equal(f.calls.length, 0)
})

test('Existing local memory needs approved accounting, per-operation grants and budgets for backfill', async t => {
  const f = await setup(t)
  const k = (op: string, input = {}) => f.call('knowledge', op, input)
  const mcp = await f.mcp()
  const run = (action: string, input = {}) => mcp(tool('knowledge'), { action, input: JSON.stringify(input) })
  const sentences = examples.map(([text]) => text)
  const personal = 'Contact test@example.org'
  const accounting = f.config.usage
  delete f.config.usage
  f.update()
  for (const [i, summary] of [...sentences, sentences[0], personal].entries()) {
    const item = { id: 'bulk-' + i, title: summary, category: 'procedure', summary, source: 'log' }
    assert.equal((await k('put', { expected: 0, item })).ok, true)
  }
  assert.equal((await k('build')).ok, true)
  for (const kind of ['embed', 'extract'])
    assert.equal((await run('estimate', { kind })).error.code, 'USAGE_NOT_CONFIGURED')
  f.config.usage = accounting
  const responses = f.c.providers[1]
  const tariff = accounting.prices.find((x: { id: string }) => x.id === 'tariff-responses')
  responses.model = tariff.model = 'gpt-4.1-mini'
  const vector = { ...responses, id: 'vectors', priceId: 'vector-price', model: 'text-embedding-3-small' }
  f.c.providers.push(vector)
  accounting.prices.push({ ...tariff, id: vector.priceId, model: vector.model })
  f.update()
  const binding = f.c.bindings[0]
  binding.models = [responses.id, vector.id]
  const grant = [sentences[0], sentences[1], personal].map((s) => digest(s))
  const opts = { role, version: 'v1', budget: { day: 150000, month: 200000 } }
  f.c.memory = {
    embed: { ...opts, model: vector.id, dimensions: 256, grant },
    extract: { ...opts, model: responses.id, grant: [], budget: { day: 0, month: 0 } },
  }
  binding.external = false
  await f.configure()
  assert.equal((await k('embed')).error.code, 'EXTERNAL_ACCESS_DENIED')
  binding.external = true
  await f.configure()
  assert.equal((await run('extract')).processed, 0)
  assert.equal((await k('estimate', { kind: 'extract' })).denied, 4)
  f.c.memory.extract.grant = grant
  await f.configure()
  assert.equal((await k('extract')).error.code, 'MEMORY_BUDGET')
  f.c.memory.extract.budget = opts.budget
  await f.configure()
  assert.equal(f.calls.length, 0)
  f.mock((url, init) => {
    const body = JSON.parse(String(init.body))
    if (url.endsWith('/embeddings')) {
      assert.equal(body.model, vector.model)
      assert.equal(body.dimensions, 256)
      return Response.json({
        usage: { prompt_tokens: 24 },
        data: body.input.map((_: string, index: number) => ({
          index, embedding: Array.from({ length: 256 }, (_, i) => Number(i === index)),
        })),
      })
    }
    const passage = JSON.parse(body.input[0].content[0].text).passage
    const [, from, to] = examples.find(([text]) => text === passage)!
    return response(JSON.stringify({ edges: [edge(from, to)] }))
  })
  const estimate = await run('estimate', { kind: 'extract', batch: 1 })
  assert.equal(estimate.denied, 2)
  assert.equal(estimate.networkRequests, 0)
  const vectors = await k('embed')
  assert.equal(vectors.processed, 2)
  assert.equal(vectors.denied, 2)
  const first = await run('extract', { batch: 1 })
  assert.equal(first.hasMore, true)
  assert.equal(first.denied, 2)
  const second = await k('extract', { batch: 1 })
  assert.equal(second.hasMore, false)
  assert.equal(second.denied, 2)
  assert.equal((await k('extract')).networkRequests, 0)
  assert.equal((await run('embed')).networkRequests, 0)
  assert.equal(f.calls.length, 3)
  assert.doesNotMatch(JSON.stringify(f.calls), /Telescope|example\.org/)
  assert.equal((await run('graph', { from: 'Tool:Violin', hypotheses: true })).edges.length, 1)
  const costs = (await f.ai('expenses', { role })).limits[0]
  assert.equal(costs.spent, 768)
  assert.equal(costs.held, 0)
  t.diagnostic(JSON.stringify({ bulk: true, requests: f.calls.length, spent: costs.spent, held: costs.held }))
})

test('A paid step never opens unapproved documents and an estimate can be paged', async t => {
  const f = await project(t, [examples[1][0]])
  const texts = Array.from({ length: 12 }, (_, i) => `Unapproved passage number ${i}.`)
  for (const [i, summary] of texts.entries()) {
    const item = { id: 'noise-' + String(i).padStart(2, '0'), title: summary, category: 'procedure', summary, source: 'log' }
    assert.equal((await f.k('put', { expected: 0, item })).ok, true)
  }
  assert.equal((await f.k('build')).ok, true)

  // Pages cover every reviewable hash exactly once without an authority change.
  const whole = await f.k('estimate', { kind: 'extract' })
  assert.equal(whole.missing, 13)
  assert.equal('nextAfter' in whole, false)
  const seen: string[] = []
  let after: string | undefined, pages = 0
  do {
    const page = await f.k('estimate', { kind: 'extract', documents: 5, ...(after && { after }) })
    assert.equal(page.ok, true, JSON.stringify(page))
    seen.push(...page.hashes)
    after = page.nextAfter ?? undefined
    pages++
  } while (after)
  assert.equal(pages, 3)
  assert.deepEqual([...seen].sort(), [...whole.hashes].sort())
  const approved = await f.k('estimate', { kind: 'extract', approved: true })
  assert.deepEqual([approved.missing, approved.denied, approved.batches], [1, 12, 1])
  assert.equal((await f.k('estimate', { after: 'source-0' })).error.code, 'INVALID_PAGE')
  assert.equal((await f.k('extract', { approved: true })).error.code, 'INVALID_OPERATION')

  // Unreadable bodies prove that selection does not parse the rejected records.
  const db = new DatabaseSync(loadProject(f.root, { purpose: 'task', capability: 'task' }).dbPath)
  db.exec("UPDATE knowledge_versions SET doc='not json' WHERE id LIKE 'noise-%'")
  db.close()
  f.mock(() => response(JSON.stringify({ edges: [edge('Violin', 'Rosin')] })))
  const result = await f.k('extract')
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.deepEqual([result.processed, result.denied, result.hasMore], [1, 12, false])
  assert.equal(f.calls.length, 1)
  assert.doesNotMatch(JSON.stringify(f.calls), /Unapproved passage/)
})

test('An approved estimate never prices a damaged entry whose grant was revoked', async t => {
  const f = await project(t, [examples[0][0], examples[1][0]])
  const [compass, violin] = examples.map(([text]) => digest(text))
  const vector = { ...f.c.providers[1], id: 'vectors', priceId: 'vector-price', model: 'text-embedding-3-small' }
  f.c.providers.push(vector)
  const prices = f.config.usage.prices
  prices.push({ ...prices.find((x: { id: string }) => x.id === 'tariff-responses'), id: vector.priceId, model: vector.model })
  f.update()
  f.c.bindings[0].models.push(vector.id)
  const { embed, extract } = f.c.memory = {
    embed: { ...f.c.memory.extract, model: vector.id, dimensions: 256, grant: [compass] },
    extract: { ...f.c.memory.extract, grant: [violin] },
  }
  await f.configure()
  f.mock((url) => url.endsWith('/embeddings')
    ? Response.json({ usage: { prompt_tokens: 12 }, data: [{ index: 0, embedding: Array.from({ length: 256 }, (_, i) => Number(i === 0)) }] })
    : response('{"edges":[]}'))
  assert.equal((await f.k('embed')).processed, 1)
  assert.equal((await f.k('extract')).processed, 1)
  const db = new DatabaseSync(loadProject(f.root, { purpose: 'task', capability: 'task' }).dbPath)
  db.exec("UPDATE memory_cache SET seal='bad'")
  db.close()

  // Damage still covered by a grant stays priced and repairable.
  for (const [kind, hash] of [['embed', compass], ['extract', violin]]) {
    const e = await f.k('estimate', { kind, approved: true })
    assert.deepEqual([e.missing, e.damaged, e.batches, e.denied, e.hashes], [1, 1, 1, 1, [hash]])
  }
  embed.grant = []
  extract.grant = []
  await f.configure()
  for (const kind of ['embed', 'extract']) {
    for (const page of [{}, { documents: 1 }, { documents: 1, after: 'source-0' }]) {
      const e = await f.k('estimate', { kind, approved: true, ...page })
      assert.equal(e.ok, true, JSON.stringify(e))
      assert.deepEqual([e.missing, e.damaged, e.batches, e.maxMicros, e.hashes], [0, 0, 0, 0, []])
      assert.equal(e.denied, 'documents' in page ? 1 : 2)
    }
    const review = await f.k('estimate', { kind })
    assert.deepEqual([review.missing, review.damaged, review.denied], [2, 1, 2])
    assert.equal((await f.k(kind)).processed, 0)
  }
  assert.equal(f.calls.length, 2)
  embed.grant = [compass]
  await f.configure()
  assert.equal((await f.k('embed')).processed, 1)
  assert.equal((await f.k('estimate', { kind: 'embed', approved: true })).damaged, 0)
})

test('A source withdrawn in flight rejects publication while preserving the charge', async t => {
  const f = await project(t)
  f.mock(async () => {
    assert.equal((await f.k('withdraw', { id: 'source-0', expected: 1 })).ok, true)
    return response(JSON.stringify({ edges: [good] }))
  })
  const answer = await f.k('extract')
  assert.equal(answer.error.code, 'SOURCE_CHANGED')
  const result = await f.last()
  assert.equal(result.state, 'failed')
  assert.equal(result.attempts[0].stage, 'validate')
  assert.equal(result.attempts[0].spent, 360)
  assert.equal((await f.k('graph', { from: 'Tool:Violin', hypotheses: true })).edges.length, 0)
})

test('A malformed vector with confirmed usage cannot turn into a held charge', async t => {
  const f = await project(t)
  f.c.memory.embed = { ...f.c.memory.extract, dimensions: 3 }
  await f.configure()
  f.mock(() => Response.json({ usage: { prompt_tokens: 20 }, data: [{ index: 0, embedding: [1] }] }))
  const result = await f.k('embed')
  assert.equal(result.error.code, 'INVALID_VECTOR')
  const saved = await f.last()
  assert.equal(saved.state, 'failed')
  assert.equal(saved.attempts[0].state, 'measured')
  assert.equal(saved.attempts[0].spent, 40)
  assert.equal((await f.k('estimate')).missing, 1)
})
