// Runtime regression controls for the native observer's original M12 context.
// Own temporary profile/descriptor and a real loopback observer; no game or task Store.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { runGameObserver } from '../src/game-observer.mjs';
import { runCLI } from '../src/cli.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const OWNER = '11111111-1111-4111-8111-111111111111';
const SESSION = '22222222-2222-4222-8222-222222222222';
const CALLER = '33333333-3333-4333-8333-333333333333';
const actor = { sessionUuid: CALLER, name: 'observer-context-fixture' };
const TOKEN = 'c'.repeat(64);
const control = { timeout: 10000, concurrency: false };

function clock() {
  let now = 0;
  const base = createExecutionContext({ deadlineMs: 1000 }, { now: () => now });
  const state = { checks: 0, expire() { now = 1000; },
    get expired() { return now >= 1000; } };
  const operationContext = { remainingMs() {
    assert.equal(this, operationContext, 'use the original context port');
    state.checks++;
    return base.remainingMs();
  } };
  return { ...state, operationContext, expire: state.expire,
    get checks() { return state.checks; }, get expired() { return state.expired; } };
}

async function fixture(t, respond) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-observer-context-')));
  for (const directory of ['.nomera-shift', 'artifacts', 'descriptors']) {
    fs.mkdirSync(path.join(root, directory));
  }
  const descriptorFile = path.join(root, 'descriptors', 'local.observer.json');
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const sockets = new Set(), timers = new Set(), requests = [];
  const state = { requests, closedResponses: 0, fallbackReplies: 0 };
  const reply = { ok: true, value: 0, retained: false, missing: null };
  const server = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += chunk; });
    response.once('close', () => { state.closedResponses++; });
    request.on('end', () => {
      const recorded = { method: request.method, url: request.url,
        authorization: request.headers.authorization, body: JSON.parse(body) };
      requests.push(recorded);
      if (respond) respond(request, response, state, later);
      else {
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(reply));
      }
    });
  });
  function later(work, milliseconds = 2200) {
    const timer = setTimeout(() => { timers.delete(timer); work(); }, milliseconds);
    timers.add(timer);
  }
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    assert.equal(server.listening, false);
    fs.rmSync(root, { recursive: true, force: true });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const expectedSession = { pid: 12345, owner: OWNER, label: 'local-context', sessionId: SESSION };
  const descriptor = { version: 2, role: 'observer', readOnly: true, ...expectedSession,
    port: server.address().port, token: TOKEN, host: '127.0.0.1', endpoint: '/observe',
    createdUTC: new Date().toISOString(), expiresUTC: new Date(Date.now() + 60000).toISOString() };
  fs.writeFileSync(descriptorFile, JSON.stringify(descriptor));
  fs.writeFileSync(profileFile, JSON.stringify({
    schemaVersion: 1, projectId: 'observer-context',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'absent-helper.exe') },
    artifactRoots: ['artifacts'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: {}, game: { observer: { protocol: 'ordinary-v2', descriptorFile,
      allowedRoots: [path.dirname(descriptorFile)], expectedSession,
      commands: ['story_state'], timeoutMs: 5000 } },
  }));
  return { root, descriptorFile, profileFile, state, reply, expectedSession,
    noTaskStore() { assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false); } };
}

// Each wrapper performs the real syscall. Expiry is injected only after the
// selected real operation; cleanup below does not count as product cleanup.
async function withIO(f, budget, after, work) {
  const saved = new Map(), opened = new Map();
  const state = { events: [], late: [], opened: [], closed: [], leaked: [], triggered: false };
  const owned = value => {
    if (typeof value !== 'string') return false;
    const resolved = path.resolve(value);
    return resolved === f.root || resolved.startsWith(f.root + path.sep) ||
      f.root.startsWith(resolved.endsWith(path.sep) ? resolved : resolved + path.sep);
  };
  const around = (name, original, receiver, args) => {
    const file = typeof args[0] === 'number' ? opened.get(args[0]) : args[0];
    const relevant = owned(file);
    const event = { name, file, fd: typeof args[0] === 'number' ? args[0] : undefined };
    if (relevant) {
      state.events.push(event);
      if (budget.expired && name !== 'closeSync') state.late.push(event);
    }
    const result = Reflect.apply(original, receiver, args);
    if (name === 'openSync' && relevant) {
      event.fd = result;
      opened.set(result, file);
      state.opened.push({ fd: result, file });
    }
    if (name === 'closeSync' && relevant) {
      opened.delete(args[0]);
      state.closed.push({ fd: args[0], file });
    }
    if (relevant) after?.(event, state, result);
    return result;
  };
  for (const name of ['openSync', 'closeSync', 'readSync', 'fstatSync', 'lstatSync', 'statSync',
    'readFileSync', 'readdirSync', 'accessSync', 'existsSync', 'writeFileSync', 'mkdirSync']) {
    const original = fs[name];
    saved.set(name, original);
    fs[name] = function (...args) { return around(name, original, this, args); };
  }
  const realpath = fs.realpathSync, native = realpath.native;
  saved.set('realpathSync', realpath);
  fs.realpathSync = function (...args) { return around('realpathSync', realpath, this, args); };
  fs.realpathSync.native = function (...args) { return around('realpathSync.native', native, this, args); };
  try {
    return { value: await work(state), state };
  } finally {
    for (const [name, original] of saved) fs[name] = original;
    state.leaked = [...opened].map(([fd, file]) => ({ fd, file }));
    for (const fd of opened.keys()) {
      try { saved.get('closeSync')(fd); } catch { /* Keep the test's original failure. */ }
    }
  }
}

