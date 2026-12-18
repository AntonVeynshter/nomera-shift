import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

const ROLE_LIMIT = '\u{1F642}'.repeat(100);
const ROLE_OVER = ROLE_LIMIT + 'x';
const RESOURCE_LIMIT = 'r'.repeat(128);
const RESOURCE_OVER = RESOURCE_LIMIT + 'x';
const roleError = { code: 'INVALID_INPUT',
  message: 'role must be a nonempty string of at most 200 characters without surrounding whitespace.',
  details: { field: 'role' } };
const resourceError = { code: 'INVALID_INPUT',
  message: 'resource must be null or one portable operation ID of 1–128 characters.', details: {} };
assert.equal(ROLE_LIMIT.length, 200);
assert.equal(ROLE_OVER.length, 201);

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-create-identifiers-admission-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = initializeProject(root, { id: 'create-identifiers-admission' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const configured = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  configured.roles = ['review résumé', 'role-ø\tnight shift', ROLE_LIMIT]
    .map(id => ({ id, capacity: 1 }));
  fs.writeFileSync(profileFile, JSON.stringify(configured) + '\n');
  const settings = taskStoreOptions(profile);
  const actor = { sessionUuid: randomUUID(), name: 'Identifier author' };
  const seedRequest = randomUUID();
  const seed = openStore({ ...settings, initialize: true });
  let seedId;
  try {
    seedId = seed.createTask({ title: 'Preserve existing work', acceptance: 'Keep existing work unchanged' },
      { actor, requestId: seedRequest }).target.id;
  } finally { seed.close(); }
  const db = new DatabaseSync(profile.dbPath);
  try { assert.equal(db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete'); }
  finally { db.close(); }
  const bytes = fs.readFileSync(profile.dbPath);
  let opens = 0, writers = 0;
  const create = async (fields = {}, requestId = randomUUID()) => {
    const values = { 'agent-id': actor.sessionUuid, agent: actor.name, id: 'identifiers-new',
      title: 'Create a task with exact identifiers', acceptance: 'Preserve the supplied identifiers', ...fields };
    const args = ['task', 'create', '--project', root, '--request-id', requestId];
    for (const [name, value] of Object.entries(values))
      if (value !== undefined) args.push('--' + name, value);
    const result = await runCLI(args, { cwd: root, env: {},
      openStore(options) {
        opens++;
        if (options.readOnly !== true) writers++;
        return openStore(options);
      } });
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    const reply = JSON.parse(result.output);
    assert.equal(result.exitCode, reply.ok ? 0 : 1);
    return reply;
  };
  const observe = () => {
    const unchanged = fs.readFileSync(profile.dbPath).equals(bytes);
    const immediateWal = fs.existsSync(profile.dbPath + '-wal');
    const immediateShm = fs.existsSync(profile.dbPath + '-shm');
    const reader = new DatabaseSync(profile.dbPath, { readOnly: true });
    let mode;
    try { mode = reader.prepare('PRAGMA journal_mode').get().journal_mode; }
    finally { reader.close(); }
    return { opens, writers, mode, unchanged, immediateWal, immediateShm,
      walAfterProbe: fs.existsSync(profile.dbPath + '-wal'),
      shmAfterProbe: fs.existsSync(profile.dbPath + '-shm') };
  };
  const inspect = requestId => {
    const reader = openStore({ ...settings, readOnly: true });
    try {
      let task;
      try { task = reader.getTask('identifiers-new'); }
      catch (error) { if (error.code !== 'TASK_NOT_FOUND') throw error; task = null; }
      return { task, seed: reader.getTask(seedId), events: reader.events({}).items,
        receipt: reader.getRequest(requestId), seedReceipt: reader.getRequest(seedRequest) };
    } finally { reader.close(); }
  };
  return { create, observe, inspect };
}

const untouched = { opens: 0, writers: 0, mode: 'delete', unchanged: true,
  immediateWal: false, immediateShm: false, walAfterProbe: false, shmAfterProbe: false };

const invalidIdentifiers = [
  ['role', 'leading space', ' reviewer', roleError],
  ['role', 'trailing Unicode whitespace', 'reviewer\u3000', roleError],
  ['role', 'explicit empty', '', roleError],
  ['role', '201 ASCII units', 'r'.repeat(201), roleError],
  ['role', '201 UTF-16 units', ROLE_OVER, roleError],
  ['resource', 'leading space', ' machine', resourceError],
  ['resource', 'trailing space', 'machine ', resourceError],
  ['resource', 'internal whitespace', 'machine one', resourceError],
  ['resource', 'explicit empty', '', resourceError],
  ['resource', '129 characters', RESOURCE_OVER, resourceError],
  ['resource', 'nonportable separator', 'machine/one', resourceError],
];
for (const [option, label, value, error] of invalidIdentifiers) {
  test('invalid create ' + option + ' (' + label + ') refuses before the cold SQLite writer', async t => {
    const f = fixture(t), requestId = randomUUID(), before = f.inspect(requestId);
    const reply = await f.create({ [option]: value }, requestId);
    const immediate = f.observe();
    const after = f.inspect(requestId);
    t.diagnostic(JSON.stringify({ ...immediate, logicalUnchanged: isDeepStrictEqual(after, before) }));
    assert.deepEqual(reply.error, error, JSON.stringify(reply));
    assert.deepEqual(after, before);
    assert.deepEqual(immediate, untouched);
    assert.deepEqual(f.observe(), untouched);
  });
}

test('create identifiers retain earlier validation and resource-before-role refusal order', async t => {
  const f = fixture(t);
  const cases = [
    [{ acceptance: '   ' }, 'INVALID_MANUAL_CRITERION'],
    [{ priority: '5' }, 'ARGUMENT_INVALID'],
    [{ id: '' }, 'ARGUMENT_INVALID'],
    [{ generation: '-1' }, 'ARGUMENT_INVALID'],
    [{ title: '   ' }, 'INVALID_INPUT', 'title'],
    [{ source: 'x'.repeat(10001), next: 'x'.repeat(10001) }, 'INVALID_INPUT', 'source'],
    [{ next: 'x'.repeat(10001) }, 'INVALID_INPUT', 'nextAction'],
    [{}, 'INVALID_INPUT'],
  ];
  for (const [fields, code, field] of cases) {
    const requestId = randomUUID(), before = f.inspect(requestId);
    const reply = await f.create({ role: ' reviewer', resource: 'machine one', ...fields }, requestId);
    assert.equal(reply.error?.code, code, JSON.stringify(reply));
    if (field) assert.equal(reply.error.details?.field, field);
    if (Object.keys(fields).length === 0) assert.deepEqual(reply.error, resourceError);
    assert.deepEqual(f.inspect(requestId), before);
  }
  assert.deepEqual(f.observe(), untouched);
});

test('create preserves configured Unicode roles, exact identifier limits, omission and literal resource null', async t => {
  for (const fields of [
    {},
    { role: 'review résumé', resource: 'machine:desk-01.arm_64' },
    { role: 'role-ø\tnight shift' },
    { role: ROLE_LIMIT, resource: RESOURCE_LIMIT },
    { resource: 'null' },
  ]) {
    const f = fixture(t), requestId = randomUUID();
    const reply = await f.create(fields, requestId);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    const saved = f.inspect(requestId);
    assert.equal(saved.task.role, fields.role ?? null);
    assert.equal(saved.task.resource, fields.resource ?? null);
    assert.notEqual(saved.receipt, null);
    assert.equal(f.observe().writers, 1);
  }
});

test('syntactically valid unknown create role retains the Store registry refusal', async t => {
  const f = fixture(t), requestId = randomUUID(), before = f.inspect(requestId);
  const reply = await f.create({ role: 'missing-role' }, requestId);
  assert.deepEqual(reply.error, { code: 'ROLE_NOT_FOUND',
    message: "The task's role is not in the project registry.", details: { field: 'role' } });
  assert.deepEqual(f.inspect(requestId), before);
  const observed = f.observe();
  assert.equal(observed.opens, 1);
  assert.equal(observed.writers, 1);
});

for (const [option, invalid, valid, changed, error] of [
  ['role', ROLE_OVER, ROLE_LIMIT, 'missing-role', roleError],
  ['resource', RESOURCE_OVER, RESOURCE_LIMIT, 'other.resource', resourceError],
]) {
  test('create ' + option + ' correction and durable replay preserve the original request', async t => {
    const f = fixture(t), requestId = randomUUID(), before = f.inspect(requestId);
    const refused = await f.create({ [option]: invalid }, requestId);
    assert.deepEqual(refused.error, error);
    assert.deepEqual(f.inspect(requestId), before);
    assert.deepEqual(f.observe(), untouched);

    const first = await f.create({ [option]: valid }, requestId);
    assert.equal(first.ok, true, JSON.stringify(first));
    const saved = f.inspect(requestId);
    assert.equal(saved.task[option], valid);
    assert.notEqual(saved.receipt, null);
    const replay = await f.create({ [option]: valid }, requestId);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.equal(replay.eventSeq, first.eventSeq);
    assert.deepEqual(f.inspect(requestId), saved);
    assert.equal(f.observe().writers, 2);

    // Malformed transport arguments stay before Store even with a committed request ID.
    const malformed = await f.create({ [option]: invalid }, requestId);
    assert.deepEqual(malformed.error, error);
    assert.equal(f.observe().writers, 2);
    assert.deepEqual(f.inspect(requestId), saved);

    // A different valid intent reaches receipt conflict before current role membership.
    const conflict = await f.create({ [option]: changed }, requestId);
    assert.equal(conflict.error?.code, 'REQUEST_ID_CONFLICT', JSON.stringify(conflict));
    assert.equal(f.observe().writers, 3);
    assert.deepEqual(f.inspect(requestId), saved);
  });
}
