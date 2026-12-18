#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { analyzeJsonl, compactSummary, MAX_INPUT_BYTES, ObserverError } from './src/analyze.mjs';

export function analyzeTranscriptFile({ inputPath, reportPath, sourceCommandCount = null, allowEndConversation = false }) {
  if (typeof inputPath !== 'string' || !inputPath || typeof reportPath !== 'string' || !reportPath) throw new ObserverError('EXPLICIT_PATHS_REQUIRED');
  const input = path.resolve(inputPath); const output = path.resolve(reportPath);
  if (input === output) throw new ObserverError('REPORT_EQUALS_INPUT');
  if (fs.existsSync(output)) throw new ObserverError('REPORT_ALREADY_EXISTS');
  const fd = fs.openSync(input, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  let data; let changed = false;
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile()) throw new ObserverError('INPUT_NOT_REGULAR_FILE');
    if (before.size > BigInt(MAX_INPUT_BYTES)) throw new ObserverError('INPUT_TOO_LARGE');
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let length = 0;
    while (length < buffer.length) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      if (count === 0) break;
      length += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    changed = before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs || BigInt(length) !== before.size;
    data = buffer.subarray(0, length);
  } finally { fs.closeSync(fd); }
  const report = analyzeJsonl(data, { sourceCommandCount, allowEndConversation });
  if (changed) { report.issues.push({ severity: 'fail', code: 'INPUT_CHANGED_DURING_ANALYSIS', line: null }); report.status = 'fail'; }
  const encoded = Buffer.from(JSON.stringify(report, null, 2) + '\n', 'utf8');
  let target;
  try { target = fs.openSync(output, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600); }
  catch (error) { if (error.code === 'EEXIST') throw new ObserverError('REPORT_ALREADY_EXISTS'); throw error; }
  try { fs.writeFileSync(target, encoded); fs.fsyncSync(target); }
  catch { throw new ObserverError('REPORT_WRITE_INCOMPLETE'); }
  finally { fs.closeSync(target); }
  const artifact = { created: true, bytes: encoded.length, sha256: createHash('sha256').update(encoded).digest('hex') };
  return { report, summary: compactSummary(report, artifact), exitCode: report.status === 'pass' ? 0 : report.status === 'incomplete' ? 2 : 1 };
}

export function runObserverCli(args) {
  const flags = {};
  for (let i = 0; i < args.length; i += 1) {
    const key = args[i];
    if (!['--input', '--report', '--source-command-count', '--allow-end-conversation'].includes(key) || Object.hasOwn(flags, key)) throw new ObserverError('ARGUMENT_INVALID');
    if (key === '--allow-end-conversation') flags[key] = true;
    else { if (typeof args[i + 1] !== 'string' || args[i + 1].startsWith('--')) throw new ObserverError('ARGUMENT_INVALID'); flags[key] = args[++i]; }
  }
  const count = flags['--source-command-count'];
  if (count !== undefined && !/^\d+$/.test(count)) throw new ObserverError('SOURCE_COUNT_INVALID');
  return analyzeTranscriptFile({ inputPath: flags['--input'], reportPath: flags['--report'],
    sourceCommandCount: count === undefined ? null : Number(count), allowEndConversation: flags['--allow-end-conversation'] === true });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const result = runObserverCli(process.argv.slice(2));
    process.stdout.write(JSON.stringify(result.summary) + '\n'); process.exitCode = result.exitCode;
  } catch (error) {
    const knownIo = new Set(['ENOENT', 'EACCES', 'EPERM', 'EISDIR', 'ENOTDIR', 'ELOOP', 'ENOSPC']);
    const code = error instanceof ObserverError ? error.code : knownIo.has(error.code) ? 'LOCAL_IO_' + error.code : 'ANALYZER_FAILED';
    process.stdout.write(JSON.stringify({ status: 'fail', error: { code }, reportState: code === 'REPORT_WRITE_INCOMPLETE' ? 'partial' : 'not_created' }) + '\n'); process.exitCode = 3;
  }
}
