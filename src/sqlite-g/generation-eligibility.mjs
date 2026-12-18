// Pure evidence classification for the private bound-dispatcher collector.
// Classification alone does not authorize removal.
// No clock, process probe, I/O, scheduler, binding token or persistent cursor.
// The coordinator must obtain ESRCH, then issue fresh record reads under its
// retained exclusive bind before using a result for one namespace mutation.
import { PROTOCOL, isUuid, validateScope } from './protocol.mjs';

const validPid = value => Number.isSafeInteger(value) && value > 0;
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const keep = reason => Object.freeze({ status: 'preserve', reason });
const exactKeys = (value, expected) => {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every(key => Object.hasOwn(value, key));
};

const socketFields = ['dev', 'ino', 'ctimeNs', 'birthtimeNs'];
const canonicalDecimal = value => typeof value === 'string' && value.length > 0 &&
  !/[^0-9]/.test(value) && (value === '0' || value[0] !== '0');

export function isUnixSocketIdentity(value) {
  return isRecord(value) && exactKeys(value, socketFields) &&
    socketFields.every(key => canonicalDecimal(value[key])) &&
    value.ino !== '0' && value.ctimeNs !== '0';
}

export function sameUnixSocketIdentity(left, right) {
  return isUnixSocketIdentity(left) && isUnixSocketIdentity(right) &&
    socketFields.every(key => left[key] === right[key]);
}

function validateNamespace({ baseName, endpoint, scope }) {
  if (typeof baseName !== 'string' || !baseName || baseName === '.' || baseName === '..' ||
      /[\\/\0]/.test(baseName) || typeof endpoint !== 'string' || !endpoint || endpoint.includes('\0')) {
    throw new TypeError('Invalid private marker namespace');
  }
  validateScope(scope);
}

// Returns a filename classification only. A .next suffix is the predecessor,
// not the current generation token held inside that claim's JSON.
export function classifyMarkerName(baseName, name) {
  if (typeof baseName !== 'string' || !baseName || baseName === '.' || baseName === '..' || /[\\/\0]/.test(baseName) ||
      typeof name !== 'string' || /[\\/\0]/.test(name)) return null;
  if (name === baseName) return Object.freeze({ kind: 'claim', predecessorToken: null });
  const next = baseName + '.next-';
  if (name.startsWith(next)) {
    const predecessorToken = name.slice(next.length);
    return isUuid(predecessorToken) ? Object.freeze({ kind: 'claim', predecessorToken }) : null;
  }
  for (const kind of ['owner', 'candidate', 'bound']) {
    const prefix = baseName + '.' + kind + '-';
    if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
    const token = name.slice(prefix.length, -5);
    return isUuid(token) ? Object.freeze({ kind, token }) : null;
  }
  return null;
}

export function isGenerationRecord(snapshot, kind, token, namespace) {
  if (!snapshot || snapshot.state !== 'record' || snapshot.regular !== true ||
      !Number.isSafeInteger(snapshot.bytes) || snapshot.bytes < 1 || snapshot.bytes > 4096 ||
      !isRecord(snapshot.record)) return false;
  const classified = classifyMarkerName(namespace.baseName, snapshot.name);
  if (!classified || classified.kind !== kind || kind !== 'claim' && classified.token !== token) return false;
  const record = snapshot.record;
  const identity = ['protocol', 'endpoint', 'scope', 'token', kind === 'claim' ? 'launcherPid' : 'pid'];
  if (kind === 'bound') identity.push('socket');
  return exactKeys(record, identity) && (kind !== 'bound' || isUnixSocketIdentity(record.socket)) &&
    record.protocol === PROTOCOL &&
    record.endpoint === namespace.endpoint && record.scope === namespace.scope &&
    record.token === token && isUuid(record.token) &&
    validPid(kind === 'claim' ? record.launcherPid : record.pid);
}

