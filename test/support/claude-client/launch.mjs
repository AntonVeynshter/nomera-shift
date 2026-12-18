#!/usr/bin/env node
import { launch } from './src/launcher.mjs';

const args = process.argv.slice(2);
if (args.length !== 3 || !['--check', '--run'].includes(args[0]) || args[1] !== '--config') {
  process.stdout.write(JSON.stringify({ ok: false, code: 'USE_CHECK_OR_RUN_WITH_EXPLICIT_CONFIG' }) + '\n');
  process.exitCode = 2;
} else {
  const result = await launch(args[2], { run: args[0] === '--run' });
  process.stdout.write(JSON.stringify(result) + '\n'); process.exitCode = result.ok ? 0 : 1;
}
