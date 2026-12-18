import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import { PROTOCOL } from '../../src/sqlite-g/protocol.mjs';

export function selectLoadScenario(mode, scenario = process.env.NOMERA_SHIFT_SQLITE_LOAD_SCENARIO ?? 'normal') {
  if (!['normal', 'kill-dispatcher', 'mixed'].includes(scenario)) {
    throw new TypeError('NOMERA_SHIFT_SQLITE_LOAD_SCENARIO must be normal, kill-dispatcher or mixed');
  }
  if (scenario !== 'normal' && mode !== 'g') {
    throw new TypeError('The fault and mixed load scenarios require NOMERA_SHIFT_SQLITE_LOAD_ADMISSION=g');
  }
  return scenario;
}

// The namespace belongs to this one disposable load fixture. Capture the actual
// published child PID after setup, then kill that same generation once midway
// through the bulk. Normal launcher recovery remains enabled.
export async function prepareDispatcherKill(admission, clientPids) {
  assert.equal(admission.mode, 'g');
  const { markerPath, endpoint, scope } = admission.writeAdmission.transport;
  const markerText = await readFile(markerPath, 'utf8');
  const marker = JSON.parse(markerText);
  assert.match(marker.token, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.equal(marker.protocol, PROTOCOL);
  assert.equal(marker.endpoint, endpoint);
  assert.equal(marker.scope, scope);
  const ownerPath = markerPath + '.owner-' + marker.token + '.json';
  const ownerText = await readFile(ownerPath, 'utf8');
  const owner = JSON.parse(ownerText);
  assert.equal(owner.protocol, PROTOCOL);
  assert.equal(owner.endpoint, endpoint);
  assert.equal(owner.scope, scope);
  assert.equal(owner.token, marker.token);
  assert.ok(Number.isSafeInteger(owner.pid) && owner.pid > 0);
  assert.notEqual(owner.pid, process.pid, 'The fixture parent is not its dispatcher.');
  assert.ok(!clientPids.includes(owner.pid), 'A workload client is not its dispatcher.');
  process.kill(owner.pid, 0);
  let attempted = false;
  return () => {
    assert.equal(attempted, false, 'Only one dispatcher kill is allowed in this original run.');
    attempted = true;
    assert.equal(readFileSync(markerPath, 'utf8'), markerText, 'The captured launch generation changed before the fault.');
    assert.equal(readFileSync(ownerPath, 'utf8'), ownerText, 'The captured dispatcher owner changed before the fault.');
    process.kill(owner.pid, 0);
    const signalBeforeNs = process.hrtime.bigint().toString();
    assert.equal(process.kill(owner.pid, 'SIGKILL'), true);
    const signalAfterNs = process.hrtime.bigint().toString();
    return { signalBeforeNs, signalAfterNs, pid: owner.pid, token: owner.token, endpoint, scope,
      signal: 'SIGKILL', signalledAt: new Date().toISOString(), ownerPath };
  };
}

const GRANTED = '    request.callerGranted = true;';
const SNAPSHOT = '      operationId: request.operationId, route: routeName(Atomics.load(view, CELL.ROUTE)),';
const CLOCKED_GRANT = '    request.__loadGrantNs = process.hrtime.bigint().toString();\n' + GRANTED;
const CLOCKED_SNAPSHOT = SNAPSHOT + '\n      loadGrantedNs: request.__loadGrantNs ?? null,';
const sha256 = value => createHash('sha256').update(value).digest('hex');

// Test-only source observation at the caller's actual grant boundary, before
// any caller SQL. An old COMMIT followed by slow cleanup cannot move this clock.
export function instrumentLoadAdmissionClock(source) {
  assert.equal(typeof source, 'string');
  assert.equal(source.includes('__loadGrantNs'), false, 'Admission clock already installed.');
  assert.equal(source.split(GRANTED).length, 2, 'Require the exact sole caller-grant boundary.');
  assert.equal(source.split(SNAPSHOT).length, 2, 'Require the exact per-request settlement snapshot.');
  const transformed = source.replace(GRANTED, CLOCKED_GRANT).replace(SNAPSHOT, CLOCKED_SNAPSHOT);
  assert.equal(transformed.replace(CLOCKED_GRANT, GRANTED).replace(CLOCKED_SNAPSHOT, SNAPSHOT), source);
  return { source: transformed, proof: { sourceSha256: sha256(source),
    instrumentedSha256: sha256(transformed), boundary: 'request.callerGranted/pre-SQL',
    clock: 'process.hrtime.bigint' } };
}

export function observeLoadAdmissionClock(moduleURL, { enabled = false } = {}) {
  if (!enabled) return { finish: () => null, cancel() {} };
  let count = 0, proof = null;
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url !== moduleURL) return result;
      assert.equal(result.format, 'module');
      assert.equal(++count, 1, 'The exact admission module must be observed only once.');
      const original = typeof result.source === 'string'
        ? result.source : new TextDecoder().decode(result.source);
      const transformed = instrumentLoadAdmissionClock(original);
      proof = { ...transformed.proof, moduleURL };
      return { ...result, source: transformed.source };
    },
  });
  return {
    finish() {
      hooks.deregister();
      assert.equal(count, 1, 'The load must observe the exact uncached admission source.');
      return Object.freeze(proof);
    },
    cancel() { hooks.deregister(); },
  };
}

