import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { loadProject } from '../../src/profile-composition.mjs'
import { digest } from '../../src/workers/core.mjs'
import { toolsForCaller } from '../../src/workers/gateway.mjs'
import { example } from './address-fixture.mts'
import { fixture, actor } from './fixture.mts'
import { setup, reply } from './mock.mts'
import { access, card, local } from './hybrid.mts'

type Project = Awaited<ReturnType<typeof fixture>>
function databaseOf(f: Project) {
  const db = new DatabaseSync(loadProject(f.root, { purpose: 'task', capability: 'task' }).dbPath)
  f.beforeCleanup.add(() => db.close())
  return db
}
const ids = (result: { items: { id: string }[] }) => result.items.map((x) => x.id).sort()
const tool = toolsForCaller().find((x) => x.name.endsWith('_knowledge'))!.name

test('HM-01 Repair an already indexed malformed task without replaying new events', async (t) => {
  const f = await example(t),
    k = access(f)
  f.create('target', { role: 'developer', resource: 'workbench', dependencies: ['build'] })
  for (let i = 0; i < 9; i++)
    f.store.commentTask('target', { text: String(i) + 'Notes "'.repeat(1200) }, f.fence('target'))
  await k('index')
  await k('build')
  const id = 'auto:task:' + digest('target')
  const db = databaseOf(f)
  const verify = async () => {
    const d = (await k('show', { id })).item
    assert.ok(d.details.length <= 64000)
    assert.equal(JSON.parse(d.details).truncated, true)
    assert.deepEqual(d.taskFacts.dependencies, ['build'])
    const outgoing = await k('graph', { from: 'Task:target', direction: 'out', depth: 1 })
    for (const [relation, to] of [
      ['assigned_to', 'Role:developer'],
      ['uses', 'Resource:workbench'],
      ['depends_on', 'Task:build'],
    ])
      assert.ok(
        outgoing.edges.some((e: { relation: string; to: string }) => e.relation === relation && e.to === to),
      )
  }
  await verify()
  for (const action of ['index', 'build']) {
    const change =
      db.prepare(`UPDATE knowledge_versions SET doc=json_set(json_remove(doc,'$.taskFacts'),'$.details',?),hash='old'
      WHERE id=? AND revision=(SELECT revision FROM knowledge_current WHERE id=?)`)
    assert.equal(change.run('{"dependencies":[' + ' '.repeat(63983), id, id).changes, 1)
    db.prepare('DELETE FROM memory_edges WHERE id=?').run(id)
    assert.equal((await k('graph', { from: 'Task:target', relation: 'depends_on' })).edges.length, 0)
    const result = await k(action)
    assert.equal((result.projection ?? result).refreshed, 1)
    await verify()
    assert.equal((await k('build')).refreshed, 0)
  }
})

test('HM-01 Completed long task retains the native review and exact evidence reference', async (t) => {
  const f = await example(t),
    k = access(f),
    reviewer = actor()
  f.config.acceptance.manualReviewerSessionIds = [reviewer.sessionUuid]
  f.update()
  mkdirSync(join(f.root, 'evidence'))
  writeFileSync(join(f.root, 'evidence', 'proof.txt'), 'Checked')
  for (let i = 0; i < 9; i++)
    f.store.commentTask('build', { text: 'Proof ' + i + ' ' + 'x'.repeat(8200) }, f.fence('build'))
  const review = await f.cli(
    [
      'task',
      'review',
      'build',
      '--decision',
      'accepted',
      '--reason',
      'Inspected',
      '--artifact',
      'evidence/proof.txt',
      '--request-id',
      randomUUID(),
    ],
    reviewer,
  )
  assert.ok(review.ok, JSON.stringify(review))
  const done = await f.cli([
    'task',
    'finish',
    'build',
    '--evidence',
    review.reviewRef,
    '--request-id',
    randomUUID(),
  ])
  assert.ok(done.ok, JSON.stringify(done))
  await k('index')
  await k('build')
  for (const [relation, kind] of [
    ['verified_by', 'Review'],
    ['produces', 'Evidence'],
  ]) {
    const q = { from: kind + ':' + review.reviewRef, to: 'Task:build', relation, direction: 'in' }
    assert.equal((await k('graph', q)).path?.length, 1)
  }
})

