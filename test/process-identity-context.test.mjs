import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';

const PID = 12345;
const BOOT = '12345678-1234-4234-8234-123456789abc';
const SECRET = 'identity-context-private-command';
const digest = value => createHash('sha256').update(value).digest('hex');
const windowsOutput = () => ({ stdout: JSON.stringify({ status: 'running', identity: {
  platform: 'win32', machine: 'fixture-host', processId: PID,
  creationTime: '2026-12-10T12:00:00.1234567Z', executable: 'C:\\fixture\\owned.exe',
  commandLineSha256: digest(SECRET),
} }), stderr: '' });

function darwinOutput(executable) {
  if (executable === '/usr/sbin/sysctl') return { stdout: BOOT + '\n', stderr: '' };
  if (executable === '/bin/ps') return { stdout: '/usr/bin/owned ' + SECRET + '\n', stderr: '' };
  assert.equal(executable, '/usr/bin/osascript');
  const bsd = Buffer.alloc(136), executableBytes = Buffer.from('/usr/bin/owned');
  bsd.writeUInt32LE(2, 4);
  bsd.writeUInt32LE(PID, 12);
  bsd.writeBigUInt64LE(1900000000n, 120);
  bsd.writeBigUInt64LE(123456n, 128);
  return { stdout: JSON.stringify({ count: 136, bsd: bsd.toString('base64'),
    pathCount: executableBytes.length, executable: executableBytes.toString('base64') }), stderr: '' };
}

function linuxFiles({ onOpen = () => {}, onRead = () => {}, onReadlink = () => {}, closeFailure } = {}) {
  const opened = [], reads = [], links = [], handles = [];
  const stat = Buffer.from(PID + ' (owned fixture) S ' + Array(18).fill('0').join(' ') + ' 120\n');
  const contents = new Map([
    ['/proc/' + PID + '/stat', stat],
    ['/proc/' + PID + '/cmdline', Buffer.from('/usr/bin/owned\0' + SECRET + '\0')],
    ['/proc/sys/kernel/random/boot_id', Buffer.from(BOOT + '\n')],
  ]);
  const fs = {
    async open(file, mode) {
      assert.equal(mode, 'r');
      opened.push(file);
      if (!contents.has(file)) throw Object.assign(new Error('Fixture file absent'), { code: 'ENOENT' });
      const bytes = contents.get(file);
      let offset = 0;
      const record = { file, closes: 0 };
      handles.push(record);
      const handle = {
        async read(buffer, start, length) {
          assert.equal(record.closes, 0);
          reads.push(file);
          const count = Math.min(length, bytes.length - offset);
          bytes.copy(buffer, start, offset, offset + count);
          offset += count;
          onRead(file, count);
          return { bytesRead: count, buffer };
        },
        async close() {
          record.closes++;
          assert.equal(record.closes, 1, 'An acquired descriptor is closed exactly once');
          if (closeFailure && closeFailure.file === file) throw closeFailure.error;
        },
      };
      onOpen(file);
      return handle;
    },
    async readlink(file) {
      links.push(file);
      assert.equal(file, '/proc/' + PID + '/exe');
      onReadlink(file);
      return '/usr/bin/owned';
    },
  };
  return { fs, opened, reads, links, handles };
}

