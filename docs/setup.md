# Set up Shift

For one person with Claude Code or Codex, `connect` in the [overview](../README.md) is enough. This page is for a team with roles, for other clients, several machines and an installation without Git.

[Installation](#installation) · [Handoff demo](#the-handoff-demo) · [First project](#connect-a-project) · [Roles](#team-roles) · [MCP](#connect-an-mcp-client) · [Machines](#working-across-machines) · [Daily work](#daily-work) · [Memory](#project-memory) · [How a team uses it](#how-a-team-uses-it) · [Response size](#cli-response-size)

## Installation

You need Node.js 24 or later and npm. Choose a source checkout or a local npm archive. Keep the installation directory separate from the project directory that holds the shared task records.

In Windows PowerShell, use `npm.cmd` and `npx.cmd` in place of `npm` and `npx` if PowerShell blocks the script wrappers.

### Run from source

Download or clone this repository. Open a terminal in the repository root, install the dependencies and check the CLI and MCP runtime.

```sh
npm ci --ignore-scripts --no-audit --no-fund
node bin/nomera-shift.mjs --version
node bin/nomera-shift-mcp.mjs --check
```

Both checks should return `"ok":true`. The MCP check loads the runtime without opening a project or starting a client connection.

### Install from a local npm archive

Open an empty directory beside the archive. Put the name of your file in place of `ARCHIVE.tgz`.

```sh
npm install --offline --ignore-scripts --no-save --no-audit --no-fund ../ARCHIVE.tgz
npx --offline --yes nomera-shift demo
node node_modules/nomera-shift/bin/nomera-shift-mcp.mjs --check
```

For the remaining CLI examples, replace `bin/nomera-shift.mjs` with `node_modules/nomera-shift/bin/nomera-shift.mjs`. The MCP executable is in the same directory.

## The handoff demo

From the repository root, run the handoff demo in PowerShell or a macOS shell. You can also run it before installing dependencies. If you followed the archive instructions, you have already run this demo.

```sh
node bin/nomera-shift.mjs demo
```

Two scripted clients share a temporary project. The first starts a local process that hashes 32 files, then exits. The second tries to take over while the first assignment is still active. Shift refuses that attempt. Once the assignment expires, the second client takes responsibility for the same run and verifies its output.

**Check the result.** Both clients should report the same `run` ID. Look for `"entries":1`, `"starts":1`, `"files":32` and `"task":"completed"` in the final record. The workload ran once. A successful demo removes its temporary project.

<details>
<summary>Example output and verification</summary>

This excerpt shows selected fields from one run. The run ID is shortened. The first refusal is expected.

```jsonl
{"run":"run-676acfb6…"}
{"clientA":"exited","blocksAfterExit":16}
{"run":"run-676acfb6…","resource":"worker","refused":"ASSIGNMENT_NOT_EXPIRED"}
{"assignment":"expired","generation":2}
{"run":"run-676acfb6…","observed":"running"}
{"run":"run-676acfb6…","observed":"completed"}
{"run":"run-676acfb6…","entries":1,"starts":1,"files":32,"verified":65,"task":"completed"}
```

The workload logs each invocation, including attempts that stop before processing. A separate verifier checks the input files and the resulting digest. The value `65` is the size of the digest file in bytes.

The [terminal log](media/shift-handoff.cast) preserves the original JSON output and timing. Session IDs are replaced with `A` and `B`.

</details>

## Connect a project

### Existing Shift project

Run these commands from the installation directory. Replace `PROJECT_PATH` with the path to the shared project.

```sh
node bin/nomera-shift.mjs doctor --project "PROJECT_PATH"
node bin/nomera-shift.mjs task list --limit 5 --project "PROJECT_PATH"
```

Check the [project ID](../ADMIN_GUIDE.md#existing-project) against the one you expect. The task list confirms that the database is readable. If an existing database is missing, follow the [recovery instructions](../ADMIN_GUIDE.md#recover-a-project).

### New project

Choose one host for the shared records. Follow the [new project setup](../ADMIN_GUIDE.md#new-project) to initialize the project, then [configure roles and permissions](../ADMIN_GUIDE.md#configure-a-team). Give each agent the same project location and its own session identity.

### Create a practice project

For a trial, start in the installation directory and use a fresh path for the exercise.

```sh
mkdir ../shift-practice
node bin/nomera-shift.mjs init --id studio --project ../shift-practice
node bin/nomera-shift.mjs task list --limit 5 --project ../shift-practice
```

The list should show `"projectId":"studio"` and `"total":0`. You can now connect an MCP client to this directory. The [guided exercise](../USER_GUIDE.md#your-first-project) creates its own separate project.

## Team roles

By default, `init` leaves the role list empty. You can assign tasks directly. To create a new project with the **standard team**, use a fresh directory and add `--team standard` at initialization.

```sh
mkdir ../shift-team
node bin/nomera-shift.mjs init --id studio --team standard --project ../shift-team
node bin/nomera-shift.mjs role list --project ../shift-team
node bin/nomera-shift.mjs role show coordinator --project ../shift-team
node bin/nomera-shift.mjs role show auditor --project ../shift-team
```

The list should show `"total":6`. Each role has instructions and one slot. The template creates no tasks and starts no agents. Its only permission is [manual review](roles-bootstrap.md#review-with-the-standard-team) by a session that currently holds a `reviewer` task. For an existing project, [configure roles](../ADMIN_GUIDE.md#configure-a-team) in the current project.

| Role | Responsibility |
| --- | --- |
| Coordinator (Organizer) | Checks priorities, assignments and dependencies every 30 minutes. |
| Developer | Implements changes and records the result and the next step. |
| Reviewer | Independently checks the proposed change against its acceptance criteria. |
| Tester | Exercises the change in the target environment and records reproducible failures. |
| Integrator | Combines approved changes and verifies the resulting build. |
| Auditor | Checks hourly for avoidable waits, duplicate work and redundant checks. Reports directly to the project owner. |

### Scheduled tasks

Create two recurring tasks in your agent scheduler. Give each task the project path and use a fresh session for each run. These prompts are a starting point.

**Organizer · every 30 minutes**

> Read the `coordinator` instructions, current assignments and recent progress. Check what is blocked and what can proceed. Resolve dependencies within your authority, record the next step on the relevant task and end the session.

**Auditor · once an hour**

> Read the `auditor` instructions and recent task history. Look for repeated checks, unnecessary waits or work that could run in parallel. Report new findings and a concrete simplification directly to the project owner. Leave the project unchanged and end the session.

The scheduler starts each session. Shift records the expected [confirmation intervals](roles-bootstrap.md#confirmation-timing-per-role) for held assignments. A read-only audit requires no assignment or renewal.

The **Auditor** works independently of the Coordinator. Give it only the [read-only MCP connection](#connect-an-mcp-client) below, without either agent flag. It can read its instructions with `shift_roles_show` and `{"roleId":"auditor","view":"instructions"}`. It reports recommendations to the owner outside Shift. The role name alone does not restrict other access.

### Create the team through MCP

For MCP setup, start the server with `--project PROJECT_PATH --initialize task` and call `shift_init` with `{"id":"studio","team":"standard"}`. Restart in the desired connection mode after creation. Source-only projects have no team template.

## Connect an MCP client

Use a client that supports a local **stdio** server. Add this server entry to the client's configuration on the project host. Replace the three paths with absolute paths. For the practice project, use the absolute path to `shift-practice`.

```json
{
  "command": "/absolute/path/to/node",
  "args": [
    "/absolute/path/to/nomera-shift/bin/nomera-shift-mcp.mjs",
    "--project",
    "/absolute/path/to/shift-practice"
  ]
}
```

The default connection is **read-only**. Try this request in your agent client.

> Use Shift to check the project ID and list one task. If the list is empty, report the project ID and the task count.

The corresponding calls are `shift_doctor` with `{}` and `shift_tasks_list` with `{"limit":1}`. For the new practice project, expect `studio` and zero tasks.

To **identify a session**, append `"--agent-id", "SESSION_UUID", "--agent", "NAME"` to `args` and reconnect. Use a distinct identity per session. The server reads these arguments at startup and allows writes according to project permissions. Check the connection with `shift_brief` and `{"me":true}`.

See [MCP setup](../ADMIN_GUIDE.md#connect-an-mcp-client) for configuration details and [available tools](mcp-caller-mode.md) for the differences between modes.

## Working across machines

Keep one authoritative project directory on one host. Run the CLI or MCP server on that host. Remote agents can invoke the host CLI through a remote execution tool. Independent writable copies of the SQLite database can diverge.

Shift stores the project profile, database, receipts and evidence under `.nomera-shift/`. Protect that directory with operating system permissions. Session UUIDs identify cooperating callers and provide no authentication. You or your scheduler start the agent sessions.

### Desktop Commander

Select the project host in `start_process`. From the archive installation directory, run the following command with the actual project path.

```sh
node node_modules/nomera-shift/bin/nomera-shift.mjs task list --limit 1 --project "PROJECT_PATH"
```

If the command is still running, use `read_process_output` with the returned PID on the same host. Confirm the project ID before making changes.

## Daily work

The examples below use the `title` and `preview` tasks from the [tutorial](../USER_GUIDE.md#your-first-project). Substitute your project path and task IDs.

```sh
node bin/nomera-shift.mjs task show title --project "PROJECT_PATH"
```

For session-specific commands, supply your own `--agent-id UUID --agent NAME`. The CLI also accepts `NOMERA_SHIFT_SESSION_ID` and `NOMERA_SHIFT_AGENT` as defaults.

| Question | CLI command | Result |
| --- | --- | --- |
| What am I responsible for? | `brief --me` | Assignments for this session |
| Where did the last session stop? | `brief --task title` | Recorded progress, next action and linked operation |
| Why is the review waiting? | `blockers --task preview` | The dependency path from `preview` to `title` |
| What can I work on next? | `task next` | With your identity, resume ready work first. Use `--skip ID` for an alternative and check `selection.action`. |
| Who can review this work? | `brief --task ID` | Count independent reviewers with live assignments and flag missing coverage. |
| What changed since my last check? | `changes --after POINT` | Events since the saved position |
| Did my request succeed? | `request show REQUEST_ID` | The original result of a recorded request |

Run `changes` once to get a starting `point`. Follow any returned pages before saving the next point. See [daily checks](../USER_GUIDE.md#daily-checks) and [session recovery](../USER_GUIDE.md#when-a-session-disappears).

## Project memory

A new reviewer needs to know why a title file must contain exactly five bytes. Search for the decision, open the original criterion and check which tasks depend on the file. The [two-session walkthrough](hybrid.md#two-sessions-one-decision) takes you through all three steps in a disposable project.

| Question | Where to start |
| --- | --- |
| Have we tried this before? | [Search previous attempts](../USER_GUIDE.md#reusing-a-prior-result) by phrase and task. Follow the source before applying a fix. |
| What could break if I change a file? | [Trace the graph](hybrid.md#two-sessions-one-decision) from a filename to the tasks and decisions that mention it. |
| Is the index up to date? | [Check coverage](../ADMIN_GUIDE.md#optional-memory-indexes) against the task journal and inspect gaps. |
| Will this call a model? | Local text search, recorded links and `knowledge hybrid` work offline. [Estimate usage](hybrid.md#check-the-cost-before-dispatch) before requesting embeddings or model-generated links. |

### Knowledge and AI workers

To enable memory, start with [local setup](workers.md#local-setup). [AI workers](workers.md#authorize-a-worker) are optional. See the [design notes](workers-design.md) for measurements and tradeoffs.

## How a team uses it

Suppose an artist prepares a title screen and a tester needs to review it in the game. The team records two tasks, `title` and `preview`, and makes `preview` depend on `title`. The artist starts a build and disconnects.

Shift tracks the **assignment** and the **run** separately. The assignment records which session is responsible and when its claim expires. The run identifies the operation that may still be using the build machine.

```mermaid
flowchart TD
    A["Read the title task"] --> B{"Status of the original assignment"}
    B -->|Active| C["Leave the assignment in place"]
    B -->|Expired| D["Take over if authorized"]
    D --> E{"Inspect the original run"}
    E -->|Running| F["Wait and check again"]
    F --> E
    E -->|Unknown| G["Check the receipt and runner log"]
    G -->|New evidence| E
    E -->|Completed| H["Verify the title artifact"]
    H -->|Accepted| I["Complete title and unblock preview"]
```

The build can keep running after the assignment expires. If the outcome is unknown, keep the run ID and receipt. Check the original operation before deciding whether to start another build.

The [first project tutorial](../USER_GUIDE.md#your-first-project) uses a five-byte title file to demonstrate the dependency. The [two-terminal exercise](../BUILD.md) adds a running build and an explicit transfer between sessions.

## CLI response size

Choose the command that answers the question. In a four-task dependency chain, `blockers` traced the cause in one call. Reading each task with `brief` took four calls. For a simple state and ownership check, `task show` returned the shorter answer.

![Median CLI output tokens. Tracing dependencies fell from 906 to 155. Reading active progress fell from 843.5 to 339. Reading released progress fell from 582.5 to 273. Checking state and holder rose from 247 to 339.](media/shift-context.svg)

These are median response sizes across 20 temporary projects, using the `o200k_base` tokenizer. Each pair of commands returned the same required facts. The comparison covers CLI output only. Model prompts, transport overhead and billing are outside its scope.

[Method and results](benchmarks/README.md) · [Raw CSV](benchmarks/results.csv) · [Reproduce the measurements](benchmarks/README.md#reproduce-the-experiment)

## Ask your agent to do it

Open a chat with an agent that can install software on the computer that will hold the project records. Replace `[project folder]` with your path.

> Set up Shift for the project in [project folder]. Check for an existing installation and project first. Reuse them if available. Otherwise, follow this page. Run the handoff demo, connect to my project and confirm that you can read its task list. Tell me where the project records are stored.

For a team, add this.

> For a new project, use the standard team template. Show me the six roles and suggest which ones we need. Show me how to schedule the Coordinator every 30 minutes and the Auditor once an hour. Give the Auditor a read-only connection and have it report directly to me.

To check the result, ask the agent to record a task, its progress and the next step. Open a new chat in the same project and ask where the work stopped. The new session should answer from the task record.
