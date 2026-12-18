import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { boundedUsageStatus } from '../src/usage-service.mjs';

const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n');
function withProfile(run) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-status-fit-'));
  const profile = {
    projectId: 'usage-status-fit', root,
    usage: {
      schemaVersion: 1, allowedRoots: ['data'],
      sources: Array.from({ length: 128 }, (_, i) => ({
        id: 'source-' + String(i).padStart(3, '0'), adapter: 'openai-api',
        path: 'data/' + i + '.json', scopeId: 'fixture',
      })),
    },
  };
  try {
    run(profile);
    assert.deepEqual(fs.readdirSync(root), [], 'status must not initialize storage');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

function measuredStatus(profile, maxBytes) {
  const stringify = JSON.stringify;
  let fullSerializations = 0, value, error;
  JSON.stringify = function (item, ...args) {
    if (item?.details === 'usage page --report status' && Object.hasOwn(item, 'omittedSources')) {
      fullSerializations++;
    }
    return stringify.call(this, item, ...args);
  };
  try { value = boundedUsageStatus(profile, { maxBytes }); }
  catch (cause) { error = cause; }
  finally { JSON.stringify = stringify; }
  return { value, error, fullSerializations };
}

test('status fitting uses at most two complete serializations for 128 real configured sources', () => {
  withProfile(profile => {
    const result = measuredStatus(profile, 2048);
    assert.equal(result.error, undefined);
    assert.ok(result.value.sources.length > 0 && result.value.sources.length < 128);
    assert.equal(result.value.sources.length + result.value.omittedSources, 128);
    assert.ok(bytes(result.value) <= 2048);
    assert.ok(result.fullSerializations <= 2, 'whole-result serializations: ' + result.fullSerializations);
  });
});

test('status fitting preserves exact source prefixes and decimal omission boundaries', () => {
  withProfile(profile => {
    const complete = boundedUsageStatus(profile, { maxBytes: Infinity });
    const prefix = shown => ({ ...complete, sources: complete.sources.slice(0, shown), omittedSources: 128 - shown });
    for (const shown of [0, 1, 28, 29, 118, 119, 128]) {
      const expected = prefix(shown), limit = bytes(expected);
      const exact = measuredStatus(profile, limit);
      assert.equal(exact.error, undefined, 'exact budget, shown=' + shown);
      assert.deepEqual(exact.value, expected, 'exact budget, shown=' + shown);
      assert.ok(exact.fullSerializations <= 2, 'exact budget, shown=' + shown);
      const below = measuredStatus(profile, limit - 1);
      assert.ok(below.fullSerializations <= 2, 'below budget, shown=' + shown);
      if (shown === 0) {
        assert.equal(below.error?.code, 'USAGE_OUTPUT_TOO_LARGE');
      } else {
        assert.equal(below.error, undefined, 'below budget, shown=' + shown);
        assert.deepEqual(below.value, prefix(shown - 1), 'below budget, shown=' + shown);
        assert.ok(bytes(below.value) <= limit - 1);
      }
    }
  });
});
