import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { openStore } from '../src/store.mjs';
import { readDetailPage } from '../src/format.mjs';
import { readBrief } from '../src/brief.mjs';
import { readChanges } from '../src/changes.mjs';
import { readBlockers } from '../src/blockers.mjs';
import { assignmentExpiryMs, holdsResource, roleJoinClaimInput } from '../src/roles.mjs';

const [a, b, c] = ['Alpha', 'Beta', 'Reviewer'].map(name => ({ name, sessionUuid: randomUUID() }));
const max = Number.MAX_SAFE_INTEGER;
const run = { runId: 'original', resourceId: 'station', instance: { processId: 37 } };
const handoff = { reason: 'Reviewed', nextAction: 'Continue' };
const observed = state => ({ ...run, state });
const wait = (state, release = false) => ({ run, inspection: observed(state), release, nextAction: 'Inspect' });

function exchange(profile, data) {
  const client = createSqliteClient(taskStoreOptions(profile));
  try {
    return data ? client.call('import', { data: structuredClone(data) }) : client.call('export');
  } finally { client.close(); }
}

function inspect(profile, read, input, who = a) {
  return read(profile, input, who, createExecutionContext(), value => Buffer.byteLength(JSON.stringify(value)) < 1792);
}

function fixture(t, data, options = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'fr-')));
  const profile = initializeProject(root, { id: 'fr' });
  if (data) assert.ok(exchange(profile, data).imported);
  const s = openStore({ ...taskStoreOptions(profile), initialize: !data,
    authorize: () => true, verifyEvidence: () => true, verifyInspection: () => true, ...options });
  t.after(() => { s.close(); rmSync(root, { recursive: true, force: true }); });
  const get = (id = 'job') => s.getTask(id);
  const fence = (actor = a, id = 'job') => {
    const task = get(id);
    return { actor, requestId: randomUUID(), expectedRevision: task.revision,
      assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration,
      expectedRenewalNumber: task.assignment?.renewalNumber };
  };
  const make = (extra = {}, id = 'job') => s.createTask({ id, title: id, acceptance: 'proof',
    nextAction: 'Initial', ...extra }, { actor: a, requestId: randomUUID() });
  return { s, root, profile, get, fence, make, snapshot: () => exchange(profile),
    brief: () => inspect(profile, readBrief, { task: 'job' }),
    blockers: (id = 'job') => inspect(profile, readBlockers, { task: id }) };
}

function held(t, state, options) {
  const f = fixture(t, undefined, options);
  f.make({ resource: 'station' });
  f.s.claimTask('job', {}, f.fence());
  if (state) f.s.waitTask('job', wait(state), f.fence());
  return f;
}

function refused(f, op, input, ctx, code) {
  const before = f.snapshot();
  assert.throws(() => f.s[op]('job', input, ctx), { code });
  assert.equal(f.s.getRequest(ctx.requestId), null);
  assert.deepEqual(f.snapshot(), before);
}

