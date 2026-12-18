import test from 'node:test';
import assert from 'node:assert/strict';
import { ShiftError } from '../src/errors.mjs';
import {
  TASK_OPERATION_REGISTRY,
  normalizeTaskOperationCLI,
  normalizeTaskOperationMCP,
  dispatchTaskOperation,
  authorizeTaskOperation,
} from '../src/task-operations.mjs';

const base = { taskId: 'task-1', requestId: 'request-1', expectedRevision: 7 };
const edit = changes => ({ ...base, changes });
const tool = action => 'shift_tasks_' + action.replaceAll('-', '_');
const mcp = (action, input) => normalizeTaskOperationMCP(tool(action), input);
const cli = (action, flags, taskId = base.taskId) => normalizeTaskOperationCLI({
  positional: ['task', action, taskId],
  flags: { 'request-id': base.requestId, revision: '7', ...flags },
});
function refuses(call, field, explanation) {
  assert.throws(call, error => {
    assert.ok(error instanceof ShiftError);
    assert.equal(error.code, 'TASK_OPERATION_INPUT_INVALID');
    assert.equal(error.details.effect, 'absent');
    assert.equal(error.details.retrySafe, false);
    if (field !== undefined) {
      assert.equal(error.details.field, field);
      assert.ok(error.message.includes(field), error.message);
      assert.match(error.message, explanation);
    }
    return true;
  });
}

test('task operation registry describes the nineteen shared external boundaries', () => {
  assert.deepEqual(Object.keys(TASK_OPERATION_REGISTRY),
    ['edit', 'close-as-not-relevant', 'release', 'takeover', 'reopen', 'comment', 'renew', 'bind-resource', 'author-accept', 'transfer', 'reassign', 'question-read', 'question-resolve', 'claim', 'create', 'finish', 'review', 'resume', 'wait']);
  for (const [action, descriptor] of Object.entries(TASK_OPERATION_REGISTRY)) {
    assert.equal(descriptor.action, action);
    assert.deepEqual(descriptor.cli.command, ['task', action]);
    assert.equal(descriptor.mcp.name, tool(action));
    assert.equal(descriptor.mcp.mode, 'caller-bound');
    assert.equal(descriptor.mcp.annotations.readOnlyHint, false);
    assert.equal(descriptor.inputSchema.additionalProperties, false);
    assert.equal(descriptor.inputSchema.required.includes('assignmentGeneration'), false);
    if (action === 'create') {
      assert.equal(Object.hasOwn(descriptor.inputSchema, 'allOf'), false);
      assert.deepEqual(descriptor.inputSchema.required, ['requestId', 'title', 'acceptance']);
      assert.deepEqual(descriptor.cli.positional, []);
      assert.equal(descriptor.cli.observeContext, true);
    } else {
      assert.deepEqual(descriptor.inputSchema.allOf[0], {
        if: { required: ['assignmentGeneration'] }, then: { required: ['assignmentId'] },
      });
    }
    assert.equal(descriptor.inputSchema.properties.requestId['x-shift-maxUtf16Units'], 200);
    assert.equal(descriptor.cli.optionFields.next, ['release', 'takeover', 'reopen', 'renew', 'create', 'wait'].includes(action) ? 'next' : undefined);
    assert.ok(Object.isFrozen(descriptor));
    assert.deepEqual(JSON.parse(JSON.stringify(descriptor)), descriptor);
  }
});

test('create preserves native input and dispatches without an invented target or observed fence', () => {
  const actor = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Creation caller' };
  const input = { requestId: ' exact create request ', title: '  New work  ',
    acceptance: { criterion: { type: 'manual', description: 'Verify the result.' },
      requiresAuthorAcceptance: false },
    source: '', priority: 0, role: null, resource: null, dependencies: ['upstream-1'], next: '' };
  const normalized = mcp('create', input);
  assert.deepEqual(normalized, { operation: 'create', ...input });
  const calls = [];
  const marker = { result: 'real service outcome' };
  const store = { createTask(...args) { calls.push(args); return marker; } };
  const options = { includeOutcome: true };
  assert.equal(dispatchTaskOperation(store, normalized, actor, options), marker);
  const { requestId, next, ...fields } = input;
  assert.deepEqual(calls, [[{ ...fields, nextAction: next }, { actor, requestId }, options]]);
  assert.equal(Object.hasOwn(calls[0][0], 'id'), false);
  assert.deepEqual(Object.keys(calls[0][1]).sort(), ['actor', 'requestId']);
  const explicit = { ...input, id: ' stable task id ' };
  assert.deepEqual(mcp('create', explicit), { operation: 'create', ...explicit });
  for (const extra of [{ taskId: 'invented' }, { expectedRevision: 1 },
    { assignmentId: null }, { assignmentGeneration: 0 }, { actor },
    { project: 'different' }, { env: {} }]) refuses(() => mcp('create', { ...input, ...extra }));
  refuses(() => mcp('create', { ...input, priority: 5 }));
  refuses(() => mcp('create', { ...input, dependencies: ['same', 'same'] }));
});

