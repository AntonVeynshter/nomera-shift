import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionContext, remainingExecutionMs } from '../src/execution-context.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { runCLI } from '../src/cli.mjs';
import { projectInventory } from '../src/inventory.mjs';

const STATES = ['open', 'in_progress', 'waiting', 'blocked', 'awaiting_author', 'completed', 'cancelled'];
const ACTOR = { sessionUuid: '3bb9c381-c157-4f1f-8e4c-3170caf0ae44', name: 'Task list fixture' };
const PRIVATE_MARKER = 'SYNTHETIC_PRIVATE_TASK_DATA';

function fixture(t) {
  const parent = process.env.NOMERA_SHIFT_TEST_TMP_ROOT || os.tmpdir();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-task-list-')));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false);
  });
  const projectRoot = path.join(root, 'ordinary');
  const sourceRoot = path.join(root, 'source-only');
  fs.mkdirSync(path.join(projectRoot, '.nomera-shift'), { recursive: true });
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  const helperPath = path.join(root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic locator only; never execute this file.\n');
  fs.writeFileSync(helperPath, helperBytes, { flag: 'wx' });
  const helperSha256 = createHash('sha256').update(helperBytes).digest('hex');
  const profile = {
    schemaVersion: 1, projectId: 'task-list-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath, helperSha256 },
    artifactRoots: ['absent-artifact-root'],
    roles: [{ id: 'reviewer', capacity: 1 }],
  };
  fs.writeFileSync(path.join(projectRoot, '.nomera-shift', 'profile.json'),
    JSON.stringify(profile) + '\n', { flag: 'wx' });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'source-only-list-fixture',
    sourceRead: { files: ['permitted.txt'] },
  }) + '\n', { flag: 'wx' });
  return { root, projectRoot, sourceRoot, profile, helperPath, helperSha256,
    dbPath: path.join(projectRoot, '.nomera-shift', 'coordination.sqlite') };
}

function tree(root) {
  const rows = [];
  function walk(directory, relative = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const absolute = path.join(directory, name);
      const entry = relative ? relative + '/' + name : name;
      const stat = fs.lstatSync(absolute);
      assert.equal(stat.isSymbolicLink(), false);
      if (stat.isDirectory()) {
        rows.push({ path: entry, type: 'directory' });
        walk(absolute, entry);
      } else {
        assert.equal(stat.isFile(), true);
        const bytes = fs.readFileSync(absolute);
        rows.push({ path: entry, type: 'file', bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex') });
      }
    }
  }
  walk(root);
  return rows;
}

function guardSubprocesses(t) {
  const calls = [];
  const methods = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = new Map(methods.map(name => [name, childProcess[name]]));
  t.after(() => {
    for (const [name, method] of originals) childProcess[name] = method;
    syncBuiltinESMExports();
  });
  for (const name of methods) childProcess[name] = () => {
    calls.push(name);
    throw new Error('A task-list fixture attempted a subprocess.');
  };
  syncBuiltinESMExports();
  return calls;
}

function sourceFixture(f, count) {
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const id = 'card-' + String(index).padStart(3, '0');
    entries.push([id, {
      nativeRevision: String(index + 1),
      task: {
        id, projectId: f.profile.projectId, revision: index + 1,
        title: 'Current card ' + index, state: STATES[index % STATES.length],
        role: 'reviewer', resource: 'fixture-resource',
        assignment: { holder: { sessionUuid: ACTOR.sessionUuid, name: PRIVATE_MARKER } },
        acceptance: { criterion: PRIVATE_MARKER },
        source: 'fixture://' + PRIVATE_MARKER,
        comments: [{ text: PRIVATE_MARKER }],
        futureExtension: { reference: 'fixture://' + PRIVATE_MARKER },
      },
    }]);
  }
  return {
    projectId: f.profile.projectId, authorityPath: f.dbPath,
    tasks: new Map(entries.reverse()),
    resources: new Map([['fixture-resource', {
      resourceId: 'fixture-resource', nativeRevision: '90',
      record: { resourceId: 'fixture-resource', privateField: PRIVATE_MARKER },
    }]]),
    ledger: { seq: 42, nativeRevision: '91' },
  };
}

