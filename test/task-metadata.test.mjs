import test from 'node:test';
import assert from 'node:assert/strict';
import { projectTaskMetadata } from '../src/task-metadata.mjs';
import { ShiftError } from '../src/errors.mjs';

const PROJECT = 'task-metadata-fixture';
const TASK = '  task-Ø\u{1f600}  ';
const UUID = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
const MESSAGE = 'The task authority did not provide valid stored task metadata.';
const PRIVATE = 'SYNTHETIC_PRIVATE_TASK_METADATA_5774';
const EXPECTED = { projectId: PROJECT, taskId: TASK };
const base = () => ({ projectId: PROJECT, id: TASK, revision: 7, state: 'open',
  assignment: null, run: null });
const payload = (changes = {}) => ({ ok: true, schema: 'shift.task-metadata.v1',
  projectId: PROJECT, id: TASK, revision: 7, state: 'open', assignment: null, run: null, ...changes });

test('stored task metadata preserves explicit references and rejects malformed selected fields', () => {
  assert.deepEqual(projectTaskMetadata(Object.freeze(base()), EXPECTED), payload());
  const nullPrototype = Object.assign(Object.create(null), base());
  assert.deepEqual(projectTaskMetadata(nullPrototype, EXPECTED), payload());
  for (const state of ['open', 'in_progress', 'waiting', 'blocked', 'awaiting_author', 'completed', 'cancelled'])
    assert.deepEqual(projectTaskMetadata({ ...base(), state }, EXPECTED), payload({ state }));

  const assignment = { id: '  assignment-Ø\u{1f600}  ', generation: 4,
    holder: { sessionUuid: UUID, name: '  Owner "Ø\u{1f600}"\\  ' } };
  const runId = 'r'.repeat(1000);
  for (const state of ['uninspected', 'running', 'completed', 'failed', 'unknown']) {
    const task = { ...base(), state: 'waiting', assignment,
      run: { runId, state, attemptId: PRIVATE, launchGrant: { private: PRIVATE } } };
    assert.deepEqual(projectTaskMetadata(task, EXPECTED),
      payload({ state: 'waiting', assignment, run: { runId, state } }));
  }
  // A released assignment can retain its original run; no vacancy or liveness is inferred.
  assert.deepEqual(projectTaskMetadata({ ...base(), state: 'blocked',
    run: { runId: 'wait-only-run', state: 'unknown' } }, EXPECTED),
  payload({ state: 'blocked', run: { runId: 'wait-only-run', state: 'unknown' } }));
  const astralId = '\u{1f600}'.repeat(100);
  assert.equal(astralId.length, 200);
  assert.deepEqual(projectTaskMetadata({ ...base(), id: astralId },
    { projectId: PROJECT, taskId: astralId }), payload({ id: astralId }));

  let privateReads = 0;
  const unread = (object, keys) => {
    for (const key of keys) Object.defineProperty(object, key, {
      enumerable: true, configurable: true,
      get() { privateReads++; throw new Error(PRIVATE); },
    });
  };
  const hidden = { ...base(), assignment: { ...assignment, holder: { ...assignment.holder } },
    run: { runId: 'original-run', state: 'completed' } };
  unread(hidden, ['title', 'acceptance', 'comments', 'references', 'artifactPaths', 'toJSON']);
  unread(hidden.assignment, ['claimedAt', 'toJSON']);
  unread(hidden.assignment.holder, ['role', 'toJSON']);
  unread(hidden.run, ['instance', 'inspection', 'receiptRef', 'toJSON']);
  assert.deepEqual(projectTaskMetadata(hidden, EXPECTED),
    payload({ assignment, run: { runId: 'original-run', state: 'completed' } }));
  assert.equal(privateReads, 0, 'Projection must not clone or enumerate the complete stored task.');

  const invalid = (value, expected = EXPECTED) => assert.throws(
    () => projectTaskMetadata(value, expected),
    error => {
      assert.ok(error instanceof ShiftError);
      assert.equal(error.code, 'TASK_METADATA_INVALID');
      assert.equal(error.message, MESSAGE);
      assert.equal(String(error).includes(PRIVATE), false);
      return true;
    },
  );
  for (const value of [undefined, null, false, [], Object.create(base())]) invalid(value);
  for (const key of ['projectId', 'id', 'revision', 'state', 'assignment', 'run']) {
    const missing = base();
    delete missing[key];
    invalid(missing);
  }
  for (const changes of [
    { projectId: 'other-project' }, { id: 'other-task' }, { id: ' \t\n' },
    { id: '\u{1f600}'.repeat(101) }, { revision: 0 }, { revision: 1.5 },
    { revision: Number.MAX_SAFE_INTEGER + 1 }, { state: 'reserved' },
    { assignment: undefined }, { assignment: false }, { assignment: [] },
    { run: undefined }, { run: false }, { run: [] },
  ]) invalid({ ...base(), ...changes });

  for (const value of [
    {}, { ...assignment, id: '' }, { ...assignment, id: 'a'.repeat(201) },
    { ...assignment, generation: 0 }, { ...assignment, generation: 1.5 },
    { ...assignment, generation: Number.MAX_SAFE_INTEGER + 1 },
    { ...assignment, holder: null },
    { ...assignment, holder: { name: 'Owner' } },
    { ...assignment, holder: { sessionUuid: 'not-a-uuid', name: 'Owner' } },
    { ...assignment, holder: { sessionUuid: UUID, name: ' ' } },
    { ...assignment, holder: { sessionUuid: UUID, name: 'n'.repeat(201) } },
  ]) invalid({ ...base(), assignment: value });
  for (const value of [
    {}, { runId: 'run' }, { state: 'unknown' }, { runId: ' ', state: 'unknown' },
    { runId: 'r'.repeat(1001), state: 'uninspected' },
    { runId: 'run', state: 'reserved' }, { runId: 'run', state: null },
  ]) invalid({ ...base(), run: value });
  for (const expected of [{}, { projectId: PROJECT }, { taskId: TASK },
    { projectId: 'other-project', taskId: TASK }, { projectId: PROJECT, taskId: 'other-task' }, null, []])
    invalid(base(), expected);

  let selectedReads = 0;
  const accessorTask = base();
  Object.defineProperty(accessorTask, 'run', {
    get() { selectedReads++; throw new Error(PRIVATE); },
  });
  invalid(accessorTask);
  const accessorHolder = { ...assignment.holder };
  Object.defineProperty(accessorHolder, 'name', {
    get() { selectedReads++; throw new Error(PRIVATE); },
  });
  invalid({ ...base(), assignment: { ...assignment, holder: accessorHolder } });
  const accessorExpected = { projectId: PROJECT };
  Object.defineProperty(accessorExpected, 'taskId', {
    get() { selectedReads++; throw new Error(PRIVATE); },
  });
  invalid(base(), accessorExpected);
  invalid(new Proxy(base(), {
    getOwnPropertyDescriptor() { throw new Error(PRIVATE); },
  }));
  assert.equal(selectedReads, 0, 'Selected accessors are refused without evaluating their values.');
  assert.equal(privateReads, 0);
});

