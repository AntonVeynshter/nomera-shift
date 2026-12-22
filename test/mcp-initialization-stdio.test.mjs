import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createSqliteClient } from '../src/sqlite-client.mjs';

const mcpBin = fileURLToPath(new URL('../bin/nomera-shift-mcp.mjs', import.meta.url));
const frameBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const maximumId = 'i'.repeat(510);
assert.equal(Buffer.byteLength(JSON.stringify(maximumId), 'utf8'), 512);

function fixture(t) {
  const outer = fs.realpathSync.native(fs.mkdtempSync(
    path.join(fs.realpathSync.native(os.tmpdir()), 'shift-init-mcp-stdio-')));
  const root = path.join(outer, 'selected'), other = path.join(outer, 'other');
  for (const directory of [root, other]) {
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'sentinel.txt'), 'Preserve this existing project file.\n');
  }
  const cleanups = [];
  t.after(async () => {
    const failures = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned MCP transports did not close; retain fixture.');
    fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return { outer, root, other, cleanups };
}

function tree(root) {
  const result = [];
  function visit(directory, prefix = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name), relative = prefix + name, stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) result.push([relative, 'link', fs.readlinkSync(file)]);
      else if (stat.isDirectory()) { result.push([relative, 'directory']); visit(file, relative + '/'); }
      else result.push([relative, createHash('sha256').update(fs.readFileSync(file)).digest('hex')]);
    }
  }
  visit(root);
  return result;
}

async function deadline(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Owned initializer SDK request timed out')), 20000);
    })]);
  } finally { clearTimeout(timer); }
}

