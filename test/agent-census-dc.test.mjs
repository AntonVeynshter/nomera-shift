import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeDesktopCommanderHistory, DC_NORMALIZATION_SCHEMA } from '../src/agent-census-dc.mjs';
import { usageDigest } from '../src/usage-service.mjs';
import { buildAgentCensus } from '../src/agent-census.mjs';

const ID = 'a1b2c3d4-e5f6-4789-8abc-000000000001';
const OTHER = 'a1b2c3d4-e5f6-4789-8abc-000000000002';
const THIRD = 'a1b2c3d4-e5f6-4789-8abc-000000000003';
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
const normalize = (rows, overrides) => normalizeDesktopCommanderHistory(rows, options(overrides));
const stats = result => result.coverage[0].counts;
const reason = result => result.dcNormalization.diagnostics[0]?.reason;
const direct = (id = ID) => POSIX + ' read @work/example --agent-id ' + id;
const psOptions = { shell: 'powershell', trustedInvocationPrefixes: [[PS], ['node.exe', 'C:\\Shift\\bin\\nomera-shift.mjs']] };
function unknown(command, overrides) {
  const result = normalize([row(command)], overrides);
  assert.equal(result.events.length, 0);
  assert.equal(stats(result).unattributed, 1);
  assert.equal(result.coverage[0].status, 'partial');
  return result;
}

test('direct POSIX Shift invocation binds only its explicit actor and omits raw arguments', () => {
  const command = NODE + " task claim work-7 --project '/project with spaces' --agent-id " + ID +
    " --agent 'Worker One' --request-id claim-001 --revision 2 --json";
  const result = normalize([row(command)]);
  assert.equal(result.dcNormalization.schema, DC_NORMALIZATION_SCHEMA);
  assert.equal(result.events[0].actorId, ID);
  assert.equal(result.events[0].actorName, 'Worker One');
  assert.equal(result.events[0].kind, 'agent_action');
  assert.equal(result.events[0].action, 'task');
  assert.equal(result.events[0].outcome, 'unverified');
  assert.deepEqual(result.identities, []);
  assert.equal(JSON.stringify(result).includes('/project with spaces'), false);
  assert.equal(JSON.stringify(result).includes('Process is running'), false);
  assert.equal(JSON.stringify(result).includes(command), false);
});

test('PowerShell call operator, quoted flags, paths and Unicode names are literal tokens', () => {
  const command = "& '" + PS + "' read '@work/example' '--agent-id' '" + ID.toUpperCase() +
    "' --agent-name 'Worker α'";
  const result = normalize([row(command)], psOptions);
  assert.equal(result.events[0].actorId, ID);
  assert.equal(result.events[0].actorName, 'Worker α');
  assert.equal(normalize([row("node.exe 'C:\\Shift\\bin\\nomera-shift.mjs' role join --agent-id " + ID)], psOptions).events.length, 1);
  assert.equal(reason(unknown("'" + PS + "' read --agent-id " + ID, psOptions)),
    'QUOTED_POWERSHELL_PROGRAM_WITHOUT_CALL_OPERATOR');
  unknown('& ' + direct());
});

test('exact constant environment tokens must be included in the trusted invocation prefix', () => {
  const command = 'PATH=/opt/tools:/usr/bin LC_ALL=C ' + direct();
  unknown(command);
  assert.equal(normalize([row(command)], {
    trustedInvocationPrefixes: [['PATH=/opt/tools:/usr/bin', 'LC_ALL=C', POSIX]],
  }).events.length, 1);
  unknown('PATH=$PATH ' + direct());
  unknown(POSIX + '-lookalike read --agent-id ' + ID);
});