export function grantAfterKill(grantedNs, signal) {
  assert.match(grantedNs, /^[1-9][0-9]*$/, 'A real admission grant clock is required.');
  assert.match(signal.signalBeforeNs, /^[1-9][0-9]*$/);
  assert.match(signal.signalAfterNs, /^[1-9][0-9]*$/);
  assert.ok(BigInt(signal.signalBeforeNs) <= BigInt(signal.signalAfterNs));
  return BigInt(grantedNs) > BigInt(signal.signalAfterNs);
}


const TELEMETRY_GETTER = '__readLoadGTelemetryV1';
const TELEMETRY_PREFIX = [
  "const __loadGTelemetryV1 = { channelUnresponsiveReports: 0, fallbackStarts: 0, grants: { G: 0, D: 0, 'G+D': 0, unknown: 0 } };",
  'export function __readLoadGTelemetryV1() {',
  '  return { version: 1, producer: process.pid, channelUnresponsiveReports: __loadGTelemetryV1.channelUnresponsiveReports,',
  '    fallbackStarts: __loadGTelemetryV1.fallbackStarts, grants: { ...__loadGTelemetryV1.grants } };',
  '}',
  '',
].join('\n');
const DIAGNOSTIC = "        if (message?.type === 'diagnostic') lastDiagnostic = message;";
const COUNTED_DIAGNOSTIC = [
  "        if (message?.type === 'diagnostic') {",
  "          if (message.phase === 'channel-unresponsive') __loadGTelemetryV1.channelUnresponsiveReports++;",
  "          if (message.phase === 'fallback-started') __loadGTelemetryV1.fallbackStarts++;",
  '          lastDiagnostic = message;',
  '        }',
].join('\n');
const COUNTED_GRANT = [
  '    const __loadGrantRouteV1 = routeName(Atomics.load(request.view, CELL.ROUTE));',
  "    __loadGTelemetryV1.grants[Object.hasOwn(__loadGTelemetryV1.grants, __loadGrantRouteV1) ? __loadGrantRouteV1 : 'unknown']++;",
  GRANTED,
].join('\n');

// Observe the existing sole diagnostic consumer and actual successful grants.
// No second port reader, SQL, timer, request or production file is introduced.
export function instrumentLoadAdmissionTelemetry(source) {
  assert.equal(typeof source, 'string');
  assert.equal(source.includes('__loadGTelemetryV1'), false, 'Admission telemetry already installed.');
  assert.equal(source.split(DIAGNOSTIC).length, 2, 'Require the exact sole diagnostic consumer.');
  assert.equal(source.split(GRANTED).length, 2, 'Require the exact sole successful caller grant.');
  const transformed = TELEMETRY_PREFIX + source.replace(DIAGNOSTIC, COUNTED_DIAGNOSTIC).replace(GRANTED, COUNTED_GRANT);
  assert.equal(transformed.slice(TELEMETRY_PREFIX.length).replace(COUNTED_DIAGNOSTIC, DIAGNOSTIC)
    .replace(COUNTED_GRANT, GRANTED), source, 'Preserve every other source byte.');
  return { source: transformed, proof: { version: 1, sourceSha256: sha256(source),
    instrumentedSha256: sha256(transformed), boundaries: 'existing diagnostic consumer; callerGranted/pre-SQL' } };
}

