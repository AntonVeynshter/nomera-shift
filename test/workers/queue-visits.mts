// Longer turns, missed turns and agents that only come by once in a while.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { loadProject } from '../../src/profile-composition.mjs'
import { hook, worker } from '../../src/workers/client.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { turn } from '../../src/workers/look-agent.mjs'
import { board } from '../../src/workers/look-board.mjs'
import { giveBack, use } from '../../src/workers/look-turns.mjs'
import { resourceAction } from '../../src/workers/resource.mjs'
import { actor, fixture } from './fixture.mts'

const minute = 60000, hour = 60 * minute
const named = (name: string) => ({ ...actor(), name })
type Who = ReturnType<typeof named>
async function stand(t: TestContext, queue: object) {
  const f = await fixture(t)
  f.config.resourceQueue = queue
  f.config.look = { shared: [{ name: 'stand', tools: [], commands: ['^studio'] }] }
  f.update()
  let now = Date.parse('2030-05-01T08:00:00Z')
  t.mock.method(Date, 'now', () => now)
  const p = loadProject(f.root, { purpose: 'task', capability: 'task' }), tickets = new Map<string, string>()
  const op = async (who: Who, action: string, extra: object = {}): Promise<any> => {
    const input = action === 'list' ? { resource: 'stand' } : { resource: 'stand', request: randomUUID(), ...(action === 'take' ? { reason: 'Render' } : { ticket: tickets.get(who.name) }), ...extra }
    const r: any = await resourceAction(p, who, action, input, createExecutionContext(), () => true)
    if (r.ticket) tickets.set(who.name, r.ticket)
    return action === 'list' ? r.resources[0] : r
  }
  return { ...f, p, op, tickets, at: () => now, go: (ms: number) => { now += ms }, set: (ms: number) => { now = ms } }
}
const iso = (ms: number) => new Date(ms).toISOString()

for (const mode of ['CLI', 'MCP']) {
  test(mode + ' one call makes a turn longer, everybody in line sees it, and there is an end', async t => {
    const f = await fixture(t), a = f.owner, b = actor()
    f.config.resourceQueue = { leaseMs: hour, offerMs: minute, maxMs: 2.5 * hour }
    f.update()
    const peers = new Map(await Promise.all([a, b].map(async who => [who, await f.mcp(who)] as const)))
    const op = (who: typeof a, action: string, data: object) => mode === 'CLI' ? f.call('resource', action, data, who)
      : peers.get(who)!('shift_resource', { action, input: JSON.stringify(data) })
    let now = Date.now()
    const start = now
    t.mock.method(Date, 'now', () => now)
    const held = await op(a, 'take', { resource: 'stand', request: 'one', reason: 'Bake light' })
    assert.deepEqual([held.until, held.latest], [iso(start + hour), iso(start + 2.5 * hour)])
    await op(b, 'take', { resource: 'stand', request: 'two', reason: 'Render' })
    now += 50 * minute
    const more = { resource: 'stand', ticket: held.ticket, request: 'more', reason: 'Bake light, second half' }
    assert.equal((await op(b, 'renew', more)).error.code, 'STALE_TICKET')
    const longer = await op(a, 'renew', more)
    assert.deepEqual([longer.state, longer.until, longer.renewed, longer.waiting], ['owned', iso(now + hour), 1, 1], JSON.stringify(longer))
    now += minute
    assert.deepEqual(await op(a, 'renew', more), { ...longer, replayed: true })
    const seen = (await op(b, 'list', { resource: 'stand' })).resources[0]
    assert.deepEqual([seen.state, seen.renewed, seen.reason, seen.until, seen.latest], ['queued', 1, more.reason, longer.until, held.latest])
    now = start + 100 * minute
    assert.equal((await op(a, 'renew', { ...more, request: 'last' })).until, held.latest)
    const end = await op(a, 'renew', { ...more, request: 'beyond' })
    assert.equal(end.error.code, 'TURN_LIMIT')
    assert.match(end.error.say, /cannot last longer/)
    now = start + 2.5 * hour
    const late = await op(a, 'renew', { ...more, request: 'late' })
    assert.equal(late.error.code, 'TURN_OVER')
    assert.equal((await op(b, 'take', { resource: 'stand', request: 'three', reason: 'Render' })).state, 'check')
  })
}

