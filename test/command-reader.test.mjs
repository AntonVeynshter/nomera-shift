import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readCommand } from '../src/lifecycle-internal.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const code = expected => error => error?.code === expected;
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-command-reader-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'command.json');
  fs.writeFileSync(path.join(root, 'input.json'), '{}');
  const command = {
    schemaVersion: 1, executable: process.execPath, args: ['--version'], cwd: '.',
    artifacts: ['result.json'], resultRef: 'result.json', resourceId: 'fixture-writer',
    inputs: [{ ref: 'input.json', bytes: 2, sha256: sha('{}') }],
  };
  const bytes = JSON.stringify(command);
  fs.writeFileSync(file, bytes);
  return { root, file, command, bytes };
}

function mutateOnRead(t, file, mutation, { before = false } = {}) {
  const identity = fs.statSync(file, { bigint: true });
  const original = fs.readSync;
  const observed = { changed: false, descriptor: null, buffers: [], bytesRead: 0 };
  t.mock.method(fs, 'readSync', function (...args) {
    const stat = fs.fstatSync(args[0], { bigint: true });
    const selected = stat.dev === identity.dev && stat.ino === identity.ino;
    if (selected) {
      observed.descriptor = args[0];
      observed.buffers.push(args[1].byteLength);
      if (before && !observed.changed) { observed.changed = true; mutation(); }
    }
    const count = original.apply(fs, args);
    if (selected) {
      observed.bytesRead += count;
      if (!before && !observed.changed && count > 0) { observed.changed = true; mutation(); }
    }
    return count;
  });
  return observed;
}

function assertClosed(observed) {
  assert.equal(observed.changed, true, 'the intended race was exercised');
  assert.notEqual(observed.descriptor, null);
  assert.throws(() => fs.fstatSync(observed.descriptor), code('EBADF'), 'the owned descriptor was closed');
}

test('an exact 64 KiB approved command preserves its raw digest and parsed fields', t => {
  const f = fixture(t);
  const bytes = f.bytes + ' '.repeat(65536 - Buffer.byteLength(f.bytes));
  fs.writeFileSync(f.file, bytes);
  assert.equal(fs.statSync(f.file).size, 65536);
  const result = readCommand(f.root, 'command.json', sha(bytes));
  assert.deepEqual(result, { command: f.command, commandDigest: sha(bytes), cwd: f.root });
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
});

test('oversize and directory commands fail before any file open', t => {
  const f = fixture(t);
  fs.writeFileSync(f.file, Buffer.alloc(65537, ' '));
  fs.mkdirSync(path.join(f.root, 'directory'));
  const original = fs.openSync;
  let opens = 0;
  t.mock.method(fs, 'openSync', function (...args) { opens += 1; return original.apply(fs, args); });
  for (const ref of ['command.json', 'directory']) {
    assert.throws(() => readCommand(f.root, ref), code('COMMAND_INVALID'));
  }
  assert.equal(opens, 0);
});

test('a short regular-file read continues to the same approved command', t => {
  const f = fixture(t);
  const original = fs.readSync;
  let reads = 0;
  t.mock.method(fs, 'readSync', function (descriptor, buffer, offset, length, position) {
    reads += 1;
    return original.call(fs, descriptor, buffer, offset, Math.min(length, 17), position);
  });
  const result = readCommand(f.root, 'command.json', sha(f.bytes));
  assert.deepEqual(result.command, f.command);
  assert.ok(reads > 2);
});

test('a replacement between lstat and open is rejected before reading and closed', t => {
  const f = fixture(t);
  const replacement = path.join(f.root, 'replacement.json');
  fs.writeFileSync(replacement, f.bytes);
  const originalOpen = fs.openSync, originalRead = fs.readSync;
  let descriptor, changed = false, reads = 0;
  t.mock.method(fs, 'openSync', function (file, ...args) {
    if (file === f.file && !changed) {
      changed = true;
      fs.renameSync(f.file, f.file + '.before');
      fs.renameSync(replacement, f.file);
      descriptor = originalOpen.call(fs, file, ...args);
      return descriptor;
    }
    return originalOpen.call(fs, file, ...args);
  });
  t.mock.method(fs, 'readSync', function (...args) { reads += 1; return originalRead.apply(fs, args); });
  assert.throws(() => readCommand(f.root, 'command.json'), code('COMMAND_CHANGED'));
  assert.equal(changed, true);
  assert.equal(reads, 0);
  assert.throws(() => fs.fstatSync(descriptor), code('EBADF'));
});

