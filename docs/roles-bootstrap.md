# Roles and fresh-agent bootstrap

Use roles to route work and set capacity. Start with a new project or a verified backup.

## Purpose

A newly started agent, given the normal entry point, its own identity and a selected project profile, can find useful work and obtain a confirmed assignment without the project owner routing it to a role or task. Roles retain their task queues when a holder disappears. Critical coverage gaps receive appropriate priority, while an active holder's work remains protected.

A role assignment, evidence of agent activity and ownership of a running process are separate facts. Report each with its source and freshness. A missing or unreadable source means unknown coverage; it is not evidence that a role is vacant.

## Starting with six roles

Run `node bin/nomera-shift.mjs init --team standard --project PROJECT_PATH` in the installation directory for a new task project. In MCP task initialization, supply `{"team":"standard"}` to `shift_init`. Omit the option for an empty catalogue. Existing project profiles are never replaced. Source-only initialization rejects the option.

The template creates six project roles with one slot each. It creates no tasks or agent identities. The only permission is [manual review](#review-with-the-standard-team) by live holders of the `reviewer` role. Use `role list` for coverage and `role show auditor` for a role's instructions.

| ID | Responsibility |
| --- | --- |
| `coordinator` | Set priorities with the owner, assign work and resolve dependencies. |
| `developer` | Implement changes and record evidence and the next step. |
| `reviewer` | Independently check changes against acceptance criteria. |
| `tester` | Exercise changes in the target environment and document failures. |
| `integrator` | Combine approved changes and verify the build. |
| `auditor` | Identify avoidable waits, duplicate work and redundant checks. Report directly to the project owner. |

### Review with the standard team

A task with a written criterion is finished after another session accepts it. The template sets `acceptance.manualReviewerRoleIds` to `["reviewer"]`. A session can review while it holds a live assignment in that role, and never for a task it holds itself.

Create a task for the reviewer's seat. Under the standard policy keep it until holders finish, since `task finish` checks the seat again. A successor may need to review again after release. To let the reviewer leave immediately after a decision, enable [retained decisions](agent-guide.md#4-verify-and-finish) in the profile before review. Only the original reviewer can supply that decision. The owner can still revoke permission.

```sh
node bin/nomera-shift.mjs task create --id review-seat --title "Review seat" --role reviewer --acceptance "Standing seat, release after use" --project PROJECT_PATH --agent-id COORDINATOR_UUID --agent coordinator
node bin/nomera-shift.mjs task claim review-seat --project PROJECT_PATH --agent-id REVIEWER_UUID --agent reviewer
node bin/nomera-shift.mjs task review TASK_ID --decision accepted --artifact review-note.md --reason "Matches the criterion" --project PROJECT_PATH --agent-id REVIEWER_UUID --agent reviewer
node bin/nomera-shift.mjs task finish TASK_ID --evidence REVIEW_REF --project PROJECT_PATH --agent-id HOLDER_UUID --agent developer
```

The review returns `reviewRef`. Give it to the holder as `REVIEW_REF`. The note must exist inside an artifact root.

Any session that can claim a reviewer task gains this permission, and session UUIDs are not authentication. The rule separates cooperating sessions. It does not stop a caller that uses two identities. To turn manual review off, set the list to `[]`. To admit reviewers through `acceptance.manualReviewerSessionIds` instead, remove `manualReviewerRoleIds`. The session list is ignored while the role list is present. Existing profiles are not changed.

### Scheduled tasks

Configure the agent scheduler to start the Organizer (`coordinator`) every 30 minutes and the Auditor (`auditor`) once an hour. Each scheduled task starts a fresh session, reads the current role instructions and project state, performs one pass and exits. The Organizer records the next step in the relevant task. The Auditor sends new findings directly to the owner.

The template sets `confirmationIntervalMs` to `1800000` and `3600000` respectively. These values describe expected confirmations for held assignments. A scheduled start or a read does not renew an assignment. A read-only Auditor works without claiming a task. The other four roles use the project's ordinary timing.

Keep the Auditor independent of the Coordinator. Give it only the read-only MCP connection (`--project PROJECT_PATH` without either agent flag). It can read `shift_roles_show` with `{"roleId":"auditor","view":"instructions"}` and report to the owner outside the project. A role label cannot restrict other access to the project. Joining a role, editing tasks and approving releases require write access.

## Project configuration

The project's `roles` registry supplies stable role identifiers, purpose, scope, criticality and selection constraints. Concrete machines, paths, people, takeover thresholds and acceptance authority remain in the project profile. Task priority and role criticality are distinct inputs to selection.

The profile's `policy.coordinatorSessionUuids` identifies the sessions permitted to make coordinator reassignment decisions. A role label or display name alone does not grant that power. Existing resource, process, access and acceptance rules continue to apply. Missing configuration must be explicit in the result rather than replaced with invented defaults that imply permission.

Work assigned to a session belongs to it. Only its holder, a session listed in `policy.coordinatorSessionUuids`, or a session acting under an owner's administrative grant may edit it, close it as not relevant or reopen it; every other session receives `NOT_AUTHORIZED` and nothing is written. Unassigned work can be edited, closed and reopened by any project session. The same rule applies through CLI and MCP.

`policy.allowExpiredAssignmentTakeover` controls whether another session may take over work whose assignment has expired. It is on unless the profile sets it to `false`. Expiry exists so that work held by a session that disappeared can continue; an operation that session started stays linked to the task and is inspected with `task resume`, never restarted silently.

Set `policy.rolePolicyAuthorityRoleIds` to the project's administrative role IDs, for example `["project-maintainer"]`. The list accepts at most 256 distinct valid role IDs. CLI and MCP policy seed/update/create/retire operations require the caller to hold a current live assignment in one of those roles; coordinator UUIDs alone do not authorize role administration. An omitted field or `[]` authorizes no fresh administration; no role name has implicit authority. Loading does not rewrite the profile. Before upgrading an existing deployment, its trusted project owner must explicitly configure the intended administrative role IDs in the selected `.nomera-shift/profile.json`; policy seed does not infer or persist this profile setting. Historical receipts remain replayable even if the current field is malformed, while a fresh operation rejects malformed configuration without changing policy.

When the registry is nonempty, a fresh `task claim` for a named role absent from it returns `ROLE_NOT_FOUND` without changing the task, event history or request receipts. Roleless tasks and projects with an absent or empty registry retain ordinary direct claims. The check runs after durable request replay, so an exact retry keeps its historical result after a catalogue change. `role join` retains its existing continuation of the caller's live work with a removed role; this does not admit a new unconfigured assignment.

### Confirmation timing per role

A role definition may independently set `confirmationIntervalMs`, the expected interval between actual confirmations, and `leaseMs`, the timeout before its assignment expires. Both are positive safe integers in milliseconds. For hourly check-ins and a two-hour timeout, configure `"confirmationIntervalMs": 3600000` and `"leaseMs": 7200000`. Omitting `leaseMs` uses the Store default, normally one hour; omitting the confirmation interval leaves existing role behavior unchanged. Neither setting is computed from the other.

Before durable policy is seeded, these settings come from the selected profile's role definition. Afterwards use the existing native role create/update or policy-upsert operation with the complete definition. Omitting a setting from an updated definition removes its override; an older profile value does not return.

Role list/show and holder views expose the configured values and `lastConfirmationAt`/`nextConfirmationAt`; role next includes the chosen assignment's confirmation timing. The next deadline is the last actual `renewedAt`, or initial `claimedAt`, plus the current confirmation interval. A missing or invalid retained confirmation is unknown (`null`), and an unrepresentable next deadline is also `null`. A holder with several tasks uses its latest known confirmation; an unknown confirmation keeps that holder's aggregate timing unknown. Per-task holder records retain their own deadlines. A missed deadline stays overdue until a real confirmation; reads never advance it. The existing external schedule can consume these fields; Shift creates no new timer or automatic renewal.

The current lease timeout applies to new assignments, including preparation, transfer, reassignment and takeover, and to explicit renewal from the current store clock. Updating configuration alone preserves existing `expiresAt` values. Changing the confirmation interval immediately changes the derived next-confirmation deadline without changing the assignment. Same-holder continuation and exact request replay do not extend a lease. An unrepresentable resulting expiry is refused without a partial mutation.

## Explicit preparation assignment

A project may authorize preparation for selected current role IDs through `policy.preparationClaimRoleIds`, an array that defaults to empty. This is a task-assignment permission only. The public command is `task claim TASK_ID --prepare`, with the normal explicit project, session identity and retained request ID. The role must be both configured and explicitly listed; a resource-scoped role also requires the task's resource to match its configured resource. The store also requires an explicit `prepare_claim` authorization hook; setting the input flag alone does not grant permission.

Preparation admits only an open, never-assigned task with a named role and resource, no current run and no operation history. It preserves every dependency edge and creates a real assignment that consumes the normal role capacity and named-resource exclusion. It does not make the task eligible for execution or acceptance while prerequisites remain incomplete. Ordinary queue selection and ordinary fresh claims keep their dependency gate.

The assignment carries `preparation:true` in current task output, including the bounded essential view. Task metadata, task lists, role-assignment views and census open-work records retain the true marker without treating it as process activity. The claim event also records preparation. An own live preparation assignment may be selected and continued by `role join` without renewing its lease, changing its assignment ID/generation or starting a run. Transfers and authorized reassignment preserve the marker. Once every prerequisite is completed, ordinary continuation, an admitted start or a verified finish clears the marker under the same conditional write; no separate activation command is required.

Every fresh task launch and finish checks current dependencies. The finish fence covers manual, artifact and deployment criteria before invoking their verifier. Historical request replay still returns the committed result before current admission, dependency, lease or verifier checks. Preserve the original prepare flag on a claim retry; changed input under a committed request ID is a conflict.

A refused premature `task start` may retain its immutable, unadmitted reservation. A reservation without a launch claim starts no process. Inspect its attempt and request rather than deleting the reservation or guessing that a start committed. After an observed prerequisite/state change, a separately intended launch uses input matching the current task; a stale attempt may conflict with a changed revision. Once a run is linked, repeated start, wait and resume observe that existing run and cannot launch a replacement.

Preparation does not grant native/editor access, filesystem ownership, accepted map bindings or authority over an external game provider. Those boundaries remain governed by their own configured permissions and project decisions. Passing source fixtures does not establish live scene-role acceptance or completion of any prerequisite card.

## Operator path

| Command | Contract |
|---|---|
| `role list` | Read a bounded coverage overview with role, criticality, scope, holder/activity evidence and status. Show omissions and a continuation or detail reference. |
| `role show ROLE` | Read one role's purpose, constraints, coverage evidence, queue and next admissible action. |
| `role next` | Recommend one eligible role/task pair with the reason for selection, or explain why none is available. This read does not claim or renew anything. |
| `role join` | Conditionally assign an eligible role/task using the caller's own identity, current observed state and a retained request ID. Start work only after a confirmed assignment. |
| `task renew` | Record supported progress and conditionally renew the caller's still-current assignment using its original observed renewal number. Reads, polling and replay of an old renewal do not create new activity. |
| `task reassign` | An explicitly authorized coordinator transfers a task with a reason, expected state and a new assignment generation. Preserve the previous holder and decision in history. |

The source CLI accepts `role list [--offset N] [--limit N] [--snapshot TOKEN]`, `role show ROLE`, and `role next [--role ROLE]`. `role join` selects from the full configured registry and accepts no role/task filter. All commands use the existing `--project PATH` option; mutations use the caller's own `--agent-id UUID --agent NAME` and a retained `--request-id ID`.

`role list`, `role show`, and MCP role list/show views return `policyRevision` from the same role-context observation. It is the positive durable policy revision for `--policy-revision`, or `null` when no durable header was observed; it is separate from task revisions and MCP page snapshots. CLI `role list` and MCP `shift_roles_list` return success with `configured:false` and an empty collection when no roles are configured; both retain the positive revision for a known empty durable catalogue, without falling back to profile roles. An unconfigured CLI `role show` or MCP role show/next read keeps its existing error status and carries the observed revision at `error.details.policyRevision` (`null` when unknown). Re-read after a conflict; this read grants no policy-write authority. CLI bound continuation and MCP snapshots include the revision, so a policy-only change requires restarting the page.

CLI `role list` publishes a durable `snapshot`; repeat it as `--snapshot TOKEN` with `nextOffset` to bind continuation. A durable catalogue or task change returns `ROLES_SNAPSHOT_MISMATCH` and requires restarting at offset zero. Current lease coverage is evaluated at `observedAt`; wall time alone does not change the token. Calls omitting `--snapshot` retain existing unbound offset behavior.

For local waiting, use `role next [--role ROLE] --wait-ms N --project PATH`, where `N` is an integer from 1 to 60,000 milliseconds. Omitting `--wait-ms` preserves the immediate single observation. The option requires an explicit project and applies only to `role next`; an unconfigured role registry still returns immediately. Empty observations are followed by local pauses of 1,000 milliseconds, shortened to the remaining budget. Observations run sequentially and stop at any recommendation, including the caller's own work requiring reconciliation.

The wait budget starts immediately before the first role-context read and controls whether another pause or observation may begin. It does not interrupt a read already in flight or change the normal helper timeout, so total command time can exceed `N`. Before each additional observation, the same explicitly selected project is reloaded and its full normalized profile is compared with the initial profile. A changed or unavailable profile ends the wait with `ROLE_WAIT_PROFILE_CHANGED`, including changes to fields unrelated to roles; there is no fallback to an ancestor project. An invalid or nonprogressing local clock is refused with `ROLE_WAIT_CLOCK_INVALID`, with at most `ceil(N / 1000) + 1` observations.

The command emits one normal final recommendation or the last actual empty observation, retaining that observation's timestamp. Waiting does not claim, join, renew, initialize task authority or launch work. The normal final response budget and detail handling still apply.

If a role-next observation completes but its detail publication is refused by the original execution context, the CLI keeps the error and exits unsuccessfully. Its partial response retains the observed task ID, revision, selection action and `asOf` time without further I/O. `shortened:true` and `detailUnavailable:true` distinguish this recovery frame from a complete task summary. A role ID that cannot fit alongside the whole task ID is omitted with an explicit `next` message. The response grants no claim, renewal or permission to restart work.

Use `task renew ID --renewal-number N --progress TEXT --evidence REF` for a supported progress reference. `N` is the original observed `assignment.renewalNumber`, a nonnegative safe integer, and must be supplied explicitly. Preserve that number, the request ID and other original fences on a lost-reply retry; do not refresh the number from a newer read or substitute zero for a missing legacy field. Use `task reassign ID --to-agent-id UUID --to-agent NAME [--to-role ROLE] --reason TEXT` only from a configured coordinator session. `--revision N` and `--assignment ID` may bind the expected state explicitly. Progress evidence is an attributed reference; renewal does not independently verify the referenced artifact.

A successful `role join` uses a durably marked claim. A fresh result also carries the selected role's criticality, scope and selection reason from the same observation, without a second selection call. Its repeated request returns the historical committed assignment before selecting anything else, even if the task was subsequently transferred; it does not invent a historical reason from the current registry. A request previously used for a plain task claim is not a role-join retry. A join that finds no work reports `requestRecorded:false`; it has committed no assignment.

A `role next` response with a recommendation also carries `roleContext.criticality`, `roleContext.scope` and `roleContext.coverage` from the same snapshot as `asOf`. Coverage identifies `shift_assignments` as its source and retains the role's status; it is assignment coverage, not evidence of process activity. An own continuation with a null or removed role keeps unknown coverage and null definition fields. This compact context remains inline when longer task text moves to the detail reference. The recommendation preserves the existing assignment and run and performs no claim or renewal.

A recommendation can become stale before a write. After a conflict, read the current state and choose again; do not overwrite another assignment. For a lost reply, inspect the retained request and reconcile the same intended operation. A new request ID represents a new action, not an automatic retry strategy.

Renewal must reject a transferred or expired assignment and unsupported evidence. Replaying a committed renewal returns its original result; it must not repeatedly move the expiry. Reassignment must preserve the task and its open questions, evidence and existing operation. The former holder is fenced from renewing or completing the new assignment.

If work already has a running operation, inspect the existing receipt and instance identity and continue that same run. Task reassignment does not authorize a second launch or termination of a live operation. An uncertain outcome stays visible until reconciled. When no independent eligible work is available, role selection returns an own live assignment blocked only on reconciliation of its linked unknown run. This fallback preserves the original run and lease; it grants no restart or takeover permission. External blockers, other holders, expired assignments and roles without tasks do not become fallback work.

## Selection and bounded responses

Selection respects project authorization, dependencies, blockers and resource occupancy. Within equally eligible work, uncovered critical roles take precedence according to the configured project order. Deterministic tie-breaking and a short explanation make the result reviewable.

The complete role projection includes `openTasks`, sorted by task ID, for every non-completed task in the supplied authority snapshot, including expired, unassigned and unknown assignments. Each item preserves the task revision, title and full `declaredNextAction` when supplied, plus the observed assignment state and its observation time. `lastKnownAssignment` retains a valid live or expired lease; an absent or invalid optional generation is `null`. It does not turn an expired lease into a current holder. The declared next action is task text, not a new recommendation or permission. `openTasksCoverage` describes completeness only within the supplied snapshot, not the complete project workload.

A normal response is at most 2,048 UTF-8 bytes. Preserve actionable identifiers, the result, critical exceptions, coverage and explicit omitted information; provide continuation or detail references for the remainder. Bulk joins, ranking and counting run in code. The byte limit is not a token measurement.

## Acceptance matrix

All cases use the public CLI and, where offered, its MCP counterpart. Source tests and installed project acceptance are recorded separately.

| Case | Required observation |
|---|---|
| Fresh client | With no chat history, role ID or task ID supplied, the client selects and joins admissible work and performs its first correct action. Manual owner routing: zero. |
| Critical gap | An available critical role is selected before otherwise equally eligible lower-criticality work; the response explains why. |
| Busy holder | A live assignment is not offered for ordinary takeover; joining it does not steal the holder's work. Coordinator reassignment is a separate authorized operation. |
| Concurrent join | Two clients attempt the same assignment. Exactly one write succeeds; the other observes a conflict or already-taken state, with no duplicate assignment. |
| Expired holder | Profile-authorized takeover changes assignment generation. The old holder cannot renew, verify for, or finish the new assignment. |
| Renewal replay | A valid progress renewal commits once. A retry with the same request ID and input returns the same committed result without further extension; changed input is rejected. |
| Reassignment | An authorized coordinator supplies a reason and expected state; an unauthorized session is refused. Replaying the same request creates no additional transfer. Stale state conflicts. |
| Running operation | Handoff retains the prior run ID and instance and returns its correct artifact. Actual starts: one. |
| Unknown evidence | An unreadable, missing or incomplete activity source is reported as unknown with its coverage gap, not as confirmed vacancy or inactivity. |
| Short output | Oversized role lists and long labels remain within 2,048 UTF-8 bytes, retain usable identifiers and explicitly expose omitted information and a detail/continuation path. |
| Real adoption | One real open project line records the installed version, selected role, executor, checked result and evidence. Passing source fixtures alone does not satisfy this case. |

Record tool/model calls, response bytes, time to the first correct action, conflicts, retries, actual starts and owner interventions. Waiting for time or an unchanged empty queue must not require a model call. Report token usage only where actual telemetry supplies it; do not substitute response bytes. Percentage savings require comparable repeated measurements and their spread.
