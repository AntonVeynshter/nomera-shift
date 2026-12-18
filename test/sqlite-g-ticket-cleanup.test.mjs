// Source-function regressions using real owned D tickets and custody capsules.
// These tests do not represent Worker exit, native settlement or G qualification.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireTicket, hasPendingTickets } from '../src/sqlite-g/tickets.mjs';
import { createTicketCustody } from '../src/sqlite-g/ticket-custody.mjs';

const deadline = milliseconds => process.hrtime.bigint() + BigInt(milliseconds) * 1_000_000n;
const RELEASE_BOUND_MS = 2000;
function within(promise, milliseconds, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + ' exceeded ' + milliseconds + ' ms')), milliseconds);
  })]).finally(() => clearTimeout(timer));
}

async function withFixture(t, body) {
  const base = process.env.NOMERA_G_TICKET_CLEANUP_TMP
    ? path.resolve(process.env.NOMERA_G_TICKET_CLEANUP_TMP) : os.tmpdir();
  await fsp.mkdir(base, { recursive: true });
  const root = await fsp.mkdtemp(path.join(base, 'nomera-g-ticket-cleanup-'));
  const directory = path.join(root, 'queue');
  const jobs = [], handles = [];
  let unlinkMock = null, primaryFailure = null;
  const track = job => {
    jobs.push(job);
    // Keep the actual operation observable even if an assertion timer wins.
    job.catch(() => {});
    return job;
  };
  const fixture = {
    directory,
    acquire(custody = createTicketCustody(), deadlineNs = deadline(2000)) {
      return track(acquireTicket({ directory, generation: randomUUID(), operation: randomUUID(),
        owner: randomUUID(), deadlineNs, custody }).then(handle => {
        handles.push(handle);
        return handle;
      }));
    },
    release(handle) { return track(handle.release()); },
    failUnlink(ticketFile, shouldFail, code = 'EPERM') {
      const originalUnlink = fsp.unlink;
      let attempts = 0;
      unlinkMock = t.mock.method(fsp, 'unlink', async (...args) => {
        // Never inject a fault into any other ticket or fixture.
        if (args[0] === ticketFile) {
          attempts++;
          if (shouldFail(attempts)) throw Object.assign(new Error('Injected own-ticket unlink ' + code),
            { code, syscall: 'unlink', path: ticketFile });
        }
        return originalUnlink(...args);
      });
      return () => attempts;
    },
  };
  t.diagnostic('Owned source fixture: ' + root);
  try { await body(fixture); }
  catch (error) { primaryFailure = error; }

  const cleanupFailures = [];
  try {
    // Stop fault injection first, then await the real operations, not their timers.
    unlinkMock?.mock.restore();
    await within(Promise.allSettled(jobs), 5000, 'owned source operations settling');
    await within(Promise.allSettled(handles.map(handle => track(handle.release()))),
      5000, 'owned releases settling');
    // No Worker or native handle exists here. Even a failed source release has
    // settled before removal of this one mkdtemp fixture; no shared paths are used.
    await fsp.rm(root, { recursive: true, force: true });
    t.diagnostic('Removed owned fixture after all source promises settled: ' + root);
  } catch (error) {
    cleanupFailures.push(error);
    t.diagnostic('Cleanup failed; retain fixture ' + root + ': ' + error.message);
  }
  if (primaryFailure) {
    for (const error of cleanupFailures) t.diagnostic('Additional cleanup error: ' + error.message);
    throw primaryFailure;
  }
  if (cleanupFailures.length) throw new AggregateError(cleanupFailures, 'Owned fixture cleanup failed');
}

const options = { concurrency: false, timeout: 15000 };

test('own D ticket release retries one EPERM and admits the next real ticket', options, async t => {
  await withFixture(t, async f => {
    const custody = createTicketCustody();
    const first = await f.acquire(custody);
    const ticketFile = path.join(f.directory, first.ticket);
    assert.equal((await fsp.lstat(ticketFile)).isFile(), true);
    const attempts = f.failUnlink(ticketFile, count => count === 1);

    const result = await within(f.release(first), RELEASE_BOUND_MS, 'transient EPERM release');
    assert.equal(result.released, true, 'one transient EPERM must not strand the owned head ticket');
    assert.equal(result.removed, true);
    assert.ok(attempts() >= 2, 'the same real ticket must receive another unlink attempt');
    await assert.rejects(fsp.lstat(ticketFile), { code: 'ENOENT' });

    const next = await f.acquire();
    assert.equal(next.pid, process.pid);
    assert.equal((await within(f.release(next), RELEASE_BOUND_MS, 'next ticket release')).released, true);
    assert.deepEqual(await fsp.readdir(f.directory), []);
  });
});