test('HM-02 Reassemble a refused recall and reject a changed result across transports', async (t) => {
  const f = await setup(t),
    k = access(f)
  local(f)
  f.c.memory.embed.budget.day = 0
  f.c.providers[0].requestFee = 10
  await f.configure()
  const summary = 'River ' + String.fromCodePoint(128578).repeat(1700)
  await k('put', { item: card('long', 'River', { summary }), expected: 0 })
  await k('build')
  const send = await f.mcp(),
    q = { q: 'River' }
  for (const reason of ['MEMORY_BUDGET', 'MEMORY_PROVIDER_DISABLED']) {
    if (reason === 'MEMORY_PROVIDER_DISABLED') {
      delete f.c.memory
      await f.configure()
    }
    const result = await k('recall', q)
    assert.equal(result.fallback, reason)
    assert.equal(result.items[0].summary, summary)
  }
  const first = await f.call('knowledge', 'recall', q)
  assert.ok(first.nextOffset)
  const page = (q: object) =>
    send(tool, {
      action: 'recall',
      input: JSON.stringify(q),
      snapshot: first.snapshot,
      offset: first.nextOffset,
    })
  assert.equal((await page(q)).ok, true)
  assert.equal((await page({ ...q, limit: 2 })).error.code, 'STALE_PAGE')
  await k('withdraw', { id: 'long', expected: 1 })
  assert.equal((await page(q)).error.code, 'STALE_PAGE')
  assert.equal(f.calls.length, 0)
})

test('HM-03 Observations and two state changes have distinct time boundaries', async (t) => {
  const f = await fixture(t),
    k = access(f)
  const observedAt = '2020-03-10T00:00:00Z'
  const put = async (id: string, replaces?: string) => {
    await k('put', {
      item: card(id, 'Orchard ' + id, {
        category: 'decision',
        observedAt,
        replaces,
        confidence: 'owner',
        evidence: ['order'],
      }),
      expected: 0,
    })
    return (await k('show', { id })).item.at as string
  }
  const at = async (asOf?: string) => ids(await k('hybrid', { q: 'Orchard', asOf }))
  const first = await put('start')
  await delay(8)
  const second = await put('middle', 'start')
  await delay(8)
  const third = await put('last', 'middle')
  assert.deepEqual(await at('2019-01-01T00:00:00Z'), [])
  assert.deepEqual(await at(observedAt), ['start'])
  assert.deepEqual(await at(first), ['start'])
  assert.deepEqual(await at(second), ['middle'])
  assert.deepEqual(await at(third), ['last'])
  assert.deepEqual(await at(), ['last'])
  await k('build')
  assert.ok((await k('graph', { from: 'Decision:middle', asOf: second })).edges.length)
  await k('withdraw', { id: 'middle', expected: 2 })
  assert.deepEqual(await at(second), [])
  assert.deepEqual((await k('graph', { from: 'Decision:middle', asOf: second })).edges, [])
  assert.deepEqual(await at(first), ['start'])
})

