import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openStore } from '../../src/store.mjs'
import { taskStoreOptions } from '../../src/profile-composition.mjs'
import { example } from './address-fixture.mts'
import { TASK_OPERATION_REGISTRY } from '../../src/task-operations.mjs'
import { errorKey } from '../../src/workers/stall-samples.mjs'

const prefix = TASK_OPERATION_REGISTRY.takeover.mcp.name.replace(/tasks_takeover$/, '')
type Input = { task?: string; role?: string; me?: boolean; page?: string }
type Case = Awaited<ReturnType<typeof example>>
async function inspector(f: Case, mode: string) {
  const client = await f.mcp()
  return async (query: Input = {}) => {
    const result = mode === 'cli'
      ? await f.cli(['blockers', '--stalls', ...Object.entries(query).flatMap(([k, v]) =>
        v === true ? ['--' + k] : ['--' + k, String(v)])])
      : await client(prefix + 'blockers', { stalls: true, ...query })
    assert.ok(Buffer.byteLength(JSON.stringify(result) + '\n') <= 2048)
    return result
  }
}

for (const mode of ['cli', 'mcp']) {
  test(mode + ' scopes, advice with memory off, replay, plan change and invalid settings', async t => {
    const f = await example(t)
    f.config.knowledge.enabled = false
    f.config.stalls = { renewals: 2 }
    f.update()
    const inspect = await inspector(f, mode), client = await f.mcp()
    const id = f.store.getTask('build').assignment.id
    const renew = (n: number, next: string, requestId: string) => mode === 'cli'
      ? f.cli(['task', 'renew', 'build', '--revision', '2', '--assignment', id, '--generation', '1',
        '--renewal-number', String(n), '--progress', 'Saved', '--evidence', 'log', '--next', next, '--request-id', requestId])
      : client(prefix + 'tasks_renew', { taskId: 'build', requestId, expectedRevision: 2, assignmentId: id,
        assignmentGeneration: 1, renewalNumber: n, progress: 'Saved', evidence: 'log', next })
    const step = 'Inspect the preview'
    assert.equal((await renew(0, step, randomUUID())).repeat, undefined)
    const request = randomUUID()
    const response = await renew(1, step, request)
    assert.equal(response.repeat?.sameNext, 2, JSON.stringify(response))
    assert.ok(response.repeat.consider.includes('knowledge hints'))
    const replay = await renew(1, step, request)
    assert.equal(replay.replayed, true)
    assert.equal(replay.repeat, undefined)
    const conflict = await renew(1, 'Another step', request)
    assert.equal(conflict.error?.code, 'REQUEST_ID_CONFLICT', JSON.stringify(conflict))
    const row = (await inspect({ me: true })).items[0]
    assert.equal(row.sameNext.count, 2)
    assert.equal(row.sameNext.request, request)
    assert.equal(row.next, step)
    assert.equal(f.store.getTask('build').assignment.renewalNumber, 2)
    assert.equal((await renew(2, 'Verify', randomUUID())).repeat, undefined)
    assert.equal((await inspect()).attention, 0)
    assert.equal((await inspect({ task: 'build', me: true })).error.code, 'INSPECTION_INPUT')
    assert.equal((await inspect({ task: 'missing' })).error.code, 'INSPECTION_TASK')
    f.config.stalls = { errors: 0 }
    f.update()
    assert.equal((await inspect()).error.code, 'INSPECTION_INPUT')
    assert.equal((await renew(3, 'Verify', randomUUID())).ok, true)
  })
  test(mode + ' normalized blocker edits, original text and current event link', async t => {
    const f = await example(t)
    const inspect = await inspector(f, mode), client = await f.mcp()
    const edit = (n: number, requestId: string) => {
      const changes = { blocker: 'Upload error E403 /reports/drop-' + n + ' pid=' + (10 + n) }
      return mode === 'cli'
        ? f.cli(['task', 'edit', 'build', '--changes', JSON.stringify(changes), '--revision', String(2+n),
          '--request-id', requestId])
        : client(prefix + 'tasks_edit', { taskId: 'build', requestId, expectedRevision: 2 + n, changes })
    }
    for (let i = 0; i < 3; i++) {
      const request = randomUUID()
      const response = await edit(i, request)
      assert.ok(response.ok, JSON.stringify(response))
      assert.equal(response.repeat?.error, i === 2 ? 3 : undefined)
      assert.equal((await edit(i, request)).replayed, true)
    }
    const row = (await inspect({ task: 'build' })).items[0]
    assert.equal(row.sameError.count, 3)
    assert.equal(row.sameError.seq, f.store.events({ limit: 100 }).items.at(-1)?.seq)
    assert.equal(row.blocker, 'Upload error E403 /reports/drop-2 pid=12')
    f.store.editTask('build', { blocker: null, reason: 'Corrected' }, f.fence('build'))
    assert.equal((await inspect()).attention, 0)
  })
  test(mode + ' project, role, caller and task selections preserve page scope and evidence', async t => {
    const f = await example(t)
    const inspect = await inspector(f, mode)
    for (let i = 0; i < 13; i++) f.create('site-' + i, { role: 'developer' })
    const first = await inspect({ role: 'developer' })
    assert.equal(first.selected, 13)
    assert.ok(first.page)
    assert.equal((await inspect({ page: first.page })).error.code, 'INSPECTION_CURSOR')
    const all = new Set<string>()
    let current = first
    for (;;) {
      for (const row of current.items) {
        assert.ok(!all.has(row.id))
        all.add(row.id)
      }
      if (!current.page) break
      current = await inspect({ role: 'developer', page: current.page })
    }
    assert.equal(all.size, 13)
    assert.equal((await inspect()).selected, 14)
    assert.equal((await inspect({ me: true })).selected, 1)
    assert.equal((await inspect({ role: 'empty' })).selected, 0)
    f.claim('site-3', f.agent)
    assert.equal((await inspect({ role: 'developer', page: first.page })).error.code, 'INSPECTION_STALE')
    assert.equal((await inspect({ me: true })).items[0].id, 'build')
    const ordinary = await f.cli(['blockers', '--task', 'build'])
    assert.equal(ordinary.attention, undefined)
  })
}

