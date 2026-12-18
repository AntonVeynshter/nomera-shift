import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ShiftError, requireValue } from './errors.mjs';
import { checkPathIdentities, noSymlinkPath } from './paths.mjs';

const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const SHA256 = /^[a-fA-F0-9]{64}$/;
const MESSAGE = 'The approved source manifest or a declared package file could not be verified.';
const CODES = new Set([
  'MANIFEST_INVALID', 'MANIFEST_PATH_DENIED', 'MANIFEST_UNAVAILABLE',
  'MANIFEST_SHA256_MISMATCH', 'MANIFEST_CHANGED', 'MANIFEST_ENTRIES_MISMATCH',
  'SOURCE_PATH_DENIED', 'SOURCE_INVALID', 'SOURCE_UNAVAILABLE',
  'SOURCE_SIZE_MISMATCH', 'SOURCE_SHA256_MISMATCH', 'SOURCE_CHANGED',
].map(code => 'GAME_TOOLBOX_' + code));
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const exact = (value, names) => plain(value) && Reflect.ownKeys(value).length === names.length &&
  Object.keys(value).length === names.length && Reflect.ownKeys(value).every(key => names.includes(key));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const samePath = (left, right) => left.toLowerCase() === right.toLowerCase();
const sameState = (left, right) => ['dev', 'ino', 'size', 'mode', 'nlink', 'uid', 'mtimeNs', 'ctimeNs']
  .every(key => left[key] === right[key]);
const ensure = (condition, kind, suffix) => requireValue(condition, 'GAME_TOOLBOX_' + kind + '_' + suffix, MESSAGE);

function safely(kind, operation, fallback = 'UNAVAILABLE') {
  try { return operation(); }
  catch (error) {
    if (error instanceof ShiftError && CODES.has(error.code)) throw new ShiftError(error.code, MESSAGE);
    if (['SYMLINK_PATH_REFUSED', 'PATH_OUTSIDE_ROOT', 'PATH_NOT_DIRECTORY', 'ELOOP', 'ENOTDIR'].includes(error?.code))
      throw new ShiftError('GAME_TOOLBOX_' + kind + '_PATH_DENIED', MESSAGE);
    if (error?.code === 'PATH_CHANGED_DURING_READ')
      throw new ShiftError('GAME_TOOLBOX_' + kind + '_CHANGED', MESSAGE);
    throw new ShiftError('GAME_TOOLBOX_' + kind + '_' + fallback, MESSAGE);
  }
}

function absolute(value) {
  ensure(typeof value === 'string' && value.length > 0 && value.length <= 32768 &&
    !/[\x00-\x1f\x7f]/.test(value) && !/^[\\/]{2}/.test(value) &&
    path.isAbsolute(value) && path.resolve(value) === value, 'MANIFEST', 'INVALID');
  return value;
}

function relative(value, kind) {
  ensure(typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    /^[\x20-\x7e]+$/.test(value) && !/[\\:<>"|?*]/.test(value) &&
    value.split('/').every(part => part.length > 0 && part !== '.' && part !== '..' &&
      !/[. ]$/.test(part) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)),
  kind, 'PATH_DENIED');
  return value;
}

function unchanged(snapshot) {
  safely(snapshot.kind, () => {
    checkPathIdentities(snapshot.identities);
    ensure(sameState(snapshot.stat, fs.lstatSync(snapshot.file, { bigint: true })), snapshot.kind, 'CHANGED');
  });
}

function readPinned(root, relativePath, expected, kind, expectedBytes) {
  return safely(kind, () => {
    const file = path.resolve(root, ...relativePath.split('/'));
    const identities = noSymlinkPath(path.parse(root).root, file);
    const named = fs.lstatSync(file, { bigint: true });
    ensure(named.isFile(), kind, 'INVALID');
    if (kind === 'MANIFEST') ensure(named.size > 0n && named.size <= BigInt(MAX_MANIFEST_BYTES), kind, 'INVALID');
    else ensure(named.size === BigInt(expectedBytes), kind, 'SIZE_MISMATCH');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      ensure(opened.isFile() && sameState(named, opened), kind, 'CHANGED');
      const buffer = Buffer.alloc(Number(named.size) + 1);
      let used = 0;
      while (used < buffer.length) {
        const count = fs.readSync(fd, buffer, used, buffer.length - used, used);
        if (count === 0) break;
        used += count;
      }
      ensure(used === Number(named.size) && sameState(named, fs.fstatSync(fd, { bigint: true })), kind, 'CHANGED');
      const bytes = buffer.subarray(0, used);
      ensure(hash(bytes) === expected, kind, 'SHA256_MISMATCH');
      const snapshot = { kind, file, identities, stat: named };
      unchanged(snapshot);
      return { snapshot, bytes };
    } finally { fs.closeSync(fd); }
  });
}

