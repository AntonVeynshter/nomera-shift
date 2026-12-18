import { requireValue } from './errors.mjs';
import { normalizeDesktopCommanderHistory } from './agent-census-dc.mjs';
import { normalizeUsageTime } from './usage-time.mjs';
import { usageDigest } from './usage-service.mjs';
import { sensitiveSourceRule } from './source-policy.mjs';

export const OBSERVATION_RUN_SCHEMA = 'shift.agent-observation-run.v1';

const MAX_INPUT_BYTES = 32 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_NODES = 500000;
const MAX_DEPTH = 32;
const MAX_MACHINES = 64;
const MAX_RECORDS = 10000;
const SUPPLEMENTAL_SOURCES = new Set(['git', 'files', 'usage']);
const EVENT_KINDS = new Set(['agent_action', 'verified_result', 'heartbeat',
  'file_indication', 'status_poll', 'unknown']);
const COVERAGE_STATES = new Set(['complete', 'partial', 'unavailable']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUIRED_FIELDS = ['schema', 'runId', 'projectId', 'asOf', 'timezone', 'machines',
  'cutoffEvidenceRef', 'desktopCommander', 'identities', 'supplementalEvents',
  'supplementalCoverage', 'roleSnapshot', 'scope'];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const valid = (condition, message) => requireValue(condition, 'OBSERVATION_RUN_INVALID', message);
const limit = (condition, message) => requireValue(condition, 'OBSERVATION_RUN_LIMIT', message);
const boundedText = (value, max = 256) => typeof value === 'string' &&
  value.length > 0 && value.trim() === value && Buffer.byteLength(value, 'utf8') <= max &&
  !/[\u0000-\u001f\u007f]/u.test(value);
const canonicalId = value => UUID.test(value) ? value.toLowerCase() : value;

function wellFormed(value) {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++index);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}

function readDescriptor(jsonText) {
  valid(typeof jsonText === 'string', 'Supply a UTF-8 JSON string, not a host object.');
  limit(Buffer.byteLength(jsonText, 'utf8') <= MAX_INPUT_BYTES,
    'The observation descriptor exceeds its byte limit.');
  valid(wellFormed(jsonText), 'The observation descriptor must contain well-formed Unicode.');
  let value;
  try { value = JSON.parse(jsonText); }
  catch { valid(false, 'The observation descriptor must be valid JSON.'); }

  // JSON.parse is the only parser. This bounded walk rejects non-finite numbers
  // and excessive nesting before any recursive digest or normalizer is called.
  let nodes = 0;
  function visit(item, depth) {
    limit(depth <= MAX_DEPTH && ++nodes <= MAX_NODES,
      'The observation descriptor exceeds its structural limit.');
    if (typeof item === 'number') valid(Number.isFinite(item), 'JSON numbers must be finite.');
    if (typeof item === 'string') valid(wellFormed(item), 'JSON strings must contain well-formed Unicode.');
    if (item !== null && typeof item === 'object') {
      const entries = Object.entries(item);
      limit(nodes + entries.length <= MAX_NODES, 'The observation descriptor exceeds its structural limit.');
      for (const [key, child] of entries) {
        valid(wellFormed(key), 'JSON keys must contain well-formed Unicode.');
        visit(child, depth + 1);
      }
    }
  }
  visit(value, 0);
  valid(record(value) && REQUIRED_FIELDS.every(key => Object.hasOwn(value, key)) &&
    value.schema === OBSERVATION_RUN_SCHEMA, 'A complete versioned observation descriptor is required.');
  return value;
}

function timestamp(value) {
  const result = normalizeUsageTime(value);
  valid(result !== null, 'Use an explicit supported timestamp with its UTC offset.');
  return result;
}

function array(value, maximum, message) {
  valid(Array.isArray(value), message);
  limit(value.length <= maximum, 'An observation array exceeds its item limit.');
  return value;
}

function proof(value) {
  valid(boundedText(value, 4000), 'A bounded explicit evidence reference is required.');
  return value;
}

