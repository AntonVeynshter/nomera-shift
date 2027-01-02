#!/usr/bin/env node
if (process.argv.length === 3 && process.argv[2] === 'demo') {
  const { demo } = await import('../src/shift-demo.mjs');
  await demo();
} else if (process.argv[2] === 'link') {
  const { linkMain } = await import('../src/workers/project-link.mjs');
  await linkMain(process.argv.slice(3));
} else if (['open', 'connect', 'client'].includes(process.argv[2]) ||
    (process.argv[2] === 'look' && ['open', 'demo', 'accept', 'return', 'key', 'save'].includes(process.argv[3])) ||
    (process.argv[2] === 'look' && ['send', 'doing', 'answers', 'suggest'].includes(process.argv[3]) && !process.argv.includes('--input'))) {
  const { lookMain } = await import('../src/workers/look-cli.mjs');
  await lookMain(process.argv.slice(2));
} else if (process.argv[2] === 'mcp') {
  process.argv.splice(2, 1);
  await import('./nomera-shift-mcp.mjs');
} else {
  const { runCLI } = await import('../src/cli.mjs');
  const result = await runCLI(process.argv.slice(2));
  process.stdout.write(result.output);
  process.exitCode = result.exitCode;
}