test('Volatile identifiers collapse without merging diagnostic status codes or empty noise', () => {
  const base = errorKey('File locked E42')
  assert.ok(base)
  for (const suffix of ['12:34:56.90', '2026-01-02T03:04:05.001Z', 'PID 443', 'process id: 11',
    randomUUID(), 'trace=abc12345', 'C:\\drop\\run12', '"/tmp/build 4/file"', '/tmp/output']) {
    assert.equal(errorKey('File locked E42 ' + suffix), base, suffix)
  }
  assert.notEqual(errorKey('File locked E43'), base)
  assert.notEqual(errorKey('HTTP 404'), errorKey('HTTP 403'))
  assert.equal(errorKey('12:34:56 PID 17 ' + randomUUID()), undefined)
})

test('Review returns are native events and do not cross acceptance and reopening', async t => {
  const f = await example(t)
  const reviewer = openStore({ ...taskStoreOptions(f.p), initialize: false, authorize: () => true,
    inspectReviewEvidence: () => ({ ref: 'review.txt', realPath: join(f.root, 'review.txt'),
      sha256: 'a'.repeat(64), bytes: 12 }) })
  assert.ok('reviewTask' in reviewer)
  f.beforeCleanup.add(() => reviewer.close())
  f.store.commentTask('build', { text: '#review Check the patch' }, f.fence('build'))
  const check = { decision: 'rejected', rationale: 'Unresolved links', artifactRef: 'review.txt' }
  for (let i = 0; i < 2; i++) reviewer.reviewTask('build', check, f.fence('build', f.agent))
  const cli = await inspector(f, 'cli'), mcp = await inspector(f, 'mcp')
  for (const report of [cli, mcp]) {
    const row = (await report({ task: 'build' })).items[0]
    assert.equal(row.returns?.count, 2, JSON.stringify(row))
    assert.ok(row.returns.seq)
  }
  f.store.finishTask('build', { verification: { ref: 'proof' } }, f.fence('build'))
  f.store.reopenTask('build', { reason: 'Follow up' }, f.fence('build'))
  f.claim('build')
  for (const report of [cli, mcp]) {
    const row = (await report({ task: 'build' })).items[0]
    assert.equal(row.attention, false)
    assert.equal(row.status, 'unknown', JSON.stringify(row))
  }
})

test('Oversized source stays an excerpt, replay is independent of the current selection', async t => {
  const f = await example(t)
  const text = 'Upload "' + 'Long excerpt '.repeat(180) + '"'
  const edit = { blocker: text + ' PID 15' }, original = f.fence('build')
  f.store.editTask('build', edit, original)
  for (const n of [16, 17]) f.store.editTask('build', { blocker: text + ' PID ' + n }, f.fence('build'))
  f.store.editTask('build', edit, original)
  for (const mode of ['cli', 'mcp']) {
    const read = await inspector(f, mode)
    const result = await read({ task: 'build' })
    assert.equal(result.items[0].sameError.count, 3)
    assert.ok(result.items[0].excerpts)
    assert.ok(result.items[0].blocker.startsWith('Upload'))
  }
})

