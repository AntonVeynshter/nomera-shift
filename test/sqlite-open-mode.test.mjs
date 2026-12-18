import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { openStore, StoreError } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { runCLI } from '../src/cli.mjs';
import { VERSION } from '../src/version.mjs';

const PROJECT = 'sqlite-open-mode-fixture';
const ACTOR = { sessionUuid: '04c861f7-ad77-4dab-9c7b-888a496744da', name: 'Open mode fixture' };

function temporary(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(
    path.join(fs.realpathSync.native(os.tmpdir()), 'shift-sqlite-open-mode-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function authority(dbPath) {
  const client = createSqliteClient({ dbPath, projectId: PROJECT, readOnly: true });
  try { return client.call('export'); }
  finally { client.close(); }
}

function assertEmptyAuthority(dbPath) {
  assert.equal(fs.readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const data = authority(dbPath);
  assert.equal(data.projectId, PROJECT);
  assert.equal(data.ledger.seq, 0);
  assert.deepEqual(data.tasks, []);
  assert.deepEqual(data.resources, []);
  assert.deepEqual(data.events, []);
  assert.deepEqual(data.receipts, []);
}

async function cli(root, args, adapters = {}) {
  const result = await runCLI([...args, '--project', root], { cwd: root, env: {}, ...adapters });
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  return { exitCode: result.exitCode, value: JSON.parse(result.output) };
}

test('default Store opening never creates a missing authority or parent and explicit initialization does', t => {
  const root = temporary(t), present = path.join(root, 'present');
  fs.mkdirSync(present);
  const files = [path.join(present, 'coordination.sqlite'),
    path.join(root, 'absent', 'nested', 'coordination.sqlite')];
  for (const dbPath of files) {
    let unexpected;
    try {
      assert.throws(() => { unexpected = openStore({ dbPath, projectId: PROJECT }); },
        { code: 'NOT_INITIALIZED' }, 'Existing mode refuses during construction.');
    } finally { unexpected?.close(); }
    assert.equal(fs.existsSync(dbPath), false);
    assert.equal(fs.existsSync(dbPath + '-wal'), false);
    assert.equal(fs.existsSync(dbPath + '-shm'), false);
    assert.deepEqual(fs.readdirSync(root), ['present']);
    assert.deepEqual(fs.readdirSync(present), []);
  }

  const dbPath = files[1];
  const initialized = openStore({ dbPath, projectId: PROJECT, initialize: true });
  initialized.close();
  assertEmptyAuthority(dbPath);
  const existing = openStore({ dbPath, projectId: PROJECT });
  try { assert.equal(existing.getRequest('absent-request'), null); }
  finally { existing.close(); }
});

test('CLI init creates the authority and later task creation cannot replace a removed database', async t => {
  const root = temporary(t);
  const result = await cli(root, ['init', '--id', PROJECT]);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.value, {
    ok: true, projectId: PROJECT, profile: '.nomera-shift/profile.json',
    storage: '.nomera-shift/coordination.sqlite', version: VERSION,
  }, 'The established successful init output remains unchanged.');
  const privateRoot = path.join(root, '.nomera-shift');
  const dbPath = path.join(privateRoot, 'coordination.sqlite');
  const profileFile = path.join(privateRoot, 'profile.json');
  const profileBytes = fs.readFileSync(profileFile);
  assertEmptyAuthority(dbPath);

  // Every fixture connection has closed. Remove only this owned authority and
  // its SQLite caches; the already-published profile remains byte-identical.
  for (const file of [dbPath, dbPath + '-wal', dbPath + '-shm']) fs.rmSync(file, { force: true });
  assert.deepEqual(fs.readdirSync(privateRoot), ['profile.json']);
  const refused = await cli(root, ['task', 'create', '--id', 'must-not-replace',
    '--title', 'Do not recreate the missing authority', '--acceptance', 'Refuse with no new file.',
    '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name, '--request-id', 'missing-authority-create']);
  assert.equal(refused.exitCode, 1);
  assert.equal(refused.value.ok, false);
  assert.equal(refused.value.error.code, 'NOT_INITIALIZED');
  assert.deepEqual(fs.readFileSync(profileFile), profileBytes);
  assert.deepEqual(fs.readdirSync(privateRoot), ['profile.json']);
  assert.equal(fs.existsSync(dbPath), false);
});

test('CLI init preserves published profile and known storage facts across late failures without retry', async t => {
  for (const failure of ['initialization-acknowledgement', 'close',
    'profile-post-publication', 'initialization-large-details']) {
    const root = temporary(t), privateRoot = path.join(root, '.nomera-shift');
    const dbPath = path.join(privateRoot, 'coordination.sqlite');
    const profileFile = path.join(privateRoot, 'profile.json');
    let elapsed = 1000, publications = 0, opens = 0, actualCloses = 0, handleCloseCalls = 0;
    let publishedBytes, actual, operationContext;
    const originalRename = fs.renameSync;
    const clock = t.mock.method(performance, 'now', () => elapsed);
    const rename = t.mock.method(fs, 'renameSync', function (from, to) {
      const result = originalRename.call(this, from, to);
      if (path.resolve(to) === profileFile) {
        publications++;
        publishedBytes = fs.readFileSync(profileFile);
        elapsed += failure === 'profile-post-publication' ? 30000 : 1250;
      }
      return result;
    });
    const closeActual = () => {
      assert.equal(actualCloses, 0, 'The original real SQLite handle closes once.');
      actualCloses++;
      actual.close();
    };
    let result;
    try {
      result = await cli(root, ['init', '--id', PROJECT], {
        openStore(options) {
          opens++;
          assert.equal(options.initialize, true);
          assert.equal(options.dbPath, dbPath);
          assert.equal(options.projectId, PROJECT);
          operationContext = options.operationContext;
          assert.equal(createExecutionContext({ operationContext }), operationContext);
          assert.equal(operationContext.remainingMs(), 28750,
            'Storage consumes the original profile budget after actual publication, without renewal.');
          assert.deepEqual(fs.readFileSync(profileFile), publishedBytes);
          actual = openStore(options);
          if (failure === 'initialization-acknowledgement' || failure === 'initialization-large-details') {
            // The real initialization committed and the fixture closed it, but
            // the CLI never receives that successful constructor result.
            closeActual();
            throw new StoreError('BACKEND_ERROR', 'Controlled loss of the initialization acknowledgement.',
              failure === 'initialization-large-details'
                ? { diagnostic: 'Original initialization diagnostic. '.repeat(200) } : {});
          }
          return {
            close() {
              handleCloseCalls++;
              closeActual();
              // Explicitly synthetic error after the actual close returned.
              throw new StoreError('STORE_CLOSE_FAILED', 'Controlled close acknowledgement failure.');
            },
          };
        },
      });
    } finally {
      rename.mock.restore();
      clock.mock.restore();
      if (actual && actualCloses === 0) closeActual();
    }

    assert.equal(result.exitCode, 1);
    assert.equal(result.value.ok, false);
    const notStarted = failure === 'profile-post-publication';
    const storage = notStarted ? 'not-started' : failure === 'close' ? 'initialized' : 'unconfirmed';
    assert.equal(result.value.error.code, notStarted ? 'RUN_DEADLINE_EXCEEDED'
      : failure === 'close' ? 'STORE_CLOSE_FAILED' : 'BACKEND_ERROR');
    assert.deepEqual(result.value.initialization, { profile: 'published', storage });
    assert.equal(publications, 1);
    assert.equal(opens, notStarted ? 0 : 1, 'Neither initialization nor its external observation is retried.');
    assert.equal(actualCloses, notStarted ? 0 : 1);
    assert.equal(handleCloseCalls, failure === 'close' ? 1 : 0);
    assert.deepEqual(fs.readFileSync(profileFile), publishedBytes,
      'Failure reporting neither removes nor republishes the known profile.');
    const config = JSON.parse(publishedBytes);
    assert.equal(config.projectId, PROJECT);
    assert.deepEqual(config.storage, { adapter: 'sqlite', file: 'coordination.sqlite' });
    if (notStarted) {
      assert.equal(operationContext, undefined, 'The expired profile phase cannot enter Store opening.');
      assert.equal(fs.existsSync(dbPath), false);
      assert.deepEqual(fs.readdirSync(privateRoot), ['profile.json']);
    } else {
      assertEmptyAuthority(dbPath);
    }
    if (failure === 'initialization-large-details') {
      assert.equal(result.value.shortened, true, 'Exercise the actual bounded error compaction path.');
      assert.match(result.value.detail, /^details:[0-9a-f-]+$/i);
    }
    t.diagnostic(JSON.stringify({ failure, publications, storeOpens: opens, actualCloses,
      handleCloseCalls, reportedStorage: result.value.initialization.storage }));
  }
});
