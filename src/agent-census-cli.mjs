import { createHash } from 'node:crypto';
import { requireValue } from './errors.mjs';
import { discoverProject } from './profile-composition.mjs';
import { createExecutionContext, requireExecutionBudget, awaitExecutionPhase } from './execution-context.mjs';
import { readValidatedSourceFile } from './source-read.mjs';
import { sensitiveSourceRule } from './source-policy.mjs';
import { readUsage } from './usage-ledger.mjs';
import { usageDigest } from './usage-service.mjs';
import { normalizeUsageTime } from './usage-time.mjs';
import { buildAgentCensus, censusSummary, censusPage } from './agent-census.mjs';

const MAX_INPUT_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 2048;
const SHA = /^[a-f0-9]{64}$/u;
const COMMON = ['help', 'project', 'project-id', 'agent-id', 'agent', 'source', 'input',
  'sha256', 'as-of', 'timezone', 'freshness-minutes', 'usage'];
const PAGE = ['section', 'offset', 'snapshot', 'limit-bytes'];
const output = value => {
  const encoded = JSON.stringify(value) + '\n';
  requireValue(Buffer.byteLength(encoded) <= MAX_OUTPUT_BYTES,
    'CENSUS_OUTPUT_TOO_LARGE', 'Read a bounded census page.');
  return { output: encoded, exitCode: 0 };
};

function safeError(error) {
  const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,79}$/u.test(error.code)
    ? error.code : 'CENSUS_INTERNAL_ERROR';
  const message = error?.name === 'ShiftError' && typeof error.message === 'string' &&
    Buffer.byteLength(error.message) <= 512 && !sensitiveSourceRule(error.message)
    ? error.message : 'The census could not be read. Inspect the declared observation and permitted source route.';
  return { output: JSON.stringify({ ok: false, error: { code, message } }) + '\n', exitCode: 1 };
}

function integer(value, fallback, min, max) {
  if (value === undefined) return fallback;
  requireValue(typeof value === 'string' && /^(0|[1-9][0-9]*)$/u.test(value),
    'CENSUS_OPTION_INVALID', 'A census count or byte offset must be an unsigned integer.');
  const result = Number(value);
  requireValue(Number.isSafeInteger(result) && result >= min && result <= max,
    'CENSUS_OPTION_INVALID', 'A census option is outside its supported range.');
  return result;
}

async function defaultReadInput({ operationContext }) {
  requireExecutionBudget(operationContext);
  requireValue(!process.stdin.isTTY, 'CENSUS_INPUT_REQUIRED', 'Pipe an explicitly supplied normalized observation to --input -.');
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    requireValue(size <= MAX_INPUT_BYTES, 'CENSUS_INPUT_TOO_LARGE', 'The normalized observation exceeds one MiB.');
    chunks.push(bytes);
    requireExecutionBudget(operationContext);
  }
  return Buffer.concat(chunks);
}

function decodeObservation(value, expectedSha256) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
  requireValue(bytes.length > 0 && bytes.length <= MAX_INPUT_BYTES,
    'CENSUS_INPUT_TOO_LARGE', 'Supply a nonempty normalized observation no larger than one MiB.');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  requireValue(expectedSha256 === undefined || SHA.test(expectedSha256),
    'CENSUS_INPUT_INVALID', 'The expected checksum must be a complete SHA-256.');
  requireValue(expectedSha256 === undefined || expectedSha256 === sha256,
    'CENSUS_INPUT_CHANGED', 'The observation bytes changed; retain the intended snapshot before continuing.');
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { requireValue(false, 'CENSUS_INPUT_INVALID', 'The normalized observation must be UTF-8 JSON.'); }
  requireValue(!sensitiveSourceRule(text), 'CENSUS_INPUT_SENSITIVE',
    'The observation contains sensitive material; supply only intentionally published normalized evidence.');
  let data;
  try { data = JSON.parse(text); }
  catch { requireValue(false, 'CENSUS_INPUT_INVALID', 'The normalized observation must be valid JSON.'); }
  requireValue(data && typeof data === 'object' && !Array.isArray(data),
    'CENSUS_INPUT_INVALID', 'The normalized observation must be one JSON object.');
  const pending = [data];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string') requireValue(!sensitiveSourceRule(value), 'CENSUS_INPUT_SENSITIVE',
      'The observation contains sensitive material; supply only intentionally published normalized evidence.');
    else if (value && typeof value === 'object') for (const child of Object.values(value)) pending.push(child);
  }
  return { data, sha256 };
}

