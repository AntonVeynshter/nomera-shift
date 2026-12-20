import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { race } from './race.mts'
import * as fc from 'fast-check'
import { example, reportData } from './address-fixture.mts'
import { actor, fixture } from './fixture.mts'
import { setup, reply } from './mock.mts'
import { windowStart } from '../../src/workers/ledger.mjs'
import { runCLI } from '../../src/cli.mjs'

const seed = Number(process.env.FC_SEED ?? 17321)
const expanded = process.argv.includes('--extended')
const replay = process.env.FC_PATH
const selected = process.env.FC_GROUP
if (replay && !selected) throw Error('Set FC_GROUP when replaying a path')
const names: string[] = []
// Dispose every shrink attempt, including the mock transport and temporary operator scope.
async function isolated(run: (t: TestContext) => Promise<void>) {
  const cleanup: (() => unknown)[] = []
  try {
    await run({ after: (fn: () => unknown) => cleanup.unshift(fn) } as unknown as TestContext)
  } finally {
    for (const fn of cleanup) await fn()
  }
}
function property<A>(
  name: string,
  count: number,
  gen: fc.Arbitrary<A>,
  run: (t: TestContext, a: A) => Promise<void>,
) {
  names.push(name)
  if (selected && name !== selected) return
  test(name, async (t) => {
    const numRuns = Number(process.env.FC_RUNS ?? (expanded ? count * 8 : count))
    if (!Number.isSafeInteger(numRuns) || numRuns < 1 || !Number.isSafeInteger(seed))
      throw Error('Invalid run parameters')
    t.diagnostic(JSON.stringify({ name, seed, numRuns }))
    try {
      await fc.assert(
        fc.asyncProperty(gen, async (a) => isolated((scope) => run(scope, a))),
        { seed, numRuns, path: replay },
      )
    } catch (e) {
      if (e instanceof Error && e.cause instanceof assert.AssertionError) {
        console.error(
          'PROPERTY ' +
            JSON.stringify({ name, seed, assertion: e.cause.message.split('\n')[0], failure: e.message }),
        )
      }
      throw e
    }
  })
}
const who = fc.integer({ min: 0, max: 1 })
const steps = fc.array(
  fc.record({
    op: fc.constantFrom(
      'acquire',
      'renew',
      'release',
      'take',
      'transfer',
      'edit',
      'expire',
      'wait',
      'replay',
      'publish',
      'read',
      'replace',
      'withdraw',
      'create',
      'stale',
      'note',
    ),
    i: who,
    mark: fc.integer({ min: 1, max: 999 }),
  }),
  { minLength: 1, maxLength: expanded ? 60 : 20 },
)

