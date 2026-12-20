import type { TestContext } from 'node:test'
import { randomUUID } from 'node:crypto'
import { strict as assert } from 'node:assert'
import { openStore } from '../../src/store.mjs'
import { taskStoreOptions, loadProject } from '../../src/profile-composition.mjs'
import { actor, fixture } from './fixture.mts'

export const reportData = {
  result: 'Bundle CanaryQuartz ready',
  next: 'Inspect the exported bundle',
  evidence: ['report.log'],
  artifacts: ['bundle.zip'],
  version: 'one',
  sha256: 'a'.repeat(64),
  commit: 'bcdef01',
}

export async function example(t: TestContext, f = fixture(t)) {
  const x = await f
  const p = loadProject(x.root, { purpose: 'task', capability: 'task' })
  let time = Date.now()
  const handle = openStore({
    ...taskStoreOptions(p),
    initialize: false,
    authorize: () => true,
    now: () => time,
    verifyEvidence: () => true,
    verifyInspection: () => true,
  })
  assert.ok('claimTask' in handle)
  const store = handle
  x.beforeCleanup.add(() => store.close())
  const fence = (task: string, who = x.owner) => {
    const card = store.getTask(task)
    return {
      actor: who,
      requestId: randomUUID(),
      expectedRevision: card.revision,
      assignmentId: card.assignment?.id ?? null,
      assignmentGeneration: card.assignmentGeneration,
      expectedRenewalNumber: card.assignment?.renewalNumber,
    }
  }
  const input = (task: string, data: object) => {
    const a = fence(task)
    return {
      request: a.requestId,
      task,
      data,
      revision: a.expectedRevision,
      assignment: a.assignmentId,
      generation: a.assignmentGeneration,
    }
  }
  const mutate = async (op: string, task: string, data: object, who = x.owner) => {
    const response = await x.call('handoff', op, input(task, data), who)
    assert.equal(response.ok, true, JSON.stringify(response))
    return response.seq as number
  }
  async function read(op: string, args: object) {
    let item = await x.call('handoff', op, args)
    assert.equal(item.ok, true, JSON.stringify(item))
    if (!item.encoding) return item
    let body = item.text
    while (item.nextOffset !== null) {
      item = await x.cli([
        'handoff',
        op,
        '--input',
        JSON.stringify(args),
        '--offset',
        String(item.nextOffset),
        '--snapshot',
        item.snapshot,
      ])
      assert.equal(item.ok, true, JSON.stringify(item))
      body += item.text
    }
    return JSON.parse(body)
  }
  const claim = (task: string, who = x.owner) => store.claimTask(task, {}, fence(task, who))
  const create = (id: string, extra: object = {}) =>
    store.createTask(
      {
        id,
        title: 'Inspect ' + id,
        acceptance: 'Check result',
        nextAction: 'Wait for the build',
        ...extra,
      },
      { actor: x.owner, requestId: randomUUID() },
    )
  const agent = actor()
  create('build')
  claim('build')
  return {
    ...x,
    store,
    p,
    create,
    claim,
    agent,
    fence,
    read,
    mutate,
    input,
    advance: (ms: number) => (time += ms),
  }
}
