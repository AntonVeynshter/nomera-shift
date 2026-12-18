import { Buffer } from 'node:buffer';
import { ShiftError, fail, requireValue } from './errors.mjs';

export { ShiftError, fail, requireValue } from './errors.mjs';

function diagnosticPrefix(message, availableBytes) {
  let end = 0;
  let bytes = 0;
  for (const scalar of message) {
    const width = Buffer.byteLength(JSON.stringify(scalar), 'utf8') - 2;
    if (bytes + width > availableBytes) break;
    bytes += width;
    end += scalar.length;
  }
  return message.slice(0, end);
}

/** Return a bounded report; the original error and its result remain intact. */
export function safeDiagnostic(error, { maxBytes = 512 } = {}) {
  if (!Number.isInteger(maxBytes) || maxBytes < 128 || maxBytes > 2048) {
    throw new TypeError('Diagnostic maxBytes must be an integer from 128 through 2048.');
  }
  const domainError = error instanceof ShiftError;
  const knownError = error instanceof Error;
  const report = { code: domainError ? error.code : 'INTERNAL_ERROR', message: '' };
  const message = domainError ? String(error.message)
    : 'The operation failed. Diagnostic details are unavailable.';
  // Ordinary platform errors may carry an outcome confirmed before a later failure.
  // Keep their fixed message while projecting only the same bounded public facts.
  const facts = knownError ? error.details ?? {} : {};
  // Only established effect and identity fields are suitable for a public report.
  for (const key of ['operation', 'effect', 'retryable', 'committed', 'requestId', 'receiptId', 'runId']) {
    const value = facts[key] ?? (knownError ? error[key] : undefined);
    if (typeof value === 'string' || typeof value === 'boolean') report[key] = value;
  }
  const size = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
  if (size(report) > maxBytes) {
    const limited = { code: report.code, message: '', detailsOmitted: true };
    if (size(limited) > maxBytes) limited.code = 'DIAGNOSTIC_LIMIT';
    for (const key of ['effect', 'committed', 'retryable']) {
      if (Object.hasOwn(report, key) && size({ ...limited, [key]: report[key] }) <= maxBytes) {
        limited[key] = report[key];
      }
    }
    limited.message = diagnosticPrefix('The complete diagnostic exceeds the byte limit.', maxBytes - size(limited));
    return limited;
  }
  report.message = diagnosticPrefix(message, maxBytes - size(report));
  return report;
}

const INSTANT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|([+-])(\d{2}):(\d{2}))$/u;

export function parseUtcInstant(value) {
  if (typeof value !== 'string') {
    fail('UTC_INSTANT_INVALID', 'The instant must be an ISO string with an explicit UTC offset.');
  }
  const parts = INSTANT_PATTERN.exec(value);
  if (!parts || parts[0] !== value) {
    fail('UTC_INSTANT_INVALID', 'Use a four-digit date, whole seconds and at most three fractional digits.');
  }
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  const hour = Number(parts[4]);
  const minute = Number(parts[5]);
  const second = Number(parts[6]);
  const millisecond = Number((parts[7] ?? '').padEnd(3, '0'));
  const offsetHour = parts[8] === 'Z' ? 0 : Number(parts[10]);
  const offsetMinute = parts[8] === 'Z' ? 0 : Number(parts[11]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]
      || hour > 23 || minute > 59 || second > 59 || offsetHour > 23 || offsetMinute > 59) {
    fail('UTC_INSTANT_INVALID', 'The instant contains an impossible Gregorian date, time or UTC offset.');
  }
  const local = new Date(0);
  local.setUTCFullYear(year, month - 1, day);
  local.setUTCHours(hour, minute, second, millisecond);
  const offset = (offsetHour * 60 + offsetMinute) * 60000 * (parts[9] === '-' ? -1 : 1);
  const epochMs = local.getTime() - offset;
  const utc = new Date(epochMs);
  if (utc.getUTCFullYear() < 0 || utc.getUTCFullYear() > 9999) {
    fail('UTC_INSTANT_INVALID', 'The normalized UTC instant must retain a four-digit year.');
  }
  return { epochMs, iso: utc.toISOString() };
}

export function truncateUtf8(text, maxBytes) {
  requireValue(typeof text === 'string' && text.isWellFormed(),
    'UTF8_TEXT_INVALID', 'The text must be well-formed Unicode.');
  requireValue(Number.isSafeInteger(maxBytes) && maxBytes >= 0,
    'UTF8_LIMIT_INVALID', 'The UTF-8 byte cap must be a nonnegative safe integer.');
  let end = 0;
  let bytes = 0;
  for (const scalar of text) {
    const width = Buffer.byteLength(scalar, 'utf8');
    if (bytes + width > maxBytes) break;
    bytes += width;
    end += scalar.length;
  }
  return { text: text.slice(0, end), bytes, truncated: end !== text.length };
}

const RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export function isResourceId(value) {
  return typeof value === 'string' && RESOURCE_ID.exec(value)?.[0] === value;
}