test('claim preserves nullable fences, optional preparation and historical omissions', () => {
  const input = { ...base, assignmentId: null, assignmentGeneration: 0, prepare: true };
  const expected = { operation: 'claim', ...input };
  assert.deepEqual(mcp('claim', input), expected);
  assert.deepEqual(cli('claim', { unassigned: true, generation: '0', prepare: true }), expected);
  const historical = { ...base, assignmentId: null };
  assert.deepEqual(mcp('claim', historical), { operation: 'claim', ...historical });
  assert.equal(Object.hasOwn(mcp('claim', historical), 'assignmentGeneration'), false);
  assert.equal(Object.hasOwn(mcp('claim', historical), 'prepare'), false);
  assert.deepEqual(mcp('claim', { ...historical, prepare: false }),
    { operation: 'claim', ...historical, prepare: false });
  refuses(() => mcp('claim', { ...base, prepare: true }));
  refuses(() => mcp('claim', { ...input, continueExisting: true }));
  refuses(() => mcp('claim', { ...input, selection: { kind: 'role-join-v1' } }));
  refuses(() => mcp('claim', { ...input, directTaskClaim: false }));
  refuses(() => cli('claim', { unassigned: true, prepare: 'true' }));
});

test('edit CLI and MCP normalize to identical data while preserving strings and omissions', () => {
  const input = {
    taskId: 'task-ø 1', requestId: '  exact request / 1  ', expectedRevision: 7,
    changes: {
      title: '  New title  ', source: '', priority: 0,
      criterion: { type: 'manual', description: 'Read report' },
      dependencies: ['upstream-2', 'upstream-1'], next: 'Next\nline',
    },
  };
  const expected = { operation: 'edit', ...input };
  assert.deepEqual(mcp('edit', input), expected);
  assert.deepEqual(cli('edit', {
    'request-id': input.requestId, changes: JSON.stringify(input.changes),
  }, input.taskId), expected);
  assert.equal(Object.hasOwn(expected, 'assignmentId'), false);
  assert.equal(Object.hasOwn(expected.changes, 'blocker'), false);
  assert.equal(Object.hasOwn(expected.changes, 'nextAction'), false);
});

test('close-as-not-relevant requires an observed assigned or unassigned fence', () => {
  const input = { ...base, reason: 'Superseded by task-2', assignmentId: null, assignmentGeneration: 0 };
  assert.deepEqual(mcp('close-as-not-relevant', input), { operation: 'close-as-not-relevant', ...input });
  assert.deepEqual(cli('close-as-not-relevant', {
    reason: input.reason, unassigned: true, generation: '0',
  }), { operation: 'close-as-not-relevant', ...input });
  const unassigned = { ...input, assignmentGeneration: 5 };
  assert.deepEqual(cli('close-as-not-relevant', {
    reason: input.reason, unassigned: true, generation: '5',
  }), mcp('close-as-not-relevant', unassigned));
  const assigned = { ...input, assignmentId: 'null', assignmentGeneration: 5 };
  assert.deepEqual(cli('close-as-not-relevant', {
    reason: input.reason, assignment: 'null', generation: '5',
  }), { operation: 'close-as-not-relevant', ...assigned });
  for (const fields of [['assignmentId'], ['assignmentId', 'assignmentGeneration']]) {
    const missing = { ...input };
    for (const field of fields) delete missing[field];
    refuses(() => mcp('close-as-not-relevant', missing), 'input.assignmentId', /required.*missing/i);
  }
  refuses(() => cli('close-as-not-relevant', { reason: input.reason }),
    'input.assignmentId', /required.*missing/i);
  refuses(() => normalizeTaskOperationMCP('shift_tasks_cancel', input));
  refuses(() => cli('cancel', { reason: input.reason, unassigned: true, generation: '0' }));
});

test('transfer refusals name the invalid recipient field without changing the request', () => {
  const recipient = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Recipient' };
  const input = { ...base, assignmentId: 'assignment-1', to: recipient, reason: 'Continue the work' };
  for (const [to, field, explanation] of [
    ['not an object', 'input.to', /unsupported.*type/i],
    [null, 'input.to', /unsupported.*type/i],
    [{ sessionUuid: recipient.sessionUuid }, 'input.to.name', /required.*missing/i],
    [{ ...recipient, sessionUuid: 'not-a-uuid' }, 'input.to.sessionUuid', /length|content.*bound/i],
    [{ ...recipient, name: ' ' }, 'input.to.name', /length|content.*bound/i],
    [{ ...recipient, role: '' }, 'input.to.role', /length|content.*bound/i],
    [{ ...recipient, extra: true }, 'input.to', /unsupported field/i],
  ]) {
    const invalid = { ...input, to };
    const original = structuredClone(invalid);
    refuses(() => mcp('transfer', invalid), field, explanation);
    assert.deepEqual(invalid, original);
  }
  refuses(() => cli('transfer', {
    assignment: input.assignmentId, reason: input.reason, 'to-agent-id': recipient.sessionUuid,
  }), 'input.to.name', /required.*missing/i);
  refuses(() => cli('transfer', {
    assignment: input.assignmentId, reason: input.reason,
    'to-agent-id': 'not-a-uuid', 'to-agent': recipient.name,
  }), 'input.to.sessionUuid', /length|content.*bound/i);
});

