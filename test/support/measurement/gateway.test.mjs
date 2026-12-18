import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Pages, RESPONSE_CAP } from './gateway.mjs';

const gateway = fileURLToPath(new URL('./gateway.mjs', import.meta.url));
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const cap = result => {
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= RESPONSE_CAP);
  assert.ok(result.content.reduce((n, c) => n + Buffer.byteLength(c.text), 0) <= RESPONSE_CAP);
};
function fixture(options = {}) {
  const root = fs.mkdtempSync(path.join(process.env.MEASUREMENT_TEST_TMPDIR || os.tmpdir(), 'neutral-meter-test-'));
  const work = path.join(root, 'work'), audit = path.join(root, 'observer');
  fs.mkdirSync(work); fs.mkdirSync(audit);
  const profile = path.join(root, 'profile.json');
  fs.writeFileSync(profile, JSON.stringify({ allowedExecutables: [process.execPath], cwdRoots: [work], defaultCwd: work, auditDir: audit, ...options }));
  return { root, work, audit, profile, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}
function client(profile) {
  const proc = spawn(process.execPath, [gateway, '--profile', profile], { stdio: ['pipe', 'pipe', 'pipe'] });
  const reader = readline.createInterface({ input: proc.stdout });
  const pending = new Map(); let seq = 0, errors = '';
  proc.stderr.on('data', chunk => errors += chunk.toString());
  reader.on('line', line => { const m = JSON.parse(line); const p = pending.get(m.id); if (p) { pending.delete(m.id); clearTimeout(p.timer); p.resolve(m); } });
  const exited = new Promise(resolve => proc.once('exit', (code, signal) => resolve({ code, signal })));
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`No reply: ${method}; stderr=${errors}`)); }, 10000);
    pending.set(id, { resolve, reject, timer });
    proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  return {
    request,
    init: () => request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }),
    call: async (name, args) => { const m = await request('tools/call', { name, arguments: args }); assert.equal(m.error, undefined); cap(m.result); return m.result; },
    stop: async () => { proc.stdin.end(); await exited; assert.equal(errors, ''); },
  };
}
const records = dir => fs.readdirSync(dir).filter(n => n.endsWith('.jsonl')).flatMap(n => fs.readFileSync(path.join(dir, n), 'utf8').trim().split('\n').map(JSON.parse));
const cursorOf = result => result.content[0].text.match(/\[more cursor=([A-Za-z0-9_-]+)\]$/)?.[1];

test('Unicode plus JSON escaping fits both byte caps and reconstructs without loss', () => {
  const pages = new Pages();
  const body = ('Café ◆◆◆◆ 😀 𐐷 " \\ \u0000\u0001\t\n').repeat(1200);
  let page = pages.add(body, 'status=test', false), reconstructed = '', count = 0;
  while (true) {
    cap(page.result); count++;
    let text = page.result.content[0].text.replace(/^status=test\npage=\d+\n/, '');
    if (page.more) text = text.replace(/\n\[more cursor=[A-Za-z0-9_-]+\]$/, '');
    assert.equal(text, Buffer.from(text).toString('utf8'));
    reconstructed += text;
    if (!page.more) break;
    page = pages.get(cursorOf(page.result));
  }
  assert.equal(reconstructed, body); assert.ok(count > 3);
});

test('fresh gateway cannot replay a prior-session cursor, even using same audit directory', async () => {
  const f = fixture();
  try {
    const first = client(f.profile); await first.init();
    const initial = await first.call('execute', { executable: process.execPath, args: ['-e', 'process.stdout.write("Ø".repeat(5000))'] });
    const oldCursor = cursorOf(initial); assert.ok(oldCursor); await first.stop();
    const second = client(f.profile); await second.init();
    const result = await second.call('page', { cursor: oldCursor });
    assert.equal(result.isError, true); assert.equal(result.content[0].text, 'ERROR CURSOR_UNKNOWN');
    await second.stop();
    const sessions = records(f.audit).filter(r => r.event === 'session.close');
    assert.deepEqual(sessions.map(r => r.backend_dispatches).sort(), [0, 1]);
  } finally { f.cleanup(); }
});

