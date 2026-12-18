import { requireValue } from './errors.mjs';

const HASH = /^[a-f0-9]{64}$/;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const own = (value, key) => Object.getOwnPropertyDescriptor(value, key)?.value;
const valid = condition => requireValue(condition, 'FILE_STATE_FACT_INVALID',
  'File-state comparison requires valid observed and expected facts.');

function fact(value, observation = false) {
  valid(object(value));
  const kind = own(value, 'kind');
  if (observation && (kind === 'unavailable' || kind === 'changed')) return { kind };
  if (kind === 'absent') {
    valid(!Object.hasOwn(value, 'bytes') && !Object.hasOwn(value, 'sha256'));
    return { kind };
  }
  const bytes = own(value, 'bytes'), sha256 = own(value, 'sha256');
  valid(kind === 'file' && Number.isSafeInteger(bytes) && bytes >= 0 &&
    typeof sha256 === 'string' && HASH.test(sha256));
  return { kind, bytes, sha256 };
}

function matches(observed, expected) {
  return observed.kind === expected.kind && (observed.kind === 'absent' ||
    observed.bytes === expected.bytes && observed.sha256 === expected.sha256);
}

// Pure comparison of caller-supplied facts, with no IO or permission change.
// A byte match does not attribute a file to a run or prove a terminal result.
// Unchanged files can match both pins; absent and zero-byte files are distinct.
export function compareObservedFileState(observed, expected) {
  valid(object(expected));
  const before = fact(own(expected, 'before')), desired = fact(own(expected, 'desired'));
  const actual = fact(observed, true);
  const known = actual.kind === 'file' || actual.kind === 'absent';
  return { observedKind: actual.kind,
    desiredMatches: known ? matches(actual, desired) : null,
    preimageMatches: known ? matches(actual, before) : null };
}
