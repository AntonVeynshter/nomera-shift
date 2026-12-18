# Assemble an agent observation from retained evidence

The observation module is a pure boundary between an explicit run descriptor and the existing agent census input. It consumes evidence already retained by an authorized caller. It does not collect history, inspect a profile, read a file, contact a device, start a process, change assignments or publish anything.

Import both exports from the same qualified Shift release:

```js
import {
  OBSERVATION_RUN_SCHEMA,
  assembleAgentObservation,
} from './src/agent-observation.mjs';

const { observation, assembly } = assembleAgentObservation(descriptorJsonText);
```

OBSERVATION_RUN_SCHEMA is shift.agent-observation-run.v1. The function accepts one JSON string and returns two plain JSON values. observation uses the existing shift.agent-evidence.v1 schema. It is not a census report and does not compute live-agent totals. Feed it to the existing census consumer under that consumer's normal qualification.

## Input and output limits

The input must be a well-formed Unicode JSON string whose UTF-8 encoding is at most 32 MiB. JSON is parsed once. Host objects, functions, callbacks, buffers and executable loaders are not accepted. The parsed data must contain finite numbers, at most 500000 values and no more than 32 levels of nesting. Escaped unpaired surrogates are rejected as well.

The final observation, serialized as JSON.stringify(observation) plus LF in UTF-8, must fit 1 MiB. The function rejects a larger observation; it never removes final events, role rows or text to fit. Assembly metadata has a separate 32 MiB ceiling. Recognized credential signatures in either returned value are rejected using the same source-policy rules, including decoded string values and keys.

The existing DC normalizer may already omit events or diagnostics under its explicit per-source output budget. Its counters, omission metadata and diagnostics are preserved. That bounded normalization is different from silently trimming the assembled observation.

| Array | Maximum |
|---|---:|
| Declared machines and DC source entries |64|
| Retained records per available DC source |10000|
| Identity metadata rows |10000|
| Supplemental events |100000|
| Supplemental coverage rows |4096|
| Role snapshot rows |4096|

At least one machine is required. Identifiers are nonempty, trimmed, control-free strings of at most 256 UTF-8 bytes. Machine IDs are distinct; UUID spellings differing only in case are not distinct. Source IDs must also be distinct across DC entries. Display timezone is an explicit supported Intl timezone of at most 100 bytes. The required scope is a nonempty bounded string of at most 16000 bytes.

## Run descriptor

All following top-level fields are required:

| Field | Meaning |
|---|---|
| schema | OBSERVATION_RUN_SCHEMA |
| runId, projectId | Explicit run and project identifiers |
| asOf | One explicit timestamp with Z or a numeric UTC offset |
| timezone | Display timezone only |
| machines | Distinct declared source-machine IDs, in desired output order |
| cutoffEvidenceRef | Explicit proof reference for the chosen cutoff |
| desktopCommander | Exactly one available or unavailable entry per machine |
| identities | Already-qualified primary session metadata, possibly empty |
| supplementalEvents | Already-qualified Git, files or usage events, possibly empty |
| supplementalCoverage | Already-qualified Git, files or usage coverage, possibly empty |
| roleSnapshot | One native snapshot object or null |
| scope | Caller-declared scope and limitations |

The module normalizes asOf through normalizeUsageTime and derives from=asOf−60 minutes once. All interval comparisons use that helper. It does not use the wall clock or the display timezone to interpret source timestamps.

Unknown descriptor metadata is not executed or discovered. Only documented fields are projected, while descriptorDigest binds the complete parsed JSON value. This digest uses usageDigest: SHA-256 of JSON.stringify(value) plus LF, UTF-8. It is not the hash of the original file bytes, whitespace or an external artifact.

## Available Desktop Commander source

The shape is:

```js
{
  machineId,
  status: 'available',
  records,
  policy,
  capture,
  clockEvidence
}
```

records preserves output-free retained wrappers: {eventIndex,event}. Each wrapper needs a nonnegative safe-integer origin index. Duplicate indices remain for the existing normalizer to classify and count; the assembler does not renumber them. Each event must be a record whose toolName exactly matches the declared start_process filter; contradictory, missing or malformed tool records are rejected. An own event.output property is forbidden, including a null output. Other unsupported event contents remain subject to the normalizer's existing unknown-time or unattributed-command handling.

