import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { isExecutionControlError } from '../src/execution-context.mjs';
import * as actualCheckpoint from '../src/game-test-checkpoint.mjs';
import * as actualProfile from '../src/profile-composition.mjs';
import {
  createGameTestCheckpoint, readGameTestCheckpoint, listGameTestCheckpoints,
} from '../src/game-test-checkpoint.mjs';

const WRITER = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'previous-test-reporter' };
const SUCCESSOR = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';
const checkpointId = n => 'a' + n.toString(16).padStart(7, '0') + '-1111-4111-8111-111111111111';
const sha256 = value => createHash('sha256').update(value).digest('hex');
const CONTEXT = {
  taskId: 'reception-test', sessionId: 'session-one',
  lastStep: 'Reached the reception desk.', nextAction: 'Inspect the existing cup-offer state.',
};
const providerSource = [
  "import fs from 'node:fs';",
  'export const gameProviderApiVersion=1;',
  "export function createGameProvider({configuration:c}){fs.appendFileSync(c.log,JSON.stringify({phase:'factory'})+'\\n');return {",
  "parse(){throw Object.assign(new Error('No direct CLI provider calls'),{code:'GAME_ARGUMENTS_INVALID'});},",
  "validate(operation,args){if(operation!=='status'||Object.keys(args).some(k=>!['view','offset','limit'].includes(k)))",
  "throw Object.assign(new Error('Unexpected game operation'),{code:'GAME_ARGUMENTS_INVALID'});return {...args};},",
  'describe(){return [];},',
  "async execute(operation,args){fs.appendFileSync(c.log,JSON.stringify({phase:'execute',operation,args})+'\\n');",
  "return {code:0,text:'status',structuredContent:{schema:'shift.game-status.v1',sessions:[",
  "{sessionId:'session-one',pid:4242,birth:'exact-birth-string',profileId:'build-one',recordedAgentId:'" + OWNER + "',",
  "targetId:'page-one',runtime:'cdp',recordedStatus:'ready',processIdentityVerified:true}]}};}",
  '};}',
].join('\n');

function fixture(t, projectId = 'checkpoint-inventory') {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-checkpoint-inventory-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const directory = path.join(root, '.nomera-shift', 'game-checkpoints');
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const providerFile = path.join(root, 'provider.mjs');
  const log = path.join(root, 'provider-calls.jsonl');
  const profile = {
    schemaVersion: 1, projectId,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: {},
    game: { adapter: 'module', module: 'provider.mjs', sha256: sha256(providerSource),
      operations: ['status'], configuration: { log } },
  };
  fs.writeFileSync(providerFile, providerSource);
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(profile));
  save();
  const calls = () => fs.existsSync(log)
    ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const file = n => path.join(directory, checkpointId(n) + '.json');
  const create = (n, { context = CONTEXT, writer = WRITER } = {}) =>
    createGameTestCheckpoint(root, context, { actor: writer, requestId: checkpointId(n) });
  let taskStoreOpens = 0;
  const run = async args => {
    const result = await runCLI([...args, '--project', root], {
      cwd: root, env: {},
      openStore() { taskStoreOpens += 1; throw new Error('Inventory must not open the task store.'); },
    });
    assert.ok(Buffer.byteLength(result.output) <= 2048, 'CLI output must retain its bounded contract');
    return { ...result, value: JSON.parse(result.output) };
  };
  const cli = args => run(['game', 'checkpoint', ...args]);
  const noTaskStore = () => {
    assert.equal(taskStoreOpens, 0);
    assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false);
    assert.equal(fs.existsSync(profile.storage.helperPath), false);
  };
  return { root, directory, profile, profileFile, providerFile, save, calls, file, create, run, cli, noTaskStore };
}

function historical(value) {
  assert.equal(value.ok, true);
  assert.equal(value.kind, 'game-test-checkpoint-list');
  assert.equal(value.source, 'historical-local-checkpoints');
  assert.equal(value.scan.reachedEnd, true);
  assert.equal(value.scan.atomic, false);
  assert.equal(value.nativeControlGranted, false);
  assert.equal(value.taskAssignmentVerified, false);
  assert.equal(value.completionInferred, false);
}

function trackedPage(f, options) {
  const original = fs.openSync, opened = [];
  fs.openSync = function (file, ...args) {
    if (typeof file === 'string' && path.dirname(path.resolve(file)) === f.directory) opened.push(path.basename(file));
    return original.call(fs, file, ...args);
  };
  try { return { value: listGameTestCheckpoints(f.root, options), opened }; }
  finally { fs.openSync = original; }
}

function expectCode(action, code) {
  assert.throws(action, error => { assert.equal(error.code, code); return true; });
}