function validateTimezone(value) {
  valid(boundedText(value, 100), 'Use an explicit supported display time zone.');
  try { new Intl.DateTimeFormat('en', { timeZone: value }).format(0); }
  catch { valid(false, 'Use an explicit supported display time zone.'); }
}

function containsCredential(value) {
  if (typeof value === 'string') return Boolean(sensitiveSourceRule(value));
  return value !== null && typeof value === 'object' &&
    Object.entries(value).some(([key, child]) => sensitiveSourceRule(key) || containsCredential(child));
}

function clockBinding(policy, supplied, from, asOf) {
  const declared = policy.sourceClock;
  if (declared !== undefined) {
    valid(record(declared) && declared.format === 'MM/DD/YYYY, HH:mm:ss' &&
      typeof declared.utcOffset === 'string' && /^[+-]\d{2}:\d{2}$/.test(declared.utcOffset) &&
      normalizeUsageTime('2000-01-01T00:00:00' + declared.utcOffset) !== null,
    'A declared local source clock must use the existing normalizer format and an explicit offset.');
  }
  valid(supplied === null || record(supplied), 'Clock evidence must be a record or null.');
  let evidence = null;
  if (supplied !== null) {
    evidence = {};
    for (const key of ['observedAt', 'from', 'to', 'utcOffset', 'evidenceRef']) {
      const value = supplied[key];
      valid(value === undefined || value === null ||
        (typeof value === 'string' && Buffer.byteLength(value, 'utf8') <= (key === 'evidenceRef' ? 4000 : 100) &&
          !/[\u0000-\u001f\u007f]/u.test(value)), 'Clock evidence fields must be bounded strings or null.');
      evidence[key] = value ?? null;
    }
    if (evidence.utcOffset !== null && evidence.utcOffset !== '') {
      valid(/^[+-]\d{2}:\d{2}$/.test(evidence.utcOffset) &&
        normalizeUsageTime('2000-01-01T00:00:00' + evidence.utcOffset) !== null,
      'Clock evidence must declare a supported literal UTC offset.');
      valid(declared === undefined || declared.utcOffset === evidence.utcOffset,
        'The declared local clock and its explicit evidence offset contradict each other.');
    }
  }
  const unknown = reason => ({ clockDisposition: 'unknown', clockReason: reason, clockEvidence: evidence });
  if (declared === undefined) return unknown('NO_CLOCK_POLICY');
  if (evidence === null) return unknown('CLOCK_EVIDENCE_MISSING');
  const observed = normalizeUsageTime(evidence.observedAt);
  const start = normalizeUsageTime(evidence.from), end = normalizeUsageTime(evidence.to);
  if (!observed || !start || !end || !evidence.utcOffset || !boundedText(evidence.evidenceRef, 4000))
    return unknown('CLOCK_EVIDENCE_INCOMPLETE');
  if (observed < from || observed > asOf) return unknown('CLOCK_OBSERVATION_OUTSIDE_WINDOW');
  if (start > from || end < asOf || start > end) return unknown('CLOCK_INTERVAL_INCOMPLETE');
  return { clockDisposition: 'applied', clockReason: 'CLOCK_EVIDENCE_APPLIED', clockEvidence: evidence };
}