test('HM-04 Intersecting directed cycles, incoming walks, budgets and an acyclic diamond', async (t) => {
  const f = await fixture(t),
    k = access(f)
  const links = ['ab', 'ac', 'bc', 'cb', 'cd', 'de', 'ec', 'df', 'ef'].map(([a, b]) => ({
    from: 'Tool:' + a,
    to: 'Tool:' + b,
    relation: 'uses',
  }))
  await k('put', { item: card('mesh', 'Assembly', { links }), expected: 0 })
  await k('build')
  const graph = (from: string, opts: object = {}) =>
    k('graph', { from: 'Tool:' + from, relation: 'uses', direction: 'out', depth: 8, ...opts })
  for (const [from, direction] of [
    ['a', 'out'],
    ['c', 'out'],
    ['f', 'in'],
    ['b', 'both'],
  ]) {
    const result = await graph(from, { direction })
    assert.equal(result.truncated, false)
    const cycles = result.cycles.map((c: string[]) => c.map((x) => x.slice(5)).join('')).sort()
    assert.deepEqual(cycles, ['bcb', 'cdec'])
  }
  const small = await graph('a', { limit: 2 })
  assert.equal(small.truncated, true)
  assert.deepEqual(small.cycles, [])
  assert.deepEqual((await graph('a', { depth: 1 })).cycles, [])
  await k('put', {
    item: card('mesh', 'Assembly', {
      links: links
        .filter((e) => e.from !== 'Tool:c' || e.to !== 'Tool:b')
        .filter((e) => e.from !== 'Tool:e' || e.to !== 'Tool:c'),
    }),
    expected: 1,
  })
  await k('build')
  assert.deepEqual((await graph('a', { direction: 'both' })).cycles, [])
})

test('HM-05 Both claims must apply at the requested time, even beyond the result page', async (t) => {
  const f = await fixture(t),
    k = access(f)
  await f.add('work', 'Palette rollout')
  const put = async (id: string, extra: object, expected = 0) =>
    k('put', { item: card(id, 'Palette ' + id, { tasks: ['work'], ...extra }), expected })
  await put('front', { topic: 'color', claim: 'black' })
  await put('second', { topic: 'color', claim: 'white', applies: 'Linux' })
  await put('expired', { contradicts: ['front'], expires: '2000-01-01T00:00:00Z' })
  await put('future', { contradicts: ['front'], observedAt: '2999-01-01T00:00:00Z' })
  const instant = (await k('show', { id: 'second' })).item.at
  const filter = (extra: object = {}) => k('hybrid', { q: 'Palette', status: 'conflict', ...extra })
  await k('build')
  assert.deepEqual(ids(await filter()), ['front', 'second'])
  assert.deepEqual(ids(await k('search', { q: 'Palette', status: 'conflict' })), ['front', 'second'])
  assert.deepEqual(ids(await filter({ applies: 'macOS' })), [])
  assert.deepEqual((await filter({ q: 'front', limit: 1 })).items[0].conflicts, ['second'])
  assert.deepEqual((await k('search', { q: 'front', applies: 'macOS' })).items[0].conflicts, [])
  assert.equal(
    (await k('hints', { task: 'work' })).items.filter((x: { conflict?: boolean }) => x.conflict).length,
    2,
  )
  await delay(8)
  await put('second', { topic: 'another', claim: 'white' }, 1)
  assert.deepEqual(ids(await filter()), [])
  assert.deepEqual(ids(await filter({ asOf: instant })), ['front', 'second'])
  assert.deepEqual((await k('show', { id: 'second', revision: 1 })).conflicts, ['front'])
  assert.deepEqual((await k('history', { id: 'second' })).items.at(-1).conflicts, ['front'])
  await put('second', { contradicts: ['front'] }, 2)
  assert.deepEqual(ids(await filter()), ['front', 'second'])
  await k('withdraw', { id: 'second', expected: 3 })
  assert.deepEqual(ids(await filter()), [])
  assert.deepEqual(ids(await filter({ asOf: instant })), [])
  assert.ok((await k('hints', { task: 'work' })).items.every((x: { conflict?: boolean }) => !x.conflict))
})