type Model = {
  owner: number | null
  expired: boolean
  last?: string
  generation: number
  active: number[]
  issued: number[]
  seen: Set<number>
  titles: string[]
}
type Real = Awaited<ReturnType<typeof example>>
property('journal', 25, steps, async (t, program) => {
  const f = await example(t)
  const people = [f.agent, actor()]
  f.create('a')
  f.create('b')
  f.claim('a', people[0])
  const m: Model = {
    owner: 0,
    expired: false,
    generation: 1,
    active: [],
    issued: [],
    seen: new Set(),
    titles: [],
  }
  const actions = program.map(({ op, i, mark }) => ({
    check: () => true,
    async run(model: Model, x: Real) {
      const holder = people[model.owner ?? 0]
      const own = () => x.fence('a', holder)
      const live = model.owner !== null && !model.expired
      const previous = model.active[i % model.active.length]
      const next = people[i]
      const assign = (index: number) => {
        model.owner = index
        model.generation++
        model.expired = false
        model.seen.clear()
      }
      if (op === 'acquire' && model.owner === null) {
        x.claim('a', next)
        assign(i)
      }
      if (op === 'renew' && live) {
        model.last = 'Checkpoint ' + mark
        x.store.renewTask('a', { progress: model.last, evidence: 'trace' }, own())
      }
      if (op === 'expire' && live) {
        x.advance(3700000)
        model.expired = true
      }
      if (op === 'take' && model.expired) {
        x.store.takeoverTask('a', { reason: 'Expired', nextAction: 'Continue' }, x.fence('a', next))
        assign(i)
      }
      if (op === 'transfer' && live && i !== model.owner) {
        x.store.transferTask('a', { to: next, reason: 'Rotate' }, own())
        assign(i)
      }
      if ((op === 'release' || op === 'wait') && live) {
        if (op === 'wait')
          x.store.waitTask('a', { run: { runId: 'probe' }, nextAction: 'Inspect', release: true }, own())
        else x.store.releaseTask('a', { reason: 'Pause', nextAction: 'Inspect' }, own())
        model.generation++
        model.owner = null
        model.seen.clear()
      }
      if (op === 'stale' && model.owner !== null) {
        const bad = x.fence('a', people[1 - model.owner])
        assert.throws(() => x.store.renewTask('a', { progress: 'Wrong', evidence: 'trace' }, bad))
        assert.throws(() => x.store.finishTask('a', { verification: { ref: 'wrong' } }, bad))
      }
      if (op === 'create') {
        const id = 'extra-' + model.titles.length
        x.create(id)
        model.titles.push(id)
        assert.equal(x.store.getTask(id).id, id)
      }
      if (op === 'edit') {
        const title = 'Version ' + mark
        if (x.store.getTask('b').title !== title) x.store.editTask('b', { title }, x.fence('b'))
        assert.equal(x.store.getTask('b').title, title)
      }
      if (op === 'note') x.store.commentTask('a', { text: 'Unrelated ' + mark }, own())
      if (op === 'read' && live && previous && !model.seen.has(previous)) {
        await x.mutate('read', 'a', { previous }, holder)
        model.seen.add(previous)
      }
      if (op === 'publish' || op === 'replay' || (previous && (op === 'replace' || op === 'withdraw'))) {
        const action = op === 'replay' ? 'publish' : op
        const packet =
          action === 'publish'
            ? { ...reportData, to: ['a', 'b'] }
            : action === 'replace'
              ? { ...reportData, previous, version: 'v' + mark }
              : { previous, reason: 'Obsolete' }
        const input = x.input('build', packet)
        const result = await x.call('handoff', action, input)
        assert.equal(result.ok, true, JSON.stringify(result))
        if (op === 'replay') {
          const replayed = await x.call('handoff', action, input)
          assert.equal(replayed.seq, result.seq, 'REPLAY')
          assert.equal(replayed.replayed, true, 'REPLAY')
        }
        if (action !== 'publish') model.active = model.active.filter((k) => k !== previous)
        if (action !== 'withdraw') {
          model.active.push(result.seq)
          model.issued.push(result.seq)
        }
      }
      const card = x.store.getTask('a')
      assert.equal(
        card.assignment?.holder.sessionUuid,
        model.owner === null ? undefined : people[model.owner].sessionUuid,
      )
      assert.equal(card.assignmentGeneration, model.generation)
      const log = x.store.handoffs()
      assert.deepEqual(
        log.map((d: { seq: number }) => d.seq),
        model.issued,
        'REPLAY',
      )
      for (const task of ['a', 'b']) {
        const b = await x.cli(['brief', '--task', task])
        assert.equal(b.ok, true, JSON.stringify(b))
        assert.equal(b.addressed?.count ?? 0, model.active.length, 'ADDRESS')
        if (model.active.length) {
          const oldest = model.active.find((k) => task === 'b' || !model.seen.has(k)) ?? model.active[0]
          assert.equal(b.addressed.seq, oldest, 'ADDRESS')
        }
        if (task === 'a' && model.last) assert.equal(b.progress.text, model.last, 'PROGRESS')
      }
    },
    toString: () => op,
  }))
  await fc.asyncModelRun(() => ({ model: m, real: f }), actions)
})
property('release', 6, fc.tuple(fc.integer(), fc.boolean()), async (t, [token, transfer]) => {
  const f = await example(t)
  f.create('a')
  f.claim('a')
  const progress = 'Unique ' + token
  f.store.renewTask('a', { progress, evidence: 'trace' }, f.fence('a'))
  f.store.waitTask('a', { run: { runId: 'probe' }, nextAction: 'Verify', release: true }, f.fence('a'))
  if (transfer) f.claim('a', f.agent)
  assert.equal((await f.cli(['brief', '--task', 'a'])).progress.text, progress, 'PROGRESS')
})
property('queue', 5, fc.boolean(), async (t, other) => {
  const f = await fixture(t)
  await f.add('gone', 'Removed role', 'developer')
  if (other) await f.add('next', 'Available role', 'reviewer')
  f.config.roles = f.config.roles.filter((r: { id: string }) => r.id !== 'developer')
  f.update()
  const output = await runCLI(['task', 'next', '--project', f.root])
  assert.equal(JSON.parse(output!.output).task?.id ?? null, other ? 'next' : null, 'QUEUE')
})
property(
  'knowledge',
  7,
  fc.array(fc.constantFrom('put', 'withdraw', 'index', 'put', 'index'), { minLength: 2, maxLength: 12 }),
  async (t, ops) => {
    const f = await fixture(t)
    const k = (op: string, data: object = {}) => f.call('knowledge', op, data)
    let revision = 0,
      current = false
    for (const op of ['put', ...ops, 'withdraw']) {
      const id = 'example'
      if (op === 'index') {
        await k('index')
        assert.equal((await k('index')).written, 0)
      } else if (op === 'put') {
        const item = {
          id,
          title: 'StableTag',
          summary: 'Edition ' + (revision + 1),
          category: 'decision',
          source: 'review',
          confidence: 'owner',
          evidence: ['record'],
        }
        const saved = await k('put', { item, expected: revision })
        assert.equal(saved.revision, ++revision)
        current = true
      } else if (current) {
        assert.equal((await k('withdraw', { id, expected: revision })).revision, ++revision)
        current = false
      }
      const show = await k('show', { id })
      assert.equal(show.current, current, 'KNOWLEDGE')
      const hits = await k('search', { q: 'StableTag' })
      assert.equal(hits.items.length, Number(current), 'KNOWLEDGE')
      if (current) assert.equal(hits.items[0].revision, revision)
    }
  },
)