// Evaluate the unmodified production sources with only OS boundaries replaced.
// This runs Windows/Linux/Darwin control paths without a native probe or live PID.
async function subject(platform, { fs: fileAdapter, execute, calls = [],
  env = { SystemRoot: 'C:\\Windows' }, selfPid = PID + 1 } = {}) {
  const files = fileAdapter ?? linuxFiles().fs;
  const executeAdapter = execute ?? (async executable => platform === 'win32'
    ? windowsOutput() : darwinOutput(executable));
  const execFile = () => { throw new Error('The promisified adapter is required'); };
  execFile[promisify.custom] = async (executable, args, options) => {
    calls.push({ executable, args: Array.from(args), timeout: options.timeout, options });
    return executeAdapter(executable, args, options);
  };
  const context = vm.createContext({ Buffer, TextDecoder, TextEncoder,
    process: { platform, env, pid: selfPid } });
  const builtins = new Map([
    ['node:fs/promises', { default: files }],
    ['node:path', { default: path }],
    ['node:os', { default: { hostname: () => 'fixture-host', endianness: () => 'LE' } }],
    ['node:crypto', { createHash }],
    ['node:child_process', { execFile }],
    ['node:util', { promisify }],
    ['node:perf_hooks', { performance }],
  ]);
  const modules = new Map();
  const sourceRoot = new URL('../src/', import.meta.url);
  function resolve(specifier, referencing) {
    const id = specifier.startsWith('node:') ? specifier : new URL(specifier, referencing.identifier).href;
    if (modules.has(id)) return modules.get(id);
    let module;
    if (builtins.has(id)) {
      const exports = builtins.get(id);
      module = new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
      }, { context, identifier: id });
    } else {
      assert.ok(id.startsWith(sourceRoot.href), 'Only the current production source graph is loaded');
      module = new vm.SourceTextModule(readFileSync(new URL(id), 'utf8'), { context, identifier: id });
    }
    modules.set(id, module);
    return module;
  }
  const entry = new vm.SourceTextModule(
    "export { readProcessIdentity, identityMatches } from './process-identity.mjs';\n" +
    "export { createDarwinIdentityProbe } from './process-identity-darwin.mjs';\n" +
    "export { createExecutionContext, isExecutionControlError } from './execution-context.mjs';\n" +
    "export { ShiftError } from './errors.mjs';\n",
    { context, identifier: new URL('identity-context-test-entry.mjs', sourceRoot).href });
  await entry.link(resolve);
  await entry.evaluate();
  return { api: entry.namespace, calls };
}

test('Windows identity isolates inherited PowerShell module paths without changing its probe', async () => {
  const env = Object.freeze({
    SystemRoot: 'C:\\Windows', Path: 'C:\\retained-bin', CUSTOM_SETTING: 'retained',
    PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules',
    pSmOdUlEpAtH: 'C:\\portable\\powershell-7.7.1\\Modules',
  });
  const { api, calls } = await subject('win32', { env });
  const observed = await api.readProcessIdentity(PID);
  assert.equal(observed.status, 'running');
  assert.equal(api.identityMatches(observed.identity, observed.identity), true);
  assert.equal(calls.length, 1);
  const call = calls[0];
  assert.equal(call.executable, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  assert.deepEqual(call.args.slice(0, 3), ['-NoLogo', '-NonInteractive', '-Command']);
  assert.equal(call.args.some(arg => arg.toLowerCase() === '-noprofile'), false,
    'The installed PowerShell profile must stay enabled');
  assert.equal(call.options.shell, false);
  assert.equal(call.options.windowsHide, true);
  assert.equal(call.options.encoding, 'utf8');
  assert.equal(call.options.maxBuffer, 65536);
  assert.equal(call.options.timeout, 5000);
  assert.notEqual(call.options.env, env, 'Only the child environment is changed');
  assert.deepEqual({ ...call.options.env }, {
    SystemRoot: 'C:\\Windows', Path: 'C:\\retained-bin', CUSTOM_SETTING: 'retained',
  });
  assert.equal(env.PSModulePath, 'C:\\Program Files\\PowerShell\\7\\Modules');
  assert.equal(env.pSmOdUlEpAtH, 'C:\\portable\\powershell-7.7.1\\Modules');
});

function clockBudget(api, duration = 50) {
  let clock = 0;
  const operationContext = api.createExecutionContext({ deadlineMs: duration }, { now: () => clock });
  return { operationContext, runtime: { operationContext }, set: value => { clock = value; },
    advance: value => { clock += value; } };
}

test('expired and invalid identity contexts refuse each platform before OS I/O', async t => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    await t.test(platform, async () => {
      const files = linuxFiles(), calls = [];
      const { api } = await subject(platform, { fs: files.fs, calls });
      const budget = clockBudget(api, 1);
      budget.set(1);
      await assert.rejects(api.readProcessIdentity(PID, budget.runtime),
        error => api.isExecutionControlError(error) && error.code === 'RUN_DEADLINE_EXCEEDED');
      await assert.rejects(api.readProcessIdentity(PID, { operationContext: { remainingMs: () => -1 } }),
        error => api.isExecutionControlError(error) && error.code === 'RUN_CONTEXT_INVALID');
      assert.equal(calls.length, 0);
      assert.equal(files.opened.length, 0);
      assert.equal(files.links.length, 0);
    });
  }
});