test('persistent own-ticket EPERM is bounded and the same custody handle can release later', options, async t => {
  await withFixture(t, async f => {
    const custody = createTicketCustody();
    const first = await f.acquire(custody);
    const ticketFile = path.join(f.directory, first.ticket);
    let faultEnabled = true;
    const attempts = f.failUnlink(ticketFile, () => faultEnabled);
    const started = process.hrtime.bigint();

    const failed = await within(f.release(first), RELEASE_BOUND_MS, 'persistent EPERM release');
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
    t.diagnostic('Persistent EPERM returned after ' + elapsedMs.toFixed(1) + ' ms; unlink attempts: ' + attempts());
    assert.equal(failed.released, false);
    assert.equal(failed.status, 'cleanup-failed');
    assert.equal(failed.error?.code, 'EPERM');
    assert.ok(attempts() >= 1);
    assert.equal((await fsp.lstat(ticketFile)).isFile(), true);
    assert.equal(first.diagnostics().held, true);

    // Passing the real capsule matters: failed cleanup currently publishes
    // UNKNOWN. A fix to releasePromise alone must not hide a custody failure.
    faultEnabled = false;
    const released = await within(f.release(first), RELEASE_BOUND_MS, 'later release of the same handle');
    assert.equal(released.released, true, 'a settled failed cleanup must allow the same owner to release later');
    assert.equal(released.removed, true);
    assert.equal(first.diagnostics().held, false);
    await assert.rejects(fsp.lstat(ticketFile), { code: 'ENOENT' });

    const next = await f.acquire();
    assert.equal(next.pid, process.pid);
    assert.equal((await within(f.release(next), RELEASE_BOUND_MS, 'next ticket release')).released, true);
    assert.deepEqual(await fsp.readdir(f.directory), []);
  });
});

function fixtureTicket(sequence, fields = {}) {
  return { protocol: 'shift-d-ticket/1', sequence: String(sequence), pid: process.pid,
    generation: randomUUID(), operation: randomUUID(), owner: randomUUID(),
    deadlineNs: '1', ...fields };
}
async function pastTicketDeadline(deadlineNs) {
  const remaining = deadlineNs + 200_000_000n - process.hrtime.bigint();
  if (remaining > 0n) await new Promise(resolve =>
    setTimeout(resolve, Number((remaining + 999_999n) / 1_000_000n)));
}
function fileIdentity(stat) { return [stat.dev, stat.ino, stat.birthtimeNs]; }

test('non-retryable own unlink leaves a live-PID file but its original deadline permits later tickets',
  options, async t => {
    await withFixture(t, async f => {
      const originalDeadline = deadline(2000);
      const first = await f.acquire(createTicketCustody(), originalDeadline);
      const ticketFile = path.join(f.directory, first.ticket);
      const bytes = await fsp.readFile(ticketFile, 'utf8');
      const identity = fileIdentity(await fsp.lstat(ticketFile, { bigint: true }));
      assert.equal(JSON.parse(bytes).deadlineNs, originalDeadline.toString());
      assert.equal(await hasPendingTickets({ directory: f.directory }), true);
      const attempts = f.failUnlink(ticketFile, () => true, 'EIO');
      const failed = await f.release(first);
      assert.equal(failed.status, 'cleanup-failed');
      assert.equal(failed.error?.code, 'EIO');
      assert.equal(failed.retryable, false);
      assert.equal(attempts(), 1);

      await pastTicketDeadline(originalDeadline);
      const next = await within(f.acquire(), RELEASE_BOUND_MS, 'next ticket after failed EIO cleanup');
      assert.equal(next.pid, process.pid);
      assert.equal(await fsp.readFile(ticketFile, 'utf8'), bytes);
      assert.deepEqual(fileIdentity(await fsp.lstat(ticketFile, { bigint: true })), identity);
      assert.equal(first.diagnostics().held, true, 'skipping is not evidence of writer release');
      assert.equal(attempts(), 1, 'expiry must not retry removal of the old ticket');
      assert.equal((await f.release(next)).released, true);
      assert.equal(await hasPendingTickets({ directory: f.directory }), false,
        'an expired leftover must not force every later offer through GD');
      assert.equal(await fsp.readFile(ticketFile, 'utf8'), bytes);
    });
  });

