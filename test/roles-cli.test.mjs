import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { openStore, readRoleContext } from '../src/store.mjs';
import { beadsOptions } from './support/beads.mjs';
import { formatBounded } from '../src/format.mjs';
import { snapshotSqliteTree, assertSqliteReadOnlyTree, snapshotSqliteAuthority } from './support/sqlite-readonly.mjs';

function currentSetupTask(store, receipt) {
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.id, receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function renewalFences(receipt) {
  assert.equal(receipt.ok, true, JSON.stringify(receipt));
  assert.ok(Number.isSafeInteger(receipt.revision) && receipt.revision > 0);
  assert.equal(typeof receipt.result.assignmentId, 'string');
  assert.ok(Number.isSafeInteger(receipt.result.assignmentGeneration));
  return ['--revision', String(receipt.revision), '--assignment', receipt.result.assignmentId,
    '--generation', String(receipt.result.assignmentGeneration)];
}

function fixture(t, roles = [
  { id: 'normal', criticality: 'normal', capacity: 1 },
  { id: 'critical', criticality: 'critical', capacity: 1 },
], { initialize = true } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-roles-cli-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = initializeProject(root, { id: 'roles-cli-project', ...beadsOptions() });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const configure = (patch) => {
    const current = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    const next = { ...current, ...patch, policy: { ...current.policy, ...(patch.policy || {}) } };
    fs.writeFileSync(profileFile, JSON.stringify(next));
  };
  configure({ roles });
  const actor = { id: randomUUID(), name: 'Initial worker' };
  const second = { id: randomUUID(), name: 'New worker' };
  const coordinator = { id: randomUUID(), name: 'Coordinator' };
  // The native helper independently guards commit deadlines with the real clock.
  // Keep the controlled fixture clock ahead of wall time; advance it only explicitly.
  let now = 2000000000000;
  const factory = (options) => openStore({ ...options, now: () => now, leaseMs: 1000 });
  if (initialize) factory({ ...profile, initialize: true }).close();
  const readFactory = (options, ids, filters) => readRoleContext({ ...options, now: () => now, leaseMs: 1000 }, ids, filters);
  const call = async (args, who = actor, extra = {}) => {
    const result = await runCLI(args, { cwd: root,
      env: who ? { NOMERA_SHIFT_SESSION_ID: who.id, NOMERA_SHIFT_AGENT: who.name } : {},
      openStore: factory, readRoleContext: readFactory, ...extra });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  const create = (id, role, priority = 2) => call(['task', 'create', '--id', id,
    '--title', id, '--acceptance', 'Review the fixture output', '--role', role,
    '--priority', String(priority), '--next', 'Inspect the existing fixture task']);
  const receipt = requestId => {
    const reader = factory({ ...profile, readOnly: true });
    try { return reader.getRequest(requestId); }
    finally { reader.close(); }
  };
  return { root, profile, actor, second, coordinator, configure, call, create, receipt,
    advance: (milliseconds) => { now += milliseconds; } };
}

// CLI task projections intentionally publish their complete detail payload.
// Admit only the returned payloads and their verified advisory indexes; every
// pre-existing path and every other new path stays under the SQLite read guard.
function assertRoleReadFiles(before, f, observations) {
  const after = snapshotSqliteTree(f.root);
  const oldPaths = new Set(before.map(row => row.path));
  const directories = new Set(['.nomera-shift/details', '.nomera-shift/details-index', '.nomera-shift/details-index/sha256-v1']);
  const outputs = new Set(directories);
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  const indexDirectory = path.join(f.root, '.nomera-shift', 'details-index', 'sha256-v1');
  const indexes = fs.existsSync(indexDirectory) ? fs.readdirSync(indexDirectory).map(name => ({
    relative: '.nomera-shift/details-index/sha256-v1/' + name,
    record: JSON.parse(fs.readFileSync(path.join(indexDirectory, name), 'utf8')),
  })) : [];
  for (const { result, task } of observations) {
    assert.equal(result.ok, true);
    assert.equal(result.kind, 'role-next');
    assert.match(result.detail, /^details:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const id = result.detail.slice(8);
    const relative = '.nomera-shift/details/' + id + '.json';
    const bytes = fs.readFileSync(path.join(f.root, relative));
    const payload = JSON.parse(bytes);
    assert.equal(payload.ok, true);
    assert.equal(payload.kind, 'role-next');
    assert.equal(payload.asOf, result.asOf);
    assert.deepEqual(payload.roleContext, result.roleContext);
    const { selectionReason, ...storedTask } = payload.task;
    assert.deepEqual(storedTask, task, 'The detail preserves the complete observed task.');
    assert.deepEqual(selectionReason, result.task.selectionReason);
    outputs.add(relative);
    const matches = indexes.filter(({ record }) => record.detailId === id
      && record.payloadSha256 === sha(bytes) && record.bytes === bytes.length);
    assert.ok(matches.length <= 1, 'At most one advisory index identifies this returned payload.');
    for (const { relative: indexPath, record } of matches) {
      const { recordDigest, ...unsigned } = record;
      assert.equal(record.schemaVersion, 1);
      assert.equal(record.kind, 'shift-detail-content-index');
      assert.match(record.scopeSha256, /^[0-9a-f]{64}$/);
      assert.equal(recordDigest, sha(JSON.stringify(unsigned)));
      outputs.add(indexPath);
    }
  }
  for (const row of after) {
    if (directories.has(row.path)) assert.equal(row.type, 'directory');
  }
  // The verified detail publications also create this native retention lock.
  // Existing metadata and every other path retain the original read-only guard.
  const retention = '.nomera-shift/details-retention.sqlite';
  if (observations.length > 0 && !oldPaths.has(retention)) {
    const stat = fs.lstatSync(path.join(f.root, retention));
    assert.ok(stat.isFile() && !stat.isSymbolicLink(),
      'Returned detail publications create only a plain retention metadata file.');
    outputs.add(retention);
  }
  assertSqliteReadOnlyTree(before, after.filter(row => oldPaths.has(row.path) || !outputs.has(row.path)),
    { root: f.root, dbPath: f.profile.dbPath });
}

test('ordinary role commands admit 65536 UTF-8 argv bytes and reject more before selection or claim', async t => {
  const f = fixture(t);
  assert.equal((await f.call(['task', 'create', '--id', 'input-budget',
    '--title', 'input-budget', '--acceptance', 'Review the fixture output', '--role', 'critical',
    '--priority', '2', '--next', 'Inspect the existing fixture task', '--project', f.root])).ok, true);
  const size = args => args.reduce((n, arg) => n + Buffer.byteLength(arg, 'utf8') + 1, 0);
  const actor = ['--agent-id', f.actor.id, '--agent', 'Work 😀', '--project', f.root];
  const requestId = randomUUID();
  let calls = 0;
  const unexpected = () => { calls++; assert.fail('Oversized input reached the Store.'); };
  const refuse = async args => {
    assert.equal(size(args), 65537);
    assert.ok(args.reduce((n, arg) => n + arg.length + 1, 0) < 65536);
    const result = await f.call(args, null, { readRoleContext: unexpected, openStore: unexpected });
    assert.equal(result.exitCode, 1);
    assert.equal(result.error.code, 'ARGUMENT_TOO_LARGE');
    assert.equal(calls, 0);
  };
  const before = snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId);
  for (const [action, flag, digit] of [['list', '--limit', '1'], ['next', '--wait-ms', '1'],
    ['join', '--generation', '0']]) {
    const args = ['role', action, ...actor, ...(action === 'join' ? ['--request-id', requestId] : []), flag, digit];
    args[args.length - 1] = '0'.repeat(65536 - size(args)) + digit;
    assert.equal(size(args), 65536);
    await refuse([...args.slice(0, -1), '0' + args.at(-1)]);
    assert.deepEqual(snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId), before);
    const accepted = await f.call(args, null);
    assert.equal(accepted.exitCode, 0, JSON.stringify(accepted));
    if (action === 'next') assert.equal(accepted.task.id, 'input-budget');
    if (action === 'join') {
      assert.equal(accepted.taskId, 'input-budget');
      const current = (await f.call(['task', 'show', accepted.taskId, '--project', f.root])).task;
      assert.equal(current.assignment.holderId, f.actor.id,
        'Observe the current claim effect separately from the original short receipt.');
      assert.equal(current.assignment.id, accepted.result.assignmentId);
      assert.equal(current.revision, accepted.revision);
    }
  }
});

test('fresh CLI selects a critical eligible role and preserves an already occupied role', async (t) => {
  const f = fixture(t);
  assert.equal((await f.create('normal-one', 'normal', 0)).ok, true);
  assert.equal((await f.create('critical-one', 'critical', 4)).ok, true);
  const next = await f.call(['role', 'next']);
  assert.equal(next.task.id, 'critical-one');
  assert.equal(next.task.selectionReason.roleId, 'critical');
  const joined = await f.call(['role', 'join', '--request-id', 'join-critical']);
  assert.equal(joined.ok, true);
  assert.equal(joined.taskId, 'critical-one');
  const held = (await f.call(['task', 'show', joined.taskId])).task;
  assert.equal(held.assignment.holderId, f.actor.id, 'Observe the current assignment effect, not a historical task snapshot.');
  assert.equal(held.assignment.id, joined.result.assignmentId);
  assert.equal(held.revision, joined.revision);
  assert.equal(joined.selection.criticality, 'critical');
  assert.equal(joined.selection.scope, 'project');
  assert.equal((await f.create('critical-two', 'critical', 0)).ok, true);
  const secondNext = await f.call(['role', 'next'], f.second);
  assert.equal(secondNext.task.id, 'normal-one');
  const criticalOnly = await f.call(['role', 'next', '--role', 'critical'], f.second);
  assert.equal(criticalOnly.task, null);
  const show = await f.call(['role', 'show', 'critical'], f.second);
  assert.equal(show.roles[0].status, 'covered');
  assert.equal(show.roles[0].holders[0].sessionUuid, f.actor.id);
});

test('role join replays its historical claim before selection and distinguishes a plain claim', async (t) => {
  const f = fixture(t);
  await f.create('first-task', 'critical');
  await f.create('second-task', 'normal');
  const first = await f.call(['role', 'join', '--request-id', 'join-once']);
  const continued = await f.call(['role', 'join', '--request-id', 'join-continue']);
  assert.equal(continued.ok, true, JSON.stringify(continued));
  const firstReceipt = f.receipt('join-once');
  assert.equal(firstReceipt.result.target.id, first.taskId);
  assert.deepEqual(first.result, firstReceipt.result.result);
  assert.equal(continued.taskId, first.taskId);
  assert.equal(continued.result.assignmentId, first.result.assignmentId);
  f.configure({ policy: { coordinatorSessionUuids: [f.coordinator.id.toUpperCase()] } });
  const transferred = await f.call(['task', 'reassign', first.taskId,
    '--to-agent-id', f.second.id, '--to-agent', f.second.name, '--reason', 'Fixture transfer',
    '--request-id', 'transfer-first'], f.coordinator);
  assert.equal(transferred.ok, true);
  const replay = await f.call(['role', 'join', '--request-id', 'join-once']);
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(Object.hasOwn(replay, 'selection'), false);
  assert.equal(replay.taskId, first.taskId);
  assert.equal(replay.result.assignmentId, first.result.assignmentId);
  assert.equal(replay.revision, firstReceipt.result.revision);
  assert.equal(replay.eventSeq, firstReceipt.result.eventSeq);
  assert.deepEqual(replay.result, firstReceipt.result.result);
  assert.deepEqual(f.receipt('join-once'), firstReceipt);
  assert.equal((await f.call(['task', 'show', 'second-task'])).task.assignment, null);
  const plain = await f.call(['task', 'claim', 'second-task', '--request-id', 'plain-claim']);
  assert.equal(plain.ok, true);
  const collision = await f.call(['role', 'join', '--request-id', 'plain-claim']);
  assert.equal(collision.ok, false);
  assert.equal(collision.error.code, 'REQUEST_ID_REUSED');
  const invalidFilter = await f.call(['role', 'join', '--role', 'normal', '--request-id', 'join-once']);
  assert.equal(invalidFilter.error.code, 'OPTION_UNKNOWN');
});

test('public task next distinguishes an ordinary claim from a required takeover without claiming either', async t => {
  const f = fixture(t);
  f.configure({ policy: { allowExpiredAssignmentTakeover: true } });
  const call = (args, who) => f.call([...args, '--project', f.root], who);
  const created = await call(['task', 'create', '--id', 'offer', '--title', 'Offer',
    '--acceptance', 'Check the selected action', '--role', 'critical']);
  assert.equal(created.ok, true, JSON.stringify(created));
  const inspect = async (expected, task) => {
    const before = snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId);
    const offered = await call(['task', 'next'], f.second);
    assert.equal(offered.ok, true, JSON.stringify(offered));
    assert.equal(offered.task.id, task.id);
    assert.equal(offered.task.revision, task.revision);
    assert.deepEqual(offered.task.assignment, task.assignment);
    assert.match(offered.task.selectionReason, expected);
    assert.deepEqual(snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId), before);
  };
  const createdView = await call(['task', 'show', 'offer']);
  assert.equal(createdView.ok, true, JSON.stringify(createdView));
  await inspect(/; claim_required$/, createdView.task);
  const claimed = await call(['task', 'claim', 'offer']);
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  const claimedView = await call(['task', 'show', 'offer']);
  assert.equal(claimedView.ok, true, JSON.stringify(claimedView));
  f.advance(1001);
  await inspect(/; takeover_required$/, claimedView.task);
});

