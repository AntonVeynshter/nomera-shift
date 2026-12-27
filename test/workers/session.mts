import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFileSync, fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { actor } from './fixture.mts'
import { example } from './address-fixture.mts'
import { TASK_OPERATION_REGISTRY } from '../../src/task-operations.mjs'
import { openStore } from '../../src/store.mjs'
import { taskStoreOptions } from '../../src/profile-composition.mjs'

type Lab=Awaited<ReturnType<typeof example>>
type User=ReturnType<typeof actor>
const HOUR=3600000
const arrive=(task='build')=>({task,request:randomUUID()})
const depart=(task:string,fence:object,mode='renew')=>({...arrive(task),mode,fence,
  result:'Built site',next:'Inspect page',evidence:'note.md'})
const body=(action:string,data:object)=>({action,input:JSON.stringify(data)})
const stamp=(at:number)=>new Date(at).toISOString()
const path='web/layout.css'
function declaration(f:Lab,task:string){
  const a=f.fence(task)
  return {...arrive(task),branch:'work/'+task,paths:[path],revision:a.expectedRevision,
    assignment:a.assignmentId,generation:a.assignmentGeneration}
}
async function project(t:TestContext,cli:boolean) {
  const f=await example(t)
  t.mock.method(Date,'now',()=>f.advance(0))
  const callers=new Map<string,Awaited<ReturnType<typeof f.mcp>>>()
  const tool=async(user:User,method:string,args:Record<string,unknown>)=>{
    if(!callers.has(user.sessionUuid))callers.set(user.sessionUuid,await f.mcp(user))
    const result=await callers.get(user.sessionUuid)!(method,args)
    assert.ok(Buffer.byteLength(JSON.stringify(result))<=2048)
    return result
  }
  const action=(a:string,input:object,as=f.owner)=>cli?f.call('session',a,input,as):
    tool(as,'shift_session',body(a,input))
  const native=(id:string,user:User)=>{
    const {actor:_,expectedRenewalNumber:__,...fence}=f.fence(id,user)
    return {taskId:id,...fence}
  }
  const review=(id:string,as=f.agent,decision='accepted')=>{
    const params={...native(id,as),decision,artifact:'note.md',reason:'Checked layout'}
    return cli?f.cli(['task','review',id,'--decision',decision,'--reason',params.reason,
      '--artifact','note.md','--request-id',params.requestId],as):tool(as,TASK_OPERATION_REGISTRY.review.mcp.name,params)
  }
  const finish=(id:string,ref:string)=>cli?
    f.cli(['task','finish',id,'--evidence',ref,'--request-id',randomUUID()]):
    tool(f.owner,TASK_OPERATION_REGISTRY.finish.mcp.name,{...native(id,f.owner),verification:{ref}})
  const claim=(id:string,user=f.owner)=>cli?f.cli(['task','claim',id],user):
    tool(user,TASK_OPERATION_REGISTRY.claim.mcp.name,native(id,user))
  f.config.acceptance.retainReviewerDecision=true
  f.config.acceptance.manualReviewerRoleIds=['reviewer']
  f.config.roles.find((v:{id:string})=>v.id==='reviewer').leaseMs=900000
  f.config.roles.find((v:{id:string})=>v.id==='developer').leaseMs=8*HOUR
  f.update()
  writeFileSync(join(f.root,'note.md'),'Inspected')
  return {...f,action,claimVia:claim,review,finish,tool}
}

