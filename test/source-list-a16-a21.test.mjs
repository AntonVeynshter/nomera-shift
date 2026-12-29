import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { issues, sources } from '../src/workers/source-list.mjs'

const row = license => ({ license, sale: 'yes', author: 'D', url: 'https://example.org/a' })

test('A16-A20 classify explicit bans, waivers and sale fields together', () => {
  const cases = [
    ['Commercial use: "NO"', ['noncommercial restriction stated']],
    ['The license does not allow commercial use.', ['noncommercial restriction stated']],
    ['No permission is granted for commercial use', ['noncommercial restriction stated']],
    ['You must not ever sell this asset.', ['noncommercial restriction stated']],
    ['The file cannot be commercially sold.', ['noncommercial restriction stated']],
    ['Selling is not allowed', ['noncommercial restriction stated']],
    ['No commercial use or resale restrictions apply.', []],
    ['No commercial sale or resale fees apply.', []],
    ['No permission is required for commercial use', []],
    ['Commercial use is not prohibited', []],
  ]
  for (const [license, expected] of cases) assert.deepEqual(issues(row(license)), expected, license)
  for (const sale of ['denied', 'disallowed', 'banned', 'not allowed', 'not permitted', 'non-commercial']) {
    assert.deepEqual(issues({ ...row('Standard terms'), sale }), ['noncommercial restriction stated'], sale)
  }
  assert.deepEqual(issues(row('The license does not prohibit sale.')), [])
})

test('A21 reads only Markdown table blocks and preserves real duplicates', () => {
  const root = mkdtempSync(join(tmpdir(), 'nomera-a16-a21-'))
  try {
    mkdirSync(join(root, 'stock'))
    mkdirSync(join(root, 'meta'))
    writeFileSync(join(root, 'stock', 'hero.OBJ'), 'test')
    const table = [
      'File | Creator | Link | Licence | Commercial',
      '--- | --- | --- | --- | ---',
      'stock/hero.OBJ | Mei | https://example.org/a | Terms | yes',
    ].join('\n')
    writeFileSync(join(root, 'meta', 'Inventory.md'), table + '\n\n# Example\n\nstock/hero.OBJ | Mei | https://example.org/a | Terms | yes')
    const profile = { root, projectId: 'a16-a21', sourceRead: { roots: ['stock', 'meta'] } }
    const one = sources(profile, 'meta/Inventory.md')
    assert.equal(one.length, 1)
    assert.equal(one[0].author, 'Mei')
    assert.equal(one[0].license, 'Terms')
    assert.equal(one[0].labels[0], 'stock/hero.OBJ')

    writeFileSync(join(root, 'meta', 'Inventory.md'), table + '\n\n' + table)
    const two = sources(profile, 'meta/Inventory.md')
    assert.equal(two.length, 2)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
