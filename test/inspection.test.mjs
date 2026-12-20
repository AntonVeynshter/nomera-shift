import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { launchTask } from '../src/launch.mjs';
import { initializeProject, loadProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { openStore } from '../src/store.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { MAX_DETAIL_BYTES } from '../src/detail-retention.mjs';
import { DETAIL_METADATA_BUDGET } from '../src/detail-retention-lock.mjs';
import { readDetailPage } from '../src/format.mjs';
import { runAdvice } from '../src/inspection.mjs';
import { readBrief } from '../src/brief.mjs';
import { readBlockers } from '../src/blockers.mjs';
import { dependencyGraph } from '../src/dependency-graph.mjs';
import { projectChanges, readChanges } from '../src/changes.mjs';

const actor = { name: 'Tester', sessionUuid: randomUUID() };
const peer = { name: 'Peer', sessionUuid: randomUUID() };
function fixture(t, options = {}, prepare) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'inspect-')));
  const profile = initializeProject(root, { id: 'inspection' });
  const snapshot = prepare?.(profile);
  const store = openStore({ ...taskStoreOptions(profile), initialize: !prepare,
    authorize: () => true, verifyEvidence: () => true, verifyInspection: () => true, ...options });
  t.after(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const fence = (id, who = actor) => {
    const task = id && store.getTask(id);
    return { actor: who, requestId: randomUUID(), ...(task && {
      expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration, expectedRenewalNumber: task.assignment?.renewalNumber }) };
  };
  const make = (id, extra) => store.createTask({ id, title: 'Verification', acceptance: 'proof',
    nextAction: 'Check output', ...extra }, fence());
  const cli = (...args) => {
    const result = execFileSync(process.execPath, [fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url)),
      ...args, '--project', root, '--agent-id', actor.sessionUuid, '--agent', actor.name], { encoding: 'utf8' });
    assert.ok(result.endsWith('\n') && Buffer.byteLength(result) <= 1792);
    return JSON.parse(result);
  };
  const call = (read, input, who = actor) => read(profile, input, who, createExecutionContext(),
    value => Buffer.byteLength(JSON.stringify(value)) < 1792);
  return { root, profile, snapshot, store, make, fence, cli, call, changes: (input = {}, who) => call(readChanges, input, who) };
}

async function sdk(t, root) {
  const [clientWire, serverWire] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'inspection-test', version: '1' },
    { capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } } });
  const send = clientWire.send.bind(clientWire), respond = serverWire.send.bind(serverWire);
  const maxId = 'Ł'.repeat(255);
  let actual;
  clientWire.send = (msg, ...rest) => {
    if (msg.method !== 'tools/call') return send(msg, ...rest);
    actual = msg.id;
    return send({ ...msg, id: maxId }, ...rest);
  };
  serverWire.send = (msg, ...rest) => {
    if (msg.id !== maxId) return respond(msg, ...rest);
    assert.ok(Buffer.byteLength(JSON.stringify(msg)) <= 2048);
    return respond({ ...msg, id: actual }, ...rest);
  };
  const service = await serveStdio(() => createCallerBoundServer({ projectPath: root, actor, env: {} }),
    { transport: serverWire });
  t.after(async () => { await client.close(); await service.close(); });
  await client.connect(clientWire);
  return async (kind, input) => {
    const result = await client.callTool({ name: 'shift_' + kind, arguments: input });
    assert.ok(Buffer.byteLength(JSON.stringify({ content: result.content })) <= 1792);
    return JSON.parse(result.content[0].text);
  };
}

test('baseline, empty interval, frozen pages, retry, suppression, filtered advancement and binding', t => {
  const f = fixture(t);
  const initial = f.changes();
  assert.ok(initial.baseline && initial.point);
  assert.deepEqual(f.changes({ after: initial.point }).items, []);
  f.make('one');
  const scope = { task: 'one' };
  const taskPoint = f.changes(scope).point;
  f.make('two');
  for (let i = 0; i < 65; i++) f.store.commentTask('two', { text: 'note ' + i }, f.fence('two'));
  const empty = f.changes({ ...scope, after: taskPoint });
  assert.deepEqual(empty.items, []);
  assert.ok(empty.page && !empty.point);
  assert.ok(f.changes({ ...scope, page: empty.page }).point);
  let r = f.changes({ after: initial.point });
  const through = r.through, seq = [];
  f.make('later');
  while (true) {
    for (const item of r.items) seq.push(...item.events.map(e => e.seq));
    if (!r.page) break;
    assert.equal(r.point, undefined);
    const query = { page: r.page };
    r = f.changes(query);
    assert.deepEqual(f.changes(query).items, r.items);
    assert.equal(r.through, through);
  }
  assert.deepEqual(seq.sort((a,b) => a-b), Array.from({ length: through }, (_, i) => i + 1));
  assert.equal(f.changes({ after: r.point }).items[0].id, 'later');
  for (const run of [() => f.changes({ after: r.point, role: 'test' }),
    () => f.changes({ after: r.point }, peer), () => fixture(t).changes({ after: r.point })])
    assert.throws(run, { code: 'INSPECTION_CURSOR' });
});

test('personal transfer preserves prior progress. Renew, questions, resolution and read noise stay distinct', async t => {
  const f = fixture(t);
  const id = 'x';
  f.make(id);
  f.store.claimTask(id, {}, f.fence(id));
  const baseline = f.cli('changes', '--me');
  f.store.renewTask(id, { progress: 'done ✅', evidence: 'log' }, f.fence(id));
  const current = f.cli('changes', '--me', '--after', baseline.point);
  assert.equal(current.through, baseline.through);
  assert.equal(current.items[0].now.progress.progress, 'done ✅');
  f.store.commentTask(id, { kind: 'question', text: 'Why?' }, f.fence(id, peer));
  const q = f.store.getTask(id).comments[0].id;
  f.store.markQuestionRead(id, q, f.fence(id));
  f.store.resolveQuestion(id, q, { resolution: 'Because' }, f.fence(id));
  f.store.transferTask(id, { to: peer, reason: 'review' }, f.fence(id));
  const before = [f.store.events(), f.store.getTask(id)];
  const tool = await sdk(t, f.root);
  const first = await tool('changes', { me: true, after: current.point });
  assert.equal(first.suppressed, 1, JSON.stringify(first));
  const items = [...first.items];
  let more = first.page;
  while (more) {
    const result = await tool('changes', { me: true, page: more });
    items.push(...result.items);
    more = result.page;
  }
  assert.ok(items.every(item => item.events), JSON.stringify(items));
  const events = items.flatMap(item => item.events);
  assert.deepEqual(events.map(e => e.action), ['comment', 'question_resolve', 'transfer']);
  assert.equal(events.at(-1).handoff.by, actor.sessionUuid);
  assert.equal(first.items[0].now.holder, peer.sessionUuid);
  assert.equal((await tool('changes', { actor: peer })).ok, false);
  assert.deepEqual([f.store.events(), f.store.getTask(id)], before);
});

test('completion and reopening retain both transitions and current state', t => {
  const f = fixture(t);
  f.make('job');
  f.store.claimTask('job', {}, f.fence('job'));
  const { point } = f.changes();
  f.store.finishTask('job', { verification: { ref: 'proof' } }, f.fence('job'));
  f.store.reopenTask('job', { reason: 'regression' }, f.fence('job'));
  const item = f.changes({ after: point }).items[0];
  assert.deepEqual(item.events.map(e => e.to), ['completed', 'open']);
  assert.equal(item.now.state, 'open');
});

test('journal discontinuity or reset refuses continuation instead of reporting no changes', () => {
  const store = { events: () => ({ items: [] }) };
  assert.throws(() => projectChanges({ store, point: [10, 'anchor', 1] }), { code: 'CHANGES_HISTORY' });
  store.events = () => ({ items: [{ seq: 2 }] });
  assert.throws(() => projectChanges({ store }), { code: 'CHANGES_HISTORY' });
});

test('lease expiry does not invent an event or activity', async t => {
  const f = fixture(t, { leaseMs: 500 });
  f.make('lease');
  f.store.claimTask('lease', {}, f.fence('lease'));
  const before = f.changes({ task: 'lease' });
  assert.equal(before.items[0].now.lease, 'live');
  await new Promise(resolve => setTimeout(resolve, 510));
  const later = f.changes({ task: 'lease', after: before.point });
  assert.equal(later.through, before.through);
  assert.equal(later.items[0].now.lease, 'expired');
  assert.equal(later.items[0].now.holder, undefined);
  assert.equal(later.items[0].events, undefined);
});

function all(f, input) {
  const first = f.call(readBlockers, input);
  const items = [...first.items];
  let page = first.page;
  while (page) {
    const next = f.call(readBlockers, { ...input, page });
    items.push(...next.items);
    page = next.page;
  }
  return items;
}

test('diamond counts, other condition, parallel work, changed snapshot and cross-command update', async t => {
  const f = fixture(t);
  assert.deepEqual(f.cli('blockers').items, []);
  f.make('D');
  assert.match(f.cli('blockers', '--task', 'D').items[0].action, /conditional claim/);
  f.make('B', { dependencies: ['D'] });
  f.make('C', { dependencies: ['D'] });
  f.make('A', { dependencies: ['B','C'] });
  const first = f.cli('blockers', '--task', 'A');
  assert.equal(first.items.length, 1);
  assert.deepEqual(first.items[0].path, ['A','B','D']);
  assert.equal(first.items[0].affected, 3);
  assert.equal(first.items[0].relieved, 2);
  f.make('E', { title: '"\\'.repeat(3000), nextAction: 'hello🌏'.repeat(800) });
  f.store.editTask('C', { dependencies: ['D','E'] }, f.fence('C'));
  let rows = all(f, { task: 'A' });
  assert.deepEqual(rows.map(r => [r.id, r.affected, r.relieved]), [['D',3,1],['E',2,0]]);
  const tool = await sdk(t, f.root);
  const prior = await tool('blockers', { task: 'A' });
  assert.equal(prior.items[0].id, 'D', JSON.stringify(prior));
  assert.ok(prior.page);
  const { point } = f.changes();
  f.store.claimTask('D', {}, f.fence('D'));
  f.store.finishTask('D', { verification: { ref: 'done' } }, f.fence('D'));
  assert.equal((await tool('blockers', { task: 'A', page: prior.page })).error.code, 'INSPECTION_STALE');
  assert.equal(f.changes({ after: point }).items[0].events.at(-1).action, 'technical_acceptance');
  rows = all(f, { task: 'A' });
  assert.deepEqual(rows.map(r => r.id).sort(), ['B','E']);
  assert.match(rows.find(r => r.id === 'B').action, /conditional claim/);
  f.store.reopenTask('D', { reason: 'repeat check' }, f.fence('D'));
  assert.equal(all(f, { task: 'A' })[0].affected, 3);
});

test('resource occupancy persists through transfer, unknown and failed operations remain distinct', t => {
  const f = fixture(t);
  f.make('other', { resource: 'machine' });
  f.make('mine', { resource: 'machine' });
  f.make('both', { dependencies: ['mine'] });
  f.store.claimTask('other', {}, f.fence('other'));
  const run = { runId: 'original', resourceId: 'machine' };
  f.store.waitTask('other', { run, inspection: { ...run, state: 'running' }, nextAction: 'check' }, f.fence('other'));
  f.store.transferTask('other', { to: peer, reason: 'handoff' }, f.fence('other'));
  const read = () => f.cli('blockers', '--task', 'both');
  const current = read();
  assert.equal(current.noRestart.id, 'original');
  assert.deepEqual(current.items[0].resourceWaiters, ['mine']);
  assert.equal(current.items[0].holder, peer.sessionUuid);
  for (const state of ['unknown', 'failed']) {
    f.store.resumeTask('other', { inspection: { ...run, state } }, f.fence('other', peer));
    const before = [f.store.events(), f.store.getTask('other')];
    const r = read();
    assert.equal(r.items[0].run.state, state);
    assert.deepEqual([f.store.events(), f.store.getTask('other')], before);
    if (state === 'unknown') assert.match(r.items[0].action, /No restart/);
  }
  assert.equal(f.changes({ me: true }).currentRisks, 0);
});

