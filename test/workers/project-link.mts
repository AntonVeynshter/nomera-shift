import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { Client } from '@modelcontextprotocol/client'
import { InMemoryTransport } from '@modelcontextprotocol/server'
import { serveStdio } from '@modelcontextprotocol/server/stdio'
import { answer } from '../../src/workers/link-host.mjs'
import { linkCLI, linkServer, sshArgs } from '../../src/workers/project-link.mjs'
import { line } from '../../src/workers/link-protocol.mjs'
import { createCallerBoundServer } from '../../src/mcp-server.mjs'
import { runCLI } from '../../src/cli.mjs'
import { actor } from './fixture.mts'
import { example } from './address-fixture.mts'

type Reply = { ok: boolean } & Record<string, unknown>

async function sample(t: TestContext) {
  const f = await example(t)
  const clientDir = join(f.parent, 'client')
  mkdirSync(clientDir)
  const file = join(f.parent, 'grant.json')
  const grant = { root: f.root, project: f.p.projectId, enabled: true, access: 'work', ...f.agent }
  const permit = (overrides = {}) => writeFileSync(file, JSON.stringify({ ...grant, ...overrides }))
  const name = 'team-work'
  let fault = ''
  const send = async (target: string, frame: string) => {
    assert.equal(target, name)
    if (fault === 'offline') throw new Error('Unreachable')
    const result = line(await answer(file, frame))
    if (fault === 'lost') throw new Error('No reply')
    if (fault === 'truncated') return result.slice(0, -1)
    if (fault === 'banner') return 'greeting\n' + result
    return result
  }
  const [wire, transport] = InMemoryTransport.createLinkedPair()
  const server = await linkServer(name, grant.project, send)
  const running = await serveStdio(() => server, { transport })
  const client = new Client({ name: 'client', version: '1' }, { capabilities: {} })
  t.after(async () => { await client.close(); await running.close() })
  await client.connect(wire)
  const pkg=JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8')) as {version:string}
  assert.equal(client.getServerVersion()?.version,pkg.version)
  assert.deepEqual((await client.listTools()).tools.map(x => x.name), ['shift_link'])
  async function ask(cli: boolean, action: string, input: object = {}) {
    let result: Reply
    if (cli) result = await linkCLI([name, grant.project, action, '--input', action === 'note' ? String((input as {line:string}).line) : JSON.stringify(input)], send)
    else {
      const response = await client.callTool({ name: 'shift_link', arguments: { action, input } })
      const content = response.content as { text: string }[]
      assert.ok(Buffer.byteLength(line(response)) <= 2048)
      result = JSON.parse(content[0]!.text)
    }
    assert.ok(Buffer.byteLength(line(result)) <= 2048)
    return result
  }
  f.create('one', { role: 'developer' })
  return { ...f, ask, permit, file, grant, clientDir, fault: (value: string) => { fault = value } }
}

test('product-version agrees across local and linked initialization, CLI and both lock entries', async t => {
  const f = await sample(t) // Checks linked initialization against the root manifest.
  const read = (file:string):unknown => JSON.parse(readFileSync(new URL('../../'+file,import.meta.url),'utf8'))
  const pkg = read('package.json') as {version:string}
  const lock = read('package-lock.json') as {version:string;packages:{'':{version:string}}}
  assert.equal(lock.version,pkg.version)
  assert.equal(lock.packages[''].version,pkg.version)
  assert.equal((await f.cli(['--version'])).version,pkg.version)
  const [wire,transport]=InMemoryTransport.createLinkedPair()
  const binding={projectPath:f.root,actor:f.owner,env:{}}
  const server=createCallerBoundServer(binding)
  const running=await serveStdio(()=>server,{transport})
  const client=new Client({name:'client',version:'1'},{capabilities:{}})
  t.after(async()=>{ await client.close(); await running.close() })
  await client.connect(wire)
  assert.equal(client.getServerVersion()?.version,pkg.version)
})

