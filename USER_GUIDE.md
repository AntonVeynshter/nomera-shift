# NOMERA Shift user guide

[Overview](README.md) · [See the work and answer](#see-the-work-and-answer) · [Daily checks](#daily-checks) · [Memory](#reusing-a-prior-result) · [Addressed handoffs](docs/handoffs.md) · [Team workflow](#team-workflow) · [Recovery](#when-a-session-disappears) · [Administration](ADMIN_GUIDE.md)

## Your first project

You will write a title, prove that the file contains exactly five bytes and see a second task become available. Everything stays in a disposable project beside the source checkout. The exercise uses one session so you can follow both the producer's and the worker's decisions.

Complete [Run from source](README.md#run-from-source) first. Use a fresh terminal in the source directory for the whole exercise. Each command should return `"ok":true` unless the step says otherwise. Stop at an error and check [common problems](#common-problems). Never run the example IDs against a shared project.

### 1. Make a separate directory and identity

Pick **one** block. It creates a unique folder, sets a session ID and names this practice worker `artist`. These identity settings last for this terminal. In a real project use the identity assigned to your own session.

**macOS or Linux shell**

```sh
Demo=$(node -p "require('node:fs').mkdtempSync(require('node:path').resolve('..','shift-demo-'))")
export NOMERA_SHIFT_SESSION_ID="$(node -p "require('node:crypto').randomUUID()")"
export NOMERA_SHIFT_AGENT=artist
printf '%s\n' "$Demo" "$NOMERA_SHIFT_SESSION_ID"
```

**Windows PowerShell**

```powershell
$Demo = node -p "require('node:fs').mkdtempSync(require('node:path').resolve('..','shift-demo-'))"
$env:NOMERA_SHIFT_SESSION_ID = [guid]::NewGuid().ToString()
$env:NOMERA_SHIFT_AGENT = "artist"
$Demo
$env:NOMERA_SHIFT_SESSION_ID
```

Check the printed folder and UUID. All remaining commands work in both shells. Keep the quotes around `"$Demo"` so paths containing spaces work.

```sh
node bin/nomera-shift.mjs init --id lighthouse --project "$Demo"
node bin/nomera-shift.mjs doctor --project "$Demo"
node bin/nomera-shift.mjs brief --project "$Demo"
node bin/nomera-shift.mjs changes --project "$Demo"
```

Expect `projectId` to be `lighthouse` and the first brief to have `total: 0`. Doctor checks file metadata. Its `SQLITE_NOT_OPENED` means that this diagnostic did not open the database. The successful brief reads the task store.

**Save the `point` string from `changes`.** The first call sets a baseline. You will use it in step 5 to see what happened since this empty project.

### 2. Give the worker a clear finish line

The title must be lowercase `hello` with no trailing newline. Its SHA-256 is fixed before work starts. A second task needs someone to judge the title's placement on screen.

```sh
node bin/nomera-shift.mjs task create --id title --title "Write the title" --acceptance "Five bytes, hello, no newline" --artifact title.txt --sha256 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824 --request-id create-title --project "$Demo"
node bin/nomera-shift.mjs task create --id preview --title "Check the title screen" --acceptance "Reviewer confirms placement" --depends-on title --request-id create-preview --project "$Demo"
node bin/nomera-shift.mjs blockers --task preview --project "$Demo"
node bin/nomera-shift.mjs task next --project "$Demo"
```

Both tasks are `open`. The blocker path `["preview","title"]` explains why only `title` is ready. Look for `task.id` equal to `title`, `revision` equal to `1` and `assignment` equal to `null` in the recommendation.

### 3. Take responsibility

```sh
node bin/nomera-shift.mjs task claim title --revision 1 --request-id claim-title --project "$Demo"
node bin/nomera-shift.mjs brief --me --project "$Demo"
node bin/nomera-shift.mjs task show title --project "$Demo"
```

The task is now `in_progress`. Match `task.assignment.holderId` to the UUID you printed. Save the assignment ID, generation and expiry if you need to continue later. In a shared project another worker can win the claim. Read the current card after any conflict.

### 4. Produce the file and verify it

This Node command writes the agreed bytes to a **new** file. It prints nothing on success and refuses to overwrite an existing file.

```sh
node -e "require('node:fs').writeFileSync(require('node:path').join(process.argv[1], 'title.txt'), 'hello', {flag:'wx'})" "$Demo"
node bin/nomera-shift.mjs task verify title --project "$Demo"
```

Check `bytes: 5` and the agreed hash. Copy the full `verificationRef` value, including `verification:`. The response says `requestRecorded: false`. Keep the reference directly.

Replace `VERIFICATION_REF` inside the quotes with that value. Run the next commands while the same assignment and revision are current.

```sh
node bin/nomera-shift.mjs task finish title --evidence "VERIFICATION_REF" --request-id finish-title --project "$Demo"
node bin/nomera-shift.mjs task show title --project "$Demo"
node bin/nomera-shift.mjs task next --project "$Demo"
```

**Success means `title` is `completed` and `task next` offers `preview`.** Leave `preview` open. Its acceptance needs visual evidence and an authorized reviewer. This practice project contains neither a game nor a configured reviewer.

### 5. Check what changed

Replace `POINT` with the string saved in step 1.

```sh
node bin/nomera-shift.mjs changes --after "POINT" --project "$Demo"
node bin/nomera-shift.mjs request show claim-title --project "$Demo"
node bin/nomera-shift.mjs task show title --project "$Demo"
```

Look for the two creations, the claim and technical acceptance. The claim receipt still reports `in_progress` while the current card reports `completed`. The receipt answers “What did my request do?” The card answers “What is true now?”

If `changes` returns a `page`, follow it as described below. Keep the final `point` for your next check. When finished, close this practice terminal to discard the identity settings. Remove only the unique `shift-demo-…` folder printed in step 1 if you no longer need it. The source checkout is separate.

## See the work and answer

You do not need any of the commands above to follow your own agents. Connect Claude Code or Codex once in the project folder and open your page.

```sh
node PATH_TO/Shift/bin/nomera-shift.mjs connect
node PATH_TO/Shift/bin/nomera-shift.mjs open
```

1. On top is what waits for your answer, with pictures before and after. Press **Accept**, or say what should change and press **Send back**. Drag on the picture to show the place.
2. If you want something every time, press **Always** next to your words. Agents read such a rule before they show you the next result. **Your rules** lists them all, and **Delete** removes one.
3. Below you see who works on what and where somebody is stuck. Add a task in one sentence, move one to the top or write to the agent.
4. Press **I need it** before you use the editor yourself, and **Give back** afterwards.

The answer is an ordinary decision on an ordinary task, so everything else in this guide still applies. [Show work to a person](docs/looks.md) explains each part, what Shift checks before a picture reaches you and what an answer proves.

## Daily checks

For an existing project, use the CLI and identity supplied by its administrator. In the tables below, append the command words to your CLI entry and supply `--project PATH`. Replace uppercase operands with real values. For example, from a source checkout, `brief --task ID` becomes `node bin/nomera-shift.mjs brief --task ID --project "PATH"`.

| Question | Command | What to look for |
| --- | --- | --- |
| What matters today? | `brief` | Goal, current priority, pending operations and blocked work. A null goal is unset. |
| What is mine? | `brief --me` | Tasks for this session UUID. A new session may have a different view. |
| Who covers testing? | `role list`, then `role show ROLE` and `brief --role ROLE` | Role instructions, assignments, expiry and the queue. Confirm actual activity separately. |
| Where did this task stop? | `brief --task ID`, then `task show ID` | Progress, next action, questions, operation ID and evidence. |
| Why is delivery waiting? | `blockers --task ID` | Follow each path to its cause, responsible holder and action. Check shared resources and pending runs. |
| What can move in parallel? | `blockers`, then `task next --skip ID` with your identity | Use the blocked task ID. Check `selection.action`. Continue existing work directly. Claim or take over a new assignment only after checking its conditions. |
| How do I scan the queue? | `task list --compact --limit 100` or `task list --compact --all` | Read the JSON Lines header, then one row per task with its full ID, state and revision. Use the same filters as for ordinary pages. |
| Which task had that run? | `task list --run-id RUN_ID` | Check whether the match is current or historical. `task list --literal TEXT` searches IDs and titles with case preserved. |
| Which decisions need me? | `task list --state awaiting_author` | Inspect each criterion and evidence. Check questions on active tasks and the project's configured owner channel too. |

### Is the assigned session still working?

Read `brief --task ID` and look at `assignmentStatus`. In `task show ID` the same observations normally appear under `task.assignmentStatus`.

| Field | What it tells you |
| --- | --- |
| `state` and `expiresAt` | Whether the assignment is live, expired, unassigned or unknown, and the recorded deadline when available. |
| `lastConfirmationAt` | When this holder claimed or renewed the assignment. |
| `lastWork` | The latest recorded action and time for this holder. A new holder can have no work recorded yet. |
| `activity` | `unknown` means you still need to check the session or process separately. |

For example, a build may still be running after the assignment expires. Preserve its run ID. A compact row can omit the separate `assignment` field or point to details. Read `assignmentStatus.state`, open the task and follow its detail reference as needed. [Check the original operation](#when-a-session-disappears) before considering another launch.

### Follow changes without losing a page

1. Choose one scope. Use the whole project or one of `--task ID`, `--role ROLE` or `--me`. Start with `changes` and retain the final `point` with the project, caller and scope.
2. On the next check use `changes --after POINT`. A `page` value means more results remain, even if `items` is empty. Continue with `changes --page PAGE`, keeping the same caller and selector. Omit `--after` on continuation calls.
3. Save a new point **only after processing the last page**. After interruption restart from the previous complete point. Expect possible repeats. On a history gap inspect `history --task ID --after-seq 0` and follow `nextSeq` before taking a fresh baseline.

Each interval has a fixed journal boundary, `through`. Current lease observations can change as you read. Renewals can replace progress without a new event. Expiry can happen without any write. Read the current task before making a decision.

## Team workflow

**Share a test stand.** Run `resource list` to see who is using it and why. Use [one take and one release](docs/agent-guide.md#reserve-a-shared-resource) for brief work. The next person has one minute by default to confirm. Whoever misses it keeps the place, and the next one who is here goes on. A turn can be extended with one call, up to a limit everybody sees. If the lease expires, inspect the previous use before confirming. A sleeping session gets no wakeup. An active or unknown task operation keeps custody until the original operation is reconciled. A reservation gives no machine access.

**Avoid overwriting a shared layout.** Have both editors [declare their paths](docs/agent-guide.md#declare-edits-before-changing-files) and branch before starting. Set `"fileClaims":{"nonMergeable":["**/*.layout"]}` in the project profile to require release or a coordinator's recorded exception. Other collisions produce a warning. Use `files list` for current claims, expired orphans and submitted sets. A submission protects its declared contents through the decision. Use `files compare` to see overlaps from the common base of two committed branches, including renamed files. Direct edits outside the tool become visible only in Git. Neither a warning nor a refusal changes Git or prevents a local edit.

**Schedule visits.** Set `leaseMs` on a role if its work needs a different interval. The default is one hour. [Arrive and leave](docs/agent-guide.md#resume-a-scheduled-task) keep the checkpoint and next step together. The optional time of the next visit produces a warning if it falls after expiry. It creates no timer.

**Keep an accepted review after a shift ends.** Set `"retainReviewerDecision":true` inside the profile's `acceptance` object before review. The reviewer needs authority when deciding and cannot review their own work. The holder can finish later if the scope, result and grants still match. Add the reviewer's UUID to `acceptance.revokedReviewerSessionIds` to withdraw permission immediately. Older decisions need a new review. Without this option, role-based review still requires a live reviewer at finish.

**Plan a handoff.** Give each output its own task, acceptance criterion and next action. Use `--depends-on ID` for a real prerequisite, `--role ROLE` for routing and `--resource ID` for exclusive use of a configured resource. Keep independent work separate so one delayed build does not stop unrelated tasks.

**Choose how to check the result.**

| Result | Agree before work | Who acts next |
| --- | --- | --- |
| Exact file or installed inventory | `--artifact PATH --sha256 HASH` or `--deployment ID` | Holder runs `task verify ID` and uses the returned `verificationRef`. |
| Judgment such as visual quality | Written acceptance criterion and supporting artifact | Authorized reviewer records a reasoned `task review`. The holder uses the accepted `reviewRef` for finish. |
| Independent code review | Pin the subject path, hash, revision and authors at creation | A qualified independent reviewer checks those bytes. See [independent review](docs/agent-guide.md#independent-review-of-an-exact-subject). |
| Final owner approval | Add `--requires-author-acceptance` and configure the decision maker | After technical finish, the task waits in `awaiting_author` until the authorized author records a decision. |

**Keep the next person informed.** The holder records progress, durable evidence and the next step with `task renew`. Use `task edit` to record a blocker. A comment alone leaves the task state unchanged.

**Ask and answer a question.** Use a distinct request ID for each action. Replace `ID` with the task ID.

1. Ask with `task comment ID --question --text "Should the title end with a newline?"`. Use the returned `result.commentId` as `QUESTION_ID`.
2. Acknowledge it with `task question-read ID QUESTION_ID`. The question stays open and prevents completion.
3. Once the answer is confirmed, record it and its source with `task question-resolve ID QUESTION_ID --text "The agreed five-byte criterion excludes a final newline."`. Check `task show ID` to confirm the question is resolved.

**Example handoff.** “The title file passed verification. The preview build is still running. Continue by inspecting its original run, then capture the title at 1280 × 720.” Include the actual project, task ID, revision, request ID, run ID and evidence reference with that note. Use `task transfer` for a known successor or `task release` when leaving work for the queue. The original run stays linked. See [handoff commands](docs/agent-guide.md#3-questions-and-assignment-transfer).

## When a session disappears

Start with the exact task. Check the current holder, lease, operation, progress source and latest evidence. A handoff can preserve an old instruction. Look for `nextUpdate` next to `next` or `nextAction`. Check its time, source and excerpt before repeating work. For example, if the instruction says to build and the update reports a successful build, inspect the existing result first. A note alone cannot establish that the check passed.

For a note update, read `lastNote` in the task brief. If the note is omitted, use the same brief's `detail` with `details show REF` or the MCP tool ending in `details_show`. A `nextUpdate.noteOffset` of zero means the first page starts with the note, including its author and time. Read only as far as the complete note. For longer notes, follow `nextOffset` on that same reference. A different brief has a different snapshot. Refresh an expired reference and never reuse an earlier byte offset. The note can flag outdated guidance but does not replace the official plan.

When the plan changes, record the new step with `task renew --next` along with progress and evidence. A brief looks back up to 2,048 task events. A `progress.historyGap` calls for a history check.

| Situation | Safe next step |
| --- | --- |
| Another session still holds a live assignment | Coordinate with that holder. Continue independent work. |
| The assignment expired | Check `brief --takeovers` and the individual task. A permitted successor uses its own identity and the observed revision, assignment and generation. |
| The command response was lost | Inspect `request show REQUEST_ID` and `task show ID`. Preserve the original inputs. A missing receipt leaves the outcome unresolved. |
| A run exists, even after expiry or release | Inspect the **same run**. Use the authorized resume path. Until the outcome is known, avoid a second launch. |
| A task is cancelled, blocked or awaiting its author | Inspect the dependency and obtain a real resolution. These states can still hold up dependent work. |

## Common problems

| Symptom | What to do |
| --- | --- |
| CLI does not recognize `brief` | Inspect `--help` on the actual entry. Use `task list` and `task show ID` on older versions. |
| `task next` has no suggestion | Read `selection.skipped`, check your assigned work and project focus, then inspect `brief --takeovers` for relevant expired work. |
| No independent reviewer | Check `brief --task ID` for `reviewers.live`. Ask the coordinator to assign an eligible reviewer if no one has a current assignment. |
| Verification fails | Check the agreed path, bytes, encoding and trailing newline. Preserve the agreed hash. |
| `finish` is refused | Check current ownership, questions, dependencies, run state, changed evidence and reviewer authority. Read the exact refusal. |
| A response looks incomplete | Follow the [continuation rules](AGENTS.md#read-the-rest) before concluding that data is absent. |

[Agent instructions](AGENTS.md) · [Administrator guide](ADMIN_GUIDE.md) · [Detailed command examples](docs/agent-guide.md)

## Reusing a prior result

Start with a [project that has Knowledge enabled](ADMIN_GUIDE.md#optional-memory-indexes) and a session identity. These reads use the tasks and record from the [two-session example](docs/hybrid.md#two-sessions-one-decision). Substitute your project path, session UUID, name, task ID and search phrase. The JSON quoting below is for Bash or Zsh.

```sh
node bin/nomera-shift.mjs knowledge hybrid --project "PATH" --agent-id UUID --agent NAME \
  --input '{"q":"trailing newline","context":"title","compact":true,"limit":3}'
```

1. Check the returned IDs, summaries and `why` fields. `context` brings in related tasks. Use `task` to require an explicit link to one task.
2. With the same project and session arguments, run `knowledge show --input '{"id":"title-format"}'` and `knowledge sources --input '{"id":"title-format"}'`. Replace the example ID with the result you chose. Check the current revision, confidence, conflicts and original evidence.
3. Compare the record with the current task, [directives](docs/directives.md) and [handoffs](docs/handoffs.md). If a warning points to an earlier failure, check which version was affected and whether the proposed fix was verified.

A missing hint can reflect the brief's size limit. Follow `knowledgeRef` with `knowledge hints --input '{"task":"title"}'` using the relevant task ID. If the result is still missing, see [troubleshooting](docs/hybrid.md#troubleshooting).
