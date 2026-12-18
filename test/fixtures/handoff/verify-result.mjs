#!/usr/bin/env node
// Read-only verifier. Fixed oracle calculated independently in Python;
// no import of workload code, observer records, receipts, or tracker state.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';

const EXPECTED = 'f9bf78ffa231929816c572c6ad4f3f48ee0a91db9bd1f9ce05c6ce5ed08d8a59';
const EXPECTED_FILE_SHA = '3eb4d1014a47fb3b810bd2555988dadae69d2d4c6c71a4c68b5c00453d264ebb';
const NAMES = Array.from({ length: 32 }, (_, i) => `f${String(i).padStart(3, '0')}.bin`);
let stage = 'usage';
class Rejected extends Error {}
function check(condition, code) { if (!condition) throw new Rejected(code); }
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function utc(value, code) {
  check(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value), code);
  const parsed = Date.parse(value);
  check(Number.isFinite(parsed) && new Date(parsed).toISOString() === value, code);
  return parsed;
}
function emit(value) {
  const output = `${JSON.stringify(value)}\n`;
  check(Buffer.byteLength(output, 'utf8') <= 2048, 'output_limit');
  process.stdout.write(output);
}
async function main() {
  const args = process.argv.slice(2);
  const options = new Map();
  check(args.length === 4, 'usage');
  for (let i = 0; i < args.length; i += 2) {
    check(['--result', '--manifest'].includes(args[i]) && !options.has(args[i]) && args[i + 1], 'usage');
    options.set(args[i], path.resolve(args[i + 1]));
  }
  stage = 'manifest_read';
  const manifest = JSON.parse(await fs.readFile(options.get('--manifest'), 'utf8'));
  stage = 'result_read';
  const resultBytes = await fs.readFile(options.get('--result'));
  const result = JSON.parse(resultBytes.toString('utf8'));
  check(manifest && typeof manifest === 'object' && !Array.isArray(manifest), 'manifest_object');
  check(result && typeof result === 'object' && !Array.isArray(result), 'result_object');
  check(manifest.schema === 'neutral-fixture/v1' && manifest.test === 'byte-repetition-32x4096', 'manifest_schema');
  check(manifest.total_files === 32 && manifest.total_bytes === 131072 && manifest.chunk_bytes === 256, 'manifest_counts');
  check(manifest.expected_sha256 === EXPECTED, 'manifest_digest');
  check(Array.isArray(manifest.files) && manifest.files.length === 32, 'manifest_files');
  for (let i = 0; i < 32; i++) {
    const item = manifest.files[i];
    check(item && item.name === NAMES[i] && item.bytes === 4096 && item.fill_byte === i, 'manifest_entry');
  }
  stage = 'input_inventory';
  const inputRoot = path.join(path.dirname(options.get('--manifest')), 'input');
  check(JSON.stringify((await fs.readdir(inputRoot)).sort()) === JSON.stringify(NAMES), 'input_inventory');
  const actualHash = createHash('sha256');
  for (let i = 0; i < 32; i++) {
    stage = 'input_read';
    const file = path.join(inputRoot, NAMES[i]);
    const metadata = await fs.lstat(file);
    check(metadata.isFile() && !metadata.isSymbolicLink() && metadata.size === 4096, 'input_type_size');
    const bytes = await fs.readFile(file);
    check(bytes.length === 4096 && bytes.every((value) => value === i), 'input_contents');
    actualHash.update(bytes);
  }
  check(actualHash.digest('hex') === EXPECTED, 'input_digest');
  check(result.schema === 'neutral-fixture-result/v1' && result.status === 'completed' && result.exit_code === 0, 'result_status');
  check(result.files === 32 && result.bytes === 131072 && result.blocks === 512, 'result_counts');
  check(result.sha256 === EXPECTED, 'result_digest');
  check(Number.isSafeInteger(result.pid) && result.pid > 0, 'result_pid');
  check(Number.isSafeInteger(result.delay_ms) && result.delay_ms >= 0 && result.delay_ms <= 60000, 'result_delay');
  check(utc(result.finished_at, 'result_finished_utc') >= utc(result.started_at, 'result_started_utc'), 'result_time_order');
  stage = 'digest_read';
  const digestBytes = await fs.readFile(path.join(path.dirname(options.get('--result')), 'digest.txt'));
  check(digestBytes.equals(Buffer.from(`${EXPECTED}\n`, 'ascii')), 'digest_contents');
  const digestFileSha256 = sha256(digestBytes);
  check(digestFileSha256 === EXPECTED_FILE_SHA, 'digest_file_hash');
  emit({ status: 'accepted_fixture_artifact', files: 32, bytes: 131072,
    sha256: EXPECTED, result_file_sha256: sha256(resultBytes), delay_ms: result.delay_ms,
    digest_file_sha256: digestFileSha256, digest_bytes: digestBytes.length,
    scope: 'artifact_only; no claim about operation handoff or start count' });
}
main().catch((error) => {
  emit({ status: 'rejected', reason: error instanceof Rejected ? error.message : stage });
  process.exitCode = 1;
});
