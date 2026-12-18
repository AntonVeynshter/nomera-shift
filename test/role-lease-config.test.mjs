import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { openStore, readRoleContext } from '../src/store.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { runCLI } from '../src/cli.mjs';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { validateRoleRegistry, summarizeRoles } from '../src/roles.mjs';

const START = 2_000_000_000_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
const DATE_MAX = 8_640_000_000_000_000;
const CHIEF = 'lease-policy-maintainer';
const ORGANIZER = 'scheduled-organizer';
const WORKER = 'ordinary-worker';
const person = name => ({ sessionUuid: randomUUID(), name });
const context = (actor, task, extra = {}) => ({
  actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}), ...extra,
});
function currentTask(store, receipt) {
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}
function fixture(t, { leaseMs = HOUR, durable = true, organizerLeaseMs = 2 * HOUR,
  confirmationIntervalMs, wire = false } = {}) {
  const root = mkdtempSync(join(process.env.NOMERA_SHIFT_TEST_TMP_ROOT || tmpdir(), 'shift-role-lease-'));
  const handles = [], taskIds = [], cleanup = [];
  const initialRoles = [{ id: CHIEF }, { id: ORGANIZER, leaseMs: organizerLeaseMs,
    ...(confirmationIntervalMs === undefined ? {} : { confirmationIntervalMs }) }, { id: WORKER }];
  const profile = wire ? initializeProject(root, { id: 'role-lease-config' }) : null;
  if (profile) {
    const file = join(root, '.nomera-shift', 'profile.json');
    const data = JSON.parse(readFileSync(file, 'utf8'));
    data.roles = initialRoles;
    data.policy = { ...data.policy, rolePolicyAuthorityRoleIds: [CHIEF] };
    writeFileSync(file, JSON.stringify(data) + '\n');
  }
  let now = START;
  if (wire) t.mock.method(Date, 'now', () => now);
  const coordinator = person('Actual policy maintainer');
  const options = {
    dbPath: profile?.dbPath ?? join(root, 'authority.sqlite'), projectId: 'role-lease-config', leaseMs,
    now: () => now, authorize: () => true,
    rolePolicies: { [CHIEF]: { capacity: 1 }, [ORGANIZER]: { capacity: 1, leaseMs: organizerLeaseMs },
      [WORKER]: { capacity: 1 } },
    rolePolicyAuthority: { roleIds: [CHIEF] },
  };
  const open = extra => {
    const store = openStore({ ...options, ...extra });
    handles.push(store);
    return store;
  };
  t.after(async () => {
    const failures = [];
    for (const close of cleanup.reverse()) try { await close(); } catch (error) { failures.push(error); }
    for (const handle of handles.reverse()) try { handle.close(); } catch (error) { failures.push(error); }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Role-lease fixture cleanup failed.');
  });
  const store = open({ initialize: true });
  const create = (role, actor = coordinator) => {
    const task = currentTask(store, store.createTask({
      id: 'lease-task-' + randomUUID(), title: 'Role-specific confirmation deadline', role,
      acceptance: 'Use the current role lease without rewriting an existing confirmation.',
    }, context(actor)));
    taskIds.push(task.id);
    return task;
  };
  const claim = (task, actor) => currentTask(store, store.claimTask(task.id, {}, context(actor, task)));
  const update = upsert => store.updateRolePolicy({ upsert }, {
    actor: coordinator, requestId: randomUUID(), expectedPolicyRevision: store.getRolePolicy().header?.revision ?? null,
  });
  if (durable) {
    claim(create(CHIEF), coordinator);
    update(initialRoles);
  }
  const callerOpen = nativeOptions => {
    const handle = openStore({ ...nativeOptions, now: () => now });
    handles.push(handle);
    return handle;
  };
  const callerRoleRead = (nativeOptions, ids, filters) =>
    readRoleContext({ ...nativeOptions, now: () => now }, ids, filters);
  return { store, open, create, claim, update, coordinator, taskIds, root, cleanup, callerOpen, callerRoleRead,
    now: () => now, setClock(value) { now = value; } };
}
function expires(task) { return Date.parse(task.assignment.expiresAt); }
function facts(f) {
  return { policy: f.store.getRolePolicy(), tasks: f.taskIds.map(id => f.store.getTask(id)),
    events: f.store.events({ limit: 1000 }).items };
}