test('invalid executable, cwd and arguments are measured refusals with zero dispatch', async () => {
  const f = fixture();
  try {
    const c = client(f.profile); await c.init();
    const marker = path.join(f.work, 'must-not-exist');
    const sideEffect = ['-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)},'bad')`];
    for (const args of [
      { executable: path.join(f.root, 'not-allowed'), args: sideEffect },
      { executable: process.execPath, args: sideEffect, cwd: f.audit },
      { executable: process.execPath, args: [12] }
    ]) {
      const result = await c.call('execute', args); assert.equal(result.isError, true);
      assert.ok(!JSON.stringify(result).includes(f.audit));
    }
    await c.stop(); assert.equal(fs.existsSync(marker), false);
    const r = records(f.audit); assert.equal(r.filter(x => x.event === 'tool.call').length, 3); assert.equal(r.filter(x => x.event === 'backend.dispatch').length, 0);
  } finally { f.cleanup(); }
});

test('real nonzero execution retains private request, exact streams and separate service counts across paging', async () => {
  const f = fixture();
  try {
    const c = client(f.profile); await c.init();
    await c.request('ping', {}); await c.request('tools/list', {});
    const stdout = 'exact stdout Ø 😀\n'.repeat(400), stderr = 'exact stderr\n';
    const request = { executable: process.execPath, args: ['-e', `process.stdout.write(${JSON.stringify(stdout)});process.stderr.write(${JSON.stringify(stderr)});process.exitCode=7;`] };
    let result = await c.call('execute', request);
    assert.equal(result.isError, true); assert.match(result.content[0].text, /^exit=7 /);
    let calls = 1;
    while (cursorOf(result)) { result = await c.call('page', { cursor: cursorOf(result) }); calls++; }
    await c.stop();
    const r = records(f.audit), rawNames = fs.readdirSync(f.audit).filter(n => n.endsWith('.raw.json'));
    assert.equal(rawNames.length, 1);
    const raw = JSON.parse(fs.readFileSync(path.join(f.audit, rawNames[0]), 'utf8'));
    assert.deepEqual(raw.request, { ...request, cwd: null });
    assert.equal(raw.effective_execution.cwd, fs.realpathSync(f.work));
    assert.equal(raw.effective_execution.executable, fs.realpathSync(process.execPath));
    assert.equal(Buffer.from(raw.stdout, 'base64').toString(), stdout); assert.equal(Buffer.from(raw.stderr, 'base64').toString(), stderr);
    assert.equal(raw.stdout_sha256, sha(stdout)); assert.equal(raw.stderr_sha256, sha(stderr));
    assert.equal(raw.observed.stdout, Buffer.byteLength(stdout)); assert.equal(raw.observed.stderr, Buffer.byteLength(stderr));
    assert.equal(r.filter(x => x.event === 'backend.dispatch').length, 1); assert.equal(r.filter(x => x.event === 'tool.call').length, calls);
    assert.deepEqual(r.filter(x => x.event === 'protocol.call').map(x => x.method), ['initialize', 'ping', 'tools/list']);
    const closed = r.find(x => x.event === 'session.close');
    assert.equal(closed.model_tool_calls, calls); assert.equal(closed.service_requests, 3);
    assert.deepEqual(closed.service_request_counts, { initialize: 1, ping: 1, 'tools/list': 1 });
    assert.ok(!JSON.stringify(r).includes('process.stdout.write('));
    assert.ok(r.filter(x => x.event === 'tool.result').every(x => x.delivered_serialized_bytes <= 2048));
  } finally { f.cleanup(); }
});

test('shared capture cap drains overflow; timeout terminates owned child while unrelated child stays alive', async () => {
  const f = fixture({ captureLimitBytes: 4096, timeoutMs: 2000 });
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  try {
    const c = client(f.profile); await c.init();
    const output = await c.call('execute', { executable: process.execPath, args: ['-e', 'process.stdout.write("x".repeat(20000));process.stderr.write("y".repeat(20000));'] });
    assert.match(output.content[0].text, /captured=4096 observed=40000 truncated=true/);
    const timed = await c.call('execute', { executable: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] });
    assert.equal(timed.isError, true); assert.match(timed.content[0].text, /timeout=true/);
    assert.equal(unrelated.exitCode, null); assert.equal(unrelated.signalCode, null);
    await c.stop();
    const r = records(f.audit); assert.equal(r.filter(x => x.event === 'backend.dispatch').length, 2);
    assert.equal(r.filter(x => x.event === 'backend.result' && x.timed_out).length, 1);
  } finally { unrelated.kill(); f.cleanup(); }
});