test('An external review of an unassigned prerequisite is a wait, not an unattended dependency', async t => {
  const f = await example(t)
  f.create('links')
  f.create('publish', { dependencies: ['links'] })
  f.store.commentTask('links', { text: '#review Check links' }, f.fence('links'))
  for (const mode of ['cli', 'mcp']) {
    const read = await inspector(f, mode)
    const result = await read({ task: 'publish' })
    assert.equal(result.items[0].status, 'waiting-dependency')
    assert.equal(result.attention, 0)
  }
})

for (const mode of ['cli', 'mcp']) {
  test(mode + ' S1 restoring old plan text cannot revive a previous renewal streak', async t => {
    const f = await example(t)
    const inspect = await inspector(f, mode), client = await f.mcp()
    const plan = 'Verify the next page'
    const renew = () => f.store.renewTask('build', { progress: 'Saved', evidence: 'log', nextAction: plan }, f.fence('build'))
    const edit = (changes: object, expectedRevision = f.store.getTask('build').revision, requestId = randomUUID()) =>
      mode === 'cli'
        ? f.cli(['task', 'edit', 'build', '--changes', JSON.stringify(changes), '--revision', String(expectedRevision),
          '--request-id', requestId])
        : client(prefix + 'tasks_edit', { taskId: 'build', requestId, expectedRevision, changes })
    const current = async () => (await inspect({ task: 'build' })).items[0]
    for (let i = 0; i < 4; i++) renew()
    assert.equal((await current()).sameNext.count, 4)
    assert.ok((await edit({ title: 'Preview' })).ok)
    assert.ok((await edit({ next: 'Verify  the next page' })).ok)
    assert.equal((await current()).sameNext.count, 4)
    const request = randomUUID(), revision = f.store.getTask('build').revision
    const change = { next: 'Check the index' }
    assert.ok((await edit(change, revision, request)).ok)
    assert.equal((await current()).attention, false)
    const restored = await edit({ next: plan })
    assert.ok(restored.ok)
    const row = await current()
    assert.deepEqual([restored.repeat, row.sameNext, row.attention], [undefined, undefined, false])
    assert.equal(f.store.getTask('build').assignment.renewalNumber, 4)
    for (let i = 1; i <= 4; i++) {
      renew()
      assert.equal((await current()).sameNext?.count, i === 4 ? 4 : undefined)
    }
    assert.equal((await edit(change, revision, request)).replayed, true)
    assert.equal((await current()).sameNext.count, 4)
  })

  async function checkErrors(t: TestContext, messages: string[], finalCount?: number) {
    const f = await example(t)
    const inspect = await inspector(f, mode), client = await f.mcp()
    for (const [i, blocker] of messages.entries()) {
      const changes = { blocker }
      const requestId = randomUUID(), expectedRevision = 2 + i
      const result = mode === 'cli'
        ? await f.cli(['task', 'edit', 'build', '--changes', JSON.stringify(changes), '--revision',
          String(expectedRevision), '--request-id', requestId])
        : await client(prefix + 'tasks_edit', { taskId: 'build', requestId, expectedRevision, changes })
      assert.ok(result.ok, JSON.stringify(result))
      const report = await inspect({ task: 'build' })
      const row = report.items[0]
      const count = i === messages.length - 1 ? finalCount : undefined
      assert.equal(row.blocker, blocker)
      assert.deepEqual([result.repeat?.error, row.sameError?.count], [count, count])
      assert.equal(row.attention, count !== undefined)
      assert.equal(report.attention, count === undefined ? 0 : 1)
    }
  }

  test(mode + ' S2 distinct slash status codes survive path removal and identical codes still group', t =>
    checkErrors(t, [403, 404, 500, 403, 403].map((code, i) =>
      'Upload failed HTTP/' + code + ' PID=' + (707 + i) + ' /logs/item-' + i), 3))

  for (const end of ['!', '…']) {
    test(mode + ' S2 different codes with shared text and ' + end, t =>
      checkErrors(t, [403, 404, 500].map(code => 'Upload failed HTTP/' + code + end)))
    test(mode + ' S2 bare repeated code with changing PID and ' + end, t =>
      checkErrors(t, [707, 708, 709].map(pid => 'HTTP/403' + end + ' PID=' + pid), 3))
  }

  test(mode + ' S2 adjacent sentence remains separate from the numeric subcode', t =>
    checkErrors(t, [1, 2, 3].map(n => 'Gateway HTTP/403.' + n + '。再')))
  test(mode + ' S2 wrappers, paths and PID changes preserve the same code', t =>
    checkErrors(t, ['«HTTP/403!» "cache/403.txt"', '(HTTP/403)? [C:\\out dir\\run.log]',
      '"HTTP/403…" [cache/403/part]'].map((s, i) => s + ' pid:' + (41 + i)), 3))
  test(mode + ' S2 a wrapped relative path is not a blocker signature', t =>
    checkErrors(t, [1, 2, 3].map(n => '[cache/403.txt] pid=' + n)))
}

