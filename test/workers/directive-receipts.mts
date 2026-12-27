import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { TASK_OPERATION_REGISTRY } from '../../src/task-operations.mjs'
import { answer } from '../../src/workers/link-host.mjs'
import { linkCLI } from '../../src/workers/project-link.mjs'
import { example } from './address-fixture.mts'
import { actor } from './fixture.mts'

const prefix = TASK_OPERATION_REGISTRY.takeover.mcp.name.replace(/tasks_takeover$/, '')
type Person = ReturnType<typeof actor>
const make = (id: string, text = 'Check the plan', scope: object = { kind: 'project' }) =>
  ({ id, request: randomUUID(), text, effect: 'notice', scope })
const respond = (id: string, version = 1) => ({ id, version, request: randomUUID(), done: true })
async function lab(t: TestContext, cli: boolean) {
  const f = await example(t)
  const member = actor(), absent = actor(), retired = actor()
  f.config.directiveSessions = [member, absent, { ...retired, closed: true }]
  f.update()
  async function bind(who: Person, useCLI = cli) {
    const mcp = useCLI ? undefined : await f.mcp(who)
    const call = (action: string, data = {}, offset = 0, snapshot = '') => mcp
      ? mcp(prefix + 'directive', { action, input: JSON.stringify(data), ...(offset && { offset, snapshot }) })
      : f.cli(['directive', action, '--input', JSON.stringify(data),
          ...(offset ? ['--offset', String(offset), '--snapshot', snapshot] : [])], who)
    const read = (tool: string, args: object, command: string[]) =>
      mcp ? mcp(prefix + tool, { ...args }) : f.cli(command, who)
    return { call, read, brief: () => read('brief', { me: true }, ['brief', '--me']) }
  }
  const owner = await bind(f.owner)
  const subject = await bind(member)
  const status = async (data = {}) => {
    let v = await owner.call('status', data)
    if (!v.encoding) return v
    let s = v.text
    for (let i = 0; i < 50 && v.nextOffset != null; i++) {
      v = await owner.call('status', data, v.nextOffset, v.snapshot)
      assert.equal(v.ok, true, JSON.stringify(v))
      s += v.text
    }
    return JSON.parse(s)
  }
  const state = async (id: string, who = member, extra = {}) => {
    const out = await status({ id, ...extra })
    assert.equal(out.ok, true, JSON.stringify(out))
    return out.sessions.find((x: Person) => x.sessionUuid === who.sessionUuid)?.reports[0]
  }
  return { ...f, member, absent, retired, bind, ownerCall: owner.call, subject, state, status }
}

