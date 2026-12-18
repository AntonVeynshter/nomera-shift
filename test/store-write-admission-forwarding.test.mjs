import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import * as actualSqlite from '../src/sqlite-client.mjs';

const clients = [];
const clientMock = mock.module('../src/sqlite-client.mjs', {
  namedExports: {
    ...actualSqlite,
    createSqliteClient(options) {
      const observed = { options, contexts: [], closes: 0 };
      clients.push(observed);
      // Observe the Store-to-client seam, then use real isolated SQLite with
      // the legacy backend. This test neither launches nor qualifies native G.
      const { writeAdmission: _writeAdmission, ...legacyOptions } = options;
      const client = actualSqlite.createSqliteClient(legacyOptions);
      return {
        ...client,
        call(...args) {
          observed.contexts.push(args[2]?.operationContext);
          return client.call(...args);
        },
        readTransaction(...args) {
          observed.contexts.push(args[1]?.operationContext);
          return client.readTransaction(...args);
        },
        close() { observed.closes++; return client.close(); },
      };
    },
  },
});
after(() => clientMock.restore());
const { openStore, readTaskInventory, readTaskSnapshot, readTaskHistoryPage,
  readRoleContext, readRolePolicy } = await import('../src/store.mjs');

const actor = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Store forwarding fixture' };
const role = 'fixture.worker';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'shift-store-forwarding-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  let authorizations = 0;
  const options = {
    dbPath: join(root, 'coordination.sqlite'), projectId: 'store-forwarding',
    now: () => Date.parse('2026-12-13T12:00:00.000Z'),
    operationContext: Object.freeze({ remainingMs: () => 30000 }),
    authorize: () => { authorizations++; return true; },
    cleanupDetails: () => undefined,
    rolePolicies: { [role]: { capacity: 1 } }, readOnly: false,
  };
  const seed = openStore({ ...options, initialize: true });
  try {
    seed.createTask({ id: 'existing-task', title: 'Read an isolated task.',
      acceptance: 'Retain the task through the actual Store.' }, { actor, requestId: randomUUID() });
  } finally { seed.close(); }
  clients.length = 0;
  authorizations = 0;
  const writeAdmission = Object.freeze({ strategy: 'g', transport: Object.freeze({
    endpoint: join(root, 'unused-endpoint'), scope: 'store-forwarding',
    queueDirectory: join(root, 'unused-queue'), markerPath: join(root, 'unused-marker'), launch: false,
  }) });
  return { options, writeAdmission, authorizations: () => authorizations };
}

function observedClient(options, writeAdmission, readOnly) {
  assert.equal(clients.length, 1, 'One Store handle creates exactly one client.');
  const observed = clients[0];
  assert.strictEqual(observed.options.writeAdmission, writeAdmission, 'Forward the same optional value.');
  assert.strictEqual(observed.options.now, options.now);
  assert.strictEqual(observed.options.cleanupDetails, options.cleanupDetails);
  assert.equal(observed.options.readOnly, readOnly);
  assert.ok(observed.contexts.length > 0, 'Actual SQLite work retains its caller context.');
  for (const context of observed.contexts) assert.strictEqual(context, options.operationContext);
  assert.equal(observed.closes, 1);
}

test('mutable Store captures writeAdmission once and forwards its exact value without losing hooks or context', t => {
  const f = fixture(t);
  let reads = 0;
  const store = openStore({ ...f.options, get writeAdmission() { reads++; return f.writeAdmission; } });
  try {
    store.createTask({ id: 'new-task', title: 'Write through the actual Store.',
      acceptance: 'Retain the normal write path.' }, { actor, requestId: randomUUID() });
    assert.equal(store.getTask('new-task').id, 'new-task');
  } finally { store.close(); }
  observedClient(f.options, f.writeAdmission, false);
  assert.equal(reads, 1);
  assert.ok(f.authorizations() > 0, 'The original authorization hook still runs.');
});

test('omitting writeAdmission retains the ordinary initialized Store and read path', t => {
  const f = fixture(t);
  const store = openStore(f.options);
  try { assert.equal(store.getTask('existing-task').id, 'existing-task'); }
  finally { store.close(); }
  observedClient(f.options, undefined, false);
});

test('explicit readOnly Store forwards the same value and remains read-only', t => {
  const f = fixture(t);
  const store = openStore({ ...f.options, writeAdmission: f.writeAdmission, readOnly: true });
  try { assert.equal(store.getTask('existing-task').id, 'existing-task'); }
  finally { store.close(); }
  observedClient(f.options, f.writeAdmission, true);
});

const snapshots = [
  ['inventory', options => readTaskInventory(options, { limit: 10 })],
  ['inventory metadata', options => readTaskInventory(options, { limit: 10 }, { metadataOnly: true })],
  ['task', options => readTaskSnapshot(options, 'existing-task')],
  ['history', options => readTaskHistoryPage(options, 'existing-task', 'comments')],
  ['roles', options => readRoleContext(options, [role], { actor })],
  ['policy', options => readRolePolicy(options, { roleIds: [role] })],
];
for (const [name, read] of snapshots) {
  test(name + ' snapshot forwards the same optional value and forces a read-only client', t => {
    const f = fixture(t);
    const result = read({ ...f.options, writeAdmission: f.writeAdmission });
    assert.ok(result && typeof result === 'object');
    observedClient(f.options, f.writeAdmission, true);
  });
}

test('source-only refusal still precedes access to writeAdmission or client construction', () => {
  clients.length = 0;
  let reads = 0;
  assert.throws(() => openStore({ kind: 'source-only',
    get writeAdmission() { reads++; throw new Error('Must not inspect task configuration.'); },
  }), error => error.code === 'SOURCE_ONLY_OPERATION_REFUSED');
  assert.equal(reads, 0);
  assert.equal(clients.length, 0);
});