test('HM-05 A revoked file cannot keep a conflict alive before maintenance', async (t) => {
  const f = await fixture(t),
    k = access(f)
  mkdirSync(join(f.root, 'docs'))
  const name = 'docs/source.txt',
    file = join(f.root, name)
  writeFileSync(file, 'Cedar observations')
  f.config.sourceRead = { roots: ['docs'] }
  f.config.knowledge.files = [name]
  f.update()
  await k('index')
  const source = 'auto:file:' + digest(name)
  await k('put', { item: card('contra', 'Cedar report', { contradicts: [source] }), expected: 0 })
  const instant = (await k('show', { id: 'contra' })).item.at
  const q = { q: 'Cedar', status: 'conflict' }
  await k('build')
  assert.deepEqual(ids(await k('hybrid', q)), [source, 'contra'])
  unlinkSync(file)
  assert.deepEqual(ids(await k('hybrid', q)), [])
  assert.deepEqual(ids(await k('hybrid', { ...q, asOf: instant })), [])
  assert.deepEqual((await k('show', { id: 'contra' })).conflicts, [])
})

test('HM-06 Select before limiting in vector, graph and both text channels', async (t) => {
  const f = await setup(t),
    k = access(f)
  local(f)
  f.mock((_url, init) => {
    const input = JSON.parse(String(init.body)).input as string[]
    return Response.json({
      usage: { prompt_tokens: input.length },
      data: input.map((v, index) => ({
        index,
        embedding: v.includes('distant') ? [3, 4, 0] : [1, 0, 0],
      })),
    })
  })
  await f.configure()
  await f.add('common', 'Region')
  await f.add('lonely', 'Small inlet')
  for (let i = 0; i < 520; i++)
    await k('put', {
      item: card('early' + i, 'Coast', { tasks: ['common'], version: 'old', role: 'visitor' }),
      expected: 0,
    })
  await k('put', {
    item: card('winner', 'Coast distant', {
      tasks: ['common', 'lonely'],
      version: 'new',
      role: 'keeper',
      category: 'navigation',
      agent: 'pilot',
      confidence: 'observed',
    }),
    expected: 0,
  })
  while ((await k('build')).hasMore) {}
  while ((await k('embed')).hasMore) {}
  await k('encode', { q: 'Coast' })
  const calls = f.calls.length
  for (const mode of ['vector', 'hybrid', 'fts', 'knowledge', 'graph']) {
    for (const filter of [
      { role: 'keeper' },
      { task: 'lonely' },
      { version: 'new' },
      { category: 'navigation' },
      { agent: 'pilot' },
      { status: 'observed' },
    ]) {
      const q = { mode, seed: 'Task:common', q: 'Coast', ...filter }
      assert.deepEqual(ids(await k('hybrid', q)), ['winner'], JSON.stringify(q))
    }
  }
  await k('put', {
    item: card('bridge', 'Bridge', { links: [{ from: 'Tool:spur', relation: 'uses', to: 'Task:common' }] }),
    expected: 0,
  })
  await k('build')
  assert.deepEqual(ids(await k('hybrid', { mode: 'graph', seed: 'Tool:spur', category: 'navigation' })), [
    'winner',
  ])
  assert.equal(f.calls.length, calls)
})

test('HM-07 Reject altered query bytes, isolate bad fragments and retain healthy work across reset', async (t) => {
  const f = await setup(t),
    k = access(f)
  local(f)
  await f.configure()
  for (const word of ['River', 'Meadow', 'Cedar']) await k('put', { item: card(word, word), expected: 0 })
  await k('build')
  await k('embed')
  for (const q of ['stream', 'tree']) await k('encode', { q })
  const db = databaseOf(f)
  const read = () => k('hybrid', { mode: 'vector', q: 'stream' })
  const before = f.calls.length
  const damage = db.prepare('UPDATE memory_queries SET result=? WHERE hash=?')
  assert.equal(damage.run('[0,1,0]', digest('stream')).changes, 1)
  assert.deepEqual(ids(await read()), [])
  assert.equal((await k('recall', { q: 'stream' })).fallback, 'DAMAGED_QUERY')
  damage.run('not-json', digest('stream'))
  const preview = await k('estimate', { q: 'stream' })
  assert.equal(preview.damaged, 1)
  assert.equal(preview.missing, 1)
  assert.equal(f.calls.length, before)
  await k('encode', { q: 'stream' })
  assert.deepEqual(ids(await read()), ['River'])
  db.prepare("UPDATE memory_cache SET seal='bad' WHERE hash=?").run(digest('River'))
  const hash = digest('Cedar'),
    space = preview.space
  db.prepare('UPDATE memory_cache SET result=?,seal=? WHERE hash=?').run(
    'bad',
    digest([space, hash, 'bad']),
    hash,
  )
  assert.deepEqual(ids(await read()), [])
  assert.equal((await k('estimate')).damaged, 2)
  assert.equal(f.calls.length, before + 1)
  const fixed = await k('embed')
  assert.equal(fixed.processed, 2)
  assert.deepEqual(JSON.parse(f.calls.at(-1)!.body).input.sort(), ['Cedar', 'River'])
  assert.deepEqual(ids(await read()), ['River'])
  await k('build', { reset: true, limit: 1 })
  while ((await k('build', { limit: 1 })).hasMore) {}
  assert.equal((await k('embed')).processed, 0)
  for (const q of ['stream', 'tree']) assert.equal((await k('encode', { q })).processed, 0)
  assert.equal(f.calls.length, before + 2)
})