policy is the existing agent-census-dc policy. It must explicitly bind projectId and machineId to this descriptor and source, and from/to to the normalized common hour. sourceId, sourceReference, sourceSha256 and captureLimit are required here. Supply the shell, exact trustedInvocationPrefixes, commandRules and option arities through the permitted project policy. Normalizer policy limits still apply.

A sourceSha256 is a declared SHA-256 provenance value. The caller must separately verify exact retained source bytes. This pure function cannot verify an external file's bytes or authenticate the source. It never infers invocation prefixes from a path, machine name or release directory. A timeNormalizer property is forbidden, even null; this API accepts no callbacks.

capture must contain:

```js
{
  since,
  requestedAt,
  completedAt,
  toolName: 'start_process',
  maxResults,
  retainedRecords,
  outputProjection: 'removed-before-persistence',
  originalOmissionCount
}
```

since must equal the common from instant. requestedAt must be at or after asOf, and completedAt at or after requestedAt. maxResults is a positive safe integer no greater than 10000 and must equal policy.captureLimit. retainedRecords must equal records.length, and the number of records must not exceed maxResults.

originalOmissionCount is null when the producer's omission count is unknown, or an explicitly supplied nonnegative safe integer. It never defaults to 0. The output-free projection does not prove how many output fields the collector actually removed: some fields may already have been absent. Therefore coverage.outputProjection.removedByCollector is null with an explicit unknown-count reason. It is not inferred from records.length or normalizer missingOutputs, and remains separate from original producer omissions.

Only these capture fields are projected. A capture or storage host in other supplied metadata does not become an event's actor machine. Normalized DC events use the exact source entry's declared machine through the matching policy.

## Clock evidence and unknown local time

clockEvidence is null or a record containing:

```js
{ observedAt, from, to, utcOffset, evidenceRef }
```

A declared policy.sourceClock uses the existing exact format MM/DD/YYYY, HH:mm:ss and a literal UTC offset such as +02:00. It is applied only when all these conditions hold:

- Clock proof observedAt is inside the common inclusive hour [from,asOf].
- The evidence applicability interval covers that whole hour; it may be wider.
- The evidence offset exactly matches policy.sourceClock.utcOffset.
- A bounded, nonempty evidenceRef is supplied.

A post-cutoff clock observation is intentionally insufficient for this contract. The assembler removes sourceClock from the effective normalization policy when applicability is absent or insufficient. Local timestamps then remain unknown. Explicit ISO timestamps with their own offset remain usable through the existing normalizer. There is no second local-timestamp parser, fixed seasonal offset, inferred DST rule or fallback to the capture host's timezone.

A structurally invalid declared offset or an explicit offset contradiction is rejected. Missing evidence fields or unparseable evidence times result in unknown binding. The projected clock metadata contains only the five declared fields, with unavailable fields represented as null. These checks validate declared consistency, not authenticity.

| clockDisposition | clockReason |
|---|---|
| applied | CLOCK_EVIDENCE_APPLIED |
| unknown | NO_CLOCK_POLICY |
| unknown | CLOCK_EVIDENCE_MISSING |
| unknown | CLOCK_EVIDENCE_INCOMPLETE |
| unknown | CLOCK_OBSERVATION_OUTSIDE_WINDOW |
| unknown | CLOCK_INTERVAL_INCOMPLETE |
| unavailable | SOURCE_UNAVAILABLE |

For an available source, these metadata appear in observation.coverage and assembly.sources. They never promote partial coverage to complete.

## Unavailable Desktop Commander source

Use the explicit shape:

```js
{
  machineId,
  status: 'unavailable',
  sourceId,
  evidenceRef,
  reason
}
```

Provide a bounded concrete refusal or availability reason and proof reference. An unavailable source must not also contain records, policy, capture or clockEvidence. It produces one unavailable DC coverage cell for the common interval and no events. Its assembly entry has null capture, clockEvidence and normalization. It does not report a zero-activity conclusion.

## Supplied Git, file and usage evidence

Supplemental events and coverage must use source git, files or usage and an exactly declared machineId. Supplemental desktop-commander evidence is rejected so the same source cannot bypass the descriptor's DC binding. Native history is not a supported source.

Events retain all supplied row fields. They need bounded id/sourceId, one of the existing census kinds and an occurredAt inside the common inclusive hour. Kinds remain agent_action, verified_result, heartbeat, file_indication, status_poll or unknown as supplied. The assembler does not upgrade a kind, infer an executor from a Git author or mtime, attach an assignment recipient, or join task metadata into an action.

