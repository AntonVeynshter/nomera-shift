// Every listener and client in this file uses loopback only.
import assert from 'node:assert/strict'
import { request, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http'
import { test, type TestContext } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { receive } from '../../src/workers/look-phone.mjs'
import { dot } from './looks-setup.mts'

const html = '<!doctype html><title>Send a picture</title>'
const photo = dot(45), note = 'Align this lamp with the wall & reduce brightness by 5%.'
const jpeg = Buffer.from('ffd8ffdb004300' + '01'.repeat(64) + 'ffc0000b080001000101011100' +
  'ffc400140001' + '00'.repeat(16) + 'ffc400141001' + '00'.repeat(16) + 'ffda0008010100003f003fffd9', 'hex')
type Reply = { status: number; headers: IncomingHttpHeaders; text: string }
async function prompt(closed: Promise<void>) {
  await Promise.race([closed, wait(5000, undefined, { ref: false }).then(() => assert.fail('Listener did not close'))])
}
async function start(t: TestContext, options = {}, failing = false) {
  const saved: { bytes: Buffer; mime: string; words: string }[] = []
  const web = await receive('127.0.0.1', html, (bytes: Buffer, mime: string, words: string) => {
    saved.push({ bytes, mime, words })
    if (failing) throw Error('Private project details')
  }, options)
  t.after(() => web.close())
  const { hostname, port, origin, hash } = new URL(web.url)
  assert.equal(hostname, '127.0.0.1')
  assert.match(hash, /^#[a-zA-Z0-9_-]{43}$/)
  assert.equal(Buffer.from(hash.slice(1), 'base64url').length, 32)
  const target = { hostname: '127.0.0.1', port, agent: false as const }
  const headers = { origin, authorization: 'Bearer ' + hash.slice(1), 'content-type': 'image/png', 'x-shift-words': encodeURIComponent(note) }
  function call(method: string, path: string, options: OutgoingHttpHeaders = {}, bytes?: Buffer): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const client = request({ ...target, method, path, headers: options }, res => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', chunk => { text += chunk })
        res.on('error', reject)
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }))
      })
      client.setTimeout(5000, () => client.destroy(Error('Upload timed out')))
      client.on('error', reject)
      client.end(bytes)
    })
  }
  const send = (extra: OutgoingHttpHeaders = {}, data = photo) => call('POST', '/send', { ...headers, ...extra }, data)
  async function partial() {
    const client = request({ ...target, method: 'POST', path: '/send', headers: { ...headers, 'content-length': photo.length } })
    client.on('error', () => { /* An interrupted body is closed by the receiver. */ })
    t.after(() => { client.destroy() })
    const closed = new Promise<void>(resolve => client.once('close', resolve))
    await new Promise<void>((resolve, reject) => client.write(photo.subarray(0, 5), e => e ? reject(e) : resolve()))
    return { closed }
  }
  return { web, saved, headers, call, send, partial }
}

function denied(r: Reply) {
  assert.equal(r.status, 400)
  assert.equal(r.text, '')
  assert.equal(r.headers['access-control-allow-origin'], undefined)
}

test('the phone gets a fixed form, never the project or a decision control', async t => {
  const { web, call, saved, send, headers } = await start(t)
  const page = await call('GET', '/')
  assert.equal(page.status, 200)
  assert.equal(page.text, html)
  assert.equal(page.headers['cache-control'], 'no-store')
  assert.equal(page.headers['referrer-policy'], 'no-referrer')
  assert.equal(page.headers['x-frame-options'], 'DENY')
  assert.equal(page.headers['x-content-type-options'], 'nosniff')
  for (const path of ['/state', '/overview', '/task?task=x', '/usage', '/shot/' + '0'.repeat(64), '/send', '/?key=x'])
    denied(await call('GET', path, headers))
  denied(await call('POST', '/do', headers, photo))
  denied(await call('OPTIONS', '/send', headers))
  denied(await call('GET', '/', { host: '127.0.0.1' }))
  denied(await send({ host: '127.0.0.1' }))
  denied(await send({ origin: 'http://127.0.0.1:1' }))
  denied(await send({ origin: 'null' }))
  denied(await send({ authorization: '' }))
  denied(await send({ authorization: 'Bearer ' + 'x'.repeat(43) }))
  assert.equal(saved.length, 0)
  const sent = await send()
  assert.equal(sent.status, 204)
  assert.equal(sent.text, '')
  assert.deepEqual(saved, [{ bytes: photo, mime: 'image/png', words: note }])
  await prompt(web.closed)
  await assert.rejects(send())
})

test('bad words, MIME, size and image data are retryable with the same key', async t => {
  const { web, saved, send } = await start(t)
  for (const value of ['', '%20', '%0Aline', '%zz', 'x'.repeat(501)]) denied(await send({ 'x-shift-words': value }))
  denied(await send({ 'content-type': 'image/jpeg' }))
  denied(await send({ 'content-type': 'application/json' }))
  denied(await send({ 'content-length': 12 * 1024 * 1024 + 1 }))
  denied(await send({}, Buffer.alloc(0)))
  denied(await send({}, photo.subarray(0, -5)))
  denied(await send({ 'content-type': 'image/jpeg' }, jpeg.subarray(0, -2)))
  assert.equal(saved.length, 0)
  const words = 'x'.repeat(498) + ' \u00e9'
  assert.equal((await send({ 'content-type': 'image/jpeg', 'x-shift-words': encodeURIComponent(words) }, jpeg)).status, 204)
  assert.deepEqual(saved, [{ bytes: jpeg, mime: 'image/jpeg', words }])
  await prompt(web.closed)
})

test('two simultaneous sends leave one save and deliver the successful response before shutdown', async t => {
  const { web, saved, send } = await start(t)
  const results = await Promise.allSettled([send(), send()])
  const replies = results.flatMap(r => r.status === 'fulfilled' ? [r.value] : [])
  assert.equal(replies.filter(r => r.status === 204 && r.text === '').length, 1)
  for (const r of replies) if (r.status !== 204) denied(r)
  await prompt(web.closed)
  assert.equal(saved.length, 1)
})

test('a failed save cannot expose an exception or reuse the key', async t => {
  const { web, saved, send } = await start(t, {}, true)
  denied(await send())
  await prompt(web.closed)
  await assert.rejects(send())
  assert.equal(saved.length, 1)
})

test('closing the listener stops a partial body immediately and remains safe to repeat', async t => {
  const { web, partial, saved } = await start(t)
  const pending = await partial()
  web.close()
  web.close()
  web.touch()
  await Promise.all([prompt(web.closed), prompt(pending.closed)])
  assert.equal(saved.length, 0)
})

test('the hard limit cuts off an unfinished upload even with an owner heartbeat', async t => {
  const { web, partial, saved } = await start(t, { ttl: 500 })
  const beat = setInterval(web.touch, 100)
  try {
    const pending = await partial()
    await Promise.all([prompt(web.closed), prompt(pending.closed)])
    assert.equal(saved.length, 0)
  } finally { clearInterval(beat) }
})

test('an absent owner closes access before the ten minute limit', async t => {
  const { web, call, saved } = await start(t, { idle: 500 })
  const beat = setInterval(web.touch, 100)
  try {
    await wait(650)
    assert.equal((await call('GET', '/')).status, 200)
  } finally { clearInterval(beat) }
  await prompt(web.closed)
  assert.ok(Date.now() < web.until)
  assert.equal(saved.length, 0)
})
