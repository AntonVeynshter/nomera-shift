import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { beadsOptions } from './support/beads.mjs';

const execFileAsync = promisify(execFile);
const launcher = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));
const cliModule = new URL('../src/cli.mjs', import.meta.url).href;
const sender = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'fixture-sender' };
const owner = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'configured-owner' };
const other = { sessionUuid: '33333333-3333-4333-8333-333333333333', name: 'other-sender' };

function tree(root) {
  return fs.readdirSync(root, { recursive: true }).sort();
}

function assertNoTaskStorage(root) {
  for (const name of ['beads', 'coordination.sqlite', 'coordination.sqlite-wal', 'coordination.sqlite-shm', 'coordination.sqlite-journal', 'state.sqlite', 'state.sqlite-wal', 'state.sqlite-shm', 'state.sqlite-journal', 'details']) {
    assert.equal(fs.existsSync(path.join(root, '.nomera-shift', name)), false, `OUTBOX must not create ${name}`);
  }
}

function fixture(t, { configured = true, directory } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-outbox-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  initializeProject(root, { id: 'outbox-fixture', ...beadsOptions() });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  assert.equal(profile.storage.adapter, 'sqlite', 'the fixture must use the current task authority');
  assert.equal(profile.storage.file, 'coordination.sqlite');
  const outbox = directory || path.join(root, 'OUTBOX');
  if (configured) {
    if (!directory) fs.mkdirSync(outbox);
    profile.outbox = { adapter: 'files', directory: outbox, recipient: 'owner', ownerSessionIds: [owner.sessionUuid] };
    fs.writeFileSync(profileFile, JSON.stringify(profile, null, 2) + '\n');
  }
  let storeOpens = 0;
  const argv = (args, actor = sender) => [...args, '--project', root, '--agent-id', actor.sessionUuid, '--agent', actor.name];
  const call = async (args, actor = sender) => {
    const result = await runCLI(argv(args, actor), {
      cwd: root, env: {}, openStore() { storeOpens += 1; throw new Error('OUTBOX_OPENED_TASK_DATABASE'); },
    });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, 'normal and error output must remain within 2048 UTF-8 bytes');
    assert.equal(storeOpens, 0, 'OUTBOX must dispatch without opening the task store');
    assertNoTaskStorage(root);
    return { exitCode: result.exitCode, raw: result.output, ...JSON.parse(result.output) };
  };
  return {
    root, profile, profileFile, outbox, argv, call,
    send(requestId, text = 'fixture note\n', title = 'Fixture title', actor = sender) {
      return call(['outbox', 'send', '--title', title, '--text', text, '--request-id', requestId], actor);
    },
    record(messageId) {
      for (const entry of fs.readdirSync(outbox, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const file = path.join(outbox, entry.name);
        let value;
        try { value = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
        if (value.messageId === messageId) return { file, value, bytes: fs.readFileSync(file) };
      }
      assert.fail(`Written message ${messageId} must have one actual complete JSON file`);
    },
  };
}

function assertFailure(result) {
  assert.notEqual(result.exitCode, 0);
  assert.equal(result.ok, false);
  assert.equal(typeof result.error?.code, 'string');
}

test('OUTBOX send writes an actual file with request, sender and recipient provenance without task storage', async t => {
  const f = fixture(t);
  const result = await f.send('actual-send', 'Exact text 🌿\n', 'Note for verification');
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'outbox-written');
  assert.equal(result.delivery, 'local-file');
  assert.equal(result.replayed, false);
  const record = f.record(result.messageId);
  assert.equal(record.value.projectId, 'outbox-fixture');
  assert.equal(record.value.requestId, 'actual-send');
  assert.equal(record.value.sender.sessionUuid, sender.sessionUuid);
  assert.equal(record.value.sender.name, sender.name);
  assert.equal(record.value.recipient, 'owner');
  assert.equal(record.value.text, 'Exact text 🌿\n');
  assert.equal(record.value.title, 'Note for verification');
  assert.equal(fs.readdirSync(f.outbox).length, 1, 'no partial publication file is left after success');
});

