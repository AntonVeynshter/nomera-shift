import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { writeFileSync, existsSync } from 'node:fs'
import { race } from './race.mts'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { TASK_OPERATION_REGISTRY } from '../../src/task-operations.mjs'
import { createSqliteClient } from '../../src/sqlite-client.mjs'
import { actor } from './fixture.mts'
import { example, reportData } from './address-fixture.mts'

const prefix = TASK_OPERATION_REGISTRY.takeover.mcp.name.replace(/tasks_takeover$/, '')
const publish = (id: string, scope: object = { kind: 'project' }, effect = 'stop') => ({
  id, scope, effect, text: 'Instruction ' + id, request: randomUUID(),
})
const revoke = (id: string, previous = 1) => ({ id, previous, request: randomUUID(), reason: 'Done' })
type Sample = Awaited<ReturnType<typeof example>>
async function issue(f: Sample, data: object) {
  const result = await f.call('directive', 'publish', data)
  assert.equal(result.ok, true, JSON.stringify(result))
  return result
}

test('One stop, one revocation, thirty live assignees and zero task or progress edits', async t => {
  const f = await example(t)
  const people = Array.from({ length: 30 }, () => actor())
  const cards = people.map((a, i) => {
    const id = 'work-' + i
    f.create(id)
    f.claim(id, a)
    f.store.renewTask(id, { progress: 'Done ' + i, evidence: 'proof-' + i, nextAction: 'Continue ' + i },
      f.fence(id, a))
    return f.store.getTask(id)
  })
  const before = f.store.events({ limit: 100 })
  const point = (await f.cli(['changes', '--me'], people[0])).point
  await issue(f, publish('pause'))
  const checkAll = async (paused: boolean) => {
    for (const [i, a] of people.entries()) {
      const brief = await f.cli(['brief', '--me'], a)
      assert.equal(brief.directives?.stopped, paused, JSON.stringify(brief))
      assert.equal(brief.directives.status, paused ? 'active' : 'revoked')
      const next = await f.cli(['task', 'next'], a)
      assert.equal(next.directives?.stopped, paused, JSON.stringify(next))
      assert.equal(next.task?.id, paused ? undefined : cards[i].id)
      assert.deepEqual(f.store.getTask(cards[i].id), cards[i])
    }
    assert.deepEqual(f.store.events({ limit: 100 }), before)
  }
  await checkAll(true)
  const delta = await f.cli(['changes', '--me', '--after', point], people[0])
  assert.equal(delta.directives?.stopped, true, JSON.stringify(delta))
  const a = people[0]
  const read = await f.mcp(a)
  for (const [tool, args] of [
    ['brief', { me: true }], ['tasks_show', { taskId: cards[0].id }], ['tasks_next', {}],
    ['changes', { me: true }], ['blockers', { task: cards[0].id }],
  ] as const) {
    const result = await read(prefix + tool, args)
    assert.equal(result.directives?.stopped, true, JSON.stringify(result))
  }
  const owner = await f.mcp()
  const retired = await owner(prefix + 'directive', { action: 'revoke', input: JSON.stringify(revoke('pause')) })
  assert.equal(retired.version, 2, JSON.stringify(retired))
  await checkAll(false)
  const changes = await f.cli(['changes', '--me', '--after', delta.point], a)
  assert.equal(changes.directives?.status, 'revoked', JSON.stringify(changes))
  assert.equal(f.store.directives(true).length, 2)
  assert.equal((await read(prefix + 'tasks_next', {})).task?.id, cards[0].id)
})

