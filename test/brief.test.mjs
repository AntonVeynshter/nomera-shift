import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { openStore } from '../src/store.mjs';
import { readBrief } from '../src/brief.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const bin = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));
const person = name => ({ name, sessionUuid: randomUUID() });
const a = person('Original'), b = person('Successor'), c = person('Third');
const fence = (actor, task) => ({ actor, requestId: randomUUID(), ...(task && {
  expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
  assignmentGeneration: task.assignmentGeneration }) });

function fixture(t, configure = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-brief-')));
  const profile = initializeProject(root, { id: 'brief-test' });
  const config = JSON.parse(fs.readFileSync(profile.profileFile));
  config.policy = { ...config.policy, allowExpiredAssignmentTakeover: true };
  config.roles = [{ id: 'build', capacity: 4, description: 'Check the package.' }];
  fs.writeFileSync(profile.profileFile, JSON.stringify({ ...config, ...configure }));
  const options = taskStoreOptions(profile);
  const stores = [];
  t.after(() => {
    for (const store of stores) store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const open = (extra = {}) => {
    const store = openStore({ ...options, initialize: true, authorize: () => true, ...extra });
    stores.push(store);
    return store;
  };
  const make = (store, id, fields = {}) => {
    store.createTask({ id, title: 'Build', role: 'build', acceptance: 'Check package',
      nextAction: 'Read logs', ...fields }, fence(a));
    return store.getTask(id);
  };
  const cli = (actor, ...args) => new Promise((resolve, reject) => {
    execFile(process.execPath, [bin, '--project', root, '--agent-id', actor.sessionUuid,
      '--agent', actor.name, ...args], { cwd: root, timeout: 30000 }, (err, stdout, stderr) => {
      try {
        assert.ok(!err || err.code === 1, stderr + stdout);
        assert.ok(stdout.endsWith('\n') && Buffer.byteLength(stdout) <= 2048);
        const value = JSON.parse(stdout);
        assert.equal(value.ok, !err, stdout);
        resolve(value);
      } catch (error) { reject(error); }
    });
  });
  return { root, profile, options, open, make, cli };
}

async function connect(t, root, actor, rpcId, era = 'modern') {
  const [wire, transport] = InMemoryTransport.createLinkedPair();
  const frames = [], send = transport.send.bind(transport);
  let original;
  if (rpcId) {
    const request = wire.send.bind(wire);
    wire.send = (frame, ...options) => {
      if (frame.method !== 'tools/call') return request(frame, ...options);
      original = frame.id;
      return request({ ...frame, id: rpcId }, ...options);
    };
  }
  transport.send = (frame, ...options) => {
    frames.push(frame);
    return send(rpcId && frame.id === rpcId ? { ...frame, id: original } : frame, ...options);
  };
  const server = createCallerBoundServer({ projectPath: root, actor, env: {} });
  const serving = await serveStdio(() => server, { transport });
  const client = new Client({ name: 'brief', version: '1' }, {
    capabilities: {}, ...(era === 'modern' && { versionNegotiation: { mode: { pin: '2026-07-28' } } }) });
  t.after(async () => { await client.close(); await serving.close(); });
  await client.connect(wire);
  assert.equal(client.getProtocolEra(), era);
  return async (name, args) => {
    const response = await client.callTool({ name, arguments: args });
    const frame = frames.findLast(item => item.result?.content);
    if (rpcId) {
      assert.equal(frame.id, rpcId);
      t.diagnostic('Framed MCP bytes: ' + Buffer.byteLength(JSON.stringify(frame)));
    }
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= 2048);
    assert.ok(Buffer.byteLength(JSON.stringify({ content: response.content })) <= 1792);
    return JSON.parse(response.content[0].text);
  };
}

function imported(f, ids = ['absent', 'nil', 'literal', 'free'], prepare = () => {}) {
  const seed = { ...f.options, dbPath: path.join(f.root, 'seed.sqlite') };
  const store = f.open({ ...seed, now: () => Date.now() - 7200000 });
  for (const id of ids) {
    const task = f.make(store, id, { role: ids.length === 1 ? 'build' : null });
    if (id !== 'free') store.claimTask(id, {}, fence(a, task));
  }
  store.close();
  const source = createSqliteClient(seed), target = createSqliteClient(f.options);
  try {
    const data = source.call('export');
    for (const { task } of data.tasks) {
      if (task.id === 'partial') task.assignment.progress = 'Missing author time';
      if (task.id === 'absent') delete task.assignment.id;
      if (task.id === 'nil') task.assignment.id = null;
      if (task.id === 'literal') task.assignment.id = 'null';
    }
    prepare(data.tasks.map(row => row.task));
    target.call('import', { data });
  } finally { source.close(); target.close(); }
  return f.open();
}

const take = (task, request = randomUUID(), id = ['--assignment', task.assignment?.id]) =>
  ['task', 'takeover', task.id, '--reason', 'Expired', '--next', 'Inspect',
    '--revision', String(task.revision), '--generation', String(task.assignmentGeneration),
    '--request-id', request, ...id];

test('CLI takeover race, stale holder, replay and denied policy', async t => {
  const f = fixture(t), store = f.open({ now: () => Date.now() - 7200000 });
  const task = f.make(store, 'race');
  store.claimTask(task.id, {}, fence(a, task));
  const held = store.getTask(task.id);
  const args = [take(held), take(held)], actors = [b, c];
  const replies = await Promise.all(actors.map((actor, i) => f.cli(actor, ...args[i])));
  assert.equal(replies.filter(x => x.ok).length, 1, JSON.stringify(replies));
  const i = replies.findIndex(x => x.ok);
  assert.equal((await f.cli(actors[i], ...args[i])).ok, true);
  assert.equal(store.getTask(task.id).assignmentGeneration, 2);
  assert.equal(store.getTask(task.id).assignment.holder.sessionUuid, actors[i].sessionUuid);
  assert.equal((await f.cli(a, 'task', 'release', task.id, '--reason', 'Old', '--next', 'Old',
    '--assignment', held.assignment.id, '--generation', '1', '--revision', '3')).ok, false);
  assert.equal(store.events({ taskId: task.id }).items.filter(x => x.action === 'takeover').length, 1);
  const denied = fixture(t, { policy: { allowExpiredAssignmentTakeover: false } });
  const other = imported(denied);
  assert.equal((await denied.cli(c, ...take(other.getTask('literal')))).error.code, 'NOT_AUTHORIZED');
});

test('missing and null imported IDs require explicit takeover, literal null remains a string', async t => {
  const f = fixture(t), store = imported(f);
  const mcp = await connect(t, f.root, b);
  const missing = task => take(task, randomUUID(), ['--missing-id']);
  for (const id of ['free', 'literal']) assert.equal((await f.cli(b, ...missing(store.getTask(id)))).ok, false);
  const args = missing(store.getTask('absent'));
  const check = await f.cli(b, 'brief', '--task', 'absent');
  assert.equal(check.assignment, 'expired');
  assert.equal(check.assignmentId, null);
  assert.equal(check.takeover.available, true);
  const stale = [...args];
  stale[stale.indexOf('--generation') + 1] = '0';
  assert.equal((await f.cli(b, ...stale)).error.code, 'STALE_ASSIGNMENT');
  assert.equal((await f.cli(b, ...args, '--assignment', 'null')).ok, false);
  const first = await f.cli(b, ...args);
  assert.ok(first.ok, JSON.stringify(first));
  assert.ok((await f.cli(b, ...args)).ok);
  assert.ok((await f.cli(b, ...take(store.getTask('literal')))).ok);
  const input = { taskId: 'nil', expectedRevision: 2, assignmentGeneration: 1,
    assignmentId: { missing: true }, requestId: randomUUID(), reason: 'Expired', next: 'Inspect' };
  assert.equal((await mcp('shift_tasks_takeover', { ...input, assignmentId: null })).ok, false);
  assert.equal((await mcp('shift_tasks_takeover', { ...input, assignmentGeneration: 0 })).ok, false);
  const result = await mcp('shift_tasks_takeover', input);
  assert.ok(result.ok, JSON.stringify(result));
  assert.ok((await mcp('shift_tasks_takeover', input)).ok);
  for (const id of ['nil', 'absent', 'literal']) assert.equal(store.getTask(id).assignmentGeneration, 2);
});

test('join takes the same single expired unnamed seat as explicit takeover', async t => {
  const f = fixture(t), store = imported(f, ['absent']);
  const before = store.getTask('absent');
  const request = randomUUID();
  const join = await f.cli(b, 'role', 'join', '--request-id', request);
  // Previously join returned no task despite Store selecting this exact seat.
  assert.equal(join.taskId, before.id, JSON.stringify(join));
  assert.equal(join.selection.action, 'takeover');
  assert.equal(join.committed, true);
  assert.equal(store.getTask(before.id).assignment.holder.sessionUuid, b.sessionUuid);
  assert.ok((await f.cli(b, 'role', 'join', '--request-id', request)).ok);
  assert.equal(store.events({ taskId: before.id }).items.filter(e => e.action === 'takeover').length, 1);
  const stale = await f.cli(c, ...take(before, randomUUID(), ['--missing-id']));
  assert.equal(stale.error.code, 'REVISION_CONFLICT');
  const fresh = fixture(t), other = imported(fresh, ['absent']);
  const direct = await fresh.cli(b, ...take(other.getTask('absent'), randomUUID(), ['--missing-id']));
  assert.ok(direct.ok, JSON.stringify(direct));
});

test('ambiguous seats remain fenced while unnamed leases and resource custody are visible', async t => {
  const f = fixture(t, { roles: [{ id: 'build', capacity: 3 }] });
  const store = imported(f, ['absent', 'nil', 'literal', 'free'], tasks => {
    for (const task of tasks) {
      if (task.id !== 'free') task.role = 'build';
      if (['absent', 'free'].includes(task.id)) task.resource = 'slot';
      if (task.id === 'absent') task.assignment.expiresAt = new Date(Date.now() + 3600000).toISOString();
    }
  });
  const card = await f.cli(b, 'brief', '--task', 'nil');
  assert.equal(card.takeover.available, false);
  assert.match(card.takeover.reason, /ROLE_OCCUPANCY_UNKNOWN/);
  const before = store.getTask('nil');
  const refused = await f.cli(b, ...take(before, randomUUID(), ['--missing-id']));
  assert.equal(refused.error.code, 'ROLE_OCCUPANCY_UNKNOWN');
  assert.deepEqual(store.getTask('nil'), before);
  const mcp = await connect(t, f.root, b);
  const row = (await mcp('shift_changes', { task: 'nil' })).items[0].now;
  assert.equal(row.lease, 'expired');
  assert.equal(row.assignmentIdMissing, true);
  assert.equal(row.holder, undefined);
  const blocker = (await f.cli(b, 'blockers', '--task', 'free')).items.find(x => x.id === 'absent');
  assert.equal(blocker.holder, a.sessionUuid);
  assert.ok(blocker.reasons.includes('resource held'));
  assert.throws(() => store.claimTask('free', {}, fence(b, store.getTask('free'))), { code: 'RESOURCE_BUSY' });
});

test('all four brief scopes use caller identity, current policy and scoped read advice', async t => {
  const f = fixture(t, { goal: 'Deliver', currentPriority: 'Publish' });
  const store = imported(f);
  const own = f.make(store, 'own');
  store.claimTask('own', {}, fence(b, own));
  const mcp = await connect(t, f.root, b);
  for (const [input, args] of [[{}, []], [{ role: 'build' }, ['--role', 'build']],
    [{ me: true }, ['--me']], [{ task: 'own' }, ['--task', 'own']], [{ takeovers: true }, ['--takeovers']]]) {
    const cli = await f.cli(b, 'brief', ...args);
    assert.ok(cli.ok, JSON.stringify(cli));
    const reply = await mcp('shift_brief', input);
    assert.ok(reply.ok, JSON.stringify(reply));
    assert.equal(reply.scope, cli.scope);
    if (input.me) assert.deepEqual(reply.items.map(x => x.id), ['own']);
    if (input.task) assert.equal(reply.holder.sessionUuid, b.sessionUuid);
    if (input.role) {
      assert.equal(reply.duties, 'Check the package.');
      assert.equal(reply.items[0].holderId, b.sessionUuid);
    }
    if (input.takeovers) assert.equal(reply.total, 3);
    if (!args.length) assert.equal(reply.goal, 'Deliver');
  }
  assert.equal((await mcp('shift_brief', { me: true, actor: a })).ok, false);
  assert.equal((await f.cli(b, 'brief', '--me', '--task', 'own')).ok, false);
  assert.equal(store.getTask('own').revision, 2);
});

for (const action of ['takeover', 'transfer', 'reassign', 'release', 'cancel']) {
  test('brief attributes progress after ' + action, async t => {
    const f = fixture(t);
    let now = Date.now() - 7200000;
    const store = f.open({ now: () => now, leaseMs: 1000 });
    const id = 'history';
    const get = () => store.getTask(id);
    const brief = async () => {
      const result = await f.cli(c, 'brief', '--task', id);
      assert.ok(result.ok, JSON.stringify(result));
      return result;
    };
    store.claimTask(id, {}, fence(a, f.make(store, id)));
    assert.equal((await brief()).progress.status, 'none recorded');
    const renew = (actor, progress) => store.renewTask(id, { progress, evidence: 'log' },
      { ...fence(actor, get()), expectedRenewalNumber: 0 });
    renew(a, 'Written by A');
    const at = get().assignment.renewedAt;
    const why = { reason: 'Continue', nextAction: 'New action' };
    if (action === 'takeover') {
      for (const actor of [b, c]) {
        now += 1000;
        store.takeoverTask(id, why, fence(actor, get()));
      }
      const result = await f.cli(person('Fourth'), ...take(get()));
      assert.ok(result.ok, JSON.stringify(result));
    } else if (action === 'cancel') store.cancelTask(id, { reason: 'Stop' }, fence(a, get()));
    else if (action === 'release') store.releaseTask(id, why, fence(a, get()));
    else store[action + 'Task'](id, { reason: 'Hand over', to: b }, fence(a, get()));
    const result = await brief();
    assert.equal(result.progress.by, a.sessionUuid, JSON.stringify(result));
    assert.equal(result.progress.at, at);
    assert.equal(result.progress.historical, true);
    assert.equal(result.nextAction, get().nextAction || null);
    if (action === 'release') {
      store.editTask(id, { blocker: 'New restriction', nextAction: 'Obtain new result' }, fence(b, get()));
      const edited = await brief();
      assert.equal(edited.blocker, 'New restriction');
      assert.equal(edited.nextAction, 'Obtain new result');
      assert.equal(edited.progress.taskChanged, true);
    }
    if (action === 'cancel') {
      store.reopenTask(id, why, fence(c, get()));
      assert.equal((await brief()).progress.taskChanged, true);
      assert.equal((await brief()).nextAction, why.nextAction);
    }
    if (action === 'transfer') {
      renew(b, 'Updated by B');
      const current = (await brief()).progress;
      assert.equal(current.by, b.sessionUuid);
      assert.equal(current.historical, false);
    }
  });
}

test('incomplete imported evidence stays unknown, project fields absent on old profiles', async t => {
  const f = fixture(t);
  imported(f, ['partial']);
  const result = await f.cli(b, 'brief', '--task', 'partial');
  assert.equal(result.progress.status, 'incomplete');
  const project = await f.cli(b, 'brief');
  assert.equal(project.goal, null);
  assert.equal(project.currentPriority, null);
});

test('UTF-8 and escaped text, multiple blockers, large dependency lists and maximum RPC identity', async t => {
  const f = fixture(t, { roles: [{ id: 'build', capacity: 1, instructions: 'ＮＯ 🏗'.repeat(800) }] });
  const store = f.open();
  const ids = Array.from({ length: 28 }, (_, index) => f.make(store, 'dep-' + index).id);
  const mcp = await connect(t, f.root, b, 'q'.repeat(510));
  for (const [index, value] of ['check', 'verify', 'x'.repeat(9000), 'ø'.repeat(9000),
    '🚧ＮＹ'.repeat(1000), '"\\\n\t'.repeat(1100)].entries()) {
    const id = String(index) + 'æ'.repeat(199);
    const task = f.make(store, id, { nextAction: value, dependencies: ids });
    store.editTask(id, { blocker: 'blocked ' + index }, fence(a, task));
    const cli = await f.cli(b, 'brief', '--task', id);
    const rpc = await mcp('shift_brief', { task: id });
    for (const reply of [cli, rpc]) {
      assert.ok(reply.ok && reply.omitted && reply.detail, JSON.stringify(reply));
      assert.equal(reply.id, id);
      assert.ok(reply.restrictions.seeDetail);
      assert.equal(reply.blocker, 'blocked ' + index);
      assert.ok(reply.nextAction === value || reply.nextAction.seeDetail);
    }
    const size = Buffer.byteLength(JSON.stringify(cli) + '\n');
    t.diagnostic('CLI bytes: ' + size);
    assert.ok(size <= 1792);
    const page = await f.cli(b, 'details', 'show', cli.detail);
    assert.ok(page.chunk.includes('restrictions'));
  }
  assert.equal((await f.cli(b, 'brief')).blocked, 6);
});

test('BB-04 CLI and both MCP protocols keep a pending identity and its holder status together', async t => {
  const f = fixture(t), past = Date.now() - 3 * 3600_000;
  const store = f.open({ now: () => past, verifyInspection: () => true });
  const id = 'z' + 'ö'.repeat(199);
  const run = { runId: 'Ｈ'.repeat(200), resourceId: 'station' };
  store.claimTask(id, {}, fence(a, f.make(store, id, { resource: run.resourceId })));
  store.waitTask(id, { run, nextAction: 'Inspect' }, fence(a, store.getTask(id)));
  store.resumeTask(id, { inspection: { ...run, state: 'unknown' } }, fence(a, store.getTask(id)));
  f.make(store, 'other');
  const before = store.getTask(id);
  const cli = await f.cli(a, 'brief');
  assert.ok(Buffer.byteLength(JSON.stringify(cli) + '\n') <= 1792);
  const check = page => {
    assert.equal(page.shown, 1);
    assert.equal(page.nextOffset, 1);
    const [item] = page.items;
    assert.equal(item.id, id);
    assert.equal(item.run.pending, true);
    assert.equal(item.run.state, 'unknown');
    assert.match(item.run.action, /No restart/);
    assert.equal(item.run.id, run.runId);
    assert.equal(item.detail, undefined);
    assert.deepEqual(item.assignmentStatus, {
      state: 'expired', expiresAt: before.assignment.expiresAt, lastConfirmationAt: before.assignment.claimedAt,
      lastWork: { action: 'resume', at: before.updatedAt }, activity: 'unknown',
    });
  };
  check(cli);
  for (const era of ['legacy', 'modern']) {
    const call = await connect(t, f.root, a, undefined, era);
    const page = await call('shift_brief', {});
    check(page);
    const last = await call('shift_brief', { offset: page.nextOffset, snapshot: page.snapshot });
    assert.deepEqual(last.items.map(item => item.id), ['other']);
    assert.equal(last.nextOffset, null);
  }

  // The same IDs exceed the frame budget with a maximum-length RPC ID.
  const large = await connect(t, f.root, a, 'q'.repeat(510));
  const [fallback] = (await large('shift_brief', {})).items;
  assert.equal(fallback.id, id);
  assert.equal(fallback.run.pending, true);
  assert.match(fallback.run.action, /No restart/);
  assert.ok(fallback.detail);
  let body = '', offset = 0;
  do {
    const part = await large('shift_details_show', { detail: fallback.detail, offset });
    assert.equal(part.ok, true);
    assert.equal(part.offset, Buffer.byteLength(body));
    body += part.chunk;
    offset = part.nextOffset;
    assert.ok(offset === null || offset > part.offset);
  } while (offset !== null);
  const full = JSON.parse(body);
  assert.equal(full.id, id);
  assert.deepEqual(full.run, cli.items[0].run);
  assert.deepEqual(full.assignmentStatus, cli.items[0].assignmentStatus);
  assert.deepEqual(store.getTask(id), before);
});

test('takeover pagination counts all eligible tasks once and rejects changed snapshots', async t => {
  const f = fixture(t);
  const store = f.open({ now: () => Date.now() - 7200000 });
  for (let i = 0; i < 13; i++) {
    const task = f.make(store, 'work-' + i);
    store.claimTask(task.id, {}, fence(a, task));
  }
  const seen = new Set();
  const first = await f.cli(c, 'brief', '--takeovers');
  const next = page => f.cli(c, 'brief', '--takeovers', '--offset', String(page.nextOffset), '--snapshot', page.snapshot);
  let page = first;
  assert.ok(page.nextOffset > 0);
  for (;;) {
    assert.equal(page.total, 13);
    assert.equal(page.shown, page.items.length);
    for (const row of page.items) {
      assert.equal(row.assignment, 'expired');
      assert.ok(!seen.has(row.id));
      seen.add(row.id);
    }
    if (!page.nextOffset) break;
    page = await next(page);
  }
  assert.equal(seen.size, 13);
  assert.ok((await f.cli(b, ...take(store.getTask('work-0')))).ok);
  assert.equal((await next(first)).error.code, 'BRIEF_STALE');
});

test('brief takeover advice matches actual takeover with default, enabled and disabled policy', async t => {
  for (const setting of [undefined, true, false]) {
    const policy = setting === undefined ? {} : { allowExpiredAssignmentTakeover: setting };
    const f = fixture(t, { policy });
    const store = f.open({ now: () => Date.now() - 7200000 });
    const task = f.make(store, 'expired');
    store.claimTask(task.id, {}, fence(a, task));
    const held = store.getTask(task.id);
    const card = await f.cli(b, 'brief', '--task', task.id);
    const list = await f.cli(b, 'brief', '--takeovers');
    const result = await f.cli(b, ...take(held));
    const allowed = setting !== false;
    assert.equal(result.ok, allowed, JSON.stringify(result));
    if (!allowed) assert.equal(result.error.code, 'NOT_AUTHORIZED');
    assert.equal(store.getTask(task.id).assignment.holder.sessionUuid, (allowed ? b : a).sessionUuid);
    assert.equal(card.assignment, 'expired');
    assert.equal(card.takeover.available, result.ok, 'takeover setting ' + (setting ?? 'unset'));
    assert.equal(card.takeover.reason, allowed ? null : 'policy denied');
    assert.equal(list.total, allowed ? 1 : 0);
    assert.deepEqual(list.items.map(item => item.id), allowed ? [task.id] : []);
  }
});

test('wait release preserves the last checkpoint once and discloses an old gap', async t => {
  const f = fixture(t);
  const seed = { ...f.options, dbPath: path.join(f.root, 'wait.sqlite') };
  const s = f.open(seed);
  const task = f.make(s, 'wait');
  const get = () => s.getTask(task.id);
  s.claimTask(task.id, {}, fence(a, task));
  for (const [actor, to] of [[a, c], [c, b]]) {
    s.renewTask(task.id, { progress: 'OLD', evidence: 'eOLD' },
      { ...fence(actor, get()), expectedRenewalNumber: 0 });
    s.transferTask(task.id, { to, reason: 'Pass' }, fence(actor, get()));
  }
  s.renewTask(task.id, { progress: 'NEW', evidence: 'eNEW' },
    { ...fence(b, get()), expectedRenewalNumber: 0 });
  const held = get();
  const input = { run: { runId: 'original' }, nextAction: 'Inspect', release: true };
  const ctx = fence(b, held);
  const receipt = s.waitTask(task.id, input, ctx);
  const after = get();
  assert.deepEqual(s.waitTask(task.id, input, ctx), receipt);
  assert.deepEqual(get(), after);
  const waits = s.events().items.filter(e => e.action === 'wait');
  assert.equal(waits.length, 1);
  assert.deepEqual(waits[0].details.previousAssignment, held.assignment);
  assert.equal(after.assignment, null);
  assert.equal(after.run.runId, 'original');
  assert.equal(after.assignmentGeneration, held.assignmentGeneration + 1);
  s.close();

  // Import a historical release from before wait recorded its snapshot.
  const source = createSqliteClient(seed), target = createSqliteClient(f.options);
  try {
    const data = source.call('export');
    const event = data.events.at(-1);
    delete (event.event ?? event).details.previousAssignment;
    target.call('import', { data });
  } finally { source.close(); target.close(); }
  assert.equal((await f.cli(c, 'brief', '--task', task.id)).progress.status, 'incomplete');
  const client = await connect(t, f.root, c);
  assert.equal((await client('shift_brief', { task: task.id })).progress.status, 'incomplete');
});

test('brief keeps technical review distinct from verification through edit and clipping', async t => {
  const f = fixture(t, { acceptance: { technicalAcceptance: 'current-holder', manualReviewerSessionIds: [b.sessionUuid] } });
  const s = f.open({ inspectReviewEvidence: () => ({ ref: 'fixture:evidence', realPath: path.join(f.root, 'review'),
    sha256: 'a'.repeat(64), bytes: 7, identity: { fixture: true } }) });
  const task = f.make(s, 'review');
  const get = () => s.getTask(task.id);
  s.claimTask(task.id, {}, fence(a, task));
  const mcp = await connect(t, f.root, a);
  const cards = () => Promise.all([f.cli(a, 'brief', '--task', task.id), mcp('shift_brief', { task: task.id })]);
  for (const [decision, rationale] of [['rejected', 'Missing second page'], ['accepted', 'Both pages present'],
    ['rejected', 'Page 🚣 "B"'.repeat(180)]]) {
    s.reviewTask(task.id, { decision, rationale, artifactRef: 'fixture:evidence' }, fence(b, get()));
    for (const card of await cards()) {
      assert.equal(card.currentTechnicalReview?.decision, decision);
      assert.match(card.verification, decision === 'accepted' ? /checks.*task finish.*reviewRef/i : /reject.*reviewer/i);
      if (card.currentTechnicalReview.seeDetail) {
        let offset = 0, raw = '';
        do {
          const page = await f.cli(a, 'details', 'show', card.detail, '--offset', String(offset));
          assert.ok(page.ok);
          raw += page.chunk;
          offset = page.nextOffset;
        } while (offset !== null);
        assert.equal(JSON.parse(raw).currentTechnicalReview.rationale, rationale);
      } else {
        assert.equal(card.currentTechnicalReview.rationale, rationale);
        assert.equal(card.lastVerified, null);
        assert.doesNotMatch(card.verification, /task verify/);
      }
    }
  }
  s.editTask(task.id, { criterion: 'Check the revised document' }, fence(a, get()));
  assert.equal(get().currentTechnicalReview, undefined);
  for (const card of await cards()) assert.equal(card.currentTechnicalReview, null);
});

test('brief snapshot rejects other roots, changed scopes and same-path replacements', async t => {
  const first = fixture(t), second = fixture(t);
  const fill = (f, tag) => {
    const store = f.open();
    for (let i = 0; i < 10; i++) f.make(store, 'id' + i, { title: tag + i, nextAction: tag.repeat(150) });
    store.close();
  };
  fill(first, 'A');
  fill(second, 'B');
  const start = await first.cli(a, 'brief');
  assert.ok(start.nextOffset);
  const args = ['brief', '--snapshot', start.snapshot, '--offset', String(start.nextOffset)];
  const same = await first.cli(a, ...args);
  assert.equal(same.items[0].id, 'id' + start.nextOffset);
  for (const result of [await second.cli(a, ...args), await first.cli(b, ...args),
    await first.cli(a, ...args, '--role', 'build')]) assert.equal(result.error?.code, 'BRIEF_STALE');
  const mcp = await connect(t, second.root, a);
  const resume = { snapshot: start.snapshot, offset: start.nextOffset };
  assert.equal((await mcp('shift_brief', resume)).error?.code, 'BRIEF_STALE');
  fs.renameSync(path.join(first.root, '.nomera-shift'), path.join(first.root, 'original'));
  initializeProject(first.root, { id: 'brief-test' });
  fill(first, 'C');
  assert.equal((await first.cli(a, ...args)).error?.code, 'BRIEF_STALE');
});

// Exercise the real caller-bound operations. A successful read alone cannot
// establish that the indicated actor can use the suggested evidence.
for (const era of ['legacy', 'modern']) {
  test('N4a ' + era + ' manual review and finish follow the assigned actors and the current evidence', async t => {
    const f = fixture(t, { acceptance: { technicalAcceptance: 'current-holder', manualReviewerSessionIds: [c.sessionUuid] },
      policy: { coordinatorSessionUuids: [b.sessionUuid] } });
    const store = f.open();
    fs.writeFileSync(path.join(f.root, 'proof.txt'), 'Observed five words in total');
    const holder = await connect(t, f.root, a, undefined, era);
    const reviewer = await connect(t, f.root, c, undefined, era);
    const other = await connect(t, f.root, b, undefined, era);
    const task = 'job';
    const criterion = era === 'legacy' ? 'Read five words' : { type: 'manual', description: 'Read five words' };
    const made = f.make(store, task, { acceptance: { criterion }, title: 'Long title '.repeat(190) });
    const brief = caller => caller('shift_brief', { task });
    assert.match((await brief(holder)).verification, /claim/i);
    store.claimTask(task, {}, fence(a, made));
    const input = () => {
      const row = store.getTask(task);
      return { taskId: task, requestId: randomUUID(), expectedRevision: row.revision,
        assignmentId: row.assignment.id, assignmentGeneration: row.assignmentGeneration };
    };
    const review = (caller, decision) => caller('shift_tasks_review', { ...input(), decision,
      artifact: 'proof.txt', reason: decision === 'accepted' ? 'Five words' : 'Recheck the file' });
    const initial = await brief(holder);
    assert.ok(initial.omitted);
    assert.match(initial.verification, /request.*reviewer/i);
    assert.equal((await f.cli(a, 'brief', '--task', task)).verification, initial.verification);
    assert.equal((await brief(other)).verification, initial.verification);
    assert.equal((await review(holder, 'accepted')).error.code, 'NOT_AUTHORIZED');
    assert.equal((await brief(reviewer)).verification, 'task review');
    assert.ok((await review(reviewer, 'rejected')).ok);
    assert.match((await brief(holder)).verification, /reject.*reviewer/i);
    assert.match((await brief(reviewer)).verification, /reject.*task review/i);
    const accepted = await review(reviewer, 'accepted');
    assert.ok(accepted.ok, JSON.stringify(accepted));
    const ref = store.getTask(task).currentTechnicalReview.ref;
    store.commentTask(task, { text: 'Neutral update' }, fence(a, store.getTask(task)));
    for (const card of [await brief(holder), await f.cli(a, 'brief', '--task', task)]) {
      assert.match(card.verification, /checks.*task finish.*reviewRef/i);
      assert.equal(card.currentTechnicalReview.reviewRef, ref);
      assert.equal(card.lastVerified, null);
    }
    for (const caller of [reviewer, other]) assert.match((await brief(caller)).verification, /holder.*checks/i);
    const finish = await holder('shift_tasks_finish', { ...input(), verification: { ref } });
    assert.ok(finish.ok, JSON.stringify(finish));
    assert.equal(store.getTask(task).state, 'completed');
  });
}

test('N4a automatic verification belongs to the live holder and requires a supported criterion', async t => {
  const sha = value => createHash('sha256').update(value).digest('hex');
  const bytes = 'package';
  const manifest = JSON.stringify({ files: [{ path: 'proof.txt', bytes: bytes.length, sha256: sha(bytes) }] });
  const f = fixture(t, { deployments: { demo: { root: 'installed',
    manifest: { path: 'manifest.json', sha256: sha(manifest) } } },
    policy: { coordinatorSessionUuids: [b.sessionUuid] } });
  fs.mkdirSync(path.join(f.root, 'installed'));
  fs.writeFileSync(path.join(f.root, 'installed', 'proof.txt'), bytes);
  fs.writeFileSync(path.join(f.root, 'manifest.json'), manifest);
  const store = f.open();
  const readers = await Promise.all(['legacy', 'modern'].map(era => connect(t, f.root, a, undefined, era)));
  const other = await connect(t, f.root, b);
  for (const [id, flags] of [['hash', ['--artifact', 'installed/proof.txt', '--sha256', sha(bytes)]],
    ['deploy', ['--deployment', 'demo']]]) {
    const created = await f.cli(a, 'task', 'create', '--id', id, '--title', id, '--acceptance', 'Check files',
      '--request-id', randomUUID(), ...flags);
    assert.ok(created.ok, JSON.stringify(created));
    store.claimTask(id, {}, fence(a, store.getTask(id)));
    assert.match((await other('shift_brief', { task: id })).verification, /holder/i);
    assert.equal((await other('shift_tasks_verify', { taskId: id, requestId: randomUUID() })).error.code, 'NOT_CURRENT_HOLDER');
    assert.equal((await f.cli(a, 'brief', '--task', id)).verification, 'task verify');
    assert.ok((await f.cli(a, 'task', 'verify', id, '--request-id', randomUUID())).verificationRef);
    for (const read of readers) {
      assert.equal((await read('shift_brief', { task: id })).verification, 'task verify');
      assert.ok((await read('shift_tasks_verify', { taskId: id, requestId: randomUUID() })).verificationRef);
    }
  }
  for (const type of ['custom', 'deployment-manifest', 'sha256']) {
    const task = f.make(store, type, { role: null, acceptance: { criterion: { type } } });
    store.claimTask(type, {}, fence(a, task));
    assert.match((await readers[0]('shift_brief', { task: type })).verification, /criterion/i);
  }
});

test('N4a reviewer authority, independence and review bindings survive compact rendering', async t => {
  const f = fixture(t, { acceptance: { technicalAcceptance: 'current-holder',
    manualReviewerSessionIds: [a.sessionUuid, c.sessionUuid] } });
  const store = f.open();
  fs.writeFileSync(path.join(f.root, 'proof.txt'), 'agreed');
  const criterion = { type: 'manual', description: 'Review', independentReview: { authors: [a.sessionUuid],
    subject: { ref: 'proof.txt', sha256: createHash('sha256').update('agreed').digest('hex'), revision: 'v1' } } };
  const id = 'independent';
  store.claimTask(id, {}, fence(a, f.make(store, id, { acceptance: { criterion } })));
  const holder = await connect(t, f.root, a, 'q'.repeat(510));
  const read = async () => (await holder('shift_brief', { task: id })).verification;
  assert.match(await read(), /request.*reviewer/i);
  const review = who => f.cli(who, 'task', 'review', id, '--decision', 'accepted', '--artifact', 'proof.txt',
    '--reason', 'Reviewed v1', '--request-id', randomUUID());
  assert.equal((await review(a)).error.code, 'REVIEW_AUTHOR_CONFLICT');
  const accepted = await review(c);
  assert.ok(accepted.reviewRef, JSON.stringify(accepted));
  assert.match(await read(), /checks.*task finish.*reviewRef/i);
  store.commentTask(id, { kind: 'question', text: 'New question' }, fence(b, store.getTask(id)));
  assert.match(await read(), /stale.*reviewer/i);
  assert.ok((await review(c)).reviewRef);
  assert.match(await read(), /outstanding finish checks/i);
  const profile = path.join(f.root, '.nomera-shift', 'profile.json');
  const config = JSON.parse(fs.readFileSync(profile));
  config.acceptance.manualReviewerSessionIds = [a.sessionUuid];
  fs.writeFileSync(profile, JSON.stringify(config));
  assert.match((await f.cli(a, 'brief', '--task', id)).verification, /no eligible.*reviewer/i);
});

function expiredPeers(f, generation = 1) {
  return imported(f, ['absent', 'nil'], tasks => {
    for (const task of tasks) {
      task.role = 'build';
      task.priority = task.id === 'absent' ? 1 : 2;
      task.assignmentGeneration = task.assignment.generation = generation;
      if (task.id === 'nil') task.assignment.holder = c;
    }
  });
}

test('L-01 two expired unnamed imports allow independent CLI and MCP takeovers', async t => {
  const f = fixture(t, { roles: [{ id: 'build', capacity: 2 }] }), store = expiredPeers(f);
  const first = store.getTask('absent'), second = store.getTask('nil');
  const mcp = await connect(t, f.root, a);
  const brief = await f.cli(b, 'brief', '--task', first.id);
  assert.equal(brief.assignment, 'expired');
  assert.equal(brief.takeover.available, true, JSON.stringify(brief.takeover));
  assert.equal((await mcp('shift_brief', { takeovers: true })).total, 2);
  const changes = (await mcp('shift_changes', { task: second.id })).items[0].now;
  const blocker = (await f.cli(b, 'blockers', '--task', first.id)).items[0];
  for (const row of [changes, blocker]) {
    assert.equal(row.lease, 'expired');
    assert.equal(row.assignmentIdMissing, true);
    assert.equal(row.occupancy, undefined);
  }
  const args = take(first, randomUUID(), ['--missing-id']);
  assert.ok((await f.cli(b, ...args)).ok);
  assert.deepEqual(store.getTask(second.id), second);
  assert.ok((await f.cli(b, ...args)).ok);
  const input = { taskId: second.id, expectedRevision: second.revision,
    assignmentGeneration: second.assignmentGeneration, assignmentId: { missing: true },
    requestId: randomUUID(), reason: 'Expired', next: 'Inspect' };
  const result = await mcp('shift_tasks_takeover', input);
  assert.ok(result.ok, JSON.stringify(result));
  assert.ok((await mcp('shift_tasks_takeover', input)).ok);
  for (const [prior, holder] of [[first, b], [second, a]]) {
    const current = store.getTask(prior.id);
    assert.equal(current.assignment.holder.sessionUuid, holder.sessionUuid);
    assert.ok(current.assignment.id);
    assert.equal(current.assignmentGeneration, prior.assignmentGeneration + 1);
    const events = store.events({ taskId: prior.id }).items.filter(e => e.action === 'takeover');
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].details.previousAssignment, prior.assignment);
  }
});