test('same request replays one immutable file; conflicting input retains it and a new request is distinct', async t => {
  const f = fixture(t);
  const first = await f.send('retained-request', 'original');
  const stored = f.record(first.messageId);
  const before = fs.statSync(stored.file, { bigint: true });
  const again = await f.send('retained-request', 'original');
  assert.equal(again.ok, true);
  assert.equal(again.replayed, true);
  assert.equal(again.messageId, first.messageId);
  const conflict = await f.send('retained-request', 'conflicting edit');
  assertFailure(conflict);
  assert.equal(conflict.error.code, 'REQUEST_ID_CONFLICT');
  assert.deepEqual(fs.readFileSync(stored.file), stored.bytes);
  const after = fs.statSync(stored.file, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  assert.equal(fs.readdirSync(f.outbox).length, 1);
  const fresh = await f.send('different-request', 'original');
  assert.equal(fresh.ok, true);
  assert.notEqual(fresh.messageId, first.messageId);
  assert.equal(fs.readdirSync(f.outbox).length, 2);
});

test('missing OUTBOX profile or configured directory refuses without creating a substitute', async t => {
  const f = fixture(t, { configured: false });
  const before = tree(f.root);
  assertFailure(await f.send('not-configured'));
  assertFailure(await f.call(['outbox', 'list']));
  assert.deepEqual(tree(f.root), before);
  f.profile.outbox = { adapter: 'files', directory: path.join(f.root, 'does-not-exist'), recipient: 'owner', ownerSessionIds: [] };
  fs.writeFileSync(f.profileFile, JSON.stringify(f.profile));
  const configuredBefore = tree(f.root);
  assertFailure(await f.send('directory-missing'));
  assert.deepEqual(tree(f.root), configuredBefore);
});

test('sender visibility and explicit owner grants do not follow a display name', async t => {
  const f = fixture(t);
  const own = await f.send('sender-own', 'first private body');
  const theirs = await f.send('sender-other', 'second private body', 'Other note', other);
  const ownList = await f.call(['outbox', 'list']);
  assert.equal(ownList.ok, true);
  assert.equal(ownList.scope, 'own');
  assert.deepEqual(ownList.items.map(item => item.messageId), [own.messageId]);
  const renamed = await f.call(['outbox', 'list'], { ...sender, name: owner.name });
  assert.equal(renamed.scope, 'own');
  assert.deepEqual(renamed.items.map(item => item.messageId), [own.messageId]);
  assertFailure(await f.call(['outbox', 'show', theirs.messageId]));
  const impersonatedName = await f.call(['outbox', 'show', own.messageId], { ...other, name: owner.name });
  assertFailure(impersonatedName);
  assert.equal(impersonatedName.raw.includes('first private body'), false);
  const ownerList = await f.call(['outbox', 'list'], { ...owner, name: 'owner-with-a-new-label' });
  assert.equal(ownerList.ok, true);
  assert.equal(ownerList.scope, 'all');
  assert.deepEqual(new Set(ownerList.items.map(item => item.messageId)), new Set([own.messageId, theirs.messageId]));
  assert.equal((await f.call(['outbox', 'show', own.messageId], owner)).ok, true);
});

test('a session UUID is required as attribution and cannot be replaced with just the owner name', async t => {
  const f = fixture(t);
  const result = await runCLI(['outbox', 'list', '--project', f.root, '--agent', owner.name], {
    cwd: f.root, env: {}, openStore() { assert.fail('OUTBOX must not open the task database'); },
  });
  const value = JSON.parse(result.output);
  assert.notEqual(result.exitCode, 0);
  assert.equal(value.ok, false);
  assertNoTaskStorage(f.root);
  assert.equal(fs.readdirSync(f.outbox).length, 0);
});

test('owner list reports legacy entries without reading their bodies or calling the whole directory empty', async t => {
  const f = fixture(t);
  const secret = 'LEGACY_BODY_MUST_NOT_ENTER_OUTPUT';
  fs.writeFileSync(path.join(f.outbox, 'old-format-note.md'), secret);
  const result = await f.call(['outbox', 'list'], owner);
  assert.equal(result.ok, true);
  assert.deepEqual(result.items, []);
  assert.equal(result.complete, false);
  assert.equal(result.legacy.count, 1);
  assert.equal(result.legacy.read, false);
  assert.equal(result.raw.includes(secret), false);
  const own = await f.call(['outbox', 'list']);
  assert.equal(own.legacy.count, null);
  assert.equal(own.legacy.read, false);
});

test('malformed own generated entries produce an explicit error and are never silently reported as an empty list', async t => {
  const f = fixture(t);
  const sent = await f.send('corrupt-record');
  const record = f.record(sent.messageId);
  fs.writeFileSync(record.file, '{ malformed generated message');
  const listing = await f.call(['outbox', 'list'], owner);
  assertFailure(listing);
  const show = await f.call(['outbox', 'show', sent.messageId]);
  assertFailure(show);
  const repeat = await f.send('corrupt-record');
  assertFailure(repeat);
  assert.equal(fs.readFileSync(record.file, 'utf8'), '{ malformed generated message');
});

test('unrelated generated-looking entries remain outside the selected project and are explicitly counted', async t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.outbox, 'om-foreign-project-foreign-request.json'), JSON.stringify({
    schemaVersion: 1, kind: 'shift-outbox-message', projectId: 'another-project', text: 'FOREIGN_BODY_NOT_FOR_THIS_PROJECT',
  }));
  const result = await f.call(['outbox', 'list'], owner);
  assert.equal(result.ok, true);
  assert.deepEqual(result.items, []);
  assert.equal(result.complete, false);
  assert.equal(result.legacy.count, 1);
  assert.equal(result.raw.includes('FOREIGN_BODY_NOT_FOR_THIS_PROJECT'), false);
});