test('a recipient and a quoted body never become the executor', () => {
  const command = NODE + ' task transfer task-2 --to-agent-id ' + OTHER +
    " --to-agent 'Recipient' --text '{\"--agent-id\":\"" + THIRD + "\"}' --agent-id " + ID + ' --agent Sender';
  const event = normalize([row(command)]).events[0];
  assert.equal(event.actorId, ID);
  assert.equal(event.actorName, 'Sender');
  unknown(NODE + ' task transfer task-2 --to-agent-id ' + OTHER + ' --to-agent Recipient');
  unknown(NODE + ' task comment task-2 --text ' + "'" + direct(OTHER) + "'");
  unknown(NODE + " task comment task-2 --text '--agent-id' " + OTHER);
  const write = normalize([row(null, { toolName: 'write_file', arguments: {
    path: '/work/state.md', content: 'Executor --agent-id ' + ID + ', daughter of Worker',
  } })]);
  assert.equal(reason(write), 'TOOL_WITHOUT_DIRECT_ACTOR');
});

test('quoted JSON, nested shell commands, eval arguments and here documents cannot create actors', () => {
  for (const command of [
    "echo '" + direct() + "'",
    'node -e ' + "'console.log(\"--agent-id " + ID + "\")'",
    POSIX + ' read ' + "'{\"command\":\"--agent-id " + ID + "\"}'",
    'sh -c ' + "'" + direct() + "'",
    POSIX + " read <<'BODY'\n--agent-id " + ID + '\nBODY',
    POSIX + ' read @"\n--agent-id ' + ID + '\n"@',
    POSIX + " read --text '-e' --agent-id " + ID,
  ]) unknown(command);
});

test('compound operators, comments, substitutions and escapes stay unsupported', () => {
  for (const prefix of ['echo before; ', 'echo before && ', 'echo before | ', '$(echo x) ', String.fromCharCode(96) + 'echo x' + String.fromCharCode(96) + ' '])
    unknown(prefix + direct());
  for (const suffix of [' # --agent-id ' + OTHER, ' > /tmp/receipt', ' && true', ' | cat', ' \\']) unknown(direct() + suffix);
  unknown(direct() + ' $variable');
  unknown(direct() + ' *');
  unknown("& '" + PS + "' read --agent-id $identity", psOptions);
});

test('unbalanced quotes, duplicate flags, delimiter and unknown arity are diagnosed', () => {
  assert.equal(reason(unknown(direct() + " 'unterminated")), 'UNCLOSED_QUOTE');
  assert.equal(reason(unknown(direct() + ' --agent-id=' + ID)), 'DUPLICATE_ACTOR_FLAG');
  assert.equal(reason(unknown(direct() + ' --agent-id=' + OTHER)), 'DUPLICATE_ACTOR_FLAG');
  assert.equal(reason(unknown(direct() + ' --agent Name --agent-name Other')), 'DUPLICATE_ACTOR_NAME_FLAG');
  assert.equal(reason(unknown(POSIX + ' read -- --agent-id ' + ID)), 'NO_EXPLICIT_ACTOR_FLAG');
  assert.equal(reason(unknown(direct() + ' --unknown value')), 'UNKNOWN_OPTION_ARITY');
  assert.equal(reason(unknown(POSIX + ' read --agent-id not-a-uuid')), 'INVALID_ACTOR_UUID');
  assert.equal(reason(unknown(POSIX + ' read --agent-id')), 'MISSING_OPTION_VALUE');
  assert.equal(reason(unknown(direct() + ' --json=true')), 'BOOLEAN_OPTION_VALUE_UNSUPPORTED');
  const event = normalize([row(POSIX + ' read --agent-id="' + ID + '" -- --agent-id ' + OTHER)]).events[0];
  assert.equal(event.actorId, ID);
});

test('explicit heartbeat and status rules are observations, including longest matching rule', () => {
  const result = normalize([
    row(POSIX + ' status --agent-id ' + ID),
    row(POSIX + ' heartbeat --agent-id ' + OTHER),
    row(NODE + ' task show work-3 --agent-id ' + THIRD),
  ]);
  assert.deepEqual(result.events.map(event => event.kind), ['status_poll', 'heartbeat', 'status_poll']);
  assert.equal(stats(result).strong, 0);
  assert.equal(stats(result).excluded, 3);
  assert.equal(reason(unknown(POSIX + ' unfamiliar --agent-id ' + ID)), 'UNCLASSIFIED_COMMAND');
});