test('cancelled prerequisites and author decisions still gate progress across role boundaries', t => {
  const f = fixture(t);
  f.make('cancel');
  f.make('author', { acceptance: { criterion: 'verify', requiresAuthorAcceptance: true } });
  f.make('target', { role: 'team', dependencies: ['cancel', 'author'] });
  f.store.cancelTask('cancel', { reason: 'withdrawn' }, f.fence('cancel'));
  f.store.claimTask('author', {}, f.fence('author'));
  f.store.finishTask('author', { verification: { ref: 'proof' } }, f.fence('author'));
  const rows = all(f, { role: 'team' });
  assert.deepEqual(rows.map(r => r.affected), [1,1]);
  assert.deepEqual(rows.map(r => r.relieved), [0,0]);
  assert.deepEqual(rows.find(r => r.id === 'cancel').reviewDependencyOn, ['target']);
  assert.deepEqual(rows.find(r => r.id === 'author').reasons, ['author decision']);
});

test('expired work follows Store selection under explicit denial, permission and the current default', async t => {
  for (const setting of [false, true, undefined]) {
    const f = fixture(t, { now: () => Date.now() - 7200000 });
    const file = path.join(f.root, '.nomera-shift', 'profile.json');
    const config = JSON.parse(fs.readFileSync(file, 'utf8'));
    config.policy = setting === undefined ? {} : { allowExpiredAssignmentTakeover: setting };
    fs.writeFileSync(file, JSON.stringify(config));
    f.make('past');
    f.store.claimTask('past', {}, f.fence('past', peer));
    const selected = f.cli('task', 'next').task?.id === 'past';
    assert.equal(selected, setting ?? true);
    const tool = await sdk(t, f.root);
    const cli = f.cli('blockers', '--task', 'past');
    const rpc = await tool('blockers', { task: 'past' });
    for (const result of [cli, rpc]) {
      const row = result.items[0];
      assert.equal(row.lease, 'expired');
      assert.equal(row.holder, undefined);
      assert.match(row.action, selected ? /conditional takeover/ : /Candidate only/);
    }
    assert.equal(f.store.getTask('past').assignment.holder.sessionUuid, peer.sessionUuid);
  }
});

test('iterative traversal handles depth, imported cycles and unavailable prerequisites', () => {
  const tasks = Array.from({ length: 12000 }, (_, i) => ({ id: String(i), state: 'open',
    dependencies: i < 11999 ? [String(i+1)] : [] }));
  const view = { byId: new Map(tasks.map(t => [t.id,t])), tasks, selected: t => t.id === '0' };
  const walk = () => dependencyGraph(view, { task: '0' }, () => {});
  assert.equal(walk().rows[0].affected, 11999);
  tasks.at(-1).dependencies = ['2','absent'];
  const damaged = walk();
  assert.equal(damaged.complete, false);
  assert.equal(damaged.rows.length, 2);
  assert.ok(damaged.rows.every(r => r.relieved === null));
});

test('long escaped text, maximum task and RPC identifiers, no mutation or identity substitution', async t => {
  const f = fixture(t);
  const tool = await sdk(t, f.root);
  const id = '◆'.repeat(200);
  const start = f.cli('changes');
  f.make(id, { title: 'Unicode English 😀'.repeat(300), nextAction: '\\"\n'.repeat(3000) });
  const before = [f.store.getTask(id), f.store.events()];
  for (const kind of ['changes', 'blockers']) {
    const input = kind === 'changes' ? { after: start.point } : { task: id };
    const cli = f.cli(kind, ...(kind === 'changes' ? ['--after', start.point] : ['--task', id]));
    const result = await tool(kind, input);
    for (const value of [cli, result]) {
      assert.equal(value.ok, true, JSON.stringify(value));
      const item = value.items[0];
      assert.ok(item.id === id || item.detail?.startsWith('details:'));
      assert.ok(item.excerpts || item.omitted);
    }
    for (const invalid of [{ project: f.root }, { agentId: peer.sessionUuid }, { task: id, me: true }])
      assert.equal((await tool(kind, invalid)).ok, false);
  }
  assert.deepEqual([f.store.getTask(id), f.store.events()], before);
});

test('one blocker can clear while another and an independent candidate remain', t => {
  const f = fixture(t);
  for (const id of ['left','right','free']) f.make(id);
  f.make('goal', { dependencies: ['left','right','free'] });
  for (const id of ['left','right']) f.store.editTask(id, { blocker: 'decision' }, f.fence(id));
  const before = f.changes();
  const rows = all(f, { task: 'goal' });
  assert.equal(rows.filter(r => r.blocker).length, 2);
  assert.match(rows.find(r => r.id === 'free').action, /conditional claim/);
  f.store.editTask('left', { blocker: null, reason: 'answered' }, f.fence('left'));
  const removed = f.changes({ after: before.point }).items[0];
  assert.ok(removed.events[0].fields.includes('blocker'));
  assert.equal(removed.events[0].from, 'blocked');
  assert.equal(removed.events[0].to, 'open');
  assert.deepEqual(all(f, { task: 'goal' }).filter(r => r.blocker).map(r => r.id), ['right']);
});

test('release keeps the complete reason and identical next action without duplicate text', t => {
  const f = fixture(t);
  f.make('handoff');
  f.store.claimTask('handoff', {}, f.fence('handoff'));
  const { point } = f.changes();
  const reason = 'verification '.repeat(19), nextAction = 'handoff '.repeat(25);
  f.store.releaseTask('handoff', { reason, nextAction }, f.fence('handoff'));
  const changed = f.changes({ after: point });
  assert.equal(changed.items[0].events[0].reason, reason);
  assert.equal(changed.items[0].events[0].sameNextAsNow, true);
  assert.equal(changed.items[0].now.next, nextAction);
  assert.equal(changed.items[0].events[0].next, undefined);
});

test('role policy entries without tasks survive changes filters and update blocker priorities', async t => {
  const role = 'shift-chief-architect';
  const f = fixture(t, { rolePolicies: { [role]: { capacity: 1 } },
    rolePolicyAuthority: { roleIds: [role], bootstrapCoordinatorSessionUuids: [actor.sessionUuid] } });
  f.make('authority', { role });
  f.store.claimTask('authority', {}, f.fence('authority'));
  const all = f.changes().point;
  const ops = f.changes({ role: 'ops' }).point;
  const removed = f.changes({ role: 'unused' }).point;
  const unrelated = f.changes({ role: 'other' }).point;
  const update = (revision, input) => f.store.updateRolePolicy(input, { ...f.fence(), expectedPolicyRevision: revision });
  update(null, { upsert: [{ id: role, capacity: 1 }, { id: 'ops', capacity: 2, criticality: 'critical' },
    { id: 'unused', capacity: 1 }], coordinatorSessionUuids: [actor.sessionUuid] });
  update(1, { remove: ['unused'], upsert: [{ id: 'ops', capacity: 3, criticality: 'critical' }] });
  const tool = await sdk(t, f.root);
  const project = f.cli('changes', '--after', all);
  const filtered = await tool('changes', { role: 'ops', after: ops });
  for (const result of [project, filtered]) {
    assert.equal(result.items.length, 1);
    const row = result.items[0];
    assert.equal(row.id, null);
    assert.equal(row.subject, 'role_policy');
    assert.deepEqual(row.events.map(e => e.policyRevision), [1, 2]);
    assert.deepEqual(row.events[1].changedRoles, ['ops']);
    assert.deepEqual(row.events[1].removedRoles, ['unused']);
    assert.ok(result.point);
  }
  assert.deepEqual(f.changes({ role: 'other', after: unrelated }).items, []);
  assert.deepEqual(f.changes({ role: 'unused', after: removed }).items[0].events.map(e => e.policyRevision), [1, 2]);
  f.make('next', { role: 'ops' });
  assert.equal(f.changes({ after: project.point }).items[0].id, 'next');
  for (const result of [f.cli('blockers', '--task', 'next'), await tool('blockers', { task: 'next' })])
    assert.equal(result.items[0].criticality, 'critical');
});