function dependencies(f, reader) {
  const calls = { inventory: [], store: 0, roles: 0, inspect: 0 };
  const options = {
    cwd: f.projectRoot, env: {},
    openStore() { calls.store += 1; throw new Error('Mutable store must remain unopened.'); },
    readRoleContext() { calls.roles += 1; throw new Error('Role context must remain unread.'); },
    inspect() { calls.inspect += 1; throw new Error('Runner must remain unused.'); },
    readTaskInventory(options, page) {
      calls.inventory.push({ options: { ...options }, page: { ...page } });
      return reader(options, page);
    },
  };
  return { calls, options };
}

function response(result, expectedExit = 0) {
  assert.equal(result.exitCode, expectedExit, result.output);
  assert.ok(result.output.endsWith('\n'));
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  return JSON.parse(result.output);
}

function assertMetadata(page, source, expectedOffset) {
  assert.equal(page.ok, true);
  assert.equal(page.kind, 'task-list');
  assert.equal(page.projectId, source.projectId);
  assert.match(page.authorityId, /^[a-f0-9]{64}$/);
  assert.match(page.snapshotId, /^[a-f0-9]{64}$/);
  assert.equal(page.total, source.tasks.size);
  assert.equal(page.offset, expectedOffset);
  assert.equal(page.returned, page.tasks.length);
  assert.equal(page.nextOffset,
    expectedOffset + page.returned < page.total ? expectedOffset + page.returned : null);
  assert.deepEqual(Object.keys(page).sort(), [
    'ok', 'kind', 'projectId', 'authorityId', 'snapshotId', 'total',
    'offset', 'returned', 'nextOffset', 'countsByState', 'tasks',
  ].sort());
  const counts = Object.fromEntries(STATES.map(state => [state, 0]));
  for (const { task } of source.tasks.values()) counts[task.state] += 1;
  assert.deepEqual(page.countsByState, counts);
  for (const row of page.tasks) {
    const task = source.tasks.get(row.id)?.task;
    assert.ok(task, 'Every complete returned ID must identify an actual task.');
    assert.deepEqual(Object.keys(row).sort(),
      ['id', 'revision', 'state', 'titlePreview', 'titleTruncated'].sort());
    assert.equal(row.revision, task.revision);
    assert.equal(row.state, task.state);
    assert.equal(typeof row.titlePreview, 'string');
    assert.equal(typeof row.titleTruncated, 'boolean');
    assert.ok(Buffer.byteLength(row.titlePreview, 'utf8') <= 256);
    assert.ok(Buffer.byteLength(JSON.stringify(row.titlePreview), 'utf8') <= 512);
    assert.equal(Buffer.from(row.titlePreview, 'utf8').toString('utf8'), row.titlePreview);
    if (row.titleTruncated) {
      assert.notEqual(row.titlePreview, task.title);
      assert.ok(row.titlePreview === '' || row.titlePreview.endsWith('\u2026'));
      assert.ok(task.title.startsWith(row.titlePreview === '' ? '' : row.titlePreview.slice(0, -1)));
    } else assert.equal(row.titlePreview, task.title);
  }
  const encoded = JSON.stringify(page);
  for (const forbidden of [PRIVATE_MARKER, source.authorityPath, 'nativeRevision',
    'acceptance', 'comments', 'futureExtension', 'detail', 'requestId']) {
    assert.equal(encoded.includes(forbidden), false, 'Unexpected inventory field or private value: ' + forbidden);
  }
}

