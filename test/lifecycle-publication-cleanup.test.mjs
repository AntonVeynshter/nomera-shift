import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { publishOnce, writeReceiptSnapshot } from '../src/lifecycle-internal.mjs';

const record = { kind: 'cleanup-outcome-fixture', revision: 1 };
const ioError = (code, message) => Object.assign(new Error(message), { code });

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-cleanup-outcome-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// Deny only this call's actual temporary unlink. Restore all hooks before
// assertions and fixture removal; no final target or another directory is touched.
function faults(directory, action, { renameError, diagnosticError } = {}) {
  const original = {
    unlink: fs.unlinkSync, rename: fs.renameSync, link: fs.linkSync,
    write: fs.writeSync,
  };
  const cleanups = [], diagnostics = [];
  let links = 0;
  try {
    fs.unlinkSync = function (file, ...args) {
      if (path.dirname(file) === directory && path.basename(file).startsWith('.') && file.endsWith('.tmp')) {
        cleanups.push(file);
        throw ioError('EACCES', 'simulated owned-temporary cleanup denial');
      }
      return original.unlink(file, ...args);
    };
    fs.renameSync = function (from, to, ...args) {
      if (renameError && path.dirname(from) === directory) throw renameError;
      return original.rename(from, to, ...args);
    };
    fs.linkSync = function (from, to, ...args) {
      if (path.dirname(from) === directory) links++;
      return original.link(from, to, ...args);
    };
    fs.writeSync = function (descriptor, chunk, ...args) {
      if (descriptor !== 2) return original.write(descriptor, chunk, ...args);
      diagnostics.push(String(chunk));
      if (diagnosticError) throw diagnosticError;
      return Buffer.byteLength(String(chunk), 'utf8');
    };
    try { return { value: action(), error: undefined, cleanups, diagnostics, links }; }
    catch (error) { return { value: undefined, error, cleanups, diagnostics, links }; }
  } finally {
    fs.unlinkSync = original.unlink;
    fs.renameSync = original.rename;
    fs.linkSync = original.link;
    fs.writeSync = original.write;
  }
}

function cleanupIsVisible(result, phase) {
  assert.equal(result.cleanups.length, 1, 'one owned cleanup attempt, with no retry');
  assert.equal(fs.existsSync(result.cleanups[0]), true, 'the denied cleanup is actually incomplete');
  assert.equal(result.diagnostics.length, 1);
  assert.ok(Buffer.byteLength(result.diagnostics[0], 'utf8') <= 512);
  assert.deepEqual(JSON.parse(result.diagnostics[0]), {
    event: 'lifecycle-cleanup-incomplete', phase, code: 'EACCES',
  });
}

test('published immutable result survives temporary unlink failure with a visible diagnostic', { concurrency: false }, t => {
  const directory = fixture(t);
  const result = faults(directory, () => publishOnce(directory, 'entry.json', record));
  assert.equal(result.error, undefined);
  assert.equal(result.value, true);
  assert.equal(result.links, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'entry.json'), 'utf8')).kind, record.kind);
  cleanupIsVisible(result, 'unlink-temporary');
});

test('immutable collision stays false and preserves the winner when temporary unlink fails', { concurrency: false }, t => {
  const directory = fixture(t), target = path.join(directory, 'entry.json');
  const winner = Buffer.from('{"winner":"earlier-publication"}\n');
  fs.writeFileSync(target, winner, { flag: 'wx' });
  const result = faults(directory, () => publishOnce(directory, 'entry.json', record));
  assert.equal(result.error, undefined);
  assert.equal(result.value, false);
  assert.equal(result.links, 1);
  assert.deepEqual(fs.readFileSync(target), winner);
  cleanupIsVisible(result, 'unlink-temporary');
});

