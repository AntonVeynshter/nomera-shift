// Source-only private recovery candidate. Exact ticket bytes bind the original deadline.
// Admission alone supplies authority captured from its actual Worker exit event
// and its own native-terminal boundary. This helper does not authenticate callers.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { STATE } from './control.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEADER_WORDS = 2, PAYLOAD_BYTES = 4096;
const PHASE = Object.freeze({
  UNUSED: 0, ENROLLING: 1, SEALED: 2, UNLINK_PENDING: 3,
  RELEASED: 4, UNKNOWN: 5, RECOVERING: 6, RECOVERED: 7,
});
const TOTAL_BYTES = HEADER_WORDS * Int32Array.BYTES_PER_ELEMENT + PAYLOAD_BYTES;

function failure(message) {
  return Object.assign(new Error(message), { code: 'G_TICKET_CUSTODY' });
}
function views(capsule) {
  if (!(capsule instanceof SharedArrayBuffer) || capsule.byteLength !== TOTAL_BYTES)
    throw failure('Invalid private ticket-custody capsule.');
  return { header: new Int32Array(capsule, 0, HEADER_WORDS),
    payload: new Uint8Array(capsule, HEADER_WORDS * Int32Array.BYTES_PER_ELEMENT) };
}
function identity(stat) {
  return [stat.dev, stat.ino, stat.birthtimeNs].map(String).join(':');
}
function summary(error) {
  return { code: error?.code ?? null, message: String(error?.message ?? error) };
}
function finish(capsule, phase) { Atomics.store(views(capsule).header, 0, phase); }

export function createTicketCustody() { return new SharedArrayBuffer(TOTAL_BYTES); }
export function validateTicketCustody(capsule) { if (capsule !== undefined) views(capsule); }
export function beginTicketCustody(capsule) {
  if (capsule === undefined) return;
  if (Atomics.compareExchange(views(capsule).header, 0, PHASE.UNUSED, PHASE.ENROLLING) !== PHASE.UNUSED)
    throw failure('A custody capsule cannot be reused for another enrollment.');
}
export function sealTicketCustody(capsule, record) {
  if (capsule === undefined) return;
  const { header, payload } = views(capsule);
  if (Atomics.load(header, 0) !== PHASE.ENROLLING) throw failure('Custody enrollment phase changed.');
  const bytes = Buffer.from(JSON.stringify(record), 'utf8');
  if (bytes.length > PAYLOAD_BYTES) throw failure('Private ticket custody exceeds its bounded capsule.');
  payload.set(bytes);
  Atomics.store(header, 1, bytes.length);
  // The immutable payload is authoritative only after the write AND handle close.
  Atomics.store(header, 0, PHASE.SEALED);
}
export function beginTicketRemoval(capsule) {
  if (capsule === undefined) return;
  const header = views(capsule).header, phase = Atomics.load(header, 0);
  if (![PHASE.ENROLLING, PHASE.SEALED].includes(phase))
    throw failure('Ticket removal has no exclusive local custody.');
  // Publish BEFORE invoking unlink. Worker exit does not prove an async unlink
  // request has completed; recovery must never compete with that pending call.
  Atomics.store(header, 0, PHASE.UNLINK_PENDING);
  return phase;
}
// Only a settled, retryable unlink rejection permits restoring local custody.
// A Worker exit while unlink is still pending never reaches this transition.
export function restoreTicketCustody(capsule, previousPhase) {
  if (capsule === undefined) return;
  if (![PHASE.ENROLLING, PHASE.SEALED].includes(previousPhase))
    throw failure('Ticket removal has no previous local custody.');
  if (Atomics.compareExchange(views(capsule).header, 0, PHASE.UNLINK_PENDING, previousPhase)
      !== PHASE.UNLINK_PENDING)
    throw failure('Ticket removal custody changed before its failure settled.');
}
export function finishTicketCustody(capsule, outcome) {
  if (capsule === undefined) return;
  finish(capsule, outcome?.released === true ? PHASE.RELEASED : PHASE.UNKNOWN);
}
function permitted(authority, expected) {
  if (authority?.workerExitObserved !== true || authority.operationId !== expected.operation
      || typeof authority.callerGranted !== 'boolean') return false;
  const preCaller = !authority.callerGranted
    && [STATE.CANCELLED, STATE.FAILED].includes(authority.state);
  const terminal = authority.state === STATE.TERMINAL
    && authority.nativeTerminal?.writerReleased === true
    && ['committed', 'not-committed', 'uncertain'].includes(authority.nativeTerminal.effect);
  return preCaller || terminal;
}
function exactRecord(capsule, expected) {
  const { header, payload } = views(capsule), length = Atomics.load(header, 1);
  if (length < 1 || length > PAYLOAD_BYTES) throw failure('Unpublished ticket custody.');
  const value = JSON.parse(Buffer.from(payload.subarray(0, length)).toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || Object.keys(value).sort().join(',') !== 'directoryIdentity,fileIdentity,name,text')
    throw failure('Unexpected ticket-custody fields.');
  const name = /^([1-9][0-9]*)-([1-9][0-9]*)$/.exec(value.name);
  if (!name || Number(name[2]) !== expected.pid || !Number.isSafeInteger(Number(name[2]))
      || name[2] !== String(expected.pid)) throw failure('Ticket PID/name differs from this live process.');
  for (const field of ['directoryIdentity', 'fileIdentity']) {
    if (typeof value[field] !== 'string' || !/^[0-9]+:[0-9]+:-?[0-9]+$/.test(value[field]))
      throw failure('Invalid captured filesystem identity.');
  }
  const deadlineNs = typeof expected.deadlineNs === 'bigint'
    ? expected.deadlineNs.toString() : expected.deadlineNs;
  if (typeof deadlineNs !== 'string' || !/^[1-9][0-9]{0,29}$/.test(deadlineNs))
    throw failure('The original ticket deadline is required for exact recovery.');
  const text = JSON.stringify({ protocol: 'shift-d-ticket/1', sequence: name[1], pid: expected.pid,
    generation: expected.generation, operation: expected.operation, owner: expected.owner, deadlineNs }) + '\n';
  if (value.text !== text) throw failure('Ticket body differs from the exact parent-owned operation.');
  return value;
}
async function directoryMatches(directory, expectedIdentity) {
  const stat = await fsp.lstat(directory, { bigint: true });
  return stat.isDirectory() && !stat.isSymbolicLink() && identity(stat) === expectedIdentity;
}
async function inspect(file) {
  const before = await fsp.lstat(file, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink() || before.size > 4096n) return null;
  const text = await fsp.readFile(file, 'utf8');
  const after = await fsp.lstat(file, { bigint: true });
  if (!after.isFile() || after.isSymbolicLink() || identity(before) !== identity(after)
      || before.size !== after.size || before.mtimeNs !== after.mtimeNs) return null;
  return { identity: identity(after), text };
}