test('release and takeover use assigned fences and require no invented run', () => {
  for (const action of ['release', 'takeover']) {
    const input = { ...base, assignmentId: 'assignment-3', assignmentGeneration: 9,
      reason: 'Continue through next owner', next: 'Inspect the retained checkpoint' };
    const expected = { operation: action, ...input };
    assert.deepEqual(mcp(action, input), expected);
    assert.deepEqual(cli(action, {
      assignment: input.assignmentId, generation: '9',
      reason: input.reason, next: input.next,
    }), expected);
    assert.equal(Object.hasOwn(expected, 'runId'), false);
    assert.equal(Object.hasOwn(expected, 'evidence'), false);
    refuses(() => mcp(action, { ...input, runId: 'invented' }));
    for (const field of ['assignmentId', 'reason', 'next']) {
      const missing = { ...input };
      delete missing[field];
      refuses(() => mcp(action, missing));
    }
    refuses(() => mcp(action, { ...input, assignmentId: null }));
    refuses(() => cli(action, { unassigned: true, generation: '9', reason: 'Release', next: 'Read' }));
  }
});

test('release preserves optional evidence while takeover refuses unsupported evidence', () => {
  const input = { ...base, assignmentId: 'assignment-3', assignmentGeneration: 9,
    reason: 'Continue through next owner', next: 'Inspect the retained checkpoint' };
  const evidence = 'proof:1';
  assert.deepEqual(mcp('release', { ...input, evidence }), { operation: 'release', ...input, evidence });
  assert.deepEqual(cli('release', {
    assignment: input.assignmentId, generation: '9', reason: input.reason, next: input.next, evidence,
  }), { operation: 'release', ...input, evidence });
  for (const value of [evidence, '', null, 0]) {
    refuses(() => mcp('takeover', { ...input, evidence: value }));
  }
  refuses(() => cli('takeover', {
    assignment: input.assignmentId, generation: '9', reason: input.reason, next: input.next, evidence,
  }));
  for (const value of ['', '  ', null, 0]) refuses(() => mcp('release', { ...input, evidence: value }));
});

test('reopen preserves optional next and requires a reason plus the observed fence', () => {
  const input = { ...base, assignmentId: null, assignmentGeneration: 3, reason: 'Acceptance criteria changed' };
  const normalized = mcp('reopen', input);
  assert.deepEqual(normalized, { operation: 'reopen', ...input });
  assert.equal(Object.hasOwn(normalized, 'next'), false);
  assert.deepEqual(cli('reopen', { unassigned: true, generation: '3', reason: input.reason }), normalized);
  for (const next of ['', 'Recheck retained work', 'x'.repeat(10000)]) {
    assert.deepEqual(mcp('reopen', { ...input, next }), { operation: 'reopen', ...input, next });
    assert.deepEqual(cli('reopen', { unassigned: true, generation: '3', reason: input.reason, next }),
      { operation: 'reopen', ...input, next });
  }
  const assigned = { ...input, assignmentId: 'assignment-3' };
  assert.deepEqual(cli('reopen', { assignment: assigned.assignmentId, generation: '3', reason: input.reason }),
    { operation: 'reopen', ...assigned });
  for (const field of ['reason', 'assignmentId']) {
    const missing = { ...input };
    delete missing[field];
    refuses(() => mcp('reopen', missing));
  }
  for (const reason of ['', ' \n ', 'x'.repeat(10001)]) refuses(() => mcp('reopen', { ...input, reason }));
  for (const next of [null, 0, 'x'.repeat(10001)]) refuses(() => mcp('reopen', { ...input, next }));
  for (const extra of [{ evidence: 'ignored' }, { nextAction: 'alias' }, { runId: 'invented' }]) {
    refuses(() => mcp('reopen', { ...input, ...extra }));
  }
});