test('inspection does not grant held-work edits and shows holder and coordinator changes', async t => {
  const f = fixture(t);
  const coordinator = { sessionUuid: randomUUID(), name: 'Coordinator' };
  const file = path.join(f.root, '.nomera-shift', 'profile.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  config.policy = { ...config.policy, coordinatorSessionUuids: [coordinator.sessionUuid] };
  fs.writeFileSync(file, JSON.stringify(config));
  f.make('held');
  f.store.claimTask('held', {}, f.fence('held', peer));
  const { point } = f.changes();
  const task = () => f.store.getTask('held');
  const edit = async who => {
    const { runCLI } = await import('../src/cli.mjs');
    const card = task();
    const result = await runCLI(['task', 'edit', 'held', '--changes', JSON.stringify({ title: who.name }),
      '--project', f.root, '--agent-id', who.sessionUuid, '--agent', who.name, '--request-id', randomUUID(),
      '--revision', String(card.revision), '--assignment', card.assignment.id, '--generation', String(card.assignmentGeneration)],
    { cwd: f.root, env: {} });
    return JSON.parse(result.output);
  };
  const before = task();
  const row = f.cli('blockers', '--task', 'held').items[0];
  assert.equal(row.holder, peer.sessionUuid);
  assert.equal(row.action, 'Coordinate with holder');
  const denied = await edit(actor);
  assert.equal(denied.error?.code ?? denied.code, 'NOT_AUTHORIZED');
  assert.deepEqual(task(), before);
  assert.equal((await edit(coordinator)).ok, true);
  assert.equal((await edit(peer)).ok, true);
  const events = f.changes({ after: point }).items.flatMap(item => item.events ?? []);
  assert.deepEqual(events.map(e => e.by), [coordinator.sessionUuid, peer.sessionUuid]);
  assert.equal(task().assignment.holder.sessionUuid, peer.sessionUuid);
});

test('release after completion leaves open work with the operation result and no restart warning', async t => {
  const f = fixture(t);
  const id = 'released', runId = 'result-1';
  f.make(id);
  f.store.claimTask(id, {}, f.fence(id));
  f.store.waitTask(id, { run: { runId }, nextAction: 'Inspect', release: false }, f.fence(id));
  f.store.resumeTask(id, { inspection: { runId, state: 'completed' } }, f.fence(id));
  const { point } = f.changes();
  f.store.releaseTask(id, { reason: 'Done', nextAction: 'Verify output' }, f.fence(id));
  const before = f.store.getTask(id);
  const tool = await sdk(t, f.root);
  const news = await tool('changes', { after: point });
  const row = news.items[0];
  assert.equal(row.events[0].to, 'open');
  const graph = f.cli('blockers', '--task', id);
  assert.equal(graph.noRestart, undefined);
  for (const item of [row.now, graph.items[0]]) {
    assert.equal(item.state, 'open');
    assert.equal(item.holder, undefined);
    assert.equal(item.run.id, runId);
    assert.equal(item.run.state, 'completed');
  }
  assert.deepEqual(f.store.getTask(id), before);
});

for (const noise of [62, 63, 64]) {
  test('personal window keeps both transfers across ' + noise + ' unrelated notes', t => {
    const f = fixture(t);
    const last = { name: 'Third', sessionUuid: randomUUID() };
    f.make('job');
    f.store.claimTask('job', {}, f.fence('job'));
    f.make('other');
    const callers = [actor, peer, last];
    const starts = callers.map(who => f.changes({ me: true }, who).point);
    for (let i = 0; i < noise; i++) f.store.commentTask('other', { text: 'Noise' }, f.fence('other'));
    f.store.transferTask('job', { to: peer, reason: 'In' }, f.fence('job'));
    f.store.transferTask('job', { to: last, reason: 'Out' }, f.fence('job', peer));
    const drain = (who, after) => {
      const events = [];
      let page;
      do {
        const input = page ? { me: true, page } : { me: true, after };
        const result = f.changes(input, who);
        if (page) assert.deepEqual(f.changes(input, who).items, result.items);
        events.push(...result.items.filter(i => i.id === 'job').flatMap(i => i.events ?? []));
        page = result.page;
        if (!page) assert.ok(result.point);
      } while (page);
      return events.map(e => e.seq);
    };
    const first = 4 + noise;
    assert.deepEqual(drain(peer, starts[1]), [first, first + 1]);
    assert.deepEqual(drain(last, starts[2]), [first + 1]);
    assert.deepEqual(drain(actor, starts[0]), [first]);
  });
}

test('cancelled run advice follows legal reopening and claim before resume', t => {
  const f = fixture(t), id = 'cancelled';
  f.make(id, { resource: 'slot' });
  f.make('other', { resource: 'slot' });
  const run = { runId: 'original', resourceId: 'slot' };
  const inspection = { ...run, state: 'unknown' };
  f.store.claimTask(id, {}, f.fence(id));
  f.store.waitTask(id, { run, inspection, nextAction: 'Inspect' }, f.fence(id));
  f.store.cancelTask(id, { reason: 'Withdrawn' }, f.fence(id));
  const read = () => [f.cli('brief', '--task', id).run.action,
    f.changes({ task: id }).firstRisk.run.action, f.cli('blockers', '--task', 'other').noRestart.action];
  for (const action of read()) assert.match(action, /No restart.*reopen/);
  assert.doesNotMatch(f.cli('brief', '--task', id).verification, /task resume/);
  assert.throws(() => f.store.resumeTask(id, { inspection }, f.fence(id)), { code: 'TASK_FINALIZED' });
  f.store.reopenTask(id, { reason: 'Review' }, f.fence(id));
  for (const action of read()) assert.match(action, /No restart.*claim/);
  assert.throws(() => f.store.claimTask('other', {}, f.fence('other')), { code: 'RESOURCE_BUSY' });
  f.store.claimTask(id, {}, f.fence(id));
  for (const action of read()) assert.match(action, /No restart.*task resume/);
  f.store.resumeTask(id, { inspection: { ...run, state: 'completed' } }, f.fence(id));
  assert.equal(f.store.getTask(id).run.runId, run.runId);
});

function importedFixture(t, seed, change, options = {}) {
  const source = fixture(t);
  seed(source);
  const exchange = (profile, operation, input) => {
    const client = createSqliteClient(taskStoreOptions(profile));
    try { return client.call(operation, input); } finally { client.close(); }
  };
  const data = exchange(source.profile, 'export');
  change(data.tasks.map(row => row.task));
  return fixture(t, options, profile => {
    assert.ok(exchange(profile, 'import', { data }).imported);
    return () => exchange(profile, 'export');
  });
}

const max = Number.MAX_SAFE_INTEGER;
const pendingWait = { run: { runId: 'original', resourceId: 'slot' }, nextAction: 'Inspect' };
const release = { reason: 'Done', nextAction: 'Verify' };
function nearLimit(t, remaining) {
  // A fresh uncertain link on the last holder is now refused. Keep the
  // legacy custody and same-run recovery test by importing that state.
  if (remaining === 2) {
    return importedFixture(t, source => {
      for (const id of ['job', 'other']) source.make(id, { resource: 'slot' });
      source.store.claimTask('job', {}, source.fence('job'));
      source.store.waitTask('job', pendingWait, source.fence('job'));
    }, tasks => {
      const job = tasks.find(task => task.id === 'job');
      job.assignment.generation = job.assignmentGeneration = max - 1;
    });
  }
  const f = importedFixture(t, source => {
    source.make('job', { resource: 'slot' });
    source.make('other', { resource: 'slot' });
  }, tasks => { tasks.find(task => task.id === 'job').assignmentGeneration = max - remaining; });
  f.store.claimTask('job', {}, f.fence('job'));
  f.store.waitTask('job', pendingWait, f.fence('job'));
  return f;
}

for (const remaining of [2, 3]) {
  test('R1 pending custody survives atomic refusals with ' + remaining + ' generations at import', t => {
    const f = nearLimit(t, remaining);
    const before = f.snapshot();
    for (const [action, input] of [['waitTask', { ...pendingWait, release: true }],
      ['releaseTask', release], ['cancelTask', { reason: 'Stop' }]]) {
      const request = f.fence('job');
      for (let i = 0; i < 2; i++) {
        assert.throws(() => f.store[action]('job', input, request), { code: 'ASSIGNMENT_GENERATION_EXHAUSTED' });
        assert.deepEqual(f.snapshot(), before);
      }
    }
    assert.throws(() => f.store.claimTask('other', {}, f.fence('other', peer)), { code: 'RESOURCE_BUSY' });
    f.store.resumeTask('job', { inspection: { ...pendingWait.run, state: 'completed' } }, f.fence('job'));
    f.store.releaseTask('job', release, f.fence('job'));
    assert.equal(f.store.getTask('job').run.runId, 'original');
    f.store.claimTask('other', {}, f.fence('other', peer));
  });
}

test('R1 last safe successor can reconcile and leave after wait or cancel and reopen', t => {
  for (const cancel of [false, true]) {
    const f = nearLimit(t, 4);
    if (cancel) {
      f.store.cancelTask('job', { reason: 'Stop' }, f.fence('job'));
      f.store.reopenTask('job', { reason: 'Check' }, f.fence('job'));
    } else {
      const request = f.fence('job');
      for (let i = 0; i < 2; i++) f.store.waitTask('job', { ...pendingWait, release: true }, request);
    }
    f.store.claimTask('job', {}, f.fence('job', peer));
    f.store.resumeTask('job', { inspection: { ...pendingWait.run, state: 'completed' } }, f.fence('job', peer));
    f.store.releaseTask('job', release, f.fence('job', peer));
    assert.equal(f.store.getTask('job').assignmentGeneration, max);
    assert.equal(f.store.getTask('job').run.runId, 'original');
  }
});

test('R1 imported stranded runs disclose exhaustion and cannot be detached on reopen', t => {
  for (const cancel of [false, true]) {
    const f = importedFixture(t, source => {
      source.make('job', { resource: 'slot' });
      source.store.claimTask('job', {}, source.fence('job'));
      source.store.waitTask('job', { ...pendingWait, release: !cancel }, source.fence('job'));
      if (cancel) source.store.cancelTask('job', { reason: 'Stop' }, source.fence('job'));
    }, ([task]) => {
      task.assignmentGeneration = max - 1;
      if (task.assignment) task.assignment.generation = max - 1;
    });
    const before = f.snapshot();
    assert.match(f.changes({ task: 'job' }).firstRisk.run.action, /No restart.*generation.*coordinator/i);
    assert.throws(() => cancel ? f.store.reopenTask('job', { reason: 'Check' }, f.fence('job'))
      : f.store.claimTask('job', {}, f.fence('job')), { code: 'ASSIGNMENT_GENERATION_EXHAUSTED' });
    assert.deepEqual(f.snapshot(), before);
  }
});

for (const noise of [62, 63, 64]) {
  test('R2 a holder sees third-party questions, answers and edits across ' + noise + ' unrelated notes', t => {
    const f = fixture(t);
    const recipient = { name: 'Third', sessionUuid: randomUUID() };
    f.make('job');
    f.store.claimTask('job', {}, f.fence('job'));
    f.make('other');
    const after = f.changes({ me: true }).point;
    f.store.commentTask('job', { kind: 'question', text: 'Why? 🔍' }, f.fence('job', peer));
    const q = f.store.getTask('job').comments[0].id;
    f.store.resolveQuestion('job', q, { resolution: 'Evidence' }, f.fence('job', peer));
    f.store.editTask('job', { nextAction: 'Read evidence' }, f.fence('job', peer));
    for (let i = 0; i < noise; i++) f.store.commentTask('other', { text: 'Unrelated' }, f.fence('other', peer));
    f.store.transferTask('job', { to: recipient, reason: 'Done' }, f.fence('job'));
    const seen = [];
    let request = { me: true, after };
    for (;;) {
      const result = f.changes(request);
      assert.equal(result.holderGap, undefined);
      assert.deepEqual(f.changes(request).items, result.items);
      seen.push(...result.items.flatMap(row => (row.events ?? []).map(event => event.seq)));
      if (!result.page) {
        assert.ok(result.point);
        assert.equal(f.changes({ me: true, after: result.point }).items.some(row => row.events?.length), false);
        break;
      }
      request = { me: true, page: result.page };
    }
    assert.deepEqual(seen.sort((a, b) => a - b), [4, 5, 6, 7 + noise]);
  });
}

test('R3 blockers reject same-path replacement with equal revision and journal origin', t => {
  const parent = fixture(t);
  for (let i = 0; i < 11; i++) parent.make('job' + i, { blocker: 'Check', priority: 2 });
  const client = createSqliteClient(taskStoreOptions(parent.profile));
  let original;
  try { original = client.call('export'); } finally { client.close(); }
  const root = path.join(parent.root, 'selection');
  const read = (input = {}) => readBlockers(profile, input, actor, createExecutionContext(),
    value => Buffer.byteLength(JSON.stringify(value)) < 1792);
  function install(change) {
    fs.mkdirSync(root);
    const instance = initializeProject(root, { id: 'inspection' });
    const data = structuredClone(original);
    change(data.tasks.find(row => row.task.id === 'job1').task);
    const target = createSqliteClient(taskStoreOptions(instance));
    try { assert.ok(target.call('import', { data }).imported); } finally { target.close(); }
    return instance;
  }
  let profile = install(() => {});
  const first = read();
  assert.ok(first.page);
  const seen = first.items.map(row => row.id);
  for (let page = first.page; page;) {
    const result = read({ page });
    assert.deepEqual(read({ page }).items, result.items);
    seen.push(...result.items.map(row => row.id));
    page = result.page;
  }
  assert.equal(seen.length, 11);
  assert.equal(new Set(seen).size, 11);
  for (const [field, value] of [['nextAction', 'Recheck'], ['priority', 4], ['dependencies', ['job2']]]) {
    fs.renameSync(root, root + '-' + field);
    profile = install(task => { task[field] = value; });
    assert.throws(() => read({ page: first.page }), { code: 'INSPECTION_STALE' });
  }
});

for (const missing of [['expiresAt'], ['expiresAt', 'id'], ['holder'], ['id'], ['expired'], ['expired', 'holder']]) {
  test('R4 resource contention matches Store with ' + missing.join(' and ') + ' incomplete', t => {
    const f = importedFixture(t, source => {
      for (const id of ['one', 'two']) source.make(id, { resource: 'slot' });
      source.store.claimTask('one', {}, source.fence('one'));
    }, tasks => {
      const { assignment } = tasks.find(task => task.id === 'one');
      for (const field of missing) {
        if (field === 'expired') assignment.expiresAt = '2000-01-01T00:00:00.000Z';
        else delete assignment[field];
      }
    });
    const row = f.call(readBlockers, { task: 'two' }, peer).items.find(item => item.id === 'one');
    const claim = () => f.store.claimTask('two', {}, f.fence('two', peer));
    if (missing.includes('expired')) {
      assert.equal(row, undefined);
      claim();
    } else {
      assert.throws(claim, { code: 'RESOURCE_BUSY' });
      assert.ok(row?.reasons.includes('resource held'));
      assert.deepEqual(row.resourceWaiters, ['two']);
      if (missing.includes('holder') || missing.includes('expiresAt')) {
        assert.equal(row.lease, 'unknown');
        assert.equal(row.holder, undefined);
        assert.match(row.action, /custody/);
      } else {
        assert.equal(row.lease, 'live');
        assert.equal(row.holder, actor.sessionUuid);
      }
    }
  });
}

test('R5 final evidence is distinct from pending recovery, verification and an author decision', t => {
  const f = fixture(t);
  const read = id => f.cli('brief', '--task', id);
  f.make('done', { acceptance: { criterion: { type: 'sha256', artifact: 'proof', expectedSha256: 'a'.repeat(64) } } });
  f.store.claimTask('done', {}, f.fence('done'));
  assert.equal(read('done').verification, 'task verify');
  f.store.finishTask('done', { verification: { ref: 'proof' } }, f.fence('done'));
  const finished = read('done');
  assert.match(finished.verification, /completed.*evidence/i);
  assert.deepEqual(finished.lastVerified, f.store.getTask('done').lastVerified);
  f.make('withdrawn');
  f.store.cancelTask('withdrawn', { reason: 'Obsolete' }, f.fence('withdrawn'));
  assert.match(read('withdrawn').verification, /cancelled.*history/i);
  f.make('author', { acceptance: { criterion: 'Review', requiresAuthorAcceptance: true } });
  f.store.claimTask('author', {}, f.fence('author'));
  f.store.finishTask('author', { verification: { ref: 'proof' } }, f.fence('author'));
  assert.match(read('author').verification, /author decision/);
  for (const state of ['cancelled', 'completed']) {
    assert.match(runAdvice({ state, assignmentGeneration: 3, run: { state: 'unknown' } }), /reopen/);
    assert.doesNotMatch(runAdvice({ state, run: { state: 'completed' } }), /reopen/);
  }
});

test('R6 fresh close and reopen work with the exact help operands, with and without a holder', async t => {
  const { runCLI } = await import('../src/cli.mjs');
  const f = fixture(t);
  const invoke = async args => JSON.parse((await runCLI([...args, '--project', f.root,
    '--agent-id', actor.sessionUuid, '--agent', actor.name], { cwd: f.root, env: {} })).output);
  for (const held of [false, true]) {
    const id = held ? 'held' : 'free';
    f.make(id);
    if (held) {
      f.store.claimTask(id, {}, f.fence(id));
      f.store.waitTask(id, { run: { runId: 'original' }, nextAction: 'Inspect' }, f.fence(id));
    }
    for (const op of ['close-as-not-relevant', 'reopen']) {
      const task = f.store.getTask(id);
      assert.equal(Boolean(task.assignment), held);
      const help = await invoke(['task', op, '--help']);
      const args = help.usage.replace('nomera-shift ', '').replace('TASK_ID', id)
        .replace('--reason TEXT', '--reason Test').replace(' [--next TEXT]', '')
        .replace('--revision N', '--revision ' + task.revision)
        .replace('(--assignment ID | --unassigned)', held ? '--assignment ' + task.assignment.id : '--unassigned')
        .replace('--generation N', '--generation ' + task.assignmentGeneration).split(' ');
      const missing = await invoke([...args.filter((_, i) => args[i] !== '--generation' && args[i - 1] !== '--generation'),
        '--request-id', randomUUID()]);
      assert.equal(missing.error.code, 'INVALID_INPUT');
      assert.deepEqual(f.store.getTask(id), task);
      const fresh = [...args, '--request-id', randomUUID()];
      const result = await invoke(fresh);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.ok((await invoke(fresh)).ok);
      assert.equal(f.store.getTask(id).revision, task.revision + 1);
      assert.match(help.fences, /historical replay/);
    }
  }
});

function finalHolder(t, options) {
  const f = importedFixture(t, source => source.make('job', { resource: 'slot' }),
    ([task]) => { task.assignmentGeneration = max - 2; }, options);
  f.store.claimTask('job', {}, f.fence('job'));
  return f;
}

test('N1 the last holder cannot reserve or launch even with an approved command', async t => {
  const f = finalHolder(t);
  const bytes = JSON.stringify({ schemaVersion: 1, executable: process.execPath, args: ['--version'],
    cwd: '.', artifacts: ['version.txt'], resultRef: 'version.txt' }) + '\n';
  fs.writeFileSync(path.join(f.root, 'cmd.json'), bytes);
  const profile = JSON.parse(fs.readFileSync(f.profile.profileFile));
  profile.runner = { adapter: 'local', commands: { 'cmd.json': createHash('sha256').update(bytes).digest('hex') } };
  fs.writeFileSync(f.profile.profileFile, JSON.stringify(profile));
  const spec = { profile: loadProject(f.root), store: f.store, task: f.store.getTask('job'),
    ...f.fence('job'), attemptId: randomUUID(), commandRef: 'cmd.json',
    onReservation: () => assert.fail('Unexpected reservation before admission') };
  const initial = f.snapshot();
  for (let retry = 0; retry < 2; retry++) {
    await assert.rejects(() => launchTask(spec), { code: 'ASSIGNMENT_GENERATION_EXHAUSTED' });
    assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations')), false);
    assert.deepEqual(f.snapshot(), initial);
  }
  f.store.releaseTask('job', release, f.fence('job'));
  assert.equal(f.store.getTask('job').assignmentGeneration, max);
});

test('N1 direct admission rejects a reserved run when no successor can be assigned', t => {
  const f = finalHolder(t, { verifyLaunch: input => input.reservation.runId === 'one' });
  const task = f.store.getTask('job'), before = f.snapshot();
  const reservation = { state: 'reserved', resourceId: 'slot', taskId: task.id, projectId: task.projectId,
    taskRevision: task.revision, assignmentId: task.assignment.id, initiatingSessionId: actor.sessionUuid,
    runId: 'one', attemptId: randomUUID(), commandRef: 'cmd.json', commandDigest: 'a'.repeat(64),
    shiftVersion: 'test', receiptRef: 'one.json' };
  assert.throws(() => f.store.authorizeLaunchTask('job', { reservation }, f.fence('job')),
    { code: 'ASSIGNMENT_GENERATION_EXHAUSTED' });
  assert.deepEqual(f.snapshot(), before);
});

test('N1 external wait cannot newly strand an uncertain run at the last generation', t => {
  const f = finalHolder(t);
  const before = f.snapshot();
  for (const state of ['running', 'unknown', null]) {
    const input = { ...pendingWait, ...(state && { inspection: { ...pendingWait.run, state } }) };
    assert.throws(() => f.store.waitTask('job', input, f.fence('job')),
      { code: 'ASSIGNMENT_GENERATION_EXHAUSTED' });
    assert.deepEqual(f.snapshot(), before);
  }
  f.store.waitTask('job', { ...pendingWait, release: true,
    inspection: { ...pendingWait.run, state: 'completed' } }, f.fence('job'));
  assert.equal(f.store.getTask('job').assignmentGeneration, max);
});

function feedFixture(t, shape) {
  return importedFixture(t, f => {
    f.make('job');
    if (shape !== 'free') f.store.claimTask('job', {}, f.fence('job'));
    f.make('other');
  }, tasks => {
    const job = tasks.find(task => task.id === 'job');
    if (shape === 'missing') delete job.assignment.id;
    if (shape === 'nil') job.assignment.id = null;
    if (shape === 'literal') job.assignment.id = 'null';
  });
}

function drainPersonal(f, who, after) {
  const events = [];
  let input = { me: true, after };
  for (;;) {
    const r = f.changes(input, who);
    assert.deepEqual(f.changes(input, who).items, r.items);
    assert.equal(r.holderGap, undefined);
    for (const row of r.items) if (row.id === 'job') events.push(...(row.events ?? []));
    if (!r.page) {
      assert.ok(r.point);
      assert.equal(f.changes({ me: true, after: r.point }, who).items.some(item => item.events?.length), false);
      return events.map(e => e.seq).sort((a, b) => a - b);
    }
    input = { me: true, page: r.page };
  }
}

function askAndEdit(f) {
  f.store.commentTask('job', { kind: 'question', text: 'Ready?' }, f.fence('job', peer));
  const question = f.store.getTask('job').comments[0].id;
  f.store.resolveQuestion('job', question, { resolution: 'Yes' }, f.fence('job', peer));
  f.store.editTask('job', { nextAction: 'Check answer' }, f.fence('job', peer));
}

for (const shape of ['missing', 'nil', 'literal', 'normal', 'free']) {
  test('N2 exact current holder sees incoming questions, answers and edits with ' + shape, t => {
    const f = feedFixture(t, shape), after = f.changes({ me: true }).point;
    askAndEdit(f);
    assert.deepEqual(drainPersonal(f, actor, after), shape === 'free' ? [] : [4, 5, 6]);
  });
}

for (const noise of [62, 63, 64]) {
  test('N2 protect former unnamed holder across ' + noise + ' unrelated notes and a new assignment', t => {
    const f = feedFixture(t, noise === 63 ? 'nil' : 'missing');
    const next = { name: 'Third', sessionUuid: randomUUID() };
    const after = f.changes({ me: true }).point, other = f.changes({ me: true }, next).point;
    askAndEdit(f);
    for (let i = 0; i < noise; i++) f.store.commentTask('other', { text: 'Other' }, f.fence('other', peer));
    f.store.cancelTask('job', { reason: 'Close' }, f.fence('job', peer));
    f.store.reopenTask('job', { reason: 'Check' }, f.fence('job', peer));
    f.store.claimTask('job', {}, f.fence('job', next));
    f.store.commentTask('job', { text: 'Later' }, f.fence('job', peer));
    assert.deepEqual(drainPersonal(f, actor, after), [4, 5, 6, 7 + noise]);
    assert.deepEqual(drainPersonal(f, next, other), [9 + noise, 10 + noise]);
  });
}

test('N2 legacy evidence stops at a revision gap and never assumes a future holder', t => {
  const f = feedFixture(t, 'missing');
  askAndEdit(f);
  // Present an old journal through a read adapter. Leave the persisted events intact.
  const store = { events(query) {
    const page = f.store.events(query);
    for (const e of page.items) delete e.details.unnamedHolderBefore;
    return page;
  } };
  const task = f.store.getTask('job');
  const view = { byId: new Map([['job', task]]), full: () => task, now: Date.now(),
    tasks: [], selected: () => false, lease: () => ({ state: 'live' }), roles: new Map() };
  const read = () => projectChanges({ actor, store, input: { me: true }, point: [0, '-', 0],
    view: () => view, tick() {}, fits: () => true, cursor: { encode: JSON.stringify } });
  const result = read();
  assert.equal(result.holderGap, undefined);
  const incoming = r => r.items.flatMap(row => row.events.map(e => e.seq)).filter(seq => seq >= 4);
  assert.deepEqual(incoming(result).sort(), [4, 5, 6]);
  task.revision++;
  assert.deepEqual(incoming(read()), []);
  assert.match(read().holderGap, /--after-seq 3$/);
});

for (const [reader, code] of [[readBrief, 'BRIEF_STALE'], [readBlockers, 'INSPECTION_STALE']]) {
  test('N3 ' + code + ' after a restore changes comments beyond the shared origin', t => {
    const clock = Date.now() - 3000;
    const source = fixture(t, { now: () => clock });
    for (let i = 0; i < 14; i++) source.make('job' + i, { blocker: 'Check' });
    const client = createSqliteClient(taskStoreOptions(source.profile));
    let seed;
    try { seed = client.call('export'); } finally { client.close(); }
    const root = path.join(source.root, 'branch');
    function branch(kind) {
      fs.mkdirSync(root);
      const profile = initializeProject(root, { id: 'inspection' });
      const options = taskStoreOptions(profile), target = createSqliteClient(options);
      try { assert.ok(target.call('import', { data: structuredClone(seed) }).imported); }
      finally { target.close(); }
      const store = openStore({ ...options, now: () => clock + 1000 });
      try {
        for (let i = 0; i < 14; i++) {
          store.commentTask('job' + i, { kind, text: 'Ready?' },
            { actor: peer, expectedRevision: 1, requestId: randomUUID() });
        }
        const projection = store.getRoleContext([]).tasks;
        const read = input => reader(profile, input, actor, createExecutionContext(),
          value => Buffer.byteLength(JSON.stringify(value)) < 1792);
        return { projection, read };
      } finally { store.close(); }
    }
    function drain(read, questions) {
      const ids = [], continuation = row => reader === readBrief
        ? row.nextOffset && { offset: row.nextOffset, snapshot: row.snapshot }
        : row.page && { page: row.page };
      let first;
      for (let input = {}; input;) {
        const result = read(input);
        assert.deepEqual(read(input).items, result.items);
        assert.equal(result.items[0].questions ?? 0, questions);
        ids.push(...result.items.map(row => row.id));
        input = continuation(result);
        first ??= input;
      }
      assert.equal(ids.length, 14);
      assert.equal(new Set(ids).size, 14);
      assert.ok(first);
      return first;
    }
    const notes = branch('note'), old = drain(notes.read, 0);
    fs.renameSync(root, root + '-old');
    const questions = branch('question');
    assert.deepEqual(questions.projection, notes.projection);
    assert.throws(() => questions.read(old), { code });
    drain(questions.read, 1);
  });
}

for (const state of ['completed', 'failed']) {
  test('N1 coordinator release records only a verified final result after the last successor expires: ' + state, t => {
    let now = Date.now();
    const f = importedFixture(t, source => {
      source.make('job', { resource: 'slot' });
      source.make('other', { resource: 'slot' });
    }, tasks => { tasks.find(task => task.id === 'job').assignmentGeneration = max - 3; }, {
      now: () => now, leaseMs: 1000,
      authorize: ({ action, actor: who }) => action !== 'reassign' || who.sessionUuid === peer.sessionUuid,
      verifyInspection: ({ inspection }) => inspection.receiptRef === 'verified',
    });
    const next = { name: 'Third', sessionUuid: randomUUID() };
    f.store.claimTask('job', {}, f.fence('job'));
    f.store.waitTask('job', pendingWait, f.fence('job'));
    now += 1001;
    f.store.takeoverTask('job', { reason: 'Expired', nextAction: 'Inspect' }, f.fence('job', next));
    const before = f.snapshot(), request = f.fence('job', peer);
    const inspection = { ...pendingWait.run, state, receiptRef: 'verified' };
    const close = (data, fence = request) => f.store.releaseTask('job', release, fence,
      { releaseInspection: data, includeOutcome: true });
    const exhausted = { code: 'ASSIGNMENT_GENERATION_EXHAUSTED' };
    assert.throws(() => close(inspection), exhausted);
    now += 1001;
    assert.throws(() => close(inspection, f.fence('job', next)), { code: 'NOT_AUTHORIZED' });
    assert.throws(() => close(inspection, { ...request, expectedRevision: request.expectedRevision - 1 }),
      { code: 'REVISION_CONFLICT' });
    assert.throws(() => close(inspection, { ...request, assignmentId: 'stale' }), { code: 'STALE_ASSIGNMENT' });
    assert.throws(() => close(undefined), exhausted);
    for (const result of ['running', 'unknown']) assert.throws(() => close({ ...inspection, state: result }), exhausted);
    assert.deepEqual(f.snapshot(), before);
    assert.throws(() => close({ ...inspection, runId: 'other' }), { code: 'RUN_MISMATCH' });
    assert.throws(() => close({ ...inspection, resourceId: 'other' }), { code: 'RESOURCE_MISMATCH' });
    assert.throws(() => close({ ...inspection, receiptRef: 'wrong' }), { code: 'INSPECTION_UNVERIFIED' });
    assert.throws(() => f.store.claimTask('other', {}, f.fence('other', peer)), { code: 'RESOURCE_BUSY' });
    assert.deepEqual(f.snapshot(), before);
    assert.equal(close(inspection).replayed, false);
    const committed = f.snapshot();
    assert.equal(close(undefined).replayed, true);
    assert.deepEqual(f.snapshot(), committed);
    const job = f.store.getTask('job');
    assert.equal(job.run.runId, pendingWait.run.runId);
    assert.equal(job.run.state, state);
    assert.equal(job.assignmentGeneration, max);
    assert.equal(job.assignment, null);
    const card = f.cli('brief', '--task', 'job');
    assert.match(card.verification, /resource.*generation.*exhausted.*verification outstanding.*authorized/i);
    assert.match(card.run.action, state === 'completed' ? /exhausted/i : /failure/i);
    assert.match(f.call(readBlockers, { task: 'job' }).items[0].action, /exhausted/i);
    assert.match(f.changes({ task: 'job' }).items[0].now.run.action, state === 'completed' ? /exhausted/i : /failure/i);
    assert.equal(job.lastConfirmed.by.sessionUuid, peer.sessionUuid);
    assert.equal(job.state, state === 'failed' ? 'blocked' : 'open');
    assert.equal(job.blocker, state === 'failed' ? 'operation_failed' : null);
    const events = f.store.events({ taskId: 'job' }).items;
    assert.deepEqual(events.map(e => e.action), ['create', 'claim', 'wait', 'takeover', 'release']);
    assert.equal(events.at(-1).details.observation.state, state);
    assert.equal(events.at(-1).details.previousAssignment.holder.sessionUuid, next.sessionUuid);
    f.store.claimTask('other', {}, f.fence('other', peer));
  });
}

for (const route of ['CLI', 'MCP']) {
  test('N1 ' + route + ' final coordinator release checks M05 and replays without another inspection', async t => {
    const f = importedFixture(t, source => {
      source.make('job', { resource: 'slot' });
      source.store.claimTask('job', {}, source.fence('job', peer));
      source.store.waitTask('job', pendingWait, source.fence('job', peer));
    }, ([task]) => {
      task.assignment.generation = task.assignmentGeneration = max - 1;
      task.assignment.expiresAt = new Date(Date.now() - 1000).toISOString();
    });
    const job = f.store.getTask('job'), config = JSON.parse(fs.readFileSync(f.profile.profileFile));
    config.policy = { ...config.policy, coordinatorSessionUuids: [actor.sessionUuid] };
    config.runner = { module: 'inspect.mjs' };
    fs.writeFileSync(f.profile.profileFile, JSON.stringify(config));
    // Controlled receipt for the external adapter. No process is launched.
    fs.writeFileSync(path.join(f.root, 'inspect.mjs'), [
      "import fs from 'node:fs';",
      "export function inspectRun() { return JSON.parse(fs.readFileSync(new URL('./outcome.json', import.meta.url))); }",
    ].join('\n'));
    const at = new Date().toISOString(), outcome = path.join(f.root, 'outcome.json');
    fs.writeFileSync(outcome, JSON.stringify({ ...pendingWait.run, schemaVersion: 1, projectId: job.projectId,
      taskId: job.id, attemptId: randomUUID(), taskRevision: 2, assignmentId: job.assignment.id,
      initiatingSessionId: peer.sessionUuid, commandRef: 'own.json', commandDigest: 'a'.repeat(64),
      shiftVersion: 'fixture', state: 'succeeded', outcome: { exitCode: 0 }, receiptRef: 'outcome.json',
      createdAt: at, startedAt: at, finishedAt: at, observedAt: at,
      instance: { runnerKind: 'fixture', runnerId: 'private', startFingerprint: randomUUID() } }));
    const requestId = randomUUID(), tool = route === 'MCP' && await sdk(t, f.root);
    const invoke = () => tool
      ? tool('tasks_release', { taskId: job.id, assignmentId: job.assignment.id, expectedRevision: job.revision,
        assignmentGeneration: job.assignmentGeneration, requestId, reason: 'Expired', next: 'Verify' })
      : f.cli('task', 'release', job.id, '--reason', 'Expired', '--next', 'Verify', '--revision', String(job.revision),
        '--generation', String(job.assignmentGeneration), '--assignment', job.assignment.id, '--request-id', requestId);
    assert.match(f.cli('brief', '--task', job.id).run.action, /No restart.*Coordinator.*release/);
    const result = await invoke();
    assert.ok(result.ok, JSON.stringify(result));
    assert.equal(f.store.getTask('job').run.state, 'completed');
    const before = f.snapshot();
    fs.unlinkSync(outcome);
    const replay = await invoke();
    assert.ok(replay.ok && replay.replayed, JSON.stringify(replay));
    assert.deepEqual(f.snapshot(), before);
  });
}

for (const remaining of [2, 3, 4]) {
  test('N4b release leaves verification outstanding with ' + (remaining - 2) + ' generation(s) left', async t => {
    const bytes = 'package';
    const f = importedFixture(t, source => source.make('job', { resource: 'slot', acceptance: { criterion: {
      type: 'sha256', artifact: 'proof.txt', expectedSha256: createHash('sha256').update(bytes).digest('hex') } } }),
    ([task]) => { task.assignmentGeneration = max - remaining; });
    fs.writeFileSync(path.join(f.root, 'proof.txt'), bytes);
    const read = () => f.cli('brief', '--task', 'job');
    f.store.claimTask('job', {}, f.fence('job'));
    assert.equal(read().verification, 'task verify');
    f.store.releaseTask('job', release, f.fence('job'));
    const snapshot = f.snapshot();
    const mcp = await sdk(t, f.root);
    for (const card of [read(), await mcp('brief', { task: 'job' }), f.call(readBrief, { task: 'job' }, peer)]) {
      assert.equal(card.assignment, 'unassigned');
      if (remaining === 4) assert.match(card.verification, /claim/i);
      else assert.match(card.verification, /generation.*exhausted.*verification outstanding.*authorized/i);
    }
    assert.deepEqual(f.snapshot(), snapshot);
    const claim = () => f.store.claimTask('job', {}, f.fence('job'));
    if (remaining === 4) {
      claim();
      assert.equal(read().verification, 'task verify');
      assert.ok(f.cli('task', 'verify', 'job', '--request-id', randomUUID()).verificationRef);
    } else assert.throws(claim, { code: 'ASSIGNMENT_GENERATION_EXHAUSTED' });
  });
}

function nextListInput(result) {
  if (result.page) return { page: result.page };
  if (result.nextOffset) return { offset: result.nextOffset, snapshot: result.snapshot };
}

function listFixture(t) {
  const f = fixture(t);
  const ids = Array.from({ length: 14 }, (_, i) => 'row' + String(i).padStart(2, '0'));
  for (const id of ids) {
    f.make(id, { role: 'build', title: 'Work ' + 'x'.repeat(48) });
    f.store.claimTask(id, {}, f.fence(id));
  }
  f.make('outside', { role: 'other' });
  f.store.claimTask('outside', {}, f.fence('outside', peer));
  f.make('target', { dependencies: ids });
  return { ...f, ids };
}

for (const [reader, filter] of [
  [readBrief, {}], [readBrief, { role: 'build' }], [readBrief, { me: true }],
  [readBlockers, {}], [readBlockers, { task: 'target' }], [readBlockers, { role: 'build' }], [readBlockers, { me: true }],
]) {
  const brief = reader === readBrief;
  const code = brief ? 'BRIEF_STALE' : 'INSPECTION_STALE';
  test('F-01 ' + reader.name + ' ' + JSON.stringify(filter) + ' drains during renewals and rejects changed selections', t => {
    const f = listFixture(t);
    const read = page => f.call(reader, { ...filter, ...page });
    const first = read(), next = nextListInput(first);
    assert.ok(next);
    const renew = (id, who, text) => f.store.renewTask(id,
      { progress: text, evidence: 'log', nextAction: 'Next ' + text }, f.fence(id, who));
    const baseline = read(next).items[0].id;
    renew('outside', peer, 'foreign');
    assert.equal(read(next).items[0].id, baseline);
    const seen = first.items.map(r => r.id);
    for (let page = next; page;) {
      const row = read(page).items[0];
      const id = row.id, who = id === 'outside' ? peer : actor;
      const text = 'step' + seen.length;
      if (id === 'target') renew('row00', actor, text);
      else renew(id, who, text);
      const result = read(page);
      assert.deepEqual(read(page).items, result.items);
      assert.equal(result.items[0].id, id);
      assert.equal(result.items[0][brief ? 'nextAction' : 'nextNote'], id === 'target' ? 'Check output' : 'Next ' + text);
      if (brief && (filter.me || filter.role)) assert.equal(result.items[0].progress.text, text);
      if (!brief) assert.equal(result.items[0].expiresAt, f.store.getTask(id).assignment.expiresAt);
      seen.push(...result.items.map(r => r.id));
      assert.ok(seen.length <= 16);
      page = nextListInput(result);
    }
    const expected = [...f.ids];
    if (!Object.keys(filter).length) expected.push('outside', ...(brief ? ['target'] : []));
    assert.deepEqual(seen.sort(), expected.sort());
    if (Object.keys(filter).length) {
      f.store.editTask('outside', { priority: 1 }, f.fence('outside', peer));
      assert.equal(read(next).items[0].id, baseline);
    }
    f.store.editTask('row13', { title: 'Revised' }, f.fence('row13'));
    assert.throws(() => read(next), { code });
    const oldOrder = nextListInput(read());
    f.store.editTask('row13', { priority: 1 }, f.fence('row13'));
    assert.equal(read().items[0].id, 'row13');
    assert.throws(() => read(oldOrder), { code });
    const oldSet = nextListInput(read());
    f.make('added', { role: 'build' });
    f.store.claimTask('added', {}, f.fence('added'));
    if (filter.task) f.store.editTask('target', { dependencies: [...f.ids, 'added'] }, f.fence('target'));
    assert.throws(() => read(oldSet), { code });
  });
}

test('F-01 elapsed leases update advice but only invalidate lists whose membership changes', t => {
  const start = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: start });
  const f = fixture(t);
  const add = id => { f.make(id); f.store.claimTask(id, {}, f.fence(id)); };
  for (let i = 0; i < 12; i++) add('old' + i);
  t.mock.timers.tick(3700000);
  for (let i = 0; i < 14; i++) add('fresh' + i);
  const take = page => f.call(readBrief, { takeovers: true, ...page }, peer);
  const first = take(), next = nextListInput(first);
  assert.equal(first.total, 12);
  assert.ok(next && take(next).items.length);
  const reads = [readBrief, readBlockers].map(reader => {
    const page = nextListInput(f.call(reader, {}));
    assert.ok(page);
    const read = () => f.call(reader, page).items[0];
    const before = read();
    assert.equal(before.assignment ?? before.lease, 'live');
    return { read, id: before.id };
  });
  t.mock.timers.tick(3700000);
  for (const { read, id } of reads) {
    const after = read();
    assert.equal(after.id, id);
    assert.equal(after.assignment ?? after.lease, 'expired');
  }
  assert.equal(take().total, 26);
  assert.throws(() => take(next), { code: 'BRIEF_STALE' });
});