test('a successor discovers and shows the previous report without its UUID, provider or task helper', async t => {
  const f = fixture(t), created = await f.create(1);
  const originalBytes = fs.readFileSync(f.file(1)), originalCalls = f.calls();
  assert.equal(originalCalls.filter(call => call.phase === 'execute').length, 1);
  assert.deepEqual(originalCalls.find(call => call.phase === 'execute'), {
    phase: 'execute', operation: 'status', args: { view: 'sessions', offset: 0, limit: 8 },
  });
  delete f.profile.game;
  f.save();
  fs.unlinkSync(f.providerFile);
  const listed = listGameTestCheckpoints(f.root);
  historical(listed);
  assert.equal(listed.directoryPresent, true);
  assert.deepEqual(listed.items, [{
    id: checkpointId(1), reference: created.reference, createdAt: created.checkpoint.createdAt,
    recordedBy: WRITER, reported: { taskId: CONTEXT.taskId, sessionId: CONTEXT.sessionId }, state: 'verified',
  }]);
  const recovered = readGameTestCheckpoint(f.root, listed.items[0].reference);
  assert.deepEqual(recovered.checkpoint, created.checkpoint);
  assert.equal(recovered.checkpoint.observation.identity.recordedAgentId, OWNER);
  assert.equal(recovered.checkpoint.nativeControlTransferred, false);
  const cli = await f.cli(['list', '--agent-id', SUCCESSOR, '--agent', 'successor-reporter']);
  assert.equal(cli.exitCode, 0, cli.output);
  assert.equal(cli.value.items[0].recordedBy.sessionUuid, WRITER.sessionUuid);
  assert.equal(cli.value.items[0].reference, created.reference);
  const shown = await f.cli(['show', cli.value.items[0].reference]);
  assert.equal(shown.exitCode, 0, shown.output);
  assert.equal(shown.value.reference, created.reference);
  assert.deepEqual(f.calls(), originalCalls);
  assert.deepEqual(fs.readFileSync(f.file(1)), originalBytes);
  f.noTaskStore();
});

test('inventory sorts canonical IDs, counts unsupported names and opens only the selected page', async t => {
  const f = fixture(t), references = new Map();
  for (const n of [5, 1, 3, 2, 4]) references.set(n, (await f.create(n)).reference);
  const unsupported = ['readme.txt', checkpointId(90).toUpperCase() + '.json',
    checkpointId(91) + '.JSON', 'pending.json.tmp', 'other-notes'];
  for (const name of unsupported.slice(0, -1)) fs.writeFileSync(path.join(f.directory, name), 'not a checkpoint');
  fs.mkdirSync(path.join(f.directory, unsupported.at(-1)));
  fs.writeFileSync(path.join(f.directory, unsupported.at(-1), checkpointId(99) + '.json'), 'not traversed');
  const before = f.calls();
  const first = trackedPage(f, { limit: 2 });
  historical(first.value);
  assert.deepEqual(first.value.items.map(item => item.reference), [references.get(1), references.get(2)]);
  assert.deepEqual(first.opened, [checkpointId(1) + '.json', checkpointId(2) + '.json']);
  assert.deepEqual(first.value.pagination, {
    order: 'checkpoint-id', after: null, limit: 2, nextAfter: checkpointId(2), hasMore: true,
  });
  assert.deepEqual(first.value.scan, { scannedNames: 10, unsupportedNames: 5, reachedEnd: true, atomic: false });
  const second = trackedPage(f, { after: checkpointId(2).toUpperCase(), limit: 2 });
  assert.deepEqual(second.value.items.map(item => item.id), [checkpointId(3), checkpointId(4)]);
  assert.deepEqual(second.opened, [checkpointId(3) + '.json', checkpointId(4) + '.json']);
  assert.equal(second.value.pagination.after, checkpointId(2));
  assert.equal(second.value.pagination.nextAfter, checkpointId(4));
  const last = trackedPage(f, { after: checkpointId(4), limit: 2 });
  assert.deepEqual(last.value.items.map(item => item.id), [checkpointId(5)]);
  assert.equal(last.value.pagination.hasMore, false);
  assert.equal(last.value.pagination.nextAfter, null);
  const beyond = trackedPage(f, { after: checkpointId(100), limit: 2 });
  assert.deepEqual(beyond.value.items, []);
  assert.deepEqual(beyond.opened, []);
  assert.equal(beyond.value.pagination.nextAfter, null);
  assert.deepEqual(f.calls(), before);
  f.noTaskStore();
});