test('without a setting one turn lasts at most three leases, and short notes can renew too', async t => {
  const f = await fixture(t)
  let now = Date.now()
  const start = now
  t.mock.method(Date, 'now', () => now)
  const note = (line: string) => f.cli(['session', 'note', '--input', line])
  const first = await note('take r1 stand Bake light')
  assert.equal(first.latest, iso(start + 3 * hour))
  now += 30 * minute
  const once = await note('stay s1 r1')
  assert.equal(once.until, iso(now + hour), JSON.stringify(once))
  now += minute
  assert.deepEqual(await note('stay s1 r1'), { ...once, replayed: true })
  assert.equal((await note('stay s2 nothing')).error.code, 'NO_RESERVATION')
  assert.equal((await note('free r1')).released, true)
  assert.equal((await note('stay s3 r1')).error.code, 'STALE_TICKET')
})

test('a missed turn keeps the place, the resource goes to the next one who is here, two in a row go to the end', async t => {
  const f = await stand(t, { leaseMs: hour, offerMs: 5 * minute }), [a, b, c, d] = ['A', 'B', 'C', 'D'].map(named) as [Who, Who, Who, Who]
  await f.op(a, 'take')
  const place = await f.op(b, 'take')
  for (const who of [c, d]) await f.op(who, 'take')
  await f.op(a, 'release')
  f.go(minute)
  assert.equal((await f.op(d, 'take')).state, 'queued')
  f.go(4 * minute)
  // B let the turn pass and C is not here either. D is, so nothing stands still for another window.
  assert.equal((await f.op(d, 'list')).state, 'confirm')
  assert.equal((await f.op(d, 'take')).state, 'owned')
  const list = await f.op(a, 'list')
  assert.deepEqual([list.waiting, list.away, list.nextHolder.name, list.queue.map((e: any) => e.actor.name)], [1, 1, 'C', ['B', 'C']])
  f.go(30 * minute)
  const back = await f.op(b, 'take')
  assert.deepEqual([back.state, back.position, back.ticket, back.missed], ['queued', 1, place.ticket, true])
  await f.op(d, 'release')
  assert.equal((await f.op(c, 'take')).state, 'queued')
  f.go(5 * minute)
  // The second time in a row. Now B stands behind C.
  assert.deepEqual((await f.op(a, 'list')).queue.map((e: any) => e.actor.name), ['C', 'B'])
  assert.equal((await f.op(c, 'take')).state, 'owned')
  await f.op(c, 'release')
  assert.equal((await f.op(b, 'take')).state, 'owned')
  await f.op(b, 'release')
  // A turn that was used starts the count again.
  await f.op(a, 'take'); await f.op(b, 'take'); await f.op(c, 'take')
  await f.op(a, 'release')
  f.go(5 * minute)
  assert.deepEqual((await f.op(a, 'list')).queue.map((e: any) => e.actor.name), ['B', 'C'])
  // Somebody who never returns is forgotten after two days.
  f.go(49 * hour)
  assert.equal((await f.op(a, 'list')).away, undefined)
})

test('a place can be kept for the time of the next visit, others use the resource until then', async t => {
  const f = await stand(t, { leaseMs: 2 * hour, offerMs: 10 * minute }), [a, b, c] = ['A', 'B', 'C'].map(named) as [Who, Who, Who]
  const start = f.at()
  await f.op(a, 'take')
  assert.equal((await f.op(b, 'take', { back: iso(start - 1) }).catch(e => e)).code, 'BACK_WITHIN_A_DAY')
  const due = start + 3 * hour
  const kept = await f.op(b, 'take', { back: iso(due) })
  assert.deepEqual(kept.keptFor, { name: 'B', at: iso(due) })
  await f.op(a, 'release')
  // No window is wasted on somebody who said when they return.
  f.go(minute)
  const between = await f.op(c, 'take')
  assert.deepEqual([between.state, between.until], ['owned', iso(f.at() + 2 * hour)])
  f.go(90 * minute)
  assert.equal((await f.op(c, 'renew')).until, iso(due))
  await f.op(c, 'release')
  f.set(due - 5 * minute)
  const soon = await f.op(c, 'take')
  assert.deepEqual([soon.state, soon.nextHolder.name, soon.confirmBy], ['queued', 'B', iso(due + 10 * minute)])
  f.set(due + 2 * minute)
  assert.equal((await f.op(b, 'take')).state, 'owned')
  // Not coming at the promised time counts as a missed turn.
  await f.op(b, 'release')
  await f.op(c, 'take')
  await f.op(b, 'take', { back: iso(f.at() + hour) })
  await f.op(c, 'release')
  f.go(hour + 10 * minute)
  const list = await f.op(a, 'list')
  assert.deepEqual([list.status, list.away], ['free', 1])
  assert.equal((await f.op(a, 'take')).state, 'owned')
})