test('public task next exposes expired assignments only to a profile-authorized identity', async (t) => {
  const f = fixture(t);
  await f.create('expired-task', 'critical');
  const claimed = await f.call(['task', 'claim', 'expired-task', '--request-id', 'claim-expiring']);
  f.advance(1001);
  // Takeover is on by default; the hidden case is an explicit profile false.
  f.configure({ policy: { allowExpiredAssignmentTakeover: false } });
  assert.equal((await f.call(['task', 'next'], f.second)).task, null);
  f.configure({ policy: { allowExpiredAssignmentTakeover: true } });
  assert.equal((await f.call(['task', 'next'], null)).task, null);
  const offered = await f.call(['task', 'next'], f.second);
  assert.equal(offered.task.id, 'expired-task');
  const joined = await f.call(['role', 'join', '--request-id', 'join-expired'], f.second);
  assert.equal(joined.taskId, 'expired-task');
  assert.equal(joined.result.assignmentGeneration, 2);
  const oldRenew = await f.call(['task', 'renew', 'expired-task',
    ...renewalFences(claimed),
    '--renewal-number', String(claimed.result.renewalNumber),
    '--progress', 'Old holder observation', '--evidence', 'fixture:old',
    '--request-id', 'old-renew']);
  assert.equal(oldRenew.ok, false);
});

