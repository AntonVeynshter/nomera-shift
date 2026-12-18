import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { runGameCommand } from '../src/game.mjs';
import { runCLI } from '../src/cli.mjs';

const UID = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const actor = { sessionUuid: UID, name: 'fixture-agent' };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';

function source(tag = 'first') {
  return `import fs from 'node:fs';
export const gameProviderApiVersion = 1;
export async function createGameProvider({configuration:c}) {
  const clean=(operation,a)=>{
    if(!a || typeof a!=='object' || Array.isArray(a) || Object.keys(a).some(k=>!['agentId','sessionId','action','forward','durationMs'].includes(k)))
      throw Object.assign(new Error('private-validation-text'),{code:'GAME_ARGUMENTS_INVALID'});
    if(operation==='input' && (a.action!=='move'||![-1,1].includes(a.forward)))
      throw Object.assign(new Error('private-validation-text'),{code:'GAME_ARGUMENTS_INVALID'});
    if(c.replaceProfile)fs.writeFileSync(c.profileFile,JSON.stringify(c.replaceProfile));
    return {...a, ...(a.agentId?{agentId:a.agentId.toLowerCase()}:{}), ...(operation==='input'?{durationMs:a.durationMs??250}:{})};
  };
  return {
    parse(operation,argv) {
      const o={}; const map={'--session-id':'sessionId','--agent-id':'agentId','--action':'action','--forward':'forward','--duration-ms':'durationMs'};
      for(let i=0;i<argv.length;i+=2){
        const k=map[argv[i]];
        if(!k||argv[i+1]===undefined||Object.hasOwn(o,k))throw Object.assign(new Error('private-option'),{code:'GAME_ARGUMENTS_INVALID'});
        o[k]=['forward','durationMs'].includes(k)?Number(argv[i+1]):argv[i+1];
      }
      return clean(operation,o);
    },
    validate:clean,
    describe(){return [{operation:'input',description:'fixture',inputSchema:{type:'object'}}];},
    async execute(operation,args){
      fs.appendFileSync(c.log,JSON.stringify({operation,args,tag:'${tag}'})+'\\n');
      if(c.error)throw Object.assign(new Error('SECRET_DO_NOT_PRINT'),c.error);
      if(c.invalid)return {text:undefined,code:0};
      return {text:c.long?'Æ'.repeat(6000):'fixture result',code:0,
        structuredContent:{sessionId:args.sessionId??'fixture-session',tag:'${tag}',...(c.long?{payload:'Ð'.repeat(7000)}:{})},
        ...(c.image?{content:[{type:'image',mimeType:'image/png',data:c.image}]}:{})};
    }
  };
}
`;
}

function fixture(t, options = {}) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.mkdtempSync(path.join(parent, 'shift-game-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const module = path.join(root, 'provider.mjs');
  fs.writeFileSync(module, source());
  const log = path.join(root, 'calls.jsonl');
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = {
    schemaVersion: 1, projectId: 'game-test',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'absent-helper.exe') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
    game: { adapter: 'module', module: 'provider.mjs', sha256: hash(fs.readFileSync(module)),
      operations: ['builds','status','start','attach','observe','snapshot','input','focus','ping','capture','logs','memory','stop','close-abandoned'],
      configuration: { log, ...options } },
  };
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(profile));
  save();
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  return { root, module, log, profile, profileFile, save, calls };
}
const request = { sessionId: 'exact-session-17', agentId: UID, action: 'move', forward: 1 };
const cliInput = root => ['--project',root,'game','input','--session-id','exact-session-17','--agent-id',UID,'--action','move','--forward','1'];

test('API and CLI preserve normalized request, identity, defaults and single dispatch', async t => {
  const f=fixture(t);
  const api=await runGameCommand(f.root,'input',request,{actor});
  assert.equal(api.value.result.sessionId, request.sessionId);
  const cli=await runCLI(cliInput(f.root),{env:{}});
  assert.equal(cli.exitCode,0,cli.output);
  const calls=f.calls();
  assert.equal(calls.length,2);
  assert.deepEqual(calls[0],calls[1]);
  assert.equal(calls[0].args.durationMs,250);
  assert.equal(fs.existsSync(path.join(f.root,'.nomera-shift','coordination.sqlite')),false);
});

