import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { createToolboxGameProvider } from '../src/game-toolbox.mjs';
import { runGameCommand } from '../src/game.mjs';
import { runCLI } from '../src/cli.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const prelude = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  "const log=path.join(path.dirname(fileURLToPath(import.meta.url)),'..','calls.jsonl');",
  "const trace=value=>fs.appendFileSync(log,JSON.stringify(value)+'\\n');",
].join('\n');

function readerSource(mode = 'full') {
  return [
    "const fs=require('node:fs'),path=require('node:path');",
    "const trace=value=>fs.appendFileSync(path.join(__dirname,'..','calls.jsonl'),JSON.stringify(value)+'\\n');",
    "trace({event:'comparison-import'});",
    "function fail(config,at){if(config.failure?.at!==at)return;const e=new Error(config.failure.message??'PRIVATE_RUN_REPORT_ERROR');if(Object.hasOwn(config.failure,'code'))e.code=config.failure.code;throw e;}",
    "exports.execute=(left,right,config)=>{trace({event:'compare-execute',left,right});return config.comparison;};",
    "exports.render=result=>{trace({event:'compare-render'});return result.text;};",
    'let admittedReader;',
    ...(['full', 'make-only'].includes(mode) ? [
      'exports.makeReader=async config=>{',
      " trace({event:'make-reader',config});fail(config,'makeReader');await Promise.resolve();",
      ' admittedReader=Object.freeze({config});return admittedReader;',
      '};',
    ] : []),
    ...(['full', 'read-only'].includes(mode) ? [
      'exports.readRun=async(reader,run)=>{',
      " trace({event:'read-run',run,sameReader:reader===admittedReader,config:reader?.config});",
      " if(!reader||reader!==admittedReader)throw Object.assign(new Error('PRIVATE_WRONG_READER'),{code:'WRONG_FIXTURE_READER'});",
      " fail(reader.config,'readRun');await Promise.resolve();return reader.config.report;",
      '};',
    ] : []),
  ].join('\n');
}

