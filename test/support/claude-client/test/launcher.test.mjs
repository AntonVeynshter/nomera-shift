import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { launch, loadConfiguration, buildArgv, captureOnce, childEnvironment, EXPECTED_VERSION, IO_TOOLS } from '../src/launcher.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-launcher-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, 'model'); const observerRoot = path.join(root, 'observer'); fs.mkdirSync(cwd); fs.mkdirSync(observerRoot);
  const files = { cliPath: 'fake-claude.exe', starterPath: 'starter.txt', mcpConfigPath: 'mcp.json', settingsPath: 'settings.json', gitBashPath: 'fake-bash.exe' };
  for (const key of Object.keys(files)) files[key] = path.join(root, files[key]);
  const gateway = path.join(root, 'gateway.mjs'); fs.writeFileSync(gateway, '// Never executed synthetic gateway.\n');
  fs.writeFileSync(files.cliPath, 'Never executed synthetic native client.'); fs.writeFileSync(files.gitBashPath, 'Never executed synthetic Bash.');
  fs.writeFileSync(files.starterPath, 'Exact launch text.\nNo additional prompts.');
  fs.writeFileSync(files.mcpConfigPath, JSON.stringify({ mcpServers: { measure: { command: process.execPath, args: [gateway] } } }));
  fs.writeFileSync(files.settingsPath, JSON.stringify({ disableAllHooks: true }));
  const pinPaths = [files.cliPath, files.starterPath, files.mcpConfigPath, files.settingsPath, process.execPath, gateway];
  const config = { ...files, cwd, observerRoot, phase: 'before', runId: 'fixture-' + randomUUID(), expectedVersion: EXPECTED_VERSION,
    model: 'claude-test-pinned', maxDurationMs: 1000, maxStdoutBytes: 8192, maxStderrBytes: 1024, maxTurns: 8,
    pins: pinPaths.map(file => ({ path: file, sha256: digest(fs.readFileSync(file)) })) };
  const configPath = path.join(root, 'private-config.json'); const save = () => fs.writeFileSync(configPath, JSON.stringify(config)); save();
  return { root, config, configPath, save, runDir: path.join(observerRoot, config.runId) };
}
const captureResult = extra => ({ startedAt: new Date().toISOString(), elapsedMs: 1, exitCode: 0, signal: null, stopCode: null,
  spawnObserved: true, childPid: 123, terminationConfirmed: true, stdoutBytes: 0, stderrBytes: 0, ...extra });
