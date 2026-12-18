# Local operation lifecycle

This module supplies the process boundary behind the task runner. It does not
create a second task or assignment database. The project's authoritative store
admits the task, locks its resource, records the run reservation, and controls
transfer and acceptance. A process exit is not task acceptance.

## API

Import the functions from `src/lifecycle.mjs` in the same immutable Shift release:

```js
const reserved = await reserveRun({
  projectRoot, projectId, taskId, attemptId, resourceId,
  taskRevision, assignmentId, initiatingSessionId,
  commandRef, shiftVersion,
});

// This callback is supplied by the trusted project/store integration.
const started = await startRun({
  projectRoot, runId: reserved.runId, receiptRef: reserved.receiptRef,
  authorizeStart,
});

const recovered = await lookupAttempt({ projectRoot, projectId, taskId, attemptId });
const observed = await inspectRun({ projectRoot, runId: reserved.runId });
```

`attemptId` is chosen and retained before the first call. `runId` is derived from
the project and attempt, so lookup does not depend on receiving the start reply.
The exact command digest, release identifier, original task revision, assignment
and initiating session are immutable. Reusing the attempt with changed input
raises `ATTEMPT_CONFLICT`. A transferred assignment does not replace this history.
Use `lookupAttempt` and `inspectRun` after a lost reply, before deciding what to do.

`reserveRun` writes an immutable operation reservation but grants no permission
to execute. Replaying it returns the historical reservation; `lookupAttempt`
returns a current observation. A missing attempt returns `null`; incomplete or
corrupt evidence is an error/unknown condition, not permission to start again.

### Store gate before any possible spawn

`authorizeStart(reservation)` must commit the discoverable
`task + attempt -> run + receipt` link and the launch authorization under the
store's current assignment, version and resource fence. **Do this before returning
from the callback, not at a later `task wait`.** Its grant must contain:

```js
{
  authorized: true, reservationAttached: true, grantId,
  projectId, taskId, runId, attemptId, resourceId, taskRevision,
  assignmentId, initiatingSessionId, commandRef, commandDigest,
  shiftVersion, receiptRef,
}
```

The identity/attribution fields must equal the original reservation. The callback
is a trusted store adapter, not a user-provided authorization token or a sandbox.
The task store must make a committed launch grant survive assignment transfer
while retaining that operation's resource claim. It must not issue competing
run grants for a resource merely because a client clock or task lease expired.

Once the durable launch claim exists, `startRun` only observes that run. It does
not call the authorization callback again, remove the claim, or create another
supervisor. The operation is discoverable even if the reply disappears before
`wait`. A same-attempt race has one launch winner. The callback/store's own
transaction guarantees require separate integration tests.

The existing runner adapter expects driver state `succeeded` and normalizes it
to task state `completed`. It must preserve and validate launch attribution and
the stored `shiftVersion`; the inspecting client's version is not a substitute.
The task profile must explicitly permit its release/claim or transfer path.
Default task waiting does not automatically release an assignment.

## Approved command specification

`commandRef` names a project-local JSON file. The trusted store/profile approves
its exact SHA-256 before granting a launch. The minimum schema is:

```json
{
  "schemaVersion": 1,
  "executable": "/absolute/path/to/executable",
  "args": ["an-argument"],
  "cwd": ".",
  "artifacts": ["result.json", "digest.txt"],
  "resultRef": "result.json"
}
```

Use the platform's actual absolute executable. Arguments are an array and
`shell` is false. No environment dump or command arguments are copied into the
receipt or normal response. Keep command secrets out of the command file and
workload logs; project access and command approval remain the profile's concern.
The specification digest binds its exact bytes. A project can also pin the
specific script, configuration and delivery plan consumed by an existing tool:

```json
{
  "inputs": [
    { "ref": "commands/install.mjs", "sha256": "THE_APPROVED_64_HEX_SHA256", "bytes": 123 },
    { "ref": "delivery/plan.json", "sha256": "THE_APPROVED_64_HEX_SHA256", "bytes": 456 }
  ]
}
```

This optional field belongs in the same approved command JSON. Each of its one
to 128 rows requires a project-relative file, lowercase SHA-256 and exact byte
count. Input references cannot duplicate each other, the command file or its
outputs. Existing commands without `inputs` keep their prior behavior.

Shift checks these pins for a new reservation, again before requesting the launch
grant, and in the detached supervisor immediately before starting the workload.
A missing, changed or unsafe input fails before that workload starts. The
supervisor records successful checks in its immutable `input-verification.json`,
bound to the original task/run/command digest, and links it from running/terminal
evidence. The command's expected hashes are never inferred from candidate bytes.

An existing launch claim remains observation-only. Looking up or observing that
run does not rehash later input revisions or start the command again; the earlier
input check is historical evidence. Drift discovered after the grant produces a
failed prestart terminal with zero payload starts, not a new attempt.

These checks observe the selected inputs at preflight. They do not lock them for
the workload's lifetime, prove which bytes the workload subsequently loaded, or
discover undeclared dependencies. Keep the existing
installer's manifest/preimage checks and resource/process locks. Use immutable
selected package inputs, and continue the existing installer instead of wrapping
it in another launcher. Executable/dependency release qualification remains
separate.

An approved project command may additionally declare `"resourceId": "installed-game"`.
A task using a different resource is then refused before reserving or starting
that command. Bind all commands that write one target to the same existing
project resource. This prevents a second task from accidentally selecting another
resource name for that writer. The approved command digest includes the binding;
Shift never changes an assignment or invents a target resource to make it pass.
Commands that omit the optional field retain their previous resource behavior.

