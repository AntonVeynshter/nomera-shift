import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { TASK_OPERATION_REGISTRY } from '../../src/task-operations.mjs'
import { example } from './address-fixture.mts'

const prefix=TASK_OPERATION_REGISTRY.claim.mcp.name.replace(/tasks_claim$/,'')
type Lab=Awaited<ReturnType<typeof example>>
async function client(f:Lab,cli:boolean) {
  const local=await f.mcp(),other=await f.mcp(f.agent)
  return async (op:string,data:object={},peer=false)=>{
    const rpc=peer?other:local
    const [scope,action]=op.split(' ')
    const input=JSON.stringify(data)
    const result=cli ? await f.cli([scope,action,'--input',input],peer?f.agent:f.owner)
      : await rpc('shift_'+scope,{action,input})
    assert.ok(Buffer.byteLength(JSON.stringify(result)+'\n')<=2048)
    return result
  }
}

function checkout(root:string,dir:string) {
  const path=join(root,dir)
  mkdirSync(path,{recursive:true})
  const git=(...args:string[])=>execFileSync('git',['-c','user.name=Tester','-c','user.email=test@example.invalid',
    ...args],{cwd:path,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
  git('init','-q')
  writeFileSync(join(path,'same.txt'),dir)
  git('add','same.txt')
  git('commit','-qm',dir)
  const commit=git('rev-parse','HEAD')
  writeFileSync(join(path,'same.txt'),'edited '+dir)
  writeFileSync(join(path,'token.json'),'omit')
  return {path,commit,git}
}
function submitted(f:Lab,id:string,source:string) {
  f.create(id,{source})
  f.claim(id)
  f.store.finishTask(id,{verification:{ref:'proof'}},f.fence(id))
}
for(const mode of ['CLI','MCP']) {
  test(mode+' binds two checkouts beneath a non-Git project without mixing identical filenames',async t=>{
    const f=await example(t),run=await client(f,mode==='CLI')
    t.mock.method(Date,'now',()=>f.advance(0))
    const left='copies/First tree',right='copies/second'
    const a=checkout(f.root,left),b=checkout(f.root,right)
    assert.notEqual(a.commit,b.commit)
    f.config.sourceRead={roots:['copies'],deniedPaths:[left+'/denied.txt']}
    f.update()
    writeFileSync(join(a.path,'denied.txt'),'omit')
    writeFileSync(join(a.path,'new.bin'),Buffer.alloc(5000,11))
    const bind={task:'build',request:randomUUID(),worktree:left}
    const pinned=await run('session arrive',bind)
    assert.equal(pinned.ok,true,JSON.stringify(pinned))
    assert.equal((await run('session arrive',bind)).replayed,true)
    assert.equal((await run('session arrive',{...bind,worktree:right})).error.code,'REQUEST_CONFLICT')
    assert.equal((await run('session arrive',{...bind,request:randomUUID()},true)).ok,false)
    f.create('other')
    f.claim('other')
    const seat=f.fence('other')
    const record={task:'other',branch:'draft',paths:[right+'/same.txt'],request:randomUUID(),
      assignment:seat.assignmentId,generation:seat.assignmentGeneration,revision:seat.expectedRevision}
    assert.ok((await run('files claim',record)).claim)
    submitted(f,'left-done','files: '+left+'/same.txt')
    submitted(f,'right-done','files: '+right+'/same.txt')
    for(const [task,tree,target,foreign] of [['build',a,'left-done',b],['other',b,'right-done',a]] as const) {
      const q={request:randomUUID(),task,commit:tree.commit}
      const out=await run('files impact',q)
      assert.equal(out.needsRecheck,1,JSON.stringify(out))
      assert.equal(out.first[0].task,target)
      assert.equal((await run('files impact',q)).replayed,true)
      assert.equal((await run('files impact',{...q,request:randomUUID(),commit:foreign.commit})).error.code,'UNKNOWN_COMMIT')
      assert.equal((await run('session recover',{task},true)).error.code,'HOLDER_LIVE')
    }
    const explicit=await run('files impact',{worktree:left,request:randomUUID(),commit:a.commit})
    assert.equal(explicit.first[0].task,'left-done')
    const basic=await run('files impact',{paths:[right+'/same.txt'],request:randomUUID()})
    assert.equal(basic.first[0].task,'right-done')
    writeFileSync(join(a.path,'late.txt'),'new')
    const fresh=mode==='CLI'?await f.cli(['brief','--task','build']):await (await f.mcp())(prefix+'brief',{task:'build'})
    assert.ok(fresh.ok,JSON.stringify(fresh))
    f.advance(7200000)
    const leftView=await run('session recover',{task:'build'},true)
    const rightView=await run('session recover',{task:'other'},true)
    assert.equal(leftView.worktree,a.path,JSON.stringify(leftView))
    assert.equal(leftView.commit,a.commit)
    assert.deepEqual(leftView.files.map((x:{path:string})=>x.path).sort(),['late.txt','new.bin','same.txt'])
    assert.equal(rightView.worktree,b.path)
    assert.equal(rightView.commit,b.commit)
    assert.deepEqual(rightView.files.map((x:{path:string})=>x.path),['same.txt'])
    assert.doesNotMatch(JSON.stringify(leftView),/denied\.txt|token\.json|edited/)
    f.config.sourceRead.deniedPaths.push(left)
    f.update()
    const hidden=await run('session recover',{task:'build'},true)
    assert.equal(hidden.snapshot,'unknown')
    assert.doesNotMatch(JSON.stringify(hidden),/First tree|same\.txt|new\.bin/)
    assert.equal((await run('files impact',{request:randomUUID(),task:'build',commit:a.commit})).ok,false)
  })

  test(mode+' keeps an exact native renewal receipt while advertising missing evidence in the task brief',async t=>{
    const f=await example(t),rpc=await f.mcp()
    const fence=f.fence('build')
    const {assignmentId,expectedRevision,assignmentGeneration,requestId}=fence
    const renew=()=>mode==='CLI' ? f.cli(['task','renew','build','--request-id',requestId,'--revision',
      String(expectedRevision),'--assignment',assignmentId!,'--generation',String(assignmentGeneration),
      '--renewal-number','0','--progress','Edited','--evidence','test.log']) :
      rpc(TASK_OPERATION_REGISTRY.renew.mcp.name,{taskId:'build',requestId,assignmentId,expectedRevision,
        assignmentGeneration,renewalNumber:0,progress:'Edited',evidence:'test.log'})
    const issued=await renew()
    assert.equal(issued.ok,true,JSON.stringify(issued))
    assert.deepEqual(await renew(),{...issued,replayed:true})
    const brief=mode==='CLI' ? await f.cli(['brief','--task','build']) : await rpc(prefix+'brief',{task:'build'})
    assert.equal(brief.worktreeStatus,'WORKTREE_REQUIRED',JSON.stringify(brief))
  })

  test(mode+' reports a missing or unauthorized snapshot and rejects escapes',async t=>{
    const f=await example(t),run=await client(f,mode==='CLI')
    t.mock.method(Date,'now',()=>f.advance(0))
    const task='build'
    const first=await run('session arrive',{task,request:randomUUID()})
    assert.equal(first.worktreeStatus,'WORKTREE_REQUIRED',JSON.stringify(first))
    const holder=mode==='CLI' ? await f.cli(['brief','--task',task]) :
      await (await f.mcp())(prefix+'brief',{task})
    assert.equal(holder.worktreeStatus,'WORKTREE_REQUIRED',JSON.stringify(holder))
    const local=checkout(f.root,'copies/private')
    f.config.sourceRead={roots:['copies'],deniedPaths:['copies/private']}
    f.update()
    const external=checkout(f.parent,'outside')
    symlinkSync(external.path,join(f.root,'copies','redirect'),'junction')
    for(const worktree of ['copies/private','../outside','copies/redirect',external.path]){
      const q={worktree,task,request:randomUUID()}
      assert.equal((await run('session arrive',q)).ok,false,worktree)
      assert.equal((await run('files impact',{worktree,request:randomUUID(),commit:local.commit})).ok,false)
    }
    const ok=checkout(f.root,'copies/valid')
    const bind={task,worktree:'copies/valid',request:randomUUID()}
    assert.equal((await run('session arrive',bind)).ok,true)
    rmSync(ok.path,{recursive:true})
    assert.equal((await run('session arrive',bind)).replayed,true)
    const missing=await run('session arrive',{task,request:randomUUID()})
    assert.ok(missing.ok && missing.worktreeStatus,JSON.stringify(missing))
    f.advance(7200000)
    const view=await run('session recover',{task},true)
    assert.ok(view.snapshotReason,JSON.stringify(view))
    assert.notEqual(view.snapshot,'recorded')
  })


  test(mode+' infers the checkout from the current directory and remembers it across visits',async t=>{
    const f=await example(t),run=await client(f,mode==='CLI')
    t.mock.method(Date,'now',()=>f.advance(0))
    const tree=checkout(f.root,'copies/auto')
    checkout(f.root,'copies/noise')
    const cwd=process.cwd()
    try {
      process.chdir(tree.path)
      const result=await run('session arrive',{task:'build',request:randomUUID()})
      assert.ok(result.ok && !result.worktreeStatus,JSON.stringify(result))
    } finally {process.chdir(cwd)}
    writeFileSync(join(tree.path,'latest.txt'),'observed')
    const again=await run('session arrive',{task:'build',request:randomUUID()})
    assert.ok(again.ok && !again.worktreeStatus,JSON.stringify(again))
    f.advance(7200000)
    const snapshot=await run('session recover',{task:'build'},true)
    assert.equal(snapshot.worktree,tree.path)
    assert.ok(snapshot.files.some((x:{path:string})=>x.path==='latest.txt'))
  })

  test(mode+' supports a linked checkout, detects ambiguity and never falls back to another copy',async t=>{
    const f=await example(t),run=await client(f,mode==='CLI')
    t.mock.method(Date,'now',()=>f.advance(0))
    const primary=checkout(f.root,'copies/main')
    const linked=join(f.root,'copies','review')
    primary.git('worktree','add','-q','--detach',linked,primary.commit)
    writeFileSync(join(linked,'added.txt'),'only in review')
    f.config.sourceRead={roots:['copies']}
    f.update()
    const fence=f.fence('build')
    const record={task:'build',assignment:fence.assignmentId,generation:fence.assignmentGeneration,
      revision:fence.expectedRevision,request:randomUUID(),branch:'draft',
      paths:['copies/main/same.txt','copies/review/added.txt']}
    const claim=await run('files claim',record)
    assert.ok(claim.ok,JSON.stringify(claim))
    assert.equal(claim.worktreeStatus,'WORKTREE_AMBIGUOUS')
    const query={task:'build',commit:primary.commit,request:randomUUID()}
    assert.equal((await run('files impact',query)).error.code,'WORKTREE_AMBIGUOUS')
    const arrive=await run('session arrive',{task:'build',worktree:'copies/review',request:randomUUID()})
    assert.equal(arrive.ok,true,JSON.stringify(arrive))
    assert.equal(arrive.worktreeStatus,undefined)
    const impact=await run('files impact',query)
    assert.equal(impact.worktree,'copies/review',JSON.stringify(impact))
    f.advance(7200000)
    const view=await run('session recover',{task:'build'},true)
    assert.equal(view.snapshot,'recorded',JSON.stringify(view))
    assert.deepEqual(view.files.map((x:{path:string})=>x.path),['added.txt'])
    assert.equal(view.worktree,linked)
  })
}

for(const mode of ['CLI','MCP']) {
  test(mode+' impact uses the same Windows checkout spelling only in its own generation',async t=>{
    const f=await example(t),run=await client(f,mode==='CLI')
    t.mock.method(Date,'now',()=>f.advance(0))
    const a=checkout(f.root,'art/mix')
    const alias=process.platform==='win32'?'Art/Mix':'art/mix'
    const task='build'
    const visit=await run('session arrive',{task,worktree:'art/mix',request:randomUUID()})
    const release=(fence:object,peer=false)=>run('session leave',{task,fence,mode:'release',
      result:'Checked',next:'Verify',evidence:'report',request:randomUUID()},peer)
    assert.equal((await release(visit.fence)).state,'released')
    f.claim(task,f.agent)
    const next=await run('session arrive',{task,request:randomUUID()},true)
    assert.equal(next.worktreeStatus,'WORKTREE_REQUIRED')
    assert.equal((await release(next.fence,true)).state,'released')
    const scan=await run('files impact',{task,commit:a.commit,request:randomUUID()},true)
    assert.equal(scan.error?.code,'WORKTREE_REQUIRED')
    f.create('alpha',{source:'files: same.txt'})
    f.claim('alpha')
    const arrival=await run('session arrive',{task:'alpha',worktree:'art/mix',request:randomUUID()})
    assert.equal(arrival.ok,true)
    f.store.finishTask('alpha',{verification:{ref:'proof'}},f.fence('alpha'))
    for(const worktree of ['art/mix',alias]){
      const result=await run('files impact',{worktree,commit:a.commit,request:randomUUID()})
      assert.equal(result.needsRecheck,1,JSON.stringify(result))
      assert.equal(result.first[0].task,'alpha')
    }
  })

  test(mode+' preserves the missing checkout reason on a full visit, retry and stopped brief',async t=>{
    const f=await example(t),run=await client(f,mode==='CLI'),rpc=await f.mcp()
    t.mock.method(Date,'now',()=>f.advance(0))
    for(const n of [1360,1702,2100]) {
      const task='press'+n
      f.create(task,{nextAction:'Wait '+'.'.repeat(n)})
      f.claim(task)
      const q={task,request:randomUUID()}
      for(const replayed of [false,true]) {
        const visit=await run('session arrive',q)
        assert.equal(visit.worktreeStatus,'WORKTREE_REQUIRED',JSON.stringify(visit))
        assert.equal(visit.replayed,replayed)
        assert.match(visit.next,/^Wait/)
        assert.ok(visit.fence)
        if(visit.next.length<n+5)assert.match(visit.more,/brief/)
      }
    }
    const wide=String.fromCodePoint(0x754c)
    for(let i=0;i<6;i++) {
      const task='budget'+i
      f.create(task,{title:'Check '+'A'.repeat(125),nextAction:'Verify proof '+wide.repeat(100+25*i)})
      f.claim(task)
      f.store.editTask(task,{blocker:'Printer offline '+'B'.repeat(115)},f.fence(task))
    }
    assert.ok((await f.call('directive','publish',{id:'hold',request:randomUUID(),scope:{kind:'project'},
      effect:'stop',text:'Stop printing '+wide.repeat(1500)})).ok)
    for(let i=0;i<6;i++) {
      const task='budget'+i
      const brief=mode==='CLI'?await f.cli(['brief','--task',task]):await rpc(prefix+'brief',{task})
      assert.ok(brief.directives.stopped && brief.nextAction && brief.blocker)
      assert.equal(brief.worktreeStatus,'WORKTREE_REQUIRED',JSON.stringify(brief))
    }
  })
}

for (const mode of ['CLI','MCP']) {
  test(mode+' resolves checkout declarations in project coordinates without moving file claims',async t=>{
    const f=await example(t),run=await client(f,mode==='CLI')
    const scan=async (data:object,expected:string[])=>{
      const q={request:randomUUID(),...data}
      const out=await run('files impact',q)
      assert.equal(out.ok,true,JSON.stringify(out))
      const details=await run('files rechecks',{scan:q.request})
      assert.deepEqual(details.flags.map((row:{task:string})=>row.task),expected,JSON.stringify(q))
      assert.equal(out.unknown.paths,expected.length?0:1)
      assert.equal((await run('files impact',q)).replayed,true)
    }
    for(const id of ['front','back']){
      checkout(f.root,id)
      f.create(id,{source:'files: same.txt, src/*.css, '+id+'/named.txt'})
      f.claim(id)
      const q={request:randomUUID(),task:id,worktree:id}
      assert.equal((await run('session arrive',q)).ok,true)
      if(id==='front'){
        const fence=f.fence(id)
        const held=await run('files claim',{task:id,branch:'draft',paths:['shared.txt'],
          assignment:fence.assignmentId,generation:fence.assignmentGeneration,
          revision:fence.expectedRevision,request:randomUUID()})
        assert.ok(held.claim)
      }
      f.store.finishTask(id,{verification:{ref:'proof'}},f.fence(id))
    }
    for(const id of ['front','back']){
      await scan({paths:[id+'/same.txt']},[id])
      await scan({worktree:id,paths:['same.txt']},[id])
      await scan({task:id,paths:['same.txt']},[id])
      await scan({paths:[id+'/src/theme.css']},[id])
      await scan({paths:[id+'/named.txt']},[id])
      await scan({paths:[id+'/'+id+'/named.txt']},[])
    }
    await scan({paths:['same.txt']},[])
    await scan({paths:['src/theme.css']},[])
    await scan({paths:['shared.txt']},['front'])
    await scan({paths:['front/shared.txt']},[])
    f.config.sourceRead={roots:['front','back'],deniedPaths:['front/same.txt']}
    f.update()
    await scan({paths:['front/same.txt']},[])
    await scan({paths:['back/same.txt']},['back'])
  })
}