function fakeCapture(f, calls, { auth = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty' }, transformInit, invokedName } = {}) {
  return async options => {
    calls.push(options);
    if (options.argv[0] === '--version') return captureResult({ stdout: Buffer.from(EXPECTED_VERSION + '\n') });
    if (options.argv[0] === '--restricted') return captureResult({ stdout: Buffer.from(JSON.stringify(auth)) });
    assert.deepEqual(options.input, fs.readFileSync(f.config.starterPath));
    const sessionId = options.argv[options.argv.indexOf('--session-id') + 1];
    let init = { type: 'system', subtype: 'init', session_id: sessionId, model: f.config.model ?? 'claude-calibration-actual',
      tools: [...IO_TOOLS, 'EndConversation'], claude_code_version: '2.1.337', mcp_servers: [{ name: 'measure', status: 'connected' }] };
    if (transformInit) init = transformInit(init);
    const events = [init, { type: 'assistant', session_id: sessionId, message: { model: init.model,
      content: [{ type: 'tool_use', id: 'tool1', name: invokedName ?? IO_TOOLS[0], input: {} }] } },
    { type: 'user', session_id: sessionId, message: { content: [{ type: 'tool_result', tool_use_id: 'tool1', content: 'fixture only' }] } },
    { type: 'result', uuid: randomUUID(), subtype: 'success', is_error: false, session_id: sessionId, usage: { input_tokens: 1, output_tokens: 1 } }];
    let bytes = 0;
    for (const event of events) {
      const buffer = Buffer.from(JSON.stringify(event) + '\n'); bytes += buffer.length;
      const stopCode = options.onStdout(buffer, { receivedAt: '2026-01-02T03:04:05.000Z', elapsedMs: 5 });
      if (stopCode) return captureResult({ stopCode, stdoutBytes: bytes });
    }
    options.onStderr(Buffer.from('synthetic private diagnostic\n'));
    return captureResult({ stdoutBytes: bytes });
  };
}

test('check validates pins without native calls; argv array preserves the empty tools argument', async t => {
  const f = fixture(t); let called = false;
  const result = await launch(f.configPath, { env: {}, capture: () => { called = true; throw Error('should not execute'); } });
  assert.equal(result.code, 'CHECK_READY_NO_NATIVE_CALLS'); assert.equal(called, false); assert.equal(fs.existsSync(f.runDir), false);
  const config = loadConfiguration(f.configPath, { env: {} }); const argv = buildArgv(config, randomUUID());
  assert.equal(argv[argv.indexOf('--tools') + 1], ''); assert.equal(argv.includes('--bare'), false); assert.equal(argv.includes('--resume'), false);
  const actual = await captureOnce({ executable: process.execPath, argv: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', ...argv],
    cwd: f.root, env: {}, maxDurationMs: 3000, maxStdoutBytes: 8192, maxStderrBytes: 1024, collectStdout: true });
  assert.equal(actual.exitCode, 0); assert.deepEqual(JSON.parse(actual.stdout), argv);
  const env = childEnvironment(config, { claude_code_git_bash_path: 'wrong', SAFE_FIXTURE: 'unchanged' });
  assert.equal(env.CLAUDE_CODE_GIT_BASH_PATH, f.config.gitBashPath); assert.equal(Object.hasOwn(env, 'claude_code_git_bash_path'), false); assert.equal(env.SAFE_FIXTURE, 'unchanged');
});

test('pin mismatch, explicit provider env, runtime injection and duplicate directory refuse before native execution', async t => {
  const f = fixture(t); const never = () => { throw Error('native call forbidden'); };
  assert.equal((await launch(f.configPath, { run: true, env: { ANTHROPIC_API_KEY: '' }, capture: never })).code, 'API_OR_PROVIDER_ENV_PRESENT');
  assert.equal((await launch(f.configPath, { run: true, env: { NODE_OPTIONS: '--require secret' }, capture: never })).code, 'RUNTIME_INTEGRITY_ENV_PRESENT');
  fs.mkdirSync(f.runDir); fs.writeFileSync(path.join(f.runDir, 'existing.txt'), 'preserve');
  assert.equal((await launch(f.configPath, { run: true, env: {}, capture: never })).code, 'RUN_DIRECTORY_EXISTS');
  assert.equal(fs.readFileSync(path.join(f.runDir, 'existing.txt'), 'utf8'), 'preserve');
  fs.rmSync(f.runDir, { recursive: true }); fs.appendFileSync(f.config.cliPath, ' changed');
  assert.equal((await launch(f.configPath, { run: true, env: {}, capture: never })).code, 'PIN_MISMATCH');
  assert.equal(fs.existsSync(f.runDir), false);
});

test('blocked auth records only the projection and never launches a model or persists raw auth', async t => {
  const f = fixture(t); const calls = []; const secret = 'fixture_sensitive_auth_value_12345';
  const result = await launch(f.configPath, { run: true, env: {}, capture: fakeCapture(f, calls, { auth: { loggedIn: false, authMethod: 'none', email: secret, token: secret } }) });
  assert.equal(result.code, 'AUTH_PERSONAL_LOGIN_REQUIRED'); assert.equal(calls.length, 2); assert.equal(result.modelInvocationCount, 0);
  assert.deepEqual(calls[0].argv, ['--version']); assert.deepEqual(calls[1].argv, ['--restricted', 'auth', 'status']);
  const manifest = fs.readFileSync(result.manifestPath, 'utf8'); const receipt = fs.readFileSync(result.resultPath, 'utf8');
  assert.equal((manifest + receipt).includes(secret), false); assert.equal(fs.existsSync(path.join(f.runDir, 'events.jsonl')), false);
  assert.equal(JSON.parse(receipt).auth.authMethod, 'none');
});

test('synthetic authorized capture starts one fresh CLI, passes exact stdin, writes wrappers and refuses replay', async t => {
  const f = fixture(t); const calls = [];
  const result = await launch(f.configPath, { run: true, env: {}, capture: fakeCapture(f, calls) });
  assert.equal(result.code, 'CAPTURED_ANALYSIS_REQUIRED'); assert.equal(calls.length, 3); assert.equal(result.modelInvocationCount, 1);
  assert.equal(calls[2].argv[calls[2].argv.indexOf('--tools') + 1], '');
  const wrappers = fs.readFileSync(result.eventsPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(wrappers.length, 4); assert.deepEqual(Object.keys(wrappers[0]).sort(), ['elapsedMs', 'event', 'receivedAt']);
  const manifest = JSON.parse(fs.readFileSync(result.manifestPath)); assert.equal(wrappers[0].event.session_id, manifest.sessionId);
  const before = fs.readFileSync(result.resultPath); const duplicate = await launch(f.configPath, { run: true, env: {}, capture: fakeCapture(f, calls) });
  assert.equal(duplicate.code, 'RUN_DIRECTORY_EXISTS'); assert.equal(calls.length, 3); assert.deepEqual(fs.readFileSync(result.resultPath), before);
});

test('observed extra advertised/invoked tool and model mismatch invalidate the one synthetic capture', async t => {
  for (const [options, expected] of [
    [{ transformInit: init => ({ ...init, tools: [...init.tools, 'Bash'] }) }, 'INIT_TOOL_SURFACE_MISMATCH'],
    [{ invokedName: 'Read' }, 'UNEXPECTED_INVOKED_TOOL'],
    [{ transformInit: init => ({ ...init, model: 'claude-other-model' }) }, 'INIT_MODEL_MISMATCH'],
  ]) {
    const f = fixture(t); const calls = []; const result = await launch(f.configPath, { run: true, env: {}, capture: fakeCapture(f, calls, options) });
    assert.equal(result.code, expected); assert.equal(result.ok, false); assert.equal(calls.length, 3);
  }
});

test('actual local synthetic child is terminated on stdout overflow, stderr overflow and timeout', async t => {
  const f = fixture(t);
  for (const [script, expected] of [
    ['process.stdout.write("x".repeat(4096));setInterval(()=>{},1000)', 'STDOUT_LIMIT_EXCEEDED'],
    ['process.stderr.write("x".repeat(4096));setInterval(()=>{},1000)', 'STDERR_LIMIT_EXCEEDED'],
    ['setInterval(()=>{},1000)', 'CHILD_TIMEOUT'],
  ]) {
    const result = await captureOnce({ executable: process.execPath, argv: ['-e', script], cwd: f.root, env: {}, maxDurationMs: 150,
      maxStdoutBytes: 128, maxStderrBytes: 128, collectStdout: true }, { killGraceMs: 20, closeGraceMs: 500 });
    assert.equal(result.stopCode, expected); assert.equal(result.terminationConfirmed, true); assert.ok(result.stdout.length <= 128);
  }
});

test('observer inside model cwd, unpinned gateway and missing measured model are rejected', async t => {
  const f = fixture(t); f.config.observerRoot = f.config.cwd; f.save();
  assert.equal((await launch(f.configPath, { env: {} })).code, 'OBSERVER_INSIDE_MODEL_CWD');
  f.config.observerRoot = path.join(f.root, 'observer'); f.config.model = null; f.save();
  assert.equal((await launch(f.configPath, { env: {} })).code, 'MEASURED_MODEL_PIN_REQUIRED');
  f.config.phase = 'calibration'; f.save(); assert.equal((await launch(f.configPath, { env: {} })).ok, true);
  f.config.pins = f.config.pins.filter(pin => !pin.path.endsWith('gateway.mjs')); f.config.pins.push({ path: f.config.gitBashPath, sha256: digest(fs.readFileSync(f.config.gitBashPath)) }); f.save();
  assert.equal((await launch(f.configPath, { env: {} })).code, 'REQUIRED_PIN_MISSING');
});

test('stdout and stderr stream errors terminate the owned fake child without leaking raw errors', async () => {
  for (const stream of ['stdout', 'stderr']) {
    let kills = 0;
    const spawn = () => {
      const child = new EventEmitter(); child.pid = 456;
      for (const name of ['stdin', 'stdout', 'stderr']) { child[name] = new EventEmitter(); child[name].destroy = () => {}; }
      child.stdin.end = () => {}; child.unref = () => {};
      child.kill = () => { kills += 1; queueMicrotask(() => child.emit('close', null, 'SIGTERM')); return true; };
      queueMicrotask(() => { child.emit('spawn'); child[stream].emit('error', new Error('fixture raw confidential error')); });
      return child;
    };
    const result = await captureOnce({ executable: 'fixture-only', argv: [], cwd: '/', env: {}, maxDurationMs: 1000,
      maxStdoutBytes: 1024, maxStderrBytes: 1024 }, { spawn, killGraceMs: 10, closeGraceMs: 100 });
    assert.equal(result.stopCode, stream === 'stdout' ? 'STDOUT_STREAM_ERROR' : 'STDERR_STREAM_ERROR');
    assert.equal(kills, 1); assert.equal(result.terminationConfirmed, true);
    assert.equal(JSON.stringify(result).includes('confidential'), false);
  }
});

test('terminal receipt write failure returns non-success and preserves existing evidence', async t => {
  const f = fixture(t); const calls = []; const delegate = fakeCapture(f, calls); const sentinel = 'preserve existing private file';
  const capture = async options => {
    const result = await delegate(options);
    if (options.argv[0] === '--session-id') fs.writeFileSync(path.join(f.runDir, 'result.json'), sentinel, { flag: 'wx' });
    return result;
  };
  const result = await launch(f.configPath, { run: true, env: {}, capture });
  assert.equal(result.ok, false); assert.equal(result.code, 'TERMINAL_RECEIPT_WRITE_FAILED');
  assert.equal(result.captureCode, 'CAPTURED_ANALYSIS_REQUIRED'); assert.equal(result.receiptWritten, false);
  assert.equal(result.modelInvocationCount, 1); assert.equal(fs.existsSync(result.manifestPath), true);
  assert.equal(fs.readFileSync(path.join(f.runDir, 'result.json'), 'utf8'), sentinel);
});
