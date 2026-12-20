import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { example, reportData } from './address-fixture.mts'
import { actor } from './fixture.mts'

test('One delivery, three recipients, a successor and process death after the replacement commit', async (t) => {
  const f = await example(t)
  const people = [f.agent, actor(), actor()]
  const to = ['verify', 'stage', 'install']
  for (const [i, key] of to.entries()) {
    f.create(key)
    f.claim(key, people[i])
  }
  const preparation = { runId: 'assemble' }
  f.store.waitTask(
    'build',
    { run: preparation, inspection: { ...preparation, state: 'running' }, nextAction: 'Prepare bundle' },
    f.fence('build'),
  )
  const prepared = f.store.resumeTask(
    'build',
    { inspection: { ...preparation, state: 'completed' } },
    f.fence('build'),
  )
  const transfer = f.input('build', { ...reportData, to, evidence: ['event:' + prepared.eventSeq] })
  const first = await f.call('handoff', 'publish', transfer)
  assert.equal(first.ok, true)
  const previous = first.seq
  for (const [i, key] of to.entries()) {
    const b = await f.cli(['brief', '--me'], people[i])
    assert.equal(b.items[0].id, key)
    assert.equal(b.items[0].addressed.seq, previous)
  }
  // Trusted inspection is simulated, just like the native Store acceptance tests.
  const run = { runId: 'probe' }
  const started = f.store.waitTask(
    'verify',
    { run, inspection: { ...run, state: 'running' }, nextAction: 'Check probe' },
    f.fence('verify', people[0]),
  )
  await f.mutate('link', 'verify', { previous, proof: started.eventSeq }, people[0])
  const initial = (await f.read('show', { seq: previous })).item.recipients
  assert.equal(initial[0].work.stage, 'started')
  // The second session goes offline after discovery and emits no work events.
  assert.equal(initial[1].work, undefined)
  const successor = actor()
  const move = f.fence('install', people[2])
  f.store.transferTask('install', { to: successor, reason: 'Session change' }, move)
  await f.mutate('read', 'install', { previous }, successor)
  const receipt = f.fence('verify', people[0])
  const done = f.store.resumeTask('verify', { inspection: { ...run, state: 'completed' } }, receipt)
  await f.mutate('link', 'verify', { previous, proof: done.eventSeq }, people[0])
  const edit = f.input('build', { ...reportData, previous, version: 'two', result: 'Rebuilt bundle' })
  const mod = pathToFileURL(resolve('src/cli.mjs')).href
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      'const {runCLI}=await import(process.argv[1]);const reply=await runCLI(JSON.parse(process.argv[2]));' +
        'process.exit(JSON.parse(reply.output).ok?73:74)',
      mod,
      JSON.stringify([
        'handoff',
        'replace',
        '--input',
        JSON.stringify(edit),
        '--project',
        f.root,
        '--agent-id',
        f.owner.sessionUuid,
        '--agent',
        f.owner.name,
      ]),
    ],
    { encoding: 'utf8' },
  )
  assert.equal(child.status, 73, child.stderr)
  const retry = await f.call('handoff', 'replace', edit)
  assert.equal(retry.replayed, true)
  const repeat = f.store.resumeTask('verify', { inspection: { ...run, state: 'completed' } }, receipt, {
    includeOutcome: true,
  })
  assert.equal(repeat.replayed, true)
  assert.equal(repeat.result.eventSeq, done.eventSeq)
  const old = (await f.read('show', { seq: previous })).item
  assert.equal(old.state, 'replaced')
  assert.equal(old.recipients[0].work.stage, 'completed')
  assert.equal(old.recipients[1].work, undefined)
  assert.equal(old.recipients[2].read.by, successor.sessionUuid)
  const fresh = (await f.cli(['brief', '--me'], successor)).items[0]
  assert.equal(fresh.addressed.seq, retry.seq)
  assert.equal(fresh.addressed.seen, false)
  const outgoing = await f.read('outbox', { task: 'build' })
  assert.equal(outgoing.total, 1)
  assert.equal(outgoing.items[0].recipients.length, 3)
  assert.equal(outgoing.items[0].recipients[2].holder, successor.sessionUuid)
  assert.ok(
    outgoing.items[0].recipients.every((r: { available: boolean; work?: object }) => r.available && !r.work),
  )
  assert.equal(
    f.store
      .events({})
      .items.filter((e: { taskId: string; action: string }) => e.taskId === 'verify' && e.action === 'resume')
      .length,
    1,
  )
  assert.equal(f.store.handoffs().length, 2)
  t.diagnostic(
    JSON.stringify({
      processExit: child.status,
      versions: [previous, retry.seq],
      earlier: ['completed', 'no observation', 'read by successor'],
      current: 'available to three, no linked work',
    }),
  )
})
test('Completion and owner acceptance require different evidence and reopen invalidates both', async (t) => {
  const f = await example(t)
  f.create('approval', {
    acceptance: { criterion: { type: 'manual', description: 'Review' }, requiresAuthorAcceptance: true },
  })
  f.claim('approval', f.agent)
  const previous = await f.mutate('publish', 'build', { ...reportData, to: ['approval'] })
  const finished = f.store.finishTask(
    'approval',
    { verification: { ref: 'proof' } },
    f.fence('approval', f.agent),
  )
  await f.mutate('link', 'approval', { previous, proof: finished.eventSeq }, f.agent)
  const state = async () => (await f.read('show', { seq: previous })).item.recipients[0].work
  assert.equal((await state()).stage, 'technical')
  assert.equal((await state()).acceptedByOwner, undefined)
  const accepted = f.store.recordAuthorAcceptance(
    'approval',
    { decision: 'accepted', evidence: 'approval' },
    f.fence('approval'),
  )
  assert.equal((await state()).acceptedByOwner, accepted.eventSeq)
  const reopen = f.store.reopenTask('approval', { reason: 'Recheck' }, f.fence('approval'))
  assert.equal((await state()).invalidated, reopen.eventSeq)
  assert.equal((await state()).acceptedByOwner, undefined)
})
