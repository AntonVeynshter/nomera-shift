import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { readDetailPage } from '../../src/format.mjs'

const options = { skip: process.platform !== 'win32' && 'Windows delete-pending handles' }
function project(t: TestContext) {
  const root = fs.mkdtempSync(join(fs.realpathSync.native(tmpdir()), 'detail-reader-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const privateRoot = join(root, '.nomera-shift'), directory = join(privateRoot, 'details')
  fs.mkdirSync(directory, { recursive: true })
  const id = randomUUID(), file = join(directory, id + '.json')
  fs.writeFileSync(file, 'original')
  const error = Object.assign(new Error('Cannot open this file'), { code: 'EPERM', syscall: 'open', path: file })
  const read = (clock?: () => number) => {
    const input = { offset: 0, ...(clock && { operationContext: { remainingMs: clock } }) }
    return readDetailPage({ root, privateRoot }, 'details:' + id, input)
  }
  return { file, read, error }
}

test('Windows delete-pending during detail open is expired only after the name disappears', options, t => {
  const { file, read, error } = project(t)
  const open = fs.openSync
  let calls = 0
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    if (args[0] !== file) return open(...args)
    calls++
    fs.unlinkSync(file)
    throw error
  })
  assert.throws(() => read(), { code: 'DETAIL_EXPIRED' })
  assert.equal(calls, 1)
})

test('temporary denial may recover on the same file, permanent denial keeps its original error', options, t => {
  const { file, read, error } = project(t)
  const open = fs.openSync
  let calls = 0, persistent = false
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    if (args[0] === file && (++calls === 1 || persistent)) throw error
    return open(...args)
  })
  assert.equal(read().chunk, 'original')
  assert.equal(calls, 2)
  persistent = true
  assert.throws(() => read(), value => value === error)
  assert.ok(calls > 3 && calls <= 8)
})

test('a replaced detail cannot be substituted during a retry', options, t => {
  const { file, read, error } = project(t)
  const open = fs.openSync
  let calls = 0
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    if (args[0] === file && ++calls === 1) {
      fs.renameSync(file, file + '.old')
      fs.writeFileSync(file, 'different')
      throw error
    }
    return open(...args)
  })
  assert.throws(() => read(), value => value === error)
  assert.equal(calls, 1)
})

test('a detail retry respects the original operation budget', options, t => {
  const { file, read, error } = project(t)
  const open = fs.openSync
  let calls = 0
  t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    if (args[0] !== file) return open(...args)
    calls++
    throw error
  })
  assert.throws(() => read(() => calls ? 0 : 5000), { code: 'RUN_DEADLINE_EXCEEDED' })
  assert.equal(calls, 1)
})
