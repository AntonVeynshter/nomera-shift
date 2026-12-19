import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { loadProject } from '../../src/profile-composition.mjs'
import { fixture, actor } from './fixture.mts'
import { setup, reply, report } from './mock.mts'

type Example = Awaited<ReturnType<typeof setup>>
const codeHash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex')
const changes = () => ({
  ...report(),
  verdict: 'changes',
  findings: [
    {
      severity: 'high',
      description: 'Boundary regression',
      evidence: ['task'],
      affectedFiles: ['parse.ts'],
      affectedLines: [6],
      recommendedFix: 'Use an inclusive comparison.',
      confidence: 0.93,
    },
  ],
})
async function change(f: Example, args: string[], as = f.owner) {
  const result = await f.cli(['task', ...args, '--request-id', randomUUID()], as)
  assert.equal(result.ok, true, JSON.stringify(result))
  return result
}
function editLedger(f: Example, fn: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(join(f.root, '.nomera-shift', 'usage', 'ledger.sqlite'))
  try {
    fn(db)
  } finally {
    db.close()
  }
}
for (const librarianFirst of [true, false]) {
  test(
    'Native approval, correction, replacement and reopening with librarian first = ' + librarianFirst,
    async (t) => {
      const f = await setup(t),
        auditor = actor()
      f.config.acceptance.manualReviewerSessionIds = [auditor.sessionUuid]
      f.update()
      mkdirSync(join(f.root, 'evidence'))
      const close = async (id: string, name: string) => {
        const file = 'evidence/' + name + '.log'
        writeFileSync(join(f.root, file), 'Accepted ' + name)
        await change(f, ['claim', id])
        const review = await change(
          f,
          [
            'review',
            id,
            '--decision',
            'accepted',
            '--reason',
            'Verified PacketRadius ' + name,
            '--artifact',
            file,
          ],
          auditor,
        )
        await change(f, ['finish', id, '--evidence', review.reviewRef])
        return review.reviewRef
      }
      const reopen = async (id: string) => {
        const current = await f.cli(['brief', '--task', id])
        await change(f, [
          'reopen',
          id,
          '--revision',
          String(current.revision),
          '--generation',
          String(current.generation),
          ...(current.assignmentId ? ['--assignment', current.assignmentId] : ['--unassigned']),
          '--reason',
          'Boundary test failed',
        ])
      }
      const answers = async () =>
        (await f.call('knowledge', 'search', { category: 'solution', q: 'PacketRadius' })).items
      const [lib, , , reviewer] = f.c.bindings
      reviewer.models = ['messages']
      reviewer.sources = ['task', 'history', 'evidence']
      reviewer.tools = ['create']
      reviewer.trigger = ['recheck']
      await f.add('initial', 'PacketRadius')
      await f.add('fresh', 'PacketRadius')
      await f.configure()
      await close('initial', 'original')
      f.mock((url) => reply(url, url.endsWith('/messages') ? changes() : report()))
      const extract = async () => {
        await f.run(lib.role, 'initial')
        assert.equal((await f.tick()).results[0].state, 'done')
      }
      if (librarianFirst) {
        await extract()
        assert.equal((await answers()).length, 1)
      }
      const id = await f.run(reviewer.role, 'initial')
      await f.tick()
      const fix = (await f.ai('results', { id })).fix
      assert.ok(fix)
      if (!librarianFirst) await extract()
      assert.equal((await answers()).length, 0)
      const hints = await f.cli(['brief', '--task', 'fresh'], actor())
      assert.ok(!hints.knowledge?.some((h: { confidence: string }) => h.confidence === 'confirmed'))
      const reference = await close(fix, 'corrected')
      const correction = await f.cli(['brief', '--task', fix])
      assert.ok(!String(correction.nextAction).includes('inclusive comparison'))
      f.mock((url) => reply(url, { ...report(), verdict: 'pass' }))
      assert.equal((await f.tick()).results[0].state, 'done')
      const data = JSON.parse(JSON.parse(f.calls.at(-1)!.body).messages[0].content[0].text)
      assert.equal(data.correctionEvidence.evidence, reference)
      assert.ok(data.correctionHistory.some((e: { action: string }) => e.action === 'technical_acceptance'))
      const [answer] = await answers()
      assert.match(answer.summary, /corrected/)
      await extract()
      assert.equal((await answers()).length, 1)
      assert.equal((await answers())[0].revision, answer.revision)
      writeFileSync(join(f.root, 'evidence', 'corrected.log'), 'Changed')
      assert.equal((await answers()).length, 0)
      writeFileSync(join(f.root, 'evidence', 'corrected.log'), 'Accepted corrected')
      assert.equal((await answers()).length, 1)
      await reopen(librarianFirst ? 'initial' : fix)
      assert.equal((await answers()).length, 0)
      const historical = await f.call('knowledge', 'show', { id: answer.id })
      assert.equal(historical.current, false)
      assert.equal(historical.item.revision, answer.revision)
    },
  )
}
test('Rebuild lost FTS rows without republishing, page beyond expired matches and check both conflict directions', async (t) => {
  const f = await fixture(t)
  const put = async (id: string, extra: object = {}) => {
    const saved = await f.call('knowledge', 'put', {
      expected: 0,
      item: {
        id,
        title: 'PacketLimit',
        category: 'decision',
        source: 'maintainer',
        summary: 'PacketLimit value',
        confidence: 'owner',
        evidence: ['order'],
        ...extra,
      },
    })
    assert.equal(saved.ok, true)
  }
  await put('prior')
  for (let i = 0; i < 128; i++) await put('expired' + i, { expires: '2020-03-01T00:00:00Z' })
  const lookup = async (q = 'PacketLimit') =>
    (await f.call('knowledge', 'search', { q, category: 'decision' })).items
  assert.equal((await lookup(''))[0].id, 'prior')
  assert.equal((await lookup())[0].id, 'prior')
  await put('recent', { contradicts: ['prior'] })
  await f.add('test-case', 'PacketLimit')
  const db = new DatabaseSync(loadProject(f.root, { purpose: 'task', capability: 'task' }).dbPath)
  const totals = () =>
    db
      .prepare(
        'SELECT (SELECT count(*) FROM knowledge_signals) signals, (SELECT count(*) FROM knowledge_versions) versions',
      )
      .get()
  try {
    await f.call('knowledge', 'index')
    const before = totals()
    for (const sql of ['DROP TABLE knowledge_search', 'DELETE FROM knowledge_search']) {
      db.exec(sql)
      assert.equal((await f.cli(['brief', '--task', 'test-case'])).ok, true)
      assert.equal((await f.call('knowledge', 'index')).ok, true)
      const hits = await lookup()
      assert.equal(hits.length, 2)
      for (const hit of hits) assert.deepEqual(hit.conflicts, [hit.id === 'prior' ? 'recent' : 'prior'])
      assert.deepEqual(totals(), before)
    }
  } finally {
    db.close()
  }
  await f.call('knowledge', 'withdraw', { id: 'recent', expected: 1 })
  assert.deepEqual((await lookup())[0].conflicts, [])
})
test('Research compares subjects, ignores resolved questions and keeps lookup within the same document grant', async (t) => {
  const f = await setup(t),
    b = f.c.bindings[1]
  b.trigger = ['question']
  b.files = [{ kind: 'sources', path: 'docs/one.md' }]
  b.tools = ['lookup']
  b.sources = ['task', 'knowledge', 'sources']
  b.models = ['responses']
  f.c.providers[1].features = ['tools']
  f.config.sourceRead = { roots: ['docs'] }
  f.config.knowledge.files = ['docs/one.md', 'docs/two.md']
  mkdirSync(join(f.root, 'docs'))
  for (const name of ['one', 'two']) writeFileSync(join(f.root, 'docs', name + '.md'), 'LookupSymbol')
  f.update()
  await f.add('question', 'Investigate renderer crash')
  await f.configure()
  assert.equal(
    (
      await f.call('knowledge', 'put', {
        expected: 0,
        item: {
          id: 'other',
          title: 'Investigate missing receipts',
          summary: 'Known solution',
          category: 'solution',
          source: 'check',
          confidence: 'confirmed',
          evidence: ['record'],
        },
      })
    ).ok,
    true,
  )
  const ask = () => change(f, ['comment', 'question', '--text', 'Why did it crash?', '--question'])
  const closed = await ask()
  await change(f, ['question-resolve', 'question', closed.result.commentId, '--text', 'Known now'])
  assert.equal((await f.tick()).queued, 0)
  await ask()
  f.mock((url) =>
    f.calls.length === 1
      ? Response.json({
          status: 'completed',
          output: [{ type: 'function_call', name: 'lookup', arguments: '{"query":"LookupSymbol"}' }],
          usage: { input_tokens: 100, output_tokens: 8 },
        })
      : reply(url),
  )
  assert.equal((await f.tick()).results[0].state, 'done')
  const hits = JSON.parse(JSON.parse(f.calls[1]!.body).input[0].content[0].text)['lookup:0']
  assert.deepEqual(
    hits.map((h: { source: string }) => h.source),
    ['docs/one.md'],
  )
  f.config.sourceRead.deniedPaths = ['docs/one.md']
  f.update()
  assert.equal((await f.call('knowledge', 'search', { q: 'LookupSymbol' })).items.length, 1)
  assert.equal((await f.ai('preview', { role: b.role, task: 'question' })).ok, false)
})

