import test from 'node:test';
import assert from 'node:assert/strict';
import { ShiftError } from '../src/errors.mjs';
import { normalizeDesktopCommanderHistory } from '../src/agent-census-dc.mjs';

const ID = 'a1b2c3d4-e5f6-4789-8abc-000000000001';

const FROM = '2026-01-02T10:00:00.000Z', TO = '2026-01-02T11:00:00.000Z';
const POSIX = '/opt/tools/nomera';
const PS = 'C:\\Tool Box\\nomera.cmd';
const NODE = 'node /opt/nomera-shift/bin/nomera-shift.mjs';
const options = overrides => ({
  projectId: 'example-project', machineId: 'machine-a', sourceId: 'retained-a',
  sourceReference: 'evidence:retained-a', sourceSha256: 'a'.repeat(64),
  from: FROM, to: TO, shell: 'posix',
  trustedInvocationPrefixes: [[POSIX], ['node', '/opt/nomera-shift/bin/nomera-shift.mjs']],
  commandRules: [
    { prefix: ['read'], kind: 'agent_action' },
    { prefix: ['task'], kind: 'agent_action' },
    { prefix: ['task', 'show'], kind: 'status_poll' },
    { prefix: ['role', 'join'], kind: 'agent_action' },
    { prefix: ['status'], kind: 'status_poll' },
    { prefix: ['heartbeat'], kind: 'heartbeat' },
  ],
  valueFlags: ['--project', '--text', '--request-id', '--revision', '--to-agent-id', '--to-agent'],
  booleanFlags: ['--json'], ...overrides,
});
const row = (command, extra = {}) => ({
  timestamp: '2026-01-02T10:55:00Z', toolName: 'start_process',
  arguments: { command, timeout_ms: 3000 }, output: { content: [{ type: 'text', text: 'Process is running' }] },
  ...extra,
});

const stats = result => result.coverage[0].counts;
const reason = result => result.dcNormalization.diagnostics[0]?.reason;

const suffix = ' read @work/example --agent-id ' + ID;
const commandFor = prefix => prefix.join(' ') + suffix;
const SHELL_MESSAGE = 'Shell wrappers and inline evaluation are not trusted invocation shapes.';
const NODE_MESSAGE = 'A Node invocation must name its exact script.';
const PROGRAM_MESSAGE = 'A trusted invocation must name its program.';

// All command strings are synthetic retained data. Nothing dispatches a shell.
function observe(item) {
  const command = item.command ?? commandFor(item.prefix);
  const rows = [row(command)];
  const policy = options({ shell: item.shell ?? 'posix', trustedInvocationPrefixes: [item.prefix] });
  const before = JSON.stringify({ rows, policy });
  const observed = { label: item.label, expectedMessage: item.expectedMessage, result: null, error: null,
    inputUnchanged: false };
  try {
    observed.result = normalizeDesktopCommanderHistory(rows, policy);
  } catch (error) {
    observed.error = error;
  }
  observed.inputUnchanged = JSON.stringify({ rows, policy }) === before;
  return observed;
}

function diagnostic(observed) {
  return { label: observed.label, outcome: observed.error ? 'rejected' : 'returned',
    events: observed.result?.events.map(event => ({
      actorId: event.actorId, kind: event.kind, action: event.action, outcome: event.outcome,
    })) ?? null,
    strong: observed.result ? stats(observed.result).strong : null,
    unattributed: observed.result ? stats(observed.result).unattributed : null,
    attributionReason: observed.result ? reason(observed.result) ?? null : null,
    nominalError: observed.error instanceof ShiftError,
    errorCode: observed.error?.code ?? null, errorMessage: observed.error?.message ?? null,
    inputUnchanged: observed.inputUnchanged };
}

function assertConfigRefusal(observed, message = observed.expectedMessage) {
  assert.equal(observed.inputUnchanged, true);
  assert.equal(observed.result, null);
  assert.ok(observed.error instanceof ShiftError);
  assert.equal(observed.error.code, 'DC_NORMALIZER_CONFIG_INVALID');
  assert.equal(observed.error.message, message);
}

