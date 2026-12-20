import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { runCLI } from '../../src/cli.mjs'
import { actor, fixture } from './fixture.mts'
import { example, reportData } from './address-fixture.mts'
import { setup } from './mock.mts'

test('A single event reaches task, role, personal changes, CLI and bound MCP without editing the recipient', async (t) => {
  const f = await example(t)
  f.create('test', { role: 'reviewer' })
  f.claim('test', f.agent)
  const before = f.store.getTask('test')
  const scopes = [['--task', 'test'], ['--me'], ['--role', 'reviewer']]
  const points = await Promise.all(scopes.map(async (s) => (await f.cli(['changes', ...s], f.agent)).point))
  const req = f.input('build', { ...reportData, to: ['test'] })
  const mcp = await f.mcp()
  const published = await mcp('shift_handoff', { action: 'publish', input: JSON.stringify(req) })
  assert.equal(published.ok, true, JSON.stringify(published))
  const again = await f.call('handoff', 'publish', req)
  assert.equal(again.seq, published.seq)
  assert.equal(again.replayed, true)
  assert.deepEqual(f.store.getTask('test'), before)
  assert.equal(f.store.events({ afterSeq: published.seq - 1 }).items.length, 1)
  for (const [i, s] of scopes.entries()) {
    const changes = await f.cli(['changes', ...s, '--after', points[i]], f.agent)
    assert.equal(changes.items?.[0]?.events?.[0]?.addressed?.kind, 'publish', JSON.stringify(changes))
    const b = await f.cli(['brief', ...s], f.agent)
    assert.equal((b.items?.[0] ?? b).addressed?.seq, published.seq, JSON.stringify(b))
  }
  const show = await f.cli(['task', 'show', 'test'], f.agent)
  assert.equal(show.task.addressed.seq, published.seq)
  const caller = await f.mcp(f.agent)
  const metadata = await caller('shift_tasks_show', { taskId: 'test' })
  assert.equal(metadata.addressed?.seq, published.seq, JSON.stringify(metadata))
  const inbox = await caller('shift_handoff', { action: 'inbox', input: JSON.stringify({ task: 'test' }) })
  assert.equal(inbox.items?.[0]?.edition?.next, reportData.next, JSON.stringify(inbox))
  assert.equal(inbox.items[0].recipients[0].read, undefined)
  const changed = await f.call('handoff', 'publish', { ...req, data: { ...req.data, version: 'two' } })
  assert.equal(changed.error.code, 'REQUEST_ID_CONFLICT')
})
test('Fenced receipt, generation, replay, withdrawal and historical pages', async (t) => {
  const f = await example(t)
  f.create('test')
  f.claim('test', f.agent)
  for (const to of [['missing'], ['test', 'test'], ['build']]) {
    const result = await f.call('handoff', 'publish', f.input('build', { ...reportData, to }))
    assert.equal(result.ok, false)
  }
  assert.equal(f.store.handoffs().length, 0)
  const previous = await f.mutate('publish', 'build', { ...reportData, to: ['test'] })
  const note = f.input('test', { previous })
  assert.equal((await f.call('handoff', 'read', note, actor())).ok, false)
  const from = f.input('build', { previous, reason: 'Revise' })
  assert.equal((await f.call('handoff', 'withdraw', from, f.agent)).ok, false)
  const unrelated = f.store.commentTask('test', { text: 'Later note' }, f.fence('test', f.agent))
  assert.equal(
    (await f.call('handoff', 'link', f.input('test', { previous, proof: unrelated.eventSeq }), f.agent)).ok,
    false,
  )
  assert.equal((await f.call('handoff', 'read', note, f.agent)).error.code, 'REVISION_CONFLICT')
  await f.mutate('read', 'test', { previous }, f.agent)
  const newer = await f.mutate('publish', 'build', { ...reportData, to: ['test'], result: 'next bundle' })
  const b = await f.cli(['brief', '--task', 'test'])
  assert.equal(b.addressed.count, 2)
  assert.equal(b.addressed.seq, newer)
  const first = await f.read('inbox', { task: 'test', limit: 1 })
  assert.equal(first.nextAfter, previous)
  assert.equal((await f.read('inbox', { task: 'test', after: first.nextAfter })).items[0].seq, newer)
  const next = await f.mutate('replace', 'build', { ...reportData, previous, version: 'two' })
  assert.equal((await f.read('show', { seq: previous })).item.endedBy, next)
  const old = await f.call('handoff', 'read', f.input('test', { previous }), f.agent)
  assert.equal(old.error.code, 'INACTIVE_HANDOFF')
  await f.mutate('withdraw', 'build', { previous: next, reason: 'Recalled' })
  assert.equal((await f.read('inbox', { task: 'test' })).total, 1)
  const history = await f.read('outbox', { task: 'build', history: true })
  assert.deepEqual(
    history.items.map((e: { state: string }) => e.state),
    ['replaced', 'current', 'withdrawn'],
  )
})
test('Dependency notice does not satisfy a gate or mark independent work as blocked', async (t) => {
  const f = await example(t)
  f.create('gate', { dependencies: ['build'] })
  f.create('other')
  const seq = await f.mutate('publish', 'build', { ...reportData, to: ['gate', 'other'] })
  const blocked = await f.cli(['blockers', '--task', 'gate'])
  assert.equal(
    blocked.items.find((row: { id: string }) => row.id === 'build')?.addressed?.seq,
    seq,
    JSON.stringify(blocked),
  )
  assert.throws(() => f.claim('gate'), { code: 'DEPENDENCY_BLOCKED' })
  assert.equal(
    (await f.cli(['blockers', '--task', 'other'])).items.some((item: object) => 'addressed' in item),
    false,
  )
})
test('Unseen items survive later notes, a removed role and an expired assignment takeover', async (t) => {
  const f = await example(t)
  f.create('test', { role: 'reviewer' })
  f.claim('test', f.agent)
  const seq = await f.mutate('publish', 'build', { ...reportData, to: ['test'] })
  const stale = f.input('test', { previous: seq })
  f.advance(3700000)
  const next = actor()
  f.store.takeoverTask('test', { reason: 'Expired', nextAction: 'Continue review' }, f.fence('test', next))
  assert.equal((await f.call('handoff', 'read', stale, f.agent)).ok, false)
  f.config.roles = f.config.roles.filter((r: { id: string }) => r.id !== 'reviewer')
  f.update()
  const b = await f.cli(['brief', '--me'], next)
  assert.equal(b.items[0].addressed.seq, seq)
  assert.equal(b.items[0].addressed.seen, false)
})
test('Anonymous next skips an orphan role just like the personal queue', async (t) => {
  const f = await fixture(t)
  await f.add('gone', 'Removed role', 'developer')
  f.config.roles = f.config.roles.filter((r: { id: string }) => r.id !== 'developer')
  f.update()
  const read = async () => JSON.parse((await runCLI(['task', 'next', '--project', f.root]))!.output)
  assert.equal((await read()).task, null)
  await f.add('available', 'Ready', 'reviewer')
  assert.equal((await read()).task.id, 'available')
})
test('Durable observed evidence is revalidated before indexing catches up. Workers respect source grants', async (t) => {
  const m = await setup(t)
  const f = await example(t, Promise.resolve(m))
  f.create('test', { role: 'developer', title: 'Bundle' })
  const b = m.c.bindings[0]
  b.sources = ['task', 'evidence']
  b.tools = []
  b.files = []
  await m.configure()
  const seq = await f.mutate('publish', 'build', { ...reportData, to: ['test'], durable: true })
  assert.equal((await f.call('knowledge', 'index', {})).ok, true)
  const query = () => f.call('knowledge', 'search', { q: 'CanaryQuartz', limit: 2 })
  assert.equal((await query()).items[0].confidence, 'observed')
  const preview = () => m.ai('preview', { role: b.role, task: 'test' })
  const before = await preview()
  assert.equal(before.requests?.[0].data.handoffs[0].seq, seq, JSON.stringify(before))
  b.sources = ['task', 'knowledge']
  await m.configure()
  const restricted = (await preview()).requests[0].data
  assert.equal(restricted.handoffs, undefined)
  assert.ok(!JSON.stringify(restricted.knowledge).includes(reportData.result))
  await f.mutate('withdraw', 'build', { previous: seq, reason: 'Needs revision' })
  assert.equal((await query()).items.length, 0)
  assert.equal(m.calls.length, 0)
})
test('Fragmented results keep their original snapshot while pages change', async (t) => {
  const f = await example(t)
  f.create('test')
  const seq = await f.mutate('publish', 'build', {
    ...reportData,
    to: ['test'],
    result: String.fromCodePoint(0x1f642).repeat(1900),
  })
  const args = { task: 'test' }
  const page = await f.call('handoff', 'inbox', args)
  assert.ok(page.nextOffset)
  assert.equal((await f.read('inbox', args)).items[0].seq, seq)
  await f.mutate('withdraw', 'build', { previous: seq, reason: randomUUID() })
  const stale = await f.cli([
    'handoff',
    'inbox',
    '--input',
    JSON.stringify(args),
    '--offset',
    String(page.nextOffset),
    '--snapshot',
    page.snapshot,
  ])
  assert.equal(stale.error.code, 'STALE_PAGE')
})

