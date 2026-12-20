import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { createReadOnlyServer, MCP_APPLICATION_RESULT_BYTES } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { openStore, readTaskInventory, readTaskSnapshot } from '../src/store.mjs';
import { projectTaskList } from '../src/task-list.mjs';
import { projectTaskMetadata } from '../src/task-metadata.mjs';
import { snapshotSqliteAuthority, snapshotSqliteTree, assertSqliteReadOnlyTree } from './support/sqlite-readonly.mjs';

const IDS = Array.from({ length: 25 }, (_, i) => 'history-card-' + String(i).padStart(2, '0'));
const HEAVY_ID = IDS.at(-1);
const TITLE = 'TITLE '.repeat(60);
const TEXT = 'x'.repeat(50000);
const bytes = value => Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
const operationContext = () => createExecutionContext({ deadlineMs: 60000 });
const context = (actor, task) => ({
  actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

function currentTask(writer, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = writer.getTask(receipt.target.id);
  assert.equal(task.id, receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function fixture(t, ids = IDS, fields = {}) {
  const parent = realpathSync.native(process.env.NOMERA_SHIFT_TEST_TMP_ROOT || tmpdir());
  const root = realpathSync.native(mkdtempSync(join(parent, 'shift-list-comment-cost-')));
  t.after(() => {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    assert.equal(existsSync(root), false);
    t.diagnostic('LIST_COMMENT_COST_CLEANUP ' + JSON.stringify({ root, removed: true }));
  });
  const profile = initializeProject(root, { id: 'list-comment-cost-fixture' });
  const options = taskStoreOptions(profile);
  const actor = { sessionUuid: randomUUID(), name: 'List comment cost fixture' };
  const open = extra => openStore({ ...options, operationContext: operationContext(),
    authorize: () => true, ...extra });
  const store = open({ initialize: true });
  try {
    for (const id of ids) store.createTask({
      id, title: TITLE, source: 'fixture:list-comment-cost',
      acceptance: 'Keep complete cards while listing only bounded metadata.', ...fields,
    }, context(actor));
  } finally { store.close(); }
  assert.equal(readFileSync(profile.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  function grow(count) {
    const writer = open();
    try {
      let card = writer.getTask(HEAVY_ID);
      while (card.comments.length < count) {
        card = currentTask(writer, writer.commentTask(card.id, { kind: 'note', text: TEXT }, context(actor, card)));
      }
      assert.equal(card.comments.length, count);
      return card;
    } finally { writer.close(); }
  }
  return { root, profile, options, open, grow };
}

// As in sqlite-history-growth, observe real native return values without
// replacing queries or their results. Keep only counts, never the large bodies.
async function observeBodies(operation) {
  const prepare = DatabaseSync.prototype.prepare;
  const trace = { bodyRows: 0, bodyBytes: 0 };
  function record(sql, row) {
    if (!row || !/\b(?:FROM|JOIN)\s*["\[\x60]?task_comments\b/i.test(sql)
      || !Object.hasOwn(row, 'json')) return;
    assert.equal(typeof row.json, 'string');
    trace.bodyRows += 1;
    trace.bodyBytes += bytes(row.json);
  }
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = Reflect.apply(prepare, this, [sql, ...args]);
    return new Proxy(statement, {
      get(target, property) {
        const member = Reflect.get(target, property, target);
        if (property === 'all') return (...parameters) => {
          const rows = Reflect.apply(member, target, parameters);
          for (const row of rows) record(sql, row);
          return rows;
        };
        if (property === 'get') return (...parameters) => {
          const row = Reflect.apply(member, target, parameters);
          record(sql, row);
          return row;
        };
        if (property === 'iterate') return function* (...parameters) {
          for (const row of Reflect.apply(member, target, parameters)) {
            record(sql, row);
            yield row;
          }
        };
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
  };
  try { return { value: await operation(), trace }; }
  finally { DatabaseSync.prototype.prepare = prepare; }
}

async function deadline(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('MCP comment-cost fixture timed out.')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

function cliConsumer(root) {
  return {
    async call(input) {
      const args = ['task', 'list', '--project', root, '--limit', String(input.limit)];
      if (input.offset !== undefined) args.push('--offset', String(input.offset));
      if (input.snapshotId !== undefined) args.push('--snapshot-id', input.snapshotId);
      for (const [field, flag] of [['runId', '--run-id'], ['state', '--state'],
        ['role', '--role'], ['resource', '--resource'], ['literal', '--literal']]) {
        if (input[field] !== undefined) args.push(flag, input[field]);
      }
      const result = await runCLI(args, { cwd: root, env: {} });
      assert.ok(bytes(result.output) <= 2048);
      assert.ok(result.output.endsWith('\n'));
      const payload = JSON.parse(result.output);
      assert.equal(result.exitCode, payload.ok ? 0 : 1, result.output);
      return payload;
    },
    async close() {},
  };
}

async function mcpConsumer(root, era, tool = 'shift_tasks_list') {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const incoming = [];
  const observed = new Proxy(wire, {
    set(target, property, value) {
      if (property === 'onmessage') target.onmessage = (message, ...rest) => {
        incoming.push(structuredClone(message));
        return value?.(message, ...rest);
      };
      else Reflect.set(target, property, value, target);
      return true;
    },
    get(target, property) {
      const member = Reflect.get(target, property, target);
      return typeof member === 'function' ? member.bind(target) : member;
    },
  });
  const serving = await serveStdio(() => createReadOnlyServer({
    projectPath: root, env: {},
  }), { transport: serverWire });
  const options = { capabilities: {} };
  if (era === 'modern') options.versionNegotiation = { mode: { pin: '2026-07-28' } };
  const client = new Client({ name: 'list-comment-cost-fixture', version: '1' }, options);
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
  try {
    await deadline(client.connect(observed));
    assert.equal(client.getProtocolEra(), era);
    return {
      async call(input) {
        const start = incoming.length;
        const result = await deadline(client.callTool({ name: tool, arguments: input }));
        const frame = incoming.slice(start).findLast(message => Array.isArray(message.result?.content));
        assert.ok(frame, 'The official client must receive a real tools/call response.');
        assert.equal(frame.error, undefined);
        assert.deepEqual(result.content, frame.result.content);
        const raw = frame.result;
        assert.equal(raw.content.length, 1);
        assert.equal(raw.content[0].type, 'text');
        const neutral = { content: raw.content,
          ...(Object.hasOwn(raw, 'isError') ? { isError: raw.isError } : {}) };
        assert.ok(bytes(neutral) <= MCP_APPLICATION_RESULT_BYTES);
        assert.ok(bytes(frame) <= 2048);
        const payload = JSON.parse(raw.content[0].text);
        assert.equal(Boolean(raw.isError), !payload.ok);
        return payload;
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function snapshot(f) {
  return {
    authority: snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId),
    tree: snapshotSqliteTree(f.root),
  };
}

function assertUnchanged(f, before) {
  const after = snapshot(f);
  assert.deepEqual(after.authority, before.authority);
  assertSqliteReadOnlyTree(before.tree, after.tree, { root: f.root, dbPath: f.profile.dbPath });
  assert.equal(existsSync(join(f.profile.privateRoot, 'details')), false);
}

function assertPage(page, offset, expectedCard) {
  assert.equal(page.ok, true);
  assert.equal(page.kind, 'task-list');
  assert.equal(page.total, IDS.length);
  assert.equal(page.offset, offset);
  assert.equal(page.returned, page.tasks.length);
  assert.ok(page.returned > 0);
  assert.equal(page.nextOffset, offset + page.returned < IDS.length ? offset + page.returned : null);
  for (const row of page.tasks) {
    assert.deepEqual(Object.keys(row).sort(),
      ['id', 'revision', 'state', 'titlePreview', 'titleTruncated'].sort());
    assert.equal(row.state, 'open');
    assert.equal(row.revision, row.id === HEAVY_ID ? expectedCard.revision : 1);
    assert.ok(bytes(row.titlePreview) <= 256);
    assert.equal(row.titleTruncated, true);
  }
}

for (const transport of ['CLI', 'MCP legacy', 'MCP modern']) {
  test(transport + ' listing reads no comment bodies across tenfold history growth',
    { timeout: 60000, concurrency: false }, async t => {
      const f = fixture(t);
      const consumer = transport === 'CLI' ? cliConsumer(f.root)
        : await mcpConsumer(f.root, transport.endsWith('modern') ? 'modern' : 'legacy');
      const measurements = [];
      let staleSnapshotId = readTaskInventory(f.options, { limit: 25 }).snapshotId;
      try {
        for (const comments of [2, 20]) {
          const expectedCard = f.grow(comments);
          const before = snapshot(f);
          async function query(input, phase) {
            const observed = await observeBodies(() => consumer.call({ limit: 25, ...input }));
            measurements.push({ comments, phase, ...observed.trace });
            return observed.value;
          }
          const first = await query({}, 'page:0');
          assertPage(first, 0, expectedCard);
          assert.ok(first.returned < IDS.length);
          assert.equal(first.tasks.some(row => row.id === HEAVY_ID), false,
            'The comment-heavy final card must be omitted from the compact first page.');
          assert.notEqual(first.snapshotId, staleSnapshotId);
          const ids = first.tasks.map(row => row.id);
          let next = first.nextOffset, pages = 1;
          while (next !== null) {
            assert.ok(pages < IDS.length, 'Pagination must terminate without repeating cards.');
            const page = await query({ offset: next, snapshotId: first.snapshotId }, 'page:' + next);
            assertPage(page, next, expectedCard);
            assert.equal(page.snapshotId, first.snapshotId);
            assert.equal(page.authorityId, first.authorityId);
            ids.push(...page.tasks.map(row => row.id));
            next = page.nextOffset;
            pages += 1;
          }
          assert.deepEqual(ids, IDS);
          const stale = await query({ offset: first.nextOffset, snapshotId: staleSnapshotId }, 'stale');
          assert.equal(stale.ok, false);
          assert.equal(stale.error.code, 'INVENTORY_SNAPSHOT_CHANGED');

          // Positive control: the same instrumentation sees every actual body
          // in the complete-record API; listing cannot pass with a broken probe.
          const complete = await observeBodies(() => readTaskInventory(f.options, { limit: 25 }));
          assert.equal(complete.value.tasks.length, IDS.length);
          assert.deepEqual(complete.value.tasks.at(-1), expectedCard);
          assert.equal(complete.trace.bodyRows, comments);
          assert.equal(complete.trace.bodyBytes, expectedCard.comments.reduce((sum, note) => sum + bytes(note), 0));
          const reader = f.open({ readOnly: true });
          try { assert.deepEqual(reader.getTask(HEAVY_ID), expectedCard); }
          finally { reader.close(); }
          assertUnchanged(f, before);
          const stage = measurements.filter(row => row.comments === comments);
          t.diagnostic('LIST_COMMENT_COST ' + JSON.stringify({
            transport, comments, pages, firstReturned: first.returned,
            measurements: stage, complete: complete.trace,
          }));
          staleSnapshotId = first.snapshotId;
        }
      } finally { await consumer.close(); }

      // Collect both sizes, all pages and refusals before reporting the RED
      // baseline, so one discarded first-page body cannot hide later cases.
      assert.deepEqual(measurements,
        measurements.map(row => ({ ...row, bodyRows: 0, bodyBytes: 0 })),
        'Metadata pages and stale cursors must never fetch task comment bodies.');
    });
}

for (const era of ['legacy', 'modern']) {
  test('MCP ' + era + ' task show metadata avoids unrelated comment bodies',
    { timeout: 60000, concurrency: false }, async t => {
      const f = fixture(t, [HEAVY_ID]);
      const actor = { sessionUuid: randomUUID(), name: 'Metadata holder' };
      const consumer = await mcpConsumer(f.root, era, 'shift_tasks_show');
      const measurements = [];
      try {
        for (const count of [1, 10]) {
          let expected = f.grow(count);
          if (count === 10) {
            const writer = f.open();
            try {
              expected = currentTask(writer, writer.claimTask(HEAVY_ID, {}, context(actor, expected)));
            } finally { writer.close(); }
          }
          const before = snapshot(f);
          const { value, trace } = await observeBodies(() => consumer.call({ taskId: HEAVY_ID }));
          assert.deepEqual(value, {
            ...projectTaskMetadata(expected, { projectId: f.profile.projectId, taskId: HEAVY_ID }),
            assignmentStatus: {
              state: count === 1 ? 'unassigned' : 'live',
              expiresAt: count === 1 ? null : expected.assignment.expiresAt,
              lastConfirmationAt: count === 1 ? null : expected.assignment.claimedAt,
              lastWork: null, activity: 'unknown',
            },
          });
          measurements.push([trace.bodyRows, trace.bodyBytes]);
          const full = await observeBodies(() => readTaskSnapshot(f.options, HEAVY_ID));
          assert.deepEqual(full.value, expected);
          assert.equal(full.trace.bodyRows, count);
          assert.equal(full.trace.bodyBytes, expected.comments.reduce((sum, c) => sum + bytes(c), 0));
          assertUnchanged(f, before);
        }
        t.diagnostic('Hydrated ' + era + ' ' + JSON.stringify(measurements));
        assert.deepEqual(measurements, [[0, 0], [0, 0]]);
      } finally { await consumer.close(); }
    });
}

for (const era of ['legacy', 'modern']) for (const section of ['text', 'acceptance']) {
  test('MCP ' + era + ' task ' + section + ' pages and stale cursors avoid unrelated comments',
    { timeout: 60000, concurrency: false }, async t => {
      const f = fixture(t, [HEAVY_ID], { nextAction: 'Go →◆◆ 🌿 '.repeat(220),
        acceptance: 'Acceptance 🧪 '.repeat(220) });
      const expected = f.grow(4);
      const consumer = await mcpConsumer(f.root, era, 'shift_tasks_' + section);
      const measurements = [];
      async function query(input) {
        const { value, trace } = await observeBodies(() => consumer.call(input));
        measurements.push(trace);
        return value;
      }
      try {
        const before = snapshot(f);
        const first = await query({ taskId: HEAVY_ID });
        assert.equal(first.ok, true);
        assert.ok(first.nextOffset > 0);
        let page = first, document = first.chunk;
        while (page.nextOffset !== null) {
          const offset = page.nextOffset;
          page = await query({ taskId: HEAVY_ID, offset, snapshot: first.snapshot });
          assert.equal(page.ok, true);
          assert.equal(page.snapshot, first.snapshot);
          assert.equal(page.offset, bytes(document));
          assert.ok(page.chunk.length > 0);
          document += page.chunk;
        }
        assert.equal(bytes(document), first.totalBytes);
        assert.deepEqual(JSON.parse(document), {
          schema: 'shift.task-' + section + '.v1', projectId: f.profile.projectId, taskId: HEAVY_ID,
          revision: expected.revision, ...(section === 'text'
            ? { title: expected.title, nextAction: expected.nextAction } : { acceptance: expected.acceptance }),
        });
        assert.equal((await query({ taskId: 'missing' })).error.code, 'TASK_NOT_FOUND');
        const { readTaskSnapshot } = await import('../src/store.mjs');
        assert.throws(() => readTaskSnapshot(f.options, HEAVY_ID, { section: 'unknown' }),
          { code: 'INVALID_INPUT' });
        const full = await observeBodies(() => readTaskSnapshot(f.options, HEAVY_ID));
        assert.deepEqual(full.value, expected);
        assert.equal(full.trace.bodyRows, expected.comments.length);
        assertUnchanged(f, before);

        f.grow(5);
        const changed = snapshot(f);
        const stale = await query({ taskId: HEAVY_ID, offset: first.nextOffset, snapshot: first.snapshot });
        assert.equal(stale.error.code, 'TASK_' + section.toUpperCase() + '_SNAPSHOT_MISMATCH');
        assertUnchanged(f, changed);
        t.diagnostic('TASK_PAGE_READS ' + JSON.stringify({ era, section, measurements, complete: full.trace }));
        assert.deepEqual(measurements, measurements.map(() => ({ bodyRows: 0, bodyBytes: 0 })));
      } finally { await consumer.close(); }
    });
}

test('real SQLite run membership survives metadata and complete readers, CLI and both MCP eras',
  { timeout: 60000, concurrency: false }, async t => {
    const f = fixture(t, []);
    const actor = { sessionUuid: randomUUID(), name: 'Run membership fixture' };
    const runId = 'selected-membership-run';
    const now = 2000000000000;
    const writer = f.open({ now: () => now, verifyInspection: () => true });
    const cards = new Map();
    try {
      function wait(card, selectedRun) {
        card = currentTask(writer, writer.claimTask(card.id, {}, context(actor, card)));
        const run = { runId: selectedRun, resourceId: card.resource,
          receiptRef: 'fixture:run-membership', assignmentId: card.assignment.id,
          initiatingSessionId: actor.sessionUuid };
        // Trusted Store fixture observation, as in inventory-filter-sqlite;
        // no external process is launched or claimed to have run.
        return currentTask(writer, writer.waitTask(card.id, {
          run, inspection: { ...run, state: 'running', observedAt: new Date(now).toISOString() },
          nextAction: 'Keep observing this fixture operation.', release: false,
        }, context(actor, card)));
      }
      function archive(card) {
        card = currentTask(writer, writer.resumeTask(card.id, {
          inspection: { ...card.run, state: 'completed', observedAt: new Date(now).toISOString() },
        }, context(actor, card)));
        card = currentTask(writer, writer.cancelTask(card.id, { reason: 'Archive the completed fixture operation.' },
          context(actor, card)));
        return currentTask(writer, writer.reopenTask(card.id, { reason: 'Prepare the next fixture operation.' },
          context(actor, card)));
      }
      for (const id of ['run-current', 'run-history', 'run-both', 'run-other']) {
        let card = currentTask(writer, writer.createTask({
          id, title: 'needle membership ' + id, role: 'reviewer', resource: 'resource-' + id,
          acceptance: 'Retain the exact current and historical run membership.',
        }, context(actor)));
        card = currentTask(writer, writer.commentTask(card.id, { text: 'Complete record body for ' + id },
          context(actor, card)));
        card = wait(card, id === 'run-other' ? runId + '-suffix' : runId);
        if (id === 'run-history' || id === 'run-both') {
          card = wait(archive(card), id === 'run-history' ? 'different-current-run' : runId);
        }
        cards.set(id, card);
      }
    } finally { writer.close(); }

    const expected = [
      { id: 'run-both', runMatch: 'current-and-history' },
      { id: 'run-current', runMatch: 'current' },
      { id: 'run-history', runMatch: 'history' },
    ];
    const matches = new Map(expected.map(row => [row.id, row.runMatch]));
    const before = snapshot(f);
    const sessions = [];
    const readers = [
      { name: 'complete default', call(input) {
        const inventory = readTaskInventory(f.options, input);
        for (const card of inventory.tasks) assert.deepEqual(card, cards.get(card.id),
          'The default reader must retain comments and full current/historical run records.');
        return projectTaskList(inventory);
      } },
      { name: 'SQL metadata', call(input) {
        const inventory = readTaskInventory(f.options, input, { metadataOnly: true });
        assert.deepEqual(inventory.runMatches,
          Object.fromEntries(inventory.tasks.map(card => [card.id, matches.get(card.id)])));
        for (const card of inventory.tasks) {
          assert.equal(Object.hasOwn(card, 'comments'), false);
          assert.equal(Object.hasOwn(card, 'runHistory'), false);
        }
        return projectTaskList(inventory);
      } },
      { name: 'CLI', ...cliConsumer(f.root) },
    ];

    async function pages(reader, filter, expectedRows) {
      const result = [], rows = [];
      let offset = 0, snapshotId;
      do {
        assert.ok(result.length <= expectedRows.length, 'Each finite page must advance.');
        const page = await reader.call({ ...filter, limit: 1, offset,
          ...(snapshotId === undefined ? {} : { snapshotId }) });
        assert.equal(page.ok, true, reader.name);
        assert.equal(page.total, expectedRows.length);
        assert.equal(page.sourceTotal, cards.size);
        assert.equal(page.offset, offset);
        assert.equal(page.returned, expectedRows.length ? 1 : 0);
        assert.equal(page.tasks.length, page.returned);
        assert.equal(page.countsByState.waiting, expectedRows.length);
        assert.equal(Object.values(page.countsByState).reduce((sum, count) => sum + count, 0),
          expectedRows.length);
        assert.deepEqual(page.filters.slice().sort(), Object.keys(filter).sort());
        assert.equal(page.nextOffset,
          offset + page.returned < expectedRows.length ? offset + page.returned : null);
        if (snapshotId === undefined) snapshotId = page.snapshotId;
        else assert.equal(page.snapshotId, snapshotId);
        rows.push(...page.tasks.map(({ id, runMatch }) => ({ id, runMatch })));
        result.push(page);
        offset = page.nextOffset;
      } while (offset !== null);
      assert.deepEqual(rows, expectedRows, reader.name);
      return result;
    }

    try {
      for (const era of ['legacy', 'modern']) {
        const session = await mcpConsumer(f.root, era);
        sessions.push(session);
        readers.push({ name: 'MCP ' + era, ...session });
      }
      const compact = await compactCLI(f, '--all', '--run-id', runId);
      assert.deepEqual(compact.header.columns, ['id', 'state', 'revision', 'runMatch']);
      assert.deepEqual(compact.rows.map(([id, , , runMatch]) => ({ id, runMatch })), expected);
      for (const session of sessions) {
        const page = await session.call({ compact: true, runId });
        assert.deepEqual(page.columns, compact.header.columns);
        assert.deepEqual(page.tasks, compact.rows);
      }
      const combined = { state: 'waiting', role: 'reviewer',
        resource: cards.get('run-current').resource, literal: 'needle', runId };
      for (const [filter, expectedRows] of [
        [{ runId }, expected],
        [combined, [expected[1]]],
        [{ ...combined, literal: 'absent-needle' }, []],
      ]) {
        const reference = await pages(readers[0], filter, expectedRows);
        for (const reader of readers.slice(1)) {
          assert.deepEqual(await pages(reader, filter, expectedRows), reference,
            reader.name + ' must preserve complete-reader membership, order, counts and snapshot.');
        }
      }
      assertUnchanged(f, before);
      t.diagnostic('LIST_RUN_MEMBERSHIP ' + JSON.stringify({
        readers: readers.map(reader => reader.name), sourceTotal: cards.size, expected,
      }));
    } finally {
      for (const session of sessions.reverse()) await session.close();
    }
  });

async function compactCLI(f, ...args) {
  const result = await runCLI(['task', 'list', '--project', f.root, '--compact', ...args], { env: {} });
  assert.equal(result.exitCode, 0, result.output.slice(0, 512));
  assert.ok(result.output.endsWith('\n'));
  const [header, ...rows] = result.output.trimEnd().split('\n').map(line => {
    assert.ok(bytes(line + '\n') <= 2048);
    return JSON.parse(line);
  });
  assert.equal(header.ok, true);
  assert.equal(header.returned, rows.length);
  assert.equal(Object.hasOwn(header, 'tasks'), false);
  return { header, rows, size: bytes(result.output) };
}

test('compact CLI returns 100 complete IDs or the entire queue in a single consistent read', async t => {
  const ids = Array.from({ length: 1940 }, (_, i) => 'review-queue-ticket-' + String(i).padStart(4, '0'));
  const f = fixture(t, ids);
  const before = snapshot(f);
  const expected = ids.map(id => [id, 'open', 1]);
  const first = await compactCLI(f, '--limit', '100');
  assert.deepEqual(first.header.columns, ['id', 'state', 'revision']);
  assert.equal(first.header.nextOffset, 100);
  assert.deepEqual(first.rows, expected.slice(0, 100));
  const paged = [...first.rows];
  let offset = first.header.nextOffset;
  while (offset !== null) {
    assert.equal(offset, paged.length);
    const next = await compactCLI(f, '--offset', String(offset), '--snapshot-id', first.header.snapshotId);
    assert.equal(next.header.snapshotId, first.header.snapshotId);
    assert.equal(next.rows.length, Math.min(100, ids.length - offset));
    assert.ok(next.rows.length > 0);
    paged.push(...next.rows);
    offset = next.header.nextOffset;
  }
  assert.deepEqual(paged, expected);
  const entire = await compactCLI(f, '--all');
  assert.equal(entire.header.snapshotId, first.header.snapshotId);
  assert.equal(entire.header.total, ids.length);
  assert.equal(entire.header.nextOffset, null);
  assert.deepEqual(entire.rows, expected);
  const session = await mcpConsumer(f.root, 'modern');
  try {
    const input = { compact: true, limit: 100, snapshotId: entire.header.snapshotId };
    const rows = [];
    let pages = 0;
    do {
      const page = await session.call({ ...input, offset: rows.length });
      assert.equal(page.ok, true);
      assert.equal(page.offset, rows.length);
      assert.equal(page.snapshotId, input.snapshotId);
      assert.ok(page.returned > 0 && page.returned === page.tasks.length);
      rows.push(...page.tasks);
      assert.equal(page.nextOffset, rows.length === ids.length ? null : rows.length);
      pages++;
    } while (rows.length < ids.length);
    assert.deepEqual(rows, expected);
    t.diagnostic('COMPACT_MCP ' + JSON.stringify({ total: rows.length, pages }));
  } finally { await session.close(); }
  const filtered = await compactCLI(f, '--all', '--state', 'open', '--literal', 'ticket-001');
  assert.equal(filtered.header.sourceTotal, ids.length);
  assert.deepEqual(filtered.rows, expected.slice(10, 20));
  const empty = await compactCLI(f, '--all', '--state', 'completed');
  assert.equal(empty.header.nextOffset, null);
  assert.deepEqual(empty.rows, []);
  for (const [args, code] of [
    [['--all'], 'ARGUMENT_INVALID'],
    [['--compact', '--all', '--offset', '0'], 'ARGUMENT_INVALID'],
    [['--compact', '--all', '--limit', '100'], 'ARGUMENT_INVALID'],
    [['--compact', '--offset', '1'], 'INVENTORY_SNAPSHOT_REQUIRED'],
    [['--compact', '--all', '--state', 'open', '--snapshot-id', first.header.snapshotId],
      'INVENTORY_SNAPSHOT_CHANGED'],
  ]) {
    const result = await runCLI(['task', 'list', '--project', f.root, ...args], { env: {} });
    assert.equal(result.exitCode, 1);
    assert.equal(JSON.parse(result.output).error.code, code);
  }
  assertUnchanged(f, before);
  t.diagnostic('COMPACT_QUEUE ' + JSON.stringify({ total: ids.length, first: first.rows.length,
    pageBytes: first.size, allBytes: entire.size }));
});
