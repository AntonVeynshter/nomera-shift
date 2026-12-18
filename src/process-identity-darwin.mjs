// Darwin's LP64 proc_bsdinfo supplies the kernel birth time in microseconds.
// The legacy ps command/absence probe remains; its second-resolution lstart is
// never used as the process generation. JXA calls only local C/Foundation APIs,
// without Apple Events, a compiler, Python, signals or target environment reads.
// ABI references: Apple SDK sys/proc_info.h, sys/proc.h and libproc.h.
// https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/proc_info.h
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createExecutionContext, requireExecutionBudget,
  isExecutionControlError, awaitExecutionPhase } from './execution-context.mjs';

const executeFile = promisify(execFile);
const MAX_QUERY_BYTES = 65536;
const BOOT_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const unknown = (reason) => ({ status: 'unknown', reason });
const absent = (reason) => ({ status: 'absent', reason });

// PROC_PIDTBSDINFO=3, sizeof(proc_bsdinfo)=136 on the supported little-endian
// 64-bit Darwin ABI. A changed/short result is refused, never partially decoded.
// proc_pidpath resolves the executable instead of guessing it from argv/comm.
const NATIVE_PROBE = `
ObjC.import('Foundation');
ObjC.bindFunction('proc_pidinfo', ['int', ['int', 'int', 'uint64_t', 'void *', 'int']]);
ObjC.bindFunction('proc_pidpath', ['int', ['int', 'void *', 'uint32_t']]);
function run(argv) {
  var pid = Number(argv[0]);
  if (argv.length !== 1 || !Number.isInteger(pid) || pid <= 0 || pid > 2147483647)
    return JSON.stringify({ count: 0 });
  var bsd = $.NSMutableData.dataWithLength(136);
  var count = $.proc_pidinfo(pid, 3, 0, bsd.mutableBytes, 136);
  if (count !== 136) return JSON.stringify({ count: count });
  var executable = $.NSMutableData.dataWithLength(4096);
  var pathCount = $.proc_pidpath(pid, executable.mutableBytes, 4096);
  if (pathCount > 0 && pathCount < 4096) executable.length = pathCount;
  return JSON.stringify({ count: count, bsd: ObjC.unwrap(bsd.base64EncodedStringWithOptions(0)),
    pathCount: pathCount, executable: pathCount > 0 && pathCount < 4096
      ? ObjC.unwrap(executable.base64EncodedStringWithOptions(0)) : null });
}
`;

function decodeBase64(text, count) {
  if (typeof text !== 'string' || text.length !== Math.ceil(count / 3) * 4) return null;
  const bytes = Buffer.from(text, 'base64');
  return bytes.length === count && bytes.toString('base64') === text ? bytes : null;
}

function probeFailure(error) {
  if (isExecutionControlError(error)) throw error;
  if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return unknown('PROBE_OUTPUT_LIMIT');
  if (error?.code === 'ENOENT') return unknown('DARWIN_PROBE_UNAVAILABLE');
  if (error?.killed) return unknown('PROBE_TIMEOUT_OR_INTERRUPTED');
  return unknown('DARWIN_PROBE_FAILED');
}

