import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, loadProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { createReadOnlyServer, MCP_APPLICATION_RESULT_BYTES } from '../src/mcp-server.mjs';
import { snapshotSqliteAuthority, snapshotSqliteTree, assertSqliteReadOnlyTree,
  withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

const NOW = 2000000000000;
const ROLE = 'one';
const EXPIRY = { a: 1000, b: 5000, c: 7000 };
const iso = offset => new Date(NOW + offset).toISOString();
const context = (actor, task) => ({
  actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

function fixture(t) {
  // node:test owns this scoped clock and restores Date after the test. Native
  // SQLite/Store, real claims and every read remain unchanged; no row is patched.
  t.mock.timers.enable({ apis: ['Date'], now: NOW });
  const parent = realpathSync.native(process.env.NOMERA_SHIFT_TEST_TMP_ROOT || tmpdir());
  const root = realpathSync.native(mkdtempSync(join(parent, 'shift-holder-expiry-')));
  const cleanups = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      assert.equal(existsSync(root), false);
    } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Holder-expiry fixture cleanup failed.');
  });
  initializeProject(root, { id: 'holder-expiry-fixture' });
  const profileFile = join(root, '.nomera-shift', 'profile.json');
  const config = JSON.parse(readFileSync(profileFile, 'utf8'));
  config.roles = [
    { id: ROLE, title: 'Fixture role', description: 'Fixture description.',
      instructions: 'Continue the existing fixture task. '.repeat(100),
      criticality: 'critical', capacity: 1 },
    { id: 'two', criticality: 'normal', capacity: 1 },
  ];
  writeFileSync(profileFile, JSON.stringify(config) + '\n');
  const profile = loadProject(root, {});
  const settings = { ...taskStoreOptions(profile),
    rolePolicies: Object.fromEntries(config.roles.map(role => [role.id, role])) };
  const actor = { sessionUuid: randomUUID(), name: 'Holder expiry fixture' };
  const cards = new Map();
  for (const [id, leaseMs] of Object.entries(EXPIRY)) {
    const store = openStore({ ...settings, initialize: id === 'a', leaseMs });
    try {
      const creation = store.createTask({ id, title: 'Holder ' + id, role: ROLE,
        acceptance: 'Preserve every still-live holder in cursor continuation.' },
      context(actor));
      const created = store.getTask(id);
      assert.equal(creation.target.id, id);
      assert.equal(creation.revision, created.revision);
      const claim = store.claimTask(id, {}, context(actor, created));
      const card = store.getTask(id);
      assert.equal(claim.target.id, id);
      assert.equal(claim.revision, card.revision);
      assert.equal(claim.result.assignmentId, card.assignment.id);
      assert.equal(card.assignment.expiresAt, iso(leaseMs));
      cards.set(id, card);
    } finally { store.close(); }
  }
  assert.equal(readFileSync(profile.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  return { root, profile, profileFile, cards, cleanups, settings,
    advanceTo: offset => t.mock.timers.setTime(NOW + offset) };
}

async function deadline(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Holder-expiry SDK call timed out.')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

async function connect(f, era) {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const serving = await serveStdio(() => createReadOnlyServer({
    projectPath: f.root, env: {},
  }), { transport: serverWire });
  const options = { capabilities: {} };
  if (era === 'modern') options.versionNegotiation = { mode: { pin: '2026-07-28' } };
  const client = new Client({ name: 'holder-expiry-fixture', version: '1' }, options);
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try { await deadline(client.close()); }
    finally {
      try { await deadline(serving.close()); }
      finally { await wire.close(); await serverWire.close(); }
    }
  }
  f.cleanups.push(close);
  await deadline(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  async function call(name, args = {}) {
    const result = await withSqliteReadOnlySQL(() => deadline(client.callTool({
      name, arguments: args,
    })));
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, 'text');
    const application = { content: result.content,
      ...(Object.hasOwn(result, 'isError') ? { isError: result.isError } : {}) };
    assert.ok(Buffer.byteLength(JSON.stringify(application), 'utf8') <= MCP_APPLICATION_RESULT_BYTES);
    const payload = JSON.parse(result.content[0].text);
    assert.equal(Boolean(result.isError), !payload.ok);
    return payload;
  }
  return { call,
    holders: input => call('shift_roles_show', { roleId: ROLE, view: 'holders', ...input }) };
}

function snapshot(f) {
  return { authority: snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId),
    tree: snapshotSqliteTree(f.root) };
}
function unchanged(f, before) {
  assert.deepEqual(snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId), before.authority);
  assertSqliteReadOnlyTree(before.tree, snapshotSqliteTree(f.root),
    { root: f.root, dbPath: f.profile.dbPath });
  assert.equal(existsSync(join(f.profile.privateRoot, 'details')), false);
}
function page(value, ids, { total, offset, next, at }) {
  assert.equal(value.ok, true);
  assert.equal(value.view, 'holders');
  assert.equal(value.roleId, ROLE);
  assert.deepEqual(value.items.map(item => item.taskId), ids);
  assert.equal(value.shown, ids.length);
  assert.equal(value.total, total);
  assert.equal(value.offset, offset);
  assert.equal(value.nextOffset, next);
  assert.equal(value.omitted, total - offset - ids.length);
  assert.equal(value.coverageAt, iso(at));
  assert.match(value.snapshot, /^[a-f0-9]{64}$/);
}
function refusal(value, code) {
  assert.equal(value.ok, false);
  assert.equal(value.error.code, code);
  assert.equal(Object.hasOwn(value, 'items'), false);
}

