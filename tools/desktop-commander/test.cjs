'use strict';
// node test.cjs <current.json or POSIX nomera-shift>. Never pass a project path.
// All mutable state belongs to one freshly created temporary directory.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto'),{spawnSync}=require('node:child_process');
const target=path.resolve(process.argv[2]);
const native=path.basename(target)==='nomera-shift' && process.platform!=='win32';
if(!native && path.basename(target)!=='current.json') throw Error('Expected current.json');
const dir=fs.mkdtempSync(path.join(__dirname,'owned test-'));
const root=path.join(dir,'sample project'),v=path.join(dir,'v.cjs'),node=process.execPath;
const alice=randomUUID(),bob=randomUUID();
function run(exe,args,status=0,encoding='utf8'){
  const r=spawnSync(exe,args,{cwd:dir,encoding,shell:false,
    env:{...process.env,NOMERA_SHIFT_AGENT:'Decoy',NOMERA_SHIFT_SESSION_ID:bob}});
  assert.equal(r.status,status,r.error?.message||String(r.stderr)||String(r.stdout));
  return r;
}
function call(who,args,code=0){
  const r=run(node,[v,who,who===alice?'Test A':'Test B',...args],code);
  const bytes=Buffer.byteLength(r.stdout);
  assert.ok(bytes>0 && bytes<=2048,'frame '+bytes);
  const o=JSON.parse(r.stdout);
  assert.equal(o.ok,code===0);
  return o;
}
try{
  fs.mkdirSync(root);
  const init=['init','--project',root,'--id','isolated-qa'];
  if(native)run(target,init);else run(node,[JSON.parse(fs.readFileSync(target,'utf8')).entry,...init]);
  const setup=[path.join(__dirname,'setup.cjs'),v,root,target];
  run(node,setup);
  assert.match(run(node,setup,1).stderr,/EEXIST/);
  for(const args of [[],['brief','--me'],['bad','bad','task','list'],[alice,'','task','list'],
      [alice,'A','task','list','--agent-id',bob],[alice,'A','task','list','--agent=Other'],
      [alice,'A','task','list','--project',root]]){
    assert.equal(JSON.parse(run(node,[v,...args],2).stderr).ok,false);
  }
  const criterion='A→B→Ø 🚣 "A" & $()'.repeat(240)+'!END';
  const create=['task','create','--id','toy','--title','Paper boat','--acceptance',criterion,'--request-id',randomUUID()];
  call(alice,create);
  const old=call(alice,['task','show','toy']);
  assert.equal(old.task.revision,1);
  const cli=native?[]:[JSON.parse(fs.readFileSync(target,'utf8')).entry];
  // Compare stable output on small cards. Native reads of the large card
  // intentionally generate distinct detail IDs, so test those by REF below.
  call(alice,['task','create','--id','hull','--title','Hull','--acceptance','Float','--request-id',randomUUID()]);
  for(const [args,status] of [
    [['task','show','--','hull'],0], [['brief','--me','--'],0],
    [['task','list','--limit','1','--'],0],
    [['task','show','--','--project'],1], [['task','show','--','--agent=Literal'],1],
    [['task','list','--limit','1','--limit','1'],1]
  ]){
    const direct=run(native?target:node,[...cli,'--project',root,'--agent-id',alice,'--agent','Test A',...args],status);
    const via=run(node,[v,alice,'Test A',...args],status);
    assert.equal(via.stderr,direct.stderr);
    const left=JSON.parse(direct.stdout),right=JSON.parse(via.stdout);
    if(left.detail){
      assert.notEqual(left.detail,right.detail);
      const read=ref=>call(alice,['details','show',ref]).chunk;
      assert.equal(read(left.detail),read(right.detail));
      right.detail=left.detail;
    }
    assert.deepEqual(right,left);
  }
  const frames=[];
  let body='',pages=0,offset=0;
  do{
    const args=['details','show',old.detail,'--offset',String(offset)];
    const direct=run(native?target:node,[...cli,...args,'--project',root,'--agent-id',alice,'--agent','Test A'],0,null);
    const via=run(node,[v,alice,'Test A',...args],0,null);
    assert.deepEqual(via.stdout,direct.stdout,'native page changed at offset '+offset);
    assert.ok(via.stdout.length>0 && via.stdout.length<=2048);
    frames.push(via.stdout.length);
    const p=JSON.parse(via.stdout.toString('utf8'));
    assert.equal(p.ok,true);
    assert.equal(p.detail,old.detail);assert.equal(p.offset,offset);
    body+=p.chunk;offset=p.nextOffset;
    assert.equal(Buffer.byteLength(body),offset??p.totalBytes);
    assert.ok(++pages<40);
  }while(offset!==null);
  assert.ok(JSON.stringify(JSON.parse(body)).includes(JSON.stringify(criterion)));
  const request=randomUUID(),claim=['task','claim','toy','--request-id',request,'--revision','1'];
  call(alice,claim);
  const recovered=call(alice,['request','show',request]);
  assert.ok(JSON.stringify(recovered).includes(request));
  call(alice,claim);
  const held=call(alice,['task','show','toy']).task;
  assert.equal(held.revision,2);
  assert.ok(JSON.stringify(held).includes(alice));assert.ok(!JSON.stringify(held).includes(bob));
  const denied=call(bob,['task','claim','toy','--revision','1','--request-id',randomUUID()],1);
  const bad=call(alice,['task','show','absent'],1);
  assert.equal(bad.error.code,'TASK_NOT_FOUND');
  assert.equal(call(alice,['task','show','toy']).task.revision,2);
  console.log(JSON.stringify({ok:true,pages,frames,bytes:Buffer.byteLength(body),denied:denied.error.code,platform:process.platform,node:process.version}));
}finally{fs.rmSync(dir,{recursive:true,force:true,maxRetries:3})}