test('assignment identity preserves omitted generation and supplied generations stay safe', () => {
  // These are transport inputs, not claims that a historical receipt exists.
  // Store decides replay versus a fresh ownership refusal after normalization.
  for (const [action, input, flags] of [
    ['edit', { ...edit({ title: 'Changed' }), assignmentId: 'old-a' },
      { assignment: 'old-a', changes: '{"title":"Changed"}' }],
    ['edit', { ...edit({ role: null, resource: null }), assignmentId: null },
      { unassigned: true, changes: '{"role":null,"resource":null}' }],
    ['close-as-not-relevant', { ...base, assignmentId: null, reason: 'Old cancellation' },
      { unassigned: true, reason: 'Old cancellation' }],
    ['release', { ...base, assignmentId: 'old-a', reason: 'Old release', next: 'Keep checkpoint', evidence: 'proof:old' },
      { assignment: 'old-a', reason: 'Old release', next: 'Keep checkpoint', evidence: 'proof:old' }],
    ['takeover', { ...base, assignmentId: 'old-a', reason: 'Old takeover', next: 'Keep checkpoint' },
      { assignment: 'old-a', reason: 'Old takeover', next: 'Keep checkpoint' }],
    ['reopen', { ...base, assignmentId: null, reason: 'Old reopen', next: '' },
      { unassigned: true, reason: 'Old reopen', next: '' }],
  ]) {
    const expected = { operation: action, ...input };
    const fromMcp = mcp(action, input), fromCli = cli(action, flags);
    assert.deepEqual(fromMcp, expected);
    assert.deepEqual(fromCli, expected);
    assert.equal(Object.hasOwn(fromMcp, 'assignmentGeneration'), false);
    assert.equal(Object.hasOwn(fromCli, 'assignmentGeneration'), false);
    assert.equal(Object.hasOwn(input, 'assignmentGeneration'), false);
  }
  for (const input of [
    { ...edit({ title: 'Changed' }), assignmentGeneration: 0 },
    { ...edit({ title: 'Changed' }), assignmentId: '' , assignmentGeneration: 1 },
  ]) refuses(() => mcp('edit', input));
  for (const generation of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1', null]) {
    refuses(() => mcp('edit', { ...edit({ title: 'Changed' }),
      assignmentId: 'a', assignmentGeneration: generation }));
  }
  const observed = { ...edit({ title: 'Changed' }),
    assignmentId: null, assignmentGeneration: Number.MAX_SAFE_INTEGER };
  assert.deepEqual(mcp('edit', observed), { operation: 'edit', ...observed });
  refuses(() => cli('edit', { changes: '{"title":"Changed"}', assignment: 'a', unassigned: true, generation: '1' }));
});

test('role and resource changes require assigned or unassigned observations', () => {
  for (const changes of [
    { role: 'reviewer' }, { resource: 'Build:scene-1' },
    { role: null }, { resource: null }, { role: null, resource: null, next: '' },
  ]) {
    refuses(() => mcp('edit', edit(changes)));
    const input = { ...edit(changes), assignmentId: null, assignmentGeneration: 2 };
    assert.deepEqual(mcp('edit', input), { operation: 'edit', ...input });
    assert.deepEqual(cli('edit', {
      changes: JSON.stringify(changes), unassigned: true, generation: '2',
    }), { operation: 'edit', ...input });
  }
  for (const role of ['', ' ', ' reviewer', 'reviewer ', 'x'.repeat(201)]) {
    refuses(() => mcp('edit', { ...edit({ role }), assignmentId: null, assignmentGeneration: 0 }));
  }
  for (const resource of ['', '_bad', 'path/name', 'a\n', 'x'.repeat(129)]) {
    refuses(() => mcp('edit', { ...edit({ resource }), assignmentId: null, assignmentGeneration: 0 }));
  }
});

test('administrative blocker clearing requires a reason and preserves null', () => {
  refuses(() => mcp('edit', edit({ blocker: null })));
  refuses(() => mcp('edit', { ...edit({ blocker: null }), reason: ' \n ' }));
  const input = { ...edit({ blocker: null, next: '' }), reason: 'External prerequisite removed' };
  assert.deepEqual(mcp('edit', input), { operation: 'edit', ...input });
  assert.deepEqual(cli('edit', {
    changes: '{"blocker":null,"next":""}', reason: input.reason,
  }), { operation: 'edit', ...input });
  assert.deepEqual(mcp('edit', edit({ blocker: 'Waiting on source' })),
    { operation: 'edit', ...edit({ blocker: 'Waiting on source' }) });
});

test('edit rejects malformed fields without interpreting domain transitions', () => {
  for (const changes of [
    {}, [], null, { state: 'completed' }, { assignmentGeneration: 10 }, { run: null },
    { priority: -1 }, { priority: 5 }, { priority: 1.5 }, { priority: '2' },
    { title: '' }, { title: '   ' }, { source: null }, { nextAction: 'new alias' },
    { dependencies: ['same', 'same'] }, { dependencies: [''] }, { dependencies: 'task-2' },
    { criterion: [] }, { criterion: null }, { blocker: '' },
  ]) refuses(() => mcp('edit', edit(changes)));
  assert.deepEqual(mcp('edit', edit({ dependencies: [], priority: 4, source: '', next: '' })),
    { operation: 'edit', ...edit({ dependencies: [], priority: 4, source: '', next: '' }) });
});

test('UTF16 exact and over limits preserve admissible Unicode and whitespace', () => {
  const maxId = '😀'.repeat(100);
  const input = { ...base, taskId: maxId, requestId: maxId, reason: 'r'.repeat(10000),
    assignmentId: null, assignmentGeneration: 0 };
  assert.deepEqual(mcp('close-as-not-relevant', input), { operation: 'close-as-not-relevant', ...input });
  for (const field of ['taskId', 'requestId']) {
    for (const value of ['', ' \t\n', '😀'.repeat(101)]) {
      refuses(() => mcp('close-as-not-relevant', { ...input, [field]: value }));
    }
  }
  refuses(() => mcp('close-as-not-relevant', { ...input, reason: 'r'.repeat(10001) }));
  const title = 'ø'.repeat(10000);
  assert.equal(mcp('edit', edit({ title })).changes.title, title);
  refuses(() => mcp('edit', edit({ title: title + 'ø' })));
  for (const field of ['source', 'next']) {
    const value = 'x'.repeat(10000);
    assert.equal(mcp('edit', edit({ [field]: value })).changes[field], value);
    refuses(() => mcp('edit', edit({ [field]: value + 'x' })));
  }
});

