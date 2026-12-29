import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runCLI } from '../../src/cli.mjs'
import { TASK_OPERATION_REGISTRY } from '../../src/task-operations.mjs'
import { assignmentStatus } from '../../src/workers/assignment-view.mjs'
import { example } from './address-fixture.mts'

const prefix = TASK_OPERATION_REGISTRY.takeover.mcp.name.replace(/tasks_takeover$/, '')

async function views(f: Awaited<ReturnType<typeof example>>, id: string, expected: object) {
  const before = f.store.getTask(id)
  const rpc = await f.mcp()
  const cli = await f.cli(['task', 'show', id])
  const brief = await f.cli(['brief', '--task', id])
  const metadata = await rpc(prefix + 'tasks_show', { taskId: id })
  const card = await rpc(prefix + 'brief', { task: id })
  for (const value of [cli, brief, metadata, card]) assert.equal(value.ok, true, JSON.stringify(value))
  for (const row of [cli.task, brief, metadata, card]) assert.deepEqual(row.assignmentStatus, expected)
  for (const row of [brief, card]) {
    assert.equal(row.assignment, row.assignmentStatus.state)
    assert.equal(row.activity, 'unknown')
    assert.equal(row.expiresAt, row.assignmentStatus.expiresAt)
    assert.equal(row.holder?.sessionUuid, before.assignment?.holder.sessionUuid)
  }
  assert.doesNotMatch(JSON.stringify(metadata), /PRIVATE_BODY/)
  assert.deepEqual(f.store.getTask(id), before)
  return { brief, card }
}

test('Compact expired task retains the same holder work and times in all four views', async t => {
  const f = await example(t)
  const id = 'compact-lease'
  f.advance(-86400000)
  f.create(id, {
    resource: 'cpu.'.padEnd(120, 'a'), role: 'developer', title: 'Build'.repeat(35),
    nextAction: 'Continue '.repeat(64), acceptance: 'Checked '.repeat(290),
  })
  f.claim(id)
  const renewed = f.advance(44000)
  f.store.renewTask(id, { progress: 'PRIVATE_BODY'.repeat(25), evidence: 'PRIVATE_BODY' }, f.fence(id))
  f.advance(1500)
  f.store.commentTask(id, { text: 'PRIVATE_BODY'.repeat(400) }, f.fence(id, f.agent))
  const at = new Date(renewed).toISOString()
  const expiresAt = f.store.getTask(id).assignment!.expiresAt
  const expected = { state: 'expired', expiresAt, lastConfirmationAt: at, lastWork: { action: 'renew', at }, activity: 'unknown' }
  const { brief, card } = await views(f, id, expected)
  assert.ok(brief.omitted && card.omitted)
  const rpc = await f.mcp()
  for (const listing of [await f.cli(['brief', '--role', 'developer']), await rpc(prefix + 'brief', { role: 'developer' })])
    assert.deepEqual(listing.items.find((row: { id: string }) => row.id === id)?.assignmentStatus, expected)
})

test('Holder work follows the author, commit order and tenure without extending a lease', async t => {
  const f = await example(t)
  const id = 'build'
  const original = f.store.getTask(id).assignment!
  const expiry = original.expiresAt
  const facts = (time: number, expiresAt: string, lastWork: object | null) => ({
    state: 'live', expiresAt, lastConfirmationAt: new Date(time).toISOString(), lastWork, activity: 'unknown',
  })
  const time = f.advance(0)
  await views(f, id, facts(time, expiry, null))
  const at = new Date(f.advance(1000)).toISOString()
  f.store.commentTask(id, { text: 'PRIVATE_BODY' }, f.fence(id))
  f.store.commentTask(id, { text: 'PRIVATE_BODY two' }, f.fence(id, f.agent))
  assert.deepEqual(f.store.getTask(id).assignment, original)
  await views(f, id, facts(time, expiry, { action: 'comment', at }))
  f.store.renewTask(id, { progress: 'PRIVATE_BODY', evidence: 'PRIVATE_BODY' }, f.fence(id))
  const renewed = f.store.getTask(id).assignment!
  await views(f, id, facts(f.advance(0), renewed.expiresAt, { action: 'renew', at }))
  f.store.commentTask(id, { text: 'PRIVATE_BODY later' }, f.fence(id))
  await views(f, id, facts(f.advance(0), renewed.expiresAt, { action: 'comment', at }))
  f.advance(1000)
  f.store.transferTask(id, { to: f.agent, reason: 'Rotate' }, f.fence(id))
  await views(f, id, facts(f.advance(0), f.store.getTask(id).assignment!.expiresAt, null))
})

