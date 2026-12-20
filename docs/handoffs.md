# Addressed handoffs

Use one publication when several existing tasks need the same result. A project with task storage already has everything required. The feature adds no inbox service, recipient tasks, accounts or background work. It works with Knowledge and AI disabled.

## Read the work first

Check [project directives](directives.md) before acting. The inbox displays applicable directives from the project authority even when no handoff is pending. Withdrawing a handoff or marking it read never lifts a stop.

Run `nomera-shift brief --me` and then `nomera-shift brief --task ID` with your normal project and session arguments. A compact `addressed` entry gives a current publication sequence and a count. Read the inbox if the count is greater than one or the result is abbreviated. Inspect a detail reference before acting on a clipped brief. A later note can change `nextUpdate` without clearing the inbox.

Each recipient is an existing task. The role and personal views follow the task's current role and assignment. A successor gets the same work with a fresh read status. A removed role can still be inspected by task ID. A task may have no online holder. Delivery never asserts presence, wakes a session, starts a paid operation or changes an acceptance gate.

These shell examples assume that `PROJECT`, `SESSION` and `NAME` identify your project and current session. Replace the sample task IDs, sequences and assignment coordinates with those returned by your project. The installed command can also be run from the source checkout.

```sh
shiftctl() {
  nomera-shift "$@" --project "$PROJECT" --agent-id "$SESSION" --agent "$NAME"
}

shiftctl brief --task build
shiftctl handoff inbox --input '{"task":"verify","limit":4}'
shiftctl handoff outbox --input '{"task":"build","history":true}'
shiftctl handoff show --input '{"seq":42}'
```

`inbox` and `outbox` default to current editions, oldest first. Set `history` to include withdrawn and superseded editions. Use `nextAfter` as `after` with the same filters to read the next group. The default group has eight editions and the maximum is 32. Groups are fresh reads. Refresh from the beginning to pick up concurrent withdrawals or receipts.

Large responses use JSON fragments. Repeat the same operation and input with `--offset` set to `nextOffset` and `--snapshot` set to the returned digest. Concatenate the `text` strings in order, then parse once. Stop at a null offset. On `STALE_PAGE` discard fragments and start again.

## Publish once

The source holder can publish, replace or withdraw. A coordinator with existing reassignment rights can act using the current source coordinates. A recipient holder can optionally record a read or link verified activity. Use the same session as the applicable assignment.

Read `revision`, `generation` and `assignmentId` from the applicable task brief. Pass the last value as `assignment`, including JSON null when absent. Supply a fresh stable request ID for each distinct command. If the reply is lost, resend exactly the same request, including its original coordinates. A replay has the original sequence. If a detailed receipt has expired, inspect the permanent event and current outbox before taking any new action. On a revision conflict, read the task again and check whether your intended action is still needed.

```sh
shiftctl handoff publish --input '{
  "task":"build","revision":7,"generation":2,"assignment":"CURRENT-ID",
  "request":"bundle-one",
  "data":{
    "to":["verify","stage","install"],
    "result":"Bundle ready for inspection",
    "next":"Check the archive against the report",
    "version":"1.0","commit":"abcdef1",
    "evidence":["report.txt"],"artifacts":["bundle.zip"],
    "durable":true
  }
}'
```

Use one to 32 distinct existing recipient tasks. The source cannot receive its own packet. New recipients must be open. The report requires `result` and `next`. Optional `sha256` has 64 hexadecimal digits. Optional `commit` has 7 to 64 hexadecimal digits. Evidence and artifact lists accept up to 16 references each. These fields describe the published material. They grant no file access and do not establish that checks ran. Keep credentials and sensitive content out of the report.

## Correct, retire or acknowledge

For a correction supply the full new report, including any metadata you want to keep. `previous` is the sequence of the current edition. Replacement inherits every recipient and resets their receipts for the new version. To change the audience withdraw and publish again. The old report stays in history.

