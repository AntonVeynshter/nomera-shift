import { requireValue } from './errors.mjs';
import { normalizeUsageTime } from './usage-time.mjs';
import { usageDigest } from './usage-service.mjs';
import { sensitiveSourceRule } from './source-policy.mjs';

export const DC_NORMALIZATION_SCHEMA = 'shift.agent-evidence.dc.v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FLAG = /^--[a-z][a-z0-9-]{0,47}$/;
const WORD = /^[a-z][a-z0-9-]{0,47}$/;
const KINDS = new Set(['agent_action', 'status_poll', 'heartbeat']);
const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_RECORDS = 10000;
const MAX_OUTPUT_BYTES = 1048576;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const cleanText = (value, max = 256) => typeof value === 'string' && value.trim() === value &&
  value.length > 0 && Buffer.byteLength(value, 'utf8') <= max &&
  !/[\u0000-\u001f\u007f]/u.test(value) && !sensitiveSourceRule(value);
const config = (valid, message) => requireValue(valid, 'DC_NORMALIZER_CONFIG_INVALID', message);
const inputError = valid => requireValue(valid, 'DC_NORMALIZER_INPUT_INVALID',
  'Retained history must be bounded finite JSON data without accessors or cycles.');

// Copy data without evaluating a toJSON method or an ordinary property accessor.
// The contract accepts JSON values, not executable host objects or proxies.
function copyJsonData(value) {
  let nodes = 0, size = 0;
  const seen = new Set();
  function visit(item, depth) {
    inputError(depth <= 32 && ++nodes <= 500000);
    if (item === null || typeof item === 'boolean') { size += 5; return item; }
    if (typeof item === 'number') { inputError(Number.isFinite(item)); size += 24; return item; }
    if (typeof item === 'string') {
      size += Buffer.byteLength(item, 'utf8') + 2;
      inputError(size <= MAX_INPUT_BYTES);
      return item;
    }
    inputError(item !== null && typeof item === 'object');
    inputError(!seen.has(item) && Object.getOwnPropertySymbols(item).length === 0);
    const array = Array.isArray(item);
    const prototype = Object.getPrototypeOf(item);
    inputError(array ? prototype === Array.prototype : prototype === Object.prototype || prototype === null);
    const descriptors = Object.getOwnPropertyDescriptors(item);
    inputError(Object.values(descriptors).every(field => Object.hasOwn(field, 'value')));
    const keys = Object.keys(item);
    if (array) inputError(item.length <= 500000 && keys.length === item.length &&
      keys.every((key, index) => key === String(index)));
    seen.add(item);
    const result = array ? [] : Object.create(null);
    for (const key of keys) {
      size += Buffer.byteLength(key, 'utf8') + 3;
      inputError(size <= MAX_INPUT_BYTES);
      result[key] = visit(descriptors[key].value, depth + 1);
    }
    seen.delete(item);
    return result;
  }
  const result = visit(value, 0);
  inputError(bytes(result) <= MAX_INPUT_BYTES);
  return result;
}

function hasCredential(value) {
  if (typeof value === 'string') return Boolean(sensitiveSourceRule(value));
  return value !== null && typeof value === 'object' &&
    Object.entries(value).some(([key, child]) => sensitiveSourceRule(key) || hasCredential(child));
}