test('role lease configuration preserves positive safe integers and leaves omitted defaults optional', () => {
  const input = [{ id: ORGANIZER, leaseMs: 2 * HOUR }, { id: WORKER }];
  const before = structuredClone(input);
  const roles = validateRoleRegistry(input);
  assert.equal(roles[0].leaseMs, 2 * HOUR);
  assert.equal(Object.hasOwn(roles[1], 'leaseMs'), false);
  assert.deepEqual(input, before);
  for (const leaseMs of [1, Number.MAX_SAFE_INTEGER]) {
    assert.equal(validateRoleRegistry([{ id: ORGANIZER, leaseMs }])[0].leaseMs, leaseMs);
  }
});

test('role lease configuration rejects invalid supplied durations at their exact field', () => {
  for (const leaseMs of [0, -1, 1.5, NaN, Infinity, -Infinity, '7200000', null, false, {}, [],
    Number.MAX_SAFE_INTEGER + 1, 7200000n]) {
    assert.throws(() => validateRoleRegistry([{ id: ORGANIZER, leaseMs }]),
      error => error?.code === 'INVALID_ROLE_REGISTRY' && error.details?.field === 'roles[0].leaseMs',
      'Reject invalid leaseMs: ' + String(leaseMs));
  }
});

test('durable native role creation and updates retain the lease across independent SQLite opens', t => {
  const f = fixture(t);
  const byId = store => new Map(store.getRolePolicy().roles.map(role => [role.id, role]));
  assert.equal(byId(f.store).get(ORGANIZER).leaseMs, 2 * HOUR);
  assert.equal(Object.hasOwn(byId(f.store).get(WORKER), 'leaseMs'), false);
  f.update([{ id: ORGANIZER, leaseMs: 3 * HOUR }]);
  assert.equal(byId(f.open()).get(ORGANIZER).leaseMs, 3 * HOUR);
  f.update([{ id: ORGANIZER }]);
  assert.equal(Object.hasOwn(byId(f.open()).get(ORGANIZER), 'leaseMs'), false);
});

test('two-hour and default roles become available at their own exact confirmation deadlines', t => {
  const f = fixture(t), first = person('Original worker'), second = person('Next worker');
  const long = f.claim(f.create(ORGANIZER, first), first);
  const normal = f.claim(f.create(WORKER, first), first);
  const waitingLong = f.create(ORGANIZER, second), waitingNormal = f.create(WORKER, second);
  assert.equal(expires(long), START + 2 * HOUR);
  assert.equal(expires(normal), START + HOUR);
  f.setClock(START + HOUR - 1);
  for (const task of [waitingLong, waitingNormal]) {
    assert.throws(() => f.claim(task, second), { code: 'ROLE_BUSY' });
  }
  f.setClock(START + HOUR);
  assert.equal(expires(f.claim(waitingNormal, second)), START + 2 * HOUR);
  assert.throws(() => f.claim(waitingLong, second), { code: 'ROLE_BUSY' });
  f.setClock(START + 2 * HOUR - 1);
  assert.throws(() => f.claim(waitingLong, second), { code: 'ROLE_BUSY' });
  f.setClock(START + 2 * HOUR);
  assert.equal(expires(f.claim(waitingLong, second)), START + 4 * HOUR);
});

for (const durable of [false, true]) {
  test(`${durable ? 'durable' : 'legacy'} role overrides preserve a nonstandard Store fallback`, t => {
    const fallback = HOUR + HOUR / 2;
    const f = fixture(t, { leaseMs: fallback, durable }), actor = person('Configured holder');
    assert.equal(expires(f.claim(f.create(ORGANIZER, actor), actor)), START + 2 * HOUR);
    assert.equal(expires(f.claim(f.create(WORKER, actor), actor)), START + fallback);
    assert.equal(expires(f.claim(f.create(null, actor), actor)), START + fallback);
  });
}