test('F-01 order-only role changes invalidate both readers without any task mutation', t => {
  const f = listFixture(t);
  const profile = criticality => ({ ...f.profile, roles: [
    { id: 'build', criticality: 'normal', description: 'Build', capacity: 20 },
    { id: 'other', criticality, description: 'Other', capacity: 20 },
  ] });
  for (const [reader, code] of [[readBrief, 'BRIEF_STALE'], [readBlockers, 'INSPECTION_STALE']]) {
    const read = (rank, cursor = {}) => reader(profile(rank), cursor, actor, createExecutionContext(),
      value => Buffer.byteLength(JSON.stringify(value)) < 1792);
    const first = read('low'), next = nextListInput(first);
    assert.ok(next && read('low', next).items.length);
    assert.equal(first.items[0].id, 'row00');
    assert.equal(read('critical').items[0].id, 'outside');
    assert.throws(() => read('critical', next), { code });
  }
});

test('F-01 sorted blockers keep each question with its own cause', t => {
  const f = fixture(t);
  f.make('a', { priority: 4 });
  f.make('b', { priority: 1 });
  f.store.commentTask('a', { kind: 'question', text: 'Ready?' }, f.fence('a'));
  const rows = all(f, {});
  assert.deepEqual(rows.map(row => [row.id, row.questions]), [['b', undefined], ['a', 1]]);
});