test('Queue skips 256 disabled requests and retires a disabled claim on its existing deadline', async (t) => {
  const f = await setup(t),
    [lib, , b] = f.c.bindings
  lib.tools = []
  b.execution = 'claim'
  b.tools = []
  b.retries = 1
  b.delayMs = 100
  await f.add('work', 'Free held work', b.role)
  await f.configure()
  f.mock(() => new Response('', { status: 429, headers: { 'retry-after': '0' } }))
  const held = await f.run(b.role, 'work')
  assert.equal((await f.tick()).results[0].state, 'queued')
  await f.ai('disable', { role: b.role })
  editLedger(f, (db) => {
    db.prepare('UPDATE worker_runs SET until=1 WHERE id=?').run(held)
    const seed = db.prepare(
      "INSERT INTO worker_runs(id,task,role,model,trigger,identity,policy,state,created,revision) SELECT ?,task,role,model,trigger,?,policy,'queued',created,revision FROM worker_runs WHERE id=?",
    )
    db.exec('BEGIN')
    for (let i = 0; i < 256; i++) seed.run(randomUUID(), randomUUID(), held)
    db.exec('COMMIT')
  })
  f.mock((url) => reply(url))
  const eligible = await f.run(lib.role, 'work')
  assert.equal((await f.tick()).results[0].id, eligible)
  assert.equal((await f.ai('results', { id: held })).error, 'DURATION_LIMIT')
  assert.equal((await f.cli(['brief', '--task', 'work'])).assignment, 'unassigned')
  assert.equal(f.calls.length, 2)
})
test('Hot binding and budget changes keep the service live and fence old requests', async (t) => {
  const f = await setup(t),
    b = f.c.bindings[2]
  b.models = ['responses', 'messages']
  b.tools = []
  await f.add('t', 'Update an approved binding')
  await f.configure()
  const obsolete = await f.run(b.role, 't', randomUUID(), 'responses')
  assert.equal((await f.ai('budget', { scope: 'project', day: 100000, month: 600000 })).ok, true)
  const loop = f.ai('serve', { intervalMs: 250 })
  try {
    await delay(65)
    assert.equal((await f.ai('bind', { role: b.role, model: 'messages', steps: 1 })).ok, true)
    const id = await f.run(b.role, 't')
    for (let i = 0; i < 50 && (await f.ai('results', { id })).state === 'queued'; i++) await delay(100)
    assert.equal((await f.ai('results', { id })).state, 'done')
    assert.equal((await f.ai('results', { id: obsolete })).error, 'POLICY_CHANGED')
    assert.equal((await f.ai('status')).stopped, false)
    assert.equal(f.calls.length, 1)
    assert.match(f.calls[0]!.url, /messages$/)
  } finally {
    await f.ai('stop')
    assert.equal((await loop).stopped, true)
  }
})
test('A durable native release completes delivery once and a different assignment cannot impersonate it', async (t) => {
  const f = await setup(t),
    b = f.c.bindings[2]
  b.execution = 'claim'
  b.tools = ['publish']
  await f.add('case', 'Recover release receipt', b.role)
  await f.configure()
  const id = await f.run(b.role, 'case')
  assert.equal((await f.tick()).results[0].state, 'done')
  const other = actor()
  await change(f, ['claim', 'case'], other)
  const missing = randomUUID()
  editLedger(f, (db) => {
    db.prepare("UPDATE worker_runs SET state='applying',until=0,context=? WHERE id=?").run(
      JSON.stringify({ effects: true }),
      id,
    )
    db.prepare(
      "INSERT INTO worker_runs(id,task,role,model,trigger,identity,policy,state,created,revision,result,context) SELECT ?,task,role,model,trigger,?,policy,'applying',created,revision,result,context FROM worker_runs WHERE id=?",
    ).run(missing, randomUUID(), id)
  })
  await f.tick()
  await f.tick()
  assert.equal((await f.ai('results', { id })).state, 'done')
  assert.equal((await f.ai('results', { id: missing })).error, 'LOST_ASSIGNMENT')
  assert.equal((await f.cli(['brief', '--task', 'case'])).holder.sessionUuid, other.sessionUuid)
  assert.equal(f.calls.length, 1)
})
test('Review keeps the actual input digest and suppresses a finding after a source edit', async (t) => {
  const f = await setup(t),
    b = f.c.bindings[3]
  b.models = ['messages']
  b.files = [{ kind: 'diff', path: 'docs/delta.diff' }]
  mkdirSync(join(f.root, 'docs'))
  const path = join(f.root, 'docs/delta.diff')
  writeFileSync(path, 'Old patch')
  f.config.sourceRead = { roots: ['docs'] }
  f.update()
  await f.add('t', 'Read a patch')
  await f.configure()
  f.mock((url) => {
    writeFileSync(path, 'New patch')
    return reply(url, changes())
  })
  const id = await f.run(b.role, 't')
  await f.tick()
  const r = await f.ai('results', { id })
  assert.equal(r.error, 'STALE_INPUT')
  assert.equal(r.inputs.files[0].sha256, codeHash('Old patch'))
  assert.equal(r.fix, null)
  assert.equal(r.attempts[0].state, 'measured')
  assert.equal((await f.cli(['brief', '--task', 't'])).lastNote, null)
})
test('Unsupported pricing refuses before inference and before paid search', async (t) => {
  const f = await setup(t),
    b = f.c.bindings[1]
  b.models = ['responses']
  f.c.search = { endpoint: 'https://example.invalid/search', fee: 5 }
  f.config.usage.prices[1].serviceTier = 'priority'
  f.update()
  await f.add('t', 'Test price gate')
  await f.configure()
  const preview = await f.ai('preview', { role: b.role, task: 't' })
  assert.equal(preview.requests[0].refusal, 'TARIFF_INAPPLICABLE')
  assert.equal(preview.requests[0].maxStepMicros, null)
  await f.run(b.role, 't')
  assert.equal((await f.tick()).results[0].error, 'TARIFF_INAPPLICABLE')
  assert.equal(f.calls.length, 0)
  assert.equal((await f.ai('expenses', { role: b.role })).limits[0].held, 0)
})
for (const split of [true, false]) {
  test('Cache usage distinguishes absent, partial and zero fields, split tariff = ' + split, async (t) => {
    const f = await setup(t),
      b = f.c.bindings[1]
    b.models = ['messages']
    b.tools = []
    b.cache = true
    f.c.providers[2].features = ['cache']
    if (split)
      Object.assign(f.config.usage.prices[2], {
        mode: 'split-cache',
        cacheWriteTtl: '5m',
        perMillion: {
          uncachedInputTokens: '2',
          cacheReadTokens: '1',
          cacheWriteTokens: '3',
          outputTokens: '8',
        },
      })
    f.update()
    await f.add('cache', 'Count cache components')
    await f.configure()
    for (const counts of [
      { cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      { cache_read_input_tokens: 10 },
      { cache_creation_input_tokens: 5 },
      {},
    ]) {
      f.mock((url) =>
        Response.json({
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: JSON.stringify(report()) }],
          usage: { input_tokens: 85, output_tokens: 20, ...counts },
        }),
      )
      const id = await f.run(b.role, 'cache')
      await f.tick()
      const r = await f.ai('results', { id })
      if (Object.keys(counts).length === 2) {
        assert.equal(r.state, 'done')
        assert.equal(r.attempts[0].spent, 330)
        assert.equal(r.attempts[0].measured.cacheWriteTokens, '0')
      } else {
        assert.equal(r.state, 'unknown')
        assert.equal(r.attempts[0].spent, null)
        assert.ok(r.attempts[0].hold > 0)
      }
    }
    assert.equal(f.calls.length, 4)
  })
}
test('A search retry has its own rate count, preserves the inference route and charges one search fee', async (t) => {
  const f = await setup(t),
    b = f.c.bindings[1]
  b.tools = []
  b.models = ['responses']
  b.fallbacks = ['messages']
  b.retries = 1
  b.delayMs = 100
  f.c.providers[1].rpm = 2
  f.c.search = { endpoint: 'https://example.invalid/search', fee: 25 }
  await f.add('t', 'Retry search')
  await f.configure()
  f.mock((url) =>
    f.calls.length === 1
      ? new Response('', { status: 429, headers: { 'retry-after': '0' } })
      : url.endsWith('search')
        ? Response.json({ results: [] })
        : reply(url),
  )
  const id = await f.run(b.role, 't')
  await f.tick()
  await delay(130)
  await f.tick()
  const result = await f.ai('results', { id })
  assert.deepEqual(
    result.attempts.map((a: { kind: string; family: string; spent: number }) => [a.kind, a.family, a.spent]),
    [
      ['search', 'openai', 0],
      ['search', 'openai', 25],
      ['model', 'openai', 360],
    ],
  )
  assert.equal((await f.ai('expenses', { role: b.role })).limits[0].spent, 385)
})

