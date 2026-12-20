import test from 'node:test'
import assert from 'node:assert/strict'
import { TASK_OPERATION_REGISTRY } from '../../src/task-operations.mjs'
import { briefNote, noteAccess } from '../../workers/note-access.mts'
import { example } from './address-fixture.mts'

const prefix = TASK_OPERATION_REGISTRY.takeover.mcp.name.replace(/tasks_takeover$/, '')

for (const length of [671, 888]) test('One extra request for a ' + length + '-byte note in both transports', async t => {
  const f = await example(t)
  const task = 'sample'
  const plan = 'Review the complete record before proceeding'
  const text = 'Context: ' + 'x'.repeat(length - 9 - 18) + 'inspect both posts'
  assert.equal(Buffer.byteLength(text), length)
  f.create(task, { title: 'Archived context '.repeat(450), nextAction: plan })
  f.claim(task)
  f.store.renewTask(task, { progress: 'Long prior evidence '.repeat(300), evidence: 'build.log' }, f.fence(task))
  f.store.commentTask(task, { text: 'Older note' }, f.fence(task))
  const point = (await f.cli(['changes', '--task', task])).point
  f.store.commentTask(task, { text }, f.fence(task))
  const before = f.store.getTask(task)
  const rpc = await f.mcp()
  const cli = await f.cli(['brief', '--task', task])
  const mcp = await rpc(prefix + 'brief', { task })
  assert.notEqual(cli.detail, mcp.detail)
  for (const result of [cli, mcp]) {
    assert.equal(result.nextUpdate.noteOffset, 0)
    assert.equal(result.nextUpdate.source, 'note')
    assert.equal(result.nextUpdate.order, 'newer')
    assert.match(result.nextUpdate.warning, /before repeating/)
    assert.equal(result.nextAction, plan)
    assert.ok(!result.nextUpdate.excerpt.includes('both posts'))
  }
  for (const taskRead of [['task', 'show', task], ['task', 'next', '--skip', 'build']]) {
    const view = (await f.cli(taskRead)).task
    assert.equal(view.id, task)
    assert.equal(view.next, plan)
    assert.equal(view.nextUpdate.see, 'brief --task ID')
    assert.ok(view.nextUpdate.warning)
  }
  const changes = await f.cli(['changes', '--task', task, '--after', point])
  const blockers = await rpc(prefix + 'blockers', { task })
  const personal = await f.cli(['brief', '--me'])
  for (const row of [changes.items[0].now, blockers.items[0], personal.items.find((x: { id: string }) => x.id === task)]) {
    assert.equal(row.nextUpdate?.source, 'note', JSON.stringify(row))
    assert.ok(row.nextUpdate.warning)
    assert.equal(row.nextUpdate.see, 'brief --task ID')
  }
  assert.deepEqual(f.store.getTask(task), before)
  // Change the real card after both snapshots. The original links must still
  // deliver the exact same note including its author and time.
  f.store.commentTask(task, { text: 'Different note, same clock tick' }, f.fence(task))
  const pages = [await f.cli(['details', 'show', cli.detail, '--offset', String(cli.nextUpdate.noteOffset)]),
    await rpc(prefix + 'details_show', { detail: mcp.detail, offset: mcp.nextUpdate.noteOffset })]
  for (const page of pages) {
    assert.equal(page.ok, true)
    assert.equal(page.offset, 0)
    assert.ok(page.nextOffset > 0)
    assert.ok(page.chunk.startsWith('{\n  "lastNote": {'))
    const end = page.chunk.indexOf('\n  },')
    assert.ok(end > 0)
    assert.deepEqual(JSON.parse(page.chunk.slice(0, end + 4) + '}').lastNote,
      { by: f.owner.sessionUuid, at: before.comments.at(-1).createdAt, text })
  }
  assert.equal(f.store.getTask(task).nextAction, plan)
  f.store.renewTask(task, { progress: 'Confirmed', evidence: 'result.txt', nextAction: plan }, f.fence(task))
  assert.equal((await f.cli(['brief', '--task', task])).nextUpdate, undefined)
})

test('Oversized notes start immediately and reconstruct without gaps after escaped Unicode and newlines', async t => {
  const f = await example(t)
  const task = 'long'
  f.create(task, { title: 'Earlier field '.repeat(420) })
  const text = 'quotes "\\\r\n\u{1f4dd}\uFEFF'.repeat(275)
  f.store.commentTask(task, { text }, f.fence(task))
  const rpc = await f.mcp()
  const brief = await rpc(prefix + 'brief', { task })
  assert.equal(brief.nextUpdate.noteOffset, 0)
  let offset = 0, body = ''
  for (;;) {
    const page = await rpc(prefix + 'details_show', { detail: brief.detail, offset })
    assert.equal(page.offset, offset)
    assert.equal(page.ok, true)
    if (!offset) assert.ok(page.chunk.includes('"lastNote"'))
    assert.ok(page.chunk.isWellFormed())
    body += page.chunk
    if (page.nextOffset === null) break
    assert.equal(page.nextOffset, Buffer.byteLength(body))
    assert.ok(page.nextOffset > offset)
    offset = page.nextOffset
  }
  const full = JSON.parse(body)
  assert.equal(full.lastNote.text, text)
  assert.equal(full.nextAction, 'Wait for the build')
  assert.equal(full.nextUpdate.warning, brief.nextUpdate.warning)
})

test('A causal note ID wins over timestamp ties. An absent reference cannot promote another comment', () => {
  const at = '2026-01-01T00:00:00.000Z'
  const update = { at, order: 'newer', source: 'note', warning: 'Check the update' }
  const comments = ['a', 'b'].map(id => ({ id, kind: 'note', text: id, createdAt: at }))
  assert.equal(briefNote(comments, { source: 'note', commentId: 'a' }, update)?.text, 'a')
  assert.equal(briefNote(comments, { source: 'note', commentId: 'missing' }, update), null)
  const legacy = { lastNote: briefNote(comments, null, update), nextUpdate: { ...update, order: 'unknown' } }
  const hint = noteAccess(legacy).short
  assert.ok(hint && 'order' in hint)
  assert.equal(hint.order, 'unknown')
  assert.deepEqual(noteAccess(legacy).detail(), legacy)
})
