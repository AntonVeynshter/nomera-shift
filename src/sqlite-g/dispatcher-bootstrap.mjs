// Transient launcher custody on macOS and Linux. This process never admits writers,
// opens databases, or owns a launch marker. The fixed dispatcher alone adopts it.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PROTOCOL, isUuid, validateScope } from './protocol.mjs';

const ENTRY = fileURLToPath(new URL('./dispatcher-entry.mjs', import.meta.url));
const REPORT_PROTOCOL = 'shift-g-bootstrap/1';
const LIMIT = 4096;
const args = process.argv.slice(2);
const creatorPid = process.ppid;
const identity = createHash('sha256').update(JSON.stringify([REPORT_PROTOCOL, ...args, creatorPid])).digest('hex');
const validPid = pid => Number.isSafeInteger(pid) && pid > 0;
let attempted = false;
let dispatcherPid = null;

async function readClaim(file) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const bytes = Buffer.alloc(LIMIT + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    if (bytesRead === 0 || bytesRead > LIMIT) throw new Error('claim-size');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, bytesRead)));
  } finally { if (handle) await handle.close(); }
}
function report(outcome, reason = null) {
  return { protocol: REPORT_PROTOCOL, identity, outcome, dispatcherPid, reason };
}
async function launch() {
  if (process.platform === 'win32' || args.length !== 7 || !validPid(creatorPid)) throw new Error('bootstrap-arguments');
  const [endpoint, scope, idleText, markerPath, claimPath, token, deadlineText] = args;
  validateScope(scope);
  const idleMs = Number(idleText);
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.includes('\0') ||
      !path.isAbsolute(markerPath) || !path.isAbsolute(claimPath) || !isUuid(token) ||
      !Number.isSafeInteger(idleMs) || idleMs < 1 || idleMs > 2147483647 || String(idleMs) !== idleText ||
      !/^-?[0-9]+$/.test(deadlineText)) throw new Error('bootstrap-arguments');
  const deadlineNs = BigInt(deadlineText);
  if (deadlineNs.toString() !== deadlineText) throw new Error('bootstrap-deadline-format');
  const claim = await readClaim(claimPath);
  if (!claim || claim.protocol !== PROTOCOL || claim.endpoint !== endpoint || claim.scope !== scope ||
      claim.token !== token || claim.launcherPid !== creatorPid || !validPid(claim.launcherPid)) {
    throw new Error('bootstrap-claim-mismatch');
  }
  if (process.ppid !== creatorPid) throw new Error('bootstrap-parent-changed');
  // Qualified Node 24.22.0 on Darwin uses the same mach_continuous_time-based
  // uv_hrtime in both processes. Linux uses the system-wide CLOCK_MONOTONIC.
  // This is the original absolute deadline.
  if (process.hrtime.bigint() >= deadlineNs) return report('not-spawned', 'G_LAUNCH_EXPIRED');
  attempted = true;
  let child;
  try {
    child = spawn(process.execPath,
      [ENTRY, endpoint, scope, idleText, markerPath, claimPath, token],
      { detached: true, windowsHide: true, stdio: 'ignore' });
  } catch (error) {
    return report('unknown', String(error.code ?? 'dispatcher-spawn-threw').slice(0, 160));
  }
  let spawnObserved = false;
  let spawnError = null;
  let close = null;
  const closed = new Promise(resolve => {
    child.once('close', (code, signal) => { close = { code, signal }; resolve(); });
  });
  const started = new Promise(resolve => {
    child.once('spawn', () => { spawnObserved = true; resolve(); });
    child.on('error', error => { spawnError ??= error; resolve(); });
  });
  await started;
  if (spawnObserved) {
    dispatcherPid = validPid(child.pid) ? child.pid : null;
    child.unref();
    return dispatcherPid === null ? report('unknown', 'dispatcher-pid-unobserved') : report('spawned');
  }
  // A genuine failed exec owns no running dispatcher, but the original child
  // handle still has to close before reporting that fact to its launcher.
  await closed;
  if (spawnError && !validPid(child.pid) && close !== null) {
    attempted = false;
    return report('not-spawned', String(spawnError.code ?? 'dispatcher-exec-failed').slice(0, 160));
  }
  return report('unknown', 'dispatcher-spawn-unconfirmed');
}

async function writeReport(value) {
  const line = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(line, 'utf8') > LIMIT) throw new Error('bootstrap-report-size');
  // A closed reader is a real failed handoff. Keep a permanent error listener
  // so a write callback followed by an error event cannot become an invented
  // successful flush or an uncaught event with lost process custody.
  let streamError = null;
  process.stdout.on('error', error => { streamError ??= error; });
  await new Promise((resolve, reject) => {
    process.stdout.write(line, error => error ? reject(error) : resolve());
  });
  if (streamError) throw streamError;
}

let result;
try { result = await launch(); }
catch (error) {
  result = report(attempted ? 'unknown' : 'not-spawned', String(error.code ?? error.message ?? 'bootstrap-error').slice(0, 160));
}
try { await writeReport(result); }
catch { process.exitCode = 1; }
// No process.exit(): allow the bounded stdout write and every owned local
// handle to settle naturally. The detached dispatcher is adopted on our exit.