test('missing history stays absent while invalid options and redirected or invalid roots refuse', t => {
  const f = fixture(t);
  const absent = listGameTestCheckpoints(f.root);
  historical(absent);
  assert.equal(absent.directoryPresent, false);
  assert.deepEqual(absent.items, []);
  assert.deepEqual(absent.pagination, { order: 'checkpoint-id', after: null, limit: 4, nextAfter: null, hasMore: false });
  assert.deepEqual(absent.scan, { scannedNames: 0, unsupportedNames: 0, reachedEnd: true, atomic: false });
  assert.equal(fs.existsSync(f.directory), false, 'a read must not create checkpoint storage');
  const hidden = Object.defineProperty({}, 'toJSON', { value: () => ({}) });
  for (const options of [null, [], { limit: 0 }, { limit: 9 }, { limit: 1.5 }, { limit: '1' },
    { after: null }, { after: 'last' }, { actor: WRITER }, { sort: 'newest' }, { filter: 'mine' }, hidden]) {
    expectCode(() => listGameTestCheckpoints(f.root, options), 'GAME_CHECKPOINT_ARGUMENTS_INVALID');
  }
  assert.throws(() => listGameTestCheckpoints(path.join(f.root, 'missing-project')));
  fs.mkdirSync(f.directory);
  const empty = listGameTestCheckpoints(f.root);
  assert.equal(empty.directoryPresent, true);
  assert.deepEqual(empty.items, []);
  fs.rmdirSync(f.directory);
  fs.writeFileSync(f.directory, 'not a directory');
  expectCode(() => listGameTestCheckpoints(f.root), 'GAME_CHECKPOINT_DIRECTORY_INVALID');
  fs.unlinkSync(f.directory);
  const outside = path.join(f.root, 'own-redirect-target');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, checkpointId(1) + '.json'), 'must not be read');
  fs.symlinkSync(outside, f.directory, process.platform === 'win32' ? 'junction' : 'dir');
  expectCode(() => listGameTestCheckpoints(f.root), 'SYMLINK_PATH_REFUSED');
  assert.deepEqual(f.calls(), []);
  assert.deepEqual(fs.readdirSync(outside), [checkpointId(1) + '.json']);
  f.noTaskStore();
});

test('unavailable page entries retain their IDs and advance the cursor without fabricated references', async t => {
  const f = fixture(t), foreign = fixture(t, 'different-checkpoint-project');
  for (let n = 1; n <= 9; n += 1) await f.create(n);
  await foreign.create(3);
  fs.writeFileSync(f.file(2), '{"schemaVersion":1');
  fs.copyFileSync(foreign.file(3), f.file(3));
  const altered = JSON.parse(fs.readFileSync(f.file(4), 'utf8'));
  altered.reported.nextAction = 'Changed without its immutable digest.';
  fs.writeFileSync(f.file(4), JSON.stringify(altered));
  fs.writeFileSync(f.file(5), Buffer.alloc(65537, 0x20));
  fs.unlinkSync(f.file(6)); fs.mkdirSync(f.file(6));
  fs.unlinkSync(f.file(7));
  const outside = path.join(f.root, 'own-symlink-record-target');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, f.file(7), process.platform === 'win32' ? 'junction' : 'dir');
  const unchanged = new Map([1, 2, 3, 4, 5, 9].map(n => [n, fs.readFileSync(f.file(n))]));
  const before = f.calls(), originalOpen = fs.openSync, opened = [];
  let removed = false, page;
  fs.openSync = function (file, ...args) {
    if (typeof file === 'string' && path.dirname(path.resolve(file)) === f.directory) {
      opened.push(path.basename(file));
      if (file === f.file(8) && !removed) { removed = true; fs.unlinkSync(file); }
    }
    return originalOpen.call(fs, file, ...args);
  };
  try { page = listGameTestCheckpoints(f.root, { limit: 8 }); }
  finally { fs.openSync = originalOpen; }
  historical(page);
  assert.equal(removed, true);
  assert.equal(page.items[0].state, 'verified');
  const expectedCodes = [
    'GAME_CHECKPOINT_RECORD_INVALID', 'GAME_CHECKPOINT_RECORD_INVALID', 'GAME_CHECKPOINT_CHANGED',
    'GAME_CHECKPOINT_RECORD_INVALID', 'GAME_CHECKPOINT_RECORD_INVALID', 'SYMLINK_PATH_REFUSED',
    'GAME_CHECKPOINT_NOT_FOUND',
  ];
  assert.deepEqual(page.items.slice(1), expectedCodes.map((code, index) => ({
    id: checkpointId(index + 2), state: 'unavailable', error: { code },
  })));
  for (const n of [5, 6, 7]) assert.equal(opened.includes(checkpointId(n) + '.json'), false);
  assert.equal(page.pagination.nextAfter, checkpointId(8), 'an unavailable record still advances pagination');
  assert.equal(page.pagination.hasMore, true);
  const tail = listGameTestCheckpoints(f.root, { after: page.pagination.nextAfter, limit: 8 });
  assert.deepEqual(tail.items.map(item => item.id), [checkpointId(9)]);
  assert.equal(tail.pagination.hasMore, false);
  assert.equal(tail.pagination.nextAfter, null);
  for (const [n, bytes] of unchanged) assert.deepEqual(fs.readFileSync(f.file(n)), bytes);
  assert.deepEqual(f.calls(), before);
  f.noTaskStore(); foreign.noTaskStore();
});

