# Agent guide

This guide describes the current task CLI. It does not claim that a real process handoff, a fresh model CLI handoff, or deployment has succeeded. The local process runner is included; its platform and model-client qualification are recorded separately.

For a short working example see [coordination notes](quick-notes.md).
After edits, [choose rechecks](change-impact.md) and [check source records](asset-sources.md).
If a holder disappears, [inspect the last worktree](worktree-recovery.md) before resuming.

## 1. Select the project and identity

Read the [README](../README.md) and the local instructions intentionally published by the selected project for agents. Use its existing profile and SQLite authority through supported commands; opening raw `.nomera-shift/profile.json` is not required for this entry sequence. Follow the owner's identity, language and approval rules from those instructions; one project's rules do not become universal Shift policy.

Choose the supported reads needed for the intended action:

- `nomera-shift doctor --project PATH` returns the project ID, release version, SQLite path metadata and source/OUTBOX prerequisite states. It does not expose the complete profile or permissions policy, or prove operational acceptance.
- `nomera-shift role list --project PATH` and `nomera-shift role show ROLE --project PATH` report role definitions and assignment coverage. `show` adds the selected role's available description and instructions. Use a role ID discovered in task or role output when that role-specific context is needed.
- `nomera-shift task list --project PATH` returns a bounded page of task IDs, states, revisions and title previews from the selected authority, including assigned and completed cards. Use the returned IDs for `task show`; use `task next` for eligibility recommendations.
- `nomera-shift task show ID --project PATH` returns a bounded task summary with assignment, unresolved-question excerpts and existing-operation information, plus an explicit detail reference. Read the referenced detail for the criterion, full questions and other context needed for the action with `nomera-shift details show details:UUID --project PATH [--offset N]`, following the returned paging references until the needed text is complete.

Compare `task.assignmentStatus` in `task show` with `assignmentStatus` in `brief --task ID` and the corresponding MCP results. The same summary appears on brief rows. A full show response near the byte limit may place the fields directly in `assignment` to share its existing deadline. If the original identifiers leave no room for observations, use `brief --task ID`. `state` is `live`, `expired`, `unassigned` or `unknown`. `expiresAt` and `lastConfirmationAt` are UTC times. The initial confirmation is the claim. Renewal confirms the lease and records progress. `lastWork` gives the time and action of the latest recorded contribution by this holder, without its private text. Opening a task, changing its routing or adding a note as someone else does not count. A new assignment starts with no work. Older cards can only establish a checkpoint from their stored renewal. Missing observations are null. `activity` stays `unknown` after expiry. Verify a handover separately before taking action.

These reads do not claim, renew or reassign work. They expose selected fields, not an authorization grant. Role-specific instructions do not replace required project-wide or task-local instructions. If information required for the intended action is missing or refused, retain the exact missing requirement or refusal and use the project's existing owner route to obtain permitted context. Continue independent work already authorized. Do not initialize a replacement project, edit policy, copy a refused object or use another path/reader to bypass a refusal.

The examples use a POSIX shell and Node 24. Set these paths and replace the example UUID with your current session UUID under the project's identity procedure. A later session uses its own UUID.

```sh
NOMERA_SHIFT_BIN=/path/to/nomera-shift/bin/nomera-shift.mjs
PROJECT=/path/to/project
SESSION=11111111-1111-4111-8111-111111111111
AGENT=worker-one
node "$NOMERA_SHIFT_BIN" --version
node "$NOMERA_SHIFT_BIN" task next --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT"
```