test('L-01 explicit generation zero survives import and remains distinct from missing data', async t => {
  const f = fixture(t), store = expiredPeers(f, 0);
  assert.equal((await f.cli(b, 'brief', '--takeovers')).total, 2);
  const joined = await f.cli(b, 'role', 'join', '--request-id', randomUUID());
  assert.equal(joined.taskId, 'absent', JSON.stringify(joined));
  assert.equal(joined.selection.action, 'takeover');
  assert.equal(store.getTask('absent').assignmentGeneration, 1);
  assert.equal(store.getTask('nil').assignmentGeneration, 0);
  const second = await f.cli(a, ...take(store.getTask('nil'), randomUUID(), ['--missing-id']));
  assert.ok(second.ok, JSON.stringify(second));
  assert.equal(store.getTask('nil').assignmentGeneration, 1);
});

test('L-01 join reclaims one expired import and respects the last productive seat', async t => {
  const f = fixture(t, { roles: [{ id: 'build', capacity: 1 }] }), store = expiredPeers(f);
  const first = store.getTask('absent'), second = store.getTask('nil');
  const joined = await f.cli(b, 'role', 'join', '--request-id', randomUUID());
  assert.equal(joined.taskId, first.id, JSON.stringify(joined));
  assert.equal(joined.selection.action, 'takeover');
  const stale = await f.cli(c, ...take(first, randomUUID(), ['--missing-id']));
  assert.equal(stale.error.code, 'REVISION_CONFLICT');
  assert.equal((await f.cli(a, 'brief', '--takeovers')).total, 0);
  const refused = await f.cli(a, ...take(second, randomUUID(), ['--missing-id']));
  assert.equal(refused.error.code, 'ROLE_BUSY');
  assert.deepEqual(store.getTask(second.id), second);
});

