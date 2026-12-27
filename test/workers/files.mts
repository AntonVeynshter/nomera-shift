import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { execFileSync, fork } from 'node:child_process'
import { once } from 'node:events'
import { writeFileSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { example } from './address-fixture.mts'
import { actor } from './fixture.mts'
import { overlap } from '../../src/workers/file-patterns.mjs'

type Lab = Awaited<ReturnType<typeof example>>
function coords(f:Lab,task:string) {
  const seat=f.fence(task)
  return {task,request:randomUUID(),revision:seat.expectedRevision,
    assignment:seat.assignmentId,generation:seat.assignmentGeneration}
}
function declare(f:Lab,task:string,paths:string[]) {
  return {...coords(f,task),paths,branch:'work/'+task}
}

test('Two masks and a policy must share one witness',()=>{
  assert.equal(overlap('**/logo.*','web/*.*','**/*.svg'),true)
  assert.equal(overlap('**/logo.*','web/a*','**/*.svg'),false)
  assert.equal(overlap('a/**/b','a/b'),true)
  assert.equal(overlap('images/*','images/new/photo.jpg'),false)
  assert.equal(overlap('**/a?','**/?b','**/bc'),false)
  assert.equal(overlap('**/a?','**/?b','**/a*'),true)
  assert.equal(overlap('**/*.svg','web/**/*.psd'),false)
  assert.equal(overlap('web/**/page?.html','*/page1.*'),true)
  assert.equal(overlap('*.css','main.*','**/*.svg'),false)
  assert.equal(overlap('*a*','*b*','??'),true)
  assert.equal(overlap('*a*','*b*','?'),false)
})
for(const mode of ['CLI','MCP']){
  test(mode+' one claim reports the holder, normal overlap and exact coordinator exception',async t=>{
    const f=await example(t), coordinator=actor()
    f.config.policy={...f.config.policy,coordinatorSessionUuids:[coordinator.sessionUuid]}
    f.config.fileClaims={nonMergeable:['**/*.layout']}
    f.update()
    f.create('copy')
    f.claim('copy',f.agent)
    const rpc=await f.mcp(f.agent), admin=await f.mcp(coordinator)
    const op=(action:string,data:object,approve=false)=>mode==='CLI'?
      f.call('files',action,data,approve?coordinator:f.agent):
      (approve?admin:rpc)('shift_files',{action,input:JSON.stringify(data)})
    const first=declare(f,'build',['Web\\Site.CSS','web/**/Hero.*'])
    const held=await f.call('files','claim',first)
    assert.ok(held.ok,JSON.stringify(held))
    const b=declare(f,'copy',['web/site.css'])
    const warning=await op('claim',b)
    assert.equal(warning.count,1,JSON.stringify(warning))
    assert.ok(warning.ok)
    assert.equal(warning.first.task,'build')
    assert.equal(warning.first.holder.sessionUuid,f.owner.sessionUuid)
    assert.equal(warning.first.branch,'work/build')
    assert.ok(Date.parse(warning.first.since))
    assert.deepEqual(await op('claim',b),{...warning,replayed:true})
    assert.equal((await op('claim',{...b,paths:['new']})).error.code,'REQUEST_CONFLICT')
    const proposed=declare(f,'copy',['**/h?ro.layout'])
    const refused=await op('claim',proposed)
    assert.equal(refused.error.code,'FILE_BUSY')
    assert.equal(refused.first.exclusive,'**/*.layout')
    assert.equal((await op('claim',proposed)).replayed,true)
    const grant={...proposed,request:randomUUID(),reason:'Coordinated layout pass',conflict:refused.conflict}
    assert.equal((await op('allow',grant)).error.code,'NOT_AUTHORIZED')
    assert.equal((await op('allow',{...grant,branch:'different'},true)).error.code,'RELEASE_CLAIM_FIRST')
    assert.equal((await op('allow',{...grant,paths:['web/other.layout']},true)).error.code,'STALE_CONFLICT')
    assert.equal((await op('allow',{...grant,reason:''},true)).error.code,'INVALID_INPUT')
    const allowed=await op('allow',grant,true)
    assert.equal(allowed.exception.by.sessionUuid,coordinator.sessionUuid,JSON.stringify(allowed))
    assert.equal(allowed.exception.reason,grant.reason)
    assert.equal((await op('allow',grant,true)).replayed,true)
    assert.equal((await op('release',{...coords(f,'copy'),claim:warning.claim})).error.code,'STALE_CLAIM')
    assert.equal((await op('release',{...coords(f,'copy'),claim:allowed.claim})).released,true)
    const result=await op('list',{task:'copy'})
    assert.deepEqual(result.claims,[])
    for(const bad of ['../web','..\\a','/not-a-project-path','web/ab**cd','x\u0000y']){
      const invalid=await op('claim',declare(f,'copy',[bad]))
      assert.equal(invalid.ok,false,bad)
    }
    const absolute=await op('check',{branch:'other',paths:[join(f.root,'web','SITE.css')]})
    assert.equal(absolute.conflicts[0].task,'build')
  })

  test(mode+' review survives ordinary release until a decision, then active edits follow the seat',async t=>{
    const f=await example(t), reviewer=actor()
    f.config.fileClaims={nonMergeable:['**/*.layout']}
    f.config.acceptance.manualReviewerSessionIds=[reviewer.sessionUuid]
    f.update()
    f.create('copy')
    f.claim('copy',f.agent)
    const rpc=await f.mcp()
    const op=(action:string,data:object)=>mode==='CLI'?f.call('files',action,data):
      rpc('shift_files',{action,input:JSON.stringify(data)})
    const active=await op('claim',declare(f,'build',['web/hero.layout']))
    const send={...coords(f,'build'),claim:active.claim,version:'layout-v2'}
    assert.equal((await op('submit',send)).submitted,true)
    assert.equal((await op('submit',send)).replayed,true)
    assert.equal((await op('claim',declare(f,'build',['more']))).error.code,'REVIEW_PENDING')
    f.store.releaseTask('build',{reason:'Review pending',nextAction:'Check layout'},f.fence('build'))
    const overlap=await f.call('files','claim',declare(f,'copy',['Web/Hero.LAYOUT']),f.agent)
    assert.equal(overlap.first.kind,'review')
    assert.equal(overlap.first.version,'layout-v2')
    assert.equal(overlap.error.code,'FILE_BUSY')
    f.claim('build')
    writeFileSync(join(f.root,'note.md'),'Checked')
    const reviewed=await f.cli(['task','review','build','--decision','accepted','--reason','Checked','--artifact','note.md'],reviewer)
    assert.ok(reviewed.ok,JSON.stringify(reviewed))
    const free=await f.call('files','claim',declare(f,'copy',['Web/Hero.LAYOUT']),f.agent)
    assert.ok(free.ok,JSON.stringify(free))
    f.store.transferTask('copy',{to:actor(),reason:'Continue'},f.fence('copy',f.agent))
    assert.deepEqual((await op('list',{})).claims,[])
  })

  test(mode+' expiry shows an orphan and removes the denial without extending the lease',async t=>{
    const f=await example(t)
    f.config.fileClaims={nonMergeable:['**/*.layout']}
    f.update()
    t.mock.method(Date,'now',()=>f.advance(0))
    const rpc=await f.mcp()
    const op=(action:string,data:object)=>mode==='CLI'?f.call('files',action,data):
      rpc('shift_files',{action,input:JSON.stringify(data)})
    const ask=declare(f,'build',['**/*.layout'])
    assert.ok((await op('claim',ask)).ok)
    f.advance(3600000)
    assert.equal((await op('list',{})).orphans[0].task,'build')
    assert.equal((await op('claim',{...ask,request:randomUUID()})).error.code,'ASSIGNMENT_EXPIRED')
    f.create('new-work')
    f.claim('new-work',f.agent)
    const accepted=await f.call('files','claim',declare(f,'new-work',['web/hero.layout']),f.agent)
    assert.equal(accepted.orphans,1)
    assert.equal(accepted.ok,true)
    f.advance(-1000)
    assert.equal((await op('list',{})).orphans[0].task,'build')
    assert.equal((await op('claim',{...ask,request:randomUUID()})).error.code,'CLOCK_BEHIND')
  })
}

test('Git compares the two branch tips, follows both rename endpoints and preserves checkout and index',async t=>{
  const f=await example(t)
  const git=(...args:string[])=>execFileSync('git',['-c','user.name=Tester','-c','user.email=test@example.invalid',
    '-c','core.autocrlf=false',...args],{cwd:f.root,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  git('init','-b','main')
  const web=join(f.root,'web')
  mkdirSync(web)
  writeFileSync(join(web,'logo.svg'),'initial logo')
  git('add','--','web')
  git('commit','-m','Initial')
  const base=git('rev-parse','HEAD')
  git('switch','-c','left')
  renameSync(join(web,'logo.svg'),join(web,'mark.svg'))
  writeFileSync(join(web,'Page.CSS'),'left')
  git('add','--','web')
  git('commit','-m','Move and style')
  git('switch','-c','right','main')
  writeFileSync(join(web,'logo.svg'),'right')
  writeFileSync(join(web,'page.css'),'right')
  git('add','--','web')
  git('commit','-m','Update')
  writeFileSync(join(web,'logo.svg'),'Uncommitted')
  const head=git('rev-parse','HEAD')
  const saved=readFileSync(join(f.root,'.git','index'))
  const rpc=await f.mcp(f.agent)
  const compare=(left:string,viaCli:boolean)=>viaCli?
    f.call('files','compare',{left,right:'right'},f.agent):
    rpc('shift_files',{action:'compare',input:JSON.stringify({left,right:'right'})})
  const prior=await compare('left',true)
  assert.equal(prior.base,base,JSON.stringify(prior))
  assert.equal(prior.right,head)
  assert.equal(prior.shared.length,2)
  assert.deepEqual(prior.shared.find((v:{path:string})=>v.path==='web/logo.svg').left,
    [{status:'R100',path:'web/mark.svg',from:'web/logo.svg'}])
  assert.deepEqual(prior.review,[])
  assert.deepEqual(await compare('left',false),prior)
  const set=await f.call('files','claim',{...declare(f,'build',['Web\\Logo.SVG']),branch:'left'})
  assert.ok((await f.call('files','submit',{...coords(f,'build'),claim:set.claim,version:'approval'})).ok)
  for(const cli of [false,true]){
    const result=await compare('left',cli)
    assert.equal(result.review[0].version,'approval')
    assert.equal(result.review[0].changedIn,'right')
    assert.equal(result.review[0].task,'build')
    assert.equal((await compare('missing',cli)).error.code,'BRANCH_NOT_FOUND')
    assert.equal((await compare('--help',cli)).error.code,'INVALID_BRANCH')
  }
  assert.equal(git('rev-parse','HEAD'),head)
  assert.equal(git('branch','--show-current'),'right')
  assert.deepEqual(readFileSync(join(f.root,'.git','index')),saved)
  assert.equal(readFileSync(join(web,'logo.svg'),'utf8'),'Uncommitted')
})

test('Independent processes cannot share a non-mergeable path and a lost reply replays once via MCP',async t=>{
  const f=await example(t)
  f.config.fileClaims={nonMergeable:['**/*.layout']}
  f.update()
  f.create('copy')
  f.claim('copy',f.agent)
  const race=async (lose:boolean)=>{
    const jobs=(lose?[f.owner]:[f.owner,f.agent]).map((user,i)=>{
      const data=declare(f,i?'copy':'build',[lose?'web/other.txt':i?'WEB/Hero.Layout':'web/hero.layout'])
      const child=fork(new URL('./queue-peer.mts',import.meta.url),[],{silent:true,timeout:60000})
      const log:Buffer[]=[],errors:Buffer[]=[]
      child.stdout!.on('data',b=>log.push(b))
      child.stderr!.on('data',b=>errors.push(b))
      const done=once(child,'close')
      return {data,user,child,ready:Promise.race([once(child,'message'),done.then(()=>{throw Error('Early exit')})]),done,log,errors}
    })
    try {
      await Promise.all(jobs.map(j=>j.ready))
      const at=Date.now()
      for(const j of jobs) j.child.send({at,lose,args:['files','claim','--input',JSON.stringify(j.data),
        '--project',f.root,'--agent-id',j.user.sessionUuid,'--agent',j.user.name]})
      return await Promise.all(jobs.map(async j=>{
        assert.equal((await j.done)[0],lose?79:0,Buffer.concat(j.errors).toString())
        const text=Buffer.concat(j.log).toString()
        assert.ok(Buffer.byteLength(text)<=2048)
        if(lose)assert.equal(text,'')
        return {data:j.data,reply:lose?null:JSON.parse(text) as {ok:boolean,error?:{code:string}}}
      }))
    }finally{
      for(const {child} of jobs) if(child.exitCode===null && child.signalCode===null)child.kill()
    }
  }
  const both=await race(false)
  assert.equal(both.filter(r=>r.reply?.ok).length,1)
  assert.equal(both.filter(r=>r.reply?.error?.code==='FILE_BUSY').length,1)
  const lost=(await race(true))[0]!
  const rpc=await f.mcp()
  const replay=await rpc('shift_files',{action:'claim',input:JSON.stringify(lost.data)})
  assert.equal(replay.replayed,true)
  const state=await f.call('files','list',{task:'build'})
  assert.equal(state.claims.length,1)
  assert.equal(state.claims[0].claim,replay.claim)
})

test('Ordinary custody ends on finish but a submitted set survives until the required owner decision',async t=>{
  const f=await example(t)
  for(const decision of ['accepted','rejected']){
    f.create(decision,{acceptance:{criterion:'Verify layout',requiresAuthorAcceptance:true}})
    f.claim(decision)
    const claim=await f.call('files','claim',declare(f,decision,['web/header.layout']))
    assert.ok((await f.call('files','submit',{...coords(f,decision),claim:claim.claim,version:'v2'})).ok)
    f.store.finishTask(decision,{verification:{ref:'proof'}},f.fence(decision))
    const after=await f.call('files','list',{})
    assert.deepEqual(after.claims.map((c:{kind:string})=>c.kind),['review'])
    f.store.recordAuthorAcceptance(decision,{decision,evidence:'Owner decision'},f.fence(decision))
    assert.deepEqual((await f.call('files','list',{})).claims,[])
  }
  assert.ok((await f.call('files','claim',declare(f,'build',['web/site.css']))).ok)
  f.store.finishTask('build',{verification:{ref:'proof'}},f.fence('build'))
  assert.deepEqual((await f.call('files','list',{})).claims,[])
})