test('task list uses the existing inventory reader and refuses invalid scope before mutable-store access', async t => {
  const f = fixture(t);
  const subprocesses = guardSubprocesses(t);
  const source = sourceFixture(f, 40);
  const originalTree = tree(f.root);
  const { calls, options } = dependencies(f, (settings, page) => {
    const { operationContext, cleanupDetails, ...scope } = settings;
    assert.equal(typeof cleanupDetails, 'function',
      'Maintenance is an available lazy capability and is not invoked by this fixture.');
    assert.equal(createExecutionContext({ operationContext }), operationContext,
      'The reader receives the existing shared operation context without renewing it.');
    const remaining = remainingExecutionMs(operationContext);
    assert.ok(remaining >= 0 && remaining <= 60000);
    assert.ok(remainingExecutionMs(operationContext) <= remaining);
    assert.deepEqual(scope, {
      kind: undefined, adapter: 'sqlite', dbPath: f.dbPath, projectId: f.profile.projectId,
    });
    return projectInventory(source, page);
  });
  const first = response(await runCLI(['task', 'list', '--project', f.projectRoot], options));
  assertMetadata(first, source, 0);
  assert.deepEqual(calls.inventory[0].page, { offset: 0, limit: 25 });
  assert.ok(first.nextOffset > 0 && first.nextOffset < source.tasks.size);
  const second = response(await runCLI([
    'task', 'list', '--project', f.projectRoot, '--offset', String(first.nextOffset),
    '--snapshot-id', first.snapshotId, '--limit', '100',
    '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name,
  ], options));
  assertMetadata(second, source, first.nextOffset);
  assert.deepEqual(calls.inventory[1].page,
    { offset: first.nextOffset, limit: 100, snapshotId: first.snapshotId });
  const one = response(await runCLI([
    'task', 'list', '--project', f.projectRoot, '--limit', '1',
  ], options));
  assert.equal(one.returned, 1);
  assert.deepEqual(calls.inventory[2].page, { offset: 0, limit: 1 });

  // A missing project would fail during loading; these errors must precede that I/O.
  const absent = path.join(f.root, 'absent-project');
  const beforeRefusals = calls.inventory.length;
  const invalid = [
    { suffix: ['extra-id'], code: 'ARGUMENT_INVALID' },
    { suffix: ['--offset', '-1'], code: 'ARGUMENT_INVALID' },
    { suffix: ['--offset', '1.5'], code: 'ARGUMENT_INVALID' },
    { suffix: ['--offset', '9007199254740992'], code: 'ARGUMENT_INVALID' },
    { suffix: ['--limit', '0'], code: 'ARGUMENT_INVALID' },
    { suffix: ['--limit', '101'], code: 'ARGUMENT_INVALID' },
    { suffix: ['--limit', '1.5'], code: 'ARGUMENT_INVALID' },
    { suffix: ['--offset', '1'], code: 'INVENTORY_SNAPSHOT_REQUIRED' },
    { suffix: ['--snapshot-id='], code: 'INVENTORY_PAGE_INVALID' },
    { suffix: ['--limit', '1', '--limit', '2'], code: 'ARGUMENT_INVALID' },
    ...['status', 'query', 'snapshot', 'request-id', 'revision', 'assignment']
      .map(flag => ({ suffix: ['--' + flag, 'unused'], code: 'OPTION_UNKNOWN' })),
  ];
  for (const { suffix, code } of invalid) {
    const failure = response(await runCLI([
      'task', 'list', ...suffix, '--project', absent,
    ], options), 1);
    assert.equal(failure.error.code, code);
    assert.equal(Object.hasOwn(failure, 'detail'), false);
    assert.equal(JSON.stringify(failure).includes(absent), false);
  }
  const noProject = response(await runCLI(['task', 'list'], options), 1);
  assert.equal(noProject.error.code, 'ARGUMENT_MISSING');
  const sourceOnly = response(await runCLI([
    'task', 'list', '--project', f.sourceRoot,
  ], options), 1);
  assert.equal(sourceOnly.error.code, 'SOURCE_ONLY_OPERATION_REFUSED');
  const badActor = response(await runCLI([
    'task', 'list', '--project', f.projectRoot, '--agent-id', 'not-a-uuid',
  ], options), 1);
  assert.equal(badActor.error.code, 'AGENT_ID_REQUIRED');
  assert.equal(calls.inventory.length, beforeRefusals);
  assert.deepEqual({ store: calls.store, roles: calls.roles, inspect: calls.inspect },
    { store: 0, roles: 0, inspect: 0 });
  assert.deepEqual(subprocesses, []);
  assert.deepEqual(tree(f.root), originalTree);
  assert.equal(fs.existsSync(f.dbPath), false);
  assert.equal(fs.existsSync(path.join(f.projectRoot, '.nomera-shift', 'details')), false);
  assert.equal(fs.existsSync(path.join(f.projectRoot, 'absent-artifact-root')), false);
});