export { decodeObservation as decodeAgentCensusObservation };

// Usage records supply attribution hints. Token totals, session start clocks and
// importedAt do not prove an agent action or a verified outcome. One existing
// read-only ledger snapshot is reused; there is no import, helper launch or store.
function attachUsageHints(data, profile, asOf, operationContext) {
  const cutoff = normalizeUsageTime(asOf);
  requireValue(cutoff !== null, 'CENSUS_TIME_INVALID', 'A fixed explicit as-of time with time zone is required.');
  requireValue(Array.isArray(data.machines), 'CENSUS_INPUT_INVALID', 'Declare the observed machines.');
  const from = new Date(Date.parse(cutoff) - 3600000).toISOString();
  const addCoverage = (status, reason, reference, events = []) => ({
    ...data, events: [...(data.events || []), ...events],
    coverage: [...(data.coverage || []), ...data.machines.map(machineId => ({
      machineId, source: 'usage', from, to: cutoff, status, reason, evidenceRef: reference,
    }))],
  });
  if (profile.usage === undefined)
    return addCoverage('unavailable', 'USAGE_NOT_CONFIGURED', 'usage:configuration-unavailable');
  let view;
  try { view = readUsage(profile, {}, { operationContext }); }
  catch (error) {
    const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,79}$/u.test(error.code)
      ? error.code : 'USAGE_READ_FAILED';
    return addCoverage('unavailable', 'USAGE_READ_UNAVAILABLE:' + code, 'usage:unavailable');
  }
  requireValue(view.projectId === data.projectId,
    'CENSUS_PROJECT_MISMATCH', 'The usage ledger and observation must belong to the same project.');
  const digest = usageDigest(view);
  const knownMachines = new Set(data.machines);
  const hints = view.records.filter(record => record.agentId && knownMachines.has(record.machineId))
    .map(record => ({
      id: 'usage:' + record.id, source: 'usage', sourceId: record.source?.sourceId || 'usage-ledger',
      machineId: record.machineId, occurredAt: record.timestamp,
      actorId: record.agentId, actorName: null, kind: 'unknown',
      action: 'Usage attribution only; no independently observed action.',
      role: record.role || null, task: record.taskId || null,
      evidenceRef: 'usage:' + digest + ':' + record.id,
    }));
  const reasons = ['USAGE_ATTRIBUTION_IS_NOT_ACTION_PROOF',
    'OBSERVED_RECORDS=' + view.records.length, 'ATTRIBUTED_HINTS=' + hints.length,
    'CONFLICTS=' + view.conflicts, 'EXCLUDED_RECORDS=' + view.excludedRecords,
    ...(view.nextOffset === null ? [] : ['USAGE_VIEW_PAGINATED']),
    ...(view.coverage?.complete === true ? [] : ['USAGE_COVERAGE_INCOMPLETE']),
    ...(view.coverage?.reasons || []).filter(code => /^[A-Z][A-Z0-9_]{1,79}$/u.test(code)).slice(0, 8),
  ];
  return addCoverage('partial', reasons.join('; '), 'usage:' + digest, hints);
}

