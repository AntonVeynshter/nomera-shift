import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSqliteClient } from '../src/sqlite-client.mjs';

const PROJECT = 'identity-import-fixture';
const AT = '2026-12-10T17:00:00.000Z';
const ACTOR = { name: 'SQLite identity import fixture', role: null,
  sessionUuid: 'c2f856ef-017a-4cd4-a603-d6b2c3a3b937' };
const digest = text => createHash('sha256').update(text).digest('hex');
const capture = work => {
  try { return { value: work(), error: null }; }
  catch (error) { return { error: { code: error?.code ?? null, message: error?.message ?? String(error) } }; }
};
const succeeds = (observation, label) => assert.equal(observation.error, null, label);

function fixture(t) {
  const parent = fileURLToPath(new URL('../fixtures/', import.meta.url));
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, 'identity-import-'));
  const clients = [];
  t.after(() => {
    const failures = [];
    try {
      for (const client of clients) {
        try { client.close(); } catch (error) { failures.push(error); }
      }
    } finally {
      try { rmSync(directory, { recursive: true, force: true }); }
      catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Identity import fixture cleanup failed.');
  });
  return {
    open(name, options = {}) {
      const client = createSqliteClient({
        dbPath: join(directory, name + '.sqlite'), projectId: PROJECT, now: () => Date.parse(AT) + 1000, ...options,
      });
      clients.push(client);
      return client;
    },
  };
}

// Retained trusted Store command shape, with literal request keys in canonical
// lexical order. Source fixture writes go exclusively through the public API.
function command(snapshot, suffix) {
  const id = 'task-' + suffix, resourceId = 'res-' + suffix, requestId = 'req-' + suffix;
  const task = {
    id, projectId: PROJECT, revision: 1, state: 'open', priority: 2,
    title: 'Portable identity fixture ' + suffix,
    acceptance: { type: 'manual', description: 'Retain every original identity and receipt.' },
    source: 'fixture://identity-import', role: null, resource: resourceId, dependencies: [],
    assignmentGeneration: 0, assignment: null, comments: [], run: null, runHistory: [],
    lastConfirmed: null, lastVerified: null, evidence: null, authorAcceptance: null,
    blocker: null, nextAction: '', createdAt: AT, updatedAt: AT,
  };
  const request = {
    actor: ACTOR, assignmentId: null, expectedRevision: null,
    input: { id, nextAction: task.nextAction, title: task.title },
    operation: 'create', projectId: PROJECT, targetId: null,
  };
  const requestCanonical = JSON.stringify(request);
  const eventSeq = snapshot.ledger.seq + 1;
  return {
    expectedLedger: structuredClone(snapshot.ledger),
    target: { id, expectedNativeRevision: null, task }, readGuards: [],
    resourceChanges: [{ resourceId, expectedNativeRevision: null,
      record: { resourceId, taskId: null, assignmentId: null,
        expiresAt: null, runId: null, runState: null } }],
    event: { seq: eventSeq, id: randomUUID(), projectId: PROJECT, taskId: id, action: 'create',
      at: AT, actor: ACTOR, beforeRevision: 0, afterRevision: 1,
      details: { requestId, stateBefore: null, stateAfter: 'open',
        assignmentBefore: null, assignmentAfter: null } },
    receipt: { requestId, digest: digest(requestCanonical), operation: 'create', at: AT,
      requestCanonical, result: { task, eventSeq, requestId } },
  };
}

function renamedExport(original, commands, suffixes) {
  const replacements = new Map();
  // Remap in UTF-8 key order to compare the complete portable export without sorting.
  for (const [index, letter] of ['A', 'B', 'C'].entries()) {
    for (const prefix of ['task-', 'res-', 'req-']) {
      replacements.set(prefix + letter, prefix + suffixes[index]);
    }
  }
  // All identity references in this public export are exact string values;
  // fixed object-property names are schema fields, never identity keys.
  const mapValue = value => {
    if (typeof value === 'string') return replacements.get(value) ?? value;
    if (Array.isArray(value)) return value.map(mapValue);
    if (value !== null && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, mapValue(item)]));
    }
    return value;
  };
  const mapped = mapValue(original);
  // v3 intentionally carries no request body. Recompute each digest from
  // the original transient command, for both the live and permanent records.
  const digests = new Map(commands.map(({ receipt }) => [
    mapValue(receipt.requestId), digest(JSON.stringify(mapValue(JSON.parse(receipt.requestCanonical)))),
  ]));
  for (const receipt of [...mapped.receipts, ...mapped.requestEvents]) {
    assert.ok(digests.has(receipt.requestId));
    receipt.digest = digests.get(receipt.requestId);
  }
  return mapped;
}

