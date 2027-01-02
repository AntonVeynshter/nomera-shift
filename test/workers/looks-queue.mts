import assert from 'node:assert/strict'
import { randomUUID, sign } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { Script } from 'node:vm'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { createKey, signedText } from '../../src/workers/look-key.mjs'
import { openPage } from '../../src/workers/look-app.mjs'
import { countdowns } from '../../src/workers/look-queue.mjs'
import { page } from '../../src/workers/look-view.mjs'
import { ready } from './looks-setup.mts'

test('undo, immediate send and page exit settle only the intended actions once', () => {
  let now = 0
  const queue = countdowns(() => now)
  const ended: string[] = [], ticks = new Map<string, number>()
  const add = (name: string) => queue.add(name, (n: number) => ticks.set(name, n), (how: string) => ended.push(name + ' ' + how))
  assert.ok(add('first'))
  assert.ok(!add('first'))
  now = 3500
  assert.ok(add('second'))
  assert.ok(add('batch'))
  assert.equal(queue.last(), 'batch')
  queue.finish('batch', 'undo')
  queue.finish('batch', 'send')
  now = 7999
  queue.tick()
  assert.equal(ticks.get('first'), 1)
  assert.equal(ticks.get('second'), 4)
  assert.deepEqual(ended, ['batch undo'])
  now++
  queue.tick()
  assert.deepEqual(ended, ['batch undo', 'first send'])
  assert.ok(add('third'))
  queue.finish('third', 'send')
  for (let n = 0; n < 50; n++) assert.ok(add('close-' + n))
  queue.flush('send')
  queue.flush('send')
  queue.tick()
  assert.deepEqual(ended.slice(2, 4), ['third send', 'second send'])
  assert.equal(new Set(ended).size, 54)
  assert.equal(ended.length, 54)
  assert.ok(add('last'))
  queue.flush('offline')
  now += 9000
  queue.tick()
  assert.equal(ended.at(-1), 'last offline')
  assert.equal(queue.last(), undefined)
  assert.ok(add('boundary'))
  now += 8000
  queue.finish('boundary', 'undo')
  assert.equal(ended.at(-1), 'boundary send')
  const html = page('nonce')
  assert.ok(!html.includes('undo-answer'))
  assert.match(html, /id="outbox"/)
  assert.match(html, /id="recovery"/)
  new Script(html.split('<script nonce="nonce">')[1]!.split('</script>')[0]!)
})

const post = (url: string, value: object, path = '/draft', extra = {}) => fetch(url + path, {
  method: 'POST', headers: { origin: new URL(url).origin, 'Content-Type': 'application/json', ...extra },
  body: JSON.stringify(value),
})
const list = async (url: string) => (await (await post(url, { action: 'list' })).json() as
  { items: { id: string; data: object }[] }).items

test('a stopped page recovers unsigned marks and decisions, without answering or trusting a past signature', async t => {
  const f = await ready(t), agent = await f.connect()
  const key = join(f.parent, 'draft-key.pem')
  createKey(f.profile(), key, createExecutionContext())
  const { task, look } = await agent('submit', { title: 'Desk', points: ['Legs', 'Top'], after: 'p1.png' })
  const first = await openPage(f.profile())
  f.beforeCleanup.add(first.close)
  const words = 'Keep the left edge', id = randomUUID()
  const marks = [{ x: 0.1, y: 0.35, w: 0.3, h: 0.2, words: 'Round this corner', point: 'Top' }]
  const review = { decisions: [{ point: 'Legs', good: true }, { point: 'Top', good: false, words: 'Less sharp' }] }
  const answer = { do: 'return', look, words, marks, review }
  const data = { ...answer, task }
  const save = { action: 'save', id, data }
  assert.equal((await post(first.url, save)).status, 200)
  assert.equal((await post(first.url, save)).status, 200)
  assert.equal((await post(first.url, { ...save, data: { ...data, words: 'different' } })).status, 400)
  assert.deepEqual(await list(first.url), [])
  assert.doesNotMatch(JSON.stringify(await agent('answers')), /left edge|corner|Less sharp/)
  first.close()
  await first.closed

  const second = await openPage(f.profile())
  f.beforeCleanup.add(second.close)
  const recovered = await list(second.url)
  assert.equal(recovered.length, 1)
  assert.deepEqual(recovered[0]!.data, data)
  const state = await (await fetch(second.url + '/state')).json() as { waiting: { look: string; token: string }[] }
  assert.equal(state.waiting[0]!.look, look)
  const header = { 'X-Shift-Draft': id }
  const rejected = await post(second.url, answer, '/do', header)
  assert.equal((await rejected.json() as { ok: boolean }).ok, false)
  assert.deepEqual(await list(second.url), recovered)
  const message = signedText(state.waiting[0]!.token, 'return', words, marks, review)
  const signature = sign(null, Buffer.from(message), readFileSync(key)).toString('base64url')
  const confirmed = await post(second.url, { ...answer, signature }, '/do', header)
  assert.equal((await confirmed.json() as { ok: boolean }).ok, true)
  assert.deepEqual(await list(second.url), [])
  assert.match(JSON.stringify(await agent('answers')), /left edge/)
})

