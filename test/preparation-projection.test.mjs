import test from 'node:test';
import assert from 'node:assert/strict';
import { formatBounded } from '../src/format.mjs';
import { projectTaskMetadata } from '../src/task-metadata.mjs';
import { projectTaskList } from '../src/task-list.mjs';
import { summarizeRoles } from '../src/roles.mjs';
import { buildAgentCensus } from '../src/agent-census.mjs';

const PROJECT = 'preparation-projection-fixture';
const AS_OF = '2026-12-08T08:00:00.000Z';
const NOW = Date.parse(AS_OF);
const UUID = n => '12345678-abcd-4123-8123-' + String(n).padStart(12, '0');
const ACTOR = { sessionUuid: UUID(1), name: 'Projection actor' };
const DETAIL = 'details:' + UUID(2);
const PRIVATE = 'SYNTHETIC_PRIVATE_PREPARATION_PROJECTION';
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const instant = minutes => new Date(NOW + minutes * 60_000).toISOString();
const registry = [{ id: 'preparation-scene', capacity: 1, criticality: 'high' }];

function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function assignment(extra = {}) {
  return { id: UUID(3), generation: 2, holder: { ...ACTOR }, expiresAt: instant(60), ...extra };
}
function task(extra = {}) {
  return {
    projectId: PROJECT, id: 'vt-' + UUID(4), revision: 7, state: 'in_progress',
    role: 'preparation-scene', resource: 'scene-resource-A',
    title: 'Prepared scene', assignmentGeneration: 2, assignment: assignment(),
    run: null, blocker: null, nextAction: 'Wait for the scene prerequisites.',
    evidence: null, comments: [], authorAcceptance: null, ...extra,
  };
}
function expectedMarker(object, marker) {
  assert.equal(Object.hasOwn(object, 'preparation'), marker === true);
  if (marker === true) assert.equal(object.preparation, true);
}

test('CLI task formatting retains true preparation in normal and essential output only', () => {
  for (const marker of [undefined, false, true]) {
    const marked = marker === undefined ? {} : { preparation: marker };
    for (const essential of [false, true]) {
      const current = task({ assignment: assignment(marked) });
      if (essential) {
        current.title = 'Prepared scene Ø\u{1f600} '.repeat(400);
        current.nextAction = 'Inspect the existing scene prerequisites. '.repeat(200);
        current.evidence = 'verification:' + UUID(5);
        current.lastVerified = { at: AS_OF };
        current.comments = [6, 7, 8].map(n => ({
          id: UUID(n), kind: 'question', resolved: false,
          text: 'Pending prerequisite question Ø\u{1f600} '.repeat(100), readBy: [],
        }));
      }
      const input = freeze({ ok: true, requestId: UUID(9), eventSeq: 11, task: current });
      const before = structuredClone(input);
      let detailCalls = 0;
      const budget = essential ? 1024 : 2048;
      const output = formatBounded(input, {
        actorId: ACTOR.sessionUuid, maxBytes: budget,
        writeDetail(value) {
          detailCalls += 1;
          assert.equal(value, input);
          return DETAIL;
        },
      });
      const result = JSON.parse(output);
      assert.ok(Buffer.byteLength(output, 'utf8') <= budget);
      assert.equal(detailCalls, 1);
      assert.equal(result.detail, DETAIL);
      assert.equal(result.task.id, current.id);
      assert.equal(result.task.role, current.role);
      assert.equal(result.task.assignment.id, current.assignment.id);
      assert.equal(result.task.assignment.generation, current.assignment.generation);
      assert.equal(result.task.assignment.holderId, ACTOR.sessionUuid);
      expectedMarker(result.task.assignment, marker);
      assert.equal(Object.hasOwn(result.task, 'title'), !essential,
        'The long fixture must reach the essential fallback; the short fixture must not.');
      if (essential) {
        assert.equal(result.task.unresolvedQuestions.count, 3);
        assert.equal(result.task.unresolvedQuestions.omitted, 3);
        assert.equal(result.task.evidence, current.evidence);
      } else {
        assert.equal(result.task.title, current.title);
        assert.equal(result.task.assignment.expiresAt, current.assignment.expiresAt);
      }
      assert.deepEqual(input, before);
    }
  }
});