test('renew and privileged reassignment keep request replay and previous-holder fencing', async (t) => {
  const f = fixture(t);
  await f.create('lease-task', 'critical');
  const claimed = await f.call(['task', 'claim', 'lease-task', '--request-id', 'claim-lease']);
  f.advance(250);
  const renewArgs = ['task', 'renew', 'lease-task', '--progress', 'Reviewed the fixture',
    ...renewalFences(claimed),
    '--renewal-number', String(claimed.result.renewalNumber),
    '--evidence', 'fixture:proof-1', '--request-id', 'renew-once'];
  const renewed = await f.call(renewArgs);
  assert.equal(renewed.ok, true, JSON.stringify(renewed));
  assert.equal(renewed.result.assignmentId, claimed.result.assignmentId);
  const renewalReceipt = f.receipt('renew-once');
  assert.equal(renewed.revision, claimed.revision, 'An eventless renewal retains the task revision.');
  assert.equal(renewed.eventSeq, null);
  assert.equal(renewed.result.renewalNumber, claimed.result.renewalNumber + 1);
  assert.deepEqual(renewed.result, renewalReceipt.result.result);
  f.advance(250);
  const renewalReplay = await f.call(renewArgs);
  assert.equal(renewalReplay.replayed, true);
  assert.equal(renewalReplay.revision, renewed.revision);
  assert.equal(renewalReplay.eventSeq, null);
  assert.deepEqual(renewalReplay.result, renewalReceipt.result.result);
  assert.deepEqual(f.receipt('renew-once'), renewalReceipt);
  const changedRenewal = await f.call(['task', 'renew', 'lease-task',
    ...renewalFences(claimed),
    '--renewal-number', String(claimed.result.renewalNumber),
    '--progress', 'Different observation', '--evidence', 'fixture:proof-1', '--request-id', 'renew-once']);
  assert.equal(changedRenewal.error.code, 'REQUEST_ID_CONFLICT');
  const reassignArgs = ['task', 'reassign', 'lease-task', '--to-agent-id', f.second.id,
    '--to-agent', f.second.name, '--reason', 'A higher-priority project assignment',
    '--request-id', 'reassign-once'];
  const denied = await f.call(reassignArgs, f.coordinator);
  assert.equal(denied.ok, false);
  assert.equal((await f.call(['task', 'show', 'lease-task'])).task.assignment.holderId, f.actor.id);
  f.configure({ policy: { coordinatorSessionUuids: [f.coordinator.id.toUpperCase()] } });
  const reassigned = await f.call(reassignArgs, f.coordinator);
  assert.equal(reassigned.ok, true);
  const reassignedTask = (await f.call(['task', 'show', reassigned.taskId])).task;
  assert.equal(reassignedTask.assignment.holderId, f.second.id, 'The current effect is separate from the original receipt.');
  assert.equal(reassignedTask.assignment.id, reassigned.result.assignmentId);
  assert.equal(reassignedTask.revision, reassigned.revision);
  assert.equal(reassigned.result.assignmentGeneration, 2);
  const reassignmentReceipt = f.receipt('reassign-once');
  const reassignmentReplay = await f.call(reassignArgs, f.coordinator);
  assert.equal(reassignmentReplay.replayed, true);
  assert.equal(reassignmentReplay.result.assignmentId, reassigned.result.assignmentId);
  assert.equal(reassignmentReplay.revision, reassignmentReceipt.result.revision);
  assert.equal(reassignmentReplay.eventSeq, reassignmentReceipt.result.eventSeq);
  assert.deepEqual(reassignmentReplay.result, reassignmentReceipt.result.result);
  assert.deepEqual(f.receipt('reassign-once'), reassignmentReceipt);
  const old = await f.call(['task', 'renew', 'lease-task', '--progress', 'Late progress',
    ...renewalFences(reassigned),
    '--renewal-number', String(reassigned.result.renewalNumber),
    '--evidence', 'fixture:late', '--request-id', 'late-renew']);
  assert.equal(old.ok, false);
});

