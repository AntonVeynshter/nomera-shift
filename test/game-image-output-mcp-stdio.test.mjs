import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const TOOL = 'shift_game_image_output';
const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'image-stdio-caller' };
const OTHER = '22222222-2222-4222-8222-222222222222';
const MAX_ID = '"\\'.repeat(127) + 'ab';
assert.equal(Buffer.byteLength(JSON.stringify(MAX_ID), 'utf8'), 512);
const bin = fileURLToPath(new URL('../bin/nomera-shift-mcp.mjs', import.meta.url));
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const hash = value => createHash('sha256').update(value).digest('hex');
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
const pngBytes = Buffer.from(PNG, 'base64');
const providerSource = [
  "import fs from 'node:fs';",
  'export const gameProviderApiVersion=1;',
  'export function createGameProvider({configuration:c}) {',
  " const invalid=()=>{throw Object.assign(new Error('fixture arguments invalid'),{code:'GAME_ARGUMENTS_INVALID'});};",
  ' return {',
  '  parse(){invalid();},describe(){return [];},',
  '  validate(operation,args){',
  "   if(!['capture','observe'].includes(operation)||!args||Object.keys(args).some(k=>!['sessionId','agentId'].includes(k)))invalid();",
  '   return {...args};',
  '  },',
  '  async execute(operation,args){',
  "   fs.appendFileSync(c.log,JSON.stringify({operation,args})+'\\n');",
  "   const behavior=JSON.parse(fs.readFileSync(c.behaviorFile,'utf8'));",
  "   if(behavior.createFile)fs.writeFileSync(behavior.createFile,'Existing competing file.\\n',{flag:'wx'});",
  "   return JSON.parse(fs.readFileSync(c.responseFile,'utf8'));",
  '  },',
  ' };',
  '}',
].join('\n');

function fixture(t) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const outer = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-image-stdio-')));
  const root = path.join(outer, 'p'), sourceRoot = path.join(outer, 'source');
  const privateRoot = path.join(root, '.nomera-shift'), artifacts = path.join(root, 'artifacts');
  fs.mkdirSync(privateRoot, { recursive: true });
  fs.mkdirSync(artifacts);
  const profileFile = path.join(privateRoot, 'profile.json');
  const log = path.join(root, 'calls.jsonl'), responseFile = path.join(root, 'response.json');
  const behaviorFile = path.join(root, 'behavior.json');
  const response = { code: 0, text: 'One original image.\n' + 'Scene "A" \\ path-ø.\n'.repeat(25),
    structuredContent: { sessionId: 'image-stdio-session', frameRecorded: true },
    content: [{ type: 'image', mimeType: 'image/png', data: PNG }] };
  fs.writeFileSync(responseFile, JSON.stringify(response));
  fs.writeFileSync(behaviorFile, '{}');
  fs.writeFileSync(path.join(root, 'provider.mjs'), providerSource);
  fs.writeFileSync(profileFile, JSON.stringify({
    schemaVersion: 1, projectId: 'image-stdio',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['artifacts'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] }, policy: {},
    game: { adapter: 'module', module: 'provider.mjs', sha256: hash(providerSource),
      operations: ['capture', 'observe'], configuration: { log, responseFile, behaviorFile } },
  }));
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'image-source-only',
  }));
  const cleanups = [];
  t.after(async () => {
    const failures = [];
    for (const close of cleanups.reverse()) try { await close(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owned image MCP transports did not close; retain fixture.');
    fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return {
    outer, root, sourceRoot, privateRoot, artifacts, response, behaviorFile, cleanups,
    input: { sessionId: 'image-stdio-session', agentId: ACTOR.sessionUuid },
    file: name => path.join(artifacts, name),
    calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [],
  };
}

async function deadline(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Owned image MCP stdio request timed out')), 20000);
    })]);
  } finally { clearTimeout(timer); }
}

