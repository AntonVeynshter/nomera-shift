// One page for two computers. SSH is replaced by a local function, or by a small local program in its place.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { deflateSync } from 'node:zlib'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { sha } from '../../src/workers/core.mjs'
import { answer as hostAnswer } from '../../src/workers/link-host.mjs'
import { line } from '../../src/workers/link-protocol.mjs'
import { keyLine } from '../../src/workers/link-setup.mjs'
import { farHook, farRun, handIn } from '../../src/workers/look-far.mjs'
import { pier } from '../../src/workers/look-fixture.mjs'
import { keepMarked } from '../../src/workers/look-media.mjs'
import { addRule } from '../../src/workers/look-rules.mjs'
import { giveBack, use } from '../../src/workers/look-turns.mjs'
import { addTask, answer, say } from '../../src/workers/look.mjs'
import { connect, linkCLI } from '../../src/workers/project-link.mjs'
import { actor } from './fixture.mts'
import { dot, ready, type Any } from './looks-setup.mts'

const bin = join(import.meta.dirname, '../../bin/nomera-shift.mjs'), ctx = createExecutionContext
const things = [{ name: 'editor', tools: [], commands: ['^studio'] }]
async function pair(t: TestContext, more: object = {}) {
  const f = await ready(t)
  f.config.look = { shared: things }
  f.update()
  const root = join(f.parent, 'second game'), file = join(f.parent, 'laptop.json')
  mkdirSync(join(root, '.nomera-shift'), { recursive: true })
  const link = { alias: 'studio', project: f.config.projectId as string, shared: things }
  writeFileSync(join(root, '.nomera-shift', 'link.json'), JSON.stringify(link))
  const grant = { enabled: true, project: link.project, root: f.root, ...actor(), name: 'laptop', access: 'work', look: true, ...more }
  const permit = (change: object = {}) => writeFileSync(file, JSON.stringify({ ...grant, ...change }))
  permit()
  const seen: Any[] = []
  // Each entry decides about one call: offline never arrives, lost arrives and its reply does not.
  let faults: ('' | 'offline' | 'lost')[] = []
  const send = async (_: string, frame: string) => {
    const fault = faults.shift() ?? '', call = JSON.parse(frame) as Any
    seen.push(call)
    if (fault === 'offline') throw new Error('Unreachable')
    const reply = line(await hostAnswer(file, frame))
    assert.ok('get' in call.input || Buffer.byteLength(JSON.stringify(reply)) <= 1600, reply)
    if (fault === 'lost') throw new Error('No reply')
    return reply
  }
  const run = farRun('claude', root, link, send), session = 's-1'
  const go = (action: string, input: object = {}, who = session): Promise<Any> => run(who, action, input as never, {}) as Promise<Any>
  const on = (event: string, extra: object = {}, who = session, client: 'claude' | 'codex' = 'claude') =>
    farHook(client, root, link, { hook_event_name: event, session_id: who, cwd: root, ...extra }, send) as Promise<any>
  const start = (who = session, client: 'claude' | 'codex' = 'claude') => on('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'studio --render' } }, who, client)
  const shot = (name: string, bytes: Buffer) => { writeFileSync(join(root, name), bytes); return name }
  return { ...f, root, host: f.root, file, link, grant, permit, seen, send, go, on, start, shot, fail: (...list: typeof faults) => { faults = list }, p: f.profile }
}
const said = (r: any): string => r?.hookSpecificOutput?.additionalContext ?? r?.reason ?? ''

test('an agent on a second computer takes work, shows it, hears the answer and gets the marks', async t => {
  const f = await pair(t)
  const { task } = addTask(f.p(), 'Warmer lamp')
  assert.match(said(await f.on('SessionStart')), /You are Claude \w+ \(laptop\)[^]*“Warmer lamp”/)
  assert.equal((await f.go('next')).task, task)
  f.shot('a.png', pier({}, 96, 54)); f.shot('b.png', pier({ lamp: 'cold' }, 96, 54))
  const sent = await f.go('submit', { task, before: 'a.png', after: 'b.png', place: 'West pier' })
  assert.equal(sent.state, 'waits for the person', JSON.stringify(sent))
  const [card] = f.see().waiting
  assert.match(card!.from, /\(laptop\)$/)
  assert.ok(card!.after!.src.endsWith(sha(readFileSync(join(f.root, 'b.png')))))
  assert.deepEqual(readdirSync(join(f.host, '.nomera-shift', 'looks', 'incoming')), [])

  const marked = keepMarked(f.p(), pier({ lamp: 'cold', fog: true } as never, 96, 54))
  answer(f.p(), { look: sent.look, choice: 'return', words: 'Too blue', marks: [{ x: 0.1, y: 0.2, w: 0.3, h: 0.2, words: 'here most' }], marked }, 'page')
  const stop = await f.on('Stop')
  assert.equal(stop.decision, 'block')
  assert.match(stop.reason, /“Too blue 1\) here most”/)
  const back = await f.go('next')
  assert.deepEqual([back.personSaid, back.marks], ['Too blue', [{ at: [0.1, 0.2, 0.3, 0.2], words: 'here most' }]])
  // The copy with the marks is a file on this computer now.
  assert.ok(back.picture.startsWith(f.root), back.picture)
  assert.equal(sha(readFileSync(back.picture)), marked.digest)
  assert.equal((await f.go('show', { look: sent.look })).marked, back.picture)
  f.shot('c.png', pier({ boat: 'near' } as never, 96, 54))
  const again = await f.go('submit', { task, before: 'a.png', after: 'c.png' })
  assert.equal(again.attempt, 2)
  answer(f.p(), { look: again.look, choice: 'accept' }, 'page')
  assert.match(said(await f.on('UserPromptSubmit')), /accepted “Warmer lamp”/)
  assert.equal(await f.on('UserPromptSubmit'), undefined)
})