test('task list keeps bounded metadata and snapshot cursors without detail spill', async t => {
  const f = fixture(t);
  const subprocesses = guardSubprocesses(t);
  let source = sourceFixture(f, 18);
  for (const [id, entry] of source.tasks) {
    const index = Number(id.slice(-3));
    entry.task.title = index % 3 === 0 ? 'Short current card ' + index
      : index % 3 === 1 ? ('Ø\u{1f600}\r\n"\\').repeat(100)
        : '\u0000'.repeat(500);
    entry.task.comments[0].text = PRIVATE_MARKER.repeat(500);
  }
  const originalSource = structuredClone(source);
  const originalTree = tree(f.root);
  const { calls, options } = dependencies(f, (_settings, page) => projectInventory(source, page));
  const firstResult = await runCLI(['task', 'list', '--project', f.projectRoot], options);
  const first = response(firstResult);
  assertMetadata(first, source, 0);
  assert.ok(first.returned > 0 && first.returned < source.tasks.size);
  const replay = await runCLI(['task', 'list', '--project', f.projectRoot], options);
  assert.equal(replay.output, firstResult.output);
  const collected = [...first.tasks];
  let offset = first.nextOffset;
  let steps = 0;
  while (offset !== null) {
    assert.ok(steps < source.tasks.size, 'The returned cursor must always make progress.');
    const limit = [1, 7, 100][steps % 3];
    const page = response(await runCLI([
      'task', 'list', '--project', f.projectRoot, '--offset', String(offset),
      '--snapshot-id', first.snapshotId, '--limit', String(limit),
    ], options));
    assertMetadata(page, source, offset);
    assert.equal(page.authorityId, first.authorityId);
    assert.equal(page.snapshotId, first.snapshotId);
    assert.ok(page.returned > 0 && page.returned <= limit);
    collected.push(...page.tasks);
    offset = page.nextOffset;
    steps += 1;
  }
  assert.deepEqual(collected.map(row => row.id), [...source.tasks.keys()].sort());
  assert.deepEqual(new Set(collected.map(row => row.state)), new Set(STATES));
  assert.ok(collected.some(row => row.titleTruncated));
  assert.ok(collected.some(row => !row.titleTruncated));
  const end = response(await runCLI([
    'task', 'list', '--project', f.projectRoot, '--offset', String(source.tasks.size),
    '--snapshot-id', first.snapshotId,
  ], options));
  assertMetadata(end, source, source.tasks.size);
  assert.deepEqual(end.tasks, []);
  assert.equal(end.nextOffset, null);
  const outside = response(await runCLI([
    'task', 'list', '--project', f.projectRoot, '--offset', String(source.tasks.size + 1),
    '--snapshot-id', first.snapshotId,
  ], options), 1);
  assert.equal(outside.error.code, 'INVENTORY_PAGE_INVALID');
  assert.deepEqual(source, originalSource, 'Listing must not mutate the API source.');

  // A reference outside the consumed prefix remains part of the existing snapshot.
  source.tasks.get('card-017').task.comments.push({ text: PRIVATE_MARKER + '-changed' });
  const stale = response(await runCLI([
    'task', 'list', '--project', f.projectRoot, '--offset', String(first.nextOffset),
    '--snapshot-id', first.snapshotId,
  ], options), 1);
  assert.equal(stale.error.code, 'INVENTORY_SNAPSHOT_CHANGED');
  assert.equal(JSON.stringify(stale).includes(PRIVATE_MARKER), false);
  const zeroStale = response(await runCLI([
    'task', 'list', '--project', f.projectRoot, '--snapshot-id', first.snapshotId,
  ], options), 1);
  assert.equal(zeroStale.error.code, 'INVENTORY_SNAPSHOT_CHANGED');

  // A valid escape-heavy ID is never clipped to make room for a title preview.
  source = sourceFixture(f, 1);
  const wide = source.tasks.get('card-000');
  const wideId = 'wide-' + '\u0001'.repeat(195);
  wide.task.id = wideId;
  wide.task.title = '\u0000'.repeat(500);
  source.tasks = new Map([[wideId, wide]]);
  const widePage = response(await runCLI(['task', 'list', '--project', f.projectRoot], options));
  assertMetadata(widePage, source, 0);
  assert.equal(widePage.returned, 1);
  assert.equal(widePage.tasks[0].id, wideId);
  assert.equal(widePage.tasks[0].titleTruncated, true);
  assert.equal(widePage.nextOffset, null);

  source = sourceFixture(f, 0);
  const empty = response(await runCLI(['task', 'list', '--project', f.projectRoot], options));
  assertMetadata(empty, source, 0);
  assert.deepEqual(empty.tasks, []);
  assert.equal(empty.total, 0);
  assert.equal(empty.returned, 0);
  assert.equal(empty.nextOffset, null);
  assert.deepEqual({ store: calls.store, roles: calls.roles, inspect: calls.inspect },
    { store: 0, roles: 0, inspect: 0 });
  assert.deepEqual(subprocesses, []);
  assert.deepEqual(tree(f.root), originalTree);
  assert.equal(fs.existsSync(f.dbPath), false);
  assert.equal(fs.existsSync(path.join(f.projectRoot, '.nomera-shift', 'details')), false);
});