test('stable-directory listing covers each generated Unicode note exactly once within bounded pages', async t => {
  const f = fixture(t);
  const expected = [];
  for (let index = 0; index < 17; index += 1) {
    const sent = await f.send(`list-${index}`, `Body ${index}`, `Subject ${index} 🌿 Hello, world`);
    assert.equal(sent.ok, true);
    expected.push(sent.messageId);
  }
  const found = [];
  let after;
  for (let iteration = 0; iteration < 30; iteration += 1) {
    const result = await f.call(['outbox', 'list', '--limit', '3', ...(after ? ['--after', after] : [])]);
    assert.equal(result.ok, true);
    assert.ok(result.items.length <= 3);
    found.push(...result.items.map(item => item.messageId));
    assert.ok(result.items.every(item => !JSON.stringify(item).includes('\ufffd')), 'metadata is valid Unicode');
    if (result.nextAfter === null) { assert.equal(result.hasMore, false); break; }
    assert.notEqual(result.nextAfter, after, 'pagination must advance');
    after = result.nextAfter;
    if (iteration === 29) assert.fail('listing did not reach the end');
  }
  assert.equal(new Set(found).size, found.length, 'no repeated entries');
  assert.deepEqual(found, [...expected].sort(), 'no gaps in this stable directory');
});

test('message ID traversal and absolute-path operands cannot read an external file', async t => {
  const f = fixture(t);
  const secretFile = path.join(f.root, 'outside.txt');
  const marker = 'OUTSIDE_BODY_MUST_NOT_BE_RETURNED';
  fs.writeFileSync(secretFile, marker);
  for (const id of ['../outside.txt', '..\\outside.txt', secretFile]) {
    const result = await f.call(['outbox', 'show', id]);
    assertFailure(result);
    assert.equal(result.raw.includes(marker), false);
  }
  assert.equal(fs.readFileSync(secretFile, 'utf8'), marker);
});

test('a directory link or Windows junction cannot redirect the configured OUTBOX', async t => {
  const f = fixture(t);
  const outside = path.join(f.root, 'outside-directory');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'secret.md'), 'EXTERNAL_DIRECTORY_BODY');
  fs.rmdirSync(f.outbox);
  try { fs.symlinkSync(outside, f.outbox, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return t.skip(`OS denies the directory-link fixture: ${error.code}`);
    throw error;
  }
  const before = fs.readdirSync(outside);
  const listing = await f.call(['outbox', 'list'], owner);
  assertFailure(listing);
  assert.equal(listing.raw.includes('EXTERNAL_DIRECTORY_BODY'), false);
  assertFailure(await f.send('redirected-directory'));
  assert.deepEqual(fs.readdirSync(outside), before);
});

test('a generated message file replaced by a symlink is refused', async t => {
  const f = fixture(t);
  const sent = await f.send('linked-message');
  const record = f.record(sent.messageId);
  const moved = path.join(f.root, 'original-message.json');
  fs.renameSync(record.file, moved);
  try { fs.symlinkSync(moved, record.file, 'file'); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return t.skip(`OS denies the file-symlink fixture: ${error.code}`);
    throw error;
  }
  assertFailure(await f.call(['outbox', 'show', sent.messageId]));
  assert.deepEqual(fs.readFileSync(moved), record.bytes);
});

test('a configured OUTBOX path that becomes a regular file refuses without changing it', async t => {
  const f = fixture(t);
  fs.rmdirSync(f.outbox);
  fs.writeFileSync(f.outbox, 'preserve this ordinary file');
  assertFailure(await f.send('not-a-directory'));
  assertFailure(await f.call(['outbox', 'list'], owner));
  assert.equal(fs.readFileSync(f.outbox, 'utf8'), 'preserve this ordinary file');
});

test('leftover partial temporary data is retained and reported instead of being mistaken for a committed message', async t => {
  const f = fixture(t);
  const partial = path.join(f.outbox, '.unfinished-publication.tmp');
  fs.writeFileSync(partial, '{"partial":');
  const list = await f.call(['outbox', 'list'], owner);
  assert.equal(list.ok, true);
  assert.equal(list.complete, false);
  assert.equal(list.legacy.count, 1);
  assert.deepEqual(list.items, []);
  const sent = await f.send('after-orphan-temp', 'complete new message');
  assert.equal(sent.ok, true);
  assert.equal(f.record(sent.messageId).value.text, 'complete new message');
  assert.equal(fs.readFileSync(partial, 'utf8'), '{"partial":');
});