test('CLI validates decimal syntax, selected shape, unknown flags and JSON operand', () => {
  assert.equal(cli('edit', { revision: '0007', changes: '{"title":"New"}' }).expectedRevision, 7);
  for (const revision of ['0', '-1', '+1', '1.5', ' 7', '7x', String(Number.MAX_SAFE_INTEGER + 1)]) {
    refuses(() => cli('edit', { revision, changes: '{"title":"New"}' }));
  }
  for (const flags of [
    { changes: '{bad' }, { changes: '[]' }, { changes: '{"title":"New"}', extra: 'x' },
    { changes: '{"title":"New"}', unassigned: false, generation: '0' },
    { changes: '{"title":"New"}', generation: '+1', assignment: 'a' },
    { changes: '{"title":"New"}', project: 'elsewhere' },
  ]) refuses(() => cli('edit', flags));
  for (const positional of [
    ['task', 'edit'], ['task', 'edit', 'a', 'b'], ['role', 'edit', 'a'], ['task', 'unknown', 'a'],
  ]) refuses(() => normalizeTaskOperationCLI({ positional, flags: {} }));
});

test('MCP rejects retargeting, missing identity, wrong types and unsupported options', () => {
  const valid = edit({ title: 'New' });
  for (const field of ['taskId', 'requestId', 'expectedRevision']) {
    const missing = { ...valid };
    delete missing[field];
    refuses(() => mcp('edit', missing));
  }
  for (const extra of [
    { actor: { sessionUuid: 'another' } }, { project: 'elsewhere' }, { operation: 'release' },
    { durationMs: 30000 }, { nextAction: 'unexpected' },
  ]) refuses(() => mcp('edit', { ...valid, ...extra }));
  for (const expectedRevision of [0, -1, 0.5, '7', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    refuses(() => mcp('edit', { ...valid, expectedRevision }));
  }
  for (const input of [null, [], 1, 'input']) refuses(() => mcp('edit', input));
  refuses(() => normalizeTaskOperationMCP('shift_tasks_start', valid));
});

test('normalization preserves input and checks finite JSON plus the encoded input cap', () => {
  const input = edit({ criterion: { type: 'manual', description: 'Review', facts: [1, true, null] } });
  const original = structuredClone(input);
  assert.deepEqual(mcp('edit', input), { operation: 'edit', ...original });
  assert.deepEqual(input, original);
  refuses(() => mcp('edit', edit({ criterion: { count: Infinity } })));
  refuses(() => mcp('edit', edit({ criterion: { count: undefined } })));
  const boundary = edit({ criterion: { description: '' } });
  const overhead = Buffer.byteLength(JSON.stringify(boundary), 'utf8');
  boundary.changes.criterion.description = 'x'.repeat(65536 - overhead);
  assert.equal(Buffer.byteLength(JSON.stringify(boundary), 'utf8'), 65536);
  assert.equal(mcp('edit', boundary).changes.criterion.description.length, 65536 - overhead);
  boundary.changes.criterion.description += 'x';
  refuses(() => mcp('edit', boundary));
});

test('comment maps the existing CLI question switch and MCP kind without losing text or historical fences', () => {
  const input = { ...base, text: '  Question 😀\nSecond line  ' };
  const expected = { operation: 'comment', ...input };
  assert.deepEqual(mcp('comment', input), expected);
  assert.deepEqual(cli('comment', { text: input.text }), expected);
  assert.deepEqual(mcp('comment', { ...input, kind: 'note' }), { ...expected, kind: 'note' });
  assert.deepEqual(mcp('comment', { ...input, kind: 'question' }),
    cli('comment', { text: input.text, question: true }));
  assert.equal(Object.hasOwn(expected, 'assignmentGeneration'), false);
  assert.equal(Object.hasOwn(input, 'kind'), false);
  for (const kind of ['', 'Note', 'other', null, false, 1]) {
    refuses(() => mcp('comment', { ...input, kind }));
  }
  for (const text of ['', ' \n ', null, 3]) refuses(() => mcp('comment', { ...input, text }));
  for (const question of [false, 'true', 'false', 1]) {
    refuses(() => cli('comment', { text: input.text, question }));
  }
  refuses(() => cli('comment', { text: input.text, kind: 'question' }));
  for (const extra of [{ actor: 'another' }, { project: 'elsewhere' }, { question: true }]) {
    refuses(() => mcp('comment', { ...input, ...extra }));
  }
});

test('comment obeys the encoded input cap even though its domain text bound is larger', () => {
  const input = { ...base, text: '', kind: 'question' };
  const overhead = Buffer.byteLength(JSON.stringify(input));
  input.text = 'ø'.repeat(Math.floor((65536 - overhead) / 2));
  input.text += 'x'.repeat(65536 - Buffer.byteLength(JSON.stringify(input)));
  assert.equal(Buffer.byteLength(JSON.stringify(input)), 65536);
  assert.equal(mcp('comment', input).text, input.text);
  input.text += 'x';
  refuses(() => mcp('comment', input));
});

test('renew preserves the original counter, explicit progress and optional historical fields', () => {
  const input = { ...base, assignmentId: 'original-assignment', renewalNumber: 0,
    progress: '  Actual result  ', evidence: 'proof:original' };
  const expected = { operation: 'renew', ...input };
  assert.deepEqual(mcp('renew', input), expected);
  assert.deepEqual(cli('renew', { assignment: input.assignmentId, 'renewal-number': '0',
    progress: input.progress, evidence: input.evidence }), expected);
  assert.equal(Object.hasOwn(expected, 'next'), false);
  assert.equal(Object.hasOwn(expected, 'assignmentGeneration'), false);
  const extended = { ...input, assignmentGeneration: 4, next: '  Continue here  ' };
  assert.deepEqual(mcp('renew', extended), cli('renew', {
    assignment: input.assignmentId, generation: '4', 'renewal-number': '0', progress: input.progress,
    evidence: input.evidence, next: extended.next,
  }));
  for (const field of ['assignmentId', 'renewalNumber', 'progress', 'evidence']) {
    const missing = { ...input };
    delete missing[field];
    refuses(() => mcp('renew', missing));
  }
  for (const field of ['progress', 'evidence', 'next']) {
    for (const value of ['', ' \n ', null, 3, 'x'.repeat(10001)]) {
      refuses(() => mcp('renew', { ...input, [field]: value }));
    }
    const value = 'ø'.repeat(10000);
    assert.equal(mcp('renew', { ...input, [field]: value })[field], value);
  }
  refuses(() => mcp('renew', { ...input, assignmentId: null }));
  refuses(() => mcp('renew', { ...input, nextAction: 'unsupported alias' }));
  refuses(() => mcp('renew', { ...input, durationMs: 60000 }));
});


test('renew accepts safe original counters and rejects missing or malformed counters at either boundary', () => {
  const input = { ...base, assignmentId: 'assignment-1', progress: 'Checked', evidence: 'proof:1' };
  for (const renewalNumber of [0, 1, Number.MAX_SAFE_INTEGER]) {
    const expected = { operation: 'renew', ...input, renewalNumber };
    assert.deepEqual(mcp('renew', { ...input, renewalNumber }), expected);
    assert.deepEqual(cli('renew', { assignment: input.assignmentId, progress: input.progress,
      evidence: input.evidence, 'renewal-number': String(renewalNumber) }), expected);
  }
  refuses(() => mcp('renew', input), 'input.renewalNumber', /required.*missing/i);
  refuses(() => cli('renew', { assignment: input.assignmentId,
    progress: input.progress, evidence: input.evidence }), 'input.renewalNumber', /required.*missing/i);
  for (const renewalNumber of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '0', null]) {
    refuses(() => mcp('renew', { ...input, renewalNumber }));
  }
  for (const value of ['', '-1', '+1', '1.5', ' 0', '0x1', String(Number.MAX_SAFE_INTEGER + 1)]) {
    refuses(() => cli('renew', { assignment: input.assignmentId, progress: input.progress,
      evidence: input.evidence, 'renewal-number': value }));
  }
  refuses(() => mcp('comment', { ...base, text: 'Note', renewalNumber: 0 }));
});

