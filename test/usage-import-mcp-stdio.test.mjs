// Prepared for test/usage-import-mcp-stdio.test.mjs inside the Shift checkout.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { discoverProject } from '../src/profile-composition.mjs';
import { readUsage } from '../src/usage-ledger.mjs';

const TOOL = 'shift_usage_import';
const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'usage-import-stdio-caller' };
const OTHER = '22222222-2222-4222-8222-222222222222';
const RAW = 'SYNTHETIC_PRIVATE_USAGE_IMPORT_STDIO_MARKER';
const MAX_ID = '"\\'.repeat(127) + 'ab';
assert.equal(Buffer.byteLength(JSON.stringify(MAX_ID), 'utf8'), 512);
const bin = fileURLToPath(new URL('../bin/nomera-shift-mcp.mjs', import.meta.url));
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const hash = value => createHash('sha256').update(value).digest('hex');
const RECEIPT_KEYS = ['ok', 'sourceId', 'status', 'inserted', 'updated', 'duplicates', 'conflicts',
  'parsedBytes', 'observedSourceBytes', 'coverage', 'checkpoint', 'collectedBy'].sort();
const COVERAGE = { complete: true, reasons: [], observedRecords: 2, acceptedRecords: 2 };

function snapshot(root) {
  const entries = [];
  const walk = (dir, relative = '') => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name), reference = path.join(relative, name);
      if (fs.lstatSync(file).isDirectory()) { entries.push([reference, 'directory']); walk(file, reference); }
      else entries.push([reference, hash(fs.readFileSync(file))]);
    }
  };
  walk(root); return entries;
}

function fixture(t, { maxSourceBytes } = {}) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const outer = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-usage-import-stdio-')));
  const root = path.join(outer, 'project'), sourceRoot = path.join(outer, 'source');
  const privateRoot = path.join(root, '.nomera-shift'), profileFile = path.join(privateRoot, 'profile.json');
  fs.mkdirSync(privateRoot, { recursive: true });
  fs.mkdirSync(path.join(root, 'data')); fs.mkdirSync(path.join(root, 'artifacts'));
  const sourceFile = path.join(root, 'data', 'source-private-fixture.json');
  fs.writeFileSync(profileFile, JSON.stringify({
    schemaVersion: 1, projectId: 'usage-import-stdio',
    storage: { adapter: 'sqlite', file: 'tasks.sqlite' },
    artifactRoots: ['artifacts'], policy: { allowWaitRelease: false },
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    usage: { schemaVersion: 1, allowedRoots: ['data'],
      ...(maxSourceBytes === undefined ? {} : { maxSourceBytes }),
      sources: [{ id: 'sdk', adapter: 'openai-api', path: 'data/source-private-fixture.json', scopeId: 'fixture-account',
        context: { agentId: 'source-agent', taskId: 'source-task', sessionId: 'source-session',
          role: 'developer', phase: 'development', machineId: 'fixture-machine' } }],
    },
  }));
  const request = (id, input, output) => ({ id, model: 'test-model', created_at: 1796551200,
    usage: { input_tokens: input, output_tokens: output },
    output: [{ text: RAW + ' ' + sourceFile }], api_key: RAW });
  const sourceBytes = Buffer.from(JSON.stringify([
    request('resp-one', '9007199254740993', '20'),
    request('resp-two', '9007199254740997', '30'),
  ]) + '\n', 'utf8');
  fs.writeFileSync(sourceFile, sourceBytes);
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'usage-import-source-only',
  }));
  const cleanups = [];
  t.after(async () => {
    const failures = [];
    for (const close of cleanups.reverse()) try { await close(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owned usage import transports did not close; retain fixture.');
    fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const profile = discoverProject(root, root, {
    capability: 'usage', resolveArtifactRoots: false, validateCapabilityProfiles: false,
  });
  const ledger = path.join(privateRoot, 'usage', 'ledger.sqlite');
  assert.equal(fs.existsSync(path.dirname(ledger)), false, 'Fixture must not pre-import the source.');
  const immutable = [profileFile, sourceFile].map(file => [file, hash(fs.readFileSync(file))]);
  return { outer, root, sourceRoot, privateRoot, sourceFile, sourceBytes, profile, ledger, immutable, cleanups,
    taskStore: path.join(privateRoot, 'tasks.sqlite') };
}

async function deadline(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Owned usage import stdio request timed out')), 20000);
    })]);
  } finally { clearTimeout(timer); }
}

