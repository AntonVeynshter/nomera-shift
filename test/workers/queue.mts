import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { fork } from 'node:child_process'
import { actor, fixture } from './fixture.mts'
import { example } from './address-fixture.mts'
import { TASK_OPERATION_REGISTRY } from '../../src/task-operations.mjs'

const native = TASK_OPERATION_REGISTRY.takeover.mcp.name.replace(/tasks_takeover$/, '')
const take = (resource = 'stand') => ({ resource, request: randomUUID(), reason: 'Build website' })
const release = (ticket: string, resource = 'stand') => ({ resource, request: randomUUID(), ticket })

for (const mode of ['CLI','MCP']) {
  test(mode + ' reservation, priority, receipt, no-show, wait and ordinary discovery', async t => {
    const f = await fixture(t)
    const a = f.owner, b = actor(), c = actor(), d = actor()
    f.config.resourceQueue = { names: ['stand', 'shared layout'], offerMs: 2000,
      priority: [{ session: c.sessionUuid, reason: 'Release window' }] }
    f.update()
    const peers = new Map(await Promise.all([a,b,c,d].map(async who => [who, await f.mcp(who)] as const)))
    const op = (who: typeof a, action: string, data: object) => mode === 'CLI'
      ? f.call('resource',action,data,who)
      : peers.get(who)!('shift_resource',{ action, input: JSON.stringify(data) })
    let now = Date.now()
    t.mock.method(Date, 'now', () => now)
    const query = take()
    const held = await op(a,'take',query)
    assert.equal(held.state,'owned',JSON.stringify(held))
    assert.deepEqual(await op(a,'take',query), { ...held, replayed: true })
    assert.equal((await op(a,'take',{...query,reason:'other'})).error.code,'REQUEST_CONFLICT')
    assert.equal((await op(b,'take',{...take(),priority:1})).error.code,'INVALID_INPUT')
    assert.equal((await op(b,'release',release(held.ticket))).error.code,'STALE_TICKET')
    const second = await op(b,'take',take())
    assert.equal(second.position,1)
    assert.equal(second.holder.sessionUuid,a.sessionUuid)
    assert.equal((await op(b,'take',take())).ticket,second.ticket)
    const urgent = await op(c,'take',take())
    assert.equal(urgent.position,1)
    assert.equal(urgent.nextPriority,'Release window')
    assert.equal((await op(d,'take',take())).position,3)
    const view = await op(b,'wait',{resource:'stand',waitMs:5})
    assert.equal(view.resources[0].position,2,JSON.stringify(view))
    const brief = mode === 'CLI' ? await f.cli(['brief','--me'],b) : await peers.get(b)!(native+'brief',{me:true})
    assert.equal(brief.queue.position,2)
    assert.equal((await f.cli(['task','next'],b)).selection.queue.position,2)
    const end = release(held.ticket)
    const offered = await op(a,'release',end)
    assert.equal(offered.nextHolder.sessionUuid,c.sessionUuid)
    assert.equal((await op(b,'take',take())).state,'queued')
    now += 2000
    assert.equal((await op(b,'wait',{resource:'stand',waitMs:5})).resources[0].state,'confirm')
    const win = await op(b,'take',take())
    assert.equal(win.state,'owned')
    assert.equal(win.ticket,second.ticket)
    assert.equal((await op(a,'release',end)).replayed,true)
    assert.equal((await op(a,'release',release(held.ticket))).error.code,'STALE_TICKET')
    assert.equal((await op(a,'take',query)).ticket,held.ticket)
    const listed = await op(a,'list',{})
    assert.equal(listed.resources.length,2)
    assert.equal(listed.resources[1].holder.sessionUuid,b.sessionUuid)
    assert.equal(listed.resources[1].waiting,1)
    assert.equal((await op(b,'release',release(win.ticket))).released,true)
    now += 86400000
    assert.equal((await op(b,'list',{resource:'stand'})).resources[0].state,'free')
    assert.equal((await op(a,'take',query)).state,'ALREADY_COMMITTED')
  })

  test(mode + ' expired work requires an exact observation, clock rollback cannot reassign', async t => {
    const f = await fixture(t)
    const a = f.owner, b = actor(), c = actor()
    f.config.resourceQueue = { leaseMs: 10000, offerMs: 1000 }
    f.update()
    const peers = new Map(await Promise.all([a,b,c].map(async who => [who, await f.mcp(who)] as const)))
    const op = (who: typeof a, action: string, data: object) => mode === 'CLI'
      ? f.call('resource',action,data,who)
      : peers.get(who)!('shift_resource',{ action, input: JSON.stringify(data) })
    let now = Date.now()
    t.mock.method(Date,'now',()=>now)
    const owner = await op(a,'take',take())
    await op(b,'take',take())
    await op(c,'take',take())
    now += 10000
    const inspect = await op(b,'take',take())
    assert.equal(inspect.status,'expired_unverified')
    assert.equal(inspect.check,owner.ticket)
    assert.equal((await op(c,'take',{...take(),checked:owner.ticket})).error.code,'NOT_YOUR_TURN')
    assert.equal((await op(b,'take',{...take(),checked:randomUUID()})).error.code,'STALE_CHECK')
    now -= 1000
    assert.equal((await op(b,'take',{...take(),checked:owner.ticket})).error.code,'CLOCK_BEHIND')
    now += 1000
    assert.equal((await op(b,'take',{...take(),checked:owner.ticket})).state,'owned')
    assert.equal((await op(c,'take',{...take(),checked:owner.ticket})).error.code,'STALE_CHECK')
    const long = await op(a,'take',{...take('layout'), reason: '🔔'.repeat(100)})
    assert.equal(long.state,'owned')
    const repeat = await op(a,'take',take('layout'))
    assert.equal(repeat.ticket,long.ticket)
    const pending = await op(c,'take',take('layout'))
    assert.equal((await op(c,'release',release(pending.ticket,'layout'))).waiting,0)
  })
}

