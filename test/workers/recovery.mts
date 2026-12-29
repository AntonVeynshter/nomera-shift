import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { join } from 'node:path'
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { TASK_OPERATION_REGISTRY } from '../../src/task-operations.mjs'
import { example } from './address-fixture.mts'

for(const mode of ['CLI','MCP']){
  test(mode+' one recovery read at three points, with secret and live lease protection',async t=>{
    const f=await example(t)
    const cli=mode==='CLI', owner=await f.mcp(),peer=await f.mcp(f.agent)
    t.mock.method(Date,'now',()=>f.advance(0))
    const names=TASK_OPERATION_REGISTRY.claim.mcp.name.replace(/tasks_claim$/,'')
    const brief=(task:string)=>cli?f.cli(['brief','--task',task]):owner(names+'brief',{task})
    const visit=(task:string)=>cli?f.call('session','arrive',{task,request:randomUUID()}):
      owner('shift_session',{action:'arrive',input:JSON.stringify({task,request:randomUUID()})})
    const recover=async (task:string,detail=false)=>{
      const input=JSON.stringify({task,detail})
      const page=async (offset?:number,snapshot?:string)=>{
        const out=cli?await f.cli(['session','recover','--input',input,
            ...(offset?['--offset',String(offset),'--snapshot',snapshot!]:[])],f.agent):
          await peer('shift_session',{action:'recover',input,...(offset?{offset,snapshot}:{})})
        assert.ok(Buffer.byteLength(JSON.stringify(out)+'\n')<=2048)
        return out
      }
      let out=await page()
      if(!out.encoding)return out
      assert.equal(detail,true)
      let body=out.text
      while(out.nextOffset!==null){
        out=await page(out.nextOffset,out.snapshot)
        assert.ok(out.ok,JSON.stringify(out))
        body+=out.text
      }
      return JSON.parse(body)
    }
    const git=(...args:string[])=>execFileSync('git',['--no-optional-locks','-c','user.name=Tester',
      '-c','user.email=test@example.invalid',...args],{cwd:f.root,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trimEnd()
    const base=join(f.root,'work')
    mkdirSync(base)
    f.config.sourceRead={roots:['work'],deniedPaths:['work/hidden.tsv']}
    f.update()
    const write=(name:string,value:string|Buffer)=>writeFileSync(join(base,name),value)
    git('init','-q')
    write('start.txt','initial')
    git('add','work/start.txt')
    git('commit','-qm','Initial')
    const initial=readFileSync(join(f.root,'.git','index'))
    for(const name of ['.env','site.pem','hidden.tsv','token.json','credentials.json'])
      write(name,'omitted')
    writeFileSync(join(f.root,'outside.txt'),'omitted')
    const payload=Buffer.alloc(1024*1024+1,19)
    const before:number[]=[],after:number[]=[]
    for(let i=0;i<3;i++){
      const task='design-'+i
      f.create(task)
      f.claim(task)
      if(i===1)write('start.txt','new draft material')
      if(i===2){
        write('model.bin',payload)
        f.store.renewTask(task,{progress:'Exported design',evidence:'report 8',nextAction:'Check output'},f.fence(task))
        const run={runId:'existing'}
        f.store.waitTask(task,{run,inspection:{...run,state:'running'},nextAction:'Observe output'},f.fence(task))
      }
      const result=i===1?await visit(task):await brief(task)
      assert.ok(result.ok,JSON.stringify(result))
      assert.equal((await recover(task)).error.code,'HOLDER_LIVE')
      f.advance(2*3600000)
      const previous=f.store.getTask(task)
      // Count observations actually performed for the same project and task.
      let calls=0
      const root=git('rev-parse','--show-toplevel'); calls++
      const commit=git('rev-parse','HEAD'); calls++
      const paths=git('status','--porcelain','--','work'); calls++
      const state=await f.cli(['brief','--task',task],f.agent); calls++
      assert.ok(state.ok)
      before.push(calls)
      const view=await recover(task)
      after.push(1)
      assert.equal(view.snapshot,'recorded',JSON.stringify(view))
      assert.equal(view.worktree.replaceAll('\\','/'),root)
      assert.equal(view.commit,commit)
      assert.equal(view.files.length,i,JSON.stringify(view))
      assert.doesNotMatch(JSON.stringify(view),/omitted|hidden\.tsv|\.env|\.pem|token\.json|credentials|outside|new draft material/)
      if(i>=1){
        assert.match(paths,/start.txt/)
        assert.ok(view.files.some((x:{state:string})=>x.state==='modified'))
      }
      if(i===2){
        assert.equal(view.done,'Exported design')
        assert.equal(view.operation.run,'existing')
        assert.equal(view.next,'Observe output')
        assert.deepEqual(view.files.find((x:{state:string})=>x.state==='new'),{state:'new',path:'work/model.bin',
          size:payload.length,sha256:createHash('sha256').update(payload).digest('hex')})
      }
      assert.deepEqual(await recover(task),view)
      assert.deepEqual(f.store.getTask(task),previous)
    }
    t.diagnostic(JSON.stringify({mode,before,after}))
    assert.deepEqual(readFileSync(join(f.root,'.git','index')),initial)
    const db=new DatabaseSync(f.p.dbPath,{readOnly:true})
    try {
      const rows=db.prepare("SELECT value FROM meta WHERE key LIKE 'shift.worktree.%'").all()
      assert.equal(rows.length,3)
      assert.doesNotMatch(JSON.stringify(rows),/hidden\.tsv|token\.json|site\.pem|\.env|credentials|outside|omitted|new draft material/)
    } finally {db.close()}
    f.config.sourceRead.deniedPaths.push('work/model.bin')
    f.update()
    assert.doesNotMatch(JSON.stringify(await recover('design-2')),/model\.bin/)
    f.create('many',{nextAction:'Check the previous run'})
    f.claim('many')
    for(let i=0;i<40;i++)write('item '+i+'.txt','y')
    assert.ok((await brief('many')).ok)
    f.advance(2*3600000)
    assert.ok((await f.call('directive','publish',{id:'hold',request:randomUUID(),scope:{kind:'project'},
      text:'Hold edits',effect:'stop'})).ok)
    const limited=await recover('many')
    assert.equal(limited.stopped,true,JSON.stringify(limited))
    assert.equal(limited.next,'Check the previous run')
    assert.ok(limited.count>=41)
    const full=await recover('many',true)
    assert.equal(full.files.length,limited.count)
    assert.doesNotMatch(JSON.stringify(full),/model\.bin/)
  })
}

for(const mode of ['CLI','MCP']){
  test(mode+' personal recommendation leaves the last holder observation intact',async t=>{
    const f=await example(t),rpc=await f.mcp()
    t.mock.method(Date,'now',()=>f.advance(0))
    const prefix=TASK_OPERATION_REGISTRY.claim.mcp.name.replace(/tasks_claim$/,'')
    const next=()=>mode==='CLI'?f.cli(['task','next']):rpc(prefix+'tasks_next',{})
    const brief=()=>mode==='CLI'?f.cli(['brief','--task','build']):rpc(prefix+'brief',{task:'build'})
    const git=(...args:string[])=>execFileSync('git',['-c','user.name=Tester','-c','user.email=test@example.invalid',
      ...args],{cwd:f.root,stdio:'pipe'})
    const observations=()=>{
      const db=new DatabaseSync(f.p.dbPath,{readOnly:true})
      try {
        return db.prepare("SELECT key,value FROM meta WHERE key LIKE 'shift.worktree.%' OR key LIKE 'shift.checkout.%' OR key LIKE 'shift.observation.%' ORDER BY key").all()
      } finally {db.close()}
    }
    const before=f.store.getTask('build')
    const inspect=async ()=>{
      const prior=observations(),advice=await next()
      assert.equal(advice.task.id,'build')
      assert.equal(advice.selection.action,'continue')
      assert.deepEqual(observations(),prior)
      assert.deepEqual(f.store.getTask('build'),before)
    }
    const missing=await brief()
    assert.equal(missing.worktreeStatus,'WORKTREE_REQUIRED')
    mkdirSync(join(f.root,'work'))
    f.config.sourceRead={roots:['work']}
    f.update()
    git('init','-q')
    const file=join(f.root,'work','draft.txt')
    writeFileSync(file,'initial')
    git('add','work/draft.txt')
    git('commit','-qm','Initial')
    await inspect()
    assert.equal((await brief()).ok,true)
    const snapshot=observations()
    assert.ok(snapshot.some(row=>String(row.key).startsWith('shift.worktree.')))
    writeFileSync(file,'updated')
    await inspect()
    assert.equal((await brief()).ok,true)
    assert.notDeepEqual(observations(),snapshot)
    f.advance(2*3600000)
    const result=await f.call('session','recover',{task:'build'},f.agent)
    assert.equal(result.snapshot,'recorded')
    assert.deepEqual(result.files.map((x:{path:string})=>x.path),['work/draft.txt'])
  })
}
