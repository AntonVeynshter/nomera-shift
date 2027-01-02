import assert from 'node:assert/strict'
import { sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { openPage } from '../../src/workers/look-app.mjs'
import { createKey, signedText } from '../../src/workers/look-key.mjs'
import { addTask } from '../../src/workers/look.mjs'
import { ready } from './looks-setup.mts'

type Row = { task: string; title: string; revision: number; look?: string; token?: string; state: string; closed?: number }
type History = { task: string; outcome: string; restore?: { revision: number; look?: string; token?: string } }
export async function page(t: TestContext) {
  const f = await ready(t), agent = await f.connect()
  const web = await openPage(f.profile()), origin = new URL(web.url).origin
  f.beforeCleanup.add(web.close)
  const post = async (input: object) => {
    const r = await fetch(web.url + '/do', { method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(input) })
    assert.equal(r.status, 200)
    return await r.json() as { ok: boolean; say?: string; failed?: string[]; replayed?: boolean; created?: string }
  }
  const list = async () => await (await fetch(web.url + '/overview')).json() as { tasks: Row[]; history: History[] }
  const row = async (task: string) => (await list()).tasks.find(x => x.task === task)!
  const press = async (task: string, action = 'close') => {
    const { revision, look } = await row(task)
    return { task, revision, look, do: action }
  }
  return { ...f, agent, web, post, list, row, press }
}

test('a person can close a plain request once, undo it later and ignore stale presses', async t => {
  const f = await page(t), { task } = addTask(f.profile(), 'Raise the shade')
  const close = await f.press(task)
  assert.equal((await f.post(close)).ok, true)
  assert.equal((await f.post(close)).replayed, true)
  const view = await f.list()
  assert.equal(view.tasks[0]!.state, 'Cancelled')
  assert.equal(view.history.length, 1)
  assert.equal(view.history[0]!.outcome, 'closed')
  assert.ok(view.history[0]!.restore)
  assert.equal((await f.agent('next')).nothing, true)
  assert.equal((await f.post({ do: 'restore', task, ...view.history[0]!.restore })).ok, true)
  assert.equal((await f.row(task)).state, 'Not started')
  assert.equal((await f.post({ ...close, words: 'An older tab' })).ok, false)
  assert.equal((await f.post(close)).replayed, true)
  assert.deepEqual((await f.list()).history.map(h => h.outcome), ['restored', 'closed'])
  assert.equal((await f.agent('next')).task, task)
  assert.equal((await f.post(await f.press(task))).ok, true)
  assert.equal((await f.list()).history.filter(h => h.restore).length, 1)
})

test('restoring an unanswered task keeps the original card, both files and the ability to answer', async t => {
  const f = await page(t)
  const { task, look } = await f.agent('submit', { title: 'Water', before: 'p1.png', after: 'p2.png' })
  const before = f.see().waiting[0]!
  assert.equal((await f.post(await f.press(task))).ok, true)
  assert.equal(f.see().waiting.length, 0)
  assert.equal((await f.post({ do: 'accept', look })).ok, false)
  assert.equal((await f.post(await f.press(task, 'restore'))).ok, true)
  const after = f.see().waiting[0]!
  assert.equal(after.look, look)
  assert.deepEqual([after.before, after.after], [before.before, before.after])
  assert.equal((await f.post({ do: 'return', look, words: 'More ripples' })).ok, true)
  assert.equal((await f.agent('next')).personSaid, 'More ripples')
})

test('one group of fifty closes reports the exact item changed in another tab', async t => {
  const f = await page(t), p = f.profile()
  for (let i = 0; i < 50; i++) addTask(p, 'Tree ' + i)
  const items = (await f.list()).tasks.map(({ task, revision }) => ({ task, revision, do: 'close' }))
  const stale = items[10]!.task
  assert.equal((await f.post({ do: 'say', task: stale, words: 'Save this one' })).ok, true)
  const body = { do: 'batch', items }
  assert.deepEqual((await f.post(body)).failed, [stale])
  assert.deepEqual((await f.post(body)).failed, [stale])
  assert.equal((await f.list()).history.length, 49)
  assert.equal((await f.agent('next')).task, stale)
})

test('a signed page binds closing and restoring to this task, revision, picture and decision', async t => {
  const f = await page(t), path = join(f.parent, 'close.key')
  createKey(f.profile(), path, createExecutionContext())
  const { task, look } = await f.agent('submit', { title: 'Pier', after: 'p1.png' })
  const original = f.see().waiting[0]!
  const signed = (token: string, action: 'close' | 'restore') => sign(null, Buffer.from(signedText(token, action, '', [], {})), readFileSync(path)).toString('base64url')
  const action = await f.press(task)
  assert.equal(action.look, look)
  assert.equal((await f.post(action)).ok, false)
  const signature = signed(original.taskToken!, 'close')
  assert.equal((await f.post({ ...action, signature, words: 'Different' })).ok, false)
  assert.equal((await f.post({ ...action, signature })).ok, true)
  const restore = await f.press(task, 'restore')
  assert.equal((await f.post({ ...restore, signature })).ok, false)
  const key = (await f.row(task)).token!
  assert.equal((await f.post({ ...restore, signature: signed(key, 'restore') })).ok, true)
  assert.equal(f.see().waiting[0]!.look, look)
})

test('a replacement wins against an outdated close even at the same native revision', async t => {
  const f = await page(t)
  const sent = await f.agent('submit', { title: 'Windows', after: 'p1.png' })
  const stale = await f.press(sent.task)
  const next = await f.agent('submit', { task: sent.task, after: 'p3.png' })
  assert.equal((await f.post(stale)).ok, false)
  assert.equal(f.see().waiting[0]!.look, next.look)
  const close = await f.press(sent.task)
  const pair = await Promise.all([f.post(close), f.post({ do: 'accept', look: next.look })])
  assert.equal(pair.filter(a => a.ok).length, 1)
  assert.equal(f.see().waiting.length, 0)
})
