import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { detailWriter } from '../src/format.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const cli = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));

function fixture(t, text) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-detail-offset-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = initializeProject(root, { id: 'detail-offset-fixture' });
  const reference = detailWriter(profile)({ text: text ?? 'Known detail: Hello, world 🌍 '.repeat(240) });
  const file = path.join(root, '.nomera-shift', 'details', reference.slice('details:'.length) + '.json');
  return { root, reference, file, bytes: fs.readFileSync(file) };
}

async function call(f, flags = [], operationContext) {
  const result = await runCLI(['details', 'show', f.reference, '--project', f.root, ...flags], {
    cwd: f.root, env: {}, operationContext,
    openStore() { assert.fail('Detail reads must not open task storage.'); },
  });
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  assert.ok(result.output.endsWith('\n'));
  return { ...result, body: JSON.parse(result.output) };
}

test('invalid explicit detail offsets fail before opening the payload', async t => {
  for (const flags of [['--offset='], ['--offset', ''], ['--offset', 'not-a-number']]) {
    await t.test(JSON.stringify(flags), async t => {
      const f = fixture(t);
      let payloadOpens = 0;
      const originalOpen = fs.openSync;
      t.mock.method(fs, 'openSync', function (file, ...args) {
        if (typeof file === 'string' && path.resolve(file) === f.file) payloadOpens++;
        return originalOpen.call(this, file, ...args);
      });
      let result;
      try { result = await call(f, flags); }
      finally { t.mock.restoreAll(); }
      t.diagnostic(JSON.stringify({ exitCode: result.exitCode, error: result.body.error?.code, payloadOpens }));
      assert.equal(result.exitCode, 1);
      assert.equal(result.body.error?.code, 'ARGUMENT_INVALID');
      assert.equal(payloadOpens, 0);
      assert.deepEqual(fs.readFileSync(f.file), f.bytes);
    });
  }
});

test('omitted, explicit zero and returned continuation offsets retain their pages', async t => {
  const f = fixture(t);
  const first = await call(f);
  const zero = await call(f, ['--offset', '0']);
  assert.equal(first.exitCode, 0);
  assert.equal(zero.exitCode, 0);
  assert.equal(first.body.offset, 0);
  assert.deepEqual(zero.body, first.body);
  assert.ok(Number.isSafeInteger(first.body.nextOffset) && first.body.nextOffset > 0);
  const next = await call(f, ['--offset', String(first.body.nextOffset)]);
  assert.equal(next.exitCode, 0);
  assert.equal(next.body.offset, first.body.nextOffset);
  assert.equal(next.body.chunk, f.bytes.subarray(next.body.offset,
    next.body.offset + Buffer.byteLength(next.body.chunk, 'utf8')).toString('utf8'));
  assert.deepEqual(fs.readFileSync(f.file), f.bytes);
});

test('the real CLI refuses an empty offset instead of returning page zero', t => {
  const f = fixture(t);
  const result = spawnSync(process.execPath,
    [cli, 'details', 'show', f.reference, '--project', f.root, '--offset='], {
      cwd: f.root, timeout: 15000, windowsHide: true, maxBuffer: 65536,
    });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout.toString('utf8')).error?.code, 'ARGUMENT_INVALID');
  assert.ok(result.stdout.length <= 2048);
  assert.equal(result.stdout.at(-1), 10);
  assert.deepEqual(fs.readFileSync(f.file), f.bytes);
});

