import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importStoreFile } from '../src/sqlite-import.mjs';

function fixture(t, bytes) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-import-decode-error-'));
  const filename = path.join(root, 'snapshot.json');
  const dbPath = path.join(root, 'destination', 'coordination.sqlite');
  fs.writeFileSync(filename, bytes);
  t.after(() => {
    t.mock.restoreAll();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    options: { filename, dbPath, projectId: 'decode-error' },
    unchanged() {
      assert.ok(fs.readFileSync(filename).equals(bytes), 'The source bytes remain unchanged.');
      assert.equal(fs.existsSync(path.dirname(dbPath)), false, 'Decoding failure must not create the destination.');
      assert.deepEqual(fs.readdirSync(root), ['snapshot.json']);
    },
  };
}

test('file import reports a Shift error and the actual byte size at the runtime string limit', t => {
  const bytes = Buffer.from('{"projectId":"decode-error","label":"Zoë","tasks":[]}');
  const f = fixture(t, bytes);
  const native = Object.assign(new Error('Cannot create a string beyond the runtime limit'), {
    code: 'ERR_STRING_TOO_LONG',
  });
  // Keep ordinary regression runs small; the actual runtime limit is probed separately.
  const decode = t.mock.method(TextDecoder.prototype, 'decode', function (input) {
    assert.ok(input.equals(bytes), 'The entry point reads the actual source file.');
    throw native;
  });
  assert.throws(() => importStoreFile(f.options), error => {
    assert.equal(error.name, 'StoreError');
    assert.equal(error.code, 'IMPORT_FILE_TOO_LARGE');
    assert.equal(error.details.fileSizeBytes, bytes.length);
    assert.equal(error.details.causeCode, native.code);
    assert.ok(error.message.includes(`${bytes.length} bytes`), 'The message states the measured byte size.');
    return true;
  });
  assert.equal(decode.mock.callCount(), 1);
  f.unchanged();
});

test('file import preserves an uncoded decoder resource failure before opening storage', t => {
  const bytes = Buffer.from('{"projectId":"decode-error","tasks":[]}');
  const f = fixture(t, bytes);
  const native = new RangeError('Simulated decoder resource failure');
  const decode = t.mock.method(TextDecoder.prototype, 'decode', function (input) {
    assert.ok(input.equals(bytes), 'The entry point reads the actual source file.');
    throw native;
  });
  assert.throws(() => importStoreFile(f.options), error => error === native);
  assert.equal(decode.mock.callCount(), 1);
  f.unchanged();
});

for (const [label, bytes] of [
  ['malformed UTF-8', Buffer.from([0xc3, 0x28])],
  ['malformed JSON', Buffer.from('{"projectId":')],
]) {
  test('file import retains its existing diagnostic for ' + label, t => {
    const f = fixture(t, bytes);
    assert.throws(() => importStoreFile(f.options), error =>
      error.code === 'INVALID_INPUT' && error.message === 'The import file must contain UTF-8 JSON.');
    f.unchanged();
  });
}
