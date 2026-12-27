import test from 'node:test'
import assert from 'node:assert/strict'
import { fork, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

const code = fileURLToPath(new URL('../..', import.meta.url))
const host = join(code, 'src/workers/link-host.mjs')
const child = join(code, 'test/workers/link-client.mts')
const previous = process.env.LINK_BASE ? resolve(process.env.LINK_BASE) : code

test('File-restricted clients work over pipes without access to the project or a second database', async t => {
  const { example } = await import(pathToFileURL(join(previous, 'test/workers/address-fixture.mts')).href) as
    typeof import('./address-fixture.mts')
  const f = await example(t)
  const clientDir = join(f.parent, 'second')
  mkdirSync(clientDir)
  const key = join(f.parent, 'binding.json')
  const project = f.p.projectId
  writeFileSync(key, JSON.stringify({ enabled: true, root: f.root, project, ...f.agent, access: 'work' }))
  const data = { id: 'check', scope: { kind: 'project' }, effect: 'notice',
    text: 'Inspect the output first', request: randomUUID() }
  assert.equal((await f.call('directive', 'publish', data)).ok, true)
  const { runCLI } = await import(pathToFileURL(join(previous, 'src/cli.mjs')).href) as typeof import('../../src/cli.mjs')
  const baseline = await runCLI(['brief'], { cwd: clientDir, env: {} })
  assert.ok(baseline)
  assert.equal(JSON.parse(baseline.output).error.code, 'PROJECT_NOT_FOUND')
  const env = { ...process.env, TEST_DENIED_PATH: f.p.dbPath }
  const exchange = (frame: string, original = 'shift-link-v1') => {
    const result = spawnSync(process.execPath, [host, key], { input: frame,
      cwd: f.root, env: { ...process.env, SSH_ORIGINAL_COMMAND: original },
      timeout: 20000, windowsHide: true, encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.ok(Buffer.byteLength(result.stdout) <= 2048)
    return result.stdout
  }
  assert.equal(JSON.parse(exchange('{}\n', 'unexpected')).error.code, 'LINK_DISABLED')
  assert.equal(JSON.parse(exchange('{}\n{}\n')).error.code, 'LINK_INVALID_REQUEST')
  for (const entry of ['cli', 'mcp']) {
    const task = 'sample-' + entry
    f.create(task, { role: 'developer' })
    let calls = 0, bytes = 0, max = 0
    const start = (args: string[]) => {
      const proc = fork(child, ['work', project, ...args], { cwd: clientDir, silent: true, env,
        execArgv: ['--permission', '--allow-fs-read=' + code, '--allow-fs-read=' + clientDir],
        timeout: 60000 })
      const lines = createInterface({ input: proc.stdout! })[Symbol.asyncIterator]()
      let error = ''
      proc.stderr!.on('data', chunk => { error += String(chunk) })
      proc.on('message', frame => proc.send(exchange(String(frame))))
      const closed = once(proc, 'close')
      return {
        async read() {
          const value = (await lines.next()).value
          assert.ok(typeof value === 'string', error)
          const size = Buffer.byteLength(value + '\n')
          assert.ok(size <= 2048, value)
          return { size, body: JSON.parse(value) }
        },
        send(value: object) { proc.stdin!.write(JSON.stringify(value) + '\n') },
        async close() {
          proc.stdin!.end()
          const [rc] = await closed
          assert.equal(rc, 0, error)
        },
      }
    }
    const rpc = entry === 'mcp' ? start(['mcp']) : undefined
    try {
      if (rpc) {
        rpc.send({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {
          protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
        assert.ok((await rpc.read()).body.result)
        rpc.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
      }
      async function invoke(action: string, input: object) {
        const c = rpc ?? start([action, '--input', JSON.stringify(input)])
        calls++
        if (rpc) rpc.send({ jsonrpc: '2.0', id: calls, method: 'tools/call',
          params: { name: 'shift_link', arguments: { action, input } } })
        try {
          const { size, body } = await c.read()
          max = Math.max(max, size)
          bytes += size
          const value = rpc ? JSON.parse(body.result.content[0].text) : body
          assert.equal(value.ok, true, JSON.stringify(value))
          return value
        } finally { if (!rpc) await c.close() }
      }
      const info = await invoke('brief', { task })
      assert.equal(info.directives.text, data.text)
      const result = await invoke('claim', { task, revision: info.revision, generation: info.generation,
        request: randomUUID() })
      assert.equal(result.state, 'claimed')
      const next = 'Submit evidence'
      const done = await invoke('report', { task, request: randomUUID(), mode: 'release',
        result: 'Inspection complete', evidence: 'log 43', next, fence: result.fence })
      assert.equal(done.state, 'released')
      assert.equal(f.store.getTask(task).nextAction, next)
      assert.equal(f.store.getTask(task).assignment, null)
      t.diagnostic(JSON.stringify({ entry, before: 'PROJECT_NOT_FOUND', beforeCalls: 1,
        beforeBytes: Buffer.byteLength(baseline.output), calls, bytes, max }))
    } finally { await rpc?.close() }
    assert.deepEqual(readdirSync(clientDir), [])
  }
  await f.add('later', 'Written by the previous checkout')
  assert.equal((await f.cli(['task', 'show', 'later'])).task.state, 'open')
})