function settings(options) {
  config(record(options), 'Explicit source and invocation settings are required.');
  for (const key of ['projectId', 'machineId', 'sourceId'])
    config(cleanText(options[key]), 'Use bounded, explicit project, machine and source identifiers.');
  config(cleanText(options.sourceReference, 1024), 'A retained source reference is required.');
  const from = normalizeUsageTime(options.from), to = normalizeUsageTime(options.to);
  config(from !== null && to !== null && from <= to, 'Use an explicit ordered UTC interval.');
  config(['posix', 'powershell'].includes(options.shell), 'Declare the source shell grammar.');
  const prefixes = options.trustedInvocationPrefixes;
  config(Array.isArray(prefixes) && prefixes.length > 0 && prefixes.length <= 64 &&
    prefixes.every(prefix => Array.isArray(prefix) && prefix.length > 0 && prefix.length <= 16 &&
      prefix.every(token => cleanText(token, 2048))), 'Use exact trusted invocation token arrays.');
  const forbiddenProgram = /^(?:env|eval|exec|iex|invoke-expression|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?|sh|bash|zsh|sudo|xargs)$/i;
  for (const prefix of prefixes) {
    let programIndex = 0;
    if (options.shell === 'posix') {
      while (programIndex < prefix.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(prefix[programIndex]))
        programIndex++;
    }
    config(programIndex < prefix.length, 'A trusted invocation must name its program.');
    const program = prefix[programIndex].split(/[\\/]/u).at(-1);
    config(!forbiddenProgram.test(program) && !prefix.some(dynamicToken),
      'Shell wrappers and inline evaluation are not trusted invocation shapes.');
    if (/^node(?:\.exe)?$/i.test(program))
      config(prefix.length >= programIndex + 2 && /\.(?:mjs|cjs|js)$/i.test(prefix[programIndex + 1]),
        'A Node invocation must name its exact script.');
  }
  const rules = options.commandRules;
  config(Array.isArray(rules) && rules.length > 0 && rules.length <= 128 &&
    rules.every(rule => record(rule) && KINDS.has(rule.kind) &&
      Array.isArray(rule.prefix) && rule.prefix.length > 0 && rule.prefix.length <= 4 &&
      rule.prefix.every(word => typeof word === 'string' && WORD.test(word))),
    'Declare exact command prefixes and action, heartbeat or status-poll kinds.');
  config(new Set(rules.map(rule => JSON.stringify(rule.prefix))).size === rules.length,
    'Command rules must have distinct prefixes.');
  const extraValues = options.valueFlags ?? [], booleans = options.booleanFlags ?? [];
  for (const flags of [extraValues, booleans])
    config(Array.isArray(flags) && flags.length <= 256 &&
      flags.every(flag => typeof flag === 'string' && FLAG.test(flag)),
      'Declare bounded long-option arities.');
  const values = new Set(['--agent-id', '--agent', '--agent-name', ...extraValues]);
  config(booleans.every(flag => !values.has(flag)), 'An option cannot have two arities.');
  const maxOutputBytes = options.maxOutputBytes ?? MAX_OUTPUT_BYTES;
  const maxDiagnostics = options.maxDiagnostics ?? 64;
  config(Number.isSafeInteger(maxOutputBytes) && maxOutputBytes >= 4096 && maxOutputBytes <= MAX_OUTPUT_BYTES &&
    Number.isSafeInteger(maxDiagnostics) && maxDiagnostics >= 0 && maxDiagnostics <= 256,
    'Use a bounded output budget and diagnostic limit.');
  config(options.timeNormalizer === undefined || typeof options.timeNormalizer === 'function',
    'The optional clock normalizer must be an explicit trusted function.');
  const clock = options.sourceClock;
  config(clock === undefined || (record(clock) && clock.format === 'MM/DD/YYYY, HH:mm:ss' &&
    typeof clock.utcOffset === 'string' && /^[+-]\d{2}:\d{2}$/.test(clock.utcOffset) &&
    normalizeUsageTime('2000-01-01T00:00:00' + clock.utcOffset) !== null),
    'Local clocks require an exact format and explicit UTC offset.');
  config(!(clock && options.timeNormalizer), 'Select one local-clock normalization policy.');
  config(options.sourceSha256 === undefined ||
    (typeof options.sourceSha256 === 'string' && /^[0-9a-f]{64}$/i.test(options.sourceSha256)),
    'A declared source byte hash must be SHA-256.');
  config(options.captureLimit === undefined ||
    (Number.isSafeInteger(options.captureLimit) && options.captureLimit > 0),
    'The optional retained-history limit must be positive.');
  return { ...options, from, to, values, booleans: new Set(booleans), maxOutputBytes, maxDiagnostics,
    prefixes: prefixes.map(prefix => [...prefix]).sort((a, b) => b.length - a.length),
    rules: rules.map(rule => ({ prefix: [...rule.prefix], kind: rule.kind }))
      .sort((a, b) => b.prefix.length - a.prefix.length) };
}

