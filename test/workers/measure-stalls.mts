// Same temporary website histories on both transports. No production data.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { example } from './address-fixture.mts'
import { TASK_OPERATION_REGISTRY } from '../../src/task-operations.mjs'

const prefix = TASK_OPERATION_REGISTRY.takeover.mcp.name.replace(/tasks_takeover$/, '')
const expected = new Map([
  ['plan', 'repeat'], ['whitespace', 'repeat'], ['retained', 'repeat'], ['second-plan', 'repeat'],
  ['clock', 'repeat'], ['path', 'repeat'], ['trace', 'repeat'], ['interleaved', 'repeat'],
  ['returns', 'repeat'], ['revision', 'repeat'], ['expired', 'expired-in-progress'],
  ['orphan', 'waiting-dependency'],
])
const controls = new Map([
  ['running', 'operation-running'], ['pending', 'operation-unknown'], ['review', 'waiting-review'],
  ['owner', 'waiting-owner'], ['question', 'waiting-answer'], ['stop', 'directive-stop'],
  ['busy', 'waiting-resource'], ['done', 'no-work'], ['long', 'unknown'], ['changed', 'unknown'],
  ['different', 'blocked'], ['successor', 'unknown'],
])
type Row = {
  id: string; status: string; attention?: boolean; state?: string; lease?: string; reasons?: string[]
  hoursWithoutAcceptance?: number; sameNext?: { count: number }; sameError?: { count: number; seq: number }
  returns?: { count: number }; blocker?: string; noRestart?: boolean; projectIssue?: string
}
type Result = { ok: boolean; items: Row[] }
const approval = { acceptance: { criterion: { type: 'manual', description: 'Check the site' },
  requiresAuthorAcceptance: true } }