test('growth at the first read cannot increase allocation or total read beyond observed size plus one', t => {
  const f = fixture(t);
  const size = fs.statSync(f.file).size;
  const observed = mutateOnRead(t, f.file, () => fs.appendFileSync(f.file, 'x'.repeat(1024 * 1024)), { before: true });
  assert.throws(() => readCommand(f.root, 'command.json'), code('COMMAND_CHANGED'));
  assertClosed(observed);
  assert.ok(observed.buffers.length > 0);
  assert.ok(observed.buffers.every(bytes => bytes <= size + 1));
  assert.ok(observed.bytesRead <= size + 1);
});

test('truncation after reading the approved bytes is rejected and closed', t => {
  const f = fixture(t);
  const observed = mutateOnRead(t, f.file, () => fs.truncateSync(f.file, 1));
  assert.throws(() => readCommand(f.root, 'command.json', sha(f.bytes)), code('COMMAND_CHANGED'));
  assertClosed(observed);
});

test('a same-size edit after reading cannot pass with the earlier approved digest', t => {
  const f = fixture(t);
  const changedBytes = f.bytes.replace('--version', '--inspect');
  assert.equal(Buffer.byteLength(changedBytes), Buffer.byteLength(f.bytes));
  const observed = mutateOnRead(t, f.file, () => {
    fs.writeFileSync(f.file, changedBytes);
    fs.utimesSync(f.file, new Date('2000-01-01T00:00:00Z'), new Date('2000-01-01T00:00:00Z'));
  });
  assert.throws(() => readCommand(f.root, 'command.json', sha(f.bytes)), code('COMMAND_CHANGED'));
  assertClosed(observed);
});

test('a same-content pathname replacement after the read is rejected', t => {
  const f = fixture(t);
  const replacement = path.join(f.root, 'replacement.json');
  fs.writeFileSync(replacement, f.bytes);
  const observed = mutateOnRead(t, f.file, () => {
    fs.renameSync(f.file, f.file + '.before');
    fs.renameSync(replacement, f.file);
  });
  assert.throws(() => readCommand(f.root, 'command.json', sha(f.bytes)), code('COMMAND_CHANGED'));
  assertClosed(observed);
});

test('approved-digest, JSON, schema and argument refusals keep their existing errors', t => {
  const f = fixture(t);
  assert.throws(() => readCommand(f.root, 'command.json', '0'.repeat(64)), code('COMMAND_CHANGED'));
  for (const bytes of ['', '{', '\uFEFF' + f.bytes]) {
    fs.writeFileSync(f.file, bytes);
    assert.throws(() => readCommand(f.root, 'command.json'), code('COMMAND_INVALID'));
  }
  for (const changes of [{ schemaVersion: 2 }, { unknown: true }, { args: ['x\0'] },
    { args: Array(129).fill('x') }, { args: ['x'.repeat(32768)] }]) {
    fs.writeFileSync(f.file, JSON.stringify({ ...f.command, ...changes }));
    assert.throws(() => readCommand(f.root, 'command.json'), code('COMMAND_INVALID'));
  }
});

test('POSIX command FIFOs and a FIFO substituted at open fail without waiting for a writer',
  { skip: process.platform === 'win32' }, t => {
    const f = fixture(t);
    const moduleUrl = new URL('../src/lifecycle-internal.mjs', import.meta.url).href;
    for (const race of [false, true]) {
      const fifo = path.join(f.root, 'fifo-' + race);
      const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8', timeout: 3000, shell: false });
      assert.equal(made.status, 0, made.stderr || made.error?.message);
      const ref = race ? 'command.json' : path.basename(fifo);
      const script = [
        "import fs from 'node:fs'; import path from 'node:path';",
        'const { readCommand } = await import(' + JSON.stringify(moduleUrl) + ');',
        'const [root, ref, fifo, race] = process.argv.slice(1);',
        'const candidate = path.join(root, ref);',
        "if (race === 'true') { const original = fs.openSync; let changed = false;",
        'fs.openSync = function(file, ...args) { if (file === candidate && !changed) { changed = true;',
        "fs.renameSync(candidate, candidate + '.before'); fs.renameSync(fifo, candidate); }",
        'return original.call(fs, file, ...args); }; }',
        'try { readCommand(root, ref); process.exitCode = 3; }',
        "catch (error) { process.stdout.write(error.code || 'NO_CODE');",
        "process.exitCode = error.code === (race === 'true' ? 'COMMAND_CHANGED' : 'COMMAND_INVALID') ? 0 : 4; }",
      ].join('\n');
      const checked = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.root, ref, fifo, String(race)],
        { encoding: 'utf8', timeout: 3000, shell: false });
      assert.equal(checked.error, undefined, 'the command reader must not wait for a FIFO writer');
      assert.equal(checked.status, 0, checked.stderr);
      assert.equal(checked.stdout, race ? 'COMMAND_CHANGED' : 'COMMAND_INVALID');
    }
  });
