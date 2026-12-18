import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { adopt, client, events, finishBuild, startBuild, until } from './shift-example.mjs';

const print = row => process.stdout.write(JSON.stringify(row) + '\n');

async function session(root, name) {
  const agent = client(root, name);
  if (name === 'A') return startBuild(agent);
  const card = await adopt(agent, print);
  return finishBuild(agent, card.run.id, print);
}

// The project path and script name are the entire handoff. No IPC, inherited identity or run arguments.
function launch(root, name) {
  return new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^NOMERA_SHIFT_/i.test(key)));
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), name], {
      cwd: root, env, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'],
    });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve() : reject(new Error('CLIENT_' + name + '_STOPPED')));
  });
}

export async function demo() {
  const root = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'nomera-shift-')));
  let signal;
  const drain = name => {
    signal ??= name;
    process.stderr.write('Waiting for this sample to finish safely. Keep its project if interrupted again.\n');
  };
  process.on('SIGINT', drain);
  process.on('SIGTERM', drain);
  try {
    await launch(root, 'A');
    const before = events(root).filter(e => e.event === 'heartbeat').length;
    const progress = await until(() => events(root).filter(e => e.event === 'heartbeat')[before]);
    print({ clientA: 'exited', workload: progress.pid, blocksAfterExit: progress.blocks });
    await launch(root, 'B');
    fs.rmSync(root, { recursive: true, maxRetries: 10, retryDelay: 100 });
    if (signal) process.exitCode = signal === 'SIGINT' ? 130 : 143;
  } catch {
    process.stderr.write(JSON.stringify({ retained: root, next:
      'Inspect brief --task hash and the original runner receipt. Do not start a replacement.' }) + '\n');
    process.exitCode = 1;
  } finally {
    process.off('SIGINT', drain);
    process.off('SIGTERM', drain);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  // A console interrupt can reach every process in a foreground group. The parent drains the example.
  process.on('SIGINT', () => {});
  try {
    const name = process.argv[2];
    if (!['A', 'B'].includes(name)) throw new Error('CLIENT_REQUIRED');
    print(await session(process.cwd(), name));
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: /^[A-Z0-9_]{1,80}$/.test(error.message) ?
      error.message : 'EXAMPLE_FAILED' }) + '\n');
    process.exitCode = 1;
  }
}
