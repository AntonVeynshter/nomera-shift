// Load both clients before the parent opens the barrier. No external provider is reachable here.
import { runCLI } from '../../src/cli.mjs'
import { once } from 'node:events'
globalThis.fetch = async () => {
  throw Error('Network disabled for the peer fixture')
}
const ready = once(process, 'message')
process.send!('ready')
const [argv] = await ready
const result = await runCLI(argv)
if (!result) throw Error('Expected a CLI result')
process.stdout.write(result.output)
process.disconnect()
