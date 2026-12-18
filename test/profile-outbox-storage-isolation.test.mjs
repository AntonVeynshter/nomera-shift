import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCLI } from '../src/cli.mjs';
import { loadProject as loadFoundation } from '../src/profile.mjs';

const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'outbox-storage-isolation-fixture' };
const identity = file => {
  const stat = fs.lstatSync(file, { bigint: true });
  return Object.fromEntries(['dev', 'ino', 'birthtimeNs', 'size', 'mtimeNs', 'ctimeNs'].map(key => [key, String(stat[key])]));
};

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-outbox-storage-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateRoot = path.join(root, '.nomera-shift'), dbDirectory = path.join(privateRoot, 'db');
  const database = path.join(dbDirectory, 'tasks.sqlite'), outbox = path.join(root, 'OUTBOX');
  fs.mkdirSync(privateRoot);
  fs.mkdirSync(dbDirectory);
  fs.mkdirSync(outbox);
  const profileFile = path.join(privateRoot, 'profile.json');
  const profile = {
    schemaVersion: 1, projectId: 'outbox-storage-isolation-fixture',
    storage: { adapter: 'sqlite', file: 'db/tasks.sqlite' }, artifactRoots: ['.'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
    outbox: { adapter: 'files', directory: 'OUTBOX', recipient: 'owner', ownerSessionIds: [ACTOR.sessionUuid] },
  };
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(profile, null, 2) + '\n');
  save();
  let storeCalls = 0;
  return { root, privateRoot, dbDirectory, database, outbox, profileFile, profile, save,
    async call(args) {
      const profileBytes = fs.readFileSync(profileFile);
      const result = await runCLI(['outbox', ...args, '--project', root, '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name], {
        cwd: root, env: {},
        openStore() { storeCalls += 1; throw new Error('OUTBOX fixture must not open task storage'); },
      });
      assert.equal(storeCalls, 0, 'OUTBOX must not call Store.');
      assert.deepEqual(fs.readFileSync(profileFile), profileBytes, 'The call must not change its profile.');
      assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
      return { ...result, value: JSON.parse(result.output) };
    },
  };
}
function retained(f) {
  return { profileBytes: fs.readFileSync(f.profileFile), profileIdentity: identity(f.profileFile),
    outboxIdentity: identity(f.outbox),
    files: fs.readdirSync(f.outbox).sort().map(name => {
      const file = path.join(f.outbox, name);
      return { name, identity: identity(file), bytes: fs.readFileSync(file) };
    }) };
}
function removeEmptyDb(f) {
  assert.deepEqual(fs.readdirSync(f.dbDirectory), []);
  fs.rmdirSync(f.dbDirectory); // The controlled change removes only this empty directory.
}
function noDatabase(f) {
  for (const suffix of ['', '-wal', '-shm']) assert.equal(fs.existsSync(f.database + suffix), false);
}
function taskStorageRefused(f, code) {
  for (const capability of ['task', 'roles']) {
    assert.throws(() => loadFoundation(f.root, {
      capability, resolveArtifactRoots: false,
    }), error => error.code === code);
  }
}
async function ok(f, args) {
  const result = await f.call(args);
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.value.ok, true, result.output);
  return result.value;
}
async function refusal(f, args, code) {
  const result = await f.call(args);
  assert.notEqual(result.exitCode, 0, result.output);
  assert.equal(result.value.error?.code, code, result.output);
}

test('OUTBOX list survives removal of only an empty nested task DB directory while task and roles remain strict', { timeout: 10000 }, async t => {
  const f = fixture(t), before = await f.call(['list']);
  assert.equal(before.exitCode, 0, before.output);
  assert.equal(before.value.kind, 'outbox-list');
  assert.deepEqual(before.value.items, []);
  const saved = retained(f);
  removeEmptyDb(f);
  assert.deepEqual(await f.call(['list']), before, 'The complete successful CLI response is unchanged.');
  taskStorageRefused(f, 'ENOENT');
  assert.deepEqual(retained(f), saved);
  assert.equal(fs.existsSync(f.dbDirectory), false);
  noDatabase(f);
});

