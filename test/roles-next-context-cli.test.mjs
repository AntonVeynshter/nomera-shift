import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { formatBounded } from '../src/format.mjs';

const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Context fixture holder' };
const OBSERVED_AT = '2033-05-18T03:33:20.000Z';
const roles = [
  { id: 'maintenance', criticality: 'low', scope: 'resource', resource: 'fixture-node', capacity: 1 },
  { id: 'urgent', criticality: 'critical', scope: 'project', capacity: 1 },
];
const task = (id, role, extra = {}) => ({
  id, revision: 4, title: 'Continue the original fixture operation', role,
  resource: role === 'maintenance' ? 'fixture-node' : null, state: 'open', priority: 2,
  assignment: null, assignmentGeneration: 0, blocker: null, run: null,
  comments: [], dependencies: [], createdAt: OBSERVED_AT, updatedAt: OBSERVED_AT,
  nextAction: 'Inspect the existing fixture run; do not restart it.',
  acceptance: { criterion: { type: 'manual', description: 'Read the retained fixture result.' } },
  ...extra,
});
const owned = (role = 'maintenance', extra = {}) => task('owned-context-task', role, {
  state: 'waiting', assignmentGeneration: 3,
  assignment: { id: 'original-context-lease', generation: 3, holder: ACTOR, expiresAt: '2033-05-18T04:33:20.000Z' },
  run: { runId: 'original-context-run', state: 'running' },
  ...extra,
});
function freeze(value) {
  if (value && typeof value === 'object') { Object.freeze(value); for (const child of Object.values(value)) freeze(child); }
  return value;
}
function fixture(t, tasks, candidates = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-role-next-context-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  // Synthetic profile only. Every authority read is injected; no helper exists or runs.
  initializeProject(root, { id: 'role-context-fixture', helperPath: path.join(root, 'unused-helper') });
  const file = path.join(root, '.nomera-shift', 'profile.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), roles }));
  const snapshot = freeze(structuredClone({ tasks, candidates, observedAt: OBSERVED_AT }));
  const before = structuredClone(snapshot);
  let reads = 0;
  return {
    root,
    async next() {
      const result = await runCLI(['role', 'next', '--project', root], {
        cwd: root, env: { NOMERA_SHIFT_SESSION_ID: ACTOR.sessionUuid, NOMERA_SHIFT_AGENT: ACTOR.name },
        openStore() { assert.fail('A recommendation must not open a mutable store.'); },
        readRoleContext(_options, roleIds, filters) {
          reads += 1;
          assert.deepEqual(roleIds, ['maintenance', 'urgent']);
          assert.equal(filters.actor.sessionUuid, ACTOR.sessionUuid);
          return snapshot;
        },
      });
      assert.equal(result.exitCode, 0, result.output);
      assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
      assert.deepEqual(snapshot, before);
      assert.equal(reads, 1);
      assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false);
      return JSON.parse(result.output);
    },
  };
}
const expectedContext = (criticality, scope, status) => ({
  criticality, scope, coverage: { source: 'shift_assignments', status },
});

test('role next explains the selected own continuation from one snapshot without claiming', async t => {
  const current = owned(), pending = task('pending-critical', 'urgent', { priority: 0 });
  const result = await fixture(t, [current, pending], [{ roleId: 'urgent', task: pending }]).next();
  assert.deepEqual(result.roleContext, expectedContext('low', 'resource', 'covered'));
  assert.equal(result.asOf, OBSERVED_AT);
  assert.equal(result.task.id, current.id);
  assert.equal(result.task.selectionReason.action, 'continue');
  assert.equal(result.task.assignment.id, current.assignment.id);
  assert.equal(result.task.assignment.generation, current.assignment.generation);
  assert.equal(result.task.run.id, current.run.runId);
  assert.equal(result.task.next, current.nextAction);
});

for (const legacy of [null, 'retired-role']) {
  test('role next keeps unknown context for an own ' + (legacy ?? 'null') + ' role', async t => {
    const current = owned(legacy), pending = task('pending-critical', 'urgent');
    const result = await fixture(t, [current, pending], [{ roleId: 'urgent', task: pending }]).next();
    assert.deepEqual(result.roleContext, expectedContext(null, null, 'unknown'));
    assert.equal(result.task.role, legacy);
    assert.equal(result.task.selectionReason.action, 'continue');
    assert.equal(result.task.assignment.id, current.assignment.id);
    assert.equal(result.task.run.id, current.run.runId);
  });
}

test('role next reports unknown aggregate coverage while retaining its own live assignment', async t => {
  const current = owned();
  const unknown = task('unknown-assignment', 'maintenance', { assignment: undefined });
  const result = await fixture(t, [current, unknown]).next();
  assert.deepEqual(result.roleContext, expectedContext('low', 'resource', 'unknown'));
  assert.equal(result.task.id, current.id);
  assert.equal(result.task.assignment.id, current.assignment.id);
});

test('role next describes eligible unclaimed work without assigning it', async t => {
  const pending = task('pending-critical', 'urgent');
  const result = await fixture(t, [pending], [{ roleId: 'urgent', task: pending }]).next();
  assert.deepEqual(result.roleContext, expectedContext('critical', 'project', 'vacant'));
  assert.equal(result.task.selectionReason.action, 'claim');
  assert.equal(result.task.assignment, null);
  assert.equal(result.task.run, null);
});

test('role next retains role context and complete operation identifiers through compaction', async t => {
  const current = owned('maintenance', {
    title: 'Extended description '.repeat(300),
    nextAction: 'Inspect the original operation. '.repeat(200),
    evidence: { note: 'Retained evidence '.repeat(300) },
    comments: Array.from({ length: 5 }, (_, i) => ({
      id: 'question-' + i, kind: 'question', text: 'Unresolved question '.repeat(200), resolved: false,
    })),
  });
  const f = fixture(t, [current]);
  const result = await f.next();
  assert.equal(result.shortened, true);
  assert.deepEqual(result.roleContext, expectedContext('low', 'resource', 'covered'));
  assert.equal(result.task.id, current.id);
  assert.equal(result.task.assignment.id, current.assignment.id);
  assert.equal(result.task.run.id, current.run.runId);
  const full = JSON.parse(fs.readFileSync(path.join(f.root, '.nomera-shift', 'details', result.detail.slice(8) + '.json'), 'utf8'));
  assert.deepEqual(full.roleContext, result.roleContext);
  assert.equal(full.task.nextAction, current.nextAction);
  const output = formatBounded(full, { maxBytes: 1024, actorId: ACTOR.sessionUuid, writeDetail: () => result.detail });
  assert.ok(Buffer.byteLength(output, 'utf8') <= 1024);
  const compact = JSON.parse(output);
  assert.deepEqual(compact.roleContext, result.roleContext);
  assert.equal(compact.task.assignment.id, current.assignment.id);
  assert.equal(compact.task.run.id, current.run.runId);
  assert.equal(Object.hasOwn(compact.task.unresolvedQuestions, 'items'), false);
});