test('role pages expose omissions and do not initialize a helper for absent registry', async (t) => {
  const f = fixture(t, Array.from({ length: 20 }, (_, i) => ({
    id: 'role-' + i, title: 'Role ' + i + ' Ø'.repeat(30), criticality: 'normal', capacity: 1,
  })));
  assert.equal((await f.create('page-task', 'role-0')).ok, true);
  const page = await f.call(['role', 'list', '--limit', '20']);
  assert.equal(page.ok, true);
  assert.equal(page.total, 20);
  assert.ok(page.shown > 0 && page.omitted > 0);
  assert.equal(page.roles.length, page.shown);
  assert.equal(page.nextOffset, page.shown);
  const next = await f.call(['role', 'list', '--offset', String(page.nextOffset), '--limit', '20']);
  assert.equal(next.offset, page.nextOffset);
  assert.notEqual(next.roles[0].id, page.roles[0].id);
  f.configure({ roles: [] });
  const noStore = () => { throw new Error('Empty role reads must not initialize a store'); };
  const empty = await f.call(['role', 'list'], null, { openStore: noStore });
  assert.equal(empty.ok, true);
  assert.equal(empty.configured, false);
  const noRole = await f.call(['role', 'next'], null, { openStore: noStore });
  assert.equal(noRole.configured, false);
  const missing = fixture(t, undefined, { initialize: false });
  assert.equal(fs.existsSync(missing.profile.dbPath), false);
  const unavailable = await missing.call(['role', 'list'], null, { openStore: noStore });
  assert.equal(unavailable.ok, false);
  assert.notEqual(unavailable.error.code, 'INTERNAL_ERROR');
  assert.equal(fs.existsSync(missing.profile.dbPath), false);
});