test('Native claims and queue grants share the writer, running and unknown observations survive release', async t => {
  const f = await example(t)
  t.mock.method(Date,'now',()=>f.advance(0))
  const held = await f.call('resource','take',take())
  f.create('preview',{ resource:'stand' })
  assert.throws(()=>f.claim('preview',f.agent),{code:'RESOURCE_BUSY'})
  assert.equal(f.store.getTask('preview').assignment,null)
  f.advance(5000)
  f.claim('preview')
  assert.equal((await f.call('resource','release',release(held.ticket))).error.code,'STALE_TICKET')
  const waiting = await f.call('resource','take',take(),f.agent)
  assert.equal(waiting.task,'preview')
  assert.equal(waiting.position,1)
  const run = { runId:'check-layout',resourceId:'stand',attemptId:'one',receiptRef:'fixture:one' }
  const inspection = { runId:run.runId,resourceId:'stand',state:'unknown',receiptRef:run.receiptRef,
    observedAt:new Date(f.advance(1)).toISOString() }
  f.store.waitTask('preview',{ run,inspection,nextAction:'Inspect',release:false }, f.fence('preview'))
  f.store.releaseTask('preview',{reason:'Handoff',nextAction:'Verify operation'},f.fence('preview'))
  const status = (await f.call('resource','list',{resource:'stand'},f.agent)).resources[0]
  assert.equal(status.status,'operation')
  assert.equal(status.run.runId,run.runId)
  assert.equal((await f.call('resource','take',{...take(),checked:held.ticket},f.agent)).error.code,'OPERATION_PENDING')
})

test('Existing task release offers the resource and stops a bypass, including from the old holder',async t=>{
  const f = await example(t)
  t.mock.method(Date,'now',()=>f.advance(0))
  f.create('site',{resource:'stand'})
  f.claim('site')
  const waiter = await f.call('resource','take',take(),f.agent)
  assert.equal(waiter.task,'site')
  f.advance(3000)
  f.store.releaseTask('site',{reason:'Done',nextAction:'Inspect'},f.fence('site'))
  assert.throws(()=>f.claim('site'),{code:'RESOURCE_BUSY'})
  assert.equal((await f.call('resource','take',take(),f.agent)).state,'owned')
  assert.equal((await f.cli(['task','next'])).task?.id !== 'site',true)
})

test('A stopped resource refuses a fresh grant without disabling release', async t => {
  const f = await fixture(t)
  const first = await f.call('resource','take',take())
  const stop = await f.call('directive','publish',{id:'hold',request:randomUUID(),
    scope:{kind:'resource',id:'stand'},effect:'stop',text:'Maintenance'})
  assert.equal(stop.ok,true,JSON.stringify(stop))
  assert.equal((await f.call('resource','take',take(),actor())).error.code,'DIRECTIVE_STOP')
  assert.equal((await f.call('resource','release',release(first.ticket))).released,true)
})