test('OUTBOX list ignores an ordinary file replacing the empty task DB directory without changing that marker', { timeout: 10000 }, async t => {
  const f = fixture(t), before = await ok(f, ['list']), saved = retained(f);
  removeEmptyDb(f);
  const marker = Buffer.from('ordinary non-directory marker\n');
  fs.writeFileSync(f.dbDirectory, marker, { flag: 'wx' });
  const markerIdentity = identity(f.dbDirectory);
  assert.deepEqual(await ok(f, ['list']), before);
  taskStorageRefused(f, 'PATH_NOT_DIRECTORY');
  assert.deepEqual(fs.readFileSync(f.dbDirectory), marker);
  assert.deepEqual(identity(f.dbDirectory), markerIdentity);
  assert.deepEqual(retained(f), saved);
  noDatabase(f);
});

test('OUTBOX same-request replay, show and list retain a real sent message after the task DB directory disappears', { timeout: 10000 }, async t => {
  const f = fixture(t);
  const send = ['send', '--title', 'Local note', '--text', 'The local OUTBOX remains independent.', '--request-id', 'nested-db-note'];
  const sent = await ok(f, send);
  assert.equal(sent.replayed, false);
  const listed = await ok(f, ['list']), shown = await ok(f, ['show', sent.messageId]);
  assert.equal(listed.items.length, 1);
  assert.equal(listed.items[0].messageId, sent.messageId);
  const saved = retained(f);
  removeEmptyDb(f);
  const replay = await ok(f, send);
  assert.equal(replay.replayed, true);
  assert.deepEqual({ ...replay, replayed: false }, sent);
  assert.deepEqual(await ok(f, ['show', sent.messageId]), shown);
  assert.deepEqual(await ok(f, ['list']), listed);
  assert.deepEqual(retained(f), saved);
  assert.equal(fs.existsSync(f.dbDirectory), false);
  noDatabase(f);
});

test('absent task storage does not hide OUTBOX malformed configuration or its missing own directory', { timeout: 10000 }, async t => {
  const f = fixture(t), validOutbox = f.profile.outbox;
  removeEmptyDb(f);
  f.profile.outbox = { ...validOutbox, adapter: 'unsupported' };
  f.save();
  await refusal(f, ['list'], 'OUTBOX_PROFILE_INVALID');
  f.profile.outbox = validOutbox;
  f.save();
  fs.rmdirSync(f.outbox);
  await refusal(f, ['list'], 'LOCAL_IO_ENOENT');
  assert.equal(fs.existsSync(f.outbox), false);
  assert.equal(fs.existsSync(f.dbDirectory), false);
  noDatabase(f);
});

test('OUTBOX retains lexical storage path and adapter refusals without creating task storage', { timeout: 10000 }, async t => {
  const f = fixture(t);
  removeEmptyDb(f);
  for (const storage of [
    { adapter: 'sqlite', file: '' }, { adapter: 'sqlite', file: 7 },
    { adapter: 'sqlite', file: '.' }, { adapter: 'sqlite', file: '../escaped.sqlite' },
    { adapter: 'sqlite', file: path.join(f.root, 'absolute.sqlite') },
  ]) {
    f.profile.storage = storage;
    f.save();
    await refusal(f, ['list'], 'STORAGE_PATH_INVALID');
    noDatabase(f);
  }
  for (const adapter of ['beads', 'unsupported']) {
    f.profile.storage = { adapter, file: 'db/tasks.sqlite' };
    f.save();
    await refusal(f, ['list'], 'STORAGE_ADAPTER_UNSUPPORTED');
    noDatabase(f);
  }
  assert.deepEqual(fs.readdirSync(f.privateRoot), ['profile.json']);
  assert.deepEqual(fs.readdirSync(f.root).sort(), ['.nomera-shift', 'OUTBOX']);
  noDatabase(f);
});
