import { createHash } from 'node:crypto';

const MAX_BYTES = 1024 * 1024;
const MAX_RECORDS = 100000;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/u;
const HASH = /^[a-f0-9]{64}$/u;
const OBSERVATION_KEYS = new Set(['schemaVersion', 'digest', 'projectId', 'taskIds', 'attemptIds', 'recordIdsDigest', 'recordValuesDigest', 'totalsDigest',
  'minTimestamp', 'maxTimestamp', 'records', 'partialRecords', 'unknownTimeRecords', 'unassignedAttemptRecords', 'aggregateRecords', 'sourceSnapshots']);
const RECEIPT_KEYS = new Set(['schemaVersion', 'id', 'projectId', 'taskId', 'variant', 'reportObservationDigest',
  'sourceSnapshots', 'attemptIds', 'openedAt', 'closedAt', 'observer', 'outcome', 'scopeDeclaration', 'scopeEvidenceRef']);
const ASSUMPTIONS = Object.freeze([
  'EXTERNAL_COMPLETENESS_DECLARED_NOT_PROVEN',
  'WORKLOAD_EQUALITY_DECLARED_NOT_PROVEN',
  'OBSERVER_AND_EVIDENCE_NOT_INDEPENDENTLY_AUTHENTICATED',
]);
const plain = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const identifier = value => typeof value === 'string' && ID.test(value);
const text = (value, max = 256) => typeof value === 'string' && value.length > 0 && value.length <= max &&
  value.trim().length > 0 && !/[\u0000-\u001f\u007f]/u.test(value);
const integer = (value, max = MAX_RECORDS) => Number.isSafeInteger(value) && value >= 0 && value <= max;
const fields = (value, allowed) => plain(value) && Object.keys(value).every(key => allowed.has(key));

// Deterministic JSON with explicit resource limits. Object keys are sorted;
// array order remains significant and is separately required to be a sorted set.
function canonicalJson(value) {
  let encodedBytes = 0, nodes = 0;
  const active = new Set();
  const consume = string => {
    encodedBytes += Buffer.byteLength(string, 'utf8');
    if (encodedBytes > MAX_BYTES) throw new TypeError('Capture metadata exceeds its byte bound.');
    return string;
  };
  const encode = (item, depth) => {
    if (++nodes > 262144 || depth > 16) throw new TypeError('Capture metadata exceeds its structural bound.');
    if (item === null) return consume('null');
    if (typeof item === 'string') {
      if (item.length > MAX_BYTES) throw new TypeError('Capture text exceeds its bound.');
      return consume(JSON.stringify(item));
    }
    if (typeof item === 'boolean') return consume(String(item));
    if (typeof item === 'number' && Number.isFinite(item)) return consume(JSON.stringify(item));
    if (!Array.isArray(item) && !plain(item)) throw new TypeError('Capture metadata must use JSON values.');
    if (active.has(item)) throw new TypeError('Capture metadata must not contain cycles.');
    active.add(item);
    let encoded;
    if (Array.isArray(item)) {
      if (item.length > MAX_RECORDS || Object.keys(item).length !== item.length || Object.getOwnPropertySymbols(item).length)
        throw new TypeError('Capture arrays require bounded explicit JSON elements.');
      consume('[' + ']');
      encoded = '[' + Array.from({ length: item.length }, (_, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(item, String(index));
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new TypeError('Capture array holes and accessors are not JSON data.');
        return (index ? consume(',') : '') + encode(descriptor.value, depth + 1);
      }).join('') + ']';
    } else {
      const keys = Object.keys(item).sort();
      if (keys.length > 128 || Object.getOwnPropertySymbols(item).length) throw new TypeError('Capture object exceeds its bound.');
      consume('{' + '}');
      encoded = '{' + keys.map((key, index) => {
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new TypeError('Capture accessors are not JSON data.');
        return (index ? consume(',') : '') + consume(JSON.stringify(key) + ':') + encode(descriptor.value, depth + 1);
      }).join('') + '}';
    }
    active.delete(item);
    return encoded;
  };
  return encode(value, 0);
}