```sh
shiftctl handoff replace --input '{"task":"build","revision":8,"generation":2,"assignment":"CURRENT-ID","request":"bundle-two","data":{"previous":42,"version":"1.1","result":"Repacked bundle","next":"Check the new archive","artifacts":["new.zip"]}}'
shiftctl handoff read --input '{"task":"verify","revision":4,"generation":1,"assignment":"RECIPIENT-ID","request":"seen-two","data":{"previous":48}}'
shiftctl handoff link --input '{"task":"verify","revision":6,"generation":1,"assignment":"RECIPIENT-ID","request":"run-two","data":{"previous":48,"proof":51}}'
shiftctl handoff withdraw --input '{"task":"build","revision":9,"generation":2,"assignment":"CURRENT-ID","request":"retire-two","data":{"previous":48,"reason":"Archive recalled"}}'
```

Reading is optional. `brief` and `task show` do not mark a packet read. Acknowledging a publication affects only that recipient and assignment. The oldest unread edition leads the brief. If all are read, the oldest current edition remains accessible. Use `changes` for updates, `blockers` for unmet dependencies and `brief --takeovers` before a takeover. After a successful takeover, read the task brief again. A notice on a dependency leaves its gate in force.

| What the sender sees in `show` or `outbox` | Meaning |
| --- | --- |
| `seq` and `at` | The project committed the publication. |
| `available`, holder and expiry | The current edition is addressed to this task. Holder and lease data are separate observations. |
| `read` and `readOnCurrentAssignment` | A particular holder chose to acknowledge it. |
| `work.stage` of `started` or `completed` | A link identifies a later native wait or resume event with a trusted running or completed observation. |
| `technical` | A linked technical acceptance event. |
| `acceptedByOwner` | A subsequent author acceptance for that technical result. |
| `invalidated` | Reopening, cancellation or rejection invalidated the earlier proof. Treat it as historical. |

Link only work performed for this edition. The system checks task, holder, assignment, sequence and observation type. The holder supplies the relationship because one task can have several unrelated inputs. Renewal, a note, a read, delivery and queue membership are insufficient. Work on one version says nothing about a replacement. Review `history`, `endedBy` and `edition.previous` to reconstruct a chain.

## MCP, AI and memory

In a caller-bound MCP session with `SHIFT_EXTENSIONS=1`, call `shift_handoff` with an `action` and JSON string `input`. Pass `offset` and `snapshot` as separate arguments for continuations. The ordinary read-only catalogue stays unchanged. An example tool argument is `{"action":"inbox","input":"{\"task\":\"verify\"}"}`.

[AI workers and Knowledge](workers.md) remain optional. Workers receive current reports only through their task and evidence grants, subject to task-role and context limits. If the input set changes, refresh the review. A new publication does not itself authorize a provider request.

Set `durable` for material worth retaining. The next index pass records it as an observation. A withdrawn or replaced result drops out of current search even before the next index run. Settle durable policy through the existing owner decision workflow. Exact matches precede approximate Russian noun forms. Inflection support is conservative and does not resolve every irregular word.

A packed task brief can contain `knowledgeRef` instead of inline suggestions. Read these with `shiftctl knowledge hints --input '{"task":"verify"}'`. A missing hint is inconclusive. Search by a distinctive term if needed.

The operator can use `shiftctl knowledge diagnose --input '{"task":"verify","after":0}'` to recheck the current snapshot and an event page without writing. Omit `task` to scan the journal. Continue with `nextAfter`. The response gives event references or task digests and reason codes without rejected text. Indexing reports up to five samples, a count of others and the beginning of the page. A current scan cannot reconstruct earlier text, past settings or earlier file contents. A skipped task snapshot and an accepted individual comment may coexist. Keep redaction enabled.

Task IDs are exact native keys. Copy them as recorded, including any leading or trailing spaces; the handoff interface does not silently redirect a key to another task. Human-readable report text may still be normalized.

Task and handoff views share one native read snapshot, including recipient assignment and edition state. A concurrent transfer or withdrawal must not combine facts from different native states. Read a fresh view before acting; a coherent observation is not a reservation or permission to write.
