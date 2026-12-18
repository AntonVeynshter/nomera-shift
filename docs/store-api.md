# Authoritative store API

[Store](../src/store.mjs) owns Shift task and ownership policy. It persists one
project authority through in-process `node:sqlite`. Ordinary project
initialization selects `.nomera-shift/coordination.sqlite`; opening an existing
authority requires an absolute `dbPath` and the matching `projectId`.

```js
import { openStore } from './src/store.mjs';

const store = openStore({
  dbPath: '/absolute/project/.nomera-shift/coordination.sqlite',
  projectId: 'example-project',
  adapter: 'sqlite',
  authorize,
  verifyEvidence,
  verifyInspection,
  verifyLaunch,
  inspectReviewEvidence,
});

try {
  const task = store.getTask('task-123');
  // Observe first, then retain the original mutation arguments before dispatch.
} finally {
  store.close();
}
```

Methods and trusted hooks are synchronous. A caller's claim such as
`passed: true` is not an evidence adapter. Actors provide provenance; their
names and role strings do not authenticate a caller or grant authority.
The filesystem owner and in-process adapters are trusted.

Opening defaults to `initialize: false`; diagnostics and the standalone read
exports never create a replacement authority. Initialization and portable import
are explicit operations. `readOnly: true` prevents native writes and scheduled
cleanup. `leaseMs` defaults to 3600000 and must be a positive safe integer with a
representable computed UTC expiry. Production omits the `now` fixture override
and uses the selected machine's clock. An operation context/deadline controls
elapsed execution budget separately from UTC lease and receipt times.
Internal storage revision tokens are opaque decimal strings; public task
revisions, assignment generations, renewal numbers and event sequences are safe
integers.

The domain contracts are S00,
M01, M02 and
M03. This page describes the direct JavaScript Store
API. CLI/MCP presentation has its own M13
contract; a direct Store result does not establish transport or installed-system
acceptance.

## Context and methods

A task mutation uses this context:

```js
{
  requestId,                 // stable ID for this original logical mutation
  actor: { sessionUuid, name, role },
  expectedRevision,          // observed task revision; omitted for create
  assignmentId,              // observed assignment ID, or null when unassigned
  assignmentGeneration,      // observed persisted epoch, including unassigned work
  expectedRenewalNumber,     // required for renew; originally observed counter
}
```

`sessionUuid` is a UUID and is normalized to lowercase. Actor name and optional
role are nonblank strings of at most 200 UTF-16 units; omitted role becomes
`null`. Request and task IDs are nonblank strings of at most 200 UTF-16 units.
Existing-task writes require a positive safe `expectedRevision`. Holder and
ownership-changing operations additionally require the observed assignment
identity and nonnegative generation. Never replace a missing observation with
zero, except when zero was actually read. `assignmentGeneration` belongs in the
context, not mutation input. A new task starts unassigned at generation zero.

Each mutation accepts an optional final `options` argument. The normal return is
a short receipt; `{ includeOutcome: true }` returns
`{ result: shortReceipt, replayed }`. See renewal provenance below for the
separate per-call `outcomeContext` option. Read methods do not claim or renew work.