// Noise does not compress, so this is a real load.
function noise(width: number, height: number) {
  const small = pier({}, width, height), at = small.indexOf('IDAT') - 4
  const raw = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0; y < height; y++) randomBytes(width * 3).copy(raw, y * (width * 3 + 1) + 1)
  const body = deflateSync(raw, { level: 0 }), head = Buffer.alloc(8)
  head.writeUInt32BE(body.length); head.write('IDAT', 4)
  return Buffer.concat([small.subarray(0, at), head, body, small.subarray(small.length - 16)])
}
test('a large picture travels in checked pieces, breaks and repeats leave one submission', async t => {
  const f = await pair(t), big = noise(1400, 800)
  assert.ok(big.length > 3e6)
  f.shot('big.png', big)
  f.fail('lost', '', 'lost', 'offline', '', 'offline', 'lost', '', '', '', 'lost', '', 'lost', 'lost')
  let r = await f.go('submit', { title: 'New harbour', after: 'big.png' })
  for (let i = 0; i < 3 && !r.ok; i++) r = await f.go('submit', { title: 'New harbour', after: 'big.png' })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(f.see().waiting.length, 1)
  assert.equal(sha(readFileSync(join(f.host, '.nomera-shift', 'looks', sha(big)))), sha(big))
  const pieces = f.seen.filter(c => c.action === 'picture' && c.input.data)
  assert.ok(pieces.length >= 7 && pieces.every(c => c.input.data.length <= 700000))
  // The same call later is the same submission, and no byte travels again.
  const before = f.seen.length
  assert.equal((await f.go('submit', { title: 'New harbour', after: 'big.png' })).replayed, true)
  assert.ok(f.seen.slice(before).every(c => !c.input.data))

  // A piece that was changed on the way is noticed at the end and sent anew.
  const other = noise(900, 500), start = connect('studio', f.link.project, f.send)
  f.shot('other.png', other)
  await start({ action: 'picture', input: { sha256: sha(other), bytes: other.length, offset: 0, data: Buffer.alloc(1000, 7).toString('base64') } })
  assert.equal((await handIn(start, { title: 'Other', after: 'other.png' }, { root: f.root })).ok, true)
  assert.equal(readFileSync(join(f.host, '.nomera-shift', 'looks', sha(other))).equals(other), true)
  assert.deepEqual(readdirSync(join(f.host, '.nomera-shift', 'looks', 'incoming')), [])

  // A break that lasts ends with a clear answer. The next call goes on where it stopped.
  const third = noise(1400, 800)
  f.shot('third.png', third)
  f.fail('', '', ...Array(12).fill('offline'))
  const broken = await f.go('submit', { title: 'Third', after: 'third.png' })
  assert.equal(broken.error.code, 'LINK_UNAVAILABLE')
  assert.match(broken.error.say, /goes on from there/)
  f.fail()
  const from = f.seen.length
  assert.equal((await f.go('submit', { title: 'Third', after: 'third.png' })).ok, true)
  assert.ok(f.seen.slice(from).filter(c => c.input.data).every(c => c.input.offset > 0))
  assert.equal(f.see().waiting.length, 3)
})

