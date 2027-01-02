import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import type { DatabaseSync } from 'node:sqlite'
import { createExecutionContext } from '../../src/execution-context.mjs'
import { coordinate } from '../../src/workers/coordination.mjs'
import { addTask } from '../../src/workers/look.mjs'
import { allCaptures, captureFor, keepCapture, prepareCapture } from '../../src/workers/look-capture-store.mjs'
import { read } from '../../src/workers/look-media.mjs'
import { dot, ready } from './looks-setup.mts'

// A synthetic 1x1 greyscale baseline JPEG. One zero block, one code per table.
const hex = (s: string) => Buffer.from(s, 'hex')
const jpeg = Buffer.concat([hex('ffd8ffdb004300'), Buffer.alloc(64, 1), hex('ffc0000b080001000101011100'),
  hex('ffc400140001'), Buffer.alloc(16), hex('ffc400141001'), Buffer.alloc(16), hex('ffda0008010100003f003fffd9')])

test('capture upload checks format, size, pixel dimensions and the complete image structure', async t => {
  const { profile } = await ready(t), p = profile()
  const jpg = keepCapture(p, jpeg, 'image/jpeg')
  assert.match(jpg.file!, /\.jpg$/)
  assert.deepEqual(read(p, jpg), jpeg)
  const png = dot(61), bad = Buffer.from(png), big = Buffer.from(png)
  bad[29] = bad[29]! ^ 1
  big.writeUInt32BE(10000, 16)
  big.writeUInt32BE(10000, 20)
  assert.throws(() => keepCapture(p, bad, 'image/png'), /PICTURE_BROKEN/)
  assert.throws(() => keepCapture(p, png.subarray(0, -3), 'image/png'), /PICTURE_BROKEN/)
  assert.throws(() => keepCapture(p, big, 'image/png'), /PICTURE_TOO_LARGE/)
  assert.throws(() => keepCapture(p, jpeg.subarray(0, -2), 'image/jpeg'), /PICTURE_BROKEN/)
  assert.throws(() => keepCapture(p, Buffer.concat([jpeg, png]), 'image/jpeg'), /PICTURE_BROKEN/)
  assert.throws(() => keepCapture(p, jpeg, 'image/png'), /NOT_A_PICTURE/)
  assert.throws(() => keepCapture(p, Buffer.alloc(12 * 1024 * 1024 + 1), 'image/png'), /PICTURE_TOO_LARGE/)
})

test('only the matching task reveals the capture and a replay cannot change it', async t => {
  const { profile, add } = await ready(t), p = profile(), ctx = createExecutionContext
  const picture = keepCapture(p, dot(31), 'image/png'), marked = keepCapture(p, dot(91), 'image/png')
  const input = { picture, marked, area: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, photo: true }
  const request = randomUUID(), words = 'Move the tree'
  const view = (task: string) => coordinate(p, false, ctx(), (db: DatabaseSync) =>
    ({ one: captureFor(db, task), all: allCaptures(db) }))
  const other = prepareCapture(p, ctx(), randomUUID(), words, input)
  await add(other, 'Unrelated work')
  assert.deepEqual(view(other), { one: undefined, all: [] })
  const task = prepareCapture(p, ctx(), request, words, input)
  assert.deepEqual(view(task), { one: undefined, all: [] })
  assert.equal(prepareCapture(p, ctx(), request.toUpperCase(), words, input), task)
  assert.throws(() => prepareCapture(p, ctx(), request, 'Move the boat', input), /REQUEST_CONFLICT/)
  assert.throws(() => prepareCapture(p, ctx(), request, words, { ...input, photo: false }), /REQUEST_CONFLICT/)
  assert.throws(() => prepareCapture(p, ctx(), randomUUID(), words, { picture, area: { ...input.area, w: 0.99 } }))
  assert.throws(() => prepareCapture(p, ctx(), randomUUID(), words, { picture: { ...picture, file: '../other.png' } }))
  assert.equal(addTask(p, words, ctx(), { request, input }).task, task)
  assert.deepEqual(view(task), { one: input, all: [picture, marked] })
  assert.equal(prepareCapture(p, ctx(), request, words, input), task)
  assert.equal(view(other).one, undefined)
})
