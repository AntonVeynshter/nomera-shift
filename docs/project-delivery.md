# Existing build and delivery tools under Shift

Shift's task lifecycle can run a project's existing build command or delta
installer. The project keeps its engine, paths, compatibility rules, endpoint,
native process guards and installer-specific recovery. Shift provides the task,
approved command, input pins, target resource and durable run that a successor
can inspect without starting it again.

Use a release that includes the project input, resource and deployment-reader
contributions. Source examples alone do not update an installed Shift release.

## Keep the existing package and installer

Use the project's already qualified package preparation and compatibility
checks. For a changed-file transfer, retain the exact selected manifest and
recipient plan. A sealed changed-file spool lets the source build advance while
the recipient continues to receive the selected bytes; a second full game copy
is unnecessary. A completed seal and its exact plan pins are distinct from
successful recipient installation.

Separate preparation from an attempted installation. If an existing tool writes
both planning and apply receipts to its work directory, preserve the planning
directory. Prepare one new apply directory on the required target volume,
containing only the exact admitted plan and the new local configuration. Keep
the original target roots, selected endpoint and plan digest. Do not replan or
copy the whole installed application.

| Record | Purpose |
| --- | --- |
| Planning directory | Original accepted plan, source proof and planning receipt |
| Apply directory | Exact selected plan, local config and one install attempt |
| Shift task/run | Original assignment, approved command, resource and process evidence |
| Installed inventory | Expected selected files and independently checked actual bytes |

A fresh apply directory is preparation for a first admitted attempt. It is not a
way around an unresolved older attempt. If an installation already started,
recover its original task, run, work directory and journal before doing anything
that could write the target.

The new apply receipt must not exist before launch, because the existing Shift
lifecycle preserves preexisting outputs for reconciliation. The original plan
receipt remains in its planning directory. Runtime outputs are never also
declared as pinned inputs.

## Approve one concrete project command

The command JSON is local project data. Supply the actual absolute executable,
argument array and exact project-relative input/output paths. For an existing
Node receiver with `apply CONFIG.json` syntax, the shape is:

```json
{
  "schemaVersion": 1,
  "resourceId": "installed-game",
  "executable": "/absolute/path/to/node",
  "args": ["tools/project-receiver.mjs", "apply", "delivery/apply/config.json"],
  "cwd": ".",
  "inputs": [
    { "ref": "tools/project-receiver.mjs", "sha256": "APPROVED_SHA256", "bytes": 123 },
    { "ref": "delivery/apply/config.json", "sha256": "APPROVED_SHA256", "bytes": 456 },
    { "ref": "delivery/apply/delta-plan.json", "sha256": "APPROVED_SHA256", "bytes": 789 },
    { "ref": "delivery/endpoint.json", "sha256": "APPROVED_SHA256", "bytes": 321 }
  ],
  "artifacts": ["delivery/apply/delta-receipt.json"],
  "resultRef": "delivery/apply/delta-receipt.json"
}
```

Replace the example paths, sizes and digest placeholders with the project's
already selected inputs. Pin any required script/module closure as well. Keep
credentials in the existing protected project route; do not copy them into
public source, task descriptions or chat.

The existing project `runner.commands` policy approves the command file's exact
SHA-256. Do not edit that policy to overcome a refusal. Bind every command writing
one target to the same existing `resourceId`, and use that resource on its task.
The store reservation complements the installer's native target/process locks;
it does not replace them or coordinate unrelated stores.

Inputs are checked when a fresh run is reserved, before the launch grant and by
the detached supervisor before payload spawn. These are preflight observations,
not a filesystem freeze. The installer must keep its own manifest, compatibility,
preimage, disk and postflight checks.

## Check preparation before claiming the task resource

When preparing a new build or first installation attempt, check the already
approved command and its selected files before claiming the task/resource:

```text
nomera-shift command check commands/install.json --resource installed-game --project PROJECT
```

This reuses the same command parser, input pins and absent-output checks as the
existing lifecycle. It needs no task helper, opens no task store, reserves no
operation and starts no process. It also checks that the command and its profile
approval stayed the same during the input observation. Command arguments and
input contents are not printed. The complete bounded response retains its scope
and no-launch flags without creating detail files. An unusually long command
reference is omitted from the response rather than returned as a shortened path;
the exact approved command digest remains visible.

The result reports only declared command files. It does not grant a writer slot,
freeze input files or establish executable/platform/engine compatibility. A
legacy command without input pins or a pinned resource reports that omission.
The existing installer still performs its native checks, and task start still
performs its normal admission and launch-boundary checks.

