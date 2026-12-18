import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore, readRoleContext } from '../src/store.mjs';
import { snapshotSqliteAuthority, withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Role next fixture reader' };
const OWNER = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Independent fixture task creator' };
const ROLE = { id: 'next-budget-role', criticality: 'critical', capacity: 1 };

function budget(initial = 60000) {
  let remaining = initial;
  const operationContext = { remainingMs() {
    assert.equal(this, operationContext);
    return remaining;
  } };
  return { operationContext, expire() { remaining = 0; },
    spend(ms) { remaining = Math.max(0, remaining - ms); }, expired: () => remaining === 0 };
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-role-next-context-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = initializeProject(root, { id: 'cli-role-next-context' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  fs.writeFileSync(profileFile, JSON.stringify({
    ...JSON.parse(fs.readFileSync(profileFile, 'utf8')), roles: [ROLE],
  }));
  const settings = { ...taskStoreOptions(profile), roles: [ROLE] };
  openStore({ ...settings, initialize: true }).close();
  const create = () => {
    const writer = openStore(settings);
    try {
      return writer.createTask({ id: 'next-context-task', role: ROLE.id,
        title: 'Continue the actual role observation.', nextAction: 'Read the existing task.',
        acceptance: 'The role-next caller keeps its supplied execution context.' },
      { actor: OWNER, requestId: randomUUID() }).target;
    } finally { writer.close(); }
  };
  const authority = () => snapshotSqliteAuthority(profile.dbPath, profile.projectId);
  const details = path.join(root, '.nomera-shift', 'details');
  const call = async (control, { target = root, waitMs, afterRead, afterSleep } = {}) => {
    const clock = { elapsed: 0, reads: 0 }, calls = { contexts: [], sleeps: [] };
    const result = await runCLI(['role', 'next', '--project', target,
      '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name,
      ...(waitMs === undefined ? [] : ['--wait-ms', String(waitMs)])], {
      cwd: root, env: {}, operationContext: control.operationContext,
      openStore() { assert.fail('A role recommendation cannot open a mutable Store.'); },
      async readRoleContext(options, ids, filters) {
        calls.contexts.push(options.operationContext);
        const observed = await withSqliteReadOnlySQL(() => readRoleContext(options, ids, filters));
        afterRead?.(calls.contexts.length, observed, clock);
        return observed;
      },
      roleWait: {
        now() { clock.reads++; return clock.elapsed; },
        async sleep(ms) {
          calls.sleeps.push(ms);
          clock.elapsed += ms;
          control.spend(ms);
          await afterSleep?.(calls.sleeps.length, ms);
        },
      },
    });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return { exitCode: result.exitCode, value: JSON.parse(result.output), calls, clock };
  };
  return { root, profileFile, details, create, authority, call };
}

// Record real project I/O after expiry; preserve actual results and required close.
function observeExpiredIO(t, root, control) {
  const calls = [], restores = [];
  let active = true;
  const install = (object, key) => {
    const original = object[key];
    const observed = t.mock.method(object, key, (...args) => {
      const file = typeof args[0] === 'string' ? path.resolve(args[0]) : null;
      if (control.expired() && (file === root || file?.startsWith(root + path.sep)))
        calls.push({ method: key, file });
      return Reflect.apply(original, object, args);
    });
    restores.push(() => observed.mock.restore());
  };
  for (const key of ['existsSync', 'accessSync', 'openSync', 'readFileSync', 'writeFileSync',
    'statSync', 'lstatSync', 'mkdirSync', 'renameSync', 'linkSync']) install(fs, key);
  install(fs.realpathSync, 'native');
  syncBuiltinESMExports();
  const stop = () => {
    if (!active) return;
    active = false;
    for (const restore of restores.reverse()) restore();
    syncBuiltinESMExports();
  };
  t.after(stop);
  return { calls, stop };
}

function assertDeadline(result) {
  assert.equal(result.exitCode, 1, JSON.stringify(result.value));
  assert.equal(result.value.error.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(result.value));
}

test('role next preserves an explicit caller context for an immediate real SQLite recommendation', async t => {
  const f = fixture(t), task = f.create(), before = f.authority(), control = budget();
  const result = await f.call(control);
  assert.equal(result.exitCode, 0, JSON.stringify(result.value));
  assert.equal(result.value.task.id, task.id);
  assert.equal(result.value.task.assignment, null);
  assert.equal(result.calls.contexts.length, 1);
  assert.equal(result.calls.contexts[0], control.operationContext);
  assert.deepEqual(result.calls.sleeps, []);
  assert.equal(result.clock.reads, 0, 'An immediate recommendation does not consult the wait clock.');
  assert.deepEqual(f.authority(), before);
});

test('role next keeps one context while an independent fixture owner adds work between real observations', async t => {
  const f = fixture(t), control = budget();
  let task, afterOwnerWrite;
  const result = await f.call(control, { waitMs: 45000, afterSleep(count) {
    if (count !== 31) return;
    task = f.create();
    afterOwnerWrite = f.authority();
  } });
  assert.equal(result.exitCode, 0, JSON.stringify(result.value));
  assert.equal(result.value.task.id, task.id);
  assert.equal(result.calls.contexts.length, 32);
  for (const context of result.calls.contexts) assert.equal(context, control.operationContext);
  assert.deepEqual(result.calls.sleeps, Array(31).fill(1000));
  assert.equal(control.operationContext.remainingMs(), 29000);
  assert.deepEqual(f.authority(), afterOwnerWrite, 'The caller adds no mutation to the owner-created task.');
});

for (const project of ['existing', 'missing']) {
  test('role next refuses an expired explicit caller before ' + project + ' project discovery', async t => {
    const f = fixture(t), control = budget(), before = f.authority();
    control.expire();
    const io = observeExpiredIO(t, f.root, control);
    let result;
    try {
      result = await f.call(control, { waitMs: 2500,
        target: project === 'existing' ? f.root : path.join(f.root, 'missing-project') });
    } finally { io.stop(); }
    assertDeadline(result);
    assert.deepEqual(result.calls.contexts, []);
    assert.deepEqual(result.calls.sleeps, []);
    assert.deepEqual(io.calls, []);
    assert.equal(fs.existsSync(f.details), false);
    assert.deepEqual(f.authority(), before);
  });
}

test('role next starts no pause after its real empty observation exhausts the explicit caller', async t => {
  const f = fixture(t), control = budget(), before = f.authority();
  const io = observeExpiredIO(t, f.root, control);
  let result;
  try { result = await f.call(control, { waitMs: 2500, afterRead() { control.expire(); } }); }
  finally { io.stop(); }
  assertDeadline(result);
  assert.equal(result.calls.contexts.length, 1);
  assert.equal(result.calls.contexts[0], control.operationContext);
  assert.deepEqual(result.calls.sleeps, []);
  assert.deepEqual(io.calls, []);
  assert.equal(fs.existsSync(f.details), false);
  assert.deepEqual(f.authority(), before);
});

test('role next bounds its next pause by the remaining caller budget and starts no refresh after expiry', async t => {
  const f = fixture(t), control = budget(25), before = f.authority();
  const io = observeExpiredIO(t, f.root, control);
  let result;
  try { result = await f.call(control, { waitMs: 60000 }); }
  finally { io.stop(); }
  assertDeadline(result);
  assert.equal(result.calls.contexts.length, 1);
  assert.equal(result.calls.contexts[0], control.operationContext);
  assert.deepEqual(result.calls.sleeps, [25]);
  assert.deepEqual(io.calls, []);
  assert.equal(fs.existsSync(f.details), false);
  assert.deepEqual(f.authority(), before);
});

test('role next keeps a refresh-discovery deadline error instead of reporting a changed profile', async t => {
  const f = fixture(t), control = budget(), before = f.authority();
  let armed = false, openedRefresh = 0;
  const io = observeExpiredIO(t, f.root, control);
  const original = fs.openSync;
  const hook = t.mock.method(fs, 'openSync', (...args) => {
    const descriptor = Reflect.apply(original, fs, args);
    if (armed && args[0] === f.profileFile) {
      openedRefresh++;
      control.expire();
    }
    return descriptor;
  });
  syncBuiltinESMExports();
  let result;
  try { result = await f.call(control, { waitMs: 2500, afterSleep() { armed = true; } }); }
  finally { hook.mock.restore(); syncBuiltinESMExports(); io.stop(); }
  assertDeadline(result);
  assert.equal(openedRefresh, 1);
  assert.equal(result.calls.contexts.length, 1);
  assert.deepEqual(result.calls.sleeps, [1000]);
  assert.deepEqual(io.calls, []);
  assert.equal(fs.existsSync(f.details), false);
  assert.deepEqual(f.authority(), before);
});

test('role next retains a real observation completed after the wait deadline while its caller budget remains valid', async t => {
  const f = fixture(t), task = f.create(), control = budget(), before = f.authority();
  const result = await f.call(control, { waitMs: 1000, afterRead(_count, _value, clock) {
    clock.elapsed = 5000;
  } });
  assert.equal(result.exitCode, 0, JSON.stringify(result.value));
  assert.equal(result.value.task.id, task.id);
  assert.equal(result.calls.contexts.length, 1);
  assert.equal(result.calls.contexts[0], control.operationContext);
  assert.deepEqual(result.calls.sleeps, []);
  assert.deepEqual(f.authority(), before);
});