for (const era of ['legacy', 'modern']) {
  test(era + ' holders retain each observed task revision and assignment generation across renewal',
    { timeout: 60000, concurrency: false }, async t => {
      const f = fixture(t), initial = f.cards.get('b'), actor = initial.assignment.holder;
      const writer = () => openStore({ ...f.settings, initialize: false, leaseMs: EXPIRY.b });
      let store = writer(), current;
      try {
        store.releaseTask('b', { reason: 'Change assignment', nextAction: 'Claim again' },
          context(actor, initial));
        store.claimTask('b', {}, context(actor, store.getTask('b')));
        current = store.getTask('b');
        assert.notEqual(current.assignment.id, initial.assignment.id);
        assert.equal(current.assignmentGeneration, initial.assignmentGeneration + 2);
        assert.notEqual(current.revision, current.assignmentGeneration);
      } finally { store.close(); }

      const consumer = await connect(f, era), before = snapshot(f);
      function verify(item, task) {
        assert.equal(item.taskId, task.id);
        assert.equal(item.assignmentId, task.assignment.id);
        assert.equal(item.expectedRevision, task.revision);
        assert.equal(item.assignmentGeneration, task.assignmentGeneration);
        assert.equal(item.renewalNumber, task.assignment.renewalNumber);
        assert.equal(item.expiresAt, task.assignment.expiresAt);
      }
      const first = await consumer.holders({ limit: 2 });
      page(first, ['a', 'b'], { total: 3, offset: 0, next: 2, at: 0 });
      verify(first.items[0], f.cards.get('a'));
      const item = first.items[1];
      verify(item, current);
      unchanged(f, before);

      f.advanceTo(100);
      store = writer();
      try {
        const result = store.renewTask(item.taskId, {
          progress: 'Observed current holder', evidence: 'fixture:holder-read',
        }, { actor, requestId: randomUUID(), expectedRevision: item.expectedRevision,
          assignmentId: item.assignmentId, assignmentGeneration: item.assignmentGeneration,
          expectedRenewalNumber: item.renewalNumber });
        assert.equal(result.eventSeq, null);
        assert.equal(result.revision, current.revision);
        current = store.getTask(item.taskId);
        assert.equal(current.assignment.renewalNumber, item.renewalNumber + 1);
        assert.equal(current.assignment.expiresAt, iso(EXPIRY.b + 100));
      } finally { store.close(); }

      const renewed = snapshot(f);
      refusal(await consumer.holders({ offset: first.nextOffset, snapshot: first.snapshot, limit: 1 }),
        'ROLES_SNAPSHOT_MISMATCH');
      const fresh = await consumer.holders({ limit: 3 });
      page(fresh, ['a', 'b', 'c'], { total: 3, offset: 0, next: null, at: 100 });
      verify(fresh.items[0], f.cards.get('a'));
      verify(fresh.items[1], current);
      verify(fresh.items[2], f.cards.get('c'));
      unchanged(f, renewed);
    });

  test(era + ' holders cursor restarts after lease expiry without skipping a live assignment',
    { timeout: 60000, concurrency: false }, async t => {
      const f = fixture(t), before = snapshot(f), consumer = await connect(f, era);
      const first = await consumer.holders({ limit: 1 });
      page(first, ['a'], { total: 3, offset: 0, next: 1, at: 0 });
      assert.equal(first.items[0].assignmentId, f.cards.get('a').assignment.id);

      f.advanceTo(100);
      const continued = await consumer.holders({ offset: first.nextOffset, snapshot: first.snapshot, limit: 1 });
      page(continued, ['b'], { total: 3, offset: 1, next: 2, at: 100 });
      assert.equal(continued.snapshot, first.snapshot,
        'Advancing coverage time without changing membership must retain the cursor.');
      assert.notEqual(continued.coverageAt, first.coverageAt);

      f.advanceTo(EXPIRY.a + 1);
      const stale = await consumer.holders({ offset: first.nextOffset, snapshot: first.snapshot, limit: 1 });
      const restarted = await consumer.holders({ limit: 1 });
      page(restarted, ['b'], { total: 2, offset: 0, next: 1, at: EXPIRY.a + 1 });
      f.advanceTo(EXPIRY.a + 2);
      const last = await consumer.holders({
        offset: restarted.nextOffset, snapshot: restarted.snapshot, limit: 1,
      });
      page(last, ['c'], { total: 2, offset: 1, next: null, at: EXPIRY.a + 2 });
      assert.equal(last.snapshot, restarted.snapshot);
      assert.deepEqual([...restarted.items, ...last.items].map(item => item.assignmentId),
        ['b', 'c'].map(id => f.cards.get(id).assignment.id));
      unchanged(f, before);

      // Retain the whole before/after observation even on the original RED source.
      t.diagnostic('HOLDER_EXPIRY ' + JSON.stringify({ era, first: first.items[0].taskId,
        beforeExpiry: continued.items[0].taskId, staleCode: stale.error?.code ?? null,
        staleItems: stale.items?.map(item => item.taskId), restart: ['b', 'c'] }));
      refusal(stale, 'ROLES_SNAPSHOT_MISMATCH');
      assert.notEqual(restarted.snapshot, first.snapshot);
    });

  test(era + ' holders stale offset beyond the shorter membership reports restart',
    { timeout: 60000, concurrency: false }, async t => {
      const f = fixture(t), before = snapshot(f), consumer = await connect(f, era);
      const first = await consumer.holders({ limit: 2 });
      page(first, ['a', 'b'], { total: 3, offset: 0, next: 2, at: 0 });
      f.advanceTo(EXPIRY.b + 1);
      const stale = await consumer.holders({ offset: first.nextOffset, snapshot: first.snapshot, limit: 1 });
      const restarted = await consumer.holders({ limit: 1 });
      page(restarted, ['c'], { total: 1, offset: 0, next: null, at: EXPIRY.b + 1 });

      refusal(await consumer.holders({ offset: 2, snapshot: restarted.snapshot, limit: 1 }),
        'ROLES_INPUT_INVALID');
      refusal(await consumer.holders({ offset: 1, limit: 1 }), 'ROLES_SNAPSHOT_REQUIRED');
      refusal(await consumer.holders({ offset: -1, snapshot: restarted.snapshot, limit: 1 }),
        'MCP_INPUT_INVALID');
      unchanged(f, before);
      refusal(stale, 'ROLES_SNAPSHOT_MISMATCH');
    });

  test(era + ' lease expiry preserves durable catalogue, summary and text snapshots',
    { timeout: 60000, concurrency: false }, async t => {
      const f = fixture(t), before = snapshot(f), consumer = await connect(f, era);
      const catalogue = await consumer.call('shift_roles_list', { limit: 1 });
      assert.equal(catalogue.ok, true);
      assert.deepEqual(catalogue.items.map(role => role.id), [ROLE]);
      assert.equal(catalogue.nextOffset, 1);
      const summary = await consumer.call('shift_roles_show', { roleId: ROLE });
      const text = new Map();
      for (const view of ['title', 'description', 'instructions']) {
        const first = await consumer.call('shift_roles_show', { roleId: ROLE, view });
        assert.equal(first.ok, true);
        text.set(view, first);
      }
      assert.notEqual(text.get('instructions').nextOffset, null,
        'The instruction fixture must exercise real text continuation.');

      f.advanceTo(EXPIRY.a + 1);
      const continued = await consumer.call('shift_roles_list', {
        offset: catalogue.nextOffset, snapshot: catalogue.snapshot, limit: 1,
      });
      assert.equal(continued.ok, true);
      assert.equal(continued.snapshot, catalogue.snapshot);
      assert.equal(continued.snapshotScope, 'durable');
      assert.equal(continued.coverageAt, iso(EXPIRY.a + 1));
      assert.deepEqual(continued.items.map(role => role.id), ['two']);
      assert.equal(continued.nextOffset, null);
      const currentSummary = await consumer.call('shift_roles_show', { roleId: ROLE, snapshot: summary.snapshot });
      assert.equal(currentSummary.ok, true);
      assert.equal(currentSummary.snapshot, summary.snapshot);
      assert.equal(currentSummary.snapshotScope, 'durable');
      assert.equal(currentSummary.coverageAt, iso(EXPIRY.a + 1));
      assert.equal(currentSummary.role.expired, summary.role.expired + 1);
      for (const [view, first] of text) {
        const current = await consumer.call('shift_roles_show', {
          roleId: ROLE, view, snapshot: first.snapshot, offset: first.nextOffset ?? 0,
        });
        assert.equal(current.ok, true, view);
        assert.equal(current.snapshot, first.snapshot, view);
        if (first.nextOffset === null) assert.equal(current.chunk, first.chunk, view);
        else assert.ok(current.chunk.length > 0);
      }
      unchanged(f, before);
    });
}

