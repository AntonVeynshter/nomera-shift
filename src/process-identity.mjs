// Process identity is an observation, not a lease or permission to stop a process.
// Windows is the packaged pilot target. Linux and Darwin also have local
// observation drivers; this module alone does not qualify a platform release
// or a model-client lifecycle/handoff.
// Sources:
// https://learn.microsoft.com/windows/win32/cimwin32prov/win32-process
// https://learn.microsoft.com/powershell/module/cimcmdlets/get-ciminstance
// https://docs.kernel.org/filesystems/proc.html
// https://docs.kernel.org/admin-guide/sysctl/kernel.html#random
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { observeDarwinIdentity } from './process-identity-darwin.mjs';
import { windowsPowerShellEnvironment } from './windows-powershell-environment.mjs';
import { createExecutionContext, requireExecutionBudget, remainingExecutionMs,
  isExecutionControlError, awaitExecutionPhase } from './execution-context.mjs';

const executeFile = promisify(execFile);
const SHA256 = /^[a-f0-9]{64}$/;
const BOOT_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const WINDOWS_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,7})?Z$/;
const MAX_QUERY_BYTES = 65536;
const QUERY_TIMEOUT_MS = 5000;

const hash = (value) => createHash('sha256').update(value).digest('hex');
const unknown = (reason) => ({ status: 'unknown', reason });
const absent = (reason) => ({ status: 'absent', reason });
const validPid = (value) => Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff;
const missing = (error) => error?.code === 'ENOENT' || error?.code === 'ESRCH';

function canonicalFields(value) {
  if (!value || !['win32', 'linux', 'darwin'].includes(value.platform) || !validPid(value.processId)) return null;
  if (typeof value.machine !== 'string' || !value.machine || value.machine.length > 256 || /[\x00-\x1f\x7f]/.test(value.machine)) return null;
  if (typeof value.executable !== 'string' || !value.executable || value.executable.length > 32768 || value.executable.includes('\0')) return null;
  if (typeof value.commandLineSha256 !== 'string' || !SHA256.test(value.commandLineSha256)) return null;
  if (value.platform === 'win32') {
    if (!path.win32.isAbsolute(value.executable) || typeof value.creationTime !== 'string' ||
        !WINDOWS_UTC.test(value.creationTime) || !Number.isFinite(Date.parse(value.creationTime)) || value.bootId != null) return null;
  } else {
    if (!path.posix.isAbsolute(value.executable) || typeof value.creationTime !== 'string' ||
        typeof value.bootId !== 'string' || !BOOT_ID.test(value.bootId)) return null;
    const validBirth = value.platform === 'linux'
      ? /^linux-start-ticks:(?:0|[1-9]\d*)$/.test(value.creationTime)
      : /^darwin-start-microseconds:[1-9]\d*$/.test(value.creationTime);
    if (!validBirth) return null;
    if (value.platform === 'darwin' && value.processId > 0x7fffffff) return null;
  }
  return ['shift-process-identity-v1', value.platform, value.machine, value.processId,
    value.creationTime, value.executable, value.commandLineSha256, value.bootId ?? null];
}

function finishIdentity(fields) {
  const canonical = canonicalFields(fields);
  if (!canonical) return unknown('IDENTITY_FIELDS_UNAVAILABLE');
  return { status: 'running', identity: { ...fields, startFingerprint: hash(JSON.stringify(canonical)) } };
}

/** Compare two complete identity objects, not the status envelopes or PID alone. */
export function identityMatches(expected, actual) {
  try {
    const left = canonicalFields(expected), right = canonicalFields(actual);
    if (!left || !right || !SHA256.test(expected.startFingerprint ?? '') || !SHA256.test(actual.startFingerprint ?? '')) return false;
    const leftHash = hash(JSON.stringify(left)), rightHash = hash(JSON.stringify(right));
    return expected.startFingerprint === leftHash && actual.startFingerprint === rightHash && leftHash === rightHash;
  } catch {
    return false;
  }
}

