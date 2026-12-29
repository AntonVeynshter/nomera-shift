// Runtime and operator packages consume the same generated, dependency-free literal.
import { readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { strict as assert } from 'node:assert'

const root = resolve(import.meta.dirname, '..')
const read = (file: string) => readFileSync(resolve(root, file), 'utf8')
const write = (file: string, value: string) => writeFileSync(resolve(root, file), value)
const pkg = JSON.parse(read('package.json')) as {version: string; bin: Record<string,string>}
const lock = JSON.parse(read('package-lock.json')) as {version: string; packages: {'': {version: string}}}
const { version } = pkg
assert.match(version, /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/)
const literal = "// Generated from package.json by npm run sync:version.\nexport const VERSION = '" + version + "';\n"
const file = 'src/version.mjs'
if (process.argv[2] === '--sync') {
  lock.version = lock.packages[''].version = version
  write('package-lock.json', JSON.stringify(lock, null, 2) + '\n')
  write(file, literal)
}
assert.equal(lock.version, version, 'Lock version differs from package.json')
assert.equal(lock.packages[''].version, version, 'Lock root differs from package.json')
assert.equal(read(file).replaceAll('\r\n','\n'), literal, 'Stale runtime version. Run npm run sync:version.')
const entry = Object.values(pkg.bin).find(bin => !bin.endsWith('-mcp.mjs'))
assert.ok(entry)
const result = JSON.parse(execFileSync(process.execPath,[resolve(root,entry),'--version'],
  {encoding:'utf8'})) as {ok: boolean; version: string}
assert.equal(result.ok,true)
assert.equal(result.version,version)
console.log('Package, lock, runtime and CLI agree on ' + version)