test('drafts stay on the private page, exclude credentials and survive a different answer in another tab', async t => {
  const f = await ready(t), agent = await f.connect()
  const { task, look } = await agent('submit', { title: 'Shelf', after: 'p2.png' })
  const first = await openPage(f.profile())
  f.beforeCleanup.add(first.close)
  const data = { do: 'return', task, look, words: 'Move it left' }
  const id = randomUUID(), save = { id, action: 'save', data }
  assert.equal((await fetch(first.url + '/draft')).status, 404)
  assert.equal((await post(first.url, save, '/draft', { origin: 'https://example.invalid' })).status, 404)
  for (const bad of [{ signature: 'unsigned' }, { token: 'foreign' }, { words: 'password=abc' },
    { words: first.url }, { task: 'unknown' }, { marks: [{ x: 2 }] }])
    assert.equal((await post(first.url, { ...save, data: { ...data, ...bad } })).status, 400)
  const early = randomUUID()
  assert.ok((await post(first.url, { action: 'discard', id: early })).ok)
  assert.ok((await post(first.url, { ...save, id: early })).ok)
  assert.ok((await post(first.url, save)).ok)
  const other = await post(first.url, { do: 'accept', look }, '/do', { 'X-Shift-Draft': id })
  assert.equal((await other.json() as { ok: boolean }).ok, true)
  const second = await openPage(f.profile())
  f.beforeCleanup.add(second.close)
  const drafts = await list(second.url)
  assert.equal(drafts.length, 1)
  assert.deepEqual(drafts[0]!.data, data)
  assert.ok((await post(second.url, { action: 'discard', id })).ok)
  assert.deepEqual(await list(second.url), [])
})

test('derived task and rule drafts from separate tabs stay independent and never change either task or rules', async t => {
  const f = await ready(t), agent = await f.connect()
  const { task, look } = await agent('submit', { title: 'Steps', points: ['Width', 'Height'], after: 'p3.png' })
  const first = await openPage(f.profile()), next = await openPage(f.profile())
  f.beforeCleanup.add(first.close)
  f.beforeCleanup.add(next.close)
  const rule = { do: 'derive', task, look, kind: 'rule', words: 'Always keep a clear path', accept: true }
  const follow = { do: 'derive', task, look, kind: 'task', words: 'Raise the handrail', accept: false,
    review: { decisions: [{ good: true, point: 'Width' }] },
    marks: [{ x: 0.1, y: 0.1, w: 0.3, h: 0.3, words: 'Right here' }] }
  const old = randomUUID(), keep = randomUUID(), replacement = randomUUID()
  const save = (id: string, data: object, replaces?: string) => post(first.url, { action: 'save', id, data, replaces })
  assert.ok((await save(old, rule)).ok)
  assert.ok((await save(keep, follow)).ok)
  assert.equal((await list(next.url)).length, 2)
  const revised = { ...rule, words: 'Always keep the steps clear' }
  assert.ok((await save(replacement, revised, old)).ok)
  const recovered = await list(next.url)
  assert.equal(recovered.length, 2)
  assert.deepEqual(recovered.find(d => d.id === replacement)?.data, revised)
  assert.deepEqual(recovered.find(d => d.id === keep)?.data, follow)
  const state = await (await fetch(next.url + '/state')).json() as { waiting: { look: string }[]; rules: object[] }
  assert.equal(state.waiting[0]!.look, look)
  assert.equal(state.rules.length, 0)
  assert.doesNotMatch(JSON.stringify(await agent('list')), /handrail|clear path|Right here/)
})