test('renew dispatch carries the original counter only in Store context without fetching or substituting it', () => {
  const actor = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Renewal caller' };
  const input = { ...base, assignmentId: 'original-assignment', assignmentGeneration: 3,
    renewalNumber: 0, progress: 'Checked', evidence: 'proof:1', next: 'Continue' };
  const normalized = mcp('renew', input);
  const calls = [], outcome = { marker: 'Store owns renewal and replay' };
  const store = { renewTask(...args) { calls.push(args); return outcome; } };
  const options = { includeOutcome: true };
  assert.equal(dispatchTaskOperation(store, normalized, actor, options), outcome);
  assert.equal(dispatchTaskOperation(store, normalized, actor, options), outcome);
  const expected = [input.taskId, { progress: input.progress, evidence: input.evidence, nextAction: input.next },
    { actor, requestId: input.requestId, expectedRevision: input.expectedRevision,
      assignmentId: input.assignmentId, assignmentGeneration: input.assignmentGeneration,
      expectedRenewalNumber: 0 }, options];
  assert.deepEqual(calls, [expected, expected]);
  assert.deepEqual(normalized, { operation: 'renew', ...input });
});

test('question tools preserve four-position CLI syntax and exact MCP operands', () => {
  for (const action of ['question-read', 'question-resolve']) {
    const fields = action === 'question-resolve' ? { text: '  Verified answer 😀\nKeep this text.  ' } : {};
    const input = { ...base, questionId: 'question-1', ...fields };
    const expected = { operation: action, ...input };
    assert.deepEqual(mcp(action, input), expected);
    assert.deepEqual(normalizeTaskOperationCLI({
      positional: ['task', action, base.taskId, input.questionId],
      flags: { 'request-id': base.requestId, revision: '7', ...fields },
    }), expected);
    assert.deepEqual(TASK_OPERATION_REGISTRY[action].cli.positional, ['taskId', 'questionId']);
    assert.equal(TASK_OPERATION_REGISTRY[action].cli.observeContext, true);
    assert.equal(Object.hasOwn(expected, 'assignmentGeneration'), false);
  }
  assert.equal(TASK_OPERATION_REGISTRY['question-resolve'].service.inputFields.text, 'resolution');
});

