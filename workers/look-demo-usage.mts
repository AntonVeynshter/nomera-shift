// Invented counters for the disposable pier demo only. Import through the same
// local ledger as the usage page so grouping, missing prices and totals are real.
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import * as ledger from '../usage-ledger.mjs'
import { check, reload, type Actor, type Profile } from './core.mjs'
import { inside } from './look-media.mjs'

const { importUsage } = ledger as typeof ledger & {
  importUsage(p: Profile, input: { sourceId: string }): { inserted: number }
}
const samples = [
  { model: 'Sample-Dawn', rate: ['1.5', '6'], calls: [[14, 24000, 3000], [7, 36000, 7000]] },
  { model: 'Sample-Tide', rate: ['2', '10'], calls: [[8, 12400, 2500], [1, 7600, 1500]] },
  { model: 'Sample-Dusk', calls: [[1, 6400, 1250], [0, 3600, 750]] },
] as const

export function demoUsage(p: Profile, examples: { task: string; actor: Actor }[]): Profile {
  const root = realpathSync.native(p.root), folder = realpathSync.native(p.privateRoot)
  check(p.projectId === 'Pier-at-dusk' && basename(root) === 'pier-at-dusk' && inside(realpathSync.native(tmpdir()), root) &&
    dirname(folder) === root && !p.usage && !existsSync(join(folder, 'usage')), 'DEMO_PROJECT_REQUIRED')
  const file = join(folder, 'profile.json'), info = lstatSync(file)
  check(info.isFile() && info.nlink === 1 && examples.length === samples.length, 'DEMO_PROJECT_REQUIRED')
  const profile = JSON.parse(readFileSync(file, 'utf8')) as { projectId: string; usage?: unknown }
  check(profile.projectId === p.projectId && !('usage' in profile), 'DEMO_PROJECT_REQUIRED')

  // Create a fresh directory, never read or replace an existing source.
  const input = 'sample-counters', now = Date.now()
  mkdirSync(join(root, input), { mode: 0o700 })
  const sources = samples.map(({ model, calls }, i) => {
    const { task, actor } = examples[i]!
    const id = 'sample-' + (i + 1), path = input + '/' + id + '.jsonl'
    const rows = calls.map(([days, given, received], j) => JSON.stringify({
      id: id + '-' + j, model, timestamp: new Date(now - days * 86400000).toISOString(),
      usage: { input_tokens: given, output_tokens: received },
    }))
    writeFileSync(join(root, path), rows.join('\n') + '\n', { flag: 'wx', mode: 0o600 })
    return { id, path, adapter: 'openai-api', format: 'jsonl', scopeId: 'sample-pier',
      context: { taskId: task, agentId: actor.sessionUuid } }
  })
  const prices = samples.flatMap(sample => 'rate' in sample ? [{
    id: sample.model, model: sample.model, provider: 'openai', source: 'Fictional demo prices', currency: 'USD',
    effectiveFrom: '2000-01-01T00:00:00Z', mode: 'flat', cacheTreatment: 'uniform-input-rate',
    perMillion: { inputTokens: sample.rate[0], outputTokens: sample.rate[1] },
  }] : [])
  profile.usage = { schemaVersion: 1, allowedRoots: [input], sources, prices }
  writeFileSync(file, JSON.stringify(profile, null, 2) + '\n')
  const demo = reload(p)
  for (const { id } of sources) check(importUsage(demo, { sourceId: id }).inserted === 2, 'DEMO_USAGE_MISSING')
  return demo
}