test('policy edits leave existing confirmations intact and each renewal uses the current role setting', t => {
  const f = fixture(t), actor = person('Scheduled confirmer');
  const created = f.create(ORGANIZER, actor), claimRequest = context(actor, created);
  const claimReceipt = f.store.claimTask(created.id, {}, claimRequest);
  let held = currentTask(f.store, claimReceipt);
  f.setClock(START + HOUR / 4);
  f.update([{ id: ORGANIZER, leaseMs: 3 * HOUR }]);
  assert.deepEqual(f.store.getTask(held.id), held, 'Changing policy alone must not rewrite a confirmation.');
  const continued = currentTask(f.store,
    f.store.claimTask(held.id, { continueExisting: true }, context(actor, held)));
  assert.equal(expires(continued), expires(held), 'Own continuation does not confirm or extend a lease.');
  held = continued;
  assert.deepEqual(f.store.claimTask(created.id, {}, claimRequest), claimReceipt);
  held = currentTask(f.store, f.store.renewTask(held.id, {
    progress: 'Scheduled confirmation.', evidence: 'fixture:role-specific-confirmation',
  }, context(actor, held, { expectedRenewalNumber: held.assignment.renewalNumber })));
  assert.equal(expires(held), START + HOUR / 4 + 3 * HOUR);
  assert.equal(held.assignment.renewalNumber, 1);
  assert.deepEqual(f.open().getTask(held.id), held);
  f.setClock(START + HOUR / 2);
  f.update([{ id: ORGANIZER }]);
  assert.deepEqual(f.store.getTask(held.id), held, 'Removing an override also preserves the last confirmation.');
  held = currentTask(f.store, f.store.renewTask(held.id, {
    progress: 'Confirm using the restored default.', evidence: 'fixture:role-default-confirmation',
  }, context(actor, held, { expectedRenewalNumber: held.assignment.renewalNumber })));
  assert.equal(expires(held), START + HOUR / 2 + HOUR);
  assert.equal(held.assignment.renewalNumber, 2);
});

for (const action of ['transferTask', 'reassignTask']) {
  test(`${action} and expired takeover use current policy without moving the previous deadline`, t => {
    const f = fixture(t), first = person('First scheduled holder'), second = person('Recipient');
    const successor = person('Expired-slot successor');
    const original = f.claim(f.create(ORGANIZER, first), first);
    f.setClock(START + HOUR / 6);
    f.update([{ id: ORGANIZER, leaseMs: 3 * HOUR }]);
    assert.deepEqual(f.store.getTask(original.id), original);
    const transferred = currentTask(f.store, f.store[action](original.id, {
      to: second, reason: 'Give the recipient the current configured interval.',
    }, context(action === 'reassignTask' ? f.coordinator : first, original)));
    assert.equal(expires(transferred), START + HOUR / 6 + 3 * HOUR);
    assert.equal(transferred.assignmentGeneration, original.assignmentGeneration + 1);
    f.setClock(START + HOUR / 4);
    f.update([{ id: ORGANIZER, leaseMs: 4 * HOUR }]);
    assert.deepEqual(f.store.getTask(original.id), transferred);
    f.setClock(expires(transferred) - 1);
    const input = { reason: 'The previous confirmation has expired.', nextAction: 'Continue the scheduled work.' };
    assert.throws(() => f.store.takeoverTask(original.id, input, context(successor, transferred)),
      { code: 'ASSIGNMENT_NOT_EXPIRED' });
    f.setClock(expires(transferred));
    const taken = currentTask(f.store, f.store.takeoverTask(original.id, input, context(successor, transferred)));
    assert.equal(expires(taken), expires(transferred) + 4 * HOUR);
    assert.equal(taken.assignment.holder.sessionUuid, successor.sessionUuid);
    assert.equal(taken.assignmentGeneration, transferred.assignmentGeneration + 1);
  });
}

