import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

// Run files one at a time so the 30-client latency check has no competing test files.
const flags = [
  '--experimental-vm-modules', '--experimental-test-module-mocks',
  '--import', './test/support/temp-root.mjs', '--test-concurrency=1', '--test',
];
const phases = [
  { name: 'ordinary', target: 'test/*.test.mjs' },
  { name: 'warm', target: 'test/isolated/mcp-warm.test.mjs' },
];
const keys = ['tests', 'suites', 'pass', 'fail', 'cancelled', 'skipped', 'todo', 'duration_ms'];
const signalExitCodes = { SIGINT: 130, SIGTERM: 143 };
let activeChild, interruptedBy = null, interruptionCount = 0, outputFailure = null;
const controlErrors = [];

function errorRecord(error) {
  return { name: String(error?.name ?? 'Error'), code: error?.code ?? null,
    message: String(error?.message ?? error).slice(0, 1024) };
}
function stopActive(signal) {
  if (!activeChild) return;
  try { activeChild.kill(signal); }
  catch (error) { controlErrors.push(errorRecord(error)); }
}
function interrupt(signal) {
  interruptedBy ??= signal;
  interruptionCount++;
  process.exitCode = signalExitCodes[interruptedBy];
  stopActive(interruptionCount === 1 ? signal : 'SIGKILL');
}
const interruptHandlers = Object.fromEntries(Object.keys(signalExitCodes)
  .map(signal => [signal, () => interrupt(signal)]));
for (const [signal, handler] of Object.entries(interruptHandlers)) process.on(signal, handler);
const outputError = error => {
  outputFailure ??= errorRecord(error);
  process.exitCode = interruptedBy ? signalExitCodes[interruptedBy] : 1;
  stopActive('SIGTERM');
};
process.stdout.on('error', outputError);
process.stderr.on('error', outputError);

function emit(record) {
  try { process.stdout.write('NOMERA_SHIFT_TEST_PHASE ' + JSON.stringify(record) + '\n'); }
  catch (error) { outputError(error); }
}
function flushOutput(stream) {
  return new Promise(resolve => {
    if (stream.destroyed || stream.writableEnded) {
      outputError(new Error('Parent output stream closed before phase completion.'));
      resolve(); return;
    }
    try { stream.write('', error => { if (error) outputError(error); resolve(); }); }
    catch (error) { outputError(error); resolve(); }
  });
}
const flushOutputs = () => Promise.all([flushOutput(process.stdout), flushOutput(process.stderr)]);

