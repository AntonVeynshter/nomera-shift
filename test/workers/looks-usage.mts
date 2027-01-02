import assert from 'node:assert/strict'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { importUsage, readUsage, sanitizeEvent, validateUsageProfile } from '../../src/usage-ledger.mjs'
import { normalizeUsage } from '../../src/usage-normalize.mjs'
import { ledger } from '../../src/workers/ledger.mjs'
import { usageRows } from '../../src/workers/look-usage.mjs'

const timestamp = '2026-12-06T23:59:59Z'
const model = 'sample-model'
const price = { id: 'usd', source: 'example', provider: 'openai', model, currency: 'USD', mode: 'flat',
  cacheTreatment: 'uniform-input-rate', effectiveFrom: '2020-01-01T00:00:00Z', perMillion: { inputTokens: '1', outputTokens: '2' } }
const response = { id: 'sample-1', model, timestamp, usage: { input_tokens: 4000, output_tokens: 1250,
  input_tokens_details: { cached_tokens: 300 }, output_tokens_details: { reasoning_tokens: 40 } } }

function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'example-usage-')))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }))
  const privateRoot = join(root, '.nomera-shift')
  mkdirSync(join(root, 'data'))
  const sources: { id: string; path: string; adapter: string; scopeId: string; context: object; format: 'jsonl' }[] = []
  const p = { root, projectId: 'example', privateRoot, dbPath: join(privateRoot, 'tasks.sqlite'),
    usage: { schemaVersion: 1, allowedRoots: ['data'], sources, prices: [] as object[] } }
  function source(id: string, rows: object[], context: object = {}, adapter = 'openai-api', scopeId = id) {
    const path = 'data/' + id + '.jsonl'
    writeFileSync(join(root, path), rows.map(row => JSON.stringify(row) + '\n').join(''))
    sources.push({ id, path, adapter, scopeId, context, format: 'jsonl' })
    return () => importUsage(p, { sourceId: id })
  }
  return { p, source, database: join(privateRoot, 'usage', 'ledger.sqlite') }
}

test('disabled and unimported sources have no counts and never create storage', t => {
  const { p, source, database } = setup(t)
  const disabled = usageRows({ ...p, usage: undefined })
  assert.equal(disabled.configured, false)
  const load = source('one', [{ id: 'r', model: 'MODEL_UNKNOWN', timestamp, usage: { input_tokens: 0 } }])
  const empty = usageRows(p)
  assert.equal(empty.configured, true)
  assert.equal(empty.unavailable, false)
  assert.equal(empty.total.input, null)
  assert.equal(existsSync(database), false)
  load()
  const before = readFileSync(database)
  writeFileSync(join(p.root, 'data', 'one.jsonl'), 'unreadable')
  const rows = usageRows(p)
  assert.equal(rows.total.input, '0')
  assert.equal(rows.total.output, null)
  assert.equal(rows.total.partial, true)
  assert.deepEqual(rows.total.estimated, [])
  assert.equal(rows.model[0]?.key, null)
  assert.equal(rows.task[0]?.key, null)
  assert.equal(rows.agent[0]?.key, null)
  assert.deepEqual(readFileSync(database), before)
  writeFileSync(database, 'broken synthetic ledger')
  const broken = usageRows(p)
  assert.equal(broken.unavailable, true)
  assert.equal(broken.total.input, null)
  assert.ok(!JSON.stringify(broken).includes(p.root))
})

test('one observation per request, exact UTC groups, no cache or reasoning double counts, separate currencies', t => {
  const { p, source } = setup(t)
  p.usage.prices.push(price, { ...price, model: 'other', id: 'eur', currency: 'EUR' })
  const agentId = '881d60a8-805e-4e1f-b57a-d73dc411ff71'
  const context = { agentId, taskId: 'a' }
  const first = source('one', [response], context)
  first()
  first()
  source('copy', [response], context, 'openai-api', 'one')()
  source('two', [{ id: 'sample-2', model: 'other', timestamp: '2026-12-07T01:00:00+01:00',
    usage: { input_tokens: 100, output_tokens: 25 } }], { agentId: agentId.toUpperCase(), taskId: 'b' })()
  const result = usageRows(p)
  assert.equal(result.total.records, 2)
  assert.equal(result.total.input, '4100')
  assert.equal(result.total.output, '1275')
  assert.deepEqual(result.total.estimated, [{ currency: 'EUR', amount: '0.00015' }, { currency: 'USD', amount: '0.0065' }])
  assert.deepEqual(result.agent.map(r => [r.key, r.records]), [[agentId, 2]])
  assert.deepEqual(result.task.map(r => [r.key, r.output]), [['a', '1250'], ['b', '25']])
  assert.deepEqual(result.model.map(r => [r.key, r.input]), [['other', '100'], [model, '4000']])
  assert.deepEqual(result.day.map(r => r.key), ['2026-12-07', '2026-12-06'])
  assert.deepEqual(result.week.map(r => r.key), ['2026-12-07', '2026-11-30'])
  assert.ok(!JSON.stringify(result).includes(response.id))
})