test('HM-07 Read an old query table safely and repair only through explicit operator work', async (t) => {
  const f = await setup(t),
    k = access(f)
  local(f)
  await f.configure()
  await k('put', { item: card('one', 'River'), expected: 0 })
  await k('build')
  await k('embed')
  await k('encode', { q: 'stream' })
  const db = databaseOf(f)
  db.exec('ALTER TABLE memory_queries DROP COLUMN seal')
  const count = f.calls.length
  assert.deepEqual(ids(await k('hybrid', { q: 'stream', mode: 'vector' })), [])
  assert.equal((await k('estimate', { q: 'stream' })).damaged, 1)
  assert.equal(f.calls.length, count)
  assert.equal((await k('encode', { q: 'stream' })).processed, 1)
  assert.equal((await k('estimate', { q: 'stream' })).missing, 0)
  assert.deepEqual(ids(await k('hybrid', { q: 'stream', mode: 'vector' })), ['one'])
  assert.equal((await k('embed')).processed, 0)
  assert.equal(f.calls.length, count + 1)
})

for (const change of ['pending revisions', 'interrupted reset', 'successive replacements']) {
  test('HM-07a Preserve shared fragments across ' + change, async (t) => {
    const f = await setup(t),
      k = access(f)
    local(f)
    f.c.providers[0].requestFee = 10
    await f.configure()
    const text = 'River Delta',
      unique = 'River Delta east'
    const put = (id: string, extra: object = {}, expected = 0) =>
      k('put', { item: card(id, text, extra), expected })
    const replacing = change === 'successive replacements'
    if (!replacing) await put('kept')
    await put('old', { details: unique })
    await k('build')
    for (const kind of ['embed', 'extract']) while ((await k(kind)).hasMore) {}
    await k('encode', { q: 'stream' })
    const db = databaseOf(f)
    const paid = (body: string) =>
      db.prepare('SELECT * FROM memory_cache WHERE hash=? ORDER BY space').all(digest(body))
    const shared = paid(text),
      calls = f.calls.length
    assert.equal(shared.length, 2)
    assert.equal(paid(unique).length, 2)
    const graph = () => k('graph', { from: 'Tool:River', hypotheses: true, relation: 'uses' })
    const vector = () => k('hybrid', { q: 'stream', mode: 'vector' })
    assert.ok((await graph()).edges.length)
    if (replacing) {
      await put('middle', { replaces: 'old' })
      await put('kept', { replaces: 'middle' })
    } else {
      if (change === 'interrupted reset') {
        assert.equal((await k('build', { reset: true, limit: 1 })).hasMore, true)
        assert.equal(db.prepare('SELECT id FROM memory_docs').get()?.id, 'old')
      } else {
        for (const expected of [1, 2]) await put('kept', { version: String(expected) }, expected)
      }
      await k('withdraw', { id: 'old', expected: 1 })
    }
    assert.deepEqual(ids(await k('search', { q: 'River' })), ['kept'])
    assert.deepEqual(ids(await vector()), [])
    assert.deepEqual((await graph()).edges, [])
    assert.deepEqual(paid(text), shared)
    assert.deepEqual(paid(unique), [])
    while ((await k('build', { limit: 1 })).hasMore) {}
    assert.deepEqual(ids(await vector()), ['kept'])
    assert.deepEqual(
      (await graph()).edges.map((e: { source: string }) => e.source),
      ['kept'],
    )
    for (const kind of ['embed', 'extract']) {
      assert.equal((await k('estimate', { kind })).missing, 0)
      assert.equal((await k(kind)).processed, 0)
    }
    assert.deepEqual(paid(text), shared)
    const revision = change === 'pending revisions' ? 3 : 1
    await put('kept', { version: 'last' }, revision)
    await k('withdraw', { id: 'kept', expected: revision + 1 })
    assert.deepEqual(paid(text), [])
    assert.equal(f.calls.length, calls)
  })
}

