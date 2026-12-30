import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { addTask, answer, raise, say, stayAlive } from '../../src/workers/look.mjs'
import { person } from '../../src/workers/look-key.mjs'
import { pier } from '../../src/workers/look-fixture.mjs'
import { dot, ready, type Any } from './looks-setup.mts'

test('the full round works the same through MCP and CLI: show, send back with words, take again, accept', async t => {
  const { connect, call, cli, fox, owl, profile, see } = await ready(t)
  const mcp = await connect()
  for (const [name, use] of [['mcp', mcp], ['cli', (a: string, d: object = {}) => call('look', a, d, fox)]] as const) {
    const sent = await use('submit', { title: 'Lamp on the pier ' + name, place: 'Pier', build: '7', before: 'p0.png', after: name === 'mcp' ? 'p1.png' : 'p2.png' }) as Any
    assert.equal(sent.state, 'waits for the person', JSON.stringify(sent))
    const again = await use('submit', { title: 'Lamp on the pier ' + name, place: 'Pier', build: '7', before: 'p0.png', after: name === 'mcp' ? 'p1.png' : 'p2.png' }) as Any
    assert.equal(again.replayed, true)
    assert.equal((await cli(['task', 'show', sent.task])).task.state, 'awaiting_author')
    assert.equal(see().waiting.at(-1)!.title, 'Lamp on the pier ' + name)
    // Nobody else is offered work that waits for the person.
    assert.equal((await call('look', 'next', {}, owl)).nothing, true)
    const back = answer(profile(), { look: sent.look, choice: 'return', words: 'Make the light warmer' }, 'page')
    assert.equal(back.state, 'sent back')
    assert.equal((answer(profile(), { look: sent.look, choice: 'return', words: 'Make the light warmer' }, 'page') as Any).replayed, true)
    assert.throws(() => answer(profile(), { look: sent.look, choice: 'accept' }, 'page'), /ALREADY_ANSWERED/)
    const card = (await cli(['task', 'show', sent.task])).task
    assert.equal(card.state, 'open')
    const mine = await use('next') as Any
    assert.equal(mine.task, sent.task)
    assert.equal(mine.why, 'sent back')
    assert.equal(mine.personSaid, 'Make the light warmer')
    const second = await use('submit', { task: sent.task, before: 'p0.png', after: 'p3.png' }) as Any
    assert.equal(second.attempt, 2)
    const shown = see().waiting.find((w: Any) => w.look === second.look)!
    assert.equal(shown.lastWords, 'Make the light warmer')
    assert.equal(answer(profile(), { look: second.look, choice: 'accept' }, 'terminal').state, 'accepted')
    assert.equal((await cli(['task', 'show', sent.task])).task.state, 'completed')
    const kept = await use('show', { look: second.look }) as Any
    assert.equal(kept.answered, 'terminal, without a signature')
  }
  assert.equal((await mcp('list', { all: true })).count, 4)
  assert.equal((await mcp('list')).count, 0)
})

test('agents have no way to answer, in MCP or through the ordinary CLI', async t => {
  const f = await ready(t), { connect, call, fox, mcp, root } = f
  const look = await connect(), sent = await look('submit', { title: 'Lamp', after: 'p1.png' })
  for (const action of ['accept', 'return', 'open', 'key', 'demo']) {
    assert.equal((await look(action, { look: sent.look })).error.code, 'PERSON_ONLY')
    assert.equal((await call('look', action, { look: sent.look }, fox)).error.code, 'PERSON_ONLY')
  }
  const whole = await mcp(fox)
  const { revision } = (await f.cli(['task', 'show', sent.task], fox)).task
  const direct = await whole('shift_tasks_author_accept', { taskId: sent.task, decision: 'accepted', evidence: 'x', requestId: randomUUID(), expectedRevision: revision })
  assert.equal(direct.ok, false)
  assert.ok(direct.error.code && !/UNKNOWN|NOT_FOUND|INVALID/.test(direct.error.code), JSON.stringify(direct))
  // The person's own command refuses a shell without a terminal.
  let refused = ''
  try { execFileSync(process.execPath, ['bin/nomera-shift.mjs', 'look', 'accept', sent.look, '--project', root], { encoding: 'utf8', stdio: 'pipe' }) }
  catch (e) { refused = (e as { stderr: string }).stderr }
  assert.match(refused, /PERSON_ONLY/)
  assert.equal((await look('list')).count, 1)
})