test('a thing given back late is still offered with a full window to the one who announced a return', async t => {
  for (const by of ['hook', 'command']) {
    const f = await stand(t, { leaseMs: 2 * hour, offerMs: 10 * minute }), [a, b, c] = ['A', 'B', 'C'].map(named) as [Who, Who, Who]
    use(f.p, a, 'stand', 'x', createExecutionContext())
    await f.op(b, 'take', { back: iso(f.at() + hour) })
    f.go(100 * minute)
    if (by === 'hook') giveBack(f.p, a, createExecutionContext())
    else await f.op(a, 'release', { ticket: (await f.op(a, 'list')).ticket })
    f.go(9 * minute)
    const view = await f.op(b, 'list')
    assert.deepEqual([view.state, view.missed, view.confirmBy], ['confirm', undefined, iso(f.at() + minute)], by)
    assert.equal((await f.op(c, 'take')).state, 'queued')
    assert.equal((await f.op(b, 'take')).state, 'owned')
    t.mock.restoreAll()
  }
})

test('an announced return limits only turns of those who came later', async t => {
  const f = await stand(t, { leaseMs: 2 * hour, offerMs: 10 * minute }), [a, b, c, d] = ['A', 'B', 'C', 'D'].map(named) as [Who, Who, Who, Who]
  const start = f.at()
  await f.op(a, 'take')
  await f.op(b, 'take')
  await f.op(c, 'take', { back: iso(start + hour) })
  await f.op(a, 'release')
  f.go(minute)
  // B stood in line before C, so a long job of B is not cut short.
  assert.equal((await f.op(b, 'take')).latest, iso(f.at() + 6 * hour))
  await f.op(b, 'release')
  assert.equal((await f.op(d, 'take')).latest, iso(start + hour))
})

// One day with a machine three kinds of agents share. Every visitor works for a while and leaves.
type Visitor = { who: Who; every: number; from: number; uses: number; stays: number; books?: boolean; turns: number; until?: number; here?: number; last?: number; gap: number }
async function day(t: TestContext, queue: { leaseMs: number; offerMs: number }, plan: Omit<Visitor, 'who' | 'turns' | 'gap'>[], hours = 48) {
  const f = await stand(t, queue), start = f.at()
  const all: Visitor[] = plan.map((v, i) => ({ ...v, who: named('Agent ' + i), turns: 0, gap: 0 }))
  let free = 0, owned: Visitor | undefined
  for (let m = 0; m < hours * 60; m++) {
    f.set(start + m * minute)
    for (const v of all) {
      if ((m - v.from) % v.every === 0 && m >= v.from && !v.until) v.here = m + v.stays
      if (v.until === m) { await f.op(v.who, 'release'); v.until = undefined; owned = undefined }
      if (v.here === undefined || v.until || m > v.here) continue
      const leaving = m === v.here
      const r = await f.op(v.who, 'take', leaving && v.books ? { back: iso(start + (v.here - v.stays + v.every) * minute) } : {})
      if (r.state === 'owned') {
        assert.equal(owned, undefined, 'two owners')
        owned = v
        v.turns++
        v.gap = Math.max(v.gap, m - (v.last ?? 0))
        v.last = m
        v.here = undefined
        v.until = m + Math.min(v.uses, Math.floor((Date.parse(r.until) - f.at()) / minute))
      } else if (leaving) v.here = undefined
    }
    if (!owned) free++
  }
  t.diagnostic(JSON.stringify({ ...queue, turns: all.map(v => v.turns), longestWaitMin: all.map(v => v.gap), freeShare: +(free / hours / 60).toFixed(2) }))
  return all
}
test('hourly and three hourly visitors get their turns next to agents that are always here', async t => {
  const always = { every: 20, from: 0, uses: 25, stays: 20 }
  const all = await day(t, { leaseMs: hour, offerMs: minute }, [always, { ...always, from: 3 },
    { every: 60, from: 7, uses: 15, stays: 2, books: true }, { every: 180, from: 11, uses: 15, stays: 2, books: true }])
  assert.ok(all[2]!.turns >= 20 && all[2]!.gap <= 180, 'hourly ' + all[2]!.turns + ' ' + all[2]!.gap)
  assert.ok(all[3]!.turns >= 8 && all[3]!.gap <= 540, 'three hourly ' + all[3]!.turns + ' ' + all[3]!.gap)
  assert.ok(all[0]!.turns >= 15 && all[1]!.turns >= 15)
})
test('two hourly visitors that always miss each other by ten minutes both get turns', async t => {
  const visit = { every: 60, uses: 20, stays: 2 }
  const [one, two] = await day(t, { leaseMs: 150 * minute, offerMs: 30 * minute }, [{ ...visit, from: 0, books: true }, { ...visit, from: 10, books: true }])
  assert.ok(one!.turns >= 15 && two!.turns >= 15, one!.turns + ' ' + two!.turns)
})

