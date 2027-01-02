import assert from 'node:assert/strict'
import { sign } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { createKey, signedText } from '../../src/workers/look-key.mjs'
import { addTask } from '../../src/workers/look.mjs'
import { page } from './looks-close.mts'

type Detail = { related: {task: string}[]; origin?: {
  words: string[]; kept: string[]; before?: {src: string}; after?: {src: string}
} }
const detail = async (url: string, id: string) => await (await fetch(url + '/task?task=' + id)).json() as Detail
const state = async (url: string) => await (await fetch(url + '/state')).json() as {
  ruleToken?: string; rules: { id: string; text: string }[]
}

test('a linked task keeps words, both pictures and approved points after closing a returned task', async t => {
  const f = await page(t)
  const { task, look } = await f.agent('submit', { title: 'Beach', before: 'p1.png', after: 'p2.png', points: ['Clouds', 'Sea'] })
  const review = { decisions: [{ point: 'Clouds', good: true }, { point: 'Sea', good: false }] }
  assert.equal((await f.post({ do: 'return', look, words: 'Bigger waves', review })).ok, true)
  const item = { ...await f.press(task, 'derive'), kind: 'task', words: 'Add a wave', close: true }
  const made = await f.post(item)
  assert.ok(made.ok, made.say)
  const child = made.created!
  assert.equal((await f.post(item)).created, child)
  assert.equal((await f.list()).tasks.length, 2)
  assert.equal((await f.row(task)).state, 'Cancelled')
  const d = await detail(f.web.url, child)
  assert.deepEqual(d.origin?.kept, ['Clouds'])
  assert.deepEqual(d.origin!.words, ['Bigger waves'])
  assert.ok(d.origin?.before && d.origin.after)
  for (const shot of [d.origin.before, d.origin.after]) assert.equal((await fetch(new URL(shot.src, f.web.url))).status, 200)
  assert.equal(d.related[0]?.task, task)
  assert.equal((await detail(f.web.url, task)).related[0]?.task, child)
  const next = await f.agent('next')
  assert.equal(next.task, child)
  assert.equal(next.fromTask, task)
  assert.ok(existsSync(next.originalBefore) && existsSync(next.originalAfter))
  assert.match(next.keep, /Clouds/)
  assert.ok(Buffer.byteLength(JSON.stringify(next)) <= 2048)
  await f.agent('submit', { task: child, after: 'p3.png' })
  assert.deepEqual(f.see().waiting[0]!.kept, ['Clouds'])
})

test('leaving the box clear keeps the old waiting card and gives two tabs the same new task', async t => {
  const f = await page(t), { task, look } = await f.agent('submit', { title: 'View', after: 'p1.png' })
  const act = { ...await f.press(task, 'derive'), kind: 'task', words: 'A new pier' }
  const [a, b] = await Promise.all([f.post(act), f.post(act)])
  assert.ok(a.ok && b.ok && a.created && a.created === b.created)
  assert.equal((await f.list()).tasks.length, 2)
  assert.equal(f.see().waiting[0]!.look, look)
  assert.equal((await f.post({ ...act, accept: true, close: true })).ok, false)
  assert.equal((await f.post({ do: 'accept', look })).ok, true)
  assert.equal((await f.post({ ...act, words: 'From an outdated copy' })).ok, false)
})

test('accepting and making a task leaves it independent after reopening and closing the original', async t => {
  const f = await page(t), { task, look } = await f.agent('submit', { title: 'Kites', after: 'p1.png' })
  const made = await f.post({ ...await f.press(task, 'derive'), kind: 'task', words: 'Strings', accept: true })
  assert.ok(made.ok, made.say)
  assert.equal(f.see().waiting.length, 0)
  assert.equal((await f.post({ do: 'reopen', look, words: 'Change the color' })).ok, true)
  assert.equal((await f.post(await f.press(task))).ok, true)
  assert.equal((await f.agent('next')).task, made.created)
})

test('the earlier follow-up action also survives a later change of mind', async t => {
  const f = await page(t), { task, look } = await f.agent('submit', { title: 'Path', after: 'p1.png' })
  assert.equal((await f.post({ do: 'accept', look, words: 'Add stones', review: { follow: true } })).ok, true)
  const child = (await f.list()).tasks.find(x => x.task !== task)!
  assert.equal((await f.post({ do: 'reopen', look, words: 'Change the path' })).ok, true)
  assert.equal((await f.post(await f.press(task))).ok, true)
  assert.equal((await f.agent('next')).task, child.task)
})

test('the page verifies both kinds of creation, the checkbox, direct rules and revocation', async t => {
  const f = await page(t), key = join(f.parent, 'convert.key')
  createKey(f.profile(), key, createExecutionContext())
  const { task } = addTask(f.profile(), 'Fold the maps')
  const token = (await f.row(task)).token!, words = 'Fold maps after use'
  const a = { ...await f.press(task, 'derive'), words, kind: 'rule', close: true }
  const signed = (token: string, verb: 'derive' | 'rule' | 'unrule', words: string, extra: object) =>
    sign(null, Buffer.from(signedText(token, verb, words, [], extra)), readFileSync(key)).toString('base64url')
  const signature = signed(token, 'derive', words, { kind: 'rule', close: true })
  assert.equal((await f.post(a)).ok, false)
  assert.equal((await f.post({ ...a, close: false, signature })).ok, false)
  assert.equal((await f.post({ ...a, kind: 'task', signature })).ok, false)
  assert.equal((await f.post({ ...a, signature })).ok, true)
  assert.equal((await f.post({ ...a, signature })).replayed, true)
  assert.equal((await f.row(task)).state, 'Cancelled')
  const { ruleToken, rules } = await state(f.web.url)
  assert.deepEqual(rules.map(r => r.text), [words])
  assert.ok((await f.agent('next')).rules.includes(words))
  const id = rules[0]!.id
  assert.equal((await f.post({ do: 'unrule', id })).ok, false)
  assert.equal((await f.post({ do: 'unrule', id, signature: signed(ruleToken!, 'unrule', '', { id }) })).ok, true)
  assert.equal((await f.post({ do: 'rule', words })).ok, false)
  assert.equal((await f.post({ do: 'rule', words, signature: signed(ruleToken!, 'rule', words, {}) })).ok, true)
  assert.equal((await state(f.web.url)).rules.length, 1)
})
