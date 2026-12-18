import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { runGameCommand } from '../src/game.mjs';
import { runCLI } from '../src/cli.mjs';

const MAX_TEXT_BYTES = 1024 * 1024;
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
const image = () => ({ type: 'image', mimeType: 'image/png', data: PNG });
const hash = value => createHash('sha256').update(value).digest('hex');
const sources = {
  'game-session.mjs': [
    "import fs from 'node:fs';",
    'export async function executeGame(command,args,{config}) {',
    "  fs.appendFileSync(config.log,JSON.stringify({command,args})+'\\n');",
    "  return JSON.parse(fs.readFileSync(config.responseFile,'utf8'));",
    '}',
  ].join('\n'),
  'game-session-args.mjs': [
    "export const GAME_TOOLS=[{command:'game-status',description:'read-only fixture status',properties:{},required:[],writes:false}];",
    "const invalid=()=>{throw Object.assign(new Error('Invalid fixture arguments.'),{code:'GAME_ARGUMENTS_INVALID'});};",
    "export function parseGameArgs(command,argv){if(command!=='game-status'||!Array.isArray(argv)||argv.length)invalid();return {};}",
    "export function validateGameArgs(command,args){if(command!=='game-status'||!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).length)invalid();return {};}",
  ].join('\n'),
  'machine-config.mjs': [
    "import fs from 'node:fs';",
    "export function loadMachine(file){return JSON.parse(fs.readFileSync(file,'utf8'));}",
  ].join('\n'),
};

function fixture(t, response) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-mixed-content-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, 'package');
  fs.mkdirSync(packageRoot);
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  for (const [file, body] of Object.entries(sources)) fs.writeFileSync(path.join(packageRoot, file), body);
  const responseFile = path.join(root, 'response.json');
  fs.writeFileSync(responseFile, JSON.stringify(response));
  const log = path.join(root, 'calls.jsonl');
  const configFile = path.join(root, 'machine.json');
  fs.writeFileSync(configFile, JSON.stringify({ log, responseFile }));
  fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, projectId: 'mixed-content-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: {},
    game: { adapter: 'toolbox', operations: ['status'], toolbox: {
      root: packageRoot, configFile,
      sha256: Object.fromEntries(Object.entries(sources).map(([file, body]) => [file, hash(body)])),
    } },
  }));
  return {
    root,
    api: () => runGameCommand(root, 'status'),
    cli: () => runCLI(['game', 'status', '--project', root], { env: {} }),
    calls: () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [],
    noTaskStore: () => assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false),
  };
}
function boundedJSON(result) {
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  return JSON.parse(result.output);
}
async function postDispatchRefusal(f) {
  await assert.rejects(f.api(), error => {
    assert.equal(error.code, 'GAME_PROVIDER_RESULT_INVALID');
    assert.equal(error.details.providerCalled, true);
    assert.equal(error.details.retryOperation, false);
    assert.equal(error.details.operationOutcome, 'unavailable');
    return true;
  });
  assert.equal(f.calls().length, 1, 'validation after the provider result must not redispatch');
  f.noTaskStore();
}

test('outer Toolbox bridge preserves mixed text and indexed image order without changing summary or structured result', async t => {
  const textBefore = 'Before the frame: state unknown.\r\n';
  const textAfter = 'After the image: this remains recorded evidence.';
  const response = {
    code: 0, text: 'Original Toolbox summary.\n',
    structuredContent: { sessionId: 'recorded-session', ready: null, nested: { retained: true } },
    content: [{ type: 'text', text: textBefore }, image(), { type: 'text', text: textAfter }, image()],
  };
  const f = fixture(t, response);
  const result = await f.api();
  assert.equal(result.exitCode, 0);
  assert.equal(result.value.text, response.text);
  assert.deepEqual(result.value.result, response.structuredContent);
  assert.deepEqual(result.value.providerContent, [
    { type: 'text', text: textBefore },
    { type: 'image', imageIndex: 0, mimeType: 'image/png' },
    { type: 'text', text: textAfter },
    { type: 'image', imageIndex: 1, mimeType: 'image/png' },
  ]);
  assert.equal(result.value.textBlockCount, 2);
  assert.equal(result.value.imageCount, 2);
  assert.deepEqual(result.content, [image(), image()]);
  assert.equal(JSON.stringify(result.value).includes(PNG), false);
  assert.deepEqual(f.calls(), [{ command: 'game-status', args: {} }]);
  f.noTaskStore();
});