function observeDetailClose(t, f, { readFailure, afterRead } = {}) {
  const active = new Set(), errors = [], counts = { open: 0, read: 0, close: 0, writes: 0 };
  const open = fs.openSync, read = fs.readSync, close = fs.closeSync, write = fs.writeFileSync;
  t.mock.method(fs, 'openSync', function (file, flags, ...args) {
    if (typeof file === 'string' && path.resolve(file).startsWith(f.root + path.sep) &&
        (typeof flags === 'string' ? /[wa+]/.test(flags)
          : (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT |
            fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0)) counts.writes++;
    const fd = open.call(this, file, flags, ...args);
    if (typeof file === 'string' && path.resolve(file) === f.file) { active.add(fd); counts.open++; }
    return fd;
  });
  t.mock.method(fs, 'readSync', function (fd, ...args) {
    if (active.has(fd)) { counts.read++; if (readFailure) throw readFailure; }
    const count = read.call(this, fd, ...args);
    if (active.has(fd)) afterRead?.();
    return count;
  });
  t.mock.method(fs, 'closeSync', function (fd, ...args) {
    const owned = active.delete(fd);
    const result = close.call(this, fd, ...args);
    if (owned) {
      counts.close++;
      const error = Object.assign(new Error('PRIVATE_CLI_CLOSE_DIAGNOSTIC'), { code: 'EIO' });
      errors.push(error);
      throw error;
    }
    return result;
  });
  t.mock.method(fs, 'writeFileSync', function (file, ...args) {
    if (typeof file === 'string' && path.resolve(file).startsWith(f.root + path.sep)) counts.writes++;
    return write.call(this, file, ...args);
  });
  return { active, errors, counts, restore() { t.mock.restoreAll(); } };
}

test('ordinary CLI details retains the completed page on close failure', async t => {
  const f = fixture(t, 'Small real page: Ø \u{1f600} "quoted" \\ slash.');
  const expected = await call(f);
  assert.equal(expected.exitCode, 0);
  assert.equal(expected.body.nextOffset, null);
  const names = fs.readdirSync(path.dirname(f.file)).sort();
  const observed = observeDetailClose(t, f);
  let reply;
  try { reply = await call(f); }
  finally { observed.restore(); }
  assert.equal(observed.active.size, 0);
  assert.deepEqual(observed.counts, { open: 1, read: 1, close: 1, writes: 0 });
  assert.deepEqual(observed.errors[0].result, expected.body, 'The unchanged native reader retained the real page.');
  assert.equal(reply.exitCode, 1);
  assert.equal(reply.body.ok, false);
  assert.equal(reply.body.error.code, 'INTERNAL_ERROR');
  assert.equal(reply.output.includes('PRIVATE_CLI_CLOSE_DIAGNOSTIC'), false);
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)).sort(), names);
  assert.deepEqual(fs.readFileSync(f.file), f.bytes);
  assert.deepEqual(reply.body.result, expected.body, 'The ordinary CLI caller must retain the completed page.');
});

test('CLI close failure pages retain Unicode byte continuation within JSON and LF', async t => {
  const f = fixture(t, 'A'.repeat(1400) + ' Ø\u{1f600}\uFEFF\r\n\t"\\ '.repeat(80));
  const names = fs.readdirSync(path.dirname(f.file)).sort();
  const observed = observeDetailClose(t, f), chunks = [];
  let offset = 0, pages = 0, largeNative = 0, oversized = 0, shortened = 0;
  try {
    do {
      assert.ok(pages++ < 100, 'The finite actual detail must terminate.');
      const reply = await call(f, ['--offset', String(offset)]);
      assert.equal(reply.exitCode, 1);
      assert.equal(reply.body.ok, false);
      assert.equal(reply.body.error.code, 'INTERNAL_ERROR');
      assert.equal(reply.body.error.phase, 'close');
      assert.equal(reply.output.includes('PRIVATE_CLI_CLOSE_DIAGNOSTIC'), false);
      const page = reply.body.result, native = observed.errors.at(-1).result;
      assert.deepEqual(Object.keys(page).sort(),
        ['chunk', 'detail', 'kind', 'nextOffset', 'offset', 'ok', 'totalBytes']);
      assert.equal(page.ok, true);
      assert.equal(page.kind, 'detail-page');
      assert.equal(page.detail, f.reference);
      assert.equal(page.offset, offset);
      assert.equal(page.totalBytes, f.bytes.length);
      const chunk = Buffer.from(page.chunk, 'utf8'), nativeBytes = Buffer.byteLength(native.chunk, 'utf8');
      if (nativeBytes > 512) largeNative++;
      assert.ok(chunk.length > 0 && chunk.length <= nativeBytes);
      assert.deepEqual(chunk, f.bytes.subarray(offset, offset + chunk.length));
      const end = offset + chunk.length;
      assert.equal(page.nextOffset, end < f.bytes.length ? end : null);
      if (chunk.length < nativeBytes) shortened++;
      if (Buffer.byteLength(JSON.stringify({ ...reply.body, result: native }) + '\n', 'utf8') > 2048)
        oversized++;
      chunks.push(chunk);
      offset = page.nextOffset;
    } while (offset !== null);
    const eof = await call(f, ['--offset', String(f.bytes.length)]);
    assert.equal(eof.exitCode, 1);
    assert.equal(eof.body.error.phase, 'close');
    assert.deepEqual(eof.body.result, { ok: true, kind: 'detail-page', detail: f.reference,
      offset: f.bytes.length, nextOffset: null, totalBytes: f.bytes.length, chunk: '' });
  } finally { observed.restore(); }
  assert.ok(largeNative > 0, 'CLI native pages can exceed the MCP 512-byte read bound.');
  assert.ok(oversized > 0 && shortened > 0, 'The actual error envelope requires a shorter prefix.');
  assert.deepEqual(Buffer.concat(chunks), f.bytes);
  assert.equal(observed.active.size, 0);
  assert.deepEqual(observed.counts, { open: pages + 1, read: pages + 1, close: pages + 1, writes: 0 });
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)).sort(), names);
  assert.deepEqual(fs.readFileSync(f.file), f.bytes);
});