test('invalid durable role lease updates leave policy, tasks, events and requests unchanged', t => {
  const f = fixture(t), before = facts(f);
  for (const leaseMs of [0, -1, 1.5, '7200000', null, false, Number.MAX_SAFE_INTEGER + 1]) {
    const request = { actor: f.coordinator, requestId: randomUUID(),
      expectedPolicyRevision: before.policy.header.revision };
    assert.throws(() => f.store.updateRolePolicy({ upsert: [{ id: ORGANIZER, leaseMs }] }, request),
      { code: 'INVALID_ROLE_REGISTRY' });
    assert.deepEqual(facts(f), before);
    assert.equal(f.store.getRequest(request.requestId), null);
  }
});

test('a configured role lease that overflows UTC refuses claim without durable effects', t => {
  const f = fixture(t, { organizerLeaseMs: DATE_MAX }), actor = person('Overflow candidate');
  const task = f.create(ORGANIZER, actor), request = context(actor, task), before = facts(f);
  assert.throws(() => f.store.claimTask(task.id, {}, request), { code: 'INVALID_INPUT' });
  assert.deepEqual(f.store.getTask(task.id), task);
  assert.deepEqual(facts(f), before);
  assert.equal(f.store.getRequest(request.requestId), null);
});

test('a role lease accepts the UTC ceiling but a later overflowing renewal preserves its original receipt', t => {
  const f = fixture(t, { organizerLeaseMs: DATE_MAX - START }), actor = person('Ceiling holder');
  const task = f.create(ORGANIZER, actor), claimRequest = context(actor, task);
  const receipt = f.store.claimTask(task.id, {}, claimRequest), held = currentTask(f.store, receipt);
  assert.equal(expires(held), DATE_MAX);
  f.setClock(START + 1);
  const request = context(actor, held, { expectedRenewalNumber: held.assignment.renewalNumber });
  const before = facts(f);
  assert.throws(() => f.store.renewTask(held.id, {
    progress: 'Check the changing server clock.', evidence: 'fixture:role-lease-ceiling',
  }, request), { code: 'INVALID_INPUT' });
  assert.deepEqual(f.store.getTask(held.id), held);
  assert.deepEqual(facts(f), before);
  assert.equal(f.store.getRequest(request.requestId), null);
  assert.deepEqual(f.store.claimTask(task.id, {}, claimRequest), receipt);
});