const hour = 3600000
const step = 'Inspect the upload'
test('Twenty-four labeled histories, including twelve long or externally gated cases', async t => {
  const f = await example(t)
  const legacy = process.env.SHIFT_STALL_CONTROL === '1'
  const { store, create, claim, fence, advance } = f
  const started = (id: string, extra: object = {}) => { create(id, extra); claim(id) }
  const renew = (id: string, nextAction?: string) => {
    const data = { progress: 'Saved', evidence: 'log', ...(nextAction && { nextAction }) }
    store.renewTask(id, data, fence(id))
  }
  const block = (id: string, blocker: string) => store.editTask(id, { blocker }, fence(id))
  const finish = (id: string) => store.finishTask(id, { verification: { ref: 'proof' } }, fence(id))
  advance(-12 * hour)
  started('expired')
  create('long')
  create('asset')
  create('orphan', { dependencies: ['asset'] })
  started('bench', { resource: 'rack' })
  store.waitTask('bench', { run: { runId: 'staging', resourceId: 'rack' }, nextAction: 'Inspect' }, fence('bench'))
  create('busy', { resource: 'rack' })
  for (const id of ['running', 'pending', 'review', 'owner', 'question', 'stop', 'done']) {
    started(id, id === 'owner' ? approval : {})
    for (let i = 0; i < 5; i++) renew(id, step)
    if (['running', 'pending'].includes(id)) {
      store.waitTask(id, { run: { runId: id }, nextAction: 'Inspect',
        ...(id === 'running' && { inspection: { runId: id, state: 'running' } }) }, fence(id))
    }
    if (id === 'review') store.commentTask(id, { text: '#review Check the upload' }, fence(id))
    if (id === 'question') store.commentTask(id, { kind: 'question', text: 'Which file?' }, fence(id))
    if (id === 'done' || id === 'owner') finish(id)
  }
  for (const id of ['changed', 'different', 'successor']) create(id)
  advance(12 * hour)
  const stop = await f.call('directive', 'publish', { request: randomUUID(), id: 'pause',
    scope: { kind: 'task', id: 'stop' }, effect: 'stop', text: 'Pause this upload' })
  assert.equal(stop.ok, true)
  claim('long')
  for (const id of ['plan', 'whitespace', 'retained', 'second-plan', 'changed', 'successor']) {
    if (controls.has(id)) claim(id)
    else started(id)
    if (id === 'second-plan') renew(id, 'Check the log')
    for (let i = 0; i < 4; i++) {
      const next = id === 'whitespace' && i % 2 ? 'Inspect  the  upload' :
        id === 'changed' ? step + ' ' + i : id === 'retained' && i ? undefined : step
      renew(id, next)
    }
    if (id === 'successor') store.transferTask(id, { to: f.agent, reason: 'Change custody' }, fence(id))
  }
  for (const id of ['clock', 'path', 'trace', 'interleaved', 'different']) {
    if (controls.has(id)) claim(id)
    else started(id)
    for (let i = 0; i < 3; i++) {
      const noise = id === 'clock' ? '2026-01-02T03:04:0' + i + 'Z pid=' + (400 + i) :
        id === 'path' ? (i % 2 ? 'C:\\drop\\temp' + i : '/tmp/site' + i) :
        id === 'trace' ? randomUUID() : 'PID ' + (800 + i)
      block(id, 'Upload failed E' + (id === 'different' ? i : 9) + ' ' + noise)
      if (id === 'interleaved' && i === 1) block(id, 'Other failure')
    }
  }
  for (const id of ['returns', 'revision']) {
    create(id, approval)
    for (let i = 0; i < 2; i++) {
      claim(id)
      finish(id)
      store.recordAuthorAcceptance(id, { decision: 'rejected', evidence: 'Missing page' }, fence(id))
      if (id === 'revision') store.commentTask(id, { text: 'Revised' }, fence(id))
    }
    if (id === 'revision') claim(id)
  }
  const client = await f.mcp()
  for (const transport of ['cli', 'mcp']) {
    let hits = 0, falseAlarms = 0, misses = 0
    const details: string[] = []
    for (const [id, status] of [...expected, ...controls]) {
      const result: Result = transport === 'cli'
        ? await f.cli(['blockers', '--task', id, ...(legacy ? [] : ['--stalls'])])
        : await client(prefix + 'blockers', { task: id, ...(!legacy && { stalls: true }) })
      assert.ok(result.ok, JSON.stringify(result))
      const row = result.items.find(r => r.id === id)
      // The control can expose an expired in-progress assignment or an
      // unassigned prerequisite through individual graph rows.
      const triggered = legacy
        ? result.items.some(r => r.state === 'in_progress' && r.lease === 'expired' ||
          r.id !== id && r.state === 'open' && r.lease === 'unassigned')
        : row?.attention === true
      if (triggered) expected.has(id) ? hits++ : falseAlarms++
      else if (expected.has(id)) misses++
      if (legacy) { if (triggered) details.push(id); continue }
      if (!row || row.status !== status || triggered !== expected.has(id)) details.push(JSON.stringify(result))
      if (['plan', 'whitespace', 'retained', 'second-plan'].includes(id)) assert.equal(row?.sameNext?.count, 4)
      if (['clock', 'path', 'trace', 'interleaved'].includes(id)) {
        assert.equal(row?.sameError?.count, 3)
        assert.equal(row?.blocker, store.getTask(id).blocker)
        assert.ok(row?.sameError?.seq)
      }
      if (['returns', 'revision'].includes(id)) assert.equal(row?.returns?.count, 2)
      if (['pending', 'running'].includes(id)) assert.equal(row?.noRestart, true)
      if (id === 'long') assert.ok((row?.hoursWithoutAcceptance ?? 0) >= 12)
      if (id === 'orphan') assert.equal(row?.projectIssue, 'no-live-holder')
    }
    t.diagnostic(JSON.stringify({ transport, legacy, hits, falseAlarms, misses, details }))
    if (!legacy) {
      assert.deepEqual(details, [])
      assert.deepEqual([hits, falseAlarms, misses], [12, 0, 0])
    }
  }
})