for (const state of ['running', 'unknown']) {
  test('FR-01 explicit unnamed reopen preserves ' + state + ' custody and successor fences', t => {
    const data = held(t, state).snapshot(), task = data.tasks[0].task;
    if (state === 'unknown') delete task.assignment.id;
    else task.assignment.id = null;
    const f = fixture(t, data, { authorize: ({ actor }) => actor.name !== 'Beta' });
    const { s, fence, get } = f;
    refused(f, 'resumeTask', { inspection: observed('completed') }, fence(), 'STALE_ASSIGNMENT');
    s.cancelTask('job', { reason: 'Withdrawn' }, fence(c));
    const input = { reason: 'Inspect' }, ctx = fence(c);
    refused(f, 'reopenTask', input, fence(b), 'NOT_AUTHORIZED');
    for (const extra of [{ assignmentId: undefined }, { assignmentId: 'null' }, { assignmentGeneration: 0 }])
      refused(f, 'reopenTask', input, { ...ctx, ...extra }, 'STALE_ASSIGNMENT');
    const before = s.events().items.length;
    s.reopenTask('job', input, ctx);
    s.reopenTask('job', input, ctx);
    assert.equal(s.events().items.length, before + 1);
    assert.equal(get().assignment, null);
    assert.equal(get().assignmentGeneration, task.assignmentGeneration + 1);
    assert.deepEqual(get().run, task.run);
    f.make({ resource: 'station' }, 'other');
    assert.throws(() => s.claimTask('other', {}, fence(c, 'other')), { code: 'RESOURCE_BUSY' });
    const first = fence(c), second = fence();
    s.claimTask('job', {}, first);
    refused(f, 'claimTask', {}, second, 'REVISION_CONFLICT');
    s.resumeTask('job', { inspection: observed('completed') }, fence(c));
    s.releaseTask('job', handoff, fence(c));
    s.claimTask('other', {}, fence(c, 'other'));
    assert.equal(get().run.runId, run.runId);
    assert.equal(s.events().items.filter(e => e.action === 'launch').length, 0);
  });
}

test('FR-02 invalid written calendar and offset never establish live or expired authority', t => {
  for (const expiresAt of ['2026-02-31Z', '2026.02.29', '02-31-2026', '04/31/2026',
    '2099-02-31Z', '29 Feb 2100 12:00 GMT', '2026/02/28 11:00 GMT+2460',
    '29 Feb 2024 12:30 +0160', '2026-01-02T03:04:05+24:00', '00']) {
    assert.ok(Number.isNaN(assignmentExpiryMs({ expiresAt })), expiresAt);
    assert.ok(holdsResource({ state: 'waiting', assignment: { expiresAt } }, Date.now()));
  }
  for (const expiresAt of ['2024-02-29Z', '2024.02.29', '02-29-2024', 'Thu, 29 Feb 2024 23:15 -0230'])
    assert.equal(assignmentExpiryMs({ expiresAt }), Date.parse(expiresAt));
  const data = held(t).snapshot();
  data.tasks[0].task.assignment.expiresAt = '2099-02-31Z';
  const f = fixture(t, data);
  refused(f, 'renewTask', { progress: 'x', evidence: 'y' }, f.fence(), 'ASSIGNMENT_EXPIRY_UNKNOWN');
  refused(f, 'takeoverTask', handoff, f.fence(b), 'ASSIGNMENT_NOT_EXPIRED');
  f.make({ resource: 'station' }, 'other');
  assert.equal(f.s.nextTask({ actor: b, includeExpired: true }), null);
});

test('FR-03 malformed current and former holders do not become actors or disable independent reads', t => {
  const source = held(t);
  source.s.renewTask('job', { progress: 'Work', evidence: 'Proof' }, source.fence());
  const data = source.snapshot();
  for (const id of [null, 42, [a.sessionUuid], {}, 'invalid', undefined]) {
    const owner = data.tasks[0].task.assignment.holder;
    if (id === undefined) delete owner.sessionUuid;
    else owner.sessionUuid = id;
    const f = fixture(t, data);
    f.make({}, 'other');
    assert.equal(f.s.nextTask({ actor: b }).id, 'other');
    assert.equal(f.brief().assignment, 'unknown');
    for (const read of [readBrief, readChanges, readBlockers]) assert.ok(inspect(f.profile, read, { me: true }).ok);
    const { point } = inspect(f.profile, readChanges, {});
    f.s.cancelTask('job', { reason: 'End' }, f.fence(c));
    assert.equal(f.brief().progress.status, 'incomplete');
    const change = inspect(f.profile, readChanges, { after: point }).items[0].events[0];
    assert.equal(change.handoffGap, true);
    assert.equal(change.previousHolder, undefined);
  }
});