for(const mode of ['CLI','MCP']){
  test(mode+' one arrival carries current conflicts and queue, one departure conditionally renews or releases',async t=>{
    const f=await project(t,mode==='CLI')
    f.create('copy')
    f.claim('copy',f.agent)
    for(const [task,user] of [['build',f.owner],['copy',f.agent]] as const){
      assert.ok((await f.call('files','claim',declaration(f,task),user)).ok)
    }
    const take=()=>({resource:'stand',reason:'Preview',request:randomUUID()})
    await f.call('resource','take',take(),f.agent)
    await f.call('resource','take',take())
    const before=f.store.getTask('build')
    const request={...arrive(),nextVisit:stamp(f.advance(0)+HOUR+1)}
    const current=await f.action('arrive',request)
    assert.equal(current.state,'continued',JSON.stringify(current))
    assert.equal(current.queue.position,1)
    assert.equal(current.files.count,1)
    assert.equal(current.files.first.task,'copy')
    assert.equal(current.next,before.nextAction)
    assert.equal(current.warning,'RETURN_AFTER_EXPIRY')
    assert.equal(current.expiresAt,stamp(f.advance(0)+HOUR))
    assert.deepEqual(f.store.getTask('build'),before)
    assert.deepEqual(await f.action('arrive',request),{...current,replayed:true})
    assert.equal((await f.action('arrive',{...request,task:'copy'})).error.code,'REQUEST_CONFLICT')
    assert.equal((await f.action('arrive',arrive('copy'))).error.code,'NOT_HOLDER')
    f.advance(3000)
    const renew={...depart('build',current.fence),nextVisit:stamp(f.advance(0)+HOUR)}
    const saved=await f.action('leave',renew)
    assert.equal(saved.state,'renewed',JSON.stringify(saved))
    assert.equal(saved.warning,undefined)
    assert.equal(saved.fence.renewal,1)
    assert.equal(saved.next,renew.next)
    assert.equal(f.store.getTask('build').assignment?.progress,'Built site')
    assert.equal((await f.action('leave',renew)).replayed,true)
    assert.equal((await f.action('leave',depart('build',current.fence,'release'))).error.code,'RENEWAL_CONFLICT')
    const close=depart('build',saved.fence,'release')
    const done=await f.action('leave',close)
    assert.equal(done.state,'released',JSON.stringify(done))
    assert.equal(f.store.getTask('build').assignment,null)
    assert.equal((await f.action('arrive',arrive())).error.code,'UNASSIGNED')
    assert.equal((await f.call('files','list',{task:'build'})).claims.length,0)
    f.claim('build',f.agent)
    assert.equal((await f.action('leave',close)).replayed,true)
    assert.equal((await f.action('arrive',arrive())).error.code,'NOT_HOLDER')
    assert.equal(f.store.getTask('build').assignment?.holder.sessionUuid,f.agent.sessionUuid)
  })

  test(mode+' expired returns keep the native policy, role lease, stale files, time floor and ownership fence',async t=>{
    const f=await project(t,mode==='CLI')
    f.create('site',{role:'developer'})
    assert.ok((await f.claimVia('site')).ok)
    assert.equal(f.store.getTask('site').assignment?.expiresAt,stamp(f.advance(0)+8*HOUR))
    await f.call('files','claim',declaration(f,'site'))
    f.advance(11*HOUR)
    f.config.policy={...f.config.policy,allowExpiredAssignmentTakeover:false}
    f.update()
    assert.equal((await f.action('arrive',arrive('site'))).error.code,'NOT_AUTHORIZED')
    f.config.policy.allowExpiredAssignmentTakeover=true
    f.update()
    assert.equal((await f.action('arrive',arrive('site'),f.agent)).error.code,'NOT_HOLDER')
    f.create('copy')
    f.claim('copy',f.agent)
    await f.call('files','claim',declaration(f,'copy'),f.agent)
    const request=arrive('site')
    const result=await f.action('arrive',request)
    assert.equal(result.state,'recovered',JSON.stringify(result))
    assert.equal(result.files.reclaim,true)
    assert.equal(result.files.first.task,'copy')
    assert.equal(result.fence.generation,2)
    assert.equal(result.expiresAt,stamp(f.advance(0)+8*HOUR))
    assert.equal((await f.action('arrive',request)).replayed,true)
    f.advance(-1000)
    assert.equal((await f.action('arrive',arrive('site'))).error.code,'CLOCK_BEHIND')
    f.advance(1100)
    const change={...depart('site',result.fence),nextVisit:stamp(f.advance(0)+9*HOUR)}
    const reply=await f.action('leave',change)
    assert.equal(reply.warning,'RETURN_AFTER_EXPIRY')
    assert.equal(reply.expiresAt,stamp(f.advance(0)+8*HOUR))
    assert.equal((await f.action('leave',{...change,mode:'release'})).error.code,'REQUEST_CONFLICT')
    f.advance(8*HOUR)
    assert.equal((await f.action('leave',depart('site',reply.fence,'release'))).error.code,'ASSIGNMENT_EXPIRED')
    assert.equal((await f.action('arrive',arrive('site'),f.agent)).error.code,'NOT_HOLDER')
  })

  for(const loss of ['expired','released','transferred']){
    test(mode+' decision survives a reviewer seat that is '+loss+' while current authorization still matters',async t=>{
      const f=await project(t,mode==='CLI')
      f.create('review-seat',{role:'reviewer'})
      f.create('site',{role:'developer'})
      assert.ok((await f.claimVia('site')).ok)
      assert.equal((await f.review('site')).error.code,'NOT_AUTHORIZED')
      assert.equal((await f.review('site',f.owner)).error.code,'NOT_AUTHORIZED')
      assert.ok((await f.claimVia('review-seat',f.agent)).ok)
      assert.equal(f.store.getTask('review-seat').assignment?.expiresAt,stamp(f.advance(0)+900000))
      const review=await f.review('site')
      assert.ok(review.ok,JSON.stringify(review))
      const ref=review.result.reviewRef
      if(loss==='expired') f.advance(4*HOUR)
      if(loss==='released') {
        f.store.releaseTask('review-seat',{reason:'Checked',nextAction:'Review next'},f.fence('review-seat',f.agent))
        f.claim('review-seat',actor())
      }
      if(loss==='transferred')f.store.transferTask('review-seat',{reason:'Next shift',to:actor()},f.fence('review-seat',f.agent))
      assert.equal((await f.review('site')).error.code,'NOT_AUTHORIZED')
      f.config.acceptance.revokedReviewerSessionIds=[f.agent.sessionUuid.toUpperCase()]
      f.update()
      assert.equal((await f.finish('site',ref)).error.code,'NOT_AUTHORIZED')
      delete f.config.acceptance.revokedReviewerSessionIds
      f.config.acceptance.manualReviewerRoleIds=[]
      f.update()
      assert.equal((await f.finish('site',ref)).error.code,'NOT_AUTHORIZED')
      f.config.acceptance.manualReviewerRoleIds=['reviewer']
      f.update()
      const brief=await f.cli(['brief','--task','site'])
      assert.match(brief.verification,/finish --evidence/,JSON.stringify(brief))
      writeFileSync(join(f.root,'note.md'),'Edited after review')
      assert.equal((await f.finish('site',ref)).error.code,'ARTIFACT_HASH_MISMATCH')
      writeFileSync(join(f.root,'note.md'),'Inspected')
      const accepted=await f.finish('site',ref)
      assert.ok(accepted.ok,JSON.stringify(accepted))
      assert.equal(f.store.getTask('site').state,'completed')
    })
  }
}

