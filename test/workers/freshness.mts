import test from 'node:test'
import assert from 'node:assert/strict'
import { TASK_OPERATION_REGISTRY } from '../../src/task-operations.mjs'
import { example } from './address-fixture.mts'
import { inactive } from '../../src/workers/freshness.mjs'
import { rankRoleCandidates } from '../../src/roles.mjs'

const prefix=TASK_OPERATION_REGISTRY.claim.mcp.name.replace(/tasks_claim$/,'')
const week=7*86400000
test('Use the observation clock, preserve a pending run and distinguish expiry from card creation',()=>{
  const now=Date.now(), stamp=(ms:number)=>new Date(ms).toISOString()
  const old={createdAt:stamp(now-2*week),updatedAt:stamp(now-week)}
  assert.equal(inactive(old,now-1),false)
  assert.equal(inactive(old,now),true)
  assert.equal(inactive({...old,assignment:{expiresAt:stamp(now+1000)}},now),false)
  assert.equal(inactive({...old,assignment:{expiresAt:'invalid'}},now),false)
  assert.equal(inactive({...old,run:{state:'running'}},now),false)
  assert.equal(inactive({...old,run:{state:'completed'}},now),true)
  assert.equal(inactive({...old,updatedAt:stamp(now)},now),false)
  const role=(id:string)=>({id,title:id,instructions:'Read the task',capacity:1,criticality:'normal',scope:'project'})
  const values=['a','b'].map((roleId,i)=>({roleId,task:{...old,id:roleId,role:roleId,
    priority:i,updatedAt:i?stamp(now):old.updatedAt}}))
  assert.equal(rankRoleCandidates(values,[role('a'),role('b')],{now})[0]?.task.id,'b')
})

for(const mode of ['CLI','MCP']){
  test(mode+' current work precedes old open and expired tasks without closing them',async t=>{
    const f=await example(t),cli=mode==='CLI',rpc=await f.mcp(f.agent)
    t.mock.method(Date,'now',()=>f.advance(0))
    f.create('ancient',{priority:1})
    f.advance(9*86400000)
    f.create('today',{priority:4})
    const before=f.store.getTask('ancient')
    const next=cli?await f.cli(['task','next'],f.agent):await rpc(prefix+'tasks_next',{})
    const brief=cli?await f.cli(['brief'],f.agent):await rpc(prefix+'brief',{})
    assert.equal(next.task.id,'today',JSON.stringify(next))
    assert.equal(brief.items[0].id,'today',JSON.stringify(brief))
    assert.equal(brief.total,3)
    assert.deepEqual(f.store.getTask('ancient'),before)
    assert.equal(f.store.getTask('build').state,'in_progress')
    f.advance(week)
    const none=cli?await f.cli(['task','next'],f.agent):await rpc(prefix+'tasks_next',{})
    assert.equal(none.task,null,JSON.stringify(none))
    assert.equal(none.selection.skipped.inactive,3)
    const show=cli?await f.cli(['brief','--task','ancient'],f.agent):await rpc(prefix+'brief',{task:'ancient'})
    assert.equal(show.id,'ancient')
    f.claim('ancient',f.agent)
    const own=cli?await f.cli(['task','next'],f.agent):await rpc(prefix+'tasks_next',{})
    assert.equal(own.task.id,'ancient')
    assert.equal(own.selection.action,'continue')
  })
}
