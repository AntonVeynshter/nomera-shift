import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { createUsageExport, usageExportFailureValue } from '../src/usage-export.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { discoverProject } from '../src/profile-composition.mjs';
import { runUsageCLI } from '../src/usage-cli.mjs';
import { readUsageReport } from '../src/usage-service.mjs';

const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'usage-context-caller' };
const hash = value => createHash('sha256').update(value).digest('hex');
const frameBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Usage MCP context fixture timed out.')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

async function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-mcp-context-')));
  const privateRoot = path.join(root, '.nomera-shift');
  fs.mkdirSync(privateRoot); fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(path.join(privateRoot, 'profile.json'), JSON.stringify({
    schemaVersion: 1, projectId: 'usage-context',
    storage: { adapter: 'sqlite', file: 'tasks.sqlite' }, artifactRoots: ['.'],
    policy: { allowWaitRelease: false },
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    usage: { schemaVersion: 1, allowedRoots: ['data'], sources: [
      { id: 'sdk', adapter: 'openai-api', path: 'data/sdk.json', scopeId: 'fixture-account',
        context: { taskId: 'task-one', agentId: 'agent-one' } },
    ] },
  }));
  fs.writeFileSync(path.join(root, 'data', 'sdk.json'), JSON.stringify({
    id: 'resp-one', model: 'test-model', created_at: 1796551200,
    usage: { input_tokens: '9007199254740993', output_tokens: '20' },
  }));
  const f = { root, privateRoot, sessions: [], elapsed: 0, factories: 0, entries: 0, stores: 0 };
  t.after(async () => {
    const failures = [];
    for (const close of f.sessions.reverse()) try { await close(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owned usage MCP cleanup failed; retain fixture.');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const imported = await runUsageCLI({
    flags: { project: root, source: 'sdk' }, positional: ['usage', 'import'],
  }, { cwd: root, env: { NOMERA_SHIFT_SESSION_ID: ACTOR.sessionUuid } });
  assert.equal(imported.exitCode, 0, imported.output);
  assert.equal(JSON.parse(imported.output).inserted, 1);
  const profile = discoverProject(root, root, {
    capability: 'usage', resolveArtifactRoots: false, validateCapabilityProfiles: false,
  });
  f.expected = Buffer.from(JSON.stringify(readUsageReport(profile), null, 2) + '\n');
  f.ledger = path.join(privateRoot, 'usage', 'ledger.sqlite');
  f.ledgerHash = hash(fs.readFileSync(f.ledger));
  f.exports = path.join(privateRoot, 'usage', 'exports');
  f.context = createExecutionContext({ deadlineMs: 1000 }, { now: () => f.elapsed });
  return f;
}

async function connect(f, era) {
  const server = createCallerBoundServer({
    projectPath: f.root, actor: ACTOR, env: { NOMERA_SHIFT_SESSION_ID: 'not-a-session-uuid' },
    createOperationContext() { f.factories++; return f.context; },
    taskStore() { f.stores++; throw new Error('Usage export must not open the task command Store.'); },
    async usageExporter(profile, input, runtime) {
      f.entries++;
      assert.equal(profile.root, f.root);
      assert.equal(profile.projectId, 'usage-context');
      assert.deepEqual(input, { format: 'json' });
      assert.equal(runtime.actorId, ACTOR.sessionUuid);
      assert.strictEqual(runtime.operationContext, f.context, 'The original request object reaches the actual native exporter.');
      assert.equal(typeof runtime.outputFits, 'function');
      try { return await createUsageExport(profile, input, runtime); }
      catch (error) {
        f.nativeError = error;
        f.nativeReceipt = usageExportFailureValue(error);
        throw error;
      }
    },
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], sent = [];
  const reply = serverWire.send.bind(serverWire), send = wire.send.bind(wire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
  wire.send = (...args) => { sent.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'usage-context-fixture', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  let closing;
  f.sessions.push(() => closing ??= (async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { await wire.close(); await serverWire.close(); }
    }
  })());
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  assert.equal(f.factories, 0);
  return async () => {
    const before = frames.length, requests = sent.length;
    const normalized = await bounded(client.callTool({ name: 'shift_usage_export', arguments: { format: 'json' } }));
    const calls = sent.slice(requests).filter(value => value.method === 'tools/call');
    assert.equal(calls.length, 1);
    const frame = frames.slice(before).find(value => value.id === calls[0].id && value.result?.content);
    assert.ok(frame); assert.equal(frame.error, undefined); assert.ok(frameBytes(frame) <= 2048);
    assert.equal(frame.result.content.length, 1); assert.equal(frame.result.content[0].type, 'text');
    assert.deepEqual(normalized.content, frame.result.content);
    return { frame, value: JSON.parse(frame.result.content[0].text) };
  };
}

// The native writer acquires its own real fd. This injection performs a real
// short write, expires the supplied clock, and reports ENOSPC. It never returns
// a fake native receipt; createUsageExport must construct the actual outcome.
function partialWrite(f) {
  const names = ['openSync', 'writeFileSync', 'writeSync', 'fsyncSync', 'closeSync',
    'mkdirSync', 'lstatSync', 'statSync', 'fstatSync', 'readFileSync', 'readSync', 'existsSync'];
  const originals = Object.fromEntries(names.map(name => [name, fs[name]]));
  const descriptors = new Map();
  const trace = { files: [], writes: 0, written: 0, syncs: 0, closes: 0, late: [], fd: null, closed: false };
  const own = value => typeof value === 'string' && (value === f.root || value.startsWith(f.root + path.sep));
  for (const name of names) fs[name] = function (...args) {
    const value = args[0], file = typeof value === 'number' ? descriptors.get(value) : value;
    if (f.elapsed === 1000 && name !== 'closeSync' && own(file)) trace.late.push([name, file]);
    if (name === 'writeFileSync' && value === trace.fd) {
      trace.writes++;
      const content = Buffer.isBuffer(args[1]) ? args[1] : Buffer.from(args[1], 'utf8');
      while (trace.written < 17) {
        const count = Reflect.apply(originals.writeSync, fs, [value, content, trace.written, 17 - trace.written, null]);
        assert.ok(count > 0);
        trace.written += count;
      }
      f.elapsed = 1000;
      throw Object.assign(new Error('Injected ENOSPC after a real short write.'), { code: 'ENOSPC' });
    }
    if (name === 'fsyncSync' && value === trace.fd) trace.syncs++;
    const result = Reflect.apply(originals[name], fs, args);
    if (name === 'openSync' && own(value)) {
      descriptors.set(result, value);
      if (path.dirname(value) === f.exports) { trace.files.push(value); trace.fd = result; }
    }
    if (name === 'closeSync' && value === trace.fd) { trace.closes++; trace.closed = true; }
    return result;
  };
  trace.restore = () => {
    for (const name of names) fs[name] = originals[name];
    if (trace.fd !== null && !trace.closed) try { originals.closeSync(trace.fd); } catch { /* Preserve the tested error. */ }
  };
  return trace;
}

for (const era of ['legacy', 'modern']) {
  test(era + ' usage MCP keeps the original context and complete native receipt for a real partial file', { timeout: 60000 }, async t => {
    const f = await fixture(t), call = await connect(f, era), trace = partialWrite(f);
    let response;
    try { response = await call(); }
    finally { trace.restore(); }
    assert.equal(f.factories, 1); assert.equal(f.entries, 1); assert.equal(f.stores, 0);
    assert.equal(f.elapsed, 1000); assert.equal(f.context.remainingMs(), 0);
    assert.equal(f.nativeError?.code, 'USAGE_EXPORT_INCOMPLETE');
    assert.ok(f.nativeReceipt);
    assert.equal(response.frame.result.isError, true);
    assert.deepEqual(response.value, f.nativeReceipt, 'The adapter preserves the complete actual native error receipt.');
    assert.equal(trace.files.length, 1); assert.equal(trace.writes, 1);
    assert.equal(trace.syncs, 0); assert.equal(trace.closes, 1); assert.deepEqual(trace.late, []);
    const reference = path.relative(f.root, trace.files[0]).split(path.sep).join('/');
    assert.deepEqual(response.value.error.details, {
      export: reference, format: 'json', created: true, writeCompleted: false,
      syncCompleted: false, pathVerified: false, closed: true, causeCode: 'ENOSPC', retryOperation: false,
    });
    assert.equal(trace.written, 17);
    assert.deepEqual(fs.readFileSync(trace.files[0]), f.expected.subarray(0, 17));
    assert.deepEqual(fs.readdirSync(f.exports), [path.basename(trace.files[0])]);
    assert.equal(hash(fs.readFileSync(f.ledger)), f.ledgerHash);
    assert.deepEqual(fs.readdirSync(f.privateRoot).sort(), ['profile.json', 'usage']);
    assert.equal(JSON.stringify(response.frame).includes(path.basename(f.root)), false);
  });
}
