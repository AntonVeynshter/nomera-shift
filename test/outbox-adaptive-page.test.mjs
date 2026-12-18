import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { sendOutbox, showOutbox } from '../src/outbox.mjs';

const actor = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'adaptive-fixture' };
const requestId = 'outbox-adaptive-page-fixture';
const payload = {
  title: 'Synthetic adaptive OUTBOX qualification',
  text: 'Start: Ember! \u{1f9ea} "quoted" \\ slash\n'
    + '\ufeff'.repeat(900)
    + ('\n"escaped" \\ \t \u0001 Ø \u{1f9ea} ').repeat(24)
    + '\nEnd of synthetic message.',
};
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const byteLength = (text) => Buffer.byteLength(text, 'utf8');
const encode = (value) => JSON.stringify(value) + '\n';
const bomBytes = Buffer.from('\ufeff', 'utf8');
const pageKeys = ['ok', 'kind', 'messageId', 'offset', 'nextOffset', 'totalBytes', 'sha256', 'snapshot', 'chunk'].sort();

function fixture(t) {
  // The gate supplies its own TMP/TEMP; ordinary npm test remains portable.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vop-'));
  const privateRoot = path.join(root, '.nomera-shift');
  const directory = path.join(root, 'outbox');
  let taskStoreCalls = 0;
  let profileBytes;
  t.after(() => {
    try {
      assert.equal(taskStoreCalls, 0, 'OUTBOX must not open the task authority');
      for (const name of ['beads', 'coordination.sqlite', 'coordination.sqlite-wal', 'coordination.sqlite-shm', 'coordination.sqlite-journal', 'state.sqlite', 'state.sqlite-wal', 'state.sqlite-shm', 'details']) {
        assert.equal(fs.existsSync(path.join(privateRoot, name)), false, 'Unexpected private output: ' + name);
      }
      if (profileBytes) assert.deepEqual(fs.readFileSync(path.join(privateRoot, 'profile.json')), profileBytes);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  fs.mkdirSync(privateRoot);
  fs.mkdirSync(directory);
  const declared = {
    schemaVersion: 1,
    projectId: 'outbox-adaptive-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
    artifactRoots: ['.'],
    outbox: { adapter: 'files', directory: 'outbox', recipient: 'fixture-owner', ownerSessionIds: [] },
  };
  profileBytes = Buffer.from(JSON.stringify(declared, null, 2) + '\n');
  fs.writeFileSync(path.join(privateRoot, 'profile.json'), profileBytes, { flag: 'wx' });
  const profile = { ...declared, root };
  const sent = sendOutbox(profile, payload, { actor, requestId });
  assert.equal(sent.replayed, false);
  const file = path.join(directory, sent.messageId + '.json');
  const raw = fs.readFileSync(file);
  assert.equal(JSON.parse(raw.toString('utf8')).text, payload.text);
  const first = showOutbox(profile, sent.messageId, {}, { actor });
  assert.equal(first.sha256, sha(raw));
  async function cliShow(options = {}) {
    const argv = ['outbox', 'show', sent.messageId, '--project', root, '--agent-id', actor.sessionUuid, '--agent', actor.name];
    for (const key of ['offset', 'sha256', 'snapshot']) {
      if (Object.hasOwn(options, key)) argv.push('--' + key, String(options[key]));
    }
    const result = await runCLI(argv, {
      cwd: root,
      env: {},
      openStore() { taskStoreCalls += 1; throw new Error('OUTBOX_OPENED_TASK_DATABASE'); },
    });
    const data = JSON.parse(result.output);
    assert.equal(result.output, encode(data), 'Measure the actual single JSON+LF CLI envelope');
    assert.ok(byteLength(result.output) <= 2048, 'CLI success and errors must fit the complete output budget');
    return { ...result, data };
  }
  return { root, directory, file, profile, sent, raw, first, cliShow };
}

function assertPage(page, f, offset, budget = 2048) {
  assert.deepEqual(Object.keys(page).sort(), pageKeys, 'Preserve the existing response shape');
  assert.equal(page.ok, true);
  assert.equal(page.kind, 'outbox-message-page');
  assert.equal(page.messageId, f.sent.messageId);
  assert.equal(page.offset, offset);
  assert.equal(page.totalBytes, f.raw.length);
  assert.equal(page.sha256, sha(f.raw));
  assert.equal(page.snapshot, f.first.snapshot);
  assert.equal(typeof page.chunk, 'string');
  const bytes = Buffer.from(page.chunk, 'utf8');
  assert.deepEqual(bytes, f.raw.subarray(offset, offset + bytes.length), 'No replacement characters, stripped BOM or JSON escaping loss');
  const end = offset + bytes.length;
  assert.equal(page.nextOffset, end < f.raw.length ? end : null);
  assert.ok(offset === f.raw.length || bytes.length > 0, 'A nonempty remainder must advance');
  assert.ok(byteLength(encode(page)) <= budget);
  return end;
}

// Independent linear oracle: enumerate complete code points, including the EOF
// candidate. It deliberately does not reproduce the production binary search.
function maximalEnd(page, raw, budget) {
  if (page.offset === raw.length) return raw.length;
  let prefix = '';
  let end = page.offset;
  let best = -1;
  for (const point of raw.subarray(page.offset).toString('utf8')) {
    end += byteLength(point);
    if (end - page.offset > budget) break;
    prefix += point;
    const candidate = { ...page, nextOffset: end < raw.length ? end : null, chunk: prefix };
    if (byteLength(encode(candidate)) <= budget) best = end;
  }
  assert.ok(best > page.offset, 'The fixture must admit a positive complete-codepoint prefix');
  return best;
}

function largestRawPrefix(raw, offset, budget) {
  let end = offset;
  for (const point of raw.subarray(offset).toString('utf8')) {
    const next = end + byteLength(point);
    if (next - offset > budget) break;
    end = next;
  }
  return end;
}

test('OUTBOX adaptive CLI paging preserves one isolated message and its recovery binding', async (t) => {
  const f = fixture(t);

  await t.test('default API retains 384-byte pages with exact reconstruction and a BOM at a returned boundary', () => {
    let offset = 0;
    let bomStarts = 0;
    const chunks = [];
    while (true) {
      const page = showOutbox(f.profile, f.sent.messageId, {
        offset, sha256: f.first.sha256, snapshot: f.first.snapshot,
      }, { actor });
      const end = assertPage(page, f, offset);
      assert.equal(end, largestRawPrefix(f.raw, offset, 384));
      if (f.raw.subarray(offset, offset + 3).equals(bomBytes)) {
        bomStarts += 1;
        assert.ok(page.chunk.startsWith('\ufeff'));
      }
      chunks.push(Buffer.from(page.chunk, 'utf8'));
      if (page.nextOffset === null) break;
      offset = page.nextOffset;
    }
    assert.ok(bomStarts > 0, 'U+FEFF must actually start a returned page, not merely occur inside the payload');
    assert.deepEqual(Buffer.concat(chunks), f.raw);
    assert.equal(sha(Buffer.concat(chunks)), f.first.sha256);
    assert.deepEqual(showOutbox(f.profile, f.sent.messageId, { maxOutputBytes: undefined }, { actor }), f.first);
  });

  await t.test('actual runCLI uses maximal complete-codepoint pages within full JSON+LF and fewer calls on this synthetic fixture', async () => {
    let offset = 0;
    let pages = 0;
    let bomStarts = 0;
    let largerThanLegacy = false;
    const chunks = [];
    while (true) {
      const result = await f.cliShow({ offset, sha256: f.first.sha256, snapshot: f.first.snapshot });
      assert.equal(result.exitCode, 0, result.output);
      const page = result.data;
      const end = assertPage(page, f, offset);
      assert.equal(end, maximalEnd(page, f.raw, 2048));
      largerThanLegacy ||= byteLength(page.chunk) > 384;
      if (f.raw.subarray(offset, offset + 3).equals(bomBytes)) {
        bomStarts += 1;
        assert.ok(page.chunk.startsWith('\ufeff'));
      }
      chunks.push(Buffer.from(page.chunk, 'utf8'));
      pages += 1;
      if (page.nextOffset === null) break;
      offset = page.nextOffset;
    }
    assert.ok(largerThanLegacy, 'The CLI must opt in to adaptive paging');
    assert.ok(bomStarts > 0, 'Adaptive cursor must also land on a real interior BOM boundary');
    assert.ok(pages < Math.ceil(f.raw.length / 384), 'Only this synthetic fixture supports the page-count comparison');
    assert.deepEqual(Buffer.concat(chunks), f.raw);
    assert.equal(sha(Buffer.concat(chunks)), f.first.sha256);
  });

  await t.test('explicit budget validation, complete EOF candidate and empty EOF remain bounded', async () => {
    for (const maxOutputBytes of [null, 0, 1023, 2049, 1.5, '2048', NaN, Infinity]) {
      assert.throws(() => showOutbox(f.profile, f.sent.messageId, { maxOutputBytes }, { actor }),
        { code: 'OUTPUT_BUDGET_INVALID' });
    }
    const limited = showOutbox(f.profile, f.sent.messageId, { maxOutputBytes: 1024 }, { actor });
    assert.equal(assertPage(limited, f, 0, 1024), maximalEnd(limited, f.raw, 1024));
    const offset = f.raw.length - 2;
    const tail = showOutbox(f.profile, f.sent.messageId, {
      offset, sha256: f.first.sha256, snapshot: f.first.snapshot, maxOutputBytes: 1024,
    }, { actor });
    assert.equal(assertPage(tail, f, offset, 1024), f.raw.length);
    assert.equal(tail.chunk, f.raw.subarray(offset).toString('utf8'));
    assert.equal(tail.nextOffset, null, 'Return a fitting complete candidate without an unnecessary continuation');
    const eof = await f.cliShow({ offset: f.raw.length, sha256: f.first.sha256, snapshot: f.first.snapshot });
    assert.equal(eof.exitCode, 0, eof.output);
    assertPage(eof.data, f, f.raw.length);
    assert.equal(eof.data.chunk, '');
    assert.equal(eof.data.nextOffset, null);
  });

  await t.test('continuation-byte offsets reject in default API, adaptive API and actual CLI without zero progress', async () => {
    const badOffsets = [
      f.raw.indexOf(Buffer.from('\u{1f9ea}', 'utf8')) + 1,
      f.raw.indexOf(bomBytes) + 1,
    ];
    for (const offset of badOffsets) {
      assert.ok(offset > 0 && (f.raw[offset] & 0xc0) === 0x80);
      for (const options of [{}, { maxOutputBytes: 1024 }, { maxOutputBytes: 2048 }]) {
        assert.throws(() => showOutbox(f.profile, f.sent.messageId, {
          offset, sha256: f.first.sha256, snapshot: f.first.snapshot, ...options,
        }, { actor }), { code: 'OUTBOX_OFFSET_INVALID' });
      }
      const result = await f.cliShow({ offset, sha256: f.first.sha256, snapshot: f.first.snapshot });
      assert.equal(result.exitCode, 1);
      assert.equal(result.data.ok, false);
      assert.equal(result.data.error.code, 'OUTBOX_OFFSET_INVALID');
    }
  });

  await t.test('the original same-ID send replay remains immutable after paging', () => {
    const before = fs.lstatSync(f.file, { bigint: true });
    const replay = sendOutbox(f.profile, payload, { actor, requestId });
    const after = fs.lstatSync(f.file, { bigint: true });
    assert.equal(replay.replayed, true);
    for (const field of ['messageId', 'requestId', 'requestDigest', 'recipient', 'createdAt', 'bytes']) {
      assert.equal(replay[field], f.sent[field]);
    }
    for (const field of ['dev', 'ino', 'birthtimeNs', 'mtimeNs', 'ctimeNs', 'size', 'nlink']) {
      assert.equal(after[field], before[field], 'Replay must not rewrite the message: ' + field);
    }
    assert.deepEqual(fs.readFileSync(f.file), f.raw);
    assert.deepEqual(fs.readdirSync(f.directory), [f.sent.messageId + '.json']);
    assert.deepEqual(showOutbox(f.profile, f.sent.messageId, {}, { actor }), f.first);
  });

  await t.test('stale file-identity snapshots still reject before paging even when all message bytes and SHA are unchanged', async () => {
    const before = fs.statSync(f.file);
    fs.utimesSync(f.file, before.atime, new Date(before.mtimeMs + 2000));
    assert.notEqual(fs.statSync(f.file).mtimeMs, before.mtimeMs);
    assert.deepEqual(fs.readFileSync(f.file), f.raw);
    const options = { offset: 1, sha256: f.first.sha256, snapshot: f.first.snapshot, maxOutputBytes: 2048 };
    assert.throws(() => showOutbox(f.profile, f.sent.messageId, options, { actor }), { code: 'OUTBOX_MESSAGE_CHANGED' });
    const result = await f.cliShow(options);
    assert.equal(result.exitCode, 1);
    assert.equal(result.data.error.code, 'OUTBOX_MESSAGE_CHANGED');
    const fresh = showOutbox(f.profile, f.sent.messageId, {}, { actor });
    assert.equal(fresh.sha256, f.first.sha256);
    assert.notEqual(fresh.snapshot, f.first.snapshot);
  });
});
