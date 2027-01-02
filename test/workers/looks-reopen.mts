import assert from 'node:assert/strict'
import { createPrivateKey, sign } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { openPage } from '../../src/workers/look-app.mjs'
import type { DatabaseSync } from 'node:sqlite'
import { createKey, signer, token } from '../../src/workers/look-key.mjs'
import { sound } from '../../src/workers/look-sound-fixture.mjs'
import { card, reopen } from '../../src/workers/look.mjs'
import { ready } from './looks-setup.mts'

type TaskDetail = { attempts: { look: string; after?: { src: string }; reopen?: {look:string}; reopened?: {words:string} }[] }

async function project(t: TestContext) {
  const f = await ready(t), agent = await f.connect()
  const web = await openPage(f.profile()), { origin, hostname } = new URL(web.url)
  f.beforeCleanup.add(web.close)
  assert.equal(hostname, '127.0.0.1')
  const post = async (body: object) => {
    const response = await fetch(web.url + '/do', {
      method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body), redirect: 'error',
    })
    assert.equal(response.status, 200)
    return await response.json() as { ok: boolean; say?: string }
  }
  const detail = async (task: string) => {
    const response = await fetch(web.url + '/task?task=' + encodeURIComponent(task), { redirect: 'error' })
    assert.equal(response.status, 200)
    return await response.json() as TaskDetail
  }
  const saved = (look: string) => coordinate(f.profile(), false, createExecutionContext(), (db: DatabaseSync) => card(db, look)!)
  const count = (task: string) => coordinate(f.profile(), false, createExecutionContext(), (db: DatabaseSync) =>
    db.prepare("SELECT seq FROM events WHERE task_id=? AND operation='reopen'").all(task).length)
  const state = (task: string) => coordinate(f.profile(), false, createExecutionContext(), (db: DatabaseSync) =>
    db.prepare('SELECT state FROM task_meta WHERE task_id=?').get(task)?.state)
  return { ...f, agent, post, saved, count, state, detail }
}

test('reopening keeps the acceptance intact and returns the same task to its agent once', async t => {
  const f = await project(t)
  const { task, look } = await f.agent('submit', { title: 'Pier at dusk', after: 'p1.png' })
  assert.equal((await f.post({ do: 'accept', look })).ok, true)
  const original = f.saved(look)
  assert.ok(original.answer)
  assert.equal(original.answer.choice, 'accept')
  assert.equal(f.state(task), 'completed')
  assert.equal((await f.detail(task)).attempts[0]?.reopen?.look, look)
  const words = 'The boat still needs a light', input = { look, words }
  assert.equal(reopen(f.profile(), input).state, 'sent back')
  const first = f.saved(look)
  assert.deepEqual(first.answer, original.answer)
  assert.ok(first.reopened)
  assert.equal(first.reopened.words, words)
  assert.equal(first.reopened.by, original.answer.by)
  assert.equal(first.reopened.signed, false)
  assert.ok(first.reopened.at >= original.answer.at)
  assert.equal(f.state(task), 'open')
  assert.equal(f.see().waiting.length, 0)
  assert.equal((await f.post({ do: 'reopen', ...input })).ok, true)
  assert.equal((await f.post({ do: 'reopen', look, words: 'Move the boat' })).ok, false)
  assert.equal((await f.post({ do: 'accept', look })).ok, false)
  assert.deepEqual(f.saved(look), first)
  const shown = await f.agent('show', { look })
  assert.deepEqual([shown.state, shown.words], ['sent back', words])
  assert.equal(f.count(task), 1)

  const next = await f.agent('next')
  assert.equal(next.task, task)
  assert.ok(next.personSaid.includes(words), JSON.stringify(next))
  const changed = await f.agent('submit', { task, after: 'p2.png' })
  assert.equal(changed.attempt, 2, JSON.stringify(changed))
  assert.equal(changed.task, task)
  assert.notEqual(changed.look, look)
  assert.equal((await f.post({ do: 'reopen', ...input })).ok, false)
  assert.equal(f.state(task), 'awaiting_author')
  assert.equal((await f.post({ do: 'accept', look: changed.look })).ok, true)
  assert.equal((await f.post({ do: 'reopen', look, words: 'Change the old version' })).ok, false)
  assert.equal(f.state(task), 'completed')
  assert.equal(f.count(task), 1)
  const page = await f.detail(task)
  assert.deepEqual(page.attempts.map(a => a.look).sort(), [look, changed.look].sort())
  assert.ok(page.attempts.find(a => a.look === look)?.after?.src.endsWith(original.after!.digest))
  assert.deepEqual(f.saved(look).answer, original.answer)
  assert.deepEqual(f.saved(look).reopened, first.reopened)
  assert.equal(page.attempts.find(a => a.look === look)?.reopened?.words, words)
  assert.equal(page.attempts.find(a => a.look === look)?.reopen, undefined)
  assert.equal(page.attempts.find(a => a.look === changed.look)?.reopen?.look, changed.look)
})