function metadataState(snapshot, kind, token, namespace) {
  const expectedName = namespace.baseName + '.' + kind + '-' + token + '.json';
  if (!snapshot || snapshot.name !== expectedName) return 'unknown';
  if (snapshot.state === 'missing') return 'missing';
  return isGenerationRecord(snapshot, kind, token, namespace) ? 'record' : 'unknown';
}

// Snapshot: {name,state:'record',regular:true,bytes,record}, or {name,state:'missing'}.
// priorClaim is the initial record; claim is a new read issued after the death
// witness. Comparing their full identities is necessary, but cannot replace
// the coordinator's actual operation ordering and exclusive-bind custody.
// Every other state (unreadable/partial/nonregular/foreign) conservatively preserves.
//
// claim === null requires claimAbsence from a completed namespace scan AFTER the
// selected child evidence was obtained. A missing single path or partial scan is
// not that proof. This private descriptor is produced by the coordinator only.
//
// This is a plan for fresh evidence, never an unlink capability. The coordinator
// retains binding/lifecycle custody, revalidates the exact generation after
// ESRCH, and aborts on any changed identity or loss of binding.
export function classifyRetirementEvidence({
  namespace, current, token, claim, priorClaim = null, owner, candidate, bound, pidObservation, claimAbsence = null,
}) {
  validateNamespace(namespace);
  if (!current || !isUuid(current.token) || !validPid(current.pid) ||
      classifyMarkerName(namespace.baseName, current.claimName)?.kind !== 'claim' || !isUuid(token)) {
    throw new TypeError('Invalid private generation context');
  }
  if (token === current.token || claim?.name === current.claimName) return keep('current-generation');

  let claimName = null;
  let launcherPid = null;
  if (claim !== null) {
    if (!isGenerationRecord(claim, 'claim', token, namespace)) return keep('claim-unresolved');
    if (!isGenerationRecord(priorClaim, 'claim', token, namespace) || priorClaim.name !== claim.name ||
        ['protocol', 'endpoint', 'scope', 'token', 'launcherPid'].some(key => priorClaim.record[key] !== claim.record[key])) {
      return keep('claim-identity-changed');
    }
    const classification = classifyMarkerName(namespace.baseName, claim.name);
    if (classification.predecessorToken === token) return keep('self-referencing-claim');
    claimName = claim.name;
    launcherPid = claim.record.launcherPid;
  } else if (!claimAbsence || claimAbsence.kind !== 'complete-namespace-absence' ||
      claimAbsence.baseName !== namespace.baseName || claimAbsence.endpoint !== namespace.endpoint ||
      claimAbsence.scope !== namespace.scope || claimAbsence.token !== token) {
    return keep('claim-coverage-incomplete');
  }

  const published = [];
  for (const [kind, snapshot] of [['bound', bound], ['candidate', candidate], ['owner', owner]]) {
    const state = metadataState(snapshot, kind, token, namespace);
    if (state === 'unknown') return keep('child-record-unresolved');
    if (state === 'record') published.push(snapshot);
  }
  if (!published.length) {
    return claimName === null ? Object.freeze({ status: 'nothing-to-remove' }) : keep('child-not-published');
  }

  const childPid = published[0].record.pid;
  if (published.some(snapshot => snapshot.record.pid !== childPid)) return keep('child-record-contradiction');
  if (childPid === current.pid) return keep('current-process');
  if (!pidObservation || pidObservation.pid !== childPid || pidObservation.state !== 'dead') {
    return keep('child-death-unconfirmed');
  }

  // Bound evidence retires before the early child identity records.
  const metadataNames = published.map(snapshot => snapshot.name);
  return Object.freeze({
    status: 'candidate',
    token, childPid, launcherPid,
    claimName,
    mode: claimName === null ? 'orphan-metadata' : 'claim-before-metadata',
    metadataNames: Object.freeze(metadataNames),
    lateCandidateMayAppear: candidate.state === 'missing',
    // A live creator is permitted after a real child is proved dead. It cannot
    // rewrite CLAIM; a late candidate write still needs a future namespace pass.
    launcherDeathRequired: false,
  });
}