function captureMetadata(value, policy, records, from, asOf) {
  valid(record(value), 'An available source requires its actual capture metadata.');
  valid(timestamp(value.since) === from && timestamp(value.requestedAt) >= asOf &&
    timestamp(value.completedAt) >= timestamp(value.requestedAt),
  'Capture times must bind one common cutoff to an ordered later request.');
  valid(value.toolName === 'start_process' && Number.isSafeInteger(value.maxResults) &&
    value.maxResults > 0 && value.maxResults <= MAX_RECORDS &&
    value.maxResults === policy.captureLimit && value.retainedRecords === records.length &&
    records.length <= value.maxResults, 'Capture bounds and retained record counts must agree.');
  valid(value.outputProjection === 'removed-before-persistence' &&
    (value.originalOmissionCount === null ||
      (Number.isSafeInteger(value.originalOmissionCount) && value.originalOmissionCount >= 0)),
  'Declare removed output bodies separately from any known producer omission count.');
  for (const row of records) {
    valid(record(row) && Object.hasOwn(row, 'event') &&
      Number.isSafeInteger(row.eventIndex) && row.eventIndex >= 0,
    'Retained records must preserve their explicit event wrapper and origin index.');
    valid(record(row.event) && row.event.toolName === value.toolName,
      'Retained event records must match the declared start_process capture filter.');
    valid(!Object.hasOwn(row.event, 'output'),
      'Retained event.output bodies must already be absent.');
  }
  return { since: value.since, requestedAt: value.requestedAt, completedAt: value.completedAt,
    toolName: value.toolName, maxResults: value.maxResults, retainedRecords: value.retainedRecords,
    outputProjection: value.outputProjection, originalOmissionCount: value.originalOmissionCount };
}

function availableSource(entry, projectId, from, asOf) {
  const policy = entry.policy;
  valid(record(policy) && policy.projectId === projectId && policy.machineId === entry.machineId &&
    timestamp(policy.from) === from && timestamp(policy.to) === asOf,
  'Normalizer policy must bind the exact project, machine and common interval.');
  valid(!Object.hasOwn(policy, 'timeNormalizer'), 'Time callbacks are outside the JSON descriptor contract.');
  valid(boundedText(policy.sourceId) && boundedText(policy.sourceReference, 1024) &&
    typeof policy.sourceSha256 === 'string' && /^[0-9a-f]{64}$/i.test(policy.sourceSha256),
  'Available sources require explicit source identifiers, references and a declared byte hash.');
  const records = array(entry.records, MAX_RECORDS, 'An available source requires retained records.');
  const capture = captureMetadata(entry.capture, policy, records, from, asOf);
  const binding = clockBinding(policy, entry.clockEvidence, from, asOf);
  const effective = { ...policy, from, to: asOf };
  if (binding.clockDisposition !== 'applied') delete effective.sourceClock;
  const normalized = normalizeDesktopCommanderHistory(records, effective);
  const originalCoverage = normalized.coverage[0];
  const coverage = { ...originalCoverage,
    reason: originalCoverage.reason + ' Only start_process was captured. Retained output bodies are absent; the actual field-removal count is unknown. ' +
      (capture.originalOmissionCount === null ? 'original producer omissions are unknown.' :
        'the producer omission count is an explicit caller declaration.'),
    capture, ...binding,
    outputProjection: { removedByCollector: null,
      removalCountReason: 'No measured count of removed fields was supplied.',
      originalDcOmissionCount: capture.originalOmissionCount } };
  return { events: normalized.events, coverage,
    source: { machineId: entry.machineId, sourceId: policy.sourceId, status: 'available',
      ...binding, capture, normalization: normalized.dcNormalization } };
}

function unavailableSource(entry, from, asOf) {
  valid(boundedText(entry.sourceId) && boundedText(entry.reason, 4000),
    'An unavailable source requires its identifier and concrete reason.');
  proof(entry.evidenceRef);
  valid(!['records', 'policy', 'capture', 'clockEvidence'].some(key => Object.hasOwn(entry, key)),
    'An unavailable source must not also contain records or an available-source policy.');
  return { events: [], coverage: { machineId: entry.machineId, source: 'desktop-commander',
    sourceId: entry.sourceId, from, to: asOf, status: 'unavailable',
    reason: entry.reason, evidenceRef: entry.evidenceRef },
  source: { machineId: entry.machineId, sourceId: entry.sourceId, status: 'unavailable',
    clockDisposition: 'unavailable', clockReason: 'SOURCE_UNAVAILABLE',
    capture: null, clockEvidence: null, normalization: null } };
}