for (const [id, era] of [['absent', 'legacy'], ['nil', 'modern']]) {
  test('L-01 uncertain target and peer both refuse takeover without effects: ' + id, async t => {
    const f = fixture(t, { roles: [{ id: 'build', capacity: 2 }] });
    f.options.rolePolicies = { build: { capacity: 2 } };
    const store = imported(f, ['absent', 'nil'], tasks => {
      for (const task of tasks) {
        task.role = 'build';
        task.priority = task.id === id ? 1 : 2;
        if (task.id !== id) continue;
        if (id === 'absent') delete task.assignment.holder;
        else task.assignment.holder.sessionUuid = 'invalid';
      }
    });
    const peer = id === 'absent' ? 'nil' : 'absent';
    const current = store.getTask(id), other = store.getTask(peer), events = store.events().items;
    const mcp = await connect(t, f.root, b, undefined, era);
    const card = await f.cli(b, 'brief', '--task', id);
    assert.equal(card.assignment, 'unknown');
    assert.equal(card.takeover.available, false);
    assert.equal((await mcp('shift_brief', { takeovers: true })).total, 0);
    assert.equal((await f.cli(b, 'task', 'next')).task?.id, undefined);
    assert.equal(store.nextTask({ actor: b, includeExpired: true, role: 'build' }), null);
    const requestId = randomUUID();
    const cli = await f.cli(b, ...take(current, requestId, ['--missing-id']));
    const input = { taskId: id, requestId: randomUUID(), expectedRevision: current.revision,
      assignmentGeneration: current.assignmentGeneration, assignmentId: { missing: true },
      reason: 'Expired', next: 'Inspect' };
    const rpc = await mcp('shift_tasks_takeover', input);
    for (const result of [cli, rpc]) {
      assert.equal(result.error?.code, 'ASSIGNMENT_HOLDER_UNKNOWN', JSON.stringify(result));
      assert.equal(result.effect, 'absent');
    }
    const blocked = await f.cli(b, ...take(other, randomUUID(), ['--missing-id']));
    assert.equal(blocked.error.code, 'ROLE_OCCUPANCY_UNKNOWN');
    assert.equal(store.getRequest(requestId), null);
    assert.equal(store.getRequest(input.requestId), null);
    assert.deepEqual(store.events().items, events);
    assert.deepEqual(store.getTask(id), current);
    assert.deepEqual(store.getTask(peer), other);
    // Explicit cancellation is a separate authorized operation.
    store.cancelTask(id, { reason: 'Retire damaged import' }, fence(b, current));
    assert.equal(store.getTask(id).state, 'cancelled');
    assert.equal(store.nextTask({ actor: b, includeExpired: true }).id, peer);
  });
}