async function withHTTPRead(afterRead, work) {
  const original = globalThis.fetch;
  const state = { fetches: 0, reads: 0, cancels: 0, releases: 0 };
  globalThis.fetch = async (...args) => {
    state.fetches++;
    const response = await original(...args);
    const getReader = response.body.getReader.bind(response.body);
    response.body.getReader = (...readerArgs) => {
      const reader = getReader(...readerArgs);
      return {
        async read(...readArgs) {
          state.reads++;
          const result = await reader.read(...readArgs);
          afterRead?.(result, state);
          return result;
        },
        async cancel(...cancelArgs) { state.cancels++; return reader.cancel(...cancelArgs); },
        releaseLock() { state.releases++; return reader.releaseLock(); },
      };
    };
    return response;
  };
  try { return { value: await work(), state }; }
  finally { globalThis.fetch = original; }
}

async function rejected(promise, code, facts = {}) {
  let caught;
  await assert.rejects(promise, error => {
    caught = error;
    assert.equal(error.name, 'ShiftError');
    assert.equal(error.code, code);
    assert.equal(error.details.requestAttempted, facts.request ?? false);
    assert.equal(error.details.responseReceived, facts.response ?? false);
    assert.equal(error.details.responseBodyReceived, facts.body ?? false);
    assert.equal(error.details.retryOperation, false);
    if (facts.phase) assert.equal(error.details.phase, facts.phase);
    return true;
  });
  return caught;
}
function cleanIO(state) {
  assert.deepEqual(state.late, [], 'no new owned I/O after the original budget expires');
  assert.deepEqual(state.leaked, [], 'all acquired descriptors were closed by the operation');
}
function wire(f) {
  assert.equal(f.state.requests.length, 1);
  const request = f.state.requests[0];
  assert.equal(request.method, 'POST');
  assert.equal(request.url, '/observe');
  assert.equal(request.authorization, 'Bearer ' + TOKEN);
  assert.deepEqual(request.body, {
    command: 'story_state', args: {}, expectedSession: f.expectedSession,
  });
}
const native = (f, budget) => runGameObserver(f.root, 'story_state', {},
  { actor, operationContext: budget.operationContext });
const cli = (f, budget) => runCLI(['game', 'observer', 'story_state', '--project', f.root,
  '--agent-id', CALLER], { cwd: f.root, env: {}, operationContext: budget.operationContext });

test('observer expired direct admission performs no profile or descriptor I/O and no request', control, async t => {
  const f = await fixture(t), budget = clock();
  budget.expire();
  const { state } = await withIO(f, budget, undefined,
    () => rejected(native(f, budget), 'RUN_DEADLINE_EXCEEDED'));
  assert.deepEqual(state.events, []);
  cleanIO(state);
  assert.equal(f.state.requests.length, 0);
  assert.ok(budget.checks > 0);
  f.noTaskStore();
});

for (const [stage, method] of [['profile', 'openSync'], ['descriptor', 'readSync']]) {
  test('observer expiry after actual ' + stage + ' ' + method + ' permits only descriptor cleanup', control, async t => {
    const f = await fixture(t), budget = clock();
    const target = stage === 'profile' ? f.profileFile : f.descriptorFile;
    const { state } = await withIO(f, budget, (event, probe) => {
      if (!probe.triggered && event.name === method && event.file === target) {
        probe.triggered = true;
        budget.expire();
      }
    }, () => rejected(native(f, budget), 'RUN_DEADLINE_EXCEEDED'));
    assert.equal(state.triggered, true, 'the selected real syscall was reached');
    assert.equal(state.opened.filter(item => item.file === target).length, 1);
    assert.equal(state.closed.filter(item => item.file === target).length, 1);
    cleanIO(state);
    assert.equal(f.state.requests.length, 0);
    f.noTaskStore();
  });
}