test('FR-04 author return retains Beta independently from the decision, after receipt expiry and import', t => {
  let now = Date.now() - 26 * 3600000;
  const f = fixture(t, undefined, { now: () => now }), { s, fence } = f;
  f.make({ acceptance: { criterion: 'proof', requiresAuthorAcceptance: true } });
  s.claimTask('job', {}, fence());
  s.renewTask('job', { progress: 'Alpha', evidence: 'Proof A' }, fence());
  s.transferTask('job', { to: b, reason: 'Continue' }, fence());
  s.renewTask('job', { progress: 'Beta', evidence: 'Proof B' }, fence(b));
  s.finishTask('job', { verification: { ref: 'review' } }, fence(b));
  const previous = f.get(), intent = { decision: 'rejected', evidence: 'Decision' }, ctx = fence(c);
  const { point } = inspect(f.profile, readChanges, { me: true }, b);
  s.recordAuthorAcceptance('job', intent, ctx);
  s.recordAuthorAcceptance('job', intent, ctx);
  const events = s.events().items.filter(e => e.action === 'author_acceptance');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].details.previousAssignment, previous.assignment);
  assert.equal(events[0].details.previousNextAction, previous.nextAction);
  assert.equal(events[0].details.evidence, 'Decision');
  const personal = inspect(f.profile, readChanges, { me: true, after: point }, b);
  assert.equal(personal.holderGap, undefined);
  assert.equal(personal.items[0].events[0].handoff.evidence, 'Proof B');
  refused(f, 'recordAuthorAcceptance', intent, { ...ctx, requestId: randomUUID() }, 'REVISION_CONFLICT');
  now += 26 * 3600000;
  const data = f.snapshot();
  const copy = fixture(t, data);
  assert.throws(() => copy.s.getRequest(ctx.requestId), { code: 'ALREADY_COMMITTED' });
  assert.throws(() => copy.s.recordAuthorAcceptance('job', intent, ctx), { code: 'ALREADY_COMMITTED' });
  assert.equal(copy.s.events().items.filter(e => e.action === 'author_acceptance').length, 1);
  copy.s.claimTask('job', {}, copy.fence(c));
  const { progress } = copy.brief();
  assert.equal(progress.by, b.sessionUuid);
  assert.equal(progress.at, previous.assignment.renewedAt);
  assert.equal(progress.text, 'Beta');
  assert.equal(progress.evidence, 'Proof B');
  delete data.events.at(-1).details.previousAssignment;
  assert.equal(fixture(t, data).brief().progress.status, 'incomplete');
});

test('FR-05 replacement inside an already drained block invalidates all scoped points and pages', t => {
  const f = fixture(t);
  f.make({ role: 'desk' });
  const first = f.snapshot();
  for (let i = 0; i < 65; i++) f.s.commentTask('job', { text: 'Note ' + i }, f.fence());
  const original = f.snapshot(), fork = structuredClone(original);
  fork.events[2].id = randomUUID();
  const root = join(f.root, 'branch');
  function install(data) {
    rmSync(root, { force: true, recursive: true });
    mkdirSync(root);
    const profile = initializeProject(root, { id: 'fr' });
    assert.ok(exchange(profile, data).imported);
    return input => inspect(profile, readChanges, input);
  }
  const scopes = [{}, { task: 'job' }, { role: 'desk' }, { me: true }, { role: 'absent' }];
  const seed = install(first);
  const points = scopes.map(scope => seed(scope).point);
  const read = install(original);
  const checks = scopes.map((scope, i) => {
    let output = read({ ...scope, after: points[i] }), boundary;
    const initial = output.page;
    assert.ok(initial);
    while (output.page) {
      const current = output.page;
      output = read({ ...scope, page: current });
      if (output.scanned?.[0] === 66) boundary = current;
    }
    assert.ok(boundary && output.point);
    return [{ after: output.point }, { page: initial }, { page: boundary }].map(input => ({ ...scope, ...input }));
  }).flat();
  const changed = install(fork);
  for (const input of checks) assert.throws(() => changed(input), { code: 'CHANGES_HISTORY' });
  const restored = install(original);
  for (const input of checks) assert.ok(restored(input).ok);
});