test('stored task metadata preserves optional persisted fences, role and resource without inference', () => {
  const assignment = { id: 'existing-assignment', generation: 4,
    holder: { sessionUuid: UUID, name: 'Existing owner' } };
  for (const changes of [
    { assignmentGeneration: 0, role: null, resource: null },
    { state: 'cancelled', assignmentGeneration: 2, role: 'quality.reviewer', resource: 'Build.cpu' },
    { state: 'waiting', assignmentGeneration: 4, assignment,
      role: 'quality.reviewer', resource: 'Build.cpu' },
    { assignmentGeneration: Number.MAX_SAFE_INTEGER,
      role: '\u{1f600}'.repeat(100), resource: 'R' + 'x'.repeat(127) },
  ]) {
    assert.deepEqual(projectTaskMetadata({ ...base(), ...changes }, EXPECTED), payload(changes));
  }
  for (const task of [base(), { ...base(), assignment }]) {
    const projected = projectTaskMetadata(task, EXPECTED);
    for (const field of ['assignmentGeneration', 'role', 'resource']) {
      assert.equal(Object.hasOwn(projected, field), false,
        'Legacy omission is preserved; assignment presence does not supply a persisted fence.');
    }
  }
  for (const changes of [
    { assignmentGeneration: undefined }, { assignmentGeneration: null },
    { assignmentGeneration: -1 }, { assignmentGeneration: 1.5 },
    { assignmentGeneration: Number.MAX_SAFE_INTEGER + 1 },
    { role: undefined }, { role: '' }, { role: false }, { role: 'r'.repeat(201) },
    { resource: undefined }, { resource: '' }, { resource: 'contains space' },
    { resource: 'r'.repeat(129) },
  ]) {
    assert.throws(() => projectTaskMetadata({ ...base(), ...changes }, EXPECTED),
      { code: 'TASK_METADATA_INVALID' });
  }
});