Supplemental coverage retains all supplied row fields. Its from/to interval must be ordered and entirely inside the common hour, with status complete, partial or unavailable. Coverage outside the hour is rejected, unlike the wider applicability interval allowed for clock proof. Missing supplemental evidence is not discovered by this function; the caller must retain concrete gaps and refusals.

These rows are caller-qualified inputs. The existing census still owns ordinary proof checks, duplicate handling, identity conflicts and exclusion of insufficiently supported activity. The assembler does not authenticate a caller's assertion that an event is verified_result.

## Identity metadata

Identity records are forwarded without fixed counts, inferred aliases, new session types or parent joins. A supplied at or observedAt must be a supported instant at or before asOf. Older historical metadata is allowed; absent or null times remain absent or null. Future or invalid explicit identity times are rejected.

No role, machine owner, directory name, neighboring command or recipient establishes identity or parentage here. Empty identity metadata remains unknown to the downstream census unless another explicit source proves it.

## Native role snapshot

The shape is:

```js
{
  observedAt,
  evidenceRef,
  rows,
  coverage
}
```

observedAt must be at or before asOf, and evidenceRef must identify the supplied whole snapshot. rows and coverage are forwarded as records with their full supplied fields. Null-role rows, openTasks, openTasksCoverage, assignmentObservedAt, lastKnownAssignment, text, counters, array order and supplied role scope remain unchanged.

Only absent or null top-level observedAt/evidenceRef metadata is filled from the snapshot. A pre-existing row or coverage observedAt must represent the same normalized instant; equivalent Z and +00:00 spellings are accepted and their original strings retained. Existing bounded row or coverage evidenceRef values are kept. Nested assignmentObservedAt and lease fields are never retimed, replaced or interpreted as activity.

The assembler does not assume a fixed number of roles, mark full project coverage, omit unclassified work, add expired holders or equate a live lease with fresh work. The caller must supply complete rows from the same native snapshot, following its existing immutable details when summaries contain stubs.

A null snapshot produces roles:[] and roleCoverage.status='unavailable' with a concrete unknown-work reason. It is not an empty work queue.

## Result metadata and determinism

observation contains schema, projectId, normalized asOf, timezone, machines, identities, events, coverage, roles, roleCoverage and scope. DC source entries are processed in declared machine order, followed by supplied supplemental rows in their original order.

assembly has schema shift.agent-observation-assembly.v1, runId, projectId, asOf, from, descriptorDigest, digestEncoding, cutoffEvidenceRef, sources and limitations. Each source entry is:

```js
{
  machineId,
  sourceId,
  status,
  clockDisposition,
  clockReason,
  clockEvidence,
  capture,
  normalization
}
```

For available sources, normalization is the full existing dcNormalization metadata, including inputSnapshot, declaredSourceSha256, diagnostics, diagnosticCount, omittedDiagnostics and omittedEventsByKind. Coverage preserves all 11 normalizer counters, retainedFrom/retainedTo, missingIntervals, source references, rejection reasons and limit metadata. missingOutputs reflects in-window output-free rows; outputProjection.removedByCollector remains unknown, and outputProjection.originalDcOmissionCount is a separate producer declaration.

Identical input text yields identical output data. No current time, environment lookup, filesystem state, automatic capture, external locator fetch or dynamic import contributes to the result.

## Errors and scope

| Error code | Meaning |
|---|---|
| OBSERVATION_RUN_INVALID | Invalid JSON/data shape, inconsistent source/capture binding, unsupported explicit time or conflicting snapshot metadata |
| OBSERVATION_RUN_LIMIT | Input bytes, nesting, value count or array bound exceeded |
| OBSERVATION_OUTPUT_LIMIT | Final observation or assembly metadata exceeds its output bound; no final-size trimming |
| OBSERVATION_SENSITIVE_DATA | A recognized credential signature would appear in returned data |
| Existing DC_* codes | The existing normalizer rejected its policy, input or output budget |

Error messages contain static explanations rather than raw command bodies or private values.

This module supplies a reusable assembly boundary only. Acquisition, source-byte hashing, permitted profile selection, primary identity qualification, durable proof retention, publication and installed consumer acceptance remain explicit caller/owner work. A historical qualified descriptor remains a fixture; collecting a fresh slice requires new permitted source observations and a newly fixed cutoff before all history requests.