test('HM-07a A query with the same hash as a retired passage keeps its independent result', async (t) => {
  const f = await setup(t),
    k = access(f)
  local(f)
  await f.configure()
  const q = 'River Delta'
  for (const [id, body] of [
    ['one', q],
    ['two', 'River Delta south'],
  ])
    await k('put', { item: card(id, body), expected: 0 })
  await k('build')
  await k('embed')
  await k('encode', { q })
  const db = databaseOf(f),
    calls = f.calls.length
  const query = () => db.prepare('SELECT * FROM memory_queries WHERE hash=?').get(digest(q))
  const original = query()
  assert.ok(original?.seal)
  await k('withdraw', { id: 'one', expected: 1 })
  assert.equal(db.prepare('SELECT 1 FROM memory_cache WHERE hash=?').get(digest(q)), undefined)
  assert.deepEqual(query(), original)
  await k('build', { reset: true })
  assert.deepEqual(ids(await k('recall', { q, mode: 'vector' })), ['two'])
  assert.equal((await k('encode', { q })).processed, 0)
  assert.equal(f.calls.length, calls)
})

for (const fault of ['legacy', 'malformed', 'swapped']) {
  test('HM-07b Keep a damaged query blocked through maintenance and withdrawal, ' + fault, async (t) => {
    const f = await setup(t),
      k = access(f)
    local(f)
    f.c.providers[0].requestFee = 10
    await f.configure()
    const q = 'River Delta'
    await k('put', { item: card('one', q), expected: 0 })
    await k('put', { item: card('two', 'River Delta south'), expected: 0 })
    await k('build')
    await k('embed')
    await k('encode', { q })
    const db = databaseOf(f),
      calls = f.calls.length
    if (fault === 'legacy') db.exec('ALTER TABLE memory_queries DROP COLUMN seal')
    else db.prepare('UPDATE memory_queries SET result=?').run(fault === 'malformed' ? '{' : '[0,1,0]')
    const blocked = async () => {
      const est = await k('estimate', { q })
      assert.deepEqual([est.damaged, est.missing], [1, 1])
      const r = await k('recall', { q, mode: 'vector' })
      assert.equal(r.fallback, 'DAMAGED_QUERY')
      assert.deepEqual(ids(r), [])
      assert.equal(f.calls.length, calls)
    }
    await blocked()
    await k('build', { reset: true, limit: 1 })
    await blocked()
    await k('withdraw', { id: 'one', expected: 1 })
    await k('index')
    await k('build', { reset: true })
    await k('build')
    await blocked()
    f.c.memory.embed.budget.day = 0
    await f.configure()
    assert.equal((await f.call('knowledge', 'encode', { q })).error.code, 'MEMORY_BUDGET')
    await blocked()
    f.c.memory.embed.budget.day = 500000
    await f.configure()
    assert.equal((await k('encode', { q })).processed, 1)
    await k('build', { reset: true })
    assert.equal((await k('encode', { q })).processed, 0)
    assert.deepEqual(ids(await k('recall', { q, mode: 'vector' })), ['two'])
    assert.equal(f.calls.length, calls + 1)
  })
}

