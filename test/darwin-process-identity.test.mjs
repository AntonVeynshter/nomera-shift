import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createDarwinIdentityProbe } from '../src/process-identity-darwin.mjs';
import { readProcessIdentity, identityMatches } from '../src/process-identity.mjs';

const pid = 12345;
const bootId = '12345678-1234-4234-8234-123456789abc';
const secret = 'fixture-command-must-stay-private';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

function nativeResponse({ processId = pid, seconds = 1900000000n, micros = 123456n,
  state = 2, executable = '/usr/bin/example', count = 136 } = {}) {
  const bsd = Buffer.alloc(136), path = Buffer.from(executable);
  bsd.writeUInt32LE(state, 4);
  bsd.writeUInt32LE(processId, 12);
  bsd.writeBigUInt64LE(seconds, 120);
  bsd.writeBigUInt64LE(micros, 128);
  return { count, bsd: bsd.toString('base64'), pathCount: path.length,
    executable: path.toString('base64') };
}

function fixture({ natives = [], commands = [], boot = bootId, failure } = {}) {
  const calls = [];
  let nativeIndex = 0, commandIndex = 0;
  const observe = createDarwinIdentityProbe({ machine: 'fixture-host', endianness: 'LE',
    executeFileImpl: async (executable, args, options) => {
      calls.push({ executable, args, options });
      assert.equal(options.shell, false);
      assert.equal(options.maxBuffer, 65536);
      assert.equal(options.timeout, 2500);
      assert.equal(options.env.LC_ALL, 'C');
      if (failure) throw failure;
      if (executable === '/usr/sbin/sysctl') return { stdout: boot + '\n', stderr: '' };
      if (executable === '/usr/bin/osascript') {
        assert.equal(args.at(-1), String(pid));
        assert.deepEqual(args.slice(0, 3), ['-l', 'JavaScript', '-e']);
        const value = natives[nativeIndex++] ?? nativeResponse();
        return { stdout: JSON.stringify(value), stderr: '' };
      }
      assert.equal(executable, '/bin/ps');
      assert.deepEqual(args, ['-ww', '-p', String(pid), '-o', 'command=']);
      const value = commands[commandIndex++] ?? '/usr/bin/example ' + secret + '\n';
      if (value instanceof Error) throw value;
      return { stdout: value, stderr: '' };
    } });
  return { observe, calls };
}

function fingerprint(fields) {
  return { ...fields, startFingerprint: sha256(JSON.stringify([
    'shift-process-identity-v1', fields.platform, fields.machine, fields.processId,
    fields.creationTime, fields.executable, fields.commandLineSha256, fields.bootId ?? null,
  ])) };
}

test('Darwin identity uses native microsecond birth, executable, boot ID and complete command digest', async () => {
  const { observe, calls } = fixture({ boot: bootId.toUpperCase() });
  const result = await observe(pid);
  assert.equal(result.status, 'running');
  assert.equal(result.identity.creationTime, 'darwin-start-microseconds:1900000000123456');
  assert.equal(result.identity.executable, '/usr/bin/example');
  assert.equal(result.identity.bootId, bootId);
  assert.equal(result.identity.commandLineSha256, sha256('/usr/bin/example ' + secret + '\n'));
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.equal(calls.filter((call) => call.executable === '/usr/bin/osascript').length, 3);
  assert.equal(calls.filter((call) => call.executable === '/bin/ps').length, 2);
});

test('same-PID native birth changes within one second, executable changes, and command changes remain unknown', async (t) => {
  for (const [label, input] of [
    ['microsecond birth', { natives: [nativeResponse(), nativeResponse({ micros: 123457n })] }],
    ['executable', { natives: [nativeResponse(), nativeResponse(), nativeResponse({ executable: '/usr/bin/other' })] }],
    ['command', { commands: ['one\n', 'two\n'] }],
  ]) await t.test(label, async () => {
    const { observe } = fixture(input);
    assert.deepEqual(await observe(pid), { status: 'unknown', reason: 'IDENTITY_CHANGED_DURING_PROBE' });
  });
});

test('Darwin canonical fingerprints reject a reused PID, another boot, and unsupported or incomplete generations', async () => {
  const original = fingerprint((await fixture().observe(pid)).identity);
  assert.equal(identityMatches(original, structuredClone(original)), true);
  for (const changes of [
    { creationTime: 'darwin-start-microseconds:1900000000123457' },
    { bootId: '22345678-1234-4234-8234-123456789abc' },
    { executable: '/usr/bin/other' },
    { commandLineSha256: sha256('changed') },
  ]) assert.equal(identityMatches(original, fingerprint({ ...original, ...changes })), false);
  for (const changes of [
    { bootId: null }, { creationTime: 'Sun Dec 6 13:30:00 2026' },
    { creationTime: 'darwin-start-microseconds:0' }, { processId: 0xffffffff },
    { startFingerprint: '0'.repeat(64) },
  ]) assert.equal(identityMatches(original, { ...original, ...changes }), false);
  // Existing Linux and Windows fingerprints retain their original canonical form.
  for (const fields of [
    { ...original, platform: 'linux', creationTime: 'linux-start-ticks:12' },
    { ...original, platform: 'win32', executable: 'C:\\example.exe',
      creationTime: '2026-12-06T13:00:00.1234567Z', bootId: undefined },
  ]) { const value = fingerprint(fields); assert.equal(identityMatches(value, value), true); }
});

