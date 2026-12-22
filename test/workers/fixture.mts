import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCLI } from '../../src/cli.mjs'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { createCallerBoundServer } from '../../src/mcp-server.mjs'
export function actor() {
  return { sessionUuid: randomUUID(), name: 'session' }
}
export async function fixture(t: TestContext) {
  const parent = realpathSync(mkdtempSync(join(tmpdir(), 'example-work-')))
  const root = join(parent, 'project')
  const owner = actor(),
    env = ['SHIFT_WORKER_ADMIN', 'SHIFT_EXTENSIONS', 'SHIFT_WORKER_POLICY', 'SHIFT_AI_KEY_SAMPLE']
  // Node runs after hooks in registration order. Release SQLite handles before
  // removing the project so that Windows can delete the database as well.
  const beforeCleanup = new Set<() => void>()
  const prior = env.map((k) => process.env[k])
  process.env.SHIFT_WORKER_ADMIN = owner.sessionUuid
  process.env.SHIFT_EXTENSIONS = '1'
  delete process.env.SHIFT_WORKER_POLICY
  t.after(() => {
    env.forEach((k, i) => {
      if (prior[i] === undefined) delete process.env[k]
      else process.env[k] = prior[i]
    })
    for (const close of beforeCleanup) close()
    rmSync(parent, { recursive: true, force: true })
  })
  const cli = async (args: string[], as = owner) => {
    const out = await runCLI([
      ...args,
      '--project',
      root,
      ...(args[0] === 'init' ? [] : ['--agent-id', as.sessionUuid, '--agent', as.name]),
    ])
    assert.ok(out)
    assert.ok(Buffer.byteLength(out.output) <= 2048)
    return JSON.parse(out.output)
  }
  const { mkdirSync } = await import('node:fs')
  mkdirSync(root)
  const init = await cli(['init', '--id', 'example', '--team', 'standard'])
  assert.equal(init.ok, true)
  const path = join(root, init.profile)
  const config = JSON.parse(readFileSync(path, 'utf8'))
  config.knowledge = { enabled: true }
  // These scenarios admit reviewers by session. Role grants would take precedence.
  delete config.acceptance.manualReviewerRoleIds
  config.usage = { schemaVersion: 1, sources: [], allowedRoots: [], prices: [] }
  const update = () => writeFileSync(path, JSON.stringify(config))
  update()
  const call = (group: string, act: string, data: object = {}, as = owner) =>
    cli([group, act, '--input', JSON.stringify(data)], as)
  const add = async (id: string, title: string, role = 'developer', extra: string[] = []) => {
    const created = await cli([
      'task',
      'create',
      '--id',
      id,
      '--title',
      title,
      '--acceptance',
      'No regressions',
      '--role',
      role,
      ...extra,
      '--request-id',
      randomUUID(),
    ])
    assert.equal(created.ok, true, JSON.stringify(created))
  }
  async function mcp(as = owner) {
    const [wire, transport] = InMemoryTransport.createLinkedPair()
    const binding = { projectPath: root, actor: as, env: {} }
    const server = createCallerBoundServer(binding)
    const serving = await serveStdio(() => server, { transport })
    const client = new Client({ name: 'example', version: '1' }, { capabilities: {} })
    t.after(async () => {
      await client.close()
      await serving.close()
    })
    await client.connect(wire)
    return async (name: string, args: Record<string, unknown>) => {
      const response = await client.callTool({ name, arguments: args })
      const content = response.content as { text: string }[]
      return JSON.parse(content[0]!.text)
    }
  }
  return { beforeCleanup, owner, root, parent, config, update, call, cli, add, mcp }
}
