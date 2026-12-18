import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { types } from 'node:util';
import { ShiftError } from './errors.mjs';
import { loadProject } from './profile-composition.mjs';
import { createExecutionContext, isExecutionControlError, requireExecutionBudget } from './execution-context.mjs';

const UUID_PATTERN = '[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}';
const UUID = new RegExp('^' + UUID_PATTERN + '$');
const JOB = /^rj1_[0-9a-f]{32}$/;
const REVISION = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const MODULE_BYTES = 262144;
const CONFIGURATION_BYTES = 32768;
const CONFIGURATION_DEPTH = 16;
const CONFIGURATION_NODES = 4096;
const RESULT_BYTES = 2048;
const failures = new WeakMap();

export const DELIVERY_OPERATIONS = Object.freeze([
  'release-prepare', 'release-status', 'source-check',
]);

function inputSchema(field, pattern, length) {
  return Object.freeze({
    type: 'object',
    properties: Object.freeze({
      [field]: Object.freeze({ type: 'string', pattern, minLength: length, maxLength: length }),
    }),
    required: Object.freeze([field]),
    additionalProperties: false,
  });
}

export const DELIVERY_INPUT_SCHEMAS = Object.freeze({
  'release-prepare': inputSchema('requestId', '^' + UUID_PATTERN + '$', 36),
  'release-status': inputSchema('jobId', '^rj1_[0-9a-f]{32}$', 36),
  'source-check': inputSchema('revision', '^[0-9a-f]{40}$', 40),
});

const MESSAGES = Object.freeze({
  RUN_DEADLINE_INVALID: 'Use a valid bounded operation duration.',
  RUN_CONTEXT_INVALID: 'Use a valid internal operation context.',
  RUN_DEADLINE_EXCEEDED: 'The operation budget is exhausted. Inspect the same operation before starting more work.',
  DELIVERY_INPUT_INVALID: 'Delivery input must match one supported operation and its closed request shape.',
  DELIVERY_ACTOR_INVALID: 'Delivery needs an explicit session UUID and nonblank caller name.',
  DELIVERY_PROJECT_INVALID: 'Delivery needs the same explicitly selected ordinary project.',
  DELIVERY_NOT_CONFIGURED: 'This project has no explicit delivery declaration.',
  DELIVERY_BINDING_INVALID: 'The selected delivery declaration is invalid.',
  DELIVERY_OPERATION_NOT_ALLOWED: 'The current delivery declaration does not permit this operation.',
  DELIVERY_MODULE_UNAVAILABLE: 'The selected delivery module is not an admissible physical file.',
  DELIVERY_MODULE_CHANGED: 'The selected delivery module changed or does not match its immutable pin.',
  DELIVERY_PROVIDER_INVALID: 'The selected module does not provide delivery API version 1.',
  DELIVERY_PROFILE_CHANGED: 'The selected project or delivery declaration changed before dispatch.',
  DELIVERY_OPERATION_OUTCOME_UNKNOWN: 'Delivery execution did not return a usable operation result. Reconcile the original operation.',
  DELIVERY_RESULT_INVALID: 'Delivery returned, but its original result could not be delivered. Reconcile the original operation.',
});

function invalid(code) {
  const error = new Error();
  failures.set(error, code);
  throw error;
}

function failureCode(error, fallback) {
  return isExecutionControlError(error) ? error.code : failures.get(error) ?? fallback;
}

function plainRecord(value, code) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) invalid(code);
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalid(code);
  return value;
}

function ownValue(value, key, code, optional = false) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) {
    if (optional) return undefined;
    invalid(code);
  }
  if (!Object.hasOwn(descriptor, 'value')) invalid(code);
  return descriptor.value;
}

function closedRecord(value, fields, code) {
  plainRecord(value, code);
  const keys = Reflect.ownKeys(value);
  if (keys.length !== fields.length || keys.some(key => typeof key !== 'string' || !fields.includes(key))) invalid(code);
  const values = Object.create(null);
  for (const field of fields) values[field] = ownValue(value, field, code);
  return values;
}

