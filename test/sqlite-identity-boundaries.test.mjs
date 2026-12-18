import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSqliteClient } from '../src/sqlite-client.mjs';

const AT = '2026-12-10T17:00:00.000Z';
const ACTOR = { name: 'SQLite identity fixture', role: null,
  sessionUuid: 'c2f856ef-017a-4cd4-a603-d6b2c3a3b937' };
const capture = work => {
  try { return { value: work(), error: null }; }
  catch (error) { return { error: { code: error?.code ?? null, message: error?.message ?? String(error), details: error?.details ?? null } }; }
};
const succeeds = (observation, label) => assert.equal(observation.error, null, label);

function fixture(t, projectId = 'identity-fixture', initialize = true) {
  const parent = fileURLToPath(new URL('../fixtures/', import.meta.url));
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, 'identity-'));
  const dbPath = join(directory, 'coordination.sqlite');
  const clients = [];
  const open = (more = {}) => {
    const client = createSqliteClient({ dbPath, projectId, now: () => Date.parse(AT), ...more });
    clients.push(client);
    return client;
  };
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
    if (failures.length) throw new AggregateError(failures, 'Identity fixture cleanup failed.');
  });
  const client = open();
  if (initialize) client.call('init');
  return { client, open, dbPath, directory, projectId };
}

// Trusted Store planner envelope; all task IDs stay ASCII in these tests.
// Request, actor and input keys are already in canonical lexical order.
function command(f, snapshot, id, requestId, resourceIds = []) {
  const task = {
    id, projectId: f.projectId, revision: 1, state: 'open', priority: 2,
    title: 'Identity fixture ' + id,
    acceptance: { type: 'manual', description: 'Preserve the admitted identity exactly.' },
    source: 'fixture://identity', role: null, resource: resourceIds[0] ?? null, dependencies: [],
    assignmentGeneration: 0, assignment: null, comments: [], run: null, runHistory: [],
    lastConfirmed: null, lastVerified: null, evidence: null, authorAcceptance: null,
    blocker: null, nextAction: '', createdAt: AT, updatedAt: AT,
  };
  const request = {
    actor: ACTOR, assignmentId: null, expectedRevision: null,
    input: { id, nextAction: task.nextAction, title: task.title },
    operation: 'create', projectId: f.projectId, targetId: null,
  };
  const requestCanonical = JSON.stringify(request);
  const digest = createHash('sha256').update(requestCanonical).digest('hex');
  const eventSeq = snapshot.ledger.seq + 1;
  return {
    expectedLedger: structuredClone(snapshot.ledger),
    target: { id, expectedNativeRevision: null, task }, readGuards: [],
    resourceChanges: resourceIds.map(resourceId => ({
      resourceId, expectedNativeRevision: null,
      record: { resourceId, taskId: null, assignmentId: null,
        expiresAt: null, runId: null, runState: null },
    })),
    event: { seq: eventSeq, id: randomUUID(), projectId: f.projectId, taskId: id, action: 'create',
      at: AT, actor: ACTOR, beforeRevision: 0, afterRevision: 1,
      details: { requestId, stateBefore: null, stateAfter: 'open',
        assignmentBefore: null, assignmentAfter: null } },
    receipt: { requestId, digest, operation: 'create', at: AT, requestCanonical,
      result: { task, eventSeq, requestId } },
  };
}
const state = client => client.call('export');
const receipt = (client, requestId) => client.call('getRequest', { requestId }).receipt;
function reopen(f) {
  f.client.close();
  return f.open();
}
function resourceRecords(view) {
  return new Map(view.resources.map(entry => [entry.resourceId, entry.record]));
}

function shortResult(input) {
  return {
    requestId: input.receipt.requestId, digest: input.receipt.digest, operation: 'create',
    actorId: ACTOR.sessionUuid, projectId: input.target.task.projectId,
    target: { kind: 'task', id: input.target.id }, at: AT,
    expiresAt: '2026-12-11T17:00:00.000Z', revision: 1,
    eventSeq: input.event.seq, result: { state: 'open' },
  };
}
function invalidField(field) {
  return cause => cause?.code === 'INVALID_INPUT' && typeof cause.details?.field === 'string' &&
    (cause.details.field === field || cause.details.field.endsWith('["' + field + '"]') ||
      cause.details.field.endsWith('.' + field));
}