test('ownership-mismatch cleanup cannot leave a permanent live-PID queue barrier', options, async t => {
  await withFixture(t, async f => {
    const originalDeadline = deadline(1000);
    const first = await f.acquire(createTicketCustody(), originalDeadline);
    const ticketFile = path.join(f.directory, first.ticket);
    const replaced = JSON.parse(await fsp.readFile(ticketFile, 'utf8'));
    replaced.owner = randomUUID();
    const replacementDeadline = originalDeadline + 2_000_000_000n;
    replaced.deadlineNs = replacementDeadline.toString();
    const bytes = JSON.stringify(replaced) + '\n';
    await fsp.writeFile(ticketFile, bytes);
    const failed = await f.release(first);
    assert.equal(failed.status, 'ownership-mismatch');
    assert.equal(failed.released, false);

    await pastTicketDeadline(originalDeadline);
    assert.equal(await hasPendingTickets({ directory: f.directory }), true,
      'the replacement keeps its own later deadline; old custody cannot expire it');
    await assert.rejects(f.acquire(createTicketCustody(), deadline(250)), { code: 'G_TICKET_DEADLINE' });
    assert.equal(await fsp.readFile(ticketFile, 'utf8'), bytes);
    await pastTicketDeadline(replacementDeadline);
    const next = await within(f.acquire(), RELEASE_BOUND_MS, 'next ticket after ownership mismatch');
    assert.equal(await fsp.readFile(ticketFile, 'utf8'), bytes);
    assert.equal((await f.release(next)).released, true);
    assert.equal(await hasPendingTickets({ directory: f.directory }), false);
    assert.equal(await fsp.readFile(ticketFile, 'utf8'), bytes);
  });
});

test('ticket expiry preserves the exact BigInt deadline plus 200 ms boundary', options, async t => {
  await withFixture(t, async f => {
    await fsp.mkdir(f.directory, { recursive: true });
    const originalDeadline = 9_007_199_254_740_993n;
    const file = path.join(f.directory, '1-' + process.pid);
    const bytes = JSON.stringify(fixtureTicket(1, { deadlineNs: originalDeadline.toString() })) + '\n';
    await fsp.writeFile(file, bytes);
    let now = originalDeadline + 199_999_999n;
    const clock = t.mock.method(process.hrtime, 'bigint', () => now);
    try {
      assert.equal(await hasPendingTickets({ directory: f.directory }), true);
      now++;
      assert.equal(await hasPendingTickets({ directory: f.directory }), false);
      now++;
      assert.equal(await hasPendingTickets({ directory: f.directory }), false);
      assert.equal(await fsp.readFile(file, 'utf8'), bytes);
    } finally { clock.mock.restore(); }
  });
});

test('ticket deadline preserves the exact maximum 60 second admission boundary', options, async t => {
  await withFixture(t, async f => {
    await fsp.mkdir(f.directory, { recursive: true });
    const originalDeadline = 9_007_199_254_740_993n;
    const maximumBudgetNs = 60_000_000_000n;
    const file = path.join(f.directory, '1-' + process.pid);
    const bytes = JSON.stringify(fixtureTicket(1, { deadlineNs: originalDeadline.toString() })) + '\n';
    await fsp.writeFile(file, bytes);
    let now = originalDeadline - maximumBudgetNs + 1n;
    const clock = t.mock.method(process.hrtime, 'bigint', () => now);
    try {
      assert.equal(await hasPendingTickets({ directory: f.directory }), true,
        'a deadline just inside the maximum budget is still pending');
      now--;
      assert.equal(await hasPendingTickets({ directory: f.directory }), true,
        'the exact 60 second maximum remains valid');
      now--;
      assert.equal(await hasPendingTickets({ directory: f.directory }), false,
        'a deadline beyond the maximum cannot belong to a current admission');
      assert.equal(await fsp.readFile(file, 'utf8'), bytes);
    } finally { clock.mock.restore(); }
  });
});