test('a lost reply loses no word of the person and writes nothing twice', async t => {
  const f = await pair(t), { task } = addTask(f.p(), 'Quieter steps')
  await f.go('next')
  say(f.p(), task, 'Only on wood')
  f.fail('lost', 'lost', 'lost')
  assert.equal((await f.go('next')).error.code, 'LINK_UNAVAILABLE')
  const got = await f.go('next')
  assert.deepEqual([got.replayed, got.person], [true, [{ task, words: 'Only on wood' }]])
  f.fail('lost')
  assert.equal((await f.go('note', { task, text: 'Is gravel meant too?', ask: true })).saved, 'question')
  f.fail('lost', '')
  await f.go('note', { task, text: 'Half done' })
  const shown = await f.cli(['task', 'show', task])
  assert.equal(JSON.stringify(shown).split('Is gravel meant too?').length, 2)
  f.fail('offline')
  assert.equal((await f.go('turn', { name: 'editor' })).state, 'yours')
  f.fail('lost')
  assert.equal((await f.go('turn', { name: 'editor', done: true })).state, 'given back')

  // Hooks have no second try of their own. The next moment brings the words.
  say(f.p(), task, 'And softer at night')
  f.fail('lost')
  assert.equal(await f.on('Stop'), undefined)
  assert.match(said(await f.on('UserPromptSubmit')), /And softer at night/)
  assert.equal(await f.on('UserPromptSubmit'), undefined)

  // Two copies of one frame at the same time: one works, the other is told to wait or gets the same reply.
  const frame = line({ v: 1, project: f.link.project, action: 'note', client: { kind: 'claude', session: 's-1' }, input: { request: 'twice', task, text: 'Same moment?', ask: true } })
  await Promise.all([hostAnswer(f.file, frame), hostAnswer(f.file, frame)])
  assert.equal(JSON.stringify(await f.cli(['task', 'show', task])).split('Same moment?').length, 2)
  const other = line({ ...JSON.parse(frame), input: { request: 'twice', task, text: 'Else' } })
  assert.equal((await hostAnswer(f.file, other) as Any).error.code, 'REQUEST_CONFLICT')
})