This binding uses the existing task-store reservation. It does not detect
external game/build processes or coordinate separate project stores. Preserve the
target installer's existing native/process locks and project ownership rules.

Working directories and output references are confined to the selected project,
with symlinks/junctions rejected. Output parents must already exist, declared
outputs must be absent at both reservation and launch, and outputs cannot replace
Shift state. Existing outputs are preserved for reconciliation. The module never
deletes a prior result to make a repeat launch possible.

## Identity, outcome, and unknown state

A detached Node supervisor has independent file-backed stdio and is unreferenced
by the initiating process. It has a permanent entry latch before any payload
spawn. Both supervisor and payload identities are retained separately. The
canonical receipt `instance` identifies the supervisor; `child` binds the actual
workload process to it. The independent workload counter remains a separate
acceptance witness.

Windows identity uses machine, PID, actual CIM creation time, executable and a
hash of the command line, with two observations to detect a changed process.
The supervisor command also contains the stable run and unique launch IDs.
Linux laboratory identity adds the boot ID and kernel start ticks. Darwin uses
its boot-session UUID, native microsecond birth time and actual executable from
libproc, with command hashes bracketed by repeated native observations. The
system JXA bridge calls local C/Foundation APIs; it sends no Apple Events and
needs no compiled helper or Python installation. Its LP64 little-endian BSD
record is length-checked. Missing JXA/libproc/boot evidence, a denied query,
changed process generation or incomplete output stays unknown; there is no
fallback to a PID or the second-resolution output of `ps lstart`. No raw command
line or target environment is returned. PID alone is never sufficient.

The supervisor saves the actual child exit code/signal and hashes every declared
artifact after exit. Exit zero with incomplete or unreadable artifacts is not
reported as success. `succeeded` permits independent criterion verification;
`finish` still belongs to the current authorized task holder and needs its own
proof. Output bytes can change later, so acceptance must verify them again.

`inspectRun` and its alias `reconcileRun` never launch, renew ownership, or change
operation evidence. They return a verified running instance, a persisted terminal
outcome, or an explicit unknown condition retaining the last confirmed phase.
A valid terminal remains available after the process exits. An existing result
file without a trustworthy terminal does not manufacture success.

A raw unknown observation caused by a fresh supervisor identity refusal also
includes optional `processObservation`: `target` is `supervisor`, `status` and
`reason` retain that normalized probe result, and `identityMatches` is `false`
for a running identity mismatch or `null` when the probe did not report running.
This describes the current call; `lastConfirmed` and `detailsRef` still name the
historical phase. It adds no probe or evidence write and does not change the
state, reason code, terminal priority, caller budget or runner/brief response.

There is an intentional at-most-once tradeoff: if the launch claim was committed
and the initiating process died before spawning a supervisor, the result can be
`unknown` with **zero** actual starts. If a supervisor dies after the payload
starts, the payload may finish while its exit outcome remains unknown. Neither
case authorizes a replacement. This release has no automatic unlock, relaunch,
kill, adoption of a reused PID, or failed-run replacement operation.

## Evidence and bounded responses

Each run uses `.nomera-shift/operations/RUN_ID/`. `receiptRef` names the immutable
`reservation.json` anchor that must exist before reserve returns or start is
admitted. Current observations keep that same reference and supply `detailsRef`
for the newest authoritative phase. Immutable, fully flushed records are
published without replacement: reservation, launch claim, runner entry, running
phase and terminal. Record digests detect incomplete or changed evidence. A
readable `receipt.json` (the optional `snapshotRef`) is a derived cache, not the launch authority; inspection
uses the immutable phases and cannot regress because that snapshot is stale.
Detailed stdout/stderr are files. No log polling requires a model call.

Publication requires same-filesystem hard links and fails closed when they are
unavailable. File data is fsynced; directory fsync is used where the platform
supports it. Qualification covers process/session loss, not a claim of recovery
from arbitrary power loss, storage corruption, or hostile writes by the same OS
account.

`formatRunBrief(receipt)` returns a JSON string of at most 2048 UTF-8 bytes,
preserving run/attempt IDs and complete receipt/detail references. It explicitly
points to omitted identity, attribution and artifact details. The common CLI/MCP
must apply its own envelope limit and use the same output boundary in comparisons.

## Source qualification and release gates

Run the focused source checks with:

```text
node --test test/lifecycle.test.mjs
node --test test/darwin-process-identity.test.mjs
```

They use separate disposable projects, actual OS client/supervisor/payload
processes, an independent entry counter and a mocked store grant. Failed evidence
is retained. Set `NOMERA_SHIFT_LIFECYCLE_KEEP=1` to retain successful evidence as well.
These are not model CLI or SQLite integration acceptance tests. Name the operating system
actually checked. Darwin source observation and own-process lifecycle results do
not establish an installed macOS release, SQLite store qualification or a
model-client handoff; the same distinction applies to Linux laboratory checks.

The release still needs the actual integrated store gate, fresh model CLI running
handoff on equivalent data, completed-before-pickup and lost-response checks,
and then use of the same immutable release on one authorized real project line.
The initiator and successor use separate session IDs and ordinary project entry.
No externally supplied run ID or result path may rescue the measured successor.

Primary implementation reference for detachment:
https://nodejs.org/download/release/latest-v24.x/docs/api/child_process.html#optionsdetached
Process identity sources are listed in `src/process-identity.mjs`.