function denied(out: Reply, code: string) {
  assert.equal(out.ok, false, line(out))
  assert.equal((out.error as {code: string}).code, code, line(out))
}
const take = () => ({ task: 'one', revision: 1, generation: 0, request: randomUUID() })
const report = (fence: unknown, mode = 'renew') => ({ task: 'one', fence, mode, result: 'Checked',
  evidence: 'log 43', next: 'Inspect the output', request: randomUUID() })

for (const cli of [true, false]) {
  const entry = cli ? 'CLI' : 'MCP'
  test(entry + ' linked declarations reserve files without selecting a host checkout', async t => {
    const f = await sample(t)
    t.mock.method(Date, 'now', () => f.advance(0))
    f.permit({ notes: true })
    for (const dir of ['red','blue']) {
      const cwd = join(f.root,'copies',dir)
      mkdirSync(cwd,{recursive:true})
      const git = (...args:string[]) => execFileSync('git',['-c','user.name=Tester',
        '-c','user.email=test@example.invalid',...args],{cwd,stdio:'pipe'})
      git('init','-q')
      writeFileSync(join(cwd,'same.txt'),dir)
      git('add','same.txt')
      git('commit','-qm',dir)
      writeFileSync(join(cwd,'local.txt'),'pending')
    }
    const claim = await f.ask(cli,'claim',take())
    assert.equal(claim.state,'claimed')
    const visit = () => ({task:'one',request:randomUUID()})
    denied(await f.ask(cli,'arrive',{...visit(),worktree:'copies/red'}),'LINK_INVALID_REQUEST')
    const edit = () => f.ask(cli,'note',{line:'edit xy one draft copies/red/same.txt'})
    const first = await edit()
    assert.ok(first.claim)
    assert.equal(first.worktreeStatus,'WORKTREE_REQUIRED')
    assert.deepEqual(await edit(),{...first,replayed:true})
    assert.equal((await f.ask(cli,'arrive',visit())).worktreeStatus,'WORKTREE_REQUIRED')
    assert.equal((await f.ask(cli,'report',report(claim.fence))).worktreeStatus,'WORKTREE_REQUIRED')
    f.permit({enabled:false})
    const local = await f.call('session','arrive',visit(),f.agent)
    assert.equal(local.worktreeStatus,'WORKTREE_REQUIRED')
    const scan = await f.call('files','impact',{...visit(),paths:['same.txt']})
    assert.equal(scan.error.code,'WORKTREE_REQUIRED')
    f.advance(7200000)
    const result = await f.call('session','recover',{task:'one'})
    assert.equal(result.snapshot,'unknown')
    assert.equal(result.snapshotReason,'WORKTREE_REQUIRED')
    assert.equal(result.files,undefined)
  })
  test(entry + ' short notes require explicit work access and replay the same ticket', async t => {
    const f = await sample(t)
    const note = (line: string) => f.ask(cli, 'note', { line })
    f.permit()
    denied(await note('take t1 studio render'), 'LINK_NOTES_DISABLED')
    f.permit({ access: 'read', notes: true })
    denied(await note('take t1 studio render'), 'LINK_NOTES_DISABLED')
    f.permit({ notes: true })
    f.fault('lost')
    denied(await note('take t1 studio render'), 'LINK_UNAVAILABLE')
    f.fault('')
    const saved = await note('take t1 studio render')
    assert.equal(saved.replayed, true, JSON.stringify(saved))
    assert.equal(saved.state, 'owned')
    assert.equal((await note('free t1')).released, true)
    assert.equal((await f.ask(cli,'claim',take())).state,'claimed')
    assert.ok((await note('edit e1 one draft art/logo.svg')).claim)
    assert.equal((await note('give e1 report.log Exported logo | Review colors')).state, 'released')
    assert.equal((await note('tell m1 Keep the blue cover')).ok, true)
    assert.match(JSON.stringify(await note('read m1')), /blue cover/)
    assert.equal((await note('done m1')).ok, true)
    f.permit({ enabled: false })
    denied(await note('take t2 studio render'), 'LINK_DISABLED')
  })
  test(entry + ' link keeps one host, pins the actor and rechecks every grant', async t => {
    const f = await sample(t)
    const claim = take()
    const ask = (action: string, data = {}) => f.ask(cli, action, data)
    denied(await ask('brief'), 'LINK_DISABLED')
    f.permit({ enabled: false })
    denied(await ask('brief'), 'LINK_DISABLED')
    f.permit({ project: 'another' })
    denied(await ask('brief'), 'LINK_PROJECT_CHANGED')
    f.permit({ sessionUuid: f.owner.sessionUuid })
    denied(await ask('brief'), 'LINK_DISABLED')
    f.permit({ access: 'read' })
    assert.equal((await ask('brief', { task: 'one' })).revision, 1)
    denied(await ask('claim', claim), 'LINK_READ_ONLY')
    f.permit()
    denied(await ask('claim', { ...claim, actor: f.owner }), 'INVALID_INPUT')
    denied(await ask('brief', { root: f.parent }), 'INVALID_INPUT')
    denied(await ask('publish', { text: 'Change' }), 'LINK_INVALID_REQUEST')
    const raw = { v: 1, project: f.grant.project, action: 'claim', input: claim }
    assert.equal((await answer(f.file, line({ ...raw, sessionUuid: f.owner.sessionUuid }))).ok, false)
    assert.equal((await answer(f.file, line(raw) + line(raw))).ok, false)
    assert.equal((await answer(f.file, line(raw).trim())).ok, false)
    f.config.projectId = 'changed'
    f.update()
    denied(await ask('claim', claim), 'LINK_PROJECT_CHANGED')
    f.config.projectId = f.grant.project
    f.config.storage.file = 'missing.db'
    f.update()
    denied(await ask('brief'), 'LINK_PROJECT_UNAVAILABLE')
    assert.equal(f.store.getTask('one').assignment, null)
    assert.ok(!readdirSync(f.p.privateRoot).includes('missing.db'))
    assert.deepEqual(readdirSync(f.clientDir), [])
  })
  test(entry + ' keeps the stop and next step when an instruction needs multiple pages', async t => {
    const f = await sample(t)
    f.permit()
    const text = 'Check all sections ' + '⛔'.repeat(1400)
    const id = 'detailed'
    assert.equal((await f.call('directive', 'publish', {
      id, request: randomUUID(), text, scope: { kind: 'task', id: 'one' }, effect: 'stop',
    })).ok, true)
    const before = await f.ask(cli, 'brief', { task: 'one' })
    assert.equal((before.directives as {stopped: boolean}).stopped, true)
    assert.ok('nextAction' in before && 'blocker' in before)
    let page = await f.ask(cli, 'directives', { id })
    let body = ''
    assert.equal(page.encoding, 'json-fragment')
    for (let count = 0; count < 20; count++) {
      assert.equal(page.ok, true, line(page))
      body += page.text
      if (page.nextOffset == null) break
      page = await f.ask(cli, 'directives', { id, offset: page.nextOffset, snapshot: page.snapshot })
    }
    assert.equal(JSON.parse(body).item.text, text)
    denied(await f.ask(cli, 'directives', { id, offset: 1, snapshot: '0'.repeat(64) }), 'STALE_PAGE')
  })
  test(entry + ' reads stops, keeps fences and replays lost writes across clients', async t => {
    const f = await sample(t)
    f.permit()
    const ask = (action: string, data = {}) => f.ask(cli, action, data)
    for (const fault of ['offline', 'truncated', 'banner']) {
      f.fault(fault)
      denied(await ask('brief'), 'LINK_UNAVAILABLE')
    }
    f.fault('')
    const data = { id: 'pause', request: randomUUID(), text: 'Hold', effect: 'stop', scope: { kind: 'project' } }
    assert.equal((await f.call('directive', 'publish', data)).ok, true)
    const task = { task: 'one' }
    const before = await ask('brief', task)
    assert.equal((before.directives as {stopped: boolean}).stopped, true)
    assert.equal(before.generation, 0)
    assert.equal(before.nextAction, 'Wait for the build')
    assert.ok('blocker' in before)
    assert.equal(((await ask('directives')).items as {text: string}[])[0]!.text, data.text)
    denied(await ask('claim', take()), 'DIRECTIVE_STOP')
    assert.equal((await f.call('directive', 'revoke', { id: data.id, previous: 1, reason: 'Resume',
      request: randomUUID() })).ok, true)
    assert.equal(((await ask('directives', { id: data.id })).item as {status: string}).status, 'revoked')
    denied(await ask('claim', { ...take(), revision: 2 }), 'REVISION_CONFLICT')
    const claim = take()
    f.fault('lost')
    denied(await ask('claim', claim), 'LINK_UNAVAILABLE')
    assert.equal(f.store.getTask('one').assignment.holder.sessionUuid, f.agent.sessionUuid)
    f.fault('')
    const saved = await f.ask(!cli, 'claim', claim)
    assert.equal(saved.replayed, true, line(saved))
    denied(await ask('claim', { ...claim, revision: 2 }), 'REQUEST_ID_CONFLICT')
    const visit = { ...task, request: randomUUID() }
    denied(await ask('arrive',{...visit,worktree:'copies/primary'}),'LINK_INVALID_REQUEST')
    assert.deepEqual((await ask('arrive', visit)).fence, saved.fence)
    assert.equal((await ask('arrive', visit)).replayed, true)
    const update = report(saved.fence)
    f.permit({ access: 'read' })
    denied(await ask('report', update), 'LINK_READ_ONLY')
    f.permit({ ...actor() })
    denied(await ask('report', update), 'NOT_HOLDER')
    f.permit()
    f.fault('truncated')
    denied(await ask('report', update), 'LINK_UNAVAILABLE')
    f.fault('')
    const after = await f.ask(!cli, 'report', update)
    assert.equal(after.replayed, true, line(after))
    assert.equal(f.store.getTask('one').assignment.progress, update.result)
    denied(await ask('report', { ...update, result: 'Different' }), 'REQUEST_CONFLICT')
    denied(await ask('report', report(saved.fence)), 'RENEWAL_CONFLICT')
    assert.equal((await ask('brief', task)).nextAction, update.next)
    const leave = report(after.fence, 'release')
    assert.equal((await ask('report', leave)).state, 'released')
    assert.equal((await ask('report', leave)).replayed, true)
    assert.equal(f.store.getTask('one').assignment, null)
    const edits = f.store.events({ limit: 20 }).items.filter((event: {taskId: string}) => event.taskId === 'one')
    assert.equal(edits.length, 3) // Create, claim and release. A renewal has no new event.
    f.permit({ enabled: false })
    denied(await ask('claim', claim), 'LINK_DISABLED')
    assert.deepEqual(readdirSync(f.clientDir), [])
  })
}

