import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore, readRoleContext, StoreError } from '../src/store.mjs';
import { snapshotSqliteAuthority, withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

const NOW = 2_000_000_000_000;
const DEADLINE = 30_000;
const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Role next close reader' };
const OWNER = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Explicit fixture owner' };
const ROLE = { id: 'role-next-close', capacity: 1, criticality: 'critical' };
const PRIMARY = 'ROLE_READ_TEST_FAILED';

// Fault only the selected helper connection. BEGIN/COMMIT/ROLLBACK and the
// native close really execute; the injected EIO follows that successful close.
function injectReadFault(dbPath, entry, scenario, expire) {
  const proto = DatabaseSync.prototype;
  const exec = proto.exec, prepare = proto.prepare, close = proto.close, location = proto.location;
  const transactions = new WeakMap();
  const selected = db => transactions.has(db) ||
    path.normalize(Reflect.apply(location, db, ['main'])) === path.normalize(dbPath);
  proto.exec = function(sql, ...args) {
    const own = selected(this);
    const value = Reflect.apply(exec, this, [sql, ...args]);
    const operation = String(sql).trim().replace(/;$/, '').toUpperCase();
    if (own && ['BEGIN', 'COMMIT', 'ROLLBACK'].includes(operation)) {
      const events = transactions.get(this) ?? [];
      events.push(operation);
      transactions.set(this, events);
      entry.trace.push(operation);
    }
    return value;
  };
  proto.prepare = function(sql, ...args) {
    if (entry.index === scenario.at && scenario.primary && !entry.primaryError &&
        transactions.get(this)?.at(-1) === 'BEGIN') {
      entry.primaryError = new StoreError(scenario.primaryCode ?? PRIMARY,
        'Injected primary refusal inside the real read transaction.', { fixture: 'primary',
          ...(scenario.longDiagnostic ? { diagnostic: 'Large retained primary diagnostic. '.repeat(150) } : {}) });
      throw entry.primaryError;
    }
    return Reflect.apply(prepare, this, [sql, ...args]);
  };
  proto.close = function(...args) {
    const own = selected(this);
    if (own) entry.closeAttempts++;
    const value = Reflect.apply(close, this, args);
    if (own) {
      entry.closeReturned++;
      entry.trace.push('CLOSE_RETURNED');
      if (entry.index === scenario.at) {
        if (scenario.expires) expire();
        if (scenario.failClose !== false) {
          entry.closeError = Object.assign(new Error('Injected after actual SQLite close.'), { code: 'EIO' });
          throw entry.closeError;
        }
      }
    }
    return value;
  };
  return () => { proto.exec = exec; proto.prepare = prepare; proto.close = close; };
}

async function exercise(t, scenario) {
  const role = { ...ROLE, id: scenario.escaped ? '\u0001'.repeat(199) + 'R' : ROLE.id };
  const taskId = scenario.escaped ? '\u0001'.repeat(199) + 'T' : 'role-next-close-task';
  const roles = scenario.emptyCatalogue ? [] : [role];
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-next-close-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = initializeProject(root, { id: 'cli-role-next-close-fixture' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  fs.writeFileSync(profileFile, JSON.stringify({
    ...JSON.parse(fs.readFileSync(profileFile, 'utf8')), roles,
  }) + '\n');
  let elapsed = 0, expired = false, originalContext;
  const options = { ...taskStoreOptions(profile), roles, now: () => NOW + elapsed };
  const seedTask = writer => writer.createTask({
    id: taskId, role: role.id, title: 'A real observed task',
    nextAction: 'Inspect the observed task.', acceptance: 'Preserve its original observation.',
  }, { actor: OWNER, requestId: randomUUID() });
  const seed = openStore({ ...options, initialize: true });
  try { if (scenario.selected && scenario.at === 0) seedTask(seed); }
  finally { seed.close(); }
  const snapshot = () => ({
    authority: snapshotSqliteAuthority(profile.dbPath, profile.projectId),
    profile: fs.readFileSync(profileFile, 'utf8'),
  });
  let baseline = snapshot();
  const details = path.join(root, '.nomera-shift', 'details');
  const published = () => fs.existsSync(details)
    ? fs.readdirSync(details).filter(name => name.endsWith('.json')).sort() : [];
  const beforeDetails = published();
  const reads = [], sleeps = [], lateIO = [], restorers = [];
  const caller = { remainingMs() {
    assert.equal(this, caller);
    return Math.max(0, DEADLINE - elapsed);
  } };
  function guard(object, key, label) {
    const prior = object[key];
    const mocked = t.mock.method(object, key, function(...args) {
      if (expired) {
        lateIO.push(label);
        throw new Error('Unexpected I/O after helper close: ' + label);
      }
      return Reflect.apply(prior, this, args);
    });
    restorers.push(() => mocked.mock.restore());
  }
  const monotonic = t.mock.method(performance, 'now', () => elapsed);
  for (const key of ['existsSync', 'accessSync', 'lstatSync', 'statSync', 'openSync', 'readSync',
    'readFileSync', 'readdirSync', 'writeSync', 'writeFileSync', 'mkdirSync', 'renameSync', 'unlinkSync']) {
    guard(fs, key, 'fs.' + key);
  }
  guard(fs.realpathSync, 'native', 'fs.realpathSync.native');
  guard(DatabaseSync.prototype, 'prepare', 'SQLite.prepare');
  guard(DatabaseSync.prototype, 'exec', 'SQLite.exec');
  syncBuiltinESMExports();
  let result;
  try {
    result = await runCLI(['role', 'next', '--project', root,
      ...(scenario.emptyCatalogue ? [] : ['--role', role.id]),
      '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name, '--wait-ms', String(DEADLINE)], {
      cwd: root, env: {},
      ...(scenario.explicit ? { operationContext: caller } : {}),
      openStore() { assert.fail('role next must not acquire a mutable Store.'); },
      async readRoleContext(settings, ids, filters) {
        const entry = { index: reads.length, enteredAt: elapsed, trace: [],
          closeAttempts: 0, closeReturned: 0, returned: false };
        reads.push(entry);
        assert.ok(entry.index <= scenario.at, 'No observation after the failed helper.');
        assert.equal(settings.dbPath, profile.dbPath);
        if (entry.index === 0) originalContext = settings.operationContext;
        assert.equal(settings.operationContext, originalContext, 'Keep the original operation context.');
        if (scenario.explicit) assert.equal(originalContext, caller);
        assert.ok(originalContext.remainingMs() > 0);
        try {
          const observed = await withSqliteReadOnlySQL(() => {
            const restore = injectReadFault(profile.dbPath, entry, scenario, () => {
              assert.equal(expired, false);
              elapsed = DEADLINE;
              expired = true;
            });
            try { return readRoleContext({ ...settings, now: () => NOW + elapsed }, ids, filters); }
            finally { restore(); }
          });
          entry.returned = true;
          entry.known = structuredClone(observed);
          return observed;
        } catch (error) {
          entry.caught = error;
          entry.hasResult = Object.hasOwn(error, 'result');
          if (entry.hasResult) {
            entry.known = structuredClone(error.result);
            if (scenario.corrupt === 'malformed') error.result = { ...error.result, tasks: null };
            if (scenario.corrupt === 'foreign') error.result = {
              ...error.result,
              tasks: error.result.tasks.map(task => ({ ...task, projectId: 'another-project' })),
            };
          }
          throw error;
        }
      },
      roleWait: {
        now: () => elapsed,
        async sleep(ms) {
          sleeps.push(ms);
          assert.equal(scenario.at, 1, 'A first-read failure must not start waiting.');
          assert.equal(sleeps.length, 1, 'A failed second read must not pause again.');
          assert.equal(expired, false);
          elapsed += ms;
          if (scenario.selected) {
            // Only this explicit owner action may change authority between reads.
            const writer = openStore(options);
            try { seedTask(writer); }
            finally { writer.close(); }
            baseline = snapshot();
          }
        },
      },
    });
  } finally {
    for (const restore of restorers.reverse()) restore();
    syncBuiltinESMExports();
    monotonic.mock.restore();
  }

  assert.deepEqual(snapshot(), baseline, 'CLI recovery must not change authority or the profile.');
  assert.deepEqual(lateIO, [], 'No filesystem or SQL I/O after the original deadline.');
  assert.equal(reads.length, scenario.at + 1);
  assert.equal(sleeps.length, scenario.at);
  assert.equal(expired, Boolean(scenario.expires));
  for (const entry of reads) {
    assert.equal(entry.closeAttempts, 1, 'The helper owns exactly one close attempt.');
    assert.equal(entry.closeReturned, 1, 'The real native close returned before any EIO.');
    assert.deepEqual(entry.trace, ['BEGIN',
      entry.index === scenario.at && scenario.primary ? 'ROLLBACK' : 'COMMIT', 'CLOSE_RETURNED']);
    if (entry.known) {
      assert.equal(entry.known.observedAt, new Date(NOW + entry.enteredAt).toISOString());
    }
  }
  const failed = reads[scenario.at];
  if (scenario.primary) {
    assert.equal(failed.caught, failed.primaryError, 'M01 retains the actual primary object.');
    assert.equal(failed.hasResult, false, 'A failed transaction has no completed result.');
    if (scenario.failClose !== false) assert.equal(failed.caught.cleanupError, failed.closeError);
    else assert.equal(Object.hasOwn(failed.caught, 'cleanupError'), false);
  } else {
    assert.equal(failed.caught, failed.closeError);
    assert.equal(failed.hasResult, true, 'M01 attaches its completed result to the sole close error.');
  }
  if (scenario.at === 1) {
    assert.equal(reads[0].returned, true);
    assert.deepEqual(reads[0].known.tasks, []);
    if (!scenario.primary) assert.notEqual(reads[0].known.observedAt, failed.known.observedAt);
  }
  assert.equal(result.exitCode, 1);
  assert.ok(result.output.endsWith('\n'));
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, result.output);
  const value = JSON.parse(result.output);
  assert.equal(value.ok, false);
  assert.notEqual(value.committed, true);
  assert.equal(Object.hasOwn(value, 'receiptRef'), false);
  const addedDetails = published().filter(name => !beforeDetails.includes(name));
  assert.ok(addedDetails.length <= 1, 'No second detail publication for the same observation.');

  const ordinaryFailure = Boolean(scenario.corrupt) || scenario.failClose === false;
  const expectedCode = scenario.corrupt ? 'INTERNAL_ERROR'
    : scenario.primary ? scenario.primaryCode ?? PRIMARY : 'STORE_CLOSE_FAILED';
  assert.equal(value.error?.code, expectedCode, result.output);
  if (ordinaryFailure) assert.equal(Object.hasOwn(value, 'cleanupFailed'), false);
  else assert.equal(value.cleanupFailed, true);

  if (ordinaryFailure || (scenario.primary && scenario.at === 0)) {
    for (const key of ['task', 'observedAt', 'asOf']) {
      assert.equal(Object.hasOwn(value, key), false, 'Do not invent or newly recover ' + key + '.');
    }
    return;
  }
  const known = scenario.primary ? reads[0].known : failed.known;
  assert.equal(value.kind, 'role-next');
  if (scenario.selected) {
    assert.deepEqual(known.tasks.map(task => ({ id: task.id, revision: task.revision })),
      [{ id: taskId, revision: 1 }]);
    assert.equal(value.task?.id ?? value.taskId, taskId);
    assert.equal(value.task?.revision ?? value.revision, 1);
    assert.equal(value.task.selectionReason.action, 'claim');
    assert.equal(value.asOf, known.observedAt);
    if (scenario.escaped) {
      assert.equal(role.id.length, 200);
      assert.equal(taskId.length, 200);
      assert.equal(Object.hasOwn(value.task, 'role'), false);
      assert.match(value.next, /Role omitted/);
    } else assert.equal(value.task.role, role.id);
    if (scenario.expires || scenario.partial) {
      assert.equal(value.shortened, true);
      assert.equal(value.requestRecorded, false);
      if (scenario.expires || addedDetails.length === 0) {
        assert.equal(value.detailUnavailable, true);
        assert.equal(value.detail, undefined);
      } else {
        assert.equal(value.detail, 'details:' + addedDetails[0].slice(0, -5),
          'A detail already published for this observation must remain reachable.');
        assert.notEqual(value.detailUnavailable, true);
        const full = JSON.parse(fs.readFileSync(path.join(details, addedDetails[0]), 'utf8'));
        assert.equal(full.task.id, taskId);
        assert.equal(full.task.role, role.id);
        assert.equal(full.asOf, known.observedAt);
        assert.equal(full.error.code, expectedCode);
        assert.equal(full.cleanupFailed, true);
      }
    } else {
      assert.equal(addedDetails.length, 1);
      assert.match(value.detail, /^details:[0-9a-f-]{36}$/);
      const full = JSON.parse(fs.readFileSync(path.join(details, value.detail.slice(8) + '.json'), 'utf8'));
      assert.equal(full.task.id, taskId);
      assert.equal(full.task.revision, 1);
      assert.equal(full.asOf, known.observedAt);
      assert.equal(full.error.code, expectedCode);
      assert.equal(full.cleanupFailed, true);
    }
  } else {
    assert.equal(value.task, null);
    assert.equal(value.observedAt, known.observedAt);
    assert.equal(value.configured, !scenario.emptyCatalogue);
    if (scenario.longDiagnostic) {
      assert.equal(value.shortened, true);
      assert.equal(value.detailUnavailable, true);
    }
    if (scenario.emptyCatalogue) {
      assert.deepEqual(known.rolePolicy.roles, []);
      assert.deepEqual(value.roles, []);
    }
  }
  if (scenario.expires) {
    assert.equal(value.detail, undefined, 'No fabricated detail after the actual close deadline.');
    assert.equal(addedDetails.length, 0);
  }
}

for (const scenario of [
  { name: 'first completed empty read', at: 0 },
  { name: 'first completed task read', at: 0, selected: true },
  { name: 'live-budget completed task retains maximally escaped IDs and any published detail',
    at: 0, selected: true, escaped: true, partial: true },
  { name: 'second completed empty read', at: 1 },
  { name: 'second completed task read', at: 1, selected: true },
  { name: 'second primary plus cleanup keeps the first empty observation', at: 1, primary: true },
  { name: 'first NOT_INITIALIZED plus cleanup is not successful empty coverage',
    at: 0, primary: true, primaryCode: 'NOT_INITIALIZED', emptyCatalogue: true },
  { name: 'deadline at first empty close', at: 0, expires: true },
  { name: 'deadline at first task close', at: 0, selected: true, expires: true },
  { name: 'explicit deadline at second empty close', at: 1, expires: true, explicit: true },
  { name: 'deadline at second task close preserves maximally escaped IDs',
    at: 1, selected: true, expires: true, escaped: true },
  { name: 'second primary survives cleanup and final presentation deadline',
    at: 1, primary: true, expires: true },
  { name: 'large primary diagnostic retains the last empty observation without late publication',
    at: 1, primary: true, expires: true, longDiagnostic: true },
  { name: 'genuine empty catalogue keeps its actual observation time',
    at: 0, emptyCatalogue: true },
  { name: 'ordinary second read refusal without cleanup retains prior error-only behavior',
    at: 1, primary: true, failClose: false },
]) {
  test('CLI role-next helper close: ' + scenario.name,
    { timeout: 15000, concurrency: false }, t => exercise(t, scenario));
}

test('CLI role-next rejects malformed and foreign attached contexts after a real close',
  { timeout: 15000, concurrency: false }, async t => {
    for (const corrupt of ['malformed', 'foreign']) {
      await exercise(t, { at: 0, selected: true, corrupt });
    }
  });