/** Dependency injection is for deterministic observation tests, not authority. */
export function createDarwinIdentityProbe({
  executeFileImpl = executeFile, machine = os.hostname(), endianness = os.endianness(),
} = {}) {
  const options = { encoding: 'utf8', timeout: 2500, maxBuffer: MAX_QUERY_BYTES,
    shell: false, env: { ...process.env, LC_ALL: 'C' } };

  async function query(executable, args, operationContext) {
    const result = await executeFileImpl(executable, args, {
      ...options, timeout: Math.min(options.timeout, requireExecutionBudget(operationContext)),
    });
    requireExecutionBudget(operationContext);
    if (typeof result?.stdout !== 'string' || typeof result?.stderr !== 'string' ||
        Buffer.byteLength(result.stdout) > MAX_QUERY_BYTES ||
        Buffer.byteLength(result.stderr) > MAX_QUERY_BYTES) {
      throw Object.assign(new Error('PROBE_OUTPUT_LIMIT'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    }
    if (result.stderr.trim()) throw new Error('PROBE_DIAGNOSTIC');
    return result.stdout;
  }

  async function native(pid, operationContext) {
    let output;
    try {
      output = JSON.parse((await query('/usr/bin/osascript',
        ['-l', 'JavaScript', '-e', NATIVE_PROBE, String(pid)], operationContext)).trim());
    } catch (error) {
      if (error instanceof SyntaxError) return unknown('DARWIN_NATIVE_RESPONSE_INVALID');
      return probeFailure(error);
    }
    if (output?.count !== 136) return unknown('DARWIN_NATIVE_IDENTITY_UNAVAILABLE');
    const bytes = decodeBase64(output.bsd, 136);
    if (!bytes || bytes.readUInt32LE(12) !== pid) return unknown('DARWIN_NATIVE_RESPONSE_INVALID');
    const state = bytes.readUInt32LE(4);
    if (state === 1 || state === 5) return unknown('PROCESS_NOT_EXECUTING'); // SIDL / SZOMB.
    if (![2, 3, 4].includes(state)) return unknown('DARWIN_NATIVE_RESPONSE_INVALID');
    const seconds = bytes.readBigUInt64LE(120), micros = bytes.readBigUInt64LE(128);
    if (seconds === 0n || micros > 999999n) return unknown('DARWIN_NATIVE_RESPONSE_INVALID');
    if (!Number.isInteger(output.pathCount) || output.pathCount < 1 || output.pathCount >= 4096)
      return unknown('DARWIN_EXECUTABLE_UNAVAILABLE');
    const pathBytes = decodeBase64(output.executable, output.pathCount);
    if (!pathBytes) return unknown('DARWIN_NATIVE_RESPONSE_INVALID');
    let executable;
    try { executable = new TextDecoder('utf-8', { fatal: true }).decode(pathBytes); }
    catch { return unknown('DARWIN_EXECUTABLE_UNAVAILABLE'); }
    if (!path.posix.isAbsolute(executable) || executable.includes('\0'))
      return unknown('DARWIN_EXECUTABLE_UNAVAILABLE');
    return { status: 'running', creationTime: 'darwin-start-microseconds:' + (seconds * 1000000n + micros),
      executable };
  }

  async function command(pid, operationContext) {
    try {
      // -ww prevents terminal-width truncation. Hash the whole returned record,
      // not a guessed split of argv. It never leaves this module as raw text.
      const stdout = await query('/bin/ps', ['-ww', '-p', String(pid), '-o', 'command='], operationContext);
      if (!stdout.trim() || !stdout.endsWith('\n')) return unknown('DARWIN_COMMAND_UNAVAILABLE');
      return { status: 'running', commandLineSha256: createHash('sha256').update(stdout).digest('hex') };
    } catch (error) {
      // A failure, denied query or timeout is not evidence that the PID is gone.
      if (error?.code === 1 && !error.killed && error.signal == null &&
          typeof error.stdout === 'string' && !error.stdout.trim() &&
          typeof error.stderr === 'string' && !error.stderr.trim()) return absent('PROCESS_NOT_FOUND');
      return probeFailure(error);
    }
  }

  return async function observe(pid, runtime = {}) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return unknown('INVALID_PROCESS_ID');
    if (endianness !== 'LE') return unknown('DARWIN_ABI_UNSUPPORTED');
    // The exported singleton keeps configuration, never a request's budget.
    const operationContext = createExecutionContext(runtime);
    return awaitExecutionPhase(async () => {
      try {
        const bootId = (await query('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], operationContext)).trim().toLowerCase();
        if (!BOOT_ID.test(bootId)) return unknown('DARWIN_BOOT_ID_UNAVAILABLE');
        const first = await native(pid, operationContext), before = await command(pid, operationContext);
        if (before.status === 'absent') return absent(first.status === 'running'
          ? 'PROCESS_DISAPPEARED_DURING_PROBE' : 'PROCESS_NOT_FOUND');
        if (before.status !== 'running') return before;
        if (first.status !== 'running') return first;
        const middle = await native(pid, operationContext), after = await command(pid, operationContext);
        if (after.status === 'absent') return absent('PROCESS_DISAPPEARED_DURING_PROBE');
        if (after.status !== 'running') return after;
        if (middle.status !== 'running') return middle;
        const last = await native(pid, operationContext);
        if (last.status !== 'running') return last;
        if (first.creationTime !== middle.creationTime || first.creationTime !== last.creationTime ||
            first.executable !== middle.executable || first.executable !== last.executable ||
            before.commandLineSha256 !== after.commandLineSha256) return unknown('IDENTITY_CHANGED_DURING_PROBE');
        return { status: 'running', identity: { platform: 'darwin', machine, processId: pid,
          creationTime: first.creationTime, executable: last.executable,
          commandLineSha256: after.commandLineSha256, bootId } };
      } catch (error) {
        return probeFailure(error);
      }
    }, operationContext);
  };
}

export const observeDarwinIdentity = createDarwinIdentityProbe();
