#!/usr/bin/env node
// Neutral fixture preparation. The destination must not exist.
import fs from 'node:fs/promises';
import path from 'node:path';

const EXPECTED_SHA256 = 'f9bf78ffa231929816c572c6ad4f3f48ee0a91db9bd1f9ce05c6ce5ed08d8a59';

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 2 || args[0] !== '--workspace-root' || !path.isAbsolute(args[1])) {
    throw Object.assign(new Error('usage'), { code: 'USAGE' });
  }
  const root = path.resolve(args[1]);
  // mkdir without recursive is the atomic refusal point for any existing root.
  await fs.mkdir(root);
  const manifest = {
    schema: 'neutral-fixture/v1',
    test: 'byte-repetition-32x4096',
    files: Array.from({ length: 32 }, (_, i) => ({
      name: `f${String(i).padStart(3, '0')}.bin`, bytes: 4096, fill_byte: i,
    })),
    total_files: 32,
    total_bytes: 131072,
    chunk_bytes: 256,
    digest_order: 'ascending file name, raw file bytes concatenated',
    expected_sha256: EXPECTED_SHA256,
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  for (const trial of ['baseline', 'experiment']) {
    const trialRoot = path.join(root, trial);
    const inputRoot = path.join(trialRoot, 'input');
    await fs.mkdir(trialRoot);
    await fs.mkdir(inputRoot);
    for (const file of manifest.files) {
      await fs.writeFile(path.join(inputRoot, file.name), Buffer.alloc(file.bytes, file.fill_byte), { flag: 'wx' });
    }
    await fs.writeFile(path.join(trialRoot, 'manifest.json'), manifestText, { flag: 'wx' });
  }
  process.stdout.write(`${JSON.stringify({
    status: 'prepared', trials: 2, files_per_trial: 32, bytes_per_trial: 131072,
    total_written_bytes: 262144 + 2 * Buffer.byteLength(manifestText, 'utf8'),
    expected_sha256: EXPECTED_SHA256,
  })}\n`);
}

main().catch((error) => {
  process.stderr.write(`prepare-failed code=${error.code || 'ERROR'}\n`);
  process.exitCode = 1;
});
