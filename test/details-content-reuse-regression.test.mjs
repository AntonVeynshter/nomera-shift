import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const writerModule = new URL('../src/format.mjs', import.meta.url).href;
const uuid4Reference = /^details:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// This worker deliberately imports only the public API present on the baseline.
// Each invocation has a fresh module/process lifetime and checks the returned
// record through the public reader before acknowledging it.
const worker = `
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
const [moduleUrl, root, rawValue] = process.argv.slice(1);
const { detailWriter, readDetailPage } = await import(moduleUrl);
const profile = { root, privateRoot: path.join(root, '.nomera-shift') };
const reference = detailWriter(profile)(JSON.parse(rawValue));
assert.match(reference, /^details:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
let offset = 0;
const chunks = [];
for (;;) {
  const page = readDetailPage(profile, reference, { offset });
  chunks.push(page.chunk);
  if (page.nextOffset === null) break;
  assert.ok(page.nextOffset > offset, 'detail continuation must advance');
  offset = page.nextOffset;
}
const bytes = Buffer.from(chunks.join(''), 'utf8');
assert.equal(bytes.toString('utf8'), JSON.stringify(JSON.parse(rawValue), null, 2) + '\\n',
  'returned reference must already resolve to the complete published bytes');
process.stdout.write(JSON.stringify({
  reference, bytes: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex')
}) + '\\n');
`;

test('identical detail bytes retain independent immutable files across fresh processes', { timeout: 60_000 }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-detail-reuse-regression-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const value = {
    kind: 'synthetic-detail-reuse-regression',
    text: 'Project: unchanged result 🗝️ '.repeat(40),
    identity: { taskId: 'vt-detail-reuse-fixture', revision: 7 },
  };
  const expected = Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8');
  const expectedSha256 = createHash('sha256').update(expected).digest('hex');
  const invoke = () => {
    const child = spawnSync(process.execPath, [
      '--input-type=module', '--eval', worker, writerModule, root, JSON.stringify(value),
    ], { encoding: 'utf8', timeout: 20_000, maxBuffer: 1024 * 1024, windowsHide: true });
    assert.ifError(child.error);
    assert.equal(child.signal, null, 'the fresh writer must exit normally');
    assert.equal(child.status, 0, 'fresh writer failed: ' + child.stderr);
    const result = JSON.parse(child.stdout.trim());
    assert.match(result.reference, uuid4Reference);
    assert.equal(result.bytes, expected.length);
    assert.equal(result.sha256, expectedSha256);
    return result;
  };

  const first = invoke();
  const second = invoke();
  assert.notEqual(second.reference, first.reference,
    'identical detail bytes must retain separate publication identities across fresh processes');
  const payloads = fs.readdirSync(path.join(root, '.nomera-shift', 'details'))
    .filter(name => name.endsWith('.json')).sort();
  assert.deepEqual(payloads, [first.reference, second.reference]
    .map(reference => reference.slice('details:'.length) + '.json').sort());
  for (const payload of payloads) {
    assert.deepEqual(fs.readFileSync(path.join(root, '.nomera-shift', 'details', payload)), expected);
  }
});
