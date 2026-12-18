import fs from 'node:fs';
import path from 'node:path';
import { spawn as nativeSpawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';

export const EXPECTED_VERSION = '2.1.337 (Claude Code)';
export const EXPECTED_INIT_VERSION = '2.1.337';
export const IO_TOOLS = Object.freeze(['mcp__measure__execute', 'mcp__measure__page']);
export const AUTH_ENV_BLOCK = Object.freeze([
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
]);
const RUNTIME_ENV_BLOCK = new Set(['NODE_OPTIONS', 'NODE_PATH']);
const SAFE_AUTH_METHODS = new Set(['none', 'claude.ai', 'oauth_token', 'api_key', 'api_key_helper', 'third_party']);
const TOOLS = new Set([...IO_TOOLS, 'EndConversation']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODEL = /^claude-[a-z0-9][a-z0-9._:-]{1,100}$/i;
const JSON_LIMIT = 1024 * 1024;
const PIN_MAX_BYTES = 2 ** 32;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = value => createHash('sha256').update(value).digest('hex');

export class LauncherError extends Error {
  constructor(code) { super(code); this.name = 'LauncherError'; this.code = code; }
}
const requireValue = (condition, code) => { if (!condition) throw new LauncherError(code); };
function exists(file) { try { fs.lstatSync(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } }
function within(root, candidate) { const relative = path.relative(root, candidate); return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative)); }
function filePath(value, directory = false) {
  requireValue(typeof value === 'string' && path.isAbsolute(value), 'ABSOLUTE_PATH_REQUIRED');
  const stat = fs.lstatSync(value);
  requireValue(!stat.isSymbolicLink() && (directory ? stat.isDirectory() : stat.isFile()), 'PATH_NOT_PLAIN');
  return fs.realpathSync.native(value);
}
function readBounded(file, limit) {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const before = fs.fstatSync(descriptor, { bigint: true });
    requireValue(before.isFile() && before.size <= BigInt(limit), 'FILE_SIZE_INVALID');
    const data = Buffer.alloc(Number(before.size) + 1); let used = 0;
    while (used < data.length) { const count = fs.readSync(descriptor, data, used, data.length - used, null); if (!count) break; used += count; }
    const after = fs.fstatSync(descriptor, { bigint: true });
    requireValue(before.ino === after.ino && before.dev === after.dev && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs && BigInt(used) === before.size, 'FILE_CHANGED');
    return data.subarray(0, used);
  } finally { fs.closeSync(descriptor); }
}
function parseJSON(data) {
  try { const result = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)); requireValue(object(result), 'JSON_NOT_OBJECT'); return result; }
  catch (error) { if (error instanceof LauncherError) throw error; throw new LauncherError('JSON_INVALID'); }
}
export function hashPinnedFile(file) {
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  const digest = createHash('sha256'); const chunk = Buffer.allocUnsafe(1024 * 1024); let total = 0;
  try {
    const before = fs.fstatSync(descriptor, { bigint: true });
    requireValue(before.isFile() && before.size <= BigInt(PIN_MAX_BYTES), 'PIN_FILE_INVALID');
    for (;;) { const size = fs.readSync(descriptor, chunk, 0, chunk.length, null); if (!size) break; total += size; requireValue(total <= PIN_MAX_BYTES, 'PIN_FILE_INVALID'); digest.update(chunk.subarray(0, size)); }
    const after = fs.fstatSync(descriptor, { bigint: true });
    requireValue(before.dev === after.dev && before.ino === after.ino && before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs && BigInt(total) === after.size, 'PIN_FILE_CHANGED');
    return { path: file, sha256: digest.digest('hex'), bytes: total };
  } finally { fs.closeSync(descriptor); }
}
export function checkEnvironment(env) {
  const keys = Object.keys(env).map(key => key.toUpperCase());
  requireValue(!keys.some(key => AUTH_ENV_BLOCK.includes(key)), 'API_OR_PROVIDER_ENV_PRESENT');
  requireValue(!keys.some(key => RUNTIME_ENV_BLOCK.has(key)), 'RUNTIME_INTEGRITY_ENV_PRESENT');
}
function boundedInteger(value, minimum, maximum, code) { requireValue(Number.isSafeInteger(value) && value >= minimum && value <= maximum, code); return value; }
function noGitAncestor(directory) {
  for (let current = directory;;) { requireValue(!exists(path.join(current, '.git')), 'OBSERVER_INSIDE_GIT_WORKTREE'); const parent = path.dirname(current); if (parent === current) break; current = parent; }
}
export function loadConfiguration(configPath, { env = process.env } = {}) {
  checkEnvironment(env);
  const actualConfigPath = filePath(configPath);
  const rawConfig = readBounded(actualConfigPath, JSON_LIMIT); const raw = parseJSON(rawConfig);
  requireValue(raw.expectedVersion === EXPECTED_VERSION, 'EXPECTED_VERSION_INVALID');
  requireValue(['calibration', 'before', 'after'].includes(raw.phase), 'PHASE_INVALID');
  requireValue(typeof raw.runId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(raw.runId) && !/[. ]$/.test(raw.runId), 'RUN_ID_INVALID');
  requireValue(raw.model === null || (typeof raw.model === 'string' && MODEL.test(raw.model)), 'MODEL_PIN_INVALID');
  requireValue(raw.phase === 'calibration' || raw.model !== null, 'MEASURED_MODEL_PIN_REQUIRED');
  const config = { configPath: actualConfigPath, configSha256: sha256(rawConfig), expectedVersion: raw.expectedVersion,
    phase: raw.phase, runId: raw.runId, model: raw.model,
    maxDurationMs: boundedInteger(raw.maxDurationMs ?? 1800000, 1000, 7200000, 'DURATION_INVALID'),
    maxStdoutBytes: boundedInteger(raw.maxStdoutBytes, 1024, 64 * 1024 * 1024, 'STDOUT_LIMIT_INVALID'),
    maxStderrBytes: boundedInteger(raw.maxStderrBytes, 1024, 8 * 1024 * 1024, 'STDERR_LIMIT_INVALID'),
    maxTurns: boundedInteger(raw.maxTurns, 1, 1000, 'MAX_TURNS_INVALID') };
  for (const key of ['cliPath', 'starterPath', 'mcpConfigPath', 'settingsPath', 'gitBashPath']) config[key] = filePath(raw[key]);
  config.cwd = filePath(raw.cwd, true); config.observerRoot = filePath(raw.observerRoot, true);
  requireValue(!within(config.cwd, config.observerRoot), 'OBSERVER_INSIDE_MODEL_CWD'); noGitAncestor(config.observerRoot);
  config.runDir = path.join(config.observerRoot, config.runId);
  requireValue(!exists(config.runDir), 'RUN_DIRECTORY_EXISTS');
  requireValue(Array.isArray(raw.pins) && raw.pins.length >= 6 && raw.pins.length <= 64, 'PINS_INVALID');
  const wanted = new Map();
  for (const pin of raw.pins) {
    requireValue(object(pin) && /^[a-f0-9]{64}$/i.test(pin.sha256), 'PIN_INVALID');
    const location = filePath(pin.path); requireValue(!wanted.has(location), 'DUPLICATE_PIN'); wanted.set(location, pin.sha256.toLowerCase());
  }
  const mcpBytes = readBounded(config.mcpConfigPath, JSON_LIMIT);
  requireValue(sha256(mcpBytes) === wanted.get(config.mcpConfigPath), 'MCP_PROFILE_PIN_MISMATCH');
  const mcp = parseJSON(mcpBytes);
  requireValue(object(mcp.mcpServers) && Object.keys(mcp.mcpServers).length === 1 && object(mcp.mcpServers.measure), 'MCP_PROFILE_INVALID');
  const measure = mcp.mcpServers.measure;
  requireValue(measure.type === undefined || measure.type === 'stdio', 'MCP_TRANSPORT_INVALID');
  requireValue(Array.isArray(measure.args) && measure.args.length >= 1 && measure.args.every(value => typeof value === 'string'), 'MCP_ARGUMENTS_INVALID');
  const runtime = filePath(measure.command); const gateway = filePath(measure.args[0]);
  requireValue(/\.m?js$/i.test(gateway), 'GATEWAY_SCRIPT_REQUIRED');
  if (measure.env !== undefined) { requireValue(object(measure.env), 'MCP_ENV_INVALID'); checkEnvironment(measure.env); }
  const settingsBytes = readBounded(config.settingsPath, JSON_LIMIT);
  requireValue(sha256(settingsBytes) === wanted.get(config.settingsPath), 'SETTINGS_PIN_MISMATCH');
  const settings = parseJSON(settingsBytes);
  if (settings.env !== undefined) { requireValue(object(settings.env), 'SETTINGS_ENV_INVALID'); checkEnvironment(settings.env); }
  requireValue(settings.apiKeyHelper === undefined, 'SETTINGS_API_KEY_HELPER_PRESENT');
  const required = new Set([config.cliPath, config.starterPath, config.mcpConfigPath, config.settingsPath, filePath(process.execPath), runtime, gateway]);
  for (const argument of measure.args.slice(1)) if (path.isAbsolute(argument) && exists(argument) && fs.statSync(argument).isFile()) required.add(filePath(argument));
  for (const location of required) requireValue(wanted.has(location), 'REQUIRED_PIN_MISSING');
  config.pins = [...wanted].map(([location, expected]) => { const actual = hashPinnedFile(location); requireValue(actual.sha256 === expected, 'PIN_MISMATCH'); return actual; });
  config.gatewayPath = gateway; config.gatewayRuntimePath = runtime;
  config.starterBytes = readBounded(config.starterPath, 1024 * 1024);
  requireValue(config.starterBytes.length > 0 && sha256(config.starterBytes) === wanted.get(config.starterPath), 'STARTER_CHANGED');
  return config;
}
export function childEnvironment(config, env) {
  checkEnvironment(env);
  const fixed = { DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_CLAUDE_MDS: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_ATTACHMENTS: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    ENABLE_TOOL_SEARCH: 'false', CLAUDE_CODE_GIT_BASH_PATH: config.gitBashPath };
  // Windows treats environment names case-insensitively. Replace only the
  // explicitly authorized per-child controls, without touching the parent env.
  const copied = Object.fromEntries(Object.entries(env).filter(([key]) => !Object.hasOwn(fixed, key.toUpperCase())));
  return { ...copied, ...fixed };
}
export function buildArgv(config, sessionId) {
  requireValue(UUID.test(sessionId), 'SESSION_ID_INVALID');
  return ['--session-id', sessionId, '-p', '--restricted', '--tools', '', '--strict-mcp-config', '--mcp-config', config.mcpConfigPath,
    '--disable-slash-commands', '--no-session-persistence', '--settings', config.settingsPath, '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none', '--allowedTools', ...IO_TOOLS, '--output-format', 'stream-json', '--verbose',
    '--max-turns', String(config.maxTurns), ...(config.model === null ? [] : ['--model', config.model])];
}