test('task discovery locates related cards and exact current or historical runs without state changes', async t => {
  const f = fixture(t);
  const subprocesses = guardSubprocesses(t);
  const source = sourceFixture(f, 18);
  source.tasks.get('card-000').task.title = 'pilot4 withdrawn original';
  source.tasks.get('card-001').task.title = 'pilot4 corrected delivery';
  source.tasks.get('card-000').task.run = { runId: 'retained-run-1', state: 'running' };
  source.tasks.get('card-001').task.run = { runId: 'different-current-run', state: 'unknown' };
  source.tasks.get('card-001').task.runHistory = [{ runId: 'retained-run-1', state: 'completed' }];
  source.tasks.get('card-002').task.run = { runId: 'retained-run-1' };
  source.tasks.get('card-002').task.runHistory = [{ runId: 'retained-run-1' }];
  source.tasks.get('card-003').task.comments.push({ text: 'retained-run-1 pilot4' });
  source.tasks.get('card-004').task.title = 'Long title '.repeat(100) + 'visible-only-at-the-end';
  const originalSource = structuredClone(source), originalTree = tree(f.root);
  const { calls, options } = dependencies(f, (_settings, page) => projectInventory(source, page));
  const list = async suffix => response(await runCLI(['task', 'list', '--project', f.projectRoot, ...suffix], options));
  const related = await list(['--literal', 'pilot4']);
  assert.deepEqual(related.tasks.map(row => row.id), ['card-000', 'card-001']);
  assert.deepEqual(related.tasks.map(row => row.state), ['open', 'in_progress']);
  assert.equal(related.total, 2);
  assert.equal(related.sourceTotal, 18);
  assert.deepEqual(related.filters, ['literal']);
  assert.equal(related.countsByState.open, 1);
  assert.equal(related.countsByState.in_progress, 1);
  assert.equal(related.nextOffset, null);
  const currentAndHistory = await list(['--run-id', 'retained-run-1']);
  assert.deepEqual(currentAndHistory.tasks.map(row => [row.id, row.runMatch]), [
    ['card-000', 'current'], ['card-001', 'history'], ['card-002', 'current-and-history'],
  ]);
  assert.equal(currentAndHistory.total, 3);
  assert.deepEqual(currentAndHistory.filters, ['runId']);
  const combined = await list(['--literal', 'corrected', '--run-id', 'retained-run-1']);
  assert.deepEqual(combined.tasks.map(row => [row.id, row.runMatch]), [['card-001', 'history']]);
  assert.deepEqual(combined.filters, ['literal', 'runId']);
  assert.equal((await list(['--run-id', 'retained-run'])).total, 0);
  assert.equal((await list(['--literal', 'PILOT4'])).total, 0);
  const lateTitle = await list(['--literal', 'visible-only-at-the-end']);
  assert.equal(lateTitle.tasks[0].id, 'card-004');
  assert.equal(lateTitle.tasks[0].titleTruncated, true);
  const privateOnly = await list(['--literal', PRIVATE_MARKER]);
  assert.equal(privateOnly.total, 0);
  assert.equal(JSON.stringify(privateOnly).includes(PRIVATE_MARKER), false);
  assert.equal((await list(['--literal', 'fixture-resource'])).total, 0);
  assert.deepEqual(source, originalSource);
  assert.deepEqual(tree(f.root), originalTree);
  assert.deepEqual(subprocesses, []);
  assert.deepEqual({ store: calls.store, roles: calls.roles, inspect: calls.inspect },
    { store: 0, roles: 0, inspect: 0 });
});