test('FR-06 the displaced plan belongs to a different tenure than the prior checkpoint', t => {
  let now = Date.now() - 3 * 3600000;
  const { s, fence, make, brief } = fixture(t, undefined, { now: () => now });
  make();
  s.claimTask('job', {}, fence());
  s.renewTask('job', { progress: 'Work A', evidence: 'Proof A' }, fence());
  s.transferTask('job', { to: b, reason: 'Prepare' }, fence());
  const nextAction = 'Plan "Ð"';
  s.editTask('job', { nextAction }, fence(b));
  now += 2 * 3600000;
  s.takeoverTask('job', handoff, fence(c));
  const result = brief();
  assert.equal(result.progress.by, a.sessionUuid);
  assert.equal(result.progress.previousNextAction, nextAction);
  assert.equal(result.progress.previousPlanSource.holder, b.sessionUuid);
  assert.equal(result.progress.previousPlanSource.event, s.events().items.at(-1).seq);
  assert.equal(result.nextAction, handoff.nextAction);
});

for (const label of ['External', 'reconciliation_required', 'operation_failed']) {
  test('FR-07 resolving ' + label + ' restores only the system gate after a release', t => {
    const { s, get, fence, make } = held(t);
    s.waitTask('job', wait('unknown', true), fence());
    s.editTask('job', { blocker: label }, fence(c));
    const prior = get();
    assert.throws(() => s.claimTask('job', {}, fence(b)), { code: 'TASK_BLOCKED' });
    s.editTask('job', { blocker: null, reason: 'External condition resolved' }, fence(c));
    assert.deepEqual(get().run, prior.run);
    assert.equal(get().blocker, 'reconciliation_required');
    assert.equal(get().blockerOrigin, undefined);
    assert.equal(get().state, 'blocked');
    s.claimTask('job', {}, fence(b));
    make({ resource: 'station' }, 'other');
    assert.throws(() => s.claimTask('other', {}, fence(a, 'other')), { code: 'RESOURCE_BUSY' });
    assert.throws(() => s.resumeTask('job', { inspection: { ...observed('completed'), runId: 'other' } },
      fence(b)), { code: 'RUN_MISMATCH' });
    s.resumeTask('job', { inspection: observed('completed') }, fence(b));
    s.releaseTask('job', handoff, fence(b));
    s.claimTask('other', {}, fence(a, 'other'));
    assert.equal(get().run.instance.processId, 37);
  });
}

for (const dependencies of ['wrong', ['missing'], ['child'], [42], {}]) {
  test('FR-08 damaged prerequisite does not prevent an independent assignment ' + JSON.stringify(dependencies), t => {
    const seed = fixture(t);
    seed.make({ role: 'desk', priority: 0 });
    seed.make({ role: 'desk', dependencies: ['job'] }, 'child');
    seed.make({ role: 'desk', priority: 4 }, 'independent');
    const data = seed.snapshot();
    data.tasks.find(row => row.task.id === 'job').task.dependencies = dependencies;
    const f = fixture(t, data);
    assert.ok(f.brief().ok);
    assert.match(f.blockers().counts, /Incomplete/);
    assert.ok(f.blockers('independent').ok);
    assert.equal(f.s.nextTask({ actor: a }).id, 'independent');
    assert.equal(f.s.getRoleContext(['desk'], { actor: a }).candidates[0].task.id, 'independent');
    refused(f, 'claimTask', {}, f.fence(), 'DEPENDENCY_BLOCKED');
    f.s.claimTask('independent', {}, f.fence(a, 'independent'));
    assert.equal(f.get('independent').assignment.holder.sessionUuid, a.sessionUuid);
  });
}