for(const mode of ['CLI','MCP']){
  test(mode+' rejects changed operation, subject, criterion, submission, rejection and excluded authors',async t=>{
    const f=await project(t,mode==='CLI')
    f.create('seat',{role:'reviewer'})
    assert.ok((await f.claimVia('seat',f.agent)).ok)
    const accept=async(task='build')=>{
      const r=await f.review(task)
      assert.ok(r.ok,JSON.stringify(r))
      return r.result.reviewRef as string
    }
    const before=await accept()
    const run={runId:'preview'}
    f.store.waitTask('build',{run,inspection:{...run,state:'completed'},nextAction:'Check'},f.fence('build'))
    assert.equal((await f.finish('build',before)).error.code,'VERIFICATION_STALE')
    const after=await accept()
    f.store.editTask('build',{criterion:'Revised layout'},f.fence('build'))
    assert.equal((await f.finish('build',after)).error.code,'VERIFICATION_STALE')
    const superseded=await accept()
    const rejected=await f.review('build',f.agent,'rejected')
    assert.ok(rejected.ok)
    assert.equal((await f.finish('build',superseded)).error.code,'VERIFICATION_STALE')
    assert.equal((await f.finish('build',rejected.result.reviewRef)).error.code,'EVIDENCE_UNVERIFIED')
    const oldSet=await accept()
    const active=await f.call('files','claim',declaration(f,'build'))
    const submitted=await f.call('files','submit',{...arrive(),claim:active.claim,version:'changed',
      revision:f.store.getTask('build').revision,assignment:f.fence('build').assignmentId,
      generation:f.fence('build').assignmentGeneration})
    assert.ok(submitted.ok,JSON.stringify(submitted))
    assert.equal((await f.finish('build',oldSet)).error.code,'NOT_AUTHORIZED')
    assert.ok((await f.finish('build',await accept())).ok)

    writeFileSync(join(f.root,'subject.txt'),'Layout')
    const subject={ref:'subject.txt',revision:'v1',sha256:createHash('sha256').update('Layout').digest('hex')}
    for(const id of ['authors','subject']){
      f.create(id,{acceptance:{criterion:{type:'manual',description:'Check',independentReview:{
        authors:[id==='authors'?f.agent.sessionUuid:f.owner.sessionUuid],subject}}}})
      f.claim(id)
    }
    assert.equal((await f.review('authors')).error.code,'REVIEW_AUTHOR_CONFLICT')
    const pinned=await accept('subject')
    writeFileSync(join(f.root,'subject.txt'),'Replaced')
    assert.equal((await f.finish('subject',pinned)).error.code,'ARTIFACT_HASH_MISMATCH')
  })

  test(mode+' session grants deny self, require proof and honor immediate policy changes',async t=>{
    const f=await project(t,mode==='CLI')
    delete f.config.acceptance.manualReviewerRoleIds
    f.config.acceptance.manualReviewerSessionIds=[f.agent.sessionUuid,f.owner.sessionUuid]
    f.update()
    assert.equal((await f.review('build',f.owner)).error.code,'NOT_AUTHORIZED')
    f.config.acceptance.retainReviewerDecision=false
    f.update()
    const legacy=await f.review('build')
    assert.ok(legacy.ok)
    f.config.acceptance.retainReviewerDecision=true
    f.update()
    assert.equal((await f.finish('build',legacy.result.reviewRef)).error.code,'NOT_AUTHORIZED')
    const accepted=await f.review('build')
    const ref=accepted.result.reviewRef
    f.config.acceptance.manualReviewerSessionIds=[]
    f.update()
    assert.equal((await f.finish('build',ref)).error.code,'NOT_AUTHORIZED')
    f.config.acceptance.manualReviewerSessionIds=[f.agent.sessionUuid]
    f.config.acceptance.revokedReviewerSessionIds=[f.agent.sessionUuid]
    f.update()
    assert.equal((await f.review('build')).error.code,'NOT_AUTHORIZED')
    assert.equal((await f.finish('build',ref)).error.code,'NOT_AUTHORIZED')
    delete f.config.acceptance.revokedReviewerSessionIds
    f.update()
    f.store.commentTask('build',{text:'Neutral update'},f.fence('build'))
    assert.ok((await f.finish('build',ref)).ok)
  })

  test(mode+' native role policy controls join, expired return and the next renewal',async t=>{
    const f=await project(t,mode==='CLI')
    const role='editor', admin='scheduler'
    const s=openStore({...taskStoreOptions(f.p),rolePolicyAuthority:{roleIds:[admin]},rolePolicies:{[admin]:{capacity:1,leaseMs:10*HOUR}},
      authorize:()=>true,now:()=>f.advance(0),initialize:false})
    assert.ok('updateRolePolicy' in s)
    f.beforeCleanup.add(()=>s.close())
    f.create('maintain',{role:admin})
    s.claimTask('maintain',{},f.fence('maintain'))
    assert.equal(f.store.getTask('maintain').assignment?.expiresAt,stamp(f.advance(0)+10*HOUR))
    const setLease=(leaseMs:number)=>s.updateRolePolicy({upsert:[{id:admin},{id:role,leaseMs}]},{
      actor:f.owner,requestId:randomUUID(),expectedPolicyRevision:s.getRolePolicy().header?.revision??null})
    setLease(2*HOUR)
    f.create('scheduled',{role})
    const joined=mode==='CLI'?await f.cli(['role','join','--request-id',randomUUID()],f.agent):
      await f.tool(f.agent,TASK_OPERATION_REGISTRY.claim.mcp.name.replace(/tasks_claim$/,'roles_join'),{requestId:randomUUID()})
    assert.ok(joined.ok,JSON.stringify(joined))
    assert.equal(f.store.getTask('scheduled').assignment?.expiresAt,stamp(f.advance(0)+2*HOUR))
    f.advance(2*HOUR)
    setLease(3*HOUR)
    const resumed=await f.action('arrive',arrive('scheduled'),f.agent)
    assert.equal(resumed.expiresAt,stamp(f.advance(0)+3*HOUR),JSON.stringify(resumed))
    setLease(4*HOUR)
    const renew=await f.action('leave',depart('scheduled',resumed.fence),f.agent)
    assert.equal(renew.expiresAt,stamp(f.advance(0)+4*HOUR),JSON.stringify(renew))
  })
}

