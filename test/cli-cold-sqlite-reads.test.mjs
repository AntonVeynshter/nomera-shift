import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { detailWriter } from '../src/format.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-cold-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = initializeProject(root, { id: 'cold-read' });
  const actor = { sessionUuid: randomUUID(), name: 'Fixture' };
  const writer = openStore({ ...taskStoreOptions(profile), initialize: true, authorize: () => true });
  let original, firstEvent;
  try {
    original = writer.createTask({ id: 'sample', title: 'Before', acceptance: 'Check the file.' },
      { actor, requestId: 'original' });
    const current = writer.getTask('sample');
    assert.equal(current.title, 'Before');
    writer.editTask('sample', { title: 'After' }, { actor, requestId: 'change',
      expectedRevision: current.revision, assignmentId: null,
      assignmentGeneration: current.assignmentGeneration });
    assert.equal(writer.getTask('sample').title, 'After');
    firstEvent = writer.events({ taskId: 'sample', limit: 1 }).items[0];
  } finally { writer.close(); }

  // A warm connection would hide an accidental switch to WAL by a reader.
  const db = new DatabaseSync(profile.dbPath, { allowExtension: false });
  try {
    assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete');
  } finally { db.close(); }
  const bytes = fs.readFileSync(profile.dbPath);

  async function read(args, expectedExit = 0) {
    let opens = 0;
    const { output, exitCode } = await runCLI([...args, '--project', root], {
      cwd: root, env: {},
      openStore(options) { opens++; return openStore(options); },
    });
    assert.equal(exitCode, expectedExit, output);
    assert.ok(Buffer.byteLength(output, 'utf8') <= 2048);
    assert.equal(opens, 1);
    const observer = new DatabaseSync(profile.dbPath, { readOnly: true, allowExtension: false });
    try { assert.equal(observer.prepare('PRAGMA journal_mode').get().journal_mode, 'delete'); }
    finally { observer.close(); }
    assert.deepEqual(fs.readFileSync(profile.dbPath), bytes);
    for (const suffix of ['-wal', '-shm', '-journal']) assert.equal(fs.existsSync(profile.dbPath + suffix), false);
    return JSON.parse(output);
  }
  return { root, profile, read, original, firstEvent };
}

test('CLI record reads limit the original UTF-8 argv before querying or publishing', async t => {
  const { root, profile } = fixture(t);
  const ref = detailWriter(profile)({ title: 'Verification 🌲' });
  const details = () => fs.readdirSync(path.join(profile.privateRoot, 'details')).sort();
  const bytes = args => args.reduce((sum, arg) => sum + Buffer.byteLength(arg) + 1, 0);
  const refused = [];
  for (const command of [['history'], ['request', 'show', 'original'], ['details', 'show', ref]]) {
    const args = [...command, '--agent-id', randomUUID(), '--agent', 'Zoë 🌲', '--project', root];
    // Trailing separators change the raw input size but not the selected project.
    args[args.length - 1] += path.sep.repeat(65536 - bytes(args));
    assert.equal(bytes(args), 65536);
    let opens = 0;
    const call = () => runCLI(args, {
      cwd: root, env: {}, openStore(options) { opens++; return openStore(options); },
    });
    const exact = await call();
    assert.equal(exact.exitCode, 0, exact.output);
    assert.equal(opens, command[0] === 'details' ? 0 : 1);
    const before = details();
    args[args.length - 1] += path.sep;
    assert.equal(bytes(args), 65537);
    opens = 0;
    const over = await call();
    const response = JSON.parse(over.output);
    assert.ok(Buffer.byteLength(over.output) <= 2048);
    refused.push([command[0], over.exitCode, response.error?.code, opens, details().length - before.length]);
  }
  assert.deepEqual(refused, ['history', 'request', 'details'].map(group =>
    [group, 1, 'ARGUMENT_TOO_LARGE', 0, 0]));
});

test('CLI history preserves cold SQLite authority for a filtered page and an empty result', async t => {
  const { read, firstEvent } = fixture(t);
  const page = await read(['history', '--task', 'sample', '--limit', '1']);
  assert.equal(page.kind, 'history');
  assert.deepEqual(page.items, [firstEvent]);
  assert.equal(page.nextSeq, firstEvent.seq);
  assert.equal(page.hasMore, true);
  const missing = await read(['history', '--task', 'missing']);
  assert.deepEqual(missing.items, []);
  assert.equal(missing.hasMore, false);
});

test('CLI plain request show preserves cold SQLite authority and the original receipt', async t => {
  const { read, original } = fixture(t);
  const found = await read(['request', 'show', 'original']);
  assert.equal(found.kind, 'committed-request');
  assert.equal(found.requestId, 'original');
  assert.equal(found.eventSeq, original.eventSeq);
  assert.deepEqual(Object.fromEntries(Object.keys(original).map(key => [key, found[key]])), original);
  assert.deepEqual(found.target, { kind: 'task', id: 'sample' });
  assert.equal(found.revision, 1);
  assert.equal(Object.hasOwn(found, 'task'), false);
  const missing = await read(['request', 'show', 'missing'], 1);
  assert.equal(missing.error.code, 'REQUEST_NOT_FOUND');
});
