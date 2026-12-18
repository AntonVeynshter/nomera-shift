// Run from a Shift source checkout. Only temporary projects are opened.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getEncoding } from 'js-tiktoken'
import { runCLI } from '../../src/cli.mjs'

const enc = getEncoding('o200k_base')
const repeats = Number(process.argv[2] ?? 20)
assert(Number.isSafeInteger(repeats) && repeats > 0)
const rows = []
const progress = 'First frame ready'
const evidence = 'frame.txt'
const next = 'Check the title'
const tasks = [
  ['title', 'Prepare title'],
  ['layout', 'Check layout'],
  ['render', 'Render main menu'],
  ['preview', 'Review the menu']
]
for (let i = 1; i <= repeats; i++) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'shift-context-')))
  try {
    const artist = randomUUID(), reader = randomUUID()
    let trace = null
    async function cli(...args) {
      const reading = trace !== null
      const { output, exitCode } = await runCLI([...args, '--project', root,
        '--agent-id', reading ? reader : artist, '--agent', reading ? 'reviewer' : 'artist'])
      const result = JSON.parse(output)
      assert.equal(exitCode, 0, result.error?.code)
      assert.equal(result.ok, true)
      assert(output.endsWith('\n'))
      if (reading) trace.push(output)
      return result
    }
    async function compare(test, expected, ...routes) {
      for (const [route, read] of (i % 2 ? routes : routes.reverse())) {
        trace = []
        const value = await read()
        assert.deepEqual(value, expected, test + '/' + route + ' returned a different answer')
        const bytes = trace.reduce((n, s) => n + Buffer.byteLength(s), 0)
        const tokens = trace.reduce((n, s) => n + enc.encode(s).length, 0)
        rows.push([i, test, route, trace.length, bytes, tokens])
        trace = null
      }
    }
    const show = () => cli('task', 'show', 'title')
    const brief = () => cli('brief', '--task', 'title')
    await cli('init', '--id', 'studio')
    for (const [j, [id, title]] of tasks.entries()) {
      await cli('task', 'create', '--id', id, '--title', title, '--acceptance', 'Review the result',
        ...(j ? ['--depends-on', tasks[j - 1][0]] : []))
    }
    // Before any assignment, find the complete path and its unfinished leaf.
    await compare('dependencies', [['preview', 'render', 'layout', 'title'], 'open'],
      ['brief-walk', async () => {
        const path = []
        let id = 'preview'
        while (id) {
          assert(!path.includes(id))
          const b = await cli('brief', '--task', id)
          path.push(b.id)
          if (b.dependencies.length === 0) return [path, b.state]
          assert.equal(b.dependencies.length, 1)
          id = b.dependencies[0].id
        }
      }],
      ['blockers', async () => {
        const b = await cli('blockers', '--task', 'preview')
        assert.equal(b.items.length, 1)
        return [b.items[0].path, b.items[0].state]
      }])
    const claim = await cli('task', 'claim', 'title', '--revision', '1')
    const card = (await show()).task
    writeFileSync(join(root, evidence), 'Title frame fixture\n', { flag: 'wx' })
    await cli('task', 'renew', 'title', '--renewal-number', String(card.assignment.renewalNumber),
      '--progress', progress, '--evidence', evidence, '--next', next)
    // Control. A short metadata question does not require progress or evidence.
    await compare('status', ['title', 'in_progress', artist],
      ['show', async () => {
        const t = (await show()).task
        return [t.id, t.state, t.assignment.holderId]
      }],
      ['brief', async () => {
        const t = await brief()
        return [t.id, t.state, t.holder.sessionUuid]
      }])
    const fromAssignment = (t, a) => [t.state, t.next, a.holder.sessionUuid, a.progress, a.evidence]
    const fromBrief = async () => {
      const t = await brief()
      assert.equal(t.progress.historical, t.state === 'open')
      return [t.state, t.nextAction, t.progress.by, t.progress.text, t.progress.evidence]
    }
    await compare('active', ['in_progress', next, artist, progress, evidence],
      ['show-detail', async () => {
        const s = await show()
        const d = await cli('details', 'show', s.detail)
        assert.equal(d.nextOffset, null, 'Fixture must fit in a single detail page')
        return fromAssignment(s.task, JSON.parse(d.chunk).task.assignment)
      }], ['brief', fromBrief])
    await cli('task', 'release', 'title', '--reason', 'End of session', '--next', next,
      '--revision', String(card.revision), '--assignment', card.assignment.id,
      '--generation', String(card.generation))
    // Give the history route a saved position so it needs only the release event.
    assert(Number.isInteger(claim.eventSeq))
    await compare('released', ['open', next, artist, progress, evidence],
      ['show-history', async () => {
        const s = await show()
        const h = await cli('history', '--task', 'title', '--after-seq', String(claim.eventSeq), '--limit', '1')
        assert.equal(h.items[0].action, 'release')
        return fromAssignment(s.task, h.items[0].details.previousAssignment)
      }], ['brief', fromBrief])
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  }
}
console.log('trial,question,route,calls,bytes,tokens')
for (const row of rows) console.log(row.join(','))