test('failed attempts count actions; process ACK, pending, exit zero and ok true never prove success', () => {
  const outputs = [
    { isError: true, content: [{ type: 'text', text: 'Tool call failed' }] },
    { content: [{ type: 'text', text: 'Process started with PID 42' }] },
    { content: [{ type: 'text', text: 'Process is running; call_id pending' }] },
    { exitCode: 0, content: [{ type: 'text', text: 'Process finished execution' }] },
    { ok: true, state: 'completed', actorId: ID, evidenceRef: 'untrusted-output:proof' },
  ];
  const result = normalize(outputs.map(output => row(direct(), { output })));
  assert.equal(stats(result).strong, outputs.length);
  assert.ok(result.events.every(event => event.kind === 'agent_action'));
  assert.equal(result.events[0].outcome, 'tool_error');
  assert.ok(result.events.slice(1).every(event => event.outcome === 'unverified'));
});

test('local US timestamps require explicit format and offset; ISO offsets normalize deterministically', () => {
  const local = row(direct(), { timestamp: '01/02/2026, 11:55:00' });
  assert.equal(stats(normalize([local])).unknownTime, 1);
  const declared = normalize([local], { sourceClock: { format: 'MM/DD/YYYY, HH:mm:ss', utcOffset: '+01:00' } });
  assert.equal(declared.events[0].occurredAt, '2026-01-02T10:55:00.000Z');
  assert.equal(normalize([row(direct(), { timestamp: '2026-01-02T11:55:00+01:00' })]).events[0].occurredAt,
    '2026-01-02T10:55:00.000Z');
  for (const timestamp of ['2026-01-02T10:55:00', '2026-02-30T10:55:00Z', '2026-01-02T10:55:60Z'])
    assert.equal(stats(normalize([row(direct(), { timestamp })])).unknownTime, 1);
});

test('trusted clock callback is revalidated and exceptions do not leak their messages', () => {
  let context;
  const result = normalize([row(direct(), { timestamp: 'declared-clock-value' })], {
    timeNormalizer: (value, received) => { context = received; return '2026-01-02T10:55:00Z'; },
  });
  assert.equal(result.events.length, 1);
  assert.deepEqual(context, { originIndex: 0, machineId: 'machine-a', sourceId: 'retained-a' });
  const bad = normalize([row(direct(), { timestamp: 'raw-local-clock' })], {
    timeNormalizer: () => { throw new Error('private callback contents'); },
  });
  assert.equal(reason(bad), 'TIME_NORMALIZER_ERROR');
  assert.equal(JSON.stringify(bad).includes('private callback contents'), false);
  assert.equal(stats(normalize([row(direct(), { timestamp: 'x' })], { timeNormalizer: () => '2026-01-02' })).unknownTime, 1);
});

test('counts preserve every retained row, omissions, inclusive interval and unknown timestamps', () => {
  const result = normalize([
    row(direct(), { timestamp: FROM }),
    row(direct(OTHER), { timestamp: TO, output: '[output omitted from history: 5001 bytes, over the 4096-byte cap]' }),
    row(POSIX + ' status --agent-id ' + ID),
    row('echo missing actor'),
    row(direct(), { timestamp: '2026-01-02T09:59:59.999Z' }),
    row(direct(), { timestamp: '2026-01-02T11:00:00.001Z' }),
    row(direct(), { timestamp: 'ambiguous' }),
  ], { captureLimit: 7 });
  const count = stats(result);
  assert.equal(count.records, 7);
  assert.equal(count.inWindow, 4);
  assert.equal(count.outsideWindow, 2);
  assert.equal(count.unknownTime, 1);
  assert.equal(count.strong, 2);
  assert.equal(count.excluded, 1);
  assert.equal(count.unattributed, 1);
  assert.equal(count.omittedOutputs, 1);
  assert.equal(count.records, count.inWindow + count.outsideWindow + count.unknownTime);
  assert.equal(count.inWindow, count.strong + count.excluded + count.unattributed);
  assert.equal(result.coverage[0].retentionLimitReached, true);
  assert.deepEqual(result.coverage[0].missingIntervals, []);
  assert.equal(result.coverage[0].status, 'partial');
});