test('reboot-stale far-future D ticket does not block the next writer with a reused live PID',
  options, async t => {
    await withFixture(t, async f => {
      await fsp.mkdir(f.directory, { recursive: true });
      const otherPid = 2_000_000_001;
      const file = path.join(f.directory, '1-' + otherPid);
      const bytes = JSON.stringify(fixtureTicket(1, {
        pid: otherPid, deadlineNs: deadline(86_400_000).toString(),
      })) + '\n';
      await fsp.writeFile(file, bytes);
      const identity = fileIdentity(await fsp.lstat(file, { bigint: true }));
      const probes = [];
      // Model a PID reused by a live process without probing an actual foreign PID.
      const probe = t.mock.method(process, 'kill', (pid, signal) => {
        probes.push([pid, signal]);
      });
      try {
        const next = await within(f.acquire(createTicketCustody(), deadline(1000)),
          RELEASE_BOUND_MS, 'next writer after a reboot-stale ticket');
        assert.equal(next.pid, process.pid);
        assert.ok(probes.length > 0, 'the predecessor was observed as a live PID');
        assert.ok(probes.every(([pid, signal]) => pid === otherPid && signal === 0));
        assert.equal(next.diagnostics().deadHeadsRemoved, 0);
        assert.equal(await fsp.readFile(file, 'utf8'), bytes);
        assert.deepEqual(fileIdentity(await fsp.lstat(file, { bigint: true })), identity);
        assert.equal((await f.release(next)).released, true);
        assert.equal(await hasPendingTickets({ directory: f.directory }), false);
        assert.equal(await fsp.readFile(file, 'utf8'), bytes);
        assert.deepEqual(fileIdentity(await fsp.lstat(file, { bigint: true })), identity);
      } finally { probe.mock.restore(); }
    });
  });

test('legacy, malformed and unsafe ticket bodies retain their queue position', options, async t => {
  await withFixture(t, async f => {
    await fsp.mkdir(f.directory, { recursive: true });
    const file = path.join(f.directory, '1-' + process.pid);
    const legacy = fixtureTicket(1);
    delete legacy.deadlineNs;
    const cases = [
      ['prototype', ''],
      ['legacy', JSON.stringify(legacy)],
      ['numeric deadline', JSON.stringify(fixtureTicket(1, { deadlineNs: 1 }))],
      ['zero deadline', JSON.stringify(fixtureTicket(1, { deadlineNs: '0' }))],
      ['negative deadline', JSON.stringify(fixtureTicket(1, { deadlineNs: '-1' }))],
      ['leading zero', JSON.stringify(fixtureTicket(1, { deadlineNs: '01' }))],
      ['wrong protocol', JSON.stringify(fixtureTicket(1, { protocol: 'unknown' }))],
      ['wrong sequence', JSON.stringify(fixtureTicket(2))],
      ['wrong owner', JSON.stringify(fixtureTicket(1, { owner: 'unknown' }))],
      ['malformed JSON', '{'],
      ['oversized body', JSON.stringify(fixtureTicket(1, { padding: 'x'.repeat(4096) }))],
    ];
    for (const [name, bytes] of cases) {
      await fsp.writeFile(file, bytes);
      assert.equal(await hasPendingTickets({ directory: f.directory }), true, name);
      assert.equal(await fsp.readFile(file, 'utf8'), bytes, name + ' remains intact');
    }
    await fsp.writeFile(file, '');
    await assert.rejects(f.acquire(createTicketCustody(), deadline(800)),
      error => error.code === 'G_TICKET_DEADLINE' && error.diagnostics.ticket !== null);
    assert.equal(await fsp.readFile(file, 'utf8'), '');
  });
});

test('expired prefix is skipped without passing an unexpired live-PID ticket', options, async t => {
  await withFixture(t, async f => {
    await fsp.mkdir(f.directory, { recursive: true });
    const old = [1, 2].map(sequence => ({
      file: path.join(f.directory, sequence + '-' + process.pid),
      bytes: JSON.stringify(fixtureTicket(sequence)) + '\n',
    }));
    for (const item of old) await fsp.writeFile(item.file, item.bytes);
    const first = await f.acquire(createTicketCustody(), deadline(3000));
    let acquired = false;
    const waiting = f.acquire(createTicketCustody(), deadline(3000)).then(handle => {
      acquired = true;
      return handle;
    });
    waiting.catch(() => {});
    await within((async () => {
      while ((await fsp.readdir(f.directory)).length < 4)
        await new Promise(resolve => setTimeout(resolve, 5));
    })(), 1000, 'second live ticket enrollment');
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal(acquired, false, 'a later ticket must retain the unexpired predecessor');
    assert.equal(await hasPendingTickets({ directory: f.directory }), true);
    assert.equal((await f.release(first)).released, true);
    const next = await within(waiting, RELEASE_BOUND_MS, 'next ticket after live predecessor release');
    assert.equal((await f.release(next)).released, true);
    for (const item of old) assert.equal(await fsp.readFile(item.file, 'utf8'), item.bytes);
    assert.equal(await hasPendingTickets({ directory: f.directory }), false);
  });
});

