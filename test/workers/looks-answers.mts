import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { DatabaseSync } from 'node:sqlite'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { addTask, answer, say } from '../../src/workers/look.mjs'
import { answers } from '../../src/workers/look-answers.mjs'
import { person } from '../../src/workers/look-key.mjs'
import { keepMarked } from '../../src/workers/look-media.mjs'
import { addRule, dropRule } from '../../src/workers/look-rules.mjs'
import { dot, ready, type Any } from './looks-setup.mts'

async function room(t: TestContext) {
  const f = await ready(t), ctx = createExecutionContext
  const read = (actor: { name: string; sessionUuid: string } = f.fox, body: object = {}, far = false) => answers(f.profile(), actor, body, ctx(), far)
  const snapshot = () => coordinate(f.profile(), false, ctx(), (db: DatabaseSync) =>
    db.prepare('SELECT key,value FROM meta ORDER BY key').all())
  return { ...f, read, snapshot }
}

test('replies belong to one submitting session, preserve marks and survive rereading', async t => {
  const { fox, owl, call, profile, read, snapshot, connect } = await room(t)
  const first = await call('look', 'submit', { title: 'Pier', points: ['Lamp', 'Boat'], after: 'p1.png' }, fox)
  assert.deepEqual(read(), { items: [], wishes: [], rules: [] })
  const review = { decisions: [{ point: 'Lamp', good: true }, { point: 'Boat', good: false, words: 'Move it east' }] }
  const mark = { x: 0.1, y: 0.3, w: 0.25, h: 0.2, words: 'Here', point: 'Boat' }
  const marked = keepMarked(profile(), dot(47))
  answer(profile(), { look: first.look, choice: 'return', review, marks: [mark], marked, words: 'Keep the glow' }, 'page')
  say(profile(), first.task, 'Use the same lens')
  say(profile(), first.task, 'Show the trees too')
  const before = snapshot(), reply = read().items[0]!
  assert.equal(reply.state, 'sent back')
  assert.equal(reply.words, 'Keep the glow')
  assert.deepEqual(reply.review, review)
  assert.deepEqual(reply.marks, [{ at: [0.1, 0.3, 0.25, 0.2], words: 'Here', point: 'Boat' }])
  assert.deepEqual(reply.person, ['Show the trees too', 'Use the same lens'])
  assert.deepEqual(readFileSync(reply.picture!), dot(47))
  assert.equal(read(fox, {}, true).items[0]?.picture, basename(reply.picture!))
  assert.deepEqual(read({ ...fox, sessionUuid: fox.sessionUuid.toUpperCase() }).items[0], reply)
  assert.deepEqual(read({ ...owl, name: fox.name }), { items: [], wishes: [], rules: [] })
  for (const data of [{ session: fox.sessionUuid }, { actor: fox }, { task: first.task }, { look: first.look }, { all: true }])
    assert.throws(() => read(owl, data))
  assert.deepEqual(snapshot(), before)
  const next = await (await connect())('next')
  assert.equal(next.task, first.task)
  assert.equal(next.person.length, 2)
  const again = await call('look', 'submit', { task: first.task, after: 'p2.png' }, fox)
  answer(profile(), { look: again.look, choice: 'accept', review: { decisions: [{ point: 'Boat', good: true }] } }, 'page')
  const result = read().items
  assert.deepEqual(result.map((x: Any) => x.state), ['accepted', 'sent back'])
  assert.equal(result[0]?.person, undefined)
  assert.deepEqual(result[1]?.person, reply.person)
})

test('open wishes are genuine owner requests and private follow-ups do not become general notices', async t => {
  const { fox, owl, call, profile, read, snapshot, cli, add } = await room(t)
  const ctx = createExecutionContext
  const by = coordinate(profile(), true, ctx(), (db: DatabaseSync) => person(db, profile()))
  const sent = await call('look', 'submit', { title: 'Pier', after: 'p1.png' }, fox)
  answer(profile(), { look: sent.look, choice: 'accept', words: 'Private follow-up', review: { follow: true } }, 'page')
  const follow = read().items[0]?.followUp
  assert.ok(follow)
  assert.equal(read().wishes[0]?.task, follow)
  assert.deepEqual(read(owl).wishes, [])
  await add('other', 'Agent request', 'developer', ['--source', 'person'])
  const request = addTask(profile(), 'A new footbridge')
  say(profile(), request.task, 'Make it narrow')
  addRule(profile(), by, 'Keep the horizon level', undefined, ctx())
  addRule(profile(), by, 'Use the blue lamp', 'Pier', ctx())
  const gone = addRule(profile(), by, 'Remove this rule', undefined, ctx())
  dropRule(profile(), by, gone.id, ctx())
  const before = snapshot(), free = read(owl)
  assert.deepEqual(free.wishes, [{ ...request, person: ['Make it narrow'] }])
  assert.equal(free.rules.length, 2)
  assert.deepEqual(read(owl, { place: 'Road' }).rules, ['Keep the horizon level'])
  assert.deepEqual(snapshot(), before)
  const claim = await cli(['task', 'claim', request.task, '--revision', '2', '--request-id', randomUUID()], fox)
  assert.equal(claim.ok, true, JSON.stringify(claim))
  assert.deepEqual(read(owl).wishes, [])
  const transfer = await cli(['task', 'transfer', request.task, '--to-agent-id', owl.sessionUuid,
    '--to-agent', owl.name, '--reason', 'Taking over', '--request-id', randomUUID()], fox)
  assert.equal(transfer.ok, true, JSON.stringify(transfer))
  assert.doesNotMatch(JSON.stringify(read(owl)), /footbridge|narrow|Private follow-up|Agent request/)
})

test('answers can be paged through the agent tool without changing the mailbox', async t => {
  const { connect, profile, snapshot, owl } = await room(t)
  const call = await connect(), another = await connect(owl)
  for (let i = 0; i < 5; i++) {
    const sent = await call('submit', { title: 'Lamp ' + i, after: 'p' + i + '.png', new: true })
    answer(profile(), { look: sent.look, choice: 'return', words: 'Change ' + i + ' ' + 'x'.repeat(485), review: { keep: 'Soft shadow' } }, 'page')
  }
  const before = snapshot(), first = await call('answers')
  assert.equal(first.encoding, 'json-fragment')
  assert.deepEqual(await call('answers'), first)
  let page = first, full = ''
  for (;;) {
    assert.equal(page.ok, true)
    assert.equal(page.snapshot, first.snapshot)
    assert.ok(Buffer.byteLength(JSON.stringify(page)) <= 2048)
    full += page.text
    if (page.nextOffset === null) break
    page = await call('answers', {}, { offset: page.nextOffset, snapshot: first.snapshot })
  }
  const replies = JSON.parse(full).items
  assert.equal(replies.length, 5)
  assert.equal(replies[0].review.keep, 'Soft shadow')
  assert.match(replies[0].words, /^Change 4 /)
  assert.deepEqual((await another('answers')).items, [])
  assert.equal((await another('answers', {}, { offset: first.nextOffset, snapshot: first.snapshot })).ok, false)
  assert.deepEqual(snapshot(), before)
})
