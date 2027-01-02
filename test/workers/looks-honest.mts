import assert from 'node:assert/strict'
import { copyFileSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { deflateSync, inflateSync } from 'node:zlib'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { hook } from '../../src/workers/client.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { addTask, answer } from '../../src/workers/look.mjs'
import { compare, doubtful, opens, pixels } from '../../src/workers/look-check.mjs'
import { editedPaths, editing } from '../../src/workers/look-honest.mjs'
import { pier, png } from '../../src/workers/look-fixture.mjs'
import { dot, ready } from './looks-setup.mts'

const minutes = (n: number) => new Date(Date.now() + n * 60000)
// The same pixels written by another program: other compression and a time stamp.
function resaved(b: Buffer) {
  const at = b.indexOf('IDAT') - 4, size = b.readUInt32BE(at), body = deflateSync(inflateSync(b.subarray(at + 8, at + 8 + size)), { level: 1 })
  const chunk = (type: string, data: Buffer) => { const n = Buffer.alloc(4); n.writeUInt32BE(data.length); return Buffer.concat([n, Buffer.from(type), data, Buffer.alloc(4)]) }
  return Buffer.concat([b.subarray(0, at), chunk('tIME', Buffer.alloc(7, 1)), chunk('IDAT', body), b.subarray(at + 12 + size)])
}

test('a picture with nothing new to see comes back at once, and says what to do', async t => {
  const { connect, root, profile } = await ready(t)
  const fox = await connect(), a = pier({}, 96, 54)
  writeFileSync(join(root, 'a.png'), a)
  writeFileSync(join(root, 'same.png'), resaved(a))
  writeFileSync(join(root, 'b.png'), pier({ lamp: 'cold' }, 96, 54))
  assert.notDeepEqual(readFileSync(join(root, 'same.png')), a)
  const no = await fox('submit', { title: 'Lamp', before: 'a.png', after: 'same.png' })
  assert.equal(no.error.code, 'SAME_PICTURE')
  assert.match(no.error.say, /unseen/)
  const sent = await fox('submit', { title: 'Lamp', before: 'a.png', after: 'b.png' })
  answer(profile(), { look: sent.look, choice: 'return', words: 'Warmer' }, 'page')
  // Exactly the picture that was sent back, now without the one before it.
  writeFileSync(join(root, 'b2.png'), resaved(readFileSync(join(root, 'b.png'))))
  assert.equal((await fox('submit', { task: sent.task, after: 'b2.png' })).error.code, 'PICTURE_WAS_SENT_BACK')
  const quiet = await fox('submit', { task: sent.task, before: 'b.png', after: 'b2.png', unseen: 'It loads twice as fast now' })
  assert.equal(quiet.ok, true, JSON.stringify(quiet))
})

test('a change nobody can see needs no picture, and the person reads why', async t => {
  const { connect, see, profile } = await ready(t)
  const fox = await connect()
  assert.equal((await fox('submit', { title: 'Quieter steps' })).error.code, 'PICTURE_NEEDED')
  const sent = await fox('submit', { title: 'Quieter steps', unseen: 'Steps are 6 dB lower. Walk to the lamp to hear it.' })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  assert.deepEqual([see().waiting[0]!.unseen, see().waiting[0]!.after], ['Steps are 6 dB lower. Walk to the lamp to hear it.', undefined])
  assert.equal(answer(profile(), { look: sent.look, choice: 'accept' }, 'page').state, 'accepted')
})

test('empty, cut off and unfinished files are refused, complete ones are not', async t => {
  const { connect, root } = await ready(t)
  const fox = await connect(), whole = pier({ lamp: 'warm' }, 96, 54)
  const code = async (name: string, bytes: Buffer) => { writeFileSync(join(root, name), bytes); return (await fox('submit', { title: name, new: true, after: name })).error?.code }
  assert.equal(await code('empty.png', Buffer.alloc(0)), 'PICTURE_EMPTY')
  assert.equal(await code('cut.png', whole.subarray(0, whole.length - 200)), 'PICTURE_BROKEN')
  assert.equal(await code('whole.png', whole), undefined)
  const box = (type: string, size: number) => { const b = Buffer.alloc(size); b.writeUInt32BE(size); b.write(type, 4); return b }
  const clip = Buffer.concat([box('ftyp', 24), box('mdat', 400), box('moov', 120)])
  assert.equal(await code('clip.mp4', clip), undefined)
  assert.equal(await code('cut.mp4', clip.subarray(0, 300)), 'PICTURE_BROKEN')
  assert.equal(await code('unfinished.mp4', clip.subarray(0, 424)), 'PICTURE_BROKEN')
  const jpeg = Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000ffda000c03010002110311003f00', 'hex'), Buffer.alloc(40, 7), Buffer.from('ffd9', 'hex')])
  assert.equal(await code('a.jpg', jpeg), undefined)
  assert.equal(await code('trailing.jpg', Buffer.concat([jpeg, Buffer.alloc(9)])), undefined)
  assert.equal(await code('cut.jpg', jpeg.subarray(0, 60)), 'PICTURE_BROKEN')
})

test('a picture from before the task, or before the last change of the work, is refused with the times', async t => {
  const { connect, root, parent, see, profile, fox: me } = await ready(t)
  const fox = await connect(), old = (name: string) => utimesSync(join(root, name), minutes(-9), minutes(-9))
  writeFileSync(join(root, 'old.png'), dot(91)); old('old.png')
  writeFileSync(join(root, 'moved.png'), dot(92))
  writeFileSync(join(root, 'lamp.ts'), 'light = 1')
  await sleep(2300)
  const { task } = addTask(profile(), 'Warmer lamp')
  assert.equal((await fox('next')).task, task)
  const no = await fox('submit', { task, after: 'old.png' })
  assert.equal(no.error.code, 'PICTURE_TOO_OLD')
  assert.match(no.error.say, /saved at \d\d:\d\d:\d\d, before you took this task at \d\d:\d\d:\d\d/)
  // A copy keeps its old time on some systems. That is no proof, so the person decides.
  copyFileSync(join(root, 'moved.png'), join(root, 'copy.png')); old('copy.png')
  const doubt = await fox('submit', { task, after: 'copy.png' })
  assert.equal(doubt.ok, true, JSON.stringify(doubt))
  assert.ok(see().waiting[0]!.doubts!.includes('The picture file is older than the work'))

  answer(profile(), { look: doubt.look, choice: 'return', words: 'Warmer' }, 'page')
  writeFileSync(join(root, 'first.png'), dot(93))
  await sleep(2300)
  const ctx = createExecutionContext(), change = (tool: string, input: object) => editing(profile(), me, editedPaths(tool, input as never), root, ctx)
  // Notes and tests do not change the picture. An edit that never happened does not count either.
  for (const file of ['STATE.md', 'test/lamp.ts', 'src/lamp.test.ts', 'run.log', '.claude/settings.json']) change('Write', { file_path: join(root, file) })
  change('Edit', { file_path: join(root, 'lamp.ts') })
  // Neither does a scratch file of the agent outside the project.
  mkdirSync(join(parent, 'scratch'))
  change('Write', { file_path: join(parent, 'scratch', 'a.py') })
  writeFileSync(join(parent, 'scratch', 'a.py'), 'x')
  assert.equal((await fox('submit', { task, after: 'first.png' })).ok, true)
  answer(profile(), { look: see().waiting[0]!.look, choice: 'return', words: 'Still warmer' }, 'page')
  change('Edit', { file_path: join(root, 'lamp.ts') })
  writeFileSync(join(root, 'lamp.ts'), 'light = 1.5')
  writeFileSync(join(root, 'second.png'), dot(94))
  await sleep(2300)
  change('apply_patch', { command: '*** Begin Patch\n*** Update File: lamp.ts\n@@\n-light = 1\n+light = 2\n*** End Patch' })
  writeFileSync(join(root, 'lamp.ts'), 'light = 2')
  const late = await fox('submit', { task, after: 'second.png' })
  assert.equal(late.error.code, 'PICTURE_BEFORE_LAST_CHANGE')
  assert.match(late.error.say, /but you changed lamp\.ts at/)
  assert.equal((await fox('submit', { task, after: 'second.png', unseen: 'Only the loading is faster' })).ok, true)
  // A repeated call is still the same submission, whatever was edited since.
  change('Edit', { file_path: join(root, 'lamp.ts') })
  assert.equal((await fox('submit', { task, after: 'second.png', unseen: 'Only the loading is faster' })).replayed, true)
})

test('work that began before the task was taken is not called old', async t => {
  const { connect, root, profile, see, fox: me } = await ready(t)
  const fox = await connect(), { task } = addTask(profile(), 'Warmer lamp')
  editing(profile(), me, [join(root, 'lamp.ts')], root, createExecutionContext())
  writeFileSync(join(root, 'lamp.ts'), 'light = 2')
  writeFileSync(join(root, 'early.png'), dot(95))
  await sleep(2300)
  assert.equal((await fox('next')).task, task)
  const sent = await fox('submit', { task, after: 'early.png' })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  assert.ok(see().waiting[0]!.doubts!.includes('The picture file is older than the work'))
})

test('honest orders of work are not refused, only remarked', async t => {
  const f = await ready(t), { root, profile, fox: me } = f, fox = await f.connect()
  let shade = 100
  const shot = (name: string) => writeFileSync(join(root, name), dot(shade++))
  const edit = (path: string) => {
    editing(profile(), me, [join(root, path)], root, createExecutionContext())
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), String(Math.random()))
  }
  // Two works one after the other, then small things around them, then both are shown.
  edit('src/lamp.ts'); shot('lamp.png'); await sleep(2300)
  edit('src/boat.ts'); shot('boat.png'); await sleep(2300)
  for (const path of ['.gitignore', 'package.json', 'CREDITS', 'Assets/lamp.png.meta']) edit(path)
  const lamp = await fox('submit', { title: 'Lamp', after: 'lamp.png' })
  assert.equal(lamp.ok, true, JSON.stringify(lamp))
  assert.ok(lamp.personAlsoReads.some((x: string) => / was changed after the picture$/.test(x)), JSON.stringify(lamp))
  const boat = await fox('submit', { title: 'Boat', after: 'boat.png' })
  assert.equal(boat.ok, true, JSON.stringify(boat))
  // Work in the engine leaves no trace here. The picture was taken right before the task was.
  addTask(profile(), 'Fog'); shot('fog.png'); await sleep(2300)
  const { task } = await fox('next'), fog = await fox('submit', { task, after: 'fog.png' })
  assert.equal(fog.ok, true, JSON.stringify(fog))
  // A better picture was ready before the person answered.
  await sleep(2300); shot('fog2.png'); await sleep(2300)
  answer(profile(), { look: fog.look, choice: 'return', words: 'More' }, 'page')
  await fox('next')
  assert.equal((await fox('submit', { task, after: 'fog.png' })).state, 'sent back')
  const better = await fox('submit', { task, after: 'fog2.png' })
  assert.equal(better.ok, true, JSON.stringify(better))
})