test('Windows probe timeouts use the same positive remaining budget and retain the no-runtime cap', async t => {
  for (const [name, selfPid] of [['self', PID], ['another process', PID + 1]]) {
    await t.test(name, async () => {
      const { api, calls } = await subject('win32', { selfPid });
      const budget = clockBudget(api, 50);
      budget.set(19);
      assert.equal((await api.readProcessIdentity(PID, budget.runtime)).status, 'running');
      budget.set(43);
      assert.equal((await api.readProcessIdentity(PID, budget.runtime)).status, 'running');
      assert.equal((await api.readProcessIdentity(PID)).status, 'running');
      assert.deepEqual(calls.map(call => call.timeout), [31, 7, 5000]);
      for (const call of calls) {
        assert.equal(call.options.shell, false);
        assert.equal(call.options.maxBuffer, 65536);
        assert.ok(call.timeout > 0);
      }
      budget.set(50);
      await assert.rejects(api.readProcessIdentity(PID, budget.runtime),
        error => api.isExecutionControlError(error) && error.code === 'RUN_DEADLINE_EXCEEDED');
      assert.equal(calls.length, 3, 'Expiry prevents a new self or foreign process query');
    });
  }
});

test('Windows self observations preserve unavailable, incomplete and mismatched evidence', async t => {
  const changed = mutate => {
    const output = windowsOutput(), value = JSON.parse(output.stdout);
    mutate(value);
    return { ...output, stdout: JSON.stringify(value) };
  };
  const cases = [
    ['missing creation time', () => changed(value => { delete value.identity.creationTime; }),
      'unknown', 'IDENTITY_FIELDS_UNAVAILABLE'],
    ['different PID', () => changed(value => { value.identity.processId++; }),
      'unknown', 'CIM_RESPONSE_INVALID'],
    ['diagnostic output', () => ({ ...windowsOutput(), stderr: SECRET }),
      'unknown', 'CIM_PROBE_DIAGNOSTIC'],
    ['interrupted probe', () => { throw Object.assign(new Error(SECRET), { killed: true }); },
      'unknown', 'PROBE_TIMEOUT_OR_INTERRUPTED'],
    ['absent process', () => ({ stdout: JSON.stringify({ status: 'absent', reason: 'PROCESS_NOT_FOUND' }), stderr: '' }),
      'absent', 'PROCESS_NOT_FOUND'],
  ];
  for (const [name, execute, status, reason] of cases) {
    await t.test(name, async () => {
      const { api, calls } = await subject('win32', { selfPid: PID, execute });
      const observed = await api.readProcessIdentity(PID, clockBudget(api).runtime);
      assert.equal(observed.status, status);
      assert.equal(observed.reason, reason);
      assert.equal(observed.identity, undefined, 'No identity is invented for a self refusal');
      assert.equal(JSON.stringify(observed).includes(SECRET), false);
      assert.equal(calls.length, 1, 'The primitive does not add a replacement self query');
    });
  }
});

test('only nominal RUN control errors escape identity classification, with the original object', async t => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    await t.test(platform, async () => {
      let failure;
      const { api } = await subject(platform, {
        execute: async () => { throw failure; },
        fs: { async open() { throw failure; }, async readlink() { throw failure; } },
      });
      failure = new api.ShiftError('RUN_CONTEXT_INVALID', 'Original context failure');
      await assert.rejects(api.readProcessIdentity(PID, clockBudget(api).runtime), error => error === failure);
      failure = Object.assign(new Error('ordinary provider refusal'), { code: 'RUN_CONTEXT_INVALID' });
      assert.equal((await api.readProcessIdentity(PID, clockBudget(api).runtime)).status, 'unknown');
    });
  }
});

