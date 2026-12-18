import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { discoverProject } from '../src/profile-composition.mjs';
import { runUsageCLI } from '../src/usage-cli.mjs';
import { readUsage } from '../src/usage-ledger.mjs';
import { readUsageReport } from '../src/usage-service.mjs';
import { readUsageOutcomes } from '../src/usage-outcomes.mjs';
import { usageSummaryCsv } from '../src/usage-report.mjs';

const TOOL = 'shift_usage_export';
const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'usage-stdio-caller' };
const OTHER = '22222222-2222-4222-8222-222222222222';
const ROLE = '=Role,"QA"\nverification';
const RAW = 'SYNTHETIC_PRIVATE_USAGE_STDIO_MARKER';
const EXACT = '9007199254740993';
const MAX_ID = '"\\'.repeat(127) + 'ab';
assert.equal(Buffer.byteLength(JSON.stringify(MAX_ID), 'utf8'), 512);
const bin = fileURLToPath(new URL('../bin/nomera-shift-mcp.mjs', import.meta.url));
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const hash = value => createHash('sha256').update(value).digest('hex');

function snapshot(root) {
  const entries = [];
  const walk = (dir, relative = '') => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name), reference = path.join(relative, name);
      if (fs.lstatSync(file).isDirectory()) { entries.push([reference, 'directory']); walk(file, reference); }
      else entries.push([reference, hash(fs.readFileSync(file))]);
    }
  };
  walk(root);
  return entries;
}

async function fixture(t) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const outer = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-usage-stdio-')));
  const root = path.join(outer, 'project'), sourceRoot = path.join(outer, 'source');
  const privateRoot = path.join(root, '.nomera-shift'), profileFile = path.join(privateRoot, 'profile.json');
  fs.mkdirSync(privateRoot, { recursive: true });
  fs.mkdirSync(path.join(root, 'data')); fs.mkdirSync(path.join(root, 'artifacts'));
  const sourceFile = path.join(root, 'data', 'source-private-fixture.json');
  fs.writeFileSync(profileFile, JSON.stringify({
    schemaVersion: 1, projectId: 'usage-stdio',
    storage: { adapter: 'sqlite', file: 'tasks.sqlite' },
    artifactRoots: ['artifacts'], policy: { allowWaitRelease: false },
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    usage: { schemaVersion: 1, allowedRoots: ['data'], sources: [
      { id: 'sdk', adapter: 'openai-api', path: 'data/source-private-fixture.json', scopeId: 'fixture-account',
        context: { agentId: 'agent-one', taskId: 'task-one', sessionId: 'session-one',
          role: ROLE, phase: 'development', machineId: 'fixture-machine' } },
    ] },
  }));
  fs.writeFileSync(sourceFile, JSON.stringify({
    id: 'resp-one', model: 'test-model', created_at: 1796551200,
    usage: { input_tokens: EXACT, output_tokens: '20' },
    output: [{ text: RAW + ' ' + sourceFile }], api_key: RAW,
  }));
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'usage-source-only',
  }));
  const cleanups = [];
  t.after(async () => {
    const failures = [];
    for (const close of cleanups.reverse()) try { await close(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owned usage MCP transports did not close; retain fixture.');
    fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const imported = await runUsageCLI({
    flags: { project: root, source: 'sdk' }, positional: ['usage', 'import'],
  }, { cwd: root, env: { NOMERA_SHIFT_SESSION_ID: ACTOR.sessionUuid } });
  assert.equal(imported.exitCode, 0, imported.output);
  assert.equal(JSON.parse(imported.output).inserted, 1);
  const profile = discoverProject(root, root, {
    capability: 'usage', resolveArtifactRoots: false, validateCapabilityProfiles: false,
  });
  const ledger = path.join(privateRoot, 'usage', 'ledger.sqlite');
  const immutable = [profileFile, sourceFile, ledger].map(file => [file, hash(fs.readFileSync(file))]);
  return { outer, root, sourceRoot, privateRoot, profile, ledger, immutable, cleanups,
    exports: path.join(privateRoot, 'usage', 'exports'), taskStore: path.join(privateRoot, 'tasks.sqlite') };
}

async function deadline(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Owned usage MCP stdio request timed out')), 20000);
    })]);
  } finally { clearTimeout(timer); }
}