test('profile and directory replacement abort the whole observation, including absent-to-present races', async t => {
  const profileCase = fixture(t), directoryCase = fixture(t), appearanceCase = fixture(t);
  await profileCase.create(1);
  await directoryCase.create(1);
  for (const [f, code, mutateOnClose] of [
    [profileCase, 'GAME_PROFILE_CHANGED', false],
    [directoryCase, 'PATH_CHANGED_DURING_READ', true],
  ]) {
    const original = fs.opendirSync, before = f.calls();
    let changed = false, closed = 0;
    fs.opendirSync = function (directory, ...args) {
      const handle = original.call(fs, directory, ...args);
      if (directory !== f.directory) return handle;
      return {
        readSync() {
          const entry = handle.readSync();
          if (!mutateOnClose && !changed) {
            changed = true; f.profile.policy.allowWaitRelease = true; f.save();
          }
          return entry;
        },
        closeSync() {
          handle.closeSync(); closed += 1;
          if (mutateOnClose) {
            changed = true;
            fs.renameSync(f.directory, f.directory + '-retired');
            fs.mkdirSync(f.directory);
          }
        },
      };
    };
    try { expectCode(() => listGameTestCheckpoints(f.root), code); }
    finally { fs.opendirSync = original; }
    assert.equal(changed, true);
    assert.equal(closed, 1);
    assert.deepEqual(f.calls(), before);
    f.noTaskStore();
  }
  const originalStat = fs.lstatSync;
  let appeared = false;
  fs.lstatSync = function (file, ...args) {
    try { return originalStat.call(fs, file, ...args); }
    catch (error) {
      if (file === appearanceCase.directory && error.code === 'ENOENT' && !appeared) {
        appeared = true; fs.mkdirSync(file);
      }
      throw error;
    }
  };
  try { expectCode(() => listGameTestCheckpoints(appearanceCase.root), 'GAME_CHECKPOINT_DIRECTORY_CHANGED'); }
  finally { fs.lstatSync = originalStat; }
  assert.equal(appeared, true);
  assert.deepEqual(appearanceCase.calls(), []);
  appearanceCase.noTaskStore();
});

test('replacement during a selected record FD read is unavailable even with identical bytes and timestamps', async t => {
  const f = fixture(t);
  await f.create(1);
  const target = f.file(1), bytes = fs.readFileSync(target);
  const replacement = path.join(f.root, 'record-replacement.json');
  const retired = path.join(f.root, 'record-retired.json');
  fs.writeFileSync(replacement, bytes, { flag: 'wx', mode: 0o600 });
  const timestamp = new Date('2026-01-01T00:00:00.000Z');
  fs.utimesSync(target, timestamp, timestamp);
  fs.utimesSync(replacement, timestamp, timestamp);
  const originalStat = fs.statSync(target, { bigint: true });
  const replacementStat = fs.statSync(replacement, { bigint: true });
  assert.equal(originalStat.size, replacementStat.size);
  assert.equal(originalStat.mtimeNs, replacementStat.mtimeNs);
  assert.notEqual(originalStat.ino, replacementStat.ino);
  const originalOpen = fs.openSync, originalRead = fs.readSync, before = f.calls();
  let selectedFd, opened = 0, replaced = false, publicationMode = 'atomic-replace', page;
  fs.openSync = function (file, ...args) {
    const fd = originalOpen.call(fs, file, ...args);
    if (file === target) { selectedFd = fd; opened += 1; }
    return fd;
  };
  fs.readSync = function (fd, ...args) {
    const count = originalRead.call(fs, fd, ...args);
    if (fd === selectedFd && count > 0 && !replaced) {
      replaced = true;
      try { fs.renameSync(replacement, target); }
      catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EEXIST'].includes(error.code)) throw error;
        publicationMode = 'rename-aside-then-publish';
        fs.renameSync(target, retired);
        fs.renameSync(replacement, target);
      }
    }
    return count;
  };
  try { page = listGameTestCheckpoints(f.root); }
  finally { fs.openSync = originalOpen; fs.readSync = originalRead; }
  assert.equal(opened, 1);
  assert.equal(replaced, true);
  historical(page);
  assert.deepEqual(page.items, [{
    id: checkpointId(1), state: 'unavailable', error: { code: 'GAME_CHECKPOINT_CHANGED' },
  }]);
  assert.equal(fs.statSync(target, { bigint: true }).ino, replacementStat.ino);
  assert.deepEqual(fs.readFileSync(target), bytes);
  assert.deepEqual(f.calls(), before);
  t.diagnostic('Own record replacement publication: ' + publicationMode);
  f.noTaskStore();
});