test('the link cannot answer, rule, read files or become somebody else, and every call checks the permission', async t => {
  const f = await pair(t), { task } = addTask(f.p(), 'Warmer lamp')
  const raw = async (action: string, input: object = {}, more: object = {}) => await hostAnswer(f.file, line({ v: 1, project: f.link.project, action, input, ...more })) as Any
  await f.go('next')
  f.shot('a.png', dot(30))
  const { look } = await f.go('submit', { task, after: 'a.png' })
  for (const action of ['accept', 'return', 'rule', 'unrule', 'open', 'key', 'save', 'publish', 'replace', 'raise', 'say', 'configure', 'run', 'connect'])
    assert.equal((await raw(action, { look, choice: 'accept', words: 'x' })).error.code, 'LINK_INVALID_REQUEST', action)
  assert.equal((await f.go('accept', { look })).error.code, 'PERSON_ONLY')
  for (const extra of [{ signature: 'x' }, { choice: 'accept' }, { root: '/' }, { actor: f.owner }, { always: [] }])
    assert.equal((await raw('submit', { request: 'r', title: 'x', unseen: 'y', ...extra })).error.code, 'INVALID_INPUT', JSON.stringify(extra))
  assert.equal(f.see().waiting.length, 1)
  // Only copies with marks can be fetched, only by their own name.
  for (const get of ['../../profile.json', 'marked-0123456789abcdef.jpg', sha('x')]) assert.equal((await raw('picture', { get })).ok, false, get)
  for (const sha256 of ['../x', 'A'.repeat(64)]) assert.equal((await raw('picture', { sha256, bytes: 10 })).error.code, 'INVALID_INPUT')
  assert.equal((await raw('picture', { sha256: 'a'.repeat(64), bytes: 30 * 1024 * 1024 })).error.code, 'INVALID_INPUT')
  assert.equal((await raw('submit', { request: 'r2', title: 'x', after: { sha256: 'b'.repeat(64), saved: 0, touched: 0 } })).error.code, 'PICTURE_NOT_SENT')
  // Text is not a picture, wherever it is checked.
  const text = Buffer.from('not a picture at all, only words'), id = sha(text)
  await raw('picture', { sha256: id, bytes: text.length, data: text.toString('base64') })
  assert.equal((await raw('submit', { request: 'r3', title: 'x', after: { sha256: id, saved: 0, touched: 0 } })).error.code, 'NOT_A_PICTURE')
  writeFileSync(join(f.parent, 'private.png'), dot(1))
  assert.equal((await f.go('submit', { title: 'x', after: join(f.parent, 'private.png') })).error.code, 'PICTURE_OUTSIDE_PROJECT')

  // A session that uses the id of an agent over there is still somebody of its own.
  const held = use(f.p(), f.fox, 'editor', 'x', ctx())
  assert.equal(held.ok, true)
  const mine = await f.go('turn', { name: 'editor', done: true }, f.fox.sessionUuid)
  assert.equal(mine.state, 'was not yours')
  assert.equal((await raw('brief', {}, { client: { kind: 'claude', session: 'x' } })).error.code, 'LINK_INVALID_REQUEST')
  // The owner's own id is no way in either.
  f.permit({ sessionUuid: f.owner.sessionUuid })
  assert.equal((await f.go('list')).error.code, 'LINK_DISABLED')

  f.permit({ look: false })
  assert.equal((await f.go('next')).error.code, 'LINK_LOOKS_DISABLED')
  assert.equal((await raw('brief')).ok, true)
  f.permit({ access: 'read' })
  assert.equal((await f.go('list')).count, 1)
  assert.equal((await raw('queue')).ok, true)
  for (const [action, input] of [['next', {}], ['note', { task, text: 'x' }], ['turn', { name: 'editor' }]] as const)
    assert.equal((await f.go(action, input)).error.code, 'LINK_READ_ONLY', action)
  assert.equal((await raw('picture', { sha256: sha('n'), bytes: 1, data: 'AA==' })).error.code, 'LINK_READ_ONLY')
  assert.equal((await raw('take', { resource: 'editor', reason: 'x', request: 'q' })).error.code, 'LINK_READ_ONLY')
  // Closed in the middle of a picture: the rest is refused and nothing is shown.
  f.permit()
  f.shot('big.png', noise(1400, 800))
  let count = 0
  const cut = farRun('claude', f.root, f.link, async (a: string, frame: string) => { if (++count === 4) f.permit({ enabled: false }); return f.send(a, frame) })
  assert.equal(((await cut('s-1', 'submit', { title: 'Cut', after: 'big.png' }, {})) as Any).error.code, 'LINK_DISABLED')
  assert.equal(f.see().waiting.length, 1)
  assert.equal((await f.go('next')).error.code, 'LINK_DISABLED')
})