for (const code of ['ESRCH', 'EPERM']) {
  test('expired ticket keeps existing dead-head cleanup semantics for mocked ' + code,
    options, async t => {
      await withFixture(t, async f => {
        await fsp.mkdir(f.directory, { recursive: true });
        const otherPid = 2_000_000_001;
        const file = path.join(f.directory, '1-' + otherPid);
        const bytes = JSON.stringify(fixtureTicket(1, { pid: otherPid })) + '\n';
        await fsp.writeFile(file, bytes);
        const probes = [];
        // Entirely synthetic liveness result: never invoke the OS probe.
        const probe = t.mock.method(process, 'kill', (pid, signal) => {
          probes.push([pid, signal]);
          throw Object.assign(new Error('Synthetic ticket owner result'), { code });
        });
        try {
          const next = await within(f.acquire(), RELEASE_BOUND_MS, 'next ticket with synthetic owner');
          if (code === 'ESRCH') {
            assert.deepEqual(probes, [[otherPid, 0], [otherPid, 0]]);
            assert.equal(next.diagnostics().deadHeadsRemoved, 1);
            await assert.rejects(fsp.lstat(file), { code: 'ENOENT' });
          } else {
            assert.deepEqual(probes, [[otherPid, 0]]);
            assert.equal(next.diagnostics().deadHeadsRemoved, 0);
            assert.equal(await fsp.readFile(file, 'utf8'), bytes);
          }
          assert.equal((await f.release(next)).released, true);
        } finally { probe.mock.restore(); }
      });
    });
}


const damagedTicketBodies = [
  ['empty', Buffer.alloc(0)],
  ['truncated JSON', Buffer.from('{"protocol":"shift-d-ticket/1",')],
  ['zero bytes', Buffer.alloc(64)],
];

for (const [bodyName, bytes] of damagedTicketBodies) {
  for (const liveness of ['live reused PID', 'dead PID']) {
    test('old ' + bodyName + ' D ticket admits the next writer with a ' + liveness,
      options, async t => {
        await withFixture(t, async f => {
          await fsp.mkdir(f.directory, { recursive: true });
          const otherPid = 2_000_000_001;
          const file = path.join(f.directory, '1-' + otherPid);
          await fsp.writeFile(file, bytes);
          const old = new Date(Date.now() - 61_000);
          await fsp.utimes(file, old, old);
          const identity = fileIdentity(await fsp.lstat(file, { bigint: true }));
          const pendingBefore = await hasPendingTickets({ directory: f.directory });
          const probes = [];
          const probe = t.mock.method(process, 'kill', (pid, signal) => {
            probes.push([pid, signal]);
            if (liveness === 'dead PID')
              throw Object.assign(new Error('Synthetic dead ticket owner'), { code: 'ESRCH' });
          });
          try {
            const next = await within(f.acquire(createTicketCustody(), deadline(1000)),
              RELEASE_BOUND_MS, 'next writer after an old ' + bodyName + ' ticket');
            assert.equal(pendingBefore, false,
              'an unreadable body older than the maximum budget must not force later offers through D');
            assert.equal(next.pid, process.pid);
            assert.ok(probes.length > 0);
            assert.ok(probes.every(([pid, signal]) => pid === otherPid && signal === 0));
            if (liveness === 'dead PID' && bytes.length === 0) {
              assert.equal(next.diagnostics().deadHeadsRemoved, 1,
                'existing proven-death cleanup of an empty prototype ticket is preserved');
              await assert.rejects(fsp.lstat(file), { code: 'ENOENT' });
            } else {
              assert.equal(next.diagnostics().deadHeadsRemoved, 0,
                'expiry grants queue skipping, not ownership of an unrecognized or live file');
              assert.deepEqual(await fsp.readFile(file), bytes);
              assert.deepEqual(fileIdentity(await fsp.lstat(file, { bigint: true })), identity);
            }
            assert.equal((await f.release(next)).released, true);
            assert.equal(await hasPendingTickets({ directory: f.directory }), false);
          } finally { probe.mock.restore(); }
        });
      });
  }
}

