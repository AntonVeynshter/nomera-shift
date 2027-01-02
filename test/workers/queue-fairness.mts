import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test, type TestContext } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { loadProject } from '../../src/profile-composition.mjs'
import { giveBack, use } from '../../src/workers/look-turns.mjs'
import { advance, describe, iso, leave, openTo } from '../../src/workers/queue-state.mjs'
import { example } from './address-fixture.mts'
import { actor, fixture } from './fixture.mts'

const resource = 'stand', offerMs = 5000
const take = () => ({ resource, request: randomUUID(), reason: 'Draw' })
const release = (ticket: string) => ({ resource, request: randomUUID(), ticket })
async function setup(t: TestContext) {
  const f = await fixture(t)
  f.config.resourceQueue = { names: [resource], offerMs, leaseMs: 120000 }
  f.update()
  return f
}

test('a late caller cannot take or retry ahead of present waiters on either interface', async t => {
  const f = await setup(t), p = loadProject(f.root, { purpose: 'task', capability: 'task' })
  const absent = actor(), quiet = actor(), waiting = actor(), late = actor()
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const ask = (who: typeof absent) => f.call('resource', 'take', take(), who)
  const turn = (who: typeof absent) => use(p, who, resource, 'Draw', createExecutionContext())
  const holder = await ask(f.owner), saved = await ask(absent)
  await ask(quiet)
  assert.equal(turn(waiting).ok, false)
  await f.call('resource', 'release', release(holder.ticket))
  now += offerMs
  const newcomer = await ask(late)
  assert.equal(newcomer.state, 'queued')
  assert.equal((await ask(late)).ticket, newcomer.ticket)
  assert.equal(turn(late).ok, false)
  const back = await ask(absent)
  assert.deepEqual([back.state, back.position, back.ticket, back.missed], ['queued', 1, saved.ticket, true])
  const ready = (await f.call('resource', 'list', { resource }, waiting)).resources[0]
  assert.deepEqual([ready.state, ready.confirmBy], ['confirm', iso(now + offerMs)])
  assert.equal(turn(waiting).ok, true)
  assert.equal(giveBack(p, waiting, createExecutionContext(), resource), 1)
  assert.equal((await ask(late)).state, 'queued')
  const returned = await ask(absent)
  assert.deepEqual([returned.state, returned.ticket], ['owned', saved.ticket])
})

test('native task custody cannot bypass the waiters after a missed offer', async t => {
  const f = await example(t, setup(t))
  t.mock.method(Date, 'now', () => f.advance(0))
  const absent = actor(), ready = actor(), late = actor()
  f.create('site', { resource })
  const turn = (who: typeof ready) => use(f.p, who, resource, 'Draw', createExecutionContext())
  assert.equal(turn(f.owner).ok, true)
  assert.equal(turn(absent).ok, false)
  assert.equal(turn(ready).ok, false)
  giveBack(f.p, f.owner, createExecutionContext(), resource)
  f.advance(offerMs)
  assert.throws(() => f.claim('site', late), { code: 'RESOURCE_BUSY' })
  assert.equal(f.store.getTask('site').assignment, null)
  assert.equal(turn(late).ok, false)
  f.claim('site', ready)
  assert.equal(f.store.getTask('site').assignment.holder.sessionUuid, ready.sessionUuid)
})

test('the extra window uses the missed deadline, excludes cancellations and cannot keep an idle resource blocked', () => {
  const start = Date.UTC(2030, 0, 1)
  const entry = () => ({ ticket: randomUUID(), actor: actor(), since: iso(start), reason: 'Draw' })
  const first = entry(), second = entry(), third = entry(), late = entry()
  const fresh = () => ({ name: resource, nativeRevision: null, seen: start, offerMs, owner: null,
    line: [first, second, third].map(item => ({ ...item })), offer: start + offerMs, to: first.ticket })
  const q = fresh()
  const at = start + 2 * offerMs - 1
  advance(q, at)
  assert.equal(openTo(q, late.actor), false)
  q.line.push(late)
  assert.equal(openTo(q, late.actor), false)
  assert.equal(describe(q, third.actor, at).confirmBy, iso(at + 1))
  advance(q, at + 1)
  assert.equal(openTo(q, late.actor), true)
  const idle = fresh()
  advance(idle, at + 100000)
  assert.equal(openTo(idle, late.actor), true)
  const changed = fresh()
  advance(changed, start + offerMs)
  changed.line.push(late)
  leave(changed, changed.line[1]!, at)
  assert.equal(openTo(changed, third.actor), true)
  assert.equal(openTo(changed, late.actor), false)
  assert.equal(describe(changed, third.actor, at).confirmBy, iso(at + offerMs))
  const alone = fresh()
  alone.line.length = 1
  advance(alone, start + offerMs)
  assert.equal(openTo(alone, late.actor), true)
})
