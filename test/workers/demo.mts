// Deterministic operator walkthrough. All work lives in a disposable project.
import { actor } from './fixture.mts'
import { setup, reply, report } from './mock.mts'
import type { TestContext } from 'node:test'
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeFileSync, mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'

type Session = ReturnType<typeof actor>
async function scenario(t: TestContext) {
  const f = await setup(t)
  const [librarian, research, analyst, reviewer] = f.c.bindings
  const developer = actor(),
    independent = actor()
  const main = 'header',
    title = 'RangeError in readHeader: check the header length before decoding'
  f.config.acceptance.manualReviewerSessionIds = [independent.sessionUuid]
  f.config.sourceRead = { roots: ['material'] }
  f.update()
  const material = join(f.root, 'material')
  mkdirSync(material)
  const file = (path: string, data: string) => writeFileSync(join(material, path), data)
  file('change.diff', '@@ -4 +4 @@\n- return decode(header)\n+ if (header.length <= 8) throw RangeError()')
  file('unit.log', 'empty input rejected, nine bytes decoded')
  const k = (op: string, data: object = {}) => f.call('knowledge', op, data)
  const mutate = async (args: string[], as: Session = developer) => {
    const x = await f.cli(['task', ...args, '--request-id', randomUUID()], as)
    assert.equal(x.ok, true, JSON.stringify(x))
    return x
  }
  async function finish(id: string) {
    // Keep the accepted evidence immutable when the corrected test log is written.
    if (id === main) file('initial.log', 'empty input rejected, nine bytes decoded')
    const checked = await mutate(
      [
        'review',
        id,
        '--decision',
        'accepted',
        '--reason',
        id === main
          ? 'Initial test inputs passed.'
          : 'Fix readHeader by rejecting lengths below eight. Exactly eight bytes must pass.',
        '--artifact',
        id === main ? 'material/initial.log' : 'material/unit.log',
      ],
      independent,
    )
    return mutate(['finish', id, '--evidence', checked.reviewRef])
  }
  const done = async (id: string) => {
    const outcome = await f.ai('results', { id })
    assert.equal(outcome.state, 'done', JSON.stringify(outcome))
    return outcome
  }
  const stage = (n: number, s: string) => t.diagnostic(n + ' ' + s)
  const reference = 'https://example.org/spec/header'
  f.c.search = { endpoint: 'https://example.invalid/search', fee: 25 }
  research.models = ['responses']
  research.query = 'public header framing specification'
  research.trigger = ['blocked']
  reviewer.models = ['messages', 'responses']
  reviewer.cross = true
  reviewer.trigger = ['review', 'recheck']
  reviewer.files = [
    { kind: 'diff', path: 'material/change.diff' },
    { kind: 'tests', path: 'material/unit.log' },
  ]
  analyst.models = ['compatible']
  librarian.models = ['workstation']
  const defect = {
    severity: 'high',
    description: 'Boundary check rejects a valid eight-byte header',
    evidence: ['file:material/change.diff'],
    affectedFiles: ['decoder.ts'],
    affectedLines: [4],
    recommendedFix: 'Use length < 8 and test equality.',
    confidence: 0.98,
  }
  f.mock((url, init) => {
    const body = String(init.body)
    if (url.endsWith('/search')) {
      assert.deepEqual(JSON.parse(body), { query: research.query })
      return Response.json({
        results: [{ url: reference, snippet: 'The minimum header length is eight bytes.' }],
      })
    }
    if (url.endsWith('/responses') && !body.includes('eight bytes passed')) {
      assert.ok(body.includes(reference))
      return reply(url, report('The documented minimum is eight bytes.', [reference]))
    }
    if (url.endsWith('/messages') || url.endsWith('/responses')) {
      if (body.includes('header.length <= 8'))
        return reply(url, {
          ...report('Rejecting equality is a regression.'),
          verdict: 'changes',
          findings: [defect],
        })
      assert.ok(body.includes('eight bytes passed') && body.includes('header.length < 8'))
      return reply(url, {
        ...report('The boundary now passes.', ['file:material/unit.log']),
        verdict: 'pass',
      })
    }
    if (url.startsWith('http://127.0.0.1'))
      return reply(url, report('The checked correction accepts exactly eight bytes.', ['task', 'evidence']))
    assert.ok(body.includes('lookup-a') && body.includes('lookup-b'))
    return reply(
      url,
      report('lookup-a and lookup-b researched the same format. Reuse the first result.', ['activity']),
    )
  })
  await f.configure()
  const added = await k('put', {
    expected: 0,
    item: {
      id: 'prior',
      title: 'RangeError in readHeader',
      summary: 'Check for truncated input. Minimum length unknown.',
      details: 'Old test trace and surrounding notes. '.repeat(350),
      category: 'failure',
      source: 'legacy-test',
      confidence: 'observed',
    },
  })
  assert.equal(added.ok, true)
  await f.add(main, title)
  await mutate(['claim', main])
  await mutate([
    'edit',
    main,
    '--revision',
    '2',
    '--changes',
    JSON.stringify({ blocker: 'RangeError on a short header' }),
  ])
  stage(1, 'Developer blocked by RangeError, native assignment retained.')
  const start = performance.now()
  const previous = await k('search', { q: 'RangeError readHeader' })
  const searchMs = performance.now() - start
  assert.equal(previous.items[0].id, 'prior')
  stage(2, 'Prior failure found but minimum length unknown.')
  const attempt = await f.tick()
  assert.equal(attempt.results.length, 1, JSON.stringify(attempt))
  const researchResult = await done(attempt.results[0].id)
  stage(3, 'Research started by a native blocker event.')
  assert.deepEqual(researchResult.result.sources, [reference])
  const held = await f.cli(['brief', '--task', main], developer)
  assert.equal(held.holder.sessionUuid, developer.sessionUuid)
  stage(4, 'Research returned a checked reference. Only the approved query reached the search mock.')
  await mutate([
    'edit',
    main,
    '--revision',
    String(held.revision),
    '--reason',
    'Applied the documented length check.',
    '--changes',
    '{"blocker":null}',
  ])
  const initial = await finish(main)
  assert.equal(initial.result.state, 'completed')
  stage(5, 'Independent local fixture acceptance and native finish recorded.')
  f.c.authors = [{ task: main, family: 'openai', revision: initial.revision }]
  await f.configure()
  const inspected = await f.tick()
  assert.equal(inspected.results.length, 1, JSON.stringify(inspected))
  const review = await done(inspected.results[0].id)
  assert.equal(review.authorProvider, 'openai')
  assert.equal(review.model, 'messages')
  assert.equal(review.result.findings[0].affectedLines[0], 4)
  stage(6, 'Anthropic mock flags an OpenAI-authored off-by-one error on line 4.')
  assert.ok(review.fix)
  assert.equal((await f.tick()).results.length, 0)
  stage(7, 'One related native correction task created. No event replay.')
  await mutate(['claim', review.fix])
  file('change.diff', '@@ -4 +4 @@\n+ if (header.length < 8) throw RangeError()')
  file('unit.log', 'empty input rejected, eight bytes passed')
  const fixed = await finish(review.fix)
  f.c.authors.push({ task: review.fix, family: 'anthropic', revision: fixed.revision })
  await f.configure()
  const second = await f.tick()
  assert.equal(second.results.length, 1, JSON.stringify(second))
  const recheck = await done(second.results[0].id)
  assert.equal(recheck.result.verdict, 'pass')
  assert.equal(recheck.fix, null)
  assert.equal(recheck.authorProvider, 'anthropic')
  assert.equal(recheck.model, 'responses')
  stage(8, 'OpenAI mock reviews the Anthropic correction. Boundary test passes.')
  const save = await f.run(librarian.role, main)
  await f.tick()
  await done(save)
  const solved = await k('search', { q: 'readHeader', category: 'solution' })
  assert.equal(solved.items[0].confidence, 'confirmed')
  assert.match(solved.items[0].summary, /Exactly eight/)
  const proof = await k('sources', { id: solved.items[0].id })
  assert.deepEqual(proof.tasks, [main, review.fix])
  assert.equal(proof.evidence.length, 2)
  stage(9, 'Librarian records verified native evidence separately from its interpretation.')
  await f.add('fresh', 'RangeError in readHeader')
  const next = actor()
  await mutate(['claim', 'fresh'], next)
  const brief = await f.cli(['brief', '--task', 'fresh'], next)
  assert.ok(
    brief.knowledge.some((x: { id: string }) => x.id === solved.items[0].id),
    JSON.stringify(brief),
  )
  stage(10, 'New session receives the verified result in the native brief.')
  await f.add('lookup-a', 'Investigate the format specification')
  await f.add('lookup-b', 'Investigate the format specification')
  const efficiency = await f.run(analyst.role, 'fresh')
  await f.tick()
  assert.match((await done(efficiency)).result.summary, /lookup-a and lookup-b/)
  stage(11, 'Efficiency report references two duplicate investigations. No reassignment.')
  const costs = await f.ai('expenses', { role: reviewer.role })
  assert.equal(costs.limits[0].spent, 1465)
  assert.equal(f.calls.length, 6)
  stage(12, 'Five model requests and one public search. Simulated cost 1465 USD micros. Actual spend zero.')
  t.diagnostic(
    JSON.stringify({
      searchMs,
      requests: f.calls.length,
      modelCalls: 5,
      estimatedMicros: costs.limits[0].spent,
      realMicros: 0,
      briefHintBytes: Buffer.byteLength(JSON.stringify(brief.knowledge)),
    }),
  )
}
test('Twelve-step advisory workflow on synthetic providers', scenario)