test('bounded enumeration counts unsupported names and refuses overflow without a partial page', t => {
  const f = fixture(t);
  fs.mkdirSync(f.directory);
  function scan(total) {
    const original = fs.opendirSync;
    let reads = 0, closes = 0, value, error;
    fs.opendirSync = function (directory, ...args) {
      const handle = original.call(fs, directory, ...args);
      if (directory !== f.directory) return handle;
      return {
        readSync() { reads += 1; return reads <= total ? { name: 'unsupported-' + reads + '.txt' } : null; },
        closeSync() { closes += 1; handle.closeSync(); },
      };
    };
    try { value = listGameTestCheckpoints(f.root); }
    catch (caught) { error = caught; }
    finally { fs.opendirSync = original; }
    return { reads, closes, value, error };
  }
  const bounded = scan(8192);
  assert.equal(bounded.error, undefined);
  historical(bounded.value);
  assert.deepEqual(bounded.value.items, []);
  assert.deepEqual(bounded.value.scan, { scannedNames: 8192, unsupportedNames: 8192, reachedEnd: true, atomic: false });
  assert.equal(bounded.reads, 8193);
  assert.equal(bounded.closes, 1);
  const overflow = scan(8193);
  assert.equal(overflow.value, undefined, 'overflow must not return a cursor or false complete page');
  assert.equal(overflow.error.code, 'GAME_CHECKPOINT_SCAN_LIMIT');
  assert.equal(overflow.reads, 8193);
  assert.equal(overflow.closes, 1);
  assert.deepEqual(fs.readdirSync(f.directory), []);
  assert.deepEqual(f.calls(), []);
  f.noTaskStore();
});

test('CLI exposes bounded list and help with an optional successor while refusing overrides and ambiguous flags', async t => {
  const f = fixture(t), records = [];
  for (let n = 1; n <= 3; n += 1) records.push(await f.create(n));
  const before = f.calls();
  const listed = await f.cli(['list', '--after', checkpointId(1).toUpperCase(), '--limit', '1',
    '--agent-id', SUCCESSOR]);
  assert.equal(listed.exitCode, 0, listed.output);
  historical(listed.value);
  assert.equal(listed.value.items[0].reference, records[1].reference);
  assert.equal(listed.value.items[0].recordedBy.sessionUuid, WRITER.sessionUuid);
  assert.deepEqual(listed.value.pagination, {
    order: 'checkpoint-id', after: checkpointId(1), limit: 1, nextAfter: checkpointId(2), hasMore: true,
  });
  const help = await runCLI(['game', 'checkpoint', 'help'], { cwd: f.root, env: {} });
  assert.equal(help.exitCode, 0, help.output);
  assert.ok(Buffer.byteLength(help.output) <= 2048);
  assert.match(help.output, /checkpoint list/);
  const invalid = [
    ['--limit', '0'], ['--limit', '9'], ['--limit', '01'], ['--after', 'last'],
    ['--after', records[0].reference], ['--owner', OWNER], ['--sort', 'newest'],
    ['--context-file', 'context.json'], ['--request-id', checkpointId(5)], ['--module', 'provider.mjs'],
    ['--limit', '1', '--limit', '2'], ['unexpected-positional'],
  ];
  for (const args of invalid) {
    const refused = await f.cli(['list', ...args]);
    assert.equal(refused.exitCode, 1, refused.output);
    assert.equal(refused.value.ok, false);
    assert.equal(refused.value.items, undefined);
    assert.equal(refused.value.pagination, undefined);
  }
  assert.deepEqual(f.calls(), before);
  f.noTaskStore();
});