test('a task given by the person goes to the first free agent, on top when raised, and its answer closes it', async t => {
  const { connect, profile, see, cli, owl } = await ready(t)
  const a = addTask(profile(), 'Quieter steps'), b = addTask(profile(), 'Red boat')
  raise(profile(), b.task)
  assert.deepEqual(see().work.map((l: Any) => [l.title, l.top ?? false]), [['Red boat', true], ['Quieter steps', false]])
  const fox = await connect(), bird = await connect(owl)
  assert.equal((await fox('next')).task, b.task)
  assert.equal((await fox('next')).why, 'continue')
  raise(profile(), a.task)
  assert.equal((await bird('next')).title, 'Quieter steps')
  assert.equal((await fox('submit', { title: 'Something else', after: 'p1.png' })).error.code, 'WHICH_TASK')
  assert.equal((await fox('submit', { task: a.task, after: 'p1.png' })).error.code, 'TASK_HELD_BY_ANOTHER')
  const sent = await fox('submit', { task: b.task, after: 'p1.png' })
  answer(profile(), { look: sent.look, choice: 'accept' }, 'page')
  assert.equal((await cli(['task', 'show', b.task])).task.state, 'completed')
  assert.throws(() => raise(profile(), b.task), /TASK_FINISHED/)
})

test('questions and messages travel both ways, once', async t => {
  const { connect, profile, see, owl } = await ready(t)
  const fox = await connect(), { task } = addTask(profile(), 'Close the gate')
  await fox('next')
  assert.equal((await fox('note', { task, text: 'moving the hinge' })).saved, 'progress')
  assert.equal(see().work[0]!.says, 'moving the hinge')
  assert.equal((await fox('note', { task, text: 'Which hand holds the key?', ask: true })).saved, 'question')
  assert.deepEqual([see().work[0]!.state, see().work[0]!.says], ['stuck', 'asks: Which hand holds the key?'])
  assert.equal((await fox('submit', { task, after: 'p1.png' })).error.code, 'OPEN_QUESTIONS')
  say(profile(), task, 'The left one')
  assert.equal(see().work[0]!.says, 'moving the hinge')
  const bird = await connect(owl)
  assert.equal((await bird('next')).person, undefined)
  assert.deepEqual((await fox('next')).person, [{ task, words: 'The left one' }])
  assert.equal((await fox('next')).person, undefined)
  assert.equal((await fox('submit', { task, after: 'p1.png' })).ok, true)
})

test('newer pictures replace unanswered ones and an outdated answer is refused', async t => {
  const { connect, profile, see, root } = await ready(t)
  const fox = await connect(), first = await fox('submit', { title: 'Lamp', before: 'p0.png', after: 'p1.png' })
  writeFileSync(join(root, 'p1.png'), dot(7))
  const second = await fox('submit', { task: first.task, before: 'p0.png', after: 'p1.png' })
  assert.equal(second.attempt, 1)
  assert.equal(see().waiting.length, 1)
  assert.throws(() => answer(profile(), { look: first.look, choice: 'accept' }, 'page'), /NEWER_PICTURE/)
  // The kept bytes are the submitted ones, whatever happens to the file later.
  writeFileSync(join(root, 'p1.png'), dot(9))
  assert.equal(answer(profile(), { look: second.look, choice: 'accept' }, 'page').state, 'accepted')
})

test('pictures are checked: type, place, size, private folder, same picture', async t => {
  const { connect, root, parent } = await ready(t)
  const fox = await connect(), code = async (d: object) => (await fox('submit', { title: 'Lamp', ...d })).error.code
  writeFileSync(join(root, 'text.png'), 'not a picture, but long enough to look like a file')
  writeFileSync(join(parent, 'outside.png'), dot(1))
  writeFileSync(join(root, 'big.png'), Buffer.concat([dot(1), Buffer.alloc(24 * 1024 * 1024)]))
  assert.equal(await code({ after: 'text.png' }), 'NOT_A_PICTURE')
  assert.equal(await code({ after: 'missing.png' }), 'PICTURE_NOT_FOUND')
  assert.equal(await code({ after: '../outside.png' }), 'PICTURE_OUTSIDE_PROJECT')
  assert.equal(await code({ after: 'big.png' }), 'PICTURE_OVER_24_MB')
  assert.equal(await code({ before: 'p1.png', after: 'p1.png' }), 'SAME_PICTURE')
  mkdirSync(join(root, '.nomera-shift', 'x'))
  writeFileSync(join(root, '.nomera-shift', 'x', 'a.png'), dot(3))
  assert.equal(await code({ after: '.nomera-shift/x/a.png' }), 'PICTURE_NOT_ALLOWED')
  assert.equal((await fox('submit', { after: 'p1.png' })).error.code, 'TITLE_NEEDED')
  assert.match((await fox('submit', { after: 'p1.png' })).error.say, /one sentence/)
})

test('another checkout of the repository belongs to the same project', async t => {
  const { connect, root, parent } = await ready(t)
  const git = (...a: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { stdio: 'pipe' })
  git('init', '-q'); git('add', 'p0.png'); git('commit', '-qm', 'one'); git('worktree', 'add', '-q', join(parent, 'second'), '-b', 'second')
  writeFileSync(join(parent, 'second', 'after.png'), dot(77))
  const { findProject } = await import('../../src/workers/look-cli.mjs')
  assert.equal(findProject(join(parent, 'second')), root)
  const fox = await connect()
  assert.equal((await fox('submit', { title: 'Lamp', after: join(parent, 'second', 'after.png') })).ok, true)
})