test('F-01 CLI and caller-bound MCP resume after renewals and preserve caller checks', async t => {
  const f = listFixture(t), tool = await sdk(t, f.root);
  for (const kind of ['brief', 'blockers']) {
    const first = await tool(kind, {});
    const next = nextListInput(first);
    assert.ok(next);
    const options = kind === 'brief' ? ['--offset', String(next.offset), '--snapshot', next.snapshot] : ['--page', next.page];
    const before = f.cli(kind, ...options);
    f.store.renewTask('row00', { progress: 'working', evidence: 'log' }, f.fence('row00'));
    const after = await tool(kind, next);
    assert.equal(after.items[0].id, before.items[0].id);
    assert.equal(f.cli(kind, ...options).items[0].id, before.items[0].id);
    assert.throws(() => f.call(kind === 'brief' ? readBrief : readBlockers, next, peer),
      { code: kind === 'brief' ? 'BRIEF_STALE' : 'INSPECTION_CURSOR' });
  }
});

test('F-04/F-05 explicit blocked takeover is conditional and preserves the historical plan', t => {
  let now = Date.now() - 7200000;
  const f = fixture(t, { now: () => now });
  f.make('dep');
  for (const [id, fields] of [['blocked', { blocker: 'Wait' }], ['waiting', { dependencies: ['dep'] }]]) {
    now = Date.now() - 7200000;
    f.make(id);
    f.store.claimTask(id, {}, f.fence(id));
    f.store.editTask(id, fields, f.fence(id));
    f.store.renewTask(id, { progress: 'Partial', evidence: 'artifact' }, f.fence(id));
    now = Date.now();
    const card = () => f.call(readBrief, { task: id }, peer);
    const advice = card().takeover;
    assert.equal(advice.available, false);
    assert.match(advice.explicit, /Explicit task takeover.*Store checks/);
    assert.ok(!f.call(readBrief, { takeovers: true }, peer).items.some(row => row.id === id));
    f.store.takeoverTask(id, { reason: 'Expired', nextAction: 'Inspect' }, f.fence(id, peer));
    const after = card();
    assert.equal(after.nextAction, 'Inspect');
    assert.equal(after.progress.previousNextAction, 'Check output');
    assert.equal(after.progress.by, actor.sessionUuid);
    assert.equal(after.progress.historical, true);
  }
});

