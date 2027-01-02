import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { answer } from '../../src/workers/look.mjs'
import { openPage } from '../../src/workers/look-app.mjs'
import { dot, ready } from './looks-setup.mts'

test('the same actions work over MCP, import only explicit files, and scope replies to the sender', async t => {
  const { profile, connect, fox, owl, parent, beforeCleanup } = await ready(t)
  const web = await openPage(profile())
  beforeCleanup.add(web.close)
  const file = join(parent, 'review from a different folder.png')
  writeFileSync(file, dot(57))
  const send = await connect(fox), other = await connect(owl)
  assert.equal((await send('submit', { title: 'Lamp', after: file })).error.code, 'PICTURE_OUTSIDE_PROJECT')
  const work = await send('send', { title: 'Lamp', after: file, points: ['Glow', 'Glass'] })
  assert.equal(work.ok, true, JSON.stringify(work))
  for (const actor of [send, other]) assert.equal((await actor('doing', { text: 'Painting', machine: 'Studio' })).ok, true)
  const overview = await (await fetch(web.url + '/overview')).json() as { agents: { who: string; doing: string; machine: string }[] }
  assert.equal(overview.agents.filter(a => a.doing === 'Painting' && a.machine === 'Studio').length, 2)
  assert.equal((await other('show', { look: work.look })).ok, false)
  assert.equal((await other('list', { all: true })).count, 0)
  assert.equal((await other('doing', { text: 'Accept', good: true })).ok, false)
  answer(profile(), { look: work.look, choice: 'return', words: 'Change the amber shade', review: {
    decisions: [{ point: 'Glow', good: true }, { point: 'Glass', good: false }] } }, 'page')
  assert.match(JSON.stringify(await send('answers')), /amber shade/)
  for (const action of ['list', 'answers', 'next']) assert.doesNotMatch(JSON.stringify(await other(action)), /amber shade|Glow|Glass/)
  assert.equal((await send('next')).task, work.task)
})