test('optional snapshot rename and cleanup failures stay false without changing the prior snapshot', { concurrency: false }, t => {
  const directory = fixture(t), target = path.join(directory, 'receipt.json');
  const prior = Buffer.from('{"state":"previous-cache"}\n');
  fs.writeFileSync(target, prior, { flag: 'wx' });
  const renameError = ioError('EBUSY', 'simulated snapshot rename refusal');
  const result = faults(directory, () => writeReceiptSnapshot(directory, record), { renameError });
  assert.equal(result.error, undefined);
  assert.equal(result.value, false);
  assert.deepEqual(fs.readFileSync(target), prior);
  cleanupIsVisible(result, 'unlink-snapshot');
});

test('a failed cleanup diagnostic write cannot replace a known publication result', { concurrency: false }, t => {
  const directory = fixture(t);
  const diagnosticError = ioError('EPIPE', 'simulated diagnostic sink failure');
  const result = faults(directory, () => publishOnce(directory, 'entry.json', record), { diagnosticError });
  assert.equal(result.error, undefined);
  assert.equal(result.value, true);
  assert.equal(result.links, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'entry.json'), 'utf8')).kind, record.kind);
  cleanupIsVisible(result, 'unlink-temporary');
});

test('a genuinely closed stderr pipe cannot crash the successful publisher on a later tick',
  { concurrency: false, timeout: 8000 }, async t => {
  const directory = fixture(t);
  const script = `import fs from 'node:fs';
import path from 'node:path';
const { publishOnce } = await import(process.argv[1]);
const directory = process.argv[2];
const original = fs.unlinkSync;
process.on('uncaughtExceptionMonitor', error => {
  fs.writeSync(1, JSON.stringify({ event: 'uncaught-monitor', code: error.code ?? null }) + '\\n');
});
process.stdin.once('data', () => {
  process.stdin.pause();
  fs.unlinkSync = function (file, ...args) {
    if (path.dirname(file) === directory && path.basename(file).startsWith('.') && file.endsWith('.tmp')) {
      throw Object.assign(new Error('owned temporary unlink denied'), { code: 'EACCES' });
    }
    return original(file, ...args);
  };
  try {
    const value = publishOnce(directory, 'entry.json', { kind: 'closed-stderr-regression' });
    fs.writeSync(1, JSON.stringify({ event: 'publication-return', value }) + '\\n');
  } catch (error) {
    fs.writeSync(1, JSON.stringify({ event: 'publication-throw', code: error.code ?? null }) + '\\n');
    process.exitCode = 2;
  } finally { fs.unlinkSync = original; }
  setImmediate(() => fs.writeSync(1, JSON.stringify({ event: 'after-publication-tick' }) + '\\n'));
});
process.stdin.resume();
fs.writeSync(1, JSON.stringify({ event: 'ready' }) + '\\n');`;
  const source = new URL('../src/lifecycle-internal.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, source, directory], {
    windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '', triggered = false, pipeClosed = false, timedOut = false, inputError;
  child.stdin.on('error', error => { inputError = error; });
  child.stdout.on('data', chunk => {
    stdout += chunk.toString('utf8');
    if (!triggered && stdout.includes('{"event":"ready"}')) {
      triggered = true;
      child.stderr.once('close', () => {
        pipeClosed = true;
        child.stdin.end('go\n');
      });
      child.stderr.destroy();
    }
  });
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }, 6000);
  timer.unref();
  t.after(() => {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  const closed = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  clearTimeout(timer);
  assert.equal(pipeClosed, true, 'the real pipe must close before publication is admitted');
  assert.equal(timedOut, false);
  assert.equal(inputError, undefined);
  assert.deepEqual(closed, { code: 0, signal: null }, stdout);
  const events = stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.some(event => event.event === 'publication-return' && event.value === true), true);
  assert.equal(events.some(event => event.event === 'after-publication-tick'), true);
  assert.equal(events.some(event => event.event === 'uncaught-monitor'), false);
  assert.equal(JSON.parse(fs.readFileSync(path.join(directory, 'entry.json'), 'utf8')).kind,
    'closed-stderr-regression');
  assert.equal(fs.readdirSync(directory).filter(name => name.startsWith('.') && name.endsWith('.tmp')).length, 1);
});