test('only an empty ps exit 1 proves absence; denied and incomplete probes never do', async () => {
  const notFound = Object.assign(new Error('withheld'), { code: 1, stdout: '', stderr: '' });
  assert.equal((await fixture({ natives: [{ count: 0 }], commands: [notFound] }).observe(pid)).status, 'absent');
  assert.deepEqual(await fixture({ commands: ['first\n', notFound] }).observe(pid),
    { status: 'absent', reason: 'PROCESS_DISAPPEARED_DURING_PROBE' });
  const denied = Object.assign(new Error(secret), { code: 1, stdout: '', stderr: secret });
  const result = await fixture({ commands: [denied] }).observe(pid);
  assert.equal(result.status, 'unknown');
  assert.equal(JSON.stringify(result).includes(secret), false);
  for (const fields of [{ killed: true }, { signal: 'SIGTERM' }]) {
    const interrupted = Object.assign(new Error(secret), { code: 1, stdout: '', stderr: '', ...fields });
    const observed = await fixture({ commands: [interrupted] }).observe(pid);
    assert.equal(observed.status, 'unknown', 'An interrupted empty exit 1 is not PID absence');
    assert.equal(JSON.stringify(observed).includes(secret), false);
  }
  assert.equal((await fixture({ natives: [{ count: 0 }] }).observe(pid)).status, 'unknown');
});

test('partial ABI, wrong PID, invalid microseconds, zombie and malformed executable stay unknown', async () => {
  for (const native of [
    nativeResponse({ count: 135 }), nativeResponse({ processId: pid + 1 }),
    nativeResponse({ micros: 1000000n }), nativeResponse({ state: 5 }),
    nativeResponse({ state: 1 }), nativeResponse({ state: 99 }),
    nativeResponse({ executable: 'relative/path' }), nativeResponse({ executable: '/bad\0path' }),
    { ...nativeResponse(), bsd: 'not-base64' }, { ...nativeResponse(), pathCount: 4096 },
  ]) assert.equal((await fixture({ natives: [native] }).observe(pid)).status, 'unknown');
});

test('unavailable tools, timeout, output overflow and missing boot identity are explicit unknowns', async () => {
  for (const [error, reason] of [
    [{ code: 'ENOENT' }, 'DARWIN_PROBE_UNAVAILABLE'],
    [{ killed: true }, 'PROBE_TIMEOUT_OR_INTERRUPTED'],
    [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, 'PROBE_OUTPUT_LIMIT'],
  ]) assert.deepEqual(await fixture({ failure: Object.assign(new Error(secret), error) }).observe(pid),
    { status: 'unknown', reason });
  assert.deepEqual(await fixture({ boot: 'unavailable' }).observe(pid),
    { status: 'unknown', reason: 'DARWIN_BOOT_ID_UNAVAILABLE' });
  assert.equal((await fixture({ commands: ['x'.repeat(65537)] }).observe(pid)).status, 'unknown');
  let calls = 0;
  const observe = createDarwinIdentityProbe({ endianness: 'BE', executeFileImpl: async () => { calls++; } });
  assert.equal((await observe(pid)).reason, 'DARWIN_ABI_UNSUPPORTED');
  for (const value of [0, -1, 0x80000000, 1.5, '12', null]) assert.equal((await observe(value)).reason, 'INVALID_PROCESS_ID');
  assert.equal(calls, 0);
});

test('macOS observes one harmless owned child consistently and then observes its exit', {
  skip: process.platform !== 'darwin', timeout: 30000,
}, async () => {
  const sentinel = 'shift-private-fixture-' + randomUUID();
  const child = spawn(process.execPath, ['-e',
    "process.stdout.write('ready\\n'); process.stdin.resume(); process.stdin.on('end', () => process.exit(0)); setTimeout(() => process.exit(0), 15000);",
    sentinel], { shell: false, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = once(child, 'close');
  try {
    await once(child.stdout, 'data');
    const first = await readProcessIdentity(child.pid);
    const second = await readProcessIdentity(child.pid);
    assert.equal(first.status, 'running', first.reason);
    assert.equal(second.status, 'running', second.reason);
    assert.equal(first.identity.platform, 'darwin');
    assert.equal(identityMatches(first.identity, second.identity), true);
    assert.match(first.identity.creationTime, /^darwin-start-microseconds:[1-9]\d*$/);
    assert.equal(JSON.stringify([first, second]).includes(sentinel), false);
  } finally {
    child.stdin.end();
    await closed;
  }
  const after = await readProcessIdentity(child.pid);
  assert.equal(after.status, 'absent', after.reason);
});