test('bad input, unrelated flags and actor mismatch execute nothing',async t=>{
  const f=fixture(t);
  for(const args of [{...request,forward:0},{...request,bogus:true},{...request,config:{}},{...request,env:{}},{...request,agentId:OTHER}]) {
    await assert.rejects(runGameCommand(f.root,'input',args,{actor}),e=>['GAME_ARGUMENTS_INVALID','GAME_ACTOR_MISMATCH'].includes(e.code)&&e.details.providerCalled===false);
  }
  for(const extra of [['--module','x'],['--config','x'],['--root','x'],['--env','x'],['--actor','x'],['--action','move']]){
    const cli=await runCLI([...cliInput(f.root),...extra],{env:{}});
    assert.equal(cli.exitCode,1);
  }
  assert.equal(f.calls().length,0);
});

test('module pin mismatch refuses before any provider execution',async t=>{
  const f=fixture(t); f.profile.game.sha256='0'.repeat(64);f.save();
  await assert.rejects(runGameCommand(f.root,'builds'),e=>e.code==='GAME_PROVIDER_CHANGED'&&!e.details.providerCalled);
  assert.equal(f.calls().length,0);
});

test('game profile revocation is immediate between calls',async t=>{
  const f=fixture(t);
  await runGameCommand(f.root,'status');
  f.profile.game.operations=[];f.save();
  await assert.rejects(runGameCommand(f.root,'status'),e=>e.code==='GAME_OPERATION_NOT_ALLOWED'&&!e.details.providerCalled);
  assert.equal(f.calls().length,1);
});

test('a profile replaced during validation blocks dispatch',async t=>{
  const f=fixture(t);
  const replacement=structuredClone(f.profile); replacement.game.operations=[];
  f.profile.game.configuration.profileFile=f.profileFile;
  f.profile.game.configuration.replaceProfile=replacement;f.save();
  await assert.rejects(runGameCommand(f.root,'input',request,{actor}),e=>e.code==='GAME_PROFILE_CHANGED'&&!e.details.providerCalled);
  assert.equal(f.calls().length,0);
});

test('new module digest in the same process does not use a stale entry export',async t=>{
  const f=fixture(t);
  assert.equal((await runGameCommand(f.root,'status')).value.result.tag,'first');
  fs.writeFileSync(f.module,source('second'));
  f.profile.game.sha256=hash(fs.readFileSync(f.module));f.save();
  assert.equal((await runGameCommand(f.root,'status')).value.result.tag,'second');
  assert.deepEqual(f.calls().map(x=>x.tag),['first','second']);
});

test('typed native refusals survive without raw error disclosure or retry',async t=>{
  for(const code of ['GAME_NATIVE_BUSY','LIVE_GAME_SESSION_OWNED','GAME_PROCESS_CHANGED']){
    const f=fixture(t,{error:{code}});
    const cli=await runCLI(cliInput(f.root),{env:{}});
    const result=JSON.parse(cli.output);
    assert.equal(result.error.code,code);
    assert.equal(result.retryOperation,false);
    assert.equal(result.providerCalled,true);
    assert.equal(cli.output.includes('SECRET_DO_NOT_PRINT'),false);
    assert.equal(f.calls().length,1);
  }
});

test('unknown mutation preserves useful diagnostics and executes once',async t=>{
  const f=fixture(t,{error:{code:'MUTATION_COMPLETION_UNKNOWN',phase:'post-observation',dispatchResultReceived:true,originalCode:'GAME_COMMAND_TIMEOUT'}});
  const cli=await runCLI(cliInput(f.root),{env:{}});
  const result=JSON.parse(cli.output);
  assert.equal(result.error.code,'MUTATION_COMPLETION_UNKNOWN');
  assert.equal(result.phase,'post-observation');
  assert.equal(result.dispatchResultReceived,true);
  assert.equal(result.originalCode,'GAME_COMMAND_TIMEOUT');
  assert.equal(result.retryOperation,false);
  assert.equal(f.calls().length,1);
});

test('malformed provider result after execution is not reported as no dispatch',async t=>{
  const f=fixture(t,{invalid:true});
  const cli=await runCLI(cliInput(f.root),{env:{}});
  const result=JSON.parse(cli.output);
  assert.equal(result.error.code,'GAME_PROVIDER_RESULT_INVALID');
  assert.equal(result.providerCalled,true);
  assert.equal(result.retryOperation,false);
  assert.equal(f.calls().length,1);
});

