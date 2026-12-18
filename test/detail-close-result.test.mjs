import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readDetailPage } from '../src/format.mjs';

function fixture(t, value) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-detail-close-result-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = { root, privateRoot: path.join(root, '.nomera-shift') };
  const directory = path.join(profile.privateRoot, 'details');
  fs.mkdirSync(directory, { recursive: true });
  const id = randomUUID();
  const bytes = Buffer.from(JSON.stringify(value) + '\n');
  fs.writeFileSync(path.join(directory, `${id}.json`), bytes, { flag: 'wx' });
  return { profile, reference: `details:${id}`, bytes };
}

for (const scenario of [
  { name: 'default continuation', text: 'page content '.repeat(400), options: {}, continues: true },
  { name: 'complete bounded page', text: 'short page', options: { maxOutputBytes: 1024 }, continues: false },
  { name: 'bounded Unicode continuation', text: 'Result 😀 \\ " \n'.repeat(400),
    options: { maxOutputBytes: 1024 }, continues: true },
  { name: 'end of file', text: 'finished page', options: { maxOutputBytes: 1024 }, eof: true, continues: false },
]) {
  test(`detail close failure retains the completed ${scenario.name}`, t => {
    const record = fixture(t, { text: scenario.text });
    const options = { ...scenario.options, ...(scenario.eof ? { offset: record.bytes.length } : {}) };
    const expected = readDetailPage(record.profile, record.reference, options);
    assert.equal(expected.nextOffset !== null, scenario.continues);
    if (options.maxOutputBytes !== undefined) {
      assert.ok(Buffer.byteLength(JSON.stringify(expected) + '\n') <= options.maxOutputBytes);
    }
    const failure = Object.assign(new Error('injected detail descriptor close failure'), { code: 'EIO' });
    const originalClose = fs.closeSync;
    let closes = 0;
    const mockedClose = t.mock.method(fs, 'closeSync', descriptor => {
      closes += 1;
      originalClose(descriptor);
      throw failure;
    });
    try {
      assert.throws(() => readDetailPage(record.profile, record.reference, options), error => {
        assert.strictEqual(error, failure);
        assert.equal(error.code, 'EIO');
        assert.deepEqual(error.result, expected);
        return true;
      });
      assert.equal(closes, 1);
    } finally { mockedClose.mock.restore(); }
  });
}

test('detail read failure remains primary when descriptor close also fails', t => {
  const record = fixture(t, { text: 'not observed' });
  const readFailure = Object.assign(new Error('injected detail read failure'), { code: 'EIO' });
  const closeFailure = Object.assign(new Error('injected detail close failure'), { code: 'EBUSY' });
  const originalClose = fs.closeSync;
  let closes = 0;
  const mockedRead = t.mock.method(fs, 'readSync', () => { throw readFailure; });
  const mockedClose = t.mock.method(fs, 'closeSync', descriptor => {
    closes += 1;
    originalClose(descriptor);
    throw closeFailure;
  });
  try {
    assert.throws(() => readDetailPage(record.profile, record.reference), error => {
      assert.strictEqual(error, readFailure);
      assert.equal(error.code, 'EIO');
      assert.equal(Object.hasOwn(error, 'result'), false);
      assert.deepEqual(error.cleanupErrors, [
        { phase: 'close', code: 'EBUSY', message: closeFailure.message },
      ]);
      return true;
    });
    assert.equal(closes, 1);
  } finally {
    mockedClose.mock.restore();
    mockedRead.mock.restore();
  }
});
