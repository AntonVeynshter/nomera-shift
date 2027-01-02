import assert from 'node:assert/strict'
import { test } from 'node:test'
import { qr } from '../../src/workers/look-qr.mjs'

type SymbolGrid = boolean[][]
const sample = 'http://192.168.123.123:65535/#' + 'Ab_cd-0'.repeat(6) + 'z'

// Independent reader for a square, unrotated version 4 symbol. Use the
// published L format words directly, with no format polynomial arithmetic.
function readMask(grid: SymbolGrid) {
  const horizontal = (xs: number[]) => xs.map(x => Number(grid[8]![x])).join('')
  const vertical = (ys: number[]) => ys.map(y => Number(grid[y]![8])).join('')
  const near = horizontal([0, 1, 2, 3, 4, 5, 7, 8]) + vertical([7, 5, 4, 3, 2, 1, 0])
  const far = vertical([32, 31, 30, 29, 28, 27, 26]) + horizontal([25, 26, 27, 28, 29, 30, 31, 32])
  assert.equal(near, far)
  const mask = [0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976].indexOf(parseInt(near, 2))
  assert.ok(mask >= 0)
  return mask
}

// Evaluate the received polynomial at all 20 roots using log tables,
// independently of the encoder's multiplication and long division.
function syndromes(words: number[]) {
  const powers: number[] = [], logs: number[] = []
  for (let n = 0, v = 1; n < 255; n++) {
    powers[n] = v
    logs[v] = n
    v = v < 128 ? v * 2 : (v * 2 - 256) ^ 29
  }
  for (let root = 0; root < 20; root++) {
    let value = 0
    words.forEach((word, i) => {
      if (word) value ^= powers[(logs[word]! + (99 - i) * root) % 255]!
    })
    assert.equal(value, 0, 'nonzero syndrome at root ' + root)
  }
}
function decode(grid: SymbolGrid) {
  const mask = readMask(grid)
  const columns = [32, 30, 28, 26, 24, 22, 20, 18, 16, 14, 12, 10, 8, 5, 3, 1]
  let bits = ''
  columns.forEach((right, stripe) => {
    for (let i = 0; i < 33; i++) {
      const y = stripe % 2 ? i : 32 - i
      for (const x of [right, right - 1]) {
        if (x === 6 || y === 6 || (x <= 8 && (y <= 8 || y >= 25)) || (x >= 25 && y <= 8) ||
            (x >= 24 && x <= 28 && y >= 24 && y <= 28)) continue
        const product = x * y
        const invert = [(x & 1) === (y & 1), !(y & 1), !(x % 3), !((x + y) % 3),
          !((Math.trunc(x / 3) ^ (y >> 1)) & 1), !(product % 6), product % 6 < 3,
          (product % 3 === 1) === ((x + y) % 2 === 1)][mask]
        bits += grid[y]![x] === invert ? '0' : '1'
      }
    }
  })
  assert.equal(bits.slice(800), '0000000')
  const byte = (i: number) => parseInt(bits.slice(i, i + 8), 2)
  const words = Array.from({ length: 100 }, (_, i) => byte(i * 8))
  syndromes(words)
  assert.equal(bits.slice(0, 4), '0100')
  const count = byte(4), end = 12 + count * 8
  assert.ok(count <= 78)
  assert.equal(bits.slice(end, end + 4), '0000')
  for (let i = count + 2; i < 80; i++) assert.equal(words[i], (i - count) % 2 ? 17 : 236)
  return String.fromCharCode(...Array.from({ length: count }, (_, i) => byte(12 + i * 8)))
}

test('symbol has no outer border, three separated finders, two clocks, a dark cell and one alignment target', () => {
  const grid = qr(sample)
  assert.equal(grid.length, 33)
  assert.ok(grid.every(row => row.length === 33 && row.every((v: boolean) => typeof v === 'boolean')))
  const box = (x: number, y: number, width: number, height = width) =>
    grid.slice(y, y + height).map(row => row.slice(x, x + width).map(Number).join(''))
  const finder = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111']
  assert.deepEqual(box(0, 0, 7), finder)
  assert.deepEqual(box(26, 0, 7), finder)
  assert.deepEqual(box(0, 26, 7), finder)
  assert.deepEqual(box(24, 24, 5), ['11111', '10001', '10101', '10001', '11111'])
  for (const row of [box(0, 7, 8, 1), box(25, 7, 8, 1), box(0, 25, 8, 1),
    box(7, 0, 1, 8), box(25, 0, 1, 8), box(7, 25, 1, 8)]) assert.equal(row.join(''), '00000000')
  assert.equal(grid[25]![8], true)
  assert.equal(box(8, 6, 17, 1).join(''), '10101010101010101')
  assert.equal(box(6, 8, 1, 17).join(''), '10101010101010101')
})

test('independent reader checks the message and parity at every printable byte length', () => {
  assert.equal(sample.length, 73)
  assert.equal(decode(qr(sample)), sample)
  const masks = new Set<number>()
  for (let n = 1; n <= 78; n++) {
    const text = Array.from({ length: n }, (_, i) => String.fromCharCode(32 + (i * 43 + n * 11) % 95)).join('')
    const grid = qr(text)
    masks.add(readMask(grid))
    assert.equal(decode(grid), text)
  }
  assert.ok(masks.size > 1)
  assert.throws(() => qr(''))
  assert.throws(() => qr('A'.repeat(79)))
  assert.throws(() => qr('abc\n'))
  assert.throws(() => qr('\u00e9'))
})
test('the reader detects one damaged data bit and one damaged format copy', () => {
  const bad = qr(sample)
  bad[32]![32] = !bad[32]![32]
  assert.throws(() => decode(bad), /nonzero syndrome/)
  const other = qr(sample)
  other[8]![0] = !other[8]![0]
  assert.throws(() => decode(other))
})
