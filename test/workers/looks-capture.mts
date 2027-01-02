import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { answer as hostAnswer } from '../../src/workers/link-host.mjs'
import { line } from '../../src/workers/link-protocol.mjs'
import { farRun } from '../../src/workers/look-far.mjs'
import { actor } from './fixture.mts'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import { openPage } from '../../src/workers/look-app.mjs'
import { dot, ready, type Any } from './looks-setup.mts'

const hash = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const area = { x: 0.1, y: 0.2, w: 0.4, h: 0.3 }
// A single grey pixel with a one-symbol DC table and a one-symbol AC table.
const jpeg = Buffer.from('ffd8ffdb004300' + '01'.repeat(64) + 'ffc0000b080001000101011100' +
  'ffc400140001' + '00'.repeat(16) + 'ffc400141001' + '00'.repeat(16) + 'ffda0008010100003f003fffd9', 'hex')

async function project(t: TestContext) {
  const f = await ready(t)
  async function open() {
    const web = await openPage(f.profile()), { origin, hostname } = new URL(web.url)
    f.beforeCleanup.add(web.close)
    assert.equal(hostname, '127.0.0.1')
    const get = async (path: string) => {
      const r = await fetch(web.url + path, { redirect: 'error' })
      assert.equal(r.status, 200)
      return await r.json() as Any
    }
    const photo = async (src: string) => {
      assert.ok(src.startsWith(new URL(web.url).pathname + '/shot/'))
      const r = await fetch(origin + src, { redirect: 'error' })
      assert.equal(r.status, 200)
      return Buffer.from(await r.arrayBuffer())
    }
    const upload = (b: Buffer, type = 'image/png', from = origin) => fetch(web.url + '/capture', {
      method: 'POST', headers: { origin: from, 'content-type': type }, body: new Uint8Array(b), redirect: 'error',
    })
    const keep = async (b: Buffer, type?: string) => {
      const response = await upload(b, type)
      assert.equal(response.status, 200)
      const { picture } = await response.json() as { picture: string }
      assert.equal(picture, hash(b))
      return picture
    }
    const post = async (body: object) => {
      const r = await fetch(web.url + '/do', { method: 'POST', redirect: 'error',
        headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) })
      assert.equal(r.status, 200)
      return await r.json() as { ok: boolean; say?: string }
    }
    const tasks = async () => (await get('/overview')).tasks as { title: string; task: string }[]
    const detail = (task: string) => get('/task?task=' + encodeURIComponent(task))
    return { web, upload, keep, post, get, tasks, detail, photo }
  }
  return { ...f, open, ...await open() }
}

test('the original, marked copy and selection reach the agent and remain with the task', async t => {
  const { keep, detail, photo, tasks, post, call, fox, owl, connect, get, cli } = await project(t)
  const original = dot(47), marked = dot(89)
  const picture = await keep(original), copy = await keep(marked)
  const words = 'Move the lamp to the other side'
  const input = { do: 'capture', words, request: randomUUID(), picture, marked: copy, area }
  const agent = await connect(), another = await connect(owl)
  assert.equal((await agent('capture', input)).ok, false)
  assert.equal((await call('look', 'capture', input, fox)).ok, false)
  assert.deepEqual(await tasks(), [])
  const created = await post(input)
  assert.equal(created.ok, true, created.say)
  const all = await tasks()
  assert.equal(all.length, 1)
  const task = all[0]!.task, pending = await detail(task)
  assert.equal(pending.title, words)
  assert.equal(pending.requested, 'You')
  assert.deepEqual(pending.attempts, [])
  assert.deepEqual(pending.reference.area, area)
  assert.deepEqual(await photo(pending.reference.before.src), original)
  assert.deepEqual(await photo(pending.reference.marked.src), marked)
  for (const result of [await agent('next'), await call('look', 'next', {}, fox)]) {
    assert.equal(result.task, task)
    assert.deepEqual(result.area, area)
    assert.deepEqual(readFileSync(result.before), original)
    assert.deepEqual(readFileSync(result.picture), marked)
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 2048)
  }
  assert.equal((await another('submit', { task, after: 'p1.png' })).ok, false)
  const sent = await agent('submit', { task, after: 'p2.png' })
  assert.equal(sent.ok, true, JSON.stringify(sent))
  const waiting = (await get('/state')).waiting[0]
  assert.deepEqual(await photo(waiting.before.src), original)
  assert.deepEqual(await photo(waiting.after.src), dot(80))
  assert.equal((await agent('accept', { look: sent.look })).ok, false)
  assert.equal((await post({ do: 'return', look: sent.look, words: 'A little higher' })).ok, true)
  const revised = await agent('next')
  assert.deepEqual(readFileSync(revised.before), original)
  const again = await agent('submit', { task, after: 'p3.png' })
  assert.equal((await post({ do: 'accept', look: again.look })).ok, true)
  assert.equal((await cli(['task', 'show', task])).task.state, 'completed')
  const history = await detail(task)
  assert.deepEqual(history.reference, pending.reference)
  assert.equal(history.attempts.length, 2)
  for (const attempt of history.attempts) assert.deepEqual(await photo(attempt.before.src), original)
})