test('Bounded help includes both source lookups and worker entry points', async (t) => {
  const f = await fixture(t)
  const help = await f.cli(['--help'])
  const usage = help.usage.join(' ')
  for (const name of ['source find', 'source paths', 'knowledge', 'ai --help'])
    assert.ok(usage.includes(name), name)
})
test('Large tick returns all result keys within the command limit and never needs mutation paging', async (t) => {
  const f = await setup(t),
    [lib, , b] = f.c.bindings
  f.c.parallel = 32
  Object.assign(f.c.providers[0], { parallel: 32, rpm: 60 })
  for (const role of [b, lib]) Object.assign(role, { tools: [], sources: ['task'], parallel: 16 })
  await f.add('t', 'Count all 32 responses')
  await f.configure()
  const ids = []
  for (let i = 0; i < 16; i++) for (const role of [b, lib]) ids.push(await f.run(role.role, 't'))
  const client = await f.mcp()
  const batch = await client('shift_ai', { action: 'tick' })
  assert.equal(batch.nextOffset, undefined)
  assert.deepEqual(batch.ids, ids)
  assert.equal(batch.states.done, 32)
  for (const id of [ids[0], ids.at(-1)]) assert.equal((await f.ai('results', { id })).state, 'done')
  assert.equal((await f.tick()).results.length, 0)
  assert.equal(f.calls.length, 32)
})
test('Model lists use their own bound and only advance a cursor at the approved endpoint', async (t) => {
  const f = await setup(t),
    b = f.c.bindings[1]
  b.models = ['responses', 'messages']
  await f.configure()
  for (const n of [128, 129, 130]) {
    f.mock(() =>
      Response.json({
        data: Array.from({ length: n }, (_, i) => ({ id: i === n - 1 ? 'select-responses' : 'other-' + i })),
      }),
    )
    assert.equal((await f.ai('probe', { model: 'responses' })).listed, true)
  }
  f.mock((url) =>
    url.includes('after_id=page-1')
      ? Response.json({ data: [{ id: 'select-messages' }], has_more: false })
      : Response.json({
          data: [{ id: 'first' }],
          last_id: 'page-1',
          has_more: true,
          next: 'https://example.invalid/blocked',
        }),
  )
  assert.equal((await f.ai('probe', { model: 'messages' })).listed, true)
  assert.equal(f.calls.at(-1)!.url, 'https://api.anthropic.com/v1/models?after_id=page-1')
  f.mock(() => Response.json({ data: [{ id: 'same' }], has_more: true }))
  assert.equal((await f.ai('probe', { model: 'messages' })).error.code, 'MODEL_PAGE_LOOP')
})
test('Complete PNG and JPEG pass, while matching pins cannot authorize truncated containers', async (t) => {
  const f = await setup(t),
    b = f.c.bindings[3]
  b.models = ['responses']
  b.tools = []
  Object.assign(f.c.providers[1], { features: ['images'], imageTokens: 100 })
  await f.add('frame', 'Check evidence image')
  const images = [
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGOQcEj4DwAC5AG4txcwsAAAAABJRU5ErkJggg==',
    '/9j/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9sAQwACAgICAgIDAgIDBQMDAwUGBQUFBQYIBgYGBgYICggICAgICAoKCgoKCgoKDAwMDAwMDg4ODg4PDw8PDw8PDw8P/9sAQwECAgIEBAQHBAQHEAsJCxAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ/90ABAAB/9oADAMBAAIRAxEAPwD836KKK/XD8jP/2Q==',
  ]
  for (const encoded of images) {
    const valid = Buffer.from(encoded, 'base64')
    const path = encoded.startsWith('/') ? 'evidence.jpg' : 'evidence.png'
    for (const content of [valid.subarray(0, 8), valid.subarray(0, -2), valid]) {
      writeFileSync(join(f.root, path), content)
      b.files = [{ kind: 'images', path, sha256: codeHash(content) }]
      await f.configure()
      const before = f.calls.length
      f.mock((url) => reply(url, { ...report(), verdict: 'pass' }))
      const id = await f.run(b.role, 'frame')
      await f.tick()
      const result = await f.ai('results', { id })
      if (content === valid) {
        assert.equal(result.state, 'done')
        assert.equal(result.inputs.files[0].sha256, codeHash(valid))
        assert.equal(f.calls.length, before + 1)
      } else {
        assert.equal(result.error, 'IMAGE_INCOMPLETE')
        assert.equal(result.attempts.length, 0)
        assert.equal(f.calls.length, before)
      }
    }
  }
})

