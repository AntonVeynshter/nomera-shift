import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readDetailPage } from '../src/format.mjs';
import { runCLI } from '../src/cli.mjs';
import { ShiftError } from '../src/errors.mjs';

const boundaryMessage = 'The detail offset must be at a UTF-8 character boundary.';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-detail-offset-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateRoot = path.join(root, '.nomera-shift');
  const details = path.join(privateRoot, 'details');
  fs.mkdirSync(details, { recursive: true });
  const id = randomUUID();
  const file = path.join(details, id + '.json');
  const original = Buffer.from(JSON.stringify({ text: '\u{1f600}' }), 'utf8');
  assert.equal(original.length, 15);
  fs.writeFileSync(file, original, { flag: 'wx' });
  return { root, privateRoot, details, file, original, reference: 'details:' + id };
}

function expectedPage(record, offset) {
  return {
    ok: true, kind: 'detail-page', detail: record.reference, offset,
    nextOffset: null, totalBytes: record.original.length,
    chunk: record.original.subarray(offset).toString('utf8'),
  };
}

function assertUnchangedDetail(record) {
  assert.deepEqual(fs.readFileSync(record.file), record.original);
  assert.deepEqual(fs.readdirSync(record.details), [path.basename(record.file)]);
}

test('native detail offsets reject continuation bytes while preserving valid starts and explicit EOF', t => {
  const record = fixture(t);
  const legacy = readDetailPage(record, record.reference);
  assert.deepEqual(legacy, expectedPage(record, 0));
  assert.deepEqual(readDetailPage(record, record.reference, { maxOutputBytes: undefined }), legacy);

  for (const maxOutputBytes of [undefined, 1024, 2048]) {
    const read = offset => readDetailPage(record, record.reference,
      maxOutputBytes === undefined ? { offset } : { offset, maxOutputBytes });
    for (const offset of [10, 11, 12]) {
      assert.throws(() => read(offset), error => {
        assert.ok(error instanceof ShiftError, 'The boundary refusal must retain its native error type.');
        assert.equal(error.code, 'DETAIL_OFFSET_INVALID');
        assert.equal(error.message, boundaryMessage);
        return true;
      });
    }
    for (const offset of [9, 13, 15]) {
      const page = read(offset);
      assert.deepEqual(page, expectedPage(record, offset));
      assert.ok(Buffer.byteLength(JSON.stringify(page) + '\n', 'utf8') <= (maxOutputBytes ?? 2048));
    }

    let offset = 0;
    const chunks = [];
    for (let calls = 0; ; calls += 1) {
      assert.ok(calls < 2, 'This compact record must finish without a stalled continuation.');
      const page = read(offset);
      const bytes = Buffer.from(page.chunk, 'utf8');
      assert.deepEqual(bytes, record.original.subarray(offset, offset + bytes.length));
      const end = offset + bytes.length;
      assert.ok(end > offset, 'A non-EOF read must return source bytes.');
      assert.equal(page.nextOffset, end === record.original.length ? null : end);
      chunks.push(bytes);
      if (page.nextOffset === null) break;
      assert.ok(page.nextOffset > offset);
      offset = page.nextOffset;
    }
    assert.deepEqual(Buffer.concat(chunks), record.original);
  }
  assertUnchangedDetail(record);
  assert.deepEqual(fs.readdirSync(record.privateRoot), ['details']);
  assert.deepEqual(fs.readdirSync(record.root), ['.nomera-shift']);
});

test('CLI details show refuses a terminal mid-scalar offset and preserves EOF without operational side effects', async t => {
  const record = fixture(t);
  const helperPath = path.join(record.root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic locator only; this file must never be executed.\n');
  fs.writeFileSync(helperPath, helperBytes, { flag: 'wx' });
  const profileFile = path.join(record.privateRoot, 'profile.json');
  const profileBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1, projectId: 'detail-offset-cli-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath,
      helperSha256: createHash('sha256').update(helperBytes).digest('hex') },
    artifactRoots: ['.'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
  }, null, 2) + '\n');
  fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });

  const calls = { stores: 0, roles: 0 };
  const options = {
    cwd: record.root, env: {},
    openStore() { calls.stores += 1; throw new Error('Detail reading must not open a store or invoke its helper.'); },
    readRoleContext() { calls.roles += 1; throw new Error('Detail reading must not read role context.'); },
  };
  const args = offset => ['details', 'show', record.reference, '--offset', String(offset), '--project', record.root];
  const invalid = await runCLI(args(12), options);
  assert.equal(invalid.exitCode, 1);
  const refusal = JSON.parse(invalid.output);
  assert.equal(refusal.ok, false);
  assert.deepEqual(refusal.error, { code: 'DETAIL_OFFSET_INVALID', message: boundaryMessage });
  assert.equal(invalid.output, JSON.stringify(refusal) + '\n');
  assert.ok(Buffer.byteLength(invalid.output, 'utf8') <= 2048);

  const eof = await runCLI(args(15), options);
  assert.equal(eof.exitCode, 0, eof.output);
  const page = JSON.parse(eof.output);
  assert.deepEqual(page, expectedPage(record, 15));
  assert.equal(page.chunk, '');
  assert.equal(page.nextOffset, null);
  assert.equal(eof.output, JSON.stringify(page) + '\n');
  assert.ok(Buffer.byteLength(eof.output, 'utf8') <= 2048);

  assert.deepEqual(calls, { stores: 0, roles: 0 });
  assertUnchangedDetail(record);
  assert.deepEqual(fs.readFileSync(profileFile), profileBytes);
  assert.deepEqual(fs.readFileSync(helperPath), helperBytes);
  assert.equal(fs.existsSync(path.join(record.privateRoot, 'coordination.sqlite')), false);
  assert.deepEqual(fs.readdirSync(record.privateRoot).sort(), ['details', 'profile.json']);
  assert.deepEqual(fs.readdirSync(record.root).sort(), ['.nomera-shift', 'synthetic-helper.exe']);
});