async function connect(t, f, era, { caller = true, root = f.root } = {}) {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/client'), import('@modelcontextprotocol/client/stdio'),
  ]);
  // A valid fixed launch caller must succeed even with this invalid environment
  // identity. The tool has no client actor field and cannot inherit this value.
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
  // This proxy observes the actual SDK/child wire. Only correlation-ID
  // translation is local; no tool result or native service is substituted.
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
  const client = new Client({ name: 'usage-export-stdio', version: '1' }, {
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
    assert.equal(requests.length, 1);
    const frame = incoming.slice(start).find(message =>
      message.id === requests[0].id && Array.isArray(message.result?.content));
    assert.ok(frame, 'The actual stdio server returns one tool result.');
    assert.equal(frame.error, undefined);
    assert.ok(bytes(frame) <= 2048, 'Actual RPC ID, escaping, SDK metadata and newline fit 2048 bytes.');
    const result = frame.result;
    assert.equal(result.content.length, 1);
    assert.deepEqual(Object.keys(result.content[0]).sort(), ['text', 'type']);
    assert.equal(result.content[0].type, 'text');
    assert.equal(Object.hasOwn(result, 'structuredContent'), false);
    assert.ok(bytes({ content: result.content, ...(Object.hasOwn(result, 'isError') ? { isError: result.isError } : {}) }) <= 1792);
    assert.deepEqual(normalized.content, result.content);
    assert.equal(normalized.isError ?? false, result.isError ?? false);
    if (wireId !== undefined) {
      assert.equal(requests[0].id, wireId); assert.equal(frame.id, wireId); assert.equal(ids.size, 0);
    }
    return { frame, result, value: JSON.parse(result.content[0].text) };
  }
  async function refusal(name, args, code, wireId) {
    const response = await call(name, args, wireId);
    assert.equal(response.result.isError, true);
    assert.equal(response.value.ok, false);
    assert.equal(response.value.error?.code, code);
    noPrivateText(JSON.stringify(response.frame), f);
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
    assert.equal(text.includes(marker), false, 'Private source/profile data leaked: ' + marker);
}
function noTaskStore(f) {
  for (const suffix of ['', '-journal', '-wal', '-shm'])
    assert.equal(fs.existsSync(f.taskStore + suffix), false);
  assert.deepEqual(fs.readdirSync(f.privateRoot).sort(), ['profile.json', 'usage']);
  for (const [file, digest] of f.immutable) assert.equal(hash(fs.readFileSync(file)), digest);
}
function nativeReport(f, input) {
  let outcomes = null;
  if (input.outcomes === true) {
    const ids = [...new Set(readUsage(f.profile).records.map(record => record.taskId).filter(Boolean))];
    outcomes = readUsageOutcomes(f.profile, ids);
  }
  return readUsageReport(f.profile, {
    filters: input.filters ?? {}, groupBy: input.groupBy ?? null, outcomes,
  });
}
function saved(response, f, input) {
  assert.notEqual(response.result.isError, true, JSON.stringify(response.value));
  const receipt = response.value, format = input.format ?? 'json';
  assert.match(receipt.export, /^\.nomera-shift\/usage\/exports\/[0-9a-f-]{36}\.(json|csv)$/u);
  assert.ok(receipt.export.endsWith('.' + format));
  const file = path.resolve(f.root, receipt.export);
  assert.equal(path.dirname(file), f.exports);
  const actual = fs.readFileSync(file), report = nativeReport(f, input);
  const expected = Buffer.from(format === 'json' ? JSON.stringify(report, null, 2) + '\n' : usageSummaryCsv(report));
  assert.deepEqual(actual, expected, 'The actual stdio export uses the native ledger report and encoder.');
  assert.deepEqual(receipt, { ok: true, schemaVersion: 1, projectId: f.profile.projectId,
    export: receipt.export, bytes: actual.length, sha256: hash(actual), format });
  noPrivateText(actual.toString('utf8'), f); noPrivateText(JSON.stringify(response.frame), f);
  noTaskStore(f);
  return { report, text: actual.toString('utf8'), file };
}

// Independent decoder from the existing CSV regression style: embedded
// commas/newlines and doubled quotes cannot be checked with split(',').
function decodeCsv(csv) {
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const char = csv[i];
    if (char === '"') {
      if (quoted && csv[i + 1] === '"') { cell += '"'; i++; } else quoted = !quoted;
    } else if (char === ',' && !quoted) { row.push(cell); cell = ''; }
    else if (char === '\r' && csv[i + 1] === '\n' && !quoted) {
      row.push(cell); rows.push(row); row = []; cell = ''; i++;
    } else cell += char;
  }
  assert.equal(quoted, false); assert.deepEqual(row, []); assert.equal(cell, '');
  const [header, ...values] = rows;
  for (const fields of values) assert.equal(fields.length, header.length);
  return { header, rows: values.map(fields => Object.fromEntries(header.map((key, index) => [key, fields[index]]))) };
}

