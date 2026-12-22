import fs from 'node:fs';

// Signal 0 also succeeds for a zombie: an exited process whose parent has not
// collected its status. A zombie runs no code and holds no files or sockets, so
// it must not count as a live owner. Linux exposes this state in procfs.
// Only positive evidence downgrades a process. Any unreadable, hidden or
// unfamiliar record keeps the answer given by the signal.
function isLinuxZombie(pid) {
  let text;
  try { text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8'); }
  catch { return false; }
  // The comm field may itself contain spaces or parentheses.
  const close = text.lastIndexOf(')');
  if (!text.startsWith(`${pid} (`) || close < 0) return false;
  const fields = text.slice(close + 1).trim().split(/\s+/);
  // Field 3 is the state, field 20 the thread count. A thread group leader can
  // show Z while its other threads still run, so require that none remain.
  return fields[0] === 'Z' && ['0', '1'].includes(fields[17]);
}

export function pidLiveness(pid) {
  try { process.kill(pid, 0); }
  catch (error) { return error?.code === 'ESRCH' ? 'dead' : 'unknown'; }
  return process.platform === 'linux' && isLinuxZombie(pid) ? 'dead' : 'alive';
}