async function interruptedClaim(f: Example) {
  const b = f.c.bindings[2]
  Object.assign(b, { execution: 'claim', retries: 1, delayMs: 1000, models: ['responses'] })
  await f.add('held', 'Recover a conditional release', b.role)
  await f.configure()
  f.mock(() => new Response('', { status: 429, headers: { 'retry-after': '0' } }))
  const id = await f.run(b.role, 'held')
  assert.equal((await f.tick()).results[0].state, 'queued')
  const held = await f.cli(['brief', '--task', 'held'])
  assert.equal(held.holder.sessionUuid, id)
  return { b, id, held }
}

for (const state of ['failed', 'unknown', 'cancelled', 'legacy']) {
  test('Restart reconciles a terminal claim exactly once with the role disabled: ' + state, async (t) => {
    const f = await setup(t)
    const { id, b } = await interruptedClaim(f)
    await f.ai('disable', { role: b.role })
    // Model a crash after the terminal commit and before the independent native release.
    editLedger(f, (db) => {
      const legacy = state === 'legacy'
      db.prepare('UPDATE worker_runs SET state=?,writer=NULL,cancelled=? WHERE id=?').run(
        legacy ? 'failed' : state,
        Number(state === 'cancelled'),
        id,
      )
      if (state === 'unknown')
        db.prepare("UPDATE worker_attempts SET state='unknown',spent=NULL WHERE run=?").run(id)
      if (state === 'failed')
        db.prepare("UPDATE worker_attempts SET state='measured',spent=360 WHERE run=?").run(id)
      if (legacy) db.exec("DELETE FROM worker_state WHERE key GLOB 'claim:*' OR key='claimsIndexed'")
    })
    const before = await f.ai('results', { id })
    const limits = (await f.ai('expenses', { role: b.role })).limits
    if (state === 'unknown') assert.ok(limits[0].held > 0)
    assert.equal((await f.tick()).recovered, 1)
    assert.equal((await f.cli(['brief', '--task', 'held'])).assignment, 'unassigned')
    const other = actor()
    const next = await change(f, ['claim', 'held'], other)
    assert.equal((await f.tick()).recovered, 0)
    assert.equal((await f.cli(['brief', '--task', 'held'])).assignmentId, next.result.assignmentId)
    assert.deepEqual(await f.ai('results', { id }), before)
    assert.deepEqual((await f.ai('expenses', { role: b.role })).limits, limits)
    assert.equal(f.calls.length, 1)
  })
}

