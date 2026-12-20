import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'

const jar = resolve(process.env.TLA_JAR ?? 'tla2tools.jar')
if (
  createHash('sha256').update(readFileSync(jar)).digest('hex') !==
  'b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7'
)
  throw Error('Use the published TLC v1.8.0 jar documented in the verification guide')
const cases: Record<string, string[]> = {
  Assignment: ['lost progress', 'released successor', 'duplicate result', 'stale finish'],
  Handoffs: ['missed recipient', 'global acknowledgement', 'transfer loss', 'duplicate retry'],
  Queue: ['disabled head', 'early admission'],
  Workers: ['policy retirement', 'uncertain replay', 'stranded claim'],
  Budget: ['stale check', 'lost hold', 'ambiguous retry', 'period reset'],
  Knowledge: ['stale proof', 'owner displaced', 'duplicate index'],
}
if (process.env.TLA_MODEL && !Object.hasOwn(cases, process.env.TLA_MODEL)) throw Error('Unknown TLA_MODEL')
const negative = process.argv.includes('--faults')
for (const [name, mutations] of Object.entries(cases)) {
  if (process.env.TLA_MODEL && name !== process.env.TLA_MODEL) continue
  for (const [index, label] of (negative ? mutations : ['normal']).entries()) {
    const root = mkdtempSync(join(tmpdir(), 'tlc-'))
    const fault = negative ? index + 1 : 0
    try {
      copyFileSync(new URL(name + '.tla', import.meta.url), join(root, name + '.tla'))
      const cfg = readFileSync(new URL(name + '.cfg', import.meta.url), 'utf8')
      writeFileSync(join(root, name + '.cfg'), cfg.replace('Fault = 0', 'Fault = ' + fault))
      const start = performance.now()
      const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'java') : 'java'
      const result = spawnSync(
        java,
        [
          '-XX:+UseParallelGC',
          '-Xmx512m',
          '-cp',
          jar,
          'tlc2.TLC',
          '-workers',
          '1',
          '-seed',
          '42',
          '-cleanup',
          '-config',
          name + '.cfg',
          name + '.tla',
        ],
        { cwd: root, encoding: 'utf8', timeout: 180000 },
      )
      const out = result.stdout + '\n' + result.stderr
      const violation =
        /Invariant Safe is violated|Temporal properties were violated|Temporal property Progress was violated/i.exec(
          out,
        )?.[0]
      const ok = negative
        ? !!violation && result.status !== 0
        : result.status === 0 && out.includes('No error has been found')
      console.log(
        JSON.stringify({
          name,
          label,
          ms: Math.round(performance.now() - start),
          ok,
          violation,
          states: [...out.matchAll(/([0-9,]+) distinct states found/g)].at(-1)?.[1],
          steps: (out.match(/^State [0-9]+:/gm) ?? []).length,
        }),
      )
      if (!ok) {
        console.error(result.error ?? out.slice(-2500))
        process.exitCode = 1
      }
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  }
}