test('Read the exact expiry boundary, reject malformed confirmation and ignore private accessors', () => {
  const at = '2026-01-02T00:00:00.000Z'
  const holder = { sessionUuid: '12345678-1234-4123-a123-123456789012' }
  const assignment = { id: 'existing', holder, claimedAt: at, expiresAt: at }
  const now = Date.parse(at)
  assert.equal(assignmentStatus({ assignment }, now - 1).state, 'live')
  assert.equal(assignmentStatus({ assignment }, now).state, 'expired')
  const old = { ...assignment, renewalNumber: 1, renewedAt: '2026-02-31T12:00:00Z' }
  Object.defineProperty(old, 'progress', { get() { throw new Error('PRIVATE_BODY') } })
  const status = assignmentStatus({ assignment: old, lastHolderWork: { at, action: 'PRIVATE_BODY' } }, now)
  assert.deepEqual(status, { state: 'expired', expiresAt: at, lastConfirmationAt: null, lastWork: null, activity: 'unknown' })
  assert.equal(assignmentStatus({ assignment: null }).state, 'unassigned')
  assert.equal(assignmentStatus({ assignment: { ...assignment, expiresAt: '?' } }).state, 'unknown')
})

test('An escaped 200-unit ID preserves both the original metadata and the lease observations', async t => {
  const f = await example(t)
  const id = '"'.repeat(200)
  const holder = { ...f.owner, name: '"'.repeat(54) }
  f.advance(-86400000)
  f.create(id, { resource: 'cpu.'.padEnd(104, 'x') + '4200', role: 'operator',
    title: 'X'.repeat(320), nextAction: 'Y'.repeat(8500) })
  f.claim(id, holder)
  const at = new Date(f.advance(1000)).toISOString()
  f.store.renewTask(id, { progress: 'X'.repeat(10000), evidence: 'report.txt' }, f.fence(id, holder))
  const before = f.store.getTask(id)
  const rpc = await f.mcp()
  const metadata = await rpc(prefix + 'tasks_show', { taskId: id })
  assert.equal(metadata.ok, true, JSON.stringify(metadata))
  assert.equal(metadata.id, id)
  assert.equal(metadata.resource, before.resource)
  assert.equal(metadata.assignment.id, before.assignment!.id)
  assert.equal(metadata.assignment.holder.name, holder.name)
  const expected = { state: 'expired', expiresAt: before.assignment!.expiresAt,
    lastConfirmationAt: at, lastWork: { action: 'renew', at }, activity: 'unknown' }
  const observation = metadata.assignmentStatus ?? metadata.assignment
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(observation[key], value)
  assert.deepEqual((await rpc(prefix + 'brief', { task: id })).assignmentStatus, expected)
  assert.deepEqual(f.store.getTask(id), before)
})

const args = ['game', 'capabilities', '--operation', 'input']
function refusal(value: { ok: boolean; providerCalled?: boolean; retryOperation?: boolean;
  error: { code: string; message: string; next: string; details?: { providerCalled: boolean; retryOperation: boolean } } }, code: string) {
  assert.equal(value.ok, false)
  assert.equal(value.error.code, code)
  assert.equal((value.error.details ?? value).providerCalled, false)
  assert.equal((value.error.details ?? value).retryOperation, false)
  assert.ok(value.error.message && value.error.next)
  assert.doesNotMatch(JSON.stringify(value), /PRIVATE_BODY|ENOENT/)
}

test('Game discovery distinguishes a missing directory, profile, configuration and module', async t => {
  const f = await example(t)
  const missing = join(f.parent, 'empty')
  const call = async () => {
    const result = await runCLI([...args, '--project', missing], { env: {} })
    assert.ok(result)
    return JSON.parse(result.output)
  }
  refusal(await call(), 'GAME_PROJECT_MISSING')
  mkdirSync(missing)
  const empty = await call()
  refusal(empty, 'GAME_PROFILE_MISSING')
  assert.match(empty.error.message, /profile\.json/)
  const implicit = await runCLI(args, { env: {}, cwd: missing })
  assert.ok(implicit)
  refusal(JSON.parse(implicit.output), 'PROJECT_NOT_FOUND')
  const rpc = await f.mcp()
  const discover = () => rpc(prefix + 'game_capabilities', { operation: 'input' })
  for (const value of [await f.cli(args), await discover()]) refusal(value, 'GAME_NOT_CONFIGURED')
  f.config.game = { adapter: 'module', module: 'absent.mjs', sha256: 'a'.repeat(64), operations: ['input'] }
  f.update()
  for (const value of [await f.cli(args), await discover()]) refusal(value, 'GAME_PROVIDER_MISSING')
  renameSync(f.p.profileFile, join(f.parent, 'paused.json'))
  refusal(await discover(), 'GAME_PROFILE_MISSING')
})