test('The personal cursor crosses an unrelated 64-event page and a newer message leaves older work visible', async (t) => {
  const f = await example(t)
  f.create('target')
  f.claim('target', f.agent)
  const point = (await f.cli(['changes', '--me'], f.agent)).point
  for (let i = 0; i < 64; i++)
    f.store.commentTask('build', { text: 'Unrelated checkpoint ' + i }, f.fence('build'))
  const first = await f.mutate('publish', 'build', { ...reportData, to: ['target'] })
  const second = await f.mutate('publish', 'build', { ...reportData, to: ['target'], version: 'parallel' })
  f.store.commentTask('target', { text: 'Unrelated follow-up' }, f.fence('target', f.agent))
  let page = await f.cli(['changes', '--me', '--after', point], f.agent)
  assert.ok(page.page, JSON.stringify(page))
  const found: number[] = []
  for (let n = 0; n < 10; n++) {
    assert.ok(page.ok, JSON.stringify(page))
    for (const row of page.items) for (const e of row.events) if (e.addressed) found.push(e.seq)
    if (!page.page) break
    page = await f.cli(['changes', '--me', '--page', page.page], f.agent)
  }
  assert.ok(page.point)
  assert.deepEqual(found, [first, second])
  const read = async () => (await f.cli(['brief', '--task', 'target'], f.agent)).addressed
  assert.equal((await read()).seq, first)
  await f.mutate('read', 'target', { previous: second }, f.agent)
  assert.equal((await read()).seq, first)
  assert.equal((await read()).count, 2)
})