test('origin indices, source links and usage digests survive without mutating retained input', () => {
  const raw = row(direct()), records = [{ eventIndex: 37, event: raw }];
  const before = JSON.stringify(records);
  const result = normalize(records);
  const event = result.events[0];
  assert.equal(event.originIndex, 37);
  assert.equal(event.eventSHA, usageDigest(raw));
  assert.equal(event.commandSHA, usageDigest(raw.arguments.command));
  assert.equal(event.evidenceRef, 'evidence:retained-a#dc-event=37;sha256=' + usageDigest(raw));
  assert.equal(result.dcNormalization.inputSnapshot, usageDigest(records));
  assert.equal(result.dcNormalization.declaredSourceSha256, 'a'.repeat(64));
  assert.equal(JSON.stringify(records), before);
  const duplicate = normalize([{ eventIndex: 37, event: raw }, { eventIndex: 37, event: row(direct(OTHER)) }]);
  assert.equal(stats(duplicate).unattributed, 2);
  assert.equal(reason(duplicate), 'INVALID_OR_DUPLICATE_ORIGIN_INDEX');
});

test('recognized credential-bearing rows are excluded without returning bodies or secrets', () => {
  const secret = 'ghp_' + 'A'.repeat(36);
  const result = normalize([row(direct() + " --text '" + secret + "'")]);
  assert.equal(reason(result), 'SENSITIVE_EVENT');
  assert.equal(JSON.stringify(result).includes(secret), false);
  const pem = '-----BEGIN PRIVATE KEY-----\n' + 'A'.repeat(40) + '\n-----END PRIVATE KEY-----';
  const body = normalize([row(direct(), { output: { content: [{ type: 'text', text: pem }] } })]);
  assert.equal(reason(body), 'SENSITIVE_EVENT');
  assert.equal(JSON.stringify(body).includes('BEGIN PRIVATE KEY'), false);
});

test('output limits drop whole typed records with exact omission counts and intact UTF-8', () => {
  const records = Array.from({ length: 60 }, () => row(direct() + " --agent 'Worker ＡＢＣ'"));
  const result = normalize(records, { maxOutputBytes: 4096 });
  assert.ok(Buffer.byteLength(JSON.stringify(result) + '\n', 'utf8') <= 4096);
  assert.equal(stats(result).strong, 60);
  assert.equal(stats(result).emittedEvents + stats(result).omittedEvents, 60);
  assert.equal(result.dcNormalization.omittedEventsByKind.agent_action, stats(result).omittedEvents);
  assert.ok(result.events.every(event => event.actorName === 'Worker ＡＢＣ'));
  const unsupported = normalize(Array.from({ length: 80 }, () => row('echo private-body')), { maxDiagnostics: 3 });
  assert.equal(unsupported.dcNormalization.diagnosticCount, 80);
  assert.equal(unsupported.dcNormalization.omittedDiagnostics, 77);
  assert.equal(unsupported.dcNormalization.diagnostics.length, 3);
  assert.equal(JSON.stringify(unsupported).includes('private-body'), false);
});

test('missing retained intervals are explicit; empty history does not assert inactivity', () => {
  const result = normalize([row(direct())]);
  assert.deepEqual(result.coverage[0].missingIntervals, [
    { from: FROM, to: '2026-01-02T10:54:59.999Z', reason: 'RETAINED_SPAN_START' },
    { from: '2026-01-02T10:55:00.001Z', to: TO, reason: 'RETAINED_SPAN_END' },
  ]);
  const empty = normalize([]);
  assert.equal(empty.coverage[0].status, 'partial');
  assert.equal(stats(empty).records, 0);
  assert.deepEqual(empty.coverage[0].missingIntervals, [{ from: FROM, to: TO, reason: 'NO_NORMALIZED_RETAINED_TIME' }]);
  assert.match(empty.coverage[0].reason, /does not establish inactivity/);
});

