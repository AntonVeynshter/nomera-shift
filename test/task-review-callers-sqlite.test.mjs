import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { runCLI } from '../src/cli.mjs';
import { createCallerBoundServer, createReadOnlyServer } from '../src/mcp-server.mjs';
import { normalizeTaskOperationCLI, normalizeTaskOperationMCP, dispatchTaskOperation } from '../src/task-operations.mjs';

const A={sessionUuid:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',name:'Acceptance holder'};
const B={sessionUuid:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',name:'Independent reviewer'};
const C={sessionUuid:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',name:'Requirement author'};
const sha=value=>createHash('sha256').update(value).digest('hex');
const name=action=>'shift_tasks_'+action.replaceAll('-','_');
const fence=task=>({assignmentId:task.assignment?.id??null,assignmentGeneration:task.assignmentGeneration});
const context=(actor,task)=>({actor,requestId:randomUUID(),...(task?{expectedRevision:task.revision,...fence(task)}:{})});
const input=(task,fields)=>({taskId:task.id,requestId:randomUUID(),expectedRevision:task.revision,...fields});

function fixture(t){
  const root=fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(),'shift-acceptance-three-')));
  const profile=initializeProject(root,{id:'acceptance-three'});
  const settings=taskStoreOptions(profile), cleanup=[];
  const store=openStore({...settings,initialize:true,authorize:()=>true});
  const content='The exact agreed source artifact.\n', report='The independently read result and its rationale.\n';
  fs.writeFileSync(path.join(root,'artifact.txt'),content);
  fs.writeFileSync(path.join(root,'review.txt'),report);
  const policy=changes=>{
    const file=path.join(root,'.nomera-shift','profile.json'), data=JSON.parse(fs.readFileSync(file,'utf8'));
    data.acceptance={...data.acceptance,...changes};
    fs.writeFileSync(file,JSON.stringify(data)+'\n');
  };
  policy({technicalAcceptance:'current-holder',manualReviewerSessionIds:[A.sessionUuid,B.sessionUuid],authorSessionIds:[C.sessionUuid]});
  const create=(manual=false,requiresAuthorAcceptance=false)=>{
    const criterion=manual?{type:'manual',description:'Read the exact declared subject.',independentReview:{
      authors:[A.sessionUuid],subject:{ref:'artifact.txt',sha256:sha(content),revision:'reviewed-source-1'},
    }}:{type:'sha256',description:'Compare the agreed bytes.',artifact:'artifact.txt',expectedSha256:sha(content)};
    const taskId=randomUUID();
    store.createTask({id:taskId,title:'Actual acceptance control',
      acceptance:{criterion,requiresAuthorAcceptance}},context(A));
    const task=store.getTask(taskId);
    store.claimTask(taskId,{},context(A,task));
    return store.getTask(taskId);
  };
  t.after(async()=>{
    for(const close of cleanup.reverse())await close();
    store.close();
    fs.rmSync(root,{recursive:true,force:true});
  });
  return {root,settings,store,cleanup,content,report,policy,create};
}
async function bounded(promise){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Acceptance MCP fixture timed out')),5000);})]);}
  finally{clearTimeout(timer);}
}
async function connect(f,actor,era,extra={},readonly=false){
  const server=readonly?createReadOnlyServer({projectPath:f.root,env:{}}):
    createCallerBoundServer({projectPath:f.root,actor,env:{NOMERA_SHIFT_SESSION_ID:C.sessionUuid},...extra});
  const [wire,serverWire]=InMemoryTransport.createLinkedPair(), frames=[];
  const reply=serverWire.send.bind(serverWire);
  serverWire.send=(...args)=>{frames.push(structuredClone(args[0]));return reply(...args);};
  const client=new Client({name:'acceptance-three-test',version:'1'},{capabilities:{},
    ...(era==='modern'?{versionNegotiation:{mode:{pin:'2026-07-28'}}}:{})});
  const serving=await serveStdio(()=>server,{transport:serverWire});
  f.cleanup.push(async()=>{
    try{await bounded(client.close());}
    finally{try{await bounded(serving.close());}finally{try{await wire.close();}finally{await serverWire.close();}}}
  });
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(),era);
  return {client,async call(action,args){
    await bounded(client.callTool({name:name(action),arguments:args}));
    const frame=frames.findLast(value=>value.result?.content);
    assert.ok(frame?.result?.content);
    assert.ok(Buffer.byteLength(JSON.stringify(frame)+'\n')<=2048,JSON.stringify(frame));
    return JSON.parse(frame.result.content[0].text);
  }};
}
async function cli(f,action,args,actor=A){
  const command=['task',action,args.taskId,'--project',f.root,'--agent-id',actor.sessionUuid,'--agent',actor.name];
  const names={requestId:'request-id',expectedRevision:'revision',assignmentId:'assignment',assignmentGeneration:'generation'};
  for(const [key,value]of Object.entries(args)){
    if(key==='taskId')continue;
    assert.notEqual(value,null,'These legacy CLI controls use an assigned fence or omit it.');
    command.push('--'+(names[key]??key),String(value));
  }
  const response=await runCLI(command,{cwd:f.root,env:{}});
  assert.ok(Buffer.byteLength(response.output)<=2048,response.output);
  return {...JSON.parse(response.output),exitCode:response.exitCode};
}
async function proof(f,task){
  const result=await cli(f,'verify',{taskId:task.id});
  assert.equal(result.ok,true,JSON.stringify(result));
  assert.match(result.verificationRef,/^verification:/);
  return result.verificationRef;
}
test('acceptance DTOs map literal CLI/MCP operands to unchanged Store contracts and preserve historical absence',()=>{
  const base={taskId:'task-1',requestId:'request-1',expectedRevision:7};
  const examples=[
    ['review',{...base,assignmentId:null,decision:'accepted',artifact:'review.txt',reason:'Read the source.'},'reviewTask',{decision:'accepted',artifactRef:'review.txt',rationale:'Read the source.'}],
  ];
  for(const [action,operand,method,domain]of examples){
    const normalized=normalizeTaskOperationMCP(name(action),operand);
    const flags={'request-id':base.requestId,revision:'7'};
    for(const [key,value]of Object.entries(operand)){
      if(['taskId','requestId','expectedRevision'].includes(key))continue;
      if(key==='assignmentId'){if(value===null)flags.unassigned=true;else flags.assignment=value;}
      else flags[key]=String(value);
    }
    assert.deepEqual(normalizeTaskOperationCLI({positional:['task',action,base.taskId],flags}),normalized);
    let calls=0;
    const store={[method](id,data,ctx,options){
      calls++;assert.equal(id,base.taskId);assert.deepEqual(data,domain);
      assert.equal(ctx.actor,A);assert.equal(Object.hasOwn(ctx,'assignmentGeneration'),false);
      assert.equal(Object.hasOwn(ctx,'assignmentId'),Object.hasOwn(operand,'assignmentId'));
      assert.deepEqual(options,{includeOutcome:true});return 'actual-service-result';
    }};
    assert.equal(dispatchTaskOperation(store,normalized,A,{includeOutcome:true}),'actual-service-result');assert.equal(calls,1);
    for(const extra of [{actor:B},{project:'other'},{decision:'maybe'},{assignmentGeneration:0,assignmentId:undefined}]){
      assert.throws(()=>normalizeTaskOperationMCP(name(action),{...operand,...extra}),error=>error.code==='TASK_OPERATION_INPUT_INVALID');
    }
  }
});