test('large Unicode output uses recoverable details and keeps images out of CLI JSON',async t=>{
  const f=fixture(t,{long:true,image:png});
  const cli=await runCLI(cliInput(f.root),{env:{}});
  assert.equal(cli.exitCode,0,cli.output);
  assert.ok(Buffer.byteLength(cli.output)<=2048);
  assert.equal(cli.output.includes(png),false);
  assert.equal(cli.content[0].data,png);
  const summary=JSON.parse(cli.output);
  assert.ok(summary.detail,cli.output);
  const detail=await runCLI(['game','details',summary.detail,'--project',f.root],{env:{}});
  assert.equal(detail.exitCode,0,detail.output);
  assert.ok(Buffer.byteLength(detail.output)<=2048);
  assert.equal(f.calls().length,1);
  assert.equal(fs.existsSync(path.join(f.root,'.nomera-shift','coordination.sqlite')),false);
});

test('failure writing output details never repeats a completed provider call',async t=>{
  const f=fixture(t,{long:true});
  fs.writeFileSync(path.join(f.root,'.nomera-shift','details'),'block directory');
  const cli=await runCLI(cliInput(f.root),{env:{}});
  const result=JSON.parse(cli.output);
  assert.equal(result.error.code,'GAME_RESULT_OUTPUT_FAILED');
  assert.equal(result.providerCalled,true);
  assert.equal(result.operationOutcome,'provider-returned-output-unavailable');
  assert.equal(result.retryOperation,false);
  assert.equal(f.calls().length,1);
});

test('module root directory junction is refused before execution',async t=>{
  const f=fixture(t);
  const packageDir=path.join(f.root,'package');fs.mkdirSync(packageDir);
  fs.renameSync(f.module,path.join(packageDir,'provider.mjs'));
  const linked=path.join(f.root,'linked');
  fs.symlinkSync(packageDir,linked,process.platform==='win32'?'junction':'dir');
  f.profile.game.module=path.join('linked','provider.mjs');f.save();
  await assert.rejects(runGameCommand(f.root,'status'),e=>e.code==='SYMLINK_PATH_REFUSED'&&!e.details.providerCalled);
  assert.equal(f.calls().length,0);
});

test('help needs no project and globals before or after game route correctly',async t=>{
  const f=fixture(t);
  const help=await runCLI(['game','--help'],{cwd:f.root,env:{}});
  assert.equal(help.exitCode,0);
  assert.equal(JSON.parse(help.output).kind,'game-help');
  const before=await runCLI(['--project',f.root,'game','status'],{env:{}});
  const after=await runCLI(['game','status','--project',f.root],{env:{}});
  assert.equal(before.exitCode,0,before.output);
  assert.equal(after.exitCode,0,after.output);
  const wrong=await runCLI(['game','status','--','--project',f.root],{env:{}});
  assert.equal(wrong.exitCode,1);
  const standard=await runCLI(['--help'],{env:{}});
  assert.equal(standard.exitCode,0);
  assert.equal(f.calls().length,2);
});

test('capabilities reveal configured support without invoking native execution',async t=>{
  const f=fixture(t);
  const result=await runCLI(['game','capabilities','--project',f.root],{env:{}});
  assert.equal(result.exitCode,0,result.output);
  assert.equal(JSON.parse(result.output).kind,'game-capabilities');
  assert.equal(f.calls().length,0);
  assert.equal(fs.existsSync(path.join(f.root,'.nomera-shift','coordination.sqlite')),false);
});

test('version flag before or after a state operation cannot execute it', async t => {
  const f=fixture(t);
  for(const args of [
    [...cliInput(f.root),'--version'],
    ['--version',...cliInput(f.root)],
    ['game','start','--version','--profile','fixture','--agent-id',UID,'--project',f.root],
  ]) {
    const result=await runCLI(args,{env:{}});
    assert.equal(result.exitCode,0,result.output);
    assert.ok(JSON.parse(result.output).version);
  }
  assert.equal(f.calls().length,0);
});

test('long result short projection retains whole session identity and details', async t => {
  const f=fixture(t,{long:true});
  const result=await runCLI(cliInput(f.root),{env:{}});
  const short=JSON.parse(result.output);
  assert.equal(result.exitCode,0,result.output);
  assert.equal(short.sessionId,request.sessionId);
  assert.equal(short.operation,'input');
  assert.match(short.detail,/^details:/);
  assert.ok(Buffer.byteLength(result.output)<=2048);
  assert.equal(f.calls().length,1);
});

test('filtered capabilities describe one operation without game execution', async t => {
  const f=fixture(t);
  const result=await runCLI(['game','capabilities','--operation','input','--project',f.root],{env:{}});
  assert.equal(result.exitCode,0,result.output);
  const bad=await runCLI(['game','capabilities','--operation','shell','--project',f.root],{env:{}});
  assert.equal(bad.exitCode,1);
  assert.equal(f.calls().length,0);
});
