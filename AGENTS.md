# Working with NOMERA Shift

Read the [overview](README.md), [agent guide](docs/agent-guide.md) and the selected project's published agent instructions before changing task state. Project rules determine access, machine use, identity, reporting and acceptance. Use supported commands against the existing project. You do not need to open the raw profile.

## Start a session

1. Confirm the installed entry, project ID and your own session UUID and name. For CLI calls use `--project PATH --agent-id UUID --agent NAME`. A successor uses a new UUID. MCP uses the identity and project bound at launch. Check the actual tool list.
2. Start with `brief --me`. If `addressed` is present, read the [current handoffs](docs/handoffs.md) for the task before following an older plan. Follow `knowledgeRef` with `knowledge hints`. Use `brief` for priorities, `brief --role ROLE` for your queue and `brief --task ID` for a known task. On older releases use `task list` and `task show ID`. Check role instructions with `role show ROLE`.
3. Read the actual task and required details. Check revision, holder, lease, assignment ID, generation, unresolved questions, criterion, latest progress and any run. Compare earlier plans with current evidence and history. Use `blockers --task ID` for dependencies and shared resources.
4. If required information is missing or refused, keep the exact refusal and use the project's owner channel. Continue authorized independent work. Never bypass a refusal through another reader, copied data, policy edits or a replacement project.

## Decide before writing

| Observed state | Action |
| --- | --- |
| Your live assignment | With your identity, `task next` prefers ready work you hold. For `selection.action=continue`, read the checkpoint and continue on the same assignment. Inspect any linked run. To get an alternative, use `task next --skip ID`. |
| Another live holder | Leave the assignment intact. Coordinate or select other work. |
| Eligible unassigned task | `task next` recommends work. `task claim ID --revision N` conditionally assigns it. Verify the returned holder. |
| No candidate from `task next` | Read `selection.skipped`, `brief --me` and `blockers`. Inspect any retained run before planning another. Check `brief --takeovers` for expired work in scope. An empty result does not establish completion. |
| Routing by role | `role next` recommends. `role join` can assign, continue or take over eligible work across the registry. It takes no role selector. |
| Expired assignment | Inspect `brief --takeovers` and the specific task. Use `task takeover --help` with the observed revision, generation and assignment if permitted. Preserve the existing operation. |
| Unknown holder, expiry or run outcome | Reconcile the original records. An empty queue or expired lease gives no proof of process completion. |

Before each task mutation save a unique `--request-id`, exact operands and observed revision, assignment and generation. Preserve any policy revision too. On conflict read again. Use `task renew` only for your own live assignment with concrete progress, evidence, next step and the original `assignment.renewalNumber`. A renewal can change the plan without advancing task revision. Polling, question reads and replay do not extend a lease.

## Recover a lost reply

- Compare `request show REQUEST_ID` with `task show ID`. Replay a supported recorded action only with its original caller, ID and input. A receipt describes the earlier outcome. A new action needs a new ID. `init` and `task verify` have no task-request replay. Retain the verification reference directly.
- Preserve the run ID, attempt ID, receipt and process instance. `task start` requires an approved command digest and reserves the run before spawning. A linked attempt observes that operation. Use authorized `task resume` or `task wait` for trusted inspection. An unknown outcome must never trigger another launch or latch removal.
- A release or transfer keeps the operation. Only an authorized coordinator may use coordinator reassignment with a reason and current assignment checks. Reassignment gives no machine or launch permission.

## Read the rest

Keep the same project, caller and filters across pages. Follow returned values exactly, even after an empty page.

| Read | Continue with |
| --- | --- |
| `brief` or `role list` | `--offset nextOffset --snapshot snapshot` |
| `task list` | `--offset nextOffset --snapshot-id snapshotId` |
| `details show REF` | `--offset nextOffset` until null. Save durable evidence separately. |
| `changes` or `blockers` | `--page page`. For changes save only the final `point` and use `--after POINT` on the next check. |
| `history --task ID` | `--after-seq nextSeq`. Check history if `progress.historyGap` appears. |

On a stale snapshot restart the read. For interrupted changes use the last complete point. See [change tracking](docs/agent-guide.md#check-changes-and-diagnose-a-delay).

## Finish or hand off

Read each open question and its details. `task question-read ID QUESTION_ID` acknowledges it and leaves it open. Once you have an authorized answer, record it and its source with `task question-resolve ID QUESTION_ID --text "ANSWER"`. Never resolve a question just to unblock completion.

Only the current holder of a live assignment can finish. If your assignment expires or transfers to another session, reading a newer revision cannot restore your authority to finish.

Verify the agreed artifact or deployment, or obtain the required manual review. Use `task finish ID --evidence REF` with the current verification or accepted review reference. Material changes can require a new check. Inspect the resulting state, including `awaiting_author`. [Verification rules](docs/agent-guide.md#4-verify-and-finish) distinguish technical acceptance from the author's decision.

Record the observed result, durable evidence, blocker, active operation and one next step on the original task. Preserve IDs and factual, observed and recorded times. Use the owner's language. Keep private data and credentials out of public reports.

## Project memory

1. Read the current task, [directives](docs/directives.md) and [handoffs](docs/handoffs.md). Use `assignmentStatus.state` when a compact row omits `assignment`. Expiry leaves process activity unknown. Preserve the original run ID and inspect its outcome before a restart.
2. If memory is enabled, inspect `knowledge` or follow `knowledgeRef` with `knowledge hints --input '{"task":"TASK_ID"}'`. Use your project and session arguments throughout. Search [local memory](docs/hybrid.md) with `knowledge hybrid` and the task as `context`.
3. Check `knowledge show` and `knowledge sources` for the chosen ID before relying on a result. Verify the current version and evidence. A hint cannot authorize a task change, override a stop or establish acceptance.