test('eight long records keep complete references and cursors in bounded CLI output and immutable details', async t => {
  const f = fixture(t), records = [];
  const writer = { ...WRITER, name: 'Ø'.repeat(200) };
  const context = { ...CONTEXT, taskId: 't'.repeat(128), sessionId: 's'.repeat(128) };
  for (let n = 1; n <= 10; n += 1) records.push(await f.create(n, { writer, context }));
  const before = f.calls();
  const recordDigests = new Map(records.map(record =>
    [record.checkpoint.id, sha256(fs.readFileSync(path.join(f.directory, record.checkpoint.id + '.json')))]));
  const listed = await f.cli(['list', '--after', checkpointId(1), '--limit', '8']);
  assert.equal(listed.exitCode, 0, listed.output);
  historical(listed.value);
  assert.equal(listed.value.shortened, true);
  assert.equal(listed.value.directoryPresent, true);
  assert.match(listed.value.detail, /^details:[a-f0-9-]{36}$/);
  assert.deepEqual(listed.value.pagination, {
    order: 'checkpoint-id', after: checkpointId(1), limit: 8, nextAfter: checkpointId(9), hasMore: true,
  });
  assert.deepEqual(listed.value.scan, { scannedNames: 10, unsupportedNames: 0, reachedEnd: true, atomic: false });
  assert.deepEqual(listed.value.items, records.slice(1, 9).map(record => ({
    state: 'verified', reference: record.reference,
  })));
  const detailsDirectory = path.join(f.root, '.nomera-shift', 'details');
  const detailFile = path.join(detailsDirectory, listed.value.detail.slice('details:'.length) + '.json');
  assert.deepEqual(fs.readdirSync(detailsDirectory), [path.basename(detailFile)], 'one complete detail, not one per item');
  const detailBytes = fs.readFileSync(detailFile), detail = JSON.parse(detailBytes.toString('utf8'));
  historical(detail);
  assert.deepEqual(detail.pagination, listed.value.pagination);
  assert.deepEqual(detail.scan, listed.value.scan);
  assert.deepEqual(detail.items, records.slice(1, 9).map(record => ({
    id: record.checkpoint.id, reference: record.reference, createdAt: record.checkpoint.createdAt,
    recordedBy: writer, reported: { taskId: context.taskId, sessionId: context.sessionId }, state: 'verified',
  })));
  const detailPage = await f.run(['game', 'details', listed.value.detail]);
  assert.equal(detailPage.exitCode, 0, detailPage.output);
  assert.equal(detailPage.value.detail, listed.value.detail);
  assert.equal(detailPage.value.totalBytes, detailBytes.length);
  assert.deepEqual(fs.readFileSync(detailFile), detailBytes);
  for (const [id, digest] of recordDigests) {
    assert.equal(sha256(fs.readFileSync(path.join(f.directory, id + '.json'))), digest);
  }
  assert.deepEqual(f.calls(), before);
  f.noTaskStore();
});


function checkpointReadBudget(initial = 1000) {
  let remaining = initial, checks = 0;
  const context = Object.freeze({
    remainingMs() {
      assert.equal(this, context, 'The same original context must remain the clock receiver.');
      checks += 1;
      return remaining;
    },
  });
  return { context, expire() { remaining = 0; },
    get expired() { return remaining === 0; }, get checks() { return checks; } };
}

// Every intercepted read delegates to the real owned fixture operation. The
// selected completed I/O exhausts the clock; required close remains permitted.
function traceCheckpointReads(t, f, budget, { after = () => {}, failClose } = {}) {
  const spies = [], descriptors = new Map(), directories = new Set();
  const io = [], late = [], cleanup = [];
  let closeFailures = 0;
  const fileFor = value => {
    if (typeof value === 'number') return descriptors.get(value);
    if (Buffer.isBuffer(value)) value = value.toString();
    return typeof value === 'string' ? path.resolve(value) : undefined;
  };
  const owned = file => file === f.root || file?.startsWith(f.root + path.sep);
  const note = (kind, file, closing = false) => {
    if (!owned(file)) return;
    const event = { kind, file };
    io.push(event);
    if (budget.expired) (closing ? cleanup : late).push(event);
  };
  const patch = (object, name, implementation) => {
    const original = object[name];
    spies.push(t.mock.method(object, name, implementation(original)));
  };
  const ordinary = (object, name, kind) => patch(object, name, original => function (...args) {
    const file = fileFor(args[0]);
    note(kind, file);
    const value = original.apply(this, args);
    if (owned(file)) after(kind, file, value);
    return value;
  });
  ordinary(fs.realpathSync, 'native', 'realpath');
  for (const [name, kind] of [['lstatSync', 'lstat'], ['fstatSync', 'fstat'],
    ['readFileSync', 'read-file'], ['readSync', 'read']]) ordinary(fs, name, kind);
  patch(fs, 'openSync', original => function (file, ...args) {
    const resolved = fileFor(file);
    note('open', resolved);
    const descriptor = original.call(this, file, ...args);
    if (owned(resolved)) descriptors.set(descriptor, resolved);
    if (owned(resolved)) after('open', resolved, descriptor);
    return descriptor;
  });
  patch(fs, 'closeSync', original => function (descriptor, ...args) {
    const file = descriptors.get(descriptor);
    note('close', file, true);
    let value;
    try { value = original.call(this, descriptor, ...args); }
    finally { descriptors.delete(descriptor); }
    if (budget.expired && failClose === 'file' && file === f.file(1)) {
      closeFailures += 1;
      throw Object.assign(new Error('Injected failure after the real file close.'), { code: 'EIO' });
    }
    return value;
  });
  patch(fs, 'opendirSync', original => function (directory, ...args) {
    const file = fileFor(directory);
    note('opendir', file);
    const handle = original.call(this, directory, ...args);
    if (!owned(file)) return handle;
    directories.add(handle);
    after('opendir', file, handle);
    return {
      readSync() {
        note('directory-read', file);
        const value = handle.readSync();
        after('directory-read', file, value);
        return value;
      },
      closeSync() {
        note('directory-close', file, true);
        let value;
        try { value = handle.closeSync(); }
        finally { directories.delete(handle); }
        if (budget.expired && failClose === 'directory') {
          closeFailures += 1;
          throw Object.assign(new Error('Injected failure after the real directory close.'), { code: 'EIO' });
        }
        return value;
      },
    };
  });
  return { io, late, cleanup, descriptors, directories,
    get closeFailures() { return closeFailures; },
    restore() { for (const spy of spies.reverse()) spy.mock.restore(); } };
}

