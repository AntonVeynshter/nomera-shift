import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFileSync, renameSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { example } from './address-fixture.mts'

type Lab = Awaited<ReturnType<typeof example>>
async function client(f: Lab, cli: boolean) {
  const rpc = await f.mcp()
  return async (action: string,input: object) => {
    const page = async (offset?: number,snapshot?:string) => {
      const row = cli ? await f.cli(['files',action,'--input',JSON.stringify(input),
        ...(offset ? ['--offset',String(offset),'--snapshot',snapshot!] : [])])
        : await rpc('shift_files',{action,input:JSON.stringify(input),...(offset ? {offset,snapshot}:{})})
      assert.ok(Buffer.byteLength(JSON.stringify(row)+'\n') <= 2048)
      return row
    }
    let row = await page()
    if(!row.encoding)return row
    let body = row.text
    while(row.nextOffset!==null){
      row = await page(row.nextOffset,row.snapshot)
      assert.ok(row.ok,JSON.stringify(row))
      body += row.text
    }
    return JSON.parse(body)
  }
}
function accepted(f:Lab,id:string,source:string,dependencies:string[]=[]) {
  f.create(id,{source,dependencies})
  f.claim(id)
  f.store.finishTask(id,{verification:{ref:'proof'}},f.fence(id))
}
for(const mode of ['CLI','MCP']) {
  test(mode+' impact distinguishes file evidence, dependencies, tag guesses, unknowns and a stale retry',async t=>{
    const f=await example(t),run=await client(f,mode==='CLI')
    f.config.sourceRead={files:['rules.json']}
    f.update()
    const file=join(f.root,'rules.json')
    writeFileSync(file,JSON.stringify([{paths:['ui/*.css'],tags:['colors'],checks:['contrast'],tasks:['layout','absent']}]))
    accepted(f,'base','files: ui/main.css')
    accepted(f,'layout','checks: view')
    accepted(f,'derived','checks: responsive',['base'])
    accepted(f,'variant','tags: colors')
    accepted(f,'other','unmapped')
    const before=f.store.getTask('base')
    const q={request:randomUUID(),paths:['ui/main.css','unknown.bin'],map:'rules.json'}
    const limited=await run('impact',{...q,request:randomUUID()})
    assert.equal(limited.needsRecheck,0)
    assert.equal(limited.unknown.paths,2)
    f.config.sourceRead.files.push(...q.paths)
    f.update()
    const out=await run('impact',q)
    assert.equal(out.needsRecheck,4,JSON.stringify(out))
    assert.deepEqual(out.unknown,{paths:1,tasks:1,missing:1})
    assert.equal(out.first[0].check,'contrast')
    const detail=await run('rechecks',{scan:q.request})
    assert.deepEqual(detail.flags.map((r:{task:string;kind:string})=>[r.task,r.kind]),
      [['base','direct'],['derived','dependency'],['layout','direct'],['variant','guess']])
    assert.deepEqual(f.store.getTask('base'),before)
    const rpc=await f.mcp()
    const { TASK_OPERATION_REGISTRY }=await import('../../src/task-operations.mjs')
    const brief=mode==='CLI' ? await f.cli(['brief','--task','base'])
      : await rpc(TASK_OPERATION_REGISTRY.claim.mcp.name.replace(/tasks_claim$/,'brief'),{task:'base'})
    assert.equal(brief.needsRecheck?.scan,q.request,JSON.stringify(brief))
    assert.equal((await run('rechecks',{task:'base'})).status,'needs recheck')
    assert.equal((await run('rechecks',{task:'other'})).status,'unknown')
    unlinkSync(file)
    const again=await client(f,mode!=='CLI')
    assert.equal((await again('impact',q)).replayed,true)
    assert.equal((await run('impact',{...q,paths:['other']})).error.code,'REQUEST_CONFLICT')
    assert.equal((await run('impact',{...q,request:randomUUID()})).ok,false)
    assert.equal((await run('impact',{request:randomUUID(),paths:['../private']})).ok,false)
  })

  test(mode+' impact includes both rename endpoints, the initial tree and actual file submissions',async t=>{
    const f=await example(t),run=await client(f,mode==='CLI')
    const git=(...args:string[])=>execFileSync('git',['-c','user.name=Tester','-c','user.email=test@example.invalid',
      ...args],{cwd:f.root,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim()
    git('init','-q')
    writeFileSync(join(f.root,'old.txt'),'one')
    git('add','old.txt')
    git('commit','-qm','Initial')
    const initial=git('rev-parse','HEAD')
    renameSync(join(f.root,'old.txt'),join(f.root,'new.txt'))
    git('add','-u')
    git('add','new.txt')
    git('commit','-qm','Move')
    const commit=git('rev-parse','HEAD')
    const record = (request:string) => {
      const a=f.fence('build')
      return {task:'build',revision:a.expectedRevision,generation:a.assignmentGeneration,assignment:a.assignmentId,request}
    }
    const claim=await f.call('files','claim',{...record(randomUUID()),branch:'draft',paths:['old.txt']})
    assert.ok(claim.claim)
    assert.equal((await run('impact',{request:randomUUID(),commit})).needsRecheck,0)
    assert.ok((await f.call('files','submit',{...record(randomUUID()),claim:claim.claim,version:'v2'})).ok)
    accepted(f,'destination','files: new.txt')
    assert.equal((await run('impact',{request:randomUUID(),commit:initial})).needsRecheck,1)
    assert.equal((await run('impact',{request:randomUUID(),commit})).needsRecheck,2)
    assert.ok((await f.call('directive','publish',{id:'hold',request:randomUUID(),scope:{kind:'project'},
      text:'Hold edits',effect:'stop'})).ok)
    assert.equal((await run('impact',{request:randomUUID(),commit})).stopped,2)
    assert.equal((await run('impact',{request:randomUUID(),commit:'00000000'})).error.code,'UNKNOWN_COMMIT')
  })
}

test('Pre-labelled impact board, 210 accepted cards and 32 independent changes per interface',async t=>{
  const f=await example(t)
  const expected=Array.from({length:30},(_,i)=>({path:'data/'+i+'.txt',tasks:['asset-'+i,'page-'+i]}))
  const all=Array.from({length:210},(_,i)=>i<30?'asset-'+i:i<60?'page-'+(i-30):'control-'+i)
  const changes=[...expected,{path:'common.css',tasks:all},{path:'unknown.txt',tasks:[] as string[]}]
  for(const [index,task] of all.entries()){
    const item=index<30?', data/'+index+'.txt':''
    accepted(f,task,'files: common.css'+item+'\nchecks: smoke-'+(index%3),
      index>=30 && index<60?['asset-'+(index-30)]:[])
  }
  for(const cli of [true,false]){
    const run=await client(f,cli)
    let found=0,missed=0,extra=0
    for(const change of changes){
      const request=randomUUID()
      const out=await run('impact',{request,paths:[change.path]})
      assert.equal(out.ok,true,JSON.stringify(out))
      assert.ok(out.first.length<=3)
      if(change.path==='common.css')assert.equal(out.uncovered,0)
      if(change.path==='unknown.txt')assert.equal(out.unknown.paths,1)
      const rows=await run('rechecks',{scan:request})
      const seen=new Set<string>(rows.flags.map((r:{task:string})=>r.task))
      for(const id of change.tasks)if(seen.has(id))found++
      else missed++
      extra += [...seen].filter(id=>!change.tasks.includes(id)).length
    }
    t.diagnostic(JSON.stringify({cli,found,missed,extra}))
    assert.deepEqual({found,missed,extra},{found:270,missed:0,extra:0})
  }
})

for(const mode of ['CLI','MCP']) {
  test(mode+' impact enforces grants for root commits, literal paths, historical reads and retries',async t=>{
    const f=await example(t),run=await client(f,mode==='CLI')
    const git=(...args:string[])=>execFileSync('git',['-c','user.name=Tester','-c','user.email=test@example.invalid',
      ...args],{cwd:f.root,encoding:'utf8',stdio:'pipe'}).trim()
    const {mkdirSync}=await import('node:fs')
    for(const dir of ['public','outside'])mkdirSync(join(f.root,dir))
    const paths=['public/open.txt','public/held.txt','public/.env.test','outside/plan.txt','public/token.json']
    for(const path of paths)writeFileSync(join(f.root,path),'synthetic')
    git('init','-q')
    git('add','--',...paths)
    git('commit','-qm','Initial')
    const commit=git('rev-parse','HEAD')
    f.config.sourceRead={roots:['public'],deniedPaths:['public/held.txt']}
    f.update()
    accepted(f,'visible','files: public/open.txt')
    accepted(f,'excluded','files: public/held.txt, outside/plan.txt')
    const hidden=/held\.txt|\.env\.test|plan\.txt|token\.json/
    const scans=[{commit,request:randomUUID()},{paths,request:randomUUID()}]
    for(const q of scans) {
      const out=await run('impact',q)
      assert.equal(out.needsRecheck,1,JSON.stringify(out))
      assert.equal(out.unknown.paths,4)
      assert.doesNotMatch(JSON.stringify(out),hidden)
      const report=await run('rechecks',{scan:q.request})
      assert.equal(report.withheld,4)
      assert.equal(report.flags[0].task,'visible')
      assert.doesNotMatch(JSON.stringify(report),hidden)
      assert.equal((await run('rechecks',{task:'excluded'})).status,'unknown')
    }
    f.config.sourceRead={files:['public/held.txt']}
    f.update()
    for(const q of scans){
      assert.equal((await run('impact',q)).ok,false)
      assert.equal((await run('rechecks',{scan:q.request})).ok,false)
    }
    assert.equal((await run('rechecks',{task:'visible'})).ok,false)
    const next=await run('impact',{paths,request:randomUUID()})
    assert.equal(next.needsRecheck,1)
    assert.equal(next.first[0].task,'excluded')
    assert.equal(next.unknown.paths,4)
  })

  test(mode+' compact impact counts only displayed coverage and keeps detail access',async t=>{
    const f=await example(t),run=await client(f,mode==='CLI')
    const path='art/'+('q'.repeat(165)+'/').repeat(4)+'demo.txt'
    for(let i=0;i<6;i++)accepted(f,'tile'+i,'files: '+path)
    const q={request:randomUUID(),paths:[path]}
    for(const replayed of [false,true]) {
      const out=await run('impact',q)
      assert.equal(out.replayed,replayed)
      assert.equal(out.needsRecheck,6)
      assert.ok(out.first.length>0 && out.first.length<=3)
      assert.equal(out.uncovered,6-out.first.reduce((n:number,row:{covers:number})=>n+row.covers,0))
      assert.match(out.next,/rechecks/)
      assert.equal(out.stopped,0)
      assert.equal(out.blocked,0)
      assert.equal((await run('rechecks',{scan:out.scan})).flags.length,6)
    }
  })
}