// Work in an engine is not seen here. The first file Shift sees after the picture may be a small thing beside it.
test('after work in the engine a later small edit is a line on the card, a picture from before the task stays refused', async t => {
  const f = await ready(t), { root, profile, fox: me } = f, fox = await f.connect(), { task } = addTask(profile(), 'Fog')
  const edit = (path: string, text: string) => { editing(profile(), me, [join(root, path)], root, createExecutionContext()); writeFileSync(join(root, path), text) }
  writeFileSync(join(root, 'early.png'), dot(120))
  await sleep(2300)
  await fox('next')
  await sleep(2300)
  writeFileSync(join(root, 'fog.png'), dot(121))
  await sleep(2300)
  edit('DefaultEngine.ini', 'a=1')
  // The task was taken after this one and the work began after it, so it cannot show the work.
  assert.equal((await fox('submit', { task, after: 'early.png' })).error.code, 'PICTURE_TOO_OLD')
  const sent = await fox('submit', { task, after: 'fog.png' })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  assert.ok(sent.personAlsoReads.includes('DefaultEngine.ini was changed after the picture'), JSON.stringify(sent))
  assert.ok(f.see().waiting[0]!.doubts!.includes('DefaultEngine.ini was changed after the picture'))
  // The same file before and after the picture is unfinished work.
  answer(profile(), { look: sent.look, choice: 'return', words: 'Less fog' }, 'page')
  await fox('next')
  edit('DefaultEngine.ini', 'a=2')
  writeFileSync(join(root, 'less.png'), dot(122))
  await sleep(2300)
  edit('DefaultEngine.ini', 'a=3')
  assert.equal((await fox('submit', { task, after: 'less.png' })).error.code, 'PICTURE_BEFORE_LAST_CHANGE')
})