test('configuration and explicit source shell reject unsafe invocation assumptions', () => {
  assert.equal(reason(normalize([row(direct(), { arguments: { command: direct(), shell: 'powershell.exe' } })])),
    'SOURCE_SHELL_MISMATCH');
  for (const change of [
    { trustedInvocationPrefixes: [['node']] },
    { trustedInvocationPrefixes: [['bash', '-c']] },
    { trustedInvocationPrefixes: [['node', '-e']] },
    { sourceClock: { format: 'locale', utcOffset: '+01:00' } },
    { sourceClock: { format: 'MM/DD/YYYY, HH:mm:ss', utcOffset: '+99:00' } },
    { shell: 'automatic' }, { booleanFlags: ['--agent-id'] },
  ]) assert.throws(() => normalize([], change), { code: 'DC_NORMALIZER_CONFIG_INVALID' });
});

test('non-JSON host objects, accessors, cycles, sparse arrays and input bounds are refused', () => {
  let evaluated = false;
  const accessor = { get timestamp() { evaluated = true; return FROM; } };
  assert.throws(() => normalize([accessor]), { code: 'DC_NORMALIZER_INPUT_INVALID' });
  assert.equal(evaluated, false);
  assert.throws(() => normalize([{ toJSON() { evaluated = true; return {}; } }]),
    { code: 'DC_NORMALIZER_INPUT_INVALID' });
  assert.equal(evaluated, false);
  const cycle = {}; cycle.self = cycle;
  for (const input of [[cycle], [NaN], new Array(2), [new Date()], Array.from({ length: 10001 }, () => null)])
    assert.throws(() => normalize(input), { code: 'DC_NORMALIZER_INPUT_INVALID' });
  assert.throws(() => normalize([row('x'.repeat(32 * 1024 * 1024 + 1))]),
    { code: 'DC_NORMALIZER_INPUT_INVALID' });
});

test('output feeds the existing core with nested windows and observations excluded', () => {
  const result = normalize([
    row(direct(), { timestamp: '2026-01-02T10:05:00Z' }),
    row(direct(OTHER), { timestamp: '2026-01-02T10:35:00Z' }),
    row(direct(THIRD), { timestamp: '2026-01-02T10:55:00Z' }),
    row(POSIX + ' heartbeat --agent-id ' + ID, { timestamp: TO }),
  ]);
  const census = buildAgentCensus(result, { asOf: TO, timezone: 'Europe/Berlin' });
  assert.deepEqual(census.windows.map(window => window.total), [3, 2, 1]);
  assert.deepEqual(census.windows.map(window => window.unknown), [3, 2, 1]);
  assert.equal(census.roster.length, 3);
  assert.ok(census.roster.every(agent => agent.sessionType === 'unknown'));
  for (const window of census.windows)
    assert.equal(window.total, census.roster.filter(agent => agent.windows.includes(window.minutes)).length);
});

test('PowerShell splatting is unsupported while a quoted at-sign remains literal data', () => {
  const command = "& '" + PS + "' read --agent-id " + ID;
  for (const suffix of [' @extra', ' @global:extra', ' @script:args'])
    assert.equal(reason(unknown(command + suffix, psOptions)), 'SHELL_OPERATOR_OR_EXPANSION');
  const quoted = normalize([row(command + " '@extra'")], psOptions);
  assert.equal(quoted.events[0].actorId, ID);
  assert.equal(normalize([row(command + ' "@work/example"')], psOptions).events.length, 1);
});

