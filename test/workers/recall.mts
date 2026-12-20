import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { actor, fixture } from './fixture.mts'

test('Russian nominal variants retain exact precedence and reject unrelated prefix extensions', async (t) => {
  const f = await fixture(t)
  const k = (op: string, data: object) => f.call('knowledge', op, data)
  // Single-letter test data, combining suffixes with synthetic stems.
  const roots = [1082, 1083, 1087].map(
    (letter, i) =>
      String.fromCodePoint(letter).repeat(i === 2 ? 1 : 4) + (i === 2 ? String.fromCodePoint(1080) : ''),
  )
  const pairs = [
    [1080, [1077, 1081]],
    [1072, [1099]],
    [1081, [1077, 1084]],
  ] as const
  for (const [i, [end, other]] of pairs.entries()) {
    const q = roots[i] + String.fromCodePoint(end)
    const v = roots[i] + String.fromCodePoint(...other)
    for (const [id, title] of [
      ['variant', v],
      ['unrelated', roots[i] + 'extra'],
      ['exact', q],
    ]) {
      const item = {
        id: id + i,
        title,
        summary: 'Saved decision',
        confidence: 'owner',
        evidence: ['proof'],
        category: 'decision',
        source: 'review',
      }
      assert.equal((await k('put', { item, expected: 0 })).ok, true)
    }
    for (const [term, first] of [
      [q, 'exact'],
      [v, 'variant'],
    ]) {
      const hit = await k('search', { q: term.toUpperCase() })
      assert.equal(hit.items?.length, 2, JSON.stringify(hit))
      assert.equal(hit.items[0].id, first + i)
    }
  }
})
test('A nearly full brief retains the discovery route for a short function key', async (t) => {
  const f = await fixture(t)
  await f.add('full', 'Inspect restore', 'developer', ['--next', 'Inspect F9 ' + 'check '.repeat(1300)])
  const item = {
    id: 'restore',
    title: 'F9',
    summary: 'Restore state '.repeat(112),
    category: 'decision',
    source: 'review',
    confidence: 'owner',
    evidence: ['proof'],
  }
  assert.equal((await f.call('knowledge', 'put', { item, expected: 0 })).ok, true)
  const b = await f.cli(['brief', '--task', 'full'])
  assert.ok(
    b.detail && (b.knowledgeRef?.count === 1 || b.knowledge?.[0]?.id === 'restore'),
    JSON.stringify(b),
  )
  const mcp = await f.mcp()
  const hints = await mcp('shift_knowledge', { action: 'hints', input: JSON.stringify({ task: 'full' }) })
  assert.equal(hints.items?.[0]?.id, 'restore', JSON.stringify(hints))
})
test('A rejected snapshot identifies the record without leaking text or hiding safe comments', async (t) => {
  const f = await fixture(t)
  f.config.knowledge.redact = ['confidential phrase']
  f.update()
  await f.add('safety', 'Record visibility')
  for (const value of ['confidential phrase', 'VisibleCanary']) {
    const reply = await f.cli(['task', 'comment', 'safety', '--text', value, '--request-id', randomUUID()])
    assert.equal(reply.ok, true)
  }
  const first = await f.call('knowledge', 'index', {})
  assert.equal(first.failures.CONFIDENTIAL_CONTENT, 2, JSON.stringify(first))
  const check = await f.call('knowledge', 'diagnose', { task: 'safety' })
  assert.equal(check.ok, true, JSON.stringify(check))
  assert.ok(check.skipped.some((s: { ref: string }) => s.ref === check.taskRef))
  assert.deepEqual(check.skipped, first.skipped)
  assert.doesNotMatch(JSON.stringify(check), /confidential phrase|safety|VisibleCanary/i)
  assert.equal(
    (await f.call('knowledge', 'diagnose', { task: 'safety' }, actor())).error.code,
    'OWNER_LAUNCH_REQUIRED',
  )
  assert.equal((await f.call('knowledge', 'index', {})).events, 0)
  assert.equal((await f.call('knowledge', 'search', { q: 'VisibleCanary' })).items[0].category, 'comment')
})

test('Operator can locate a filtered record by opaque ID with no text returned', async (t) => {
  const f = await fixture(t)
  const value = 'test-' + randomUUID()
  process.env.SHIFT_AI_KEY_SAMPLE = value
  await f.add('filtered', 'Inspect record')
  const note = await f.cli(['task', 'comment', 'filtered', '--text', value, '--request-id', randomUUID()])
  assert.equal(note.ok, true)
  const page = await f.call('knowledge', 'index', {})
  assert.equal(page.failures.SENSITIVE_CONTENT, 2, JSON.stringify(page))
  const result = await f.call('knowledge', 'diagnose', { task: 'filtered' })
  assert.deepEqual(result.skipped, page.skipped)
  assert.ok(result.skipped.every((row: { code: string }) => row.code === 'SENSITIVE_CONTENT'))
  assert.ok(!JSON.stringify(result).includes(value))
})