function describe(observation) {
  return {
    error: observation.error,
    taskIds: observation.value?.tasks.map(entry => entry.task.id),
    resourceIds: observation.value?.resources.map(entry => entry.resourceId),
    requestIds: observation.value?.receipts.map(entry => entry.requestId),
    eventCount: observation.value?.events.length,
    ledger: observation.value?.ledger,
  };
}

function exerciseImport(t, rename) {
  const f = fixture(t);
  const source = f.open('source');
  source.call('init');
  const commands = [];
  for (const suffix of ['A', 'B', 'C']) {
    const input = command(source.call('snapshot'), suffix);
    commands.push(input);
    source.call('commit', input);
  }
  const original = source.call('export');
  source.close();
  assert.equal(original.format, 'shift.sqlite-export.v5');
  assert.equal(original.receipts.length, 3);
  assert.equal(original.requestEvents.length, 3);
  const data = rename
    ? renamedExport(original, commands, ['\uFFFD', '\uD800\uDC00', '\uD801\uDC00'])
    : structuredClone(original);
  const target = f.open('target');
  target.call('init');
  const before = target.call('export');
  if (rename) {
    for (const invalid of ['\uD800', '\uD801', '\uDC00']) {
      const bad = renamedExport(original, commands, [invalid, '\uFFFD', '\uD801\uDC00']);
      assert.throws(() => target.call('import', { data: bad }), error =>
        error.code === 'LEGACY_EXPORT_INVALID' && Boolean(error.details?.field));
      assert.deepEqual(target.call('export'), before, 'A rejected key cannot alias U+FFFD or create a marker.');
    }
  }
  const imported = capture(() => target.call('import', { data }));
  const after = capture(() => target.call('export'));
  target.close();
  const reopenedTarget = f.open('target');
  const reopened = capture(() => reopenedTarget.call('export'));
  let reimport = null, afterReimport = null;
  // A failed or unconfirmed first import is never blindly retried.
  if (imported.error === null && imported.value?.imported === true) {
    reimport = capture(() => reopenedTarget.call('import', { data }));
    afterReimport = capture(() => reopenedTarget.call('export'));
  }
  const sourceAfter = capture(() => f.open('source', { readOnly: true }).call('export'));
  t.diagnostic(JSON.stringify({
    renamed: rename, imported, before: { tasks: before.tasks.length, resources: before.resources.length,
      events: before.events.length, receipts: before.receipts.length, ledger: before.ledger },
    after: describe(after), reopened: describe(reopened),
    reimportAttempted: reimport !== null, reimport,
    afterReimport: afterReimport === null ? null : describe(afterReimport),
    sourceAfter: describe(sourceAfter),
  }));
  succeeds(imported, 'first public import');
  assert.deepEqual(imported.value, { projectId: PROJECT, imported: true });
  succeeds(after, 'target after import'); succeeds(reopened, 'target after reopen');
  assert.deepEqual(after.value, data, 'Import must preserve every task, resource, event and receipt.');
  assert.deepEqual(reopened.value, data, 'All imported identities must survive reopening.');
  assert.notEqual(reimport, null, 'A confirmed successful import must be checked for idempotence.');
  succeeds(reimport, 'idempotent reimport');
  assert.deepEqual(reimport.value, { projectId: PROJECT, imported: false });
  succeeds(afterReimport, 'target after idempotent reimport');
  assert.deepEqual(afterReimport.value, data, 'Reimport must not append or rewrite history.');
  succeeds(sourceAfter, 'original source after target operations');
  assert.deepEqual(sourceAfter.value, original, 'Import and fixture mapping must leave the source unchanged.');
}

test('ASCII public export imports intact, survives reopen and reimports idempotently', t => {
  exerciseImport(t, false);
});

test('bijective UTF-8 task, resource and request IDs import intact; unpaired surrogates cannot alias U+FFFD', t => {
  exerciseImport(t, true);
});