/** Private one-shot cleanup, never a new admission, DB result or global settlement. */
export async function recoverTicketCustody({ capsule, directory, expected, authority }) {
  const base = { operationId: expected?.operation ?? null, recovered: false, released: false,
    removed: false, absent: false, ticket: null, workerExitObserved: authority?.workerExitObserved === true };
  const result = (status, fields = {}) => Object.freeze({ ...base, status, ...fields });
  if (!expected || expected.pid !== process.pid || !UUID.test(expected.generation)
      || !UUID.test(expected.operation) || !UUID.test(expected.owner) || !permitted(authority, expected))
    return result('recovery-not-authorized');
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.includes('\0'))
    return result('invalid-directory');
  directory = path.resolve(directory);
  let header, phase, record;
  try {
    header = views(capsule).header;
    phase = Atomics.load(header, 0);
    if (phase === PHASE.UNUSED) return result('not-enrolled', { released: true, absent: true });
    if (phase === PHASE.RELEASED || phase === PHASE.RECOVERED)
      return result('previously-released', { released: true });
    if (phase !== PHASE.SEALED)
      return result('custody-unconfirmed', { phase });
    record = exactRecord(capsule, expected);
    base.ticket = record.name;
    if (Atomics.compareExchange(header, 0, PHASE.SEALED, PHASE.RECOVERING) !== PHASE.SEALED)
      return result('custody-changed');
  } catch (error) { return result('invalid-custody', { error: summary(error) }); }

  try {
    if (!await directoryMatches(directory, record.directoryIdentity)) {
      finish(capsule, PHASE.UNKNOWN); return result('directory-ownership-mismatch');
    }
    const file = path.join(directory, record.name);
    let first;
    try { first = await inspect(file); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // Absence alone is safe only in the same captured directory generation.
      if (!await directoryMatches(directory, record.directoryIdentity)) throw failure('Queue generation changed.');
      finish(capsule, PHASE.RECOVERED);
      return result('absent', { recovered: true, released: true, absent: true });
    }
    if (!first || first.identity !== record.fileIdentity || first.text !== record.text) {
      finish(capsule, PHASE.UNKNOWN); return result('ticket-ownership-mismatch');
    }
    if (!await directoryMatches(directory, record.directoryIdentity)) throw failure('Queue generation changed.');
    const second = await inspect(file);
    if (!second || second.identity !== record.fileIdentity || second.text !== record.text) {
      finish(capsule, PHASE.UNKNOWN); return result('ticket-ownership-mismatch');
    }
    // The dead original Worker had no unlink in flight (SEALED). Only this
    // exact file is removed, once; no directory enumeration or same-PID sweep.
    try { await fsp.unlink(file); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      finish(capsule, PHASE.RECOVERED);
      return result('absent', { recovered: true, released: true, absent: true });
    }
    finish(capsule, PHASE.RECOVERED);
    return result('removed', { recovered: true, released: true, removed: true });
  } catch (error) {
    finish(capsule, PHASE.UNKNOWN);
    return result('recovery-failed', { error: summary(error) });
  }
}