function renewSample(f, id, label, holder = actor) {
  f.store.renewTask(id, { progress: label, evidence: 'log-' + label, nextAction: 'Next ' + label },
    f.fence(id, holder));
}

function collectChanges(f, scope, first, between) {
  const events = [], samples = [];
  let page = first, calls = 0;
  for (;;) {
    assert.ok(++calls < 150, 'continuation must make progress');
    assert.equal(page.through, first.through);
    for (const row of page.items) {
      if (row.observation) {
        assert.equal(row.events, undefined);
        samples.push(row);
      } else {
        assert.ok(row.events, JSON.stringify(row));
        events.push(...row.events.map(e => e.seq));
      }
    }
    if (!page.page) {
      assert.ok(page.point);
      return { events, samples, calls, point: page.point };
    }
    assert.equal(page.point, undefined);
    between?.(calls);
    const input = { ...scope, page: page.page };
    page = f.changes(input);
    assert.deepEqual(f.changes(input).items, page.items);
  }
}

for (const scope of [{}, { role: 'build' }, { me: true }, { task: 'h00' }]) {
  for (const count of [0, 70]) {
    test('F-06 changes ' + JSON.stringify(scope) + ' drains ' + count + ' events under own and peer renewals', t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
      const f = fixture(t);
      const ids = Array.from({ length: 16 }, (_, i) => 'h' + String(i).padStart(2, '0'));
      const holder = id => Number(id.slice(1)) % 2 ? peer : actor;
      for (const id of ids) {
        f.make(id, { role: 'build' });
        f.store.claimTask(id, {}, f.fence(id, holder(id)));
      }
      const baseline = f.changes(scope);
      assert.ok(baseline.point);
      t.mock.timers.tick(10);
      for (const id of ids) renewSample(f, id, 'first', holder(id));
      for (let i = 0; i < count; i++)
        f.store.commentTask('h00', { text: 'Note ' + i + ' ' + 'x'.repeat(100) }, f.fence('h00', peer));
      t.mock.timers.tick(10);
      const first = f.changes({ ...scope, after: baseline.point });
      assert.equal(first.through, baseline.through + count);
      if (count || !scope.task) assert.ok(first.page);
      const update = step => {
        t.mock.timers.tick(10);
        if (step === 1) f.store.commentTask('h00', { text: 'Later' }, f.fence('h00', peer));
        for (const id of ['h00', 'h01', 'h14', 'h15']) renewSample(f, id, 'pass' + step, holder(id));
      };
      const result = collectChanges(f, scope, first, update);
      const expected = ids.filter(id => (!scope.me || holder(id) === actor) && (!scope.task || scope.task === id));
      assert.deepEqual(result.events, Array.from({ length: count }, (_, i) => baseline.through + i + 1));
      assert.deepEqual(result.samples.map(r => r.id), expected);
      const last = result.samples.at(-1).now;
      const label = result.calls > 1 ? 'pass' + (result.calls - 1) : 'first';
      assert.equal(last.progress.progress, label);
      assert.equal(last.progress.evidence, 'log-' + label);
      assert.equal(last.next, 'Next ' + label);
      if (result.calls === 1) update(1);
      const later = collectChanges(f, scope, f.changes({ ...scope, after: result.point }));
      assert.deepEqual(later.events, [first.through + 1]);
      assert.deepEqual(later.samples.map(r => r.id), expected.filter(id => ['h00','h01','h14','h15'].includes(id)));
    });
  }
}

for (const baseline of [false, true]) {
  test('F-06 quiet positions before and after the cursor, baseline=' + baseline, t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const f = fixture(t), scope = { me: true };
    const busy = Array.from({ length: 12 }, (_, i) => 'b' + String(i).padStart(2, '0'));
    for (const id of ['a', ...busy, 'z']) {
      f.make(id);
      f.store.claimTask(id, {}, f.fence(id));
    }
    const start = baseline ? scope : { ...scope, after: f.changes(scope).point };
    t.mock.timers.tick(10);
    for (const id of busy) renewSample(f, id, 'initial');
    t.mock.timers.tick(10);
    const first = f.changes(start);
    assert.ok(first.page);
    assert.equal(first.items[0].id, 'b00');
    t.mock.timers.tick(10);
    for (const id of ['a', 'b00', 'b11', 'z']) renewSample(f, id, 'late');
    const result = collectChanges(f, scope, first);
    assert.deepEqual(result.samples.map(r => r.id), [...busy, 'z']);
    assert.equal(result.samples.at(-2).now.next, 'Next late');
    const later = collectChanges(f, scope, f.changes({ ...scope, after: result.point }));
    assert.deepEqual(later.samples.map(r => r.id), ['a', 'b00', 'b11', 'z']);
    assert.deepEqual([...result.events, ...later.events], []);
  });
}

test('F-06 expiry pending behind renewed rows is delivered, later expiry remains observable', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const f = fixture(t, { leaseMs: 4000 });
  const claim = id => { f.make(id); f.store.claimTask(id, {}, f.fence(id)); };
  claim('z-before');
  t.mock.timers.tick(1000);
  claim('z-after');
  const ids = Array.from({ length: 10 }, (_, i) => 'a' + i);
  for (const id of ids) claim(id);
  const { point } = f.changes();
  t.mock.timers.tick(2000);
  for (const id of ids) renewSample(f, id, 'early');
  t.mock.timers.tick(1100);
  const first = f.changes({ after: point });
  assert.ok(first.page);
  t.mock.timers.tick(1100);
  renewSample(f, 'a9', 'late');
  const result = collectChanges(f, {}, first);
  assert.deepEqual(result.samples.map(r => r.id), [...ids, 'z-before']);
  assert.equal(result.samples.at(-1).now.lease, 'expired');
  const later = collectChanges(f, {}, f.changes({ after: result.point }));
  assert.deepEqual(later.samples.map(r => r.id), ['a9', 'z-after']);
  assert.deepEqual([...result.events, ...later.events], []);
});