test('CLI role-list keeps catalogue order and policy revision across holder expiry',
  { timeout: 60000, concurrency: false }, async t => {
    const f = fixture(t);
    const authority = snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId);
    const profileBytes = readFileSync(f.profileFile);
    async function read(offset) {
      const result = await runCLI(['role', 'list', '--project', f.root,
        '--offset', String(offset), '--limit', '1'], { cwd: f.root, env: {} });
      assert.equal(result.exitCode, 0, result.output);
      assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
      const value = JSON.parse(result.output);
      assert.equal(value.ok, true);
      assert.equal(value.kind, 'role-list');
      return value;
    }
    const first = await read(0), second = await read(first.nextOffset);
    assert.deepEqual([...first.roles, ...second.roles].map(role => role.id), [ROLE, 'two']);
    assert.equal(first.observedAt, iso(0));

    f.advanceTo(EXPIRY.a + 1);
    const current = await read(0), continued = await read(first.nextOffset);
    assert.equal(current.observedAt, iso(EXPIRY.a + 1));
    assert.equal(current.policyRevision, first.policyRevision);
    assert.equal(current.total, first.total);
    assert.equal(current.nextOffset, first.nextOffset);
    assert.deepEqual([...current.roles, ...continued.roles].map(role => role.id), [ROLE, 'two']);
    assert.equal(continued.nextOffset, null);
    // This CLI contract has no snapshot token yet. Its real durable policy,
    // ordering and existing offset behavior must not acquire an expiry guard.
    assert.deepEqual(snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId), authority);
    assert.deepEqual(readFileSync(f.profileFile), profileBytes);
    // CLI detail artifacts, when needed for complete coverage, stay in this
    // owned fixture and are removed by the same cleanup as the database.
  });
