import assert from 'node:assert/strict'
import { createPrivateKey, sign } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { answer } from '../../src/workers/look.mjs'
import { createKey, signedText } from '../../src/workers/look-key.mjs'
import { openPage } from '../../src/workers/look-app.mjs'
import { alike } from '../../src/workers/look-rules.mjs'
import { ready, type Any } from './looks-setup.mts'

const jpeg = Buffer.concat([Buffer.from('ffd8ffe000104a46494600010100000100010000ffda000c03010002110311003f00', 'hex'), Buffer.alloc(40, 7), Buffer.from('ffd9', 'hex')])
async function page(t: any, profile: any) {
  const web = await openPage(profile()), { origin } = new URL(web.url)
  t.after(() => web.close())
  const post = async (body: object) => await (await fetch(web.url + '/do', { method: 'POST', headers: { 'content-type': 'application/json', origin }, body: JSON.stringify(body) })).json() as Any
  const draw = (body: Buffer, from = origin, type = 'image/jpeg') => fetch(web.url + '/marked', { method: 'POST', headers: { 'content-type': type, origin: from }, body: new Uint8Array(body) })
  const state = async () => await (await fetch(web.url + '/state')).json() as Any
  return { web, origin, post, draw, state }
}
const lamp = { x: 0.6, y: 0.25, w: 0.2, h: 0.25, words: 'Warmer light' }, planks = { x: 0.4, y: 0.6, w: 0.3, h: 0.3, words: 'Less shine' }

test('marks reach the agent with words, places and a copy of the picture, and stay beside the next try', async t => {
  const { connect, profile, root, cli } = await ready(t)
  const { post, draw, state, origin } = await page(t, profile), fox = await connect()
  const sent = await fox('submit', { title: 'Lamp', place: 'West pier', before: 'p0.png', after: 'p1.png' }), original = readFileSync(join(root, 'p1.png'))
  assert.equal((await draw(jpeg, 'https://example.com')).status, 404)
  assert.equal((await draw(jpeg, origin, 'image/png')).status, 404)
  assert.equal((await draw(Buffer.from('no picture at all, only words'))).status, 500)
  const { picture } = await (await draw(jpeg)).json() as Any
  assert.match((await post({ do: 'accept', look: sent.look, marks: [lamp] })).say, /Send it back/)
  assert.equal((await post({ do: 'return', look: sent.look, marks: [{ ...lamp, x: 0.9 }] })).ok, false)
  assert.equal((await post({ do: 'return', look: sent.look, marks: [{ ...lamp, words: ' ' }] })).ok, false)
  assert.deepEqual(await post({ do: 'return', look: sent.look, marks: [lamp, planks], picture }), { ok: true })
  assert.equal((await cli(['task', 'show', sent.task])).task.state, 'open')

  const mine = await fox('next')
  assert.deepEqual(mine.marks, [{ at: [0.6, 0.25, 0.2, 0.25], words: 'Warmer light' }, { at: [0.4, 0.6, 0.3, 0.3], words: 'Less shine' }])
  assert.equal(mine.personSaid, undefined)
  assert.match(mine.picture, /marked-[0-9a-f]{16}\.jpg$/)
  assert.deepEqual(readFileSync(mine.picture), jpeg)
  assert.deepEqual(readFileSync(join(root, 'p1.png')), original)
  const shown = await fox('show', { look: sent.look })
  assert.equal(shown.marks.length, 2)
  assert.ok(existsSync(shown.marked))

  const again = await fox('submit', { task: sent.task, before: 'p0.png', after: 'p2.png' })
  assert.equal(again.ok, true, JSON.stringify(again))
  const w = (await state()).waiting[0]
  assert.deepEqual([w.lastSpots, w.place, w.attempt], [[lamp, planks], 'West pier', 2])
  assert.deepEqual(Buffer.from(await (await fetch(origin + w.lastShot.src)).arrayBuffer()), jpeg)
  // As before, words alone are enough.
  assert.deepEqual(await post({ do: 'return', look: again.look, words: 'Closer to evening' }), { ok: true })
  assert.deepEqual([(await fox('next')).marks, (await fox('next')).personSaid], [undefined, 'Closer to evening'])
})

test('many long marks still fit into one ordinary reply, the rest is one call away', async t => {
  const { connect, profile } = await ready(t)
  const fox = await connect(), long = 'Ø'.repeat(200), marks = Array.from({ length: 8 }, (_, i) => ({ x: i / 10, y: 0.1, w: 0.1, h: 0.1, t: i, words: i + long.slice(1) }))
  const sent = await fox('submit', { title: 'Ø'.repeat(199), after: 'p1.png' })
  answer(profile(), { look: sent.look, choice: 'return', words: 'Ø'.repeat(500), marks }, 'page')
  const mine = await fox('next')
  assert.ok(Buffer.byteLength(JSON.stringify(mine)) < 2048, String(Buffer.byteLength(JSON.stringify(mine))))
  assert.ok(mine.marks.length >= 1 && mine.moreMarks.startsWith(8 - mine.marks.length + '.'))
  let text = '', page = await fox('show', { look: sent.look })
  assert.equal(page.encoding, 'json-fragment')
  assert.throws(() => answer(profile(), { look: sent.look, choice: 'return', words: 'Ø'.repeat(500), marks: marks.slice(1) }, 'page'), /ALREADY_ANSWERED/)
  for (;;) {
    text += page.text
    if (page.nextOffset === null) break
    page = await fox('show', { look: sent.look }, { offset: page.nextOffset, snapshot: page.snapshot })
  }
  assert.equal(JSON.parse(text).marks.length, 8)
})