type Response = { state: string; ok: boolean; ticket: string; position?: number }
async function simultaneous(root: string, count: number, lose = false) {
  const jobs = Array.from({length:count},()=>{
    const user = actor(), data = take(lose?'offline':'stand')
    const child = fork(new URL('./queue-peer.mts',import.meta.url),[],{ silent:true,timeout:60000 })
    const log: Buffer[] = [], errors: Buffer[] = []
    child.stdout!.on('data',b=>log.push(b))
    child.stderr!.on('data',b=>errors.push(b))
    const ready = new Promise<void>((yes,no)=>{
      child.once('message',()=>yes())
      child.once('error',no)
      child.once('close',code=>no(Error('Before start '+code+' '+Buffer.concat(errors))))
    })
    const done = new Promise<number|null>(yes=>child.once('close',yes))
    return {user,data,child,ready,done,log,errors}
  })
  try {
    await Promise.all(jobs.map(j=>j.ready))
    const at = Date.now()
    for (const j of jobs) j.child.send({at,lose,args:['resource','take','--input',JSON.stringify(j.data),
      '--project',root,'--agent-id',j.user.sessionUuid,'--agent',j.user.name]})
    return await Promise.all(jobs.map(async j=>{
      assert.equal(await j.done,lose?79:0,Buffer.concat(j.errors).toString())
      const text = Buffer.concat(j.log).toString()
      assert.ok(Buffer.byteLength(text) <= 2048)
      if (lose) assert.equal(text,'')
      return {actor:j.user,input:j.data,value:lose?null:JSON.parse(text) as Response}
    }))
  } finally {
    for (const {child} of jobs) if (child.exitCode===null && child.signalCode===null) child.kill()
  }
}
test('Twelve independent callers at the same millisecond have one owner and eleven unique places',async t=>{
  const f = await fixture(t)
  const results = await simultaneous(f.root,12)
  assert.equal(results.filter(r=>r.value?.state==='owned').length,1)
  assert.deepEqual(results.flatMap(r=>r.value?.position?[r.value.position]:[]).sort((a,b)=>a-b),
    Array.from({length:11},(_,i)=>i+1))
  assert.equal(new Set(results.map(r=>r.value?.ticket)).size,12)
  const last = results.find(item=>item.value?.position===11)!
  const view = await f.call('resource','wait',{resource:'stand',waitMs:5},last.actor)
  assert.equal(view.resources[0].position,11)
  const recovered = (await simultaneous(f.root,1,true))[0]!
  const rpc = await f.mcp(recovered.actor)
  const reply = await rpc('shift_resource',{action:'take',input:JSON.stringify(recovered.input)})
  assert.equal(reply.replayed,true)
  assert.equal(reply.state,'owned')
  assert.equal((await f.call('resource','take',take('offline'),recovered.actor)).ticket,reply.ticket)
})

for (const mode of ['CLI','MCP']) {
  test(mode + ' renewal carries the current offer and never renews queue custody', async t=>{
    const f = await example(t)
    const rpc = await f.mcp()
    const first = await f.call('resource','take',take(),f.agent)
    await f.call('resource','take',take())
    await f.call('resource','release',release(first.ticket),f.agent)
    const { expectedRevision, assignmentId, assignmentGeneration, requestId } = f.fence('build')
    const reply = mode === 'CLI'
      ? await f.cli(['task','renew','build','--renewal-number','0','--progress','Checked','--evidence','log'])
      : await rpc(TASK_OPERATION_REGISTRY.renew.mcp.name,{ taskId:'build',expectedRevision,assignmentId,
        assignmentGeneration,requestId,renewalNumber:0,progress:'Checked',evidence:'log' })
    assert.equal(reply.queue?.state,'confirm',JSON.stringify(reply))
    assert.equal((await f.cli(['brief','--task','build'])).queue.state,'confirm')
  })
}

test('A legacy task expiring after enrollment requires inspection, neutral notes do not free it',async t=>{
  const f = await example(t)
  t.mock.method(Date,'now',()=>f.advance(0))
  f.create('site',{resource:'stand'})
  f.claim('site')
  await f.call('resource','take',take(),f.agent)
  f.advance(3600000)
  f.store.commentTask('site',{text:'Still checking'},f.fence('site',f.agent))
  const status = (await f.call('resource','list',{resource:'stand'},f.agent)).resources[0]
  assert.equal(status.status,'expired_unverified')
  assert.equal(status.check,f.store.getTask('site').assignment?.id)
  const next = await f.call('resource','take',{...take(),checked:status.check},f.agent)
  assert.equal(next.state,'owned')
})