test('Filtered discovery explains disabled input even when shortened and never executes the provider', async t => {
  const f = await example(t)
  const mark = join(f.parent, 'executed')
  const source = `
    import { writeFileSync } from 'node:fs'
    export const gameProviderApiVersion = 1
    export function createGameProvider({ configuration: c }) {
      function fail() { throw Object.assign(new Error('PRIVATE_BODY'), { code: 'ENOENT' }) }
      if (c.mode === 'factory') fail()
      return { parse() {}, validate() {}, execute() { writeFileSync(c.mark, 'executed') },
        describe(operation) {
          if (c.mode === 'describe') fail()
          return [{ operation, description: 'X'.repeat(c.mode === 'long' ? 5000 : 1) }]
        },
      }
    }`
  writeFileSync(join(f.root, 'demo.mjs'), source)
  f.config.game = { adapter: 'module', module: 'demo.mjs', sha256: createHash('sha256').update(source).digest('hex'),
    operations: ['status'], configuration: { mode: 'small', mark } }
  f.update()
  const rpc = await f.mcp()
  const discover = () => rpc(prefix + 'game_capabilities', { operation: 'input' })
  const denied = await f.cli(args)
  assert.equal(denied.ok, true)
  assert.equal(denied.operationAccess.allowed, false)
  assert.equal(denied.operationAccess.code, 'GAME_OPERATION_NOT_ALLOWED')
  assert.ok(denied.operationAccess.next)
  assert.deepEqual((await discover()).operationAccess, denied.operationAccess)
  refusal(await f.cli(['game', 'input']), 'GAME_OPERATION_NOT_ALLOWED')
  f.config.game.configuration.mode = 'long'
  f.update()
  const compact = await f.cli(args)
  assert.ok(compact.shortened && compact.detail)
  assert.deepEqual(compact.operationAccess, denied.operationAccess)
  f.config.game.operations = ['input']
  for (const mode of ['factory', 'describe', 'small']) {
    f.config.game.configuration.mode = mode
    f.update()
    for (const value of [await f.cli(args), await discover()]) {
      if (mode === 'small') assert.deepEqual(value.operationAccess, { allowed: true })
      else refusal(value, 'GAME_PROVIDER_FAILED')
    }
  }
  assert.equal(existsSync(mark), false)
})

test('A supplied renew ID with no generation identifies the missing operand before comparing the counter', async t => {
  const f = await example(t)
  const { requestId, expectedRevision, assignmentId } = f.fence('build')
  const before = f.store.getTask('build')
  const reply = await f.cli(['task', 'renew', 'build', '--revision', String(expectedRevision),
    '--assignment', assignmentId!, '--request-id', requestId, '--renewal-number', '1',
    '--progress', 'Checked file', '--evidence', 'test.log'])
  t.diagnostic(JSON.stringify({ code: reply.error.code, message: reply.error.message }))
  assert.equal(reply.error.code, 'REQUEST_REPLAY_UNAVAILABLE')
  assert.equal(reply.error.details.indeterminate, true)
  assert.equal(reply.error.details.dispatched, false)
  assert.equal(reply.error.details.reason, 'RENEWAL_FENCES_REQUIRED')
  assert.deepEqual(reply.error.details.missing, ['--generation'])
  assert.match(reply.error.message, /--generation/)
  assert.match(reply.error.message, /assignment\.renewalNumber/)
  assert.equal(f.store.getRequest(requestId), null)
  assert.deepEqual(f.store.getTask('build'), before)
})

for (const channel of ['CLI', 'MCP']) {
  test(channel + ' explains a future renewal counter and an exact replay renews only once', async t => {
    const f = await example(t)
    const rpc = await f.mcp()
    const before = f.store.getTask('build')
    const { expectedRevision, assignmentId, assignmentGeneration, expectedRenewalNumber } = f.fence('build')
    assert.equal(expectedRenewalNumber, 0)
    const call = (requestId: string, renewalNumber: number) => channel === 'CLI'
      ? f.cli(['task', 'renew', 'build', '--request-id', requestId, '--revision', String(expectedRevision),
        '--assignment', assignmentId!, '--generation', String(assignmentGeneration),
        '--renewal-number', String(renewalNumber), '--progress', 'Checked file', '--evidence', 'test.log'])
      : rpc(TASK_OPERATION_REGISTRY.renew.mcp.name, {
        taskId: 'build', requestId, expectedRevision, assignmentId, assignmentGeneration, renewalNumber,
        progress: 'Checked file', evidence: 'test.log',
      })
    const wrong = f.fence('build').requestId
    const reply = await call(wrong, 1)
    t.diagnostic(JSON.stringify({ code: reply.error?.code, message: reply.error?.message }))
    assert.equal(reply.error.code, 'RENEWAL_CONFLICT')
    assert.equal(reply.error.details.expectedRenewalNumber, 1)
    assert.equal(reply.error.details.actualRenewalNumber, 0)
    assert.equal(reply.error.details.indeterminate, true)
    assert.equal(reply.error.details.effect, 'unknown')
    assert.equal(reply.error.details.currentAttemptEffect, 'absent')
    assert.match(reply.error.message, /assignment\.renewalNumber/)
    assert.match(reply.error.message, /ahead/)
    assert.equal(f.store.getRequest(wrong), null)
    assert.deepEqual(f.store.getTask('build'), before)
    const id = f.fence('build').requestId
    const committed = await call(id, 0)
    assert.equal(committed.ok, true, JSON.stringify(committed))
    const after = f.store.getTask('build')
    assert.equal(after.assignment?.renewalNumber, 1)
    assert.equal(after.revision, before.revision)
    assert.equal((await call(id, 0)).replayed, true)
    assert.equal((await call(id, 1)).error.code, 'REQUEST_ID_CONFLICT')
    assert.deepEqual(f.store.getTask('build'), after)
  })
}
import './shortcuts.mts'
import './impact.mts'
import './assets.mts'
import './recovery.mts'
import './nested-project.mts'
import './freshness.mts'
