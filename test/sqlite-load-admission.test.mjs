import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createLoadAdmission } from './support/sqlite-load-admission.mjs';
import { PROTOCOL } from '../src/sqlite-g/protocol.mjs';

async function fixture(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'shift-load-admission-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

function metadata(admission, token, pid) {
  const { endpoint, scope, markerPath } = admission.writeAdmission.transport;
  const record = { protocol: PROTOCOL, endpoint, scope, token, pid };
  return [
    [markerPath, { protocol: PROTOCOL, endpoint, scope, token, launcherPid: process.pid }],
    [markerPath + '.owner-' + token + '.json', record],
    [markerPath + '.candidate-' + token + '.json', record],
  ];
}

async function publish(records) {
  await fs.mkdir(path.dirname(records[0][0]), { recursive: true });
  for (const [file, value] of records) await fs.writeFile(file, JSON.stringify(value) + '\n', { flag: 'wx' });
}

test('mode selection rejects invalid input and creates no disk or service state', async t => {
  const directory = await fixture(t);
  const previous = process.env.NOMERA_SHIFT_SQLITE_LOAD_ADMISSION;
  try {
    delete process.env.NOMERA_SHIFT_SQLITE_LOAD_ADMISSION;
    const current = createLoadAdmission(directory);
    assert.equal(current.mode, 'current');
    assert.equal(current.writeAdmission, undefined);
    assert.equal((await current.settle()).settled, true);
    for (const mode of ['off', 'G', '', null, false]) {
      assert.throws(() => createLoadAdmission(directory, { mode }), TypeError);
    }
    process.env.NOMERA_SHIFT_SQLITE_LOAD_ADMISSION = 'g';
    assert.equal(createLoadAdmission(directory).mode, 'g');
    process.env.NOMERA_SHIFT_SQLITE_LOAD_ADMISSION = 'invalid';
    assert.throws(() => createLoadAdmission(directory), TypeError);
    assert.equal(process.env.NOMERA_SHIFT_SQLITE_LOAD_ADMISSION, 'invalid');
    assert.deepEqual(await fs.readdir(directory), []);
  } finally {
    if (previous === undefined) delete process.env.NOMERA_SHIFT_SQLITE_LOAD_ADMISSION;
    else process.env.NOMERA_SHIFT_SQLITE_LOAD_ADMISSION = previous;
  }
});

test('one G selection supplies the same serialized transport to every load child', async t => {
  const directory = await fixture(t);
  const admission = createLoadAdmission(directory, { mode: 'g' });
  const selected = admission.writeAdmission;
  assert.equal(selected.strategy, 'g');
  assert.equal(selected.transport.launch, true);
  assert.strictEqual(admission.describe().writeAdmission, selected);
  const payloads = Array.from({ length: 30 }, () => JSON.stringify(selected));
  assert.equal(new Set(payloads).size, 1);
  assert.deepEqual(JSON.parse(payloads[0]), selected);
  const { endpoint, scope, queueDirectory, markerPath } = selected.transport;
  assert.equal(path.dirname(queueDirectory), path.dirname(markerPath));
  assert.equal(path.dirname(path.dirname(markerPath)), directory);
  if (process.platform === 'win32') {
    assert.ok(endpoint.startsWith('\\\\.\\pipe\\shift-g-load-'));
  } else {
    assert.match(endpoint, /^\/tmp\/shift-g-load-[0-9a-f-]{36}\.sock\.g2$/);
    assert.ok(Buffer.byteLength(endpoint) < 100);
  }
  const other = createLoadAdmission(directory, { mode: 'g' }).writeAdmission.transport;
  assert.notEqual(other.endpoint, endpoint);
  assert.notEqual(other.scope, scope);
  assert.deepEqual(await fs.readdir(directory), []);
  assert.equal((await admission.settle({ timeoutMs: 0 })).settled, true);
});

test('a live matching dispatcher PID is preserved and settlement cannot restart its deadline', async t => {
  const directory = await fixture(t);
  const admission = createLoadAdmission(directory, { mode: 'g' });
  const records = metadata(admission, randomUUID(), process.pid);
  await publish(records);
  const first = admission.settle({ timeoutMs: 0 });
  await assert.rejects(first, error => {
    assert.equal(error.code, 'SQLITE_LOAD_ADMISSION_UNSETTLED');
    assert.deepEqual(error.details.processes, [{ pid: process.pid, state: 'alive' }]);
    return true;
  });
  assert.strictEqual(admission.settle({ timeoutMs: 35000 }), first);
  for (const [file, value] of records) {
    assert.equal(await fs.readFile(file, 'utf8'), JSON.stringify(value) + '\n');
  }
});

test('unknown records and queued tickets remain intact and cannot establish child ownership', async t => {
  const directory = await fixture(t);
  const admission = createLoadAdmission(directory, { mode: 'g' });
  const { markerPath, queueDirectory, endpoint, scope } = admission.writeAdmission.transport;
  await fs.mkdir(queueDirectory, { recursive: true });
  const token = randomUUID();
  const invalid = markerPath + '.owner-' + token + '.json';
  const foreign = markerPath + '.candidate-' + token + '.json';
  const foreignText = JSON.stringify({ protocol: PROTOCOL, endpoint, scope: scope + '-other', token, pid: process.pid });
  const ticket = path.join(queueDirectory, 'still-pending');
  await fs.writeFile(invalid, '{"pid":', { flag: 'wx' });
  await fs.writeFile(foreign, foreignText, { flag: 'wx' });
  await fs.writeFile(ticket, 'keep this owned fixture ticket', { flag: 'wx' });
  await assert.rejects(admission.settle({ timeoutMs: 0 }), error => {
    assert.equal(error.code, 'SQLITE_LOAD_ADMISSION_UNSETTLED');
    assert.equal(error.details.unknown.length, 2);
    assert.deepEqual(error.details.processes, []);
    assert.deepEqual(error.details.tickets, ['still-pending']);
    return true;
  });
  assert.equal(await fs.readFile(invalid, 'utf8'), '{"pid":');
  assert.equal(await fs.readFile(foreign, 'utf8'), foreignText);
  assert.equal(await fs.readFile(ticket, 'utf8'), 'keep this owned fixture ticket');
});

test('settlement observes an owned child close and waits for bound records and tickets without deleting them', async t => {
  const directory = await fixture(t);
  const admission = createLoadAdmission(directory, { mode: 'g' });
  const child = spawn(process.execPath,
    ['-e', "process.stdin.resume(); process.stdout.write('ready\\n');"],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const closed = once(child, 'close');
  child.stderr.resume();
  t.after(async () => { child.stdin.end(); await closed; });
  await once(child.stdout, 'data');
  child.stdout.resume();
  const records = metadata(admission, randomUUID(), child.pid);
  records.push([admission.writeAdmission.transport.markerPath + '.bound-' + records[1][1].token + '.json',
    { ...records[1][1], socket: { dev: '0', ino: '2', ctimeNs: '3', birthtimeNs: '0' } }]);
  await publish(records);
  const { queueDirectory } = admission.writeAdmission.transport;
  await fs.mkdir(queueDirectory, { recursive: true });
  const ticket = path.join(queueDirectory, 'owned-pending-ticket');
  await fs.writeFile(ticket, 'pending', { flag: 'wx' });
  const pending = admission.settle({ timeoutMs: 3000 });
  let settled = false;
  void pending.then(() => { settled = true; }, () => {});
  const observedDeadline = performance.now() + 2000;
  while (!admission.describe().dispatcherPids.includes(child.pid)) {
    assert.ok(performance.now() < observedDeadline, 'the owned PID must be observed before closing it');
    await delay(10);
  }
  child.stdin.end();
  assert.deepEqual(await closed, [0, null]);
  for (const [file, value] of records) {
    assert.equal(await fs.readFile(file, 'utf8'), JSON.stringify(value) + '\n');
    await fs.unlink(file);
  }
  await delay(150);
  assert.equal(settled, false, 'a pending ticket must keep settlement unresolved');
  assert.equal(await fs.readFile(ticket, 'utf8'), 'pending');
  await fs.unlink(ticket);
  const result = await pending;
  assert.equal(result.settled, true);
  assert.deepEqual(result.dispatcherPids, [child.pid]);
  assert.deepEqual(admission.describe().settlement.processes, [{ pid: child.pid, state: 'gone' }]);
});

test('bound cleanup metadata preserves live children and rejects malformed or contradictory records', async t => {
  for (const kind of ['valid-live', 'invalid-socket', 'contradictory-pid']) {
    const directory = await fixture(t);
    const admission = createLoadAdmission(directory, { mode: 'g' });
    const records = metadata(admission, randomUUID(), process.pid);
    const bound = { ...records[1][1], socket: { dev: '0', ino: '2', ctimeNs: '3', birthtimeNs: '0' } };
    if (kind === 'invalid-socket') bound.socket.ino = '0';
    if (kind === 'contradictory-pid') bound.pid += 1;
    records.push([admission.writeAdmission.transport.markerPath + '.bound-' + bound.token + '.json', bound]);
    await publish(records);
    await assert.rejects(admission.settle({ timeoutMs: 0 }), error => {
      assert.equal(error.code, 'SQLITE_LOAD_ADMISSION_UNSETTLED');
      if (kind === 'valid-live') {
        assert.deepEqual(error.details.unknown, []);
        assert.deepEqual(error.details.processes, [{ pid: process.pid, state: 'alive' }]);
      } else {
        assert.ok(error.details.unknown.some(message => message.includes('.bound-')));
        if (kind === 'contradictory-pid') assert.deepEqual(error.details.processes, []);
      }
      return true;
    });
    for (const [file, value] of records)
      assert.equal(await fs.readFile(file, 'utf8'), JSON.stringify(value) + '\n');
  }
});