test('Independent scopes, alternative work, exact targeting and direct claim control', async t => {
  const f = await example(t)
  f.create('one', { role: 'developer', resource: 'studio', priority: 1 })
  f.create('two', { role: 'reviewer', priority: 2 })
  const a = actor(), b = actor(), c = actor()
  const next = (who = a) => f.cli(['task', 'next'], who)
  assert.equal((await next()).task.id, 'one')
  await issue(f, publish('room', { kind: 'resource', id: 'studio' }))
  await issue(f, publish('all'))
  assert.equal((await next()).task, null)
  assert.equal((await f.call('directive', 'revoke', revoke('all'))).ok, true)
  assert.equal((await next()).task.id, 'two')
  const blocked = await f.cli(['task', 'claim', 'one', '--revision', '1', '--request-id', randomUUID()], a)
  assert.equal(blocked.error?.code, 'DIRECTIVE_STOP', JSON.stringify(blocked))
  assert.equal(f.store.getTask('one').assignment, null)
  await issue(f, publish('group', { kind: 'group', agents: [a.sessionUuid, b.sessionUuid] }))
  assert.equal((await next()).task, null)
  assert.equal((await next(b)).task, null)
  assert.equal((await next(c)).task.id, 'two')
  await issue(f, publish('person', { kind: 'agent', id: c.sessionUuid }))
  assert.equal((await next(c)).task, null)
  const d = actor()
  await issue(f, publish('role', { kind: 'role', id: 'reviewer' }))
  assert.equal((await next(d)).task, null)
  assert.equal((await f.call('directive', 'revoke', revoke('role'))).ok, true)
  await issue(f, publish('task', { kind: 'task', id: 'two' }))
  assert.equal((await next(d)).task, null)
  assert.equal((await f.cli(['task', 'show', 'two'], d)).task.directives?.id, 'task')
  assert.equal((await f.call('directive', 'revoke', revoke('task'))).ok, true)
  assert.equal((await next(d)).task.id, 'two')
})

test('Fenced version changes, replay, stale requests, expiry and authorization', async t => {
  const f = await example(t)
  f.create('job')
  const data = publish('x')
  assert.equal((await f.call('directive', 'publish', data, f.agent)).error.code, 'NOT_AUTHORIZED')
  const first = await issue(f, data)
  assert.equal(first.version, 1)
  assert.equal((await issue(f, data)).replayed, true)
  assert.equal((await f.call('directive', 'publish', { ...data, text: 'Different' })).error.code, 'REQUEST_ID_CONFLICT')
  const change = { id: 'x', request: randomUUID(), previous: 1, effect: 'notice', text: 'New plan' }
  assert.equal((await f.call('directive', 'replace', change)).version, 2)
  assert.equal((await f.call('directive', 'revoke', revoke('x'))).error.code, 'DIRECTIVE_CONFLICT')
  assert.equal((await f.call('directive', 'show', { id: 'x' })).item.text, change.text)
  assert.equal((await f.call('directive', 'revoke', revoke('x', 2))).version, 3)
  assert.equal((await f.call('directive', 'replace', change)).replayed, true)
  const history = await f.call('directive', 'history', { id: 'x' })
  assert.deepEqual(history.items.map((e: { status: string }) => e.status), ['superseded', 'superseded', 'revoked'])
  const expiresAt = new Date(Date.now() + 15000).toISOString()
  await issue(f, { ...publish('short'), expiresAt })
  assert.equal(f.store.nextTask({ actor: f.agent }), null)
  f.advance(30000)
  const selected = f.store.nextTask({ actor: f.agent })
  assert.equal(selected.id, 'job')
  assert.equal(selected.directives.status, 'expired')
  f.claim('job', f.agent)
  assert.equal(f.store.directives().find((e: { id: string }) => e.id === 'short').status, 'expired')
})