test('A missing local project directs the caller to the owner without initialization', async t => {
  const f = await sample(t)
  const result = await runCLI(['brief'], { cwd: f.clientDir, env: {} })
  assert.ok(result)
  const data = JSON.parse(result.output)
  assert.equal(data.error.code, 'PROJECT_NOT_FOUND')
  assert.match(data.error.message, /--project PATH.*link ALIAS PROJECT brief/)
  assert.equal(result.output.trim().split('\n').length, 1)
  assert.deepEqual(readdirSync(f.clientDir), [])
  for (const bad of ['-x', 'alias name', 'work;exit', 'user@host']) assert.throws(() => sshArgs(bad))
  assert.ok(sshArgs('work').includes('BatchMode=yes'))
  assert.ok(sshArgs('work').includes('StrictHostKeyChecking=yes'))
  assert.deepEqual(sshArgs('work').slice(-2), ['work', 'shift-link-v1'])
})

for(const cli of [true,false]){
  test((cli?'CLI':'MCP')+' requires local confirmation for a legacy inferred checkout after upgrade',async t=>{
    const f=await sample(t)
    t.mock.method(Date,'now',()=>f.advance(0))
    f.config.fileClaims={nonMergeable:['**/*.layout']}
    f.update()
    f.permit({notes:true})
    const task='one'
    const peer=await f.mcp(),holder=await f.mcp(f.agent)
    const local=(scope:string,action:string,data:object,asHolder=false)=>{
      const input=JSON.stringify(data)
      return cli?f.cli([scope,action,'--input',input],asHolder?f.agent:f.owner)
        :(asHolder?holder:peer)('shift_'+scope,{action,input})
    }
    for(const copy of ['red','blue']){
      const cwd=join(f.root,copy)
      mkdirSync(cwd)
      const git=(...args:string[])=>execFileSync('git',['-c','user.name=Tester',
        '-c','user.email=test@example.invalid',...args],{cwd,stdio:'pipe'})
      git('init','-q')
      writeFileSync(join(cwd,'page.layout'),copy)
      git('add','page.layout')
      git('commit','-qm',copy)
    }
    assert.equal((await f.ask(cli,'claim',take())).state,'claimed')
    assert.ok((await f.ask(cli,'note',{line:'edit z7 one layout red/page.layout'})).claim)
    // Recreate the two metadata values written by the old host before any local selection.
    const { DatabaseSync }=await import('node:sqlite')
    const { sha }=await import('../../src/workers/core.mjs')
    const db=new DatabaseSync(f.p.dbPath)
    try {
      const fence=f.fence(task,f.agent)
      const pin={path:'red',assignment:fence.assignmentId,generation:fence.assignmentGeneration,explicit:false}
      const legacy=db.prepare("UPDATE meta SET value=json_remove(value,'$.localPaths') WHERE key=?")
      assert.equal(legacy.run('shift.file.'+task).changes,1)
      db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES (?,?)').run('shift.checkout.'+sha(task),JSON.stringify(pin))
    } finally { db.close() }
    for(const copy of ['red','blue'])writeFileSync(join(f.root,copy,'after.txt'),copy)
    const visit={task,request:randomUUID()}
    const impact=()=>local('files','impact',{task,request:randomUUID(),paths:['page.layout']})
    const first=await f.ask(cli,'arrive',visit)
    assert.equal(first.worktreeStatus,'WORKTREE_REQUIRED')
    assert.deepEqual(await f.ask(cli,'arrive',visit),{...first,replayed:true})
    assert.equal((await impact()).error.code,'WORKTREE_REQUIRED')
    const observed=new DatabaseSync(f.p.dbPath,{readOnly:true})
    try {
      assert.equal(observed.prepare('SELECT value FROM meta WHERE key=?').get('shift.worktree.'+sha(task)),undefined)
    } finally { observed.close() }
    const clash=cli?await f.cli(['session','note','--input','edit clash build second red/page.layout'])
      :await peer('shift_session',{action:'note',input:'edit clash build second red/page.layout'})
    assert.equal(clash.error.code,'FILE_BUSY')
    assert.equal((await local('session','arrive',{...visit,request:randomUUID(),worktree:'blue'},true)).ok,true)
    assert.equal((await impact()).worktree,'blue')
    assert.equal((await f.ask(cli,'arrive',visit)).worktreeStatus,'WORKTREE_REQUIRED')
    assert.equal((await f.ask(cli,'arrive',{task,request:randomUUID()})).worktreeStatus,undefined)
    f.advance(7200000)
    const result=await local('session','recover',{task})
    assert.equal(result.worktree,join(f.root,'blue'))
    assert.deepEqual(result.files.map((item:{path:string})=>item.path),['after.txt'])
  })
}