test('S2 sentence boundaries and log separators retain codes while decorated paths vanish', () => {
  for (const end of ['。再', '！再', '—retry', '|worker=api', '?!retry']) {
    const keys = [403, 404, 500, '403.1', '403.2'].map(n => errorKey('Status HTTP/' + n + end))
    assert.equal(new Set(keys).size, keys.length, end)
  }
  for (const noise of ['«cache/403.txt»', '[cache/a b.txt].', '"cache/403.1.log"',
    '[C:\\out\\run.log]', '(cache/403/part)!', '[cache/403?file=1]', '"./cache/403"']) {
    assert.equal(errorKey(noise + ' PID=18 ' + randomUUID()), undefined, noise)
    assert.equal(errorKey('HTTP/403! ' + noise), errorKey('HTTP/403'), noise)
  }
})

test('S2 a legacy dotted hit survives a read and continues without creating missing hits', async t => {
  const f = await example(t)
  const edit = (n: number) => f.store.editTask('build', { blocker: 'HTTP/403. PID=' + n }, f.fence('build'))
  for (let i = 1; i <= 3; i++) edit(i)
  const db = new DatabaseSync(f.p.dbPath)
  try {
    const raw = () => String(db.prepare('SELECT body FROM shift_observations_v1').get()?.body)
    const saved = JSON.parse(raw())
    // The older writer hashed the normalized text with its trailing dot.
    saved.hits[0].key = errorKey('http 403.')
    db.prepare('UPDATE shift_observations_v1 SET body=?').run(JSON.stringify(saved))
    const read = await inspector(f, 'cli')
    const count = async () => (await read({ task: 'build' })).items[0].sameError?.count
    assert.equal(await count(), 3)
    assert.equal(raw(), JSON.stringify(saved))
    for (let i = 4; i <= 6; i++) {
      edit(i)
      assert.equal(await count(), i)
      assert.equal(JSON.parse(raw()).hits.length, 1)
    }
    db.exec('DELETE FROM shift_observations_v1')
    assert.equal(await count(), undefined)
    edit(7)
    assert.equal(JSON.parse(raw()).hits[0].count, 1)
  } finally { db.close() }
})

test('Numeric diagnostic suffixes remain distinct from path noise', () => {
  const values = ['HTTP/403', 'HTTP/404', 'HTTP/500', 'RPC/403', 'HTTP/403.1']
  const keys = values.map(code => errorKey('Request failed ' + code))
  assert.equal(new Set(keys).size, values.length)
  for (const [i, code] of values.entries()) {
    assert.ok(errorKey(code))
    for (const end of ['!', '…', '.', '...', '?', '?!', '。', '！', '؟']) {
      assert.equal(errorKey(code + end + ' PID=17'), errorKey(code), code + end)
    }
    for (const path of ['C:\\cache\\17', '/drops/session/4', './out/403', 'cache/drop42.txt',
      'cache/403.txt', 'cache/403.1.log', 'cache/403/part', 'cache/403-1', 'cache/403?file=1']) {
      assert.equal(errorKey('Request failed (' + code + ') pid 8 ' + path), keys[i])
    }
  }
})

test('Unobserved revisions cannot bring back an old streak', async t => {
  const f = await example(t)
  const renew = () => f.store.renewTask('build', { progress: 'Done', evidence: 'log', nextAction: 'Read' }, f.fence('build'))
  for (let i = 0; i < 4; i++) renew()
  // Simulate an older writer that left the advisory record untouched across two edits.
  const db = new DatabaseSync(f.p.dbPath)
  try {
    const saved = db.prepare('SELECT task, body FROM shift_observations_v1').get()
    assert.ok(saved && typeof saved.body === 'string' && typeof saved.task === 'string')
    f.store.editTask('build', { nextAction: 'Change' }, f.fence('build'))
    f.store.editTask('build', { nextAction: 'Read' }, f.fence('build'))
    db.prepare('UPDATE shift_observations_v1 SET body=? WHERE task=?').run(saved.body, saved.task)
  } finally { db.close() }
  const cli = await inspector(f, 'cli'), mcp = await inspector(f, 'mcp')
  for (const report of [cli, mcp]) assert.equal((await report()).attention, 0)
  renew()
  for (const report of [cli, mcp]) assert.equal((await report()).attention, 0)
})