function recoveryFacts(operation, input) {
  const facts = {};
  if (!DELIVERY_OPERATIONS.includes(operation)) return facts;
  facts.operation = operation;
  try {
    plainRecord(input, 'DELIVERY_INPUT_INVALID');
    if (operation === 'release-prepare') {
      const value = ownValue(input, 'requestId', 'DELIVERY_INPUT_INVALID');
      if (typeof value === 'string' && value.length === 36 && UUID.test(value)) {
        facts.requestId = value.toLowerCase();
        facts.jobId = 'rj1_' + facts.requestId.replaceAll('-', '');
      }
    } else if (operation === 'release-status') {
      const value = ownValue(input, 'jobId', 'DELIVERY_INPUT_INVALID');
      if (typeof value === 'string' && value.length === 36 && JOB.test(value)) facts.jobId = value;
    }
  } catch { /* Malformed input never supplies inherited or accessor recovery data. */ }
  return facts;
}

function publicFailure(code, facts = {}, state = {}, sourceError) {
  const details = {
    ...facts,
    providerCalled: state.providerCalled === true,
    moduleImportEntered: state.moduleImportEntered === true,
    retryOperation: false,
  };
  if (state.bindingId) details.bindingId = state.bindingId;
  if (state.providerCalled) {
    details.dispatchResultReceived = state.dispatchResultReceived === true;
    details.operationOutcome = state.dispatchResultReceived ? 'unavailable' : 'unknown';
  }
  if (code === 'DELIVERY_OPERATION_OUTCOME_UNKNOWN' && isExecutionControlError(sourceError))
    details.causeCode = sourceError.code;
  if (sourceError?.cleanupError) details.cleanupFailed = true;
  const error = new ShiftError(code, MESSAGES[code], Object.freeze(details));
  if (sourceError?.cleanupError) error.cleanupError = sourceError.cleanupError;
  return error;
}

function normalizedRequest(operation, input) {
  const code = 'DELIVERY_INPUT_INVALID';
  if (!DELIVERY_OPERATIONS.includes(operation)) invalid(code);
  const field = operation === 'release-prepare' ? 'requestId' : operation === 'release-status' ? 'jobId' : 'revision';
  const fields = closedRecord(input, [field], code);
  const value = fields[field];
  const pattern = operation === 'release-prepare' ? UUID : operation === 'release-status' ? JOB : REVISION;
  if (typeof value !== 'string' || value.length !== (operation === 'source-check' ? 40 : 36) || !pattern.test(value)) invalid(code);
  return Object.freeze({
    operation,
    input: Object.freeze({ [field]: operation === 'release-prepare' ? value.toLowerCase() : value }),
  });
}

export function normalizeDeliveryRequest(operation, input) {
  const facts = recoveryFacts(operation, input);
  try { return normalizedRequest(operation, input); }
  catch (error) { throw publicFailure(failureCode(error, 'DELIVERY_INPUT_INVALID'), facts); }
}

function snapshotActor(options) {
  const code = 'DELIVERY_ACTOR_INVALID';
  plainRecord(options, code);
  const keys = Reflect.ownKeys(options);
  if (!keys.includes('actor') || keys.some(key => typeof key !== 'string' ||
      !['actor', 'operationContext'].includes(key))) invalid(code);
  const actor = closedRecord(ownValue(options, 'actor', code), ['sessionUuid', 'name'], code);
  if (typeof actor.sessionUuid !== 'string' || actor.sessionUuid.length !== 36 || !UUID.test(actor.sessionUuid) ||
      typeof actor.name !== 'string' || actor.name.length > 200 || !actor.name.trim()) invalid(code);
  return Object.freeze({ sessionUuid: actor.sessionUuid.toLowerCase(), name: actor.name });
}