test('FR-09 repeated prerequisites count once for both impact and relief', t => {
  const seed = fixture(t);
  seed.make({}, 'first');
  seed.make({}, 'second');
  seed.make({ dependencies: ['first'] });
  seed.make({ dependencies: ['job'] }, 'child');
  assert.throws(() => seed.s.editTask('job', { dependencies: ['first', 'first'] }, seed.fence()), { code: 'INVALID_INPUT' });
  const data = seed.snapshot();
  const deps = data.tasks.find(row => row.task.id === 'job').task.dependencies;
  deps.push('first');
  for (const expected of [1, 0]) {
    const f = fixture(t, data);
    for (const [id, count] of [['job', 1], ['child', 2]]) {
      const row = f.blockers(id).items.find(row => row.id === 'first');
      assert.deepEqual([row.affected, row.relieved], [count, expected]);
    }
    deps.push('second');
  }
});

function raise(data, revision) {
  const event = data.events.at(-1);
  data.tasks[0].task.revision = event.afterRevision = revision;
  event.beforeRevision = revision - 1;
  data.receipts.find(row => row.eventSeq === event.seq).revision = revision;
  return data;
}

test('FR-10 admission and neutral mutations reserve custody and terminal revisions', t => {
  const source = held(t).snapshot();
  for (let left = 0; left <= 4; left++) {
    const f = fixture(t, raise(structuredClone(source), max - left));
    const ctx = f.fence();
    if (left < 3) {
      refused(f, 'waitTask', wait('running'), ctx, 'REVISION_EXHAUSTED');
      continue;
    }
    const race = f.fence();
    f.s.waitTask('job', wait('running'), ctx);
    f.s.waitTask('job', wait('running'), ctx);
    refused(f, 'commentTask', { text: 'old' }, race, 'REVISION_CONFLICT');
    if (left === 4) f.s.commentTask('job', { text: 'note' }, f.fence());
    refused(f, 'commentTask', { text: 'extra' }, f.fence(), 'REVISION_EXHAUSTED');
    refused(f, 'resumeTask', { inspection: observed('unknown') }, f.fence(), 'REVISION_EXHAUSTED');
    refused(f, 'cancelTask', { reason: 'defer' }, f.fence(), 'REVISION_EXHAUSTED');
    f.s.resumeTask('job', { inspection: observed('completed') }, f.fence());
    f.s.releaseTask('job', handoff, f.fence());
    assert.equal(f.get().revision, max);
    assert.equal(f.get().assignment, null);
  }
});

test('FR-10 expired final successor requires verified settlement, not another reassignment', t => {
  let now = Date.now() + 2 * 3600000;
  const f = fixture(t, raise(held(t, 'unknown').snapshot(), max - 2), { now: () => now });
  f.s.takeoverTask('job', handoff, f.fence(b));
  assert.equal(f.get().revision, max - 1);
  now += 2 * 3600000;
  assert.equal(f.s.nextTask({ actor: c, includeExpired: true }), null);
  refused(f, 'takeoverTask', handoff, f.fence(c), 'REVISION_EXHAUSTED');
  refused(f, 'releaseTask', handoff, f.fence(c), 'REVISION_EXHAUSTED');
  f.s.releaseTask('job', handoff, f.fence(c), { releaseInspection: observed('failed') });
  assert.equal(f.get().revision, max);
  assert.equal(f.get().run.state, 'failed');
  assert.equal(f.get().assignment, null);
});

test('FR-11 only a writable idle continuation is advertised and it preserves the lease', t => {
  const source = held(t).snapshot();
  for (const id of [null, undefined, 'null', 'named', 'exhausted']) {
    const data = structuredClone(source);
    if (id === undefined) delete data.tasks[0].task.assignment.id;
    else data.tasks[0].task.assignment.id = id;
    if (id === 'exhausted') raise(data, max);
    const f = fixture(t, data);
    const action = f.blockers().items[0].action;
    const writable = id === 'null' || id === 'named';
    assert.equal(action === 'Store continuation', writable, id);
    if (!writable) continue;
    const before = f.get();
    f.s.claimTask('job', roleJoinClaimInput(), f.fence());
    assert.deepEqual(f.get().assignment, before.assignment);
    assert.equal(f.get().run, null);
  }
});


