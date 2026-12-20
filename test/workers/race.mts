import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
type PeerResult = {
  ok: boolean
  seq?: number
  replayed?: boolean
  recovered?: number
  error?: { code: string }
}
export async function race(
  f: { root: string; owner: { name: string; sessionUuid: string } },
  commands: string[][],
) {
  const group = commands.map((args) => {
    const child = fork(new URL('./peer.mts', import.meta.url), [], { silent: true, timeout: 30000 })
    const output: Buffer[] = [],
      errors: Buffer[] = []
    child.stdout!.on('data', (data) => output.push(data))
    child.stderr!.on('data', (data) => errors.push(data))
    const ready = new Promise<void>((yes, no) => {
      child.once('message', () => yes())
      child.once('error', no)
      child.once('close', (code) =>
        no(Error('Peer exited before barrier ' + code + ' ' + Buffer.concat(errors))),
      )
    })
    const done = new Promise<number | null>((yes) => child.once('close', yes))
    return { child, args, output, errors, ready, done }
  })
  try {
    await Promise.all(group.map((x) => x.ready))
    for (const { child, args } of group)
      child.send([...args, '--agent-id', f.owner.sessionUuid, '--agent', f.owner.name, '--project', f.root])
    return await Promise.all(
      group.map(async (x) => {
        assert.equal(await x.done, 0, Buffer.concat(x.errors).toString())
        return JSON.parse(Buffer.concat(x.output).toString()) as PeerResult
      }),
    )
  } finally {
    for (const x of group) if (x.child.exitCode === null) x.child.kill()
  }
}
