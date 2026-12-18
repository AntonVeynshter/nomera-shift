#!/usr/bin/env node
// Neutral measurement transport. No detached execution, operation lookup or durable cursors.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export const RESPONSE_CAP = 2048;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const bytes = value => Buffer.byteLength(value, 'utf8');
const stamp = () => ({ utc: new Date().toISOString(), monotonic_ns: process.hrtime.bigint().toString() });
const textResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });
const fits = result => bytes(JSON.stringify(result)) <= RESPONSE_CAP && result.content.reduce((n, c) => n + bytes(c.text || ''), 0) <= RESPONSE_CAP;
const safeError = code => textResult(`ERROR ${code}`, true);
const keyPath = value => process.platform === 'win32' ? value.toLowerCase() : value;
const within = (value, root) => { const r = path.relative(keyPath(root), keyPath(value)); return r === '' || (!r.startsWith('..' + path.sep) && r !== '..' && !path.isAbsolute(r)); };

export class Pages {
  constructor(maxBytes = 2 * 1024 * 1024) { this.maxBytes = maxBytes; this.used = 0; this.responses = []; this.cursors = new Map(); }
  clear() { this.used = 0; this.responses = []; this.cursors.clear(); }
  add(body, header, isError) {
    const response = { body, header, isError, size: bytes(body), cursors: new Set() };
    if (response.size > this.maxBytes) throw new Error('RESPONSE_STORE_LIMIT');
    while (this.responses.length && (this.used + response.size > this.maxBytes || this.responses.length >= 16)) {
      const old = this.responses.shift(); this.used -= old.size;
      for (const cursor of old.cursors) this.cursors.delete(cursor);
    }
    this.responses.push(response); this.used += response.size;
    return this.render({ response, offset: 0, page: 1 });
  }
  get(cursor) {
    const entry = this.cursors.get(cursor);
    if (!entry) return { result: safeError('CURSOR_UNKNOWN'), page: null, more: false };
    return this.render(entry);
  }
  render(entry) {
    const { response, offset, page } = entry;
    const prefix = `${response.header}\npage=${page}\n`;
    const remaining = response.body.slice(offset);
    const whole = textResult(prefix + remaining, response.isError);
    if (fits(whole)) return { result: whole, page, more: false };
    entry.nextCursor ??= crypto.randomBytes(24).toString('base64url');
    const suffix = `\n[more cursor=${entry.nextCursor}]`;
    // Binary search UTF-16 indices, backing off at surrogate-pair boundaries.
    let low = 0, high = remaining.length, end = 0;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      let cut = mid;
      if (cut > 0 && cut < remaining.length && /[\uD800-\uDBFF]/.test(remaining[cut - 1]) && /[\uDC00-\uDFFF]/.test(remaining[cut])) cut--;
      if (fits(textResult(prefix + remaining.slice(0, cut) + suffix, response.isError))) { end = cut; low = mid + 1; }
      else high = mid - 1;
    }
    if (!end) throw new Error('PAGE_HEADER_LIMIT');
    if (!this.cursors.has(entry.nextCursor)) {
      this.cursors.set(entry.nextCursor, { response, offset: offset + end, page: page + 1 });
      response.cursors.add(entry.nextCursor);
    }
    const result = textResult(prefix + remaining.slice(0, end) + suffix, response.isError);
    if (!fits(result)) throw new Error('PAGE_CAP_FAILED');
    return { result, page, more: true };
  }
}

function loadProfile(filename) {
  const raw = fs.readFileSync(filename, 'utf8');
  const p = JSON.parse(raw.replace(/^\uFEFF/, ''));
  if (!Array.isArray(p.allowedExecutables) || !p.allowedExecutables.length || !Array.isArray(p.cwdRoots) || !p.cwdRoots.length) throw new Error('PROFILE_INVALID');
  const real = value => { if (typeof value !== 'string' || !path.isAbsolute(value)) throw new Error('PROFILE_INVALID'); return fs.realpathSync(value); };
  const allowedExecutables = p.allowedExecutables.map(real);
  const cwdRoots = p.cwdRoots.map(real);
  const defaultCwd = real(p.defaultCwd);
  const auditDir = real(p.auditDir);
  if (!cwdRoots.some(root => within(defaultCwd, root)) || cwdRoots.some(root => within(auditDir, root))) throw new Error('PROFILE_INVALID');
  for (const dir of [...cwdRoots, defaultCwd, auditDir]) if (!fs.statSync(dir).isDirectory()) throw new Error('PROFILE_INVALID');
  const integer = (name, fallback, min, max) => { const v = p[name] ?? fallback; if (!Number.isSafeInteger(v) || v < min || v > max) throw new Error('PROFILE_INVALID'); return v; };
  return { allowedExecutables, cwdRoots, defaultCwd, auditDir, profileHash: hash(raw), timeoutMs: integer('timeoutMs', 30000, 1, 600000), captureLimitBytes: integer('captureLimitBytes', 1048576, 1024, 16777216), retainedResponseBytes: integer('retainedResponseBytes', 2097152, 2048, 33554432) };
}