test('only the person may reopen an accepted result, with a reason', async t => {
  const f = await project(t)
  const { task, look } = await f.agent('submit', { title: 'Pier', after: 'p1.png' })
  const words = 'Adjust the lamp'
  const request = { do: 'reopen', look, words }
  assert.equal((await f.post(request)).ok, false)
  assert.equal((await f.post({ do: 'return', look, words })).ok, true)
  assert.equal((await f.post(request)).ok, false)
  await f.agent('next')
  const replacement = await f.agent('submit', { task, after: 'p2.png' })
  assert.equal((await f.post({ do: 'accept', look: replacement.look })).ok, true)
  assert.equal((await f.post(request)).ok, false)
  const input = { look: replacement.look, words }
  for (const result of [await f.agent('reopen', input), await f.call('look', 'reopen', input, f.fox)]) {
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'PERSON_ONLY')
  }
  for (const invalid of [undefined, '', '  ', 'a'.repeat(501)])
    assert.equal((await f.post({ do: 'reopen', look: input.look, words: invalid })).ok, false)
  assert.throws(() => reopen(f.profile(), { ...input, words: ' ' }))
  assert.equal(f.saved(look).reopened, undefined)
  assert.equal(f.saved(input.look).reopened, undefined)
  assert.equal(f.state(task), 'completed')
  assert.equal(f.count(task), 0)
})

test('two competing reasons save one complete explanation and one reopening', async t => {
  const f = await project(t)
  const { task, look } = await f.agent('submit', { title: 'Light', after: 'p3.png' })
  assert.equal((await f.post({ do: 'accept', look })).ok, true)
  const a = 'A' + '燈'.repeat(499), b = 'B' + '燈'.repeat(499)
  const send = (words: string) => f.post({ do: 'reopen', look, words })
  const [left, right] = await Promise.all([send(a), send(b)])
  assert.notEqual(left.ok, right.ok)
  const winner = left.ok ? a : b
  assert.equal((await send(winner)).ok, true)
  assert.equal(f.saved(look).reopened?.words, winner)
  assert.equal(f.count(task), 1)
  assert.equal(f.state(task), 'open')
  const next = await f.agent('next')
  assert.equal(next.task, task)
  assert.ok(next.personSaid.includes(winner.slice(0, 25)))
  assert.ok(Buffer.byteLength(JSON.stringify(next)) <= 2048)
})

test('a signed acceptance cannot reopen the same look even with identical words', async t => {
  const f = await project(t), p = f.profile()
  const { file } = createKey(p, join(f.parent, 'owner.pem'), createExecutionContext())
  const privateKey = createPrivateKey(readFileSync(file))
  const key = coordinate(p, false, createExecutionContext(), (db: DatabaseSync) => signer(db, p)!)
  writeFileSync(join(f.root, 'brush.wav'), sound(1))
  const { look, task } = await f.agent('submit', { title: 'Brush', after: 'brush.wav' })
  const words = 'Listen to the second brush'
  const signature = (action: string, id = look) =>
    sign(null, Buffer.from(JSON.stringify([token(p, key, id), action, words])), privateKey).toString('base64url')
  const accepted = signature('accept'), signed = signature('reopen')
  assert.equal((await f.post({ do: 'accept', look, words, signature: accepted })).ok, true)
  const input = { do: 'reopen', look, words }
  assert.throws(() => reopen(p, { look, words }))
  for (const extra of [{}, { signature: accepted }, { signature: signature('return') },
    { signature: signature('reopen', 'look-0000000000000000') }, { signature: signed, words: 'Changed' }])
    assert.equal((await f.post({ ...input, ...extra })).ok, false)
  assert.equal(f.state(task), 'completed')
  assert.equal(f.count(task), 0)
  assert.equal((await f.post({ ...input, signature: signed })).ok, true)
  assert.equal((await f.post({ ...input, signature: signed })).ok, true)
  assert.equal((await f.post(input)).ok, false)
  assert.equal(f.saved(look).answer?.signature, accepted)
  const reopened = f.saved(look).reopened
  assert.ok(reopened?.signed)
  assert.equal(reopened.signature, signed)
  assert.equal(reopened.words, words)
  assert.equal(f.count(task), 1)
  assert.equal(f.state(task), 'open')
})

test('reopening reconsiders the last submission while preserving earlier partial approval', async t => {
  const f = await project(t)
  const { task, look } = await f.agent('submit', { title: 'Pier', points: ['Lamp', 'Boat'], after: 'p1.png' })
  const review = { decisions: [{ point: 'Lamp', good: true }, { point: 'Boat', good: false }] }
  assert.equal((await f.post({ do: 'return', look, review })).ok, true)
  await f.agent('next')
  const second = await f.agent('submit', { task, after: 'p2.png' })
  const approved = { decisions: [{ point: 'Boat', good: true }] }
  assert.equal((await f.post({ do: 'accept', look: second.look, review: approved })).ok, true)
  const words = 'Move the boat away from the pier'
  assert.equal((await f.post({ do: 'reopen', look: second.look, words })).ok, true)
  const other = await f.connect(f.owl)
  assert.equal((await other('show', { look: second.look })).ok, false)
  assert.doesNotMatch(JSON.stringify(await other('answers')), /Move the boat/)
  assert.match(JSON.stringify(await f.agent('answers')), /Move the boat/)
  await f.agent('next')
  const third = await f.agent('submit', { task, after: 'p3.png' })
  assert.deepEqual(f.saved(third.look).kept, ['Lamp'])
  assert.deepEqual(f.saved(third.look).points, ['Boat'])
  assert.equal(f.see().waiting[0]?.lastWords, words)
  assert.equal((await f.post({ do: 'accept', look: third.look, review: approved })).ok, true)
})