function fixture(t, options = {}) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-run-report-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const packageRoot = path.join(root, 'package');
  fs.mkdirSync(packageRoot);
  const configFile = path.join(root, 'machine.json');
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const run = path.join(root, 'saved', 'explicit run.json');
  const report = {
    source: run, label: 'synthetic-only', format: 'lab-close-only',
    ready: null, peaks: {}, metric: 'recorded private bytes converted to MiB',
    fps: null, oom: null, kill: null, end: 'normal',
    conditions: { preset: null, scene: null, profile: null, cap: null, idle: null, fpsWindow: null, resolution: null },
    error: 'LATEST_METRICS_UNAVAILABLE', extra: { fixture: true, accepted: false },
  };
  let configuration = { revision: 'first-config', runCompare: { approvedScope: 'fixture-only' },
    report, comparison: { text: 'original comparison fixture\n', conditions: { comparable: false } },
    ...(options.config ?? {}) };
  const catalogue = [{ command: 'game-status', description: 'fixture status', properties: {}, required: [], writes: false }];
  if (options.conflict) catalogue.push({ command: 'game-run-report', description: 'conflicting fixture', properties: {}, required: [], writes: false });
  const sources = {
    'game-session.mjs': prelude + '\n' + [
      "export function executeGame(){trace({event:'native-execute'});throw new Error('PRIVATE_NATIVE_EXECUTION_FORBIDDEN');}",
    ].join('\n'),
    'game-session-args.mjs': 'export const GAME_TOOLS=' + JSON.stringify(catalogue) + ';\n' + [
      "export function parseGameArgs(command){if(command!=='game-status')throw new Error('PRIVATE_WRONG_GAME_PARSER');return {};}",
      "export function validateGameArgs(command,args){if(command!=='game-status')throw new Error('PRIVATE_WRONG_GAME_VALIDATOR');return args;}",
    ].join('\n'),
    'machine-config.mjs': prelude + '\n' +
      "export function loadMachine(file){trace({event:'load-config',file});return JSON.parse(fs.readFileSync(file,'utf8'));}",
    ...(options.includeCompare === false ? {} : { 'run-compare.cjs': readerSource(options.readerMode) }),
  };
  for (const [file, body] of Object.entries(sources)) fs.writeFileSync(path.join(packageRoot, file), body);
  const profile = {
    schemaVersion: 1, projectId: 'game-run-report-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] }, policy: {},
    game: { adapter: 'toolbox', operations: options.operations ?? ['run-report', 'compare'],
      toolbox: { root: packageRoot, configFile,
        ...(options.includeCompare === false ? {} : { compareModule: 'run-compare.cjs' }),
        sha256: Object.fromEntries(Object.entries(sources).map(([file, body]) => [file, digest(body)])) } },
  };
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(profile));
  save();
  fs.writeFileSync(configFile, JSON.stringify(configuration));
  const events = () => {
    const file = path.join(root, 'calls.jsonl');
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  };
  const calls = event => events().filter(value => value.event === event);
  const replaceConfig = value => {
    const staged = path.join(root, 'machine-next.json');
    fs.writeFileSync(staged, JSON.stringify(value), { flag: 'wx' });
    fs.renameSync(staged, configFile);
    configuration = structuredClone(value);
  };
  const noNativeOrTasks = () => {
    assert.equal(calls('native-execute').length, 0);
    assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false);
  };
  const noReader = () => {
    for (const name of ['load-config', 'make-reader', 'read-run']) assert.equal(calls(name).length, 0, name);
    noNativeOrTasks();
  };
  return { root, run, report, profile, configFile, save, events, calls, replaceConfig, noNativeOrTasks, noReader,
    get config() { return structuredClone(configuration); },
    cli(runValue = 'last', extra = []) {
      return runCLI(['game', 'run-report', '--project', root, '--run', runValue, ...extra], { env: {} });
    },
  };
}
function boundedJSON(result) {
  assert.ok(Buffer.byteLength(result.output) <= 2048, 'CLI output must fit 2048 UTF-8 bytes including its newline');
  return JSON.parse(result.output);
}
function noComparison(f) {
  assert.equal(f.calls('compare-execute').length, 0);
  assert.equal(f.calls('compare-render').length, 0);
  f.noNativeOrTasks();
}