test('Two actual processes recover one expired seat, a lost departure is replayed over MCP',async t=>{
  const f=await example(t)
  const at=f.advance(4*HOUR)
  const run=async(action:string,data:object,lose=false)=>{
    const jobs=Array.from({length:lose?1:2},()=>{
      const child=fork(new URL('./queue-peer.mts',import.meta.url),[],{silent:true,timeout:60000})
      const log:Buffer[]=[],errors:Buffer[]=[]
      child.stdout!.on('data',b=>log.push(b))
      child.stderr!.on('data',b=>errors.push(b))
      const done=once(child,'close')
      return {child,done,log,errors,ready:Promise.race([once(child,'message'),done.then(()=>{throw Error('Early exit')})])}
    })
    try{
      await Promise.all(jobs.map(j=>j.ready))
      for(const j of jobs)j.child.send({at,lose,args:['session',action,'--input',JSON.stringify(data),
        '--project',f.root,'--agent-id',f.owner.sessionUuid,'--agent',f.owner.name]})
      return await Promise.all(jobs.map(async j=>{
        assert.equal((await j.done)[0],lose?79:0,Buffer.concat(j.errors).toString())
        const text=Buffer.concat(j.log).toString()
        assert.ok(Buffer.byteLength(text)<=2048)
        if(lose)assert.equal(text,'')
        return lose?null:JSON.parse(text) as {ok:boolean;state:string;replayed:boolean;fence:object}
      }))
    }finally{
      for(const {child} of jobs)if(child.exitCode===null && child.signalCode===null)child.kill()
    }
  }
  const both=await run('arrive',arrive())
  assert.ok(both.every(v=>v?.state==='recovered'),JSON.stringify(both))
  assert.equal(both.filter(v=>v?.replayed).length,1)
  assert.equal(f.store.getTask('build').assignmentGeneration,2)
  assert.equal(f.store.events({}).items.filter((e:{action:string;taskId:string})=>e.taskId==='build' && e.action==='takeover').length,1)
  const close=depart('build',both[0]!.fence)
  await run('leave',close,true)
  const rpc=await f.mcp()
  t.mock.method(Date,'now',()=>at)
  const replay=await rpc('shift_session',body('leave',close))
  assert.equal(replay.replayed,true)
  assert.equal(replay.state,'renewed')
  assert.equal(f.store.getTask('build').assignment?.renewalNumber,1)
})