/** At most one child per call. Injection is for local synthetic tests only. */
export function captureOnce({ executable, argv, cwd, env, input = null, maxDurationMs, maxStdoutBytes, maxStderrBytes,
  collectStdout = false, onStdout, onStderr }, { spawn = nativeSpawn, killGraceMs = 2000, closeGraceMs = 5000 } = {}) {
  return new Promise(resolve => {
    const started = process.hrtime.bigint(); const startedAt = new Date().toISOString();
    let child; let done = false; let stopCode = null; let timeout; let hardKill; let abandon;
    let stdoutBytes = 0; let stderrBytes = 0; let spawnObserved = false; let childPid = null;
    const stdout = []; const elapsedMs = () => Number(process.hrtime.bigint() - started) / 1e6;
    const finish = (exitCode, signal, terminationConfirmed) => {
      if (done) return; done = true; clearTimeout(timeout); clearTimeout(hardKill); clearTimeout(abandon);
      resolve({ startedAt, elapsedMs: elapsedMs(), exitCode, signal, stopCode, spawnObserved, childPid, terminationConfirmed,
        stdoutBytes, stderrBytes, ...(collectStdout ? { stdout: Buffer.concat(stdout) } : {}) });
    };
    const stop = code => {
      if (done || stopCode) return; stopCode = code;
      try { child?.kill('SIGTERM'); } catch {}
      hardKill = setTimeout(() => { try { child?.kill('SIGKILL'); } catch {} }, killGraceMs);
      abandon = setTimeout(() => { child?.stdout?.destroy(); child?.stderr?.destroy(); child?.stdin?.destroy(); child?.unref(); finish(null, null, false); }, closeGraceMs);
    };
    try { child = spawn(executable, argv, { cwd, env, shell: false, windowsHide: true, windowsVerbatimArguments: false, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch { stopCode = 'CHILD_SPAWN_FAILED'; finish(null, null, true); return; }
    child.once('spawn', () => { spawnObserved = true; childPid = child.pid ?? null; });
    child.on('error', () => {
      if (spawnObserved) stop('CHILD_PROCESS_ERROR');
      else { stopCode ||= 'CHILD_SPAWN_FAILED'; finish(null, null, true); }
    });
    child.once('close', (code, signal) => finish(code, signal, true));
    child.stdout.on('data', chunk => {
      if (done || stopCode) return; stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdoutBytes) { stop('STDOUT_LIMIT_EXCEEDED'); return; }
      if (collectStdout) stdout.push(Buffer.from(chunk));
      try { const reason = onStdout?.(chunk, { receivedAt: new Date().toISOString(), elapsedMs: elapsedMs() }); if (reason) stop(reason); }
      catch { stop('STDOUT_CAPTURE_FAILED'); }
    });
    child.stderr.on('data', chunk => {
      if (done || stopCode) return; stderrBytes += chunk.length;
      if (stderrBytes > maxStderrBytes) { stop('STDERR_LIMIT_EXCEEDED'); return; }
      try { onStderr?.(chunk); } catch { stop('STDERR_CAPTURE_FAILED'); }
    });
    child.stdout.on('error', () => stop('STDOUT_STREAM_ERROR'));
    child.stderr.on('error', () => stop('STDERR_STREAM_ERROR'));
    child.stdin.on('error', () => stop('STARTER_DELIVERY_FAILED'));
    timeout = setTimeout(() => stop('CHILD_TIMEOUT'), maxDurationMs);
    try { child.stdin.end(input ?? undefined); } catch { stop('STARTER_DELIVERY_FAILED'); }
  });
}

export function projectAuth(result) {
  const projected = { loggedIn: null, authMethod: null, exitCode: result.exitCode };
  if (result.stopCode || !result.terminationConfirmed) return { ...projected, allowed: false, code: 'AUTH_PREFLIGHT_FAILED' };
  let value;
  try { value = parseJSON(result.stdout); } catch { return { ...projected, allowed: false, code: 'AUTH_RESPONSE_INVALID' }; }
  projected.loggedIn = typeof value.loggedIn === 'boolean' ? value.loggedIn : null;
  projected.authMethod = SAFE_AUTH_METHODS.has(value.authMethod) ? value.authMethod : null;
  const allowed = result.exitCode === 0 && projected.loggedIn === true && projected.authMethod === 'claude.ai' &&
    (value.apiProvider === undefined || value.apiProvider === 'firstParty');
  const code = allowed ? 'AUTH_PERSONAL_LOGIN_CONFIRMED' : result.exitCode !== 0 || projected.loggedIn !== true
    ? 'AUTH_PERSONAL_LOGIN_REQUIRED' : projected.authMethod !== 'claude.ai' ? 'AUTH_METHOD_BLOCKED' : 'AUTH_PROVIDER_BLOCKED';
  return { ...projected, allowed, code };
}

function writeNewJSON(file, value) {
  const descriptor = fs.openSync(file, 'wx', 0o600);
  try { fs.writeFileSync(descriptor, JSON.stringify(value, null, 2) + '\n'); fs.fsyncSync(descriptor); }
  finally { fs.closeSync(descriptor); }
}
function recheckPins(config) { for (const pin of config.pins) requireValue(hashPinnedFile(pin.path).sha256 === pin.sha256, 'PIN_CHANGED_BEFORE_SPAWN'); }
function observedGuard(config, sessionId) {
  const state = { init: null, toolUseOccurrences: 0, assistantModels: new Set() };
  function invoked(block) { state.toolUseOccurrences += 1; if (!TOOLS.has(block?.name)) return 'UNEXPECTED_INVOKED_TOOL'; if (!state.init) return 'TOOL_BEFORE_INIT'; return null; }
  return { state, inspect(event) {
    if (!object(event) || typeof event.type !== 'string') return 'STREAM_EVENT_INVALID';
    if (event.type === 'system' && event.subtype === 'init') {
      if (!Array.isArray(event.tools) || event.tools.some(name => !TOOLS.has(name)) || IO_TOOLS.some(name => !event.tools.includes(name))) return 'INIT_TOOL_SURFACE_MISMATCH';
      if (typeof event.session_id !== 'string' || event.session_id.toLowerCase() !== sessionId.toLowerCase()) return 'INIT_SESSION_MISMATCH';
      if (typeof event.model !== 'string' || !MODEL.test(event.model) || (config.model !== null && event.model !== config.model)) return 'INIT_MODEL_MISMATCH';
      if (event.claude_code_version != null && event.claude_code_version !== EXPECTED_INIT_VERSION) return 'INIT_VERSION_MISMATCH';
      if (event.mcp_servers !== undefined && (!Array.isArray(event.mcp_servers) || event.mcp_servers.length !== 1 ||
        event.mcp_servers.some(server => !object(server) || server.name !== 'measure' || server.status !== 'connected'))) return 'INIT_MCP_SERVERS_MISMATCH';
      const init = { sessionId: event.session_id, model: event.model, tools: [...event.tools],
        clientVersion: event.claude_code_version ?? null, versionEvidence: event.claude_code_version == null ? 'version-preflight' : 'init-and-version-preflight',
        mcpServers: event.mcp_servers === undefined ? null : [{ name: 'measure', status: 'connected' }] };
      if (state.init && JSON.stringify(state.init) !== JSON.stringify(init)) return 'CONFLICTING_INIT'; state.init = init;
    }
    if (event.type === 'assistant') {
      const model = event.message?.model;
      if (model !== undefined) {
        if (typeof model !== 'string' || !MODEL.test(model) || (config.model !== null && model !== config.model)) return 'ASSISTANT_MODEL_MISMATCH';
        state.assistantModels.add(model);
      }
      for (const block of Array.isArray(event.message?.content) ? event.message.content : []) if (block?.type === 'tool_use') { const reason = invoked(block); if (reason) return reason; }
    }
    if (event.type === 'stream_event' && event.event?.type === 'content_block_start' && event.event.content_block?.type === 'tool_use') return invoked(event.event.content_block);
    return null;
  } };
}

export async function launch(configPath, { run = false, env = process.env, capture = captureOnce } = {}) {
  let config; let runDir = null; let resultPath = null;
  try { config = loadConfiguration(configPath, { env }); }
  catch (error) { return { ok: false, code: error instanceof LauncherError ? error.code : 'CONFIGURATION_IO_FAILED', modelInvocationCount: 0 }; }
  const sessionId = randomUUID(); const argv = buildArgv(config, sessionId);
  if (!run) return { ok: true, code: 'CHECK_READY_NO_NATIVE_CALLS', runDir: config.runDir, modelInvocationCount: 0,
    phase: config.phase, model: config.model, pinCount: config.pins.length, emptyToolsArgumentPreserved: argv[argv.indexOf('--tools') + 1] === '' };
  let modelInvocationCount = 0; let modelLaunchAttempts = 0; let preflightInvocationCount = 0; let eventFd; let stderrFd;
  const receipt = { schemaVersion: 1, runId: config.runId, sessionId, phase: config.phase, modelPin: config.model,
    startedAt: new Date().toISOString(), auth: null, version: null, model: null, observed: null,
    processHandoffProven: false, osSandboxPromised: false, analysisRequired: true };
  const finish = (code, ok = false) => {
    receipt.code = code; receipt.finishedAt = new Date().toISOString(); receipt.modelInvocationCount = modelInvocationCount;
    receipt.modelLaunchAttempts = modelLaunchAttempts; receipt.preflightInvocationCount = preflightInvocationCount;
    let receiptWritten = false; try { if (resultPath) { writeNewJSON(resultPath, receipt); receiptWritten = true; } } catch {}
    const receiptFailed = resultPath !== null && !receiptWritten;
    return { ok: ok && receiptWritten, code: receiptFailed ? 'TERMINAL_RECEIPT_WRITE_FAILED' : code,
      ...(receiptFailed ? { captureCode: code } : {}), runDir, manifestPath: runDir ? path.join(runDir, 'manifest.json') : null, resultPath: receiptWritten ? resultPath : null,
      eventsPath: eventFd !== undefined ? path.join(runDir, 'events.jsonl') : null, modelInvocationCount, modelLaunchAttempts, preflightInvocationCount, analysisRequired: true,
      receiptWritten, ...(receiptWritten ? {} : { receiptFailure: true }) };
  };
  try {
    fs.mkdirSync(config.runDir, { mode: 0o700 }); runDir = config.runDir; resultPath = path.join(runDir, 'result.json');
    const childEnv = childEnvironment(config, env);
    const manifest = { schemaVersion: 1, kind: 'fresh-claude-cli-capture', createdAt: new Date().toISOString(), runId: config.runId, sessionId,
      phase: config.phase, modelPin: config.model, configPath: config.configPath, configSha256: config.configSha256,
      cliPath: config.cliPath, cwd: config.cwd, observerRoot: config.observerRoot, starterPath: config.starterPath,
      starterSha256: sha256(config.starterBytes), starterBytes: config.starterBytes.length, argv, pins: config.pins,
      limits: { maxDurationMs: config.maxDurationMs, maxStdoutBytes: config.maxStdoutBytes, maxStderrBytes: config.maxStderrBytes, maxTurns: config.maxTurns },
      authArgv: ['--restricted', 'auth', 'status'], versionArgv: ['--version'], automaticRetries: 0,
      capturePolicy: { authRawPersisted: false, stdout: 'private wrapper JSONL', stderr: 'private bounded file', osSandboxPromised: false, terminationScope: 'own direct CLI child only' } };
    writeNewJSON(path.join(runDir, 'manifest.json'), manifest);
    const preflight = async args => { recheckPins(config); checkEnvironment(env); preflightInvocationCount += 1;
      return capture({ executable: config.cliPath, argv: args, cwd: config.cwd, env: childEnv, maxDurationMs: 15000,
        maxStdoutBytes: 16384, maxStderrBytes: 4096, collectStdout: true }); };
    const version = await preflight(['--version']);
    let actualVersion = null; try { actualVersion = new TextDecoder('utf-8', { fatal: true }).decode(version.stdout).trim(); } catch {}
    const versionMatched = !version.stopCode && version.terminationConfirmed && version.exitCode === 0 && actualVersion === config.expectedVersion;
    receipt.version = { matched: versionMatched, actualVersion: versionMatched ? actualVersion : null, exitCode: version.exitCode };
    if (!versionMatched) return finish('VERSION_PREFLIGHT_FAILED');
    receipt.auth = projectAuth(await preflight(['--restricted', 'auth', 'status']));
    if (!receipt.auth.allowed) return finish(receipt.auth.code);
    recheckPins(config); checkEnvironment(env);
    eventFd = fs.openSync(path.join(runDir, 'events.jsonl'), 'wx', 0o600);
    stderrFd = fs.openSync(path.join(runDir, 'stderr.log'), 'wx', 0o600);
    const guard = observedGuard(config, sessionId); let pending = Buffer.alloc(0); let wrapperBytes = 0; let latestObservation = null; let protocolStop = null;
    const writeEvent = (line, observed) => {
      if (line.length === 0 || line.every(byte => byte === 13 || byte === 32 || byte === 9)) return null;
      let event; try { event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)); } catch { return 'STDOUT_PROTOCOL_INVALID'; }
      const wrapped = Buffer.from(JSON.stringify({ receivedAt: observed.receivedAt, elapsedMs: observed.elapsedMs, event }) + '\n');
      if (wrapperBytes + wrapped.length > config.maxStdoutBytes) return 'WRAPPER_LIMIT_EXCEEDED';
      fs.writeFileSync(eventFd, wrapped); wrapperBytes += wrapped.length;
      return guard.inspect(event);
    };
    const stdout = (chunk, observed) => {
      latestObservation = observed; pending = Buffer.concat([pending, chunk]);
      for (;;) { const newline = pending.indexOf(10); if (newline < 0) break; const line = pending.subarray(0, newline); pending = pending.subarray(newline + 1);
        const code = writeEvent(line, observed); if (code) { protocolStop = code; return code; } }
      return null;
    };
    modelLaunchAttempts = 1;
    receipt.model = await capture({ executable: config.cliPath, argv, cwd: config.cwd, env: childEnv, input: config.starterBytes,
      maxDurationMs: config.maxDurationMs, maxStdoutBytes: config.maxStdoutBytes, maxStderrBytes: config.maxStderrBytes,
      onStdout: stdout, onStderr: chunk => fs.writeFileSync(stderrFd, chunk) });
    modelInvocationCount = Number(receipt.model.spawnObserved === true);
    if (!receipt.model.stopCode && pending.length) protocolStop = writeEvent(pending, latestObservation);
    receipt.observed = { init: guard.state.init, assistantModels: [...guard.state.assistantModels], toolUseOccurrences: guard.state.toolUseOccurrences,
      wrapperBytes, finalNewlineMissing: pending.length > 0, protocolStop, firstCorrectAction: null, backendDispatchCount: null };
    fs.fsyncSync(eventFd); fs.fsyncSync(stderrFd);
    if (receipt.model.stopCode || protocolStop) return finish(receipt.model.stopCode || protocolStop);
    if (!receipt.model.terminationConfirmed) return finish('CLI_TERMINATION_UNCONFIRMED');
    if (receipt.model.exitCode !== 0) return finish('CLI_EXIT_NONZERO');
    if (!guard.state.init) return finish('INIT_NOT_OBSERVED');
    return finish('CAPTURED_ANALYSIS_REQUIRED', true);
  } catch (error) {
    return finish(error instanceof LauncherError ? error.code : error.code === 'EEXIST' && runDir === null ? 'RUN_DIRECTORY_EXISTS' : 'LAUNCH_IO_FAILED');
  } finally { for (const descriptor of [eventFd, stderrFd]) if (descriptor !== undefined) { try { fs.closeSync(descriptor); } catch {} } }
}