test('selection metadata survives bounded task projection without inventing historical selection', () => {
  const task = { id: 'selection-fixture', title: 'Selection fixture', revision: 2,
    state: 'in_progress', role: 'critical', assignment: null, assignmentGeneration: 1, comments: [] };
  const selection = { roleId: 'critical', criticality: 'critical', scope: 'project',
    action: 'claim', reason: 'Uncovered critical role has eligible work' };
  const writeDetail = () => 'details:selection-fixture';
  const fresh = JSON.parse(formatBounded({ ok: true, kind: 'role-assignment', task, selection }, { writeDetail }));
  assert.deepEqual(fresh.selection, selection);
  const historical = JSON.parse(formatBounded({ ok: true, kind: 'role-assignment', task, replayed: true }, { writeDetail }));
  assert.equal(Object.hasOwn(historical, 'selection'), false);
  assert.match(historical.note, /Committed request/);
  const long = formatBounded({ ok: true, task, selection: { ...selection, reason: 'Long reason '.repeat(1000) } }, { writeDetail });
  assert.ok(Buffer.byteLength(long, 'utf8') <= 2048);
  const bounded = JSON.parse(long);
  assert.equal(bounded.selection.detailRef, 'details:selection-fixture');
  assert.equal(bounded.selection.jsonPointer, '/selection');
});