test('question tools reject absent identities, unsupported flags, wrong shapes and excessive text', () => {
  for (const action of ['question-read', 'question-resolve']) {
    const fields = action === 'question-resolve' ? { text: 'Retained answer' } : {};
    const input = { ...base, questionId: 'question-1', ...fields };
    for (const questionId of ['', ' \n ', null, 1, 'q'.repeat(201)]) {
      refuses(() => mcp(action, { ...input, questionId }));
    }
    for (const extra of [{ actor: 'replacement' }, { project: 'elsewhere' }, { resolution: 'alias' }]) {
      refuses(() => mcp(action, { ...input, ...extra }));
    }
    for (const positional of [['task', action, base.taskId], ['task', action, base.taskId, 'q', 'extra']]) {
      refuses(() => normalizeTaskOperationCLI({ positional, flags: { 'request-id': base.requestId, revision: '7', ...fields } }));
    }
    for (const extra of [{ questionId: 'option-instead-of-positional' }, { question: true }, { unassigned: true }]) {
      refuses(() => normalizeTaskOperationCLI({ positional: ['task', action, base.taskId, 'q'],
        flags: { 'request-id': base.requestId, revision: '7', ...fields, ...extra } }));
    }
  }
  refuses(() => mcp('question-read', { ...base, questionId: 'q', text: 'Not a resolution' }));
  for (const text of ['', ' \n ', null, false, 'x'.repeat(65536)]) {
    refuses(() => mcp('question-resolve', { ...base, questionId: 'q', text }));
  }
  refuses(() => mcp('question-resolve', { ...base, questionId: 'q' }));
});


test('bind-resource preserves the portable ID and assigned fences without inventing historical generation', () => {
  const input = { ...base, assignmentId: 'assignment-7', assignmentGeneration: 2,
    resource: 'Build:scene_1.operation-2' };
  const original = structuredClone(input);
  const expected = { operation: 'bind-resource', ...input };
  assert.deepEqual(mcp('bind-resource', input), expected);
  assert.deepEqual(cli('bind-resource', {
    assignment: input.assignmentId, generation: '2', resource: input.resource,
  }), expected);
  assert.deepEqual(input, original);
  assert.equal(TASK_OPERATION_REGISTRY['bind-resource'].service.method, 'bindResource');
  assert.equal(TASK_OPERATION_REGISTRY['bind-resource'].cli.observeContext, true);

  const historical = { ...input };
  delete historical.assignmentGeneration;
  assert.deepEqual(mcp('bind-resource', historical), { operation: 'bind-resource', ...historical });
  assert.deepEqual(cli('bind-resource', { assignment: input.assignmentId, resource: input.resource }),
    { operation: 'bind-resource', ...historical });
  assert.equal(Object.hasOwn(mcp('bind-resource', historical), 'assignmentGeneration'), false);
  for (const resource of ['a', '9.operation:_-z', 'x'.repeat(128)]) {
    assert.equal(mcp('bind-resource', { ...input, resource }).resource, resource);
  }
  for (const resource of ['', ' ', '_bad', 'path/name', 'a\n', 'a\r\n', 'ø', 'x'.repeat(129), null, 1]) {
    refuses(() => mcp('bind-resource', { ...input, resource }));
  }
  for (const field of ['assignmentId', 'resource']) {
    const missing = { ...input };
    delete missing[field];
    refuses(() => mcp('bind-resource', missing));
  }
  refuses(() => mcp('bind-resource', { ...input, assignmentId: null }));
  refuses(() => cli('bind-resource', { unassigned: true, resource: input.resource }));
});

test('finish preserves native CLI evidence and historical generation omission across adapters', () => {
  const descriptor = TASK_OPERATION_REGISTRY.finish;
  assert.equal(descriptor.cli.observeContext, true);
  assert.equal(descriptor.cli.optionFields.evidence, 'verification');
  for (const generation of [undefined, 5]) {
    const verification = { ref: 'verification:exact-recorded-proof' };
    const input = { ...base, assignmentId: 'assignment-1', verification,
      ...(generation === undefined ? {} : { assignmentGeneration: generation }) };
    const flags = { assignment: input.assignmentId, evidence: verification.ref,
      ...(generation === undefined ? {} : { generation: String(generation) }) };
    const expected = { operation: 'finish', ...input };
    assert.deepEqual(cli('finish', flags), expected);
    assert.deepEqual(mcp('finish', input), expected);
  }
});

