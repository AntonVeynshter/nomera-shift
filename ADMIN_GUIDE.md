# NOMERA Shift administrator guide

[Overview](README.md) · [First project](USER_GUIDE.md#your-first-project) · [Roles](#configure-a-team) · [MCP](#connect-an-mcp-client) · [Updates](#update-or-roll-back-the-program) · [Memory](#optional-memory-indexes) · [Recovery](#recover-a-project)

## Choose the installation and project

Keep three locations distinct.

| Location | Contents | Operator responsibility |
| --- | --- | --- |
| Program | Node runtime, CLI, MCP server and dependencies for one revision | Record the source commit or immutable release ID, platform, entry path and version. |
| Project | `.nomera-shift/profile.json`, the task database and supporting state, plus work and evidence | Maintain one authoritative project, protect it and back it up. |
| Client | Agent session, terminal, scheduler or MCP configuration | Select the right machine, program, project and identity. Retain the original request and run IDs. |

Shift assumes cooperating callers. A session UUID identifies a caller for workflow checks. Restrict operating-system access to the project, client configuration and executable paths. Anyone able to replace those files crosses the application's trust boundary. Keep credentials and project state outside source control.

For evaluation, follow [Run from source](README.md#run-from-source) and the [practice exercise](USER_GUIDE.md#your-first-project). For a shared project, choose an approved revision and one machine to host its local SQLite database. Run clients against that project on the host. A remote operator can run the host CLI through Desktop Commander. Independent copies of the folder will diverge if both take writes.

### Existing project

Replace `PROJECT_PATH` with the absolute project directory. Examples use the repository root as the current directory. For an installed program substitute its approved absolute entry.

```sh
node bin/nomera-shift.mjs --version
node bin/nomera-shift.mjs --help
node bin/nomera-shift.mjs doctor --project "PROJECT_PATH"
node bin/nomera-shift.mjs task list --limit 1 --project "PROJECT_PATH"
node bin/nomera-shift.mjs role list --project "PROJECT_PATH"
```

Match the project ID to your records. `doctor` checks prerequisites and reports optional capabilities individually. `SQLITE_NOT_OPENED` is normal for that metadata check. A successful task list confirms the store can actually be read. Record its `authorityId`, totals and a known task for later comparison. A fresh project can have `configured: false` for roles. See [diagnostics](docs/diagnostics.md).

If an established project appears empty or missing, stop new writes and [investigate the original](#recover-a-project). Never use initialization as a repair step.

### New project

Choose a new, dedicated directory with local storage and a stable project ID. The following example assumes the parent of the checkout is writable and `studio-project` does not exist. Stop if directory creation fails.

```sh
mkdir ../studio-project
node bin/nomera-shift.mjs init --id studio --project ../studio-project
node bin/nomera-shift.mjs doctor --project ../studio-project
node bin/nomera-shift.mjs task list --project ../studio-project
```

Expect `projectId: "studio"` and zero tasks. Ordinary initialization creates `.nomera-shift/profile.json` and `.nomera-shift/coordination.sqlite`. The generated profile allows artifacts under the project root, begins with no author sessions and sets `policy.allowWaitRelease` to false. Review the artifact scope before admitting other callers. If initialization stops partway through, keep its response and inspect the same directory for already published state.

A [source-only profile](docs/source-only-profile.md) is a separate choice for file access. It starts without a task store and requires explicit source scope. Use a separate directory for that view.

## Configure a team

### Use the standard team

For a new project, add `--team standard` to the initialization command above to create the [six-role catalogue](docs/roles-bootstrap.md#starting-with-six-roles). Omit it for an empty catalogue and the custom example below. For an existing project, follow the role configuration procedure without running initialization again. The template creates no assignments. It sets `acceptance.manualReviewerRoleIds` to `["reviewer"]`, so a live reviewer can accept [work held by another session](docs/roles-bootstrap.md#review-with-the-standard-team). Projects created earlier keep their settings. Provide the Auditor with a read-only MCP connection and a direct way to report to the owner.

### Start with two roles

On the **new** `studio` project, before any worker connects or a durable role policy is seeded, the authorized operator can add the following top-level fields to the generated profile. Merge the fields into the existing JSON object. Preserve the generated project ID, schema, storage, acceptance and policy fields.

```json
{
  "goal": "Ship a playable title screen",
  "currentPriority": "Check the title at 1280 by 720",
  "roles": [
    {
      "id": "art",
      "capacity": 1,
      "instructions": "Produce the approved title file.",
      "confirmationIntervalMs": 900000,
      "leaseMs": 3600000
    },
    {
      "id": "test",
      "capacity": 1,
      "instructions": "Check the title in the target build."
    }
  ]
}
```

Save valid UTF-8 JSON. Confirm the settings before routing work.

```sh
node bin/nomera-shift.mjs brief --project ../studio-project
node bin/nomera-shift.mjs role list --project ../studio-project
node bin/nomera-shift.mjs role show art --project ../studio-project
```

Check the goal, the priority, both role IDs and the art instructions. The art role expects confirmation every 15 minutes. Its assignment expires after one hour without renewal. These intervals are independent. Capacity limits assignments. It says nothing about whether an editor, renderer or build process is running.

For a **disposable rehearsal only**, use a fresh practice identity as in the [user guide](USER_GUIDE.md#1-make-a-separate-directory-and-identity). Create one routed task and ask which role can work on it.

```sh
node bin/nomera-shift.mjs task create --id artwork --title "Prepare the title" --role art --acceptance "Reviewer checks title" --request-id create-artwork --project ../studio-project
node bin/nomera-shift.mjs role next --role art --project ../studio-project
```

The recommendation should identify `artwork` with action `claim`. No session holds it yet. For a live project, publish real tasks with agreed acceptance criteria and use each worker's own identity. A worker can claim a specific task or let `role join` select across the registry. Confirm the actual assignment on the card.

### Grant only the intended authority

| Need | Configuration or procedure |
| --- | --- |
| Route work | Configure roles and capacities. Use `--role` at task creation. To restrict personal recommendations to the current work, set `policy.focusTaskIds` to an array of exact task IDs. Remove it when the restriction ends. |
| Review a manual result | Use `acceptance.manualReviewerRoleIds` to admit current holders of trusted review roles. It replaces UUID grants and excludes the task holder. Without that field, `acceptance.manualReviewerSessionIds` lists permitted sessions. See [review policy](docs/agent-guide.md#review-policy). |
| Require a final decision | Configure `acceptance.authorSessionIds` and create the task with `--requires-author-acceptance`. Plan who can decide before the task reaches `awaiting_author`. |
| Reassign work as a coordinator | Configure `policy.coordinatorSessionUuids`. Keep the reason, observed revision, assignment and generation. Preserve the existing operation. |
| Allow another session to take over expired work | `policy.allowExpiredAssignmentTakeover` defaults to enabled. Set it to `false` to disable this route. The store still checks the lease and other conditions. |
| Administer durable roles | Configure `policy.rolePolicyAuthorityRoleIds` for the intended administrative roles. The caller needs a live assignment in an authorized role. A coordinator label alone is insufficient. |

For a durable role catalogue, inspect `policyRevision` in `role list` or `role show`. A null value means no durable header was observed. Review the complete catalogue and the authorized administrator's assignment before the first `role policy-seed`. Once seeded, use the supported role operations with the observed policy revision. A positive revision applies even to an empty catalogue. Editing the original profile role list will not update that catalogue.

Use `role policy-seed --help` and `role update --help` to check exact inputs. Updates take complete definitions, so include timing overrides you want to keep. Preserve the request ID, revision and any required proof. After a conflict read the catalogue again. See [roles and bootstrap](docs/roles-bootstrap.md) and [owner setup](docs/project-owner-setup.md).

### Shared resources

Use identical names for the same equipment across the project. Separate hosts can have distinct names. Optionally add this top-level profile field. A priority grant belongs to the configured session and carries its public justification. Omit priority for strict arrival order.

```json
{
  "resourceQueue": {
    "names": ["preview:build", "test:stand"],
    "leaseMs": 3600000,
    "offerMs": 60000,
    "maxMs": 10800000,
    "priority": [
      { "session": "11111111-1111-4111-8111-111111111111", "reason": "Scheduled release" }
    ]
  }
}
```

Names also appear on first use. Task integration uses the existing portable task IDs for resources. The short lease may be 1 ms to one day and the offer 1 ms to one hour. `maxMs` limits one turn with all its renewals, up to seven days. Without it the limit is three leases. Posted priority reasons remain on the entry. A new priority never displaces a current offer. Keep one version across all writers. Drain and inspect the queue before downgrading. Back up the entire SQLite project because logical task exports omit reservation and request keys.

## Connect an MCP client

For Claude Code or Codex on one computer, `connect` writes this configuration and takes it back with `--undo`. See [Connect your agents](docs/looks.md#connect-your-agents). For everything else use a client that supports a local **stdio** server. Supply the executable and arguments as separate values. Configure the client on the machine that can access both paths. The following is one server entry. Adapt the enclosing configuration to the client and replace all example paths.

```json
{
  "command": "/absolute/path/to/node",
  "args": [
    "/absolute/path/to/Shift/bin/nomera-shift-mcp.mjs",
    "--project",
    "/absolute/path/to/studio-project"
  ]
}
```

On Windows use absolute paths such as `C:/Program Files/nodejs/node.exe`. A path containing spaces stays one JSON string. Keep standard output available for the protocol.

| Mode | Launch choice | Check after connecting |
| --- | --- | --- |
| Read-only | Use the entry as shown, with no identity flags. | List tools and call `shift_doctor` with `{}`, then `shift_tasks_list` with `{"limit":1}`. Match the project ID. |
| Caller-bound | Append four separate arguments, `"--agent-id", "SESSION_UUID", "--agent", "NAME"`, using the actual session. | Confirm `shift_brief` with `{"me":true}`, `shift_changes` with `{}` and `shift_blockers` with `{}`. This mode also exposes mutations subject to project checks. |

Use a distinct binding per session. Both identity flags are required together. Restart the client connection when the binding or program changes. The server takes its project and caller at launch. Tool arguments cannot switch them. For example, `shift_brief` accepts `{"task":"artwork"}` while `shift_tasks_show` accepts `{"taskId":"artwork"}`. Check each published schema.

If the client shows only observational tools, check the selected entry, both flags, the version and the client connection. Testing the CLI alone leaves client registration unverified. See [read-only MCP](docs/mcp-readonly.md) and [caller-bound MCP](docs/mcp-caller-mode.md).

### Desktop Commander

Use the [direct CLI command](docs/setup.md#desktop-commander) from the installed package. For the optional launcher, use a stable POSIX executable or a managed Shift release selector. Keep the launcher outside replaceable release directories.

Select the intended device in `start_process`, pass the caller's own UUID and name, then run `task list --limit 1` to check the project. If a PID is returned, collect the remaining output using `read_process_output` on that device. A lost transport reply requires checking the original request and card. Preserve the PID and operation ID separately.

## Update or roll back the program

1. **Record the baseline.** Save the exact source revision or release ID, current selector and digest if applicable, runtime, task counts, active runs and original request IDs. Check free space for staging, backup and rollback. Make a recoverable backup before a change affecting stored data.
2. **Prepare separately.** Check the new source or archive in a clean location. For source, run the dependency command in the [README](README.md#run-from-source), then `npm test` and the isolated exercise. The managed release operator consumes its own manifest format. Use npm for .tgz archives.
3. **Switch deliberately.** Confirm data compatibility, coordinate connected clients and reconcile active work. A managed activation checks the observed selector digest. Re-read the selector after activation or a lost reply. Existing processes can still run the earlier version.
4. **Verify the selected entry.** Reconnect clients. Repeat the existing-project checks and inspect a known task, recent events and active runs. Exercise writes on an isolated project. Record the observed release and results.
5. **If the new program fails**, prevent new writes and preserve evidence. Use the previous verified compatible entry or the operator's rollback procedure. A program rollback changes the selected executable. It leaves project data and external operations in their current state. If storage compatibility is uncertain, keep writers stopped and rehearse recovery first.

## Back up project data

This is an operator procedure for a **stopped project**. It uses ordinary protected storage. Arrange a maintenance window with the project owner. If writers cannot be paused, use the project's qualified live-backup procedure. Copying an active database file by itself can lose committed work.

1. Record the project ID, authority ID, release, counts by state, recent event numbers, important evidence and any unfinished request or run IDs. Account for work outside Shift too.
2. Pause scheduling and new writes. Let pending writes finish and disconnect clients. Confirm that no process is using the store or modifying the evidence being captured. Preserve ownership of any external operation.
3. Take a consistent snapshot of the whole project, including hidden `.nomera-shift` state, database companion files, configuration, work products and verification artifacts. Include separately configured evidence locations in the recovery plan. Protect the backup like the original.
4. Record the snapshot time, file inventory and checksums outside the snapshot. Verify the copy. Keep the original unchanged through the rehearsal. Temporary `details:` references can expire. Retain the underlying durable evidence.

## Recover a project

First rule out a wrong device, path, selected release or source-only profile. If the original is damaged, preserve it for diagnosis. Decide with the owner which verified snapshot to use and account for work since that snapshot.

Restore into a **separate, disconnected directory**. Disable scheduling and external launches there. Check the inventory before opening the restored store. Use a compatible program. Replace the path and IDs below with those recorded at backup time.

```sh
node bin/nomera-shift.mjs doctor --project "RESTORED_PATH"
node bin/nomera-shift.mjs task list --project "RESTORED_PATH"
node bin/nomera-shift.mjs task show TASK_ID --project "RESTORED_PATH"
node bin/nomera-shift.mjs history --task TASK_ID --after-seq 0 --project "RESTORED_PATH"
node bin/nomera-shift.mjs request show REQUEST_ID --project "RESTORED_PATH"
```

Compare the project, counts, task revisions, history, available receipts and actual artifact hashes with the baseline. Follow [all pages](AGENTS.md#read-the-rest). Receipts can expire. A changed authority or history gap requires investigation and fresh continuation points after reconciliation.

Check every outstanding run against its real host and original instance. A snapshot can describe an operation that later finished. Never relaunch it based on the snapshot alone. If the checks agree, switch **all** clients to one chosen authority, keep the other copy offline and recheck from a real client before resuming scheduling.

## Further references

[Source access](docs/source-read.md) · [Deployment inventory](docs/deployments.md) · [Game runtime](docs/game-runtime.md) · [Usage](docs/usage.md) · [Agent observations](docs/agent-observation.md) · [Task and evidence reference](docs/agent-guide.md)

## Optional memory indexes

Start with [a disposable practice project](docs/hybrid.md#two-sessions-one-decision) or [back up the existing project](#back-up-project-data) before upgrading stored data. Use the existing task project and follow [local setup](docs/workers.md#local-setup). Keep the operator session separate from ordinary clients. Local indexing needs no provider account.

1. Run `knowledge init` in the enabled project. Run `knowledge index` until `hasMore` is false. Inspect `failures` for rejected inputs.
2. Run `knowledge coverage`. A `lag` of zero means the cursor reached the journal head at the time of the read. Compare `indexed` with `applicable`, the count of events attached to tasks. Check `sequenceHoles` and `gaps` separately. For more gaps, pass the returned `nextAfter` as `after` in the next coverage input.
3. Inspect a gap with `knowledge diagnose`. After correcting the cause, use `knowledge retry --input '{"ref":"auto:event:42"}'` with the actual event reference. For a document, check its source grant and run the indexer again. Repeat the coverage check.
4. Run `knowledge build` until `hasMore` is false. From a separate ordinary session, find a known decision and verify its source and one expected graph link. A second completed build with unchanged inputs should have no new fragments to write.
5. Choose a foreground watcher, periodic indexing or worker ticks with `autoIndex`. Check the cursor again after new work arrives. The flag alone does not start a process.

For MCP, check [the server environment and request format](docs/hybrid.md#commands-and-transport). Before any external processing, review the [source grants and cost estimates](docs/hybrid.md#optional-model-connections-and-cost). Preserve the journal and worker ledger during [index recovery](docs/hybrid.md#recovery-and-tradeoffs).

## Retire obsolete tasks

Only list trusted operator session UUIDs in the selected project's
`cleanup.ownerSessionIds`. The default is empty. This local opt-in grants no
other permissions. Existing coordinator authority is also necessary to cancel
another holder's expired assignment. Use trusted caller bindings.

```json
{
  "cleanup": {
    "ownerSessionIds": ["12345678-9abc-4def-8123-456789abcdef"],
    "idleDays": 30,
    "expiredDays": 7
  }
}
```

Use the [agent scan](docs/agent-guide.md#review-old-tasks) and review the
evidence. The five groups in priority order are `superseded`, `duplicate`,
`blocked`, `expired` and `idle`. Choose exactly one group or an explicit
`tasks` array of IDs from that scan. Confirm with the boolean `yes`. The
examples assume a CLI wrapper supplying project and session arguments.

```sh
shiftctl cleanup close --input '{"scan":"audit-7","tasks":["draft-2"],"yes":true,"request":"retire-7"}'
shiftctl cleanup list --input '{"batch":"retire-7"}'
shiftctl cleanup undo --input '{"batch":"retire-7","request":"restore-7"}'
```

For a group replace `"tasks":["draft-2"]` with `"group":"idle"`. On a lost
response retry the identical call with the original request. Each change has
its own transaction. Check skipped IDs and reasons before a new decision.
A later edit or renewal protects the card. Pending questions, runs, reviews,
author decisions, live leases and stops also protect it. A historical
`#review` note is treated conservatively. Inspect those cards manually.
Undo reopens only unchanged cancellations, keeps evidence in history and
leaves work unassigned. Cancellations establish no acceptance. Keep the whole
database when changing versions. Older clients ignore the new metadata.

## Connect another client to one project

For a shared page, [One page for two computers](docs/second-computer.md) is the short way: `link allow NAME` writes the grant and prints the key line, `link off NAME` ends it. The steps below are the same by hand.

Leave links disabled unless a trusted restricted SSH channel already exists.
Use local operation if key restrictions cannot be enforced. The link opens no
listener and stores no credentials. Keep the database on the host.

1. Back up the project. Verify both checkouts match. Use an ordinary project
   session per key. Never reuse an owner, coordinator or administrator session.
   Give the restricted account only the project permissions needed by the host.
2. In an owner-controlled directory outside the project and source tree,
   prepare one JSON file per key. Keep it disabled until the binding is verified.
   Use the existing project ID and exact canonical absolute project root.
   Only the owner may change the file, SSH policy or executable.

```json
{"enabled":false,"project":"example","root":"/srv/project","sessionUuid":"9d431205-b6d0-41bf-9604-4a526059a1ca","name":"writer","access":"read"}
```

3. Use a dedicated authenticated key with a fixed forced command. An example
   OpenSSH authorized key entry begins with the following options, followed
   by the caller's public key on the same line. Substitute trusted absolute
   paths. The executable is the generated module in the checkout. Ensure a
   clean service environment with no user startup files or client-supplied
   environment settings, agent forwarding, other login methods or shell access.

```text
restrict,command="/usr/bin/node /opt/shift/src/workers/link-host.mjs /etc/shift/reader.json"
```

4. Verify the host key independently and preconfigure a private SSH alias
   for the client with the dedicated key, `IdentitiesOnly yes` and no other
   identities or forwarding. Keep secrets outside the repository. The client
   sends only the fixed command name `shift-link-v1` and one JSON frame.
   The host checks the original command and loads the grant on every call.
5. Set `enabled` to true with read access. Verify the expected project and
   session using `link work example brief --input '{"me":true}'` on the client.
   Only then change `access` to `work` to allow claim, arrival and reports.
   `"notes":true` admits short notes. `"look":true` admits `next`, `submit` with
   pictures, `note`, `turn`, the line for shared things and the client hooks.
   Accepting, returning and rules have no operation on the link. With `look`
   several client sessions may share one key. Each becomes its own worker under
   the grant and never one that exists on the host.
   Read access includes project briefs and directives and may produce normal
   presentation metadata. See [client instructions](docs/agent-guide.md#work-on-the-owners-project).
6. To revoke, disable the grant and withdraw the key. Check any call already
   in flight with its original request ID on the host. A disconnected client
   cannot infer whether a write committed. Roll back by returning to the
   previous build with the same database. No client data needs merging.

## Check instruction delivery

Run `directive status` with the owner launch or a coordinator session.
Use the [owner view](docs/directives.md#owner-view) to read the session
matrix, include unassigned people and mark a known closed session.
Keep whole-database backups for relay, delivery and response history.