test('L-01 missing target holder with a named ID skips only the affected role', t => {
  const f = fixture(t), store = imported(f, ['literal', 'free'], tasks => {
    const target = tasks.find(task => task.id === 'literal');
    target.assignment.holder = null;
    target.role = 'build';
    target.priority = 0;
  });
  const task = store.getTask('literal');
  assert.equal(task.assignment.id, 'null');
  assert.equal(store.nextTask({ actor: b, includeExpired: true }).id, 'free');
  const request = fence(b, task);
  assert.throws(() => store.takeoverTask(task.id, { reason: 'Expired', nextAction: 'Inspect' }, request),
    { code: 'ASSIGNMENT_HOLDER_UNKNOWN' });
  assert.equal(store.getRequest(request.requestId), null);
  assert.deepEqual(store.getTask(task.id), task);
});

test('personal next prefers ready assignments, scopes work and explains skipped cards without changing them', async t => {
  const f = fixture(t, { roles: [{ id: 'build', capacity: 2, criticality: 'low' },
    { id: 'archive', capacity: 2, criticality: 'critical' }] });
  const old = f.open({ now: () => Date.now() - 7200000 });
  old.claimTask('old', {}, fence(b, f.make(old, 'old', { role: 'archive', priority: 0 })));
  const s = f.open();
  f.make(s, 'other', { role: 'archive', priority: 0 });
  f.make(s, 'available', { priority: 4 });
  s.claimTask('mine', {}, fence(a, f.make(s, 'mine', { priority: 3 })));
  s.claimTask('blocked', {}, fence(a, f.make(s, 'blocked', { priority: 0 })));
  s.editTask('blocked', { blocker: 'Needs input' }, fence(b, s.getTask('blocked')));
  const before = s.events({ limit: 50 });
  const next = (...args) => f.cli(a, 'task', 'next', ...args);
  const own = await next();
  assert.equal(own.task.id, 'mine');
  assert.equal(own.selection.action, 'continue');
  assert.equal(own.selection.skipped.blocked, 1);
  assert.match(own.task.selectionReason, /without_claim/);
  const agent = await connect(t, f.root, a);
  const advice = args => agent('shift_tasks_next', args);
  assert.deepEqual((await advice({})).selection, own.selection);
  const alternate = await next('--skip', 'mine');
  assert.equal(alternate.task.id, 'available');
  assert.equal(alternate.selection.basis, 'heldRole');
  assert.deepEqual((await advice({ skip: 'mine' })).selection, alternate.selection);
  assert.equal((await next('--role', 'archive')).task.id, 'other');
  const file = path.join(f.root, '.nomera-shift', 'profile.json');
  const config = JSON.parse(fs.readFileSync(file));
  config.policy.focusTaskIds = ['blocked', 'other'];
  fs.writeFileSync(file, JSON.stringify(config));
  assert.equal((await next()).task.id, 'other');
  const empty = await advice({ role: 'build' });
  assert.equal(empty.task, null);
  assert.equal(empty.selection.skipped.blocked, 1);
  assert.equal(empty.selection.skipped.outsideScope, 1);
  assert.deepEqual(s.events({ limit: 50 }), before);
});

