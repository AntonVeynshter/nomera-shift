import type { TestContext } from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fixture } from './fixture.mts'
import assert from 'node:assert/strict'
const example = (name: string) =>
  JSON.parse(readFileSync(new URL('../../examples/workers/' + name + '.json', import.meta.url), 'utf8'))
export const report = (summary = 'Observations from evidence', sources = ['task']) => ({
  summary,
  verdict: 'advisory',
  findings: [],
  sources,
  missingContext: [],
})
export function reply(url: string, value: object = report(), n = 100) {
  const text = JSON.stringify(value)
  if (url.endsWith('/responses'))
    return Response.json({
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text }] }],
      usage: {
        input_tokens: n,
        output_tokens: 20,
        input_tokens_details: { cached_tokens: 10 },
        output_tokens_details: { reasoning_tokens: 6 },
      },
    })
  if (url.endsWith('/messages'))
    return Response.json({
      stop_reason: 'end_turn',
      content: [{ type: 'text', text }],
      usage: {
        input_tokens: n - 15,
        cache_read_input_tokens: 10,
        cache_creation_input_tokens: 5,
        output_tokens: 20,
      },
    })
  return Response.json({
    choices: [{ finish_reason: 'stop', message: { content: text } }],
    usage: { prompt_tokens: n, completion_tokens: 20 },
  })
}
export async function setup(t: TestContext) {
  const f = await fixture(t)
  const c = example('policy'),
    profile = example('profile')
  c.root = f.root
  c.mode = 'approved'
  c.parallel = 4
  f.config.roles.push(...profile.roles)
  f.config.knowledge = profile.knowledge
  f.config.usage = profile.usage
  for (const provider of c.providers) if (provider.keyEnv) provider.keyEnv = 'SHIFT_AI_KEY_SAMPLE'
  for (const binding of c.bindings) {
    binding.external = true
    binding.enabled = true
    binding.trigger = []
  }
  f.update()
  const file = join(f.parent, 'operator.json')
  process.env.SHIFT_WORKER_POLICY = file
  process.env.SHIFT_AI_KEY_SAMPLE = 'mock-' + randomUUID()
  const calls: { url: string; body: string }[] = []
  let mock = (url: string, _init: RequestInit): Response | Promise<Response> => reply(url)
  const original = globalThis.fetch
  globalThis.fetch = async (target, init = {}) => {
    const url = String(target)
    calls.push({ url, body: String(init.body) })
    assert.equal(init.redirect, 'error')
    return mock(url, init)
  }
  t.after(() => {
    globalThis.fetch = original
  })
  const ai = async (act: string, args: object = {}) => {
    let result = await f.call('ai', act, args)
    if (result.encoding) {
      let text = result.text
      while (result.nextOffset !== null) {
        result = await f.cli([
          'ai',
          act,
          '--input',
          JSON.stringify(args),
          '--offset',
          String(result.nextOffset),
          '--snapshot',
          result.snapshot,
        ])
        assert.equal(result.ok, true, JSON.stringify(result))
        text += result.text
      }
      result = JSON.parse(text)
    }
    return result
  }
  const configure = async () => {
    writeFileSync(file, JSON.stringify(c))
    const result = await ai('configure')
    assert.equal(result.ok, true, JSON.stringify(result))
  }
  const run = async (role: string, task: string, request = randomUUID(), model?: string) => {
    const ret = await ai('run', { task, role, request, model })
    assert.equal(ret.ok, true, JSON.stringify(ret))
    return ret.ids[0] as string
  }
  const tick = async () => {
    const result = await ai('tick')
    assert.equal(result.ok, true, JSON.stringify(result))
    return result
  }
  return {
    ...f,
    c,
    ai,
    configure,
    calls,
    tick,
    run,
    mock: (fn: typeof mock) => {
      mock = fn
    },
  }
}