test('a signature covers the marks too', async t => {
  const { connect, profile, parent, see } = await ready(t)
  const fox = await connect(), sent = await fox('submit', { title: 'Lamp', after: 'p1.png' })
  const { file } = createKey(profile(), join(parent, 'k.pem'), createExecutionContext())
  const asked = see().waiting[0]!.token!, by = (marks: object[]) => sign(null, Buffer.from(signedText(asked, 'return', '', marks)), createPrivateKey(readFileSync(file))).toString('base64url')
  assert.throws(() => answer(profile(), { look: sent.look, choice: 'return', marks: [planks], signature: by([lamp]) }, 'page'), /SIGNATURE_WRONG/)
  assert.throws(() => answer(profile(), { look: sent.look, choice: 'return', marks: [lamp] }, 'page'), /SIGNATURE_REQUIRED/)
  assert.equal(answer(profile(), { look: sent.look, choice: 'return', marks: [lamp], signature: by([lamp]) }, 'page').state, 'sent back')
})

test('"always" makes a rule only by the person, agents read it with the task and before they submit', async t => {
  const { connect, profile, owl, call, fox: me } = await ready(t)
  const { post, state } = await page(t, profile), fox = await connect(), bird = await connect(owl)
  const sent = await fox('submit', { title: 'Lamp', place: 'West pier', after: 'p1.png' })
  assert.deepEqual(await post({ do: 'return', look: sent.look, words: 'The horizon is not level', always: [{ words: 'The horizon stays level' }, { words: 'No lamp brighter than the sun', place: 'West pier' }] }), { ok: true })
  assert.deepEqual((await state()).rules.map((r: Any) => [r.text, r.place]), [['The horizon stays level', undefined], ['No lamp brighter than the sun', 'West pier']])
  // With the task: the rule for the whole project, and the one for the place this work belongs to.
  assert.deepEqual((await fox('next')).rules, ['The horizon stays level', 'West pier: No lamp brighter than the sun'])
  assert.equal((await fox('submit', { task: sent.task, after: 'p2.png' })).ok, true)
  // Somebody who has not seen them is stopped once, with the words, and then goes on.
  const first = await bird('submit', { title: 'Boat', place: 'west pier', after: 'p3.png' })
  assert.equal(first.error.code, 'RULES_FIRST')
  assert.match(first.error.say, /1\) The horizon stays level 2\) West pier: No lamp/)
  assert.equal((await bird('submit', { title: 'Boat', place: 'west pier', after: 'p3.png' })).ok, true)
  assert.deepEqual((await bird('rules', { place: 'Garden' })).rules, ['The horizon stays level'])

  const { id } = (await state()).rules[0]
  for (const [action, data] of [['revoke', { id, request: 'r1', previous: 1, reason: 'x' }], ['replace', { id, request: 'r2', previous: 1, effect: 'notice', text: 'x' }],
    ['publish', { id: 'person-rule-mine', request: 'r3', effect: 'notice', text: 'x', scope: { kind: 'project' } }]] as const)
    assert.equal((await call('directive', action, data, me)).error.code, 'PERSON_ONLY')
  for (const action of ['rule', 'unrule']) assert.equal((await fox(action, { id })).error.code, 'PERSON_ONLY')
  // The same journal as every other directive, so existing readers show it too.
  assert.ok((await call('directive', 'list', {}, me)).items.some((e: Any) => e.id === id && e.effect === 'notice'))
  assert.deepEqual(await post({ do: 'unrule', id }), { ok: true })
  assert.equal((await state()).rules.length, 1)
  assert.deepEqual((await bird('rules')).rules, [])
})

test('the second time almost the same words are offered as a rule, and nothing is saved without a press', async t => {
  const { connect, profile } = await ready(t)
  const { post, state } = await page(t, profile), fox = await connect()
  const show = async (title: string, after: string) => (await fox('submit', { title, place: 'West pier', after })).look
  assert.equal((await post({ do: 'return', look: await show('One', 'p1.png'), words: 'The light is too cold' })).suggest, undefined)
  const second = await post({ do: 'return', look: await show('Two', 'p2.png'), marks: [{ ...lamp, words: 'light still too cold here' }] })
  assert.deepEqual(second.suggest, [{ words: 'light still too cold here', before: 'The light is too cold' }])
  assert.deepEqual((await state()).rules, [])
  assert.deepEqual(await post({ do: 'rule', words: 'Lamps are never cold', place: 'West pier' }), { ok: true })
  assert.deepEqual(await post({ do: 'rule', words: 'lamps are never cold!', place: 'west pier' }), { ok: true })
  assert.equal((await state()).rules.length, 1)
  assert.deepEqual(await post({ do: 'rule', words: 'Cold light is wrong' }), { ok: true })
  assert.equal((await post({ do: 'return', look: await show('Three', 'p3.png'), words: 'Cold light again' })).suggest, undefined)
})

test('alike finds the same wish in other words and leaves different wishes alone', () => {
  for (const [a, b] of [['make the light warmer', 'Warmer light, please'], ['The boat is too close', 'boat still too close'], ['Too dark', 'It is still very dark!'],
    ['Η βάρκα είναι κοντά', 'βάρκα ακόμα κοντά'], ['Das Licht ist zu kalt', 'Licht noch immer zu kalt']] as const)
    assert.ok(alike(a, b), a + ' / ' + b)
  for (const [a, b] of [['make it warmer', 'make it colder'], ['The boat is too close', 'The lamp is too bright'], ['Less fog', 'More light'], ['water is flat', 'watch the hands'],
    ['βάρκα κοντά', 'λάμπα κοντά'], ['Zu dunkel', 'Zu laut']] as const)
    assert.ok(!alike(a, b), a + ' / ' + b)
})
