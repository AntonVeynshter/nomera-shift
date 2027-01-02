import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { ready, dot, type Any } from './looks-setup.mts'
import { openPage } from '../../src/workers/look-app.mjs'

const testOnly = { address: '127.0.0.1' } as const
function owner(url: string) {
  const { origin, hostname } = new URL(url)
  assert.equal(hostname, '127.0.0.1')
  const send = (input: object, mime = 'application/json', from = origin) => fetch(url + '/phone', {
    method: 'POST', headers: { origin: from, 'content-type': mime }, body: JSON.stringify(input), redirect: 'error',
  })
  const control = async (input: object, mime?: string) => {
    const reply = await send(input, mime)
    assert.equal(reply.status, 200)
    return await reply.json() as Any
  }
  return { send, control }
}

function phone(address: string) {
  const { origin, hostname, hash } = new URL(address)
  assert.equal(hostname, '127.0.0.1')
  assert.match(hash, /^#[a-zA-Z0-9_-]{43}$/)
  const send = (words: string, key = hash.slice(1)) => fetch(origin + '/send', {
    method: 'POST', body: new Uint8Array(dot(12)), redirect: 'error',
    headers: { origin, Authorization: 'Bearer ' + key, 'X-Shift-Words': encodeURIComponent(words), 'Content-Type': 'image/png' },
  })
  const read = (path = '/') => fetch(origin + path, { redirect: 'error', signal: AbortSignal.timeout(2000) })
  return { send, read, origin }
}

test('the phone only receives an upload form and creates one task without a pixel comparison', async t => {
  const f = await ready(t)
  const web = await openPage(f.profile(), undefined, testOnly)
  f.beforeCleanup.add(web.close)
  const { send, control } = owner(web.url), agent = await f.connect()
  assert.equal((await agent('phone', { action: 'start' })).ok, false)
  assert.equal((await send({ action: 'start' }, 'application/json', 'null')).status, 404)
  assert.equal((await send({ action: 'start' }, 'text/plain')).status, 404)
  assert.equal((await control({ action: 'start', address: '127.0.0.1' })).ok, false)
  const start = await control({ action: 'start' })
  assert.equal(start.ok, true)
  assert.equal(start.modules.length, 33)
  assert.ok(start.until - Date.now() > 590000 && start.until - Date.now() <= 600000)
  const mobile = phone(start.url)
  assert.notEqual(mobile.origin, new URL(web.url).origin)
  assert.equal((await control({ action: 'start' })).ok, false)
  await control({ action: 'stop', id: randomUUID() })
  const html = await (await mobile.read()).text()
  for (const hidden of [web.url, f.root, f.owner.sessionUuid, start.id, start.url, '/state', '/overview', '/do', '/shot/']) {
    assert.equal(html.includes(hidden), false)
  }
  for (const path of ['/state', '/usage', '/overview', '/do', new URL(web.url).pathname + '/state']) {
    assert.equal((await mobile.read(path)).ok, false)
  }
  assert.equal((await mobile.send('Wrong key', 'X'.repeat(43))).ok, false)
  assert.equal((await control({ action: 'touch', id: start.id })).active, true)
  const words = 'Move the tree & the bench + 20%'
  const response = await mobile.send(words)
  assert.equal(response.status, 204)
  assert.equal((await response.text()).length, 0)
  const result = await control({ action: 'touch', id: start.id })
  assert.deepEqual(result, { ok: true, active: false, received: true })
  await assert.rejects(mobile.read())
  const { tasks } = await (await fetch(web.url + '/overview')).json() as Any
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].title, words)
  const picked = await agent('next')
  assert.equal(picked.task, tasks[0].task)
  const sent = await agent('submit', { task: picked.task, after: 'p3.png' })
  assert.equal(sent.ok, true)
  assert.equal((await agent('accept', { look: sent.look })).ok, false)
  const { waiting } = await (await fetch(web.url + '/state')).json() as Any
  assert.ok(waiting[0].before && waiting[0].after)
  assert.equal(!!waiting[0].compare, false)
})

test('the owner can stop intake by beacon or by closing the foreground page', async t => {
  const f = await ready(t)
  const web = await openPage(f.profile(), undefined, testOnly)
  f.beforeCleanup.add(web.close)
  const { control } = owner(web.url)
  const first = await control({ action: 'start' })
  const one = phone(first.url)
  assert.equal((await one.read()).status, 200)
  assert.equal((await control({ action: 'stop', id: first.id }, 'text/plain;charset=UTF-8')).active, false)
  await assert.rejects(one.read())
  const second = await control({ action: 'start' })
  assert.notEqual(new URL(second.url).hash, new URL(first.url).hash)
  const two = phone(second.url)
  assert.equal((await two.read()).status, 200)
  web.close()
  await web.closed
  await assert.rejects(two.read())
})