test('observer CLI forwards the original context through discovery and native descriptor admission', control, async t => {
  const f = await fixture(t), budget = clock();
  const { value, state } = await withIO(f, budget, (event, probe) => {
    if (!probe.triggered && event.name === 'readSync' && event.file === f.descriptorFile) {
      probe.triggered = true;
      budget.expire();
    }
  }, () => cli(f, budget));
  assert.equal(state.triggered, true);
  assert.ok(budget.checks > 0);
  assert.equal(value.exitCode, 1, value.output);
  const result = JSON.parse(value.output);
  assert.equal(result.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(result.requestAttempted, false);
  assert.equal(result.responseReceived, false);
  assert.equal(result.responseBodyReceived, false);
  assert.equal(result.retryOperation, false);
  assert.equal(state.closed.filter(item => item.file === f.descriptorFile).length, 1);
  cleanIO(state);
  assert.equal(f.state.requests.length, 0);
  f.noTaskStore();
});

test('observer HTTP timeout uses the remaining original budget instead of a fresh configured timeout', control, async t => {
  const f = await fixture(t, (_request, response, state, later) => {
    later(() => {
      if (response.destroyed) return;
      state.fallbackReplies++;
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ ok: true, late: true }));
    });
  });
  let consumed = 0;
  const started = performance.now();
  const operationContext = createExecutionContext({ deadlineMs: 5000 },
    { now: () => performance.now() + consumed });
  consumed = 4300;
  const budget = { operationContext,
    get expired() { return performance.now() + consumed >= started + 5000; } };
  const { state } = await withIO(f, budget, undefined,
    () => rejected(native(f, budget), 'RUN_DEADLINE_EXCEEDED', { request: true, phase: 'request' }));
  wire(f);
  assert.equal(f.state.fallbackReplies, 0, 'the original deadline aborts the held response before the server fallback');
  cleanIO(state);
  f.noTaskStore();
});

test('observer body expiry retains received-header facts and cancels/releases the actual HTTP reader', control, async t => {
  const f = await fixture(t, (_request, response, state, later) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.write('{"ok":true,"rows":[');
    later(() => {
      if (response.destroyed) return;
      state.fallbackReplies++;
      response.end(']}');
    });
  });
  const budget = clock();
  const { value: transport, state } = await withIO(f, budget, undefined,
    () => withHTTPRead(result => { if (!result.done) budget.expire(); },
      () => rejected(native(f, budget), 'RUN_DEADLINE_EXCEEDED', { request: true, response: true, phase: 'request' })));
  wire(f);
  assert.equal(transport.state.fetches, 1);
  assert.equal(transport.state.reads, 1, 'no next body read after the first real chunk consumes the budget');
  assert.equal(transport.state.cancels, 1);
  assert.equal(transport.state.releases, 1);
  assert.equal(f.state.fallbackReplies, 0);
  assert.equal(state.closed.filter(item => item.file === f.descriptorFile).length, 1);
  cleanIO(state);
  f.noTaskStore();
});

for (const entry of ['native', 'CLI']) {
  test('observer ' + entry + ' preserves its verified result when final descriptor cleanup consumes the budget', control, async t => {
    const f = await fixture(t), budget = clock();
    const { value, state } = await withIO(f, budget, (event, probe) => {
      if (!probe.triggered && event.name === 'closeSync' && event.file === f.descriptorFile) {
        probe.triggered = true;
        budget.expire();
      }
    }, () => entry === 'native' ? native(f, budget) : cli(f, budget));
    assert.equal(state.triggered, true);
    assert.equal(value.exitCode, 0, value.output);
    const result = entry === 'native' ? value.value : JSON.parse(value.output);
    assert.deepEqual(result.result, f.reply);
    assert.equal(result.requestAttempted, true);
    assert.equal(result.responseReceived, true);
    assert.equal(result.responseBodyReceived, true);
    assert.equal(result.retryOperation, false);
    assert.equal(result.nativeOwnershipVerified, false);
    assert.equal(result.processIdentityVerified, false);
    assert.equal(result.recordedSession.owner, OWNER);
    assert.equal(result.reportedAgentSessionUid, CALLER);
    if (entry === 'CLI') assert.ok(Buffer.byteLength(value.output) <= 2048);
    wire(f);
    assert.equal(state.closed.filter(item => item.file === f.descriptorFile).length, 1);
    cleanIO(state);
    f.noTaskStore();
  });
}

test('observer preserves the actual remote refusal when final close also expires and fails', control, async t => {
  const f = await fixture(t, (_request, response) => {
    response.writeHead(409, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ ok: false, code: 'OBSERVER_BUSY' }));
  });
  const budget = clock();
  const { state } = await withIO(f, budget, (event, probe) => {
    if (!probe.triggered && event.name === 'closeSync' && event.file === f.descriptorFile) {
      probe.triggered = true;
      budget.expire();
      throw Object.assign(new Error('Owned fixture close failed after closing the descriptor.'), { code: 'EIO' });
    }
  }, () => rejected(native(f, budget), 'OBSERVER_BUSY',
    { request: true, response: true, body: true, phase: 'post-observation' }));
  assert.equal(state.triggered, true);
  wire(f);
  assert.equal(state.closed.filter(item => item.file === f.descriptorFile).length, 1);
  cleanIO(state);
  f.noTaskStore();
});