test('Oversized queue pages are reconstructible on both interfaces',async t=>{
  const f = await fixture(t)
  const rpc = await f.mcp()
  for(let i=0;i<14;i++) await f.call('resource','take',take('layout-'+i),actor())
  const results:unknown[]=[]
  for(const cli of [true,false]){
    let offset=0, snapshot='', combined=''
    do {
      const page = cli
        ? await f.cli(['resource','list',...(offset?['--offset',String(offset),'--snapshot',snapshot]:[])])
        : await rpc('shift_resource',{action:'list',...(offset?{offset,snapshot}:{})})
      assert.equal(page.encoding,'json-fragment',JSON.stringify(page))
      combined+=page.text
      offset=page.nextOffset
      snapshot=page.snapshot
    } while (offset)
    const value=JSON.parse(combined) as {resources:unknown[]}
    assert.equal(value.resources.length,14)
    results.push(value)
  }
  assert.deepEqual(results[0],results[1])
})

for (const mode of ['CLI','MCP']) {
  for (const move of ['transfer','reassign'] as const) {
    test(mode+' Q1 '+move+' removes the recipient from the queue and preserves other tickets',async t=>{
      const f=await example(t)
      f.config.policy={...f.config.policy,coordinatorSessionUuids:[f.owner.sessionUuid]}
      f.update()
      t.mock.method(Date,'now',()=>f.advance(0))
      f.create('site',{resource:'stand'})
      f.claim('site')
      const next=actor()
      const peers=new Map(await Promise.all([f.owner,f.agent,next].map(async who=>[who,await f.mcp(who)] as const)))
      const op=(who:typeof next,action:string,input:object)=>mode==='CLI'
        ? f.call('resource',action,input,who)
        : peers.get(who)!('shift_resource',{action,input:JSON.stringify(input)})
      const first=move==='transfer'?f.agent:next
      const one=await op(first,'take',take())
      const two=await op(first===next?f.agent:next,'take',take())
      assert.equal(one.position,1)
      assert.equal(two.position,2)
      const {expectedRevision,assignmentId,assignmentGeneration,requestId}=f.fence('site')
      const reply=mode==='CLI'
        ? await f.cli(['task',move,'site','--to-agent-id',f.agent.sessionUuid,'--to-agent',f.agent.name,
          '--reason','Continue work','--assignment',String(assignmentId),'--generation',String(assignmentGeneration),
          '--revision',String(expectedRevision),'--request-id',requestId])
        : await peers.get(f.owner)!(TASK_OPERATION_REGISTRY[move].mcp.name,{taskId:'site',expectedRevision,
          assignmentId,assignmentGeneration,requestId,to:f.agent,reason:'Continue work'})
      assert.ok(reply.ok,JSON.stringify(reply))
      const view=(await op(f.agent,'list',{resource:'stand'})).resources[0]
      assert.equal(view.holder.sessionUuid,f.agent.sessionUuid)
      assert.equal(view.waiting,1,JSON.stringify(view))
      assert.equal(view.position,undefined)
      assert.equal(view.nextHolder.sessionUuid,next.sessionUuid)
      const brief=mode==='CLI'?await f.cli(['brief','--me'],f.agent):await peers.get(f.agent)!(native+'brief',{me:true})
      assert.equal(brief.queue.state,'task')
      assert.equal(brief.queue.position,undefined)
      assert.equal((await op(f.agent,'release',release(first===next?two.ticket:one.ticket))).error.code,'STALE_TICKET')
      f.store.releaseTask('site',{reason:'Done',nextAction:'Check'},f.fence('site',f.agent))
      const win=await op(next,'take',take())
      assert.equal(win.state,'owned')
      assert.equal(win.ticket,first===next?one.ticket:two.ticket)
    })
  }
  for(const missed of [0,1,2]) {
    test(mode+' Q2 cancelling an offer after '+missed+' no-shows starts a full window for its successor',async t=>{
      const f=await fixture(t)
      f.config.resourceQueue={leaseMs:10000,offerMs:1000}
      f.update()
      const next=actor(),cancel=actor(),last=actor()
      const peers=new Map(await Promise.all([f.owner,cancel,next,last].map(async who=>[who,await f.mcp(who)] as const)))
      const op=(who:typeof next,action:string,input:object)=>mode==='CLI'
        ? f.call('resource',action,input,who)
        : peers.get(who)!('shift_resource',{action,input:JSON.stringify(input)})
      let now=Date.now()
      t.mock.method(Date,'now',()=>now)
      const owner=await op(f.owner,'take',take())
      for(let i=0;i<missed;i++) assert.equal((await f.call('resource','take',take(),actor())).position,i+1)
      const waiter=await op(cancel,'take',take())
      const successor=await op(next,'take',take())
      const tail=await op(last,'take',take())
      now+=10250+1000*missed
      assert.equal((await op(cancel,'list',{resource:'stand'})).resources[0].state,'check')
      const input=release(waiter.ticket)
      const passed=await op(cancel,'release',input)
      assert.equal(passed.waiting,2,JSON.stringify(passed))
      assert.equal(passed.nextHolder.sessionUuid,next.sessionUuid)
      assert.equal(passed.confirmBy,new Date(now+1000).toISOString())
      assert.equal(passed.check,owner.ticket)
      now+=999
      assert.deepEqual(await op(cancel,'release',input),{...passed,replayed:true})
      assert.equal((await op(last,'release',release(tail.ticket))).confirmBy,passed.confirmBy)
      const win=await op(next,'take',{...take(),checked:owner.ticket})
      assert.equal(win.state,'owned')
      assert.equal(win.ticket,successor.ticket)
      assert.equal(win.waiting,0)
    })
  }
}

