// Make a disposable copy under this checkout so Node resolves the same locked development packages.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { strict as assert } from 'node:assert'

const changes = [
  [
    'release',
    'PROGRESS',
    'store',
    'details.previousAssignment = copy(task.assignment);',
    'delete details.previousAssignment;',
  ],
  ['recovery', 'RECOVERY', 'workers/runner', 'if (cleanupClaim(db, p, r))', 'if (false)'],
  [
    'queue',
    'QUEUE',
    'store',
    'if (!candidateActor && task.role !== null && activeView.rolePolicy.header === null && missingProfileRole(task.role)) continue;',
    '',
  ],
  [
    'delivery',
    'DELIVERY',
    'workers/runner',
    "if (r.state === 'applying' && finishReleased(db, p, r))",
    'if (false)',
  ],
  ['budget', 'BUDGET', 'workers/ledger', 'x.remaining >= hold', 'x.remaining + x.held >= hold'],
  [
    'journal',
    'REPLAY',
    'workers/addresses',
    'return [...versions.values()];',
    'return [...versions.values(),...versions.values()];',
  ],
  [
    'knowledge',
    'KNOWLEDGE',
    'workers/knowledge',
    "const live = (d) => d.state === 'current' &&",
    'const live = (d) =>',
  ],
  [
    'journal',
    'ADDRESS',
    'workers/addresses',
    'for (const task of d.edition.to) {',
    'for (const task of d.edition.to.slice(1)) {',
  ],
] as const
const clean = new Set<string>()
const root = mkdtempSync(join(process.cwd(), '.mutation-'))
try {
  for (const path of ['src', 'test/workers', 'examples/workers', 'package.json'])
    cpSync(path, join(root, path), { recursive: true })
  for (const [group, assertion, module, old, value] of changes) {
    const file = join(root, 'src', module + '.mjs')
    const source = readFileSync(file, 'utf8')
    assert.equal(source.split(old).length, 2, 'Update the mutation target in ' + module)
    const run = () =>
      spawnSync(process.execPath, ['test/workers/generated.mts'], {
        cwd: root,
        timeout: 120000,
        env: { ...process.env, FC_GROUP: group, FC_PATH: undefined, FC_SEED: '17321', FC_RUNS: undefined },
        encoding: 'utf8',
      })
    if (!clean.has(group)) {
      const base = run()
      assert.equal(base.status, 0, base.error?.message ?? base.stderr + base.stdout)
      clean.add(group)
    }
    writeFileSync(file, source.replace(old, value))
    const start = performance.now()
    const result = run()
    writeFileSync(file, source)
    const line = result.stderr.split(/\r?\n/).find((s) => s.startsWith('PROPERTY '))
    const hit = line && JSON.parse(line.slice(9))
    const ok =
      result.status === 1 &&
      hit?.assertion === assertion &&
      hit?.name === group &&
      hit?.failure.includes('Counterexample:') &&
      hit.failure.includes('Shrunk')
    console.log(
      JSON.stringify({
        group,
        assertion,
        ok: !!ok,
        ms: Math.round(performance.now() - start),
        example: hit?.failure.split('\n').filter((s: string) => /path:|^Counterexample|Shrunk/.test(s)),
      }),
    )
    if (!ok) {
      console.error(result.error ?? (result.stderr + result.stdout).slice(0, 1000))
      process.exitCode = 1
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true })
}