test('wait preserves explicit run intent, historical omissions and the CLI release switch', () => {
  const input = { ...base, assignmentId: 'held-wait', runId: 'run-1', next: 'Inspect the existing run' };
  assert.deepEqual(mcp('wait', input), { operation: 'wait', ...input });
  assert.equal(Object.hasOwn(mcp('wait', input), 'release'), false);
  assert.equal(Object.hasOwn(mcp('wait', input), 'assignmentGeneration'), false);
  assert.deepEqual(cli('wait', { assignment: 'held-wait', run: 'run-1', next: input.next }),
    { operation: 'wait', ...input });
  const explicit = { ...input, assignmentGeneration: 4, receiptRef: 'receipt:original', release: true };
  assert.deepEqual(mcp('wait', explicit), { operation: 'wait', ...explicit });
  assert.deepEqual(cli('wait', { assignment: 'held-wait', generation: '4', run: 'run-1',
    receipt: 'receipt:original', next: input.next, release: true }), { operation: 'wait', ...explicit });
  for (const extra of [{ run: { runId: input.runId } }, { inspection: { state: 'completed' } },
    { release: 'true' }, { assignmentId: null }, { next: '' }, { receiptRef: '' }])
    refuses(() => mcp('wait', { ...input, ...extra }));
  refuses(() => cli('wait', { assignment: 'held-wait', run: 'run-1', next: input.next, release: 'true' }));
});

test('wait keeps native task identifiers separate from portable operation identifiers', () => {
  const input = { ...base, taskId: 'Task with spaces '.repeat(12).slice(0, 200),
    requestId: 'r'.repeat(200), assignmentId: 'a'.repeat(200), runId: 'r'.repeat(128), next: 'n'.repeat(10000) };
  assert.deepEqual(mcp('wait', input), { operation: 'wait', ...input });
  for (const runId of ['r'.repeat(129), 'with spaces', 'run/other', 'run\n', 'run💠'])
    refuses(() => mcp('wait', { ...input, runId }));
  refuses(() => mcp('wait', { ...input, next: 'n'.repeat(10001) }));
});

test('wait release uses the same explicit project grant for CLI and MCP', () => {
  const actor = { sessionUuid: 'ea010001-abcd-4abc-8abc-111111111111' };
  const request = { action: 'wait_release', actor, task: { assignment: { holder: actor } } };
  assert.equal(authorizeTaskOperation({}, request), false);
  for (const allowWaitRelease of [false, null, 1, 'true'])
    assert.equal(authorizeTaskOperation({ policy: { allowWaitRelease } }, request), false);
  assert.equal(authorizeTaskOperation({ policy: { allowWaitRelease: true } }, request), true);
  assert.equal(authorizeTaskOperation({ policy: { coordinatorSessionUuids: [actor.sessionUuid] } }, request), false);
});

test('author acceptance preserves decisions, evidence and optional historical ownership fields', () => {
  const input = { ...base, decision: 'accepted', evidence: '  Reviewed actual output.\nKeep this evidence.  ' };
  const expected = { operation: 'author-accept', ...input };
  assert.deepEqual(mcp('author-accept', input), expected);
  assert.deepEqual(cli('author-accept', { decision: input.decision, evidence: input.evidence }), expected);
  assert.equal(Object.hasOwn(expected, 'assignmentId'), false);
  assert.equal(Object.hasOwn(expected, 'assignmentGeneration'), false);
  assert.equal(TASK_OPERATION_REGISTRY['author-accept'].service.method, 'recordAuthorAcceptance');
  assert.equal(TASK_OPERATION_REGISTRY['author-accept'].cli.observeContext, true);

  const rejected = { ...input, decision: 'rejected', assignmentId: 'old-assignment' };
  assert.deepEqual(mcp('author-accept', rejected), { operation: 'author-accept', ...rejected });
  assert.equal(Object.hasOwn(mcp('author-accept', rejected), 'assignmentGeneration'), false);
  const observed = { ...rejected, assignmentGeneration: 3 };
  assert.deepEqual(cli('author-accept', {
    decision: observed.decision, evidence: observed.evidence, assignment: observed.assignmentId, generation: '3',
  }), mcp('author-accept', observed));
  assert.equal(mcp('author-accept', { ...input, evidence: 'x'.repeat(10000) }).evidence.length, 10000);
  for (const decision of ['', 'approve', 'Accepted', 'reject', null, false, 1]) {
    refuses(() => mcp('author-accept', { ...input, decision }));
  }
  for (const evidence of ['', ' \n ', 'x'.repeat(10001), null, 1]) {
    refuses(() => mcp('author-accept', { ...input, evidence }));
  }
  for (const field of ['decision', 'evidence']) {
    const missing = { ...input };
    delete missing[field];
    refuses(() => mcp('author-accept', missing));
  }
});

test('the shared author grant preserves the existing CLI authority for both callers', () => {
  const actor = { sessionUuid: 'ea010001-abcd-4abc-8abc-111111111111' };
  const request = { action: 'author_acceptance', actor };
  assert.equal(authorizeTaskOperation({}, request), false);
  assert.equal(authorizeTaskOperation({ acceptance: { authorSessionIds: [] } }, request), false);
  assert.equal(authorizeTaskOperation({ policy: { coordinatorSessionUuids: [actor.sessionUuid] } }, request), false);
  const profile = { acceptance: { authorSessionIds: [actor.sessionUuid.toUpperCase()] } };
  assert.equal(authorizeTaskOperation(profile, request), true);
  assert.equal(authorizeTaskOperation(profile, { ...request,
    actor: { sessionUuid: 'ea010002-abcd-4abc-8abc-222222222222' } }), false);
});