test('stored task metadata preserves an optional true preparation marker without evaluating getters', () => {
  for (const marker of [undefined, false, true]) {
    const marked = marker === undefined ? {} : { preparation: marker };
    const source = task({ assignment: assignment(marked) });
    let privateReads = 0;
    for (const [object, key] of [[source, 'title'], [source.assignment.holder, 'role']]) {
      Object.defineProperty(object, key, {
        enumerable: true, get() { privateReads += 1; throw new Error(PRIVATE); },
      });
    }
    Object.freeze(source.assignment.holder);
    Object.freeze(source.assignment);
    Object.freeze(source);
    const result = projectTaskMetadata(source, { projectId: PROJECT, taskId: source.id });
    assert.deepEqual(result, {
      ok: true, schema: 'shift.task-metadata.v1', projectId: PROJECT,
      id: source.id, revision: source.revision, state: source.state,
      assignmentGeneration: source.assignmentGeneration, role: source.role, resource: source.resource,
      assignment: {
        id: source.assignment.id, generation: source.assignment.generation, holder: { ...ACTOR },
        expiresAt: source.assignment.expiresAt,
        ...(marker === true ? { preparation: true } : {}),
      },
      run: null,
    });
    assert.equal(privateReads, 0);
    assert.equal(JSON.stringify(result).includes(PRIVATE), false);
  }

  let selectedReads = 0;
  const source = task();
  Object.defineProperty(source.assignment, 'preparation', {
    enumerable: true,
    get() { selectedReads += 1; throw new Error(PRIVATE); },
  });
  assert.throws(() => projectTaskMetadata(source, { projectId: PROJECT, taskId: source.id }), error => {
    assert.equal(error.code, 'TASK_METADATA_INVALID');
    assert.equal(String(error).includes(PRIVATE), false);
    return true;
  });
  assert.equal(selectedReads, 0, 'A selected preparation accessor must be rejected without evaluation.');

  let expiryReads = 0;
  const expirySource = task();
  Object.defineProperty(expirySource.assignment, 'expiresAt', {
    enumerable: true,
    get() { expiryReads += 1; throw new Error(PRIVATE); },
  });
  assert.throws(() => projectTaskMetadata(expirySource, { projectId: PROJECT, taskId: expirySource.id }), error => {
    assert.equal(error.code, 'TASK_METADATA_INVALID');
    assert.equal(String(error).includes(PRIVATE), false);
    return true;
  });
  assert.equal(expiryReads, 0, 'A selected expiry accessor must be rejected without evaluation.');
});

test('task list preserves preparation through bounded paging and title truncation', () => {
  const sources = freeze(Array.from({ length: 12 }, (_, index) => task({
    id: 'scene-' + String(index).padStart(2, '0'), revision: index + 1,
    title: ('Scene ' + index + ' Ø\u{1f600}"\\ ').repeat(100),
    assignment: assignment(index % 3 === 0 ? { preparation: true }
      : index % 3 === 1 ? { preparation: false } : {}),
  })));
  const before = structuredClone(sources);
  const inventory = offset => ({
    projectId: PROJECT, authorityId: 'a'.repeat(64), snapshotId: 'b'.repeat(64),
    total: sources.length, offset,
    countsByState: { open: 0, in_progress: sources.length, waiting: 0,
      blocked: 0, awaiting_author: 0, completed: 0 },
    tasks: sources.slice(offset),
  });
  const collected = [];
  let offset = 0, pages = 0;
  do {
    const page = projectTaskList(inventory(offset));
    assert.ok(bytes(page) <= 2048);
    assert.equal(page.offset, offset);
    assert.equal(page.returned, page.tasks.length);
    assert.ok(page.returned > 0);
    assert.equal(page.nextOffset,
      offset + page.returned < sources.length ? offset + page.returned : null);
    for (const row of page.tasks) {
      const original = sources.find(item => item.id === row.id);
      assert.equal(row.revision, original.revision);
      assert.equal(row.state, original.state);
      assert.equal(row.titleTruncated, true);
      expectedMarker(row, original.assignment.preparation);
      assert.deepEqual(Object.keys(row).sort(), [
        'id', 'revision', 'state', 'titlePreview', 'titleTruncated',
        ...(original.assignment.preparation === true ? ['preparation'] : []),
      ].sort());
    }
    collected.push(...page.tasks);
    offset = page.nextOffset;
    assert.ok(++pages <= sources.length);
  } while (offset !== null);
  assert.ok(pages > 1, 'The fixture must exercise cursor continuation.');
  assert.deepEqual(collected.map(row => row.id), sources.map(row => row.id));

  const single = { ...inventory(0), total: 1, tasks: [sources[0]],
    countsByState: { open: 0, in_progress: 1, waiting: 0, blocked: 0, awaiting_author: 0, completed: 0 } };
  const full = projectTaskList(single);
  const withoutTitle = { ...full, tasks: [{ ...full.tasks[0], titlePreview: '' }] };
  const budget = bytes(withoutTitle) + 24;
  const compact = projectTaskList(single, payload => bytes(payload) <= budget);
  assert.ok(bytes(compact) <= budget);
  assert.ok(compact.tasks[0].titlePreview.length < full.tasks[0].titlePreview.length);
  assert.equal(compact.tasks[0].titleTruncated, true);
  assert.equal(compact.tasks[0].id, sources[0].id);
  assert.equal(compact.tasks[0].preparation, true);
  assert.equal(compact.returned, 1);
  assert.equal(compact.nextOffset, null);
  assert.throws(() => projectTaskList(single, payload => bytes(payload) < bytes(withoutTitle)),
    error => error.code === 'OUTPUT_ID_BUDGET_EXCEEDED',
    'An irreducible row must fail instead of silently removing its preparation marker.');
  assert.deepEqual(sources, before);
});

