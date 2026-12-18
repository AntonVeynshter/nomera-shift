import test from 'node:test';
import assert from 'node:assert/strict';
import { formatBounded } from '../src/format.mjs';

const AT = '2026-01-02T03:04:06.000Z';
const DETAIL = 'details:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const facts = {
  observationOnly: true, runId: 'run-observed', runState: 'completed',
  runnerState: 'succeeded', receiptRef: '.nomera-shift/operations/run-observed/reservation.json',
  observationRef: '.nomera-shift/operations/run-observed/receipt.json', observedAt: AT,
};
const task = {
  id: 'task-observed', revision: 8, state: 'waiting', role: null, resource: 'cpu',
  title: 'One observed run', assignmentGeneration: 2,
  assignment: { id: 'assignment-observed', generation: 2,
    holder: { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Observer' },
    expiresAt: '2035-01-01T00:00:00.000Z' },
  run: { runId: facts.runId, state: 'uninspected' }, blocker: null,
  nextAction: 'Inspect the same run', comments: [],
};

function encode(value) {
  const before = structuredClone(value), publications = [];
  const output = formatBounded(value, { writeDetail(actual) {
    publications.push(structuredClone(actual));
    return DETAIL;
  } });
  assert.equal(output.endsWith('\n'), true);
  assert.ok(Buffer.byteLength(output, 'utf8') <= 2048);
  assert.deepEqual(value, before, 'Formatting leaves the original observed value intact.');
  assert.deepEqual(publications, [before], 'The one full-value publication retains every original field.');
  return JSON.parse(output);
}

function sameObservation(reply) {
  for (const [name, value] of Object.entries(facts)) assert.equal(reply[name], value, name);
}

test('ordinary bounded task output retains the actual observation beside the stored run projection', () => {
  const value = { ok: true, requestId: 'observed-request', eventSeq: 19,
    ...facts, next: 'Inspect this existing run without a replacement start.', task: structuredClone(task) };
  const reply = encode(value);
  sameObservation(reply);
  assert.equal(reply.ok, true);
  assert.equal(reply.task.id, task.id);
  assert.equal(reply.task.revision, task.revision);
  assert.equal(reply.task.run.id, facts.runId);
  assert.equal(reply.task.run.state, 'uninspected');
  assert.equal(reply.runState, 'completed');
  assert.equal(reply.next, value.next);
  assert.equal(reply.detail, DETAIL);
});

test('essential error output retains commit coordinates, observation and the original bounded cause code', () => {
  const value = { ok: false, requestId: 'observed-failure', committed: true, replayed: false,
    taskId: task.id, revision: task.revision, eventSeq: 19, ...facts,
    error: { code: 'RESULT_COMMITTED_OUTPUT_FAILED', causeCode: 'TASK_PROJECTION_UNAVAILABLE',
      message: 'The committed task projection could not be prepared. '.repeat(80) },
    diagnostic: 'Retained complete diagnostic content. '.repeat(180) };
  const reply = encode(value);
  sameObservation(reply);
  assert.equal(reply.ok, false);
  assert.equal(reply.requestId, value.requestId);
  assert.equal(reply.committed, true);
  assert.equal(reply.replayed, false);
  assert.equal(reply.taskId, task.id);
  assert.equal(reply.revision, task.revision);
  assert.equal(reply.eventSeq, 19);
  assert.equal(reply.error.code, value.error.code);
  assert.equal(reply.error.causeCode, value.error.causeCode);
  assert.equal(reply.shortened, true);
  assert.equal(reply.detail, DETAIL);
  assert.equal(Object.hasOwn(reply, 'diagnostic'), false);
  assert.equal(Object.hasOwn(reply, 'task'), false);
});