This check is useful when preparation changed or a failure needs diagnosis. It
is not an extra compulsory gate before every run observation. A prior receipt
causes a refusal and remains untouched. For an already-started or unknown
operation, continue with the original task/run; do not use preparation failures
as a reason to clear outputs or create a replacement attempt.

## Start once and recover the same operation

Begin from the existing project task and its actual current assignment. Retain
the request and attempt IDs before launch:

```text
nomera-shift task show TASK_ID --project PROJECT
nomera-shift task start TASK_ID --command commands/install.json --attempt ATTEMPT_ID --request-id GRANT_ID --project PROJECT --agent-id SESSION_UUID
```

After a lost reply or initiating-session exit, a successor uses its own identity,
reads the existing task, and claims or receives that task under the project's
current assignment policy. It does not create another install card or copy the
predecessor's UUID.

```text
nomera-shift task show TASK_ID --project PROJECT
nomera-shift task resume TASK_ID --request-id NEW_INSPECTION_ID --project PROJECT --agent-id SUCCESSOR_UUID
```

The same task retains its original run, command digest, attempt, supervisor and
payload identities. A repeated start for a linked attempt only observes it;
`unknown`, `reserved` and missing terminal evidence never authorize a new spawn.
Read the immutable phases and the actual installer journal together.

A failed installer with a verified rollback differs from an interrupted
installer with unknown effects. Preserve both the failure and its recovery
evidence. Do not delete the work directory, remove a launch latch or overwrite a
prior apply receipt to make another attempt possible. Use the existing project's
reviewed recovery for that exact transaction.

## Verify the installed result

Package receipt, attempted installation, matching installed files, ordinary
gameplay and owner acceptance are separate facts.

The process terminal records its real exit outcome and artifact hashes. An
installer receipt must independently establish its completed apply and
postflight result. Use the configured, approved installed inventory for the
actual file check:

```text
nomera-shift deployment verify game --project PROJECT
```

The deployment result covers exactly the listed manifest files. Its version
labels remain declared metadata, and it does not inspect the currently running
game or accept appearance, motion, audio or story.

A timestamped installer receipt usually has no known hash before it is created.
For a first task, select the existing project-pinned deployment when agreeing
the criterion, before installation:

```text
nomera-shift task create --title "Install selected package" --acceptance "Every agreed installed file matches the selected manifest." --deployment game --resource installed-game --request-id CREATE_ID --project PROJECT --agent-id SESSION_UUID
```

This saves the approved manifest digest and normalized target/inventory binding
in the task. The target directory may be absent until the installer creates it.
The binding includes the absolute destination and manifest path, row selector,
field names and stripped prefix. It does not pin an inode across installation,
and it does not depend on an unused source-comparison root.

After the original operation is confirmed completed by `task resume`, use the
same task:

```text
nomera-shift task verify TASK_ID --project PROJECT --agent-id SESSION_UUID
nomera-shift task finish TASK_ID --evidence verification:UUID --request-id FINISH_ID --project PROJECT --agent-id SESSION_UUID
```

Verification reads the actual listed files. Finish rechecks those files and the
current relevant profile mapping, then uses the existing holder, lease, revision,
run-outcome and open-question gates. An exit code of zero with wrong installed
bytes fails the criterion; correct bytes cannot close a failed or still-running
operation. `--requires-author-acceptance` continues to require a separate owner
decision after technical verification.

A repeated create with the original request ID returns the original criterion,
even after a later profile edit. Changed explicit request inputs still conflict.
A fresh verify or finish refuses a changed target, manifest or row selection.
It never silently repins the old task. Keep the original task/run for any
already-started operation; this example does not authorize replacing an
unresolved task.

The criterion covers the listed installed files on this local project authority.
It does not prove absence of extra files, runtime compatibility, game startup,
appearance, motion, audio or story. Keep those existing installer and owner
checks. Never convert a just-observed receipt hash into an expected acceptance
value merely to make `task finish` pass.

## Preparation and elapsed time

Use the already verified manifest, package revision and applicable qualification
when they have not changed. Record when the exact compatible packet was ready,
when the admitted operation began and when actual postflight completed. A
waiting interval starts only after compatibility and required inputs are known.
Keep source advancement, transfer, installation and game acceptance timings
separate. These facts identify the real queue or blocking dependency without
adding another approval round.