test('a question of the person is answered with a note and the same picture, once', async t => {
  const f = await ready(t), fox = await f.connect(), sent = await fox('submit', { title: 'Lamp', after: 'p1.png', note: 'Night scene' })
  answer(f.profile(), { look: sent.look, choice: 'return', words: 'Which build is this?' }, 'page')
  await fox('next')
  const same = { task: sent.task, after: 'p1.png' }
  assert.equal((await fox('submit', same)).error.code, 'PICTURE_WAS_SENT_BACK')
  assert.equal((await fox('submit', { ...same, note: 'Night scene' })).error.code, 'PICTURE_WAS_SENT_BACK')
  const again = await fox('submit', { ...same, note: 'It is build 7' })
  assert.equal(again.attempt, 2, JSON.stringify(again))
  assert.ok(again.personAlsoReads.includes('The same picture as last time. The agent answers in the note'))
  assert.equal((await fox('submit', { ...same, note: 'It is build 7' })).replayed, true)
  assert.equal(f.see().waiting.length, 1)
  answer(f.profile(), { look: again.look, choice: 'return', words: 'Then make it warmer' }, 'page')
  await fox('next')
  assert.equal((await fox('submit', { ...same, note: 'It is build 7' })).state, 'sent back')
  assert.equal((await fox('submit', { ...same, note: 'It is warm enough' })).error.code, 'PICTURE_WAS_SENT_BACK')
})