test('run-report delegates last and absolute operands through one current reader, has actor-free capabilities and bounded help', async t => {
  const f = fixture(t);
  const capability = await runGameCommand(f.root, 'capabilities', { operation: 'run-report' });
  assert.equal(capability.exitCode, 0);
  const definition = capability.value.definitions;
  assert.equal(definition.operation, 'run-report');
  assert.equal(definition.writes, false);
  assert.deepEqual(definition.inputSchema.required, ['run']);
  assert.deepEqual(Object.keys(definition.inputSchema.properties), ['run']);
  assert.equal(definition.inputSchema.additionalProperties, false);
  f.noReader();

  const firstConfig = f.config;
  const first = await runGameCommand(f.root, 'run-report', { run: f.run });
  assert.equal(first.exitCode, 0);
  assert.equal(first.value.kind, 'game-result');
  assert.equal(first.value.operation, 'run-report');
  assert.equal(first.value.provider, 'toolbox');
  assert.equal(first.value.savedRunOnly, true);
  assert.equal(first.value.ok, true, 'reading a stored report does not verify its authored normal marker');
  assert.deepEqual(first.value.result, f.report);
  assert.deepEqual(first.content, []);
  assert.equal(typeof first.value.text, 'string');
  assert.ok(first.value.text.length > 0);

  const updated = { ...f.config, revision: 'second-config', runCompare: { approvedScope: 'changed-fixture-scope' },
    report: { ...f.report, ready: 0, peaks: { renderer: 0 }, fps: 0, oom: false, kill: false,
      conditions: { cap: 0, idle: false }, extra: { unknownField: ['retained', null, 0] } } };
  f.replaceConfig(updated);
  const provider = await createToolboxGameProvider(f.profile);
  assert.deepEqual(provider.parse('run-report', ['--run', 'last']), { run: 'last' });
  const second = await runGameCommand(f.root, 'run-report', { run: 'last' });
  assert.deepEqual(second.value.result, updated.report);
  assert.equal(second.value.text, first.value.text, 'the report text is a fixed qualifier, not a second metrics renderer');
  assert.deepEqual(f.calls('make-reader').map(value => value.config), [firstConfig, updated]);
  assert.deepEqual(f.calls('read-run').map(value => [value.run, value.sameReader]), [[f.run, true], ['last', true]]);
  assert.equal(fs.existsSync(f.run), false, 'the bridge leaves operand reads to the configured source reader');

  const { runCompare, ...revoked } = f.config;
  f.replaceConfig(revoked);
  await assert.rejects(runGameCommand(f.root, 'run-report', { run: 'last' }), { code: 'RUN_COMPARE_NOT_CONFIGURED' });
  assert.equal(f.calls('load-config').length, 3, 'atomic scope revocation is read before another reader is made');
  assert.equal(f.calls('make-reader').length, 2);
  assert.equal(f.calls('read-run').length, 2);

  const help = await runCLI(['game', 'help'], { cwd: os.tmpdir(), env: {} });
  assert.equal(help.exitCode, 0, help.output);
  const helpValue = boundedJSON(help);
  assert.ok(helpValue.operations.includes('run-report'));
  assert.ok(helpValue.usage.some(line => /game run-report\b/.test(line) && /--run\b/.test(line)));
  noComparison(f);
});

