import { createHash } from 'node:crypto';
import { countString, metric, emptyMetrics } from './usage-normalize.mjs';
import { normalizeUsageTime } from './usage-time.mjs';
import { normalizeUsageRole } from './usage-role.mjs';

export const SCENARIO_EVIDENCE_SCHEMA = 'shift.scenario-evidence-index.v1';
export const SCENARIO_USAGE_ADAPTER = 'shift-scenario-evidence';
export const SCENARIO_USAGE_VERSION = '1';
const LIMITS = Object.freeze({ pages: 1000, pageBytes: 65536, totalBytes: 64 * 1024 * 1024, items: 50000, pageItems: 100 });
const METHODS = Object.freeze(['inspect', 'snapshot', 'input', 'capture']);
const OUTCOMES = new Set(['passed', 'failed', 'blocked', 'cancelled', 'unknown']);
const PHASES = new Set(['development', 'testing', 'coordination', 'context-recovery', 'unclassified', 'qa', 'recovery', 'unknown']);
const KINDS = new Set(['accounting', 'step', 'attempt', 'attempt-result', 'focus', 'focus-result', 'input-receipt',
  'observation', 'capture', 'control-obligation', 'focus-obligation', 'invocation']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const safeId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/.test(value) ? value : null;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const canonical = value => Array.isArray(value) ? value.map(canonical) : object(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const referenceMatches = (ref, file) => object(ref) && ref.file === file && ref.pointer === '' && ref.sequence === undefined;

// Pure projection of the existing bounded buildScenarioEvidence output. It does
// not read referenced files, run the Scenario controller or reconstruct auditCost.
export function projectScenarioUsage(input, options = {}) {
  const issues = new Map(), groups = new Map(), snapshots = [];
  const issue = code => issues.set(code, (issues.get(code) || 0) + 1);
  if (!object(options)) { issue('SOURCE_CONFIGURATION_INVALID'); options = {}; }
  const pages = Array.isArray(input) ? input : [input];
  const projectId = safeId(options.projectId), scopeId = safeId(options.scopeId), sourceId = safeId(options.sourceId);
  const binding = object(options.binding) ? options.binding : {};
  const attributes = {};
  for (const key of ['agentId', 'sessionId', 'taskId', 'runId', 'attemptId', 'machineId']) {
    attributes[key] = safeId(binding[key]);
    if (binding[key] !== undefined && binding[key] !== null && attributes[key] === null) issue('SCENARIO_BINDING_IDENTIFIER_INVALID');
  }
  attributes.role = normalizeUsageRole(binding.role);
  if (binding.role !== undefined && binding.role !== null && attributes.role === null) issue('ROLE_INVALID');
  const timestamp = normalizeUsageTime(binding.timestamp);
  if (binding.timestamp !== undefined && binding.timestamp !== null && timestamp === null) issue('TIMESTAMP_INVALID');
  const phase = PHASES.has(binding.phase) ? binding.phase : 'unclassified';
  if (binding.phase !== undefined && !PHASES.has(binding.phase)) issue('SCENARIO_BINDING_PHASE_INVALID');
  let observedItems = 0, invocationRows = 0, duplicateInvocations = 0, totalBytes = 0, invalidPages = 0;
  let candidates = [];
  if (!projectId || !scopeId) issue('SOURCE_IDENTITY_REQUIRED');
  if (pages.length > LIMITS.pages) issue('SCENARIO_PAGE_LIMIT');
  const permitted = Boolean(projectId && scopeId && pages.length <= LIMITS.pages);
  if (permitted) for (const page of pages) {
    let encoded;
    try { encoded = JSON.stringify(page); }
    catch { issue('SCENARIO_PAGE_INVALID'); invalidPages++; continue; }
    if (typeof encoded !== 'string') { issue('SCENARIO_PAGE_INVALID'); invalidPages++; continue; }
    const size = Buffer.byteLength(encoded);
    totalBytes += size;
    if (size > LIMITS.pageBytes || totalBytes > LIMITS.totalBytes) {
      issue('SCENARIO_PAGE_BYTE_LIMIT'); invalidPages++; continue;
    }
    const valid = object(page) && page.ok === true && page.kind === 'scenario-evidence' &&
      page.schema === SCENARIO_EVIDENCE_SCHEMA && safeId(page.runId) && safeId(page.scenarioId) &&
      typeof page.sourceDigest === 'string' && /^[a-f0-9]{64}$/.test(page.sourceDigest) &&
      page.nativeAcceptance === 'not_claimed' && object(page.history) &&
      ['reducer-validated', 'structural-only', 'legacy-structural-only'].includes(page.history.validation) &&
      ['immutable-success', 'observational-prefix'].includes(page.history.view) &&
      integer(page.offset) && integer(page.totalItems) && page.totalItems <= LIMITS.items &&
      Array.isArray(page.items) && page.items.length <= LIMITS.pageItems &&
      page.offset + page.items.length <= page.totalItems && typeof page.exhausted === 'boolean' &&
      (page.exhausted
        ? page.nextOffset === null && page.offset + page.items.length === page.totalItems
        : page.items.length > 0 && page.nextOffset === page.offset + page.items.length && page.nextOffset < page.totalItems);
    if (!valid) { issue('SCENARIO_PAGE_INVALID'); invalidPages++; continue; }
    observedItems += page.items.length;
    const key = JSON.stringify([page.runId, page.sourceDigest]);
    let group = groups.get(key);
    if (!group) {
      group = { runId: page.runId, scenarioId: page.scenarioId, sourceDigest: page.sourceDigest,
        totalItems: page.totalItems, history: { validation: page.history.validation, view: page.history.view },
        positions: new Map(), invalid: false, invocations: 0, completeInvocations: 0, omittedDetails: 0 };
      groups.set(key, group);
    }
    if (group.scenarioId !== page.scenarioId || group.totalItems !== page.totalItems ||
        group.history.validation !== page.history.validation || group.history.view !== page.history.view) {
      group.invalid = true; issue('SCENARIO_SNAPSHOT_CONFLICT');
    }
    for (const [index, item] of page.items.entries()) {
      if (!object(item) || !KINDS.has(item.kind)) { group.invalid = true; issue('SCENARIO_ITEM_UNSUPPORTED'); continue; }
      const position = page.offset + index;
      let fingerprint;
      try { fingerprint = digest(canonical(item)); }
      catch { group.invalid = true; issue('SCENARIO_ITEM_INVALID'); continue; }
      const prior = group.positions.get(position);
      if (prior && prior.fingerprint !== fingerprint) { group.invalid = true; issue('SCENARIO_PAGE_CONFLICT'); }
      else if (!prior) group.positions.set(position, { item, fingerprint });
    }
  }

  const runIdentities = new Map();
  for (const group of groups.values()) {
    if (!runIdentities.has(group.runId)) runIdentities.set(group.runId, new Set());
    runIdentities.get(group.runId).add(group.scenarioId);
  }
  for (const group of groups.values()) if (runIdentities.get(group.runId).size > 1) {
    group.invalid = true; issue('SCENARIO_RUN_IDENTITY_CONFLICT');
  }
  const runDigests = new Map();
  for (const group of groups.values()) {
    if (!runDigests.has(group.runId)) runDigests.set(group.runId, new Set());
    runDigests.get(group.runId).add(group.sourceDigest);
    const completePages = !group.invalid && group.positions.size === group.totalItems;
    if (!completePages) issue(group.invalid ? 'SCENARIO_SNAPSHOT_QUARANTINED' : 'SCENARIO_PAGE_GAP');
    const accounting = group.positions.get(0)?.item;
    const accountingKnown = accounting?.kind === 'accounting' && accounting.detailsOmitted !== true &&
      accounting.cost?.scope === 'scenario-controller' &&
      accounting.cost?.basis === 'event-correlated-recorded-controller-adapter-calls' &&
      accounting.cost?.providerInternals === 'outside-this-counter' &&
      typeof accounting.cost?.recordedTotalsComplete === 'boolean' && integer(accounting.cost?.unknownInvocations) &&
      (accounting.cost.recordedTotalsComplete !== true || accounting.cost.unknownInvocations === 0);
    if (!accountingKnown) issue('SCENARIO_ACCOUNTING_UNAVAILABLE');
    if (accounting?.runElapsed !== undefined) issue('SCENARIO_RUN_AGE_NOT_ADDITIVE');
    const invocationIds = new Set(), fullContributions = new Map();
    let repeatedInvocation = false;
    if (!group.invalid) for (const { item } of group.positions.values()) {
      if (item.kind !== 'invocation') continue;
      invocationRows++;
      group.invocations++;
      if (typeof item.invocationId !== 'string' || !UUID.test(item.invocationId)) {
        issue('SCENARIO_INVOCATION_ID_INVALID'); continue;
      }
      const invocationId = item.invocationId, rawUsage = {};
      if (invocationIds.has(invocationId)) {
        repeatedInvocation = true; issue('SCENARIO_DUPLICATE_INVOCATION_ROW');
      }
      invocationIds.add(invocationId);
      const rawCount = (value, key) => {
        const count = countString(value);
        if (count !== null) rawUsage[key] = count;
        return count;
      };
      const methodValues = {};
      let callsValid = object(item.recordedAdapterCalls) &&
        Object.keys(item.recordedAdapterCalls).every(key => [...METHODS, 'focus'].includes(key));
      for (const key of [...METHODS, ...(Object.hasOwn(item.recordedAdapterCalls || {}, 'focus') ? ['focus'] : [])]) {
        methodValues[key] = rawCount(item.recordedAdapterCalls?.[key], 'providerCalls.' + key);
        callsValid &&= methodValues[key] !== null;
      }
      const controllerModels = rawCount(item.recordedControllerModelCalls, 'controllerModelCalls');
      const controllerDuration = rawCount(item.controllerDurationMs, 'controllerDurationMs');
      const resultFile = 'invocations/' + invocationId + '.result.json';
      const intentFile = 'invocations/' + invocationId + '.intent.json';
      const referencesValid = referenceMatches(item.intent, intentFile) && referenceMatches(item.result, resultFile) &&
        referenceMatches(item.ref, resultFile);
      let full = item.detailsOmitted !== true && item.recordedState === 'result-recorded' &&
        item.costState === 'complete-controller-interval' && item.costVerification === 'event-segment-correlated' &&
        item.controllerDurationBasis === 'recorded-utc-host-window' && item.cumulativeElapsedNotSummed === true &&
        callsValid && controllerModels !== null && controllerDuration !== null && referencesValid;
      const entryTotal = callsValid ? Object.values(methodValues).reduce((sum, value) => sum + BigInt(value), 0n) : null;
      if (full && countString(entryTotal) === null) { full = false; issue('SCENARIO_COUNTER_LIMIT'); }
      if (item.detailsOmitted === true) { group.omittedDetails++; issue('SCENARIO_INVOCATION_DETAILS_OMITTED'); }
      if (item.costState === 'complete-controller-interval' && !full) issue('SCENARIO_INTERVAL_PROOF_INVALID');
      if (full) {
        group.completeInvocations++;
        fullContributions.set(invocationId, methodValues);
      }
      const recordedOutcome = OUTCOMES.has(item.recordedOutcome) ? item.recordedOutcome : null;
      if (item.recordedOutcome !== undefined && item.recordedOutcome !== null && recordedOutcome === null)
        issue('SCENARIO_OUTCOME_UNSUPPORTED');
      const metrics = emptyMetrics('NOT_CAPTURED_BY_SCENARIO_EVIDENCE');
      metrics.providerEntries = full
        ? metric(entryTotal)
        : metric(null, 'unknown', 'SCENARIO_INTERVAL_UNVERIFIED');
      metrics.modelCalls = metric(null, 'unknown', 'CONTROLLER_COUNTER_NOT_AGENT_MODEL_USAGE');
      metrics.backendDispatches = metric(null, 'unknown', 'ADAPTER_ENTRY_NOT_BACKEND_DISPATCH');
      metrics.workloadStarts = metric(null, 'unknown', 'NATIVE_START_NOT_PROVEN');
      // This evidence page exposes duration but no start/end bounds. Disjoint
      // invocation intervals cannot be established, so retain only raw duration.
      metrics.durationMs = metric(null, 'unknown', 'INTERVAL_BOUNDARIES_UNAVAILABLE');
      const requestId = 'scenario-invocation:' + digest([group.runId, invocationId]);
      const event = {
        schemaVersion: 1, id: digest([projectId, 'shift', scopeId, requestId]),
        projectId, provider: 'shift', model: null, serviceTier: null, client: 'shift-scenario',
        ...attributes, timestamp, observedAt: timestamp, phase, granularity: 'turn',
        overlapKey: digest([projectId, 'shift', scopeId, 'scenario-run', group.runId]),
        status: full ? 'final' : 'partial', revision: null, metrics, rawUsage,
        source: { adapter: SCENARIO_USAGE_ADAPTER, version: SCENARIO_USAGE_VERSION,
          scopeId, sourceId, requestId, schema: SCENARIO_EVIDENCE_SCHEMA, cumulative: false,
          scope: 'scenario-controller-invocation',
          scenario: { runId: group.runId, scenarioId: group.scenarioId, invocationId,
            recordedOutcome, intervalVerification: full ? 'event-segment-correlated' : 'unverifiable-or-interrupted',
            nativeAcceptance: 'not_claimed' } },
      };
      candidates.push(event);
    }
    // These are comparable only for a complete, single snapshot with every
    // invocation fully observed. Never add accounting totals to its rows.
    let accountingAdapterCallsMatch = null;
    if (completePages && accountingKnown && accounting.cost.recordedTotalsComplete === true &&
        group.invocations > 0 && group.completeInvocations === group.invocations) {
      const totals = accounting.cost.totalAdapterCalls;
      const hasFocus = object(totals) && Object.hasOwn(totals, 'focus');
      const keys = [...METHODS, ...(hasFocus ? ['focus'] : [])];
      const totalsValid = object(totals) && Object.keys(totals).every(key => keys.includes(key)) &&
        keys.every(key => Object.hasOwn(totals, key) && countString(totals[key]) !== null);
      accountingAdapterCallsMatch = false;
      if (!totalsValid) issue('SCENARIO_ACCOUNTING_TOTALS_INVALID');
      else if ([...fullContributions.values()].some(calls => Object.hasOwn(calls, 'focus') !== hasFocus))
        issue('SCENARIO_ACCOUNTING_FOCUS_DOMAIN_MISMATCH');
      else {
        const matches = keys.every(key => {
          const sum = [...fullContributions.values()].reduce((total, calls) => total + BigInt(calls[key]), 0n);
          return sum === BigInt(countString(totals[key]));
        });
        if (!matches) issue('SCENARIO_ACCOUNTING_TOTAL_MISMATCH');
        accountingAdapterCallsMatch = matches && !repeatedInvocation;
      }
    }
    snapshots.push({ runId: group.runId, scenarioId: group.scenarioId, sourceDigest: group.sourceDigest,
      observedItems: group.positions.size, totalItems: group.totalItems, completePages,
      history: group.history, quarantined: group.invalid, invocations: group.invocations,
      completeInvocations: group.completeInvocations, omittedInvocationDetails: group.omittedDetails,
      accountingAdapterCallsMatch,
      recordedTotalsComplete: accountingKnown ? accounting.cost.recordedTotalsComplete : null });
  }
  for (const values of runDigests.values()) if (values.size > 1) issue('SCENARIO_MIXED_SNAPSHOTS');
  const unique = new Map(), conflicts = new Set();
  for (const event of candidates) {
    const prior = unique.get(event.id);
    if (!prior) { unique.set(event.id, event); continue; }
    duplicateInvocations++;
    if (prior.status === 'partial' && event.status === 'final') { unique.set(event.id, event); continue; }
    if (prior.status === 'final' && event.status === 'partial') continue;
    if (digest(canonical(prior)) !== digest(canonical(event))) {
      conflicts.add(event.id); issue('SCENARIO_INVOCATION_CONFLICT');
    }
  }
  const events = [...unique.values()].filter(event => !conflicts.has(event.id)).sort((a,b) => a.id.localeCompare(b.id));
  const unknownInvocations = events.filter(event => event.status !== 'final').length;
  if (unknownInvocations) issue('SCENARIO_INCOMPLETE_INVOCATIONS');
  if (!events.length) issue('SCENARIO_NO_INVOCATION_MEASUREMENTS');
  if (events.length && timestamp === null) issue('TIMESTAMP_UNAVAILABLE');
  if (events.length) for (const code of ['TOKEN_USAGE_NOT_CAPTURED', 'AGENT_MODEL_USAGE_NOT_CAPTURED',
    'NATIVE_START_NOT_PROVEN', 'TASK_ACCEPTANCE_NOT_PROVEN', 'INTERVAL_BOUNDARIES_UNAVAILABLE']) issue(code);
  const controllerComplete = permitted && invalidPages === 0 && snapshots.length > 0 && events.length > 0 &&
    conflicts.size === 0 && unknownInvocations === 0 && [...runDigests.values()].every(values => values.size === 1) &&
    snapshots.every(snapshot => snapshot.completePages && snapshot.recordedTotalsComplete === true &&
      snapshot.accountingAdapterCallsMatch === true &&
      snapshot.invocations > 0 && snapshot.completeInvocations === snapshot.invocations && snapshot.omittedInvocationDetails === 0);
  return {
    schemaVersion: 1, kind: 'shift-scenario-usage-projection', events, snapshots,
    coverage: { complete: false, reasons: [...issues.keys()].sort(), observedRecords: pages.length, acceptedRecords: events.length },
    diagnostics: [...issues].map(([code, count]) => ({ code, count })),
    controllerCoverage: { complete: controllerComplete, scope: 'scenario-controller-adapter-entries',
      invocations: events.length, completeInvocations: events.length - unknownInvocations,
      unknownInvocations, conflicts: conflicts.size },
    intervalCoverage: { complete: false, reason: 'INTERVAL_BOUNDARIES_UNAVAILABLE',
      recordedDurationInvocations: events.filter(event => event.rawUsage.controllerDurationMs !== undefined).length,
      additiveDurationInvocations: 0, sourceBasis: 'recorded-utc-host-window', cumulativeRunAgeAdded: false },
    observation: { pages: pages.length, observedItems, invocationRows, duplicateInvocations, invalidPages },
  };
}