test('Linux expiry closes acquired descriptors once and preserves the primary before any fallback probe', async t => {
  const bootPath = '/proc/sys/kernel/random/boot_id';
  for (const seam of ['open', 'read']) {
    await t.test(seam, async () => {
      let budget;
      const closeFailure = Object.assign(new Error('close refused'), { code: 'EIO' });
      const expire = file => { if (file === bootPath) budget.set(50); };
      const files = linuxFiles({ onOpen: seam === 'open' ? expire : undefined,
        onRead: seam === 'read' ? expire : undefined,
        closeFailure: { file: bootPath, error: closeFailure } });
      const { api } = await subject('linux', { fs: files.fs });
      budget = clockBudget(api);
      await assert.rejects(api.readProcessIdentity(PID, budget.runtime), error => {
        assert.equal(api.isExecutionControlError(error), true);
        assert.equal(error.code, 'RUN_DEADLINE_EXCEEDED');
        assert.ok(error.cleanupErrors?.some(item => item.code === 'EIO'),
          'A failed required close is visible without replacing the original control failure');
        assert.equal(JSON.stringify(error).includes(SECRET), false);
        return true;
      });
      assert.deepEqual(files.opened, ['/proc/' + PID + '/stat', bootPath]);
      assert.equal(files.links.length, 0);
      assert.ok(files.handles.every(handle => handle.closes === 1));
    });
  }
});

test('Linux does not open cmdline or re-probe stat after the readlink budget expires', async () => {
  let budget;
  const files = linuxFiles({ onReadlink: () => budget.set(50) });
  const { api } = await subject('linux', { fs: files.fs });
  budget = clockBudget(api);
  await assert.rejects(api.readProcessIdentity(PID, budget.runtime),
    error => api.isExecutionControlError(error) && error.code === 'RUN_DEADLINE_EXCEEDED');
  assert.deepEqual(files.opened, ['/proc/' + PID + '/stat', '/proc/sys/kernel/random/boot_id']);
  assert.equal(files.links.length, 1);
  assert.ok(files.handles.every(handle => handle.closes === 1));
});

test('Darwin public and direct observations receive a fresh per-call port to the original context', async () => {
  let budget;
  const execute = async executable => { const result = darwinOutput(executable); budget.advance(1); return result; };
  const { api, calls } = await subject('darwin', { execute });
  budget = clockBudget(api, 30);
  assert.equal((await api.readProcessIdentity(PID, budget.runtime)).status, 'running');
  assert.deepEqual(calls.map(call => call.timeout), [30, 29, 28, 27, 26, 25]);
  const secondCalls = [];
  const observe = api.createDarwinIdentityProbe({ machine: 'fixture-host', endianness: 'LE',
    executeFileImpl: async (executable, args, options) => {
      secondCalls.push(options.timeout);
      return execute(executable);
    } });
  budget = clockBudget(api, 50);
  assert.equal((await observe(PID, budget.runtime)).status, 'running');
  assert.deepEqual(secondCalls, [50, 49, 48, 47, 46, 45]);
});

test('Darwin mid-probe expiry performs no later query and exposes no raw command bytes', async () => {
  let budget, queryCount = 0;
  const { api } = await subject('darwin', { execute: async executable => {
    const result = darwinOutput(executable);
    if (++queryCount === 3) budget.set(50);
    return result;
  } });
  budget = clockBudget(api);
  await assert.rejects(api.readProcessIdentity(PID, budget.runtime), error => {
    assert.equal(api.isExecutionControlError(error), true);
    assert.equal(error.code, 'RUN_DEADLINE_EXCEEDED');
    assert.equal(JSON.stringify(error).includes(SECRET), false);
    return true;
  });
  assert.equal(queryCount, 3);
});

test('a completed Windows identity survives late control expiry as a normalized observation', async t => {
  for (const [name, selfPid] of [['self', PID], ['another process', PID + 1]]) {
    await t.test(name, async () => {
      let budget;
      const { api } = await subject('win32', { selfPid, execute: async () => {
        const result = windowsOutput();
        budget.set(50);
        return result;
      } });
      budget = clockBudget(api);
      await assert.rejects(api.readProcessIdentity(PID, budget.runtime), error => {
        assert.equal(api.isExecutionControlError(error), true);
        assert.equal(error.code, 'RUN_DEADLINE_EXCEEDED');
        assert.equal(error.result?.status, 'running');
        assert.equal(api.identityMatches(error.result.identity, error.result.identity), true);
        assert.equal(JSON.stringify(error).includes(SECRET), false);
        return true;
      });
    });
  }
});