test('the same request creates one task across a double click, lost reply and page restart', async t => {
  const { keep, post, tasks, open, web } = await project(t)
  const picture = await keep(jpeg, 'image/jpeg')
  const input = { do: 'capture', picture, words: 'Review the horizon', request: randomUUID() }
  const results = await Promise.all([post(input), post(input)])
  assert.deepEqual(results.map(r => r.ok), [true, true])
  const first = await tasks()
  assert.equal(first.length, 1)
  assert.equal((await post({ ...input, words: 'Different words' })).ok, false)
  assert.equal((await post({ ...input, picture: await keep(dot(9)) })).ok, false)
  assert.deepEqual(await tasks(), first)
  web.close()
  await web.closed
  const another = await open()
  assert.equal(await another.keep(jpeg, 'image/jpeg'), picture)
  assert.equal((await another.post(input)).ok, true)
  assert.deepEqual(await another.tasks(), first)
  const details = await another.detail(first[0]!.task)
  assert.deepEqual(await another.photo(details.reference.before.src), jpeg)
  assert.equal((await another.post({ ...input, request: randomUUID(), words: 'A second issue in the same picture' })).ok, true)
  assert.equal((await another.tasks()).length, 2)
})

test('capture refuses another origin, mismatched formats, damaged pictures and oversized bodies', async t => {
  const { upload, tasks, keep } = await project(t)
  const bytes = dot(31)
  for (const response of [
    await upload(bytes, 'image/png', 'null'), await upload(bytes, 'image/png', 'http://127.0.0.1:1'),
    await upload(bytes, 'image/jpeg'), await upload(jpeg), await upload(bytes, 'text/plain'),
    await upload(bytes.subarray(0, -6)), await upload(jpeg.subarray(0, -2), 'image/jpeg'), await upload(Buffer.alloc(0)),
  ]) {
    assert.equal(response.ok, false)
    await response.arrayBuffer()
  }
  const oversized = Buffer.alloc(12 * 1024 * 1024 + 1)
  bytes.copy(oversized)
  const tooBig = await upload(oversized)
  assert.equal(tooBig.ok, false)
  await tooBig.arrayBuffer()
  assert.deepEqual(await tasks(), [])
  assert.equal(await keep(bytes), hash(bytes))
})

test('invalid words, unknown media or an off-image selection leave the uploaded picture available for retry', async t => {
  const { keep, tasks, post, detail, photo } = await project(t)
  const bytes = dot(36), picture = await keep(bytes)
  const good = { do: 'capture', request: randomUUID(), words: 'Check the foreground', picture, area }
  for (const bad of [{ words: '  ' }, { words: 'x'.repeat(501) }, { picture: '0'.repeat(64) }, { marked: '1'.repeat(64) },
    { area: { ...area, x: -0.1 } }, { area: { ...area, h: 1 } }, { request: '' }]) {
    const result = await post({ ...good, ...bad })
    assert.equal(result.ok, false, JSON.stringify(bad))
    assert.ok(result.say)
  }
  assert.deepEqual(await tasks(), [])
  assert.equal((await post(good)).ok, true)
  const one = await tasks()
  assert.equal(one.length, 1)
  const reference = (await detail(one[0]!.task)).reference
  assert.deepEqual(await photo(reference.before.src), bytes)
})

test('the linked holder gets local copies of both request pictures and can return just the result', async t => {
  const f = await project(t)
  const picture = await f.keep(dot(7)), marked = await f.keep(dot(9))
  const request = { do: 'capture', request: randomUUID(), words: 'Move this shape', picture, marked, area }
  assert.equal((await f.post(request)).ok, true)
  const root = join(f.parent, 'local'), grant = join(f.parent, 'test-access.json')
  const link = { alias: 'desk', project: String(f.config.projectId), shared: [] }
  // In-process transport. No network connection or SSH command.
  mkdirSync(root)
  writeFileSync(grant, JSON.stringify({ enabled: true, project: link.project, root: f.root, ...actor(), name: 'Local', access: 'work', look: true }))
  const run = farRun('claude', root, link, async (_host: string, frame: string) => line(await hostAnswer(grant, frame)))
  const go = (action: string, input = {}): Promise<Any> => run('desk', action, input, {}) as Promise<Any>
  const picked = await go('next')
  assert.equal(picked.task, (await f.tasks())[0]!.task, JSON.stringify(picked))
  assert.equal(hash(readFileSync(picked.before)), picture)
  assert.equal(hash(readFileSync(picked.picture)), marked)
  assert.equal(Buffer.byteLength(JSON.stringify(picked)) <= 2048, true)
  writeFileSync(join(root, 'result.png'), dot(93))
  const result = await go('submit', { task: picked.task, after: 'result.png' })
  assert.equal(result.state, 'waits for the person', JSON.stringify(result))
  assert.equal((await go('accept', { look: result.look })).ok, false)
  const page = await f.get('/state')
  assert.equal(hash(await f.photo(page.waiting[0].before.src)), picture)
})