test('CLI role discovery retains a role present only in the durable policy', async t => {
  const chiefRole = { id: 'shift-chief-architect', capacity: 1, criticality: 'critical' };
  const durableRole = { id: 'durable-cli-only', capacity: 1, criticality: 'high' };
  const f = fixture(t, [chiefRole]);
  const actor = { sessionUuid: f.actor.id, name: f.actor.name };
  const nextActor = { sessionUuid: f.second.id, name: f.second.name };
  const context = (who, task) => ({ actor: who, requestId: randomUUID(),
    ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration } : {}) });
  const store = openStore({ ...f.profile, now: () => 2000000000000, leaseMs: 1000,
    rolePolicyAuthority: { roleIds: [chiefRole.id] }, authorize: () => true });
  try {
    let chief = currentSetupTask(store, store.createTask({ id: 'durable-cli-chief', role: chiefRole.id,
      title: 'Actual held Chief', acceptance: 'Keep the held assignment.' }, context(actor)));
    chief = currentSetupTask(store, store.claimTask(chief.id, {}, context(actor, chief)));
    const policyRequestId = randomUUID();
    store.updateRolePolicy({ upsert: [chiefRole, durableRole] },
      { actor, requestId: policyRequestId, expectedPolicyRevision: null });
    const policy = store.getRolePolicy(), policyReceipt = store.getRequest(policyRequestId);
    assert.equal(policy.header.revision, 1);
    assert.equal(policy.roles.find(role => role.id === durableRole.id).capacity, 1);
    const profileBytes = fs.readFileSync(path.join(f.root, '.nomera-shift', 'profile.json'));
    assert.equal(JSON.parse(profileBytes).roles.some(role => role.id === durableRole.id), false);
    const available = currentSetupTask(store, store.createTask({ id: 'durable-cli-work', role: durableRole.id,
      title: 'Independent stored-role work', acceptance: 'Preserve the catalogue.' }, context(actor)));
    const candidate = store.getRoleContext([durableRole.id], { actor: nextActor }).candidates
      .find(value => value.roleId === durableRole.id).task;
    assert.equal(candidate.id, available.id);
    assert.equal(candidate.assignment, null);
    const before = { data: snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId),
      files: snapshotSqliteTree(f.root) };
    // The critical Chief is first; page the second role without detail compaction.
    const listed = await f.call(['role', 'list', '--offset', '1', '--limit', '1'], f.second);
    const shown = await f.call(['role', 'show', durableRole.id], f.second);
    const advice = await f.call(['role', 'next'], f.second);
    assert.deepEqual(snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId), before.data);
    assertRoleReadFiles(before.files, f, [{ result: advice, task: available }]);
    const claimContext = context(nextActor, candidate);
    const admittedReceipt = store.claimTask(candidate.id, {}, claimContext);
    assert.deepEqual(admittedReceipt.target, { kind: 'task', id: candidate.id });
    const admitted = store.getTask(candidate.id);
    assert.equal(admitted.id, candidate.id);
    assert.equal(admitted.revision, admittedReceipt.revision);
    assert.equal(admitted.assignment.holder.sessionUuid, nextActor.sessionUuid);
    assert.equal(admitted.assignment.id, admittedReceipt.result.assignmentId);
    assert.deepEqual(store.getRequest(claimContext.requestId).result, admittedReceipt);
    assert.deepEqual(store.getTask(chief.id), chief);
    assert.deepEqual(store.getRolePolicy(), policy);
    assert.deepEqual(store.getRequest(policyRequestId), policyReceipt);
    assert.deepEqual(fs.readFileSync(path.join(f.root, '.nomera-shift', 'profile.json')), profileBytes);
    const listedRole = listed.roles?.find(role => role.id === durableRole.id);
    const shownRole = shown.roles?.find(role => role.id === durableRole.id);
    t.diagnostic(JSON.stringify({ fixture: 'CLI durable-only role', storedRole: durableRole.id,
      storeCandidate: candidate.id, listCapacity: listedRole?.capacity ?? null,
      showCapacity: shownRole?.capacity ?? null, publicAdvice: advice.task?.id ?? null,
      actualClaim: admitted.id }));
    assert.equal(listed.exitCode, 0);
    assert.equal(listedRole?.capacity, 1);
    assert.equal(listedRole.criticality, 'high');
    assert.equal(shown.exitCode, 0);
    assert.equal(shownRole?.capacity, 1);
    assert.equal(shownRole.status, 'vacant');
    assert.equal(advice.exitCode, 0);
    assert.equal(advice.task?.id, candidate.id);
  } finally { store.close(); }
});

test('CLI explicit role selection excludes a more critical durable candidate', async t => {
  const chiefRole = { id: 'shift-chief-architect', capacity: 1, criticality: 'critical' };
  const chosenRole = { id: 'chosen', capacity: 1, criticality: 'normal' };
  const urgentRole = { id: 'urgent', capacity: 1, criticality: 'critical' };
  const f = fixture(t, [chiefRole, chosenRole]);
  const actor = { sessionUuid: f.actor.id, name: f.actor.name };
  const nextActor = { sessionUuid: f.second.id, name: f.second.name };
  const context = (who, task) => ({ actor: who, requestId: randomUUID(),
    ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration } : {}) });
  const store = openStore({ ...f.profile, now: () => 2000000000000, leaseMs: 1000,
    rolePolicyAuthority: { roleIds: [chiefRole.id] }, authorize: () => true });
  try {
    let chief = currentSetupTask(store, store.createTask({ id: 'choice-chief', role: chiefRole.id,
      title: 'Actual held Chief', acceptance: 'Keep the held assignment.' }, context(actor)));
    chief = currentSetupTask(store, store.claimTask(chief.id, {}, context(actor, chief)));
    store.updateRolePolicy({ upsert: [chiefRole, chosenRole, urgentRole] },
      { actor, requestId: randomUUID(), expectedPolicyRevision: null });
    const policy = store.getRolePolicy();
    assert.equal(policy.header.revision, 1);
    assert.equal(policy.roles.find(role => role.id === urgentRole.id).criticality, 'critical');
    const profileBytes = fs.readFileSync(path.join(f.root, '.nomera-shift', 'profile.json'));
    assert.equal(JSON.parse(profileBytes).roles.some(role => role.id === urgentRole.id), false);
    const chosen = currentSetupTask(store, store.createTask({ id: 'chosen-work', role: chosenRole.id,
      title: 'Explicitly chosen work', acceptance: 'Keep the requested role.' }, context(actor)));
    const urgent = currentSetupTask(store, store.createTask({ id: 'urgent-work', role: urgentRole.id,
      title: 'More critical independent work', acceptance: 'Keep the other task available.' }, context(actor)));
    const candidates = store.getRoleContext([chosenRole.id, urgentRole.id], { actor: nextActor }).candidates;
    assert.equal(candidates.find(value => value.roleId === chosenRole.id).task.id, chosen.id);
    assert.equal(candidates.find(value => value.roleId === urgentRole.id).task.id, urgent.id);
    assert.ok(candidates.every(value => value.task.assignment === null));
    const before = { data: snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId),
      files: snapshotSqliteTree(f.root) };
    const unrestricted = await f.call(['role', 'next'], f.second);
    const selected = await f.call(['role', 'next', '--role', chosenRole.id], f.second);
    assert.deepEqual(snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId), before.data);
    assertRoleReadFiles(before.files, f, [
      { result: unrestricted, task: urgent }, { result: selected, task: chosen },
    ]);
    assert.deepEqual(store.getTask(chief.id), chief);
    assert.deepEqual(store.getRolePolicy(), policy);
    assert.deepEqual(fs.readFileSync(path.join(f.root, '.nomera-shift', 'profile.json')), profileBytes);
    assert.equal(unrestricted.exitCode, 0);
    assert.equal(unrestricted.task?.id, urgent.id);
    assert.equal(selected.exitCode, 0);
    assert.equal(selected.task?.id, chosen.id);
    assert.equal(selected.task.selectionReason.roleId, chosenRole.id);
    assert.equal(selected.roleContext.criticality, 'normal');
  } finally { store.close(); }
});