test('A deferred release stays visible and does not block unrelated work', async (t) => {
  const f = await setup(t)
  const { id } = await interruptedClaim(f)
  const other = f.c.bindings[0]
  other.tools = []
  await f.add('other', 'Allow unrelated work', other.role)
  await f.configure()
  const next = await f.run(other.role, 'other')
  editLedger(f, (db) => {
    db.prepare("UPDATE worker_runs SET state='failed',task='unavailable' WHERE id=?").run(id)
  })
  f.mock((url) => reply(url))
  await f.tick()
  assert.equal((await f.ai('results', { id: next })).state, 'done')
  assert.equal((await f.ai('status')).releaseErrors[0].id, id)
  editLedger(f, (db) => {
    db.prepare("UPDATE worker_runs SET task='held' WHERE id=?").run(id)
  })
  assert.equal((await f.tick()).recovered, 1)
  assert.deepEqual((await f.ai('status')).releaseErrors, [])
  assert.equal((await f.cli(['brief', '--task', 'held'])).assignment, 'unassigned')
  assert.equal(f.calls.length, 2)
})

for (const sameSession of [false, true]) {
  test('Cleanup never releases a replacement assignment, same session = ' + sameSession, async (t) => {
    const f = await setup(t)
    const { id, held } = await interruptedClaim(f)
    const worker: ReturnType<typeof actor> = held.holder
    await change(
      f,
      [
        'release',
        'held',
        '--revision',
        String(held.revision),
        '--assignment',
        held.assignmentId,
        '--generation',
        String(held.generation),
        '--reason',
        'Return the task',
        '--next',
        'Continue on a fresh assignment',
      ],
      worker,
    )
    const next = await change(f, ['claim', 'held'], sameSession ? worker : actor())
    assert.notEqual(next.result.assignmentId, held.assignmentId)
    editLedger(f, (db) => {
      db.prepare("UPDATE worker_runs SET state='failed' WHERE id=?").run(id)
    })
    await f.tick()
    await f.tick()
    const current = await f.cli(['brief', '--task', 'held'])
    assert.equal(current.assignmentId, next.result.assignmentId)
    assert.equal(current.generation, next.result.assignmentGeneration)
    assert.equal(current.revision, next.revision)
    assert.equal(f.calls.length, 1)
  })
}

