import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';

const OBSERVED_AT = '2033-05-18T03:33:20.000Z';

function fixture(t, roles, { nextAction } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-role-page-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  initializeProject(root, { id: 'role-page-fixture' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  fs.writeFileSync(profileFile, JSON.stringify({ ...profile, roles }));
  const tasks = nextAction === undefined ? [] : roles.map((role, index) => ({
    id: 'task-' + index, projectId: profile.projectId, revision: 1,
    title: 'Task for ' + role.id, role: role.id, resource: null,
    state: 'open', priority: 2, assignment: null, assignmentGeneration: 0,
    blocker: null, run: null, dependencies: [], comments: [],
    createdAt: OBSERVED_AT, updatedAt: OBSERVED_AT,
    nextAction: role.id + ': ' + nextAction,
    acceptance: { criterion: { type: 'manual', description: 'Inspect the fixture result.' } },
  }));
  async function call(args) {
    const result = await runCLI([...args, '--project', root], {
      cwd: root, env: {},
      openStore: () => { throw new Error('Role presentation must not open a mutable store.'); },
      readRoleContext: () => ({ tasks, candidates: [], observedAt: OBSERVED_AT }),
    });
    assert.equal(result.exitCode, 0, result.output);
    assert.ok(result.output.endsWith('\n'), 'The measured wire reply includes its terminal LF.');
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, result.output);
    const value = JSON.parse(result.output);
    assert.equal(value.ok, true, result.output);
    if (value.kind === 'role-list' || value.kind === 'role-show') {
      assert.ok(Buffer.byteLength(result.output, 'utf8') <= 1900, 'Role pages retain their existing reserved byte budget.');
    }
    return value;
  }
  async function details(reference) {
    let offset = 0, text = '';
    for (let count = 0; count < 100; count++) {
      const page = await call(['details', 'show', reference, '--offset', String(offset)]);
      assert.equal(page.kind, 'detail-page');
      assert.equal(page.detail, reference);
      assert.equal(page.offset, offset);
      text += page.chunk;
      if (page.nextOffset === null) return JSON.parse(text);
      assert.ok(page.nextOffset > offset, 'Detail pagination makes progress.');
      offset = page.nextOffset;
    }
    assert.fail('The finite detail payload did not reach EOF.');
  }
  const published = () => fs.readdirSync(path.join(root, '.nomera-shift', 'details')).filter(file => file.endsWith('.json'));
  return { call, details, tasks, published };
}

function catalogue(count) {
  return Array.from({ length: count }, (_, index) => ({
    id: 'role-' + String(index).padStart(2, '0'),
    title: 'Role ' + index, criticality: 'critical', capacity: 1,
  }));
}
const LONG_ACTION = 'Inspect the retained task context before continuing. '.repeat(35);

function assertPage(page, total, offset, limit) {
  assert.equal(page.kind, 'role-list');
  assert.equal(page.configured, true);
  assert.equal(page.total, total);
  assert.equal(page.offset, offset);
  assert.equal(page.shown, page.roles.length);
  assert.ok(page.shown <= limit);
  assert.equal(page.omitted, total - page.shown);
  assert.equal(page.omittedBefore, offset);
  assert.equal(page.omittedAfter, total - offset - page.shown);
  assert.equal(page.nextOffset, offset + page.shown < total ? offset + page.shown : null);
}
function resolvePointer(document, pointer) {
  assert.match(pointer, /^\//);
  return pointer.slice(1).split('/').reduce(
    (value, token) => value[token.replace(/~1/g, '/').replace(/~0/g, '~')], document);
}

test('role list packs several compact coverage rows into its existing page budget', async t => {
  const roles = catalogue(12), f = fixture(t, roles, { nextAction: LONG_ACTION });
  const page = await f.call(['role', 'list', '--limit', '100']);
  assertPage(page, roles.length, 0, 100);
  assert.equal(page.fieldsOmitted, true);
  assert.ok(page.shown > 1, 'Multiple compact rows fit; an oversized full row must not leave the page with one role.');
  assert.ok(page.shown < roles.length, 'The fixture requires continuation within the byte budget.');
  assert.deepEqual(page.roles.map(row => row.id), roles.slice(0, page.shown).map(role => role.id));
  for (const row of page.roles) {
    assert.equal(row.status, 'vacant');
    assert.equal(row.availableSlots, 1);
    assert.equal(row.criticality, 'critical');
  }
});

test('compact role coverage details retain exactly the exposed page and its cursor', async t => {
  const roles = catalogue(13), f = fixture(t, roles, { nextAction: 'Read the original work. '.repeat(45) });
  const seen = [], returned = [];
  let offset = 0, snapshot;
  for (let i = 0; i < roles.length && offset !== null; i++) {
    const page = await f.call(['role', 'list', '--limit', '100', '--offset', String(offset),
      ...(snapshot ? ['--snapshot', snapshot] : [])]);
    assertPage(page, roles.length, offset, 100);
    snapshot ??= page.snapshot;
    assert.equal(page.snapshot, snapshot);
    assert.equal(page.fieldsOmitted, true);
    const full = await f.details(page.detail);
    returned.push(page.detail);
    t.diagnostic('Observed offset=' + offset + ' wire/detail shown=' + page.shown + '/' + full.shown
      + ' next=' + page.nextOffset + '/' + full.nextOffset);
    assert.equal(full.fieldsOmitted, undefined);
    assert.equal(full.detail, undefined);
    for (const key of ['kind', 'source', 'snapshot', 'observedAt', 'total', 'offset',
      'shown', 'omitted', 'omittedBefore', 'omittedAfter', 'nextOffset']) {
      assert.equal(full[key], page[key], key);
    }
    assert.deepEqual(full.roles.map(row => row.id), page.roles.map(row => row.id));
    for (const row of page.roles) {
      assert.equal(row.detailRef, page.detail);
      const retained = resolvePointer(full, row.jsonPointer);
      assert.equal(retained.id, row.id);
      assert.equal(retained.openTasks[0].declaredNextAction, f.tasks[seen.length].nextAction);
      seen.push(row.id);
    }
    offset = full.nextOffset;
  }
  assert.equal(offset, null);
  assert.deepEqual(seen, roles.map(role => role.id));
  const shown = await f.call(['role', 'show', roles[0].id]);
  const single = await f.details(shown.detail);
  assert.equal(single.kind, 'role-show');
  assert.equal(single.shown, 1);
  assert.equal(single.nextOffset, null);
  assert.equal(resolvePointer(single, shown.roles[0].jsonPointer).id, roles[0].id);
  returned.push(shown.detail);
  assert.deepEqual(f.published().sort(), returned.map(id => id.slice('details:'.length) + '.json').sort());
});

test('compact role pages follow nextOffset without loss or duplicates and respect the requested limit', async t => {
  const roles = catalogue(12), f = fixture(t, roles, { nextAction: LONG_ACTION });
  const ids = [], limit = 3;
  let offset = 0;
  do {
    const page = await f.call(['role', 'list', '--offset', String(offset), '--limit', String(limit)]);
    assertPage(page, roles.length, offset, limit);
    assert.ok(page.shown > 0, 'Each nonempty page makes progress.');
    ids.push(...page.roles.map(row => row.id));
    offset = page.nextOffset;
  } while (offset !== null && ids.length <= roles.length);
  assert.equal(offset, null, 'The catalogue reaches EOF.');
  assert.deepEqual(ids, roles.map(role => role.id));
  assert.equal(new Set(ids).size, ids.length);
  const end = await f.call(['role', 'list', '--offset', String(roles.length), '--limit', String(limit)]);
  assertPage(end, roles.length, roles.length, limit);
  assert.deepEqual(end.roles, []);
});

test('compact rows on a nonzero-offset page point to their own complete detail rows', async t => {
  const roles = catalogue(8), f = fixture(t, roles, { nextAction: LONG_ACTION });
  const page = await f.call(['role', 'list', '--offset', '2', '--limit', '4']);
  assertPage(page, roles.length, 2, 4);
  assert.ok(page.shown > 1, 'Exercise distinct pointers within the same nonzero-offset page.');
  const documents = new Map();
  for (const row of page.roles) {
    assert.match(row.detailRef, /^details:/);
    if (!documents.has(row.detailRef)) documents.set(row.detailRef, await f.details(row.detailRef));
    const full = resolvePointer(documents.get(row.detailRef), row.jsonPointer);
    const expectedTask = f.tasks.find(task => task.role === row.id);
    assert.equal(full.id, row.id);
    assert.equal(full.title, roles.find(role => role.id === row.id).title);
    assert.deepEqual(full.openTasks.map(task => task.id), [expectedTask.id]);
    assert.equal(full.openTasks[0].declaredNextAction, expectedTask.nextAction);
  }
  assert.deepEqual(page.roles.map(row => row.id), roles.slice(2, 2 + page.shown).map(role => role.id));
});

test('long Unicode role rows keep complete IDs and bounded UTF-8 replies including LF', async t => {
  const roles = Array.from({ length: 4 }, (_, index) => ({
    id: '◆'.repeat(197) + '-' + String(index).padStart(2, '0'),
    title: '🧭'.repeat(250), criticality: 'critical',
  }));
  const f = fixture(t, roles, { nextAction: 'Check the original task 🧭. '.repeat(75) });
  const ids = [];
  let offset = 0, first;
  do {
    const page = await f.call(['role', 'list', '--offset', String(offset), '--limit', '100']);
    assertPage(page, roles.length, offset, 100);
    assert.ok(page.shown > 0);
    first ??= page.roles[0];
    ids.push(...page.roles.map(row => row.id));
    offset = page.nextOffset;
  } while (offset !== null && ids.length <= roles.length);
  assert.equal(offset, null);
  assert.deepEqual(ids, roles.map(role => role.id));
  const complete = resolvePointer(await f.details(first.detailRef), first.jsonPointer);
  assert.equal(complete.id, roles[0].id);
  assert.equal(complete.title, roles[0].title);
  assert.equal(complete.openTasks[0].declaredNextAction, f.tasks[0].nextAction);
});

test('a small full role page and role show preserve their ordinary fields', async t => {
  const roles = catalogue(2);
  roles[0].description = 'Review the complete role context.';
  roles[0].instructions = 'Read the existing task before acting.';
  const f = fixture(t, roles);
  const page = await f.call(['role', 'list', '--limit', '100']);
  assertPage(page, roles.length, 0, 100);
  assert.deepEqual(page.roles.map(row => row.id), roles.map(role => role.id));
  assert.equal(page.fieldsOmitted, undefined);
  assert.equal(page.detail, undefined);
  for (const row of page.roles) {
    assert.deepEqual(row.openTasks, []);
    assert.deepEqual(row.holders, []);
    assert.equal(row.status, 'no_work');
  }
  const shown = await f.call(['role', 'show', roles[0].id]);
  assert.equal(shown.kind, 'role-show');
  assert.equal(shown.total, 1);
  assert.equal(shown.nextOffset, null);
  assert.equal(shown.fieldsOmitted, undefined);
  assert.equal(shown.roles[0].description, roles[0].description);
  assert.equal(shown.roles[0].instructions, roles[0].instructions);
});

test('oversized role show still exposes its complete instructions through the returned detail pointer', async t => {
  const role = { ...catalogue(1)[0], instructions: 'Verify the saved result 🧭. '.repeat(100) };
  const f = fixture(t, [role]);
  const shown = await f.call(['role', 'show', role.id]);
  assert.equal(shown.kind, 'role-show');
  assert.equal(shown.shown, 1);
  assert.equal(shown.nextOffset, null);
  const row = shown.roles[0];
  const full = resolvePointer(await f.details(row.detailRef), row.jsonPointer);
  assert.equal(full.id, role.id);
  assert.equal(full.instructions, role.instructions);
});

test('short role guidance is readable on the first detail page before a large task backlog', async t => {
  const role = {
    id: 'tools.coordination', title: 'Coordination', criticality: 'high', capacity: 2,
    description: 'Select work, claim the assignment and continue the original process when another agent takes over.',
    instructions: 'Read the existing task before claiming work.',
  };
  const f = fixture(t, [role], {
    nextAction: 'Inspect the retained task context before continuing. '.repeat(8),
  });
  const template = f.tasks[0];
  f.tasks.splice(0, 1, ...Array.from({ length: 94 }, (_, index) => ({
    ...template, id: 'task-' + String(index).padStart(3, '0'),
    title: 'Complete task context ' + index,
  })));
  const shown = await f.call(['role', 'show', role.id]);
  assert.equal(shown.kind, 'role-show');
  assert.equal(shown.fieldsOmitted, true);
  assert.equal(shown.shown, 1);
  assert.equal(shown.nextOffset, null);
  const first = await f.call(['details', 'show', shown.detail, '--offset', '0']);
  assert.equal(first.kind, 'detail-page');
  assert.equal(first.detail, shown.detail);
  assert.equal(first.offset, 0);
  assert.notEqual(first.nextOffset, null, 'The complete backlog still needs detail pagination.');
  assert.ok(first.chunk.includes(JSON.stringify(role.description)),
    'The short role description must be readable before paging through the task backlog.');
  assert.ok(first.chunk.includes(JSON.stringify(role.instructions)),
    'The short role instructions must be readable on the same first detail page.');
  const full = await f.details(shown.detail);
  for (const key of ['kind', 'source', 'observedAt', 'policyRevision', 'total', 'offset',
    'shown', 'omitted', 'omittedBefore', 'omittedAfter', 'nextOffset']) {
    assert.equal(full[key], shown[key], key);
  }
  const retained = resolvePointer(full, shown.roles[0].jsonPointer);
  assert.equal(retained.id, role.id);
  assert.equal(retained.title, role.title);
  assert.equal(retained.description, role.description);
  assert.equal(retained.instructions, role.instructions);
  assert.equal(retained.openTasks.length, f.tasks.length);
  assert.equal(retained.openTasksCoverage.status, 'complete');
  assert.equal(retained.openTasksCoverage.expected, f.tasks.length);
  assert.equal(retained.openTasksCoverage.returned, f.tasks.length);
  assert.equal(retained.openTasksCoverage.omitted, 0);
  assert.deepEqual(retained.openTasks.map(row => ({
    id: row.id, title: row.title, declaredNextAction: row.declaredNextAction,
  })), f.tasks.map(task => ({
    id: task.id, title: task.title, declaredNextAction: task.nextAction,
  })));
});