for(const era of ['legacy','modern']){
  test('MCP review pins the actual report and independent subject, preserving CLI presentation and revoked-policy replay: '+era,
    {timeout:15000},async t=>{
      const f=fixture(t), task=f.create(true);
      const args=input(task,{...fence(task),decision:'accepted',artifact:'review.txt',reason:'Read the agreed source and exercised the result.'});
      const reviewer=await connect(f,B,era), author=await connect(f,A,era);
      const before=f.store.events({limit:1000}).items;
      assert.equal((await author.call('review',args)).error.code,'REVIEW_AUTHOR_CONFLICT');
      fs.writeFileSync(path.join(f.root,'artifact.txt'),'A different subject.\n');
      assert.equal((await reviewer.call('review',args)).ok,false);
      assert.deepEqual(f.store.events({limit:1000}).items,before);
      fs.writeFileSync(path.join(f.root,'artifact.txt'),f.content);
      const result=await reviewer.call('review',args);
      assert.equal(result.ok,true,JSON.stringify(result));
      const actual=f.store.getTask(task.id).currentTechnicalReview;
      assert.equal(actual.artifact.sha256,sha(f.report));
      assert.equal(actual.subject.sha256,sha(f.content));
      assert.equal(actual.reviewer.sessionUuid,B.sessionUuid);
      const replay=await cli(f,'review',args,B);
      assert.equal(replay.ok,true,JSON.stringify(replay));assert.equal(replay.replayed,true);
      assert.equal(replay.reviewRef,actual.ref);assert.equal(replay.reviewDecision,'accepted');
      f.policy({manualReviewerSessionIds:[]});
      assert.equal((await reviewer.call('review',args)).replayed,true);
      const current=f.store.getTask(task.id), finish=input(current,{...fence(current),verification:{ref:actual.ref}});
      assert.equal((await author.call('finish',finish)).ok,false);
      assert.equal(f.store.getRequest(finish.requestId),null);
      f.policy({manualReviewerSessionIds:[A.sessionUuid,B.sessionUuid]});
      assert.equal((await author.call('finish',finish)).ok,true);
      assert.equal(f.store.getTask(task.id).state,'completed');
    });

  test('MCP acceptance catalogue is caller-bound and refuses substitutions before effects: '+era,{timeout:15000},async t=>{
    const f=fixture(t), task=f.create(), readonly=await connect(f,A,era,{},true), bound=await connect(f,A,era);
    const descriptors=[];
    let cursor;
    do{const page=await bounded(bound.client.listTools(cursor===undefined?{}:{cursor}));descriptors.push(...page.tools);cursor=page.nextCursor;}while(cursor!==undefined);
    const before=f.store.events({limit:1000}).items;
    const rows=[
      ['review',input(task,{...fence(task),decision:'accepted',artifact:'review.txt',reason:'Read it.'})],
    ];
    for(const [action,args]of rows){
      const descriptor=descriptors.find(value=>value.name===name(action));
      assert.ok(descriptor);assert.equal(descriptor.annotations.readOnlyHint,false);assert.equal(descriptor.inputSchema.additionalProperties,false);
      assert.equal((await readonly.call(action,args)).error.code,'MCP_TOOL_NOT_FOUND');
      for(const extra of [{actor:C},{project:f.root},{env:{NOMERA_SHIFT_SESSION_ID:C.sessionUuid}}]){
        assert.equal((await bound.call(action,{...args,...extra})).ok,false);
        assert.equal(f.store.getRequest(args.requestId),null);
      }
    }
    assert.deepEqual(f.store.events({limit:1000}).items,before);
  });

  for(const action of ['review'])test('MCP '+action+' retains a real committed receipt after Store close failure: '+era,
    {timeout:15000},async t=>{
      const f=fixture(t);
      let task,args,actor;
      task=f.create(true);args=input(task,{...fence(task),decision:'accepted',artifact:'review.txt',reason:'Read the exact subject.'});actor=B;
      let closes=0;
      const session=await connect(f,actor,era,{taskStore:options=>{
        const store=openStore(options), close=store.close.bind(store);
        store.close=()=>{closes++;close();throw new Error('injected close failure after the real commit');};
        return store;
      }});
      const before=f.store.events({limit:1000}).items.length;
      const failed=await session.call(action,args);
      assert.equal(failed.ok,false);assert.equal(failed.error.code,'STORE_CLOSE_FAILED');
      assert.equal(failed.committed,true);assert.equal(failed.requestId,args.requestId);assert.equal(closes,1);
      const receipt=f.store.getRequest(args.requestId);
      assert.ok(receipt);assert.equal(failed.eventSeq,receipt.result.eventSeq);
      const recovered=await connect(f,actor,era);
      assert.equal((await recovered.call(action,args)).replayed,true);
      assert.equal(f.store.events({limit:1000}).items.length,before+1);
    });
}
