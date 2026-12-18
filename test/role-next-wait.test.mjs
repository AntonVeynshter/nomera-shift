import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { performance } from 'node:perf_hooks';
import { runCLI } from '../src/cli.mjs';
import { ShiftError } from '../src/errors.mjs';
import { createExecutionContext, requireExecutionBudget } from '../src/execution-context.mjs';

const ACTOR = { sessionUuid: '3bb9c381-c157-4f1f-8e4c-3170caf0ae44', name: 'Role wait fixture' };
const OBSERVED = Date.parse('2033-05-18T03:33:20.000Z');
const at = index => new Date(OBSERVED + index * 1000).toISOString();
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const PROFILE_MESSAGE = 'The selected project profile changed or became unavailable while waiting.';
const CLOCK_MESSAGE = 'The local role-wait clock did not progress safely.';
const PRIVATE_MARKER = 'SYNTHETIC_PROFILE_CHANGE_MARKER';

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-role-wait-')));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false);
  });
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  fs.mkdirSync(path.join(root, 'artifacts'));
  fs.mkdirSync(path.join(root, 'other-artifacts'));
  const helperPath = path.join(root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic locator only; no fixture may execute this file.\n');
  fs.writeFileSync(helperPath, helperBytes, { flag: 'wx' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = {
    schemaVersion: 1, projectId: 'role-next-wait-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath, helperSha256: sha(helperBytes) },
    artifactRoots: ['artifacts'],
    roles: [{ id: 'reviewer', capacity: 1 }, { id: 'independent', capacity: 1 }],
  };
  const save = (value = profile) => fs.writeFileSync(profileFile, JSON.stringify(value) + '\n');
  save();
  const details = path.join(root, '.nomera-shift', 'details');
  return {
    root, helperPath, helperBytes, profileFile, profile, save, details,
    detailNames: () => fs.existsSync(details) ? fs.readdirSync(details).sort() : [],
    dbPath: path.join(root, '.nomera-shift', 'coordination.sqlite'),
  };
}

function guardSubprocesses(t) {
  const calls = [];
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = new Map(names.map(name => [name, childProcess[name]]));
  for (const name of names) childProcess[name] = () => {
    calls.push(name);
    throw new Error('A role-wait fixture attempted a subprocess.');
  };
  syncBuiltinESMExports();
  t.after(() => {
    for (const [name, original] of originals) childProcess[name] = original;
    syncBuiltinESMExports();
  });
  return calls;
}

function task(f, id = 'eligible-task', extra = {}) {
  return {
    id, projectId: f.profile.projectId, revision: 3, title: 'Inspect the existing fixture result',
    role: 'reviewer', resource: null, state: 'open', priority: 2,
    assignment: null, assignmentGeneration: 0, blocker: null, run: null,
    dependencies: [], comments: [], createdAt: at(0), updatedAt: at(0),
    acceptance: { criterion: { type: 'manual', description: 'Read the original fixture evidence.' } },
    ...extra,
  };
}

function ownTask(f, { expired = false, reconcile = false } = {}) {
  return task(f, reconcile ? 'original-reconciliation' : 'expired-clock-control', {
    state: reconcile ? 'blocked' : 'in_progress',
    blocker: reconcile ? 'reconciliation_required' : null,
    assignmentGeneration: 1,
    assignment: {
      id: 'original-assignment', generation: 1, holder: { ...ACTOR },
      expiresAt: new Date(OBSERVED + (expired ? -1000 : 60000)).toISOString(),
    },
    run: reconcile ? {
      runId: 'original-run', state: 'unknown', receiptRef: 'fixture://original-receipt',
      instance: { runnerKind: 'fixture', runnerId: 'original-runner', processId: null },
    } : null,
    nextAction: 'Inspect the same operation without restarting it.',
  });
}

function empty(index = 0) {
  return { tasks: [], candidates: [], observedAt: at(index) };
}

function candidate(value, index) {
  return {
    tasks: [structuredClone(value)],
    candidates: [{ roleId: value.role, task: structuredClone(value) }],
    observedAt: at(index),
  };
}

function fakeClock() {
  let value = 0;
  const sleeps = [];
  return {
    get value() { return value; },
    set value(next) { value = next; },
    sleeps,
    hooks: {
      now: () => value,
      sleep: async milliseconds => { sleeps.push(milliseconds); value += milliseconds; },
    },
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function dependencies(f, reader, roleWait) {
  const calls = { contexts: [], active: 0, maximumActive: 0, store: 0, inventory: 0, inspect: 0 };
  const options = {
    cwd: f.root, env: { NOMERA_SHIFT_SESSION_ID: ACTOR.sessionUuid, NOMERA_SHIFT_AGENT: ACTOR.name },
    openStore() { calls.store += 1; throw new Error('A role read must not open a mutable store.'); },
    readTaskInventory() { calls.inventory += 1; throw new Error('No separate task inventory is needed.'); },
    inspect() { calls.inspect += 1; throw new Error('No runner inspection is selected.'); },
    async readRoleContext(settings, roleIds, filters) {
      const index = calls.contexts.length;
      calls.contexts.push({
        projectId: settings.projectId, dbPath: settings.dbPath,
        adapter: settings.adapter,
        roleIds: [...roleIds], filters: structuredClone(filters),
      });
      calls.active += 1;
      calls.maximumActive = Math.max(calls.maximumActive, calls.active);
      try { return await reader(index, settings, roleIds, filters); }
      finally { calls.active -= 1; }
    },
    ...(roleWait === undefined ? {} : { roleWait }),
  };
  return { calls, options };
}

async function invoke(f, d, args = ['role', 'next'], { explicitProject = true } = {}) {
  const argv = [...args, ...(explicitProject ? ['--project', f.root] : [])];
  const result = await runCLI(argv, d.options);
  assert.ok(result.output.endsWith('\n'));
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  return { ...result, value: JSON.parse(result.output) };
}

function emptyBytes(index = 0) {
  // Contract-derived a962 role-next response: no formatter call is used as an oracle.
  return JSON.stringify({
    ok: true, kind: 'role-next', configured: true, task: null,
    observedAt: at(index), requestId: null, requestRecorded: false,
    reason: 'No role has eligible work under the current coverage, resource and assignment policy.',
    next: 'Use role list to inspect coverage. Unknown sources do not imply vacancy.',
  }) + '\n';
}

function assertSafe(f, d, subprocesses) {
  assert.equal(d.calls.active, 0);
  assert.ok(d.calls.maximumActive <= 1);
  assert.equal(d.calls.store, 0);
  assert.equal(d.calls.inventory, 0);
  assert.equal(d.calls.inspect, 0);
  assert.deepEqual(subprocesses, []);
  assert.equal(fs.existsSync(f.dbPath), false);
  assert.deepEqual(fs.readFileSync(f.helperPath), f.helperBytes);
  for (const observation of d.calls.contexts) {
    assert.equal(observation.projectId, f.profile.projectId);
    assert.equal(observation.dbPath, f.dbPath);
    assert.equal(observation.adapter, 'sqlite');
    assert.deepEqual(observation.roleIds, f.profile.roles.map(role => role.id));
    assert.deepEqual(observation.filters, { actor: ACTOR, includeExpired: true,
      continuationInput: { continueExisting: true, selection: { kind: 'role-join-v1' } },
      useEffectiveRoleIds: true });
  }
}

function assertFixedError(result, code, message) {
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(result.value.ok, false);
  assert.deepEqual(result.value.error, { code, message });
  assert.equal(result.output.includes(PRIVATE_MARKER), false);
}

test('role next wait: opt-in validation preserves immediate output and unconfigured roles', async t => {
  const subprocesses = guardSubprocesses(t);
  const f = fixture(t);
  const untouched = {
    now() { throw new Error('Immediate role-next must not read the wait clock.'); },
    async sleep() { throw new Error('Immediate role-next must not pause.'); },
  };
  const d = dependencies(f, () => empty(), untouched);
  const result = await invoke(f, d, ['role', 'next']);
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.output, emptyBytes());
  assert.equal(d.calls.contexts.length, 1);
  assert.deepEqual(f.detailNames(), []);
  assertSafe(f, d, subprocesses);

  const refused = dependencies(f, () => { throw new Error('Invalid options reached the context reader.'); }, untouched);
  const opened = [];
  const originalOpen = fs.openSync;
  const originalRealpath = fs.realpathSync.native;
  fs.openSync = function (file, ...rest) {
    if (file === f.profileFile || file === f.helperPath) opened.push(file);
    return originalOpen.call(fs, file, ...rest);
  };
  fs.realpathSync.native = function (file, ...rest) {
    if (file === f.root) opened.push(file);
    return originalRealpath(file, ...rest);
  };
  try {
    for (const wait of ['0', '-1', '60001', '1.5', '1e3', 'not-a-number', '']) {
      const bad = await invoke(f, refused, ['role', 'next', '--wait-ms=' + wait]);
      assert.equal(bad.exitCode, 1, bad.output);
      assert.equal(bad.value.error.code, 'ARGUMENT_INVALID', bad.output);
    }
    const missing = await invoke(f, refused, ['role', 'next', '--wait-ms', '1000'], { explicitProject: false });
    assert.equal(missing.value.error.code, 'ARGUMENT_MISSING', missing.output);
    for (const args of [['role', 'list', '--wait-ms', '1000'], ['task', 'next', '--wait-ms', '1000']]) {
      const bad = await invoke(f, refused, args);
      assert.equal(bad.value.error.code, 'OPTION_UNKNOWN', bad.output);
    }
    assert.deepEqual(opened, [], 'Invalid opt-in selections must fail before profile/helper IO.');
  } finally {
    fs.openSync = originalOpen;
    fs.realpathSync.native = originalRealpath;
  }
  assert.equal(refused.calls.contexts.length, 0);
  assertSafe(f, refused, subprocesses);

  const unconfigured = fixture(t);
  unconfigured.profile.roles = [];
  unconfigured.save();
  const noRolesClock = fakeClock();
  const noRoles = dependencies(unconfigured, () => ({ ...empty(),
    rolePolicy: { header: { revision: 1 }, roles: [] },
  }), noRolesClock.hooks);
  const noRoleResult = await invoke(unconfigured, noRoles, ['role', 'next', '--wait-ms', '60000']);
  assert.equal(noRoleResult.exitCode, 0, noRoleResult.output);
  assert.equal(noRoleResult.output, JSON.stringify({
    ok: true, kind: 'role-next', configured: false, roles: [], task: null,
    shown: 0, omitted: 0, nextOffset: null,
    reason: 'No roles are configured in the effective catalogue.',
  }) + '\n');
  assert.equal(noRoles.calls.contexts.length, 1);
  assert.deepEqual(noRolesClock.sleeps, []);
  assert.deepEqual(unconfigured.detailNames(), []);
  assertSafe(unconfigured, noRoles, subprocesses);
});

test('role next wait: repeated observations stop on eligible work or own reconciliation', async t => {
  const subprocesses = guardSubprocesses(t);
  for (const reconcile of [false, true]) {
    const f = fixture(t), clock = fakeClock();
    const chosen = reconcile ? ownTask(f, { reconcile: true }) : task(f);
    const original = structuredClone(chosen);
    const final = reconcile
      ? { tasks: [structuredClone(chosen)], candidates: [], observedAt: at(1) }
      : { tasks: [ownTask(f, { expired: true }), structuredClone(chosen)],
        candidates: [{ roleId: 'reviewer', task: structuredClone(chosen) }], observedAt: at(1) };
    const d = dependencies(f, index => {
      assert.deepEqual(f.detailNames(), [], 'Only the final selected result may create a detail.');
      assert.ok(index < 2, 'A recommendation must stop further observations.');
      return index === 0 ? empty() : structuredClone(final);
    }, clock.hooks);
    const r = await invoke(f, d, ['role', 'next', '--role', 'reviewer', '--wait-ms', '5000']);
    assert.equal(r.exitCode, 0, r.output);
    assert.equal(r.value.kind, 'role-next');
    assert.equal(r.value.asOf, at(1));
    assert.equal(Object.hasOwn(r.value, 'observedAt'), false);
    assert.equal(r.value.task.id, chosen.id);
    assert.equal(r.value.task.selectionReason.action, reconcile ? 'continue' : 'claim');
    assert.equal(r.value.task.selectionReason.roleId, 'reviewer');
    assert.deepEqual(r.value.task.acceptance, chosen.acceptance);
    assert.deepEqual(clock.sleeps, [1000]);
    assert.equal(d.calls.contexts.length, 2);
    assert.equal(f.detailNames().length, 1);
    assert.match(r.value.detail, /^details:[0-9a-f-]{36}$/);
    const detail = JSON.parse(fs.readFileSync(path.join(f.details, r.value.detail.slice(8) + '.json'), 'utf8'));
    assert.deepEqual(detail.task.acceptance, chosen.acceptance);
    if (reconcile) {
      assert.equal(r.value.task.run.id, 'original-run');
      assert.equal(r.value.task.assignment.id, 'original-assignment');
      assert.deepEqual(detail.task.run, chosen.run);
      assert.deepEqual(detail.task.assignment, chosen.assignment);
    }
    assert.deepEqual(chosen, original);
    assertSafe(f, d, subprocesses);
  }
});

test('role next uses current own-idle admission immediately and after waiting', async t => {
  const subprocesses = guardSubprocesses(t);
  for (const waiting of [false, true]) {
    const f = fixture(t), clock = fakeClock(), own = ownTask(f);
    const original = structuredClone(own);
    const d = dependencies(f, index => {
      assert.ok(index <= Number(waiting), 'Continuation must stop further observations.');
      return {
        tasks: [structuredClone(own)], candidates: [], observedAt: at(index),
        continuationAdmission: {
          actorId: ACTOR.sessionUuid,
          input: { continueExisting: true, selection: { kind: 'role-join-v1' } },
          taskIds: waiting && index === 0 ? [] : [own.id],
        },
      };
    }, clock.hooks);
    const args = ['role', 'next', ...(waiting ? ['--wait-ms', '5000'] : [])];
    const result = await invoke(f, d, args);
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(result.value.task.id, own.id);
    assert.equal(result.value.task.selectionReason.action, 'continue');
    assert.equal(result.value.task.assignment.id, own.assignment.id);
    assert.equal(d.calls.contexts.length, waiting ? 2 : 1);
    assert.deepEqual(clock.sleeps, waiting ? [1000] : []);
    assert.deepEqual(own, original);
    assertSafe(f, d, subprocesses);
  }
});

test('role list and show omit own-continuation intent while retaining own coverage', async t => {
  const subprocesses = guardSubprocesses(t), f = fixture(t), own = ownTask(f);
  for (const args of [['role', 'list'], ['role', 'show', 'reviewer']]) {
    const d = dependencies(f, () => ({ tasks: [structuredClone(own)], candidates: [], observedAt: at(0) }));
    const result = await invoke(f, d, args);
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(d.calls.contexts.length, 1);
    assert.deepEqual(d.calls.contexts[0].roleIds, []);
    assert.deepEqual(d.calls.contexts[0].filters, { useEffectiveRoleIds: false });
    const value = result.value.detail
      ? JSON.parse(fs.readFileSync(path.join(f.details, result.value.detail.slice(8) + '.json'), 'utf8'))
      : result.value;
    const coverage = value.roles.find(role => role.id === 'reviewer');
    assert.deepEqual(coverage.ownTaskIds, [own.id]);
    assert.equal(coverage.availableSlots, 0);
    assert.deepEqual(coverage.holders.map(holder => holder.taskIds), [[own.id]]);
    assert.equal(coverage.openTasks[0].lastKnownAssignment.id, own.assignment.id);
    assert.equal(d.calls.store, 0);
    assert.equal(d.calls.inventory, 0);
    assert.equal(d.calls.inspect, 0);
  }
  assert.deepEqual(subprocesses, []);
  assert.equal(fs.existsSync(f.dbPath), false);
  assert.deepEqual(fs.readFileSync(f.helperPath), f.helperBytes);
});

test('role next wait: monotonic bounds serialize pauses and keep completed observations', async t => {
  const subprocesses = guardSubprocesses(t);
  for (const waitMs of [1, 2500, 45000, 60000]) {
    const f = fixture(t), clock = fakeClock();
    const monotonic = t.mock.method(performance, 'now', clock.hooks.now);
    let originalContext;
    const d = dependencies(f, (index, settings) => {
      if (index === 0) originalContext = settings.operationContext;
      assert.equal(settings.operationContext, originalContext, 'Every observation uses the original operation context.');
      assert.equal(originalContext.remainingMs(), Math.max(30000, waitMs) - clock.value);
      return empty(index);
    }, clock.hooks);
    let r;
    try { r = await invoke(f, d, ['role', 'next', '--wait-ms', String(waitMs)]); }
    finally { monotonic.mock.restore(); }
    const expectedReads = 1 + Math.floor((waitMs - 1) / 1000);
    assert.equal(r.exitCode, 0, r.output);
    assert.equal(r.output, emptyBytes(expectedReads - 1));
    assert.equal(d.calls.contexts.length, expectedReads, 'No new observation may begin at the deadline.');
    assert.equal(clock.value, waitMs);
    assert.equal(clock.sleeps.reduce((sum, delay) => sum + delay, 0), waitMs);
    assert.ok(clock.sleeps.every(delay => delay > 0 && delay <= 1000));
    assert.deepEqual(f.detailNames(), []);
    assertSafe(f, d, subprocesses);
  }

  {
    const f = fixture(t), clock = fakeClock(), contexts = [];
    const monotonic = t.mock.method(performance, 'now', clock.hooks.now);
    const originalOpen = fs.openSync;
    let chargedDiscovery = false;
    const opened = t.mock.method(fs, 'openSync', (...args) => {
      const descriptor = Reflect.apply(originalOpen, fs, args);
      if (!chargedDiscovery && args[0] === f.profileFile) {
        chargedDiscovery = true;
        clock.value += 2000;
      }
      return descriptor;
    });
    syncBuiltinESMExports();
    const d = dependencies(f, (index, settings) => {
      contexts.push(settings.operationContext);
      assert.equal(settings.operationContext.remainingMs(), 45000 - clock.value);
      return empty(index);
    }, clock.hooks);
    let r;
    try { r = await invoke(f, d, ['role', 'next', '--wait-ms', '45000']); }
    finally { opened.mock.restore(); syncBuiltinESMExports(); monotonic.mock.restore(); }
    assert.equal(r.exitCode, 0, r.output);
    assert.equal(chargedDiscovery, true);
    assert.equal(clock.value, 45000, 'Project discovery and polling share the original operation budget.');
    assert.equal(contexts.length, 43, 'An exhausted owned wait budget cannot start another read.');
    for (const context of contexts) assert.equal(context, contexts[0]);
    assert.deepEqual(clock.sleeps, Array(43).fill(1000));
    assert.equal(r.output, emptyBytes(42));
    assert.deepEqual(f.detailNames(), []);
    assertSafe(f, d, subprocesses);
  }

  {
    const f = fixture(t), clock = fakeClock(), pause = deferred(), release = deferred(), events = [];
    const chosen = task(f, 'after-awaited-pause');
    const d = dependencies(f, index => {
      events.push('read-' + index);
      return index === 0 ? empty() : candidate(chosen, 1);
    }, {
      now: clock.hooks.now,
      async sleep(delay) {
        events.push('pause-start');
        pause.resolve({ started: true });
        await release.promise;
        clock.value += delay;
        events.push('pause-end');
      },
    });
    const pending = invoke(f, d, ['role', 'next', '--wait-ms', '3000'])
      .then(value => { pause.resolve({ completedEarly: value }); return value; });
    let r;
    try {
      assert.deepEqual(await pause.promise, { started: true });
      await Promise.resolve();
      assert.deepEqual(events, ['read-0', 'pause-start']);
      assert.equal(d.calls.contexts.length, 1);
    } finally { release.resolve(); r = await pending; }
    assert.equal(r.value.task.id, chosen.id);
    assert.deepEqual(events, ['read-0', 'pause-start', 'pause-end', 'read-1']);
    assertSafe(f, d, subprocesses);
  }

  {
    const f = fixture(t), clock = fakeClock(), entered = deferred(), release = deferred();
    const chosen = task(f, 'completed-after-deadline');
    const d = dependencies(f, async () => {
      entered.resolve({ started: true });
      await release.promise;
      return candidate(chosen, 7);
    }, clock.hooks);
    const pending = invoke(f, d, ['role', 'next', '--wait-ms', '1000'])
      .then(value => { entered.resolve({ completedEarly: value }); return value; });
    let r;
    try {
      assert.deepEqual(await entered.promise, { started: true });
      clock.value = 5000;
      await Promise.resolve();
      assert.equal(d.calls.active, 1);
      assert.equal(d.calls.contexts.length, 1);
      assert.deepEqual(clock.sleeps, []);
    } finally { release.resolve(); r = await pending; }
    assert.equal(r.exitCode, 0, r.output);
    assert.equal(r.value.task.id, chosen.id);
    assert.equal(r.value.asOf, at(7), 'Eligibility/output time comes from the completed context, not the wait clock.');
    assert.equal(d.calls.contexts.length, 1);
    assert.deepEqual(clock.sleeps, []);
    assertSafe(f, d, subprocesses);
  }

  for (const mode of ['nonfinite', 'backwards', 'nonadvancing']) {
    const f = fixture(t);
    let samples = 0, sleeps = 0;
    const d = dependencies(f, () => empty(), {
      now: () => mode === 'nonfinite' ? NaN : mode === 'backwards' ? (samples++ === 0 ? 10 : 9) : 0,
      async sleep() { sleeps += 1; },
    });
    const r = await invoke(f, d, ['role', 'next', '--wait-ms', '1000']);
    assertFixedError(r, 'ROLE_WAIT_CLOCK_INVALID', CLOCK_MESSAGE);
    assert.ok(d.calls.contexts.length <= 2, 'A nonadvancing clock must not create an unbounded polling loop.');
    assert.ok(sleeps <= 2);
    assert.deepEqual(f.detailNames(), []);
    assertSafe(f, d, subprocesses);
  }
});


for (const expiryPhase of ['profile refresh', 'role read']) {
  test('role next wait: owned deadline retains the last completed observation during ' + expiryPhase, async t => {
    const subprocesses = guardSubprocesses(t);
    for (const supplied of [false, true]) {
      const f = fixture(t), clock = fakeClock();
      const monotonic = t.mock.method(performance, 'now', clock.hooks.now);
      const originalOpen = fs.openSync;
      let crossed = false, lastCompleted = -1, originalContext;
      const opened = t.mock.method(fs, 'openSync', (...args) => {
        const descriptor = Reflect.apply(originalOpen, fs, args);
        if (expiryPhase === 'profile refresh' && args[0] === f.profileFile && clock.value === 54000) {
          clock.value = 55000;
          crossed = true;
        }
        return descriptor;
      });
      syncBuiltinESMExports();
      const d = dependencies(f, (index, settings) => {
        if (index === 0) originalContext = settings.operationContext;
        assert.equal(settings.operationContext, originalContext);
        assert.equal(originalContext.remainingMs(), Math.max(0, 55000 - clock.value));
        if (expiryPhase === 'role read' && clock.value === 54000) {
          clock.value = 55000;
          crossed = true;
          requireExecutionBudget(originalContext);
        }
        lastCompleted = index;
        return empty(index);
      }, clock.hooks);
      if (supplied) d.options.operationContext = createExecutionContext({ deadlineMs: 55000 });
      let result;
      try { result = await invoke(f, d, ['role', 'next', '--wait-ms', '55000']); }
      finally {
        opened.mock.restore();
        syncBuiltinESMExports();
        monotonic.mock.restore();
      }
      assert.equal(crossed, true);
      assert.equal(clock.value, 55000, 'No extended or restarted execution budget.');
      assert.equal(lastCompleted, 53);
      assert.equal(d.calls.contexts.length, expiryPhase === 'profile refresh' ? 54 : 55);
      assert.deepEqual(clock.sleeps, Array(54).fill(1000));
      if (supplied) {
        assert.equal(result.exitCode, 1, result.output);
        assert.equal(result.value.error.code, 'RUN_DEADLINE_EXCEEDED');
      } else {
        assert.equal(result.exitCode, 0, result.output);
        assert.equal(result.output, emptyBytes(lastCompleted),
          'Return the last actual observation, without claiming a fresh read at expiry.');
      }
      assert.deepEqual(f.detailNames(), []);
      assertSafe(f, d, subprocesses);
    }
  });
}


test('role next wait: anchored admission stops profile and role changes before another read', async t => {
  const subprocesses = guardSubprocesses(t);
  {
    const f = fixture(t);
    f.save({ schemaVersion: 1, kind: 'source-only', projectId: f.profile.projectId,
      sourceRead: { files: ['permitted.txt'] } });
    const d = dependencies(f, () => { throw new Error('A source-only profile reached role context.'); }, {
      now() { throw new Error('Initial source-only refusal must precede the wait clock.'); },
      async sleep() { throw new Error('Initial source-only refusal must not pause.'); },
    });
    const r = await invoke(f, d, ['role', 'next', '--wait-ms', '1000']);
    assert.equal(r.exitCode, 1, r.output);
    assert.equal(r.value.error.code, 'SOURCE_ONLY_OPERATION_REFUSED', r.output);
    assert.equal(d.calls.contexts.length, 0);
    assertSafe(f, d, subprocesses);
  }

  const changes = [
    f => f.save({ ...f.profile, projectId: PRIVATE_MARKER }),
    f => f.save({ ...f.profile, artifactRoots: ['other-artifacts'] }),
    f => f.save({ ...f.profile, roles: [{ id: 'independent', capacity: 1 }] }),
    f => f.save({ ...f.profile, roles: [{ id: 'reviewer', title: PRIVATE_MARKER, capacity: 1 }, f.profile.roles[1]] }),
    f => f.save({ schemaVersion: 1, kind: 'source-only', projectId: f.profile.projectId,
      sourceRead: { files: ['permitted.txt'] } }),
    f => fs.unlinkSync(f.profileFile),
  ];
  for (const change of changes) {
    const f = fixture(t), clock = fakeClock();
    const d = dependencies(f, index => {
      assert.equal(index, 0, 'A changed or unavailable anchored profile must stop another context read.');
      return empty();
    }, {
      now: clock.hooks.now,
      async sleep(delay) {
        clock.sleeps.push(delay);
        clock.value += delay;
        change(f);
      },
    });
    const r = await invoke(f, d, ['role', 'next', '--role', 'reviewer', '--wait-ms', '3000']);
    assertFixedError(r, 'ROLE_WAIT_PROFILE_CHANGED', PROFILE_MESSAGE);
    assert.equal(r.output.includes(f.root), false);
    assert.equal(d.calls.contexts.length, 1);
    assert.deepEqual(clock.sleeps, [1000]);
    assert.deepEqual(f.detailNames(), []);
    assertSafe(f, d, subprocesses);
  }

  {
    const f = fixture(t), clock = fakeClock(), chosen = task(f, 'after-normalized-rewrite');
    const d = dependencies(f, index => index === 0 ? empty() : candidate(chosen, 1), {
      now: clock.hooks.now,
      async sleep(delay) {
        clock.value += delay;
        fs.writeFileSync(f.profileFile, JSON.stringify({
          roles: f.profile.roles, artifactRoots: f.profile.artifactRoots,
          storage: f.profile.storage, projectId: f.profile.projectId, schemaVersion: 1,
        }, null, 2) + '\n');
      },
    });
    const r = await invoke(f, d, ['role', 'next', '--wait-ms', '3000']);
    assert.equal(r.exitCode, 0, r.output);
    assert.equal(r.value.task.id, chosen.id, 'Equivalent normalized profile content remains usable.');
    assert.equal(d.calls.contexts.length, 2);
    assertSafe(f, d, subprocesses);
  }
});

test('role next wait: failures never retry and only the final result writes details', async t => {
  const subprocesses = guardSubprocesses(t);
  for (const failAt of [0, 1]) {
    const f = fixture(t), clock = fakeClock();
    const d = dependencies(f, index => {
      assert.deepEqual(f.detailNames(), []);
      if (index === failAt) throw new ShiftError('NOT_INITIALIZED', 'Fixture observation is unavailable.');
      return empty();
    }, clock.hooks);
    const r = await invoke(f, d, ['role', 'next', '--wait-ms', '5000']);
    assert.equal(r.exitCode, 1, r.output);
    assert.equal(r.value.error.code, 'NOT_INITIALIZED', r.output);
    assert.equal(d.calls.contexts.length, failAt + 1);
    assert.equal(clock.sleeps.length, failAt);
    assert.deepEqual(f.detailNames(), []);
    assertSafe(f, d, subprocesses);
  }

  const f = fixture(t), clock = fakeClock();
  const chosen = task(f, 'final-full-detail', {
    title: ('Long \u{1f30d} title "quoted" \\ path. ').repeat(150),
    comments: Array.from({ length: 5 }, (_, index) => ({
      id: 'question-' + index, kind: 'question', resolved: false, readBy: [], text: 'Inspect this original question ' + index,
    })),
    acceptance: { criterion: { type: 'manual', description: 'The complete original acceptance. '.repeat(150) } },
  });
  const original = structuredClone(chosen);
  const d = dependencies(f, index => {
    assert.deepEqual(f.detailNames(), [], 'No intermediate observation may write a details record.');
    assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')).sort(), ['profile.json']);
    assert.ok(index <= 2);
    return index < 2 ? empty(index) : candidate(chosen, 2);
  }, {
    now: clock.hooks.now,
    async sleep(delay) {
      assert.deepEqual(f.detailNames(), [], 'Local pauses must not write metadata.');
      assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')).sort(), ['profile.json']);
      clock.sleeps.push(delay);
      clock.value += delay;
    },
  });
  const r = await invoke(f, d, ['role', 'next', '--wait-ms', '5000']);
  assert.equal(r.exitCode, 0, r.output);
  assert.equal(r.value.asOf, at(2));
  assert.equal(r.value.task.id, chosen.id);
  assert.equal(r.value.shortened, true);
  assert.equal(Object.hasOwn(r.value.task, 'acceptance'), false);
  assert.deepEqual(clock.sleeps, [1000, 1000]);
  assert.equal(d.calls.contexts.length, 3);
  assert.equal(f.detailNames().length, 1);
  assert.match(r.value.detail, /^details:[0-9a-f-]{36}$/);
  const detail = JSON.parse(fs.readFileSync(path.join(f.details, r.value.detail.slice(8) + '.json'), 'utf8'));
  assert.equal(detail.kind, 'role-next');
  assert.equal(detail.asOf, at(2));
  assert.equal(detail.task.title, chosen.title);
  assert.deepEqual(detail.task.acceptance, chosen.acceptance);
  assert.deepEqual(detail.task.comments, chosen.comments);
  assert.deepEqual(chosen, original);
  assertSafe(f, d, subprocesses);
});