async function cli(f, args, actor = f.coordinator) {
  const result = await runCLI([...args, '--project', f.root, '--agent-id', actor.sessionUuid, '--agent', actor.name],
    { cwd: f.root, env: {}, openStore: f.callerOpen, readRoleContext: f.callerRoleRead });
  assert.equal(result.exitCode, 0, result.output);
  const value = JSON.parse(result.output);
  assert.equal(value.ok, true, result.output);
  return value;
}
async function caller(f, channel) {
  let tool;
  if (channel === 'MCP') {
    const server = createCallerBoundServer({ projectPath: f.root, env: {}, actor: f.coordinator,
      taskStore: f.callerOpen });
    const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'role-lease-config', version: '1' }, { capabilities: {} });
    const serving = await serveStdio(() => server, { transport: serverWire });
    f.cleanup.push(async () => {
      try { await client.close(); }
      finally { try { await serving.close(); } finally { await clientWire.close(); await serverWire.close(); } }
    });
    await client.connect(clientWire);
    tool = async (name, input) => {
      const response = await client.callTool({ name, arguments: input });
      const value = JSON.parse(response.content[0].text);
      assert.equal(value.ok, true, JSON.stringify(value));
      return value;
    };
  }
  return {
    async role(action, role) {
      const expectedPolicyRevision = f.store.getRolePolicy().header?.revision ?? null;
      if (tool) return tool('shift_roles_' + action, { requestId: randomUUID(), expectedPolicyRevision, role });
      return cli(f, ['role', action, '--request-id', randomUUID(),
        '--policy-revision', String(expectedPolicyRevision), '--definition', JSON.stringify(role)]);
    },
    async claim(task) {
      if (tool) return tool('shift_tasks_claim', { taskId: task.id, requestId: randomUUID(),
        expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
        assignmentGeneration: task.assignmentGeneration });
      return cli(f, ['task', 'claim', task.id, '--revision', String(task.revision), '--request-id', randomUUID()]);
    },
    async confirmation(roleId, taskId, lastConfirmationAt, nextConfirmationAt, interval) {
      const checkDates = value => {
        assert.equal(value.lastConfirmationAt, lastConfirmationAt);
        assert.equal(value.nextConfirmationAt, nextConfirmationAt);
      };
      if (tool) {
        const shown = await tool('shift_roles_show', { roleId });
        assert.equal(Date.parse(shown.coverageAt), f.now(), 'The real MCP read uses the fixture clock.');
        assert.equal(shown.role.confirmationIntervalMs, interval);
        checkDates(shown.role.holder);
        const listed = await tool('shift_roles_list', {});
        const role = listed.items.find(row => row.id === roleId);
        assert.equal(role.confirmationIntervalMs, interval);
        checkDates(role.holder);
        const holders = await tool('shift_roles_show', { roleId, view: 'holders' });
        checkDates(holders.items.find(item => item.taskId === taskId));
      } else {
        for (const args of [['role', 'show', roleId], ['role', 'list']]) {
          const response = await cli(f, args);
          const full = response.detail ? JSON.parse(readFileSync(join(f.root, '.nomera-shift', 'details',
            response.detail.slice('details:'.length) + '.json'), 'utf8')) : response;
          const role = full.roles.find(row => row.id === roleId);
          assert.equal(role.confirmationIntervalMs, interval);
          checkDates(role.holders[0]);
          checkDates(role.openTasks.find(task => task.id === taskId).lastKnownAssignment);
        }
      }
    },
    async availability(roleId, expected) {
      if (tool) {
        const shown = await tool('shift_roles_show', { roleId });
        assert.equal(Date.parse(shown.coverageAt), f.now());
        assert.equal(shown.role.slots, expected);
      } else {
        const response = await cli(f, ['role', 'show', roleId]);
        const full = response.detail ? JSON.parse(readFileSync(join(f.root, '.nomera-shift', 'details',
          response.detail.slice('details:'.length) + '.json'), 'utf8')) : response;
        assert.equal(Date.parse(full.observedAt), f.now());
        assert.equal(full.roles[0].availableSlots, expected);
      }
    },
    async visibleLease(roleId, expected) {
      if (tool) {
        const shown = await tool('shift_roles_show', { roleId });
        assert.equal(shown.role.leaseMs, expected);
        const listed = await tool('shift_roles_list', {});
        assert.equal(listed.items.find(role => role.id === roleId)?.leaseMs, expected);
      } else {
        const shown = await cli(f, ['role', 'show', roleId]);
        assert.equal(shown.roles.find(role => role.id === roleId)?.leaseMs, expected);
        const listed = await cli(f, ['role', 'list']);
        assert.equal(listed.roles.find(role => role.id === roleId)?.leaseMs, expected);
      }
    },
  };
}