test('client hooks remember which project file the session changed', async t => {
  const { profile, root } = await ready(t)
  const e = { hook_event_name: 'PreToolUse', session_id: '33333333-3333-4333-8333-333333333333', cwd: root }
  assert.equal(hook('claude', profile(), { ...e, tool_name: 'Edit', tool_input: { file_path: join(root, 'src', 'a.ts') } }), undefined)
  assert.equal(hook('claude', profile(), { ...e, tool_name: 'Write', tool_input: { file_path: join(root, 'NOTES.md') } }), undefined)
  const saved = coordinate(profile(), false, createExecutionContext(), (db: any) => db.prepare("SELECT value FROM meta WHERE key LIKE 'shift.look.edits.%'").all())
  assert.deepEqual(JSON.parse(saved[0].value).map((x: any) => x.path), [join(root, 'src', 'a.ts')])
  // Another checkout below a dot folder is a project like any other.
  const tree = join(root, '.claude', 'worktrees', 'w'), other = { ...e, session_id: '44444444-4444-4444-8444-444444444444', cwd: tree }
  hook('claude', profile(), { ...other, tool_name: 'Edit', tool_input: { file_path: join(tree, 'src', 'b.ts') } })
  const both = coordinate(profile(), false, createExecutionContext(), (db: any) => db.prepare("SELECT value FROM meta WHERE key LIKE 'shift.look.edits.4%'").all())
  assert.equal(JSON.parse(both[0].value)[0].path, join(tree, 'src', 'b.ts'))
  assert.deepEqual(editedPaths('apply_patch', { command: '*** Add File: a b.gd\n*** Delete File: c.gd\n' }), ['a b.gd', 'c.gd'])
})

test('what Shift cannot prove is one line on the card and in the reply', async t => {
  const { connect, root, see } = await ready(t)
  const fox = await connect()
  writeFileSync(join(root, 'a.png'), pier({}, 320, 180))
  const shade = pixels(pier({}, 320, 180))!, almost = Buffer.alloc(320 * 180 * 3)
  for (let i = 0; i < 320 * 180; i++) for (let c = 0; c < 3; c++) almost[i * 3 + c] = Math.min(255, shade.data[i * 4 + c]! + (i % 5 ? 0 : 1))
  writeFileSync(join(root, 'b.png'), png(320, 180, almost))
  const sent = await fox('submit', { title: 'Lamp', before: 'a.png', after: 'b.png' })
  assert.deepEqual(sent.personAlsoReads, ['No build named', 'Before and after look almost the same'])
  assert.deepEqual(see().waiting[0]!.doubts, sent.personAlsoReads)
  writeFileSync(join(root, 'c.png'), pier({ lamp: 'cold' }, 320, 180))
  assert.equal((await fox('submit', { title: 'Two', build: '7', before: 'a.png', after: 'c.png' })).personAlsoReads, undefined)
  writeFileSync(join(root, 'small.png'), pier({}, 160, 90))
  assert.deepEqual((await fox('submit', { title: 'Three', build: '7', before: 'a.png', after: 'small.png' })).personAlsoReads, ['The two pictures have different sizes'])
  writeFileSync(join(root, 'black.png'), png(320, 180, Buffer.alloc(320 * 180 * 3)))
  assert.ok((await fox('submit', { title: 'Four', build: '7', after: 'black.png' })).personAlsoReads.includes('The picture after is one flat colour'))
})