for (const era of ['legacy', 'modern']) {
  test(era + ' usage export stdio preserves native JSON, exact decimals and safe grouped CSV', { timeout: 60000 }, async t => {
    const f = await fixture(t), before = snapshot(f.root), session = await connect(t, f, era);
    const tool = (await session.catalogue()).find(item => item.name === TOOL);
    assert.ok(tool); assert.equal(tool.annotations.readOnlyHint, false);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['filters', 'format', 'groupBy', 'outcomes']);
    assert.deepEqual(tool.inputSchema.required ?? [], []);
    assert.deepEqual(snapshot(f.root), before, 'Startup and catalogue do not create an export or task Store.');
    const first = saved(await session.call(TOOL, {}, MAX_ID), f, {});
    assert.equal(first.report.totals.inputTokens.measured, EXACT);
    assert.equal(first.report.outcomes.projectId, null);
    assert.equal(first.report.outcomes.acceptedTasks, null);
    const input = { format: 'csv', filters: { role: ROLE, agentId: 'agent-one', taskId: 'task-one', quality: 'measured' }, groupBy: 'role' };
    const second = saved(await session.call(TOOL, input), f, input);
    assert.equal(second.report.groups[0].key, ROLE);
    const csv = decodeCsv(second.text);
    assert.equal(csv.header.length, 15);
    assert.equal(csv.header.at(-1), 'omittedGroups');
    assert.ok(csv.rows.every(row => row.omittedGroups === '0'));
    const group = csv.rows.find(row => row.kind === 'usage' && row.metric === 'inputTokens' && row.groupKind === 'value');
    assert.equal(group.groupBy, 'role'); assert.equal(group.group, "'" + ROLE); assert.equal(group.measured, EXACT);
    const aggregate = csv.rows.find(row => row.kind === 'usage' && row.metric === 'inputTokens' && row.groupKind === 'aggregate');
    assert.equal(aggregate.groupBy, ''); assert.equal(aggregate.group, 'all'); assert.equal(aggregate.measured, EXACT);
    assert.deepEqual(fs.readdirSync(f.exports).sort(), [path.basename(first.file), path.basename(second.file)].sort());
    session.report();
  });

  test(era + ' usage export rejects client authority and malformed arguments before file creation and stays caller-only', { timeout: 60000 }, async t => {
    const f = await fixture(t), before = snapshot(f.root), sourceBefore = snapshot(f.sourceRoot);
    const session = await connect(t, f, era);
    for (const input of [
      { report: { totals: {} } }, { path: path.join(f.outer, 'client-selected.json') },
      { project: f.sourceRoot }, { actor: { sessionUuid: OTHER } }, { agentId: OTHER },
      { context: {} }, { operationContext: {} }, { outputFits: true },
      { outcomes: { authority: 'shift-task-store', tasks: [], complete: true } },
      { outcomes: [] }, { outcomes: 'yes' }, { filters: [] }, { filters: { provider: ['openai'] } },
      { format: 'xml' }, { groupBy: [] },
    ]) await session.refusal(TOOL, input, 'MCP_INPUT_INVALID');
    await session.refusal(TOOL + '_unknown', {}, 'MCP_TOOL_NOT_FOUND', MAX_ID);
    assert.deepEqual(snapshot(f.root), before); assert.equal(fs.existsSync(f.exports), false);
    session.report(); await session.close();
    for (const options of [{ caller: false }, { root: f.sourceRoot }]) {
      const restricted = await connect(t, f, era, options);
      assert.equal((await restricted.catalogue()).some(tool => tool.name === TOOL), false);
      await restricted.refusal(TOOL, {}, 'MCP_TOOL_NOT_FOUND', MAX_ID);
      restricted.report(); await restricted.close();
    }
    assert.deepEqual(snapshot(f.root), before); assert.deepEqual(snapshot(f.sourceRoot), sourceBefore);
    assert.equal(fs.existsSync(path.join(f.outer, 'client-selected.json')), false);
    noTaskStore(f);
  });

  test(era + ' usage export explicit outcomes observes a real absent task Store without inventing acceptance', { timeout: 60000 }, async t => {
    const f = await fixture(t), session = await connect(t, f, era);
    const input = { outcomes: true };
    const exported = saved(await session.call(TOOL, input, MAX_ID), f, input);
    assert.deepEqual(exported.report.outcomes, {
      authority: null, projectId: f.profile.projectId, snapshotComplete: false, snapshotId: null,
      acceptedTasks: null, technicalTasks: null, taskIds: 1, unassignedRecords: 0,
      reason: 'TASK_STORE_NOT_OBSERVED', evidence: [],
    });
    assert.deepEqual(exported.report.perAcceptedTask, { inputTokens: null, outputTokens: null, durationMs: null });
    assert.ok(exported.report.perAcceptedTaskReasons.includes('ACCEPTED_OUTCOME_REQUIRED'));
    assert.equal(exported.report.totals.inputTokens.measured, EXACT);
    assert.deepEqual(fs.readdirSync(f.exports), [path.basename(exported.file)]);
    noTaskStore(f); session.report();
  });

  test(era + ' usage export preserves a real conflicting exports-path file and reports its native refusal', { timeout: 60000 }, async t => {
    const f = await fixture(t);
    const sentinel = Buffer.from('A real ordinary file already occupies the exports directory path.\n');
    fs.writeFileSync(f.exports, sentinel, { flag: 'wx' });
    const before = snapshot(f.root), session = await connect(t, f, era);
    const response = await session.refusal(TOOL, {}, 'SYMLINK_PATH_REFUSED', MAX_ID);
    assert.equal(Object.hasOwn(response.value, 'export'), false);
    assert.deepEqual(fs.readFileSync(f.exports), sentinel);
    assert.deepEqual(snapshot(f.root), before);
    noTaskStore(f); session.report();
  });
}