test('client hooks keep a place over the end of an answer and say when the turn has come', async t => {
  const f = await stand(t, { leaseMs: hour, offerMs: 10 * minute }), ids = [randomUUID(), randomUUID(), randomUUID()] as const
  const on = (i: number, event: string, more = {}) => hook('claude', f.p, { session_id: ids[i], hook_event_name: event, ...more }) as any
  const start = (i: number) => on(i, 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'studio --render' } })?.hookSpecificOutput
  const said = (r: any) => String(r?.hookSpecificOutput?.additionalContext ?? '')
  assert.equal(start(0), undefined)
  assert.match(start(1).permissionDecisionReason, /next in line\. Do other work.+Your place is kept.+back in minutes/)
  assert.match(start(2).permissionDecisionReason, /number 2 in line/)
  assert.equal(on(1, 'Stop'), undefined)
  assert.equal(on(0, 'Stop'), undefined)
  assert.match(said(on(1, 'UserPromptSubmit')), /stand is free and it is your turn/)
  assert.equal(on(2, 'UserPromptSubmit'), undefined)
  f.go(11 * minute)
  // Its own time is over. The place stays, but not every message repeats that.
  assert.equal(on(1, 'UserPromptSubmit'), undefined)
  assert.match(said(on(2, 'SessionStart')), /it is your turn/)
  assert.equal(start(2), undefined)
  assert.equal(on(2, 'Stop'), undefined)
})

test('a scripted run keeps its place if it comes back, and leaves none behind if it does not', async t => {
  const f = await stand(t, { leaseMs: 2 * hour, offerMs: 30 * minute }), holder = named('Holder'), here = named('Here'), ctx = createExecutionContext
  const on = (id: string, event: string, more = {}) => hook('claude', f.p, { session_id: id, hook_event_name: event, ...more }) as any
  const visit = (id: string, back?: number) => {
    on(id, 'SessionStart')
    const no = on(id, 'PreToolUse', { tool_name: 'Bash', tool_input: { command: 'studio --render' } })
    if (back) turn(f.p, worker('claude', id), { name: 'stand', back }, ctx())
    on(id, 'Stop')
    on(id, 'SessionEnd', { reason: 'other' })
    return no?.hookSpecificOutput.permissionDecision
  }
  const place = async (id: ReturnType<typeof randomUUID>) => (await f.op({ sessionUuid: id, name: '' }, 'list')).position
  use(f.p, holder, 'stand', 'x', ctx())
  // Five runs that never return cost nobody a window.
  for (let i = 0; i < 5; i++) { assert.equal(visit(randomUUID()), 'deny'); f.go(minute) }
  assert.deepEqual([(await f.op(holder, 'list')).waiting, (await f.op(holder, 'list')).away], [0, undefined])
  // The same session again: the first end says nothing, from the second on it is known to come back.
  const hourly = randomUUID(), said = randomUUID()
  visit(hourly)
  assert.equal(await place(hourly), undefined)
  f.go(10 * minute)
  visit(hourly)
  assert.equal(await place(hourly), 1)
  visit(said, 10)
  assert.equal(await place(said), 2)
  // A window that is closed by the person ends every place.
  on(hourly, 'SessionEnd', { reason: 'prompt_input_exit' })
  assert.deepEqual([await place(hourly), await place(said)], [undefined, 1])
  giveBack(f.p, holder, ctx())
  assert.equal(use(f.p, here, 'stand', 'y', ctx()).ok, false, 'kept for the one who said when it returns')
  assert.equal(visit(said), undefined)
  assert.equal(use(f.p, here, 'stand', 'y', ctx()).ok, true)
  // Asking for the first time says how a rare visitor keeps the turn.
  assert.match((await f.op(named('Rare'), 'take')).next, /take again with back/)
  assert.equal((await f.op(named('Rare 2'), 'take', { back: iso(f.at() + hour) })).next, undefined)
})