async function connect(t, f, era, { caller = true, root = f.root } = {}) {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/client'), import('@modelcontextprotocol/client/stdio'),
  ]);
  const env = { TMPDIR: f.outer, TMP: f.outer, TEMP: f.outer,
    NOMERA_SHIFT_SESSION_ID: 'not-a-session-uuid', NOMERA_SHIFT_AGENT: 'not-the-launch-caller' };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path'])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  const incoming = [], outgoing = [], errors = [], ids = new Map();
  let nextWireId, stderr = '';
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, '--project', root, ...(caller ? ['--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name] : [])],
    cwd: f.outer, env, stderr: 'pipe',
  });
  // Observe the actual SDK/child wire; translate only correlation IDs.
  // No native importer, ledger, tool result, or child filesystem API is replaced.
  const observed = new Proxy(transport, {
    set(target, property, value) {
      if (property === 'onmessage') target.onmessage = (message, ...rest) => {
        incoming.push(structuredClone(message));
        if (ids.has(message.id)) {
          const original = ids.get(message.id); ids.delete(message.id);
          return value?.({ ...message, id: original }, ...rest);
        }
        return value?.(message, ...rest);
      };
      else if (property === 'onerror') target.onerror = error => { errors.push(error); return value?.(error); };
      else Reflect.set(target, property, value, target);
      return true;
    },
    get(target, property) {
      if (property === 'send') return (message, ...rest) => {
        let wire = message;
        if (message.method === 'tools/call' && nextWireId !== undefined) {
          assert.equal(ids.has(nextWireId), false);
          ids.set(nextWireId, message.id); wire = { ...message, id: nextWireId }; nextWireId = undefined;
        }
        outgoing.push(structuredClone(wire));
        return target.send(wire, ...rest);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const client = new Client({ name: 'usage-import-stdio', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  let closing;
  const close = () => closing ??= deadline(client.close());
  f.cleanups.push(close);
  const pending = client.connect(observed);
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  try { await deadline(pending); }
  catch (error) { t.diagnostic(JSON.stringify({ era, caller, stderr })); throw error; }
  assert.equal(client.getProtocolEra(), era);
  async function catalogue() {
    const tools = []; let cursor, pages = 0;
    do {
      assert.ok(pages++ < 100);
      const page = await deadline(client.listTools(cursor === undefined ? {} : { cursor }));
      tools.push(...page.tools); cursor = page.nextCursor;
    } while (cursor !== undefined);
    return tools;
  }
  async function call(name, args, wireId) {
    const start = incoming.length, sent = outgoing.length;
    assert.equal(nextWireId, undefined); nextWireId = wireId;
    const normalized = await deadline(client.callTool({ name, arguments: args }));
    const requests = outgoing.slice(sent).filter(message => message.method === 'tools/call');
    assert.equal(requests.length, 1, 'One requested import must issue one wire call.');
    const frame = incoming.slice(start).find(message =>
      message.id === requests[0].id && Array.isArray(message.result?.content));
    assert.ok(frame, 'The actual child returns one complete tool result.');
    assert.equal(frame.error, undefined);
    assert.ok(bytes(frame) <= 2048, 'Actual RPC ID, escaping, metadata and newline must fit.');
    const result = frame.result;
    assert.equal(result.content.length, 1);
    assert.deepEqual(Object.keys(result.content[0]).sort(), ['text', 'type']);
    assert.equal(result.content[0].type, 'text');
    assert.equal(Object.hasOwn(result, 'structuredContent'), false);
    assert.ok(bytes({ content: result.content, ...(Object.hasOwn(result, 'isError') ? { isError: result.isError } : {}) }) <= 1792);
    assert.deepEqual(normalized.content, result.content);
    assert.equal(normalized.isError ?? false, result.isError ?? false);
    if (era === 'modern') {
      assert.equal(result.resultType, 'complete');
      assert.equal(result._meta?.['io.modelcontextprotocol/serverInfo']?.name, 'nomera-shift-mcp');
    } else assert.equal(Object.hasOwn(result, 'resultType'), false);
    if (wireId !== undefined) {
      assert.equal(requests[0].id, wireId); assert.equal(frame.id, wireId); assert.equal(ids.size, 0);
    }
    noPrivateText(JSON.stringify(frame), f);
    return { frame, result, value: JSON.parse(result.content[0].text) };
  }
  async function refusal(args, code, wireId = MAX_ID) {
    const response = await call(TOOL, args, wireId);
    assert.equal(response.result.isError, true);
    assert.equal(response.value.ok, false);
    assert.equal(response.value.error?.code, code);
    return response;
  }
  function report() {
    assert.deepEqual(errors, []); assert.equal(stderr, '');
    t.diagnostic(JSON.stringify({ era,
      calls: outgoing.filter(message => message.method === 'tools/call').length,
      maximumFrameBytes: Math.max(0, ...incoming.filter(message => message.result?.content).map(bytes)),
    }));
  }
  return { catalogue, call, refusal, close, report };
}

function noPrivateText(text, f) {
  for (const marker of [RAW, path.basename(f.outer), 'source-private-fixture.json'])
    assert.equal(text.includes(marker), false, 'Private source/profile text leaked: ' + marker);
}
function noTaskStore(f) {
  for (const suffix of ['', '-journal', '-wal', '-shm'])
    assert.equal(fs.existsSync(f.taskStore + suffix), false);
  for (const [file, digest] of f.immutable) assert.equal(hash(fs.readFileSync(file)), digest);
}
function completeReceipt(response, f, unchanged) {
  assert.notEqual(response.result.isError, true, JSON.stringify(response.value));
  const receipt = response.value;
  assert.deepEqual(Object.keys(receipt).sort(), RECEIPT_KEYS);
  assert.deepEqual(receipt, {
    ok: true, sourceId: 'sdk', status: unchanged ? 'unchanged' : 'imported',
    inserted: unchanged ? 0 : 2, updated: 0, duplicates: 0, conflicts: 0,
    parsedBytes: unchanged ? 0 : f.sourceBytes.length, observedSourceBytes: f.sourceBytes.length,
    coverage: COVERAGE, checkpoint: { offset: f.sourceBytes.length, sha256: hash(f.sourceBytes) },
    collectedBy: ACTOR.sessionUuid,
  });
  return receipt;
}
function persisted(f, receipt) {
  const view = readUsage(f.profile);
  assert.equal(view.initialized, true); assert.equal(view.totalRecords, 2);
  assert.equal(view.records.length, 2); assert.equal(view.conflicts, 0); assert.equal(view.excludedRecords, 0);
  assert.equal(view.sources.length, 1); assert.equal(view.sources[0].id, 'sdk');
  assert.deepEqual(view.sources[0].coverage, receipt.coverage);
  assert.deepEqual(view.sources[0].checkpoint, receipt.checkpoint);
  assert.deepEqual(Object.fromEntries(view.records.map(record => {
    assert.equal(record.agentId, 'source-agent', 'Collector attribution must not rewrite source attribution.');
    return [record.source.requestId, {
      input: record.metrics.inputTokens.value, output: record.metrics.outputTokens.value,
      inputQuality: record.metrics.inputTokens.quality, outputQuality: record.metrics.outputTokens.quality,
    }];
  })), {
    'resp-one': { input: '9007199254740993', output: '20', inputQuality: 'measured', outputQuality: 'measured' },
    'resp-two': { input: '9007199254740997', output: '30', inputQuality: 'measured', outputQuality: 'measured' },
  });
  assert.equal(view.records.reduce((sum, record) => sum + BigInt(record.metrics.inputTokens.value), 0n).toString(), '18014398509481990');
  assert.equal(view.records.reduce((sum, record) => sum + BigInt(record.metrics.outputTokens.value), 0n).toString(), '50');
  noPrivateText(JSON.stringify(view), f); noTaskStore(f);
  assert.deepEqual(fs.readdirSync(f.privateRoot).sort(), ['profile.json', 'usage']);
  return view;
}

for (const era of ['legacy', 'modern']) {
  test(era + ' usage import stdio commits full native receipts and preserves unchanged checkpoint with maximum RPC ID', { timeout: 60000 }, async t => {
    const f = fixture(t), before = snapshot(f.root), session = await connect(t, f, era);
    const catalogue = await session.catalogue();
    assert.equal(catalogue.length, 67);
    assert.equal(catalogue.filter(tool => tool.name === 'shift_blockers').length, 1);
    assert.equal(catalogue.find(tool => tool.name === 'shift_blockers').annotations.readOnlyHint, true);
    assert.equal(catalogue.filter(tool => tool.name === 'shift_changes').length, 1);
    assert.equal(catalogue.find(tool => tool.name === 'shift_changes').annotations.readOnlyHint, true);
    assert.equal(catalogue.filter(tool => tool.name === 'shift_brief').length, 1);
    assert.equal(catalogue.find(tool => tool.name === 'shift_brief').annotations.readOnlyHint, true);
    const tools = catalogue.filter(tool => tool.name === TOOL);
    assert.equal(tools.length, 1);
    assert.equal(tools[0].annotations.readOnlyHint, false);
    assert.deepEqual(tools[0].inputSchema, {
      type: 'object', properties: { sourceId: { type: 'string', minLength: 1, maxLength: 256 } },
      required: ['sourceId'], additionalProperties: false,
    });
    assert.deepEqual(snapshot(f.root), before, 'Startup/catalogue must not initialize either ledger.');
    const first = completeReceipt(await session.call(TOOL, { sourceId: 'sdk' }, MAX_ID), f, false);
    const firstView = persisted(f, first);
    const repeated = completeReceipt(await session.call(TOOL, { sourceId: 'sdk' }, MAX_ID), f, true);
    const repeatedView = persisted(f, repeated);
    assert.deepEqual(repeated.checkpoint, first.checkpoint);
    assert.deepEqual(repeatedView.records, firstView.records);
    assert.equal(repeatedView.sources[0].lastImportedAt, firstView.sources[0].lastImportedAt);
    assert.equal(typeof repeatedView.sources[0].lastCheckedAt, 'string');
    // Unchanged import still commits checkedAt; the SQLite byte hash is not invariant.
    session.report();
  });

  test(era + ' usage import rejects client authority, raw input and unknown source before ledger creation', { timeout: 60000 }, async t => {
    const f = fixture(t), before = snapshot(f.root), session = await connect(t, f, era);
    for (const input of [
      {}, { sourceId: '' }, { sourceId: null }, { sourceId: 1 }, { sourceId: [] }, { sourceId: 'x'.repeat(257) },
      { sourceId: 'sdk', actor: { sessionUuid: OTHER } }, { sourceId: 'sdk', agentId: OTHER },
      { sourceId: 'sdk', collectedBy: OTHER }, { sourceId: 'sdk', project: f.sourceRoot },
      { sourceId: 'sdk', path: f.sourceFile }, { sourceId: 'sdk', raw: RAW },
      { sourceId: 'sdk', records: [{ usage: { input_tokens: '1' } }] },
      { sourceId: 'sdk', context: {} }, { sourceId: 'sdk', operationContext: {} },
      { sourceId: 'sdk', parse: 'client-parser' }, { sourceId: 'sdk', outputFits: true },
    ]) await session.refusal(input, 'MCP_INPUT_INVALID');
    for (const sourceId of ['not-configured', '../outside.json', f.sourceFile])
      await session.refusal({ sourceId }, 'USAGE_SOURCE_UNKNOWN');
    assert.deepEqual(snapshot(f.root), before);
    assert.equal(fs.existsSync(path.dirname(f.ledger)), false);
    noTaskStore(f); session.report();
  });

  test(era + ' usage import is absent from read-only and source-only stdio without creating storage', { timeout: 60000 }, async t => {
    const f = fixture(t), before = snapshot(f.root), sourceBefore = snapshot(f.sourceRoot);
    for (const options of [{ caller: false }, { root: f.sourceRoot }]) {
      const session = await connect(t, f, era, options);
      assert.equal((await session.catalogue()).some(tool => tool.name === TOOL), false);
      await session.refusal({ sourceId: 'sdk' }, 'MCP_TOOL_NOT_FOUND');
      session.report(); await session.close();
    }
    assert.deepEqual(snapshot(f.root), before); assert.deepEqual(snapshot(f.sourceRoot), sourceBefore);
    assert.equal(fs.existsSync(path.dirname(f.ledger)), false);
    noTaskStore(f);
  });

  test(era + ' usage import preserves a real over-limit source and returns native refusal before storage creation', { timeout: 60000 }, async t => {
    const f = fixture(t, { maxSourceBytes: 1 }), before = snapshot(f.root);
    assert.ok(fs.statSync(f.sourceFile).size > 1);
    const session = await connect(t, f, era);
    await session.refusal({ sourceId: 'sdk' }, 'USAGE_SOURCE_TOO_LARGE');
    assert.deepEqual(snapshot(f.root), before);
    assert.equal(fs.existsSync(path.dirname(f.ledger)), false);
    noTaskStore(f); session.report();
  });
}
