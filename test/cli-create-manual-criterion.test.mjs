import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

function fixture(t) {
  const parent = fileURLToPath(new URL('../.criterion-fixtures/', import.meta.url));
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'case-')));
  t.after(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    if (fs.readdirSync(parent).length === 0) fs.rmdirSync(parent); });
  const profile = initializeProject(root, { id: 'manual-create-criterion' });
  const settings = taskStoreOptions(profile);
  openStore({ ...settings, initialize: true }).close();
  const db = new DatabaseSync(profile.dbPath);
  try { assert.equal(db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete'); }
  finally { db.close(); }
  const before = fs.readFileSync(profile.dbPath);
  const actor = randomUUID();
  let opens = 0;
  const create = async (fields = {}, key = randomUUID()) => {
    const args = ['task', 'create', '--project', root, '--agent-id', actor, '--agent', 'Criterion author',
      '--request-id', key];
    for (const [name, value] of Object.entries({ title: 'Create criterion fixture', acceptance: 'A real condition', ...fields })) {
      if (value !== undefined) args.push('--' + name, value);
    }
    const result = await runCLI(args, { cwd: root, env: {},
      openStore(options) { opens++; return openStore(options); } });
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    const reply = JSON.parse(result.output);
    assert.equal(result.exitCode, reply.ok ? 0 : 1);
    return reply;
  };
  const observation = () => {
    const db = new DatabaseSync(profile.dbPath, { readOnly: true });
    let mode;
    try { mode = db.prepare('PRAGMA journal_mode').get().journal_mode; }
    finally { db.close(); }
    return { opens, mode, unchanged: fs.readFileSync(profile.dbPath).equals(before) };
  };
  const read = invoke => {
    const store = openStore({ ...settings, readOnly: true });
    try { return invoke(store); } finally { store.close(); }
  };
  return { create, observation, read, actor };
}

test('blank manual creation criteria refuse before opening the cold SQLite writer', async t => {
  const f = fixture(t);
  for (const acceptance of [' ', '\t\r\n', '\u2003', '\u00a0\u2028\u2029']) {
    const reply = await f.create({ acceptance });
    assert.equal(reply.error?.code, 'INVALID_MANUAL_CRITERION', JSON.stringify(reply));
  }
  t.diagnostic(JSON.stringify(f.observation()));
  assert.deepEqual(f.observation(), { opens: 0, mode: 'delete', unchanged: true });
  assert.equal(f.read(s => s.events({}).items.length), 0);
});

test('complete but malformed independent manual criteria refuse before the cold writer', async t => {
  const f = fixture(t);
  const author = randomUUID();
  const valid = { 'review-subject': 'subject.patch', 'review-sha256': 'a'.repeat(64),
    'review-revision': 'source-1', 'review-authors': author };
  const cases = [
    { 'review-authors': 'not-a-uuid' },
    { 'review-authors': author + ',' + author.toUpperCase() },
    { 'review-authors': Array.from({ length: 257 }, () => randomUUID()).join(',') },
    { 'review-subject': '   ' },
    { 'review-subject': 'x'.repeat(10001) },
    { 'review-subject': 'bad\0subject' },
    { 'review-revision': ' ' },
    { 'review-revision': 'x'.repeat(201) },
    { 'review-revision': 'bad\0revision' },
    { 'review-sha256': 'g'.repeat(64) },
    { 'review-sha256': 'a'.repeat(63) },
  ];
  for (const fields of cases) {
    const reply = await f.create({ ...valid, ...fields });
    assert.equal(reply.error?.code, 'INVALID_INDEPENDENT_REVIEW', JSON.stringify(reply));
  }
  const blank = await f.create({ ...valid, acceptance: '  ' });
  assert.equal(blank.error?.code, 'INVALID_MANUAL_CRITERION');
  t.diagnostic(JSON.stringify({ cases: cases.length + 1, ...f.observation() }));
  assert.deepEqual(f.observation(), { opens: 0, mode: 'delete', unchanged: true });
  assert.equal(f.read(s => s.events({}).items.length), 0);
});

test('valid manual text, independent pins and historical create replay retain their exact meaning', async t => {
  const f = fixture(t), request = randomUUID();
  const text = '  Keep the agreement — ＵＳ 🍀  ';
  const ordinary = { id: 'ordinary-manual', acceptance: text };
  const first = await f.create(ordinary, request);
  assert.equal(first.ok, true, JSON.stringify(first));
  const replay = await f.create(ordinary, request);
  assert.equal(replay.replayed, true);
  assert.equal(replay.eventSeq, first.eventSeq);
  const author = randomUUID(), sha = 'AB'.repeat(32);
  const fields = { id: 'independent-manual', acceptance: text, 'review-subject': 'subject.patch',
    'review-sha256': sha, 'review-revision': 'source-α', 'review-authors': author };
  const independent = await f.create(fields);
  assert.equal(independent.ok, true, JSON.stringify(independent));
  f.read(s => {
    assert.deepEqual(s.getTask(ordinary.id).acceptance.criterion, { type: 'manual', description: text });
    assert.equal(s.events({ taskId: ordinary.id }).items.length, 1);
    assert.deepEqual(s.getTask(fields.id).acceptance.criterion, { type: 'manual', description: text,
      independentReview: { authors: [author], subject: { ref: 'subject.patch', sha256: sha.toLowerCase(), revision: 'source-α' } } });
  });
});

test('artifact criteria and existing create-option refusals keep their separate contracts', async t => {
  const f = fixture(t);
  const artifact = await f.create({ id: 'artifact-control', acceptance: '  ', artifact: 'future.bin', sha256: 'A'.repeat(64) });
  assert.equal(artifact.ok, true, JSON.stringify(artifact));
  f.read(s => assert.deepEqual(s.getTask('artifact-control').acceptance.criterion,
    { type: 'sha256', artifact: 'future.bin', expectedSha256: 'a'.repeat(64), description: '  ' }));
  const missing = await f.create({ acceptance: '' });
  assert.equal(missing.error?.code, 'ARGUMENT_MISSING');
  const mixed = await f.create({ artifact: 'future.bin', sha256: 'a'.repeat(64), deployment: 'release-one' });
  assert.equal(mixed.error?.code, 'DEPLOYMENT_CRITERION_INVALID');
  const partial = await f.create({ 'review-subject': 'subject.patch' });
  assert.equal(partial.error?.code, 'ARGUMENT_MISSING');
});