test('PowerShell native/batch second parsing cannot change an explicitly attributed argv', () => {
  const command = "& '" + PS + "' read --text ";
  for (const value of ['%EXAMPLE_ARGS%', '!EXAMPLE_ARGS!', '^--agent-id', 'x&rem', 'x|rem',
    'x>target', 'x<target', '(value)', 'embedded"quote'])
    assert.equal(reason(unknown(command + "'" + value + "' --agent-id " + ID, psOptions)),
      'POWERSHELL_NATIVE_ARGUMENT_AMBIGUITY');
  const aliasOptions = { ...psOptions, trustedInvocationPrefixes: [['nomera']] };
  assert.equal(reason(unknown("nomera read --text '%EXAMPLE_ARGS%' --agent-id " + ID, aliasOptions)),
    'POWERSHELL_NATIVE_ARGUMENT_AMBIGUITY');
  assert.equal(normalize([row(command + "'safe literal @example with spaces' --agent-id " + ID)], psOptions).events.length, 1);
  assert.equal(reason(unknown("node.exe 'C:\\Shift\\bin\\nomera-shift.mjs' task comment --text 'embedded\"quote' --agent-id " + ID, psOptions)),
    'POWERSHELL_NATIVE_ARGUMENT_AMBIGUITY');
  assert.equal(normalize([row(POSIX + " read --text 'x&rem %LITERAL%' --agent-id " + ID)]).events.length, 1);
});

test('missing interval boundaries exclude retained instants and clamp an entirely outside span', () => {
  const point = normalize([row(direct())], { from: '2026-01-02T10:55:00Z', to: '2026-01-02T10:55:00Z' });
  assert.deepEqual(point.coverage[0].missingIntervals, []);
  const after = normalize([row(direct(), { timestamp: '2026-01-02T11:00:00.001Z' })]);
  assert.deepEqual(after.coverage[0].missingIntervals, [{ from: FROM, to: TO, reason: 'RETAINED_SPAN_START' }]);
  const before = normalize([row(direct(), { timestamp: '2026-01-02T09:59:59.999Z' })]);
  assert.deepEqual(before.coverage[0].missingIntervals, [{ from: FROM, to: TO, reason: 'RETAINED_SPAN_END' }]);
});

test('PowerShell typographic double quotes cannot expose an actor embedded in text', () => {
  const command = "& '" + PS + "' read --text \u201chello --agent-id " + ID + " goodbye\u201d";
  assert.equal(reason(unknown(command, psOptions)), 'POWERSHELL_NON_LITERAL_UNICODE');
});
test('PowerShell typographic single quotes cannot expose an actor embedded in text', () => {
  const command = "& '" + PS + "' read --text \u2018hello --agent-id " + ID + " goodbye\u2019";
  assert.equal(reason(unknown(command, psOptions)), 'POWERSHELL_NON_LITERAL_UNICODE');
});
test('PowerShell typographic quote guard retains the ordinary ASCII quoted baseline', () => {
  const command = "& '" + PS + "' read --text 'hello --agent-id " + OTHER + " goodbye' --agent-id " + ID;
  assert.equal(normalize([row(command)], psOptions).events[0].actorId, ID);
});

test('PowerShell literal Unicode boundary rejects alternate syntax and retains ordinary letters', () => {
  const prefix = "& '" + PS + "' read --text ";
  for (const quote of Array.from({ length: 8 }, (_, index) => String.fromCodePoint(0x2018 + index)))
    assert.equal(reason(unknown(prefix + quote + 'hidden --agent-id ' + OTHER + quote + ' --agent-id ' + ID, psOptions)),
      'POWERSHELL_NON_LITERAL_UNICODE');
  for (const separator of ['\u00a0', '\u0085', '\u2003', '\u2028', '\u2029', '\u200d', '\ufeff'])
    assert.equal(reason(unknown(prefix + 'value' + separator + '--agent-id ' + OTHER + ' --agent-id ' + ID, psOptions)),
      'POWERSHELL_NON_LITERAL_UNICODE');
  assert.equal(normalize([row(prefix + "'Example ＡＢＣ' --agent-id " + ID + " --agent 'Worker α'")], psOptions).events[0].actorId, ID);
});