for (const channel of ['CLI', 'MCP']) {
  test(`${channel} profile-only claims and role reads preserve the configured interval without seeding policy`,
  { timeout: 30000 }, async t => {
    const f = fixture(t, { wire: true, durable: false, confirmationIntervalMs: 15 * MINUTE }),
      api = await caller(f, channel);
    assert.equal(f.store.getRolePolicy().header, null);
    const scheduled = f.create(ORGANIZER), ordinary = f.create(WORKER);
    await api.claim(scheduled);
    await api.claim(ordinary);
    assert.equal(expires(f.store.getTask(scheduled.id)), START + 2 * HOUR);
    assert.equal(expires(f.store.getTask(ordinary.id)), START + HOUR);
    assert.equal(f.store.getRolePolicy().header, null, 'A caller must not seed policy merely to preserve leaseMs.');
    await api.visibleLease(ORGANIZER, 2 * HOUR);
    await api.confirmation(ORGANIZER, scheduled.id, new Date(START).toISOString(),
      new Date(START + 15 * MINUTE).toISOString(), 15 * MINUTE);
  });

  test(`${channel} native create/update and claim preserve leaseMs for subsequent CLI confirmation`,
  { timeout: 30000 }, async t => {
    const f = fixture(t, { wire: true }), api = await caller(f, channel), roleId = 'new-scheduled-role';
    await api.role('create', { id: roleId, leaseMs: 2 * HOUR, confirmationIntervalMs: 15 * MINUTE });
    assert.equal(f.store.getRolePolicy({ roleIds: [roleId] }).roles[0].leaseMs, 2 * HOUR);
    assert.equal(f.store.getRolePolicy({ roleIds: [roleId] }).roles[0].confirmationIntervalMs, 15 * MINUTE);
    const task = f.create(roleId);
    await api.claim(task);
    const original = f.store.getTask(task.id);
    assert.equal(expires(original), START + 2 * HOUR);
    await api.role('update', { id: roleId, leaseMs: 3 * HOUR, confirmationIntervalMs: 20 * MINUTE });
    assert.equal(f.store.getRolePolicy({ roleIds: [roleId] }).roles[0].leaseMs, 3 * HOUR);
    assert.equal(f.store.getRolePolicy({ roleIds: [roleId] }).roles[0].confirmationIntervalMs, 20 * MINUTE);
    assert.deepEqual(f.store.getTask(task.id), original);
    await api.visibleLease(roleId, 3 * HOUR);
    f.setClock(START + HOUR / 4);
    await cli(f, ['task', 'renew', task.id, '--request-id', randomUUID(),
      '--revision', String(original.revision), '--assignment', original.assignment.id,
      '--generation', String(original.assignmentGeneration), '--renewal-number', String(original.assignment.renewalNumber),
      '--progress', 'Scheduled caller confirmation.', '--evidence', 'fixture:native-role-lease']);
    assert.equal(expires(f.store.getTask(task.id)), START + HOUR / 4 + 3 * HOUR);
  });
}

const iso = value => new Date(value).toISOString();
function observedRoleTask(id, holder, assignment = {}) {
  return { id, title: id, role: ORGANIZER, resource: null, state: 'in_progress', revision: 1,
    assignmentGeneration: 1, run: null, priority: 2, createdAt: iso(START),
    assignment: { id: 'assignment-' + id, generation: 1, renewalNumber: 0, holder,
      claimedAt: iso(START), expiresAt: iso(START + HOUR), ...assignment } };
}