test('task discovery binds pagination to filters and the whole authority, rejecting bad filters before I/O', async t => {
  const f = fixture(t);
  const subprocesses = guardSubprocesses(t);
  const source = sourceFixture(f, 40);
  const originalTree = tree(f.root);
  const { calls, options } = dependencies(f, (_settings, page) => projectInventory(source, page));
  const list = async suffix => response(await runCLI(['task', 'list', '--project', f.projectRoot, ...suffix], options));
  const first = await list(['--literal', 'Current card', '--limit', '2']);
  const ids = first.tasks.map(row => row.id);
  let offset = first.nextOffset;
  while (offset !== null) {
    const page = await list(['--literal', 'Current card', '--offset', String(offset),
      '--snapshot-id', first.snapshotId, '--limit', '100']);
    assert.equal(page.snapshotId, first.snapshotId);
    assert.equal(page.total, 40);
    assert.equal(page.sourceTotal, 40);
    assert.ok(page.returned > 0);
    ids.push(...page.tasks.map(row => row.id));
    offset = page.nextOffset;
  }
  assert.deepEqual(ids, [...source.tasks.keys()].sort());
  for (const suffix of [
    ['--literal', 'Current', '--snapshot-id', first.snapshotId],
    ['--snapshot-id', first.snapshotId],
    ['--literal', 'Current card', '--run-id', 'other', '--snapshot-id', first.snapshotId],
  ]) {
    const failure = response(await runCLI(['task', 'list', '--project', f.projectRoot, ...suffix], options), 1);
    assert.equal(failure.error.code, 'INVENTORY_SNAPSHOT_CHANGED');
  }
  const exact = await list(['--literal', 'card-000']);
  source.tasks.get('card-039').task.comments.push({ text: PRIVATE_MARKER + '-changed' });
  const stale = response(await runCLI(['task', 'list', '--project', f.projectRoot,
    '--literal', 'card-000', '--snapshot-id', exact.snapshotId], options), 1);
  assert.equal(stale.error.code, 'INVENTORY_SNAPSHOT_CHANGED');
  assert.equal(JSON.stringify(stale).includes(PRIVATE_MARKER), false);
  const before = calls.inventory.length;
  for (const flag of ['--literal', '--run-id']) {
    for (const value of ['', '   ', 'x\nx', '\u007f', '\u009f', '\ud800', 'Ø'.repeat(101)]) {
      const failure = response(await runCLI(['task', 'list', '--project', path.join(f.root, 'absent'),
        flag + '=' + value], options), 1);
      assert.equal(failure.error.code, 'INVENTORY_FILTER_INVALID');
      assert.equal(Object.hasOwn(failure, 'detail'), false);
    }
  }
  assert.equal(calls.inventory.length, before);
  assert.equal((await list(['--literal', 'Ø'.repeat(100)])).total, 0);
  assert.deepEqual(tree(f.root), originalTree);
  assert.deepEqual(subprocesses, []);
  assert.equal(fs.existsSync(f.dbPath), false);
});


