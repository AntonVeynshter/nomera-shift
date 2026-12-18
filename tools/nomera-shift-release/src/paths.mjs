import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fail, requireValue } from './errors.mjs';

export function isWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

export function noSymlinkPath(root, candidate, { finalMayBeMissing = false } = {}) {
  root = path.resolve(root);
  candidate = path.resolve(candidate);
  requireValue(isWithin(root, candidate), 'PATH_OUTSIDE_ROOT', 'The path is outside its configured root.');
  const components = [root];
  const relative = path.relative(root, candidate);
  if (relative) {
    let current = root;
    for (const component of relative.split(path.sep)) {
      current = path.join(current, component);
      components.push(current);
    }
  }
  const identities = [];
  for (let index = 0; index < components.length; index += 1) {
    const component = components[index];
    let stat;
    try { stat = fs.lstatSync(component, { bigint: true }); }
    catch (error) {
      if (error.code === 'ENOENT' && finalMayBeMissing && index === components.length - 1) break;
      throw error;
    }
    requireValue(!stat.isSymbolicLink(), 'SYMLINK_PATH_REFUSED', 'Symbolic links and junctions are not accepted in this path.');
    if (index < components.length - 1) requireValue(stat.isDirectory(), 'PATH_NOT_DIRECTORY', 'A path component is not a directory.');
    identities.push({ path: component, dev: String(stat.dev), ino: String(stat.ino) });
  }
  return identities;
}

export function checkPathIdentities(identities) {
  for (const identity of identities) {
    const stat = fs.lstatSync(identity.path, { bigint: true });
    requireValue(!stat.isSymbolicLink() && String(stat.dev) === identity.dev && String(stat.ino) === identity.ino,
      'PATH_CHANGED_DURING_READ', 'A path component changed during verification.');
  }
}

export function readJsonFile(file, { maxBytes = 1024 * 1024, root = path.dirname(file) } = {}) {
  const identities = noSymlinkPath(root, file);
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(descriptor);
    requireValue(Number.isSafeInteger(maxBytes) && maxBytes >= 0 && stat.isFile() && stat.size <= maxBytes,
      'JSON_FILE_INVALID', 'The JSON file is not a bounded regular file.');
    // The file can grow after fstat. Bound the descriptor reads themselves;
    // one sentinel byte detects overflow without reading the remaining file.
    const chunks = [];
    let total = 0;
    while (true) {
      const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes - total + 1));
      const count = fs.readSync(descriptor, buffer, 0, buffer.length, null);
      if (count === 0) break;
      total += count;
      requireValue(total <= maxBytes, 'JSON_FILE_INVALID', 'The JSON file is not a bounded regular file.');
      chunks.push(buffer.subarray(0, count));
    }
    let value;
    try { value = JSON.parse(Buffer.concat(chunks, total).toString('utf8')); }
    catch (error) {
      if (error instanceof SyntaxError) fail('JSON_INVALID', 'The JSON file is malformed.');
      throw error;
    }
    checkPathIdentities(identities);
    return value;
  } finally { fs.closeSync(descriptor); }
}

export function ensurePrivateDirectory(root, relative) {
  const target = path.resolve(root, relative);
  requireValue(isWithin(root, target), 'PATH_OUTSIDE_ROOT', 'The private directory escapes its root.');
  noSymlinkPath(root, root);
  let current = root;
  for (const component of path.relative(root, target).split(path.sep).filter(Boolean)) {
    current = path.join(current, component);
    try { fs.mkdirSync(current, { mode: 0o700 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    const stat = fs.lstatSync(current);
    requireValue(stat.isDirectory() && !stat.isSymbolicLink(), 'SYMLINK_PATH_REFUSED', 'A private directory is not a plain directory.');
  }
  return target;
}

export function writeImmutableJson(directory, value, { id = randomUUID() } = {}) {
  requireValue(/^[A-Za-z0-9._-]{1,128}$/.test(id), 'INVALID_RECORD_ID', 'Invalid private record ID.');
  noSymlinkPath(directory, directory);
  const file = path.join(directory, id + '.json');
  const descriptor = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(descriptor, JSON.stringify(value, null, 2) + '\n', 'utf8');
    fs.fsyncSync(descriptor);
  } finally { fs.closeSync(descriptor); }
  return { id, file };
}