function physicalPathKey(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function normalizedAbsolute(value, code, maxLength = Infinity) {
  if (typeof value !== 'string' || !value || value.length > maxLength || value.includes('\0') ||
      !path.isAbsolute(value) || path.normalize(value) !== value) invalid(code);
  return value;
}

function projectIdentity(profile) {
  const code = 'DELIVERY_PROJECT_INVALID';
  plainRecord(profile, code);
  const root = normalizedAbsolute(ownValue(profile, 'root', code), code);
  const privateRoot = normalizedAbsolute(ownValue(profile, 'privateRoot', code), code);
  const projectId = ownValue(profile, 'projectId', code);
  const kind = ownValue(profile, 'kind', code, true);
  if (physicalPathKey(privateRoot) !== physicalPathKey(path.join(root, '.nomera-shift')) ||
      typeof projectId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$(?![\s\S])/.test(projectId) ||
      (kind !== undefined && kind !== 'task')) invalid(code);
  return Object.freeze({ root, privateRoot, projectId, kind: 'task' });
}

function sameProject(left, right) {
  return physicalPathKey(left.root) === physicalPathKey(right.root) &&
    physicalPathKey(left.privateRoot) === physicalPathKey(right.privateRoot) &&
    left.projectId === right.projectId && left.kind === right.kind;
}

// Copy data descriptors only. JSON key order is canonical, including "__proto__".
function configurationSnapshot(value) {
  const code = 'DELIVERY_BINDING_INVALID';
  const ancestors = new Set();
  let nodes = 0;
  let bytes = 0;
  const account = amount => {
    bytes += amount;
    if (bytes > CONFIGURATION_BYTES) invalid(code);
  };
  const copy = (item, depth) => {
    nodes += 1;
    if (nodes > CONFIGURATION_NODES || depth > CONFIGURATION_DEPTH) invalid(code);
    if (item === null || typeof item === 'boolean') {
      account(item === null ? 4 : item ? 4 : 5);
      return item;
    }
    if (typeof item === 'string') {
      if (item.length > CONFIGURATION_BYTES) invalid(code);
      account(Buffer.byteLength(JSON.stringify(item), 'utf8'));
      return item;
    }
    if (typeof item === 'number') {
      if (!Number.isFinite(item)) invalid(code);
      account(Buffer.byteLength(JSON.stringify(item), 'utf8'));
      return Object.is(item, -0) ? 0 : item;
    }
    if (typeof item !== 'object' || types.isProxy(item) || ancestors.has(item)) invalid(code);
    ancestors.add(item);
    try {
      if (Array.isArray(item)) {
        if (Object.getPrototypeOf(item) !== Array.prototype) invalid(code);
        const length = ownValue(item, 'length', code);
        if (!Number.isSafeInteger(length) || length < 0 || length > CONFIGURATION_NODES) invalid(code);
        const keys = Reflect.ownKeys(item);
        if (keys.length !== length + 1 ||
            keys.some(key => typeof key !== 'string' || (key !== 'length' && !/^(0|[1-9][0-9]*)$/.test(key)))) invalid(code);
        account(2 + Math.max(0, length - 1));
        const result = [];
        for (let index = 0; index < length; index += 1) result.push(copy(ownValue(item, String(index), code), depth + 1));
        return Object.freeze(result);
      }
      plainRecord(item, code);
      const keys = Reflect.ownKeys(item);
      if (keys.length > CONFIGURATION_NODES || keys.some(key => typeof key !== 'string')) invalid(code);
      keys.sort();
      account(2 + Math.max(0, keys.length - 1));
      const result = {};
      for (const key of keys) {
        if (key.length > CONFIGURATION_BYTES) invalid(code);
        account(Buffer.byteLength(JSON.stringify(key), 'utf8') + 1);
        Object.defineProperty(result, key, {
          value: copy(ownValue(item, key, code), depth + 1), enumerable: true,
        });
      }
      return Object.freeze(result);
    } finally { ancestors.delete(item); }
  };
  plainRecord(value, code);
  return copy(value, 1);
}

function operationSet(value) {
  const code = 'DELIVERY_BINDING_INVALID';
  if (!Array.isArray(value) || types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype) invalid(code);
  const length = ownValue(value, 'length', code);
  if (!Number.isSafeInteger(length) || length < 1 || length > DELIVERY_OPERATIONS.length ||
      Reflect.ownKeys(value).length !== length + 1) invalid(code);
  const operations = [];
  for (let index = 0; index < length; index += 1) {
    const operation = ownValue(value, String(index), code);
    if (!DELIVERY_OPERATIONS.includes(operation) || operations.includes(operation)) invalid(code);
    operations.push(operation);
  }
  return Object.freeze(operations.sort());
}

function selectedBinding(profile, operation) {
  const code = 'DELIVERY_BINDING_INVALID';
  const descriptor = Object.getOwnPropertyDescriptor(profile, 'delivery');
  if (!descriptor) invalid('DELIVERY_NOT_CONFIGURED');
  if (!Object.hasOwn(descriptor, 'value')) invalid(code);
  const value = closedRecord(descriptor.value, ['adapter', 'module', 'sha256', 'operations', 'configuration'], code);
  const module = normalizedAbsolute(value.module, code, 1024);
  if (value.adapter !== 'module' || !module.endsWith('.mjs') ||
      typeof value.sha256 !== 'string' || value.sha256.length !== 64 || !SHA256.test(value.sha256)) invalid(code);
  const operations = operationSet(value.operations);
  const configuration = configurationSnapshot(value.configuration);
  if (!operations.includes(operation)) invalid('DELIVERY_OPERATION_NOT_ALLOWED');
  return Object.freeze({ adapter: 'module', module, sha256: value.sha256, operations, configuration });
}

function selectionText(project, binding) {
  return JSON.stringify({
    project: {
      root: physicalPathKey(project.root), privateRoot: physicalPathKey(project.privateRoot),
      projectId: project.projectId, kind: project.kind,
    },
    delivery: {
      adapter: binding.adapter, module: physicalPathKey(binding.module), sha256: binding.sha256,
      operations: binding.operations, configuration: binding.configuration,
    },
  });
}

function statIdentity(stat, entry) {
  const identity = { dev: stat.dev, ino: stat.ino, mode: stat.mode };
  if (entry) Object.assign(identity, {
    nlink: stat.nlink, size: stat.size, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs,
  });
  return identity;
}

function identitiesMatch(left, right) {
  return Object.keys(left).every(key => left[key] === right[key]) &&
    Object.keys(left).length === Object.keys(right).length;
}

function readPhase(operationContext, read) {
  requireExecutionBudget(operationContext);
  const value = read();
  requireExecutionBudget(operationContext);
  return value;
}

function physicalChain(module, unavailableCode, operationContext) {
  const root = path.parse(module).root;
  const names = [root];
  let current = root;
  for (const component of module.slice(root.length).split(path.sep)) {
    if (!component) invalid(unavailableCode);
    current = path.join(current, component);
    names.push(current);
  }
  const chain = names.map((name, index) => {
    const stat = readPhase(operationContext, () => fs.lstatSync(name, { bigint: true }));
    const entry = index === names.length - 1;
    if (stat.isSymbolicLink() || (entry ? !stat.isFile() || stat.nlink !== 1n : !stat.isDirectory())) invalid(unavailableCode);
    if (entry && (stat.size < 0n || stat.size > BigInt(MODULE_BYTES))) invalid(unavailableCode);
    return { path: name, identity: statIdentity(stat, entry) };
  });
  const canonical = readPhase(operationContext, () => fs.realpathSync.native(module));
  if (physicalPathKey(canonical) !== physicalPathKey(module)) invalid(unavailableCode);
  return { chain, canonical };
}

function chainsMatch(left, right) {
  return physicalPathKey(left.canonical) === physicalPathKey(right.canonical) &&
    left.chain.length === right.chain.length &&
    left.chain.every((item, index) =>
      physicalPathKey(item.path) === physicalPathKey(right.chain[index].path) &&
      identitiesMatch(item.identity, right.chain[index].identity));
}

function readPinnedEntry(binding, afterImport = false, operationContext) {
  const unavailableCode = afterImport ? 'DELIVERY_MODULE_CHANGED' : 'DELIVERY_MODULE_UNAVAILABLE';
  let descriptor, primary;
  try {
    const before = physicalChain(binding.module, unavailableCode, operationContext);
    requireExecutionBudget(operationContext);
    descriptor = fs.openSync(binding.module, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const initial = readPhase(operationContext, () => fs.fstatSync(descriptor, { bigint: true }));
    if (!initial.isFile() || initial.nlink !== 1n || initial.size < 0n || initial.size > BigInt(MODULE_BYTES) ||
        !identitiesMatch(before.chain.at(-1).identity, statIdentity(initial, true))) invalid('DELIVERY_MODULE_CHANGED');
    const bytes = Buffer.alloc(Number(initial.size));
    for (let offset = 0; offset < bytes.length;) {
      const read = readPhase(operationContext, () => fs.readSync(descriptor, bytes, offset, bytes.length - offset, null));
      if (read <= 0) invalid('DELIVERY_MODULE_CHANGED');
      offset += read;
    }
    const final = readPhase(operationContext, () => fs.fstatSync(descriptor, { bigint: true }));
    if (!identitiesMatch(statIdentity(initial, true), statIdentity(final, true))) invalid('DELIVERY_MODULE_CHANGED');
    const after = physicalChain(binding.module, unavailableCode, operationContext);
    if (!chainsMatch(before, after)) invalid('DELIVERY_MODULE_CHANGED');
    if (createHash('sha256').update(bytes).digest('hex') !== binding.sha256) invalid('DELIVERY_MODULE_CHANGED');
    return after;
  } catch (error) {
    primary = error;
    if (!isExecutionControlError(error)) {
      primary = new Error();
      failures.set(primary, failureCode(error, unavailableCode));
    }
    throw primary;
  } finally {
    if (descriptor !== undefined) {
      const owned = descriptor;
      descriptor = undefined;
      try { fs.closeSync(owned); }
      catch (cleanupError) {
        if (primary) {
          try { primary.cleanupError = cleanupError; }
          catch { /* Retain the primary control/refusal if annotation is unavailable. */ }
        } else invalid(unavailableCode);
      }
    }
  }
}

function providerFunction(namespace) {
  const code = 'DELIVERY_PROVIDER_INVALID';
  if (namespace === null || !['object', 'function'].includes(typeof namespace) || types.isProxy(namespace)) invalid(code);
  const version = ownValue(namespace, 'deliveryApiVersion', code);
  const execute = ownValue(namespace, 'executeDelivery', code);
  if (version !== 1 || typeof execute !== 'function' || types.isProxy(execute)) invalid(code);
  return execute;
}

function originalResult(value, bindingId) {
  const code = 'DELIVERY_RESULT_INVALID';
  const result = closedRecord(value, ['code', 'text'], code);
  if (!Number.isSafeInteger(result.code) || typeof result.text !== 'string' ||
      result.text.length > RESULT_BYTES || Buffer.byteLength(result.text, 'utf8') > RESULT_BYTES) invalid(code);
  return Object.freeze({ code: result.code, text: result.text, bindingId });
}

export function createDeliveryCommand(options = {}) {
  let loadCurrentProfile;
  let importModule;
  try {
    plainRecord(options, 'DELIVERY_BINDING_INVALID');
    const keys = Reflect.ownKeys(options);
    if (keys.some(key => typeof key !== 'string' || !['loadCurrentProfile', 'importModule'].includes(key))) invalid('DELIVERY_BINDING_INVALID');
    const loader = ownValue(options, 'loadCurrentProfile', 'DELIVERY_BINDING_INVALID', true);
    const importer = ownValue(options, 'importModule', 'DELIVERY_BINDING_INVALID', true);
    loadCurrentProfile = loader === undefined
      ? (root, runtime) => loadProject(root, { capability: 'delivery', resolveArtifactRoots: false }, runtime) : loader;
    importModule = importer === undefined ? url => import(url) : importer;
    if (typeof loadCurrentProfile !== 'function' || typeof importModule !== 'function') invalid('DELIVERY_BINDING_INVALID');
  } catch (error) { throw publicFailure(failureCode(error, 'DELIVERY_BINDING_INVALID')); }

  // An imported publication pathname retains its first pin, independently of current permission.
  const admittedPins = new Map();
  return async function run(profile, operation, input, options) {
    const facts = recoveryFacts(operation, input);
    const state = { moduleImportEntered: false, providerCalled: false, dispatchResultReceived: false };
    let executionError;
    try {
      const request = normalizedRequest(operation, input);
      const actor = snapshotActor(options);
      const operationContext = createExecutionContext({
        operationContext: ownValue(options, 'operationContext', 'DELIVERY_ACTOR_INVALID', true),
      });
      requireExecutionBudget(operationContext);
      const project = projectIdentity(profile);
      let current;
      try { current = await loadCurrentProfile(project.root, { operationContext }); }
      catch (error) { if (isExecutionControlError(error)) throw error; invalid('DELIVERY_PROJECT_INVALID'); }
      requireExecutionBudget(operationContext);
      if (!sameProject(project, projectIdentity(current))) invalid('DELIVERY_PROJECT_INVALID');
      const binding = selectedBinding(current, operation);
      const canonical = selectionText(project, binding);
      state.bindingId = createHash('sha256').update(canonical, 'utf8').digest('hex');
      const moduleKey = physicalPathKey(binding.module);
      const previousPin = admittedPins.get(moduleKey);
      if (previousPin !== undefined && previousPin !== binding.sha256) invalid('DELIVERY_MODULE_CHANGED');
      const beforeImport = readPinnedEntry(binding, false, operationContext);
      const url = pathToFileURL(beforeImport.canonical);
      url.searchParams.set('sha256', binding.sha256);
      admittedPins.set(moduleKey, binding.sha256);
      requireExecutionBudget(operationContext);
      state.moduleImportEntered = true;
      let namespace;
      try { namespace = await importModule(url.href); }
      catch (error) { if (isExecutionControlError(error)) throw error; invalid('DELIVERY_MODULE_UNAVAILABLE'); }
      requireExecutionBudget(operationContext);
      const execute = providerFunction(namespace);
      let fresh;
      try {
        fresh = await loadCurrentProfile(project.root, { operationContext });
        requireExecutionBudget(operationContext);
        if (!sameProject(project, projectIdentity(fresh)) ||
            selectionText(project, selectedBinding(fresh, operation)) !== canonical) invalid('DELIVERY_PROFILE_CHANGED');
      } catch (error) { if (isExecutionControlError(error)) throw error; invalid('DELIVERY_PROFILE_CHANGED'); }
      // No await between the final physical pin check and the one dispatch.
      if (!chainsMatch(beforeImport, readPinnedEntry(binding, true, operationContext))) invalid('DELIVERY_MODULE_CHANGED');
      const context = Object.freeze({
        project: Object.freeze({ root: project.root, projectId: project.projectId }),
        actor,
        configuration: binding.configuration,
      });
      requireExecutionBudget(operationContext);
      state.providerCalled = true;
      let result;
      try {
        const pending = Reflect.apply(execute, undefined, [request, context]);
        result = types.isPromise(pending) ? await pending : pending;
      } catch (error) {
        executionError = error;
        invalid('DELIVERY_OPERATION_OUTCOME_UNKNOWN');
      }
      state.dispatchResultReceived = true;
      return originalResult(result, state.bindingId);
    } catch (error) {
      const fallback = state.providerCalled ?
        state.dispatchResultReceived ? 'DELIVERY_RESULT_INVALID' : 'DELIVERY_OPERATION_OUTCOME_UNKNOWN' :
        'DELIVERY_PROJECT_INVALID';
      throw publicFailure(failureCode(error, fallback), facts, state, executionError ?? error);
    }
  };
}

export const runDeliveryCommand = createDeliveryCommand();