async function connect(t, f, era, { caller = true, root = f.root } = {}) {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/client'), import('@modelcontextprotocol/client/stdio'),
  ]);
  const env = { TMPDIR: f.outer, TMP: f.outer, TEMP: f.outer,
    NOMERA_SHIFT_SESSION_ID: OTHER, NOMERA_SHIFT_AGENT: 'not-the-launch-caller' };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path'])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  const incoming = [], outgoing = [], errors = [], ids = new Map();
  let nextWireId, stderr = '';
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bin, '--project', root, ...(caller ? ['--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name] : [])],
    cwd: f.outer, env, stderr: 'pipe',
  });
  // The SDK still sends/receives the real child process. Capture the full wire
  // message before translating only its ID back to Client's correlation value.
  const observed = new Proxy(transport, {
    set(target, property, value) {
      if (property === 'onmessage') target.onmessage = (message, ...rest) => {
        incoming.push(structuredClone(message));
        if (ids.has(message.id)) {
          const original = ids.get(message.id);
          ids.delete(message.id);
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
          ids.set(nextWireId, message.id);
          wire = { ...message, id: nextWireId };
          nextWireId = undefined;
        }
        outgoing.push(structuredClone(wire));
        return target.send(wire, ...rest);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const client = new Client({ name: 'image-output-stdio', version: '1' }, {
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
    const tools = [];
    let cursor, pages = 0;
    do {
      assert.ok(pages++ < 100);
      const page = await deadline(client.listTools(cursor === undefined ? {} : { cursor }));
      tools.push(...page.tools);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return tools;
  }
  async function call(name, args, wireId) {
    const start = incoming.length, sent = outgoing.length;
    assert.equal(nextWireId, undefined);
    nextWireId = wireId;
    const normalized = await deadline(client.callTool({ name, arguments: args }));
    const requests = outgoing.slice(sent).filter(message => message.method === 'tools/call');
    assert.equal(requests.length, 1);
    const frame = incoming.slice(start).find(message =>
      message.id === requests[0].id && Array.isArray(message.result?.content));
    assert.ok(frame, 'The actual stdio server returns one tool result.');
    assert.equal(frame.error, undefined, 'A native refusal remains an ordinary tool result.');
    assert.ok(bytes(frame) <= 2048, 'Actual RPC ID, escaping, SDK metadata and newline all fit 2048 bytes.');
    const result = frame.result;
    assert.equal(result.content.length, 1, 'The export tool returns only its receipt, not inline media.');
    assert.deepEqual(Object.keys(result.content[0]).sort(), ['text', 'type']);
    assert.equal(result.content[0].type, 'text');
    assert.equal(Object.hasOwn(result, 'structuredContent'), false);
    assert.ok(bytes({ content: result.content, ...(Object.hasOwn(result, 'isError') ? { isError: result.isError } : {}) }) <= 1792);
    assert.deepEqual(normalized.content, result.content);
    assert.equal(normalized.isError ?? false, result.isError ?? false);
    if (wireId !== undefined) {
      assert.equal(requests[0].id, wireId);
      assert.equal(frame.id, wireId);
      assert.equal(ids.size, 0);
    }
    return { frame, result, value: JSON.parse(result.content[0].text) };
  }
  async function refusal(name, args, code, id) {
    const response = await call(name, args, id);
    assert.equal(response.result.isError, true);
    assert.equal(response.value.ok, false);
    assert.equal(response.value.error?.code, code);
    return response;
  }
  function report() {
    assert.deepEqual(errors, []);
    assert.equal(stderr, '');
    t.diagnostic(JSON.stringify({ era,
      calls: outgoing.filter(message => message.method === 'tools/call').length,
      maximumFrameBytes: Math.max(0, ...incoming.filter(message => message.result?.content).map(bytes)),
    }));
  }
  return { call, refusal, catalogue, report, close };
}

function nativeReceipt(response, file, operation, state = 'SAVED') {
  const value = response.value;
  assert.equal(value.kind, 'game-image-output');
  assert.equal(value.projectId, 'image-stdio');
  assert.equal(value.operation, operation);
  assert.equal(value.providerCalled, true, JSON.stringify(value));
  assert.equal(value.providerResponseReceived, true);
  assert.equal(value.providerExitCode, 0);
  assert.equal(value.requestAttempted, true);
  assert.equal(value.artifact.state, state);
  assert.equal(value.artifact.path, file);
  assert.equal(value.artifact.readbackVerified, state === 'SAVED');
  assert.equal(value.retryOperation, false);
  assert.equal(value.visualAcceptance, false);
  assert.deepEqual(value.image, { mimeType: 'image/png', bytes: pngBytes.length, sha256: hash(pngBytes) });
  assert.match(value.detail, /^details:[a-f0-9-]{36}$/);
  assert.equal(JSON.stringify(response.frame).includes(PNG), false);
  return value;
}
function noOtherAuthority(f) {
  const allowed = new Set(['profile.json', 'details', 'details-index', 'details-retention.sqlite']);
  for (const name of fs.readdirSync(f.privateRoot)) assert.ok(allowed.has(name), 'Unexpected project authority or admission: ' + name);
  assert.equal(fs.existsSync(path.join(f.root, 'missing-helper.exe')), false);
}
async function detailThroughMcp(session, f, reference, operation) {
  const file = path.join(f.privateRoot, 'details', reference.slice('details:'.length) + '.json');
  const original = fs.readFileSync(file), names = fs.readdirSync(path.dirname(file)).sort();
  const chunks = [];
  let offset = 0, pages = 0;
  while (true) {
    assert.ok(pages++ < 40);
    const response = await session.call('shift_details_show', { detail: reference, offset });
    assert.notEqual(response.result.isError, true);
    const page = response.value;
    assert.equal(page.kind, 'detail-page');
    assert.equal(page.detail, reference);
    assert.equal(page.offset, offset);
    assert.equal(page.totalBytes, original.length);
    const chunk = Buffer.from(page.chunk, 'utf8');
    assert.deepEqual(chunk, original.subarray(offset, offset + chunk.length));
    chunks.push(chunk);
    const end = offset + chunk.length;
    assert.equal(page.nextOffset, end < original.length ? end : null);
    if (page.nextOffset === null) break;
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.deepEqual(Buffer.concat(chunks), original);
  const value = JSON.parse(original);
  assert.equal(value.kind, 'game-result');
  assert.equal(value.operation, operation);
  assert.equal(value.text, f.response.text);
  assert.deepEqual(value.result, f.response.structuredContent);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), names);
}

for (const era of ['legacy', 'modern']) {
  test(era + ' image export stdio saves capture and observe once and reads native details', { timeout: 60000 }, async t => {
    const f = fixture(t), session = await connect(t, f, era);
    const tool = (await session.catalogue()).find(item => item.name === TOOL);
    assert.ok(tool);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['file', 'input', 'operation']);
    assert.deepEqual(tool.inputSchema.properties.operation.enum, ['capture', 'observe']);
    for (const [index, operation] of ['capture', 'observe'].entries()) {
      const file = f.file(operation + '.png');
      const response = await session.call(TOOL, { operation, input: f.input, file }, index === 0 ? MAX_ID : undefined);
      assert.notEqual(response.result.isError, true, JSON.stringify(response.value));
      assert.equal(response.value.ok, true);
      const receipt = nativeReceipt(response, file, operation);
      assert.deepEqual(fs.readFileSync(file), pngBytes);
      assert.equal(f.calls().length, index + 1);
      assert.deepEqual(f.calls()[index], { operation, args: { ...f.input, agentId: ACTOR.sessionUuid } });
      await detailThroughMcp(session, f, receipt.detail, operation);
      assert.equal(f.calls().length, index + 1, 'Reading native details never recaptures or observes again.');
    }
    noOtherAuthority(f);
    session.report();
  });

  test(era + ' image export rejects unknown and authority arguments and stays caller-only', { timeout: 60000 }, async t => {
    const f = fixture(t), session = await connect(t, f, era);
    const valid = { operation: 'capture', input: f.input, file: f.file('denied.png') };
    for (const args of [
      { ...valid, project: f.sourceRoot }, { ...valid, actor: { sessionUuid: OTHER } },
      { ...valid, operationContext: {} }, { ...valid, outputFits: true },
      { ...valid, operation: 'status' }, { ...valid, input: [] }, { ...valid, file: 1 },
    ]) await session.refusal(TOOL, args, 'MCP_INPUT_INVALID');
    for (const input of [
      { ...f.input, project: f.sourceRoot }, { ...f.input, actor: { sessionUuid: OTHER } },
      { ...f.input, provider: 'module' },
    ]) await session.refusal(TOOL, { ...valid, input }, 'MCP_GAME_INPUT_INVALID');
    await session.refusal(TOOL, { ...valid, input: { ...f.input, agentId: OTHER } }, 'MCP_GAME_ACTOR_MISMATCH');
    const missingActor = await session.refusal(TOOL,
      { ...valid, input: { sessionId: f.input.sessionId } }, 'AGENT_ID_REQUIRED');
    assert.equal(missingActor.value.kind, 'game-image-output');
    assert.equal(missingActor.value.providerCalled, false);
    assert.equal(missingActor.value.requestAttempted, true);
    await session.refusal(TOOL + '_unknown', valid, 'MCP_TOOL_NOT_FOUND');
    assert.equal(f.calls().length, 0);
    assert.deepEqual(fs.readdirSync(f.privateRoot), ['profile.json']);
    assert.deepEqual(fs.readdirSync(f.artifacts), []);
    session.report();
    await session.close();
    for (const options of [{ caller: false }, { root: f.sourceRoot }]) {
      const restricted = await connect(t, f, era, options);
      assert.equal((await restricted.catalogue()).some(item => item.name === TOOL), false);
      await restricted.refusal(TOOL, valid, 'MCP_TOOL_NOT_FOUND');
      restricted.report();
      await restricted.close();
    }
    assert.equal(f.calls().length, 0);
    assert.deepEqual(fs.readdirSync(f.privateRoot), ['profile.json']);
    assert.deepEqual(fs.readdirSync(path.join(f.sourceRoot, '.nomera-shift')), ['profile.json']);
  });

  test(era + ' maximum RPC ID refuses a native-valid long output before another provider call', { timeout: 60000 }, async t => {
    const f = fixture(t), session = await connect(t, f, era);
    let parent = f.artifacts;
    while (Buffer.byteLength(parent, 'utf8') < 480) parent = path.join(parent, 'p'.repeat(48));
    fs.mkdirSync(parent, { recursive: true });
    const control = path.join(parent, 'control.png'), blocked = path.join(parent, 'blocked.png');
    assert.equal(Buffer.byteLength(control), Buffer.byteLength(blocked));
    assert.ok(Buffer.byteLength(blocked) < 2048);
    // The real successful call establishes that this exact path length and
    // native receipt are valid; the following request changes only the file
    // spelling and actual encoded RPC-ID budget, not the exporter rules.
    const saved = await session.call(TOOL, { operation: 'capture', input: f.input, file: control });
    assert.notEqual(saved.result.isError, true, JSON.stringify(saved.value));
    nativeReceipt(saved, control, 'capture');
    assert.deepEqual(fs.readFileSync(control), pngBytes);
    const names = fs.readdirSync(path.join(f.privateRoot, 'details')).sort();
    const rejected = await session.refusal(TOOL,
      { operation: 'capture', input: f.input, file: blocked }, 'GAME_IMAGE_OUTPUT_LIMIT', MAX_ID);
    assert.equal(rejected.value.kind, 'game-image-output');
    assert.equal(rejected.value.error.stage, 'precheck');
    assert.equal(rejected.value.requestAttempted, false);
    assert.equal(rejected.value.providerCalled, false);
    assert.equal(rejected.value.providerResponseReceived, false);
    assert.equal(rejected.value.artifact.state, 'NOT_SAVED');
    assert.equal(rejected.value.detail, null);
    assert.equal(f.calls().length, 1);
    assert.equal(fs.existsSync(blocked), false);
    assert.deepEqual(fs.readdirSync(path.join(f.privateRoot, 'details')).sort(), names);
    noOtherAuthority(f);
    session.report();
  });

  test(era + ' image export preserves a real failed write receipt and never recaptures', { timeout: 60000 }, async t => {
    const f = fixture(t), file = f.file('occupied-after-dispatch.png');
    fs.writeFileSync(f.behaviorFile, JSON.stringify({ createFile: file }));
    const session = await connect(t, f, era);
    const response = await session.call(TOOL, { operation: 'observe', input: f.input, file });
    assert.equal(response.result.isError, true);
    assert.equal(response.value.ok, false);
    const receipt = nativeReceipt(response, file, 'observe', 'NOT_SAVED');
    assert.equal(receipt.error.stage, 'write');
    assert.equal(receipt.error.code, 'GAME_IMAGE_OUTPUT_WRITE_FAILED');
    assert.equal(receipt.error.cause, 'EEXIST');
    assert.equal(fs.readFileSync(file, 'utf8'), 'Existing competing file.\n');
    assert.equal(f.calls().length, 1);
    await detailThroughMcp(session, f, receipt.detail, 'observe');
    assert.equal(f.calls().length, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), 'Existing competing file.\n');
    noOtherAuthority(f);
    session.report();
  });
}