function assertAction(observed) {
  assert.equal(observed.error, null);
  assert.equal(observed.inputUnchanged, true);
  assert.equal(observed.result.events.length, 1);
  assert.equal(stats(observed.result).strong, 1);
  assert.equal(stats(observed.result).unattributed, 0);
  assert.equal(observed.result.coverage[0].status, 'partial');
  const event = observed.result.events[0];
  assert.equal(event.actorId, ID);
  assert.equal(event.kind, 'agent_action');
  assert.equal(event.action, 'read');
  assert.equal(event.outcome, 'unverified');
}

test('DC prefix program rejects unsafe assignment-hidden programs', t => {
  const cases = [
    { label: 'shell-after-one-assignment', prefix: ['MODE=literal', '/bin/bash'], expectedMessage: SHELL_MESSAGE },
    { label: 'shell-after-multiple-assignments', prefix: ['MODE=literal', 'LC_ALL=C', '/bin/sh'],
      expectedMessage: SHELL_MESSAGE },
    { label: 'bare-node-after-assignment', prefix: ['MODE=literal', 'node'], expectedMessage: NODE_MESSAGE },
    { label: 'node-flag-before-script', prefix: ['MODE=literal', 'node', '--no-warnings', '/opt/nomera-shift/bin/nomera-shift.mjs'],
      expectedMessage: NODE_MESSAGE },
    { label: 'single-assignment-only', prefix: ['MODE=literal'], expectedMessage: PROGRAM_MESSAGE },
    { label: 'multiple-assignments-only', prefix: ['MODE=literal', 'LC_ALL=C'], expectedMessage: PROGRAM_MESSAGE },
  ];
  // Observe all six actual retained-row results before asserting any refusal.
  const observations = cases.map(observe);
  t.diagnostic('DC_PREFIX_PROGRAM ' + JSON.stringify({
    kind: 'configured-program-refusals', observations: observations.map(diagnostic),
  }));
  for (const observed of observations) assertConfigRefusal(observed);
});

test('DC prefix program preserves literal assignments and exact Node scripts', t => {
  const observations = [
    { label: 'ordinary-program', prefix: [POSIX] },
    { label: 'one-assignment', prefix: ['MODE=literal', POSIX] },
    { label: 'multiple-assignments', prefix: ['MODE=literal', 'LC_ALL=C', POSIX] },
    { label: 'empty-assignment-value', prefix: ['MODE=', POSIX] },
    { label: 'assignment-value-ending-in-shell', prefix: ['WRAPPER=/bin/bash', POSIX] },
    { label: 'assignment-value-ending-in-node', prefix: ['INTERPRETER=/bin/node', POSIX] },
    { label: 'ordinary-exact-node-script', prefix: ['node', '/opt/nomera-shift/bin/nomera-shift.mjs'], command: NODE + suffix },
    { label: 'assignment-then-exact-node-script', prefix: ['MODE=literal', 'node', '/opt/nomera-shift/bin/nomera-shift.mjs'] },
  ].map(observe);
  t.diagnostic('DC_PREFIX_PROGRAM ' + JSON.stringify({
    kind: 'literal-positive-controls', observations: observations.map(diagnostic),
  }));
  for (const observed of observations) assertAction(observed);
});

