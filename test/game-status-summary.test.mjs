import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const DETAIL = /^details:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const moduleSource = [
  "import fs from 'node:fs';",
  'export const gameProviderApiVersion = 1;',
  'export function createGameProvider({configuration:c}) {',
  "  const invalid = () => { throw Object.assign(new Error('Fixture accepts only one readonly status request.'), {code:'FIXTURE_REQUEST_INVALID'}); };",
  '  function validate(operation, args) {',
  "    if (operation !== 'status' || !args || Object.keys(args).join(',') !== 'view' || args.view !== 'processes') invalid();",
  '    return {...args};',
  '  }',
  '  return {',
  '    parse(operation, argv) {',
  "      if (argv.length !== 2 || argv[0] !== '--view' || argv[1] !== 'processes') invalid();",
  "      return validate(operation, {view:'processes'});",
  '    },',
  '    validate,',
  "    describe() { return [{operation:'status',description:'Synthetic status fixture'}]; },",
  '    execute(operation, args) {',
  "      fs.appendFileSync(c.log, JSON.stringify({operation,args}) + '\\n');",
  "      return JSON.parse(fs.readFileSync(c.resultFile, 'utf8'));",
  '    },',
  '  };',
  '}',
].join('\n');

function fixture(t, text) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-status-summary-')));
  t.after(() => {
    try { assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const module = path.join(root, 'provider.mjs');
  fs.writeFileSync(module, moduleSource);
  const log = path.join(root, 'calls.jsonl');
  const resultFile = path.join(root, 'synthetic-result.json');
  const data = {
    schema: 'fixture.game-status.v1', source: 'fixture-os-process-inventory', status: 'observed-metadata',
    recordedSessionCount: 24, observedProcessCount: 0,
    pagination: { view: 'processes', total: 0, shown: 0, nextOffset: null },
    freshConnectionVerified: false, gameReadiness: 'unobserved',
    history: Array.from({ length: 24 }, (_, index) => ({
      sessionId: 'fixture-history-' + index,
      recordedStatus: index % 2 === 0 ? 'ready' : 'closed',
      note: 'Synthetic historical row ' + index + ': ' + 'h'.repeat(192),
    })),
    processes: [],
  };
  fs.writeFileSync(resultFile, JSON.stringify({ text, code: 0, structuredContent: data }));
  fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, projectId: 'status-summary-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'absent-helper.exe') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] }, policy: {},
    game: {
      adapter: 'module', module: 'provider.mjs', sha256: digest(moduleSource), operations: ['status'],
      configuration: { log, resultFile },
    },
  }));
  const calls = () => fs.existsSync(log)
    ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  return { root, data, text, calls };
}

function boundedValue(result) {
  assert.equal(result.exitCode, 0, result.output);
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  return JSON.parse(result.output);
}
async function status(f) {
  return boundedValue(await runCLI(['game', 'status', '--project', f.root, '--view', 'processes'], { env: {} }));
}
async function completeDetails(root, reference) {
  assert.match(reference, DETAIL);
  let offset = 0, totalBytes, body = '';
  for (let pages = 0; pages < 128; pages += 1) {
    const page = boundedValue(await runCLI(
      ['game', 'details', reference, '--project', root, '--offset', String(offset)], { env: {} }));
    assert.equal(page.kind, 'detail-page');
    assert.equal(page.detail, reference);
    assert.equal(page.offset, offset);
    assert.equal(typeof page.chunk, 'string');
    totalBytes ??= page.totalBytes;
    assert.equal(page.totalBytes, totalBytes);
    assert.ok(Number.isSafeInteger(totalBytes) && totalBytes > 2048 && totalBytes < 65536);
    body += page.chunk;
    const consumed = offset + Buffer.byteLength(page.chunk, 'utf8');
    assert.equal(page.nextOffset ?? totalBytes, consumed);
    if (page.nextOffset === null) {
      assert.equal(Buffer.byteLength(body, 'utf8'), totalBytes);
      return JSON.parse(body);
    }
    assert.ok(Number.isSafeInteger(page.nextOffset) && page.nextOffset > offset && page.nextOffset < totalBytes);
    offset = page.nextOffset;
  }
  assert.fail('The synthetic detail did not terminate within its bounded page count.');
}
const oneStatusCall = [{ operation: 'status', args: { view: 'processes' } }];

test('status summary: large history retains the complete small provider text in the first bounded reply', async t => {
  const text = [
    'recordedSessions=24 observedProcesses=0',
    'source=fixture-os-process-inventory view=processes total=0 shown=0 nextOffset=null',
    'freshConnectionVerified=false gameReadiness=unobserved',
    'note="synthetic recorded history; current native ownership is unobserved"',
    '',
  ].join('\n');
  const f = fixture(t, text);
  assert.ok(Buffer.byteLength(text, 'utf8') < 512);
  assert.ok(Buffer.byteLength(JSON.stringify(f.data), 'utf8') > 2048);
  const first = await status(f);
  assert.equal(first.operation, 'status');
  assert.equal(first.shortened, true);
  assert.match(first.detail, DETAIL);
  assert.equal(first.status, f.data.status);
  assert.equal(first.text, text);
  assert.deepEqual(f.calls(), oneStatusCall);

  const full = await completeDetails(f.root, first.detail);
  assert.equal(full.kind, 'game-result');
  assert.equal(full.operation, 'status');
  assert.equal(full.text, text);
  assert.deepEqual(full.result, f.data);
  assert.deepEqual(f.calls(), oneStatusCall);
});

test('status summary: UTF-8 text that cannot fit stays complete in details without clipping or another dispatch', async t => {
  const text = 'UTF8 fixture: ' + '◆'.repeat(650) + '\nEND_UNTRUNCATED_TEXT\n';
  const f = fixture(t, text);
  // Raw text fits 2 KiB; the complete UTF-8 JSON envelope does not.
  assert.ok(Buffer.byteLength(text, 'utf8') < 2048);
  const first = await status(f);
  assert.equal(first.operation, 'status');
  assert.equal(first.shortened, true);
  assert.match(first.detail, DETAIL);
  assert.equal(first.status, f.data.status);
  assert.equal(Object.hasOwn(first, 'text'), false);
  assert.ok(Buffer.byteLength(JSON.stringify({ ...first, text }) + '\n', 'utf8') > 2048);
  assert.deepEqual(f.calls(), oneStatusCall);

  const full = await completeDetails(f.root, first.detail);
  assert.equal(full.text, text);
  assert.deepEqual(full.result, f.data);
  assert.deepEqual(f.calls(), oneStatusCall);
});
