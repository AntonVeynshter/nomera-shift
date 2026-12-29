// Run separately with node --test test/workers/measure-freshness.mts.
import test from 'node:test'
import assert from 'node:assert/strict'
import { TASK_OPERATION_REGISTRY } from '../../src/task-operations.mjs'
import { example } from './address-fixture.mts'

const prefix = TASK_OPERATION_REGISTRY.claim.mcp.name.replace(/tasks_claim$/, '')

test('Large mixed board preserves all cards and offers the current task through both interfaces', async t => {
  const f = await example(t)
  t.mock.method(Date, 'now', () => f.advance(0))
  const ids = ['build']
  const add = (name:string, extra:object = {}) => {
    f.create(name, extra)
    ids.push(name)
  }
  for (let i=1; i<210; i++) {
    const name = 'lease-' + i
    add(name)
    f.claim(name)
  }
  f.create('retired')
  f.store.cancelTask('retired', { reason:'No longer needed' }, f.fence('retired'))
  for (let i=0; i<760; i++) {
    const name = 'waiting-' + i
    add(name, { dependencies:['retired'] })
    f.store.editTask(name, { blocker:'Owner decision required' }, f.fence(name))
  }
  while (ids.length < 1399) add('older-' + ids.length, { priority:0 })
  f.advance(9 * 86400000)
  add('today', { priority:4 })
  const inventory = () => ids.map(id => {
    const card = f.store.getTask(id)
    return [card.id,card.revision,card.state,card.assignment?.id,card.assignmentGeneration]
  })
  const original = inventory()
  assert.equal(original.filter(row => row[2] === 'blocked').length, 760)
  assert.equal(original.filter(row => row[3]).length, 210)
  const rpc = await f.mcp(f.agent)
  for (const mode of ['CLI','MCP']) {
    const brief = mode === 'CLI' ? await f.cli(['brief'],f.agent) : await rpc(prefix+'brief',{})
    const next = mode === 'CLI' ? await f.cli(['task','next'],f.agent) : await rpc(prefix+'tasks_next',{})
    assert.equal(brief.total,ids.length,JSON.stringify(brief))
    assert.equal(brief.items[0].id,'today',JSON.stringify(brief))
    assert.equal(next.task.id,'today',JSON.stringify(next))
    assert.equal(next.selection.skipped.inactive,1399)
    t.diagnostic(JSON.stringify({mode,count:brief.total,first:brief.items[0].id,
      next:next.task.id,skipped:next.selection.skipped.inactive}))
  }
  assert.deepEqual(inventory(),original)
})