test('RR-01 validate the entire zone before accepting the normalized timestamp', () => {
  for (const expiresAt of ['-000000-01-02', '0001-01-01 10:00 GMT+0059']) {
    assert.ok(Number.isNaN(assignmentExpiryMs({ expiresAt })), expiresAt);
  }
  for (const zone of ['GMT+0060,', 'GMT+0060 (a) (b)', 'GMT-2500 (a) (b)', 'GMT+24:00 (a (b))',
    'GMT+2360, (a)', 'GMT+12:99 (x)', 'GMT+060', 'GMT+0060 (unfinished', 'GMT+0060 (x),',
    'GMT+0059 (x) -0030', 'GMT+0059 GMT+0100', 'GMT+99', 'Z extra', 'UTC+2401']) {
    for (const prefix of ['2020-01-10', '2099.01.10', '01/10/2099', '10 Jan 2020']) {
      const expiresAt = prefix + ' 10:00 ' + zone;
      assert.ok(Number.isNaN(assignmentExpiryMs({ expiresAt })), expiresAt);
      assert.ok(holdsResource({ state: 'waiting', assignment: { expiresAt } }, Date.now()));
    }
  }
  for (const expiresAt of ['0001-01-01T00:00:00+01:00', '2020-01-10 10:00 GMT+0059,', '2020-01-10 10:00 GMT+0059 (a) (b)',
    '2099-01-10 10:00 GMT-0330 (first (nested))', '2020-01-10T10:00:00.123+23:59',
    'Thu, 29 Feb 2024 23:15 -0230', '2024/02/29 12:00:00 GMT']) {
    assert.ok(Number.isFinite(Date.parse(expiresAt)), expiresAt);
    assert.equal(assignmentExpiryMs({ expiresAt }), Date.parse(expiresAt), expiresAt);
  }
});

for (const state of [undefined, 'unknown']) {
  test('RR-01 a decorated bad offset grants no assignment or resource rights, run ' + state, t => {
    const seed = held(t, state);
    seed.make({ resource: 'station' }, 'dependent');
    const data = seed.snapshot();
    for (const expiresAt of ['2020-01-10 10:00 GMT+0060,', '2099-01-10 10:00 GMT-2500 (a) (b)']) {
      data.tasks.find(row => row.task.id === 'job').task.assignment.expiresAt = expiresAt;
      const f = fixture(t, data);
      assert.equal(f.brief().assignment, 'unknown');
      assert.equal(f.s.nextTask({ actor: b, includeExpired: true }), null);
      refused(f, 'takeoverTask', handoff, f.fence(b), 'ASSIGNMENT_NOT_EXPIRED');
      refused(f, 'renewTask', { progress: 'No', evidence: 'Denied' }, f.fence(), 'ASSIGNMENT_EXPIRY_UNKNOWN');
      refused(f, 'claimTask', { continueExisting: true }, f.fence(), 'ASSIGNMENT_EXPIRY_UNKNOWN');
      const other = f.fence(b, 'dependent');
      assert.throws(() => f.s.claimTask('dependent', {}, other), { code: 'RESOURCE_BUSY' });
      assert.equal(f.s.getRequest(other.requestId), null);
      assert.deepEqual(f.get().run, seed.get().run);
      f.s.cancelTask('job', { reason: 'Administrative review' }, f.fence(c));
      assert.equal(f.get().state, 'cancelled');
    }
  });
}