test('Unicode message pages reconstruct the exact stored bytes without unsafe detail spill', async t => {
  const f = fixture(t);
  const text = 'Unicode text 🌿 ＡＢ e\u0301\n'.repeat(240);
  const sent = await f.send('unicode-pages', text, 'Unicode message');
  assert.equal(sent.ok, true);
  assert.equal(sent.raw.includes('Unicode text'), false, 'send receipt must not include the message body');
  const record = f.record(sent.messageId);
  let page = await f.call(['outbox', 'show', sent.messageId]);
  assert.equal(page.ok, true);
  assert.match(page.snapshot, /^[0-9a-f]{64}$/);
  assert.equal(page.sha256, createHash('sha256').update(record.bytes).digest('hex'));
  assert.equal(page.totalBytes, record.bytes.length);
  const first = page;
  const chunks = [];
  for (let iteration = 0; iteration < 150; iteration += 1) {
    assert.equal(page.ok, true);
    assert.equal(page.snapshot, first.snapshot);
    assert.equal(page.sha256, first.sha256);
    assert.equal(page.chunk.includes('\ufffd'), false, 'UTF-8 pages must not split a code point');
    chunks.push(Buffer.from(page.chunk, 'utf8'));
    if (page.nextOffset === null) break;
    assert.equal(page.nextOffset, page.offset + Buffer.byteLength(page.chunk, 'utf8'));
    assert.ok(page.nextOffset > page.offset);
    page = await f.call(['outbox', 'show', sent.messageId, '--offset', String(page.nextOffset), '--snapshot', first.snapshot, '--sha256', first.sha256]);
    if (iteration === 149) assert.fail('message pagination did not end');
  }
  assert.deepEqual(Buffer.concat(chunks), record.bytes);
  assert.equal(JSON.parse(Buffer.concat(chunks).toString('utf8')).text, text);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'details')), false);
  assert.equal(fs.readdirSync(f.outbox).length, 1, 'paged reads create no unguarded spill copies');
});

test('a continuation requires its snapshot and refuses identical-byte file replacement', async t => {
  const f = fixture(t);
  const sent = await f.send('replacement-continuation', 'Long page 🌿\n'.repeat(150));
  assert.equal(sent.ok, true);
  const record = f.record(sent.messageId);
  const first = await f.call(['outbox', 'show', sent.messageId]);
  assert.equal(first.ok, true);
  assert.notEqual(first.nextOffset, null);
  assertFailure(await f.call(['outbox', 'show', sent.messageId, '--offset', String(first.nextOffset), '--sha256', first.sha256]));
  const original = fs.statSync(record.file, { bigint: true });
  const preserved = path.join(f.root, 'old-message-object.json');
  fs.renameSync(record.file, preserved);
  fs.writeFileSync(record.file, record.bytes);
  const originalTimes = fs.statSync(preserved);
  fs.utimesSync(record.file, originalTimes.atime, originalTimes.mtime);
  assert.notEqual(fs.statSync(record.file, { bigint: true }).ino, original.ino);
  assert.equal(createHash('sha256').update(fs.readFileSync(record.file)).digest('hex'), first.sha256);
  const stale = await f.call(['outbox', 'show', sent.messageId, '--offset', String(first.nextOffset), '--snapshot', first.snapshot]);
  assertFailure(stale);
  assert.equal(stale.error.code, 'OUTBOX_MESSAGE_CHANGED');
  assert.deepEqual(fs.readFileSync(record.file), record.bytes);
});

test('a continuation cannot combine old bytes with an edited body', async t => {
  const f = fixture(t);
  const sent = await f.send('changed-continuation', 'Original long text\n'.repeat(100));
  const record = f.record(sent.messageId);
  const first = await f.call(['outbox', 'show', sent.messageId]);
  assert.equal(first.ok, true);
  const changed = { ...record.value, text: 'CHANGED_BODY_NOT_FOR_STALE_READER\n'.repeat(100) };
  fs.writeFileSync(record.file, JSON.stringify(changed) + '\n');
  const stale = await f.call(['outbox', 'show', sent.messageId, '--offset', String(first.nextOffset), '--snapshot', first.snapshot, '--sha256', first.sha256]);
  assertFailure(stale);
  assert.equal(stale.raw.includes('CHANGED_BODY_NOT_FOR_STALE_READER'), false);
});

test('sender listing and show reject a foreign message before opening its body', async t => {
  const f = fixture(t);
  const own = await f.send('preopen-own');
  const foreign = await f.send('preopen-foreign', 'foreign body trap', 'Foreign', other);
  const foreignFile = f.record(foreign.messageId).file;
  const normalOpen = fs.openSync;
  let trappedOpens = 0;
  t.mock.method(fs, 'openSync', function (filename, ...args) {
    if (typeof filename === 'string' && path.resolve(filename) === path.resolve(foreignFile)) {
      trappedOpens += 1;
      throw Object.assign(new Error('foreign-body-open-trap'), { code: 'EACCES' });
    }
    return Reflect.apply(normalOpen, fs, [filename, ...args]);
  });
  const listing = await f.call(['outbox', 'list']);
  assert.equal(listing.ok, true);
  assert.deepEqual(listing.items.map(item => item.messageId), [own.messageId]);
  assertFailure(await f.call(['outbox', 'show', foreign.messageId]));
  assert.equal(trappedOpens, 0, 'foreign sender data must be filtered before a filesystem open');
  const authorizedRead = await f.call(['outbox', 'show', foreign.messageId], owner);
  assertFailure(authorizedRead);
  assert.ok(trappedOpens > 0, 'the trap must actually intercept the authorized file-opening route');
});