test('DC prefix program retains exact matching and existing grammar refusals', t => {
  const prefix = ['MODE=literal', 'LC_ALL=C', POSIX];
  const mismatches = [
    { label: 'assignment-value-mismatch', command: commandFor(['MODE=changed', 'LC_ALL=C', POSIX]) },
    { label: 'assignment-order-mismatch', command: commandFor(['LC_ALL=C', 'MODE=literal', POSIX]) },
    { label: 'required-assignment-absent', command: commandFor(['LC_ALL=C', POSIX]) },
  ].map(item => observe({ ...item, prefix }));
  const powershell = observe({ label: 'existing-powershell-call-operator', prefix: [PS], shell: 'powershell',
    command: "& '" + PS + "' read '@work/example' '--agent-id' '" + ID + "'" });
  const dynamic = observe({ label: 'dynamic-token-after-program', prefix: ['MODE=literal', POSIX, '-e'] });
  t.diagnostic('DC_PREFIX_PROGRAM ' + JSON.stringify({
    kind: 'unchanged-matching-and-grammar', observations: [...mismatches, powershell, dynamic].map(diagnostic),
  }));
  for (const observed of mismatches) {
    assert.equal(observed.error, null);
    assert.equal(observed.inputUnchanged, true);
    assert.deepEqual(observed.result.events, []);
    assert.equal(stats(observed.result).strong, 0);
    assert.equal(stats(observed.result).unattributed, 1);
    assert.equal(reason(observed.result), 'UNTRUSTED_INVOCATION');
    assert.equal(observed.result.coverage[0].status, 'partial');
  }
  assertAction(powershell);
  assertConfigRefusal(dynamic, SHELL_MESSAGE);
});

test('DC prefix program keeps quoted assignment words unattributed', t => {
  const wrapper = 'WRAPPER=/bin/bash';
  const observations = [
    { label: 'whole-single-quoted-first-word', prefix: [wrapper, POSIX],
      command: "'" + wrapper + "' " + POSIX + suffix },
    { label: 'whole-double-quoted-first-word', prefix: [wrapper, POSIX],
      command: '"' + wrapper + '" ' + POSIX + suffix },
    { label: 'quoted-word-after-real-assignment', prefix: ['MODE=literal', wrapper, POSIX],
      command: "MODE=literal '" + wrapper + "' " + POSIX + suffix },
    { label: 'quoted-empty-assignment', prefix: ['MODE=', POSIX],
      command: "'MODE=' " + POSIX + suffix },
    { label: 'quoted-word-before-exact-node-script',
      prefix: ['MODE=literal', 'node', '/opt/nomera-shift/bin/nomera-shift.mjs'],
      command: "'MODE=literal' " + NODE + suffix },
  ].map(observe);
  t.diagnostic('DC_PREFIX_PROGRAM ' + JSON.stringify({
    kind: 'quoted-assignment-refusals', observations: observations.map(diagnostic),
  }));
  for (const observed of observations) {
    assert.equal(observed.error, null);
    assert.equal(observed.inputUnchanged, true);
    assert.deepEqual(observed.result.events, []);
    assert.equal(stats(observed.result).strong, 0);
    assert.equal(stats(observed.result).unattributed, 1);
    assert.equal(reason(observed.result), 'QUOTED_POSIX_ASSIGNMENT_UNSUPPORTED');
    assert.equal(observed.result.coverage[0].status, 'partial');
  }
});

test('DC prefix program preserves quoted programs and later literal values', t => {
  const observations = [
    { label: 'real-assignment-before-quoted-program', prefix: ['WRAPPER=/bin/bash', POSIX],
      command: "WRAPPER=/bin/bash '" + POSIX + "'" + suffix },
    { label: 'assignment-looking-quoted-option-value', prefix: [POSIX],
      command: POSIX + suffix + " --text 'WRAPPER=/bin/bash'" },
  ].map(observe);
  const unsupported = observe({
    label: 'assignment-value-quote-concatenation-remains-unsupported',
    prefix: ['WRAPPER=/bin/bash', POSIX],
    command: "WRAPPER='/bin/bash' " + POSIX + suffix,
  });
  t.diagnostic('DC_PREFIX_PROGRAM ' + JSON.stringify({
    kind: 'quoted-assignment-boundaries',
    observations: [...observations, unsupported].map(diagnostic),
  }));
  for (const observed of observations) assertAction(observed);
  assert.equal(unsupported.error, null);
  assert.equal(unsupported.inputUnchanged, true);
  assert.deepEqual(unsupported.result.events, []);
  assert.equal(stats(unsupported.result).strong, 0);
  assert.equal(stats(unsupported.result).unattributed, 1);
  assert.equal(reason(unsupported.result), 'QUOTE_CONCATENATION_UNSUPPORTED');
  assert.equal(unsupported.result.coverage[0].status, 'partial');
});
