import fs from 'node:fs';
import { createExecutionContext, requireExecutionBudget, isExecutionControlError } from './execution-context.mjs';
import path from 'node:path';
import { requireValue } from './errors.mjs';

// Shared source metadata/content policy. Structural helpers do not touch disk;
// resolveSourceDeniedPaths performs bounded, opt-in metadata resolution only.
// Finite signatures supplement explicit scope; they are not complete DLP.
export const SOURCE_READ_SECRET_RULE_IDS = Object.freeze([
  'pem-private-key', 'github-token', 'openai-token', 'anthropic-token',
  'slack-token', 'aws-access-key-id',
]);
const SOURCE_READ_PATH_REASON_IDS = Object.freeze([
  'private-metadata', 'credential-filename', 'configured-deny',
]);

// Project only finite, code-specific source diagnostics. Never invoke a metadata
// accessor, coerce a value, enumerate extra fields or return a caller-owned object.
export function sourceRefusalDetails(code, details) {
  const field = code === 'SOURCE_READ_PATH_DENIED' ? 'reason'
    : code === 'SOURCE_READ_CREDENTIAL_CONTENT' ? 'rule' : undefined;
  if (field === undefined) return undefined;
  try {
    if (details === null || typeof details !== 'object' || Array.isArray(details)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(details, field);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) return undefined;
    const value = descriptor.value;
    if (typeof value !== 'string') return undefined;
    const allowed = field === 'reason' ? SOURCE_READ_PATH_REASON_IDS : SOURCE_READ_SECRET_RULE_IDS;
    return allowed.includes(value) ? { [field]: value } : undefined;
  } catch {
    // Faulting metadata is omitted; its exception text is never projected.
    return undefined;
  }
}

const PROVIDER_PATTERNS = [
  ['github-token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{40,255})\b/u],
  ['openai-token', /\b(?:sk-(?:proj|svcacct)-[A-Za-z0-9_-]{32,512}|sk-[A-Za-z0-9]{48})\b/u],
  ['anthropic-token', /\bsk-ant-(?:api[0-9]{2}|admin[0-9]{2})-[A-Za-z0-9_-]{32,512}\b/u],
  ['slack-token', /\bxox[baprs]-[A-Za-z0-9-]{24,256}\b/u],
  ['aws-access-key-id', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/u],
];
const CREDENTIAL_NAMES = new Set([
  '.npmrc', '.pypirc', '.netrc', '_netrc', '.git-credentials',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
  'credentials', 'credentials.json', 'credentials.ini', 'credentials.toml',
  'credentials.yaml', 'credentials.yml', 'secrets.json', 'secrets.yaml',
  'secrets.yml', 'secrets.toml', 'service-account.json',
]);

export function configuredSourcePath(value) {
  return typeof value === 'string' && value.trim().length > 0 &&
    !value.includes('\0') && Buffer.byteLength(value, 'utf8') <= 4096;
}

// Called with the structurally validated configuration: at most 128 paths.
// Keep lexical exclusions even when absent or unresolvable, and add existing
// native spellings. Resolving a linked deny target only adds an exclusion;
// requested source paths still pass their independent no-symlink guards.
export function resolveSourceDeniedPaths(projectRoot, values, runtime = {}) {
  const operationContext = createExecutionContext(runtime);
  const lexical = values.map(value => path.resolve(projectRoot, value));
  const denied = new Set(lexical);
  for (const candidate of lexical) {
    requireExecutionBudget(operationContext);
    try {
      const resolved = fs.realpathSync.native(candidate);
      requireExecutionBudget(operationContext);
      denied.add(resolved);
    } catch (error) {
      if (isExecutionControlError(error)) throw error;
      // An unresolved exclusion retains its existing lexical behavior.
    }
  }
  return [...denied];
}

export function validateSourceReference(reference, prefix = 'SOURCE_READ') {
  requireValue(configuredSourcePath(reference), prefix + '_PATH_INVALID', 'A bounded local source path is required.');
  requireValue(!reference.split(/[\\/]/u).includes('..') &&
    !/^[A-Za-z][A-Za-z0-9+.-]*:\/\//u.test(reference),
  prefix + '_PATH_INVALID', 'Traversal and URL references are not accepted for source reads.');
  if (process.platform === 'win32') {
    requireValue(!/^[\\/]{2}[?.][\\/]/u.test(reference) && !/^[A-Za-z]:(?![\\/])/u.test(reference),
      prefix + '_PATH_INVALID', 'Device and drive-relative references are not accepted for source reads.');
    const withoutDrive = reference.replace(/^[A-Za-z]:/u, '');
    requireValue(!withoutDrive.includes(':') && withoutDrive.split(/[\\/]/u).every(part => !/[. ]$/u.test(part) || part === '.'),
      prefix + '_PATH_INVALID', 'Ambiguous Windows paths and alternate streams are not accepted for source reads.');
  }
}

// Private metadata is excluded at every component. Credential filename rules
// apply to a file leaf; a source directory named credentials remains valid.
export function privateSourceReason(candidate, { directory = false } = {}) {
  const parts = candidate.split(/[\\/]/u).map(part => part.toLowerCase());
  if (parts.some(part => part === '.nomera-shift' || part === '.git')) return 'private-metadata';
  if (directory) return null;
  const basename = parts.at(-1);
  if (basename === '.env' || basename.startsWith('.env.') || CREDENTIAL_NAMES.has(basename) ||
    /\.(?:p12|pfx|jks|keystore|kdbx)$/u.test(basename)) return 'credential-filename';
  return null;
}

// Identifiers, comments and generic token/password assignments do not match
// merely by vocabulary. PEM needs a body and corresponding closing marker.
export function sensitiveSourceRule(text) {
  const pem = /-----BEGIN ((?:RSA |EC |DSA |OPENSSH |ENCRYPTED )?PRIVATE KEY)-----\r?\n((?:[A-Za-z0-9+/=]{1,128}\r?\n){1,2000})-----END \1-----/gu;
  for (const match of text.matchAll(pem)) {
    if (match[2].replace(/[\r\n]/gu, '').length >= 32) return 'pem-private-key';
  }
  for (const [rule, pattern] of PROVIDER_PATTERNS) if (pattern.test(text)) return rule;
  return null;
}