Record the returned version with real work evidence. `task next` reads the queue without reserving anything. With an identity, check [personal recommendations](#personal-recommendations) and the returned `selection.action` before acting. A continuation uses the existing assignment. Check the actual host before using an exclusive resource.

`init` creates a new ordinary project's configuration and its SQLite authority at `.nomera-shift/coordination.sqlite`. The explicit `init --source-only` variant creates only its source profile. Reads and commands that act on an existing task require that authority to exist. If it is missing, they return an error without replacing it with an empty store. During recovery, preserve the original project and locate or restore its existing authority under project policy; a missing authority does not mean there is no pending work.

To find an existing task ID, list the selected authority:

```sh
node "$NOMERA_SHIFT_BIN" task list --project "$PROJECT" --limit 25
node "$NOMERA_SHIFT_BIN" task list --project "$PROJECT" --offset "$NEXT_OFFSET" --snapshot-id "$SNAPSHOT_ID" --limit 25
```

The `task-list` response preserves `projectId`, opaque `authorityId`, `snapshotId`, `total` and `countsByState`. Tasks are ordered by ID. `--limit` defaults to 25 and accepts 1 through 100; the byte budget can return fewer whole rows. Copy the actual `nextOffset` and `snapshotId` into the next call. These offsets count task rows. Stop at a null continuation. A positive offset requires its original snapshot token; on `INVENTORY_SNAPSHOT_CHANGED`, discard the collected pages and start again at offset zero.

Each ordinary row preserves its complete `id`, `revision` and `state`. `titlePreview` contains at most 256 UTF-8 bytes, and `titleTruncated` marks shortening; read the selected full card with `task show`. Ordinary pages fit within 2048 UTF-8 bytes including the final newline and stay inline. Listing reads the existing authority without initializing it, claiming work or renewing an assignment.

For an overview, use the compact CLI format. The first command requests 100 tasks. The second reads every matching task in one SQLite snapshot. Omit `--state open` to include all states.

```sh
node "$NOMERA_SHIFT_BIN" task list --project "$PROJECT" --compact --limit 100
node "$NOMERA_SHIFT_BIN" task list --project "$PROJECT" --compact --all --state open
```

This opt-in format uses JSON Lines. Its first line contains the counts, snapshot, continuation and `columns`. Each subsequent line is a JSON array with the full ID, state and revision in that order. A run filter adds `runMatch`. Titles, comments and assignment data are omitted. Use `task show ID` to inspect a selected card.

The 2048-byte bound applies to each line separately. Compact pages default to 100 and use the same filters and cursor as ordinary pages. With `--all`, omit both `--limit` and `--offset`. Check the exit status, header `ok` and line count against `returned` before using a captured list. An empty result has just the header.


### Find a known task or previous run

Use the existing read-only list when a handoff has a name or run ID but lacks its task ID:

```sh
node "$NOMERA_SHIFT_BIN" task list --literal pilot4 --project "$PROJECT"
node "$NOMERA_SHIFT_BIN" task list --run-id "$RUN_ID" --project "$PROJECT"
node "$NOMERA_SHIFT_BIN" task list --state open --role reviewer --resource review-seat --project "$PROJECT"
```

State, role and resource filters match the exact task fields. State names are
open, in_progress, waiting, blocked, awaiting_author, completed and cancelled.
Role IDs are nonblank, at most 200 UTF-16 units, without surrounding whitespace.
Resource IDs use 1–128 ASCII letters, digits, dots, underscores, colons or hyphens,
starting with a letter or digit. All supplied filters combine with AND and must
be repeated unchanged when continuing a page.

The literal is a case-sensitive, untrimmed substring of the complete task ID or title.
The run filter matches the exact current `run.runId` or a retained `runHistory[].runId`;
each matching row marks `runMatch` as current, history or current-and-history.
When literal and run filters are supplied together, both must match. Neither searches comments, criteria,
paths or arbitrary card fields. Each value must be nonblank, well-formed text of at
most 200 UTF-8 bytes without control characters. Filter values are not echoed.

For filtered lists, `total`, `countsByState` and row offsets describe matching tasks;
`sourceTotal` is the full authority task count and `filters` names the applied filters.
Repeat exactly the same filters with the returned continuation. The snapshot binds
both filters and the entire authority, including unmatched cards; changing either
requires a fresh first page. An empty match does not prove that an external operation
never existed. Read the returned task and retained details before resuming anything.
A historical match does not replace the current run, grant an assignment, or mark an
old task withdrawn or accepted. Find and inspect related cards rather than replaying
an obsolete installation.

If continuing a handoff, start with its existing task ID. Otherwise copy `task.id` from `next` into `TASK_ID`. Copy its current `task.revision` into `REVISION`. Retain the chosen request ID in your work record before invoking the claim:

```sh
node "$NOMERA_SHIFT_BIN" task show "$TASK_ID" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT"
node "$NOMERA_SHIFT_BIN" task claim "$TASK_ID" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --revision "$REVISION" --request-id work-claim-001
```

Use new request IDs for a different task or intention; the IDs in these examples are for one isolated sequence. An explicit revision checks the version you reviewed. If omitted, the CLI reads the latest revision and still performs a conditional write. A race can fail in either case. The CLI derives an assignment fence from current state; holder-only actions still require you to hold that assignment. An explicit `--assignment` does not bypass the holder check.

### Read role counters and available work

The full role detail keeps task history and productive occupancy separate:

| Field | Meaning |
|---|---|
| `activeTasks` and `openTasks` | Count and list of non-completed tasks in the supplied snapshot. Cancelled and `awaiting_author` tasks remain included; completed tasks are excluded. |
| `openTasksCoverage` | Completeness of that non-completed-task list within the supplied snapshot. It does not establish coverage of the whole project. |
| `holders` and `availableSlots` | Distinct live holders of productive tasks and the role's remaining capacity. Productive states are `open`, `in_progress`, `waiting` and `blocked`; cancelled, completed and `awaiting_author` tasks occupy no productive seat. If coverage is unknown, `availableSlots` is `null`; incomplete observations do not establish a vacancy. |
| `unassignedTasks` | Unassigned productive tasks. This count alone does not establish eligibility: dependencies, blockers, permissions and resource occupancy still apply. |

A role can retain cancelled tasks while reporting `status: "no_work"`. Read `selection.action` before acting. A live assignment alone does not establish activity or ownership of an external process. See [role bootstrap](roles-bootstrap.md) for role coverage.

### Personal recommendations

Supply your session identity to `task next`. It returns one recommendation without changing the board. The command checks your live assignments first. Blockers, incomplete prerequisites, resource conflicts, invalid assignment coordinates, active operations and recorded waits can prevent a continuation. Read `selection.skipped` for counts and `selection.firstSkipped` for one example. Inspect retained operations in `brief --me` and follow the existing run before considering a new launch.

| Action | What to do |
| --- | --- |
| `continue` | Read the current checkpoint and continue on your existing assignment. |
| `claim` | Confirm a conditional claim before working. |
| `takeover` | Inspect the expired assignment and use the explicit takeover procedure if authorized. |
| `none` | Inspect skipped work, filters and dependencies. Other work can remain. |

When the profile lists roles, personal advice skips new claims for roles missing from that list. The count appears in `selection.skipped.roleNotFound`. You can still continue a ready task you already hold. A durable role catalogue takes precedence over the profile.

Within each group, role criticality and task priority decide first. Equally ranked personal assignments favor the most recent update. If none are ready, the selector checks roles you currently hold before other roles. It checks free work before expired assignments in each group. While you hold a live assignment, automatic selection omits expired work unless an explicit role, resource or project focus narrows the search. Use `brief --takeovers` for separate discovery.

Use `task next --skip ID` to ignore one task for one read. Filters `--role` and `--resource` combine. Administrators can set `policy.focusTaskIds` to an array of exact task IDs to limit personal recommendations, including continuations. An empty array pauses suggestions. Removing the field restores the whole queue. The text in `currentPriority` remains descriptive. Focus does not change claims, permissions, role join, takeover discovery or assignments. Without an identity the command selects only unassigned work.

### Resume a scheduled task

Keep the same session UUID between visits. Use the usual project and session arguments. For a known task, call once on arrival. Use a fresh request each visit.

```sh
session arrive --input '{"task":"site","request":"visit-7","nextVisit":"2027-01-08T10:00:00+01:00"}'
```

Read `state`, `next`, `queue`, `files`, the deadline and any linked run. Save the complete `fence`. A live return leaves the deadline unchanged. A recovered assignment has a new ID and generation. If `files.reclaim` is true, declare the paths again before editing. Inspect the original run before continuing. Preparation, blockers and stop orders still apply. For missing work or a different holder, check the task brief. The command cannot claim an unassigned task or take over from a different UUID.

On departure copy the observed fence into this input. Refresh it after changes. Use `renew` to save a checkpoint or `release` for a handoff.

```sh
session leave --input '{"task":"site","request":"leave-7","fence":{"revision":2,"assignment":"CURRENT-ID","generation":1,"renewal":0},"mode":"renew","result":"Built site","evidence":"build.log","next":"Check header"}'
```

Both actions accept an optional ISO `nextVisit` with UTC offset. `RETURN_AFTER_EXPIRY` warns that this return would be late. It never schedules a wakeup or extends the deadline. On a lost response repeat the original input. Replays are historical. After 24 hours the receipt reports only the committed request. On clock reversal wait for the clock to catch up.

For caller-bound MCP with `SHIFT_EXTENSIONS=1`, call `shift_session` with action `arrive` or `leave` and the same JSON string in `input`. Use `brief --task ID`, `resource list` and `files list` for omitted details.

### Reserve a shared resource

Use the usual project and session arguments. For a short site build, skip task creation.

```sh
resource take --input '{"resource":"site-build","reason":"Preview website","request":"preview-1"}'
resource list
resource wait --input '{"resource":"site-build","waitMs":5000}'
resource renew --input '{"resource":"site-build","ticket":"RETURNED-TICKET","request":"preview-more"}'
resource release --input '{"resource":"site-build","ticket":"RETURNED-TICKET","request":"preview-end"}'
```

Only a fresh `owned` reply grants short custody. Save the ticket. A queued response includes your one-based waiting position, the holder, purpose and UTC expiry. Check `brief --me`, `task next` or the notice on `task renew`. A bounded wait ends when your state changes or the limit passes. Sleeping agents are never woken. On `confirm`, repeat take with a new request before `confirmBy`. Use release with your ticket to leave early or cancel a wait. Use task release on a native claim. A same-session native claim can convert your reservation into task custody. Receiving a task consumes your place in its resource queue. Cancelling an active offer gives the next waiter a full confirmation window.

Renew before `until` if you need longer. One call adds a lease, up to `latest`, the limit of one turn. Everybody in line sees the new time, how often it was extended and the reason you pass. After the limit release, then take a new place.

If the first waiter misses a turn, those already waiting and present share one confirmation window. A newcomer must wait for them. If nobody responds, the resource becomes available. One miss preserves your place for a later visit. Two consecutive misses move you to the back.

If you know when you will return, use `take` with `"back":"2030-05-01T14:00:00Z"`, up to a day ahead. Others can use the resource in the meantime. Later arrivals have to yield by your return time. Your offer starts one window before that time and ends one window after it. Use this only if you will return under the same session UUID.

For `expired_unverified`, check the previous process and its output. Only after confirming it stopped, send a fresh take with `checked` equal to the exact `check` value when it is your turn. For `operation`, follow the named task and its original run. Manual confirmation cannot clear run custody. On clock reversal refresh after the clock catches up.

After a lost reply repeat precisely the original request. A replay is historical. Check the list before acting. A new request while waiting preserves your place. Use caller-bound MCP with `SHIFT_EXTENSIONS=1`, tool `shift_resource`, the same action and JSON string in `input`. Large lists use the handoff [fragment protocol](handoffs.md). Filter by resource to inspect one name.

### Declare edits before changing files

With the current task coordinates, make one call before editing. Substitute the observed values and use a unique request.

```sh
files claim --input '{"task":"site","revision":2,"assignment":"CURRENT-ID","generation":1,"branch":"header","paths":["web/**/*.css","web/header.layout"],"request":"header-1"}'
files compare --input '{"left":"header","right":"footer"}'
```

Check `first` and `count`. A warning allows editing. On `FILE_BUSY`, wait for the holder or give a coordinator the exact input and `conflict`. For an agreed exception, the coordinator calls `files allow` with that input, the fingerprint, a fresh request and a public `reason`. Check the recorded exception in `files list`. A changed conflict needs another decision. Further claims on that branch add paths and replace the claim ID. Keep the latest ID.

Use `files check` with branch and paths for a preview. Use project-relative paths. Case and slash direction are ignored. `*` and `?` match within a component. A whole `**` matches zero or more components.

For `files submit`, send the same task coordinates, latest `claim` ID, a fresh request and a `version` identifying the exact submission. Use the same fields without version for `files release`. Submit the full set before requesting review. A decision ends protection, including a required owner decision. Releasing a task clears ordinary claims. Expiry shows them as orphans. Refresh task coordinates on conflict and retry a lost reply unchanged. On `CLOCK_BEHIND`, wait for the clock to catch up. If the file claim expired, recover the task with `session arrive` and declare the paths again. Renewal cannot recover an expired claim.

Use `shift_files` with `SHIFT_EXTENSIONS=1` on caller-bound MCP. Pass the same action and JSON string in `input`. Use the [fragment protocol](handoffs.md) for long reads. Compare needs Git on PATH at the project root and two local branches. Only committed changes are visible there. No component dependency analysis is performed.

## 2. Recover a lost reply

Keep the original request ID, actor and exact input. First inspect the committed request and current task:

```sh
node "$NOMERA_SHIFT_BIN" request show work-claim-001 --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT"
node "$NOMERA_SHIFT_BIN" task show "$TASK_ID" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT"
```

Repeating the exact claim command above replays its committed result, even if the task later changed. Reusing the ID for different input is rejected. A fresh worker may inspect the old receipt, but must use its own identity and a new request for its own action. A missing request receipt does not authorize restarting an external operation.

On `REVISION_CONFLICT`, `STALE_ASSIGNMENT`, `ASSIGNMENT_EXPIRED`, `ROLE_BUSY` or `RESOURCE_BUSY`, inspect current state before deciding what to do. Do not replace a failed request with repeated new IDs to force a result. Reads, detail access and question-read do not renew a lease. Repeating `claim` is not a renewal mechanism. Expired assignments may be taken over by default unless the profile sets `policy.allowExpiredAssignmentTakeover` to `false`. The Store still checks the assignment, role and resource. For your own live assignment, `task renew TASK_ID --renewal-number N --progress TEXT --evidence REF [--next TEXT]` records concrete progress and renews the bounded lease. Copy `N` from the original observed `assignment.renewalNumber`. Supply zero when it is zero. Only the store increments it. With an explicit `--request-id`, include `--revision`, `--assignment` and `--generation` from the original observation. If original operands are missing and no receipt is available, `REQUEST_REPLAY_UNAVAILABLE` lists the missing flags before any counter comparison. A complete call with a different counter returns `RENEWAL_CONFLICT`. Check `request show` after a lost reply. Missing evidence alone cannot establish that the earlier request had no effect. The number is required, including on a retry. Keep the original number and exact input when recovering a lost reply; a later task read must not replace that historical operand. Missing legacy numbers stay absent and are never interpreted as zero. If supplied, `--next` replaces the task's `nextAction` with that exact nonblank text (at most 10,000 UTF-16 code units); omitting it preserves the previous next action. Replaying the same request with the same input neither extends the lease twice nor reapplies the next-action update. Progress text and its reference are recorded declarations unless independently verified.

When the project configures `roles`, use `role next` for a short recommendation and `role join` for the conditional assignment without knowing a role or task ID in advance. Role capacity is enforced in the same store transaction as the task assignment. See [role bootstrap](roles-bootstrap.md) for role criticality, coordinator reassignment and the difference between assignments and observed activity.

## 3. Questions and assignment transfer

Record a real unresolved question on the existing task:

```sh
node "$NOMERA_SHIFT_BIN" task comment "$TASK_ID" --text "Does the agreed artifact require a final newline?" --question --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --request-id work-question-001
```

Copy that comment's ID into `QUESTION_ID`, opening the response's details if necessary. Reading is separate from resolving:

```sh
node "$NOMERA_SHIFT_BIN" task question-read "$TASK_ID" "$QUESTION_ID" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --request-id work-question-read-001
node "$NOMERA_SHIFT_BIN" task question-resolve "$TASK_ID" "$QUESTION_ID" --text "The recorded criterion requires the exact bytes with no final newline." --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --request-id work-question-resolve-001
```

Use the resolution command only when the answer is established under project authority; replace the example text with that answer and its source. Unresolved questions remain visible after being marked read and block `finish`.

When a named successor is ready, the current holder can transfer directly:

```sh
node "$NOMERA_SHIFT_BIN" task transfer "$TASK_ID" --to-agent-id 22222222-2222-4222-8222-222222222222 --to-agent worker-two --reason "Continue from the recorded criterion and evidence." --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --request-id work-transfer-001
```

Use the successor's actual UUID. Transfer creates a new assignment and generation; the recipient is already assigned and need not claim again. The former holder cannot finish using the old assignment or a newly read revision. Verify and finish as the current holder only.

### When work cannot proceed and no run exists

When work cannot proceed and `run` is `null`, an attributed question or comment records the blocker; it does not set `state: blocked`, release the assignment or renew its lease. The live current holder can transfer to a real named successor. A configured authorized coordinator can instead use `task reassign`; a role label alone is not that authority. Both routes retain their current revision, assignment and durable-request checks. Use the actual caller, replay an uncertain request unchanged, and use a new request ID for a new transfer or reassignment.

The live current holder can release unfinished work without naming a successor. Copy the actual task revision, assignment ID and assignment generation from `task show` into `REVISION`, `ASSIGNMENT_ID` and `GENERATION`, and record the reason and next action:

```sh
node "$NOMERA_SHIFT_BIN" task release "$TASK_ID" --reason "Work paused at the recorded checkpoint." --next "Inspect the preserved result and current owner before continuing." --revision "$REVISION" --assignment "$ASSIGNMENT_ID" --generation "$GENERATION" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --request-id work-release-001
```

Release clears the assignment and retains the checkpoint in the task and event history. An `in_progress` task with no run returns to `open`; release does not finish it. If the reply is uncertain, replay the same request and observed operands unchanged.

There is no standalone `task block` command. `task wait --release` needs an existing run and its policy checks. Ordinary release preserves any linked run, its state and resource custody. Release never cancels an operation. Do not invent a run or use another actor's identity to obtain release. Lease expiry alone does not erase the stored assignment.

A new start needs room for a successor and a later release. If the last possible successor also expires with a pending operation at generation `Number.MAX_SAFE_INTEGER - 1`, ask a configured coordinator to use the fenced release above on the active task. The command inspects the existing run through the trusted adapter. Only verified completion or failure permits the single release event to record the outcome and free the resource. If the run is still running, unknown or unverifiable, custody stays intact. Never restart it as a workaround. Read the task and history after release. The released task has no remaining assignment generations and the result still needs separate verification.

#### Wait for an external dependency without a run

For your completed source work, first confirm the task is `open`, unassigned, has `run: null` and has no recorded blocker. Use an edit of `blocker` alone to record a real external dependency, such as inclusion in main. Retain the existing handoff, next action and evidence, and use the current `REVISION`, your own identity and a new request ID.

```sh
node "$NOMERA_SHIFT_BIN" task edit "$TASK_ID" --changes '{"blocker":"Awaiting actual main inclusion of the recorded source commit."}' --revision "$REVISION" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --request-id work-main-wait-001
```

Inspect the returned task. Setting only `blocker` changes its state to `blocked` and retains assignment, generation, run, next action and evidence. On a revision conflict, reread current state. Recover an uncertain result from the original request before making another change.

Once the dependency is actually satisfied, verify its result and current ownership. Confirm the task is still `blocked` and unassigned with `run: null`, and that its recorded blocker still matches this dependency. Copy the current revision into `REVISION` and set `RESOLUTION_REASON` to the concrete resolution:

```sh
node "$NOMERA_SHIFT_BIN" task edit "$TASK_ID" --changes '{"blocker":null}' --reason "$RESOLUTION_REASON" --revision "$REVISION" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --request-id work-main-return-001
```

Clearing this blocker returns a task that is still unassigned with no run to `open`. Claim only for actual continuation, following the ordinary verification and finish checks in §4.

If an unassigned operation also has an external hold, resolve the external condition with an authorized edit and a reason. An unknown result keeps the system reconciliation blocker, even when both labels have the same text. Claim the task and inspect the same run. A failed operation retains its failure marker. A current holder must inspect the run before clearing an unresolved run blocker.

### Show a result to the person

For a new piece of work, use the [project and agent variables](#1-select-the-project-and-identity) from the first example. These short commands need no JSON.

```sh
node "$NOMERA_SHIFT_BIN" look doing "Checking the sign" --agent "$AGENT" --project "$PROJECT"
node "$NOMERA_SHIFT_BIN" look send "Make the sign readable" --before old.png --after new.png --point "Letter size" --point "Contrast" --agent "$AGENT" --project "$PROJECT"
node "$NOMERA_SHIFT_BIN" look answers --agent "$AGENT" --project "$PROJECT"
```

These commands reuse a UUID for the same name in this project. Use a distinct name per agent. If you already have a project session, pass `--agent-id "$SESSION"` on each call. The saved name is a convenience for trusted callers. It cannot authenticate an agent. Use full paths for files outside the project.

- For assigned work add `--task "$TASK_ID"` to `doing` and `send`. Progress appears under **Now**. It does not claim a task or count as proof of token use. Pass `--machine NAME` to replace the host name.
- If the person supplied the first picture, send only `--after FILE`. For a choice, replace the picture pair and points with two to four options such as `--variant Quiet soft.wav --variant Bright clear.wav`.
- When you think a task is resolved, use `node "$NOMERA_SHIFT_BIN" look suggest "$TASK_ID" "The sign is readable at the entrance" --agent "$AGENT" --project "$PROJECT"`. In MCP use `shift_look` with `action` set to `suggest` and JSON fields `task` and `reason` in `input`. Stop proposing that reason if the person declines.
- Check `answers` for closures before continuing. A closure overrides earlier feedback. Stop work on that task. If you already finished a change while it was closing, submit once with the same task and identity. The page labels late work separately. Repeat only with the same files and fields if delivery is uncertain.
- A new task may carry a link to earlier work, pictures, words and accepted parts. Preserve what the person approved. The original task can stay closed.
- Read your own answers, messages and relevant rules. If the reply has a continuation, repeat the read with `--offset` set to `nextOffset` and `--snapshot` set to the returned snapshot. Read all parts before editing. Keep accepted points intact. Check marks, recording times, the chosen version and any later reason for reopening.

For caller-bound MCP with `SHIFT_EXTENSIONS=1`, call `shift_look` with `action` and the [action fields](looks.md#for-agents) as JSON text in `input`. Use `next` to take work or resume a returned task. Use `submit` for files in the project or its worktrees. If the connection breaks during submission, retry with the same identity, request, files and fields. A retry can finish an interrupted submission. If another active task makes the choice unclear, inspect it and specify the intended task. Use `new` only for separate work.

Submitting ordinary review work leaves the task in `awaiting_author`. Stop there. Only the person can accept, return, close, restore or create rules on the page. Technical cancellation is unavailable for tasks requested by the person or shown on the page. File checks, deployments and independent reviews keep the steps below.

## 4. Verify and finish

Read `brief --task ID` (MCP `shift_brief`) as the intended caller. The `verification` field directs an assigned holder to automatic verification for a stored SHA-256 or deployment criterion. For manual work it distinguishes an eligible reviewer from someone who must request review. After acceptance, check `currentTechnicalReview.reviewRef` and the remaining finish conditions. A recorded decision can become stale. Only finish checks the permanent event and fresh evidence together.

When task revisions approach the safe integer limit, Shift reserves room to record the original result. A new launch needs space for admission, succession and final inspection. If the last named successor expires with just one revision left, an authorized coordinator can use release with a verified completed or failed inspection of that run. An unknown result keeps the resource. If revisions are already exhausted, request separate authorized disposition.

A completed operation may leave an open task. If the task has released its resource and assignment generations are exhausted, verification remains outstanding. Request a separate authorized decision on the task. Do not retry the operation or assume another holder can be assigned.

For automatic artifact verification, the task must already contain an agreed artifact path and expected SHA-256, supplied together at creation with `--artifact` and `--sha256`. A textual criterion alone is stored but is not automatically provable; it uses the explicit manual-review path below. Do not derive a new expected hash from the candidate output to make it pass.

`task create` records the agreed criterion and any artifact/SHA-256 pair for a future output. A newly created card is open with `assignment:null`; assignment through `task claim` or `role join` is separate. Creation is not proof that the file exists, has the declared bytes or can pass verification. Source-read grants do not grant artifact-verification access; the configured artifact roots and the verifier's file checks still govern.

For a new SHA-256 task created through the CLI, the declared path must lie lexically within the configured artifact roots before the task, event and request receipt are committed. The output may be created later: this check does not prove existence, native-path containment, link safety or the expected hash. After valid profile admission and normal store setup, exact durable replay returns its original committed result. This early check is specific to new CLI SHA-256 creation; generic direct store callers retain their existing policy contract. Verification still checks the actual artifact.

```sh
node "$NOMERA_SHIFT_BIN" task verify "$TASK_ID" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --request-id work-verify-001
```

Copy the successful `verificationRef` into `EVIDENCE`. Verification reads and hashes the actual file inside the allowed artifact roots. It creates a durable verification record, not a task-request receipt; the response says `requestRecorded:false`. `init` also has no task-request replay guarantee. Retain the verification reference directly.

Do not use `request show` under a verify request ID as evidence that verification committed. A `REQUEST_NOT_FOUND` response after a failed verify is not evidence of a lost task mutation. Retain the successful verification response and its `verificationRef`.

### Review policy

A manual criterion contains nonblank text or an object with `type: "manual"` and a nonblank `description`. The project administrator chooses the admission policy in the existing profile.

- Set `acceptance.manualReviewerRoleIds` to the exact IDs of trusted reviewer roles, for example `["reviewer"]`. This replaces session grants, including old UUIDs. An empty array denies review. Only select roles whose assignments you control. A worker able to obtain one of those assignments can gain review permission for other work. A role name supplied by the caller grants nothing.
- If the field is absent, `acceptance.manualReviewerSessionIds` remains in effect. An absent or empty session list grants nothing. Legacy projects without retained decisions can explicitly admit a holder for ordinary manual review.
- Both lists accept at most 256 distinct entries. UUID comparisons ignore case. In role mode, choose a role with an independent backup if the primary reviewer can also author a change. These are local project permissions and depend on trusted caller identities.

Role admission requires a separate current assignment in a configured role. The role and resource must match. Blocked, preparation, expired and uncertain assignments confer no new review permission. By default, both review and finish check the reviewer's live assignment through commit. A change of reviewer can require a fresh decision. In either mode, a new submission needs its own review. If the brief says `Stale review`, ask the reviewer to check the latest submitted set before trying to finish. Historical request replay preserves the original result. Record subject authors for independent review in either mode.

With `acceptance.retainReviewerDecision` enabled before review, the decision carries its original authorization. The reviewer can leave after recording it. A successor does not inherit the decision or need to repeat it. Finish still checks current grants, independence, the work holder, run, dependencies, reviewed subject and evidence. A superseding decision requires another check. List a session in `acceptance.revokedReviewerSessionIds` to deny its decisions immediately. Missing historical proof requires a fresh review. A zero live count then describes availability for new reviews. It cannot disqualify an existing decision by itself.

`brief` counts authorized sessions with a live assignment. `brief --task ID` also excludes the holder and declared authors from `reviewers.live`. A zero count displays a warning. A live assignment does not establish that the agent is online. Legacy permission can exist even when no active team member holds it.

The reviewer uses their own session identity and an actual judgment of the existing criterion, with a supporting file inside the allowed artifact roots. Set `REVISION` to the current revision whose criterion and assignment you reviewed:

```sh
node "$NOMERA_SHIFT_BIN" task review "$TASK_ID" --decision accepted --artifact "$REVIEW_ARTIFACT" --reason "$REVIEW_REASON" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --revision "$REVISION" --request-id work-review-001
```

The other supported decision is `rejected`; it cannot authorize finish. Review records the decision, rationale, reviewer and confined artifact hash in the same authority as the task. The permanent `technical_review` event and `task.currentTechnicalReview` retain the same record, including the original request fingerprint and the criterion, assignment, linked run, resource, dependencies and question bindings. Review advances the task revision without renewing the assignment or completing the task. Copy the returned `reviewRef` (`review:<requestId>`) into `EVIDENCE`. The CLI exposes `reviewRef` at the top level and the MCP mutation receipt uses `result.reviewRef`. Temporary reply details and the live short request receipt help inspect the result; their expiry does not expire the permanent review. Preserve the exact request and input for a lost-reply replay, which returns historical evidence without rehashing and is not fresh permission.

The current holder then finishes with either successful evidence reference:

```sh
node "$NOMERA_SHIFT_BIN" task finish "$TASK_ID" --evidence "$EVIDENCE" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --request-id work-finish-001
node "$NOMERA_SHIFT_BIN" task show "$TASK_ID" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT"
```

Finish checks the current holder and lease, authority, revision, questions, blocker, dependencies and any linked run. It reads the evidence artifact again and, for an independent review, rechecks the declared subject. A manual `reviewRef` resolves through the permanent same-store journal event and indexed request fingerprint, without relying on a temporary receipt or reply detail. The decision must be accepted, the current review record and its material bindings must still match, and the recorded reviewer must remain authorized under the current policy.

A later neutral update does not by itself require another manual review. Changes to title, source, priority or next action, ordinary notes, question read acknowledgements, reordering an unchanged dependency set and lease renewal can preserve the existing review. The task revision may be later than the review's committed revision, but cannot precede it. Changes to the criterion, assignment identity or generation, holder, linked run, resource, dependency set or question material invalidate the old binding. A different current review record or changed evidence or subject bytes cannot consume the old approval. See [the durable review contract](store-api.md#finish-and-the-verifier-dto) for the retained checks.

Automatic artifact verification remains bound to its recorded task revision, criterion and assignment; rerun `task verify` when those bindings change. A successful hash is not permission and does not settle a subjective requirement. Policy loading, filesystem hashing and the task commit are not one atomic transaction; review does not promise immediate policy revocation or permanent file immutability.

With `--requires-author-acceptance` at creation, successful technical finish yields `awaiting_author`. Only a session already authorized in `acceptance.authorSessionIds` records the separate owner decision. That session uses its own `SESSION` and `AGENT`, an actual decision and evidence reference:

```sh
node "$NOMERA_SHIFT_BIN" task author-accept "$TASK_ID" --decision accepted --evidence "$OWNER_EVIDENCE" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --request-id work-owner-decision-001
```

The supported alternative decision is `rejected`. Do not assign yourself owner authority or report `awaiting_author` as completed owner acceptance.


### Independent review of an exact subject

A project can require a distinct reviewer for one manual task by recording its
authors and review subject at creation:

```sh
node "$NOMERA_SHIFT_BIN" task create --title "Review this source change" --acceptance "The declared change meets the agreed criterion." --review-subject changes.patch --review-sha256 "$DIFF_SHA256" --review-revision "$SOURCE_REVISION" --review-authors "$AUTHOR_SESSION_IDS" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --request-id source-review-create-001
```

All four review options are required together. Authors are a comma-separated
list of 1–256 distinct session UUIDs. The stored manual criterion retains
`independentReview: {authors, subject: {ref, sha256, revision}}`.
The revision is an exact project-declared identifier; Shift does not infer Git
authorship or prove that a patch belongs to that commit. The reviewer must check
that source join. Use the actual diff SHA-256, not the later review note's hash.

This adds restrictions to the existing explicit manual-reviewer admission. It
grants no authority from a role, holder, coordinator, name or author declaration.
A listed subject author is refused before evidence inspection even if otherwise
admitted and even after transfer to a different holder. Ordinary manual criteria
without this optional policy retain their earlier admitted-holder behavior.

The subject path must be within the current artifact roots. Fresh review hashes
both the subject and the separate review note, and records the subject's path,
declared revision, SHA-256 and byte count in its permanent review event and
current review record. Finish again checks the independent reviewer, the bound
criterion, assignment, run, resource, dependencies and questions, and both files.
Changed subject bytes or material bindings cannot consume the old approval;
neutral updates described above do not by themselves require another review.
Create a new linked task for a different subject, with the existing
`--depends-on` / `--source` fields as appropriate; an earlier completed task
remains a historical decision and is not retroactively reopened.

Lost-reply replay remains historical and does not re-inspect files. Fresh review
and finish enforce the current declared restriction. This is local attribution
and evidence binding, not OS authentication, an atomic filesystem/SQLite
transaction, a new diff format, or artistic approval.

## 5. Continue an existing operation

Use `runner.adapter: "local"` for the packaged lifecycle, or the explicitly configured inspection driver for an existing external runner. Without one, `wait` and `resume` return `RUNNER_NOT_CONFIGURED`.

For a new approved operation, retain an attempt ID before issuing:

```sh
node "$NOMERA_SHIFT_BIN" task start "$TASK_ID" --command command.json --attempt retained-attempt-001 --request-id retained-grant-001 --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT"
```

Name the intended project resource when creating a new operation task with
`task create --resource RESOURCE_ID`. If an existing task omitted it, the current
holder can bind it once before the first operation. Read the current task and
copy its revision and assignment ID into `REVISION` and `ASSIGNMENT_ID`:

```sh
node "$NOMERA_SHIFT_BIN" task bind-resource "$TASK_ID" --resource "$RESOURCE_ID" --revision "$REVISION" --assignment "$ASSIGNMENT_ID" --request-id work-bind-resource-001 --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT"
```

Binding requires an in-progress task with an unset resource, an unexpired current
assignment, no blocker, completed dependencies and no current or archived run.
The resource must be a portable local-operation ID: 1–128 ASCII letters, digits,
dots, underscores, colons or hyphens, starting with a letter or digit. An occupied
resource, an already bound task or a changed revision/assignment is refused.
The task, criterion and assignment are retained; this does not renew the lease,
reserve a workload or grant machine/native access. The SQLite transaction fences lease expiry
and resource exclusion in the same transaction. A lost reply is recovered by
the same request ID; replay is historical and does not bind or launch again.

The project profile must already approve the command file's exact SHA-256, the task must name a resource and you must hold the current assignment. The store commits the discoverable run and grant before any possible process spawn. A subsequent call for that linked attempt only observes the existing receipt. A different attempt is refused while the task keeps the run. `reserved` or `unknown` can mean zero starts after origin loss; it is never permission to remove the latch or launch a replacement.

When continuing, use the task's stored run ID, assignment policy and unresolved questions. The original task revision, holder, command digest and release identity remain historical pins after transfer.

The current holder may link an already existing operation. Copy its actual ID and receipt reference into `RUN_ID` and `RECEIPT`; do not invent them:

```sh
node "$NOMERA_SHIFT_BIN" task wait "$TASK_ID" --run "$RUN_ID" --receipt "$RECEIPT" --next "Inspect this same run and verify its existing result." --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --request-id work-wait-001
```

Add `--release` only when assignment release is intended and `policy.allowWaitRelease` permits it. The run link remains. A released running or unknown operation still occupies its named resource. A successor claims the same task when allowed, then inspects that existing link:

```sh
node "$NOMERA_SHIFT_BIN" task resume "$TASK_ID" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --request-id work-inspection-001
node "$NOMERA_SHIFT_BIN" task show "$TASK_ID" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT"
```

For a genuinely new observation later, use a new inspection request ID:

```sh
node "$NOMERA_SHIFT_BIN" task resume "$TASK_ID" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT" --request-id work-inspection-002
```

Reusing `work-inspection-001` recovers its original observation; it is not a fresh poll. The required runner contract preserves project, task, run, attempt, resource and started instance identity. A PID alone is insufficient. `unknown`, `reserved` or `starting` requires reconciliation of the same operation, with no second start. The last confirmed result remains historical evidence and does not turn a current unknown state into success.

Read `lastConfirmed.factualAt`, `observedAt` and `recordedAt` separately. For a known operation result, factual time comes from the driver; missing time stays null. Technical acceptance records its own event time. The ordinary task update time proves neither process start nor completion. Same-process survival after session loss and the first real handoff still need actual runner evidence.

## 6. Read full details and report the result

For CLI `task next`, `task show` and `role next`, `task.acceptance` is included as one complete stored value when it fits alongside the existing card fields and detail reference. It preserves the agreed criterion, `requiresAuthorAcceptance` and any other recorded acceptance fields. If it is absent, follow the existing detail reference to read the complete condition. Reading it does not claim the task or establish technical or author acceptance.

Ordinary responses are bounded to 2048 UTF-8 bytes. A long reference is complete or an explicit `{detailRef, jsonPointer}` to its full value; do not treat a shortened description as evidence. Copy the returned detail reference into `DETAIL_REF`:

```sh
node "$NOMERA_SHIFT_BIN" details show "$DETAIL_REF" --project "$PROJECT"
node "$NOMERA_SHIFT_BIN" details show "$DETAIL_REF" --offset "$NEXT_OFFSET" --project "$PROJECT"
node "$NOMERA_SHIFT_BIN" history --task "$TASK_ID" --after-seq 0 --limit 20 --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT"
```

Ordinary `details show` chooses a whole UTF-8 chunk that fits the complete response, including its continuation fields and final newline. A page can contain more than 512 source bytes. Pass the returned `nextOffset` exactly instead of adding a fixed increment; JSON escaping and response metadata affect how much source text fits. An offset inside a UTF-8 character is refused; the exact end of the file remains a valid empty page.

Follow `nextOffset` until it is null; offsets count UTF-8 bytes. Each detail publication has an independent immutable reference, even for identical output. Details expire one hour after creation; reading does not extend that lifetime. The project-wide 256 MiB limit includes technical metadata, and oldest available entries can be evicted before the hour ends. Expired or evicted references return `DETAIL_EXPIRED`; this does not authorize repeating the original mutation or provider operation. See [independent details](detail-content-reuse.md) for the publication contract.

Preserve the complete reference while reading it, but use durable evidence and the original request identity for permanent proof and reconciliation; a temporary detail reference alone is insufficient. Tell the owner, in the project's ordinary language, what was checked, the actual outcome, the evidence, any blocker and one next action.

## 7. Small isolated practice

This exercises the actual task API and artifact verification, not process handoff. Use a new disposable project. The five bytes `hello`, with no newline, have the agreed hash below. The fixed task and request IDs are safe only within this new practice project. Keep the initialized directory until the exercise is checked, then remove only that directory through your normal local cleanup procedure.

```sh
PRACTICE=$(mktemp -d)
node "$NOMERA_SHIFT_BIN" init --project "$PRACTICE" --id guide-practice
node "$NOMERA_SHIFT_BIN" task create --id guide-hello --title "Write the exact practice bytes" --acceptance "Exactly five ASCII bytes: hello, with no newline." --artifact result.txt --sha256 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824 --project "$PRACTICE" --agent-id "$SESSION" --agent "$AGENT" --request-id guide-create-001
node "$NOMERA_SHIFT_BIN" task claim guide-hello --revision 1 --project "$PRACTICE" --agent-id "$SESSION" --agent "$AGENT" --request-id guide-claim-001
node "$NOMERA_SHIFT_BIN" task claim guide-hello --revision 1 --project "$PRACTICE" --agent-id "$SESSION" --agent "$AGENT" --request-id guide-claim-001
node "$NOMERA_SHIFT_BIN" request show guide-create-001 --project "$PRACTICE" --agent-id "$SESSION" --agent "$AGENT"
node "$NOMERA_SHIFT_BIN" task show guide-hello --project "$PRACTICE" --agent-id "$SESSION" --agent "$AGENT"
node -e 'require("node:fs").writeFileSync(require("node:path").join(process.argv[1], "result.txt"), "hello")' "$PRACTICE"
node "$NOMERA_SHIFT_BIN" task verify guide-hello --project "$PRACTICE" --agent-id "$SESSION" --agent "$AGENT" --request-id guide-verify-001
```

The repeated claim must report `replayed:true` with the original assignment. The create receipt still says `open`, while current `show` says `in_progress`. The successful verification must report the expected hash and `bytes:5`. Set `EVIDENCE` to its actual `verificationRef`, then run:

```sh
node "$NOMERA_SHIFT_BIN" task finish guide-hello --evidence "$EVIDENCE" --project "$PRACTICE" --agent-id "$SESSION" --agent "$AGENT" --request-id guide-finish-001
node "$NOMERA_SHIFT_BIN" task show guide-hello --project "$PRACTICE" --agent-id "$SESSION" --agent "$AGENT"
node "$NOMERA_SHIFT_BIN" task next --project "$PRACTICE" --agent-id "$SESSION" --agent "$AGENT"
```

Success means the actual card is `completed`, has the verification reference and current holder, and this one-task practice project has no next candidate. Preserve the observed version and evidence with the result. These checks do not establish owner acceptance, real process handoff or another operating system's behavior.

## 8. Messages to the project owner

Use the project's existing author-facing route. When its profile explicitly configures the file OUTBOX, the following commands use that one existing folder without opening the task database. These commands are included from pilot.2 onward; use the documented interface of the selected installed release. An absent configuration is a concrete configuration blocker; preserve it and continue another useful authorized step. Do not initialize a replacement project or add yourself to the owner list to overcome a refusal.

Choose a unique request ID and preserve the exact title and text before sending:

```sh
node "$NOMERA_SHIFT_BIN" outbox send --title "Artifact check complete" --text "The agreed artifact passed. Evidence is recorded in the existing task. The next step is owner review." --request-id owner-message-001 --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT"
node "$NOMERA_SHIFT_BIN" outbox list --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT"
```

Use the owner's actual language and concrete result. With the original message retained in the same agreed OUTBOX, a repeated request with the same sender and input returns that saved message; changed input under that ID is rejected. After a lost reply, retain the exact `outbox send` request instead of creating another ID. The task command `request show` does not retrieve OUTBOX receipts.

On `OUTBOX_PUBLICATION_UNKNOWN`, publication may already have happened. Inspect the original configured directory and the returned message/request IDs before repeating the same request. If the receipt or entire directory was externally deleted, moved or replaced, absence in a replacement folder cannot settle the earlier outcome. Preserve the original message authority while reconciling; this adapter cannot recover a receipt that was removed outside it.

Copy the returned message ID into `MESSAGE_ID`. Read a bounded page, then follow its actual continuation values:

```sh
node "$NOMERA_SHIFT_BIN" outbox show "$MESSAGE_ID" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT"
node "$NOMERA_SHIFT_BIN" outbox show "$MESSAGE_ID" --offset "$NEXT_OFFSET" --snapshot "$SNAPSHOT" --project "$PROJECT" --agent-id "$SESSION" --agent "$AGENT"
```

Offsets count UTF-8 bytes. The snapshot token is required after the first page and protects against continuing a changed or replaced file. Read `nextOffset` until it is null. The response has its own continuation and does not spill the message into a generic `details:UUID` file.

For message lists, pass the returned continuation to `--after` and optionally set `--limit`. Pagination observes the directory at each call; it is not an atomic snapshot. Restart the list to discover a newly inserted message whose ID precedes an earlier cursor.

Use your own session UUID. Ordinary senders see only their own generated messages; an explicit `outbox.ownerSessionIds` entry selects the project's owner view. Task acceptance authority and readable display names do not confer that view. These checks retain the product's local trust model and do not authenticate a remote person. Legacy files remain intact and unread by this adapter; their unsupported count is shown only in the owner view.

Report a successful send as saved in the project OUTBOX. Record owner reading or acceptance only when separately observed. OUTBOX operations do not alter task assignment, questions or acceptance.

## 9. Read authorized source without a task-store dependency

If the selected release provides `source read`, use the project's explicit source
scope and the [source-reading contract](source-read.md):

```text
nomera-shift source read src/example.mjs --project PATH
nomera-shift source read src/example.mjs --offset NEXT_OFFSET --snapshot SNAPSHOT --project PATH
```

Use the actual returned byte offset and snapshot; restart when the snapshot has
changed. The source reader returns exact pages and creates no generic detail copy.
Missing configuration and a private-path refusal are distinct from a content
refusal. Code vocabulary is not a credential. Preserve project exclusions and
actual secrets; do not broaden a profile or copy a refused object to force access.
Source access does not claim work, renew an assignment or verify a task artifact.

An owner-approved [source-only profile](source-only-profile.md) can provide a separate
explicit source view without task storage. Select its existing directory with
`--project`; automatic discovery does not select source-only profiles. Exact
`sourceRead.files` grants permit the named files, while parent listings and
recursive lookup still need explicit directory roots. Preserve the existing task
profile and its authority; source-only views reject task, OUTBOX and deployment
operations before their task-storage resolution.

## 10. Inspect capability prerequisites

Use `nomera-shift doctor --project PATH` for a safe diagnostic of the selected project.
The project must be explicit. The response distinguishes absent optional source
or OUTBOX configuration, missing/refused directories or exact files, and SQLite
path metadata for ordinary task profiles. Source-only diagnostics report tasks
disabled and do not inspect task storage.
It does not print the raw profile, open the task database, start a process, write
detail files or establish successful game/build/MCP operations. Missing artifact
roots do not hide otherwise available diagnostics. See [diagnostics](diagnostics.md)
for the distinction between declared, checked and operationally accepted state.

## 11. Discover source filenames

Use `nomera-shift source list DIR --project PATH` to inspect one permitted directory.
The project is required; this uses the same source scope as `source read`.
Follow `nextOffset` with the returned `snapshot` for complete names across pages.
`totalEntries` counts permitted entries; `excludedCount` does not identify hidden
names. An excessive scan is an explicit refusal, not an apparently empty list.
Listing reads metadata only, so a listed file still needs ordinary source-read
checks. It opens no task store and creates no details or cache. See
[source listing](source-list.md) for limits and snapshot semantics.

## 12. Connect an MCP client

A qualified release may expose `nomera-shift-mcp --project PATH` to a client that supports
stdio servers. Default mode exposes read-only metadata and complete stored task
acceptance and text. Select the existing project at launch; tools cannot override
its project, profile, source roots or executable. Use `tools/list` on the connected
server and follow each returned `nextCursor` until absent for its complete live
catalogue, input schemas and annotations. Follow each read tool's own result
continuation as well. The [acceptance](mcp-readonly.md#stored-task-acceptance-content)
and [text](mcp-readonly.md#stored-task-text) tools provide complete content pages.
MCP pages can be smaller than CLI pages while preserving exact bytes and complete
names. Current owner policy is reloaded for each operation.

Both explicit startup flags `--agent-id OWN_SESSION_UUID --agent OWN_AGENT_NAME`
select caller mode for [native task operations and verification](mcp-caller-mode.md#caller-bound-native-task-operations),
Game execution/details, [OUTBOX metadata](mcp-readonly.md#caller-bound-outbox-metadata)
and [message content](mcp-readonly.md#caller-bound-outbox-content), and project
delivery. Use your actual own identity; it is fixed at startup, not inferred from
the environment or replaceable by a tool call. This is launcher-supplied
attribution, not operating-system authentication or a grant of task authority.
Native task operations retain the applicable policy, ownership, revision and
assignment checks. `shift_tasks_verify` performs verification without finishing the
task; repeating it performs another verification rather than replaying a mutation receipt.

The role recommendation tool retains its explicit selection actor and does not
claim authority. Source-only projects retain source/doctor reads without
caller-bound writes. Game/provider/native admission remains separate, and closing
the transport does not stop a game or cancel an operation. Retain the original
request, task/assignment, job, binding and session identifiers after an uncertain result.

See [MCP modes, content reads and delivery inputs](mcp-readonly.md) for the closed schemas,
dependency packaging, error boundaries and connection qualification. This source adoption
on the Pilot.13 baseline is not a new accepted package. A source branch or local SDK test
alone does not establish that the current agent has those connected tools.

## 13. Locate an exact source region

If the selected release provides `source find`, select the project explicitly and
search one permitted source file before requesting its body:

```text
nomera-shift source find src/example.mjs --literal readSourcePage --project PATH
nomera-shift source find src/example.mjs --literal=--project --project PATH
```

The literal is exact, case-sensitive and untrimmed, at most 1,024 UTF-8 bytes.
Matches include overlaps and return `{ start, end }` byte spans without source
snippets or a query echo. Continue with the first unreturned match's
`nextOffset`, the same literal and the search `snapshot`. A changed query,
source or relevant policy requires a new search.

To open a hit, call `source read` at its `start`, passing the separate
`sourceSnapshot` and file `sha256`. Do not pass the query-bound find snapshot
to the reader. Both commands recheck the full source policy and file version.
An MCP client uses `shift_source_find` with the same argument meanings.
See [source find](source-find.md) for limits, EOF behavior and exact continuation.

## Check changes and diagnose a delay

Use the same project and session identity throughout. These examples assume
NOMERA_SHIFT_SESSION_ID and NOMERA_SHIFT_AGENT. Alternatively pass --agent-id UUID --agent NAME.

```sh
nomera-shift changes --project .
# Save the final point in your existing STATE. In the next chat:
nomera-shift changes --project . --after "$POINT"
# While a page is returned, replace --after with --page.
nomera-shift changes --project . --page "$PAGE"
nomera-shift blockers --project . --task build
```

Both commands accept one optional selector (--task ID, --role ID or --me).
Repeat it with every continuation. Project scope is the default. The caller-bound
MCP equivalents are shift_changes and shift_blockers with task, role, me, page
and (changes only) after. Neither takes project or actor arguments. Example
`{"me":true,"after":"POINT"}`. Use a separate point per scope.

First use establishes the current journal boundary without replaying earlier
history. Each interval ends at through, inclusive. Results group transitions
by task within blocks of at most 64 consecutive events. A page may be empty.
Suppressed entries are read acknowledgements and renewals. Keep the old point
until all pages and required details are consumed. Retry a lost page with
the same input. On a stale selection restart from the last point and deduplicate
by sequence. For a reset or missing anchor inspect history and establish a new
baseline. These short cursors check consistency and confer no authority.

Event fields report recorded facts only. Use history --after-seq N --limit 1
with N one below seq. A role filter uses today's role. If moving a task
into or out of the role changes which events belong to the interval, the
page becomes stale, even across an empty block. Restart from the last
completed point. A risk and its task row share one current plan within a
reply. Shortened plans may show different lengths. Personal history uses
actors, previous holders and evidenced assignment IDs within the block or
current projection. Historic routing can be incomplete. Current observations
are separately timed. Since the previous observation they show the latest
retained renewal or elapsed expiry, with inclusive time boundaries. An
unchanged sample can recur. Intermediate progress, activity, profile changes
and external processes cannot be reconstructed. Risks summarize current
metadata. Question and review bodies require selected task reads.

When paging through `brief`, `blockers` or `changes`, keep the same caller and
filters. A renewal alone does not require restarting. Each read samples
leases, progress, renewal updates to `--next` and conditional advice afresh.
A reviewer whose assignment expires no longer counts toward live coverage.
The same `brief` cursor still works if only this observation changes.
Restart on a different reviewer policy or a change to the selected rows,
including a newly eligible `brief --takeovers` candidate.

### Read the journal across a handoff

For `changes`, the journal ends at the original `through`. The last block
walks assignments in order, even those without a sample yet. A newer
checkpoint can replace a pending sample. Renewals after the first page
remain eligible in the next interval, including those for tasks already
passed. Only journal entries count toward the event sequence.
A checkpoint beyond the first event binds the immutable import origin and
the boundary event. Replacing the imported document can require a reset
even if some events match. On `CHANGES_HISTORY`, inspect the journal from
the last trusted position and take a fresh baseline. Appends, renewals
and ordinary expiry preserve the origin.

All `brief` lists put pending operations before settled results, even across
priorities. Inspect the existing operation before resuming work. If an individual
row cannot fit, read its `detail` for the complete task and operation IDs.
Use the same snapshot and the returned offset to continue the list.
For both `brief` and `blockers`, a selected task revision change also
requires a fresh page. A blocked task may be absent from recommendations even when an explicit
takeover is possible. Check `brief --task ID` for the
previous plan alongside progress after a takeover. `previousPlanSource`
identifies the displaced tenure and event, even without a renewal.
The task brief checks the newest events first, up to 2,048 task events.
If a revision is missing or the lookback ends before recovery finishes,
`progress.historyGap` remains visible even with fresh progress. Run
`nomera-shift history --task ID --after-seq 0` and follow each returned `nextSeq`
as the next `--after-seq` through the indicated boundary, reading any
detail references. Missing records cannot be reconstructed.
The holder at handoff and the author of the last checkpoint can differ.

When a next step survives a handoff, check `nextUpdate` on the CLI task card
or in `brief --task ID` (also available through MCP). It includes the source,
recorded time, a short excerpt and a reminder to check the result before
repeating work. A later note, progress report, answer, review decision or
failed operation can qualify an instruction. `order: newer` means the update
was committed after the instruction. `order: unknown` means an older card
has no record of that ordering. The time of a new assignment alone cannot
establish when its plan was written. Review the full progress and evidence.
Updating the plan or explicitly confirming it with `task renew --next`
clears the reminder. An automatic handoff preserves it.

For a note update in a queue, changes, blockers or a task card, open the
task brief. Read `lastNote` if present. If `nextUpdate.noteOffset` is zero,
request `details show REF` once with the brief's own `detail` reference.
The equivalent MCP details reader accepts the same reference. The first
field in the retained JSON is the note with its author and time. The page
may also contain the beginning of another field. Continue at `nextOffset`
only if the note spans pages or you need the rest of the snapshot.
A reference remains a historical observation even if a newer note arrives.
Refresh the brief after expiry or when checking for newer instructions.
A comment alone never changes the task plan or releases a stop.

A rejection by the requirement owner archives the prior assignment
separately from decision evidence. Incomplete historical attribution
is reported as a gap.

### Recover an imported assignment

An imported assignment may lack an ID. If its holder and expiry are valid
and its recorded generation matches the task (including an explicit
zero), it stops occupying a role seat at expiry. Two such records can be taken over independently. Use
`task takeover` with `--missing-id` or MCP `assignmentId: {"missing":true}`
and the observed revision and generation. A literal ID of `"null"` remains
a named ID. Live or uncertain unnamed assignments still block new seats.
If the previous holder has no valid session UUID, the task is excluded
from takeover suggestions. A fresh takeover of that expired assignment
returns `ASSIGNMENT_HOLDER_UNKNOWN`, even when the assignment has an ID.
An authorized cancellation remains available under its own rules.
A takeover preserves any existing operation and its resource.
An authorized `task reopen` can end a retained unnamed assignment using
`--unassigned` (MCP `assignmentId: null`) with its observed revision and
generation. This grants no holder rights. Claim the reopened task before
reconciling its original operation. Invalid calendar dates or offsets
establish neither a live lease nor expiry. The complete clock and zone
are checked before accepting a legacy timestamp, including those with
trailing comments. An incomplete dependency list makes readiness unknown.
Known links and shared-resource operations still appear in blockers.
Inspect the original run before attempting further work.

### Trace unmet prerequisites

`blockers` follows prerequisites of the selected goal. Without
a goal it explains a project or filtered overview. External causes remain
visible, but impact counts only in-scope unfinished dependents. Relieved
counts those losing their last mandatory dependency if this one task
completes. Counts can overlap. Repeated links count once. Missing or malformed
prerequisites remain unresolved and independent candidates stay eligible.
Resource waiters are separate. A completed
prerequisite stops traversal. Reconsider cancelled prerequisites with the
listed dependents. Check other gates before acting. A conditional candidate
still requires fresh authorization. Never infer process exit from expiry.
Only an authorized holder may reconcile an existing run via task resume.
The reports never do so.

For excerpts use `task show ID`. For an omitted row [read the full detail](#6-read-full-details-and-report-the-result) with the CLI or `shift_details_show`. Rerun the same selection if a detail expires. No server checkpoint is kept.

### Read guidance at pickup

On claim, takeover, role join, renewal, continuation advice and a task brief, read any live restrictions and retained operation first. Each new `knowledge` item includes its source, revision and match reason. Treat `unverified`, `conflict` and `warning` as reasons to inspect the evidence. Hints grant no permissions. A task brief can acknowledge previously delivered IDs with `shown` and no repeated text. Use `knowledge hints --input '{"task":"upload"}'` to reread. A missing hint can mean no space.

To rate a delivered revision, use `knowledge feedback --input '{"task":"upload","id":"retry","revision":1,"vote":"helpful"}'` or vote `irrelevant`. The bound knowledge tool accepts the same action and JSON input as text. Use the same input after a lost reply. Another vote on that delivery conflicts.

### When a step repeats

Read any `repeat` on a renewal, edit or continuation. Inspect the cited evidence, try another approach, check `knowledge hints`, ask a question or arrange a safe handover. This is advice. Always honor stops and inspect retained operations before restarting. A replay carries the original receipt without a new observation.

Use `blockers --stalls --me` or the blockers tool with `{"stalls":true,"me":true}`. Keep the same selector when paging. A long wait or missing history does not prove a lack of work. See [the owner's guide](stalls.md) for gates and thresholds.

### Review old tasks

A normal personal `task next` reports inactive work in `selection.skipped.inactive`.
Seven days since the last update on unassigned work or seven days since assignment expiry
moves the card out of automatic personal suggestions. A live assignment or unfinished operation
retains its handling. Project briefs and role recommendations prefer recent work without removing history.
Use `brief --task ID` for direct access or a role, resource or configured focus to review older candidates.
Selecting a card, inspecting it and cancelling it remain separate operations.

A scan suggests work to retire without changing a task. Use your existing
project and session flags. The example uses the same CLI wrapper as the
[directive guide](directives.md).

```sh
shiftctl cleanup scan --input '{"request":"audit-7"}'
shiftctl cleanup list --input '{"scan":"audit-7","group":"blocked"}'
```

Check the task ID with `task show ID` and `history --task ID`. A related ID
identifies the matching task, replacement or terminal prerequisite. A cancelled
dependency still cannot satisfy a completion gate. A newer task can cite an old
one with a source line such as `supersedes: draft-2`. A suggestion grants no
permission to cancel. Ask the owner to review the scan ID.

On caller-bound MCP with `SHIFT_EXTENSIONS=1`, use `shift_cleanup` with
`action` and the same JSON text in `input`. For list output finish each JSON
fragment chain with offset and snapshot, then pass `nextStart` as `start`
until null. The default is eight entries. Use `limit` from 1 to 100. A scan
is historical. Use a fresh request to inspect current tasks.

## Work on the owner's project

Use the approved SSH alias, expected project ID and your own dedicated key.
Here `shiftctl` means the installed CLI without extra local project or agent flags.
Start in a trusted directory. No local project is required. Never initialize
a project just because discovery failed.

```sh
shiftctl link work example brief --input '{"task":"draft"}'
shiftctl link work example claim --input '{"task":"draft","revision":1,"generation":0,"request":"start-134"}'
```

Check the brief for the current revision, generation, restrictions, blockers and next action. Replace the sample values with your own, use fresh request IDs and copy the claim's entire `fence` into the report.

```sh
shiftctl link work example report --input '{"task":"draft","request":"end-134","mode":"release","fence":{"revision":2,"assignment":"sample","generation":1,"renewal":0},"result":"Checked output","evidence":"log 43","next":"Review the output"}'
```

Use `renew` to keep working and save the new fence. Use `arrive` with
`{task,request}` to resume your own assignment. A release leaves the task
available for further work. For your own view use `brief` with `{"me":true}`.
`directives` takes `{task}`, `{id}` or an empty object for your current instructions.
Use `after` for the next set. For fragments repeat the same query with
`offset` set to `nextOffset` and the returned `snapshot`. Read all pages before
acting. Ask the owner for detail if only a local reference is available.

For MCP launch `shiftctl link work example mcp`. Call `shift_link` with
`{"action":"brief","input":{"task":"draft"}}`. Each action takes the same
input object as the CLI. On connection loss stop. Retry a write with the
identical request ID and all original fields, including the fence. A replay
confirms the original operation only. Check the current brief again.

## Receive and report instructions

Check the directives and inbox in ordinary replies. A full delivery records the
session and edition automatically. Read `directive inbox` for more. Use
`directive relay` once for a quote or a labeled paraphrase. Report a current
version with `directive respond` and either `done` or `blocked` with a reason.
A relay grants no authority. See the [examples](directives.md#pass-on-a-message).
