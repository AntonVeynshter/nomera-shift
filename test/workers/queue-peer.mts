import { once } from 'node:events'
import { runCLI } from '../../src/cli.mjs'

const ready = once(process, 'message')
process.send!('ready')
const [job] = await ready as [{ args: string[]; at: number; lose: boolean }]
Date.now = () => job.at
const result = await runCLI(job.args)
if (!result) throw new Error('Empty response')
if (job.lose && result.exitCode === 0) process.exit(79)
process.stdout.write(result.output)
process.disconnect()