function roleTasks() {
  return [
    task({ id: 'a-prepared-live', assignment: assignment({ preparation: true }) }),
    task({ id: 'b-prepared-expired', state: 'blocked',
      assignment: assignment({ id: UUID(10), preparation: true, expiresAt: instant(-60) }) }),
    task({ id: 'c-ordinary-false', assignment: assignment({ id: UUID(11), preparation: false }) }),
    task({ id: 'd-ordinary-absent', assignment: assignment({ id: UUID(12) }) }),
  ];
}

test('role open-work rows preserve preparation without changing lease or holder coverage', () => {
  const sources = freeze(roleTasks());
  const before = structuredClone(sources);
  const [role] = summarizeRoles(sources, registry, { now: NOW, actor: ACTOR });
  assert.equal(role.status, 'covered');
  assert.equal(role.activeTasks, 4);
  assert.equal(role.expiredAssignments, 1);
  assert.equal(role.holders.length, 1);
  assert.deepEqual(role.holders[0].taskIds, ['a-prepared-live', 'c-ordinary-false', 'd-ordinary-absent']);
  assert.equal(Object.hasOwn(role, 'preparation'), false);
  assert.equal(Object.hasOwn(role.holders[0], 'preparation'), false);
  assert.equal(role.openTasksCoverage.returned, 4);
  for (const row of role.openTasks) {
    const original = sources.find(item => item.id === row.id);
    assert.equal(row.assignmentState, row.id === 'b-prepared-expired' ? 'expired' : 'live');
    assert.equal(row.assignmentObservedAt, AS_OF);
    assert.deepEqual(row.lastKnownAssignment, {
      id: original.assignment.id, generation: original.assignment.generation,
      sessionUuid: ACTOR.sessionUuid, name: ACTOR.name, expiresAt: original.assignment.expiresAt,
      ...(original.assignment.preparation === true ? { preparation: true } : {}),
    });
  }
  assert.deepEqual(sources, before);
});

test('agent census retains preparation on the exact live or expired assignment without inventing activity', () => {
  const native = summarizeRoles(roleTasks(), registry, { now: NOW, actor: ACTOR });
  const source = freeze({
    schema: 'shift.agent-evidence.v1', projectId: PROJECT,
    machines: ['fixture-host'], identities: [], events: [],
    roles: native.map(row => ({ ...row, observedAt: AS_OF, evidenceRef: 'role:preparation-fixture' })),
    coverage: ['git', 'files', 'desktop-commander'].map(kind => ({
      machineId: 'fixture-host', source: kind, from: instant(-60), to: AS_OF,
      status: 'complete', evidenceRef: 'coverage:' + kind,
    })),
  });
  const before = structuredClone(source);
  const report = buildAgentCensus(source, { asOf: AS_OF, timezone: 'Europe/Berlin' });
  const role = report.roles.find(row => row.id === 'preparation-scene');
  assert.deepEqual(role.openTasks.map(row => row.id),
    ['a-prepared-live', 'b-prepared-expired', 'c-ordinary-false', 'd-ordinary-absent']);
  assert.equal(role.openTasksCoverage.status, 'complete');
  for (const row of role.openTasks) {
    const original = native[0].openTasks.find(item => item.id === row.id);
    assert.deepEqual(row.lastKnownAssignment, original.lastKnownAssignment);
    assert.equal(row.assignmentAtCutoff, row.id === 'b-prepared-expired' ? 'expired-lease' : 'live-lease');
    assert.deepEqual(row.issues, []);
  }
  assert.equal(role.openTasks[0].lastKnownAssignment.preparation, true);
  assert.equal(role.openTasks[1].lastKnownAssignment.preparation, true);
  assert.equal(Object.hasOwn(role.openTasks[2].lastKnownAssignment, 'preparation'), false);
  assert.equal(Object.hasOwn(role.openTasks[3].lastKnownAssignment, 'preparation'), false);
  assert.deepEqual(report.roster, []);
  assert.ok(report.windows.every(row => row.total === 0));
  assert.deepEqual(source, before);
});