| Method | Input and behavior |
|---|---|
| `createTask(input, ctx, options)` | Title and acceptance; optional ID, source, priority, role, resource, dependencies and next action. Creates revision 1 in `open`. |
| `getTask(id)` | Detached, complete current task, including retained comments and run history. |
| `editTask(id, changes, ctx, options)` | Supported task fields; role/resource changes also fence ownership. Material edits invalidate affected acceptance. |
| `cancelTask(id, { reason }, ctx, options)` | Records `cancelled` with reason `not_relevant`; preserves a live or unknown operation and its custody. |
| `reopenTask(id, { reason, nextAction? }, ctx, options)` | Reopens completed, cancelled or author-wait work, advancing the ownership generation and retiring previous acceptance. |
| `nextTask(filters)` | Advisory dependency and resource selection. The default returns a task or null. With `personal: true` and a trusted `actor`, returns `{ task, selection }` for [personal recommendations](agent-guide.md#personal-recommendations). Optional `skip` and `focusTaskIds` filter the personal queue. |
| `claimTask(id, input, ctx, options)` | New assignment, or explicit `continueExisting: true` for a live assignment of the same holder. Continuation does not extend its lease. |
| `renewTask(id, { progress, evidence, nextAction? }, ctx, options)` | Eventless checkpoint and lease replacement, guarded by the original renewal counter. |
| `releaseTask(id, { reason, nextAction, evidence? }, ctx, options)` | Live holder or scoped coordinator releases ownership. No run is required. Only for a named, expired last assignment on an active task, a scoped coordinator may settle a pending run in the same event. The trusted adapter passes `options.releaseInspection` separately from the request and `verifyInspection` must confirm completion or failure of that run. Other pending runs retain custody. |
| `takeoverTask(id, { reason, nextAction }, ctx, options)` | Replaces the exact observed expired assignment after authority/capacity checks. |
| `transferTask(id, { to, reason }, ctx, options)` | Current live holder transfers to a named actor. |
| `reassignTask(id, { to, reason }, ctx, options)` | Scoped coordinator changes the recipient without relying on the old holder's approval. |
| `bindResource(id, { resource }, ctx, options)` | Live holder binds a previously unset portable resource before any operation. |
| `commentTask(id, { text, kind? }, ctx, options)` | Permanent note or question; default kind is `note`. |
| `markQuestionRead(id, questionId, ctx, options)` | Records awareness, without resolving the question or renewing ownership. |
| `resolveQuestion(id, questionId, { resolution }, ctx, options)` | Records the authorized answer separately. |
| `authorizeLaunchTask(id, { reservation }, ctx, options)` | Commits a verified launch grant, task link and resource custody before any spawn. |
| `waitTask(id, { run, inspection?, nextAction, release? }, ctx, options)` | Links/observes the same run; optional release preserves unresolved run custody. |
| `resumeTask(id, { inspection }, ctx, options)` | Records a trusted observation of the existing run; never launches or restarts it. |
| `reviewTask(id, { decision, rationale, artifactRef }, ctx, options)` | Stores a pinned technical review of a manual/textual criterion. |
| `finishTask(id, { verification }, ctx, options)` | Live holder, configured authority and trusted evidence; rejects unresolved blockers, questions, dependencies or runs. |
| `recordAuthorAcceptance(id, { decision, evidence }, ctx, options)` | Separate authorized owner decision after technical acceptance. |
| `getRoleContext(roleIds, filters)` / `getRolePolicy(query)` | Observes responsibility, capacity and the effective stored policy; never activates configuration. |
| `updateRolePolicy(input, ctx, options)` | Authorized policy change; context has `requestId`, `actor` and observed `expectedPolicyRevision`, explicitly `null` for an absent policy. |
| `getRequest(id, options)` / `getRequestEvidence(id, options)` | Looks up original request evidence without executing the mutation. |
| `events({ afterSeq = 0, taskId = null, limit = 100 })` | Ordered permanent events, limit 1–1000. Returns `{ items, nextSeq, hasMore }`. |
| `events({ taskId, beforeSeq, limit = 100 })` | Store-only reverse read for one task. Explicit null starts at the newest event. When `hasMore` is true use `nextSeq` as the exclusive `beforeSeq`. The forward cursor must stay at zero. |
| `close()` | Closes this Store handle; never terminates an external workload. |

An ordinary new claim must pass dependencies, blockers, policy capacity and named
resource checks. `claimTask(..., { prepare: true }, ...)` is a separately
authorized preparation claim for fresh, unassigned work with a named role and
resource and no operation history. It cannot also request continuation.
Preparation does not bypass fresh launch or finish checks.

One SQLite transaction fences the target, relevant task and policy reads, named
resources and applicable lease deadline, then commits task/ownership changes,
the event when applicable, and the short receipt. Definite contention permits a
bounded internal replan with the same intent. Uncertain commit handling performs
receipt reconciliation rather than resubmitting the mutation. Trusted external
hook observations are retained for that attempt; a new uncached observation is
not run inside the retained writer. See [Store](../src/store.mjs) and
[native transaction handling](../src/sqlite-client.mjs).

## Short receipts and current state

A successful mutation returns this bounded receipt, not a task snapshot:

```js
{
  requestId, digest, operation, actorId, projectId,
  target: { kind, id },
  at, expiresAt,
  revision, eventSeq,
  result: { /* bounded scalar effects for this operation */ },
}
```

`digest` is the original canonical request's lowercase SHA-256. `at` is the recorded UTC mutation
time and the top-level `expiresAt` is exactly 24 hours later. A receipt is live
only while the host UTC time is strictly before that expiry. Lookup and replay
do not extend it. `revision` is the committed task or policy revision.
`eventSeq` is the permanent event number, except that eventless renewal returns
`null`.

The `result` object admits only the scalar fields below. Fields are
operation-specific; an absent value is not a fabricated null or empty record.

| Operation/result family | Scalar effects |
|---|---|
| Task mutations | `state` |
| Claim, renew, transfer, reassign, takeover | Present assignment's `assignmentId`, `assignmentGeneration`, `renewalNumber`, `expiresAt` |
| Release | Advanced `assignmentGeneration`; no current assignment ID or lease after release; `runId` if retained |
| Continuing/preparing a claim | `continued` and/or `preparation` when recorded |
| Comment/question | `commentId` or `questionId` |
| Launch | `runId`, `grantId`, `commandDigest`, `attemptId`, `assignmentId` |
| Wait, resume, finish, technical review | `runId` when a current run exists |
| Technical review | `reviewRef`, `decision` |
| Author acceptance | `decision` |
| Role-policy update | `policyRevision`, `changedCount`, `removedCount`, `roleCount` |

The general scalar schema also admits `status`. It contains no original input,
free-form progress, full task, comments, run history or arbitrary extension keys.
An ownership transition's archived previous assignment and the original
request identity fields described below belong to permanent event details.
The receipt's top-level `expiresAt` is its retention deadline;
`result.expiresAt` is the assignment's lease deadline. They answer different
questions.

The UTF-8 JSON receipt cap is 2048 bytes when all checked ID fields are at most
64 UTF-16 units, otherwise 4096 bytes. Oversized receipts fail with
`RECEIPT_TOO_LARGE`. These direct receipt limits do not promise that the same
value plus CLI/MCP framing fits a transport envelope.

Read current state explicitly after a successful mutation if needed:

```js
const receipt = store.claimTask(task.id, {}, originalContext);
const current = store.getTask(task.id);
```

The second value is a new observation and may include a peer's later change.
If its read fails, preserve the known receipt. Do not replace a historical result
with current state or report the mutation as uncommitted because its later
projection failed. The scalar contract and conversion are defined in
[short receipts](../src/sqlite-short-receipt.mjs) and
[original-result compaction](../src/sqlite-growth-import.mjs).

## Request identity, replay and outcome provenance

For task writes, the canonical intent binds `projectId`, operation, target,
normalized actor, expected task revision, assignment ID, supplied assignment
generation, input, and the originally supplied renewal counter for `renew`.
Role-policy writes bind their observed policy revision instead. The request ID
indexes that intent; per-call outcome/presentation options are not part of its
digest. Preserve the exact original operands before dispatch. Refreshing the
revision, generation, holder, counter or input creates different intent.

An identical live receipt returns the original short receipt without additional
effects, even if today's ownership, policy, lease or task has changed. A
different digest under the same request ID fails with `REQUEST_ID_CONFLICT`.
With `includeOutcome: true`, an acknowledged fresh commit has
`replayed: false`; historical, concurrent or recovered receipt results have
`replayed: true`. That metadata never authorizes another process start.

`store.getRequest(id, { expectedDigest? })` returns a compatibility lookup wrapper:

```js
{
  requestId, digest, operation, at, expiresAt,
  result: shortReceipt,
}
```

It has no `request` body. The wrapper's `result` is the whole short receipt;
the receipt's own `result` is its bounded scalar effects. Direct mutation
returns have no extra lookup wrapper.

A lookup without `expectedDigest` observes a request ID; it does not compare
new caller arguments with the original intent. In particular, `getRequest(id)`
can raise `ALREADY_COMMITTED` before the caller has compared its new arguments.
Neither lookup returns the original input, observed revision/assignment fields,
actor name or optional-role presence. Short result counters and today's task
cannot reconstruct those operands. For comparison, call the owning mutation
with the complete retained original operands, or supply their original canonical
digest to read-only evidence lookup. Actor ID, operation and target alone are
insufficient to establish identical intent.

New events retain the following original domain facts alongside the existing
actor, before-revision, request ID and subject identity evidence:

| Event | Retained original facts |
|---|---|
| `create` with a deployment criterion | `requestDeploymentPins` contains the original `expectedBinding`, `manifestSha256` and `bindingSha256`, or is null when that native criterion is incompatible with the public deployment form. |
| `role_policy_update` | `requestSeedCompatible` records whether the original input has exactly the explicit `upsert`/`remove` array fields, empty `remove`, and an explicit null expected policy revision. |
| `claim` | `assignmentGenerationBefore` is the generation observed before the claim changes ownership. |
| `bind_resource`, `resume`, `wait` | `assignmentGenerationBefore` is the actually submitted generation, after the holder fence passes. |
| `finish` (`technical_acceptance` event) | `assignmentGenerationBefore` is the submitted generation checked by the original live-holder fence. |
| `author_acceptance` | `requestAssignmentId` is the submitted assignment ID normalized to null; `assignmentGenerationBefore` is the submitted generation or null when omitted. These values describe the request before acceptance or rejection changes task ownership. |
| `comment`, `question_read`, `question_resolve` | `requestAssignmentId` is the submitted assignment ID, normalized to null when omitted. `assignmentGenerationBefore` is the submitted number, or explicit null when the generation was omitted. |
| `wait` | `nextAction` is the exact submitted next action. `requestRunReceiptRefPresent` and `requestRunReceiptRef` describe the submitted `data.run.receiptRef`; `requestReleasePresent` and `requestRelease` describe the submitted `data.release`. |
| `wait`, `resume` with a verified inspection | `observation` contains only the inspection's original string-valued `runId`, `state`, `runnerState`, `receiptRef`, `observedAt` and `observationRef`, when present. |

For a deployment create, the event retains only those three derived pins from
the original compatible criterion. The current public binding is a flat scalar
record with its existing schema, project/deployment identity and matching
manifest/binding hashes; its JSON encoding must fit within 16 KiB of UTF-8.
The criterion's explicit deployment ID and description, and all other explicit
create operands, still belong to the caller's original intent comparison. A
nonempty description keeps its exact bytes, including whitespace-only input,
matching the existing public CLI contract without trimming.
Neither a later task criterion nor today's mapping replaces the retained pins.
An incompatible native deployment criterion remains accepted by the existing
native validation and gets a null pin value; no arbitrary native criterion body
is copied into the event. Ordinary nondeployment creates do not add this field.
A missing field on an older event is unavailable evidence. The create event's
before-revision is its existing zero baseline; an omitted expected revision in
the canonical create request remains null, so those values are not interchangeable.

For a policy update, the seed compatibility boolean is recorded after native
validation. Omitted arrays, a nonempty removal list, additional allowed native
settings, or a nonnull expected policy revision produce false even if the same
changed/removed role IDs would result. A true value is only an original-shape
fact: consumers still bind the original project, request, event, operation,
target, full normalized actor and explicit null policy revision. It is neither
a catalogue copy nor a fresh authority grant. Existing native policy validation,
the one canonical digest, authority witness and event coordinates are unchanged.

For comments and question read/resolve, the generic `assignmentBefore` still
identifies the task's owner at the time of the event. An independent caller may
have submitted no assignment fence; use the separate `requestAssignmentId`
when comparing the original request. An omitted generation remains different
from an explicit number in the canonical digest. New events record both fields;
a null `assignmentGenerationBefore` records an omitted generation. Supplying
null as the generation in a fresh mutation context remains invalid.
The question identity controls
recover these original conditions after reassignment and reopening, retain exact
replay and changed-intent refusals, and preserve the event after receipt cleanup.

For a fresh wait/resume inspection, `details.observation` is projected only after
`recordInspection` passes its existing run/state/resource, trusted-verifier and
instance-identity checks. The verified `runId` and normalized `state` are present;
optional string facts keep their exact values, including reference bytes and the
original observation-time spelling. Other inspection fields, instance/outcome
objects and full task/request bodies are not copied. This adds no input rule,
short-receipt field or canonical-request change. The trusted adapter still owns
observation validation and confirmed `observationRef` publication.
A wait without a fresh inspection omits `observation`, even when its task has an
older inspection. Missing fields on legacy observations/events remain missing;
never fill them from the task, current clock, driver or linked receipt. A saved
reference records the original publication; permanent event facts do not require
reading or republishing its temporary detail. This projection is presentation
evidence, not enough to reconstruct the complete original inspection input or
replace the canonical-digest comparison. The observation identity controls
cover actual runner validation/publication and native SQLite, later task/driver
changes, lease and receipt expiry, untrusted/mismatched observations, minimal
legacy inputs, supported legacy import and exact replay without new inspection.

For a wait, capture these fields before release changes ownership. A previously
bound `task.run` may keep an older receipt reference even when the new input
submits another one or omits it. The event records the submitted `data.run`
fact. Each presence flag is an explicit boolean on a new event. An absent field
has a false flag and null value. A present string receipt reference or boolean
release keeps its exact value, so omitted release and explicit false remain
different. A present value outside that public scalar type has a true flag and
null value; it cannot be treated as an omitted public field or reconstructed as a
public retry. No nonpublic object body, inspection, attempt or instance is copied
into these fields.

Historical events missing a required field retain a distinguishable gap; do not
substitute today's generation, task, run or default. For task replay, a caller still compares all
original public operands, the full normalized actor and fences against the one
canonical digest before accepting retained evidence. An explicit policy update
likewise retains its complete original canonical-input comparison. These facts do not restore
arbitrary request bodies or establish a general replay route for lost derived
inputs. The original-input controls
exercise live and expired receipts, later ownership, criterion/catalogue changes,
actual mapping deletion, the binding byte boundary, nonpublic forms and changed
intent without new effects.
The resource-binding controls also retain the
admitted generation across two handovers and reopening, independently of a later
assignment or a caller reconstructing its original request.
The terminal identity controls replay
finish and author decisions from their original events after acceptance or
rejection, preserving omitted assignment conditions. Rejection can advance the
current generation and remove the assignment; neither later fact replaces the
original request identity.

`store.getRequestEvidence(id, { expectedDigest? })` instead returns
`{ receipt, committed, journalChecked }`. `receipt` is that same live wrapper.
`committed` is minimal commit evidence with `requestId`, `digest`, operation,
actor/project, target, `at`, revision, event number and
`source: 'event' | 'expired_receipt'`.

| Evidence found | Lookup/replay meaning |
|---|---|
| Live receipt | `receipt` is nonnull, `committed` is null, `journalChecked: false`; exact mutation replay returns the original short result. |
| Matching permanent event, no live receipt | `committed` identifies the original event. `getRequest` or same-request mutation raises `ALREADY_COMMITTED`; it does not repeat the effect. |
| Expired receipt still physically retained, no event | Minimal `expired_receipt` proof can establish the eventless commit until cleanup removes that row; it does not restore a live reply. |
| No retained receipt or event | Both are null and `journalChecked: true`; `getRequest` returns null. This lookup does not prove that dispatch never happened. |
| Conflicting retained fingerprint | `REQUEST_ID_CONFLICT`; no repeat effect. |

`ALREADY_COMMITTED` keeps the original fingerprint/event and reports a separately
observed `currentRevision`. If current-state lookup is unavailable, the known
commit survives with a null current revision and an error summary. It is not the
original result. Expiry/cleanup never reconstructs a receipt from today's task.

A lost reply is reconciled under its original request ID. If the commit still
cannot be established, preserve the unknown outcome. `COMMIT_UNCONFIRMED` is
one uncertainty code; an uncertain renewal may retain its original guard error
code while adding `indeterminate: true`, `effect: 'unknown'`,
`currentAttemptEffect: 'absent'` and `retryable: false`.
The current failed guard did not write, but an earlier dispatch may have done so.
Read the outcome details and retained dispatch provenance together; the code by
itself is insufficient. The primary failure and any rollback/lookup failure are
kept separately.

For `renewTask`, the optional final argument may contain:

```js
{
  includeOutcome: true,
  outcomeContext: { priorDispatch: 'none' }, // or 'uncertain' / 'unspecified'
}
```

`none` means the calling layer actually knows this logical request was never
previously dispatched. `uncertain` records a possible earlier dispatch;
omission defaults to `unspecified`. This is per-call provenance outside the
canonical mutation intent, not a Store-wide switch or a client assertion of
success. The supplied object must have exactly one own enumerable key,
`priorDispatch`, with one of the three values above. A generated ID, a missing receipt and a matching current counter do not
establish `none`. A known fresh call may omit the option; it is not a required
flag for successful renewal. Actual uncertainty at commit is still reconciled
even when the caller started with `none`.

On an original renewal guard failure with `uncertain` or `unspecified`, Store
checks original request evidence before deciding what is known. If no retained
proof resolves it, preserve unknown. Passing `none` for a legitimate first
dispatch allows the guard refusal to remain a definite refusal of that fresh
attempt; it must not be used to relabel a lost reply. Read-only reconciliation
never refreshes operands or starts a workload.
See [Store reconciliation](../src/store.mjs) and
[indexed request evidence](../src/sqlite-request-records.mjs).

## Eventless renewal and ownership checkpoints

New assignments start at `renewalNumber: 0`. Renew with the revision, assignment
ID, generation and number observed for the original request:

```js
const observed = store.getTask(taskId);
const originalInput = {
  progress: 'Implementation ready for the recorded check',
  evidence: 'project-evidence:check-001',
  nextAction: 'Inspect the existing check result',
};
const originalContext = {
  requestId,
  actor,
  expectedRevision: observed.revision,
  assignmentId: observed.assignment.id,
  assignmentGeneration: observed.assignmentGeneration,
  expectedRenewalNumber: observed.assignment.renewalNumber,
};

// Retain these original objects before first dispatch.
const receipt = store.renewTask(taskId, originalInput, originalContext);
const committedNumber = receipt.result.renewalNumber;
const leaseExpiresAt = receipt.result.expiresAt;
```

Fresh renewal requires active work, the same live holder and matching observed
fences. `progress` and `evidence` are nonblank strings of at most 10000 UTF-16
units; supplied `nextAction` has the same rule. They are checkpoint references or
text, not independent verification or an automatic permanent comment.

In the same conditional write, renewal increments only the renewal counter by
one, replaces progress/evidence, records
`progressRef: { requestId }` and `renewedAt`, updates task `updatedAt`, replaces
a supplied next action, and sets lease expiry to current machine UTC plus
`leaseMs`. It leaves task revision, assignment ID/generation and permanent event
count unchanged. The short receipt has `eventSeq: null` and the unchanged task
revision. A clock rollback can produce an earlier valid expiry; renewal is not
`max(oldExpiry, now + leaseMs)`.

A missing/invalid originally observed number is `INVALID_INPUT`; unknown
stored renewal metadata is `RENEWAL_NUMBER_UNKNOWN`. Counter mismatch is
`RENEWAL_CONFLICT` and overflow is `RENEWAL_NUMBER_EXHAUSTED`.
Assignment/revision/expiry guards remain independent. Account for the provenance
rules above before treating any refusal as proof that an earlier dispatch had
no effect. Exact live replay returns the original number and expiry, without
another increment.

For a prepared renewal, Store sets the private native permission
`allowIndependentLedgerAdvance` only when the original external hook observed
no collection, no role-task selection was read, and every observed named
resource has its own compare-and-swap guard. This is separate from event
allocation: renewal always keeps `allocateEventSequence: false` and a null event.
An adapter honoring this permission may admit an unrelated ledger advance,
while retaining the policy revision, original lease, target native revision,
member read guards, assignment ID/generation, original renewal counter and
resource guards. The permission is outside canonical request bytes and receipts;
it grants no new task authority. The matching native adapter and measured
performance require their own composition checks.

Authorized reopen can retire a retained unnamed assignment with explicit null,
matching revision and generation. It preserves any unsettled run. A null
observation never authorizes holder operations. On author rejection the
permanent event keeps `previousAssignment` and `previousNextAction` in
addition to the original request operands and decision evidence.

A mutation retaining an unsettled run reserves task revisions for succession,
inspection and any mandatory reopen or unassigned administrative clearance.
A final successor may settle the original run on the last revision. If its
named lease expires, the existing coordinator release procedure applies
with verified terminal inspection. Insufficient room yields `REVISION_EXHAUSTED`.

The latest checkpoint persists with the assignment after its short receipt
expires. Ownership handover/release/takeover archives the previous assignment in
its permanent event; the new assignment gets a new ID/generation and starts its
own counter at zero. Claim continuation preserves the existing lease and counter.
An expired assignment remains stored until an explicit ownership transition;
expiry alone does not create an unassigned task.

A checkpoint does not reconstruct an expired receipt or prove the entire
historical sequence of renewals. Use `commentTask` for progress that must remain
as a permanent event. Never retry with a newly read counter under the old request
ID; first resolve what can be resolved using the original ID and operands.
See [renewal and ownership implementation](../src/store.mjs) and
M03.

## Technical review bound to a permanent event

`reviewTask(id, { decision, rationale, artifactRef }, ctx, options)` records a
manual/textual review without completing the task. Decision is `accepted` or
`rejected`; rationale and artifact reference are nonblank strings of at most
10000 UTF-16 units. Those three fields are the complete review input: enrichment
refuses extra request/input fields that cannot be preserved by its durable
binding protocol. The reviewer must observe the current assignment ID and
generation but need not hold it. Fresh finish still requires the live holder.

A manual criterion is nonblank text or an object with `type: 'manual'` and a
nonblank description. Optional `independentReview` contains exactly
`{ authors, subject }`: 1–256 distinct author UUIDs and
`subject: { ref, sha256, revision }`. A listed author cannot review that subject.
The subject reference is nonblank and at most 10000 UTF-16 units; revision is
nonblank and at most 200; neither contains NUL. The inspector must pin those
same declared values plus absolute `realPath` and nonnegative safe `bytes`.
Task-local independence constrains existing permission; it grants none itself.

Configure these trusted synchronous adapters:

| Adapter | Invocation and requirement |
|---|---|
| `authorize` | Receives `{ action, task, input, actor, projectId }`. Fresh `technical_review` and `finish` require exactly `true`. |
| `inspectReviewEvidence` | Receives `{ task, actor, input }`. Returns artifact `{ ref, realPath, sha256, bytes }`: matching artifact ref, absolute path, lowercase 64-digit SHA-256, nonnegative safe byte count; include pinned `subject` for independent review. |
| `verifyEvidence` | At review-based finish receives `{ task, actor, verification, reviewRecord, reviewedTask }`. Must return exactly `true`; resolving a record alone does not finish work. |

Thenable hook results raise `ASYNC_HOOK`. Artifact confinement, fresh bytes and
subject inspection belong to the trusted adapters. The binding resolver checks
retained pins and current task material; it performs no artifact filesystem I/O.
Hook counts are not mutation counts because guarded planning can reuse its
original trusted observation.
See [manual policy](../src/manual-review-policy.mjs) and
[Store adapters and methods](../src/store.mjs).

### Durable identity and material bindings

Review advances task revision by one and adds a `technical_review` event.
Native preparation enriches the transient record before persistence and stores
the identical record in `event.details.technicalReview` and
`task.currentTechnicalReview`.

| Record fields | Meaning |
|---|---|
| `schemaVersion: 1`, `bindingVersion: 1` | Review/binding versions, independent of the SQLite schema. |
| `ref`, `projectId`, `taskId`, `requestId` | Original identity; ref is exactly `review:<requestId>`. |
| `reviewer`, `decision`, `rationale`, `reviewedAt` | Original normalized actor, decision, rationale and event time. |
| `reviewedRevision`, `committedRevision` | Before-review revision and exactly that value plus one. |
| `criterionSha256`, `assignmentId`, `assignmentGeneration`, `holderSessionUuid`, `runId`, `runSha256` | Criterion, ownership and complete linked-run pins; absent run has null ID and the digest of null. |
| `artifact`, optional `subject` | Pinned evidence; subject also has `revision`. |
| `requestDigest`, `requestAssignmentGeneration` | Original digest and generation-field presence: `{ present: false }` or `{ present: true, value }`. |
| `resource`, `dependenciesSha256`, `questionsSha256` | Resource/null, sorted dependency identities and complete question material. |

The event keeps its own sequence outside that record. Validation cross-checks
project/task, actor, time, before/after revisions, unchanged state/assignment and
request ID. It reconstructs the original `technical_review` intent using the
reviewed revision, original actor/assignment fields and the three original input
fields, then verifies the original digest. Missing generation in a historical
request stays absent. Historical request, criterion and run hashes retain their
original canonical algorithm; new material hashes use the shared serializer.

Question material includes each question's `id`, `text`, `resolved` and
`resolution`. Complete comment coverage, including question `readBy` arrays,
is required even though read acknowledgements do not enter that digest.
Dependencies also require a complete retained array. Missing history is
unavailable evidence, not an empty list. See
[binding validation/enrichment](../src/technical-review-binding.mjs) and
[native persistence](../src/sqlite-client.mjs).

### Finish and the verifier DTO

For `finishTask(id, { verification }, ctx, options)`, set
`verification.ref` to the original `review:<requestId>`, retaining any other
fields required by the configured evidence adapter. An independent manual
criterion requires this authoritative review protocol.

Store resolves the reference through the permanent event and its indexed request
fingerprint, never through a temporary receipt or reply detail. The record must
be accepted, have valid current independence/subject pins, and exactly match
`task.currentTechnicalReview`. Current task revision must be at least the
review's committed revision; criterion, assignment/holder, run, resource,
dependencies and question material must still match. A later neutral revision
alone does not invalidate the review.

The recorded reviewer's current authority is checked again with
`action: 'technical_review'` and
`input: { decision, rationale, artifactRef, consumeReviewRef: record.ref }`,
using the current task and original reviewer. Saved attribution grants no
permanent permission.

The resolver supplies detached `reviewRecord` and this minimal verifier DTO:

```js
reviewedTask = {
  projectId: reviewRecord.projectId,
  id: reviewRecord.taskId,
  revision: reviewRecord.committedRevision,
  currentTechnicalReview: reviewRecord,
};
```

It is not a historical full-task snapshot. Do not expect old acceptance,
assignment, comments or run fields on `reviewedTask`; the separate `task`
argument is the complete current task. Fresh finish still checks the holder's
lease, authorization, blockers, completed run/dependencies, resolved questions
and trusted verification. It records technical acceptance and chooses
`awaiting_author` or `completed`. Exact live receipt replay remains historical
observation before fresh policy checks; it performs no new acceptance.

| Review refusal | Meaning |
|---|---|
| `UNSUPPORTED_CRITERION`, `INVALID_MANUAL_CRITERION` | Criterion cannot establish a supported manual review. |
| `INVALID_INDEPENDENT_REVIEW`, `REVIEW_AUTHOR_CONFLICT`, `REVIEW_SUBJECT_MISMATCH` | Malformed independence policy, author reviewing own subject, or changed subject pins. |
| `NOT_AUTHORIZED`, `EVIDENCE_UNVERIFIED` | Current permission/evidence missing, including a rejected permanent review. |
| `VERIFICATION_RECORD_INVALID` | Reference, event or indexed binding cannot establish this same-authority review. |
| `VERIFICATION_STALE` | Current review or bound material changed. |
| `HISTORY_FIELD_UNAVAILABLE` | Complete comments/questions/dependencies are unavailable. |
| `TECHNICAL_REVIEW_BINDING_INVALID` | Enrichment/import/permanent validation finds inconsistent identity or material; initial resolver authority-validation failure maps to `VERIFICATION_RECORD_INVALID`. |
| `TECHNICAL_REVIEW_BINDING_UNPRESERVABLE` | Undocumented original request/input fields cannot safely be dropped while preserving identity/authority. |
| `TECHNICAL_REVIEW_BINDING_MISSING` | Import retains a current review without its corresponding permanent review event. |

Ordinary task, ownership, budget and storage errors also apply. Live receipt
expiry does not expire a valid permanent review binding. Receipt-independent
finish and preservation are the M02 contract;
runtime and migration verification remain separate from this API description.
See [review resolution](../src/technical-review-binding.mjs) and
[Store finish](../src/store.mjs).

## Resources, operations and acceptance

`bindResource` fills an unset resource only on in-progress work held by the
current live assignment. It requires no current run, an empty valid run history,
no blocker, and completed dependencies. The portable ID has 1–128 ASCII
characters: an initial letter/digit, then letters, digits, dot, underscore, colon
or hyphen. A new request cannot replace even an identical existing binding.
The operation is `bind_resource`; it changes resource, task revision and update
time without renewing or transferring the assignment. Exact live replay creates
no new reservation or lease; expired receipt handling follows the evidence
rules above.

This binding is project-local coordination. It does not grant machine access or
launch, stop or replace a process. A live or unknown run keeps its resource
custody across release, cancellation, expiry and ownership transfer. Observe and
reconcile that same run before considering another start.

`authorizeLaunchTask` requires a live holder, named resource, explicit launch
authority and a trusted verified reservation matching project, task revision,
assignment, initiating session and resource. It atomically attaches an immutable
grant at `task.run.launchGrant`; reassignment preserves that attribution.
The launch adapter uses the fourth argument `{ includeOutcome: true }` to
distinguish its acknowledged fresh grant from receipt observation.
A replay or recovered receipt is not permission to spawn again.
Lifecycle evidence is distinct from the task request receipt;
[lifecycle.md](lifecycle.md) defines its process evidence and failure gaps.

`waitTask` and `resumeTask` retain the operation identity and trusted inspection.
An unknown observation preserves the last confirmed fact and requires
reconciliation. `lastConfirmed` separates factual, observation and recorded
times. A process completing does not by itself satisfy task criteria.
`finishTask` additionally checks live ownership, authorization, questions,
dependencies, blockers, run completion and trusted verification. Required author
acceptance remains a separate decision and can return the task to work.

Criterion, resource, changed dependency set and relevant run/evidence changes
can invalidate bound acceptance. Neutral notes, read marks, progress or metadata
do not automatically erase unchanged review evidence. Material editing of
completed, cancelled or author-wait work requires reopening first.
Tasks, comments/questions and permanent events are not aged out with short
receipts. Cancellation records irrelevance, never successful completion or
module acceptance. See [Store transitions](../src/store.mjs) and
M02.

## Optional temporary-detail cleanup hook

`openStore({ ..., cleanupDetails })` forwards a trusted synchronous function to
the native client. A supplied non-function is `INVALID_INPUT`. The hook connects
temporary-reply cleanup to the activity-driven storage maintenance schedule;
Store does not choose the reply directory or implement its file-retention policy.

```js
cleanupDetails({ operationContext, batchSize: 128 })
// Return { removed, remainingBytes, hasMore, cleanupErrors? } synchronously.
```

| Result field | Required meaning |
|---|---|
| `removed` | Nonnegative safe integer, the adapter's reported removal count. |
| `remainingBytes` | Required nonnegative safe integer, or `null` for unknown size. |
| `hasMore` | Boolean indicating remaining cleanup work. |
| `cleanupErrors` | Optional array; known counts remain available when it is nonempty. |

The return must be a non-null object other than an array; additional fields are
accepted. The trusted adapter must respect the requested batch bound. Native
validation checks the reported count's type/range, not actual filesystem work.
A thenable is refused as `INVALID_INPUT` with `details.field: 'cleanupDetails'`
and `details.reason: 'ASYNC_HOOK'`; a malformed result uses
`reason: 'INVALID_DTO'`. Registering an `async` function does not make an async
return usable.

### Cadence, continuation and errors

Automatic maintenance follows eligible successful **native** operations, one
bounded maintenance iteration per native call. A public Store operation can
perform several native calls and therefore several callback batches. Opening
an existing mutable Store also performs a native read and can invoke cleanup.
There is no promise of one callback per public Store call.

A durable maintenance cycle schedules its next regular check 15 minutes after
its UTC start. There is no background timer. The current bounded iteration
deletes up to 32 expired receipts and reclaims up to 16 pages in separate short
writer transactions, then requests up to 128 details. The detail callback runs
outside those writers and before the final receipt checkpoint. If receipt work
is already complete, pending detail work can continue on its own.

The callback receives the original operation context; budget is checked before
and after it, with no replacement deadline. Automatic cleanup is skipped for
read-only clients, active native transactions, recursive maintenance, special
expired-receipt observation and exhausted budgets. Standalone inventory/task
readers use read-only clients.

Durable phase and owner/generation metadata allow an unfinished pass to continue
through later eligible clients, including after the previous handle has closed.
A successful handoff clears its owner and preserves the cycle/schedule:

| Detail phase | Continuation |
|---|---|
| `unbound` | No completed detail observation from a bound adapter; a later client with the hook can join the same cycle. |
| `pending` | Eligible work; `hasMore: true` with positive `removed` keeps it pending. |
| `complete` | `hasMore: false`; once durably recorded, this cycle does not repeat it. |
| `deferred` | `hasMore: true` with zero `removed`; wait for the next scheduled cycle. |

A client without the hook preserves a pending detail phase for a later bound
client. These phases record adapter observations, not independent filesystem
verification. A valid result is retained before subsequent budget/SQL checks,
so known cleanup can coexist with an unpersisted phase. Unknown
`remainingBytes` stays unknown. A nonempty `cleanupErrors` array retains the
reported counts; its first entry also supplies an error summary.

If the hook throws or returns an invalid result, or a later phase fails, native
maintenance retains its error and drops the in-memory claim without pretending
to release a durable owner. Any still-recorded owner fences other clients until
the scheduled time; rollback of UTC before the cycle start also permits a new
cycle. Merely reopening the handle cannot infer that an owner is dead.

Automatic cleanup follows an already-known native result. Cleanup or phase
failure therefore does not replace a successful read or committed mutation
result. The native `client.call('maintenanceStatus')` returns this handle's last
maintenance observation, initially `null`. It distinguishes `detailsKnown`,
`phasePersisted`, release, settled pass and completed work. Durable continuation
survives close; this diagnostic observation is not a durable historical result.
A composition needing diagnostics must retain them at its native boundary.

Explicit native `client.call('cleanupReceipts', { maxBatches }, { operationContext })`
propagates callback or phase failures. `maxBatches` defaults to 256 and is an
integer from 1 to 65536. Read-only cleanup fails with `READ_ONLY`; an active
transaction or recursive cleanup with `STORE_REENTRANT`; changed/expired
maintenance ownership with `MAINTENANCE_CLAIM_EXPIRED`. These native APIs are
not additional Store methods.

M13 separately requires one-hour temporary
reply retention, a 256 MiB project cap including metadata, oldest-first eviction
and matching metadata/index cleanup. Wiring this callback alone does not prove
that the adapter fulfills those requirements. See the
[Store option](../src/store.mjs),
[native maintenance](../src/sqlite-client.mjs) and
[durable schedule and bounded receipt cleanup](../src/sqlite-request-records.mjs).

## Read all tasks from one existing authority

`readTaskInventory(options, page = {}, { metadataOnly = false, all = false } = {})` is a
synchronous export from [Store](../src/store.mjs). It opens one existing authority
read-only, closes that handle after the read, and neither initializes storage nor
runs automatic cleanup. An absent, unreadable, foreign or failing authority is
an error, never an empty inventory. An initialized authority with no tasks may
legitimately return `total: 0`.

```js
import { readTaskInventory } from './src/store.mjs';

const query = { limit: 25 }; // Keep any filters unchanged on every page.
const first = readTaskInventory(options, query);
const tasks = [...first.tasks];
let offset = first.nextOffset;
while (offset !== null) {
  const page = readTaskInventory(options, {
    ...query, offset, snapshotId: first.snapshotId,
  });
  tasks.push(...page.tasks);
  offset = page.nextOffset;
}
```

Page normalization occurs before opening storage. Only these page fields are
accepted. The boolean options `metadataOnly` and `all` belong in the third argument.

| Page field | Meaning and bounds |
|---|---|
| `offset` | Default 0; nonnegative safe integer. Positive offsets require a snapshot token. |
| `limit` | Default 25; integer 1–100, bounding selected record count. |
| `snapshotId` | Optional on the first page; nonempty string of at most 512 UTF-8 bytes. Preserve the returned opaque value. |
| `literal` | Case-sensitive substring of complete task ID or title. |
| `runId` | Exact current or retained historical run ID. |
| `state` | One supported task state: `open`, `in_progress`, `waiting`, `blocked`, `awaiting_author`, `completed`, `cancelled`. |
| `role` | Exact nonblank role ID, at most 200 UTF-16 units, without surrounding whitespace. |
| `resource` | Exact 1–128-character ASCII ID matching `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`. |

`literal` and `runId` must be well-formed, nonblank Unicode strings of at most
200 UTF-8 bytes, without U+0000–001F or U+007F–009F controls. Filters combine with
AND and are not trimmed, case-folded or Unicode-normalized for matching.
Literal search does not search comments or the rest of a task body.
A run match does not establish current activity or completion.

The response is:

```js
{
  schema: 'shift.task-inventory.v1',
  projectId, authorityId, snapshotId,
  tasks, total, offset, returned, nextOffset, countsByState,
  // filter and sourceTotal appear for a filtered query.
  // runMatches appears for metadataOnly + runId.
}
```

`total`, state counts and offsets describe the selected filter scope;
`sourceTotal` counts the full authority when filters are present. State counts
include every supported state with zero where absent. An offset equal to total
is an empty final page; an offset beyond total is refused.

Full mode hydrates only the selected complete tasks, including their stored
comment/run-history bodies and extension fields. Paged metadata uses the indexed
projection of identity/revision/title/state, role/resource/priority/timestamps,
assignment/generation/renewal fields, dependencies, blocker/next action and
current run ID/state. It omits comment and historical-run bodies. With a run
filter, it also supplies `runMatches[taskId]` as `current`, `history` or
`current-and-history`. Page size is a record bound, not an aggregate transport
byte limit.

To get a compact overview of every matching task in one transaction, call
`readTaskInventory(options, { state: 'open' }, { metadataOnly: true, all: true })`.
Pass `{}` as the second argument to include every state. Omit `limit` and
start at offset zero. Each task contains only `id`, `projectId`, `state` and
`revision`. The usual filters, snapshot checks and run matches still apply.
The result has `returned === total` and `nextOffset === null`. It holds all
selected rows in memory. Use paged reads to bound memory on large projects.

Inventory is not eligibility selection: assigned, blocked and terminal cards
remain when their fields match the query. It observes one configured authority,
does not discover other stores, and has no project-wide `complete` claim.
Consumers collect contiguous pages for each independently established authority
and preserve their other required references. A page is not a full audit of
every historical body in that database.
See [page validation and response](../src/sqlite-inventory.mjs),
[filters](../src/inventory.mjs) and
[indexed projection](../src/sqlite-projection.mjs).

### Order, token and restart

Task IDs use **Unicode code-point order**, implemented through indexed UTF-8
order keys in both full and metadata modes. For equal prefixes, U+E000 precedes
U+10000. There is no locale collation or normalization. This row order does not
change canonical JSON spelling for request/query identities.

Treat both identity values as opaque. Authority identity binds the project and
supplied absolute database-path string. The snapshot binds that authority,
project, complete validated ledger object, normalized filter and implementation
tags for Unicode code-point order, projection 3, storage schema 5 and
`utf8.v1`. It does not rehash every historical task/resource body on each read.

The ledger includes the event sequence and opaque native revision. Every fresh
supported task or role-policy commit advances its native revision. Eventless
renewal advances it while preserving task revision and the ledger event sequence. An off-page
change, or a change outside the filter, can therefore invalidate the token.
Receipt deletion, incremental reclamation and maintenance-phase writes do not
themselves advance this ledger. Wall-clock passage alone is not a token input
and the token does not freeze lease eligibility.

The snapshot token depends on the filters and is independent of offset, limit,
`metadataOnly` and `all`. Keep the same filters and projection choice while collecting a logical
inventory, and advance contiguous offsets even if changing page size.
Path spelling or another identity input can change the token. The response omits
the configured database path and native revision wrapper.

Ledger observation, token check, indexed selection and counts occur in one read
transaction. A supplied token is checked even at offset zero.
On `INVENTORY_SNAPSHOT_CHANGED`, discard collected pages and restart at offset
zero without the stale token, then carry the new token forward.

| Error | Meaning |
|---|---|
| `INVENTORY_PAGE_INVALID` | Invalid page shape/key, offset, limit or token; also offset beyond total. |
| `INVENTORY_FILTER_INVALID` | Invalid normalized filter; stored-text validation can produce a field-specific encoding error. |
| `INVENTORY_SNAPSHOT_REQUIRED` | Positive offset without a token. |
| `INVENTORY_SNAPSHOT_CHANGED` | Different current authority/query snapshot. |
| `INVENTORY_SOURCE_INVALID` | Invalid projected task, count or identity data; storage errors retain their own codes. |
| `MIGRATION_REQUIRED` | Missing or supported older projection needs explicit preparation; reads do not backfill it. |

Unknown projection versions fail with `NATIVE_STATE_CONFLICT`. The wire schema
remains `shift.task-inventory.v1`, but older full-body or UTF-16/schema-4/
projection-1 tokens must be restarted across this transition. A token detects
drift; it is not a lock or deletion authority. Any cleanup apply must revalidate
its references and concurrency conditions.
See [inventory identity](../src/sqlite-inventory.mjs),
[UTF-8 order](../src/sqlite-utf8-strings.mjs),
[projection](../src/sqlite-projection.mjs) and
[commit/maintenance separation](../src/sqlite-client.mjs).

## Read one task and selected history

`readTaskSnapshot(options, taskId)` is a synchronous export from
[Store](../src/store.mjs). It reads the same existing authority without
initialization or a mutable handle:

```js
import { readTaskSnapshot, readTaskHistoryPage } from './src/store.mjs';

const task = readTaskSnapshot(options, 'task-123');
const comments = readTaskHistoryPage(options, 'task-123', 'comments', {
  limit: 25,
});
```

A task ID is used unchanged and must be a nonblank string of at most 200 UTF-16
units. The task result is detached, complete stored state, with no eligibility
filter, pagination token or transport-size projection. Invalid input is
`INVALID_INPUT`; an absent task is `TASK_NOT_FOUND`. Authority, decoding and
storage errors remain errors. Separate calls are independent observations.

`readTaskHistoryPage` accepts kind `comments` or `runHistory`. It reads whole
records with a default page limit of 25 (range 1–100) and an aggregate JSON
`maxBytes` budget of 65536 (range 1024–1048576). Later offsets require the first
page's opaque snapshot token; changed task history requires a restart. A legacy
absent/null/non-array history remains unavailable, never an invented empty list.
See [history paging](../src/sqlite-history.mjs). Standalone `readRoleContext(options, roleIds, filters)` and
`readRolePolicy(options, query)` observe role responsibility and effective policy
without initializing or activating it.

Reading does not inspect a process, verify an artifact or establish a live
lease. The MCP [stored task metadata](mcp-readonly.md#stored-task-metadata)
projection has its own selected fields and output budget; this direct task read
retains the complete stored task.

## Portable JSON import and schema 5

[Public import](../src/sqlite-import.mjs) accepts complete portable
`shift.sqlite-export.v1`, `v2` or `v3` documents. Portable format v3 is distinct
from destination SQLite schema `5`.

```js
import { importStore, importStoreFile } from './src/sqlite-import.mjs';

const result = importStore({
  dbPath: '/absolute/new-authority/coordination.sqlite',
  projectId,
  data: portableDocument,
  deadlineMs: 30000,
});
// { projectId, imported: true } on first application.

const fileResult = importStoreFile({
  dbPath: '/absolute/other-new-authority/coordination.sqlite',
  projectId,
  filename: '/absolute/prepared-export.json',
});
```

`importStore` accepts `dbPath`, `projectId`, `data` and either `deadlineMs`
or an existing `operationContext`, not both. The duration defaults to 30000 ms
and ranges from 1 through 60000. A supplied native `client` with a `call` method
stays caller-owned; without it, an absolute destination path is required.
The wrapper validates before constructing its destination client and closes an
owned client once in `finally`.

`importStoreFile` requires a nonempty filename, synchronously reads strict
UTF-8 JSON and delegates under the same execution context. The wrapper does not
require an absolute filename, discover a source or rewrite it.
Import is a distinct coordination API, separate from usage-ledger imports.

If close fails after a known successful import, the cleanup error retains the
result and committed-effect details when its object can carry them. A close
failure after a primary Error attaches as `cleanupError` instead of replacing
that primary failure. Preserve the known import outcome through display/cleanup
errors. See [import wrappers](../src/sqlite-import.mjs) and
[execution context](../src/execution-context.mjs).

### Portable v3 contents

An existing schema-5 native client exports with
`client.call('export', {}, { operationContext })`. Use a read-only source client
and close the owned handle. Export is a native API, not a new Store method:

```js
{
  format: 'shift.sqlite-export.v3',
  projectId,
  tasks,       // [{ task, nativeRevision }]
  resources,   // [{ resourceId, record, nativeRevision }]
  ledger,      // { seq, nativeRevision }
  rolePolicy,  // { projectId, header, roles }
  events,
  requestEvents,
  receipts,
}
```

Each `requestEvents` entry holds
`{ requestId, digest, operation, actorId, at, eventSeq }`. Events and fingerprints
are exported in sequence order; receipts in request-ID order. Persisted short
receipts can include expired rows awaiting maintenance. There is no requirement
for one live receipt per permanent event. The format has no independent receipt
completeness manifest: validating supplied rows does not prove that every still-live
source receipt was included. Preserve the available original receipt set and
verify migration coverage separately.

V3 preparation checks a complete matching project snapshot, unique task/resource
identities, valid public and native revisions, assignment generations/counters,
role policy and well-formed JSON/Unicode. An existing v3 assignment must already
carry a valid nonnegative safe `renewalNumber`; only legacy v1/v2 preparation
initializes an absent counter to zero.

The event array contains exactly `ledger.seq` entries, starting at one without
gaps or duplicate request IDs. Every event has a matching permanent fingerprint;
none may be orphaned. Fingerprint linkage checks identity, sequence, time, actor,
subject classification and review classification. Operation need not equal
event action: `finish`, for example, records `technical_acceptance`.

V3 preserves general request digests whose bodies have already been removed;
it cannot re-hash an absent body. Technical reviews carry reconstructible
original intent: each permanent review record is validated against that request
and its fingerprint, and each current retained review must match its permanent
event exactly. Missing or inconsistent evidence refuses import.

Every supplied short receipt is validated, including project/target and exact
24-hour expiry. An event-backed receipt must agree with the permanent event and
fingerprint. `eventSeq: null` is allowed only for an eventless task renewal with
no permanent event under that request ID. Expired supplied receipts are validated
and omitted from the prepared destination; missing expired receipts are allowed
because permanent fingerprints remain. Historical renewal events are preserved.

The current task revision must match its last permanent event's after-revision;
eventless renewal changes the retained counter without adding a revision/event.
V3 policy header revision must match its last permanent policy event, but absent
historical request bodies are not recreated to reconstruct all old role deltas.
See [v3 preparation](../src/sqlite-growth-import.mjs) and
[native export/import](../src/sqlite-client.mjs).

### Legacy evidence and format compatibility

Portable v1 has no `rolePolicy` property and imports with unknown policy/no roles.
V2 and v3 require complete normalized policy data. The public v1/v2 validator
requires complete original event and receipt arrays covering the ledger,
checks canonical original requests/digests and results, verifies final task
revisions and reconstructs policy history.

For each legacy event, native preparation verifies its original full receipt
before deriving the permanent fingerprint. It enriches technical-review records
and current review bindings from the historical reviewed task and original
request before dropping expired receipt rows. It preserves original request
identity, event order and task revisions. Evidence is required even when its
receipt is already older than 24 hours; today's task cannot substitute for that
historical source. Extra unprovable receipts, undocumented review request fields,
missing historical coverage or missing permanent review evidence refuse
preservation.

The separate
`exportLegacySqlite({ dbPath, projectId, operationContext })` helper in
[legacy SQLite export](../src/sqlite-legacy-export.mjs) reads original schema 3/4
UTF16-u4 authorities into portable v2, with detached complete histories and
original receipt requests/results. It needs an existing execution context and
has no `deadlineMs` option. That exporter refuses schemas 1/2 even though complete
portable v1 documents are importable.

Ordinary native opening of SQLite schemas 1–4 returns `MIGRATION_REQUIRED`;
it does not upgrade them in place. Schema 5 requires its UTF-8 marker, matching
project and incremental auto-vacuum setting. Portable-format compatibility is
not permission to open or mutate every legacy SQLite layout.
See [legacy validation](../src/sqlite-import.mjs),
[growth conversion](../src/sqlite-growth-import.mjs) and
[review preservation](../src/technical-review-binding.mjs).

### Destination transaction and repeat identity

Migration uses a new owned destination while retaining the original authority,
under the project's announced write pause. The native API can also accept an
already initialized empty schema-5 destination; existing tasks, resources,
events, receipts, policy roles, a nonzero ledger or known policy header refuse
import. Validation precedes opening/creating the destination. The transaction
writes preserved data, the imported ledger and an `importDigest` marker.

The result is `{ projectId, imported: true }`, or
`{ projectId, imported: false }` for the same recorded import. Repeat identity is
SHA-256 of `JSON.stringify(data)` at the native boundary, after public-wrapper
normalization. This is not arbitrary semantic JSON equivalence: array and object
serialization order can matter. Validation still precedes the repeat marker
check. A changed document, including a later export with a changed receipt set,
is `IMPORT_CONFLICT`.

| Refusal family | Relevant cause |
|---|---|
| `INVALID_INPUT` | Invalid wrapper options, incompatible legacy input or malformed UTF-8 JSON file. |
| `LEGACY_EXPORT_INVALID`, `LEGACY_EXPORT_INCOMPLETE` | Invalid/incomplete structure, identities, counters, snapshots or history; exact public/pure entry paths differ. |
| `MIGRATION_EVIDENCE_MISSING` | Original legacy receipt/request or permanent fingerprint cannot be established. |
| Review-binding errors / `HISTORY_FIELD_UNAVAILABLE` | Exact review preservation or retained coverage cannot be established. |
| `PROJECT_MISMATCH`, `MIGRATION_REQUIRED`, `NATIVE_STATE_CONFLICT`, `UNRELATED_DIRECTORY` | Foreign authority, unsupported or inconsistent schema/layout. |
| `STORE_NOT_EMPTY`, `IMPORT_CONFLICT`, `READ_ONLY` | Populated target, different recorded import, or a read-only destination client. |
| `RUN_DEADLINE_INVALID`, `RUN_CONTEXT_INVALID`, `RUN_DEADLINE_EXCEEDED` | Invalid/exhausted shared operation budget. |

Short-receipt, policy, filesystem and native storage errors can also propagate.
The public result contains no verified row counts or restart/recovery report.
M01 separately requires preservation/count checks,
durable completion/checkpoint evidence and recovery verification before cutover,
with originals retained. This API description does not replace those checks or
assert CLI/MCP parity. See [public import](../src/sqlite-import.mjs),
[pure preparation](../src/sqlite-growth-import.mjs) and
[native transaction/marker](../src/sqlite-client.mjs).
