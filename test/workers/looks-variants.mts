import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createPrivateKey, sign } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { answer } from '../../src/workers/look.mjs'
import { openPage, savePage } from '../../src/workers/look-app.mjs'
import { createKey, signedText } from '../../src/workers/look-key.mjs'
import { sound } from '../../src/workers/look-sound-fixture.mjs'
import { ready, dot, type Any } from './looks-setup.mts'

const names = ['Gold', 'Rose', 'Night', 'Blue']
const variants = names.map((name, i) => ({ name, file: 'p' + i + '.png' }))
const note = { x: 0, y: 0, w: 0, h: 0, t: 0.235, words: '[After] Lower this sound' }
async function setup(t: TestContext) {
  const f = await ready(t), agent = await f.connect()
  const web = await openPage(f.profile()), origin = new URL(web.url).origin
  f.beforeCleanup.add(web.close)
  const get = async (path: string) => await (await fetch(web.url + path)).json() as Any
  const post = async (body: object) => await (await fetch(web.url + '/do', { method: 'POST',
    headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify(body) })).json() as Any
  const sounds = ['Dry', 'Soft', 'Closer'].map((name, i) => {
    const file = 'effect' + i + '.wav'
    writeFileSync(join(f.root, file), sound(i + 1))
    return { name, file }
  })
  return { ...f, agent, web, origin, get, post, sounds }
}

test('the owner chooses a named option once, with a note in history and the private agent reply', async t => {
  const { agent, connect, owl, get, post, cli } = await setup(t)
  const input = { title: 'Choose a sky', variants }
  const sent = await agent('submit', input)
  assert.equal(sent.ok, true, JSON.stringify(sent))
  assert.equal((await agent('submit', input)).look, sent.look)
  assert.deepEqual((await get('/state')).waiting[0].variants.map((v: Any) => v.name), names)
  const body = { do: 'accept', look: sent.look, words: 'Use it for dusk' }
  assert.equal((await post(body)).ok, false)
  assert.equal((await post({ ...body, review: { variant: 'Missing' } })).ok, false)
  const selected = { ...body, review: { variant: 'Blue' } }
  assert.equal((await agent('accept', selected)).ok, false)
  assert.equal((await post({ ...selected, do: 'return' })).ok, false)
  const results = await Promise.all([post(selected), post({ ...body, review: { variant: 'Rose' } })])
  assert.equal(results.filter(r => r.ok).length, 1)
  const chosen = results[0]!.ok ? 'Blue' : 'Rose'
  assert.equal((await get('/overview')).history[0].choice, chosen)
  const item = (await get('/task?task=' + sent.task)).attempts[0]
  assert.equal(item.choice, chosen)
  assert.equal(item.words, body.words)
  assert.equal(item.variants.length, 4)
  assert.equal((await agent('answers')).items[0].review.variant, chosen)
  assert.equal((await (await connect(owl))('answers')).items.length, 0)
  assert.equal((await cli(['task', 'show', sent.task])).task.state, 'completed')
})

test('incomplete, duplicated and mixed choices are refused, returning all leaves the task open', async t => {
  const { agent, sounds, get, post, cli, root } = await setup(t)
  for (const list of [[variants[0]], [...variants, { name: 'Fifth', file: 'p4.png' }],
    [variants[0], { name: 'GOLD', file: 'p2.png' }], [variants[0], { name: 'Other', file: 'p0.png' }],
    [variants[0], sounds[0]], [variants[0], { name: 'x'.repeat(41), file: 'p1.png' }]]) {
    assert.equal((await agent('submit', { title: 'Bad', variants: list })).ok, false)
  }
  assert.equal((await get('/state')).waiting.length, 0)
  const sent = await agent('submit', { title: 'Sky', variants: variants.slice(0, 2) })
  assert.equal((await post({ do: 'return', look: sent.look, words: 'Try both again' })).ok, true)
  assert.equal((await cli(['task', 'show', sent.task])).task.state, 'open')
  await agent('next')
  // This pair represents new work made after the return, even on a busy machine.
  for (const i of [2, 3]) writeFileSync(join(root, variants[i]!.file), dot(i * 40))
  const next = await agent('submit', { task: sent.task, variants: variants.slice(2) })
  assert.equal(next.ok, true, JSON.stringify(next))
  assert.equal(next.attempt, 2)
  assert.equal((await post({ do: 'accept', look: next.look, review: { variant: 'Night' } })).ok, true)
})

test('the signed message includes the exact choice and words', async t => {
  const { agent, profile, parent, see } = await setup(t)
  const sent = await agent('submit', { title: 'Sky', variants })
  const { file } = createKey(profile(), join(parent, 'sign.pem'), createExecutionContext())
  const token = see().waiting[0]!.token!, key = createPrivateKey(readFileSync(file))
  const review = { variant: 'Rose' }, words = 'Keep the clouds'
  const signature = sign(null, Buffer.from(signedText(token, 'accept', words, undefined, review)), key).toString('base64url')
  const pick = { look: sent.look, choice: 'accept' as const, words, signature, review }
  assert.throws(() => answer(profile(), { ...pick, review: { variant: 'Gold' } }, 'page'), /SIGNATURE_WRONG/)
  assert.equal(answer(profile(), pick, 'page').state, 'accepted')
})

test('time notes, byte ranges, offline copies and the chosen recording survive the round trip', async t => {
  const { agent, origin, sounds, get, post, parent, profile } = await setup(t)
  const pair = await agent('submit', { title: 'Gravel', before: sounds[0]!.file, after: sounds[1]!.file })
  const group = await agent('submit', { title: 'Steps', variants: sounds })
  const state = await get('/state'), row = state.waiting.find((r: Any) => r.look === pair.look)
  assert.equal(row.before.audio, true)
  assert.equal(row.after.audio, true)
  const part = await fetch(origin + row.after.src, { headers: { range: 'bytes=12-51' } })
  assert.equal(part.status, 206)
  assert.equal(part.headers.get('content-type'), 'audio/wav')
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), sound(2).subarray(12, 52))
  const saved = join(parent, 'copy.html')
  assert.equal(savePage(profile(), saved), 2)
  assert.equal(readFileSync(saved, 'utf8').match(/data:audio\/wav;base64,/g)?.length, 5)
  assert.equal((await post({ do: 'return', look: pair.look, marks: [{ ...note, t: -1 }] })).ok, false)
  assert.equal((await post({ do: 'return', look: pair.look, marks: [note] })).ok, true)
  const next = await agent('next')
  assert.equal(next.marks[0].second, note.t)
  const marks = [{ ...note, words: '[Dry] First step' }]
  assert.equal((await post({ do: 'accept', look: group.look, review: { variant: 'Dry' }, marks })).ok, true)
  const details = await get('/task?task=' + group.task)
  assert.equal(details.attempts[0].choice, 'Dry')
  assert.deepEqual(details.attempts[0].marks, marks)
})

test('short send accepts named pairs without JSON and respects the CLI budget', async t => {
  const f = await ready(t)
  const result = execFileSync(process.execPath, [resolve('bin/nomera-shift.mjs'), 'look', 'send', 'Lighting',
    '--agent', 'Rowan', '--variant', 'First', 'p1.png', '--variant', 'Second', 'p2.png'],
  { cwd: f.root, encoding: 'utf8', windowsHide: true, timeout: 60000 })
  assert.ok(Buffer.byteLength(result) <= 2048)
  const sent = JSON.parse(result)
  assert.equal(sent.ok, true, result)
  assert.deepEqual(f.see().waiting[0]!.variants?.map((v: { name: string }) => v.name), ['First', 'Second'])
})
