// Child of the isolation test. The parent replaces only the external SSH channel.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { linkMain } from '../../src/workers/project-link.mjs'

assert.ok(process.permission)
assert.equal(process.permission.has('child'), false)
assert.throws(() => readFileSync(process.env.TEST_DENIED_PATH!), { code: 'ERR_ACCESS_DENIED' })
await linkMain(process.argv.slice(2), (name: string, frame: string) => new Promise<string>(resolve => {
  assert.equal(name, 'work')
  process.once('message', (message: string) => resolve(message))
  process.send!(frame)
}))