class Audit {
  constructor(profile) {
    this.directory = profile.auditDir;
    this.session = crypto.randomUUID();
    this.fd = fs.openSync(path.join(this.directory, `${this.session}.jsonl`), 'wx', 0o600);
    this.write({ event: 'session.start', session: this.session, profile_sha256: profile.profileHash, ...stamp() });
  }
  write(record) { fs.writeSync(this.fd, JSON.stringify(record) + '\n'); }
  raw(id, data) { fs.writeFileSync(path.join(this.directory, `${this.session}-${id}.raw.json`), JSON.stringify(data), { flag: 'wx', mode: 0o600 }); }
  close() { try { fs.closeSync(this.fd); } catch {} }
}

function captureChild(executable, args, cwd, profile, onChild) {
  return new Promise(resolve => {
    const chunks = { stdout: [], stderr: [] }, observed = { stdout: 0, stderr: 0 };
    const hashes = { stdout: crypto.createHash('sha256'), stderr: crypto.createHash('sha256') };
    let captured = 0, done = false, timedOut = false, executionError = null, child;
    let timeout, forceTimer, drainTimer;
    const collect = stream => chunk => {
      observed[stream] += chunk.length; hashes[stream].update(chunk);
      const take = Math.min(chunk.length, Math.max(0, profile.captureLimitBytes - captured));
      if (take) { chunks[stream].push(Buffer.from(chunk.subarray(0, take))); captured += take; }
    };
    const finish = (code, signal, drainIncomplete = false) => {
      if (done) return; done = true;
      clearTimeout(timeout); clearTimeout(forceTimer); clearTimeout(drainTimer);
      child?.stdout?.destroy(); child?.stderr?.destroy();
      const stdout = Buffer.concat(chunks.stdout), stderr = Buffer.concat(chunks.stderr);
      resolve({ stdout, stderr, observed, stdout_sha256: hashes.stdout.digest('hex'), stderr_sha256: hashes.stderr.digest('hex'), captured_bytes: captured, capture_truncated: observed.stdout + observed.stderr > captured, code, signal, timed_out: timedOut, execution_error: executionError, drain_incomplete: drainIncomplete, ...stamp() });
    };
    try { child = spawn(executable, args, { cwd, shell: false, detached: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
    catch (error) { executionError = /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'SPAWN_ERROR'; finish(null, null); return; }
    onChild(child);
    child.stdout?.on('data', collect('stdout')); child.stderr?.on('data', collect('stderr'));
    child.once('error', error => { executionError = /^[A-Z0-9_]+$/.test(error.code || '') ? error.code : 'SPAWN_ERROR'; });
    child.once('close', (code, signal) => finish(code, signal));
    child.once('exit', (code, signal) => { drainTimer = setTimeout(() => finish(code, signal, true), 1000); });
    timeout = setTimeout(() => {
      timedOut = true; child.kill('SIGTERM');
      forceTimer = setTimeout(() => { if (!done) { child.kill('SIGKILL'); finish(child.exitCode, child.signalCode, true); } }, 1000);
    }, profile.timeoutMs);
  });
}

const toolDefinitions = [
  { name: 'execute', description: 'Execute one allowed existing program. No automatic retry or detached process.', inputSchema: { type: 'object', properties: { executable: { type: 'string' }, args: { type: 'array', items: { type: 'string' } }, cwd: { type: 'string' } }, required: ['executable', 'args'], additionalProperties: false } },
  { name: 'page', description: 'Continue a response from this live gateway session only.', inputSchema: { type: 'object', properties: { cursor: { type: 'string' } }, required: ['cursor'], additionalProperties: false } }
];

export function startGateway(profileFilename, input = process.stdin, output = process.stdout) {
  const profile = loadProfile(profileFilename), audit = new Audit(profile), pages = new Pages(profile.retainedResponseBytes);
  let initialized = false, closing = false, active = null, calls = 0, dispatches = 0, controls = 0;
  const controlCounts = { initialize: 0, ping: 0, 'tools/list': 0 };
  const write = object => { if (!closing) output.write(JSON.stringify(object) + '\n'); };
  const response = (id, result) => write({ jsonrpc: '2.0', id, result });
  const protocolError = (id, code, message) => write({ jsonrpc: '2.0', id, error: { code, message } });
  const record = value => { try { audit.write(value); return true; } catch { return false; } };
  const deliver = (id, call, item) => {
    let { result } = item;
    if (!fits(result)) result = safeError('RESPONSE_CAP_FAILED');
    const serialized = JSON.stringify(result);
    const logged = record({ event: 'tool.result', call, ...stamp(), backend_dispatches_total: dispatches, delivered_serialized_bytes: bytes(serialized), delivered_text_bytes: result.content.reduce((n, c) => n + bytes(c.text || ''), 0), delivered_sha256: hash(serialized), page: item.page ?? null, more: item.more ?? false });
    if (!logged) result = safeError('AUDIT_INCOMPLETE_EXECUTION_MAY_HAVE_OCCURRED');
    response(id, result);
  };
  async function toolCall(id, params) {
    const call = ++calls;
    const name = params?.name, args = params?.arguments ?? {};
    if (!record({ event: 'tool.call', call, name: typeof name === 'string' ? name : null, arguments_sha256: hash(JSON.stringify(args)), ...stamp() })) { response(id, safeError('AUDIT_UNAVAILABLE_NO_DISPATCH')); return; }
    const reject = code => deliver(id, call, { result: safeError(code) });
    if (!args || Array.isArray(args) || typeof args !== 'object') { reject('INVALID_ARGUMENTS'); return; }
    if (name === 'page') {
      if (Object.keys(args).some(k => k !== 'cursor') || typeof args.cursor !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(args.cursor)) { reject('INVALID_ARGUMENTS'); return; }
      deliver(id, call, pages.get(args.cursor)); return;
    }
    if (name !== 'execute') { reject('UNKNOWN_TOOL'); return; }
    if (Object.keys(args).some(k => !['executable', 'args', 'cwd'].includes(k)) || typeof args.executable !== 'string' || !Array.isArray(args.args) || !args.args.every(a => typeof a === 'string') || (args.cwd !== undefined && typeof args.cwd !== 'string')) { reject('INVALID_ARGUMENTS'); return; }
    if (active) { reject('EXECUTOR_BUSY_NO_DISPATCH'); return; }
    let executable, cwd;
    try {
      if (!path.isAbsolute(args.executable)) { reject('EXECUTABLE_NOT_ALLOWED'); return; }
      executable = fs.realpathSync(args.executable);
      if (!profile.allowedExecutables.some(p => keyPath(p) === keyPath(executable))) { reject('EXECUTABLE_NOT_ALLOWED'); return; }
      cwd = args.cwd === undefined ? profile.defaultCwd : fs.realpathSync(args.cwd);
      if (!profile.cwdRoots.some(root => within(cwd, root)) || !fs.statSync(cwd).isDirectory()) { reject('CWD_NOT_ALLOWED'); return; }
    } catch { reject('EXECUTABLE_OR_CWD_UNAVAILABLE'); return; }
    const start = { event: 'backend.dispatch', call, backend_dispatch: dispatches + 1, executable_sha256: hash(executable), argv_sha256: hash(JSON.stringify(args.args)), cwd_sha256: hash(cwd), ...stamp() };
    if (!record(start)) { reject('AUDIT_UNAVAILABLE_NO_DISPATCH'); return; }
    dispatches++; active = { id, child: null };
    const raw = await captureChild(executable, args.args, cwd, profile, child => { if (active) active.child = child; });
    active = null;
    const rawRecord = { ...raw, stdout: raw.stdout.toString('base64'), stderr: raw.stderr.toString('base64'), encoding: 'base64', backend_dispatch: dispatches, call, request: { executable: args.executable, args: args.args, cwd: args.cwd ?? null }, effective_execution: { executable, cwd } };
    try { audit.raw(call, rawRecord); }
    catch { deliver(id, call, { result: safeError('AUDIT_INCOMPLETE_EXECUTION_OCCURRED') }); return; }
    if (!record({ event: 'backend.result', call, backend_dispatch: dispatches, ...stamp(), observed_stdout_bytes: raw.observed.stdout, observed_stderr_bytes: raw.observed.stderr, captured_bytes: raw.captured_bytes, capture_truncated: raw.capture_truncated, code: raw.code, signal: raw.signal, timed_out: raw.timed_out, execution_error: raw.execution_error, stdout_sha256: raw.stdout_sha256, stderr_sha256: raw.stderr_sha256 })) { deliver(id, call, { result: safeError('AUDIT_INCOMPLETE_EXECUTION_OCCURRED') }); return; }
    const header = `exit=${raw.code ?? 'unknown'} signal=${raw.signal ?? '-'} timeout=${raw.timed_out} error=${raw.execution_error ?? '-'} captured=${raw.captured_bytes} observed=${raw.observed.stdout + raw.observed.stderr} truncated=${raw.capture_truncated} drain_incomplete=${raw.drain_incomplete}`;
    const body = `[stdout]\n${raw.stdout.toString('utf8')}\n[stderr]\n${raw.stderr.toString('utf8')}`;
    try { deliver(id, call, pages.add(body, header, raw.code !== 0 || raw.timed_out || !!raw.execution_error)); }
    catch { reject('RESPONSE_STORE_LIMIT'); }
  }
  const reader = readline.createInterface({ input, crlfDelay: Infinity });
  reader.on('line', line => {
    if (closing) return;
    if (bytes(line) > 65536) { protocolError(null, -32600, 'Request too large'); return; }
    let message;
    try { message = JSON.parse(line); } catch { protocolError(null, -32700, 'Parse error'); return; }
    if (!message || Array.isArray(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string') { protocolError(null, -32600, 'Invalid request'); return; }
    if (!Object.hasOwn(message, 'id')) return; // Notifications never execute a command.
    const id = message.id;
    if (!((typeof id === 'string' && bytes(id) <= 128) || (typeof id === 'number' && Number.isFinite(id)))) { protocolError(null, -32600, 'Invalid request id'); return; }
    if (Object.hasOwn(controlCounts, message.method)) {
      controls++; controlCounts[message.method]++;
      if (!record({ event: 'protocol.call', control_call: controls, method: message.method, ...stamp() })) { protocolError(id, -32000, 'Audit unavailable'); return; }
    }
    if (message.method === 'initialize') {
      initialized = true;
      const versions = ['2025-06-18', '2025-03-26', '2024-11-05'];
      response(id, { protocolVersion: versions.includes(message.params?.protocolVersion) ? message.params.protocolVersion : versions[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'neutral-measurement-gateway', version: '0.1.0-candidate' } }); return;
    }
    if (message.method === 'ping') { response(id, {}); return; }
    if (!initialized) { protocolError(id, -32002, 'Not initialized'); return; }
    if (message.method === 'tools/list') { response(id, { tools: toolDefinitions }); return; }
    if (message.method === 'tools/call') { toolCall(id, message.params).catch(() => response(id, safeError('INTERNAL_ERROR_NO_AUTOMATIC_RETRY'))); return; }
    protocolError(id, -32601, 'Method not found');
  });
  const shutdown = () => {
    if (closing) return; closing = true; pages.clear();
    if (active?.child) {
      const owned = active.child; owned.kill('SIGTERM');
      const timer = setTimeout(() => { if (owned.exitCode === null && owned.signalCode === null) owned.kill('SIGKILL'); }, 1000); timer.unref();
    }
    record({ event: 'session.close', ...stamp(), model_tool_calls: calls, backend_dispatches: dispatches, service_requests: controls, service_request_counts: controlCounts });
    audit.close(); reader.close();
  };
  reader.on('close', shutdown);
  process.once('SIGINT', shutdown); process.once('SIGTERM', shutdown);
  output.on('error', shutdown);
  return { shutdown };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 4 || process.argv[2] !== '--profile') throw new Error('USAGE');
    startGateway(process.argv[3]);
  } catch { process.stderr.write('measurement-gateway: CONFIG_OR_AUDIT_UNAVAILABLE\n'); process.exitCode = 1; }
}