test('F-06 changes binds event membership, project, caller, selector and custody', t => {
  const f = fixture(t), scope = { role: 'build' };
  f.make('one', scope);
  const { point } = f.changes(scope);
  for (let i = 0; i < 10; i++) f.store.commentTask('one', { text: 'Note ' + i }, f.fence('one'));
  const { page } = f.changes({ ...scope, after: point });
  assert.ok(page);
  const query = { ...scope, page };
  const other = fixture(t);
  for (const call of [() => f.changes(query, peer), () => f.changes({ page }),
    () => f.changes({ role: 'other', page }), () => other.changes(query)])
    assert.throws(call, { code: 'INSPECTION_CURSOR' });
  f.store.editTask('one', { role: 'other' }, f.fence('one'));
  assert.throws(() => f.changes(query), { code: 'INSPECTION_STALE' });
  const held = listFixture(t), base = held.changes();
  for (const id of held.ids) renewSample(held, id, 'held');
  const pending = held.changes({ after: base.point });
  assert.ok(pending.page);
  held.store.transferTask('row13', { to: peer, reason: 'New holder' }, held.fence('row13'));
  assert.throws(() => held.changes({ page: pending.page }), { code: 'INSPECTION_STALE' });
});

test('F-06 renewals between CLI and MCP pages keep the same event window', async t => {
  const f = listFixture(t), tool = await sdk(t, f.root);
  const baseline = f.cli('changes', '--task', 'row00');
  renewSample(f, 'row00', 'first');
  for (let i = 0; i < 9; i++) f.store.commentTask('row00', { text: 'Note ' + i }, f.fence('row00'));
  const scope = { task: 'row00' };
  let page = f.cli('changes', '--task', 'row00', '--after', baseline.point);
  const seen = [], samples = [];
  for (let n = 0; n < 20; n++) {
    assert.ok(page.ok, JSON.stringify(page));
    for (const row of page.items) {
      seen.push(...(row.events ?? []).map(e => e.seq));
      if (row.observation) samples.push(row.id);
    }
    if (page.point) break;
    assert.ok(page.page && page.page.length <= 512);
    renewSample(f, 'row00', 'round' + n);
    renewSample(f, 'outside', 'peer' + n, peer);
    page = n % 2 ? f.cli('changes', '--task', 'row00', '--page', page.page)
      : await tool('changes', { ...scope, page: page.page });
  }
  assert.ok(page.point);
  assert.deepEqual(seen, Array.from({ length: 9 }, (_, i) => baseline.through + i + 1));
  assert.deepEqual(samples, ['row00']);
});

function rvSequences(reply) {
  return reply.items.flatMap(row => (row.events ?? []).map(event => event.seq));
}

for (const noise of [63, 64, 65, 128]) {
  test('RV-1 role membership is pinned in both directions after ' + noise + ' unrelated events', t => {
    const f = fixture(t);
    f.make('move', { role: 'old' });
    f.make('noise', { role: 'else' });
    const roles = ['old', 'new'];
    const bases = roles.map(role => f.changes({ role }));
    const write = (id, kind, i) => f.store.commentTask(id, { kind, text: kind + i }, f.fence(id, peer));
    for (let i = 0; i < noise; ++i) write('noise', 'note', i);
    for (let i = 0; i < 5; ++i) write('move', 'question', i);
    const expected = Array.from({ length: 5 }, (_, i) => bases[0].through + noise + i + 1);
    const pending = [];
    for (const [i, role] of roles.entries()) {
      let reply = f.changes({ role, after: bases[i].point });
      const seen = rvSequences(reply);
      assert.ok(reply.page && !reply.point);
      if (noise >= 64) assert.deepEqual(seen, []);
      while (reply.page) {
        const input = { role, page: reply.page };
        assert.ok(input.page.length <= 512);
        pending.push(input);
        reply = f.changes(input);
        assert.deepEqual(rvSequences(f.changes(input)), rvSequences(reply));
        seen.push(...rvSequences(reply));
      }
      assert.ok(reply.point);
      assert.deepEqual(seen, i ? [] : expected);
    }
    f.store.editTask('move', { role: 'new' }, f.fence('move'));
    // Includes retrying a lost final response and a still-empty middle block.
    for (const input of pending)
      assert.throws(() => f.changes(input), { code: 'INSPECTION_STALE' });
  });
}

test('RV-1 a consumed task leaving the role invalidates an otherwise empty tail', t => {
  const f = fixture(t), role = 'build';
  f.make('move', { role });
  f.make('other', { role: 'other' });
  const { point } = f.changes({ role });
  f.store.commentTask('move', { kind: 'question', text: 'Ready?' }, f.fence('move', peer));
  for (let i = 0; i < 64; i++) f.store.commentTask('other', { text: 'n' + i }, f.fence('other'));
  const first = f.changes({ role, after: point });
  assert.equal(rvSequences(first).length, 1);
  const retry = () => f.changes({ role, page: first.page });
  assert.ok(retry().point);
  f.store.editTask('move', { role: 'other' }, f.fence('move'));
  assert.throws(retry, { code: 'INSPECTION_STALE' });
});

test('RV-1 unrelated edits, new tasks and renewals preserve the exact event window', t => {
  const f = fixture(t), role = 'build';
  for (const id of ['work', 'quiet']) f.make(id, { role });
  f.store.claimTask('work', {}, f.fence('work'));
  const base = f.changes({ role });
  for (let i = 0; i < 65; i++)
    f.store.commentTask('work', { kind: 'question', text: 'q' + i }, f.fence('work', peer));
  renewSample(f, 'work', 'first');
  const first = f.changes({ role, after: base.point });
  const result = collectChanges(f, { role }, first, step => {
    if (step === 1) {
      f.store.editTask('quiet', { role: 'other' }, f.fence('quiet'));
      f.make('later', { role });
      f.store.commentTask('work', { text: 'late' }, f.fence('work'));
    }
    renewSample(f, 'work', 'update' + step);
  });
  assert.deepEqual(result.events, Array.from({ length: 65 }, (_, i) => base.through + i + 1));
  assert.deepEqual(result.samples.map(r => r.id), ['work']);
  const next = collectChanges(f, { role }, f.changes({ role, after: result.point }));
  assert.deepEqual(next.events, [first.through + 2, first.through + 3]);
});

function riskFixture(t, blocker = 'B') {
  const f = fixture(t);
  for (const id of ['a', 'z']) {
    f.make(id, { role: 'build' });
    f.store.claimTask(id, {}, f.fence(id));
  }
  f.store.editTask('z', { blocker }, f.fence('z'));
  const renew = (tag, plan) => {
    const writer = openStore({ ...taskStoreOptions(f.profile), authorize: () => true });
    try {
      writer.renewTask('z', { progress: tag, evidence: 'proof-' + tag, nextAction: plan }, f.fence('z'));
    } finally { writer.close(); }
  };
  return { f, renew };
}

for (const scope of [{}, { role: 'build' }, { me: true }]) {
  test('RV-2 first risk uses the same fresh checkpoint as its row ' + JSON.stringify(scope), t => {
    const { f, renew } = riskFixture(t);
    const { point } = f.changes(scope);
    renewSample(f, 'a', 'old');
    renew('old', 'Old');
    let writes = 0;
    const out = readChanges(f.profile, { ...scope, after: point }, actor, createExecutionContext(), value => {
      if (!writes && value.items[0]?.id === 'a') {
        renew('new', 'Go →◆◆ 🚀');
        writes++;
      }
      return Buffer.byteLength(JSON.stringify(value)) <= 1792;
    });
    assert.equal(writes, 1);
    assert.ok(out.point);
    const row = out.items.find(r => r.id === 'z').now;
    assert.equal(out.firstRisk.id, 'z');
    assert.equal(row.next, 'Go →◆◆ 🚀');
    assert.equal(row.progress.progress, 'new');
    assert.equal(row.progress.evidence, 'proof-new');
    assert.equal(row.expiresAt, f.store.getTask('z').assignment.expiresAt);
    assert.equal(out.firstRisk.next, row.next);
  });
}

test('RV-2 escaped long plans and omitted rows agree with both retained details', async t => {
  const { readDetailPage } = await import('../src/format.mjs');
  const { f, renew } = riskFixture(t, '"'.repeat(90));
  const { point } = f.changes();
  renewSample(f, 'a', 'old');
  renew('old', 'Old' + '"'.repeat(60));
  const plan = 'Plan 🚀 ' + '"'.repeat(12) + ' continue'.repeat(120);
  let written = false;
  const out = readChanges(f.profile, { after: point }, actor, createExecutionContext(), value => {
    if (!written && value.items[0]?.id === 'a') {
      renew('new', plan);
      written = true;
    }
    return Buffer.byteLength(JSON.stringify(value)) <= 1792;
  });
  const detail = ref => {
    let offset = 0, text = '';
    do {
      const part = readDetailPage(f.profile, ref, { offset });
      text += part.chunk;
      offset = part.nextOffset;
    } while (offset != null);
    return JSON.parse(text);
  };
  assert.ok(written);
  const header = detail(out.firstRisk.detail);
  const row = out.items.find(r => r.id === 'z');
  assert.equal(header.id, 'z');
  assert.ok(row.now.next.endsWith('…'));
  assert.ok(plan.startsWith(row.now.next.slice(0, -1)));
  assert.equal(header.next, plan);
  const compact = readChanges(f.profile, { task: 'z' }, actor, createExecutionContext(),
    value => Buffer.byteLength(JSON.stringify(value)) <= 1792 && !value.items[0]?.now);
  const full = detail(compact.items[0].detail);
  assert.equal(detail(compact.firstRisk.detail).next, full.now.next);
  assert.equal(full.now.next, plan);
  assert.equal(full.now.progress.evidence, 'proof-new');
});

test('RV-2 a second occurrence of the risk in one reply reuses its first full read', t => {
  const { f, renew } = riskFixture(t);
  const { point } = f.changes();
  renew('first', 'Continue');
  f.store.commentTask('z', { text: 'z' }, f.fence('z'));
  f.store.commentTask('a', { text: 'a' }, f.fence('a'));
  let written = false;
  const out = readChanges(f.profile, { after: point }, actor, createExecutionContext(), value => {
    if (!written && value.items[0]?.id === 'z') {
      renew('second', 'Stop');
      written = true;
    }
    return true; // Exercise the same task as an event and a sample with another row in between.
  });
  assert.ok(written);
  assert.deepEqual(out.items.map(row => row.id), ['z', 'a', 'z']);
  assert.equal(out.firstRisk.next, 'Continue');
  assert.deepEqual(out.items[0].now, out.items[2].now);
  assert.equal(f.changes({ task: 'z' }).firstRisk.next, 'Stop');
});

const escapedPlan = 'old' + '"'.repeat(70) + 'Ø→1🚀'.repeat(1800);

function detailFixture(t, space, blocker = '"'.repeat(90)) {
  const { f, renew } = riskFixture(t, blocker);
  const { point } = f.changes();
  assert.ok(point);
  const dir = path.join(f.profile.privateRoot, 'details');
  fs.mkdirSync(dir, { recursive: true });
  const retained = () => fs.readdirSync(dir).filter(n => n.endsWith('.json'))
    .map(n => 'details:' + n.slice(0, -5)).sort();
  assert.deepEqual(retained(), []);
  if (space) {
    // Model non-evictable usage without changing the quota or retention policy.
    const fd = fs.openSync(path.join(dir, 'held.bin'), 'wx');
    try { fs.ftruncateSync(fd, MAX_DETAIL_BYTES - DETAIL_METADATA_BUDGET - space); }
    finally { fs.closeSync(fd); }
  }
  f.store.renewTask('a', { progress: 'step', evidence: 'verified', nextAction: 'q'.repeat(400) }, f.fence('a'));
  return { f, renew, retained, after: point };
}