/** Hash every observation field except its top-level digest; performs no I/O. */
export function usageObservationDigest(observation) {
  if (!plain(observation)) throw new TypeError('An observation object is required.');
  const payload = Object.create(null);
  for (const key of Object.keys(observation)) {
    if (key === 'digest') continue;
    const descriptor = Object.getOwnPropertyDescriptor(observation, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) throw new TypeError('Observation accessors are not JSON data.');
    payload[key] = descriptor.value;
  }
  if (Object.getOwnPropertySymbols(observation).length) throw new TypeError('Observation symbols are not JSON data.');
  return createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

function sortedIds(value, { min = 1, max = MAX_RECORDS } = {}) {
  return Array.isArray(value) && value.length >= min && value.length <= max &&
    value.every((id, index) => identifier(id) && (index === 0 || value[index - 1] < id));
}
function snapshots(value) {
  return Array.isArray(value) && value.length >= 1 && value.length <= 128 && value.every((source, index) =>
    fields(source, new Set(['id', 'sha256', 'observedBytes'])) && identifier(source.id) && HASH.test(source.sha256 || '') &&
    integer(source.observedBytes, Number.MAX_SAFE_INTEGER) && (index === 0 || value[index - 1].id < source.id));
}
function sameSnapshots(left, right) {
  return left.length === right.length && left.every((source, index) => source.id === right[index].id &&
    source.sha256 === right[index].sha256 && source.observedBytes === right[index].observedBytes);
}
const sameIds = (left, right) => left.length === right.length && left.every((id, index) => id === right[index]);

// Explicit timezone and at most milliseconds: no invisible rounding of finer
// timestamp precision, rollover dates, local-time assumptions or leap seconds.
function clock(value) {
  if (typeof value !== 'string' || value.length > 35) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/u.exec(value);
  if (!match) return null;
  const [, yearText, monthText, dayText, hourText, minuteText, secondText, , zone] = match;
  const [year, month, day, hour, minute, second] = [yearText, monthText, dayText, hourText, minuteText, secondText].map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1] || hour > 23 || minute > 59 || second > 59) return null;
  if (zone !== 'Z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59)) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Validate a closed capture's internal binding, not external exhaustiveness.
 * No receipt, observer declaration or source hash proves that unobserved model
 * calls did not occur, or that two workloads were equivalent.
 */
export function verifyUsageCapture(report, receipt, { side, outcome } = {}) {
  const reasons = new Set();
  const issue = code => reasons.add(code);
  const finish = () => ({ valid: reasons.size === 0, reasonCodes: [...reasons].sort(),
    basis: 'internally-consistent-bound-capture', assumptions: [...ASSUMPTIONS] });
  if (!plain(report)) { issue('REPORT_REQUIRED'); return finish(); }
  if (!plain(receipt)) { issue('RECEIPT_REQUIRED'); return finish(); }
  const observation = report.observation;
  if (!plain(observation)) { issue('OBSERVATION_REQUIRED'); return finish(); }
  try { canonicalJson(receipt); canonicalJson(observation); }
  catch { issue('CAPTURE_DATA_BOUNDS_INVALID'); return finish(); }
  if (!fields(receipt, RECEIPT_KEYS) || receipt.schemaVersion !== 1 || !identifier(receipt.id) ||
    !identifier(receipt.projectId) || !identifier(receipt.taskId)) issue('RECEIPT_SCHEMA_INVALID');
  if (!fields(observation, OBSERVATION_KEYS) || (observation.schemaVersion !== undefined && observation.schemaVersion !== 1) ||
    !identifier(observation.projectId)) issue('OBSERVATION_SCHEMA_INVALID');
  if (!['baseline', 'shift'].includes(side)) issue('SIDE_REQUIRED');
  if (!['baseline', 'shift'].includes(receipt.variant) || receipt.variant !== side) issue('VARIANT_MISMATCH');
  if (!identifier(report.projectId) || report.projectId !== receipt.projectId || observation.projectId !== receipt.projectId)
    issue('PROJECT_MISMATCH');
  if (!fields(report.filters, new Set(['taskId'])) || report.filters.taskId !== receipt.taskId ||
    !sortedIds(observation.taskIds, { max: 1 }) || observation.taskIds[0] !== receipt.taskId) issue('TASK_SCOPE_MISMATCH');
  if (!HASH.test(observation.recordIdsDigest || '')) issue('RECORD_ID_DIGEST_INVALID');
  // Selected record values are bound by their digest; raw records are not
  // available here for independent re-observation. Aggregate totals are.
  if (!HASH.test(observation.recordValuesDigest || '')) issue('RECORD_VALUES_DIGEST_INVALID');
  if (!HASH.test(observation.totalsDigest || '')) issue('TOTALS_DIGEST_INVALID');
  else {
    try {
      if (!plain(report.totals) || observation.totalsDigest !== usageObservationDigest({ totals: report.totals }))
        issue('TOTALS_BINDING_MISMATCH');
    } catch { issue('TOTALS_BINDING_MISMATCH'); }
  }
  try {
    if (!HASH.test(observation.digest || '') || observation.digest !== usageObservationDigest(observation)) issue('OBSERVATION_DIGEST_INVALID');
  } catch { issue('OBSERVATION_DIGEST_INVALID'); }
  if (!HASH.test(receipt.reportObservationDigest || '') || receipt.reportObservationDigest !== observation.digest)
    issue('OBSERVATION_BINDING_MISMATCH');
  const observedSources = snapshots(observation.sourceSnapshots), receiptSources = snapshots(receipt.sourceSnapshots);
  if (!observedSources || !receiptSources) issue('SOURCE_SNAPSHOTS_INVALID');
  else if (!sameSnapshots(observation.sourceSnapshots, receipt.sourceSnapshots)) issue('SOURCE_SNAPSHOTS_MISMATCH');
  const observedAttempts = sortedIds(observation.attemptIds), receiptAttempts = sortedIds(receipt.attemptIds);
  if (!observedAttempts || !receiptAttempts) issue('ATTEMPT_IDS_INVALID');
  else if (!sameIds(observation.attemptIds, receipt.attemptIds)) issue('ATTEMPT_IDS_MISMATCH');
  if (!integer(observation.records) || observation.records === 0 ||
    (observedAttempts && observation.attemptIds.length > observation.records)) issue('EMPTY_OR_INVALID_CAPTURE');
  if (report.records !== observation.records) issue('REPORT_COUNT_MISMATCH');
  for (const [field, reason] of [['partialRecords', 'PARTIAL_RECORDS_PRESENT'], ['unknownTimeRecords', 'UNKNOWN_TIME_RECORDS_PRESENT'],
    ['unassignedAttemptRecords', 'UNASSIGNED_ATTEMPT_RECORDS_PRESENT'], ['aggregateRecords', 'AGGREGATE_RECORDS_UNSUPPORTED']]) {
    if (observation[field] !== 0) issue(reason);
  }
  if (!plain(report.coverage) || report.coverage.complete !== true) issue('COVERAGE_INCOMPLETE');
  if (report.coverage?.conflicts !== 0 || report.coverage?.excludedRecords !== 0) issue('CONFLICTING_OR_EXCLUDED_RECORDS');
  if (report.coverage?.aggregateRecords !== undefined && report.coverage.aggregateRecords !== observation.aggregateRecords)
    issue('REPORT_COUNT_MISMATCH');
  if (report.coverage?.unknownTimeRecords !== undefined && report.coverage.unknownTimeRecords !== observation.unknownTimeRecords)
    issue('REPORT_COUNT_MISMATCH');
  const opened = clock(receipt.openedAt), closed = clock(receipt.closedAt), min = clock(observation.minTimestamp), max = clock(observation.maxTimestamp);
  if ([opened, closed, min, max].some(value => value === null) || opened > closed || min > max) issue('TIME_RANGE_INVALID');
  else if (min < opened || max > closed) issue('RECORD_TIME_OUTSIDE_CAPTURE');
  if (!fields(receipt.observer, new Set(['name', 'version', 'scope'])) || !text(receipt.observer?.name, 128) ||
    !text(receipt.observer?.version, 64) || !text(receipt.observer?.scope)) issue('OBSERVER_PROVENANCE_INVALID');
  if (receipt.scopeDeclaration !== 'all-recorded-attempts-in-closed-scope') issue('SCOPE_DECLARATION_REQUIRED');
  if (!text(receipt.scopeEvidenceRef, 512)) issue('SCOPE_EVIDENCE_REQUIRED');
  const actualRef = outcome?.verificationRef === undefined && typeof outcome?.evidence === 'string' ? outcome.evidence : outcome?.verificationRef;
  if (!plain(outcome) || outcome.authority !== 'shift-task-store' || outcome.accepted !== true ||
    !identifier(outcome.taskId) || !identifier(outcome.snapshotId) || !identifier(actualRef)) issue('AUTHORITATIVE_ACCEPTED_OUTCOME_REQUIRED');
  if (!fields(receipt.outcome, new Set(['taskId', 'snapshotId', 'verificationRef'])) ||
    !identifier(receipt.outcome?.taskId) || !identifier(receipt.outcome?.snapshotId) || !identifier(receipt.outcome?.verificationRef) ||
    receipt.outcome.taskId !== receipt.taskId || outcome?.taskId !== receipt.taskId ||
    receipt.outcome.snapshotId !== outcome?.snapshotId || receipt.outcome.verificationRef !== actualRef) issue('OUTCOME_BINDING_MISMATCH');
  return finish();
}