function supplementalEvidence(descriptor, machines, from, asOf) {
  const events = array(descriptor.supplementalEvents, 100000, 'Supply a supplemental event array.');
  const coverage = array(descriptor.supplementalCoverage, 4096, 'Supply a supplemental coverage array.');
  for (const row of events) {
    valid(record(row) && SUPPLEMENTAL_SOURCES.has(row.source) && machines.has(row.machineId) &&
      boundedText(row.id) && boundedText(row.sourceId) && EVENT_KINDS.has(row.kind),
    'Supplemental events require declared machines and qualified Git, file or usage source fields.');
    const at = timestamp(row.occurredAt);
    valid(at >= from && at <= asOf, 'Supplemental events must belong to the common inclusive hour.');
  }
  for (const row of coverage) {
    valid(record(row) && SUPPLEMENTAL_SOURCES.has(row.source) && machines.has(row.machineId) &&
      COVERAGE_STATES.has(row.status),
    'Supplemental coverage requires a declared machine and a Git, file or usage source.');
    const start = timestamp(row.from), end = timestamp(row.to);
    valid(start >= from && end <= asOf && start <= end,
      'Supplemental coverage must remain inside the common inclusive hour.');
  }
  return { events, coverage };
}

function identityRows(value, asOf) {
  const rows = array(value, 10000, 'Supply an identity metadata array.');
  for (const row of rows) {
    valid(record(row), 'Identity metadata rows must be JSON records.');
    for (const key of ['at', 'observedAt']) {
      if (row[key] === undefined || row[key] === null) continue;
      valid(timestamp(row[key]) <= asOf, 'Identity metadata must not come from after the cutoff.');
    }
  }
  return rows;
}

function snapshotMetadata(row, observedAt, evidenceRef) {
  valid(record(row), 'Role rows and role coverage must be JSON records.');
  const result = { ...row };
  if (row.observedAt === undefined || row.observedAt === null) result.observedAt = observedAt;
  else valid(timestamp(row.observedAt) === timestamp(observedAt),
    'Role metadata must refer to the same snapshot instant.');
  if (row.evidenceRef === undefined || row.evidenceRef === null) result.evidenceRef = evidenceRef;
  else proof(row.evidenceRef);
  return result;
}

function roleData(value, asOf) {
  if (value === null) return { roles: [], roleCoverage: { status: 'unavailable',
    reason: 'No role snapshot was supplied; open work is unknown, not an empty queue.' } };
  valid(record(value), 'The role snapshot must be a JSON record or null.');
  const at = timestamp(value.observedAt);
  valid(at <= asOf, 'The role snapshot must not come from after the cutoff.');
  proof(value.evidenceRef);
  const rows = array(value.rows, 4096, 'The role snapshot requires complete supplied rows.');
  return { roles: rows.map(row => snapshotMetadata(row, value.observedAt, value.evidenceRef)),
    roleCoverage: snapshotMetadata(value.coverage, value.observedAt, value.evidenceRef) };
}

/**
 * Assemble already retained, explicitly bound evidence. This function performs
 * no acquisition, file access, environment lookup, shell work or profile change.
 * Its clock/hash checks validate caller declarations, not physical provenance.
 */