export function observeLoadAdmissionTelemetry(moduleURL) {
  const workerSource = readFileSync(new URL('./worker.mjs', moduleURL), 'utf8');
  assert.equal((workerSource.match(/report\(request, ['"]fallback-started['"]\);/g) ?? []).length, 1,
    'Missing or ambiguous actual fallback-started producer; a count would be unavailable, not zero.');
  const workerSha256 = sha256(workerSource);
  let loads = 0, proof, reader;
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url !== moduleURL) return result;
      assert.equal(result.format, 'module');
      assert.equal(++loads, 1, 'The exact admission module must be observed once.');
      const original = typeof result.source === 'string'
        ? result.source : new TextDecoder().decode(result.source);
      const transformed = instrumentLoadAdmissionTelemetry(original);
      proof = { ...transformed.proof, moduleURL, workerSha256 };
      return { ...result, source: transformed.source };
    },
  });
  return {
    async finish() {
      try {
        assert.equal(loads, 1, 'Missing admission telemetry is unavailable, not zero.');
        const module = await import(moduleURL);
        assert.equal(typeof module[TELEMETRY_GETTER], 'function');
        reader = module[TELEMETRY_GETTER];
        retainLoadAdmissionTelemetry(null, reader(), process.pid);
        return Object.freeze(proof);
      } finally { hooks.deregister(); }
    },
    snapshot() {
      assert.equal(typeof reader, 'function', 'Admission telemetry was not installed.');
      return reader();
    },
    cancel() { hooks.deregister(); },
  };
}

// Keep the latest cumulative value for each producer. Repeated IPC snapshots
// must never count the same report/grant twice, and missing data is not zero.
export function retainLoadAdmissionTelemetry(previous, snapshot, producer) {
  assert.ok(snapshot && snapshot.version === 1, 'Missing admission telemetry snapshot.');
  assert.equal(snapshot.producer, producer, 'Admission telemetry producer changed.');
  const fields = [snapshot.channelUnresponsiveReports, snapshot.fallbackStarts, ...['G', 'D', 'G+D', 'unknown'].map(route => snapshot.grants?.[route])];
  assert.ok(fields.every(value => Number.isSafeInteger(value) && value >= 0), 'Invalid admission telemetry count.');
  if (previous) {
    assert.equal(previous.producer, producer);
    const old = [previous.channelUnresponsiveReports, previous.fallbackStarts, ...['G', 'D', 'G+D', 'unknown'].map(route => previous.grants[route])];
    assert.ok(fields.every((value, index) => value >= old[index]), 'Admission telemetry moved backwards.');
  }
  return { version: 1, producer, channelUnresponsiveReports: snapshot.channelUnresponsiveReports,
    fallbackStarts: snapshot.fallbackStarts, grants: { ...snapshot.grants } };
}

export function sumLoadAdmissionTelemetry(snapshots) {
  const total = { channelUnresponsiveReports: 0, fallbackStarts: 0, grants: { G: 0, D: 0, 'G+D': 0, unknown: 0 } };
  const producers = new Set();
  for (const snapshot of snapshots) {
    retainLoadAdmissionTelemetry(null, snapshot, snapshot?.producer);
    assert.ok(!producers.has(snapshot.producer), 'Do not sum repeated snapshots from one producer.');
    producers.add(snapshot.producer);
    total.channelUnresponsiveReports += snapshot.channelUnresponsiveReports;
    total.fallbackStarts += snapshot.fallbackStarts;
    for (const route of Object.keys(total.grants)) total.grants[route] += snapshot.grants[route];
  }
  return total;
}