test('a decision made with other commands takes the pictures off the page', async t => {
  const { connect, cli, profile, see, config, update, fox } = await ready(t)
  const look = await connect(), sent = await look('submit', { title: 'Lamp', after: 'p1.png' })
  config.acceptance.authorSessionIds = [fox.sessionUuid]
  update()
  const card = (await cli(['task', 'show', sent.task], fox)).task
  const done = await cli(['task', 'author-accept', sent.task, '--decision', 'rejected', '--evidence', 'talk', '--revision', String(card.revision),
    '--assignment', card.assignment.id, '--generation', String(card.generation), '--request-id', randomUUID()], fox)
  assert.equal(done.ok, true, JSON.stringify(done))
  assert.equal(see().waiting.length, 0)
  assert.equal((await look('list')).count, 0)
  assert.throws(() => answer(profile(), { look: sent.look, choice: 'accept' }, 'page'), /TASK_MOVED_ON/)
  const again = await look('submit', { task: sent.task, after: 'p2.png' })
  assert.equal(again.ok, true, JSON.stringify(again))
  assert.equal(see().waiting.length, 1)
  assert.equal((await cli(['task', 'show', sent.task])).task.state, 'awaiting_author')
})

test('an ordinary task keeps its own checks, and a plain one can be shown', async t => {
  const { connect, add, cli, fox, profile } = await ready(t)
  await cli(['task', 'create', '--id', 'file', '--title', 'File', '--acceptance', 'x', '--artifact', 'p0.png', '--sha256', 'a'.repeat(64), '--request-id', randomUUID()])
  await add('steps', 'Staircase')
  const look = await connect()
  assert.equal((await look('submit', { task: 'file', after: 'p1.png' })).error.code, 'TASK_CHECKED_OTHERWISE')
  assert.equal((await cli(['task', 'claim', 'steps', '--revision', '1', '--request-id', randomUUID()], fox)).ok, true)
  const sent = await look('submit', { task: 'steps', after: 'p1.png' })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  assert.equal((await cli(['task', 'show', 'steps'])).task.state, 'awaiting_author')
  answer(profile(), { look: sent.look, choice: 'accept' }, 'page')
  assert.equal((await cli(['task', 'show', 'steps'])).task.state, 'completed')
})

test('one user at a time for a shared thing: line, person first, give back, waiting time', async t => {
  const { connect, profile, owl, see } = await ready(t)
  const { use, giveBack } = await import('../../src/workers/look-turns.mjs')
  const fox = await connect(), bird = await connect(owl), ctx = createExecutionContext
  assert.equal((await fox('turn', { name: 'editor' })).state, 'yours')
  const busy = await bird('turn', { name: 'editor' })
  assert.deepEqual([busy.state, busy.by, busy.ahead], ['busy', 'Fox', 1])
  const me = coordinate(profile(), true, ctx(), (db: any) => person(db, profile()))
  assert.equal(use(profile(), me, 'editor', 'mine', ctx(), { person: true }).ok, false)
  assert.equal(see(me).shared[0]!.says, 'Fox is finishing, you are next in line')
  await fox('turn', { name: 'editor', done: true })
  assert.equal((await bird('turn', { name: 'editor' })).state, 'busy')
  assert.equal(use(profile(), me, 'editor', 'mine', ctx(), { person: true }).ok, true)
  assert.deepEqual([see(me).shared[0]!.says, see(me).shared[0]!.mine, see(me).shared[0]!.next], ['You have it', 'held', '1 agent waits'])
  assert.equal((await fox('turn', { name: 'editor' })).ahead, 2)
  giveBack(profile(), me, ctx(), 'editor')
  assert.equal((await fox('turn', { name: 'editor' })).state, 'busy')
  assert.equal((await bird('turn', { name: 'editor' })).state, 'yours')
  const ms = coordinate(profile(), false, ctx(), (db: any) => db.prepare("SELECT value FROM meta WHERE key LIKE 'shift.wait.%'").all())
  assert.equal(ms.length, 1)
})