function dynamicToken(token) {
  return /^(?:-e|--eval(?:=.*)?|-c|--command(?:=.*)?|-command|--encodedcommand(?:=.*)?|-encodedcommand|\/c)$/i.test(token);
}

// Intentionally a small literal grammar, never a shell evaluator. Unsupported
// expansions, comments, pipelines, scripts and quote concatenation stay unknown.
function tokenize(command, shell) {
  if (typeof command !== 'string' || Buffer.byteLength(command, 'utf8') > 32768)
    return { reason: 'COMMAND_MISSING_OR_TOO_LARGE' };
  if (/[\r\n]/u.test(command)) return { reason: 'MULTILINE_COMMAND' };
  // Only ASCII syntax is admitted. Unicode letters remain valid data, but
  // alternate quotes and non-ASCII separators/controls/formats can retokenize PS.
  if (shell === 'powershell' && (/[\u2018-\u201f]/u.test(command) ||
    /(?=[^\x00-\x7f])[\p{Separator}\p{Control}\p{Format}]/u.test(command)))
    return { reason: 'POWERSHELL_NON_LITERAL_UNICODE' };
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(command)) return { reason: 'COMMAND_CONTROL_CHARACTER' };
  const tokens = [], quoted = [];
  let quote = null, token = '', active = false, tokenQuoted = false, closedQuote = false, callOperator = false;
  function flush() {
    if (active) { tokens.push(token); quoted.push(tokenQuoted); }
    token = ''; active = false; tokenQuoted = false; closedQuote = false;
  }
  for (let index = 0; index < command.length; index++) {
    const c = command[index];
    if (quote) {
      if (c === quote) {
        if (shell === 'powershell' && quote === "'" && command[index + 1] === "'") { token += "'"; index++; }
        else { quote = null; closedQuote = true; }
      } else {
        if (quote === '"' && (c === '$' || c === String.fromCharCode(96) ||
          (shell === 'posix' && c === '\\'))) return { reason: 'SHELL_EXPANSION_OR_ESCAPE' };
        token += c;
      }
      continue;
    }
    if (c === ' ' || c === '\t') { flush(); continue; }
    if (closedQuote) return { reason: 'QUOTE_CONCATENATION_UNSUPPORTED' };
    if (c === "'" || c === '"') {
      if (active && !/^--[a-z][a-z0-9-]*=$/.test(token))
        return { reason: 'QUOTE_CONCATENATION_UNSUPPORTED' };
      quote = c; active = true; tokenQuoted = true; continue;
    }
    if (c === '&' && shell === 'powershell' && tokens.length === 0 && !active && !callOperator) {
      callOperator = true; continue;
    }
    if (/[;&|<>(){}$*?\[\]~!#]/u.test(c) || c === String.fromCharCode(96) ||
      (shell === 'powershell' && (c === ',' || c === '@')) || (shell === 'posix' && c === '\\'))
      return { reason: 'SHELL_OPERATOR_OR_EXPANSION' };
    token += c; active = true;
  }
  if (quote) return { reason: 'UNCLOSED_QUOTE' };
  flush();
  if (tokens.length === 0) return { reason: 'EMPTY_COMMAND' };
  // Whole-word quotes make NAME=value a command word, not an assignment.
  // Keep that distinction before matching the configured invocation prefix.
  if (shell === 'posix') {
    for (let index = 0; index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[index]); index++)
      if (quoted[index]) return { reason: 'QUOTED_POSIX_ASSIGNMENT_UNSUPPORTED' };
  }
  if (shell === 'powershell' && quoted[0] && !callOperator)
    return { reason: 'QUOTED_POWERSHELL_PROGRAM_WITHOUT_CALL_OPERATOR' };
  if (tokens.some(dynamicToken)) return { reason: 'INLINE_EXECUTION_UNSUPPORTED' };
  return { tokens };
}