test('visible text estimates and conflicting observations do not contribute to tokens or prices', t => {
  const { p, source } = setup(t)
  p.usage.prices.push(price)
  source('text', [{ schemaVersion: 1, id: 'visible', provider: 'openai', model, timestamp,
    inputTokens: '33', outputTokens: '44', estimator: { name: 'example', version: '1', model,
      contentScope: 'visible-messages', contentSha256: 'a'.repeat(64) } }], {}, 'estimated-usage')()
  assert.equal(readUsage(p).records.length, 1)
  assert.equal(usageRows(p).total.records, 0)
  source('one', [response])()
  assert.equal(usageRows(p).total.input, '4000')
  source('different', [{ ...response, usage: { ...response.usage, input_tokens: 4500 } }], {}, 'openai-api', 'one')()
  const rows = usageRows(p)
  assert.equal(rows.unavailable, false)
  assert.equal(rows.total.partial, true)
  assert.equal(rows.total.input, null)
  assert.deepEqual(rows.total.estimated, [])
})

test('native worker responses are counted once alongside imports without guessing unknown tariffs', t => {
  const { p, source } = setup(t)
  p.usage.prices.push(price)
  source('huge', [{ id: 'large', timestamp, model: 'other', usage: { input_tokens: '9007199254740993', output_tokens: 0 } }])()
  const db = ledger(p, true)
  assert.ok(db)
  try {
    const normalized = normalizeUsage('openai', { input_tokens: 40, output_tokens: 10 })
    const origin = { adapter: 'worker', id: 'worker', scopeId: 'worker', version: '1', requestId: 'attempt', schema: normalized.schema }
    const event = sanitizeEvent({ schemaVersion: 1, id: 'worker:attempt', projectId: p.projectId, client: 'worker',
      timestamp, observedAt: timestamp, provider: 'openai', model, agentId: 'worker-a', taskId: 'bridge',
      runId: 'worker-a', role: 'tester', phase: 'testing', source: origin, metrics: normalized.metrics,
      status: 'final', granularity: 'request' }, validateUsageProfile(p, { required: true })!, origin)
    db.prepare('INSERT INTO records(id,json,fingerprint,source_id,generation) VALUES(?,?,?,?,?)')
      .run(event.id, JSON.stringify(event), 'synthetic', 'worker', '1')
  } finally { db.close() }
  const rows = usageRows(p)
  assert.equal(rows.total.input, '9007199254741033')
  assert.equal(rows.total.output, '10')
  assert.equal(rows.total.records, 2)
  assert.equal(rows.total.partial, true)
  assert.deepEqual(rows.total.estimated, [{ currency: 'USD', amount: '0.00006' }])
  assert.equal(rows.task.find(r => r.key === 'bridge')?.input, '40')
  assert.equal(rows.agent.find(r => r.key === 'worker-a')?.output, '10')
})

test('updated session totals replace earlier snapshots and never add to overlapping requests', t => {
  const { p, source } = setup(t)
  const id = 'sample-session'
  const meta = { type: 'session_meta', payload: { id, timestamp, model } }
  const count = (input: number, output: number) => ({ timestamp, type: 'event_msg', payload: { type: 'token_count',
    info: { total_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: 0,
      reasoning_output_tokens: 0, total_tokens: input + output } } } })
  const load = source('session', [meta, count(100, 10)], {}, 'codex')
  load()
  assert.equal(usageRows(p).total.input, '100')
  appendFileSync(join(p.root, 'data', 'session.jsonl'), JSON.stringify(count(300, 30)) + '\n')
  load()
  const current = usageRows(p)
  assert.equal(current.total.input, '300')
  assert.equal(current.total.output, '30')
  assert.equal(current.week[0]?.partial, true)
  assert.ok(!JSON.stringify(current).includes(id))
  source('overlap', [{ ...response, session_id: id }], {}, 'openai-api', 'session')()
  assert.equal(readUsage(p).excludedRecords, 2)
  assert.equal(usageRows(p).total.input, null)
})
