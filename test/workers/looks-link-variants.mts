// Two project folders. Each frame goes straight to the host in this process.
import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { sha } from '../../src/workers/core.mjs'
import { answer } from '../../src/workers/link-host.mjs'
import { fits, line } from '../../src/workers/link-protocol.mjs'
import { farRun, handIn } from '../../src/workers/look-far.mjs'
import { pier } from '../../src/workers/look-fixture.mjs'
import { sound } from '../../src/workers/look-sound-fixture.mjs'
import { card } from '../../src/workers/look.mjs'
import { actor } from './fixture.mts'
import { ready, type Any } from './looks-setup.mts'

async function pair(t: TestContext) {
  const f = await ready(t), root = join(f.parent, 'second'), file = join(f.parent, 'grant.json')
  const link = { alias: 'studio', project: f.config.projectId as string, shared: [] }
  const grant = { enabled: true, project: link.project, root: f.root, ...actor(), name: 'studio', access: 'work', look: true }
  const permit = (change: object = {}) => writeFileSync(file, JSON.stringify({ ...grant, ...change }))
  permit()
  mkdirSync(root)
  const client = { kind: 'codex', session: 'artist' }
  const calls: Any[] = [], replies: object[] = []
  let lose = false
  const send = async (_: string, frame: string) => {
    const call = JSON.parse(frame) as Any
    calls.push(call)
    const result = await answer(file, frame)
    replies.push(result)
    if (lose && call.action === 'submit') { lose = false; throw new Error('Reply lost') }
    return line(result)
  }
  const run = farRun('codex', root, link, send)
  const go = (action: string, input: Record<string, unknown>) => run(client.session, action, input, {}) as Promise<Any>
  const raw = async (action: string, input: object) => JSON.parse(await send(link.alias, line({ v: 1, project: link.project, client, action, input }))) as Any
  const save = (name: string, data: Buffer) => { const path = join(root, name); writeFileSync(path, data); return path }
  type FileRef = { mime: string; digest: string }
  const saved = (id: string): { before?: FileRef; after?: FileRef; answer?: object; variants?: { name: string; media: FileRef }[] } | undefined =>
    coordinate(f.profile(), false, createExecutionContext(), (db: import('node:sqlite').DatabaseSync) => card(db, id))
  const checkSize = () => {
    for (const reply of replies) assert.ok(fits(reply) && Buffer.byteLength(line(reply)) <= 2048)
  }
  return { ...f, calls, go, raw, save, saved, permit, checkSize, loseReply: () => { lose = true } }
}

test('four linked images keep their names and order through a lost reply and a later retry', async t => {
  const f = await pair(t)
  const images = [pier({}, 96, 54), pier({ fog: true }, 96, 54), pier({ lamp: 'warm' }, 96, 54), pier({ boat: true }, 96, 54)]
  const variants = images.map((bytes, i) => ({ name: i + '桟"\\'.repeat(13), file: f.save('private-' + i + '.png', bytes) }))
  const input = { title: 'Light at the pier', variants }
  f.loseReply()
  const sent = await f.go('submit', input)
  assert.equal(sent.ok, true, JSON.stringify(sent))
  assert.equal(sent.replayed, true)
  const copy = f.saved(sent.look)
  assert.deepEqual(copy?.variants?.map(v => [v.name, v.media.digest]), variants.map((v, i) => [v.name, sha(images[i]!)]))
  assert.equal(copy?.after, undefined)
  assert.equal(copy?.before, undefined)
  assert.deepEqual(readdirSync(join(f.root, '.nomera-shift', 'looks', 'incoming')), [])
  assert.equal(f.calls.filter(c => c.input.data).length, 4)
  assert.ok(!JSON.stringify(f.calls).includes('private-'))
  const submitted = f.calls.filter(c => c.action === 'submit')
  assert.equal(submitted.length, 2)
  assert.deepEqual(submitted[0], submitted[1])
  const original = submitted[0]!.input
  const later = original.variants.map((v: Any) => ({ name: v.name, media: { ...v.media, saved: v.media.saved + 100, touched: v.media.touched + 100 } }))
  const repeat = await f.raw('submit', { ...original, variants: later })
  assert.deepEqual([repeat.replayed, repeat.look], [true, sent.look])
  const [a, b, ...rest] = later
  for (const changed of [[b, a, ...rest], [{ ...a, name: 'Renamed' }, b, ...rest], [{ ...a, media: b.media }, b, ...rest]]) {
    const r = await f.raw('submit', { ...original, variants: changed })
    assert.equal(r.error.code, 'REQUEST_CONFLICT')
  }
  assert.equal((await f.go('show', { look: sent.look })).ok, true)
  assert.equal(f.see().waiting.length, 1)
  f.checkSize()
})

