import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { runGameImageOutput } from '../src/game-image-output.mjs';
import { runCLI } from '../src/cli.mjs';

const UUID = '11111111-1111-4111-8111-111111111111';
const actor = { sessionUuid: UUID, name: 'image-output-fixture' };
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
const pngBytes = Buffer.from(PNG, 'base64');
const digest = value => createHash('sha256').update(value).digest('hex');
const png = () => ({ type: 'image', mimeType: 'image/png', data: PNG });
const providerSource = [
  "import fs from 'node:fs';",
  'export const gameProviderApiVersion=1;',
  'export function createGameProvider({configuration:c}){',
  "const trace=x=>fs.appendFileSync(c.log,JSON.stringify(x)+'\\n');",
  "const invalid=()=>{throw Object.assign(new Error('fixture arguments invalid'),{code:'GAME_ARGUMENTS_INVALID'});};",
  'const validate=(operation,args)=>{',
  " if(!['capture','observe','status'].includes(operation)||!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).some(k=>!['agentId','sessionId'].includes(k)))invalid();",
  " return {...args,...(args.agentId?{agentId:args.agentId.toLowerCase()}:{})};",
  '};',
  'return {',
  'parse(operation,argv){',
  " trace({event:'parse',operation,argv});",
  " const map={'--agent-id':'agentId','--session-id':'sessionId'},args={};",
  ' if(!Array.isArray(argv)||argv.length%2)invalid();',
  ' for(let i=0;i<argv.length;i+=2){const key=map[argv[i]];if(!key||Object.hasOwn(args,key)||typeof argv[i+1]!==\'string\')invalid();args[key]=argv[i+1];}',
  ' return validate(operation,args);',
  '},validate,describe(){return [];},',
  'async execute(operation,args){',
  " trace({event:'execute',operation,args});",
  " const behavior=JSON.parse(fs.readFileSync(c.behaviorFile,'utf8'));",
  " if(behavior.error)throw Object.assign(new Error('PRIVATE_IMAGE_PROVIDER_ERROR'),behavior.error);",
  ' if(behavior.replaceProfile)fs.writeFileSync(c.profileFile,JSON.stringify(behavior.replaceProfile));',
  " if(behavior.redirect){fs.renameSync(behavior.redirect.from,behavior.redirect.retired);fs.symlinkSync(behavior.redirect.destination,behavior.redirect.from,process.platform==='win32'?'junction':'dir');}",
  " if(behavior.createFile)fs.writeFileSync(behavior.createFile.path,behavior.createFile.text,{flag:'wx'});",
  " return JSON.parse(fs.readFileSync(c.responseFile,'utf8'));",
  '}',
  '};',
  '}',
].join('\n');