test('task discovery help stays inline and explains continuation without opening a project', async t => {
  const f = fixture(t), before = tree(f.root);
  const refuse = () => { throw new Error('Help must not open project services.'); };
  const result = response(await runCLI(['task', 'list', '--help'], {
    cwd: path.join(f.root, 'absent'), env: {}, openStore: refuse,
    readTaskInventory: refuse, readRoleContext: refuse, inspect: refuse,
  }));
  assert.equal(result.ok, true);
  for (const option of ['--project', '--state', '--role', '--resource', '--literal', '--run-id', '--snapshot-id', '--offset', '--limit']) {
    assert.ok(result.usage.includes(option));
  }
  assert.ok(result.continuation.includes('same filters'));
  assert.ok(result.result.includes('history'));
  assert.equal(Object.hasOwn(result, 'detail'), false);
  assert.deepEqual(tree(f.root), before);
});


test('task list exposes exact state, role and resource filters with AND and stable continuation', async t => {
  const f = fixture(t), subprocesses = guardSubprocesses(t);
  const source = sourceFixture(f, 8);
  for (const { task } of source.tasks.values()) {
    task.state = 'open';
    task.title = 'needle ' + task.id;
    task.run = { runId: 'retained-run-1' };
  }
  delete source.tasks.get('card-001').task.run;
  source.tasks.get('card-001').task.runHistory = [{ runId: 'retained-run-1' }];
  source.tasks.get('card-002').task.state = 'blocked';
  source.tasks.get('card-003').task.role = 'builder';
  source.tasks.get('card-004').task.resource = 'other-resource';
  source.tasks.get('card-005').task.title = 'unrelated';
  delete source.tasks.get('card-006').task.run;
  source.tasks.get('card-007').task.state = 'cancelled';
  delete source.tasks.get('card-007').task.role;
  delete source.tasks.get('card-007').task.resource;
  const originalSource = structuredClone(source), originalTree = tree(f.root);
  const { calls, options } = dependencies(f, (_settings, page) => projectInventory(source, page));
  const flags = query => Object.entries(query).flatMap(([key, value]) => [
    '--' + ({ runId: 'run-id', snapshotId: 'snapshot-id' }[key] ?? key), String(value),
  ]);
  const list = async query => response(await runCLI(
    ['task', 'list', '--project', f.projectRoot, ...flags(query)], options));
  const allThree = { state: 'open', role: 'reviewer', resource: 'fixture-resource' };
  const cases = [
    [{ state: 'open' }, ['card-000', 'card-001', 'card-003', 'card-004', 'card-005', 'card-006']],
    [{ state: 'blocked' }, ['card-002']],
    [{ state: 'cancelled' }, ['card-007']],
    ...['in_progress', 'waiting', 'awaiting_author', 'completed'].map(state => [{ state }, []]),
    [{ role: 'reviewer' }, ['card-000', 'card-001', 'card-002', 'card-004', 'card-005', 'card-006']],
    [{ resource: 'fixture-resource' }, ['card-000', 'card-001', 'card-002', 'card-003', 'card-005', 'card-006']],
    [{ state: 'open', role: 'reviewer' }, ['card-000', 'card-001', 'card-004', 'card-005', 'card-006']],
    [allThree, ['card-000', 'card-001', 'card-005', 'card-006']],
    [{ ...allThree, literal: 'needle' }, ['card-000', 'card-001', 'card-006']],
    [{ ...allThree, runId: 'retained-run-1' }, ['card-000', 'card-001', 'card-005']],
    [{ ...allThree, literal: 'needle', runId: 'retained-run-1' }, ['card-000', 'card-001']],
    ...[{ role: 'Reviewer' }, { role: 'review' }, { resource: 'Fixture-resource' },
      { resource: 'fixture' }, { role: 'r'.repeat(200) }, { resource: 'r'.repeat(128) }]
      .map(query => [query, []]),
  ];
  for (const [filters, expectedIds] of cases) {
    const ids = [], expectedCounts = Object.fromEntries(STATES.map(state => [state, 0]));
    for (const id of expectedIds) expectedCounts[source.tasks.get(id).task.state]++;
    let offset = 0, snapshotId;
    do {
      const query = { ...filters, limit: 2, offset, ...(snapshotId === undefined ? {} : { snapshotId }) };
      const page = await list(query);
      assert.equal(page.ok, true);
      assert.equal(page.total, expectedIds.length);
      assert.equal(page.sourceTotal, 8);
      assert.deepEqual([...page.filters].sort(), Object.keys(filters).sort());
      assert.deepEqual(page.countsByState, expectedCounts);
      assert.equal(page.offset, offset);
      assert.equal(page.returned, Math.min(2, expectedIds.length - offset));
      assert.equal(page.returned, page.tasks.length);
      assert.deepEqual(page.tasks.map(row => row.id), expectedIds.slice(offset, offset + page.returned));
      for (const [key, value] of Object.entries(filters)) assert.equal(calls.inventory.at(-1).page[key], value);
      if (snapshotId === undefined) snapshotId = page.snapshotId;
      else assert.equal(page.snapshotId, snapshotId);
      assert.equal(page.nextOffset, offset + page.returned < expectedIds.length ? offset + page.returned : null);
      ids.push(...page.tasks.map(row => row.id));
      offset = page.nextOffset;
    } while (offset !== null);
    assert.deepEqual(ids, expectedIds);
  }
  const combined = await list({ ...allThree, literal: 'needle', runId: 'retained-run-1' });
  assert.deepEqual(combined.tasks.map(row => [row.id, row.runMatch]),
    [['card-000', 'current'], ['card-001', 'history']]);
  const first = await list({ ...allThree, limit: 2 });
  assert.equal(first.nextOffset, 2);
  for (const [key, value] of [['state', 'blocked'], ['role', 'builder'], ['resource', 'other-resource']]) {
    const removed = { ...allThree };
    delete removed[key];
    for (const changed of [{ ...allThree, [key]: value }, removed]) {
      const failure = response(await runCLI(['task', 'list', '--project', f.projectRoot,
        ...flags({ ...changed, offset: first.nextOffset, snapshotId: first.snapshotId })], options), 1);
      assert.equal(failure.error.code, 'INVENTORY_SNAPSHOT_CHANGED');
    }
  }
  const before = calls.inventory.length;
  for (const [key, values] of [
    ['state', ['', 'Open', 'open ']],
    ['role', ['', ' reviewer', 'reviewer ', 'r'.repeat(201)]],
    ['resource', ['', '_cpu', 'resource/name', 'r'.repeat(129), 'fixture-resource\n']],
  ]) {
    for (const value of values) {
      const failure = response(await runCLI(['task', 'list', '--project', path.join(f.root, 'absent'),
        '--' + key + '=' + value], options), 1);
      assert.equal(failure.error.code, 'INVENTORY_FILTER_INVALID');
    }
  }
  assert.equal(calls.inventory.length, before, 'Invalid filters must fail before reading task authority.');
  assert.deepEqual({ store: calls.store, roles: calls.roles, inspect: calls.inspect },
    { store: 0, roles: 0, inspect: 0 });
  assert.deepEqual(source, originalSource);
  assert.deepEqual(tree(f.root), originalTree);
  assert.deepEqual(subprocesses, []);
});
