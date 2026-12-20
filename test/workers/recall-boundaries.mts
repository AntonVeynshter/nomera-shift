import test from 'node:test'
import assert from 'node:assert/strict'
import { example, reportData } from './address-fixture.mts'
import { fixture } from './fixture.mts'
import { taskKey } from '../../src/workers/core.mjs'

for (const suffix of [' ', '  '])
  test('Native task identity is preserved through publication, receipt and indexed task filter: ' + JSON.stringify(suffix), async (t) => {
    const f = await example(t)
    const source = 'build' + suffix, target = 'receiver' + suffix
    f.create(source)
    f.claim(source)
    for (const id of ['receiver', target, ' receiver']) f.create(id)
    f.claim(target, f.agent)
    const packet = await f.mutate('publish', source, { ...reportData, to: [target], durable: true, result: 'IvoryNimbus package' })
    const saved = f.store.handoffs()[0]
    assert.equal(saved.source, source)
    assert.deepEqual(saved.edition.to, [target])
    for (const id of ['receiver', ' receiver']) {
      assert.equal((await f.cli(['brief', '--task', id])).addressed, undefined)
      assert.deepEqual((await f.read('inbox', { task: id })).items, [])
    }
    assert.equal((await f.cli(['brief', '--task', target], f.agent)).addressed.seq, packet)
    const receipt = await f.mutate('read', target, { previous: packet }, f.agent)
    assert.equal((await f.read('show', { seq: packet })).item.recipients[0].read.seq, receipt)
    assert.equal((await f.read('outbox', { task: source })).items[0].seq, packet)
    assert.deepEqual((await f.read('outbox', { task: 'build' })).items, [])
    assert.equal((await f.call('knowledge', 'index', {})).ok, true)
    const exact = await f.call('knowledge', 'search', { q: 'IvoryNimbus', task: target })
    const wrong = await f.call('knowledge', 'search', { q: 'IvoryNimbus', task: 'receiver' })
    assert.equal(exact.items[0]?.category, 'handoff', JSON.stringify(exact))
    assert.deepEqual(wrong.items, [])
    assert.equal(taskKey.parse(target), target)
    assert.equal(taskKey.parse(' receiver'), ' receiver')
    for (const invalid of ['', ' ', '\t', 'receiver\n']) assert.equal(taskKey.safeParse(invalid).success, false)
  })

for (const next of [
  Array.from({ length: 310 }, (_, index) => 'longplanningword' + index).join(' '),
  'x'.repeat(7000),
])
  test('Title recall survives a bounded query with a long ' + (next.includes(' ') ? 'unique-word plan' : 'single token'), async (t) => {
    const f = await fixture(t)
    await f.add('arrival', 'Inspect F9', 'developer', ['--next', next])
    assert.equal((await f.call('knowledge', 'put', { expected: 0, item: {
      id: 'key-rule', title: 'F9', summary: 'Retain the complete saved state', source: 'synthetic review',
      category: 'decision', confidence: 'owner', evidence: ['fixture-proof'],
    } })).ok, true)
    const hints = await f.call('knowledge', 'hints', { task: 'arrival' })
    assert.equal(hints.items[0]?.id, 'key-rule', JSON.stringify(hints))
    const brief = await f.cli(['brief', '--task', 'arrival'])
    assert.ok(brief.knowledgeRef?.count || brief.knowledge?.some((item: { id: string }) => item.id === 'key-rule'), JSON.stringify(brief))
  })

test('Small nonzero hint budget counts escaped UTF-8 bytes and never splits a code point', async (t) => {
  const f = await fixture(t)
  f.config.knowledge.briefTokens = 128
  f.update()
  await f.add('arrival', 'Inspect F9', 'developer', ['--next', 'Wait for change '.repeat(380)])
  // Synthetic multilingual data, not a quotation from any project record.
  const cyrillic = String.fromCodePoint(0x441)
  const cases = ['Retain the complete state. '.repeat(10), (cyrillic + '·').repeat(120), ('\\"' + String.fromCodePoint(0x1f30d) + '\n').repeat(80)]
  for (const [index, summary] of cases.entries()) {
    assert.equal((await f.call('knowledge', 'put', { expected: index, item: {
      id: 'bounded-key', title: 'F9', summary, source: 'synthetic review', category: 'decision',
      confidence: 'owner', evidence: ['fixture-proof'],
    } })).ok, true)
    const answer = await f.call('knowledge', 'hints', { task: 'arrival' })
    assert.equal(answer.ok, true)
    assert.equal(answer.items.length, 1, JSON.stringify(answer))
    assert.equal(answer.items[0].id, 'bounded-key')
    assert.ok(answer.items[0].summary.length > 0)
    assert.equal(answer.items[0].summary.isWellFormed(), true)
    assert.ok(Buffer.byteLength(JSON.stringify(answer.items)) <= 128 * 3)
    const brief = await f.cli(['brief', '--task', 'arrival'])
    assert.ok(brief.knowledgeRef?.count || brief.knowledge?.length, JSON.stringify(brief))
  }
  f.config.knowledge.briefTokens = 0
  f.update()
  assert.deepEqual((await f.call('knowledge', 'hints', { task: 'arrival' })).items, [])
  const off = await f.cli(['brief', '--task', 'arrival'])
  assert.equal(off.knowledgeRef, undefined)
  assert.equal(off.knowledge, undefined)
})