for (const mode of ['CLI', 'MCP']) {
  test(mode + ' an observed task expiry fences renew and arrive while the next ticket is inspected', async t => {
    const f = await example(t)
    f.config.resourceQueue = { offerMs: 1500 }
    f.update()
    t.mock.method(Date, 'now', () => f.advance(0))
    f.create('site', { resource: 'stand' })
    f.claim('site')
    const last = actor()
    const peers = new Map(await Promise.all([f.owner, f.agent, last].map(async who => [who, await f.mcp(who)] as const)))
    const op = (who: typeof last, group: string, action: string, input: object) => mode === 'CLI'
      ? f.call(group, action, input, who)
      : peers.get(who)!('shift_' + group, { action, input: JSON.stringify(input) })
    const arrive = () => op(f.owner, 'session', 'arrive', { task: 'site', request: randomUUID() })
    const visit = await arrive()
    const one = await op(f.agent, 'resource', 'take', take())
    const two = await op(last, 'resource', 'take', take())
    const expiry = f.advance(3600000)
    const observed = await op(f.agent, 'resource', 'take', take())
    assert.equal(observed.check, visit.fence.assignment)
    assert.equal(Date.parse(observed.confirmBy), expiry + 1500)
    f.advance(-1)
    const prior = f.store.getTask('site')
    const leave = await op(f.owner, 'session', 'leave', { task: 'site', mode: 'renew', fence: visit.fence,
      request: randomUUID(), evidence: 'log', result: 'Saved', next: 'Inspect' })
    assert.equal(leave.error?.code, 'CLOCK_BEHIND')
    assert.equal((await arrive()).error?.code, 'CLOCK_BEHIND')
    assert.throws(() => f.store.renewTask('site', { progress: 'Saved', evidence: 'log' }, f.fence('site')),
      { code: 'CLOCK_BEHIND' })
    assert.deepEqual(f.store.getTask('site'), prior)
    f.store.commentTask('site', { text: 'Neutral' }, f.fence('site'))
    const view = async (who: typeof last) => (await op(who, 'resource', 'list', { resource: 'stand' })).resources[0]
    for (const delta of [0, 1500]) {
      f.advance(delta)
      const row = await view(f.agent)
      assert.deepEqual([row.status, row.state, row.ticket, row.check, row.confirmBy, row.waiting],
        ['expired_unverified', 'check', one.ticket, observed.check, observed.confirmBy, 2])
    }
    f.advance(1)
    const next = await view(last)
    assert.deepEqual([next.state, next.ticket, next.check, Date.parse(next.confirmBy)],
      ['check', two.ticket, observed.check, expiry + 3000])
    const confirm = { ...take(), checked: observed.check }
    assert.equal((await op(f.agent, 'resource', 'take', confirm)).error?.code, 'NOT_YOUR_TURN')
    const won = await op(last, 'resource', 'take', { ...take(), checked: observed.check })
    assert.deepEqual([won.state, won.ticket], ['owned', two.ticket])
    f.advance(-1501)
    assert.equal((await arrive()).error?.code, 'CLOCK_BEHIND')
    assert.equal((await view(last)).state, 'owned')
  })
}