test('personal next leaves a pending run alone, suppresses unrelated expired work and keeps explicit takeover', async t => {
  const f = fixture(t, { roles: [{ id: 'build', capacity: 2 }, { id: 'archive', capacity: 1 }] });
  const old = f.open({ now: () => Date.now() - 7200000 });
  old.claimTask('old', {}, fence(b, f.make(old, 'old', { role: 'archive' })));
  const s = f.open();
  s.claimTask('held', {}, fence(a, f.make(s, 'held')));
  s.waitTask('held', { run: { runId: 'running', attemptId: 'first' },
    nextAction: 'Inspect the existing run' }, fence(a, s.getTask('held')));
  const read = await f.cli(a, 'task', 'next');
  assert.equal(read.task, null, JSON.stringify(read));
  assert.equal(read.selection.skipped.inspectRun, 1);
  assert.equal(read.selection.skipped.expiredOutsideFocus, 1);
  assert.equal((await f.cli(a, 'task', 'next', '--role', 'archive')).selection.action, 'takeover');
  const mcp = await connect(t, f.root, a);
  assert.equal((await mcp('shift_tasks_next', { role: 'archive' })).selection.action, 'takeover');
  assert.equal((await f.cli(a, 'brief', '--takeovers')).items[0].id, 'old');
  assert.equal(s.getTask('held').run.runId, 'running');
});