for (const [bodyName, bytes] of damagedTicketBodies) {
  test('fresh ' + bodyName + ' D ticket waits for a live PID and is skipped at once for a dead PID',
    options, async t => {
      await withFixture(t, async f => {
        await fsp.mkdir(f.directory, { recursive: true });
        const otherPid = 2_000_000_001;
        const file = path.join(f.directory, '1-' + otherPid);
        await fsp.writeFile(file, bytes);
        let dead = false;
        const probes = [];
        // Entirely synthetic liveness result: never invoke the OS probe.
        const probe = t.mock.method(process, 'kill', (pid, signal) => {
          probes.push([pid, signal]);
          if (dead) throw Object.assign(new Error('Synthetic dead ticket owner'), { code: 'ESRCH' });
        });
        try {
          assert.equal(await hasPendingTickets({ directory: f.directory }), true,
            'a live writer may still be completing its fresh ticket');
          await assert.rejects(f.acquire(createTicketCustody(), deadline(300)),
            error => error.code === 'G_TICKET_DEADLINE');
          dead = true;
          assert.equal(await hasPendingTickets({ directory: f.directory }), false,
            'a fresh unreadable ticket of an absent PID is not pending');
          const next = await within(f.acquire(createTicketCustody(), deadline(1000)),
            RELEASE_BOUND_MS, 'next writer after a dead fresh ' + bodyName + ' ticket');
          assert.equal(next.pid, process.pid);
          assert.equal((await f.release(next)).released, true);
          assert.ok(probes.length > 0);
          assert.ok(probes.every(([pid, signal]) => pid === otherPid && signal === 0));
          if (bytes.length === 0) {
            // Existing proven-death cleanup of an empty prototype ticket is preserved.
            await assert.rejects(fsp.lstat(file), { code: 'ENOENT' });
          } else {
            // Skipping grants no ownership of an unrecognized file.
            assert.deepEqual(await fsp.readFile(file), bytes);
          }
          assert.equal(await hasPendingTickets({ directory: f.directory }), false);
        } finally { probe.mock.restore(); }
      });
    });
}

test('unreadable ticket mtime preserves the exact 60 second maximum boundary', options, async t => {
  await withFixture(t, async f => {
    await fsp.mkdir(f.directory, { recursive: true });
    const file = path.join(f.directory, '1-' + process.pid);
    const modifiedMs = 1_700_000_000_000;
    let nowMs = modifiedMs + 60_000;
    const clock = t.mock.method(Date, 'now', () => nowMs);
    try {
      for (const [bodyName, bytes] of damagedTicketBodies) {
        await fsp.writeFile(file, bytes);
        await fsp.utimes(file, modifiedMs / 1000, modifiedMs / 1000);
        assert.equal((await fsp.lstat(file, { bigint: true })).mtimeNs,
          BigInt(modifiedMs) * 1_000_000n);
        nowMs = modifiedMs + 59_999;
        assert.equal(await hasPendingTickets({ directory: f.directory }), true, bodyName + ' within budget');
        nowMs++;
        assert.equal(await hasPendingTickets({ directory: f.directory }), true, bodyName + ' at exact maximum');
        nowMs++;
        assert.equal(await hasPendingTickets({ directory: f.directory }), false, bodyName + ' older than maximum');
        assert.deepEqual(await fsp.readFile(file), bytes, bodyName + ' remains untouched');
      }
    } finally { clock.mock.restore(); }
  });
});

test('old but readable legacy, foreign and unsafe ticket bodies retain their position', options, async t => {
  await withFixture(t, async f => {
    await fsp.mkdir(f.directory, { recursive: true });
    const file = path.join(f.directory, '1-' + process.pid);
    const legacy = fixtureTicket(1);
    delete legacy.deadlineNs;
    const cases = [
      ['legacy without deadline', JSON.stringify(legacy)],
      ['foreign protocol', JSON.stringify(fixtureTicket(1, { protocol: 'unknown' }))],
      ['numeric deadline', JSON.stringify(fixtureTicket(1, { deadlineNs: 1 }))],
      ['unknown owner', JSON.stringify(fixtureTicket(1, { owner: 'unknown' }))],
      ['oversized body', JSON.stringify(fixtureTicket(1, { padding: 'x'.repeat(4096) }))],
      ['valid unexpired deadline', JSON.stringify(fixtureTicket(1, { deadlineNs: deadline(5000).toString() }))],
    ];
    for (const [name, bytes] of cases) {
      await fsp.writeFile(file, bytes);
      const old = new Date(Date.now() - 61_000);
      await fsp.utimes(file, old, old);
      assert.equal(await hasPendingTickets({ directory: f.directory }), true, name);
      assert.equal(await fsp.readFile(file, 'utf8'), bytes, name + ' remains intact');
    }
  });
});