test('a name or a picture from the host that is not one of ours is not written on this computer', async t => {
  const f = await pair(t), outside = join(f.root, 'stolen.jpg')
  for (const [name, bytes] of [['../../stolen.jpg', dot(1)], ['marked-0123456789abcdef.jpg', Buffer.from('only words, no picture here')]] as const) {
    const run = farRun('claude', f.root, f.link, async (_: string, frame: string) => {
      const call = JSON.parse(frame)
      return line(call.action === 'next' ? { ok: true, task: 'x', picture: name }
        : { ok: true, sha256: sha(bytes), bytes: bytes.length, offset: 0, data: bytes.toString('base64') })
    })
    const r = await run('s', 'next', {}, {}) as Any
    assert.equal(r.picture, undefined)
    assert.match(r.morePicture, /did not arrive/)
  }
  assert.equal(existsSync(outside), false)
  assert.equal(existsSync(join(f.root, '.nomera-shift', 'link')), false)
})

test('hooks on the second computer stop in front of a busy editor and stay quiet otherwise', async t => {
  const f = await pair(t)
  assert.equal(await f.start(), undefined)
  // Two sessions over one link are two agents.
  const no = (await f.start('s-2', 'codex')).hookSpecificOutput
  assert.equal(no.permissionDecision, 'deny')
  assert.match(no.permissionDecisionReason, /editor is busy: Claude \w+ \(laptop\) since .+ next in line/)
  const calls = f.seen.length
  for (let i = 0; i < 5; i++) assert.equal(await f.on('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } }), undefined)
  assert.equal(f.seen.length, calls, 'an ordinary command does not use the network')
  assert.deepEqual((await f.on('PreToolUse', { tool_name: 'mcp__shift__shift_look', tool_input: { action: 'next' } }, 's-2', 'codex')).hookSpecificOutput.updatedInput, { action: 'next', session: 's-2' })
  assert.equal(await f.on('Stop'), undefined)
  // Here and there share one line.
  assert.equal((use(f.p(), f.fox, 'editor', 'x', ctx()) as Any).ok, false)
  assert.match(said(await f.on('SessionStart', {}, 's-2', 'codex')), /editor is free and it is your turn/)
  assert.equal(await f.start('s-2', 'codex'), undefined)
  await f.on('Stop', {}, 's-2', 'codex')
  assert.equal(use(f.p(), f.fox, 'editor', 'x', ctx()).ok, true)
  assert.match((await f.start()).hookSpecificOutput.permissionDecisionReason, /busy: Fox/)
  giveBack(f.p(), f.fox, ctx())

  // Without an answer nobody guesses.
  f.fail('offline')
  assert.equal((await f.start()).hookSpecificOutput.permissionDecision, 'ask')
  f.fail('offline')
  assert.match((await f.start('s-2', 'codex')).systemMessage, /does not answer/)
  f.fail('offline', 'offline', 'offline')
  assert.match(said(await f.on('SessionStart')), /cannot reach the project/)
  f.fail()
  f.permit({ enabled: false })
  assert.match((await f.start()).hookSpecificOutput.permissionDecisionReason, /could not check whether the editor is free\. The owner has closed this link/)
  assert.equal(await f.on('Stop'), undefined)
})

test('an old picture is recognized over the link too, by its age and not by the clock', async t => {
  const f = await pair(t)
  addTask(f.p(), 'Warmer lamp')
  const { task } = await f.go('next')
  f.shot('old.png', dot(50))
  utimesSync(join(f.root, 'old.png'), new Date(Date.now() - 3600000), new Date(Date.now() - 3600000))
  // Its place here is new, so this is only a remark. A program can copy files.
  assert.match(JSON.stringify((await f.go('submit', { task, after: 'old.png' })).personAlsoReads), /older than the work/)
  mkdirSync(join(f.root, 'src'))
  const edit = async (name: string, text: string) => {
    await f.on('PreToolUse', { tool_name: 'Write', tool_input: { file_path: join(f.root, 'src', name) } })
    writeFileSync(join(f.root, 'src', name), text)
  }
  await edit('lamp.gd', 'cold')
  await new Promise(done => setTimeout(done, 1500))
  f.shot('shot.png', dot(90))
  const past = new Date(Date.now() - 1000)
  utimesSync(join(f.root, 'shot.png'), past, past)
  await new Promise(done => setTimeout(done, 2600))
  await edit('lamp.gd', 'warm')
  const r = await f.go('submit', { task, after: 'shot.png' })
  assert.equal(r.error?.code, 'PICTURE_BEFORE_LAST_CHANGE', JSON.stringify(r))
  assert.match(r.error.say, /lamp\.gd/)
  f.shot('new.png', dot(120))
  // A file that was not touched before the picture is only a remark.
  await new Promise(done => setTimeout(done, 2600))
  await edit('game.ini', 'a=1')
  const fine = await f.go('submit', { task, after: 'new.png' })
  assert.equal(fine.ok, true, JSON.stringify(fine))
  assert.match(JSON.stringify(fine.personAlsoReads), /game\.ini was changed after the picture/)
})

test('long words, many marks and many rules still fit into one short reply', async t => {
  const f = await pair(t), p = f.p(), wide = 'Ø"\\'.repeat(60)
  for (let i = 0; i < 30; i++) addRule(p, f.owner, i + ' ' + wide.slice(0, 180), undefined, ctx())
  const { task } = addTask(p, ('Lamp "at the pier" ' + wide).slice(0, 190))
  let r = await f.go('next')
  assert.equal(r.task, task, JSON.stringify(r))
  f.shot('a.png', dot(10))
  while ((r = await f.go('submit', { task, after: 'a.png' })).error?.code === 'RULES_FIRST') assert.ok(Buffer.byteLength(JSON.stringify(r)) < 2048)
  assert.equal(r.ok, true, JSON.stringify(r))
  const words = wide.repeat(3).slice(0, 480), marks = Array.from({ length: 8 }, (_, i) => ({ x: 0.123, y: 0.456, w: 0.1, h: 0.1, words: i + wide.slice(0, 190) }))
  answer(p, { look: r.look, choice: 'return', words, marks }, 'page')
  say(p, task, '😀"'.repeat(160))
  const stop = await f.on('Stop')
  assert.match(stop.reason, /sent back/)
  const back = await f.go('next')
  assert.equal(back.task, task, JSON.stringify(back))
  assert.ok(back.personSaid.startsWith(words.slice(0, 20)))
  assert.equal(back.look, r.look)
  let rest = await f.go('next')
  for (let i = 0; i < 3 && !rest.person; i++) rest = await f.on('UserPromptSubmit').then(x => ({ person: said(x) || undefined }))
  assert.match(JSON.stringify([stop, back, rest]), /😀/)
  assert.match(said(await f.on('SessionStart')), /You are Claude/)
})

test('the command line and the general link tool can show work with files from here', async t => {
  const f = await pair(t), cwd = process.cwd()
  f.shot('a.png', dot(77))
  process.chdir(f.root)
  try {
    const ask = (action: string, input: object) => linkCLI(['studio', f.link.project, action, '--input', JSON.stringify(input)], f.send) as Promise<Any>
    const sent = await ask('submit', { request: 'one', title: 'New sign', after: 'a.png' })
    assert.equal(sent.state, 'waits for the person', JSON.stringify(sent))
    assert.equal((await ask('submit', { request: 'one', title: 'New sign', after: 'a.png' })).replayed, true)
    const held = await ask('take', { resource: 'editor', reason: 'Cook', request: 't1' })
    assert.equal(held.state, 'owned')
    assert.equal((await ask('renew', { resource: 'editor', ticket: held.ticket, request: 't2' })).renewed, 1)
    assert.equal((await ask('queue', { resource: 'editor' })).resources[0].holder.name, 'laptop')
    assert.equal((await ask('release', { resource: 'editor', ticket: held.ticket, request: 't3' })).released, true)
    assert.equal((await ask('next', {})).error.code, 'INVALID_INPUT')
  } finally { process.chdir(cwd) }
})

test('the printed key line runs in the shell of the account and answers only Shift', async t => {
  const f = await pair(t), folder = join(f.parent, 'my links')
  const made = spawnSync(process.execPath, [bin, 'link', 'allow', 'second', '--folder', folder], { cwd: f.host, encoding: 'utf8' })
  assert.equal(made.status, 0, made.stderr)
  const windows = process.platform === 'win32', launcher = join(f.parent, windows ? 'shift now.cmd' : 'shift now')
  writeFileSync(launcher, windows ? '@echo off\r\n"' + process.execPath + '" "' + bin + '" %*\r\n' : '#!/bin/sh\nexec "' + process.execPath + '" "' + bin + '" "$@"\n', { mode: 0o755 })
  for (const lineOf of [keyLine(join(folder, 'second.json')), keyLine(join(folder, 'second.json'), launcher)]) {
    const command = /^restrict,command="(.*)"$/.exec(lineOf)![1]!.replaceAll('\\"', '"')
    // sshd gives the command to the shell of the account, on Windows as one quoted operand of cmd /c.
    const call = (original: string, input = '') => {
      const env = { ...process.env, SSH_ORIGINAL_COMMAND: original }
      const r = windows ? spawnSync('cmd.exe', ['/c', '"' + command + '"'], { input, env, encoding: 'utf8', windowsVerbatimArguments: true }) : spawnSync('/bin/sh', ['-c', command], { input, env, encoding: 'utf8' })
      assert.equal(r.status, 0, r.stderr)
      return JSON.parse(r.stdout)
    }
    assert.equal(call('whoami').error.code, 'LINK_DISABLED')
    assert.equal(call('').error.code, 'LINK_DISABLED')
    assert.equal(call('shift-link-v1').error.code, 'LINK_INVALID_REQUEST')
    assert.equal(call('shift-link-v1', line({ v: 1, project: f.link.project, action: 'about', input: {} })).name, 'second')
  }
  assert.throws(() => keyLine(join(folder, 'a"b.json')), /cannot be written/)
})

test('set up, connect, use and switch off with real programs and a local stand-in for SSH', { skip: process.platform === 'win32' && 'the stand-in is a shell script' }, async t => {
  const f = await pair(t), second = join(f.parent, "the dog's game"), tools = join(f.parent, 'tools')
  for (const dir of [second, tools]) mkdirSync(dir)
  const run = (cwd: string, ...args: string[]) => spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', timeout: 60000, env: { ...process.env, PATH: tools + ':' + process.env.PATH } })
  const folder = join(f.parent, 'my links')
  assert.match(run(f.host, 'link', 'allow', 'x', '--folder', join(f.host, 'links')).stderr, /outside the project/)
  const allowed = run(f.host, 'link', 'allow', 'second', '--folder', folder)
  assert.equal(allowed.status, 0, allowed.stderr)
  const key = /restrict,command="((?:[^"\\]|\\.)*)" PUBLIC_KEY/.exec(allowed.stdout)
  assert.ok(key, allowed.stdout)
  assert.equal(keyLine(join(folder, 'second.json')), 'restrict,command="' + key[1] + '"')
  // sshd unquotes the option and hands it to the shell of the account. So does this one.
  writeFileSync(join(tools, 'ssh'), '#!/bin/sh\nfor last; do :; done\nexport SSH_ORIGINAL_COMMAND="$last"\nexec /bin/sh -c ' + "'" + key[1]!.replaceAll('\\"', '"') + "'\n", { mode: 0o755 })
  execFileSync('git', ['-C', second, 'init', '-q'])
  const wrong = run(second, 'connect', '--claude', '--link', 'studio:other', '--yes')
  assert.equal(wrong.status, 1)
  assert.match(wrong.stderr, /does not work yet[^]*Nothing was changed/)
  assert.equal(existsSync(join(second, '.nomera-shift')), false)
  const id = 'studio:' + f.link.project, done = run(second, 'connect', '--claude', '--codex', '--link', id, '--yes')
  assert.equal(done.status, 0, done.stderr + done.stdout)
  assert.match(done.stdout, /A test call worked[^]*page stays on the other computer/)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(second, '.nomera-shift', 'link.json'), 'utf8'))), ['alias', 'project', 'shared'])
  assert.match(run(second, 'connect', '--claude', '--codex', '--link', id, '--yes').stdout, /already connected/)
  assert.match(run(second, 'connect', '--claude').stderr, /linked to a project on another computer/)
  assert.match(run(second, 'open', '--no-browser').stderr, /on another computer \(studio\)/)

  addTask(f.p(), 'Quieter steps')
  const h = JSON.parse(readFileSync(join(second, '.claude', 'settings.local.json'), 'utf8')).hooks
  const event = (name: string, more = {}) => {
    const r = spawnSync('/bin/sh', ['-c', h[name][0].hooks[0].command], { cwd: second, encoding: 'utf8', env: { ...process.env, PATH: tools + ':' + process.env.PATH },
      input: JSON.stringify({ hook_event_name: name, session_id: 'real-1', cwd: second, ...more }) })
    assert.equal(r.status, 0, r.stderr)
    return r.stdout ? JSON.parse(r.stdout) : undefined
  }
  assert.match(said(event('SessionStart')), /“Quieter steps”/)
  use(f.p(), f.fox, 'editor', 'x', ctx())
  assert.match(event('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'studio' } }).hookSpecificOutput.permissionDecisionReason, /busy: Fox/)
  const { Client } = await import('@modelcontextprotocol/client')
  const { StdioClientTransport } = await import('@modelcontextprotocol/client/stdio')
  const server = JSON.parse(readFileSync(join(second, '.mcp.json'), 'utf8')).mcpServers.shift
  const client = new Client({ name: 'check', version: '1' }, { capabilities: {} })
  await client.connect(new StdioClientTransport({ ...server, cwd: second, stderr: 'ignore', env: { ...process.env as Record<string, string>, PATH: tools + ':' + process.env.PATH, CLAUDE_CODE_SESSION_ID: 'real-1' } }))
  const call = async (args: object): Promise<Any> => JSON.parse(((await client.callTool({ name: 'shift_look', arguments: args as never })).content as { text: string }[])[0]!.text)
  try {
    const { task } = await call({ action: 'next' })
    writeFileSync(join(second, 'after.png'), noise(700, 500))
    assert.equal((await call({ action: 'submit', task, after: 'after.png' })).state, 'waits for the person')
    assert.equal(f.see().waiting.length, 1)
    const off = run(f.host, 'link', 'off', 'second', '--folder', folder)
    assert.match(off.stdout, /^Off: second/)
    assert.equal((await call({ action: 'list' })).error.code, 'LINK_DISABLED')
  } finally { await client.close() }
  assert.equal(run(second, 'connect', '--undo', '--yes').status, 0)
  assert.deepEqual(readdirSync(second).filter(x => x !== '.git' && x !== 'after.png'), [])
})
