import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { advice, answer, raise, say } from '../../src/workers/look.mjs'
import { ready } from './looks-setup.mts'

// The last sign of life of one agent moves into the past.
function silent(root: string, id: string, minutes: number) {
  const db = new DatabaseSync(join(root, '.nomera-shift/coordination.sqlite')), at = Date.now() - minutes * 60000
  try {
    db.prepare('UPDATE events SET at=? WHERE lower(actor_id)=?').run(new Date(at).toISOString(), id.toLowerCase())
    for (const kind of ['seen', 'doing']) db.prepare("UPDATE meta SET value=json_set(value,'$.at',?) WHERE key=?").run(at, 'shift.look.' + kind + '.' + id.toLowerCase())
  } finally { db.close() }
}

test('returned work waits for its author, then the next agent gets it with every word', async t => {
  const { root, profile, connect, fox, owl } = await ready(t)
  const author = await connect(fox), other = await connect(owl)
  const sent = await author('submit', { title: 'Pier lamp', after: 'p1.png', points: ['Glow', 'Glass'] })
  answer(profile(), { look: sent.look, choice: 'return', words: 'Warmer glass', review: {
    decisions: [{ point: 'Glow', good: true }, { point: 'Glass', good: false, words: 'less blue' }] } }, 'page')
  say(profile(), sent.task, 'Use the brass lamp')
  // The author has heard this one before the chat ended.
  const db = new DatabaseSync(join(root, '.nomera-shift/coordination.sqlite'))
  db.prepare("UPDATE meta SET value=json_set(value,'$.readBy',?) WHERE key LIKE 'shift.look.say.%'").run(fox.sessionUuid)
  db.close()
  say(profile(), sent.task, 'Before the evening please')
  const seen = (now: number) => coordinate(profile(), false, createExecutionContext(), (db: any) => advice(db, owl, now))
  assert.equal(seen(Date.now()), undefined)
  assert.equal((await other('next')).nothing, true)
  assert.equal((await other('show', { look: sent.look })).ok, false)
  silent(root, fox.sessionUuid, 29)
  assert.equal(seen(Date.now()), undefined)
  silent(root, fox.sessionUuid, 31)
  assert.equal((await author('doing', { text: 'Thinking about the glass' })).ok, true)
  assert.equal(seen(Date.now()), undefined, 'a status report is a sign of life')
  silent(root, fox.sessionUuid, 31)
  assert.equal(seen(Date.now())?.task, sent.task)
  const taken = await other('next')
  assert.equal(taken.task, sent.task)
  assert.equal(taken.why, 'sent back')
  for (const part of [/Keep unchanged: Glow/, /Glass \(less blue\)/, /Warmer glass/, /Before the evening/, /Use the brass lamp/]) assert.match(JSON.stringify(taken), part)
  assert.equal((await other('show', { look: sent.look })).words, 'Warmer glass')
  const again = await other('next')
  assert.equal(again.why, 'continue')
  assert.match(again.personSaid, /Warmer glass/)
  assert.equal((await author('next')).nothing, true)
  const second = await other('submit', { task: sent.task, after: 'p2.png' })
  assert.equal(second.attempt, 2, JSON.stringify(second))
})

test('returned work the person puts first in line goes to whoever asks next', async t => {
  const { profile, connect, fox, owl } = await ready(t)
  const author = await connect(fox), other = await connect(owl)
  const sent = await author('submit', { title: 'Footbridge', after: 'p1.png' })
  answer(profile(), { look: sent.look, choice: 'return', words: 'Too narrow' }, 'page')
  assert.equal((await other('next')).nothing, true)
  raise(profile(), sent.task)
  const taken = await other('next')
  assert.equal(taken.task, sent.task)
  assert.match(taken.personSaid, /Too narrow/)
})