// A picture as a renderer gives it: grain that differs in every frame, moving water, one small change.
function frame(seed: number, { grain = 0, move = 0, corner = false } = {}, w = 480, h = 270) {
  let s = seed * 7919 + 13
  const random = () => { s = s * 1664525 % 4294967296 + 1013904223; return s % 4294967296 / 4294967296 }
  const base = pixels(pier({ lamp: 'cold' }, w, h))!, out = Buffer.alloc(w * h * 3)
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const water = y > h * 0.6 ? Math.round(Math.sin(y * 0.7 + move) * move) : 0
    const from = (y * w + Math.min(w - 1, Math.max(0, x + water))) * 4, noise = grain ? (random() + random() + random() - 1.5) * 2 * grain : 0
    const sign = corner && x > w - 26 && x < w - 12 && y > 12 && y < 24 && (x + y) % 4 < 2 ? 90 : 0
    for (let c = 0; c < 3; c++) out[(y * w + x) * 3 + c] = Math.min(255, Math.max(0, base.data[from + c]! + noise + sign))
  }
  return png(w, h, out)
}
test('grain, animation and a small change in a corner are never refused, and the line on the card is right', () => {
  const say = (a: Buffer, b: Buffer) => doubtful(compare(pixels(a)!, pixels(b)!)).join()
  const count = { small: 0, hidden: 0, grain: 0, moving: 0 }
  for (let i = 0; i < 12; i++) {
    const grain = [2, 6, 12][i % 3]!, before = frame(i, { grain }), corner = say(before, frame(i + 100, { grain, corner: true }))
    if (corner.includes('at the top right')) count.small++
    if (corner.includes('almost the same')) count.hidden++
    if (say(before, frame(i + 200, { grain })).includes('almost the same')) count.grain++
    if (say(frame(i, { grain, move: 1 }), frame(i, { grain, move: 4 })).includes('almost the same')) count.moving++
    assert.ok(opens(before, 'image/png'))
  }
  assert.deepEqual(count, { small: 12, hidden: 0, grain: 12, moving: 0 })
})

test('every kind of PNG a tool may write is read, and none of them is called broken', () => {
  const crc = Buffer.alloc(4), part = (type: string, data: Buffer) => { const n = Buffer.alloc(4); n.writeUInt32BE(data.length); return Buffer.concat([n, Buffer.from(type), data, crc]) }
  for (const [kind, parts] of [[0, 1], [2, 3], [3, 1], [4, 2], [6, 4]] as const) for (const depth of kind === 0 ? [1, 2, 4, 8, 16] : kind === 3 ? [1, 2, 4, 8] : [8, 16]) for (let filter = 0; filter < 5; filter++) {
    const head = Buffer.alloc(13), row = Math.ceil(9 * parts * depth / 8)
    head.writeUInt32BE(9); head.writeUInt32BE(4, 4); head.set([depth, kind, 0, 0, 0], 8)
    const raw = Buffer.alloc((row + 1) * 4, 0)
    for (let y = 0; y < 4; y++) raw[y * (row + 1)] = filter
    const file = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), part('IHDR', head), part('PLTE', Buffer.from([200, 100, 50, 1, 2, 3])), part('IDAT', deflateSync(raw)), part('IEND', Buffer.alloc(0))])
    const p = pixels(file)!
    assert.deepEqual([p.width, p.height, p.data[0]], [9, 4, kind === 3 ? 200 : 0], [kind, depth, filter].join())
    assert.ok(opens(file, 'image/png'))
  }
})
