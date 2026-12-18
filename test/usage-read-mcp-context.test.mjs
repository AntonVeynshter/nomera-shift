import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createReadOnlyServer } from '../src/mcp-server.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { discoverProject } from '../src/profile-composition.mjs';
import { importUsage } from '../src/usage-ledger.mjs';
import { readUsageReport } from '../src/usage-service.mjs';
import { COMPARISON_KEYS, usageSummaryCsv } from '../src/usage-report.mjs';

const PROJECT = 'usage-mcp-read-context';
const tools = [
  { kind: 'status', name: 'shift_usage_status', arguments: {} },
  { kind: 'summary', name: 'shift_usage_summary', arguments: {} },
  { kind: 'page', name: 'shift_usage_page', arguments: { report: 'summary' } },
  { kind: 'compare', name: 'shift_usage_compare', arguments: { id: 'pair' } },
];
const sha = value => createHash('sha256').update(value).digest('hex');
const frameBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');

function clock() {
  let elapsed = 0;
  return {
    context: createExecutionContext({ deadlineMs: 1000 }, { now: () => elapsed }),
    expire() { elapsed = 1000; },
    get expired() { return elapsed === 1000; },
  };
}

function snapshot(root) {
  const result = [];
  function walk(directory, relative = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const filename = path.join(directory, name), reference = path.join(relative, name);
      if (fs.lstatSync(filename).isDirectory()) {
        result.push([reference, 'directory']);
        walk(filename, reference);
      } else result.push([reference, sha(fs.readFileSync(filename))]);
    }
  }
  walk(root);
  return result;
}