property(
  'budget',
  6,
  fc.record({
    slots: fc.integer({ min: 1, max: 2 }),
    requests: fc.integer({ min: 3, max: 4 }),
    reduce: fc.boolean(),
    rollover: fc.boolean(),
    recheck: fc.integer({ min: 1, max: 3 }),
  }),
  async (t, g) => {
    const f = await setup(t)
    const b = f.c.bindings[1]
    Object.assign(b, { models: ['responses'], parallel: 4, tools: [], retries: 0 })
    f.c.providers[1].parallel = 4
    await f.add('budget', 'Synthetic activity')
    await f.configure()
    const quote = (await f.ai('preview', { role: b.role, task: 'budget' })).requests[0].maxStepMicros
    assert.ok(quote > 1)
    const limit = quote * g.slots
    f.c.budget.day = limit
    await f.configure()
    f.mock(async () => {
      await delay(5)
      throw Error('Response lost')
    })
    const ids: string[] = []
    for (let i = 0; i < g.requests; i++) ids.push(await f.run(b.role, 'budget'))
    await f.tick()
    assert.equal(f.calls.length, g.slots, 'BUDGET')
    // A prior-period request still consumes capacity while its outcome is unknown.
    if (g.rollover)
      crash(f.root, (db) => {
        const n = db
          .prepare("UPDATE worker_attempts SET at=? WHERE state='unknown'")
          .run(Date.now() - 40 * 86400000)
        assert.equal(n.changes, g.slots)
      })
    for (let i = 0; i < g.recheck; i++) {
      if (i === 0 && g.reduce) {
        f.c.budget.day = 1
        await f.configure()
      }
      await f.tick()
      const balance = (await f.ai('expenses', { role: b.role })).limits[0]
      assert.equal(balance.held, limit, 'BUDGET')
      assert.equal(balance.spent, 0)
      assert.equal(f.calls.length, g.slots, 'UNCERTAIN')
    }
    let resolved = 0
    for (const id of ids) {
      const row = await f.ai('results', { id })
      if (row.state === 'unknown') {
        assert.equal(row.attempts.length, 1)
        const fix = { attempt: row.attempts[0].id, evidence: 'Settlement record', chargedMicros: 1 }
        assert.equal((await f.ai('resolve', fix)).ok, true)
        assert.equal((await f.ai('resolve', fix)).ok, false)
        resolved++
        const balance = (await f.ai('expenses', { role: b.role })).limits[0]
        assert.equal(balance.held, limit - resolved * quote)
        assert.equal(balance.spent, g.rollover ? 0 : resolved)
      } else assert.equal(row.error, 'BUDGET_EXHAUSTED')
    }
    assert.equal(resolved, g.slots)
  },
)
property(
  'calendar',
  40,
  fc.record({
    y: fc.integer({ min: 2024, max: 2031 }),
    m: fc.integer({ min: 0, max: 11 }),
    d: fc.integer({ min: 27, max: 31 }),
    hour: fc.integer({ min: 0, max: 23 }),
    minute: fc.integer({ min: -1, max: 1 }),
  }),
  async (_t, g) => {
    const policy = { resetDay: g.d, resetHour: g.hour, day: 1, month: 1 }
    // Construct actual boundaries first, then move one minute either way.
    const instant = (m: number) =>
      Date.UTC(g.y, m, Math.min(g.d, new Date(Date.UTC(g.y, m + 1, 0)).getUTCDate()), g.hour)
    const at = instant(g.m) + 60000 * g.minute
    assert.equal(windowStart(at, policy, true), instant(g.m - Number(g.minute < 0)), 'CALENDAR')
    assert.equal(windowStart(at, policy, false), instant(g.m) - 86400000 * Number(g.minute < 0), 'CALENDAR')
  },
)
function crash(root: string, patch: (db: DatabaseSync) => void) {
  const db = new DatabaseSync(join(root, '.nomera-shift', 'usage', 'ledger.sqlite'))
  try {
    patch(db)
  } finally {
    db.close()
  }
}
property(
  'delivery',
  5,
  fc.tuple(fc.integer({ min: 1, max: 3 }), fc.boolean()),
  async (t, [ticks, cancel]) => {
    const f = await setup(t)
    const b = f.c.bindings[2]
    Object.assign(b, { execution: 'claim', models: ['responses'], tools: ['publish'], steps: 2 })
    await f.add('job', 'Advisory publication', b.role)
    await f.configure()
    f.mock((url) => reply(url))
    const key = randomUUID()
    const id = await f.run(b.role, 'job', key)
    if (cancel) {
      const other = await f.run(b.role, 'job')
      assert.equal((await f.ai('cancel', { id: other })).ok, true)
      assert.equal((await f.ai('results', { id: other })).state, 'cancelled')
    }
    await f.tick()
    const saved = await f.ai('results', { id })
    assert.equal(saved.state, 'done')
    const before = await f.cli(['brief', '--task', 'job'])
    crash(f.root, (db) =>
      db
        .prepare("UPDATE worker_runs SET state='applying',until=0,context=? WHERE id=?")
        .run(JSON.stringify({ effects: true, inputs: saved.inputs }), id),
    )
    b.steps = 1
    await f.configure()
    for (let n = 0; n < ticks; n++) {
      await f.tick()
      assert.equal((await f.ai('results', { id })).state, 'done', 'DELIVERY')
      assert.equal(await f.run(b.role, 'job', key), id, 'DELIVERY')
      assert.equal(f.calls.length, 1, 'DELIVERY')
      assert.equal((await f.cli(['brief', '--task', 'job'])).revision, before.revision, 'DELIVERY')
    }
  },
)
property(
  'recovery',
  5,
  fc.tuple(fc.constantFrom('failed', 'cancelled', 'unknown'), fc.boolean()),
  async (t, [state, replace]) => {
    const f = await setup(t)
    const b = f.c.bindings[2]
    Object.assign(b, { execution: 'claim', retries: 1, delayMs: 1000, models: ['responses'] })
    await f.add('task', 'Interrupted release', b.role)
    await f.configure()
    f.mock(() => new Response('', { status: 429, headers: { 'retry-after': '0' } }))
    const id = await f.run(b.role, 'task')
    assert.equal((await f.tick()).results[0].state, 'queued')
    await f.ai('disable', { role: b.role })
    const next = actor()
    if (replace) {
      const held = await f.cli(['brief', '--task', 'task'])
      assert.equal(held.holder.sessionUuid, id)
      const result = await f.cli(
        [
          'task',
          'transfer',
          'task',
          '--to-agent-id',
          next.sessionUuid,
          '--to-agent',
          next.name,
          '--reason',
          'Another session',
          '--request-id',
          randomUUID(),
        ],
        held.holder,
      )
      assert.equal(result.ok, true, JSON.stringify(result))
    }
    crash(f.root, (db) => {
      db.prepare('UPDATE worker_runs SET state=?,writer=NULL,cancelled=? WHERE id=?').run(
        state,
        Number(state === 'cancelled'),
        id,
      )
      if (state === 'unknown')
        db.prepare("UPDATE worker_attempts SET state='unknown',spent=NULL WHERE run=?").run(id)
    })
    const before = await f.ai('expenses', { role: b.role })
    await f.tick()
    const a = await f.cli(['brief', '--task', 'task'])
    assert.equal(a.holder?.sessionUuid, replace ? next.sessionUuid : undefined, 'RECOVERY')
    assert.equal((await f.tick()).recovered, 0, 'RECOVERY')
    const after = await f.ai('expenses', { role: b.role })
    assert.equal(after.limits[0].held, before.limits[0].held)
    assert.equal(f.calls.length, 1)
  },
)
property('writers', 3, fc.tuple(fc.boolean(), fc.integer({ min: 1, max: 32 })), async (t, [retry, size]) => {
  const f = await example(t)
  const to = Array.from({ length: size }, (_, i) => 'recipient-' + i)
  for (const key of to) f.create(key)
  const cmd = () => ['handoff', 'publish', '--input', JSON.stringify(f.input('build', { ...reportData, to }))]
  const a = cmd()
  const pair = await race(f, [a, retry ? a : cmd()])
  const wins = pair.filter((x) => x.ok && !x.replayed)
  assert.equal(wins.length, 1, JSON.stringify(pair))
  if (retry) assert.equal(pair.filter((x) => x.replayed && x.seq === wins[0].seq).length, 1)
  else assert.equal(pair.find((x) => !x.ok)?.error?.code, 'REVISION_CONFLICT', JSON.stringify(pair))
  const items = f.store.handoffs()
  assert.equal(items.length, 1)
  assert.deepEqual(items[0].edition.to, to)
  assert.equal((await f.cli(['brief', '--task', to.at(-1)!])).addressed.seq, wins[0].seq)
})
if (selected && !names.includes(selected)) throw Error('Unknown FC_GROUP')
