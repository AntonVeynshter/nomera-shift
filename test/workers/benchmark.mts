// Run separately from acceptance. Time the warmed CLI service and verify every result.
import test from 'node:test'
import assert from 'node:assert/strict'
import { statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { actor, fixture } from './fixture.mts'
import { loadProject } from '../../src/profile-composition.mjs'

const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v))
const safe = (v: number) => Number(v.toFixed(3))
function stats(series: number[]) {
  const sorted = [...series].sort((a, b) => a - b)
  return {
    n: series.length,
    medianMs: safe(sorted[Math.floor(series.length / 2)]!),
    p95Ms: safe(sorted[Math.ceil(series.length * 0.95) - 1]!),
  }
}
test('Measured retrieval over a fixed labeled multilingual corpus', async (t) => {
  const f = await fixture(t)
  const db = loadProject(f.root, { purpose: 'task', capability: 'task' }).dbPath
  const k = (op: string, data: object = {}) => f.call('knowledge', op, data)
  const cases = [
    [
      'readHeader RangeError',
      'Reject headers shorter than eight bytes and keep the equality case.',
      'RangeError',
    ],
    ['SQLite SQLITE_BUSY', 'Close the mutable cursor before retrying.', 'SQLITE_BUSY'],
    ['getTask SnapshotExpired', 'Restart the same selection at offset zero.', 'SnapshotExpired'],
    ['Cache TTL_OVERFLOW', 'Represent durations in milliseconds.', 'TTL_OVERFLOW'],
    ['Parser::acceptInput', 'Strip one leading byte-order mark.', 'acceptInput'],
    ['Upload PayloadTooLarge', 'Split the payload into short sections.', 'PayloadTooLarge'],
    ['Bildprüfung Fläche', 'Measure the alpha plane independently.', 'Bildprüfung'],
    ['Résolution caméra', 'Use the active viewport.', 'camera'],
    ['restoreSession LeaseLost', 'Read current ownership first.', 'LeaseLost'],
    ['task-453 output', 'Preserve standard error.', 'task-453'],
    ['decode UTF8_BOUNDARY', 'Split only at code point boundaries.', 'UTF8_BOUNDARY'],
    ['API TimeoutError', 'Record the dispatch before sending.', 'TimeoutError'],
  ] as const
  await f.add('new', 'RangeError in readHeader')
  for (let i = 0; i < 24; i++) await f.add('history-' + i, 'Retired item ' + i)
  const before = statSync(db).size
  const first = performance.now(),
    indexed = await k('index'),
    initial = performance.now() - first
  const next = performance.now(),
    again = await k('index'),
    incremental = performance.now() - next
  assert.equal(again.written, 0)
  for (let i = 0; i < 72; i++) {
    const [title, summary] = cases[i % cases.length]!
    const added = await k('put', {
      item: {
        id: 'reference-' + i,
        title,
        category: i < 12 ? 'solution' : 'failure',
        summary: i < 12 ? summary : 'Unverified report ' + i,
        details: ('Sample evidence from trial ' + i + '. ' + summary + '\n').repeat(45),
        version: '2.' + i,
        confidence: i < 12 ? 'confirmed' : 'hypothesis',
        source: 'log-' + i,
        evidence: ['run-' + i],
      },
      expected: 0,
    })
    assert.equal(added.ok, true)
  }
  const growth = statSync(db).size - before
  const timings: number[] = []
  let top1 = 0,
    top3 = 0
  for (let round = 0; round < 4; round++)
    for (const [i, [, , q]] of cases.entries()) {
      const start = performance.now()
      const out = await k('search', { q, limit: 3 })
      timings.push(performance.now() - start)
      assert.equal(out.ok, true)
      if (!round) {
        const ids = out.items.map((x: { id: string }) => x.id)
        if (ids[0] === 'reference-' + i) top1++
        if (ids.includes('reference-' + i)) top3++
      }
    }
  const negative = await k('search', { q: 'NoSuchDiagnostic' })
  assert.equal(negative.items.length, 0)
  const other = actor()
  const measures = {
    off: [] as number[],
    on: [] as number[],
    otherOff: [] as number[],
    otherOn: [] as number[],
  }
  const opt = f.config.knowledge
  const brief = () => f.cli(['brief', '--task', 'new'], other)
  for (const on of [false, true, true, false]) {
    if (on) f.config.knowledge = opt
    else delete f.config.knowledge
    f.update()
    await brief()
    for (let i = 0; i < 12; i++) {
      const a = performance.now(),
        r = await brief(),
        b = performance.now()
      assert.equal(r.ok, true)
      const other = await f.cli(['task', 'show', 'new'])
      const d = performance.now()
      assert.equal(other.ok, true)
      measures[on ? 'on' : 'off'].push(b - a)
      measures[on ? 'otherOn' : 'otherOff'].push(d - b)
    }
  }
  f.config.knowledge = opt
  f.update()
  const result = await brief()
  assert.equal(result.knowledge[0].id, 'reference-0')
  const base = (await k('search', { q: 'RangeError', limit: 3 })).items
  let calls = 1,
    full = 0
  for (const hit of base) {
    const args = ['knowledge', 'show', '--input', JSON.stringify({ id: hit.id })]
    let res = await f.cli(args),
      body = res.text ?? JSON.stringify(res)
    calls++
    while (res.nextOffset != null) {
      res = await f.cli([...args, '--offset', String(res.nextOffset), '--snapshot', res.snapshot])
      assert.equal(res.ok, true)
      body += res.text
      calls++
    }
    full += Buffer.byteLength(body)
  }
  const hint = bytes(result.knowledge)
  const output = {
    node: process.version,
    platform: process.platform,
    records: 72,
    tasks: 25,
    firstWrites: indexed.written,
    indexMs: safe(initial),
    noChangesMs: safe(incremental),
    growthBytes: growth,
    search: stats(timings),
    positiveQueries: cases.length,
    top1,
    top3,
    negativeHits: negative.items.length,
    briefOff: stats(measures.off),
    briefOn: stats(measures.on),
    showOff: stats(measures.otherOff),
    showOn: stats(measures.otherOn),
    fullBytes: full,
    hintBytes: hint,
    reductionPercent: safe(100 * (1 - hint / full)),
    fullCalls: calls,
    hintCalls: 1,
    usageLedgerCreated: !!(await import('node:fs')).existsSync(join(dirname(db), 'usage', 'ledger.sqlite')),
  }
  t.diagnostic(JSON.stringify(output))
})
