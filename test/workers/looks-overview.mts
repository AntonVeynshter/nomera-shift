import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ready } from './looks-setup.mts'
import { addTask, answer } from '../../src/workers/look.mjs'
import { openPage } from '../../src/workers/look-app.mjs'
type Overview = { tasks: { task: string; state: string }[]; history: { outcome: string; words?: string }[] }
type TaskDetail = { attempts: { after?: { src: string }; kept?: string[] }[]; requested?: string; people: string[]; related: { title: string }[] }

test('the overview and detail keep earlier shots, notes and decisions after a second try', async t => {
  const { profile, connect, beforeCleanup } = await ready(t)
  const p = profile(), web = await openPage(p)
  beforeCleanup.add(web.close)
  const list = async () => await (await fetch(web.url + '/overview')).json() as Overview
  assert.deepEqual((await list()).tasks, [])
  const { task } = addTask(p, 'Light at dusk'), fox = await connect()
  assert.equal((await list()).tasks[0]!.state, 'Not started')
  assert.equal((await fox('next')).task, task)
  assert.equal((await list()).tasks[0]!.state, 'In progress')
  const shown = await fox('submit', { task, before: 'p0.png', after: 'p1.png', points: ['Lamp', 'Sky'] })
  assert.equal((await list()).tasks[0]!.state, 'Waiting for you')
  answer(p, { look: shown.look, choice: 'return', words: 'Softer light', review: {
    decisions: [{ point: 'Lamp', good: false }, { point: 'Sky', good: true }] } }, 'page')
  await fox('next')
  const final = await fox('submit', { task, after: 'p2.png' })
  answer(p, { look: final.look, choice: 'accept', words: 'Add a boat', review: { follow: true } }, 'page')
  const now = await list()
  assert.equal(now.tasks.find(r => r.task === task)?.state, 'Done')
  assert.deepEqual(now.history.map(h => h.outcome), ['accepted', 'returned'])
  assert.match(now.history[1]!.words!, /Softer light/)
  const response = await fetch(web.url + '/task?task=' + encodeURIComponent(task))
  const details = await response.json() as TaskDetail
  assert.equal(details.attempts.length, 2)
  assert.equal(details.requested, 'You')
  assert.deepEqual(details.people, ['Fox'])
  assert.deepEqual(details.attempts[0]!.kept, ['Sky'])
  assert.equal(details.related[0]!.title, 'Add a boat')
  const origin = new URL(web.url).origin
  assert.equal((await fetch(origin + details.attempts[1]!.after!.src)).status, 200)
  assert.equal((await fetch(web.url + '/task?task=missing')).status, 404)
  assert.equal((await fetch(origin + '/overview')).status, 404)
  assert.equal((await fetch(web.url + '/overview', { method: 'POST' })).status, 404)
  assert.doesNotMatch(JSON.stringify([details, now]), /sessionUuid|assignmentGeneration|signature|secretKey|[0-9a-f]{8}-[0-9a-f]{4}-/i)
})