test('CLI role list snapshot survives wall-time lease expiry while coverage updates', async t => {
  const f = fixture(t);
  assert.equal((await f.create('snapshot-lease', 'critical')).ok, true);
  const claimed = await f.call(['task', 'claim', 'snapshot-lease', '--request-id', 'snapshot-claim']);
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  const before = snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId);
  const first = await f.call(['role', 'list', '--limit', '1']);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.match(first.snapshot, /^[0-9a-f]{64}$/);
  assert.deepEqual(first.roles.map(role => role.id), ['critical']);
  assert.equal(first.roles[0].status, 'covered');
  assert.equal(first.nextOffset, 1);

  f.advance(1001);
  const second = await f.call(['role', 'list', '--offset', String(first.nextOffset),
    '--limit', '1', '--snapshot', first.snapshot.toUpperCase()]);
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.snapshot, first.snapshot);
  assert.notEqual(second.observedAt, first.observedAt);
  assert.deepEqual(second.roles.map(role => role.id), ['normal']);
  assert.equal(second.nextOffset, null);
  const refreshed = await f.call(['role', 'list', '--limit', '1', '--snapshot', first.snapshot]);
  assert.equal(refreshed.ok, true, JSON.stringify(refreshed));
  assert.equal(refreshed.snapshot, first.snapshot);
  assert.equal(refreshed.roles[0].status, 'stale');
  assert.deepEqual(snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId), before);
});

test('standard team is opt-in and changes only the role catalogue and reviewer roles', async t => {
  const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'team-init-')));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const plain = path.join(parent, 'plain'), team = path.join(parent, 'team');
  for (const root of [plain, team]) fs.mkdirSync(root);
  async function call(root, ...args) {
    const { output, exitCode } = await runCLI([...args, '--project', root], { cwd: root, env: {} });
    assert.ok(Buffer.byteLength(output) <= 2048);
    const value = JSON.parse(output);
    assert.equal(exitCode === 0, value.ok);
    return value;
  }
  const profile = root => JSON.parse(fs.readFileSync(path.join(root, '.nomera-shift', 'profile.json'), 'utf8'));
  const init = ['init', '--id', 'studio'];
  assert.ok((await call(plain, '--help')).usage.some(line => line.includes('--team standard')));
  for (const args of [['--team', 'other'], ['--source-only', '--team', 'standard']]) {
    assert.equal((await call(team, ...init, ...args)).ok, false);
    assert.deepEqual(fs.readdirSync(team), []);
  }
  assert.equal((await call(plain, ...init)).ok, true);
  assert.equal((await call(team, ...init, '--team', 'standard')).ok, true);
  const { roles, ...settings } = profile(team);
  const base = profile(plain);
  assert.deepEqual(settings, { ...base, acceptance: { ...base.acceptance, manualReviewerRoleIds: ['reviewer'] } });
  assert.deepEqual((await call(plain, 'role', 'list')).roles, []);
  assert.deepEqual(roles.map(role => role.id), ['coordinator', 'developer', 'reviewer', 'tester', 'integrator', 'auditor']);
  const list = await call(team, 'role', 'list');
  assert.equal(list.total, 6);
  assert.equal((await call(team, 'task', 'list')).total, 0);
  for (const { id, title, instructions } of roles) {
    const view = await call(team, 'role', 'show', id);
    assert.ok(instructions.length > 0);
    assert.equal(view.roles[0].title, title);
    const interval = { coordinator: 1_800_000, auditor: 3_600_000 }[id];
    assert.equal(view.roles[0].confirmationIntervalMs, interval);
    assert.equal(view.roles[0].instructions, instructions);
    assert.deepEqual(view.roles[0].holders, []);
  }
  const original = profile(plain);
  assert.equal((await call(plain, ...init, '--team', 'standard')).error.code, 'PROJECT_ALREADY_INITIALIZED');
  assert.deepEqual(profile(plain), original);
});