function fixture(t, response = {
  code: 0, text: 'Original capture summary.\n',
  structuredContent: { sessionId: 'fixture-session', state: null, frameRecorded: true },
  content: [{ type: 'text', text: 'A frame alone is not visual acceptance.' }, png()],
}) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-image-output-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const artifacts = path.join(root, 'artifacts');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(artifacts);
  fs.mkdirSync(outside);
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  fs.writeFileSync(path.join(root, 'provider.mjs'), providerSource);
  const responseFile = path.join(root, 'response.json');
  const behaviorFile = path.join(root, 'behavior.json');
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const log = path.join(root, 'calls.jsonl');
  fs.writeFileSync(responseFile, JSON.stringify(response));
  fs.writeFileSync(behaviorFile, '{}');
  const profile = {
    schemaVersion: 1, projectId: 'image-output-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['artifacts'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] }, policy: {},
    game: { adapter: 'module', module: 'provider.mjs', sha256: digest(providerSource),
      operations: ['capture', 'observe', 'status'],
      configuration: { log, responseFile, behaviorFile, profileFile } },
  };
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(profile));
  save();
  const output = path.join(artifacts, 'frame.png');
  const input = { sessionId: 'fixture-session', agentId: UUID };
  const events = () => fs.existsSync(log)
    ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  return {
    root, artifacts, outside, output, input, response, profile, profileFile, save, events,
    executions: () => events().filter(event => event.event === 'execute'),
    behavior: value => fs.writeFileSync(behaviorFile, JSON.stringify(value)),
    call({ operation = 'capture', file = output, arguments: args = input, options = {} } = {}) {
      return runGameImageOutput(root, operation, args, { actor, file, ...options });
    },
    noTaskStore: () => assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false),
  };
}
function receiptOf(result, state = 'NOT_SAVED') {
  assert.ok(Buffer.byteLength(JSON.stringify(result.receipt) + '\n') <= 2048);
  assert.equal(result.receipt.kind, 'game-image-output');
  assert.equal(result.receipt.artifact.state, state);
  assert.equal(result.receipt.artifact.readbackVerified, state === 'SAVED');
  assert.equal(result.receipt.visualAcceptance, false);
  assert.equal(result.receipt.retryOperation, false);
  return result.receipt;
}
function savedValue(f, result) {
  assert.match(result.receipt.detail, /^details:[a-f0-9-]{36}$/);
  const file = path.join(f.root, '.nomera-shift', 'details', result.receipt.detail.slice('details:'.length) + '.json');
  const bytes = fs.readFileSync(file);
  assert.equal(bytes.includes(Buffer.from(PNG)), false, 'image payloads are separate from details');
  const value = JSON.parse(bytes);
  assert.deepEqual(value, result.value);
  return { file, bytes, value };
}
function beforeDispatch(f, result, code) {
  const receipt = receiptOf(result);
  assert.equal(receipt.ok, false);
  assert.equal(receipt.error.stage, 'precheck');
  if (code) assert.equal(receipt.error.code, code);
  assert.equal(receipt.requestAttempted, false);
  assert.equal(receipt.providerCalled, false);
  assert.equal(receipt.providerResponseReceived, false);
  assert.equal(receipt.detail, null);
  assert.equal(f.executions().length, 0);
  f.noTaskStore();
}
async function withTargetHandle(f, overrides, invoke) {
  const original = fsp.open;
  let targetOpenCount = 0;
  fsp.open = async function(file, ...args) {
    const handle = await original.call(this, file, ...args);
    if (file !== f.output) return handle;
    targetOpenCount += 1;
    return new Proxy(handle, {
      get(target, key) {
        if (Object.hasOwn(overrides, key)) return (...values) => overrides[key](target, ...values);
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  try { return { result: await invoke(), targetOpenCount }; }
  finally { fsp.open = original; }
}

test('capture saves exact PNG bytes with verified readback, full details and one provider call', async t => {
  const f = fixture(t);
  const result = await f.call();
  const receipt = receiptOf(result, 'SAVED');
  assert.equal(result.exitCode, 0);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.requestAttempted, true);
  assert.equal(receipt.providerCalled, true);
  assert.equal(receipt.providerResponseReceived, true);
  assert.equal(receipt.providerExitCode, 0);
  assert.equal(receipt.artifact.path, f.output);
  assert.deepEqual(receipt.image, { mimeType: 'image/png', bytes: pngBytes.length, sha256: digest(pngBytes) });
  assert.equal(fs.readFileSync(f.output).equals(pngBytes), true);
  if (process.platform !== 'win32') assert.equal(fs.statSync(f.output).mode & 0o777, 0o600);
  assert.equal(result.value.text, f.response.text);
  assert.deepEqual(result.value.result, f.response.structuredContent);
  assert.deepEqual(result.content, [png()]);
  const detail = savedValue(f, result);
  assert.equal(detail.value.textBlockCount, 1);
  assert.deepEqual(detail.value.providerContent, [
    { type: 'text', text: 'A frame alone is not visual acceptance.' },
    { type: 'image', imageIndex: 0, mimeType: 'image/png' },
  ]);
  assert.equal(f.executions().length, 1);
  f.noTaskStore();
});

test('CLI image output is stripped from observe provider arguments and unsupported operations dispatch nothing', async t => {
  const help = await runCLI(['game', 'help'], { cwd: os.tmpdir(), env: {} });
  assert.equal(help.exitCode, 0, help.output);
  assert.ok(Buffer.byteLength(help.output) <= 2048);
  assert.match(help.output, /image-output/);
  const f = fixture(t);
  const cli = await runCLI(['game', 'observe', '--project', f.root, '--session-id', 'fixture-session',
    '--agent-id', UUID, '--image-output', f.output], { env: {} });
  assert.equal(cli.exitCode, 0, cli.output);
  assert.ok(Buffer.byteLength(cli.output) <= 2048);
  const receipt = receiptOf({ receipt: JSON.parse(cli.output) }, 'SAVED');
  assert.equal(receipt.operation, 'observe');
  assert.equal(f.executions().length, 1);
  const parse = f.events().find(event => event.event === 'parse');
  assert.ok(parse);
  assert.equal(parse.argv.includes('--image-output'), false);
  assert.equal(parse.argv.includes(f.output), false);
  assert.equal(parse.argv.filter(value => value === '--agent-id').length, 1);
  assert.deepEqual(f.executions()[0].args, f.input);
  assert.deepEqual(cli.content, [png()]);
  f.noTaskStore();

  const denied = fixture(t);
  const unsupported = await runCLI(['game', 'status', '--project', denied.root, '--image-output', denied.output], { env: {} });
  assert.equal(unsupported.exitCode, 1);
  assert.ok(Buffer.byteLength(unsupported.output) <= 2048);
  const refusal = JSON.parse(unsupported.output);
  assert.equal(refusal.kind, 'game-error');
  assert.equal(refusal.error.code, 'GAME_ARGUMENTS_INVALID');
  assert.equal(refusal.providerCalled, false);
  assert.equal(refusal.retryOperation, false);
  assert.equal(denied.executions().length, 0);
  denied.noTaskStore();
  assert.equal(fs.existsSync(denied.output), false);
});

test('request refusal distinguishes policy before dispatch from an entered provider exception', async t => {
  const denied = fixture(t);
  denied.profile.game.operations = [];
  denied.save();
  const before = await denied.call();
  const pre = receiptOf(before);
  assert.equal(pre.error.stage, 'request');
  assert.equal(pre.error.code, 'GAME_OPERATION_NOT_ALLOWED');
  assert.equal(pre.requestAttempted, true);
  assert.equal(pre.providerCalled, false);
  assert.equal(pre.providerResponseReceived, false);
  assert.equal(denied.executions().length, 0);
  assert.equal(fs.existsSync(denied.output), false);
  denied.noTaskStore();

  const f = fixture(t);
  f.behavior({ error: { code: 'GAME_CAPTURE_REFUSED' } });
  const after = await f.call();
  const post = receiptOf(after);
  assert.equal(post.error.stage, 'request');
  assert.equal(post.error.code, 'GAME_CAPTURE_REFUSED');
  assert.equal(post.providerCalled, true);
  assert.equal(post.providerResponseReceived, null, 'core exceptions do not prove that no raw response arrived');
  assert.equal(post.operationOutcome, 'unavailable');
  assert.equal(post.detail, null);
  assert.equal(JSON.stringify(post).includes('PRIVATE_IMAGE_PROVIDER_ERROR'), false);
  assert.equal(f.executions().length, 1);
  assert.equal(fs.existsSync(f.output), false);
  f.noTaskStore();

  const malformed = fixture(t, {
    code: 0, text: 'A raw response arrived.',
    content: [{ type: 'unsupported', text: 'Not a valid provider envelope.' }],
  });
  const rejected = await malformed.call();
  const invalid = receiptOf(rejected);
  assert.equal(invalid.error.stage, 'request');
  assert.equal(invalid.error.code, 'GAME_PROVIDER_RESULT_INVALID');
  assert.equal(invalid.requestAttempted, true);
  assert.equal(invalid.providerCalled, true);
  assert.equal(invalid.providerResponseReceived, null, 'raw reply validation failed inside the core');
  assert.equal(invalid.detail, null);
  assert.equal(rejected.value, undefined);
  assert.deepEqual(rejected.content, []);
  assert.equal(fs.existsSync(path.join(malformed.root, '.nomera-shift', 'details')), false);
  assert.equal(fs.existsSync(malformed.output), false);
  assert.equal(malformed.executions().length, 1);
  malformed.noTaskStore();
});

test('a nonzero provider result retains its exact value and details without creating an image', async t => {
  const f = fixture(t, { code: 7, text: 'Capture returned an error result.', structuredContent: { reason: 'fixture' }, content: [png()] });
  const result = await f.call();
  const receipt = receiptOf(result);
  assert.equal(result.exitCode, 7);
  assert.equal(receipt.providerExitCode, 7);
  assert.equal(receipt.providerResponseReceived, true);
  assert.equal(receipt.error.stage, 'provider');
  assert.equal(receipt.error.code, 'GAME_IMAGE_OUTPUT_PROVIDER_ERROR');
  assert.equal(result.value.ok, false);
  assert.equal(result.value.text, f.response.text);
  assert.deepEqual(result.content, [png()]);
  savedValue(f, result);
  assert.equal(fs.existsSync(f.output), false);
  assert.equal(f.executions().length, 1);
});

test('a profile changed by the provider refuses delivery while retaining the returned response', async t => {
  const f = fixture(t);
  const replacement = structuredClone(f.profile);
  replacement.game.operations = [];
  f.behavior({ replaceProfile: replacement });
  const result = await f.call();
  const receipt = receiptOf(result);
  assert.equal(receipt.error.stage, 'policy');
  assert.equal(receipt.error.code, 'GAME_PROFILE_CHANGED');
  assert.equal(receipt.providerCalled, true);
  assert.equal(receipt.providerResponseReceived, true);
  assert.equal(result.value.text, f.response.text);
  assert.deepEqual(result.content, [png()]);
  assert.equal(fs.existsSync(f.output), false);
  assert.equal(f.executions().length, 1);
});

test('a parent redirected after the response is refused without writing through the junction or symlink', async t => {
  const f = fixture(t);
  const retired = path.join(f.root, 'retired-artifacts');
  f.behavior({ redirect: { from: f.artifacts, retired, destination: f.outside } });
  const result = await f.call();
  const receipt = receiptOf(result);
  assert.equal(receipt.error.stage, 'policy');
  assert.ok(['PATH_CHANGED_DURING_READ', 'SYMLINK_PATH_REFUSED', 'GAME_IMAGE_OUTPUT_PARENT_CHANGED'].includes(receipt.error.code));
  assert.equal(receipt.providerResponseReceived, true);
  assert.equal(result.value.text, f.response.text);
  assert.deepEqual(result.content, [png()]);
  assert.deepEqual(fs.readdirSync(f.outside), []);
  assert.deepEqual(fs.readdirSync(retired), []);
  assert.equal(f.executions().length, 1);
});

test('outside roots and an existing parent symlink are rejected before any provider request', async t => {
  const f = fixture(t);
  const outsideFile = path.join(f.outside, 'outside.png');
  beforeDispatch(f, await f.call({ file: outsideFile }), 'GAME_IMAGE_OUTPUT_OUTSIDE_ROOTS');
  assert.equal(fs.existsSync(outsideFile), false);
  const link = path.join(f.artifacts, 'linked');
  fs.symlinkSync(f.outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  const rejected = await f.call({ file: path.join(link, 'frame.png') });
  beforeDispatch(f, rejected, 'SYMLINK_PATH_REFUSED');
  assert.deepEqual(fs.readdirSync(f.outside), []);
});

test('existing output and a competing file created during dispatch are never overwritten or deleted', async t => {
  const existing = fixture(t);
  fs.writeFileSync(existing.output, 'keep existing bytes');
  beforeDispatch(existing, await existing.call(), 'GAME_IMAGE_OUTPUT_EXISTS');
  assert.equal(fs.readFileSync(existing.output, 'utf8'), 'keep existing bytes');

  const raced = fixture(t);
  raced.behavior({ createFile: { path: raced.output, text: 'competing bytes' } });
  const result = await raced.call();
  const receipt = receiptOf(result);
  assert.equal(receipt.error.stage, 'write');
  assert.equal(receipt.error.code, 'GAME_IMAGE_OUTPUT_WRITE_FAILED');
  assert.equal(receipt.error.cause, 'EEXIST');
  assert.equal(receipt.providerResponseReceived, true);
  assert.equal(fs.readFileSync(raced.output, 'utf8'), 'competing bytes');
  savedValue(raced, result);
  assert.equal(raced.executions().length, 1);
});

test('invalid file/options and a receipt-budget overflow are refused before target creation or dispatch', async t => {
  const f = fixture(t);
  beforeDispatch(f, await f.call({ operation: 'status' }), 'GAME_IMAGE_OUTPUT_ARGUMENTS_INVALID');
  for (const file of [
    'relative.png', path.join(f.artifacts, 'wrong.txt'),
    f.artifacts + path.sep + 'sub' + path.sep + '..' + path.sep + 'frame.png',
    f.output + '\0', f.artifacts + path.sep + 'bad\nname.png',
    f.artifacts + path.sep + 'bad:stream.png', f.artifacts + path.sep + 'bad\uD800.png',
    '//server/share/frame.png', path.parse(f.root).root,
  ]) beforeDispatch(f, await f.call({ file }), 'GAME_IMAGE_OUTPUT_ARGUMENTS_INVALID');
  beforeDispatch(f, await f.call({ options: { provider: 'untrusted' } }), 'GAME_IMAGE_OUTPUT_ARGUMENTS_INVALID');
  const prefix = f.artifacts + path.sep;
  const nameLength = 1800 - Buffer.byteLength(prefix);
  assert.ok(nameLength > 0);
  const oversizedReceiptPath = prefix + 'x'.repeat(nameLength) + '.png';
  assert.ok(Buffer.byteLength(oversizedReceiptPath) <= 2048);
  beforeDispatch(f, await f.call({ file: oversizedReceiptPath }), 'GAME_IMAGE_OUTPUT_LIMIT');
  assert.deepEqual(fs.readdirSync(f.artifacts), []);
});

test('image counts, canonical base64, declared signature and extension are validated after the response is retained', async t => {
  for (const { content, extension = '.png', code } of [
    { content: [], code: 'GAME_IMAGE_OUTPUT_IMAGE_COUNT' },
    { content: [png(), png()], code: 'GAME_IMAGE_OUTPUT_IMAGE_COUNT' },
    { content: [{ ...png(), data: PNG.replace(/=+$/, '') }], code: 'GAME_IMAGE_OUTPUT_IMAGE_INVALID' },
    { content: [{ ...png(), data: '' }], code: 'GAME_IMAGE_OUTPUT_IMAGE_INVALID' },
    { content: [{ ...png(), data: Buffer.from('not a PNG').toString('base64') }], code: 'GAME_IMAGE_OUTPUT_IMAGE_INVALID' },
    { content: [png()], extension: '.jpeg', code: 'GAME_IMAGE_OUTPUT_EXTENSION_MISMATCH' },
  ]) {
    const f = fixture(t, { code: 0, text: 'Response retained for validation.', structuredContent: { retained: true }, content });
    const output = path.join(f.artifacts, 'frame' + extension);
    const result = await f.call({ file: output });
    const receipt = receiptOf(result);
    assert.equal(receipt.error.stage, 'image');
    assert.equal(receipt.error.code, code);
    assert.equal(receipt.providerResponseReceived, true);
    assert.equal(result.value.text, f.response.text);
    savedValue(f, result);
    assert.equal(fs.existsSync(output), false);
    assert.equal(f.executions().length, 1);
  }
});

test('supported signature and extension variants preserve byte equality without claiming visual acceptance', async t => {
  for (const { mimeType, bytes, extension } of [
    { mimeType: 'image/png', bytes: pngBytes, extension: '.PNG' },
    { mimeType: 'image/jpeg', bytes: Buffer.from([255, 216, 255, 0]), extension: '.jpg' },
    { mimeType: 'image/jpeg', bytes: Buffer.from([255, 216, 255, 0]), extension: '.jpeg' },
    { mimeType: 'image/webp', bytes: Buffer.from('RIFF0000WEBP', 'ascii'), extension: '.WEBP' },
  ]) {
    // These are signature fixtures, not a visual decoder or gameplay proof.
    const f = fixture(t, { code: 0, text: 'Signature fixture', content: [{ type: 'image', mimeType, data: bytes.toString('base64') }] });
    const output = path.join(f.artifacts, 'typed' + extension);
    const result = await f.call({ file: output });
    const receipt = receiptOf(result, 'SAVED');
    assert.deepEqual(receipt.image, { mimeType, bytes: bytes.length, sha256: digest(bytes) });
    assert.equal(fs.readFileSync(output).equals(bytes), true);
    assert.equal(f.executions().length, 1);
  }
});

test('a details-write failure retains the response and creates no image file', async t => {
  const f = fixture(t);
  const occupied = path.join(f.root, '.nomera-shift', 'details');
  fs.writeFileSync(occupied, 'keep this fixture file');
  const result = await f.call();
  const receipt = receiptOf(result);
  assert.equal(receipt.error.stage, 'details');
  assert.equal(receipt.error.code, 'GAME_IMAGE_OUTPUT_DETAILS_FAILED');
  assert.equal(receipt.providerResponseReceived, true);
  assert.equal(receipt.detail, null);
  assert.equal(result.value.text, f.response.text);
  assert.deepEqual(result.content, [png()]);
  assert.equal(fs.existsSync(f.output), false);
  assert.equal(fs.readFileSync(occupied, 'utf8'), 'keep this fixture file');
  assert.equal(f.executions().length, 1);
});

test('an induced partial write keeps its file and full response without retrying capture', async t => {
  const f = fixture(t);
  const { result, targetOpenCount } = await withTargetHandle(f, {
    async writeFile(handle, bytes) {
      await handle.writeFile(bytes.subarray(0, 8));
      throw Object.assign(new Error('own-path partial-write fixture'), { code: 'EIO' });
    },
  }, () => f.call());
  const receipt = receiptOf(result, 'PARTIAL');
  assert.equal(receipt.error.stage, 'write');
  assert.equal(receipt.error.code, 'GAME_IMAGE_OUTPUT_WRITE_FAILED');
  assert.equal(receipt.error.cause, 'EIO');
  assert.equal(receipt.providerResponseReceived, true);
  assert.equal(fs.readFileSync(f.output).equals(pngBytes.subarray(0, 8)), true);
  assert.deepEqual(result.content, [png()]);
  savedValue(f, result);
  assert.equal(targetOpenCount, 1);
  assert.equal(f.executions().length, 1);
});

test('an induced readback mismatch leaves the complete file marked PARTIAL and does not retry', async t => {
  const f = fixture(t);
  const { result, targetOpenCount } = await withTargetHandle(f, {
    async read(handle, buffer, offset, length, position) {
      const result = await handle.read(buffer, offset, length, position);
      if (result.bytesRead > 0) buffer[offset] ^= 0xff;
      return result;
    },
  }, () => f.call());
  const receipt = receiptOf(result, 'PARTIAL');
  assert.equal(receipt.error.stage, 'write');
  assert.equal(receipt.error.code, 'GAME_IMAGE_OUTPUT_WRITE_FAILED');
  assert.equal(receipt.error.cause, 'GAME_IMAGE_OUTPUT_READBACK_FAILED');
  assert.equal(receipt.providerResponseReceived, true);
  assert.equal(fs.readFileSync(f.output).equals(pngBytes), true, 'the file is retained despite failed readback verification');
  assert.deepEqual(result.content, [png()]);
  savedValue(f, result);
  assert.equal(targetOpenCount, 1);
  assert.equal(f.executions().length, 1);
});

test('artifact-root revocation at the final awaited absence check prevents any provider request', async t => {
  const f = fixture(t);
  const original = fsp.lstat;
  let targetAbsenceChecks = 0;
  fsp.lstat = async function(file, ...args) {
    if (file !== f.output) return original.call(this, file, ...args);
    targetAbsenceChecks += 1;
    try {
      return await original.call(this, file, ...args);
    } catch (error) {
      // The first absence check belongs to prepareTarget. Revoke only while
      // the final pre-dispatch outputAbsent await is completing.
      if (error.code === 'ENOENT' && targetAbsenceChecks === 2) {
        f.profile.artifactRoots = ['outside'];
        f.save();
      }
      throw error;
    }
  };
  let result;
  try { result = await f.call(); }
  finally { fsp.lstat = original; }
  assert.equal(targetAbsenceChecks, 2);
  beforeDispatch(f, result, 'GAME_PROFILE_CHANGED');
  assert.equal(Object.hasOwn(result, 'value'), false);
  assert.equal(fs.existsSync(f.output), false);
  assert.deepEqual(fs.readdirSync(f.outside), []);
});