test('live reviewer role follows transfer, excludes holder and authors, rechecks at finish, preserves replay', async t => {
  const f = fixture(t, { acceptance: { technicalAcceptance: 'current-holder',
    manualReviewerRoleIds: ['review'], manualReviewerSessionIds: [a.sessionUuid, b.sessionUuid] },
    roles: [{ id: 'build', capacity: 1 }, { id: 'review', capacity: 3 }] });
  const s = f.open();
  fs.writeFileSync(path.join(f.root, 'proof.txt'), 'exact');
  const criterion = { type: 'manual', description: 'Exact', independentReview: { authors: [b.sessionUuid],
    subject: { ref: 'proof.txt', sha256: createHash('sha256').update('exact').digest('hex'), revision: 'v1' } } };
  const id = 'package';
  s.claimTask(id, {}, fence(a, f.make(s, id, { acceptance: { criterion } })));
  const card = () => f.cli(a, 'brief', '--task', id);
  const seat = (name, who) => s.claimTask(name, {}, fence(who, f.make(s, name, { role: 'review' })));
  const review = (who, request = randomUUID()) => f.cli(who, 'task', 'review', id, '--decision', 'accepted',
    '--reason', 'Checked', '--artifact', 'proof.txt', '--request-id', request);
  const finish = ref => f.cli(a, 'task', 'finish', id, '--evidence', ref, '--request-id', randomUUID());
  assert.equal((await f.cli(a, 'brief')).reviewers.live, 0);
  assert.match((await card()).reviewers.warning, /No independent/);
  assert.equal((await review(b)).error.code, 'NOT_AUTHORIZED');
  seat('self', a);
  seat('author', b);
  assert.equal((await review(a)).error.code, 'NOT_AUTHORIZED');
  assert.equal((await review(b)).error.code, 'REVIEW_AUTHOR_CONFLICT');
  assert.equal((await card()).reviewers.live, 0);
  seat('inspector', c);
  const client = await connect(t, f.root, c);
  const current = await client('shift_brief', { task: id });
  assert.equal(current.reviewers.live, 1);
  assert.equal(current.verification, 'task review');
  const row = s.getTask(id);
  const request = { taskId: id, requestId: randomUUID(), decision: 'accepted', reason: 'Read',
    artifact: 'proof.txt', expectedRevision: row.revision, assignmentId: row.assignment.id,
    assignmentGeneration: row.assignmentGeneration };
  const accepted = (await client('shift_tasks_review', request)).result;
  assert.ok(accepted.reviewRef, JSON.stringify(accepted));
  const d = person('Replacement');
  s.transferTask('inspector', { to: d, reason: 'Shift change' }, fence(c, s.getTask('inspector')));
  assert.equal((await client('shift_tasks_review', request)).result.reviewRef, accepted.reviewRef);
  assert.equal((await review(c)).error.code, 'NOT_AUTHORIZED');
  assert.equal((await finish(accepted.reviewRef)).error.code, 'NOT_AUTHORIZED');
  const replacement = await review(d);
  assert.ok(replacement.reviewRef, JSON.stringify(replacement));
  assert.ok((await finish(replacement.reviewRef)).ok);
  assert.equal(s.getTask(id).state, 'completed');
});