test('standard team accepts manual work only through a separate live reviewer', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'team-review-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const session = name => ({ NOMERA_SHIFT_SESSION_ID: randomUUID(), NOMERA_SHIFT_AGENT: name });
  const developer = session('developer'), reviewer = session('reviewer'), outsider = session('outsider');
  async function call(env, ...args) {
    const { output } = await runCLI([...args, '--project', root], { cwd: root, env });
    assert.ok(Buffer.byteLength(output) <= 2048);
    return JSON.parse(output);
  }
  const ok = async (...args) => { const value = await call(...args); assert.equal(value.ok, true, JSON.stringify(value)); return value; };
  const refused = async (pattern, ...args) => {
    const { ok: accepted, error } = await call(...args);
    assert.equal(accepted, false);
    assert.equal(error.code, 'NOT_AUTHORIZED');
    assert.match(error.message, pattern);
  };
  const create = (id, role) => ok(developer, 'task', 'create', '--id', id, '--title', id, '--acceptance', 'Looks right', '--role', role);
  const review = id => ['task', 'review', id, '--decision', 'accepted', '--artifact', 'note.md', '--reason', 'Checked'];

  await ok({}, 'init', '--id', 'studio', '--team', 'standard');
  fs.writeFileSync(path.join(root, 'note.md'), 'Checked\n');
  await create('title', 'developer');
  await create('seat', 'reviewer');
  await refused(/known holder/, reviewer, ...review('title'));
  await ok(developer, 'task', 'claim', 'title');
  await refused(/task holder cannot review/, developer, ...review('title'));
  await refused(/Claim a task in a role/, outsider, ...review('title'));
  await ok(reviewer, 'task', 'claim', 'seat');
  await refused(/Claim a task in a role/, outsider, ...review('title'));
  await refused(/task holder cannot review/, reviewer, ...review('seat'));

  let { reviewRef } = (await ok(reviewer, ...review('title'))).result;
  assert.match(reviewRef, /^review:/);
  // The seat must last until finish. Its next holder has to review again.
  const seat = (await ok(reviewer, 'task', 'show', 'seat')).task;
  await ok(reviewer, 'task', 'release', 'seat', '--reason', 'Shift over', '--next', 'Next reviewer',
    '--revision', String(seat.revision), '--assignment', seat.assignment.id, '--generation', String(seat.generation));
  await refused(/Request a fresh review/, developer, 'task', 'finish', 'title', '--evidence', reviewRef);
  const successor = session('successor');
  await ok(successor, 'task', 'claim', 'seat');
  await refused(/Request a fresh review/, developer, 'task', 'finish', 'title', '--evidence', reviewRef);
  ({ reviewRef } = (await ok(successor, ...review('title'))).result);
  await ok(developer, 'task', 'finish', 'title', '--evidence', reviewRef);
  assert.equal((await ok(developer, 'task', 'show', 'title')).task.state, 'completed');
});

test('a project without reviewer roles explains how to admit a reviewer', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'plain-review-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { NOMERA_SHIFT_SESSION_ID: randomUUID(), NOMERA_SHIFT_AGENT: 'worker' };
  const call = async (...args) => JSON.parse((await runCLI([...args, '--project', root], { cwd: root, env })).output);
  assert.equal((await call('init', '--id', 'plain')).ok, true);
  fs.writeFileSync(path.join(root, 'note.md'), 'Checked\n');
  assert.equal((await call('task', 'create', '--id', 'title', '--title', 'Title', '--acceptance', 'Looks right')).ok, true);
  assert.equal((await call('task', 'claim', 'title')).ok, true);
  const { error } = await call('task', 'review', 'title', '--decision', 'accepted', '--artifact', 'note.md', '--reason', 'Checked');
  assert.equal(error.code, 'NOT_AUTHORIZED');
  assert.match(error.message, /manualReviewerRoleIds/);
});