// Keep only short potential footer lines. A long diagnostic is still forwarded
// byte for byte; its tail is discarded solely from this summary scanner.
function summaryScanner() {
  const decoder = new StringDecoder('utf8');
  const maxLineChars = 1024;
  let line = '', dropping = false, lineNumber = 0, finished = false;
  let candidate = null, completeBlocks = 0, discardedLongLines = 0;
  const blocks = [];
  const consume = raw => {
    lineNumber++;
    const text = raw.replace(/\r$/, '').replace(/\u001b\[[0-9;]*m/g, '');
    const match = /^(#|ℹ) (tests|suites|pass|fail|cancelled|skipped|todo|duration_ms) ([0-9]+(?:\.[0-9]+)?)$/.exec(text);
    if (!match) { candidate = null; return; }
    const [, prefix, key, token] = match;
    if (key === 'tests') candidate = { prefix, firstLine: lineNumber, tokens: [] };
    if (!candidate || prefix !== candidate.prefix || key !== keys[candidate.tokens.length]) {
      candidate = null; return;
    }
    candidate.tokens.push(token);
    if (candidate.tokens.length !== keys.length) return;
    const values = Object.fromEntries(keys.map((name, index) => [name, Number(candidate.tokens[index])]));
    const numeric = keys.slice(0, 7).every(name => Number.isSafeInteger(values[name]) && values[name] >= 0)
      && Number.isFinite(values.duration_ms) && values.duration_ms >= 0;
    const accountingMatches = numeric && values.tests === values.pass + values.fail
      + values.cancelled + values.skipped + values.todo;
    completeBlocks++;
    if (blocks.length < 2) blocks.push({ prefix, firstLine: candidate.firstLine, lastLine: lineNumber,
      tokens: candidate.tokens, values, numeric, accountingMatches });
    candidate = null;
  };
  const feed = text => {
    let position = 0;
    while (position < text.length) {
      const newline = text.indexOf('\n', position);
      const end = newline === -1 ? text.length : newline;
      if (!dropping) {
        if (line.length + end - position > maxLineChars) {
          line = ''; dropping = true; candidate = null;
        } else line += text.slice(position, end);
      }
      if (newline === -1) break;
      if (dropping) { lineNumber++; discardedLongLines++; }
      else consume(line);
      line = ''; dropping = false; position = newline + 1;
    }
  };
  return {
    write(chunk) { feed(decoder.write(chunk)); },
    end() {
      if (finished) return;
      feed(decoder.end());
      if (dropping) { lineNumber++; discardedLongLines++; }
      else if (line.length) consume(line);
      line = ''; dropping = false; finished = true;
    },
    result() { return { completeBlocks, blocks, discardedLongLines, maxLineChars }; },
  };
}

function observeStream(stream, destination) {
  const scanner = summaryScanner(), digest = createHash('sha256');
  let bytes = 0, lastByte = null, ended = false, streamError = null, scannerError = null, scannerEnded = false;
  const finishScanner = () => {
    if (scannerEnded) return;
    scannerEnded = true;
    try { scanner.end(); } catch (error) { scannerError ??= errorRecord(error); }
  };
  const done = new Promise(resolve => {
    if (!stream) { streamError = { name: 'Error', code: 'MISSING_STREAM', message: 'Child stream unavailable.' }; resolve(); return; }
    stream.on('data', chunk => {
      bytes += chunk.length; if (chunk.length) lastByte = chunk[chunk.length - 1];
      digest.update(chunk);
      if (!scannerError) {
        try { scanner.write(chunk); } catch (error) { scannerError = errorRecord(error); }
      }
    });
    stream.on('end', () => { ended = true; finishScanner(); });
    stream.on('error', error => { streamError = errorRecord(error); });
    stream.on('close', () => { finishScanner(); resolve(); });
    stream.pipe(destination, { end: false });
  });
  return { done, result() {
    finishScanner();
    return { bytes, sha256: digest.digest('hex'), lastByte, ended, streamError, scannerError,
      summary: scanner.result() };
  } };
}

async function runPhase(phase, ordinal) {
  const argv = [...flags, phase.target];
  emit({ event: 'begin', phase: phase.name, ordinal, command: [process.execPath, ...argv], cwd: process.cwd() });
  if (interruptedBy || outputFailure) {
    const result = { phase: phase.name, ordinal, pid: null, exitCode: null, signal: null,
      closeObserved: false, spawnError: null, summaryStatus: 'not-started', counts: null };
    emit({ event: 'end', ...result }); return result;
  }
  let child;
  try { child = spawn(process.execPath, argv, { stdio: ['inherit', 'pipe', 'pipe'] }); }
  catch (error) {
    const result = { phase: phase.name, ordinal, pid: null, exitCode: null, signal: null,
      closeObserved: false, spawnError: errorRecord(error), summaryStatus: 'unavailable', counts: null };
    emit({ event: 'end', ...result }); return result;
  }
  activeChild = child;
  let spawnError = null;
  const closed = new Promise(resolve => {
    child.on('error', error => { spawnError = errorRecord(error); });
    child.once('close', (exitCode, signal) => resolve({ exitCode, signal, closeObserved: true }));
  });
  const stdout = observeStream(child.stdout, process.stdout);
  const stderr = observeStream(child.stderr, process.stderr);
  const [closure] = await Promise.all([closed, stdout.done, stderr.done]);
  activeChild = null;
  await flushOutputs();
  const streams = { stdout: stdout.result(), stderr: stderr.result() };
  const blocks = Object.entries(streams).flatMap(([stream, value]) =>
    value.summary.blocks.map(block => ({ stream, ...block })));
  const completeBlocks = streams.stdout.summary.completeBlocks + streams.stderr.summary.completeBlocks;
  const streamFault = Object.values(streams).some(value => !value.ended || value.streamError || value.scannerError);
  const unique = completeBlocks === 1 && blocks.length === 1;
  const summaryStatus = streamFault ? 'stream-fault' : !unique
    ? completeBlocks === 0 ? 'missing' : 'ambiguous'
    : blocks[0].numeric && blocks[0].accountingMatches ? 'complete' : 'invalid-accounting';
  const result = { phase: phase.name, ordinal, pid: child.pid ?? null, ...closure, spawnError,
    streams, summaryStatus, counts: unique ? blocks[0].values : null,
    countSource: unique ? blocks[0].stream : null };
  // A crashed child can omit its terminal LF. Keep it in the raw byte count/hash
  // and disclose the separator inserted only for the following control record.
  result.stdoutBoundaryLF = streams.stdout.bytes > 0 && streams.stdout.lastByte !== 10;
  if (result.stdoutBoundaryLF) {
    try { process.stdout.write('\n'); } catch (error) { outputError(error); }
  }
  emit({ event: 'end', ...result });
  return result;
}

const results = [];
try {
  for (const [index, phase] of phases.entries()) {
    if (interruptedBy || outputFailure) break;
    // A nonzero ordinary test result is data: the warm phase still runs.
    results.push(await runPhase(phase, index + 1));
  }
  const allSummaries = results.length === phases.length
    && results.every(result => result.summaryStatus === 'complete');
  let counts = allSummaries
    ? Object.fromEntries(keys.map(key => [key, results.reduce((sum, result) => sum + result.counts[key], 0)])) : null;
  if (counts && (!keys.slice(0, 7).every(key => Number.isSafeInteger(counts[key]))
    || !Number.isFinite(counts.duration_ms))) counts = null;
  const success = counts !== null && !interruptedBy && !outputFailure && controlErrors.length === 0
    && results.every(result => result.exitCode === 0 && result.signal === null && result.spawnError === null)
    && counts.fail === 0 && counts.cancelled === 0;
  const exitCode = interruptedBy ? signalExitCodes[interruptedBy] : success ? 0 : 1;
  process.exitCode = exitCode;
  emit({ event: 'aggregate', kind: 'DERIVED', complete: counts !== null,
    derivedFrom: results.map(result => result.phase), counts, exitCode, interruptedBy, outputFailure, controlErrors,
    durationMeaning: 'Sum of actual child-reporter duration_ms; not total orchestrator wall time.',
    rawOutputMeaning: 'Child stdout/stderr bytes are forwarded unchanged. Each phase records original byte counts/hashes.' });
  if (counts) {
    process.stdout.write('NOMERA_SHIFT_TEST_DERIVED_SUMMARY follows: sum of complete actual phase footers.\n');
    for (const key of keys) process.stdout.write('ℹ ' + key + ' ' + counts[key] + '\n');
  }
  await flushOutputs();
} finally {
  for (const [signal, handler] of Object.entries(interruptHandlers)) process.off(signal, handler);
  // Keep output error handlers until natural exit: a late pipe error must retain
  // a nonzero outcome rather than escape after an otherwise successful report.
}