test('a configured reviewer list without active seats is visible even on legacy profiles', async t => {
  const f = fixture(t, { acceptance: { manualReviewerSessionIds: [b.sessionUuid, c.sessionUuid] } });
  const s = f.open();
  s.claimTask('work', {}, fence(a, f.make(s, 'work')));
  const brief = () => f.cli(a, 'brief', '--task', 'work');
  const result = await brief();
  assert.equal(result.reviewers.live, 0);
  assert.match(result.reviewers.warning, /live assignment/);
  assert.match(result.verification, /authorized reviewer/i);
  s.claimTask('extra', {}, fence(c, f.make(s, 'extra')));
  assert.deepEqual((await brief()).reviewers, { live: 1 });
});

test('live reviewer authority expires before commit and leaves no stale acceptance', t => {
  const f = fixture(t);
  let clock = Date.now();
  const s = f.open({ now: () => clock, leaseMs: 30000, rolePolicies: { build: { capacity: 3 } },
    manualReviewerRoleIds: ['build'], inspectReviewEvidence: () => {
      clock += 20001;
      return { ref: 'review', realPath: path.join(f.root, 'review'), sha256: 'a'.repeat(64), bytes: 7 };
    } });
  s.claimTask('reviewer', {}, fence(b, f.make(s, 'reviewer')));
  clock += 10000;
  s.claimTask('work', {}, fence(a, f.make(s, 'work')));
  const before = s.getTask('work');
  const review = () => s.reviewTask('work', { decision: 'accepted', rationale: 'Read it', artifactRef: 'review' },
    fence(b, before));
  assert.throws(review, { code: 'ASSIGNMENT_EXPIRED' });
  assert.throws(review, { code: 'NOT_AUTHORIZED' });
  assert.deepEqual(s.getTask('work'), before);
});

test('personal next prefers recent work at equal priority and can skip one held task', async t => {
  const f = fixture(t);
  let clock = Date.now() - 15000;
  const s = f.open({ now: () => clock });
  for (const name of ['old', 'current']) {
    s.claimTask(name, {}, fence(a, f.make(s, name)));
    clock += 5000;
  }
  const offered = await f.cli(a, 'task', 'next');
  assert.equal(offered.task.id, 'current');
  assert.equal(offered.selection.skipped.lowerRank, 1);
  assert.equal((await f.cli(a, 'task', 'next', '--skip', 'current')).task.id, 'old');
});

test('live reviewer roles reject malformed configuration, empty roles and expired grants', async t => {
  const f = fixture(t, { acceptance: { manualReviewerRoleIds: ['build'], manualReviewerSessionIds: [c.sessionUuid] } });
  const old = f.open({ now: () => Date.now() - 7200000 });
  old.claimTask('old', {}, fence(c, f.make(old, 'old')));
  const s = f.open();
  s.claimTask('work', {}, fence(a, f.make(s, 'work')));
  const review = () => f.cli(c, 'task', 'review', 'work', '--reason', 'Checked', '--decision', 'accepted',
    '--artifact', 'absent.txt', '--request-id', randomUUID());
  assert.equal((await review()).error.code, 'NOT_AUTHORIZED');
  const file = path.join(f.root, '.nomera-shift', 'profile.json');
  const config = JSON.parse(fs.readFileSync(file));
  for (const roles of [[], null, 'build', ['build', 'build'], [' '], ['retired']]) {
    config.acceptance.manualReviewerRoleIds = roles;
    fs.writeFileSync(file, JSON.stringify(config));
    assert.equal((await review()).error.code,
      JSON.stringify(roles) === '[]' || roles?.[0] === 'retired' ? 'NOT_AUTHORIZED' : 'INVALID_MANUAL_REVIEW_POLICY');
  }
});

test('F-01 reviewer expiry refreshes coverage without replacing an unchanged queue cursor', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture(t), s = f.open({ leaseMs: 1000 });
  for (let i = 0; i < 15; i++) f.make(s, 'row-' + i);
  const seat = f.make(s, 'seat', { role: 'review' });
  s.claimTask(seat.id, {}, fence(b, seat));
  const profile = { ...f.profile, roles: [{ id: 'build', capacity: 4 }, { id: 'review', capacity: 1 }] };
  const read = (input = {}) => readBrief(profile, input, a, createExecutionContext(),
    page => Buffer.byteLength(JSON.stringify(page)) <= 1500);
  for (const [field, values, other] of [
    ['manualReviewerRoleIds', ['review'], ['other']],
    ['manualReviewerSessionIds', [b.sessionUuid], [a.sessionUuid]],
  ]) {
    profile.acceptance = { [field]: values };
    const first = read(), next = { offset: first.nextOffset, snapshot: first.snapshot };
    assert.ok(next.offset > 0);
    const id = read(next).items[0].id;
    assert.equal(first.reviewers.live, 1);
    t.mock.timers.tick(1001);
    const after = read(next);
    assert.equal(after.items[0].id, id);
    assert.equal(after.reviewers.live, 0);
    assert.match(after.reviewers.warning, /No independent reviewer/);
    profile.acceptance = { [field]: other };
    assert.throws(() => read(next), { code: 'BRIEF_STALE' });
    if (field === 'manualReviewerRoleIds') s.takeoverTask(seat.id,
      { reason: 'Seat expired', nextAction: 'Review' }, fence(b, s.getTask(seat.id)));
  }
});

