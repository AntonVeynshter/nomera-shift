// One temporary sample, exercised through the live page and its scripted clients.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openPage } from '../../src/workers/look-app.mjs'
import { prepare, revise } from '../../src/workers/look-demo.mjs'
import { pixels } from '../../src/workers/look-check.mjs'
import type { Any } from './looks-setup.mts'

test('the pier demo runs the complete review loop on local samples', async t => {
  const parent = mkdtempSync(join(tmpdir(), 'shift-look-'))
  let web: Awaited<ReturnType<typeof openPage>> | undefined
  t.after(async () => {
    web?.close()
    await web?.closed
    rmSync(parent, { recursive: true, force: true, maxRetries: 10 })
  })
  const d = await prepare(parent)
  web = await openPage(d.p)
  const base = web.url, { origin, hostname } = new URL(base)
  assert.equal(hostname, '127.0.0.1')
  const get = async (path: string) => {
    const response = await fetch(base + path, { redirect: 'error' })
    assert.equal(response.status, 200)
    return await response.json() as Any
  }
  const act = async (data: object) => {
    const response = await fetch(base + '/do', { method: 'POST', headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify(data), redirect: 'error' })
    assert.equal(response.status, 200)
    const result = await response.json() as Any
    assert.equal(result.ok, true, JSON.stringify(result))
  }
  const media = async (path: string) => {
    const response = await fetch(origin + path, { redirect: 'error' })
    assert.equal(response.status, 200)
    return Buffer.from(await response.arrayBuffer())
  }
  const [fox, owl, gull, seal] = d.workers
  assert.ok(fox && owl && gull && seal)
  const state = await get('/state'), rows = await get('/overview')
  assert.equal(state.waiting.length, 4)
  const [lamp, boat, weather, feet] = state.waiting
  assert.equal(lamp.look, d.first)
  assert.deepEqual(lamp.points, ['Light on the planks', 'Lamp color'])
  assert.deepEqual(boat.kept, ['Red hull'])
  assert.deepEqual(boat.points, ['Size'])
  assert.ok(boat.lastShot && boat.lastSpots.length)
  assert.equal(weather.variants.length, 2)
  assert.equal(feet.after.audio, true)
  for (const clip of [feet.before, feet.after]) {
    const audio = await media(clip.src)
    assert.equal(audio.toString('ascii', 0, 4), 'RIFF')
    assert.ok(audio.readUInt32LE(40) / audio.readUInt32LE(28) >= 5)
  }
  assert.equal(rows.tasks.length, 8)
  assert.ok(rows.agents.some((r: Any) => r.machine === 'Workshop' && r.waiting.includes('editor')))
  assert.ok(rows.history.some((r: Any) => r.choice === 'Sailboat'))
  assert.ok(rows.history.some((r: Any) => r.outcome === 'returned'))
  const task = () => get('/task?task=' + fox.task)
  const initial = await task()
  assert.equal(initial.reference.before.src, lamp.before.src)
  assert.notDeepEqual(await media(initial.reference.marked.src), await media(lamp.before.src))
  const { usage, timing } = await get('/usage')
  assert.deepEqual([usage.total.input, usage.total.output, usage.total.records, usage.total.partial], ['90000', '16000', 6, true])
  assert.deepEqual(usage.total.estimated, [{ currency: 'USD', amount: '0.23' }])
  assert.equal(usage.model.length, 3)
  assert.ok(usage.week.length >= 3)
  assert.equal(timing.firstPass, 1)
  await act({ do: 'return', look: d.first, review: { decisions: [
    { point: lamp.points[0], good: true }, { point: lamp.points[1], good: false, words: 'Use a warmer light.' }] } })
  const retry = async (w: typeof fox) => revise(d, w, async () => true, () => {})
  await retry(fox)
  const again = (await get('/state')).waiting.find((c: Any) => c.look === fox.look)
  assert.deepEqual(again.points, [lamp.points[1]])
  assert.deepEqual(again.kept, [lamp.points[0]])
  assert.equal(again.before.src, lamp.before.src)
  assert.notEqual(again.after.src, lamp.after.src)
  const before = pixels(await media(lamp.after.src)), after = pixels(await media(again.after.src))
  assert.ok(before && after)
  const split = Math.ceil(0.66 * before.height) * before.width * 4
  assert.ok(Buffer.from(before.data).subarray(split).equals(after.data.subarray(split)), 'approved planks changed')
  assert.ok(!Buffer.from(before.data).subarray(0, split).equals(after.data.subarray(0, split)), 'lamp did not change')
  await act({ do: 'accept', look: fox.look, review: { decisions: [{ point: lamp.points[1], good: true }] } })
  const accepted = fox.look
  await act({ do: 'reopen', look: accepted, words: 'Make it softer.' })
  await retry(fox)
  const changed = await task()
  assert.equal(changed.attempts.length, 3)
  assert.equal(changed.attempts[1].reopened.words, 'Make it softer.')
  assert.deepEqual(changed.attempts[0].kept, [lamp.points[0]])
  const versions = new Set([boat.look])
  for (let n = 0; n < 4; n++) {
    await act({ do: 'return', look: owl.look, review: { decisions: [{ point: 'Size', good: false, words: 'Adjust again.' }] } })
    await retry(owl)
    assert.equal(versions.has(owl.look), false)
    versions.add(owl.look)
  }
  await act({ do: 'return', look: seal.look, marks: [{ x: 0, y: 0, w: 0, h: 0, t: 1.25, words: 'Quieter here.' }] })
  await retry(seal)
  assert.equal((await get('/task?task=' + seal.task)).attempts[1].marks[0].t, 1.25)
  await act({ do: 'return', look: gull.look, words: 'Try a lighter version.' })
  await retry(gull)
  await act({ do: 'accept', look: gull.look, review: { variant: 'Thin haze' } })
  assert.ok((await get('/overview')).history.some((r: Any) => r.choice === 'Thin haze'))
})