test('CLI detail read failure remains primary over a second close failure', async t => {
  const f = fixture(t), names = fs.readdirSync(path.dirname(f.file)).sort();
  const primary = Object.assign(new Error('PRIVATE_CLI_READ_DIAGNOSTIC'), { code: 'EACCES' });
  const observed = observeDetailClose(t, f, { readFailure: primary });
  let reply;
  try { reply = await call(f); }
  finally { observed.restore(); }
  assert.equal(reply.exitCode, 1);
  assert.equal(reply.body.ok, false);
  assert.equal(reply.body.error.code, 'LOCAL_IO_EACCES');
  assert.equal(Object.hasOwn(reply.body, 'result'), false);
  assert.equal(Object.hasOwn(reply.body.error, 'phase'), false);
  assert.equal(reply.output.includes('PRIVATE_CLI_'), false);
  assert.equal(primary.cleanupErrors[0].phase, 'close');
  assert.equal(observed.active.size, 0);
  assert.deepEqual(observed.counts, { open: 1, read: 1, close: 1, writes: 0 });
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)).sort(), names);
  assert.deepEqual(fs.readFileSync(f.file), f.bytes);
});

test('CLI completed detail close failure preserves the original exhausted context', async t => {
  const f = fixture(t, 'Observed before expiry: Ø\u{1f600}.');
  let elapsed = 0;
  const context = createExecutionContext({ deadlineMs: 100 }, { now: () => elapsed });
  const names = fs.readdirSync(path.dirname(f.file)).sort();
  const observed = observeDetailClose(t, f, { afterRead() { elapsed = 100; } });
  let reply;
  try { reply = await call(f, [], context); }
  finally { observed.restore(); }
  assert.equal(reply.exitCode, 1);
  assert.equal(reply.body.ok, false);
  assert.equal(reply.body.error.code, 'INTERNAL_ERROR');
  assert.equal(reply.body.error.phase, 'close');
  assert.deepEqual(reply.body.result, observed.errors[0].result);
  assert.equal(reply.body.result.chunk, f.bytes.toString('utf8'));
  assert.equal(context.remainingMs(), 0);
  assert.equal(observed.active.size, 0);
  assert.deepEqual(observed.counts, { open: 1, read: 1, close: 1, writes: 0 });
  assert.deepEqual(fs.readdirSync(path.dirname(f.file)).sort(), names);
  assert.deepEqual(fs.readFileSync(f.file), f.bytes);
});