export async function runAgentCensusCLI({ flags, positional }, {
  cwd = process.cwd(), readInput = defaultReadInput, operationContext,
  loadProfile = discoverProject, readSource = readValidatedSourceFile,
} = {}) {
  try {
    if (flags.help || positional.length === 1) return output({
      ok: true, kind: 'agent-census-help',
      usage: [
        'nomera-shift agents summary --source PATH --project PATH --as-of ISO [--timezone AREA/CITY]',
        'nomera-shift agents summary --input - --project-id ID --as-of ISO',
        'nomera-shift agents page --source PATH --project PATH --as-of ISO --section names|roster|roles|coverage',
        'nomera-shift agents page --input - --project-id ID --as-of ISO --section names --offset N --snapshot HASH',
      ],
      notes: ['Read-only. No task, profile, source or capture is created or changed.',
        'Source reads retain existing project policy; stdin consumes explicitly supplied data and never opens a profile.',
        'Fixed as-of and snapshot bind all 60/30/15-minute counts and pages.',
        'Use names for a compact named list; roster retains all historical evidence.',
        'Optional --usage yes reuses attribution hints; token usage alone never counts as activity.'],
    });
    const action = positional[1];
    requireValue(['summary', 'page'].includes(action) && positional.length === 2,
      'COMMAND_UNKNOWN', 'Use agents summary or agents page.');
    const allowed = new Set([...COMMON, ...(action === 'page' ? PAGE : [])]);
    for (const key of Object.keys(flags)) requireValue(allowed.has(key),
      'OPTION_UNKNOWN', 'An option is not valid for this census command.');
    requireValue(flags.usage === undefined || ['yes', 'no'].includes(flags.usage),
      'CENSUS_OPTION_INVALID', '--usage accepts yes or no.');
    requireValue((typeof flags.source === 'string') !== (flags.input !== undefined),
      'CENSUS_INPUT_REQUIRED', 'Select one configured --source or explicitly supplied --input -.');
    let profile = null;
    let context;
    let observed;
    if (flags.input !== undefined) {
      requireValue(flags.input === '-' && flags.project === undefined && flags.usage !== 'yes',
        'CENSUS_INPUT_INVALID', 'Stdin accepts --input - with --project-id and no profile or usage lookup.');
      requireValue(typeof flags['project-id'] === 'string' && flags['project-id'].length > 0,
        'PROJECT_REQUIRED', 'Bind supplied stdin evidence with --project-id.');
      context = createExecutionContext({ operationContext });
      const bytes = await awaitExecutionPhase(
        () => readInput({ operationContext: context }), context, { allowExpiredResult: true });
      observed = decodeObservation(bytes, flags.sha256);
    } else {
      requireValue(typeof flags.project === 'string' && flags.project.length > 0 && flags['project-id'] === undefined,
        'PROJECT_REQUIRED', 'Configured source reads require an explicit --project.');
      context = createExecutionContext({ operationContext });
      // Preserve source-only restrictions. A census is not a new task-store or
      // source-only capability grant and never loads native task helpers.
      profile = loadProfile(cwd, flags.project, {
        purpose: 'task', capability: 'census', resolveArtifactRoots: false, validateCapabilityProfiles: false,
      }, { operationContext: context });
      const result = readSource(profile, { path: flags.source,
        ...(flags.sha256 === undefined ? {} : { sha256: flags.sha256 }) }, { operationContext: context });
      observed = decodeObservation(result.bytes, flags.sha256);
    }
    const projectId = profile?.projectId ?? flags['project-id'];
    requireValue(observed.data.projectId === projectId,
      'CENSUS_PROJECT_MISMATCH', 'The selected project and normalized observation must match.');
    const data = flags.usage === 'yes' ? attachUsageHints(observed.data, profile, flags['as-of'] ?? observed.data.asOf, context) : observed.data;
    const report = buildAgentCensus(data, {
      asOf: flags['as-of'] ?? data.asOf,
      timezone: flags.timezone ?? data.timezone ?? 'UTC',
      freshnessMinutes: integer(flags['freshness-minutes'], 30, 1, 60),
    });
    if (action === 'summary') return output(censusSummary(report));
    return output(censusPage(report, {
      section: flags.section ?? 'roster',
      offset: integer(flags.offset, 0, 0, Number.MAX_SAFE_INTEGER),
      snapshot: flags.snapshot ?? null,
      limitBytes: integer(flags['limit-bytes'], 900, 64, 1200),
    }));
  } catch (error) { return safeError(error); }
}
