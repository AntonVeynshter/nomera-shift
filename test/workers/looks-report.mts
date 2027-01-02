import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ready } from './looks-setup.mts'
import { addTask, answer } from '../../src/workers/look.mjs'
import { openPage } from '../../src/workers/look-app.mjs'

test('the usage tab separates repeated names, keeps missing counts unknown and hides internal identities', async t => {
  const { profile, connect, beforeCleanup } = await ready(t)
  const p = profile(), web = await openPage(p)
  beforeCleanup.add(web.close)
  const endpoint = web.url + '/usage'
  assert.equal((await fetch(new URL(web.url).origin + '/usage')).status, 404)
  assert.equal((await fetch(endpoint, { method: 'POST' })).status, 404)
  const first = addTask(p, 'Snowfall'), second = addTask(p, 'Snowfall')
  const fox = await connect()
  const { task } = await fox('next')
  const { look } = await fox('submit', { task, before: 'p0.png', after: 'p1.png', note: 'Private review note' })
  answer(p, { look, choice: 'accept' }, 'page')
  const response = await fetch(endpoint)
  assert.equal(response.status, 200)
  const raw = await response.text()
  for (const hidden of [first.task, second.task, look, 'Private review note', 'sessionUuid', p.root]) {
    assert.equal(raw.includes(hidden), false)
  }
  const { timing, usage } = JSON.parse(raw)
  assert.equal(timing.firstPass, 1)
  assert.equal(timing.accepted, 1)
  assert.deepEqual(timing.tasks.map((t: {name: string}) => t.name).sort(), ['Snowfall', 'Snowfall (2)'])
  assert.equal(usage.total.input, null)
  assert.equal(usage.total.output, null)
  assert.deepEqual(usage.total.estimated, [])
})

test('only explicit imports reach the page, without messages, file names or session identities', async t => {
  const { root, profile, config, update, cli, connect, fox, beforeCleanup } = await ready(t)
  const { task } = addTask(profile(), 'Sail')
  assert.equal((await (await connect())('next')).task, task)
  const timestamp = '2026-03-01T22:17:09Z', secret = 'Words from a private chat'
  const context = { taskId: task, agentId: fox.sessionUuid }
  const sources = ['claude-transcript', 'codex'].map((adapter, i) => ({
    id: 'test-' + i, adapter, context, path: 'input/private-' + i + '.jsonl', scopeId: 'approved-' + i,
  }))
  const jsonl = (i: number, rows: object[]) => writeFileSync(join(root, sources[i]!.path), rows.map(r => JSON.stringify(r)).join('\n') + '\n')
  mkdirSync(join(root, 'input'))
  jsonl(0, [{ type: 'assistant', timestamp, sessionId: 'session-one', message: { id: 'example-msg', model: 'cloud',
    content: [{ type: 'text', text: secret }], usage: { input_tokens: 8, cache_creation_input_tokens: 0, cache_read_input_tokens: 2, output_tokens: 4 } } }])
  const snapshot = (n: number) => ({ type: 'event_msg', timestamp, payload: { type: 'token_count',
    info: { total_token_usage: { input_tokens: n, cached_input_tokens: 3, output_tokens: 7, reasoning_output_tokens: 1, total_tokens: n + 7 } } } })
  jsonl(1, [{ type: 'session_meta', payload: { id: 'session-two', timestamp } },
    { type: 'turn_context', payload: { model: 'river' } }, { type: 'response_item', payload: { text: secret } }, snapshot(11), snapshot(23)])
  config.usage = { schemaVersion: 1, allowedRoots: ['input'], sources }
  update()
  const p = profile(), web = await openPage(p)
  beforeCleanup.add(web.close)
  const read = async () => (await fetch(web.url + '/usage')).text()
  assert.equal(JSON.parse(await read()).usage.total.input, null)
  for (const { id } of [...sources, sources[1]!]) {
    const imported = await cli(['usage', 'import', '--source', id])
    assert.equal(imported.ok, true, JSON.stringify(imported))
  }
  const raw = await read()
  for (const hidden of [fox.sessionUuid, task, 'private-0', 'private-1', 'session-one', 'session-two', 'example-msg', secret]) {
    assert.equal(raw.includes(hidden), false)
  }
  assert.equal(readFileSync(join(p.privateRoot, 'usage', 'ledger.sqlite')).includes(secret), false)
  const { usage } = JSON.parse(raw)
  assert.equal(usage.total.input, '33', raw)
  assert.equal(usage.total.output, '11')
  assert.equal(usage.agent[0].key, 'Fox')
  assert.equal(usage.task[0].key, 'Sail')
  assert.equal(usage.model.length, 2)
  assert.equal(usage.week[0].key, '2026-02-23')
  assert.equal(usage.day[0].key, '2026-03-01')
  assert.equal(usage.total.partial, true)
  assert.deepEqual(usage.total.estimated, [])
})
