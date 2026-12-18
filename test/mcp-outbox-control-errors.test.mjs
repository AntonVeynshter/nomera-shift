import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { sendOutbox } from '../src/outbox.mjs';
import { ShiftError } from '../src/errors.mjs';

const actor = { sessionUuid: 'f73c6109-c31e-4941-bb36-5ea766fa319a', name: 'OUTBOX error fixture' };
const marker = 'SYNTHETIC_OUTBOX_ERROR_METADATA';
const samePath = (a, b) => typeof a === 'string' &&
  (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b));

for (const action of ['list', 'show']) {
  test('MCP OUTBOX ' + action + ' retains control refusals and guarded error projection',
    { timeout: 30000, concurrency: false }, async t => {
      const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-outbox-error-')));
      let client, serving, wire, serverWire;
      t.after(async () => {
        try {
          try { await client?.close(); }
          finally {
            try { await serving?.close(); }
            finally {
              try { await wire?.close(); }
              finally { await serverWire?.close(); }
            }
          }
        } finally {
          fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        }
      });
      initializeProject(root, { id: 'mcp-outbox-error-fixture' });
      const directory = path.join(root, 'OUTBOX');
      fs.mkdirSync(directory);
      const profileFile = path.join(root, '.nomera-shift', 'profile.json');
      const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
      profile.outbox = { adapter: 'files', directory, recipient: 'fixture', ownerSessionIds: [] };
      fs.writeFileSync(profileFile, JSON.stringify(profile) + '\n');
      const seeded = sendOutbox({ ...profile, root }, { title: 'Retained message', text: 'Original bytes.\n' },
        { actor, requestId: 'error-projection' });
      const file = path.join(directory, seeded.messageId + '.json');
      const originalBytes = fs.readFileSync(file);
      const server = createCallerBoundServer({ projectPath: root, actor, env: {} });
      [wire, serverWire] = InMemoryTransport.createLinkedPair();
      client = new Client({ name: 'outbox-error-fixture', version: '1' }, {
        capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } },
      });
      serving = await serveStdio(() => server, { transport: serverWire });
      await client.connect(wire);
      assert.equal(client.getProtocolEra(), 'modern');

      const cases = [
        ...['RUN_DEADLINE_INVALID', 'RUN_CONTEXT_INVALID', 'RUN_DEADLINE_EXCEEDED'].map(code => ({
          name: code, expected: code, make: () => new ShiftError(code, marker),
        })),
        {
          name: 'own code accessor', expected: 'OUTBOX_READ_UNAVAILABLE',
          make: observations => {
            const error = new ShiftError('OUTBOX_MESSAGE_INVALID', marker);
            Object.defineProperty(error, 'code', { configurable: true,
              get() { observations.reads++; throw new Error(marker); } });
            return error;
          },
        },
        {
          name: 'faulting code descriptor', expected: 'OUTBOX_READ_UNAVAILABLE', descriptorFaults: 1,
          make: observations => new Proxy(new ShiftError('OUTBOX_MESSAGE_INVALID', marker), {
            getOwnPropertyDescriptor(target, key) {
              if (key === 'code') { observations.descriptorFaults++; throw new Error(marker); }
              return Reflect.getOwnPropertyDescriptor(target, key);
            },
          }),
        },
        {
          name: 'foreign control-shaped error', expected: 'OUTBOX_READ_UNAVAILABLE',
          make: () => Object.assign(new Error(marker), { name: 'ShiftError', code: 'RUN_DEADLINE_EXCEEDED' }),
        },
      ];
      for (const sample of cases) await t.test(sample.name, async st => {
        const observations = { reads: 0, descriptorFaults: 0, injected: 0 };
        const error = sample.make(observations);
        const method = action === 'list' ? 'opendirSync' : 'openSync';
        const target = action === 'list' ? directory : file;
        const native = fs[method];
        const hook = st.mock.method(fs, method, function (candidate, ...args) {
          if (samePath(candidate, target)) { observations.injected++; throw error; }
          return native.call(fs, candidate, ...args);
        });
        let response;
        try {
          response = await client.callTool({ name: 'shift_outbox_' + action,
            arguments: action === 'list' ? {} : { messageId: seeded.messageId } },
          { timeout: 30000, signal: st.signal });
        } finally { hook.mock.restore(); }
        const payload = JSON.parse(response.content[0].text);
        assert.equal(response.isError, true);
        assert.equal(payload.ok, false);
        assert.equal(payload.error.code, sample.expected);
        assert.equal(observations.injected, 1, 'The actual service read must reach the injected boundary once.');
        assert.equal(observations.reads, 0, 'Error metadata accessors must not run.');
        assert.equal(observations.descriptorFaults, sample.descriptorFaults ?? 0);
        assert.equal(JSON.stringify(response).includes(marker), false);
        assert.deepEqual(fs.readFileSync(file), originalBytes);
      });
    });
}
