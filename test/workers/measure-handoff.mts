// Compare in-process commands, independent of process startup and network latency.
// Both versions read fresh disposable projects with the same SQLite format and fixtures.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'
import type { TestContext } from 'node:test'
import { runCLI } from '../../src/cli.mjs'
import { example, reportData } from './address-fixture.mts'
import { actor } from './fixture.mts'

const base = process.env.SHIFT_BASE
const old: typeof runCLI = base
  ? (await import(pathToFileURL(resolve(base, 'src/cli.mjs')).href)).runCLI
  : runCLI
const samples = Number(process.env.SHIFT_SAMPLES ?? 21)
assert.ok(Number.isInteger(samples) && samples > 0)
const targets = ['verify', 'stage', 'install']
async function trial(modern: boolean) {
  const cleanup: (() => unknown)[] = []
  try {
    const f = await example({ after: (fn: () => unknown) => cleanup.unshift(fn) } as unknown as TestContext)
    const cli = modern ? runCLI : old
    const people = targets.map(() => actor())
    for (const [i, key] of targets.entries()) {
      f.create(key)
      f.claim(key, people[i])
    }
    let bytes = 0,
      calls = 0
    const send = async (args: string[], as = f.owner) => {
      const result = await cli([
        ...args,
        '--agent-id',
        as.sessionUuid,
        '--agent',
        as.name,
        '--project',
        f.root,
      ])
      assert.ok(result)
      const message = JSON.parse(result.output)
      assert.ok(message.ok, result.output)
      calls++
      bytes += Buffer.byteLength(result.output) + Buffer.byteLength(JSON.stringify(args))
      return message
    }
    const brief = (i: number) => send(['brief', '--task', targets[i]], people[i])
    await brief(0)
    const idle = performance.now()
    for (let i = 0; i < targets.length; i++) await brief(i)
    const idleMs = (performance.now() - idle) / 3
    bytes = 0
    calls = 0
    const publish = performance.now()
    const comment = (key: string, body: string) =>
      send(['task', 'comment', key, '--text', body, '--request-id', randomUUID()])
    const saved = modern
      ? await send([
          'handoff',
          'publish',
          '--input',
          JSON.stringify(f.input('build', { ...reportData, to: targets })),
        ])
      : await comment('build', JSON.stringify({ ...reportData, to: targets }))
    const seq = modern ? saved.seq : saved.eventSeq
    assert.ok(seq, JSON.stringify(saved))
    if (!modern)
      for (const task of targets) await comment(task, 'See build event ' + seq + '. ' + reportData.next)
    const writerMs = performance.now() - publish,
      writerCalls = calls,
      writerBytes = bytes
    const start = performance.now()
    for (let i = 0; i < 3; i++) {
      const view = await brief(i)
      if (modern) assert.equal(view.addressed?.seq, seq, JSON.stringify(view))
      else assert.ok(JSON.stringify(view).includes('build event ' + seq), JSON.stringify(view))
    }
    const discoveryMs = performance.now() - start,
      briefBytes = bytes - writerBytes
    for (const person of people) {
      const record = modern
        ? await send(['handoff', 'show', '--input', JSON.stringify({ seq })], person)
        : await send(['brief', '--task', 'build'], person)
      assert.ok(JSON.stringify(record).includes(reportData.sha256), JSON.stringify(record))
    }
    return {
      idleMs,
      writerMs,
      writerCalls,
      writerBytes,
      discoveryMs,
      briefBytes,
      allMs: performance.now() - publish,
      calls,
      bytes,
    }
  } finally {
    for (const fn of cleanup) await fn()
  }
}
type Trial = Awaited<ReturnType<typeof trial>>
const runs: Trial[][] = [[], []]
for (let i = -2; i < samples; i++) {
  for (const key of i % 2 === 0 ? [0, 1] : [1, 0]) {
    const run = await trial(!!key)
    if (i >= 0) runs[key].push(run)
  }
}
for (const [i, group] of runs.entries()) {
  const data = Object.fromEntries(
    (Object.keys(group[0]) as (keyof Trial)[]).map((k) => {
      const values = group.map((x) => x[k]).sort((a, b) => a - b)
      const pct = (p: number) => Number(values[Math.ceil(values.length * p) - 1].toFixed(3))
      return [k, { median: pct(0.5), p95: pct(0.95) }]
    }),
  )
  console.log(
    JSON.stringify({
      mode: i ? 'addressed' : 'manual',
      baseline: base ? 'previous' : 'current',
      samples,
      data,
    }),
  )
}

if (process.env.SHIFT_STRESS === '1') {
  const cleanup: (() => unknown)[] = []
  try {
    const f = await example({ after: (fn: () => unknown) => cleanup.unshift(fn) } as unknown as TestContext)
    f.create('target')
    f.create('other')
    for (let i = 0; i <= 1000; i++) {
      if ([0, 50, 250, 1000].includes(i))
        for (const key of ['target', 'other']) {
          const times: number[] = []
          for (let n = 0; n < 11; n++) {
            const start = performance.now()
            const brief = await f.cli(['brief', '--task', key])
            times.push(performance.now() - start)
            assert.ok(brief.ok, JSON.stringify(brief))
            assert.equal(brief.addressed?.count ?? 0, key === 'target' ? i : 0)
          }
          console.log(
            JSON.stringify({ retained: i, key, medianMs: Number(times.sort((a, b) => a - b)[5].toFixed(3)) }),
          )
        }
      if (i < 1000)
        f.store.recordHandoff(
          'build',
          { kind: 'publish', ...reportData, to: ['target'] },
          { ...f.fence('build'), requestId: 'handoff:' + i },
        )
    }
  } finally {
    for (const fn of cleanup) await fn()
  }
}