for (const state of ['running', 'unknown']) {
  test('RR-02 invalid prerequisites keep direct and nested resource warnings for ' + state, t => {
    const seed = fixture(t);
    seed.make({ resource: 'station' }, 'occupied');
    seed.s.claimTask('occupied', {}, seed.fence(a, 'occupied'));
    seed.s.waitTask('occupied', wait(state, true), seed.fence(a, 'occupied'));
    seed.make({ resource: 'station' });
    seed.make({ dependencies: ['job'] }, 'outer');
    seed.make({}, 'other');
    const data = seed.snapshot();
    for (const bad of ['bad', [null], {}, ['outer', null, 'outer']]) {
      data.tasks.find(row => row.task.id === 'job').task.dependencies = bad;
      data.tasks.find(row => row.task.id === 'outer').task.dependencies = [null, 'job', 'job'];
      const f = fixture(t, data);
      for (const [id, path] of [['job', ['job', 'occupied']], ['outer', ['outer', 'job', 'occupied']]]) {
        const result = f.blockers(id);
        assert.match(result.counts, /Incomplete/);
        assert.equal(result.noRestart.task, 'occupied');
        assert.equal(result.noRestart.id, 'original');
        assert.equal(result.noRestart.state, state);
        assert.deepEqual(result.noRestart.path, path);
        assert.ok(result.items.every(x => x.affected == null && x.relieved == null));
      }
      assert.equal(inspect(f.profile, readBlockers, {}).noRestart.id, 'original');
      refused(f, 'claimTask', {}, f.fence(b), 'DEPENDENCY_BLOCKED');
      f.s.claimTask('other', {}, f.fence(b, 'other'));
      assert.deepEqual(f.get('occupied').run, seed.get('occupied').run);
    }
  });
}

test('RR-02 a free resource adds no invented operation to a broken graph', t => {
  const seed = fixture(t);
  seed.make({ resource: 'station' });
  const data = seed.snapshot();
  data.tasks[0].task.dependencies = ['ghost', 3];
  const f = fixture(t, data);
  assert.match(f.blockers().counts, /Incomplete/);
  assert.equal(f.blockers().noRestart, undefined);
  refused(f, 'claimTask', {}, f.fence(), 'DEPENDENCY_BLOCKED');
});

test('RR-03 newest task events retain the displaced plan before and after the page boundary', t => {
  let now = Date.now() - 3 * 3600000;
  const seed = fixture(t, undefined, { now: () => now });
  seed.make({ nextAction: 'Original' });
  seed.s.claimTask('job', {}, seed.fence());
  const { s, fence } = seed;
  for (let i = 3; i < 1000; i++) {
    s.editTask('job', { title: 'Update ' + i }, fence(a));
  }
  assert.equal(seed.brief().progress.previousNextAction, undefined);
  now += 2 * 3600000;
  s.takeoverTask('job', handoff, fence(b));
  const check = () => {
    const result = seed.brief();
    assert.equal(result.progress.previousNextAction, 'Original');
    assert.equal(result.progress.previousPlanSource.event, 1000);
    assert.equal(result.progress.previousPlanSource.holder, a.sessionUuid);
    assert.equal(result.nextAction, 'Continue');
    return result.progress;
  };
  check();
  s.commentTask('job', { text: 'After' }, fence(c));
  check();
  s.renewTask('job', { progress: 'Checkpoint', evidence: 'Proof' }, fence(b));
  assert.equal(check().by, b.sessionUuid);
  assert.equal(check().evidence, 'Proof');
  const latest = s.events({ taskId: 'job', beforeSeq: null, limit: 1 });
  assert.equal(latest.nextSeq, 1001);
  assert.equal(latest.hasMore, true);
  assert.equal(s.events({ taskId: 'job', beforeSeq: latest.nextSeq, limit: 1 }).items[0].seq, 1000);
  assert.equal(s.events({ taskId: 'job', afterSeq: 999, limit: 1 }).items[0].seq, 1000);
  for (const input of [{ beforeSeq: null }, { taskId: 'job', beforeSeq: 0 },
    { taskId: 'job', beforeSeq: 2, afterSeq: 1 }]) assert.throws(() => s.events(input), { code: 'INVALID_INPUT' });
});