function nativeCheckpointRead(f, action, reference, operationContext) {
  return action === 'list'
    ? listGameTestCheckpoints(f.root, { limit: 2 }, { operationContext })
    : readGameTestCheckpoint(f.root, reference, { operationContext });
}

for (const action of ['list', 'show']) {
  test('checkpoint read context: native preexpired ' + action + ' starts no filesystem read', async t => {
    const f = fixture(t), created = await f.create(1), before = f.calls();
    const budget = checkpointReadBudget(0), trace = traceCheckpointReads(t, f, budget);
    let value, error;
    try { value = nativeCheckpointRead(f, action, created.reference, budget.context); }
    catch (caught) { error = caught; }
    finally { trace.restore(); }
    assert.equal(value, undefined);
    assert.equal(error?.code, 'RUN_DEADLINE_EXCEEDED');
    assert.ok(isExecutionControlError(error));
    assert.ok(budget.checks > 0);
    assert.deepEqual(trace.io, []);
    assert.equal(trace.descriptors.size, 0);
    assert.equal(trace.directories.size, 0);
    assert.deepEqual(f.calls(), before);
    f.noTaskStore();
  });
}

const checkpointExpiryCases = [
  { label: 'native list directory open', action: 'list', boundary: 'opendir' },
  { label: 'CLI list directory read', action: 'list', boundary: 'directory-read', cli: true },
  { label: 'native list selected file open', action: 'list', boundary: 'open' },
  { label: 'CLI list selected file read', action: 'list', boundary: 'read', cli: true },
  { label: 'native show selected file open', action: 'show', boundary: 'open' },
  { label: 'CLI show selected file read', action: 'show', boundary: 'read', cli: true },
  { label: 'list read plus file close failure', action: 'list', boundary: 'read', failClose: 'file' },
  { label: 'list read plus directory close failure', action: 'list', boundary: 'directory-read', failClose: 'directory' },
];
for (const scenario of checkpointExpiryCases) {
  test('checkpoint read context: ' + scenario.label + ' stops new I/O and closes owned handles', async t => {
    const f = fixture(t), created = await f.create(1);
    await f.create(2);
    const before = f.calls(), budget = checkpointReadBudget();
    const directoryBoundary = ['opendir', 'directory-read'].includes(scenario.boundary);
    const selectedFile = directoryBoundary ? f.directory : f.file(1);
    let triggers = 0, storeOpens = 0, value, error, cliResult;
    const trace = traceCheckpointReads(t, f, budget, {
      failClose: scenario.failClose,
      after(kind, file, result) {
        if (kind === scenario.boundary && file === selectedFile && triggers === 0) {
          if (kind === 'read') assert.ok(result > 0, 'Expiry follows a real nonempty record read.');
          if (kind === 'directory-read') assert.ok(result, 'Expiry follows a real directory entry.');
          triggers += 1;
          budget.expire();
        }
      },
    });
    try {
      if (scenario.cli) {
        cliResult = await runCLI(['game', 'checkpoint', scenario.action,
          ...(scenario.action === 'show' ? [created.reference] : []), '--project', f.root], {
          cwd: f.root, env: {}, operationContext: budget.context,
          openStore() { storeOpens += 1; throw new Error('Historical reads must not open task storage.'); },
        });
        value = JSON.parse(cliResult.output);
      } else {
        try { value = nativeCheckpointRead(f, scenario.action, created.reference, budget.context); }
        catch (caught) { error = caught; }
      }
    } finally { trace.restore(); }
    t.diagnostic(JSON.stringify({ scenario: scenario.label, triggers, late: trace.late,
      cleanup: trace.cleanup.map(event => event.kind), closeFailures: trace.closeFailures,
      code: scenario.cli ? value.error?.code : error?.code }));
    assert.equal(triggers, 1);
    assert.ok(budget.checks > 0);
    if (scenario.cli) {
      assert.equal(cliResult.exitCode, 1, cliResult.output);
      assert.equal(value.error?.code, 'RUN_DEADLINE_EXCEEDED');
      assert.equal(value.retryOperation, false);
      assert.equal(value.items, undefined, 'Expiry cannot return a successful partial inventory.');
      assert.equal(value.pagination, undefined);
      assert.ok(Buffer.byteLength(cliResult.output) <= 2048);
    } else {
      assert.equal(value, undefined);
      assert.equal(error?.code, 'RUN_DEADLINE_EXCEEDED');
      assert.ok(isExecutionControlError(error), 'The nominal execution refusal cannot become a skipped item or scan error.');
    }
    assert.deepEqual(trace.late, [], 'Only already-owned handle cleanup may run after expiry.');
    assert.equal(trace.descriptors.size, 0);
    assert.equal(trace.directories.size, 0);
    assert.equal(trace.closeFailures, scenario.failClose ? 1 : 0);
    assert.ok(trace.cleanup.some(event => event.kind === (directoryBoundary ? 'directory-close' : 'close')));
    assert.equal(trace.io.filter(event => event.kind === 'open' && event.file === f.file(2)).length, 0);
    assert.equal(storeOpens, 0);
    assert.deepEqual(f.calls(), before);
    f.noTaskStore();
  });
}