test('list pagination identifies its observational scope when a new earlier ID arrives', async t => {
  const f = fixture(t);
  const sent = [];
  for (let index = 0; index < 8; index += 1) sent.push(await f.send(`insertion-${index}`));
  const sorted = sent.map(result => result.messageId).sort();
  const earlier = f.record(sorted[0]);
  const parked = path.join(f.root, 'parked-earlier-message.json');
  fs.renameSync(earlier.file, parked);
  const first = await f.call(['outbox', 'list', '--limit', '1']);
  assert.equal(first.ok, true);
  assert.equal(first.snapshot, false, 'lexical listing must not claim a retained snapshot');
  assert.equal(first.items[0].messageId, sorted[1]);
  fs.renameSync(parked, earlier.file);
  const continued = await f.call(['outbox', 'list', '--after', first.nextAfter, '--limit', '100']);
  assert.equal(continued.ok, true);
  assert.equal(continued.snapshot, false);
  assert.equal(continued.items.some(item => item.messageId === sorted[0]), false, 'an earlier insertion is outside this lexical continuation');
  const restarted = await f.call(['outbox', 'list', '--limit', '1']);
  assert.equal(restarted.items[0].messageId, sorted[0], 'restart observes the newly inserted earlier ID');
});

function spawnReadyCLI(input) {
  const code = `
    import fs from 'node:fs';
    import { runCLI } from ${JSON.stringify(cliModule)};
    const input = JSON.parse(process.argv[1]);
    process.stdout.write('READY\\n');
    const end = Date.now() + 10000;
    while (!fs.existsSync(input.barrier)) {
      if (Date.now() > end) throw new Error('test barrier timed out');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const result = await runCLI(input.argv, { cwd: input.root, env: {}, openStore() { throw new Error('OUTBOX_OPENED_TASK_DATABASE'); } });
    process.stdout.write(result.output);
    process.exitCode = result.exitCode;
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, JSON.stringify(input)], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let stderr = '';
  let readyResolve;
  let readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  child.stdout.on('data', chunk => { output += chunk.toString('utf8'); if (output.startsWith('READY\n')) readyResolve(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  const done = new Promise((resolve, reject) => {
    child.once('error', error => { readyReject(error); reject(error); });
    child.once('close', (code, signal) => {
      if (!output.startsWith('READY\n')) readyReject(new Error(`child exited before barrier: ${stderr}`));
      resolve({ code, signal, output: output.replace(/^READY\n/, ''), stderr });
    });
  });
  return { child, ready, done };
}

test('two actual processes publishing the same request commit one complete file and one replay', async t => {
  const f = fixture(t);
  const barrier = path.join(f.root, 'concurrency-start');
  const argv = f.argv(['outbox', 'send', '--title', 'Concurrent title', '--text', 'Concurrent exact bytes 🌿', '--request-id', 'concurrent-request']);
  const children = [spawnReadyCLI({ root: f.root, argv, barrier }), spawnReadyCLI({ root: f.root, argv, barrier })];
  t.after(() => { for (const { child } of children) if (child.exitCode === null) child.kill(); });
  await Promise.all(children.map(child => child.ready));
  fs.writeFileSync(barrier, 'go');
  const results = await Promise.all(children.map(child => child.done));
  const values = [];
  for (const result of results) {
    assert.equal(result.signal, null, result.stderr || result.output);
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    const value = JSON.parse(result.output);
    if (result.code === 0) {
      assert.equal(value.ok, true, result.output);
      values.push(value);
      continue;
    }
    assert.equal(result.code, 1, result.stderr || result.output);
    assert.equal(value.ok, false);
    assert.equal(value.error?.code, 'OUTBOX_PUBLICATION_UNKNOWN');
    const details = value.error.details;
    assert.equal(details?.causeCode, 'ENOENT', 'Only a still-pending final may require same-request reconciliation');
    assert.equal(details.requestId, 'concurrent-request');
    assert.equal(details.mayHavePublished, true);
    assert.notEqual(value.written, true);
    assert.notEqual(value.effect, 'absent');
    // Both publishers have exited. Resolve only this typed pending outcome
    // with the original input; any other child failure remains a test failure.
    const original = f.record(details.messageId);
    const identity = fs.statSync(original.file, { bigint: true });
    const reconciled = await f.send('concurrent-request', 'Concurrent exact bytes 🌿', 'Concurrent title');
    assert.equal(reconciled.exitCode, 0, reconciled.raw);
    assert.equal(reconciled.ok, true);
    assert.equal(reconciled.replayed, true);
    assert.equal(reconciled.messageId, details.messageId);
    assert.deepEqual(fs.readFileSync(original.file), original.bytes);
    const after = fs.statSync(original.file, { bigint: true });
    assert.equal(after.ino, identity.ino);
    assert.equal(after.mtimeNs, identity.mtimeNs);
    values.push(reconciled);
  }
  assert.equal(values[0].messageId, values[1].messageId);
  assert.deepEqual(values.map(value => value.replayed).sort(), [false, true]);
  const stored = f.record(values[0].messageId);
  assert.equal(stored.value.text, 'Concurrent exact bytes 🌿');
  assert.equal(fs.readdirSync(f.outbox).length, 1, 'one final message and no leftover partial temp files');
  assertNoTaskStorage(f.root);
});

test('a CLI output lost after publication is recovered by the same request without another file', async t => {
  const f = fixture(t);
  const args = f.argv(['outbox', 'send', '--title', 'Lost reply', '--text', 'durable before reply', '--request-id', 'lost-cli-reply']);
  const child = spawn(process.execPath, [launcher, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  child.stdout.destroy();
  await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  assert.equal(fs.readdirSync(f.outbox).length, 1, `publication must exist despite the intentionally unread reply: ${stderr.slice(0, 200)}`);
  const { stdout } = await execFileAsync(process.execPath, [launcher, ...args]);
  assert.ok(Buffer.byteLength(stdout, 'utf8') <= 2048);
  const recovered = JSON.parse(stdout);
  assert.equal(recovered.ok, true);
  assert.equal(recovered.replayed, true);
  assert.equal(f.record(recovered.messageId).value.text, 'durable before reply');
  assert.equal(fs.readdirSync(f.outbox).length, 1);
  assertNoTaskStorage(f.root);
});

test('an unavailable configured OUTBOX does not block an ordinary task read or create a substitute directory', async t => {
  const f = fixture(t);
  fs.rmdirSync(f.outbox);
  const before = tree(f.root);
  assertFailure(await f.call(['outbox', 'list']));
  assertFailure(await f.send('unavailable-channel'));
  assert.deepEqual(tree(f.root), before, 'failed OUTBOX commands must create no directory, database or details');
  const knownTask = { id: 'ordinary-task', revision: 1, state: 'open', title: 'Independent task', assignmentGeneration: 0, assignment: null, comments: [] };
  let opened = 0;
  let closed = 0;
  const result = await runCLI(f.argv(['task', 'show', knownTask.id]), {
    cwd: f.root, env: {}, openStore(options) {
      opened += 1;
      assert.equal(options.projectId, 'outbox-fixture');
      assert.equal(options.dbPath, path.join(fs.realpathSync.native(f.root), '.nomera-shift', 'coordination.sqlite'));
      return {
        readSnapshot(read) { return read(); },
        handoffs() { return []; },
        getTask(id) { assert.equal(id, knownTask.id); return knownTask; },
        close() { closed += 1; },
      };
    },
  });
  assert.equal(result.exitCode, 0, result.output);
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  const shown = JSON.parse(result.output);
  assert.equal(shown.ok, true);
  assert.equal(shown.task.id, knownTask.id);
  assert.equal(shown.task.state, 'open');
  assert.equal(opened, 1, 'ordinary task dispatch still reaches its configured task store');
  assert.equal(closed, 1);
  assert.equal(fs.existsSync(f.outbox), false, 'ordinary task reads must not repair or create the optional OUTBOX');
  // Ordinary task responses retain their normal detail records. The injected
  // store still creates no task database; OUTBOX calls above create neither.
  for (const name of ['beads', 'coordination.sqlite', 'coordination.sqlite-wal', 'coordination.sqlite-shm', 'coordination.sqlite-journal', 'state.sqlite', 'state.sqlite-wal', 'state.sqlite-shm', 'state.sqlite-journal']) {
    assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', name)), false, 'this isolated store injection creates no task database');
  }
});

test('a sync failure after writing the owned temporary record leaves no final or partial file', async t => {
  const f = fixture(t);
  const normalSync = fs.fsyncSync;
  let faultObserved = false;
  let temporaryAtFailure;
  let bytesBeforeFailure = 0;
  const fault = t.mock.method(fs, 'fsyncSync', function (descriptor) {
    const stat = fs.fstatSync(descriptor, { bigint: true });
    if (!faultObserved && stat.isFile()) {
      const entries = fs.readdirSync(f.outbox).filter(name => name.startsWith('.om-') && name.endsWith('.tmp'));
      if (entries.length > 0) {
        assert.equal(entries.length, 1, 'one actually created temporary record exists at the failure boundary');
        temporaryAtFailure = path.join(f.outbox, entries[0]);
        const named = fs.statSync(temporaryAtFailure, { bigint: true });
        assert.equal(named.dev, stat.dev);
        assert.equal(named.ino, stat.ino);
        assert.equal(JSON.parse(fs.readFileSync(temporaryAtFailure, 'utf8')).requestId, 'sync-fault-request');
        bytesBeforeFailure = Number(stat.size);
        faultObserved = true;
        throw Object.assign(new Error('injected sync failure'), { code: 'EIO' });
      }
    }
    return Reflect.apply(normalSync, fs, [descriptor]);
  });
  const failed = await f.send('sync-fault-request', 'Written before the sync failure 🌿');
  fault.mock.restore();
  assertFailure(failed);
  assert.equal(faultObserved, true);
  assert.ok(bytesBeforeFailure > 0, 'the fault occurred after real file bytes were written');
  assert.equal(fs.existsSync(temporaryAtFailure), false, 'the owned partial record must be removed');
  assert.deepEqual(fs.readdirSync(f.outbox), [], 'no final message was published');
  const recovered = await f.send('sync-fault-request', 'Written before the sync failure 🌿');
  assert.equal(recovered.ok, true);
  assert.equal(recovered.replayed, false);
  assert.equal(f.record(recovered.messageId).value.text, 'Written before the sync failure 🌿');
  assert.equal(fs.readdirSync(f.outbox).length, 1);
});

test('lost confirmation after actual atomic publication reports unknown and recovers the same request without a duplicate', async t => {
  const f = fixture(t);
  const normalRename = fs.renameSync;
  let publishedFile;
  let publishedBytes;
  const fault = t.mock.method(fs, 'renameSync', function (source, destination) {
    const ownPublication = path.dirname(destination) === f.outbox && publishedFile === undefined;
    const temporaryBytes = ownPublication ? fs.readFileSync(source) : null;
    const result = Reflect.apply(normalRename, fs, [source, destination]);
    if (ownPublication) {
      publishedFile = destination;
      publishedBytes = fs.readFileSync(destination);
      assert.deepEqual(publishedBytes, temporaryBytes, 'the actual atomic rename published the complete temporary bytes');
      throw Object.assign(new Error('injected lost publication confirmation'), { code: 'EIO' });
    }
    return result;
  });
  const requestId = 'post-publication-fault';
  const text = 'Complete immutable message before lost confirmation 🌿\n';
  const failed = await f.send(requestId, text, 'Lost publication confirmation');
  fault.mock.restore();
  assertFailure(failed);
  assert.equal(failed.error.code, 'OUTBOX_PUBLICATION_UNKNOWN');
  assert.equal(failed.error.details.requestId, requestId);
  assert.equal(failed.error.details.mayHavePublished, true);
  assert.notEqual(failed.committed, true, 'unknown publication must not be reported as a confirmed task commit');
  assert.equal(failed.raw.includes(text.trim()), false);
  assert.ok(publishedFile, 'the injected failure happened after the real rename effect');
  assert.deepEqual(fs.readFileSync(publishedFile), publishedBytes);
  const stored = JSON.parse(publishedBytes.toString('utf8'));
  assert.equal(stored.messageId, failed.error.details.messageId);
  assert.equal(stored.requestId, requestId);
  assert.equal(stored.text, text);
  assert.equal(stored.title, 'Lost publication confirmation');
  assert.equal(fs.readdirSync(f.outbox).length, 1, 'the owned temporary path is removed but the complete final message survives');
  const before = fs.statSync(publishedFile, { bigint: true });
  const recovered = await f.send(requestId, text, 'Lost publication confirmation');
  assert.equal(recovered.ok, true);
  assert.equal(recovered.replayed, true);
  assert.equal(recovered.messageId, stored.messageId);
  assert.deepEqual(fs.readFileSync(publishedFile), publishedBytes);
  assert.equal(fs.statSync(publishedFile, { bigint: true }).ino, before.ino);
  assert.equal(fs.readdirSync(f.outbox).length, 1);
});

test('file OUTBOX remains independent while SQLite task authority is uninitialized', async t => {
  for (const problem of ['missing executable', 'relative helper path']) {
    const f = fixture(t);
    const missingHelper = path.join(f.root, 'missing-helper', process.platform === 'win32' ? 'nomera-shift-beads.exe' : 'nomera-shift-beads');
    assert.equal(fs.existsSync(missingHelper), false);
    f.profile.storage = { adapter: 'sqlite', file: 'coordination.sqlite',
      helperPath: problem === 'missing executable' ? missingHelper : 'relative-beads-helper' };
    fs.writeFileSync(f.profileFile, JSON.stringify(f.profile, null, 2) + '\n');
    const configuredBytes = fs.readFileSync(f.profileFile);
    const before = tree(f.root);

    const text = 'File delivery stays independent of the task helper.\n';
    const sent = await f.send('helper-independent-request', text, 'Helper isolation');
    assert.equal(sent.ok, true, `${problem}: ${sent.raw}`);
    assert.equal(sent.replayed, false);
    const record = f.record(sent.messageId);
    assert.equal(record.value.text, text);

    const listed = await f.call(['outbox', 'list']);
    assert.equal(listed.ok, true, `${problem}: ${listed.raw}`);
    assert.deepEqual(listed.items.map(item => item.messageId), [sent.messageId]);
    const shown = await f.call(['outbox', 'show', sent.messageId]);
    assert.equal(shown.ok, true, `${problem}: ${shown.raw}`);
    assert.equal(shown.sha256, createHash('sha256').update(record.bytes).digest('hex'));
    assert.equal(shown.totalBytes, record.bytes.length);

    const replay = await f.send('helper-independent-request', text, 'Helper isolation');
    assert.equal(replay.ok, true, `${problem}: ${replay.raw}`);
    assert.equal(replay.replayed, true);
    assert.equal(replay.messageId, sent.messageId);
    assert.deepEqual(fs.readFileSync(record.file), record.bytes);
    assert.deepEqual(tree(f.root), [...before, path.relative(f.root, record.file)].sort(), 'OUTBOX creates only its message, not task storage or helper substitutes');
    assert.deepEqual(fs.readFileSync(f.profileFile), configuredBytes, 'OUTBOX must not repair or rewrite task-helper configuration');

    // Task storage remains uninitialized. File delivery neither creates it
    // nor resolves the retained, unused helper metadata.
    const taskRead = await runCLI(f.argv(['task', 'show', 'helper-check-task']), { cwd: f.root, env: {} });
    assert.ok(Buffer.byteLength(taskRead.output, 'utf8') <= 2048);
    const refused = { exitCode: taskRead.exitCode, ...JSON.parse(taskRead.output) };
    assertFailure(refused);
    assert.equal(refused.error.code, 'NOT_INITIALIZED');
    assert.deepEqual(fs.readFileSync(f.profileFile), configuredBytes);
    assert.deepEqual(fs.readFileSync(record.file), record.bytes);
    assert.equal(fs.readdirSync(f.outbox).length, 1);
    assert.equal(fs.existsSync(missingHelper), false);
  }
});

for (const collision of [false, true]) {
  test(`OUTBOX reports pending cleanup after ${collision ? 'collision replay' : 'fresh publication'}`, async t => {
    const f = fixture(t);
    const requestId = 'cleanup-fault-request';
    const text = 'Preserve the complete original message 🌿';
    const first = collision ? await f.send(requestId, text) : null;
    const stored = first ? f.record(first.messageId) : null;
    const before = stored ? fs.statSync(stored.file, { bigint: true }) : null;
    const normalExists = fs.existsSync;
    const normalUnlink = fs.unlinkSync;
    const normalStat = fs.lstatSync;
    let racedPrecheck = false;
    let collisionObserved = false;
    let pendingFile;
    const exists = t.mock.method(fs, 'existsSync', function (file) {
      // Model another publisher arriving after the ordinary absence check.
      if (stored && file === stored.file && !racedPrecheck) {
        racedPrecheck = true;
        return false;
      }
      return Reflect.apply(normalExists, fs, [file]);
    });
    const stat = t.mock.method(fs, 'lstatSync', function (file, ...args) {
      const result = Reflect.apply(normalStat, fs, [file, ...args]);
      if (stored && file === stored.file && pendingFile === undefined && normalExists(stored.file + '.lock')) {
        collisionObserved = true; // Observe the actual final while the operation owns its reservation.
      }
      return result;
    });
    const unlink = t.mock.method(fs, 'unlinkSync', function (file) {
      if (path.dirname(file) === f.outbox && path.basename(file).startsWith('om-') && file.endsWith('.json.lock')) {
        pendingFile = file;
        throw Object.assign(new Error('injected owned reservation cleanup failure'), { code: 'EACCES' });
      }
      return Reflect.apply(normalUnlink, fs, [file]);
    });
    let result;
    try { result = await f.send(requestId, text); }
    finally { unlink.mock.restore(); stat.mock.restore(); exists.mock.restore(); }

    assert.equal(result.ok, true, result.raw);
    assert.equal(result.replayed, collision);
    assert.equal(racedPrecheck, collision);
    assert.equal(collisionObserved, collision, 'the collision must observe the actual final under the owned reservation');
    assert.ok(pendingFile && fs.existsSync(pendingFile), 'the owned reservation actually remains');
    assert.equal(result.cleanupPending, true, 'successful replay must retain the failed-cleanup observation');
    const actual = f.record(result.messageId);
    assert.equal(actual.value.text, text);
    assert.equal(fs.readdirSync(f.outbox).length, 2, 'one final message and one owned reservation remain');
    if (stored) {
      assert.equal(result.messageId, first.messageId);
      assert.deepEqual(fs.readFileSync(stored.file), stored.bytes);
      const after = fs.statSync(stored.file, { bigint: true });
      assert.equal(after.ino, before.ino);
      assert.equal(after.mtimeNs, before.mtimeNs);
    }
    fs.unlinkSync(pendingFile);
    const replay = await f.send(requestId, text);
    assert.equal(replay.ok, true, replay.raw);
    assert.equal(replay.replayed, true);
    assert.equal(Object.hasOwn(replay, 'cleanupPending'), false, 'ordinary replay retains its existing response shape');
    assert.equal(fs.readdirSync(f.outbox).length, 1);
  });
}