for (const transport of ['cli', 'mcp']) test(transport + ' takeover receives current orders and one linked handoff', async t => {
  const f = await example(t)
  f.advance(-7200000)
  f.create('delivery')
  f.claim('delivery', f.agent)
  f.store.renewTask('delivery', { progress: 'Inspected', evidence: 'proof.md' }, f.fence('delivery', f.agent))
  f.advance(7200000)
  const publication = await f.mutate('publish', 'build', { ...reportData, to: ['delivery'] })
  await issue(f, publish('policy', { kind: 'task', id: 'delivery' }, 'notice'))
  const who = actor(), card = f.store.getTask('delivery')
  const client = await f.mcp(who)
  const requestId = randomUUID()
  const take = () => transport === 'cli'
    ? f.cli(['task', 'takeover', card.id, '--reason', 'Expired', '--next', 'Review',
      '--assignment', card.assignment.id, '--generation', String(card.assignmentGeneration),
      '--revision', String(card.revision), '--request-id', requestId], who)
    : client(prefix + 'tasks_takeover', { taskId: card.id, requestId, expectedRevision: card.revision,
      assignmentId: card.assignment.id, assignmentGeneration: card.assignmentGeneration, reason: 'Expired', next: 'Review' })
  const result = await take()
  assert.equal(result.directives?.id, 'policy', JSON.stringify(result))
  const brief = await f.cli(['brief', '--task', card.id], who)
  assert.equal(brief.directives?.id, 'policy')
  assert.equal(brief.addressed?.seq, publication)
  assert.equal(brief.progress?.text, 'Inspected')
  assert.equal(brief.progress?.evidence, 'proof.md')
  const inbox = await f.call('handoff', 'inbox', { task: card.id }, who)
  assert.equal(inbox.directives?.id, 'policy')
  assert.equal(inbox.total, 1)
  await issue(f, publish('hold'))
  const replay = await take()
  assert.equal(replay.replayed, true)
  assert.equal(replay.directives.stopped, true)
})

test('The native portable snapshot retains the chain and rejects a missing version', async t => {
  const f = await example(t)
  await issue(f, publish('first'))
  await f.call('directive', 'revoke', revoke('first'))
  await issue(f, publish('other'))
  const options = { projectId: f.p.projectId, cleanupDetails: undefined, writeAdmission: undefined }
  const read = createSqliteClient({ ...options, dbPath: f.p.dbPath, readOnly: true })
  const data = read.call('export')
  read.close()
  const target = createSqliteClient({ ...options, dbPath: join(f.parent, 'copy.sqlite') })
  try {
    assert.throws(() => target.call('import', { data: { ...data, directives: data.directives.slice(1) } }))
    assert.equal(target.call('import', { data }).imported, true)
    assert.deepEqual(target.call('export').directives, data.directives)
    assert.deepEqual(target.call('directives'), f.store.directives())
  } finally { target.close() }
})

test('A concurrent stop between selection and writer admission wins over a fresh claim', async t => {
  const f = await example(t)
  f.create('job')
  const original = DatabaseSync.prototype.exec
  let injected = false
  try {
    DatabaseSync.prototype.exec = function (sql: string) {
      if (!injected && /^BEGIN IMMEDIATE/i.test(sql)) {
        injected = true
        f.store.recordDirective({ ...publish('pause'), action: 'publish' }, f.owner)
      }
      return original.call(this, sql)
    }
    const result = await f.cli(['task', 'claim', 'job', '--revision', '1', '--request-id', randomUUID()], f.agent)
    assert.equal(injected, true)
    assert.equal(result.error?.code, 'DIRECTIVE_STOP', JSON.stringify(result))
  } finally { DatabaseSync.prototype.exec = original }
  assert.equal(f.store.getTask('job').assignment, null)
})

test('Concurrent identical submissions have one version and competing replacements conflict', async t => {
  const f = await example(t)
  const args = ['directive', 'publish', '--input', JSON.stringify(publish('freeze'))]
  const results = await race(f, [args, args])
  assert.equal(results.filter(r => r.replayed).length, 1)
  assert.ok(results.every(r => r.ok && r.seq === 1), JSON.stringify(results))
  const changes = ['first', 'second'].map(text => ['directive', 'replace', '--input',
    JSON.stringify({ id: 'freeze', previous: 1, request: randomUUID(), effect: 'notice', text })])
  const writers = await race(f, changes)
  assert.equal(writers.filter(r => r.ok).length, 1)
  assert.equal(writers.find(r => !r.ok)?.error?.code, 'DIRECTIVE_CONFLICT')
  assert.equal(f.store.directives(true).length, 2)
})