for (const cli of [true, false]) {
  const entry = cli ? 'CLI' : 'MCP'
  test(entry + ' personal advice delivers a relay without a directive or memory setup', async t => {
    const f = await lab(t, cli)
    const id = 'relay-next'
    const request = { id, request: randomUUID(), text: 'Read this before proceeding', form: 'quote' }
    assert.equal((await f.subject.call('relay', request)).ok, true)
    assert.equal(f.store.directives().length, 0)
    const peer = await f.bind(f.absent)
    const ask = () => peer.read('tasks_next', {}, ['task', 'next'])
    assert.equal((await ask()).inbox.item.text, request.text)
    assert.equal((await f.state(id, f.absent)).state, 'seen')
    assert.equal((await ask()).inbox, undefined)
  })
  test(entry + ' attributes exact words and paraphrases without granting authority', async t => {
    const f = await lab(t, cli)
    const text = '  Please keep “the original”\n  unchanged.  '
    const q = { request: randomUUID(), id: 'report', text, form: 'quote' }
    const post = await f.subject.call('relay', q)
    assert.equal(post.authority, 'none', JSON.stringify(post))
    assert.equal((await (await f.bind(f.member, !cli)).call('relay', q)).replayed, true)
    assert.equal((await f.subject.call('relay', { ...q, text: text.trim() })).error.code, 'REQUEST_CONFLICT')
    assert.equal((await f.subject.call('relay', { ...q, effect: 'stop' })).error.code, 'INVALID_INPUT')
    assert.equal((await f.subject.call('relay', { ...q, sender: f.owner })).error.code, 'INVALID_INPUT')
    assert.equal((await f.subject.call('publish', { ...make(q.id), effect: 'stop' })).error.code, 'NOT_AUTHORIZED')
    assert.equal((await f.subject.call('status')).error.code, 'NOT_AUTHORIZED')
    assert.equal(f.store.directives().length, 0)
    const peer = await f.bind(f.absent)
    const note = (await peer.brief()).inbox.item
    assert.equal(note.text, text)
    assert.equal(note.form, 'quote')
    assert.deepEqual(note.sender, f.member)
    assert.equal(note.at, post.at)
    assert.deepEqual(note.scope, { kind: 'project' })
    assert.equal((await f.state(q.id, f.absent)).state, 'seen')
    assert.equal((await f.state(q.id)).state, 'silent')
    const paraphrase = { ...q, request: randomUUID(), id: 'second', form: 'paraphrase',
      scope: { kind: 'agent', id: f.absent.sessionUuid } }
    assert.equal((await f.subject.call('relay', paraphrase)).ok, true)
    assert.equal((await f.subject.call('inbox', { id: 'second' })).items.length, 0)
    assert.equal((await peer.call('inbox', { id: 'second' })).items[0].form, 'paraphrase')
    assert.equal((await peer.call('respond', { ...respond('second'), relay: true })).result, 'done')
    assert.equal((await f.state('second', f.absent)).state, 'done')
    assert.equal((await f.ownerCall('publish', make(q.id))).ok, true)
    assert.equal((await f.state(q.id, f.absent, { relay: false })).state, 'silent')
    assert.equal((await f.state(q.id, f.absent, { relay: true })).state, 'seen')
  })
  test(entry + ' records full ordinary reads once and distinguishes blocked, silent and closed', async t => {
    const f = await lab(t, cli)
    const id = 'policy'
    assert.equal((await f.ownerCall('publish', make(id))).ok, true)
    const input = respond(id)
    assert.equal((await f.subject.call('respond', input)).error.code, 'DELIVERY_REQUIRED')
    assert.equal((await f.state(id, f.retired)).state, 'closed')
    assert.equal((await f.state(id, f.absent)).state, 'silent')
    await (await f.bind(f.retired)).brief()
    assert.equal((await f.state(id, f.retired)).seenAt, undefined)
    assert.equal((await f.subject.brief()).directives.text, 'Check the plan')
    const first = await f.state(id)
    assert.ok(first.seenAt)
    assert.equal(first.state, 'seen')
    await f.subject.brief()
    assert.deepEqual(await f.state(id), first)
    const blocked = { id, version: 1, request: randomUUID(), blocked: 'Awaiting the source file' }
    assert.equal((await f.subject.call('respond', blocked)).result, 'blocked')
    assert.equal((await f.state(id)).reason, blocked.blocked)
    assert.equal((await f.subject.call('respond', input)).result, 'done')
    assert.equal((await f.state(id)).state, 'done')
    assert.equal((await f.subject.call('respond', { ...input, version: 2 })).error.code, 'REQUEST_CONFLICT')
    assert.equal((await f.ownerCall('replace', { id, text: 'Read again', request: randomUUID(),
      previous: 1, effect: 'notice' })).version, 2)
    assert.equal((await f.state(id)).state, 'silent')
    assert.equal((await f.subject.call('respond', respond(id))).error.code, 'DIRECTIVE_NOT_CURRENT')
    assert.equal((await (await f.bind(f.member, !cli)).call('respond', input)).replayed, true)
    assert.equal((await f.state(id, f.member, { version: 1 })).state, 'done')
    assert.equal((await f.state(id)).state, 'silent')
    for (const [tool, args, command] of [
      ['tasks_next', {}, ['task', 'next']], ['tasks_show', { taskId: 'build' }, ['task', 'show', 'build']],
      ['changes', { me: true }, ['changes', '--me']], ['blockers', { me: true }, ['blockers', '--me']],
    ] as [string, object, string[]][]) {
      const who = actor()
      const reader = await f.bind(who)
      const out = await reader.read(tool, args, command)
      assert.equal((out.directives ?? out.task?.directives)?.text, 'Read again', JSON.stringify(out))
      assert.equal((await f.state(id, who))?.state, 'seen', tool)
    }
  })
  test(entry + ' former holders receive replacements and revocations beyond the original task', async t => {
    const f = await lab(t, cli)
    const task = 'handover'
    f.create(task)
    f.claim(task, f.member)
    const id = 'transfer'
    assert.equal((await f.ownerCall('publish', make(id, 'Check this', { kind: 'task', id: task }))).ok, true)
    assert.equal((await f.state(id)).state, 'silent')
    assert.equal((await f.subject.brief()).directives.id, id)
    f.store.releaseTask(task, { reason: 'Moved', evidence: 'log', nextAction: 'Resume' }, f.fence(task, f.member))
    f.claim(task, f.absent)
    assert.equal((await f.ownerCall('replace', { id, previous: 1, request: randomUUID(),
      text: 'New plan', effect: 'notice' })).version, 2)
    assert.equal((await f.state(id)).state, 'silent')
    assert.equal((await f.subject.brief()).inbox.item.text, 'New plan')
    assert.equal((await f.state(id)).state, 'seen')
    assert.equal((await f.ownerCall('revoke', { id, previous: 2, request: randomUUID(), reason: 'Retired' })).version, 3)
    const out = await f.subject.brief()
    assert.equal(out.inbox.item.status, 'revoked')
    assert.equal(out.inbox.item.text, 'Retired')
    assert.equal((await f.state(id)).state, 'seen')
    assert.equal((await f.state(id, f.absent)).state, 'silent')
    assert.equal((await f.subject.call('respond', respond(id, 3))).error.code, 'DIRECTIVE_NOT_CURRENT')
    assert.equal((await f.subject.call('inbox', { id })).items[0].status, 'revoked')
  })
  test(entry + ' allows two notices in one ordinary reply and keeps the primary stop', async t => {
    const f = await lab(t, cli)
    await f.ownerCall('publish', { ...make('stop', 'Pause'), effect: 'stop' })
    await f.ownerCall('publish', make('note', 'Keep the evidence'))
    const view = await f.subject.brief()
    assert.equal(view.directives.stopped, true)
    assert.equal(view.directives.text, 'Pause')
    assert.equal(view.inbox.item.id, 'note')
    assert.equal((await f.state('stop')).state, 'seen')
    assert.equal((await f.state('note')).state, 'seen')
    const next = await f.subject.brief()
    assert.equal(next.directives.stopped, true)
    assert.equal(next.inbox, undefined)
  })
  test(entry + ' remembers silent former holders and ignores anonymous reads', async t => {
    const f = await lab(t, cli)
    const former = actor()
    f.create('own')
    f.claim('own', former)
    const order = make('observe', 'Collect the log', { kind: 'task', id: 'own' })
    assert.equal((await f.ownerCall('publish', order)).ok, true)
    const { runCLI } = await import('../../src/cli.mjs')
    const response = await runCLI(['task', 'show', 'own', '--project', f.root], { env: {} })
    assert.ok(response)
    assert.equal(JSON.parse(response.output).task.directives.id, order.id)
    f.store.releaseTask('own', { reason: 'Moved', evidence: 'log', nextAction: 'Read it' }, f.fence('own', former))
    assert.equal((await f.state(order.id, former))?.state, 'silent')
    const peer = await f.bind(former)
    assert.equal((await peer.call('inbox')).items[0].id, order.id)
    assert.equal((await f.state(order.id, former)).state, 'seen')
  })
  test(entry + ' clipped text, guesses at the last page and incomplete reads never sign delivery', async t => {
    const f = await lab(t, cli)
    const id = 'long'
    const text = 'Keep checking ' + '⛔'.repeat(1600)
    assert.equal((await f.ownerCall('publish', { ...make(id, text), effect: 'stop' })).ok, true)
    const brief = await f.subject.brief()
    assert.equal(brief.directives.stopped, true)
    assert.equal((await f.state(id)).state, 'silent')
    const page = await f.subject.call('show', { id })
    assert.equal(page.encoding, 'json-fragment')
    const peer = await f.bind(f.absent)
    let part = page, s = part.text
    while (part.nextOffset !== null) {
      assert.equal((await f.state(id)).state, 'silent')
      part = await f.subject.call('show', { id }, part.nextOffset, part.snapshot)
      assert.equal(part.ok, true)
      s += part.text
    }
    assert.equal(JSON.parse(s).item.text, text)
    assert.equal((await f.state(id)).state, 'seen')
    assert.equal((await peer.call('show', { id }, part.offset, part.snapshot)).nextOffset, null)
    assert.equal((await f.state(id, f.absent)).state, 'silent')
    assert.equal((await peer.call('show', { id }, part.offset, '0'.repeat(64))).error.code, 'STALE_PAGE')
  })
}

test('A linked work grant can relay and report, a read grant can only receive', async t => {
  const f = await lab(t, true)
  const file = join(f.parent, 'link.json')
  const allow = (access: string) => writeFileSync(file, JSON.stringify({
    enabled: true, root: f.root, project: f.p.projectId, ...f.member, access,
  }))
  const ask = async (action: string, data = {}) => linkCLI(['work', f.p.projectId, action, '--input',
    JSON.stringify(data)], async (_: string, frame: string) => JSON.stringify(await answer(file, frame)) + '\n')
  const id = 'order'
  await f.ownerCall('publish', make(id))
  allow('read')
  assert.equal((await ask('brief', { me: true })).ok, true)
  assert.equal((await f.state(id)).state, 'seen')
  const input = respond(id)
  const relay = { id: 'note', text: 'Received', form: 'quote', request: randomUUID() }
  assert.equal((await ask('respond', input)).ok, false)
  assert.equal((await ask('relay', relay)).ok, false)
  allow('work')
  assert.equal((await ask('respond', input)).ok, true)
  assert.equal((await ask('relay', relay)).ok, true)
  assert.equal((await ask('inbox', { id: 'note', relay: true })).ok, true)
  assert.equal((await f.state('note')).state, 'seen')
})