test('starting the same program again extends the turn only up to the limit, then the others come first', async t => {
  const f = await stand(t, { leaseMs: hour, offerMs: 10 * minute }), a = named('A'), b = named('B'), ctx = createExecutionContext, start = f.at()
  assert.equal(use(f.p, a, 'stand', 'x', ctx()).ok, true)
  for (let i = 0; i < 8; i++) { f.go(50 * minute); assert.equal(use(f.p, a, 'stand', 'x', ctx()).ok, true) }
  // Alone nobody is hurt by one turn after another. With somebody waiting the turn ends at its limit.
  const from = f.at()
  use(f.p, b, 'stand', 'y', ctx())
  let last: any
  while ((last = use(f.p, a, 'stand', 'x', ctx())).ok) f.go(20 * minute)
  assert.equal(last.over, true)
  assert.ok(f.at() - from <= 3 * hour + 20 * minute, String(f.at() - from))
  const told = use(f.p, b, 'stand', 'y', ctx()) as any
  assert.ok(told.gone && told.renewed >= 1)
  assert.equal((turn(f.p, a, { name: 'stand' }, ctx()) as any).state, 'over')
  assert.equal(giveBack(f.p, a, ctx(), 'stand'), 1)
  assert.equal(use(f.p, b, 'stand', 'y', ctx()).ok, true)
  const kept = turn(f.p, a, { name: 'stand', back: 30 }, ctx()) as any
  assert.equal(kept.state, 'kept')
  // A limit that was named once is not taken back by somebody who announces a return later.
  assert.equal(Date.parse((turn(f.p, b, { name: 'stand' }, ctx()) as any).latest), f.at() + 3 * hour)
  assert.ok(start)
  // The page tells the person about an extension.
  f.go(40 * minute)
  use(f.p, b, 'stand', 'y', ctx())
  const says = coordinate(f.p, false, ctx(), (db: DatabaseSync, now: number) => board(f.p, db, now, '')).shared[0]!.says
  assert.match(says, /^B is using it, extended, until .+ at the latest$/)
})

test('a queue written by the version before is read as it was, and keeps working', async t => {
  const f = await stand(t, { leaseMs: hour, offerMs: 10 * minute }), [a, b, c] = ['A', 'B', 'C'].map(named) as [Who, Who, Who]
  const entry = (who: Who) => ({ ticket: randomUUID(), actor: who, reason: 'x', since: iso(f.at()) }), first = entry(b)
  const old = { name: 'stand', nativeRevision: null, seen: f.at(), offerMs: 10 * minute, owner: null, line: [first, entry(c)], offer: f.at() + 10 * minute }
  const db = new DatabaseSync(f.p.dbPath)
  db.prepare('INSERT INTO meta VALUES (?,?)').run('shift.resource.stand', JSON.stringify(old))
  db.close()
  assert.equal((await f.op(c, 'take')).state, 'queued')
  const got = await f.op(b, 'take')
  assert.deepEqual([got.state, got.ticket], ['owned', first.ticket])
  assert.equal((await f.op(a, 'take')).position, 2)
  assert.equal(worker('claude', b.sessionUuid).sessionUuid, b.sessionUuid)
})