test('Bound agents see their own stop on an unassigned task. Scope changes invalidate brief pages', async t => {
  const f = await example(t)
  for (let i = 0; i < 12; i++) f.create('lane-' + i)
  const frame = await f.cli(['brief'], f.agent)
  assert.ok(frame.nextOffset)
  const scope = { kind: 'agent', id: f.agent.sessionUuid }
  const data = { ...publish('personal', scope), text: 'a'.repeat(1999) }
  const mcp = await f.mcp(f.agent)
  assert.equal((await mcp(prefix + 'directive', { action: 'publish', input: JSON.stringify(data) })).ok, false)
  await issue(f, data)
  const stale = await f.cli(['brief', '--snapshot', frame.snapshot, '--offset', String(frame.nextOffset)], f.agent)
  assert.equal(stale.error?.code, 'BRIEF_STALE')
  assert.equal((await mcp(prefix + 'tasks_show', { taskId: 'lane-0' })).directives?.stopped, true)
  assert.equal((await f.cli(['task', 'show', 'lane-0'], f.agent)).task.directives?.stopped, true)
  assert.equal((await f.cli(['task', 'show', 'lane-0'])).task.directives, undefined)
  const fragment = await f.call('directive', 'list', { me: true }, f.agent)
  assert.ok(fragment.snapshot)
  assert.ok(fragment.nextOffset)
  assert.equal((await f.call('directive', 'revoke', revoke('personal'))).ok, true)
  const old = await f.cli(['directive', 'list', '--input', '{"me":true}', '--snapshot', fragment.snapshot,
    '--offset', String(fragment.nextOffset)], f.agent)
  assert.equal(old.error?.code, 'STALE_PAGE')
})

test('A paused holder can save evidence and cannot reserve a new operation', async t => {
  const f = await example(t)
  f.create('studio', { resource: 'device' })
  f.claim('studio', f.agent)
  const command = JSON.stringify({ schemaVersion: 1, executable: process.execPath, cwd: '.',
    args: ['-e', 'process.exit(0)'], artifacts: ['check.txt'], resultRef: 'check.txt' })
  writeFileSync(join(f.root, 'command.json'), command)
  f.config.runner = { adapter: 'local', commands: { 'command.json': createHash('sha256').update(command).digest('hex') } }
  f.update()
  await issue(f, publish('pause'))
  const check = await f.cli(['task', 'start', 'studio', '--command', 'command.json',
    '--attempt', randomUUID(), '--request-id', randomUUID()], f.agent)
  assert.equal(check.error?.code, 'DIRECTIVE_STOP', JSON.stringify(check))
  assert.equal(f.store.getTask('studio').run, null)
  assert.equal(existsSync(join(f.p.privateRoot, 'operations')), false)
  f.store.renewTask('studio', { progress: 'Saved', evidence: 'evidence.md' }, f.fence('studio', f.agent))
  assert.equal(f.store.getTask('studio').assignment.progress, 'Saved')
})

test('A configured coordinator can publish without enabling AI or relying on a worker administrator', async t => {
  const f = await example(t)
  delete process.env.SHIFT_WORKER_ADMIN
  f.config.policy = { ...f.config.policy, coordinatorSessionUuids: [f.agent.sessionUuid] }
  f.config.knowledge = { enabled: false }
  f.update()
  const data = publish('policy')
  assert.equal((await f.call('directive', 'publish', data, f.agent)).ok, true)
  assert.equal((await f.call('directive', 'revoke', revoke('policy'))).error?.code, 'NOT_AUTHORIZED')
  assert.equal((await f.cli(['brief', '--me'])).directives?.stopped, true)
})

test('A legacy plan quoting an obsolete stop stays intact without blocking a successor', async t => {
  const f = await example(t)
  const plan = 'Stop cancelled. Check studio lighting. Prior message: Do not start without explicit restart.'
  f.create('old', { nextAction: plan })
  const before = f.store.getTask('old')
  await issue(f, publish('old-stop'))
  const hold = await f.cli(['brief', '--task', 'old'], f.agent)
  assert.match(hold.directives.action, /^Pause work/)
  assert.equal((await f.call('directive', 'revoke', revoke('old-stop'))).version, 2)
  const client = await f.mcp(f.agent)
  const show = await f.cli(['task', 'show', 'old'], f.agent)
  assert.equal(show.task.next, plan)
  const next = await f.cli(['task', 'next'], f.agent)
  assert.equal(next.task.id, 'old')
  const brief = await f.cli(['brief', '--task', 'old'], f.agent)
  const records = [show.task, next, brief, await client(prefix + 'brief', { task: 'old' }),
    await client(prefix + 'tasks_show', { taskId: 'old' }), await client(prefix + 'tasks_next', {})]
  for (const result of records) {
    assert.equal(result.directives.status, 'revoked')
    assert.equal(result.directives.stopped, false)
    assert.equal(result.directives.effect, undefined)
    assert.match(result.directives.action, /Ignore stale stop text/)
  }
  assert.deepEqual(f.store.getTask('old'), before)
  f.claim('old', f.agent)
  assert.equal(f.store.getTask('old').assignment.holder.sessionUuid, f.agent.sessionUuid)
})