function commandActor(command, policy) {
  const lexical = tokenize(command, policy.shell);
  if (lexical.reason) return lexical;
  const prefix = policy.prefixes.find(candidate =>
    candidate.every((token, index) => lexical.tokens[index] === token));
  if (!prefix) return { reason: 'UNTRUSTED_INVOCATION' };
  // PowerShell can dispatch a batch file (also through a bare alias). CMD then
  // interprets these characters even when they were quoted for PowerShell.
  // No launcher-kind inference: use the conservative native subset for all PS.
  if (policy.shell === 'powershell' && lexical.tokens.some(token => /[%!^&|<>()"]/u.test(token)))
    return { reason: 'POWERSHELL_NATIVE_ARGUMENT_AMBIGUITY' };
  const args = lexical.tokens.slice(prefix.length), positionals = [], actorIds = [], names = [];
  for (let index = 0; index < args.length; index++) {
    const token = args[index];
    if (token === '--') break; // Everything after the delimiter is data.
    if (!token.startsWith('-')) { positionals.push(token); continue; }
    const equal = token.indexOf('='), flag = equal < 0 ? token : token.slice(0, equal);
    if (policy.booleans.has(flag)) {
      if (equal >= 0) return { reason: 'BOOLEAN_OPTION_VALUE_UNSUPPORTED' };
      continue;
    }
    if (!policy.values.has(flag)) return { reason: 'UNKNOWN_OPTION_ARITY' };
    const value = equal < 0 ? args[++index] : token.slice(equal + 1);
    if (value === undefined) return { reason: 'MISSING_OPTION_VALUE' };
    if (flag === '--agent-id') actorIds.push(value);
    if (flag === '--agent' || flag === '--agent-name') names.push(value);
  }
  if (actorIds.length !== 1) return { reason: actorIds.length ? 'DUPLICATE_ACTOR_FLAG' : 'NO_EXPLICIT_ACTOR_FLAG' };
  if (!UUID.test(actorIds[0])) return { reason: 'INVALID_ACTOR_UUID' };
  if (names.length > 1) return { reason: 'DUPLICATE_ACTOR_NAME_FLAG' };
  const rule = policy.rules.find(candidate =>
    candidate.prefix.every((token, index) => positionals[index] === token));
  if (!rule) return { reason: 'UNCLASSIFIED_COMMAND' };
  return { actorId: actorIds[0].toLowerCase(), actorName: cleanText(names[0], 256) ? names[0] : null,
    kind: rule.kind, action: rule.prefix.join(' ') };
}

function eventTime(value, policy, originIndex) {
  const iso = normalizeUsageTime(value);
  if (iso) return { time: iso };
  if (policy.timeNormalizer) {
    try {
      const converted = normalizeUsageTime(policy.timeNormalizer(value,
        { originIndex, machineId: policy.machineId, sourceId: policy.sourceId }));
      return { time: converted, reason: converted ? null : 'UNKNOWN_TIME' };
    } catch { return { time: null, reason: 'TIME_NORMALIZER_ERROR' }; }
  }
  if (policy.sourceClock && typeof value === 'string') {
    const match = /^(\d{2})\/(\d{2})\/(\d{4}), (\d{2}):(\d{2}):(\d{2})$/.exec(value);
    if (match) {
      const [, month, day, year, hour, minute, second] = match;
      const converted = normalizeUsageTime(year + '-' + month + '-' + day + 'T' +
        hour + ':' + minute + ':' + second + policy.sourceClock.utcOffset);
      if (converted) return { time: converted };
    }
  }
  return { time: null, reason: 'UNKNOWN_TIME' };
}

function omittedOutput(output) {
  if (output === undefined) return false;
  return /\[output omitted from history: \d+ bytes, over the \d+-byte cap\]/u.test(JSON.stringify(output));
}

function sourceRow(row, position) {
  if (record(row) && Object.hasOwn(row, 'event')) {
    if (!Number.isSafeInteger(row.eventIndex) || row.eventIndex < 0)
      return { event: row.event, originIndex: position, invalidIndex: true };
    return { event: row.event, originIndex: row.eventIndex, invalidIndex: false };
  }
  return { event: row, originIndex: position, invalidIndex: false };
}

function missingIntervals(from, to, retainedFrom, retainedTo) {
  if (!retainedFrom) return [{ from, to, reason: 'NO_NORMALIZED_RETAINED_TIME' }];
  const gaps = [];
  if (retainedFrom > from) {
    const before = new Date(Date.parse(retainedFrom) - 1).toISOString();
    const end = before < to ? before : to;
    if (from <= end) gaps.push({ from, to: end, reason: 'RETAINED_SPAN_START' });
  }
  if (retainedTo < to) {
    const after = new Date(Date.parse(retainedTo) + 1).toISOString();
    const start = after > from ? after : from;
    if (start <= to) gaps.push({ from: start, to, reason: 'RETAINED_SPAN_END' });
  }
  return gaps;
}

/**
 * Normalize a bounded retained DC history. Pure: no file, network, process,
 * profile or environment reads. Every attribution is a direct command attempt.
 * Verified results and identity/lineage proofs must be supplied separately.
 */
export function normalizeDesktopCommanderHistory(records, options) {
  const policy = settings(options);
  inputError(Array.isArray(records) && records.length <= MAX_RECORDS);
  const input = copyJsonData(records), rows = input.map(sourceRow), originCounts = new Map();
  for (const row of rows) originCounts.set(row.originIndex, (originCounts.get(row.originIndex) ?? 0) + 1);
  const counts = { records: input.length, inWindow: 0, outsideWindow: 0, unknownTime: 0,
    strong: 0, excluded: 0, unattributed: 0, omittedOutputs: 0, missingOutputs: 0,
    emittedEvents: 0, omittedEvents: 0 };
  const reasons = {}, diagnostics = [], candidates = [];
  let diagnosticCount = 0, retainedFrom = null, retainedTo = null;
  function reject(reason, reference) {
    reasons[reason] = (reasons[reason] ?? 0) + 1; diagnosticCount++;
    if (diagnostics.length < policy.maxDiagnostics)
      diagnostics.push({ kind: 'unknown', reason, ...reference });
  }
  for (const [position, row] of rows.entries()) {
    const { event, originIndex } = row;
    const eventSHA = usageDigest(event);
    const command = record(event?.arguments) && typeof event.arguments.command === 'string' ? event.arguments.command : null;
    const commandSHA = command === null ? null : usageDigest(command);
    const evidenceRef = policy.sourceReference + '#dc-event=' + originIndex + ';sha256=' + eventSHA;
    const reference = { position, originIndex, eventSHA, commandSHA, evidenceRef };
    const clock = eventTime(record(event) ? event.timestamp : null, policy, originIndex);
    if (clock.time) {
      if (retainedFrom === null || clock.time < retainedFrom) retainedFrom = clock.time;
      if (retainedTo === null || clock.time > retainedTo) retainedTo = clock.time;
    } else {
      counts.unknownTime++; reject(clock.reason, reference); continue;
    }
    if (clock.time < policy.from || clock.time > policy.to) { counts.outsideWindow++; continue; }
    counts.inWindow++;
    if (omittedOutput(event?.output)) counts.omittedOutputs++;
    if (!record(event) || event.output === undefined || event.output === null) counts.missingOutputs++;
    let parsed;
    if (row.invalidIndex || originCounts.get(originIndex) !== 1) parsed = { reason: 'INVALID_OR_DUPLICATE_ORIGIN_INDEX' };
    else if (!record(event)) parsed = { reason: 'RECORD_INVALID' };
    else if (hasCredential(event)) parsed = { reason: 'SENSITIVE_EVENT' };
    else if (event.toolName !== 'start_process') parsed = { reason: 'TOOL_WITHOUT_DIRECT_ACTOR' };
    else {
      const declaredShell = event.arguments?.shell;
      const allowedShells = policy.shell === 'powershell'
        ? ['powershell', 'powershell.exe', 'pwsh', 'pwsh.exe']
        : ['sh', 'bash', 'zsh', '/bin/sh', '/bin/bash', '/bin/zsh'];
      if (declaredShell !== undefined && !allowedShells.includes(declaredShell))
        parsed = { reason: 'SOURCE_SHELL_MISMATCH' };
      else parsed = commandActor(command, policy);
    }
    if (parsed.reason) { counts.unattributed++; reject(parsed.reason, reference); continue; }
    if (parsed.kind === 'agent_action') counts.strong++; else counts.excluded++;
    candidates.push({ id: 'dc-' + originIndex + '-' + eventSHA, source: 'desktop-commander',
      sourceId: policy.sourceId, machineId: policy.machineId, occurredAt: clock.time,
      ...parsed, role: null, task: null, evidenceRef, originIndex, eventSHA, commandSHA,
      sourceReference: policy.sourceReference,
      outcome: event.output?.isError === true ? 'tool_error' : 'unverified' });
  }
  const normalizedReasons = Object.fromEntries(Object.entries(reasons).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
  const result = { schema: 'shift.agent-evidence.v1', projectId: policy.projectId,
    machines: [policy.machineId], identities: [], events: candidates, roles: [],
    coverage: [{ machineId: policy.machineId, source: 'desktop-commander', from: policy.from, to: policy.to,
      status: 'partial',
      reason: 'Bounded retained history; actor and result coverage is partial. Zero observed actions does not establish inactivity.',
      evidenceRef: policy.sourceReference, counts, attributionRejectReasons: normalizedReasons,
      retainedFrom, retainedTo, missingIntervals: missingIntervals(policy.from, policy.to, retainedFrom, retainedTo),
      captureLimit: policy.captureLimit ?? null,
      retentionLimitReached: policy.captureLimit === undefined ? null : input.length >= policy.captureLimit }],
    dcNormalization: { schema: DC_NORMALIZATION_SCHEMA, sourceId: policy.sourceId,
      inputSnapshot: usageDigest(input), declaredSourceSha256: policy.sourceSha256?.toLowerCase() ?? null,
      digestEncoding: 'usageDigest: SHA-256 of JSON.stringify(value) plus LF, UTF-8',
      countsScope: 'Retained rows in the inclusive requested interval; unknownTime rows are separate.',
      resultPolicy: 'Recorded attempts only; verified results and lineage require separate primary proofs.',
      diagnostics, diagnosticCount, omittedDiagnostics: diagnosticCount - diagnostics.length,
      omittedEventsByKind: { agent_action: 0, status_poll: 0, heartbeat: 0 } } };
  counts.emittedEvents = candidates.length;
  while (bytes(result) > policy.maxOutputBytes && diagnostics.length) {
    diagnostics.pop(); result.dcNormalization.omittedDiagnostics++;
  }
  while (bytes(result) > policy.maxOutputBytes && candidates.length) {
    result.dcNormalization.omittedEventsByKind[candidates.pop().kind]++;
    counts.omittedEvents++; counts.emittedEvents--;
  }
  requireValue(bytes(result) <= policy.maxOutputBytes, 'DC_NORMALIZER_OUTPUT_LIMIT',
    'Metadata exceeds the selected output budget.');
  return result;
}