test('image-only responses retain the existing images-only content and value shape', async t => {
  const response = { code: 0, text: 'Image-only summary', structuredContent: { capture: 'fixture' }, content: [image()] };
  const f = fixture(t, response);
  const result = await f.api();
  assert.equal(result.exitCode, 0);
  assert.equal(result.value.text, response.text);
  assert.deepEqual(result.value.result, response.structuredContent);
  assert.equal(result.value.imageCount, 1);
  assert.equal(Object.hasOwn(result.value, 'providerContent'), false);
  assert.equal(Object.hasOwn(result.value, 'textBlockCount'), false);
  assert.deepEqual(result.content, [image()]);
  assert.equal(f.calls().length, 1);
  f.noTaskStore();
});

test('text-only content including an empty text block is preserved without producing image attachments', async t => {
  const blocks = [{ type: 'text', text: '' }, { type: 'text', text: 'Text supplement\n■' }];
  const response = { code: 0, text: 'Summary remains separate', structuredContent: { known: false }, content: blocks };
  const f = fixture(t, response);
  const result = await f.api();
  assert.equal(result.exitCode, 0);
  assert.equal(result.value.text, response.text);
  assert.deepEqual(result.value.result, response.structuredContent);
  assert.deepEqual(result.value.providerContent, blocks);
  assert.equal(result.value.textBlockCount, 2);
  assert.equal(result.value.imageCount ?? 0, 0);
  assert.deepEqual(result.content, []);
  assert.equal(f.calls().length, 1);
  f.noTaskStore();
});

test('long Unicode mixed content stays recoverable in immutable details while CLI output and attachments remain separated', async t => {
  const firstText = 'Extended state: '.repeat(180);
  const lastText = '■'.repeat(800) + '\nComplete final qualifier.';
  const response = {
    code: 0, text: 'Unmodified Toolbox summary\r\n',
    structuredContent: { sessionId: 'recorded-session', gameReadiness: 'unobserved' },
    content: [{ type: 'text', text: firstText }, image(), { type: 'text', text: lastText }],
  };
  const expectedContent = [
    { type: 'text', text: firstText },
    { type: 'image', imageIndex: 0, mimeType: 'image/png' },
    { type: 'text', text: lastText },
  ];
  const f = fixture(t, response);
  const cli = await f.cli();
  assert.equal(cli.exitCode, 0, cli.output);
  const summary = boundedJSON(cli);
  assert.equal(summary.shortened, true);
  assert.equal(summary.imageCount, 1);
  assert.equal(summary.textBlockCount, 2);
  assert.match(summary.detail, /^details:[a-f0-9-]{36}$/);
  assert.deepEqual(summary.providerContent, { detailRef: summary.detail, jsonPointer: '/providerContent' });
  assert.equal(cli.output.includes(PNG), false);
  assert.deepEqual(cli.content, [image()]);

  const file = path.join(f.root, '.nomera-shift', 'details', summary.detail.slice('details:'.length) + '.json');
  const originalBytes = fs.readFileSync(file);
  const saved = JSON.parse(originalBytes);
  assert.equal(saved.text, response.text);
  assert.deepEqual(saved.result, response.structuredContent);
  assert.deepEqual(saved.providerContent, expectedContent);
  assert.equal(saved.textBlockCount, 2);
  assert.equal(saved.imageCount, 1);
  assert.equal(Object.hasOwn(saved, 'content'), false);
  assert.equal(originalBytes.includes(Buffer.from(PNG)), false, 'image payloads stay out of JSON details');

  const chunks = [];
  let offset = 0;
  let pages = 0;
  while (offset !== null) {
    assert.ok(++pages <= 100, 'detail continuation must make progress');
    const page = await runCLI(['game', 'details', summary.detail, '--project', f.root, '--offset', String(offset)], { env: {} });
    assert.equal(page.exitCode, 0, page.output);
    const value = boundedJSON(page);
    assert.equal(value.offset, offset);
    chunks.push(value.chunk);
    assert.ok(value.nextOffset === null || value.nextOffset > offset);
    offset = value.nextOffset;
  }
  assert.deepEqual(JSON.parse(chunks.join('')), saved);
  assert.equal(fs.readFileSync(file).equals(originalBytes), true, 'detail reads preserve the saved result bytes');
  assert.equal(f.calls().length, 1, 'reading details never redispatches the provider');
  f.noTaskStore();
});

