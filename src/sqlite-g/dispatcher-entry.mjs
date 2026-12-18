// Standalone direction G dispatcher. No SQLite, Store, domain code, or IPC ref.
import { startDispatcher } from './dispatcher.mjs';
import { adoptLaunchMarker } from './launcher.mjs';
import { PROTOCOL, withProtocolNamespace } from './protocol.mjs';

let [endpoint, scope, idleText = '30000', markerPath, claimPath, token] = process.argv.slice(2);
let releaseMarker = null;
let service = null;
let stopping = false;

async function stop(force) {
  if (stopping) return;
  stopping = true;
  if (service) await service.close({ force });
}

try {
  if (!endpoint || scope === undefined) throw new TypeError('Usage: dispatcher-entry.mjs endpoint scope [idleMs] [markerPath claimPath token]');
  ({ endpoint, scope, markerPath } = withProtocolNamespace({ endpoint, scope, markerPath }));
  if ([markerPath, claimPath, token].some(value => value !== undefined)) {
    if (!markerPath || !claimPath || !token) throw new TypeError('Incomplete G launch marker arguments');
    releaseMarker = await adoptLaunchMarker({ markerPath, claimPath, token, endpoint, scope });
  }
  service = await startDispatcher({
    endpoint, scope, idleMs: Number(idleText),
    launchMarker: releaseMarker ? { markerPath, claimPath, token } : null,
  });
  process.once('SIGTERM', () => { void stop(true).catch(error => { process.exitCode = 1; process.stderr.write(String(error) + '\n'); }); });
  process.once('SIGINT', () => { void stop(true).catch(error => { process.exitCode = 1; process.stderr.write(String(error) + '\n'); }); });
  process.stdout.write(JSON.stringify({
    event: 'ready', protocol: PROTOCOL, scope, endpoint,
    dispatcherId: service.dispatcherId, pid: process.pid,
  }) + '\n');
  // No parentPort/process IPC channel is kept alive; idle close exits naturally.
  await service.closed;
} catch (error) {
  process.exitCode = 1;
  process.stderr.write(JSON.stringify({ event: 'error', code: error.code ?? null, message: error.message }) + '\n');
  if (service) await service.close({ force: true }).catch(() => {});
} finally {
  if (releaseMarker) {
    try { await releaseMarker(); }
    catch (error) {
      process.exitCode = 1;
      process.stderr.write(JSON.stringify({ event: 'marker-cleanup-unknown', message: error.message }) + '\n');
    }
  }
}