test('restoring an assignment keeps a later checkpoint beside next until the plan changes', async t => {
  const f = fixture(t), s = f.open({ now: () => Date.now() - 7200000 });
  const id = 'restore-plan', get = () => s.getTask(id);
  const next = 'Build the package';
  s.claimTask(id, {}, fence(a, f.make(s, id, { nextAction: next })));
  s.renewTask(id, { progress: 'Build passed', evidence: 'log:success' },
    { ...fence(a, get()), expectedRenewalNumber: 0 });
  const at = get().assignment.renewedAt;
  const join = await f.cli(b, 'role', 'join', '--request-id', randomUUID());
  assert.equal(join.selection.action, 'takeover');
  assert.equal(get().nextAction, next);
  const mcp = await connect(t, f.root, b);
  for (const card of [
    (await f.cli(b, 'task', 'next')).task,
    (await f.cli(b, 'role', 'next')).task,
    (await f.cli(b, 'task', 'show', id)).task,
    await f.cli(b, 'brief', '--task', id),
    (await f.cli(b, 'brief', '--me')).items[0],
    await mcp('shift_brief', { task: id }),
    (await mcp('shift_brief', { me: true })).items[0],
  ]) {
    assert.equal(card.next ?? card.nextAction, next);
    assert.equal(card.nextUpdate?.source, 'progress');
    assert.equal(card.nextUpdate.at, at);
    assert.equal(card.nextUpdate.order, 'newer');
    assert.equal(card.nextUpdate.excerpt, 'Build passed');
    assert.match(card.nextUpdate.warning, /before repeating/i);
  }
  const writer = f.open();
  writer.commentTask(id, { text: 'Artifact published' }, fence(b, get()));
  const show = async () => (await f.cli(b, 'task', 'show', id)).task;
  assert.equal((await show()).nextUpdate.excerpt, 'Artifact published');
  writer.commentTask(id, { kind: 'question', text: 'Ready?' }, fence(b, get()));
  assert.equal((await show()).nextUpdate.source, 'note');
  writer.editTask(id, { nextAction: 'Inspect the artifact' }, fence(b, get()));
  assert.equal((await show()).nextUpdate, undefined);
  const renew = (text, extra = {}) => writer.renewTask(id, { progress: text, evidence: 'log', ...extra },
    { ...fence(b, get()), expectedRenewalNumber: get().assignment.renewalNumber });
  renew('Artifact checked');
  assert.equal((await show()).nextUpdate.excerpt, 'Artifact checked');
  renew('Checked again', { nextAction: 'Inspect the artifact' });
  assert.equal((await show()).nextUpdate, undefined);
});

test('a later note remains visible on compact briefs and restored cards without replacing the instruction', async t => {
  const f = fixture(t), s = f.open({ now: () => 1800000000000 });
  const id = 'note', nextAction = 'Build once';
  const get = () => s.getTask(id);
  s.claimTask(id, {}, fence(a, f.make(s, id, { title: 'Large '.repeat(1000), nextAction })));
  s.commentTask(id, { text: 'Already built ' + '\u{1F600}'.repeat(5000) }, fence(a, get()));
  const at = get().comments.at(-1).createdAt;
  s.reassignTask(id, { to: b, reason: 'Recover' }, fence(c, get()));
  const brief = await f.cli(b, 'brief', '--task', id);
  assert.equal(brief.nextAction, nextAction);
  assert.equal(brief.nextUpdate.source, 'note');
  assert.equal(brief.nextUpdate.at, at);
  assert.equal(brief.nextUpdate.order, 'newer');
  assert.match(brief.nextUpdate.excerpt, /^Already built/);
  assert.ok(brief.nextUpdate.excerpt.isWellFormed());
  assert.ok(brief.detail);
  const full = get();
  assert.ok(!JSON.stringify(full.nextUpdate).includes('Already built'));
  assert.equal(full.comments.length, 1);
});

test('legacy recovery labels unknown plan order and a changed plan clears the hint', async t => {
  const f = fixture(t);
  const s = imported(f, ['absent'], ([card]) => {
    card.assignment.renewedAt = card.assignment.claimedAt;
    card.assignment.progress = 'Old build result';
    card.assignment.evidence = 'fixture:old';
    delete card.nextUpdate;
  });
  const result = await f.cli(b, 'role', 'join', '--request-id', randomUUID());
  assert.equal(result.selection.action, 'takeover');
  const read = () => f.cli(b, 'brief', '--task', 'absent');
  const first = await read();
  assert.equal(first.nextUpdate.order, 'unknown');
  assert.equal(first.nextUpdate.excerpt, 'Old build result');
  s.editTask('absent', { nextAction: 'Verify the saved output' }, fence(b, s.getTask('absent')));
  assert.equal((await read()).nextUpdate, undefined);
});

for (const alternative of ['tester', null]) {
  test('personal next skips a removed role with ' + (alternative ?? 'no alternative'), async t => {
    const tester = { id: 'tester', capacity: 1 };
    const f = fixture(t, { roles: [{ id: 'developer', capacity: 2 }, tester] });
    const s = f.open();
    const held = f.make(s, 'held', { role: 'developer' });
    const removed = f.make(s, 'removed', { role: 'developer', priority: 0 });
    if (alternative) f.make(s, 'available', { role: alternative, priority: 4 });
    s.claimTask(held.id, {}, fence(a, held));
    s.editTask(held.id, { blocker: 'Dependency' }, fence(a, s.getTask(held.id)));
    const file = f.profile.profileFile;
    const profile = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...profile, roles: [tester] }));
    const caller = await connect(t, f.root, a);
    const before = s.getTask(held.id), events = s.events({ limit: 50 });
    const check = async (id, action, cli = [], input = {}) => {
      const viaCLI = await f.cli(a, 'task', 'next', ...cli);
      const viaMCP = await caller('shift_tasks_next', input);
      for (const result of [viaCLI, viaMCP]) {
        assert.equal(result.ok, true, JSON.stringify(result));
        assert.equal(result.task === null ? null : result.task.id, id);
        assert.equal(result.selection.action, action);
        if (action !== 'continue') assert.equal(result.selection.skipped.roleNotFound, 1);
      }
      assert.deepEqual(viaMCP.selection, viaCLI.selection);
    };
    await check(alternative ? 'available' : null, alternative ? 'claim' : 'none');
    await check(null, 'none', ['--role', 'developer'], { role: 'developer' });
    assert.equal((await f.cli(a, 'task', 'claim', removed.id, '--revision', '1',
      '--request-id', randomUUID())).error.code, 'ROLE_NOT_FOUND');
    const refused = await caller('shift_tasks_claim', { taskId: removed.id, expectedRevision: 1,
      assignmentId: null, assignmentGeneration: 0, requestId: randomUUID() });
    assert.equal(refused.error.code, 'ROLE_NOT_FOUND');
    assert.deepEqual(s.getTask(removed.id), removed);
    assert.deepEqual(s.getTask(held.id), before);
    assert.deepEqual(s.events({ limit: 50 }), events);
    s.editTask(held.id, { blocker: null, reason: 'Dependency completed' }, fence(a, before));
    await check(held.id, 'continue');
    assert.deepEqual(s.getTask(held.id).assignment, before.assignment);
    if (alternative) {
      const claim = await f.cli(a, 'task', 'claim', 'available', '--revision', '1', '--request-id', randomUUID());
      assert.equal(claim.ok, true, JSON.stringify(claim));
    }
  });
}

test('personal next preserves roleless work and a profile without a role catalogue', async t => {
  for (const roles of [[{ id: 'other', capacity: 1 }], []]) {
    const f = fixture(t, { roles }), s = f.open();
    f.make(s, 'named', { role: 'old', priority: 0 });
    f.make(s, 'roleless', { role: null, priority: 4 });
    const caller = await connect(t, f.root, a, undefined, 'legacy');
    const expected = roles.length ? 'roleless' : 'named';
    for (const result of [await f.cli(a, 'task', 'next'), await caller('shift_tasks_next', {})]) {
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.task.id, expected);
      assert.equal(result.selection.action, 'claim');
    }
  }
});