test('ASCII, BMP and supplementary Unicode identities survive public reads and reopen', t => {
  const f = fixture(t, 'proj-ASCII-\u03a9-\u{1F600}');
  const variants = ['ASCII', '\u03a9', '\uE000', '\u{1F600}'];
  const commands = [], writes = [];
  for (const [index, variant] of variants.entries()) {
    const input = command(f, f.client.call('snapshot'), 'control-' + index,
      'req-' + variant, ['res-' + variant]);
    commands.push(input);
    writes.push(capture(() => f.client.call('commit', input)));
  }
  const after = capture(() => state(f.client));
  const reader = reopen(f);
  const reopened = capture(() => state(reader));
  const reads = commands.map(input => capture(() => receipt(reader, input.receipt.requestId)));
  t.diagnostic(JSON.stringify({ writes: writes.map(x => x.error), readErrors: reads.map(x => x.error),
    reopenedError: reopened.error, resourceIds: reopened.value?.resources.map(x => x.resourceId),
    requestIds: reads.map(x => x.value?.requestId) }));
  assert.equal(readFileSync(f.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  writes.forEach((x, i) => succeeds(x, 'control commit ' + i));
  succeeds(after, 'control export'); succeeds(reopened, 'control reopen');
  assert.deepEqual(reopened.value, after.value);
  const expectedResources = variants.map(x => 'res-' + x);
  assert.notDeepEqual(expectedResources, [...expectedResources].sort(), 'The control distinguishes code-point order.');
  assert.deepEqual(reopened.value.resources.map(row => row.resourceId), expectedResources);
  assert.deepEqual(reopened.value.receipts.map(row => row.requestId), variants.map(x => 'req-' + x));
  commands.forEach((input, i) => {
    succeeds(reads[i], 'control receipt ' + i);
    assert.equal(reads[i].value.requestId, input.receipt.requestId);
    assert.deepEqual(reads[i].value.result, shortResult(input));
    assert.equal(reads[i].value.digest, createHash('sha256').update(input.receipt.requestCanonical).digest('hex'));
  });
  assert.equal(reopened.value.events.length, 4);
  assert.equal(reopened.value.receipts.length, 4);
  const paired = structuredClone(commands[3]);
  paired.receipt.requestId = 'req-\uD83D\uDE00';
  assert.equal(paired.receipt.requestId, commands[3].receipt.requestId);
  const replay = reader.call('commit', paired);
  assert.equal(replay.replayed, true, 'A valid surrogate-pair spelling is the same original request ID.');
  assert.deepEqual(replay.result, shortResult(commands[3]));
  assert.deepEqual(state(reader), reopened.value);
});

test('unpaired request IDs refuse by field without effects or replacement-character aliasing', t => {
  const f = fixture(t);
  const before = state(f.client);
  for (const [index, id] of ['req-\uD800', 'req-\uD801', 'req-\uDC00'].entries()) {
    const input = command(f, f.client.call('snapshot'), 'request-task-' + index, id);
    const original = JSON.stringify(input);
    assert.throws(() => f.client.call('commit', input), invalidField('requestId'));
    assert.throws(() => receipt(f.client, id), invalidField('requestId'));
    assert.equal(JSON.stringify(input), original, 'Refusal preserves the original request and digest.');
    assert.deepEqual(state(f.client), before);
  }
  const reader = reopen(f);
  assert.deepEqual(state(reader), before, 'Refused IDs leave no task, resource, event or receipt after reopen.');
  const replacement = command(f, reader.call('snapshot'), 'literal-replacement', 'req-\uFFFD');
  const written = reader.call('commit', replacement);
  assert.deepEqual(written.result, shortResult(replacement));
  assert.deepEqual(state(reader).receipts.map(row => row.requestId), ['req-\uFFFD']);
  assert.equal(state(reader).events.length, 1);
});

test('one invalid resource identity refuses the whole batch while valid Unicode resources remain distinct', t => {
  const f = fixture(t);
  const before = state(f.client);
  const input = command(f, f.client.call('snapshot'), 'resource-task', 'resource-batch',
    ['res-\uD800', 'res-\uD801', 'res-\uFFFD']);
  const original = JSON.stringify(input);
  assert.throws(() => f.client.call('commit', input), invalidField('resource'));
  assert.equal(JSON.stringify(input), original);
  assert.deepEqual(state(f.client), before, 'No valid member of the refused batch may be partially stored.');
  const reader = reopen(f);
  assert.deepEqual(state(reader), before);
  const ids = ['res-\uFFFD', 'res-\\uD800', 'res-\u{10000}'];
  const valid = command(f, reader.call('snapshot'), 'valid-resource-task', 'valid-resource-batch', ids);
  const written = reader.call('commit', valid);
  assert.equal(written.replayed, false);
  assert.deepEqual(written.result, shortResult(valid));
  const actual = state(reader);
  assert.deepEqual(actual.resources.map(row => row.resourceId), ['res-\\uD800', 'res-\uFFFD', 'res-\u{10000}']);
  assert.deepEqual(resourceRecords(actual), new Map(valid.resourceChanges.map(row => [row.resourceId, row.record])));
  assert.equal(actual.events.length, 1);
  assert.deepEqual(receipt(reader, valid.receipt.requestId).result, shortResult(valid));
});

test('invalid project identities refuse before destination creation and valid project authority stays distinct', t => {
  const projectId = 'proj-\uFFFD';
  const f = fixture(t, projectId, false);
  const filesBefore = readdirSync(f.directory);
  for (const [index, invalid] of ['proj-\uD800', 'proj-\uDC00'].entries()) {
    const parent = join(f.directory, 'invalid-project-' + index);
    const dbPath = join(parent, 'authority.sqlite');
    assert.throws(() => f.open({ dbPath, projectId: invalid }).call('init'), invalidField('projectId'));
    assert.equal(existsSync(dbPath), false);
    assert.equal(existsSync(parent), false, 'An invalid project cannot create a parent, authority or sidecar.');
    assert.deepEqual(readdirSync(f.directory), filesBefore);
  }
  assert.deepEqual(f.client.call('init'), { projectId, initialized: true });
  const original = state(f.client);
  const correct = f.open({ projectId, readOnly: true });
  assert.deepEqual(state(correct), original);
  for (const nearby of ['proj-\\uD800', 'proj-\u{10000}']) {
    assert.throws(() => f.open({ projectId: nearby, readOnly: true }).call('snapshot'),
      cause => cause?.code === 'PROJECT_MISMATCH');
  }
  assert.throws(() => f.open({ projectId: 'proj-\uD800' }).call('init'), invalidField('projectId'));
  assert.deepEqual(state(f.client), original, 'An invalid or different identity cannot alter a valid authority.');
  const missingParent = join(f.directory, 'never-initialized');
  const missingPath = join(missingParent, 'coordination.sqlite');
  assert.throws(() => f.open({ dbPath: missingPath, projectId }).call('snapshot'),
    cause => cause?.code === 'NOT_INITIALIZED');
  assert.equal(existsSync(missingPath) || existsSync(missingParent), false,
    'An ordinary read still cannot initialize an authority or its parent.');
});