for(const mode of ['CLI','MCP']){
  for(const entry of ['task renew','session leave']){
    test(mode+' F1 '+entry+' cannot revive an orphan after another session takes the file',async t=>{
      const f=await project(t,mode==='CLI')
      f.config.fileClaims={nonMergeable:['**/*.css']}
      f.update()
      const files=(action:string,data:object,user=f.owner)=>mode==='CLI'?f.call('files',action,data,user):
        f.tool(user,'shift_files',body(action,data))
      const first=await files('claim',declaration(f,'build'))
      assert.ok(first.ok,JSON.stringify(first))
      const visit=await f.action('arrive',arrive())
      assert.equal(visit.state,'continued')
      f.advance(HOUR-1000)
      f.create('copy')
      f.claim('copy',f.agent)
      f.advance(1000)
      const second=await files('claim',{...declaration(f,'copy'),paths:['Web\\LAYOUT.css']},f.agent)
      assert.ok(second.ok,JSON.stringify(second))
      assert.equal(second.orphans,1)
      f.advance(-500)
      const before=f.store.getTask('build')
      const {expectedRevision,assignmentId,assignmentGeneration,requestId}=f.fence('build')
      const departure=depart('build',visit.fence)
      const renew=entry==='session leave'?()=>f.action('leave',departure):
        mode==='CLI'?()=>f.cli(['task','renew','build','--renewal-number','0','--progress','Checked','--evidence','log',
          '--revision',String(expectedRevision),'--assignment',String(assignmentId),'--generation',String(assignmentGeneration),
          '--request-id',requestId]):()=>f.tool(f.owner,TASK_OPERATION_REGISTRY.renew.mcp.name,{taskId:'build',
            expectedRevision,assignmentId,assignmentGeneration,requestId,renewalNumber:0,progress:'Checked',evidence:'log'})
      const result=await renew()
      const listed=await files('list',{})
      assert.deepEqual(listed.claims.map((c:{task:string})=>c.task),['copy'],JSON.stringify(listed))
      assert.equal(listed.orphans[0].claim,first.claim)
      assert.equal(result.error?.code,'CLOCK_BEHIND',JSON.stringify(result))
      assert.equal((await renew()).error.code,'CLOCK_BEHIND')
      assert.equal((await f.action('arrive',arrive())).error.code,'CLOCK_BEHIND')
      assert.deepEqual(f.store.getTask('build'),before)
      f.advance(500)
      const resumed=await f.action('arrive',arrive())
      assert.equal(resumed.state,'recovered',JSON.stringify(resumed))
      assert.equal(resumed.files.reclaim,true)
      assert.equal(resumed.files.first.task,'copy')
      const retry=await files('claim',declaration(f,'build'))
      assert.equal(retry.error.code,'FILE_BUSY')
      assert.equal(retry.first.holder.sessionUuid,f.agent.sessionUuid)
      assert.equal((await files('list',{})).claims[0].claim,second.claim)
    })
  }
}