test('run-report is optional on compare-only packages and refuses missing pins, policy, conflicting catalogue and caller overrides before reading configuration', async t => {
  for (const options of [{ readerMode: 'none' }, { readerMode: 'make-only' }, { readerMode: 'read-only' }, { includeCompare: false }]) {
    const f = fixture(t, options);
    const provider = await createToolboxGameProvider(f.profile);
    assert.equal(provider.describe().some(value => value.operation === 'run-report'), false);
    await assert.rejects(runGameCommand(f.root, 'run-report', { run: 'last' }), error =>
      error.code === 'GAME_TOOLBOX_OPERATION_UNSUPPORTED' && error.details.providerCalled === false && error.details.retryOperation === false);
    await assert.rejects(provider.execute('run-report', { run: 'last' }), { code: 'GAME_TOOLBOX_OPERATION_UNSUPPORTED' });
    f.noReader();
    if (options.includeCompare !== false) {
      const compared = await runGameCommand(f.root, 'compare', { left: 'last', right: 'last' });
      assert.deepEqual(compared.value.result, f.config.comparison);
      assert.equal(compared.value.comparisonOnly, true);
      assert.equal(f.calls('compare-execute').length, 1);
      assert.equal(f.calls('compare-render').length, 1);
      assert.equal(f.calls('make-reader').length, 0);
      assert.equal(f.calls('read-run').length, 0);
    }
    f.noNativeOrTasks();
  }
  for (const [mode, code] of [['missing', 'GAME_TOOLBOX_PROFILE_INVALID'], ['mismatch', 'GAME_TOOLBOX_SHA256_MISMATCH']]) {
    const f = fixture(t);
    if (mode === 'missing') delete f.profile.game.toolbox.sha256['run-compare.cjs'];
    else f.profile.game.toolbox.sha256['run-compare.cjs'] = '0'.repeat(64);
    f.save();
    await assert.rejects(runGameCommand(f.root, 'run-report', { run: 'last' }), { code });
    assert.equal(f.calls('comparison-import').length, 0);
    f.noReader();
  }
  const conflict = fixture(t, { conflict: true });
  await assert.rejects(createToolboxGameProvider(conflict.profile), { code: 'GAME_TOOLBOX_CONTRACT_INVALID' });
  conflict.noReader();
  const disabled = fixture(t, { operations: ['compare'] });
  await assert.rejects(runGameCommand(disabled.root, 'run-report', { run: 'last' }), error =>
    error.code === 'GAME_OPERATION_NOT_ALLOWED' && error.details.providerCalled === false);
  assert.equal(disabled.calls('comparison-import').length, 0);
  disabled.noReader();

  const f = fixture(t);
  const provider = await createToolboxGameProvider(f.profile);
  for (const args of [
    {}, { run: '' }, { run: '   ' }, { run: 'LAST' }, { run: 'relative.json' }, { run: '@project/run.json' },
    { run: 'file:///tmp/run.json' }, { run: '//server/share/run.json' }, { run: 7 },
    { run: f.run, config: {} }, { run: 'last', actor: {} }, { run: 'last', agentId: '11111111-2222-4333-8444-555555555555' },
    { run: f.run + '\0' }, { run: path.join(f.root, 'saved') + path.sep + '..' + path.sep + 'run.json' },
    { run: path.parse(f.root).root + 'a'.repeat(2049) }, { run: path.parse(f.root).root + '◆'.repeat(1500) },
  ]) {
    assert.throws(() => provider.validate('run-report', args), { code: 'GAME_ARGUMENTS_INVALID' });
    await assert.rejects(provider.execute('run-report', args), { code: 'GAME_ARGUMENTS_INVALID' });
  }
  for (const argv of [[], ['--run'], ['--run', 'last', '--run', f.run], ['--left', f.run], ['--run', 'last', '--config', f.configFile]]) {
    assert.throws(() => provider.parse('run-report', argv), { code: 'GAME_ARGUMENTS_INVALID' });
  }
  const duplicate = await f.cli('last', ['--run', f.run]);
  assert.equal(boundedJSON(duplicate).error.code, 'ARGUMENT_INVALID');
  for (const extra of [['--config', f.configFile], ['--root', f.root], ['--left', f.run]]) {
    const refused = await f.cli('last', extra);
    assert.equal(refused.exitCode, 1);
    assert.equal(boundedJSON(refused).error.code, 'GAME_ARGUMENTS_INVALID');
  }
  f.noReader();
  noComparison(f);
});

test('run-report preserves typed reader refusals, keeps private failures private and never retries a failed or invalid report', async t => {
  const cases = [
    [{ at: 'makeReader', code: 'PATH_DENIED' }, 'PATH_DENIED'],
    [{ at: 'readRun', code: 'RUN_NOT_FINISHED' }, 'RUN_NOT_FINISHED'],
    [{ at: 'readRun', code: 'LATEST_CLOSE_TIME_UNVERIFIED' }, 'LATEST_CLOSE_TIME_UNVERIFIED'],
    [{ at: 'readRun', message: 'PATH_DENIED' }, 'GAME_PROVIDER_FAILED'],
    [{ at: 'readRun', code: 'PRIVATE\nINVALID', message: 'PRIVATE_RUN_REPORT_ERROR' }, 'GAME_PROVIDER_FAILED'],
  ];
  for (const [failure, expected] of cases) {
    const f = fixture(t, { config: { failure } });
    const cli = await f.cli();
    assert.equal(cli.exitCode, 1);
    const value = boundedJSON(cli);
    assert.equal(value.error.code, expected);
    assert.equal(value.providerCalled, true);
    assert.equal(value.retryOperation, false);
    assert.equal(value.operationOutcome, 'unavailable');
    assert.equal(cli.output.includes('PRIVATE'), false);
    if (!Object.hasOwn(failure, 'code')) assert.equal(cli.output.includes(failure.message), false);
    assert.equal(f.calls('load-config').length, 1);
    assert.equal(f.calls('make-reader').length, 1);
    assert.equal(f.calls('read-run').length, failure.at === 'makeReader' ? 0 : 1);
    noComparison(f);
  }
  for (const report of [null, [], 'PRIVATE_INVALID_REPORT']) {
    const f = fixture(t, { config: { report } });
    const cli = await f.cli();
    const value = boundedJSON(cli);
    assert.equal(cli.exitCode, 1);
    assert.equal(value.error.code, 'GAME_TOOLBOX_RESPONSE_INVALID');
    assert.equal(value.providerCalled, true);
    assert.equal(value.retryOperation, false);
    assert.equal(value.operationOutcome, 'unavailable');
    assert.equal(cli.output.includes('PRIVATE'), false);
    assert.equal(f.calls('make-reader').length, 1);
    assert.equal(f.calls('read-run').length, 1);
    noComparison(f);
  }
});