test('confirmation interval is an independent optional positive safe integer', () => {
  const definitions = [{ id: 'both', confirmationIntervalMs: 20 * MINUTE, leaseMs: 15 * MINUTE },
    { id: 'interval-only', confirmationIntervalMs: 1 }, { id: 'lease-only', leaseMs: 45 * MINUTE },
    { id: 'neither' }, { id: 'maximum', confirmationIntervalMs: Number.MAX_SAFE_INTEGER }];
  const before = structuredClone(definitions), roles = validateRoleRegistry(definitions);
  assert.equal(roles[0].confirmationIntervalMs, 20 * MINUTE);
  assert.equal(roles[0].leaseMs, 15 * MINUTE, 'An interval does not constrain or rewrite the independent lease.');
  assert.equal(roles[1].confirmationIntervalMs, 1);
  assert.equal(Object.hasOwn(roles[1], 'leaseMs'), false);
  assert.equal(Object.hasOwn(roles[2], 'confirmationIntervalMs'), false);
  assert.equal(Object.hasOwn(roles[3], 'confirmationIntervalMs'), false);
  assert.equal(Object.hasOwn(roles[3], 'leaseMs'), false);
  assert.equal(roles[4].confirmationIntervalMs, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(definitions, before);
  for (const confirmationIntervalMs of [0, -1, 1.5, NaN, Infinity, '900000', null, false, {}, [],
    Number.MAX_SAFE_INTEGER + 1, 900000n]) {
    assert.throws(() => validateRoleRegistry([{ id: ORGANIZER, confirmationIntervalMs }]),
      error => error?.code === 'INVALID_ROLE_REGISTRY'
        && error.details?.field === 'roles[0].confirmationIntervalMs');
  }
});

test('confirmation views keep unknown anchors and UTC overflow unknown without substituting observation time', () => {
  const holder = person('Observed scheduled holder');
  const registry = [{ id: ORGANIZER, confirmationIntervalMs: 15 * MINUTE }];
  const cases = [
    [{}, iso(START), iso(START + 15 * MINUTE)],
    [{ renewedAt: iso(START + 5 * MINUTE), renewalNumber: 1 }, iso(START + 5 * MINUTE), iso(START + 20 * MINUTE)],
    [{ claimedAt: undefined }, null, null],
    [{ claimedAt: 'not-a-date' }, null, null],
    [{ claimedAt: 0 }, null, null],
    [{ renewedAt: 'not-a-date', renewalNumber: 1 }, null, null],
    [{ renewalNumber: 1 }, null, null],
    [{ claimedAt: '2033-02-29T00:00:00.000Z' }, null, null],
    [{ claimedAt: iso(DATE_MAX) }, iso(DATE_MAX), null],
  ];
  for (const [assignment, last, next] of cases) {
    const task = observedRoleTask('anchor-case', holder, assignment), before = structuredClone(task);
    for (const now of [START + MINUTE, START + 10 * MINUTE]) {
      const row = summarizeRoles([task], registry, { now })[0];
      for (const value of [row.holders[0], row.openTasks[0].lastKnownAssignment]) {
        assert.equal(value.lastConfirmationAt, last);
        assert.equal(value.nextConfirmationAt, next);
      }
      assert.deepEqual(task, before, 'A projection must not write confirmation fields into the assignment.');
    }
  }
});

test('one holder with several tasks uses its latest actual confirmation and preserves per-task facts', () => {
  const holder = person('Shared holder'), registry = [{ id: ORGANIZER, confirmationIntervalMs: 15 * MINUTE }];
  const first = observedRoleTask('first', holder);
  const later = observedRoleTask('later', holder, { claimedAt: iso(START + 5 * MINUTE),
    renewedAt: iso(START + 8 * MINUTE), renewalNumber: 1 });
  for (const tasks of [[first, later], [later, first]]) {
    const row = summarizeRoles(tasks, registry, { now: START + 10 * MINUTE })[0];
    assert.equal(row.holders.length, 1);
    assert.equal(row.holders[0].lastConfirmationAt, iso(START + 8 * MINUTE));
    assert.equal(row.holders[0].nextConfirmationAt, iso(START + 23 * MINUTE));
    assert.equal(row.openTasks.find(task => task.id === 'first').lastKnownAssignment.nextConfirmationAt,
      iso(START + 15 * MINUTE));
    assert.equal(row.openTasks.find(task => task.id === 'later').lastKnownAssignment.nextConfirmationAt,
      iso(START + 23 * MINUTE));
  }
  const unknown = observedRoleTask('unknown', holder, { claimedAt: undefined });
  const row = summarizeRoles([first, later, unknown], registry, { now: START + 10 * MINUTE })[0];
  assert.equal(row.holders[0].lastConfirmationAt, null);
  assert.equal(row.holders[0].nextConfirmationAt, null);
  assert.equal(row.openTasks.find(task => task.id === 'later').lastKnownAssignment.nextConfirmationAt,
    iso(START + 23 * MINUTE), 'An unknown peer task does not erase the known individual confirmation.');
});

test('roles without a configured confirmation interval retain their previous projection shape', () => {
  const task = observedRoleTask('ordinary-shape', person('Legacy holder'));
  const row = summarizeRoles([task], [{ id: ORGANIZER, leaseMs: HOUR }], { now: START })[0];
  assert.equal(Object.hasOwn(row, 'confirmationIntervalMs'), false);
  for (const value of [row.holders[0], row.openTasks[0].lastKnownAssignment]) {
    assert.equal(Object.hasOwn(value, 'lastConfirmationAt'), false);
    assert.equal(Object.hasOwn(value, 'nextConfirmationAt'), false);
  }
});

for (const channel of ['CLI', 'MCP']) {
  test(`${channel} configuration-only 15/45 to 20/45 to 20/55 changes due independently of actual expiry`,
  { timeout: 30000 }, async t => {
    const f = fixture(t, { wire: true, organizerLeaseMs: 45 * MINUTE, confirmationIntervalMs: 15 * MINUTE });
    const api = await caller(f, channel), actor = person('Scheduled confirmer'), successor = person('Later candidate');
    const held = f.claim(f.create(ORGANIZER, actor), actor);
    const ordinary = f.claim(f.create(WORKER, actor), actor);
    const waiting = f.create(ORGANIZER, successor);
    const profileBefore = readFileSync(join(f.root, '.nomera-shift', 'profile.json'));
    await api.confirmation(ORGANIZER, held.id, iso(START), iso(START + 15 * MINUTE), 15 * MINUTE);
    assert.equal(expires(held), START + 45 * MINUTE);

    f.setClock(START + 5 * MINUTE);
    await api.role('update', { id: ORGANIZER, confirmationIntervalMs: 20 * MINUTE, leaseMs: 45 * MINUTE });
    assert.deepEqual(f.store.getTask(held.id), held);
    await api.confirmation(ORGANIZER, held.id, iso(START), iso(START + 20 * MINUTE), 20 * MINUTE);
    assert.deepEqual(f.store.getTask(ordinary.id), ordinary);

    f.setClock(START + 7 * MINUTE);
    await api.role('update', { id: ORGANIZER, confirmationIntervalMs: 20 * MINUTE, leaseMs: 55 * MINUTE });
    assert.deepEqual(f.store.getTask(held.id), held, 'Changing the lease setting leaves the current expiry at 45 minutes.');
    await api.confirmation(ORGANIZER, held.id, iso(START), iso(START + 20 * MINUTE), 20 * MINUTE);
    assert.deepEqual(f.store.getTask(ordinary.id), ordinary);

    f.setClock(START + 10 * MINUTE);
    const eventCount = f.store.events({ limit: 1000 }).items.length;
    const renewed = currentTask(f.store, f.store.renewTask(held.id, {
      progress: 'An actual confirmation, separate from reading the plan.', evidence: 'fixture:independent-confirmation-period',
    }, context(actor, held, { expectedRenewalNumber: held.assignment.renewalNumber })));
    assert.equal(renewed.assignment.renewedAt, iso(START + 10 * MINUTE));
    assert.equal(expires(renewed), START + 65 * MINUTE);
    assert.equal(renewed.assignment.renewalNumber, held.assignment.renewalNumber + 1);
    assert.equal(f.store.events({ limit: 1000 }).items.length, eventCount);
    const confirmedFacts = facts(f);
    for (const minute of [19, 30, 45]) {
      f.setClock(START + minute * MINUTE);
      await api.confirmation(ORGANIZER, held.id, iso(START + 10 * MINUTE), iso(START + 30 * MINUTE), 20 * MINUTE);
      assert.deepEqual(facts(f), confirmedFacts, 'Reading at or after the due time must not confirm or renew.');
      assert.throws(() => f.claim(waiting, successor), { code: 'ROLE_BUSY' });
      await api.availability(ORGANIZER, 0);
    }
    f.setClock(START + 65 * MINUTE - 1);
    assert.throws(() => f.claim(waiting, successor), { code: 'ROLE_BUSY' });
    await api.availability(ORGANIZER, 0);
    f.setClock(START + 65 * MINUTE);
    await api.availability(ORGANIZER, 1);
    assert.equal(expires(f.claim(waiting, successor)), START + 120 * MINUTE);
    await api.availability(ORGANIZER, 0);
    assert.deepEqual(f.store.getTask(ordinary.id), ordinary, 'The other role retains its original assignment and one-hour expiry.');
    assert.deepEqual(readFileSync(join(f.root, '.nomera-shift', 'profile.json')), profileBefore);
  });
}
