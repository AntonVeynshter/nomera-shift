import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const clientFile = fileURLToPath(new URL('./lifecycle-client.mjs', import.meta.url));
const entry = { event: 'entry', processId: 41002, parentProcessId: 41001 };
const cases = [
  { name: 'already present entry', records: [entry], error: null },
  { name: 'absent entry', records: [], error: 'PAYLOAD_ENTRY_NOT_OBSERVED' },
  { name: 'duplicate entry', records: [entry, entry], error: 'TEST_DUPLICATE_PAYLOAD' },
  { name: 'already ended payload', records: [entry, { event: 'exit' }], error: 'PAYLOAD_ENDED_BEFORE_ORIGIN' },
  { name: 'different payload lineage', records: [{ ...entry, parentProcessId: 41000 }], error: 'TEST_PAYLOAD_LINEAGE_MISMATCH' },
];

for (const { name, records, error } of cases) {
  test('drop client checks ' + name + ' after a late confirmed inspection', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-client-counter-deadline-'));
    try {
      const counter = path.join(root, 'independent-counter');
      fs.mkdirSync(counter);
      if (records.length) fs.writeFileSync(path.join(counter, 'invocation.jsonl'),
        records.map(record => JSON.stringify(record) + '\n').join(''));
      const moduleFile = path.join(root, 'test-lifecycle.mjs');
      fs.writeFileSync(moduleFile, `
let now = 0;
Date.now = () => now;
export async function startRun() { return { state: 'reserved' }; }
export async function inspectRun() {
  // The existing wait deadline has expired when a valid running receipt returns.
  now = 20001;
  return { state: 'running', child: { processId: 41002 }, instance: { processId: 41001 } };
}
`);
      const inputFile = path.join(root, 'input.json');
      fs.writeFileSync(inputFile, JSON.stringify({ projectRoot: root }));
      const result = spawnSync(process.execPath, [clientFile, moduleFile, inputFile, 'deadline', 'drop'],
        { encoding: 'utf8', timeout: 20000 });
      assert.equal(result.error, undefined);
      assert.equal(result.signal, null);
      assert.equal(result.status, error ? 3 : 0, result.stderr);
      const events = fs.readFileSync(path.join(root, 'client-deadline.jsonl'), 'utf8')
        .trim().split('\n').map(JSON.parse);
      assert.equal(events.find(event => event.event === 'start-confirmed')?.state, 'running');
      assert.equal(fs.existsSync(path.join(root, 'client-deadline-receipt.json')), false);
      if (error) {
        assert.equal(JSON.parse(result.stderr).message, error);
        assert.equal(events.some(event => event.event === 'client-end'), false);
      } else {
        assert.deepEqual(events.find(event => event.event === 'payload-entry-observed')?.entry, entry);
        assert.equal(events.find(event => event.event === 'client-end')?.replyWithheld, true);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