export function assembleAgentObservation(jsonText) {
  const descriptor = readDescriptor(jsonText);
  valid(boundedText(descriptor.runId) && boundedText(descriptor.projectId),
    'Use explicit bounded run and project identifiers.');
  valid(boundedText(descriptor.scope, 16000), 'An explicit bounded observation scope is required.');
  proof(descriptor.cutoffEvidenceRef);
  validateTimezone(descriptor.timezone);
  const asOf = timestamp(descriptor.asOf);
  const from = normalizeUsageTime(new Date(Date.parse(asOf) - 3600000).toISOString());
  valid(from !== null, 'The common hour must fit the supported timestamp range.');
  const machines = array(descriptor.machines, MAX_MACHINES, 'Supply declared machine identifiers.');
  valid(machines.length > 0 && machines.every(value => boundedText(value)) &&
    new Set(machines.map(canonicalId)).size === machines.length,
  'Declared machines must have distinct bounded identifiers.');
  const machineSet = new Set(machines);
  const entries = array(descriptor.desktopCommander, MAX_MACHINES, 'Supply one DC source per machine.');
  valid(entries.length === machines.length, 'Every declared machine needs exactly one DC source entry.');
  const byMachine = new Map(), sourceIds = new Set();
  for (const entry of entries) {
    valid(record(entry) && machineSet.has(entry.machineId) && !byMachine.has(entry.machineId) &&
      ['available', 'unavailable'].includes(entry.status),
    'DC sources must bind each declared machine exactly once.');
    const sourceId = entry.status === 'available' ? entry.policy?.sourceId : entry.sourceId;
    valid(boundedText(sourceId) && !sourceIds.has(canonicalId(sourceId)),
      'DC sources require distinct explicit source identifiers.');
    byMachine.set(entry.machineId, entry); sourceIds.add(canonicalId(sourceId));
  }

  const events = [], coverage = [], sources = [];
  for (const machineId of machines) {
    const entry = byMachine.get(machineId);
    const part = entry.status === 'available'
      ? availableSource(entry, descriptor.projectId, from, asOf)
      : unavailableSource(entry, from, asOf);
    events.push(...part.events); coverage.push(part.coverage); sources.push(part.source);
  }
  const supplied = supplementalEvidence(descriptor, machineSet, from, asOf);
  for (const event of supplied.events) events.push(event);
  for (const cell of supplied.coverage) coverage.push(cell);
  const observation = { schema: 'shift.agent-evidence.v1', projectId: descriptor.projectId,
    asOf, timezone: descriptor.timezone, machines, identities: identityRows(descriptor.identities, asOf),
    events, coverage, ...roleData(descriptor.roleSnapshot, asOf), scope: descriptor.scope };
  requireValue(observation.coverage.length <= 4096, 'OBSERVATION_OUTPUT_LIMIT',
    'The final normalized observation exceeds 4096 coverage rows; no rows were trimmed.');
  requireValue(bytes(observation) <= MAX_OUTPUT_BYTES, 'OBSERVATION_OUTPUT_LIMIT',
    'The final normalized observation exceeds one MiB; no final-size trimming was performed.');
  const assembly = { schema: 'shift.agent-observation-assembly.v1', runId: descriptor.runId,
    projectId: descriptor.projectId, asOf, from, descriptorDigest: usageDigest(descriptor),
    digestEncoding: 'usageDigest: SHA-256 of JSON.stringify(value) plus LF, UTF-8',
    cutoffEvidenceRef: descriptor.cutoffEvidenceRef, sources,
    limitations: [
      'Inputs are caller-supplied retained evidence; this function acquires no sources and grants no access.',
      'Declared source byte hashes, capture times and clock evidence are bindings, not physical or authenticated proof.',
      'Only supplied start_process records are normalized; partial retention and zero observed actions do not establish inactivity.',
      'Removed outputs differ from producer omissions; DC attempts do not become verified results.',
      'Normalizer omissions, counters and diagnostics are preserved; the final observation is never trimmed to fit.',
      'Display time zone never supplies a source offset. Missing clock applicability leaves local timestamps unknown.',
      'Supplied identities, supplemental proofs and role scope remain caller qualifications; conflicts are resolved by the census.',
      'Role snapshots and leases do not become agent actions; capture or storage host never supplies an actor machine.',
    ] };
  requireValue(bytes(assembly) <= MAX_INPUT_BYTES, 'OBSERVATION_OUTPUT_LIMIT',
    'Assembly metadata exceeds its bounded output budget.');
  requireValue(!containsCredential(observation) && !containsCredential(assembly) &&
    !sensitiveSourceRule(JSON.stringify(observation)) && !sensitiveSourceRule(JSON.stringify(assembly)),
  'OBSERVATION_SENSITIVE_DATA', 'A recognized credential signature is protected; no observation was returned.');
  return { observation, assembly };
}
