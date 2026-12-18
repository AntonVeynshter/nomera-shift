import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';

const VERSION = 1;
const IDENTIFIER = '__shiftLoadCasReplansV1';
const GETTER = '__readShiftLoadCasReplansV1';
const CLASSIFICATION = "            if (hookCache.retrying || cause.code !== 'STORE_BUSY' || cause.details?.retryable !== true) throw cause;";
const EDGE = '            hookCache.retrying = true;\n            return replan();';
const INJECTED = '            hookCache.retrying = true;\n            __shiftLoadCasReplansV1++;\n            return replan();';
const PREFIX = 'let __shiftLoadCasReplansV1 = 0;\nexport function __readShiftLoadCasReplansV1() { return __shiftLoadCasReplansV1; }\n';
const ADMISSION_MAP = '__shiftLoadAdmissionBridgesV1';
const ADMISSION_GETTER = '__readShiftLoadAdmissionV1';
const STORE_RETURN = '  return store;\n}';
const OBSERVED_RETURN = '  __shiftLoadAdmissionBridgesV1.set(store, bridge);\n' + STORE_RETURN;
const ADMISSION_PREFIX = `const __shiftLoadAdmissionBridgesV1 = new WeakMap();
export function __readShiftLoadAdmissionV1(store) {
  const bridge = __shiftLoadAdmissionBridgesV1.get(store);
  if (!bridge) throw Object.assign(new Error('Not an observed load Store.'), { code: 'LOAD_ADMISSION_OBSERVER_INVALID' });
  return typeof bridge.writeAdmissionStatus === 'function'
    ? { available: true, ...bridge.writeAdmissionStatus() }
    : { available: false, strategy: 'current' };
}
`;

function requireCounter(value, message) {
  if (!value) throw Object.assign(new Error(message), { code: 'CAS_REPLAN_COUNTER_INVALID' });
}
const occurrences = (source, text) => source.split(text).length - 1;
const sha256 = source => createHash('sha256').update(source).digest('hex');

/** Test-only transform: one increment at the actual retained-writer fallback invocation. */
export function instrumentCasReplanSource(source, { observeAdmission = false } = {}) {
  requireCounter(typeof observeAdmission === 'boolean', 'Admission observation must be boolean.');
  requireCounter(typeof source === 'string', 'The selected Store source must be text.');
  requireCounter(!source.includes(IDENTIFIER) && !source.includes(GETTER),
    'The selected Store source already contains the test counter.');
  requireCounter(occurrences(source, CLASSIFICATION + '\n' + EDGE) === 1 &&
    occurrences(source, EDGE) === 1 && occurrences(source, 'return replan();') === 1,
  'The selected Store must contain exactly one unchanged classified replan edge.');
  if (observeAdmission) {
    requireCounter(!source.includes(ADMISSION_MAP) && !source.includes(ADMISSION_GETTER) &&
      occurrences(source, STORE_RETURN) === 1,
    'The load observer requires the exact sole Store return and its private bridge.');
  }
  const prefix = PREFIX + (observeAdmission ? ADMISSION_PREFIX : '');
  const counted = source.replace(EDGE, INJECTED);
  const transformed = prefix + (observeAdmission ? counted.replace(STORE_RETURN, OBSERVED_RETURN) : counted);
  const restored = transformed.slice(prefix.length).replace(INJECTED, EDGE);
  requireCounter((observeAdmission ? restored.replace(OBSERVED_RETURN, STORE_RETURN) : restored) === source,
    'The counter transform must preserve every other source byte.');
  return {
    source: transformed,
    proof: Object.freeze({
      version: VERSION, sourceBytes: Buffer.byteLength(source), sourceSha256: sha256(source),
      instrumentedBytes: Buffer.byteLength(transformed), instrumentedSha256: sha256(transformed),
      edge: 'commitPlanned/classified-CAS/replan-invocation', edgeOccurrences: 1,
      admissionObserved: observeAdmission,
    }),
  };
}

/**
 * Load exactly the existing Store module, with test-local telemetry only.
 * No production file, Store option, deadline, workload or SQL statement changes.
 * All handles from this one module share the process-local cumulative counter.
 * Optional admission observation reads the actual private client through a WeakMap;
 * it adds no production API, transport call, SQL, write option or domain mutation.
 */
export async function loadStoreWithCasReplanCounter(storeModuleURL, { enabled = true, observeAdmission = false } = {}) {
  requireCounter(typeof storeModuleURL === 'string' && typeof enabled === 'boolean' &&
    typeof observeAdmission === 'boolean' && (!observeAdmission || enabled),
    'The counter loader requires an exact Store URL and boolean enablement.');
  if (!enabled) {
    const storeModule = await import(storeModuleURL);
    return {
      storeModule, readReplans: () => null,
      snapshot: () => ({ version: VERSION, available: false, replans: null }),
      instrumentation: Object.freeze({ version: VERSION, available: false, reason: 'legacy-uninstrumented' }),
    };
  }
  let loads = 0, proof;
  const hooks = registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url !== storeModuleURL) return result;
      requireCounter(result.format === 'module' &&
        (typeof result.source === 'string' || result.source instanceof ArrayBuffer || ArrayBuffer.isView(result.source)),
      'The exact selected Store must load as a source module.');
      loads++;
      requireCounter(loads === 1, 'The selected Store was loaded more than once.');
      const original = typeof result.source === 'string'
        ? result.source : new TextDecoder().decode(result.source);
      const transformed = instrumentCasReplanSource(original, { observeAdmission });
      proof = transformed.proof;
      return { ...result, source: transformed.source };
    },
  });
  try {
    const storeModule = await import(storeModuleURL);
    requireCounter(loads === 1 && typeof storeModule[GETTER] === 'function',
      'The selected Store was already cached or its source was not instrumented.');
    const readReplans = () => {
      const value = storeModule[GETTER]();
      requireCounter(Number.isSafeInteger(value) && value >= 0, 'Invalid cumulative replan count.');
      return value;
    };
    requireCounter(readReplans() === 0, 'No mutation may precede counter initialization.');
    requireCounter(!observeAdmission || typeof storeModule[ADMISSION_GETTER] === 'function',
      'The selected Store did not expose its test-local admission observer.');
    return {
      storeModule, readReplans,
      readAdmission: observeAdmission ? store => storeModule[ADMISSION_GETTER](store) : () => null,
      snapshot: () => ({ version: VERSION, available: true, replans: readReplans() }),
      instrumentation: Object.freeze({ ...proof, available: true, storeModuleURL, transformedLoads: loads }),
    };
  } finally {
    hooks.deregister();
  }
}

/** Retain a cumulative IPC observation, never sum repeated snapshots. */
export function retainCasReplanSnapshot(previous, snapshot, expectedAvailable) {
  requireCounter(snapshot && snapshot.version === VERSION && snapshot.available === expectedAvailable,
    'Missing or incompatible worker replan instrumentation.');
  requireCounter(expectedAvailable
    ? Number.isSafeInteger(snapshot.replans) && snapshot.replans >= 0
    : snapshot.replans === null, 'Unavailable legacy telemetry must remain null.');
  if (previous) {
    requireCounter(previous.available === expectedAvailable, 'Worker counter availability changed.');
    if (expectedAvailable) requireCounter(snapshot.replans >= previous.latest, 'Worker replan counter moved backwards.');
  }
  return {
    ...previous, version: VERSION, available: expectedAvailable,
    latest: snapshot.replans, reports: (previous?.reports ?? 0) + 1,
  };
}