for (const space of [0, 27000]) {
  test('RV-3 only the selected risk is retained and immediately readable, space ' + (space || 'normal'), t => {
    const { f, renew, retained, after } = detailFixture(t, space);
    renew('step', escapedPlan);
    const read = () => {
      const out = f.changes({ after });
      assert.deepEqual(out.items.map(row => row.id), ['a']);
      assert.ok(out.page);
      const ref = out.firstRisk.detail;
      assert.ok(readDetailPage(f.profile, ref).chunk.includes('old'));
      return ref;
    };
    const first = read();
    assert.deepEqual(retained(), [first]);
    const retry = read();
    assert.notEqual(first, retry);
    assert.deepEqual(retained(), space ? [retry] : [first, retry].sort());
  });
}

for (const space of [0, 10000]) {
  test('RV-3 a discarded renewal writes nothing, space ' + (space || 'normal'), t => {
    const { f, renew, retained, after } = detailFixture(t, space, 'B');
    renew('before', 'Original');
    let written = false, tried = false;
    const out = readChanges(f.profile, { after }, actor, createExecutionContext(), value => {
      if (!written && value.items[0]?.id === 'a') {
        renew('during', '"'.repeat(94) + 'Go →◆◆🚀'.repeat(1200));
        written = true;
      }
      if (value.items[1]?.id === 'z') tried = true;
      return Buffer.byteLength(JSON.stringify(value)) < 1792;
    });
    assert.ok(written && tried && out.page);
    assert.deepEqual(out.items.map(row => row.id), ['a']);
    assert.equal(out.firstRisk.next, 'Original');
    assert.deepEqual(retained(), []);
  });
}

test('RV-3 a rejected fallback publishes nothing, a selected one publishes both details after sizing', t => {
  const { f, renew, retained } = detailFixture(t, 48000);
  renew('step', escapedPlan);
  const read = fits => readChanges(f.profile, { task: 'z' }, actor, createExecutionContext(), fits);
  assert.throws(() => read(() => false), { code: 'INSPECTION_SIZE' });
  assert.deepEqual(retained(), []);
  const bytes = value => Buffer.byteLength(JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(value) }] }));
  let measured;
  const out = read(value => {
    assert.deepEqual(retained(), []);
    measured = bytes(value);
    return measured <= 1792 && value.items[0]?.omitted && !value.items[0].id;
  });
  assert.equal(bytes(out), measured);
  const refs = [out.firstRisk.detail, out.items[0].detail];
  assert.notEqual(refs[0], refs[1]);
  assert.deepEqual(retained(), refs.sort());
  for (const ref of refs) assert.ok(readDetailPage(f.profile, ref).chunk);
});

function splitDetails(t, read) {
  const f = fixture(t), id = '◆'.repeat(198) + '🛶', other = 'Ø'.repeat(198) + '🛶';
  const nextAction = '"'.repeat(70) + 'Ø→1🚀'.repeat(640);
  f.make(id, { role: 'Ø'.repeat(198) });
  f.store.claimTask(id, {}, f.fence(id));
  f.store.editTask(id, { blocker: '"'.repeat(90) }, f.fence(id));
  f.make(other, { priority: 4 });
  f.store.claimTask(other, {}, f.fence(other));
  const run = { runId: 'reserved-result' };
  f.store.waitTask(other, { run, inspection: { ...run, state: 'unknown' }, nextAction: 'Inspect' }, f.fence(other));
  const input = read === readChanges ? { after: f.changes().point } : {};
  if (read === readChanges) assert.ok(input.after);
  f.store.renewTask(id, { progress: 'update', evidence: 'verified', nextAction }, f.fence(id));
  const dir = path.join(f.profile.privateRoot, 'details');
  fs.mkdirSync(dir, { recursive: true });
  const call = () => f.call(read, input);
  const links = reply => [(reply.firstRisk ?? reply.noRestart).detail, reply.items[0].detail];
  const recover = ref => {
    let raw = '', offset = 0;
    do {
      const page = readDetailPage(f.profile, ref, { offset });
      raw += page.chunk;
      offset = page.nextOffset;
    } while (offset !== null);
    return JSON.parse(raw);
  };
  const verify = reply => {
    assert.ok(reply.ok && (read === readChanges ? reply.point : reply.page));
    const refs = links(reply);
    assert.notEqual(refs[0], refs[1]);
    const [header, row] = refs.map(recover);
    assert.equal(header.task ?? header.id, other);
    assert.equal(header.run?.id ?? header.id, run.runId);
    assert.equal(row.id, id);
    assert.equal(row.now?.next ?? row.nextNote, nextAction);
    return refs;
  };
  return { f, dir, id, other, call, verify, recover };
}

for (const read of [readChanges, readBlockers]) {
  test('RV-4 ' + read.name + ' budgets the other task and the row together, including one reservation', t => {
    const { dir, call, verify, recover } = splitDetails(t, read);
    const refs = verify(call());
    const total = refs.reduce((sum, ref) => sum + fs.statSync(path.join(dir, ref.slice(8) + '.json')).size, 0);
    const uuid = '0'.repeat(36), temporary = path.join(dir, '.' + uuid + '.json.' + uuid + '.tmp');
    const overhead = Buffer.byteLength(JSON.stringify({ pid: process.pid, temporary, createdAt: new Date().toISOString() }) + '\n');
    const held = path.join(dir, 'held.bin');
    for (const diff of [-1, 0, 1]) {
      // Replace the obstruction so that the directory signature also changes.
      const fd = fs.openSync(held, 'wx');
      try { fs.ftruncateSync(fd, MAX_DETAIL_BYTES - DETAIL_METADATA_BUDGET - total - overhead - diff); }
      finally { fs.closeSync(fd); }
      if (diff < 0) {
        const before = fs.readdirSync(dir).sort();
        assert.throws(call, { code: 'DETAIL_QUOTA_EXCEEDED' });
        assert.deepEqual(fs.readdirSync(dir).sort(), before);
        refs.forEach(recover);
      } else {
        const current = verify(call());
        assert.deepEqual(fs.readdirSync(dir).sort(), ['held.bin', ...current.map(k => k.slice(8) + '.json')].sort());
        const retry = verify(call());
        for (const ref of current) {
          assert.ok(!retry.includes(ref));
          assert.throws(() => recover(ref), { code: 'DETAIL_EXPIRED' });
        }
      }
      fs.unlinkSync(held);
    }
  });

  for (const late of [false, true]) test('RV-4 ' + read.name + ' rolls back a failed second write, after rename ' + late, t => {
    const { dir, call, verify, recover } = splitDetails(t, read);
    const prior = verify(call()), before = fs.readdirSync(dir).sort();
    const rename = fs.renameSync;
    let attempts = 0;
    const hook = t.mock.method(fs, 'renameSync', (from, to) => {
      if (path.dirname(to) === dir && ++attempts === 2) {
        if (late) rename(from, to);
        throw Object.assign(new Error('Second write'), { code: 'ENOSPC' });
      }
      return rename(from, to);
    });
    try { assert.throws(call, { code: 'ENOSPC' }); }
    finally { hook.mock.restore(); }
    assert.equal(attempts, 2);
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
    prior.forEach(recover);
    verify(call());
  });
}

for (const read of [readChanges, readBlockers, readBrief]) {
  test('RV-4 ' + read.name + ' rejects an impossible envelope without publishing', t => {
    const { f, other, dir } = splitDetails(t, read);
    const before = fs.readdirSync(dir).sort();
    assert.throws(() => read(f.profile, { task: other }, actor, createExecutionContext(), () => false),
      { code: read === readBrief ? 'BRIEF_TOO_LARGE' : 'INSPECTION_SIZE' });
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
  });
}

test('RV-4 a process exit between members leaves the next pair recoverable under pressure', t => {
  const { f, dir, call, verify } = splitDetails(t, readBlockers);
  const fd = fs.openSync(path.join(dir, 'held.bin'), 'wx');
  try { fs.ftruncateSync(fd, MAX_DETAIL_BYTES - DETAIL_METADATA_BUDGET - 11000); }
  finally { fs.closeSync(fd); }
  const program = `
    import fs from 'node:fs';
    import path from 'node:path';
    const [url, root, caller] = process.argv.slice(1);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (path.dirname(to) === path.join(root, '.nomera-shift', 'details') && to.endsWith('.json')) process.exit(17);
    };
    const { runCLI } = await import(url);
    await runCLI(['blockers', '--project', root, '--agent-id', caller, '--agent', 'Reader']);
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', program,
    new URL('../src/cli.mjs', import.meta.url).href, f.root, actor.sessionUuid],
  { encoding: 'utf8', timeout: 15000 });
  assert.equal(child.status, 17, child.stderr);
  assert.equal(child.stdout, '');
  assert.equal(fs.readdirSync(dir).filter(n => n.endsWith('.json')).length, 1);
  verify(call());
  verify(call());
});

test('RV-4 two concurrent callers receive four independent readable files', async t => {
  const { f, dir, verify } = splitDetails(t, readBlockers);
  const invoke = promisify(execFile);
  const run = async () => {
    const { stdout } = await invoke(process.execPath, [fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url)),
      'blockers', '--project', f.root, '--agent-id', actor.sessionUuid, '--agent', actor.name], { timeout: 15000 });
    return JSON.parse(stdout);
  };
  const results = await Promise.allSettled([run(), run()]);
  const refs = results.flatMap(result => {
    if (result.status === 'rejected') throw result.reason;
    return verify(result.value);
  });
  assert.equal(new Set(refs).size, 4);
  assert.deepEqual(fs.readdirSync(dir).sort(), refs.map(k => k.slice(8) + '.json').sort());
});

for (const read of [readChanges, readBlockers]) {
  test('RV-4 ' + read.name + ' detects an obstruction within one directory clock tick', t => {
    const { dir, call, verify, recover } = splitDetails(t, read);
    const refs = verify(call());
    const sizes = keys => keys.map(k => fs.statSync(path.join(dir, k.slice(8) + '.json')).size);
    const bytes = sizes(refs);
    const next = verify(call());
    assert.deepEqual(sizes(next), bytes, 'Calibration must be stable for the same two records.');
    const baseline = fs.lstatSync(dir, { bigint: true });
    const uuid = '0'.repeat(36), temporary = path.join(dir, '.' + uuid + '.json.' + uuid + '.tmp');
    const overhead = Buffer.byteLength(JSON.stringify({ pid: process.pid, temporary, createdAt: new Date().toISOString() }) + '\n');
    const fd = fs.openSync(path.join(dir, 'held.bin'), 'wx');
    try { fs.ftruncateSync(fd, MAX_DETAIL_BYTES - DETAIL_METADATA_BUDGET - bytes[0] - bytes[1] - overhead + 1); }
    finally { fs.closeSync(fd); }
    // Only the directory clock stands still. File sizes, writes and locking are real.
    const stat = fs.lstatSync, before = fs.readdirSync(dir).sort();
    const hook = t.mock.method(fs, 'lstatSync', (file, options) => {
      const current = stat(file, options);
      if (file === dir && options?.bigint) {
        current.mtimeNs = baseline.mtimeNs;
        current.ctimeNs = baseline.ctimeNs;
      }
      return current;
    });
    try { assert.throws(call, { code: 'DETAIL_QUOTA_EXCEEDED' }); }
    finally { hook.mock.restore(); }
    assert.deepEqual(fs.readdirSync(dir).sort(), before);
    [...refs, ...next].forEach(recover);
  });
}