test('BB-04 pending runs lead every brief selection before settled runs across pages', t => {
  const past = Date.now() - 3 * 3600_000;
  const { s, profile, make, fence, snapshot } = fixture(t, null, { now: () => past });
  const long = 'z' + 'ø'.repeat(199);
  const rows = [
    ['a', 'completed', 1], ['b', 'failed', 1], ['c', 'completed', 1], ['d', 'completed', 1],
    [long, 'unknown', 4], ['y', 'running', 3], ['x', null, 3]
  ];
  for (const [id, state, priority] of rows) {
    const resource = 'res-' + id[0];
    const op = { runId: id === long ? '◆'.repeat(200) : 'op-' + id, resourceId: resource };
    make({ role: 'desk', priority, resource }, id);
    s.claimTask(id, {}, fence(a, id));
    s.waitTask(id, { run: op, nextAction: 'Inspect' }, fence(a, id));
    if (state) s.resumeTask(id, { inspection: { ...op, state } }, fence(a, id));
  }
  const initial = snapshot();
  for (const scope of [{}, { me: true }, { role: 'desk' }, { takeovers: true }]) {
    const page = cursor => inspect(profile, readBrief, { ...scope, ...cursor }, scope.takeovers ? b : a);
    const first = page({});
    assert.equal(first.items[0].run.pending, true);
    assert.ok(first.nextOffset > 0);
    const items = [...first.items];
    for (let offset = first.nextOffset; offset != null;) {
      const next = page({ offset, snapshot: first.snapshot });
      assert.equal(next.snapshot, first.snapshot);
      assert.ok(next.nextOffset == null || next.nextOffset > offset);
      items.push(...next.items);
      offset = next.nextOffset;
    }
    const settled = scope.takeovers ? ['a', 'c', 'd'] : ['a', 'c', 'd', 'b'];
    assert.deepEqual(items.map(i => i.id), ['x', 'y', long, ...settled]);
    assert.deepEqual(items.map(i => i.run.pending), [true, true, true, ...settled.map(() => false)]);
    assert.equal(items[2].run.id, '◆'.repeat(200));
    for (const item of items.slice(0, 3)) assert.match(item.run.action, /No restart/);
  }
  assert.deepEqual(snapshot(), initial);
  const { snapshot: token, nextOffset: offset } = inspect(profile, readBrief, {});
  s.resumeTask('x', { inspection: { runId: 'op-x', resourceId: 'res-x', state: 'completed' } }, fence(a, 'x'));
  assert.throws(() => inspect(profile, readBrief, { offset, snapshot: token }), { code: 'BRIEF_STALE' });
});

test('BB-04 a single oversized run keeps its warning and a complete, pageable identity', t => {
  const { profile, s, make, fence, snapshot } = fixture(t);
  const id = '◆'.repeat(200), runId = 'Ｅ'.repeat(200);
  make({}, id);
  s.claimTask(id, {}, fence(a, id));
  s.waitTask(id, { run: { runId }, nextAction: 'Inspect' }, fence(a, id));
  make({}, 'other');
  const before = snapshot();
  const read = input => readBrief(profile, input, a, createExecutionContext(),
    page => Buffer.byteLength(JSON.stringify({ text: JSON.stringify(page) })) < 1792);
  const first = read({});
  assert.equal(first.shown, 1);
  assert.equal(first.nextOffset, 1);
  const [row] = first.items;
  assert.equal(row.run.pending, true);
  assert.match(row.run.action, /No restart/);
  let offset = 0, body = '';
  do {
    const part = readDetailPage(profile, row.detail, { offset });
    body += part.chunk;
    offset = part.nextOffset;
  } while (offset != null);
  const full = JSON.parse(body);
  assert.equal(full.id, id);
  assert.equal(full.run.id, runId);
  assert.equal(full.run.pending, true);
  const last = read({ offset: first.nextOffset, snapshot: first.snapshot });
  assert.deepEqual(last.items.map(i => i.id), ['other']);
  assert.equal(last.nextOffset, null);
  assert.deepEqual(snapshot(), before);
});