test('linked audio travels both as before and after and as a separate choice of sounds', async t => {
  const f = await pair(t), a = sound(1), b = sound(2)
  const before = f.save('first.wav', a), after = f.save('second.wav', b)
  const pairResult = await f.go('submit', { title: 'Quieter brush', before, after })
  assert.equal(pairResult.ok, true, JSON.stringify(pairResult))
  const copy = f.saved(pairResult.look)
  assert.deepEqual([copy?.before?.digest, copy?.after?.digest], [sha(a), sha(b)])
  assert.deepEqual([copy?.before?.mime, copy?.after?.mime], ['audio/wav', 'audio/wav'])
  const at = f.calls.length
  const variants = [{ name: 'Soft', file: before }, { name: 'Sharp', file: after }]
  const pick = await f.go('send', { title: 'Choose a brush', variants })
  assert.equal(pick.ok, true, JSON.stringify(pick))
  assert.equal(f.calls.slice(at).some(c => c.input.data), false)
  const choices = f.saved(pick.look)?.variants
  assert.deepEqual(choices?.map(v => [v.name, v.media.mime]), [['Soft', 'audio/wav'], ['Sharp', 'audio/wav']])
  assert.deepEqual(choices?.map(v => readFileSync(join(f.root, '.nomera-shift', 'looks', v.media.digest))), [a, b])
  assert.equal(f.see().waiting.length, 2)
  for (const action of ['accept', 'return', 'rule']) {
    assert.equal((await f.go(action, { look: pick.look })).error.code, 'PERSON_ONLY')
    assert.equal((await f.raw(action, { look: pick.look })).error.code, 'LINK_INVALID_REQUEST')
  }
  assert.equal(f.saved(pick.look)?.answer, undefined)
  f.checkSize()
})

test('invalid variants are refused before opening or transferring even the first file', async t => {
  const f = await pair(t), file = 'does-not-exist.png', a = { name: 'A', file }, b = { name: 'B', file }
  const offer = (variants: unknown, more: object = {}) => f.go('submit', { title: 'Pier', variants, ...more })
  for (const variants of [[], [a], [a, b, { ...a, name: 'C' }, { ...a, name: 'D' }, { ...a, name: 'E' }],
    [a, { ...b, name: ' a ' }], [a, { ...b, name: '  ' }], [a, { ...b, name: 'x'.repeat(41) }],
    [a, { ...b, file: '' }], [a, { ...b, media: {} }], [a, { ...b, file: { sha256: '1'.repeat(64) } }]]) {
    assert.equal((await offer(variants)).error.code, 'INVALID_INPUT')
  }
  for (const more of [{ before: file }, { after: file }, { unseen: 'Listen' }, { points: ['Lamp'] }])
    assert.equal((await offer([a, b], more)).error.code, 'CHECK_VARIANTS')
  assert.equal((await offer([a, b], { choice: 'accept' })).error.code, 'INVALID_INPUT')
  assert.equal(f.calls.length, 0)
  const invalid = await handIn(async () => assert.fail('Unexpected transfer'), { request: '*', title: 'Pier', variants: [a, b] }, { root: f.root }) as Any
  assert.equal(invalid.error.code, 'INVALID_INPUT')
  const outside = join(f.parent, 'outside.wav')
  writeFileSync(outside, sound(1))
  assert.equal((await offer([{ ...a, file: outside }, b])).error.code, 'PICTURE_OUTSIDE_PROJECT')
  assert.equal(f.calls.length, 0)
})

test('the host checks the grant, original bytes and type of every alternative', async t => {
  const f = await pair(t), audio = sound(1), image = pier({}, 96, 54)
  const a = { name: 'A', file: f.save('a.wav', audio) }, b = { name: 'B', file: f.save('b.png', image) }
  const offer = (input: object) => f.go('submit', { title: 'Harbour', ...input })
  f.permit({ access: 'read' })
  assert.equal((await offer({ variants: [a, b] })).error.code, 'LINK_READ_ONLY')
  f.permit({ look: false })
  assert.equal((await offer({ variants: [a, b] })).error.code, 'LINK_LOOKS_DISABLED')
  f.permit()
  assert.equal((await offer({ variants: [a, b] })).error.code, 'MIXED_MEDIA')
  assert.equal((await offer({ before: a.file, after: b.file })).error.code, 'MIXED_MEDIA')
  assert.equal((await offer({ variants: [a, { ...b, file: a.file }] })).error.code, 'SAME_VARIANT')

  const bad = Buffer.from('words instead of sound'), id = sha(bad)
  const broken = { name: 'Broken', file: f.save('bad.wav', bad) }
  const count = f.calls.length
  assert.equal((await offer({ variants: [broken, a] })).error.code, 'NOT_A_PICTURE')
  assert.equal(f.calls.length, count)
  const missing = { name: 'B', media: { sha256: id, saved: 0, touched: 0 } }
  const good = { name: 'A', media: { sha256: sha(audio), saved: 0, touched: 0 } }
  const raw = (second: object) => f.raw('submit', { request: 'pair', title: 'Harbour', variants: [good, second] })
  assert.equal((await raw({ ...missing, file: 'b.wav' })).error.code, 'INVALID_INPUT')
  assert.equal((await raw({ ...missing, name: 'a' })).error.code, 'INVALID_INPUT')
  assert.equal((await raw(missing)).error.code, 'PICTURE_NOT_SENT')
  assert.equal((await f.raw('picture', { sha256: id, bytes: bad.length, data: bad.toString('base64') })).ok, true)
  assert.equal((await raw(missing)).error.code, 'NOT_A_PICTURE')
  assert.equal((await f.raw('picture', { get: sha(audio) })).ok, false)
  assert.equal(f.see().waiting.length, 0)
  f.checkSize()
})