async function observedCheckpointFacade(t, f, action, reference, { budget, expireAfterReturn = false } = {}) {
  let discoveredContext, nativeContext, nativeCalls = 0, completed;
  const discoveryMock = t.mock.module('../src/profile-composition.mjs', {
    namedExports: {
      ...actualProfile,
      discoverProject(cwd, project, options, runtime) {
        discoveredContext = runtime?.operationContext;
        return actualProfile.discoverProject(cwd, project, options, runtime);
      },
    },
  });
  const method = action === 'list' ? 'listGameTestCheckpoints' : 'readGameTestCheckpoint';
  const nativeMock = t.mock.module('../src/game-test-checkpoint.mjs', {
    namedExports: {
      ...actualCheckpoint,
      [method](project, selection, runtime) {
        nativeCalls += 1;
        nativeContext = runtime?.operationContext;
        completed = actualCheckpoint[method](project, selection, runtime);
        if (expireAfterReturn) budget.expire();
        return completed;
      },
    },
  });
  let result;
  try {
    const facade = new URL('../src/game-checkpoint-cli.mjs', import.meta.url);
    facade.searchParams.set('checkpoint-read-context', randomUUID());
    const { runGameCheckpointCLI } = await import(facade.href);
    result = await runGameCheckpointCLI({
      positional: ['game', 'checkpoint', action, ...(action === 'show' ? [reference] : [])],
      flags: { project: f.root },
    }, { cwd: f.root, env: {}, ...(budget ? { operationContext: budget.context } : {}) });
  } finally { nativeMock.restore(); discoveryMock.restore(); }
  return { result, discoveredContext, nativeContext, nativeCalls, completed };
}

for (const action of ['list', 'show']) {
  for (const supplied of [true, false]) {
    test('checkpoint read context: CLI ' + action + ' forwards its exact ' +
      (supplied ? 'supplied' : 'default') + ' context to the real native service', async t => {
      const f = fixture(t), created = await f.create(1), before = f.calls();
      const budget = supplied ? checkpointReadBudget() : undefined;
      const observed = await observedCheckpointFacade(t, f, action, created.reference, { budget });
      assert.equal(observed.nativeCalls, 1);
      assert.equal(typeof observed.discoveredContext?.remainingMs, 'function');
      if (supplied) assert.strictEqual(observed.discoveredContext, budget.context);
      assert.strictEqual(observed.nativeContext, observed.discoveredContext);
      assert.equal(observed.completed?.ok, true);
      assert.equal(observed.result.exitCode, 0, observed.result.output);
      assert.deepEqual(f.calls(), before);
      f.noTaskStore();
    });
  }

  test('checkpoint read context: CLI ' + action + ' preserves a completed short result at expiry', async t => {
    const f = fixture(t), created = await f.create(1, {
      context: { taskId: 't', sessionId: 's', lastStep: 'l', nextAction: 'n' },
      writer: { ...WRITER, name: 'r' },
    });
    const before = f.calls(), recordBytes = fs.readFileSync(f.file(1)), budget = checkpointReadBudget();
    const observed = await observedCheckpointFacade(t, f, action, created.reference, {
      budget, expireAfterReturn: true,
    });
    assert.equal(observed.nativeCalls, 1);
    assert.equal(observed.completed?.ok, true, 'The actual service returned its complete historical observation.');
    assert.ok(Buffer.byteLength(JSON.stringify(observed.completed) + '\n') <= 2048,
      'This case deliberately exercises an already complete short result, without detail publication.');
    assert.equal(budget.expired, true);
    assert.equal(observed.result.exitCode, 0, observed.result.output);
    assert.deepEqual(JSON.parse(observed.result.output), observed.completed);
    assert.deepEqual(fs.readFileSync(f.file(1)), recordBytes);
    assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'details')), false);
    assert.deepEqual(f.calls(), before);
    f.noTaskStore();
  });
}
