import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { initializeProject } from '../src/profile-composition.mjs';
import { createReadOnlyServer, createCallerBoundServer, MCP_INPUT_BUFFER_BYTES } from '../src/mcp-server.mjs';

const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const actor = { sessionUuid: '44444444-4444-4444-8444-444444444444', name: 'Catalogue consumer' };
const maximumId = '"'.repeat(255);
assert.equal(Buffer.byteLength(JSON.stringify(maximumId), 'utf8'), 512);

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Catalogue request timed out.')), 20000);
    })]);
  } finally { clearTimeout(timer); }
}

function snapshot(root) {
  return fs.readdirSync(root, { recursive: true }).sort().map(relative => {
    const file = path.join(root, relative);
    return [relative, fs.statSync(file).isFile() ? fs.readFileSync(file).toString('base64') : null];
  });
}

async function connect(t, mode, era) {
  const parent = process.env.NOMERA_SHIFT_TEST_TMP_ROOT || os.tmpdir();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-catalogue-pages-')));
  const cleanup = [];
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
  initializeProject(root, { id: 'catalogue-pages-fixture' });
  const before = snapshot(root);
  let serviceCalls = 0;
  const unexpected = () => { serviceCalls++; assert.fail('Discovery must not execute a domain operation.'); };
  const options = { projectPath: root, env: {}, inventoryReader: unexpected, taskReader: unexpected };
  const server = mode === 'read-only' ? createReadOnlyServer(options)
    : createCallerBoundServer({ ...options, actor, taskStore: unexpected });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], sent = [], pending = new Map();
  const send = wire.send.bind(wire), reply = serverWire.send.bind(serverWire);
  wire.send = (...args) => { sent.push(structuredClone(args[0])); return send(...args); };
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
  const client = new Client({ name: 'catalogue-pages-consumer', version: '1' }, {
    capabilities: {}, ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  cleanup.push(async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  });
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  const receive = wire.onmessage;
  wire.onmessage = (message, ...rest) => {
    if (pending.has(message.id)) { pending.get(message.id)(message); return; }
    return receive?.(message, ...rest);
  };
  return {
    client, frames,
    async page(cursor, id) {
      const template = sent.findLast(message => message.method === 'tools/list');
      assert.ok(template, 'Use the actual negotiated SDK request template.');
      const answer = new Promise(resolve => pending.set(id, resolve));
      try {
        await wire.send({ ...structuredClone(template), id,
          params: { ...structuredClone(template.params), cursor } });
        const frame = await bounded(answer);
        assert.equal(frame.id, id, 'The complete request ID is preserved.');
        assert.ok(bytes(frame) <= MCP_INPUT_BUFFER_BYTES, 'The complete SDK frame fits the catalogue cap.');
        return frame;
      } finally { pending.delete(id); }
    },
    unchanged() {
      assert.equal(serviceCalls, 0);
      assert.deepEqual(snapshot(root), before, 'Discovery writes no project state or details.');
    },
  };
}

for (const era of ['legacy', 'modern']) for (const mode of ['read-only', 'caller-bound']) {
  test(era + ' ' + mode + ' packs catalogue pages within the complete frame budget', { timeout: 60000 }, async t => {
    const session = await connect(t, mode, era);
    const complete = await bounded(session.client.listTools({}));
    const expected = complete.tools;
    assert.ok(expected.length > 1);
    assert.equal(new Set(expected.map(tool => tool.name)).size, expected.length);
    assert.equal(expected.some(tool => tool.annotations?.readOnlyHint === false), mode === 'caller-bound');

    for (const id of [maximumId, Number.MAX_SAFE_INTEGER]) {
      const tools = [];
      let cursor = '0', pageCount = 0;
      do {
        const response = await session.page(cursor, id);
        assert.equal(response.error, undefined);
        const page = response.result;
        assert.ok(page.tools.length > 0);
        if (pageCount++ === 0) assert.ok(page.tools.length > 1, 'The catalogue must not require one call per tool.');
        tools.push(...page.tools);
        assert.deepEqual(page.tools, expected.slice(Number(cursor), tools.length));
        if (page.nextCursor !== undefined) {
          assert.equal(page.nextCursor, String(tools.length));
          assert.ok(tools.length < expected.length);
          // Modern replies use the measured budget exactly; legacy reserves the
          // same fixed SDK metadata so both eras share stable conservative pages.
          if (era === 'modern') {
            const enlarged = structuredClone(response);
            enlarged.result.tools.push(expected[tools.length]);
            if (tools.length + 1 < expected.length) enlarged.result.nextCursor = String(tools.length + 1);
            else delete enlarged.result.nextCursor;
            assert.ok(bytes(enlarged) > MCP_INPUT_BUFFER_BYTES, 'Each page uses the available catalogue budget.');
          }
        }
        cursor = page.nextCursor;
        assert.ok(pageCount <= expected.length, 'The finite catalogue advances to EOF.');
      } while (cursor !== undefined);
      assert.deepEqual(tools, expected, 'Paging preserves every complete descriptor in order.');

      const end = await session.page(String(expected.length), id);
      assert.equal(end.error, undefined);
      assert.deepEqual(end.result.tools, []);
      assert.equal(end.result.nextCursor, undefined);
      const invalid = await session.page('not-a-catalogue-cursor', id);
      assert.equal(invalid.error?.code, -32602);
      assert.equal(Object.hasOwn(invalid, 'result'), false);
      assert.equal(JSON.stringify(invalid).includes('not-a-catalogue-cursor'), false);
    }
    for (const frame of session.frames.filter(frame => Array.isArray(frame.result?.tools)))
      assert.ok(bytes(frame) <= MCP_INPUT_BUFFER_BYTES, 'Aggregate discovery also respects the wire cap.');
    session.unchanged();
    t.diagnostic(JSON.stringify({ era, mode, toolCount: expected.length,
      firstPageTools: (await session.page('0', maximumId)).result.tools.length }));
  });
}
