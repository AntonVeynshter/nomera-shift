import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { PROTOCOL } from '../src/sqlite-g/protocol.mjs';
import { selectLoadScenario, prepareDispatcherKill, instrumentLoadAdmissionClock, observeLoadAdmissionClock, grantAfterKill } from './support/sqlite-load-scenario.mjs';

test('Fault load scenarios require explicit G; normal default selection is unchanged', () => {
  assert.equal(selectLoadScenario('current', 'normal'), 'normal');
  assert.equal(selectLoadScenario('g', 'normal'), 'normal');
  assert.equal(selectLoadScenario('g', 'mixed'), 'mixed');
  assert.equal(selectLoadScenario('g', 'kill-dispatcher'), 'kill-dispatcher');
  assert.throws(() => selectLoadScenario('current', 'mixed'), /require.*=g/);
  assert.throws(() => selectLoadScenario('current', 'kill-dispatcher'), /require.*=g/);
  assert.throws(() => selectLoadScenario('g', 'unknown'), /must be/);
});

async function ownedFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'shift-load-kill-helper-'));
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'],
    { stdio: ['ignore', 'ignore', 'pipe'] });
  const closed = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  let isClosed = false;
  closed.then(() => { isClosed = true; }, () => { isClosed = true; });
  t.after(async () => {
    if (!isClosed) child.kill('SIGKILL');
    await closed;
    await rm(directory, { recursive: true, force: true });
  });
  await once(child, 'spawn');
  const token = randomUUID();
  const markerPath = join(directory, 'launcher.json');
  const endpoint = 'fixture-endpoint-' + randomUUID();
  const scope = 'fixture-scope-' + randomUUID();
  const common = { protocol: PROTOCOL, endpoint, scope, token };
  const marker = { ...common, launcherPid: process.pid };
  const owner = { ...common, pid: child.pid };
  const ownerPath = markerPath + '.owner-' + token + '.json';
  await writeFile(markerPath, JSON.stringify(marker));
  await writeFile(ownerPath, JSON.stringify(owner));
  const admission = { mode: 'g', writeAdmission: { transport: { markerPath, endpoint, scope } } };
  return { child, closed, admission, marker, owner, ownerPath, markerPath };
}

test('The load fault helper signals its captured owned child exactly once', async t => {
  const fixture = await ownedFixture(t);
  const kill = await prepareDispatcherKill(fixture.admission, []);
  const result = kill();
  assert.equal(result.pid, fixture.child.pid);
  assert.equal(result.signal, 'SIGKILL');
  assert.equal(result.token, fixture.owner.token);
  assert.ok(BigInt(result.signalBeforeNs) <= BigInt(result.signalAfterNs));
  assert.ok(BigInt(result.signalAfterNs) <= process.hrtime.bigint());
  const terminal = await fixture.closed;
  assert.ok(terminal.signal === 'SIGKILL' || terminal.code !== 0);
  assert.throws(() => kill(), /Only one/);
});

test('The load fault helper refuses a changed generation and a workload-client PID', async t => {
  const fixture = await ownedFixture(t);
  await assert.rejects(prepareDispatcherKill(fixture.admission, [fixture.child.pid]),
    /workload client is not its dispatcher/);
  const kill = await prepareDispatcherKill(fixture.admission, []);
  await writeFile(fixture.markerPath, JSON.stringify({ ...fixture.marker, token: randomUUID() }));
  assert.throws(() => kill(), /generation changed/);
  assert.equal(process.kill(fixture.child.pid, 0), true);
});

test('The admission clock records the exact grant and preserves every other source byte', () => {
  const grant = '    request.callerGranted = true;';
  const snapshot = '      operationId: request.operationId, route: routeName(Atomics.load(view, CELL.ROUTE)),';
  const original = '// arbitrary surrounding source remains byte-identical\n' + grant + '\n' + snapshot + '\n';
  const transformed = instrumentLoadAdmissionClock(original);
  assert.match(transformed.source, /request\.__loadGrantNs = process\.hrtime\.bigint\(\)\.toString\(\);/);
  assert.match(transformed.source, /loadGrantedNs: request\.__loadGrantNs \?\? null,/);
  assert.equal(transformed.source.replace('    request.__loadGrantNs = process.hrtime.bigint().toString();\n', '')
    .replace('\n      loadGrantedNs: request.__loadGrantNs ?? null,', ''), original);
  assert.notEqual(transformed.proof.sourceSha256, transformed.proof.instrumentedSha256);
  assert.throws(() => instrumentLoadAdmissionClock(original + grant), /sole caller-grant/);
  assert.throws(() => instrumentLoadAdmissionClock(original.replace(snapshot, '')), /settlement snapshot/);
  assert.throws(() => instrumentLoadAdmissionClock(transformed.source), /already installed/);
});

test('Post-fault D proof excludes delayed old ACK and cleanup; an inflight request can qualify by its later grant', () => {
  const kill = { signalBeforeNs: '200', signalAfterNs: '210' };
  // Neither IPC receipt nor a delayed Store return is used in this predicate.
  assert.equal(grantAfterKill('100', kill), false);
  assert.equal(grantAfterKill('210', kill), false);
  // The original request may have started before the signal; this is its actual grant.
  assert.equal(grantAfterKill('211', kill), true);
  assert.throws(() => grantAfterKill(null, kill));
  assert.throws(() => grantAfterKill('211', { signalBeforeNs: '220', signalAfterNs: '210' }));
});

test('The admission-clock hook observes the real Store import without creating a writer', async () => {
  const moduleURL = new URL('../src/sqlite-g/admission.mjs', import.meta.url);
  const original = await readFile(moduleURL, 'utf8');
  const observer = observeLoadAdmissionClock(moduleURL.href, { enabled: true });
  try {
    const { loadStoreWithCasReplanCounter } = await import('./support/sqlite-cas-replan-counter.mjs');
    const counter = await loadStoreWithCasReplanCounter(new URL('../src/store.mjs', import.meta.url).href,
      { enabled: true, observeAdmission: true });
    const proof = observer.finish();
    assert.equal(proof.sourceSha256, instrumentLoadAdmissionClock(original).proof.sourceSha256);
    assert.equal(proof.instrumentedSha256, instrumentLoadAdmissionClock(original).proof.instrumentedSha256);
    assert.equal(counter.instrumentation.available, true);
    assert.equal(counter.readReplans(), 0);
    assert.equal(typeof counter.storeModule.openStore, 'function');
    assert.equal(await readFile(moduleURL, 'utf8'), original);
  } catch (error) { observer.cancel(); throw error; }
});