test('Policy replacement recognizes only proven delivery before retiring obsolete work', async (t) => {
  const f = await setup(t),
    b = f.c.bindings[2]
  Object.assign(b, { execution: 'claim', models: ['responses'], tools: ['publish'], steps: 2 })
  await f.add('published', 'Recover after native release', b.role)
  await f.add('queued', 'Do not dispatch obsolete work', b.role)
  await f.configure()
  const request = randomUUID()
  const id = await f.run(b.role, 'published', request)
  assert.equal((await f.tick()).results[0].state, 'done')
  const original = await f.ai('results', { id })
  const before = await f.cli(['brief', '--task', 'published'])
  const queued = await f.run(b.role, 'queued')
  const missing = randomUUID()
  editLedger(f, (db) => {
    db.prepare("UPDATE worker_runs SET state='applying',until=0,context=? WHERE id=?").run(
      JSON.stringify({ effects: true, inputs: original.inputs }),
      id,
    )
    db.prepare(
      "INSERT INTO worker_runs(id,task,role,model,trigger,identity,policy,state,created,revision,result,context) SELECT ?,task,role,model,trigger,?,policy,'applying',created,revision,result,context FROM worker_runs WHERE id=?",
    ).run(missing, randomUUID(), id)
  })
  b.steps = 1
  await f.configure()
  assert.deepEqual(await f.ai('results', { id }), original)
  await f.tick()
  assert.equal(await f.run(b.role, 'published', request), id)
  for (const obsolete of [missing, queued])
    assert.equal((await f.ai('results', { id: obsolete })).error, 'POLICY_CHANGED')
  assert.equal((await f.tick()).recovered, 0)
  assert.equal((await f.cli(['brief', '--task', 'published'])).revision, before.revision)
  assert.equal(f.calls.length, 1)
})