test('run-report keeps whole short results and a required whole-report pointer with lossless UTF-8 detail pagination', async t => {
  const f = fixture(t);
  const short = await f.cli(f.run);
  assert.equal(short.exitCode, 0, short.output);
  const shortValue = boundedJSON(short);
  assert.equal(shortValue.savedRunOnly, true);
  assert.equal(shortValue.shortened, undefined);
  assert.deepEqual(shortValue.result, f.report);
  const longReport = { ...f.report, ready: 0, peaks: { renderer: 0 }, fps: null, oom: false, kill: false,
    closedUTC: '2026-01-02T03:04:05.000Z',
    source: 'C:/synthetic/' + '◆'.repeat(700), label: 'Ø'.repeat(900),
    conditions: { scene: '◆'.repeat(900), cap: 0, idle: false, fpsWindow: null },
    extra: { accepted: false, unknown: ['🙂'.repeat(600), null, 0, false], units: 'MiB', zero: 0 } };
  f.replaceConfig({ ...f.config, report: longReport });
  const cli = await f.cli();
  assert.equal(cli.exitCode, 0, cli.output);
  const brief = boundedJSON(cli);
  assert.equal(brief.savedRunOnly, true);
  assert.equal(brief.shortened, true);
  assert.match(brief.detail, /^details:[a-f0-9-]{36}$/);
  assert.deepEqual(brief.report, { detailRef: brief.detail, jsonPointer: '/result' });
  if (typeof brief.text === 'string') assert.equal(brief.text, shortValue.text);
  else assert.deepEqual(brief.text, { detailRef: brief.detail, jsonPointer: '/text' });
  const allowedSummary = new Set(['format', 'ready', 'metric', 'peaks', 'fps', 'oom', 'kill', 'end', 'closedUTC', 'conditions', 'error', 'source', 'label']);
  if (brief.summary !== undefined) for (const [key, value] of Object.entries(brief.summary)) {
    assert.ok(allowedSummary.has(key));
    assert.deepEqual(value, longReport[key], 'an inline summary field must remain whole, including null and zero');
  }
  const chunks = [];
  let offset = 0;
  let pages = 0;
  while (offset !== null) {
    assert.ok(++pages <= 100, 'detail continuation must make bounded progress');
    const page = await runCLI(['game', 'details', brief.detail, '--project', f.root, '--offset', String(offset)], { env: {} });
    assert.equal(page.exitCode, 0, page.output);
    const value = boundedJSON(page);
    assert.equal(value.offset, offset);
    chunks.push(value.chunk);
    assert.ok(value.nextOffset === null || value.nextOffset > offset);
    offset = value.nextOffset;
  }
  const restored = JSON.parse(chunks.join(''));
  assert.equal(restored.savedRunOnly, true);
  assert.equal(restored.text, shortValue.text);
  assert.deepEqual(restored.result, longReport);
  assert.equal(f.calls('load-config').length, 2);
  assert.equal(f.calls('make-reader').length, 2);
  assert.equal(f.calls('read-run').length, 2, 'reading stored details never asks the source reader again');
  noComparison(f);
});