test('malformed text, unknown blocks and the existing content limit refuse once after provider execution', async t => {
  for (const content of [
    [{ type: 'text', text: 17 }],
    [{ type: 'audio', mimeType: 'audio/wav', data: 'AAAA' }],
    [null],
    [{ type: 'image', mimeType: 'image/png', data: '$not-base64' }],
    Array.from({ length: 5 }, () => ({ type: 'text', text: 'short' })),
  ]) {
    const f = fixture(t, { code: 0, text: 'Summary', content });
    await postDispatchRefusal(f);
  }
  const f = fixture(t, { code: 0, text: 'Summary', content: [{ type: 'resource_link', uri: 'fixture:unopened' }] });
  const cli = await f.cli();
  assert.equal(cli.exitCode, 1);
  const value = boundedJSON(cli);
  assert.equal(value.error.code, 'GAME_PROVIDER_RESULT_INVALID');
  assert.equal(value.providerCalled, true);
  assert.equal(value.retryOperation, false);
  assert.equal(f.calls().length, 1);
  f.noTaskStore();
});

test('the aggregate text limit counts UTF-8 bytes across summary and content and accepts its exact boundary', async t => {
  const twoByteText = 'é';
  assert.equal(Buffer.byteLength(twoByteText), 2);
  const exact = fixture(t, {
    code: 0, text: 'a'.repeat(MAX_TEXT_BYTES - 4),
    content: [{ type: 'text', text: twoByteText }, { type: 'text', text: twoByteText }],
  });
  const accepted = await exact.api();
  assert.equal(accepted.exitCode, 0);
  assert.equal(Buffer.byteLength(accepted.value.text) + accepted.value.providerContent.reduce((bytes, block) => bytes + Buffer.byteLength(block.text), 0), MAX_TEXT_BYTES);
  assert.equal(accepted.value.textBlockCount, 2);
  assert.deepEqual(accepted.content, []);
  assert.equal(exact.calls().length, 1);
  exact.noTaskStore();

  const oversized = fixture(t, {
    code: 0, text: 'a'.repeat(MAX_TEXT_BYTES - 3),
    content: [{ type: 'text', text: twoByteText }, { type: 'text', text: twoByteText }],
  });
  await postDispatchRefusal(oversized);
});

test('short mixed-content CLI reserves required references before inlining large game identity fields', async t => {
  // Static regression boundary: with this fixture project and fixed-length
  // details UUID, the old brief was 447 bytes with an empty sessionId.
  // 1601 ASCII characters filled it to 2048; adding the next targetId pointer
  // made it 2153 and triggered the generic fallback that lost mixed content.
  const identity = {
    sessionId: 's'.repeat(1601),
    targetId: 't'.repeat(3000),
    pid: 4242,
    birth: 'b'.repeat(3000),
    status: 'r'.repeat(3000),
    nativeExitConfirmed: false,
    retryOperation: false,
  };
  const firstText = 'Extra provider context before the image.';
  const lastText = 'A final provider qualifier that must remain reachable.';
  const response = {
    code: 0, text: 'Original identity-rich result.',
    structuredContent: identity,
    content: [{ type: 'text', text: firstText }, image(), { type: 'text', text: lastText }],
  };
  const f = fixture(t, response);
  const cli = await f.cli();
  assert.equal(cli.exitCode, 0, cli.output);
  const summary = boundedJSON(cli);
  assert.equal(summary.shortened, true);
  assert.match(summary.detail, /^details:[a-f0-9-]{36}$/);
  assert.equal(summary.imageCount, 1);
  assert.equal(summary.textBlockCount, 2);
  assert.deepEqual(summary.providerContent, { detailRef: summary.detail, jsonPointer: '/providerContent' });
  for (const [field, expected] of Object.entries(identity)) {
    assert.ok(Object.hasOwn(summary, field), 'retained identity field is missing: ' + field);
    if (summary[field] !== expected) {
      assert.deepEqual(summary[field], { detailRef: summary.detail, jsonPointer: '/result/' + field });
    }
  }

  const file = path.join(f.root, '.nomera-shift', 'details', summary.detail.slice('details:'.length) + '.json');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.text, response.text);
  assert.deepEqual(saved.result, identity);
  assert.deepEqual(saved.providerContent, [
    { type: 'text', text: firstText },
    { type: 'image', imageIndex: 0, mimeType: 'image/png' },
    { type: 'text', text: lastText },
  ]);
  assert.equal(saved.textBlockCount, 2);
  assert.equal(saved.imageCount, 1);
  assert.deepEqual(cli.content, [image()]);
  assert.equal(f.calls().length, 1, 'output compaction must not redispatch');
  f.noTaskStore();
});