/**
 * Verify only the approved manifest and its declared files, without importing
 * package code or reading machine configuration. This does not discover dynamic
 * dependencies, seal the root, constrain executed code or inspect module caches.
 * Publication must still supply an immutable package and controlled loading.
 */
export function createSourceManifestVerifier({ root, specification, entries, configFile }) {
  return safely('MANIFEST', () => {
    root = absolute(root);
    configFile = absolute(configFile);
    ensure(exact(specification, ['file', 'sha256']) && typeof specification.sha256 === 'string' &&
      SHA256.test(specification.sha256), 'MANIFEST', 'INVALID');
    const manifestRelative = relative(specification.file, 'MANIFEST');
    ensure(/\.json$/i.test(manifestRelative), 'MANIFEST', 'PATH_DENIED');
    const manifestFile = path.resolve(root, ...manifestRelative.split('/'));
    ensure(!samePath(manifestFile, configFile), 'MANIFEST', 'PATH_DENIED');
    const expectedManifest = specification.sha256.toLowerCase();
    ensure(Array.isArray(entries) && entries.length > 0 && entries.length <= 128, 'MANIFEST', 'INVALID');
    const selected = entries.map(entry => {
      ensure(plain(entry) && typeof entry.expected === 'string' && SHA256.test(entry.expected), 'MANIFEST', 'INVALID');
      return { relative: relative(entry.relative, 'MANIFEST'), expected: entry.expected.toLowerCase() };
    });
    ensure(new Set(selected.map(entry => entry.relative.toLowerCase())).size === selected.length, 'MANIFEST', 'INVALID');
    const rootIdentities = noSymlinkPath(path.parse(root).root, root);
    ensure(fs.lstatSync(root).isDirectory(), 'MANIFEST', 'PATH_DENIED');
    const admitted = readPinned(root, manifestRelative, expectedManifest, 'MANIFEST');
    let manifest;
    try { manifest = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(admitted.bytes)); }
    catch { throw new ShiftError('GAME_TOOLBOX_MANIFEST_INVALID', MESSAGE); }
    ensure(exact(manifest, ['schemaVersion', 'files']) && manifest.schemaVersion === 1 &&
      Array.isArray(manifest.files) && manifest.files.length >= 1 && manifest.files.length <= 128,
    'MANIFEST', 'INVALID');
    const names = new Set();
    let totalBytes = 0;
    const files = manifest.files.map(row => {
      ensure(exact(row, ['path', 'bytes', 'sha256']) && Number.isSafeInteger(row.bytes) &&
        row.bytes >= 0 && row.bytes <= MAX_FILE_BYTES && typeof row.sha256 === 'string' && SHA256.test(row.sha256),
      'MANIFEST', 'INVALID');
      const name = relative(row.path, 'SOURCE');
      const key = name.toLowerCase();
      ensure(!names.has(key), 'MANIFEST', 'INVALID');
      names.add(key);
      ensure(key !== manifestRelative.toLowerCase() && !samePath(path.resolve(root, ...name.split('/')), configFile),
        'MANIFEST', 'PATH_DENIED');
      totalBytes += row.bytes;
      ensure(totalBytes <= MAX_TOTAL_BYTES, 'MANIFEST', 'INVALID');
      return { path: name, bytes: row.bytes, sha256: row.sha256.toLowerCase() };
    });
    for (const entry of selected) {
      const row = files.find(item => item.path === entry.relative);
      ensure(row && row.sha256 === entry.expected, 'MANIFEST', 'ENTRIES_MISMATCH');
    }
    const verify = current => {
      safely('MANIFEST', () => checkPathIdentities(rootIdentities));
      const snapshots = files.map(row => readPinned(root, row.path, row.sha256, 'SOURCE', row.bytes).snapshot);
      unchanged(current.snapshot);
      snapshots.forEach(unchanged);
      safely('MANIFEST', () => checkPathIdentities(rootIdentities));
    };
    verify(admitted);
    const check = () => {
      const current = readPinned(root, manifestRelative, expectedManifest, 'MANIFEST');
      ensure(current.bytes.equals(admitted.bytes), 'MANIFEST', 'CHANGED');
      verify(current);
    };
    return Object.freeze({ manifestSha256: expectedManifest, fileCount: files.length, totalBytes, check });
  }, 'INVALID');
}