for(const mode of ['CLI','MCP']){
  for(const grant of ['role','session','retained']){
    test(mode+' F2 '+grant+' review of v1 cannot finish a pending v2',async t=>{
      const f=await project(t,mode==='CLI')
      if(grant!=='retained') delete f.config.acceptance.retainReviewerDecision
      if(grant==='session'){
        delete f.config.acceptance.manualReviewerRoleIds
        f.config.acceptance.manualReviewerSessionIds=[f.agent.sessionUuid]
      }
      f.update()
      f.create('seat',{role:'reviewer'})
      assert.ok((await f.claimVia('seat',f.agent)).ok)
      const files=(action:string,data:object)=>mode==='CLI'?f.call('files',action,data):
        f.tool(f.owner,'shift_files',body(action,data))
      const active=await files('claim',declaration(f,'build'))
      assert.ok(active.ok,JSON.stringify(active))
      const submit=async(version:string)=>{
        const a=f.fence('build')
        const input={...arrive(),claim:active.claim,version,revision:a.expectedRevision,
          assignment:a.assignmentId,generation:a.assignmentGeneration}
        const sent=await files('submit',input)
        assert.equal(sent.submitted,true,JSON.stringify(sent))
        assert.deepEqual(await files('submit',input),{...sent,replayed:true})
      }
      await submit('v1')
      const old=await f.review('build')
      assert.ok(old.ok,JSON.stringify(old))
      await submit('v2')
      const before=f.store.getTask('build')
      const stale=await f.finish('build',old.result.reviewRef)
      assert.equal(stale.error?.code,grant==='retained'?'NOT_AUTHORIZED':'VERIFICATION_STALE',JSON.stringify(stale))
      assert.deepEqual(f.store.getTask('build'),before)
      assert.equal((await files('list',{})).claims.find((c:{kind:string})=>c.kind==='review').version,'v2')
      const brief=mode==='CLI'?await f.cli(['brief','--task','build']):
        await f.tool(f.owner,TASK_OPERATION_REGISTRY.takeover.mcp.name.replace(/tasks_takeover$/,'brief'),{task:'build'})
      assert.match(brief.verification,/Stale review/,JSON.stringify(brief))
      const current=await f.review('build')
      assert.ok(current.ok,JSON.stringify(current))
      const finished=await f.finish('build',current.result.reviewRef)
      assert.ok(finished.ok,JSON.stringify(finished))
      assert.equal(f.store.getTask('build').state,'completed')
    })
  }
}