// The script hashes the command line inside PowerShell. Neither stdout nor an
// error response contains its raw value. The process operand is a validated PID.
function windowsProbeScript(pid) {
  // This caller must remain alive to receive its own observation, so its PID
  // cannot be reused across this await. Other processes still need both reads.
  const observingSelf = pid === process.pid;
  return `$ErrorActionPreference = 'Stop';
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false);
function Safe-Unknown([string] $reason) { @{status='unknown'; reason=$reason} | ConvertTo-Json -Compress }
function Read-Identity {
  $items = @(Get-CimInstance -ClassName Win32_Process -Filter 'ProcessId = ${pid}' -Property ProcessId,CreationDate,ExecutablePath,CommandLine,CSName -OperationTimeoutSec 3 -ErrorAction Stop);
  if ($items.Count -eq 0) { return $null }
  if ($items.Count -ne 1) { throw 'AMBIGUOUS_PROCESS' }
  $item = $items[0];
  if ($null -eq $item.CreationDate -or [string]::IsNullOrEmpty($item.ExecutablePath) -or [string]::IsNullOrEmpty($item.CommandLine) -or [string]::IsNullOrEmpty($item.CSName)) { throw 'INCOMPLETE_IDENTITY' }
  $sha = [System.Security.Cryptography.SHA256]::Create();
  try { $digest = [System.BitConverter]::ToString($sha.ComputeHash([System.Text.Encoding]::UTF8.GetBytes([string]$item.CommandLine))).Replace('-','').ToLowerInvariant() } finally { $sha.Dispose() }
  return [ordered]@{platform='win32'; machine=[string]$item.CSName; processId=[long]$item.ProcessId; creationTime=$item.CreationDate.ToUniversalTime().ToString('o',[System.Globalization.CultureInfo]::InvariantCulture); executable=[string]$item.ExecutablePath; commandLineSha256=$digest}
}
try {
  $first = Read-Identity;
  if ($null -eq $first) { @{status='absent'; reason='PROCESS_NOT_FOUND'} | ConvertTo-Json -Compress; exit 0 }
  if (${observingSelf ? '$true' : '$false'}) {
    @{status='running'; identity=$first} | ConvertTo-Json -Compress -Depth 3; exit 0
  }
  $second = Read-Identity;
  if ($null -eq $second) { @{status='absent'; reason='PROCESS_DISAPPEARED_DURING_PROBE'} | ConvertTo-Json -Compress; exit 0 }
  foreach ($field in @('platform','machine','processId','creationTime','executable','commandLineSha256')) {
    if ($first[$field] -cne $second[$field]) { Safe-Unknown 'IDENTITY_CHANGED_DURING_PROBE'; exit 0 }
  }
  @{status='running'; identity=$second} | ConvertTo-Json -Compress -Depth 3
} catch { Safe-Unknown 'CIM_QUERY_FAILED_OR_INCOMPLETE' }
`;
}