test('HM-07a A restored file can own shared work before its skipped projection is rebuilt', async (t) => {
  const f = await setup(t),
    k = access(f)
  local(f)
  const name = 'docs/stream.md',
    file = join(f.root, name),
    body = 'River Delta'
  mkdirSync(join(f.root, 'docs'))
  writeFileSync(file, body)
  f.config.sourceRead = { roots: ['docs'] }
  f.config.knowledge.files = [name]
  f.update()
  await f.configure()
  await k('put', { item: card('bridge', body), expected: 0 })
  await k('index')
  await k('build')
  await k('embed')
  await k('encode', { q: 'stream' })
  const db = databaseOf(f),
    calls = f.calls.length
  const retained = () => db.prepare('SELECT seal FROM memory_cache WHERE hash=?').get(digest(body))
  const seal = retained()
  assert.ok(seal)
  const vector = () => k('hybrid', { q: 'stream', mode: 'vector' })
  const id = 'auto:file:' + digest(name)
  assert.deepEqual(ids(await vector()), [id, 'bridge'])
  unlinkSync(file)
  assert.deepEqual(ids(await vector()), ['bridge'])
  await k('build')
  assert.ok(db.prepare('SELECT 1 FROM memory_docs WHERE id=?').get(id))
  assert.equal(db.prepare('SELECT 1 FROM memory_parts WHERE id=?').get(id), undefined)
  writeFileSync(file, body)
  await k('withdraw', { id: 'bridge', expected: 1 })
  assert.deepEqual(retained(), seal)
  await k('build')
  assert.deepEqual(ids(await vector()), [id])
  unlinkSync(file)
  assert.deepEqual(ids(await vector()), [])
  await k('index')
  assert.equal(retained(), undefined)
  assert.equal(f.calls.length, calls)
})

for (const operation of ['embed', 'extract'])
  for (const change of ['reset', 'metadata', 'modified', 'withdrawn']) {
    test('HM-07a Revalidate the live source when ' + operation + ' returns during ' + change, async (t) => {
      const f = await setup(t),
        k = access(f)
      local(f)
      await f.configure()
      const body = 'River Delta'
      await k('put', { item: card('first', body), expected: 0 })
      await k('put', { item: card('second', 'Cloud'), expected: 0 })
      await k('build')
      let changed = false
      f.mock(async (url, init) => {
        assert.equal(url.endsWith('/embeddings'), operation === 'embed')
        if (operation === 'embed') assert.deepEqual(JSON.parse(String(init.body)).input, [body])
        if (change === 'reset') assert.equal((await k('build', { reset: true, limit: 1 })).hasMore, true)
        else if (change === 'withdrawn') await k('withdraw', { id: 'first', expected: 1 })
        else
          await k('put', {
            item: card('first', change === 'modified' ? 'Other' : body, { version: 'v2' }),
            expected: 1,
          })
        changed = true
        if (operation === 'extract')
          return reply(url, [
            { from: 'Tool:River', relation: 'uses', to: 'Resource:Delta', confidence: 0.72 },
          ])
        return Response.json({ usage: { prompt_tokens: 2 }, data: [{ index: 0, embedding: [1, 0, 0] }] })
      })
      const answer = await f.call('knowledge', operation, { batch: 1 })
      assert.equal(changed, true)
      const valid = change === 'metadata' || change === 'reset'
      if (valid) assert.equal(answer.processed, 1, JSON.stringify(answer))
      else assert.equal(answer.error.code, 'SOURCE_CHANGED')
      await k('build')
      const db = databaseOf(f)
      assert.equal(!!db.prepare('SELECT 1 FROM memory_cache WHERE hash=?').get(digest(body)), valid)
      assert.equal(f.calls.length, 1)
    })
  }