async function connect(t, f, era, mode) {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/client'), import('@modelcontextprotocol/client/stdio'),
  ]);
  const env = { TMPDIR: f.outer, TMP: f.outer, TEMP: f.outer };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path'])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  const incoming = [], outgoing = [], transportErrors = [], ids = new Map();
  let nextWireId, stderr = '';
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpBin, '--project', f.root, '--initialize', mode],
    cwd: f.outer, env, stderr: 'pipe',
  });
  // Observe real stdio frames before Client normalization. The optional ID
  // translation changes only the envelope sent to the actual server; its
  // response is retained whole before restoring Client's private correlation ID.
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
      else if (property === 'onerror') target.onerror = error => {
        transportErrors.push(error); return value?.(error);
      };
      else Reflect.set(target, property, value, target);
      return true;
    },
    get(target, property) {
      if (property === 'send') return (message, ...rest) => {
        let wire = message;
        if (message.method === 'tools/call' && nextWireId !== undefined) {
          assert.ok(Object.hasOwn(message, 'id'));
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
  const options = { capabilities: {} };
  if (era === 'modern') options.versionNegotiation = { mode: { pin: '2026-07-28' } };
  const client = new Client({ name: 'shift-init-stdio-fixture', version: '1.0.0' }, options);
  let closing;
  const close = () => closing ??= deadline(client.close());
  f.cleanups.push(close);
  const pending = client.connect(observed);
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  try { await deadline(pending); }
  catch (error) { t.diagnostic(JSON.stringify({ era, mode, stderr })); throw error; }
  assert.equal(client.getProtocolEra(), era);
  const expectedName = mode === 'task' ? 'shift_init' : 'shift_init_source_only';
  async function catalogue() {
    const result = await deadline(client.listTools({}));
    assert.deepEqual(result.tools.map(tool => tool.name), [expectedName]);
    assert.equal(result.tools[0].inputSchema.type, 'object');
    assert.equal(result.tools[0].inputSchema.additionalProperties, false);
    return result.tools[0];
  }
  async function call(name, args = {}, wireId) {
    const start = incoming.length, sent = outgoing.length;
    assert.equal(nextWireId, undefined);
    nextWireId = wireId;
    const normalized = await deadline(client.callTool({ name, arguments: args }));
    const requests = outgoing.slice(sent).filter(message => message.method === 'tools/call');
    assert.equal(requests.length, 1, 'One tool request reaches the actual stdio server.');
    const frame = incoming.slice(start).find(message =>
      message.id === requests[0].id && Array.isArray(message.result?.content));
    assert.ok(frame, 'The actual server must return a tool result.');
    assert.ok(frameBytes(frame) <= 2048, 'The complete real JSON-RPC reply, including ID and newline, must fit.');
    assert.equal(frame.result.content.length, 1);
    assert.equal(frame.result.content[0].type, 'text');
    assert.deepEqual(normalized.content, frame.result.content);
    assert.equal(normalized.isError ?? false, frame.result.isError ?? false);
    if (wireId !== undefined) {
      assert.equal(requests[0].id, wireId);
      assert.equal(frame.id, wireId);
      assert.equal(ids.size, 0);
    }
    return { frame, result: frame.result, value: JSON.parse(frame.result.content[0].text) };
  }
  async function refusal(name, args, code) {
    const response = await call(name, args);
    assert.equal(response.result.isError, true);
    assert.equal(response.value.ok, false);
    assert.equal(response.value.error?.code, code);
    return response;
  }
  function report() {
    assert.deepEqual(transportErrors, []);
    t.diagnostic(JSON.stringify({ era, mode,
      toolCalls: outgoing.filter(message => message.method === 'tools/call').length,
      maximumToolReplyBytes: Math.max(0, ...incoming.filter(message => message.result?.content).map(frameBytes)),
    }));
  }
  return { call, refusal, catalogue, close, report, expectedName };
}

function emptyAuthority(dbPath, projectId) {
  assert.equal(fs.readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const client = createSqliteClient({ dbPath, projectId, readOnly: true });
  let exported;
  try { exported = client.call('export'); } finally { client.close(); }
  assert.equal(exported.projectId, projectId);
  assert.equal(exported.ledger.seq, 0);
  for (const key of ['tasks', 'resources', 'events', 'receipts']) assert.deepEqual(exported[key], []);
}

for (const era of ['legacy', 'modern']) {
  for (const runnerModule of ['', ' \t ']) {
    test(era + ' init rejects a blank runner before publication and accepts a corrected retry: ' +
      JSON.stringify(runnerModule), { timeout: 60000 }, async t => {
        const f = fixture(t), before = tree(f.outer), session = await connect(t, f, era, 'task');
        const invalid = await session.call('shift_init', { runnerModule });
        const after = tree(f.outer);
        const retry = await session.call('shift_init', { runnerModule: 'valid driver.mjs' });
        assert.deepEqual([invalid.value.error?.code, after.length !== before.length,
          retry.value.error?.code ?? 'created'], ['MCP_INPUT_INVALID', false, 'created']);
        assert.equal(invalid.result.isError, true);
        assert.deepEqual(after, before);
        assert.equal(retry.value.ok, true);
        const profile = JSON.parse(fs.readFileSync(path.join(f.root, '.nomera-shift', 'profile.json'), 'utf8'));
        assert.deepEqual(profile.runner, { module: 'valid driver.mjs' });
        await session.close(); session.report();
      });
  }

  test(era + ' explicit task bootstrap initializes real SQLite once with a bounded maximum-ID reply',
    { timeout: 60000 }, async t => {
      const f = fixture(t), id = 'stdio-task-' + era;
      fs.mkdirSync(path.join(f.root, 'artifacts'));
      fs.writeFileSync(path.join(f.root, 'runner.mjs'),
        'throw new Error("Initialization must not import or launch the configured runner");\n');
      const before = tree(f.outer), session = await connect(t, f, era, 'task');
      await session.catalogue();
      assert.deepEqual(tree(f.outer), before, 'Startup and discovery do not initialize a project.');
      const created = await session.call('shift_init',
        { id, artifactRoot: 'artifacts', runnerModule: 'runner.mjs' }, maximumId);
      assert.equal(created.result.isError ?? false, false);
      assert.equal(created.value.ok, true);
      assert.equal(created.value.projectId, id);
      assert.equal(created.value.profile, '.nomera-shift/profile.json');
      assert.equal(created.value.storage, '.nomera-shift/coordination.sqlite');
      assert.equal(Object.hasOwn(created.value, 'replayed'), false);
      const privateRoot = path.join(f.root, '.nomera-shift');
      const profile = JSON.parse(fs.readFileSync(path.join(privateRoot, 'profile.json'), 'utf8'));
      assert.equal(profile.projectId, id);
      assert.deepEqual(profile.storage, { adapter: 'sqlite', file: 'coordination.sqlite' });
      assert.deepEqual(profile.artifactRoots, ['artifacts']);
      assert.deepEqual(profile.runner, { module: 'runner.mjs' });
      emptyAuthority(path.join(privateRoot, 'coordination.sqlite'), id);
      const published = tree(f.outer);
      const repeated = await session.refusal('shift_init',
        { id, artifactRoot: 'artifacts', runnerModule: 'runner.mjs' }, 'PROJECT_ALREADY_INITIALIZED');
      assert.equal(Object.hasOwn(repeated.value, 'replayed'), false);
      assert.equal(Object.hasOwn(repeated.value.error?.details ?? {}, 'replayed'), false);
      await session.catalogue();
      assert.deepEqual(tree(f.outer), published, 'A repeat neither replaces the profile nor reinitializes SQLite.');
      await session.close(); session.report();
    });

  test(era + ' explicit source-only bootstrap creates only an unconfigured profile and keeps its catalogue',
    { timeout: 60000 }, async t => {
      const f = fixture(t), before = tree(f.outer), session = await connect(t, f, era, 'source-only');
      await session.catalogue();
      assert.deepEqual(tree(f.outer), before);
      const created = await session.call('shift_init_source_only');
      assert.equal(created.result.isError ?? false, false);
      assert.equal(created.value.ok, true);
      assert.equal(created.value.kind, 'source-only');
      assert.match(created.value.projectId, /^project-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.equal(created.value.sourceConfigured, false);
      assert.equal(created.value.profile, '.nomera-shift/profile.json');
      assert.equal(Object.hasOwn(created.value, 'replayed'), false);
      const privateRoot = path.join(f.root, '.nomera-shift');
      assert.deepEqual(fs.readdirSync(privateRoot), ['profile.json'], 'No Store, details or operation files are created.');
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(privateRoot, 'profile.json'), 'utf8')),
        { schemaVersion: 1, kind: 'source-only', projectId: created.value.projectId });
      const published = tree(f.outer);
      const repeated = await session.refusal('shift_init_source_only', {}, 'PROJECT_ALREADY_INITIALIZED');
      assert.equal(Object.hasOwn(repeated.value, 'replayed'), false);
      await session.catalogue();
      assert.deepEqual(tree(f.outer), published);
      await session.close(); session.report();
    });

  test(era + ' bootstrap refuses other tools and closed-argument overrides before publication',
    { timeout: 60000 }, async t => {
      for (const mode of ['task', 'source-only']) {
        const f = fixture(t), before = tree(f.outer), session = await connect(t, f, era, mode);
        await session.catalogue();
        for (const name of ['shift_doctor', mode === 'task' ? 'shift_init_source_only' : 'shift_init'])
          await session.refusal(name, {}, 'MCP_TOOL_NOT_FOUND');
        const invalid = [
          { project: f.other }, { mode: mode === 'task' ? 'source-only' : 'task' },
          { actor: { sessionUuid: '11111111-2222-4333-8444-555555555555', name: 'Override' } },
          { operationContext: { deadlineMs: 60000 } }, { requestId: 'invented-receipt' },
          { id: 7 },
          ...(mode === 'task' ? [{ artifactRoot: [] }, { runnerModule: 7 }]
            : [{ artifactRoot: '.' }, { runnerModule: 'runner.mjs' }]),
        ];
        for (const args of invalid) await session.refusal(session.expectedName, args, 'MCP_INPUT_INVALID');
        assert.deepEqual(tree(f.outer), before,
          'Unknown tools and malformed arguments cannot publish or touch either project.');
        assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
        assert.equal(fs.existsSync(path.join(f.other, '.nomera-shift')), false);
        await session.catalogue();
        await session.close(); session.report();
      }
    });
}

for (const era of ['legacy', 'modern']) {
  test(era + ' standard team is available only through task initialization', { timeout: 60000 }, async t => {
    const f = fixture(t), before = tree(f.outer);
    const source = await connect(t, f, era, 'source-only');
    assert.equal((await source.catalogue()).inputSchema.properties.team, undefined);
    await source.refusal('shift_init_source_only', { team: 'standard' }, 'MCP_INPUT_INVALID');
    await source.close();
    const session = await connect(t, f, era, 'task');
    assert.deepEqual((await session.catalogue()).inputSchema.properties.team.enum, ['standard']);
    await session.refusal('shift_init', { team: 'unknown' }, 'MCP_INPUT_INVALID');
    assert.deepEqual(tree(f.outer), before);
    const created = await session.call('shift_init', { id: 'studio', team: 'standard' }, maximumId);
    assert.equal(created.value.ok, true);
    const dir = path.join(f.root, '.nomera-shift');
    const profile = JSON.parse(fs.readFileSync(path.join(dir, 'profile.json'), 'utf8'));
    assert.equal(profile.roles.length, 6);
    assert.deepEqual(profile.acceptance.manualReviewerRoleIds, ['reviewer']);
    const auditor = profile.roles.find(role => role.id === 'auditor');
    const coordinator = profile.roles.find(role => role.id === 'coordinator');
    assert.equal(coordinator.confirmationIntervalMs, 1_800_000);
    assert.match(coordinator.instructions, /every 30 minutes/);
    assert.equal(auditor.confirmationIntervalMs, 3_600_000);
    assert.match(auditor.instructions, /once an hour/);
    assert.match(auditor.instructions, /read-only/);
    assert.match(auditor.instructions, /directly to the project owner/);
    assert.deepEqual(profile.policy, { allowWaitRelease: false });
    emptyAuthority(path.join(dir, 'coordination.sqlite'), 'studio');
    await session.close();
  });
}