test('stored task metadata exposes committed renewal fields without initializing legacy assignments', () => {
  const assignment = { id: 'existing-assignment', generation: 4,
    holder: { sessionUuid: UUID, name: 'Existing owner' } };
  for (const fields of [
    { renewalNumber: 0, expiresAt: '2026-12-12T06:00:00.000+02:00' },
    { renewalNumber: Number.MAX_SAFE_INTEGER, expiresAt: '2026-12-12T04:00:00.000Z' },
    { renewalNumber: 7, expiresAt: null },
    { renewalNumber: 3 },
    { expiresAt: ' retained legacy expiry ' },
  ]) {
    const stored = Object.freeze({ ...assignment, ...fields, preparation: true });
    const task = { ...base(), assignmentGeneration: 8, assignment: stored };
    const projected = projectTaskMetadata(task, EXPECTED);
    assert.deepEqual(projected, payload({ assignmentGeneration: 8, assignment: stored }));
    assert.equal(projected.assignment.generation, 4);
    assert.equal(projected.assignment.preparation, true);
  }
  for (const preparation of [false, true]) {
    const projected = projectTaskMetadata({ ...base(), assignment: { ...assignment, preparation } }, EXPECTED);
    assert.equal(Object.hasOwn(projected.assignment, 'renewalNumber'), false);
    assert.equal(Object.hasOwn(projected.assignment, 'expiresAt'), false);
    assert.equal(Object.hasOwn(projected.assignment, 'preparation'), preparation);
  }
  assert.equal(projectTaskMetadata(base(), EXPECTED).assignment, null);

  for (const renewalNumber of [undefined, null, -1, 0.5, Number.MAX_SAFE_INTEGER + 1,
    NaN, Infinity, '0', false]) {
    assert.throws(() => projectTaskMetadata({ ...base(), assignment: { ...assignment, renewalNumber } }, EXPECTED),
      { code: 'TASK_METADATA_INVALID', message: MESSAGE });
  }
  for (const expiresAt of [undefined, 0, false, {}, []]) {
    assert.throws(() => projectTaskMetadata({ ...base(), assignment: { ...assignment, expiresAt } }, EXPECTED),
      { code: 'TASK_METADATA_INVALID', message: MESSAGE });
  }
  let selectedReads = 0;
  for (const field of ['renewalNumber', 'expiresAt']) {
    const selected = { ...assignment };
    Object.defineProperty(selected, field, {
      get() { selectedReads++; throw new Error(PRIVATE); },
    });
    assert.throws(() => projectTaskMetadata({ ...base(), assignment: selected }, EXPECTED),
      { code: 'TASK_METADATA_INVALID', message: MESSAGE });
  }
  assert.equal(selectedReads, 0, 'Renewal metadata uses selected own data, never a getter.');
});