for(const mode of ['CLI','MCP']){
  test(mode+' F2 a matching submission can still proceed to the project owner',async t=>{
    const f=await project(t,mode==='CLI')
    f.config.acceptance.retainReviewerDecision=false
    f.update()
    f.create('seat',{role:'reviewer'})
    assert.ok((await f.claimVia('seat',f.agent)).ok)
    f.create('handover',{acceptance:{criterion:'Check layout',requiresAuthorAcceptance:true}})
    f.claim('handover')
    const files=(action:string,data:object)=>mode==='CLI'?f.call('files',action,data):
      f.tool(f.owner,'shift_files',body(action,data))
    const {paths,branch,...coords}=declaration(f,'handover')
    const active=await files('claim',{...coords,paths,branch})
    const sent=await files('submit',{...coords,request:randomUUID(),claim:active.claim,version:'v1'})
    assert.ok(sent.ok,JSON.stringify(sent))
    const accepted=await f.review('handover')
    assert.ok(accepted.ok,JSON.stringify(accepted))
    f.config.acceptance.retainReviewerDecision=true
    f.update()
    assert.equal((await f.finish('handover',accepted.result.reviewRef)).error.code,'NOT_AUTHORIZED')
    f.config.acceptance.retainReviewerDecision=false
    f.update()
    const result=await f.finish('handover',accepted.result.reviewRef)
    assert.ok(result.ok,JSON.stringify(result))
    assert.equal(f.store.getTask('handover').state,'awaiting_author')
    assert.equal((await files('list',{})).claims[0].version,'v1')
  })
}

for (const stage of ['review','finish']) {
  test('F2 a separate submission during '+stage+' invalidates the plan under the writer lock',async t=>{
    const f=await example(t)
    const claim=await f.call('files','claim',declaration(f,'build'))
    assert.ok(claim.ok,JSON.stringify(claim))
    const {bin}=JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8')) as {bin:Record<string,string>}
    const cli=Object.values(bin).find(path=>!path.includes('mcp'))
    assert.ok(cli)
    let submitted=false
    const intervene=()=>{
      const a=f.fence('build')
      const data={...arrive(),claim:claim.claim,version:'v2',revision:a.expectedRevision,
        assignment:a.assignmentId,generation:a.assignmentGeneration}
      const output=execFileSync(process.execPath,[fileURLToPath(new URL('../../'+cli,import.meta.url)),
        'files','submit','--input',JSON.stringify(data),'--project',f.root,
        '--agent-id',f.owner.sessionUuid,'--agent',f.owner.name],{encoding:'utf8',timeout:30000})
      assert.equal(JSON.parse(output).submitted,true,output)
      submitted=true
    }
    const s=openStore({...taskStoreOptions(f.p),initialize:false,authorize:()=>true,
      inspectReviewEvidence:()=>{
        if(stage==='review')intervene()
        return {ref:'note.md',realPath:join(f.root,'note.md'),sha256:'a'.repeat(64),bytes:4}
      },
      verifyEvidence:()=>{intervene();return true},
    })
    assert.ok('reviewTask' in s)
    f.beforeCleanup.add(()=>s.close())
    const review=()=>s.reviewTask('build',{decision:'accepted',rationale:'Checked',artifactRef:'note.md'},
      f.fence('build',f.agent))
    if(stage==='finish')review()
    const before=f.store.getTask('build')
    const finish=()=>s.finishTask('build',{verification:{ref:before.currentTechnicalReview?.ref}},f.fence('build'))
    assert.throws(stage==='review'?review:finish,{code:'VERIFICATION_STALE'})
    assert.ok(submitted)
    assert.deepEqual(f.store.getTask('build'),before)
    const listed=await f.call('files','list',{})
    assert.equal(listed.claims.find((c:{kind:string})=>c.kind==='review').version,'v2')
  })
}