async function readWindowsIdentity(pid, operationContext) {
  const windowsRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  if (!/^[a-z]:[\\/]/i.test(windowsRoot)) return unknown('POWERSHELL_LOCATION_UNAVAILABLE');
  const executable = path.win32.join(windowsRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  let output;
  try {
    const result = await executeFile(executable, ['-NoLogo', '-NonInteractive', '-Command', windowsProbeScript(pid)], {
      encoding: 'utf8', timeout: Math.min(QUERY_TIMEOUT_MS, requireExecutionBudget(operationContext)), maxBuffer: MAX_QUERY_BYTES,
      windowsHide: true, shell: false, env: windowsPowerShellEnvironment(executable),
    });
    if (result.stderr.trim()) return unknown('CIM_PROBE_DIAGNOSTIC');
    output = JSON.parse(result.stdout.replace(/^\uFEFF/, '').trim());
  } catch (error) {
    if (isExecutionControlError(error)) throw error;
    if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return unknown('PROBE_OUTPUT_LIMIT');
    if (error?.code === 'ENOENT') return unknown('POWERSHELL_UNAVAILABLE');
    if (error?.killed) return unknown('PROBE_TIMEOUT_OR_INTERRUPTED');
    return unknown('CIM_PROBE_FAILED');
  }
  if (output?.status === 'absent' && ['PROCESS_NOT_FOUND', 'PROCESS_DISAPPEARED_DURING_PROBE'].includes(output.reason)) return absent(output.reason);
  if (output?.status === 'unknown' && ['IDENTITY_CHANGED_DURING_PROBE', 'CIM_QUERY_FAILED_OR_INCOMPLETE'].includes(output.reason)) return unknown(output.reason);
  const item = output?.identity;
  if (output?.status !== 'running' || item?.platform !== 'win32' || item.processId !== pid) return unknown('CIM_RESPONSE_INVALID');
  // Explicit projection also prevents unexpected/raw CIM fields leaking out.
  return finishIdentity({ platform: 'win32', machine: item.machine, processId: pid,
    creationTime: item.creationTime, executable: item.executable, commandLineSha256: item.commandLineSha256 });
}

async function readBounded(file, maximum, operationContext) {
  requireExecutionBudget(operationContext);
  let handle, primary, failed = false;
  try {
    handle = await fs.open(file, 'r');
    requireExecutionBudget(operationContext);
    const chunks = [];
    let total = 0;
    while (total <= maximum) {
      requireExecutionBudget(operationContext);
      const buffer = Buffer.alloc(Math.min(8192, maximum + 1 - total));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      requireExecutionBudget(operationContext);
      if (bytesRead === 0) return Buffer.concat(chunks, total);
      total += bytesRead;
      if (total > maximum) throw Object.assign(new Error('IDENTITY_OUTPUT_LIMIT'), { code: 'IDENTITY_OUTPUT_LIMIT' });
      chunks.push(buffer.subarray(0, bytesRead));
    }
    throw Object.assign(new Error('IDENTITY_OUTPUT_LIMIT'), { code: 'IDENTITY_OUTPUT_LIMIT' });
  } catch (error) {
    primary = error;
    failed = true;
    throw error;
  } finally {
    if (handle) {
      try { await handle.close(); }
      catch (error) {
        if (!failed) throw error;
        if (primary instanceof Error) {
          try {
            primary.cleanupErrors = [...(primary.cleanupErrors ?? []), {
              phase: 'close-process-identity', file, code: error?.code ?? 'IO_ERROR',
              message: error?.message ?? String(error),
            }];
          } catch { /* Keep the original failure if secondary annotation fails. */ }
        }
      }
    }
  }
}

async function readLinuxStat(pid, operationContext) {
  const text = (await readBounded(`/proc/${pid}/stat`, 16384, operationContext)).toString('utf8');
  // The comm field may itself contain spaces or parentheses; the following
  // fields contain neither. Field 22 (starttime) is index 19 after comm.
  const close = text.lastIndexOf(')');
  if (!text.startsWith(`${pid} (`) || close < 0) throw Object.assign(new Error('STAT_INVALID'), { code: 'STAT_INVALID' });
  const fields = text.slice(close + 1).trim().split(/\s+/);
  if (fields.length < 20 || !/^[A-Za-z]$/.test(fields[0]) || !/^(?:0|[1-9]\d*)$/.test(fields[19])) throw Object.assign(new Error('STAT_INVALID'), { code: 'STAT_INVALID' });
  return { state: fields[0], ticks: fields[19] };
}

async function readLinuxParts(pid, operationContext) {
  requireExecutionBudget(operationContext);
  const executable = await fs.readlink(`/proc/${pid}/exe`);
  requireExecutionBudget(operationContext);
  const commandLine = await readBounded(`/proc/${pid}/cmdline`, MAX_QUERY_BYTES, operationContext);
  if (commandLine.length === 0) throw Object.assign(new Error('COMMAND_LINE_UNAVAILABLE'), { code: 'COMMAND_LINE_UNAVAILABLE' });
  return { executable, commandLineSha256: hash(commandLine) };
}

async function readLinuxIdentity(pid, operationContext) {
  let first;
  try {
    first = await readLinuxStat(pid, operationContext);
  } catch (error) {
    if (isExecutionControlError(error)) throw error;
    return missing(error) ? absent('PROCESS_NOT_FOUND') : unknown('PROC_STAT_UNAVAILABLE');
  }
  if (['Z', 'X', 'x'].includes(first.state)) return unknown('PROCESS_NOT_EXECUTING');
  try {
    const bootId = (await readBounded('/proc/sys/kernel/random/boot_id', 128, operationContext)).toString('ascii').trim();
    const before = await readLinuxParts(pid, operationContext);
    const middle = await readLinuxStat(pid, operationContext);
    const after = await readLinuxParts(pid, operationContext);
    const last = await readLinuxStat(pid, operationContext);
    if (first.ticks !== middle.ticks || first.ticks !== last.ticks ||
        before.executable !== after.executable || before.commandLineSha256 !== after.commandLineSha256) return unknown('IDENTITY_CHANGED_DURING_PROBE');
    if (['Z', 'X', 'x'].includes(middle.state) || ['Z', 'X', 'x'].includes(last.state)) return unknown('PROCESS_NOT_EXECUTING');
    // Start ticks are the kernel's birth identity, not a fabricated wall time.
    return finishIdentity({ platform: 'linux', machine: os.hostname(), processId: pid,
      creationTime: `linux-start-ticks:${first.ticks}`, executable: after.executable,
      commandLineSha256: after.commandLineSha256, bootId });
  } catch (error) {
    if (isExecutionControlError(error)) throw error;
    // An unavailable boot_id/exe/cmdline alone is not evidence of PID absence.
    // Do not start a diagnostic re-probe after the original budget is exhausted.
    if (remainingExecutionMs(operationContext) > 0) {
      try { await readLinuxStat(pid, operationContext); } catch (checkError) {
        if (isExecutionControlError(checkError)) throw checkError;
        if (missing(checkError)) return absent('PROCESS_DISAPPEARED_DURING_PROBE');
      }
    }
    if (error?.code === 'IDENTITY_OUTPUT_LIMIT') return unknown('IDENTITY_OUTPUT_LIMIT');
    return unknown('PROC_IDENTITY_UNAVAILABLE');
  }
}

/**
 * Observe one concrete process. No signal is sent, no environment is read from
 * the target, and no raw command line or exception is returned. Unsupported or
 * incomplete evidence remains unknown. Callers must retain terminal receipts
 * separately: a vanished PID cannot establish the operation's exit outcome.
 */
export async function readProcessIdentity(pid, runtime = {}) {
  if (!validPid(pid)) return unknown('INVALID_PROCESS_ID');
  const operationContext = createExecutionContext(runtime);
  // Only a normalized observation may be retained on a late control failure.
  // Raw /proc buffers, command lines and subprocess diagnostics stay private.
  return awaitExecutionPhase(async () => {
    try {
      if (process.platform === 'win32') return await readWindowsIdentity(pid, operationContext);
      if (process.platform === 'linux') return await readLinuxIdentity(pid, operationContext);
      if (process.platform === 'darwin') {
        try {
          const observed = await observeDarwinIdentity(pid, { operationContext });
          return observed.status === 'running' ? finishIdentity(observed.identity) : observed;
        } catch (error) {
          if (isExecutionControlError(error) && error.result?.status === 'running') {
            error.result = finishIdentity(error.result.identity);
          }
          throw error;
        }
      }
      return unknown('PLATFORM_UNSUPPORTED');
    } catch (error) {
      if (isExecutionControlError(error)) throw error;
      return unknown('IDENTITY_PROBE_FAILED');
    }
  }, operationContext);
}
