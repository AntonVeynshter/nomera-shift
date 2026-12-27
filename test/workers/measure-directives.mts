import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TASK_OPERATION_REGISTRY } from '../../src/task-operations.mjs'
import { actor } from './fixture.mts'

const code = fileURLToPath(new URL('../..', import.meta.url))
const previous = process.env.DIRECTIVE_BASE ? resolve(process.env.DIRECTIVE_BASE) : code
const prefix = TASK_OPERATION_REGISTRY.takeover.mcp.name.replace(/tasks_takeover$/, '')

for (const cli of [true, false]) test((cli ? 'CLI' : 'MCP') + ' three readers, two instructions, one revocation', async t => {
  const members = ['first', 'second', 'third'].map(name => ({ ...actor(), name }))
  for (const manual of [true, false]) {
    const { fixture } = await import(pathToFileURL(join(manual ? previous : code, 'test/workers/fixture.mts')).href) as
      typeof import('./fixture.mts')
    const f = await fixture(t)
    f.config.directiveSessions = members
    f.update()
    await f.add('log', 'Shared work record')
    let calls = 0, notes = 0, largest = 0
    async function bind(who: typeof f.owner) {
      const mcp = cli ? undefined : await f.mcp(who)
      const ask = async (tool: string, input: object, args: string[]) => {
        calls++
        const result = await (mcp ? mcp(prefix + tool, { ...input }) : f.cli(args, who))
        assert.equal(result.ok, true, JSON.stringify(result))
        largest = Math.max(largest, Buffer.byteLength(JSON.stringify(result) + '\n'))
        return result
      }
      return {
        order: (action: string, data = {}) => ask('directive', { action, input: JSON.stringify(data) },
          ['directive', action, '--input', JSON.stringify(data)]),
        brief: () => ask('brief', { me: true }, ['brief', '--me']),
        review: () => ask('history', { taskId: 'log' }, ['history', '--task', 'log']),
        async note(text: string) {
          const requestId = randomUUID()
          // Give the manual case every current revision at no extra lookup cost.
          const expectedRevision = ++notes
          await ask('tasks_comment', { taskId: 'log', text, expectedRevision, requestId },
            ['task', 'comment', 'log', '--text', text, '--revision', String(expectedRevision), '--request-id', requestId])
        },
      }
    }
    const owner = await bind(f.owner)
    const readers = await Promise.all(members.map(bind))
    const publish = (id: string) => owner.order('publish', { id, request: randomUUID(), scope: { kind: 'project' },
      effect: 'notice', text: 'Follow ' + id })
    for (const id of ['one', 'two', 'withdraw']) {
      if (id === 'withdraw') await owner.order('revoke', { id: 'two', request: randomUUID(),
        previous: 1, reason: 'Obsolete' })
      else await publish(id)
      for (const reader of readers) {
        const view = await reader.brief()
        if (id !== 'withdraw') assert.equal(view.directives.id, id)
        else if (!manual) assert.equal(view.inbox.item.status, 'revoked')
        if (manual) await reader.note('Seen ' + id)
      }
    }
    // Completion happens later than observation. One reader reports a blocker.
    for (const [i, reader] of readers.entries()) {
      if (manual) await reader.note(i < 2 ? 'Done one' : 'Blocked one, input missing')
      else await reader.order('respond', { id: 'one', version: 1, request: randomUUID(),
        ...(i < 2 ? { done: true } : { blocked: 'Input missing' }) })
    }
    if (manual) await owner.review() // Charge only the initial lookup, even for paged history.
    else {
      const summary = await owner.order('status')
      assert.equal(summary.sessions?.length, 3, JSON.stringify(summary))
      for (const [index, agent] of members.entries()) {
        const row = summary.sessions.find((x: typeof agent) => x.sessionUuid === agent.sessionUuid)
        assert.equal(row.reports[0].state, index < 2 ? 'done' : 'blocked')
        assert.equal(row.reports[1].version, 2)
        assert.equal(row.reports[1].state, 'seen')
      }
    }
    assert.equal(notes, manual ? 12 : 0)
    assert.equal(calls, manual ? 25 : 16)
    assert.ok(largest <= 2048)
    t.diagnostic(JSON.stringify({ manual, notes, calls, largestBodyWithLF: largest }))
  }
})

test('A previous database and readers survive delivery, relay and response metadata', async t => {
  const { fixture } = await import(pathToFileURL(join(previous, 'test/workers/fixture.mts')).href) as typeof import('./fixture.mts')
  const { runCLI } = await import('../../src/cli.mjs')
  const f = await fixture(t)
  const order = { id: 'current', request: randomUUID(), scope: { kind: 'project' }, effect: 'notice', text: 'Inspect' }
  const who = actor()
  assert.equal((await f.call('directive', 'publish', order)).version, 1)
  const current = async (action: string, input: object, as = who) => {
    const result = await runCLI(['directive', action, '--input', JSON.stringify(input),
      '--project', f.root, '--agent-id', as.sessionUuid, '--agent', as.name])
    assert.ok(result)
    const data = JSON.parse(result.output)
    assert.equal(data.ok, true, result.output)
    return data
  }
  assert.equal((await current('show', { id: order.id })).item.text, order.text)
  const report = { id: order.id, request: randomUUID(), version: 1, done: true }
  assert.equal((await current('respond', report)).result, 'done')
  await current('relay', { id: 'note', request: randomUUID(), text: 'Check the plan', form: 'quote' })
  assert.equal((await f.call('directive', 'history')).items.length, 1)
  assert.equal((await f.call('directive', 'revoke', { id: order.id, previous: 1,
    reason: 'Closed', request: randomUUID() })).version, 2)
  await f.add('later', 'Written after rollback')
  assert.equal((await current('respond', report)).replayed, true)
  const history = await current('status', { id: order.id, version: 1 }, f.owner)
  // Reading history on a receipt-aware build also delivers the message to
  // the owner. Row order is independent of who submitted the report.
  const readers = history.sessions.filter((p: typeof who) => p.sessionUuid === who.sessionUuid)
  assert.equal(readers.length, 1)
  assert.equal(readers[0].reports.length, 1)
  const result = readers[0].reports[0]
  assert.equal(result.id, order.id)
  assert.equal(result.version, 1)
  assert.ok(result.seenAt)
  assert.equal(result.state, 'done')
  const observers = history.sessions.filter((p: typeof who) => p.sessionUuid === f.owner.sessionUuid)
  assert.equal(history.sessions.length, 1 + observers.length)
  if (previous === code) assert.equal(observers.length, 1)
  for (const observer of observers) assert.equal(observer.reports[0].state, 'seen')
  assert.equal((await current('inbox', { id: 'note' })).items[0].text, 'Check the plan')
})