test('Personal, role and resource lists report the scope of independent stops before pagination', async t => {
  const f = await example(t)
  const client = await f.mcp()
  f.create('stage', { resource: 'studio', role: 'developer' })
  f.claim('stage')
  f.create('light', { resource: 'studio', role: 'developer' })
  f.create('audio', { resource: 'room', role: 'developer' })
  const check = async (input: object, stopped: boolean, count: number) => {
    const query = { ...input, limit: 1 }
    const cli = await f.call('directive', 'list', query)
    const rpc = await client(prefix + 'directive', { action: 'list', input: JSON.stringify(query) })
    for (const result of [cli, rpc]) {
      assert.equal(result.directives?.stopped, stopped, JSON.stringify(result))
      assert.equal(result.directives.count, count)
      if (!stopped && count) assert.match(result.directives.action, /^Some tasks/)
    }
  }
  await issue(f, publish('rig', { kind: 'resource', id: 'studio' }))
  await check({ me: true }, false, 1)
  await check({ role: 'developer' }, false, 1)
  await check({ resource: 'studio' }, true, 1)
  await check({ task: 'stage' }, true, 1)
  await check({}, false, 1)
  assert.equal((await client(prefix + 'tasks_next', {})).task.id, 'build')
  await issue(f, publish('build-only', { kind: 'task', id: 'build' }))
  await check({ me: true }, true, 2)
  await issue(f, publish('lighting', { kind: 'task', id: 'light' }))
  assert.equal((await f.call('directive', 'revoke', revoke('rig'))).ok, true)
  await check({ resource: 'studio' }, false, 1)
  await check({ me: true }, false, 1)
  await check({ task: 'stage' }, false, 0)
  await check({ task: 'light' }, true, 1)
})

test('Bounded MCP metadata keeps both warnings and their lookup routes across size thresholds', async t => {
  const f = await example(t)
  const who = actor()
  const client = await f.mcp(who)
  const ids = [180, 188, 190, 200].map(width => '市'.repeat(width))
  for (const id of ids) {
    f.create(id, { resource: 'r'.repeat(121) + id.length })
    f.claim(id, who)
    await f.mutate('publish', 'build', { ...reportData, to: [id] })
  }
  await issue(f, { ...publish('p'.repeat(96)), text: '\u{1f399}'.repeat(68) + 'x' })
  for (const id of ids) {
    const value = await client(prefix + 'tasks_show', { taskId: id })
    assert.equal(value.ok, true, JSON.stringify(value))
    assert.equal(value.id, id)
    assert.equal(value.directives.stopped, true)
    assert.equal(value.directives.see, 'directive list')
    assert.equal(value.addressed.count, 1)
    assert.equal(value.addressed.more ?? value.addressed.see,
      value.addressed.more ? 'handoff inbox' : 'brief')
  }
})

test('The anonymous native selection returns the whole card or null, advice remains opt-in', async t => {
  const f = await example(t)
  f.create('ready')
  const complete = { ...f.store.getTask('ready'),
    selectionReason: 'priority=2; created_at/id_tiebreak; dependencies=completed; resource=none; claim_required' }
  assert.deepEqual(f.store.nextTask({}), complete)
  assert.deepEqual(f.store.nextTask({}, true), { task: complete })
  assert.equal(f.store.nextTask({ role: 'absent' }), null)
  assert.deepEqual(f.store.nextTask({ role: 'absent' }, true), { task: null })
  await issue(f, publish('hold'))
  assert.equal(f.store.nextTask({}), null)
  const advice = f.store.nextTask({}, true)
  assert.equal(advice.task, null)
  assert.equal(advice.directives.stopped, true)
})