test('responses stay under 2048 bytes and the page texts carry no ids', async t => {
  const { connect, profile, see, root } = await ready(t)
  const fox = await connect()
  const long = 'Ø'.repeat(199)
  const sent = await fox('submit', { title: long, place: long, build: long, note: 'Ø'.repeat(500), before: 'p0.png', after: 'p1.png' })
  assert.ok(Buffer.byteLength(JSON.stringify(sent)) < 2048)
  answer(profile(), { look: sent.look, choice: 'return', words: 'Ø'.repeat(500) }, 'page')
  const mine = await fox('next')
  assert.equal(mine.personSaid, 'Ø'.repeat(500))
  for (let i = 0; i < 4; i++) say(profile(), sent.task, String(i) + 'Ø'.repeat(499))
  const got: string[] = []
  for (let i = 0; i < 5; i++) {
    const r = await fox('note', { task: sent.task, text: 'step' })
    assert.ok(Buffer.byteLength(JSON.stringify(r)) < 2048)
    got.push(...(r.person ?? []).map((m: Any) => m.words[0]))
  }
  assert.deepEqual(got, ['0', '1', '2', '3'])
  assert.ok(Buffer.byteLength(JSON.stringify(mine)) < 2048)
  writeFileSync(join(root, 'big.png'), pier({ lamp: 'warm' } as never, 96, 54))
  stayAlive(profile(), { sessionUuid: randomUUID(), name: 'x' }, createExecutionContext())
  const b = see()
  const spoken = JSON.stringify([b.project, b.waiting.map((w: Any) => [w.title, w.from]), b.work.map((l: Any) => [l.title, l.who, l.says]), b.shared, b.week])
  assert.doesNotMatch(spoken, /[0-9a-f]{8}-[0-9a-f]{4}|look-|ask-|show-[0-9a-f]/)
})

test('the copy for a phone has the pictures inside, no script or buttons, and never replaces a file', async t => {
  const { connect, profile, root } = await ready(t)
  const { savePage } = await import('../../src/workers/look-app.mjs')
  const fox = await connect()
  await fox('submit', { title: '<img src=x onerror=alert(1)>', before: 'p0.png', after: 'p1.png' })
  assert.equal(savePage(profile(), join(root, 'evening.html')), 1)
  const page = readFileSync(join(root, 'evening.html'), 'utf8')
  assert.equal(page.split('data:image/png;base64,').length, 3)
  assert.ok(page.includes(readFileSync(join(root, 'p1.png')).toString('base64')))
  assert.doesNotMatch(page, /<script|<button|<input|<form|<img src=x|https?:/)
  assert.throws(() => savePage(profile(), join(root, 'evening.html')), /EEXIST/)
})

test('the page answers only its own address on this computer and closes with the command', async t => {
  const { connect, profile } = await ready(t)
  const { openPage } = await import('../../src/workers/look-app.mjs')
  const { request } = await import('node:http')
  const fox = await connect(), sent = await fox('submit', { title: 'Lamp', before: 'p0.png', after: 'p1.png' })
  const web = await openPage(profile()), { origin, hostname, port, pathname } = new URL(web.url)
  t.after(() => web.close())
  assert.equal(hostname, '127.0.0.1')
  const get = (path: string, headers = {}) => new Promise<number>(ok => request({ host: hostname, port, path, headers }, r => { r.resume(); ok(r.statusCode!) }).end())
  const post = async (from: string, body: object, type = 'application/json') => {
    const r = await fetch(web.url + '/do', { method: 'POST', headers: { 'content-type': type, origin: from }, body: JSON.stringify(body) })
    return r.status === 200 ? await r.json() as Any : r.status
  }
  assert.equal(await get('/'), 404)
  assert.equal(await get(pathname + '/state', { host: 'example.com' }), 404)
  assert.equal(await get(pathname + '/shot/' + '0'.repeat(64)), 404)
  const first = await fetch(web.url + '/state'), b = await first.json() as Any
  assert.equal((await fetch(web.url + '/state', { headers: { 'if-none-match': first.headers.get('etag')! } })).status, 304)
  assert.equal((await fetch(origin + b.waiting[0].after.src)).headers.get('content-type'), 'image/png')
  assert.equal((await fetch(origin + b.waiting[0].after.src, { headers: { range: 'bytes=0-7' } })).status, 206)
  assert.equal(await post('https://example.com', { do: 'accept', look: sent.look }), 404)
  assert.equal(await post(origin, { do: 'accept', look: sent.look }, 'text/plain'), 404)
  assert.equal(await post(origin, { do: 'task', words: 'x'.repeat(20000) }), 500)
  assert.match((await post(origin, { do: 'return', look: sent.look, words: '' }) as Any).say, /\w/)
  assert.deepEqual(await post(origin, { do: 'task', words: 'Quieter steps' }), { ok: true })
  assert.deepEqual(await post(origin, { do: 'hold', name: 'editor' }), { ok: true })
  assert.deepEqual(await post(origin, { do: 'accept', look: sent.look }), { ok: true })
  const later = await (await fetch(web.url + '/state')).json() as Any
  assert.deepEqual([later.waiting.length, later.work[0].title, later.shared[0].mine], [0, 'Quieter steps', 'held'])
  web.close()
  await assert.rejects(fetch(web.url))
})