function fixture(t, { model = 'usage-read-fixture-model', extraSources = 0 } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-read-mcp-')));
  const privateRoot = path.join(root, '.nomera-shift');
  const f = { root, privateRoot, sessions: [], contexts: [], pendingBudget: null, before: null };
  t.after(async () => {
    const failures = [];
    for (const close of f.sessions.reverse()) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    try { if (f.before) assert.deepEqual(snapshot(root), f.before); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owned usage read MCP cleanup failed; retain fixture.');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  fs.mkdirSync(privateRoot);
  fs.mkdirSync(path.join(root, 'data'));
  const common = Object.fromEntries(COMPARISON_KEYS.map(key => [key, 'd'.repeat(64)]));
  Object.assign(common, { provider: 'openai', model,
    modelVersion: 'fixture-revision-1', cacheCondition: 'fixture-uncached' });
  const tasks = ['left', 'right'];
  const configuration = {
    schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'tasks.sqlite' }, artifactRoots: ['.'],
    policy: { allowWaitRelease: false },
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    usage: { schemaVersion: 1, allowedRoots: ['data'], maxEvents: 32,
      sources: tasks.map(taskId => ({
        id: taskId, adapter: 'openai-api', path: 'data/' + taskId + '.json',
        scopeId: 'fixture-account', context: {
          taskId, agentId: 'agent-' + taskId, sessionId: 'session-' + taskId,
          role: 'developer', phase: 'development', machineId: 'fixture-machine',
        },
      })),
      comparisons: [{ id: 'pair', schemaVersion: 1,
        left: { ...common, taskId: 'left' }, right: { ...common, taskId: 'right' } }],
    },
  };
  for (let index = 0; index < extraSources; index++) configuration.usage.sources.push({
    id: 'reserved-source-' + index + '-' + 'x'.repeat(48),
    adapter: 'openai-api', path: 'data/reserved-' + index + '.json', scopeId: 'fixture-account',
    context: { taskId: 'reserved-' + index, agentId: 'agent-reserved-' + index },
  });
  fs.writeFileSync(path.join(privateRoot, 'profile.json'), JSON.stringify(configuration));
  const profile = discoverProject(root, root, {
    capability: 'usage', resolveArtifactRoots: false,
    validateCapabilityProfiles: false,
  });
  f.profile = profile;
  for (const [index, taskId] of tasks.entries()) {
    fs.writeFileSync(path.join(root, 'data', taskId + '.json'), JSON.stringify({
      id: 'response-' + taskId, model: common.model, created_at: 1796551200,
      usage: { input_tokens: String((index + 1) * 100), output_tokens: String((index + 1) * 10) },
    }));
    assert.equal(importUsage(profile, { sourceId: taskId }).inserted, 1);
  }
  // These are complete results from actual native ledger reads, never substituted
  // for the MCP call. Their bytes bind the bounded page/comparison live controls.
  const summary = readUsageReport(profile);
  assert.equal(summary.records, 2);
  assert.equal(summary.totals.inputTokens.measured, '300');
  assert.equal(summary.totals.outputTokens.measured, '30');
  f.summaryBytes = Buffer.from(JSON.stringify(summary) + '\n');
  const comparison = readUsageReport(profile, { report: 'compare', comparisonId: 'pair' });
  assert.equal(comparison.comparison.inputTokens.baseline, '100');
  assert.equal(comparison.comparison.inputTokens.candidate, '200');
  f.comparisonSnapshot = sha(JSON.stringify(comparison) + '\n');
  assert.equal(fs.existsSync(path.join(privateRoot, 'tasks.sqlite')), false);
  f.before = snapshot(root);
  return f;
}

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Usage read MCP fixture timed out.')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

async function connect(f, era) {
  const server = createReadOnlyServer({
    projectPath: f.root, env: {},
    createOperationContext() {
      assert.ok(f.pendingBudget, 'Only the current tools/call may capture this context.');
      f.contexts.push(f.pendingBudget.context);
      return f.pendingBudget.context;
    },
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], sent = [];
  const reply = serverWire.send.bind(serverWire), send = wire.send.bind(wire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
  wire.send = (...args) => { sent.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'usage-read-context-fixture', version: '1' }, {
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
  assert.equal(f.contexts.length, 0);
  return async (tool, budget) => {
    assert.equal(f.pendingBudget, null);
    const before = frames.length, requests = sent.length, factories = f.contexts.length;
    f.pendingBudget = budget;
    try {
      const normalized = await bounded(client.callTool({ name: tool.name, arguments: tool.arguments }));
      assert.equal(f.contexts.length, factories + 1, 'One original context is captured per request.');
      assert.strictEqual(f.contexts[factories], budget.context);
      const calls = sent.slice(requests).filter(value => value.method === 'tools/call');
      assert.equal(calls.length, 1);
      const frame = frames.slice(before).find(value => value.id === calls[0].id && value.result?.content);
      assert.ok(frame);
      assert.equal(frame.error, undefined);
      assert.ok(frameBytes(frame) <= 2048);
      assert.equal(frame.result.content.length, 1);
      assert.equal(frame.result.content[0].type, 'text');
      assert.deepEqual(normalized.content, frame.result.content);
      return { frame, value: JSON.parse(frame.result.content[0].text) };
    } finally { f.pendingBudget = null; }
  };
}

// BEGIN, SELECT preparation/execution and close all delegate to real SQLite.
// The expiry hook changes only the original request clock after BEGIN succeeds.
// A late outer assertScope can return the same error on unfixed code, so the SQL
// counters, not the error code alone, prove whether work continued after expiry.
function observeRead(budget, expireAfterBegin = false) {
  const original = {
    exec: DatabaseSync.prototype.exec, prepare: DatabaseSync.prototype.prepare,
    close: DatabaseSync.prototype.close,
  };
  const openDatabases = new Set(), reading = new Set();
  const trace = { begins: 0, commits: 0, closes: 0,
    selectPrepares: [], selectExecutions: [], leakedConnections: 0 };
  DatabaseSync.prototype.exec = function (sql, ...args) {
    openDatabases.add(this);
    const value = Reflect.apply(original.exec, this, [sql, ...args]);
    if (sql === 'BEGIN') {
      reading.add(this);
      trace.begins++;
      if (expireAfterBegin) budget.expire();
    }
    if (sql === 'COMMIT' && reading.has(this)) trace.commits++;
    return value;
  };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    openDatabases.add(this);
    const statement = Reflect.apply(original.prepare, this, [sql, ...args]);
    if (!reading.has(this) || !/^\s*SELECT\b/i.test(sql)) return statement;
    trace.selectPrepares.push(sql);
    return new Proxy(statement, {
      get(target, property) {
        const member = Reflect.get(target, property, target);
        if (['get', 'all'].includes(property)) return (...parameters) => {
          const value = Reflect.apply(member, target, parameters);
          trace.selectExecutions.push({ sql, method: property });
          return value;
        };
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
  };
  DatabaseSync.prototype.close = function (...args) {
    const owned = reading.has(this);
    const value = Reflect.apply(original.close, this, args);
    openDatabases.delete(this);
    reading.delete(this);
    if (owned) trace.closes++;
    return value;
  };
  trace.restore = () => {
    DatabaseSync.prototype.exec = original.exec;
    DatabaseSync.prototype.prepare = original.prepare;
    DatabaseSync.prototype.close = original.close;
    // Record an omitted native close before cleanup so cleanup cannot hide it.
    trace.leakedConnections = openDatabases.size;
    for (const db of openDatabases) {
      try { Reflect.apply(original.close, db, []); } catch { /* Preserve the tested result. */ }
    }
    openDatabases.clear();
  };
  return trace;
}

function assertLiveValue(f, tool, response) {
  const value = response.value;
  assert.notEqual(response.frame.result.isError, true);
  assert.equal(value.ok, true);
  if (tool.kind === 'page') {
    assert.equal(value.format, 'json');
    assert.equal(value.offset, 0);
    assert.equal(value.totalBytes, f.summaryBytes.length);
    assert.equal(value.snapshot, sha(f.summaryBytes));
    const size = Buffer.byteLength(value.chunk);
    assert.ok(size > 0 && size <= 900);
    assert.equal(value.chunk, f.summaryBytes.subarray(0, size).toString('utf8'));
    assert.equal(value.nextOffset, size < f.summaryBytes.length ? size : null);
    return;
  }
  assert.equal(value.projectId, PROJECT);
  if (tool.kind === 'status') {
    assert.equal(value.initialized, true);
    assert.equal(value.records, 2);
    assert.equal(value.observedRecords, 2);
  } else if (tool.kind === 'summary') {
    assert.equal(value.records, 2);
    assert.equal(value.metrics.inputTokens.measured, '300');
    assert.equal(value.metrics.outputTokens.measured, '30');
    assert.equal(value.snapshot, sha(f.summaryBytes));
  } else {
    assert.equal(value.id, 'pair');
    assert.equal(value.conditionsMatch, false);
    assert.equal(value.comparable, false);
    assert.equal(value.verifiedSavings, false);
    if (value.comparison === null) {
      assert.equal(value.detailsRequired, true);
      assert.equal(value.snapshot, f.comparisonSnapshot);
    } else {
      assert.equal(value.comparison.inputTokens.baseline, '100');
      assert.equal(value.comparison.inputTokens.candidate, '200');
      assert.equal(value.comparison.outputTokens.baseline, '10');
      assert.equal(value.comparison.outputTokens.candidate, '20');
    }
  }
}

for (const era of ['legacy', 'modern']) for (const tool of tools) {
  test(era + ' MCP usage ' + tool.kind + ' preserves live values and stops SQL after the original BEGIN budget expires',
    { timeout: 60000 }, async t => {
      const f = fixture(t), call = await connect(f, era);
      const liveBudget = clock(), live = observeRead(liveBudget);
      let good;
      try { good = await call(tool, liveBudget); } finally { live.restore(); }
      assertLiveValue(f, tool, good);
      assert.equal(live.begins, 1);
      assert.ok(live.selectPrepares.length > 0);
      assert.ok(live.selectExecutions.length > 0);
      assert.equal(live.commits, 1);
      assert.equal(live.closes, 1);
      assert.equal(live.leakedConnections, 0);
      assert.equal(liveBudget.expired, false);

      const expiredBudget = clock(), trace = observeRead(expiredBudget, true);
      let refused;
      try { refused = await call(tool, expiredBudget); } finally { trace.restore(); }
      t.diagnostic(JSON.stringify({ era, tool: tool.name, code: refused.value.error?.code ?? null,
        begins: trace.begins, selectPrepares: trace.selectPrepares.length,
        selectExecutions: trace.selectExecutions.length, commits: trace.commits, closes: trace.closes }));
      assert.equal(f.contexts.length, 2);
      assert.notStrictEqual(f.contexts[0], f.contexts[1], 'Requests do not share a reset or replacement budget.');
      assert.equal(expiredBudget.expired, true);
      assert.equal(expiredBudget.context.remainingMs(), 0);
      assert.equal(refused.frame.result.isError, true);
      assert.equal(refused.value.ok, false);
      assert.equal(refused.value.error.code, 'RUN_DEADLINE_EXCEEDED');
      assert.equal(trace.begins, 1, 'The real read transaction began before expiry.');
      assert.deepEqual(trace.selectPrepares, [], 'No SELECT may be prepared after the expired BEGIN.');
      assert.deepEqual(trace.selectExecutions, [], 'The actual ledger rows must not be read after expiry.');
      assert.equal(trace.commits, 0);
      assert.equal(trace.closes, 1, 'The owned SQLite connection closes even when its BEGIN phase expires.');
      assert.equal(trace.leakedConnections, 0);
      assert.deepEqual(snapshot(f.root), f.before);
    });
}


// These calls pass through the actual legacy and modern SDK codecs. The caller's
// full correlation ID and modern metadata are part of the measured response.
async function connectUsageFrames(f, era) {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const sent = [], pending = new Map();
  const send = wire.send.bind(wire);
  wire.send = (message, options) => {
    sent.push(structuredClone(message));
    return send(message, options);
  };
  const client = new Client({ name: 'usage-frame-fixture', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => createReadOnlyServer({ projectPath: f.root, env: {} }),
    { transport: serverWire });
  f.sessions.push(async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { await wire.close(); await serverWire.close(); }
    }
  });
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  const receive = wire.onmessage;
  wire.onmessage = (message, ...rest) => {
    const waiter = pending.get(message.id);
    if (waiter) waiter(message);
    else receive?.(message, ...rest);
  };
  await bounded(client.callTool({ name: 'shift_usage_status', arguments: {} }));
  const template = sent.findLast(message => message.method === 'tools/call');
  assert.ok(template);
  if (era === 'modern')
    assert.equal(template.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
  const stats = { maxFrameBytes: 0, calls: 0 };
  return {
    stats,
    async call(name, args, id) {
      let timer;
      const trace = observeRead(clock());
      const response = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('Usage frame request timed out.')), 15000);
        pending.set(id, resolve);
      });
      let frame;
      try {
        await wire.send({ ...structuredClone(template), id,
          params: { ...structuredClone(template.params), name, arguments: args } });
        frame = await response;
      } finally {
        clearTimeout(timer);
        pending.delete(id);
        trace.restore();
      }
      assert.equal(trace.begins, 1);
      assert.equal(trace.commits, 1);
      assert.equal(trace.closes, 1);
      assert.equal(trace.leakedConnections, 0);
      assert.equal(frame.id, id, 'Keep the complete correlation ID.');
      assert.equal(frame.error, undefined);
      if (era === 'modern') {
        assert.equal(frame.result.resultType, 'complete');
        assert.equal(frame.result._meta['io.modelcontextprotocol/serverInfo'].name, 'nomera-shift-mcp');
      } else assert.equal(Object.hasOwn(frame.result, 'resultType'), false);
      stats.calls++;
      stats.maxFrameBytes = Math.max(stats.maxFrameBytes, frameBytes(frame));
      assert.ok(frameBytes(frame) <= 2048,
        'Actual ' + era + ' ' + name + ' frame is ' + frameBytes(frame) + ' bytes.');
      assert.notEqual(frame.result.isError, true, 'A valid read must return its bounded value.');
      assert.equal(frame.result.content.length, 1);
      assert.equal(frame.result.content[0].type, 'text');
      return { frame, value: JSON.parse(frame.result.content[0].text) };
    },
  };
}

const USAGE_FRAME_IDS = [
  'rpc-01', 'x'.repeat(254), 'x'.repeat(510), 'Ø'.repeat(255), '\n'.repeat(255),
];
assert.deepEqual(USAGE_FRAME_IDS.map(id => Buffer.byteLength(JSON.stringify(id), 'utf8')),
  [8, 256, 512, 512, 512]);

for (const era of ['legacy', 'modern']) {
  for (const tool of tools.filter(tool => tool.kind !== 'page')) {
    test('usage full frames preserve ' + tool.kind + ' at supported RPC IDs: ' + era,
      { timeout: 60000 }, async t => {
        const f = fixture(t, { extraSources: tool.kind === 'status' ? 8 : 0 });
        const client = await connectUsageFrames(f, era);
        for (const id of USAGE_FRAME_IDS) {
          const response = await client.call(tool.name, tool.arguments, id);
          assertLiveValue(f, tool, response);
          if (tool.kind === 'status') {
            const value = response.value;
            assert.equal(value.sources.length + value.omittedSources, f.profile.usage.sources.length);
            assert.ok(value.sources.every(source => f.profile.usage.sources.some(item => item.id === source.id)));
          }
        }
        assert.deepEqual(snapshot(f.root), f.before);
        t.diagnostic(JSON.stringify({ era, tool: tool.name, ...client.stats }));
      });
  }
  test('usage full frames reconstruct JSON and CSV reports at supported RPC IDs: ' + era,
    { timeout: 60000 }, async t => {
      const f = fixture(t, { model: 'usage-frame-fixture-model-' + 'x'.repeat(80) });
      const client = await connectUsageFrames(f, era);
      const reports = [
        { report: 'summary', groupBy: 'model', format: 'json' },
        { report: 'summary', groupBy: 'model', format: 'csv' },
        { report: 'status', format: 'json' },
        { report: 'compare', comparisonId: 'pair', format: 'json' },
      ];
      for (const args of reports) {
        const report = readUsageReport(f.profile, args);
        const bytes = Buffer.from(args.format === 'csv'
          ? usageSummaryCsv(report) : JSON.stringify(report) + '\n', 'utf8');
        if (args.report === 'summary') assert.ok(bytes.toString('utf8').includes('usage-frame-fixture-model'));
        for (const id of USAGE_FRAME_IDS) {
          let offset = 0, snapshotId, pieces = [];
          for (;;) {
            const { value } = await client.call('shift_usage_page', {
              ...args, offset, ...(snapshotId === undefined ? {} : { snapshot: snapshotId }),
            }, id);
            assert.equal(value.ok, true);
            assert.equal(value.offset, offset);
            assert.equal(value.format, args.format);
            assert.equal(value.snapshot, sha(bytes));
            snapshotId ??= value.snapshot;
            assert.equal(value.totalBytes, bytes.length);
            const chunk = Buffer.from(value.chunk, 'utf8');
            assert.ok(chunk.length > 0 && chunk.length <= 900);
            assert.deepEqual(chunk, bytes.subarray(offset, offset + chunk.length));
            pieces.push(chunk);
            const next = offset + chunk.length;
            assert.equal(value.nextOffset, next < bytes.length ? next : null);
            offset = next;
            if (value.nextOffset === null) break;
          }
          assert.equal(offset, bytes.length);
          assert.deepEqual(Buffer.concat(pieces), bytes);
          const { value: end } = await client.call('shift_usage_page', {
            ...args, offset, snapshot: snapshotId,
          }, id);
          assert.equal(end.chunk, '');
          assert.equal(end.nextOffset, null);
          assert.equal(end.snapshot, snapshotId);
        }
      }
      assert.deepEqual(snapshot(f.root), f.before);
      t.diagnostic(JSON.stringify({ era, tool: 'shift_usage_page', ...client.stats }));
    });
}
