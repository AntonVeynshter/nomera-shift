# Read-only MCP connection for one project

Test paths in this guide refer to the full source tree. The npm package includes only the three workload helpers under test/fixtures/handoff/.

The optional stdio executable exposes project diagnostics, source browsing, role views, Usage reports, bounded task inventory metadata, advisory task selection, individual stored task metadata, stored acceptance content, stored task text, committed request metadata, historical event metadata, approved command checks, deployment observations, Agent Census projections and Game capability metadata to an MCP client. It opens no network listener. Start it with an explicitly selected existing project:

```text
node /path/to/nomera-shift/bin/nomera-shift-mcp.mjs --project /path/to/project
```

A client that supports launching a stdio server supplies that command and its argument array through the client's ordinary configuration. Project selection belongs to that launch configuration. Tool arguments cannot select another project, change the profile, expand source roots, choose an executable or supply another agent's identity.

This page documents the default read-only mode. Optional [caller mode](mcp-caller-mode.md) adds [native task operations and verification](mcp-caller-mode.md#caller-bound-native-task-operations), Game execution/details, [OUTBOX metadata](#caller-bound-outbox-metadata), [message content](#caller-bound-outbox-content) and [project delivery tools](project-delivery.md) through the same entry when both startup identity flags are selected. It retains the default read tools. Source-only profiles expose source/doctor reads without caller-bound writes. Use `tools/list` on the connected server and follow every returned `nextCursor` until absent for the complete live catalogue and input schemas; availability depends on the selected release, profile and launch mode.

Release identity is taken from the selected product commit. The added caller, delivery and OUTBOX tools, committed request metadata, capability pages, history, command checks, deployment observations and advisory task selection require a separately qualified, dependency-complete release before use from an installation. A local SDK test is not a registered ChatGPT connection. Confirm an actual supported client connection and an actual tool call before describing these tools as available to an agent.

## Optional caller-bound delivery

Select caller mode with an existing project and your own session identity:

```text
node /qualified/package/bin/nomera-shift-mcp.mjs --project /project --agent-id OWN_SESSION_UUID --agent OWN_AGENT_NAME
```

The paths and identity are placeholders for an actually selected, qualified package. Identity comes from this paired startup selection, never the environment or tool arguments. The Game tools keep their own operation schema and admission. For Game status, a 64-character hexadecimal `input.sha256` snapshot digest is passed through unchanged for provider validation; malformed digests and `sha256` on other operations remain refused. See the [complete Game adapter contract](mcp-game-adapter.md). Delivery adds these closed inputs:

| Tool | Input | Result or recovery |
| --- | --- | --- |
| `shift_release_prepare` | `{requestId: UUID}` | Retain the request ID before preparing; preserve the returned original job and binding. |
| `shift_release_status` | `{jobId: "rj1_" + 32 lowercase hex}` | Observe that original job through the selected provider. |
| `shift_source_check` | `{revision: 40 lowercase hex}` | Check the recorded source revision through the selected provider. |
| `shift_delivery_details` | `{detail, offset?}` | Read complete immutable output issued by this adapter for the same project; no provider call. |

These three operation tools take their direct input objects, without a Game-style operation wrapper. Catalogue presence does not enable a provider: the current ordinary profile needs the explicit pinned `delivery` declaration in the [delivery contract](project-delivery.md). Preserve the original request ID, job ID, binding and producer history after a missing or uncertain response. A replacement binding or a detail-write failure never authorizes another preparation. Source browsing and Game `builds`/`status` are separate operations.

The same neutral-result and complete-frame budgets apply; oversized delivery output uses confined immutable details instead of truncating producer text. Transport closure does not cancel or repeat a delivery operation or stop a game. This composition has not established a common installation, registered client or native acceptance.

The composition captures the external startup actor once and validates that detached JSON through the Game adapter. It passes the resulting validated actor to native task operations and verification, Delivery and OUTBOX; later defensive copies traverse detached JSON, without rereading the original actor. This preserves the existing paired startup flags, source-only exclusions, per-call project/profile and namespace checks, provider and native admission, confined details, and complete output/frame limits. Actor identity remains attribution rather than authentication.

## Check the local runtime

Run the check with the same Node executable and Shift entry point planned for the client's launch:

```text
node /path/to/nomera-shift/bin/nomera-shift-mcp.mjs --check
```

This standalone diagnostic reports Node support and imports the actual adapter/dependency graph. It verifies that the two adapter entry points are callable and completes even while stdin remains open. Use it to detect a missing or incomplete runtime before client setup. A package manifest or a previous installer exit code alone does not establish that the import graph is usable.

The exact single `--check` option emits one JSON line on stdout, at most 2,048 UTF-8 bytes including newline, with empty stderr. Exit 0 means the actual Node runtime meets the existing major-version minimum of 24, the graph imported, and its expected entry points are functions. A failed check exits 1 with fixed error guidance.

| Result field | Meaning |
| --- | --- |
| `ok`, `kind: "mcp-runtime-check"` | Outcome and diagnostic type |
| `version` | Bounded Shift version metadata, or null when unavailable/unsafe to display |
| `node` | Actual Node version, `minimumMajor: 24` and support status |
| `runtime.state` | `imported`, `unavailable` or `not-checked` |
| `projectLoaded`, `transportStarted` | Both false in this diagnostic |
| `error` | Fixed code/message on failure; no exception path, message or stack |

Unsupported Node returns `MCP_NODE_UNSUPPORTED` with `not-checked` before importing the runtime. Missing graph components use `MCP_SDK_UNAVAILABLE`; other import failures use `MCP_RUNTIME_IMPORT_FAILED`; missing/noncallable adapter entry points use `MCP_RUNTIME_EXPORT_INVALID`. Optional version metadata is separate from import readiness. The report does not infer an observed SDK version from declared dependencies.

Use `--check` alone. Combining it with `--project`, duplicating it or supplying a value such as `--check=true` is an argument error through the ordinary fixed startup stderr channel, before runtime import. `--help` advertises the diagnostic and remains available without the SDK.

The check imports code from the selected local runtime; it performs no dependency installation, project/profile selection, task-store operation or server/transport construction. Success establishes import readiness. Archive/lockfile provenance, project access, protocol negotiation and a registered host connection require their corresponding release and actual-client checks. Normal `--project PATH` startup retains its existing behavior.

## Available tools

| Tool | Arguments | Result |
| --- | --- | --- |
| `shift_doctor` | Empty object | Safe capability prerequisites from `inspectProject` |
| `shift_source_read` | `path`; optional `line` or `offset`, `snapshot`, `sha256` | Exact text page from `readSourcePage` |
| `shift_source_list` | `path`; optional `offset`, `snapshot`, `limit`, `countBefore`, `countExtensions` | Complete immediate entry names/types; optional whole permitted-directory `fileStats` from `listSourcePage` |
| `shift_source_find` | `path`, `literal`; optional `offset`, `snapshot`, `sha256`, `limit` | Exact overlapping byte spans from `findSourcePage` |
| `shift_source_paths` | `path`, `literal`; optional `offset`, `snapshot`, `limit` | Complete matching relative paths from `findSourcePathsPage` |
| `shift_roles_list` | Optional `offset`, `snapshot`, `limit` | Role criticality and assignment coverage, with explicit omissions |
| `shift_roles_show` | `roleId`; optional `view`, `offset`, `snapshot`, `limit` | Role summary, complete holders, or text pages |
| `shift_roles_next` | Optional `actor`, `includeExpired` | Eligible role/task recommendation with selected role context, without a claim |
| `shift_usage_status` | Empty object | Local Usage source freshness, coverage and ledger status |
| `shift_usage_summary` | Optional `filters`, `groupBy` | Measured and estimated totals kept separate; missing values remain null |
| `shift_usage_page` | Optional `report`, `comparisonId`, `filters`, `groupBy`, `format`, `offset`, `snapshot` | UTF-8 pages for `summary`, `status` or configured `compare` reports |
| `shift_usage_compare` | `id` | Owner-configured comparison with explicit evidence limits on savings claims |
| `shift_tasks_list` | Optional `compact`, `offset`, `limit`, `snapshotId`, `state`, `role`, `resource`, `literal`, `runId` | Bounded filtered task metadata from one existing authority snapshot |
| `shift_agents_census` | `source`; optional `view`, `sha256`, `asOf`, `timezone`, `freshnessMinutes`; page-only `section`, `offset`, `snapshot`, `limitBytes` | Complete Census summary or UTF-8 section pages from one admitted normalized observation |
| `shift_game_capabilities` | Optional `operation`, `view`; page-only `offset`, `snapshot`, `limitBytes` | Complete capability metadata or UTF-8 JSON pages from the existing project-selected Game provider |
| `shift_tasks_show` | Required `taskId` | Complete selected task, assignment and run metadata from one existing authority snapshot |
| `shift_requests_show` | Required `requestId` | Complete selected metadata of one original committed task request |
| `shift_history` | Optional `taskId`, `afterSeq`, `limit` | Complete event metadata rows with the cursor of the last exposed row |
| `shift_command_check` | Required `commandRef`; optional `resourceId` | Complete observations of an existing approved command and its declared files, without launching it |
| `shift_deployments` | Required `view`; `deploymentId` required except for `list`, where it is forbidden | Complete configured list, manifest metadata or selected installed/source file observations |
| `shift_tasks_next` | Optional `role`, `resource`, `skip` | One advisory selection with stored metadata or explicit null. No claim or launch. |
| `shift_tasks_acceptance` | Required `taskId`; optional `offset`, `snapshot` | UTF-8 JSON pages of the full stored acceptance envelope, bound to project, task and revision |
| `shift_tasks_text` | Required `taskId`; optional `offset`, `snapshot` | UTF-8 JSON pages of the complete stored title and next action, bound to project, task and revision |

Use the connected server’s fully paged tool list to check availability. A closed [source-only profile](source-only-profile.md) advertises only `shift_doctor`, `shift_source_read`, `shift_source_list`, `shift_source_find` and `shift_source_paths`. Its catalogue omits role, Usage, task inventory, advisory task selection, individual task metadata, stored acceptance content, stored task text, committed request metadata, event history, command checks, deployment observations, Agent Census and Game capability tools, and it does not expose task-authority readers.

Each default read-only argument object is closed: additional fields are rejected, including project, root, profile, environment and command overrides. Only `shift_roles_next` accepts its declared actor information, for selection and attribution; it grants no authority. The default catalogue reports read-only, non-destructive tools; these annotations describe behavior and do not authenticate the caller. Follow catalogue pagination until `nextCursor` is absent to discover every advertised tool.

`shift_source_read` accepts an optional one-based `line` as an initial selector, for example `{"path":"src/example.mjs","line":40}`. Supply either `line` or `offset`, never both; offset zero is still an explicit selector. Line starts follow LF bytes, with CRLF as one separator and any BOM retained on line 1. Empty input has line 1, and a trailing LF creates a final empty line. Whole-file screening, optional SHA and any supplied snapshot are checked before locating the line. The result remains a byte page: it reports the selected byte `offset`, and continuation uses `offset: nextOffset` plus `snapshot` with `line` omitted. An initial line selection needs no snapshot. The current tool can return several lines or part of a long line within its normal budget.

For `shift_source_read`, the complete acquired result or a prefix of its text must fit both 1,792 UTF-8 bytes for the serialized neutral tool result, including its newline, and a prospective 2,048-byte modern JSON-RPC frame with the SDK result metadata, actual request ID and final newline. The same conservative frame check applies to legacy clients. The tool acquires one result from the existing `readSourcePage`; fitting candidates performs no additional source read. Prefixes end only at Unicode scalar boundaries, and `nextOffset` advances by exactly the exposed UTF-8 bytes. If an acquired terminal chunk is shortened, the response becomes a continuing page; a nonterminal page cannot succeed with zero exposed bytes. Empty-source and exact-EOF results must fit too. Input schema, source admission and existing error behavior are unchanged. Request IDs are never truncated or rewritten, and an irreducibly long ID can exceed even a fixed error frame, so this is not a universal wire-size guarantee.

The adapter calls the existing APIs directly. Doctor and source tools do not enter task dispatch or open task storage. Role views and task inventory read the existing SQLite authority without initializing a missing database or changing tasks, assignments or receipts. No tool in this default read-only catalogue claims work, launches an operation or writes detail records. Doctor inspects SQLite path metadata without opening or verifying database contents. Source listing and path lookup inspect metadata only. Source reading and literal search still check the entire bounded file before returning a result. See [diagnostics](diagnostics.md), [source reading](source-read.md), [source listing](source-list.md) and [role bootstrap](roles-bootstrap.md) for prerequisites and refusals.

A source-only profile has no task storage and its doctor does not inspect a task database. Listing and path lookup still require directory grants; exact `sourceRead.files` grants permit reading and literal search without exposing their parent directories.

Role page snapshots bind durable task and profile data. Holder pages also bind the ordered live assignments and report `snapshotScope: "durable_and_holders"`; if lease expiry changes that membership, continuing with the old snapshot returns `ROLES_SNAPSHOT_MISMATCH`, including when the old offset now lies beyond the shorter list. Restart at offset zero to read all remaining holders. Advancing time without changing membership retains the holder snapshot. Other role views keep their durable snapshots. `coverageAt` identifies the time used for lease coverage on each page; pages do not form an atomic multi-call view. Role text offsets count Unicode scalars, unlike source byte offsets. Missing or unknown coverage never becomes an available role. These role views are observational. Caller mode exposes native task renewal and reassignment when advertised by the selected release; use the complete `tools/list` catalogue to discover available operations.

## Role recommendation context

A positive `shift_roles_next` result includes `roleContext: { criticality, scope, coverage: { source: "shift_assignments", status } }`. This context comes from the existing role-summary row for the selected recommendation, using the same snapshot and `coverageAt`; it requires no second authority read or new clock sample. Missing context remains explicit as null criticality/scope and unknown coverage. Existing unclassified-role and unknown-assignment semantics are preserved: unknown coverage does not establish vacancy. Actor handling, ranking and claim/renewal behavior are unchanged.

The positive projection retains the complete role, task, assignment and run identifiers together with `roleContext`. Only the existing optional `instructions`, `taskTitle` and `roleTitle` can be omitted to fit. It must fit both the 1,792-byte serialized neutral-result budget and a prospective modern JSON-RPC frame of at most 2,048 bytes, including the actual request ID and newline; the same conservative check applies to legacy clients. If the required result cannot fit, the tool returns fixed `MCP_OUTPUT_TOO_LARGE`. The existing limitation for an irreducibly long request ID also applies to error frames. Responses without a recommendation retain their existing shape and output contract. Source-only profiles still expose only their five source and diagnostic tools.

## Task inventory pages

Call `shift_tasks_list` with `{}` to start at offset zero with a requested limit of 25. `offset` must be a nonnegative safe integer and `limit` must be an integer from 1 to 100. `snapshotId`, when supplied, is a nonempty opaque string. A positive offset requires that token before any profile or inventory access. Optional `state`, `role`, `resource`, `literal` and `runId` filters combine with AND and must be repeated unchanged on later pages. Actor and project overrides are not accepted.

The result has `kind: "task-list"` and includes `projectId`, `authorityId`, `snapshotId`, `total`, `countsByState`, `offset`, `returned`, `nextOffset` and `tasks`. It covers current tasks in every state, ordered by complete task ID. By default each row includes `id`, `revision`, `state`, `titlePreview` and `titleTruncated`. For an assigned task, a stored valid `renewalNumber` is also returned; a missing legacy number is omitted rather than defaulted to zero. Titles are previews of at most 256 UTF-8 bytes and 512 bytes when JSON encoded; an otherwise oversized first row can use a shorter preview. The truncation flag remains explicit. Comments, acceptance criteria, evidence, complete assignment objects and storage/profile-path fields are not returned. This metadata view does not replace the existing full task inventory API.

For a denser page, pass `{"compact":true,"limit":100}`. The `columns` field names the entries of each array in `tasks` in order (`id`, `state`, `revision` and, with a run filter, `runMatch`). Task IDs remain complete. The same frame limits and continuation rules apply. To retrieve a whole queue in one call, use the CLI command `task list --project PATH --compact --all`. Continue using the exact returned cursor and token for MCP pages, for example an argument object built as `{ offset: page.nextOffset, snapshotId: page.snapshotId, limit: 25 }`. Stop when `nextOffset` is null. The requested limit is an upper bound: framing can reduce the number of complete rows delivered. `returned` counts those rows and `nextOffset` advances by that count; there is no separate completeness flag. A terminal request at `offset: total` returns an empty page. An empty authority also returns an empty terminal page.

The snapshot token binds the authority's stored state, including storage revisions and the task/resource ledger. A changed authority or stale token requires restarting at offset zero. Each call reads through the existing SQLite inventory API; it does not initialize a missing authority, retrieve detail records or claim a task. Current task-profile and storage admission checks still apply. A source-only profile cannot call this tool.

## Advisory task selection

Call `shift_tasks_next` with `{}` for one advisory selection, or supply the existing optional filters:

```json
{"role":"review","resource":"workspace"}
```

Each supplied `role`, `resource` or `skip` must be a nonblank string of at most 200 JavaScript UTF-16 code units. Values remain unchanged. `skip` excludes one task ID for this request. Caller identity, clock, profile, policy, project and launch overrides are rejected. Invalid filter values produce `MCP_INPUT_INVALID` before project access.

The result is `{ok:true,schema:"shift.task-next-metadata.v1",projectId,advisory:true,task}`. A successful selection without a candidate returns `task:null`. A selected candidate contains the complete existing [stored task metadata](#stored-task-metadata) object, including its own `ok`, `schema:"shift.task-metadata.v1"`, `projectId`, `id`, `revision`, `state`, `assignment` and `run`. Acquisition or close failure produces fixed `TASKS_STORE_UNAVAILABLE`, never an empty-success substitute. Invalid selected metadata produces `TASK_METADATA_INVALID`.

Unbound reads exclude all assignments. Bound reads use the session selected at launch and add `selection` with the recommended action, its basis and any skip counts. Follow the [personal recommendation order](agent-guide.md#personal-recommendations). The tool checks assignment, priority, dependencies, resource availability and capacity. Inspect retained operations before starting new work.

An admitted request reloads the fixed ordinary project's current configuration, opens the existing task store with `initialize:false`, calls `nextTask` exactly once and closes the handle in `finally`. It does not initialize a missing authority, claim work, renew a lease, inspect an operation or launch anything. Selection applies the existing eligibility logic to SQLite task/resource records using the host clock. The small returned projection is not a bound on internal reads, bytes, work or elapsed time.

Both ordinary and caller modes use the launch-selected project. Caller attribution adds no permission and the tool invokes no Game hook. Source-only profiles retain their five tools, omit this tool and refuse it before per-call project or storage access. No role/resource filter grants access or changes owner policy.

The projection returns complete selected identifiers, holder names and run state; it omits titles, criteria, comments, artifact paths and raw selection text. Under frame pressure it drops the skipped example first and then optional counts. Selected strings are not subject to a guarantee of redacting arbitrary text. The entire outer result, including a valid `task:null`, must fit the 1,792-byte serialized neutral-result budget and a prospective modern JSON-RPC frame of at most 2,048 bytes with the actual request ID and newline. Otherwise it returns fixed `MCP_OUTPUT_TOO_LARGE`; there is no truncation, detail spill, second selection or retry. The existing limitation for an irreducibly long request ID also applies to fixed errors.

There is no snapshot token or frozen multi-call view. A null result is local to this one selection and its filters; it does not establish fleet vacancy or authorize repeating an external operation. This source contract does not establish installed availability, native acceptance or a registered host connection. Focused qualification cases for this adapter are defined in `test/qualification/task-next-advisory-mcp.test.mjs`; the fixture definition alone is not execution evidence.

## Stored task metadata

Call `shift_tasks_show` with `{"taskId":"task-123"}`. `taskId` is the only field and is required: a nonblank string of at most 200 JavaScript code units, used unchanged. The ordinary project remains fixed at launch; project, profile, actor and command overrides are rejected. Source-only profiles do not expose this tool.

The result includes `{ok:true,schema:"shift.task-metadata.v1",projectId,id,revision,state,assignment,run}` and the same `assignmentStatus` as [task show and brief](agent-guide.md). At the byte limit, read the same fields from `assignment` when the `assignmentStatus` wrapper is absent. If even the inline facts cannot fit alongside the original metadata, use `brief --task ID` for the observation. `state` is one of `open`, `in_progress`, `waiting`, `blocked`, `awaiting_author` or `completed`. `assignment` is explicitly `null` or contains `{id,generation,holder:{sessionUuid,name}}`. When stored, it also retains the actual nonnegative safe-integer `renewalNumber` and exact `expiresAt` string or null; an absent legacy field remains absent. The true `preparation` marker is preserved. These observations do not invent a renewal fence or establish a live lease. `run` is explicitly `null` or `{runId,state}`. Stored run states are `uninspected`, `running`, `completed`, `failed` and `unknown`, and a stored `runId` can be up to 1,000 JavaScript code units. Missing or malformed selected fields produce `TASK_METADATA_INVALID`; they are not converted to `null`.

An admitted call reloads the selected ordinary profile and reads one existing authority snapshot through [`readTaskSnapshot`](store-api.md#read-one-task-and-selected-history). It does not initialize an authority, return a mutable store handle, claim work or invoke a runner or inspector. The native backend may still maintain internal read-time locks and metadata. A missing task produces fixed `TASK_NOT_FOUND`; other reader failures produce fixed `TASKS_STORE_UNAVAILABLE`.

These are stored facts. `run: null` reports no recorded run on the task; external processes are outside this view. A stored assignment or run state does not establish live ownership, lease validity, availability or verification. Separate calls observe independent snapshots. Titles, criteria, comments, references, artifact paths, inspection details and grants are omitted.

Selected identifiers and holder names remain complete. The tool returns the entire projection within both the 1,792-byte neutral-result budget and the conservative 2,048-byte full-frame budget using the actual request ID, or fixed `MCP_OUTPUT_TOO_LARGE`. It does not truncate fields, create detail records or retry. The existing limitation for an irreducibly long request ID still applies to error frames.

## Stored task acceptance content

Call `shift_tasks_acceptance` with `{"taskId":"task-123"}` to read the complete stored acceptance envelope as UTF-8 JSON pages. This is a separate content tool: `shift_tasks_show` retains its existing metadata-only result and does not start returning criteria or acceptance fields.

The closed input accepts only required `taskId` and optional `offset` and `snapshot`. The original task ID must be nonblank and at most 200 JavaScript UTF-16 code units; it is not trimmed, coerced or normalized. The byte offset defaults to zero and must be a nonnegative safe integer. A supplied snapshot must be the original lowercase 64-hex string, including when offset is zero. A positive offset requires that snapshot before per-call profile or storage access. Unknown fields, explicit undefined values, invalid values and a missing required field produce `MCP_INPUT_INVALID`; malformed protocol-level arguments can be rejected by the SDK earlier. No format, actor, project, path, policy, clock or page-budget override is accepted.

The reconstructed document has exactly the outer fields `schema`, `projectId`, `taskId`, `revision` and `acceptance`, in that order. For example:

```json
{
  "schema": "shift.task-acceptance.v1",
  "projectId": "example-project",
  "taskId": "task-123",
  "revision": 3,
  "acceptance": {
    "criterion": "The stored completion criterion.",
    "requiresAuthorAcceptance": true
  }
}
```

The selected project and task IDs must agree with the acquired task, and its revision must be a positive safe integer. The stored acceptance envelope must contain its own `criterion` and boolean `requiresAuthorAcceptance`. A criterion can be a nonblank string of at most 100,000 JavaScript UTF-16 code units or a nonempty plain JSON object; no new criterion-type enum is imposed. The complete envelope, including valid JSON extension fields and nested values, is preserved. The direct criterion-string limit is not a new limit on every nested string. Keys such as `__proto__`, `constructor` and `prototype` remain inert data.

The acceptance copy admits finite JSON primitives, plain or null-prototype records and ordinary dense arrays. It rejects accessor properties, functions, undefined values, bigint, nonfinite numbers, holes, extra array properties, symbols, nonenumerable fields, custom prototypes and cycles. Repeated acyclic subobjects are valid. There is no new arbitrary depth, node-count or total-byte cap; existing acquisition and serialization resource limits still apply. The selected copy does not invoke ordinary getters or `toJSON`; reflection on a supplied Proxy can still execute its traps, so this is not a universal side-effect sandbox.

Each page has the existing envelope `{ok:true,schemaVersion:1,format:"json",snapshot,offset,nextOffset,totalBytes,chunk}`. The content is exactly `JSON.stringify(detachedDocument) + "\n"` encoded as UTF-8. Its SHA-256 snapshot binds the complete serialized schema, project ID, task ID, revision and acceptance. This is not the original backend-file representation or a whole-authority/native-revision token. Changes elsewhere in the authority need not change this document token.

Append chunks in actual byte-offset order and reconstruct the complete JSON plus newline before parsing. A chunk can start or end inside a JSON string or token, but it never splits a UTF-8 scalar. While `nextOffset` is non-null, construct the next argument object from the returned cursor and token:

```javascript
{ taskId: "task-123", offset: page.nextOffset, snapshot: page.snapshot }
```

Offsets must be complete UTF-8 byte boundaries within the document, including `totalBytes`. A stale supplied token is checked even at offset zero. A true EOF page has an empty chunk and null `nextOffset`, and still needs to fit the complete result budget. A failed acquisition or an unreturnable nonempty page is never an empty-success substitute.

Every admitted page, including EOF, reloads the fixed ordinary project's current configuration and uses `readTaskSnapshot` exactly once. The SQLite producer reads and detaches the selected complete stored task before this acceptance projection, so other fields of that task can be decoded internally even though the acceptance projector ignores them. The returned chunk is not a bound on acquisition cost. No new authority initialization, mutable Store handle, task mutation, inspection, launch or detail record is introduced.

The existing finite pager tries 900, 450, 225, 112 and 64 raw chunk bytes, taking the first candidate that fits both the 1,792-byte serialized neutral-result budget and a prospective modern JSON-RPC frame of at most 2,048 bytes with the actual unchanged request ID and newline. The same conservative fit applies to legacy clients. Full-document serialization and hashing can repeat while trying these candidates; authority acquisition does not repeat. This is not a largest-page search and can refuse even if a page smaller than 64 bytes could fit. There is no adapter page cache, second authority read to fit, ellipsis, detail spill or automatic operation retry. An irreducibly long RPC ID can exceed the frame budget even for a fixed error and is never rewritten.

| Refusal | Meaning |
| --- | --- |
| `TASK_NOT_FOUND` | The existing authority reader did not find the requested task. |
| `TASKS_STORE_UNAVAILABLE` | SQLite task-authority acquisition failed; this is not evidence of absence. |
| `TASK_ACCEPTANCE_INVALID` | Selected task bindings, revision, acceptance envelope or copied JSON data are invalid. |
| `TASK_ACCEPTANCE_PAGE_INVALID` | The offset is outside the acquired document or is not a complete UTF-8 boundary. |
| `TASK_ACCEPTANCE_SNAPSHOT_MISMATCH` | The supplied token does not match the current serialized document; restart from offset zero. |
| `MCP_OUTPUT_TOO_LARGE` | No candidate can fit the complete result, including a true empty EOF result. |
| `TASK_ACCEPTANCE_UNAVAILABLE` | Other paging or serialization failures prevent returning the content. |

These are fixed local errors without raw exception messages, paths or stored bodies. Existing project/profile refusals retain their meanings. Snapshot matching and byte-boundary checks occur after acquiring the current document; syntactic input and required-token checks occur before that acquisition.

This tool returns stored acceptance content, not a universally redacted metadata view. It does not open referenced artifact bodies, hash evidence, verify or finish a task, change an author-acceptance requirement, authenticate a caller or grant a new permission. Ordinary and caller modes use the same launch-selected project; caller attribution adds no authority and invokes no Game hook. Source-only profiles retain five tools, omit this tool and refuse direct calls before per-call project or storage access. Tokens do not replace current admission, and separate requests do not freeze the authority or authorize repeating an external operation.

Focused cases for this adapter are defined in `test/qualification/task-acceptance-content-mcp.test.mjs`. Their definition is not an execution result or a claim of installed, native or registered-host acceptance.

## Stored task text

Call `shift_tasks_text` with `{"taskId":"task-123"}` to read the complete stored `title` and `nextAction` as UTF-8 JSON pages. This content tool is separate from metadata-only `shift_tasks_show`, the title previews in `shift_tasks_list` and the full acceptance envelope in `shift_tasks_acceptance`; their existing results remain unchanged.

The closed input requires the original `taskId` and accepts only optional `offset` and `snapshot`. The task ID must be a nonblank string of at most 200 JavaScript UTF-16 code units; leading and trailing whitespace are retained. This is the existing API domain, not the narrower CLI 128-character ASCII grammar. An absent offset means zero; a supplied offset must be a nonnegative safe integer. A supplied snapshot must be exactly 64 lowercase hexadecimal characters, including at offset zero. Positive offsets require that snapshot. Explicit undefined, null, unknown fields and invalid values refuse as `MCP_INPUT_INVALID` before per-call project or storage access; malformed protocol arguments may be rejected by the SDK before the handler.

Reassemble the returned chunks in byte-offset order before parsing. The complete document has this shape and field order:

```json
{"schema":"shift.task-text.v1","projectId":"project-id","taskId":"task-123","revision":7,"title":"Stored task title","nextAction":"Stored next action"}
```

The document contains the current stored task revision and both original strings. `title` must be nonblank and at most 10,000 JavaScript UTF-16 code units. `nextAction` may be empty, consist of whitespace or exceed 10,000 code units; this view introduces no length cap for it. Missing, null or non-string `nextAction` is invalid and is never replaced with a fabricated empty value. Whitespace, escapes and other text are retained through JSON serialization and reconstruction. The response excludes acceptance, comments, references, assignments, run data and other task fields.

The projector selects only own data descriptors for `projectId`, `id`, `revision`, `title` and `nextAction` on a plain or null-prototype task record. It checks project/task identity and a positive safe revision before selecting the text. Selected descriptors may be non-enumerable. Unrelated fields, symbols, getters and `toJSON` are not visited by this projection; selected accessors, invalid prototypes or malformed selected values return fixed `TASK_TEXT_INVALID`. Reflective Proxy traps can execute, so this boundary is not a general side-effect sandbox. The existing snapshot reader still acquires and detaches the whole stored task internally.

Pages use the existing envelope:

```json
{"ok":true,"schemaVersion":1,"format":"json","snapshot":"<64 lowercase hex characters>","offset":0,"nextOffset":450,"totalBytes":1530,"chunk":"<a JSON document fragment>"}
```

The example's byte counts are illustrative. `snapshot` is SHA-256 of the complete UTF-8 bytes of `JSON.stringify(document) + '\n'`; it binds the schema, project ID, task ID, revision, title and next action. It is a token for these serialized selected fields, not the original backend encoding, an entire-authority snapshot or a native revision. A change to an unrelated task field alone does not change this document's token.

Continue with the actual returned `nextOffset` and the same `snapshot`, keeping the original task ID:

```json
{"taskId":"task-123","offset":450,"snapshot":"<the exact token returned by the preceding page>"}
```

`offset` and `nextOffset` count UTF-8 bytes in the complete JSON-plus-newline document. An admitted offset must be on a Unicode-scalar boundary and no greater than `totalBytes`. A chunk may contain only a fragment of a JSON string or escape; parse only after reconstruction. `nextOffset:null` marks the end of this document. Requesting the exact EOF offset with a current token can return an empty terminal chunk, which must still fit the output budget. A failed read or an oversized nonempty page never becomes empty success.

Each admitted request, including continuation and EOF, reloads the current fixed ordinary project/kind and reads the selected task from the existing SQLite authority through `readTaskSnapshot`. The producer copies the complete stored task; backend work is not limited to the chosen strings or proportional to the returned chunk. There is no task-store initialization, claim, mutation, launch, inspection, artifact read or detail spill in this route. Current admission is checked again on each page, and a token does not replace it.

Fitting uses the unchanged finite raw-chunk candidates of 900, 450, 225, 112 and 64 bytes, in that order, on the same detached document. It chooses the first candidate whose complete text-result wrapper fits 1,792 serialized UTF-8 bytes and whose prospective modern JSON-RPC frame fits 2,048 bytes with the actual request ID and newline. Legacy calls use the same conservative predicate. Serialization and hashing of the complete document can repeat during fitting; authority acquisition does not. This is not a largest-prefix promise and can refuse when a page smaller than 64 bytes could otherwise fit. No caller budget override, truncation or reread-to-fit is supported. An irreducibly long request ID can exceed the wire budget even for a fixed error and is never rewritten.

| Outcome | Meaning |
| --- | --- |
| `TASK_NOT_FOUND` | The existing authority reader reported that the selected task is absent |
| `TASKS_STORE_UNAVAILABLE` | The configured SQLite authority could not provide the stored task |
| `TASK_TEXT_INVALID` | The selected stored identity, revision or text fields are invalid |
| `TASK_TEXT_PAGE_INVALID` | The requested byte offset is outside the document or not on a complete UTF-8 boundary |
| `TASK_TEXT_SNAPSHOT_MISMATCH` | The supplied token differs from the current selected document; restart from offset zero |
| `MCP_OUTPUT_TOO_LARGE` | No allowed complete page fits the current wrapper and actual-ID budgets |
| `TASK_TEXT_UNAVAILABLE` | A remaining paging or serialization failure prevented a result |

These are fixed errors without raw exception messages, paths, stacks or task bodies. A supplied token is compared with the acquired document even at offset zero. Invalid continuation syntax is rejected before I/O; a stale token or invalid byte boundary is determined after the current document is acquired. No error triggers an automatic retry or a task operation.

Stored title and next-action text are unredacted content. Reading them does not assign the task, authorize execution, verify evidence or permit opening referenced objects. The tool takes no actor, path, policy or project override and invokes no Game hook. It is shared by ordinary and caller modes; source-only profiles retain their five tools. Focused cases are defined in `test/qualification/task-text-content-mcp.test.mjs`; a fixture definition is not an execution result or installed, native or registered-host acceptance.

## Committed request metadata

Call `shift_requests_show` with `{"requestId":"request-123"}` to inspect the metadata of one original committed task request. It is available in ordinary read-only and caller modes. Source-only profiles retain their five tools, omit this tool and refuse it before per-call profile or storage access. The launch-selected project remains fixed. No project, profile, actor, path, attempt or run override is accepted. Caller-mode attribution does not authenticate this read or grant task authority; existing local project-owner controls still apply.

`requestId` is the only field and is required. It must contain a non-whitespace character and be at most 200 JavaScript UTF-16 code units. The original string is used unchanged, including Unicode and surrounding spaces; this is the existing `getRequest` API domain, not the narrower 128-character ASCII identifier grammar of CLI `request show`. Invalid fields and the explicit nonblank/code-unit checks refuse before per-call profile or storage access. Malformed protocol-level arguments may be rejected by the SDK before the handler.

A complete successful response has exactly these fields; the values below are illustrative:

```json
{
  "ok": true,
  "schema": "shift.request-metadata.v1",
  "committed": true,
  "projectId": "example-project",
  "requestId": "request-123",
  "operation": "comment",
  "committedAt": "2026-12-07T20:00:00.000Z",
  "eventSeq": 42,
  "taskId": "task-123",
  "revision": 3
}
```

`committed: true` confirms the saved task-request receipt after a successful read and handle close. `operation` is its original canonical operation; `committedAt` is its original canonical ISO timestamp, including extended-year forms when valid. `eventSeq` and `revision` are positive safe integers from the saved result. `operation` and `taskId` are unchanged nonblank strings of at most 200 JavaScript code units. The selected project, request, operation and task bindings must agree. Creation has a null canonical target and revision 1; other current mutations bind their target to the saved task ID. Malformed or inconsistent selected metadata refuses instead of supplying guessed or null values.

These are historical facts, including the original task revision after any later changes. They do not report current task status, a live process, attempt state, external operation success or fresh workload inspection. This tool does not look up lifecycle attempts, Game result details or unrelated transport sessions. It returns no raw request or result, digest, actor, title, criteria, comments, evidence, artifact paths or run body.

Each admitted call reloads the current ordinary profile and performs one [`getRequest`](store-api.md) read through `openStore({initialize:false})`, then closes the handle. It does not initialize a missing authority, take a task snapshot, mutate a task or restart an operation. The SQLite Store acquires and decodes the saved receipt internally before projection. Omitting private fields from the returned metadata is not a claim of zero internal receipt access or zero I/O.

| Result | Meaning |
| --- | --- |
| `REQUEST_NOT_FOUND` | A successful read and close returned exactly no receipt. This does not authorize restarting an external operation. |
| `REQUESTS_STORE_UNAVAILABLE` | SQLite authority access, receipt decoding or handle close failed. This is not evidence of absence. |
| `REQUEST_METADATA_INVALID` | The acquired receipt has invalid or inconsistent selected metadata or bindings. |
| `MCP_OUTPUT_TOO_LARGE` | The complete selected result cannot fit. No fields are clipped or moved to detail files. |

All these refusals use fixed guidance without raw receipt or driver details. Existing project/profile refusals retain their meanings. The adapter performs no automatic mutation retry; retain the original request ID and reconcile an uncertain operation through its existing recovery contract.

Success retains every selected string and fits both the 1,792-byte neutral tool-result budget and a prospective modern JSON-RPC frame of at most 2,048 bytes, using the actual unchanged RPC correlation ID, nested JSON escaping and newline. The same conservative fit applies to legacy clients. There is no reread-to-fit, paging or detail spill. An irreducibly large RPC ID can exceed the frame budget even for a fixed error; it is never truncated or replaced.

Focused qualification cases for this contract are defined in `test/qualification/request-metadata-mcp.test.mjs`, separately from the default `test/*.test.mjs` discovery. This source-contract description asserts no execution result or installed/native/host acceptance.

## Event history metadata

Call `shift_history` with `{}` for the first historical event page, or filter one task:

```json
{"taskId":"task-123","afterSeq":0,"limit":20}
```

The closed optional arguments are `taskId`, `afterSeq` and `limit`. `taskId` is an unchanged nonblank string of at most 200 JavaScript UTF-16 code units; it uses the existing API domain, not the narrower CLI 128-character ASCII grammar. Omit it for unfiltered history; an explicit null is invalid. `afterSeq` is a nonnegative safe integer, default 0. `limit` is an integer from 1 to 1,000, default 20, and is an upper bound on rows returned by the existing API. Invalid fields, types and code-unit limits refuse before per-call profile or storage access. Malformed protocol envelopes may be rejected by the SDK before the handler.

The result contains exactly `{ok:true,schema:"shift.history-metadata.v1",projectId,taskId,afterSeq,items,nextSeq,hasMore}`. `taskId` is the unchanged filter or null. Each item has exactly `seq`, `taskId`, `action`, `at`, `requestId`, `beforeRevision` and `afterRevision`. For example, these illustrative values describe one historical event:

```json
{
  "ok": true,
  "schema": "shift.history-metadata.v1",
  "projectId": "example-project",
  "taskId": "task-123",
  "afterSeq": 0,
  "items": [{
    "seq": 42,
    "taskId": "task-123",
    "action": "comment",
    "at": "2026-12-07T20:00:00.000Z",
    "requestId": "request-123",
    "beforeRevision": 2,
    "afterRevision": 3
  }],
  "nextSeq": 42,
  "hasMore": true
}
```

Sequence values are positive safe integers in increasing order after the requested cursor. A task-filtered history can have sequence gaps. `beforeRevision` and `afterRevision` are safe integers: before is nonnegative and after is positive and exactly one greater. This includes the initial 0-to-1 pair. `at` retains the original canonical ISO timestamp, including valid extended-year forms. Row `taskId` and `requestId` are unchanged nonblank strings of at most 200 JavaScript UTF-16 code units. Identifiers and `action` remain complete original strings. `action` is a nonblank original string without a 200-code-unit limit or a separate operation enum. An event action need not equal the request operation: for example, a `finish` request records `technical_acceptance`.

Continue with `afterSeq: page.nextSeq` and the same task filter while `hasMore` is true. `nextSeq` is the sequence of the last row actually exposed, not the underlying last acquired row or the old cursor plus a row count. Framing may return fewer complete rows than the requested limit. `hasMore` remains true when the producer reports more events or when any acquired rows were omitted from this response. A valid empty result has `items: []`, `nextSeq` equal to the requested `afterSeq`, and `hasMore: false`. An empty or terminal page does not authorize repeating an external operation. No snapshot token is issued: terminal false describes that acquisition, not a frozen history or proof that no later event can appear.

The API page metadata and every item returned by the existing events API are validated before selecting the largest fitting initial prefix of complete rows, including items that the final response may omit. No partial row or clipped identifier is emitted. A nonempty first row that cannot fit returns fixed `MCP_OUTPUT_TOO_LARGE`; it cannot become an empty success that hides unreturned rows. The complete empty envelope is budget-checked too. Successful envelopes fit both the 1,792-byte neutral tool-result budget and a prospective modern JSON-RPC frame of at most 2,048 bytes, including the actual unchanged correlation ID, nested JSON escaping and newline. The same conservative check applies to legacy clients. An irreducibly long RPC ID can exceed even a fixed error frame and is never rewritten.

The project remains fixed by launch; each call reloads its current ordinary profile and retains existing owner controls. No project, profile, actor, run or path override is accepted. Caller mode shares the same historical read, without using its Game attribution as authentication or a grant. Source-only profiles omit this tool and refuse it before per-call profile or storage access.

An admitted call performs one [`events`](store-api.md) read through `openStore({initialize:false})`, then closes the handle. It neither initializes missing task storage nor changes tasks, receipts, assignments or leases. The SQLite producer acquires event/receipt data before this projection. The requested `limit` bounds returned rows, not all internal reads or acquisition cost. A hidden overfetch sentinel used by the producer for `hasMore` is not a returned item and is not fully validated by this consumer; no extra query is added to inspect it.

| Refusal | Meaning |
| --- | --- |
| `HISTORY_STORE_UNAVAILABLE` | The selected task authority could not provide the event history. Acquisition or handle-close failure is not converted to empty history. |
| `HISTORY_METADATA_INVALID` | The stored event metadata is invalid or inconsistent. Invalid acquired rows refuse even if output fitting would otherwise omit them. |
| `MCP_OUTPUT_TOO_LARGE` | The required complete envelope or first row cannot fit the applicable output budgets. |
| `MCP_INPUT_INVALID` | Tool fields or values reaching the handler do not satisfy the closed input contract. |

Existing project/profile refusals remain unchanged. Only the selected event fields are returned; actor data, other event details, raw receipts, task bodies, comments and evidence are excluded from the output, though the producer may acquire them internally. This is historical metadata, not current task or fleet state, process inspection, lifecycle-attempt recovery or RDC/session lookup. There is no automatic retry, reread-to-fit, detail spill or new CLI behavior.

Focused qualification cases for this contract are defined in `test/qualification/history-metadata-mcp.test.mjs`, separately from the default test discovery. This description asserts no execution result or native/installed/host acceptance.

## Approved command checks

Call `shift_command_check` to inspect an already approved local command without launching it:

```json
{"commandRef":"commands/render.json","resourceId":"render-worker"}
```

`commandRef` is required; `resourceId` is optional. The command reference is the original portable project-relative string, from 1 to 512 UTF-8 bytes. Backslashes, colons, control characters U+0000 through U+001F, DEL, empty path segments, `.` and `..` segments are invalid. The adapter does not trim, normalize or case-fold it; a JSON-schema character limit does not replace the byte check. If present, `resourceId` must match `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`. An explicit null or invalid type is not omission. The closed original argument record and these domains are checked before per-call profile or storage access; malformed protocol arguments can be rejected by the SDK first.

Both ordinary and caller modes use the launch-selected ordinary project and its current approvals. Source-only profiles retain five tools, omit this tool and refuse it before per-call project access. No project, actor, approval, command-content or executable override is accepted. Caller attribution supplies no additional permission.

One call invokes the existing `checkProjectCommand` producer once and returns its complete object. Success retains `kind:"command-preflight"`, `status:"files-verified"`, the project and command digest, resource-binding/input-declaration observations, input file/byte and output file counts, `outputsAbsent:true`, and `startedAt`/`observedAt`. Its scope remains `declared-command-files`; `launchAuthorized`, `reservationCreated`, `taskStateChanged`, `filesFrozen` and `nativeCompatibilityChecked` remain false. An unbound legacy command keeps `resourceBoundByCommand:false`, even when an existing resource is supplied; absent declarations retain the producer's explicit null, false and zero values.

The producer includes the original `commandRef` only when its JSON-encoded string occupies at most 256 UTF-8 bytes. Otherwise it returns `commandRefOmitted:true` alongside the complete `commandDigest`. This existing omission is preserved; the adapter does not further shorten the result or invent a new metadata projection.

This check performs real filesystem reads: it reads the approved profile and command twice, checks executable and working-directory metadata, hashes up to 128 complete declared input files and rechecks their identities, and checks absence of up to 16 declared outputs. It invokes no process, task store or Game provider and creates no reservation, operation or detail file. Observed declared files are not a filesystem freeze, a launch authorization or a runtime/native compatibility check. Approvals and existing path policy are unchanged; there is no automatic retry or replacement approval after a refusal.

The whole text result must fit both the 1,792-byte neutral application budget and the conservative 2,048-byte modern JSON-RPC frame measured with the actual unchanged request ID. An intact result that cannot fit returns `MCP_OUTPUT_TOO_LARGE`, with no paging, detail spill, reread-to-fit or partial success. An irreducibly long request ID can exceed the wire budget even for a fixed error; IDs are not rewritten.

| Refusal | Meaning |
| --- | --- |
| `MCP_INPUT_INVALID` | The tool fields or values do not satisfy the closed input contract. |
| `LAUNCH_NOT_CONFIGURED`, `COMMAND_NOT_APPROVED` | The existing local runner or exact command approval is absent. |
| `COMMAND_APPROVAL_CHANGED`, `COMMAND_CHANGED` | The approval changed during the check, or command bytes no longer match it. |
| `COMMAND_INVALID`, `COMMAND_RESOURCE_INVALID`, `COMMAND_INPUT_INVALID` | The approved command or a declaration is invalid. |
| `COMMAND_RESOURCE_MISMATCH` | The command is bound to a different project resource. |
| `COMMAND_INPUT_NOT_FILE`, `COMMAND_INPUT_MISMATCH`, `COMMAND_INPUT_CHANGED` | A declared input is not a regular file, differs from its pin or changed during the check. |
| `RESULT_PREEXISTS` | A declared output already exists. Preserve it and reconcile the original operation. |
| `COMMAND_CHECK_UNAVAILABLE` | The selected project command files could not be checked; other filesystem, JSON or artifact failures do not expose their raw details. |
| `MCP_OUTPUT_TOO_LARGE` | The complete producer result cannot fit the applicable output budgets. |

These refusals use fixed messages without copying raw exception text, private paths, command arguments or input contents. Existing project/profile errors retain their normal handling. Focused cases are defined in `test/qualification/command-check-mcp.test.mjs`; this source contract asserts no test result, installed availability, registered-host use or native acceptance.

## Deployment observations

Use `shift_deployments` with `{"view":"list"}` to list configured deployment IDs. To inspect one existing configuration, select its exact ID:

```json
{"view":"verify","deploymentId":"release-a"}
```

`view` is required and must be `list`, `show`, `verify` or `compare`; there is no default. `list` forbids a `deploymentId` field. The other three views require it: an original 1-96-character ASCII string matching `[A-Za-z0-9][A-Za-z0-9._-]{0,95}`, with no trimming, normalization or case folding. A colon, null or missing required ID is invalid. The original object is closed, and the view/ID relation is checked before per-call profile or filesystem access. Path, root, manifest, hash, actor, task, offset, limit and approval overrides are not accepted. Malformed protocol arguments may be rejected by the SDK before the handler.

| View | Existing observation and I/O |
| --- | --- |
| `list` | Return the complete sorted set of up to 128 configured IDs. Apart from normal project/profile admission, this is configuration-only: no manifest or selected-tree read. An empty configured set is a valid complete empty list. |
| `show` | Read and validate the complete pinned manifest and confirm it again. Return its selected metadata and full `declaredVersions`, with `filesVerified:false`; installed/source file contents are not hashed. |
| `verify` | Hash the manifest-selected installed files, retain complete match/mismatch/missing counts and the original `firstMismatch`, then recheck file identities and the manifest. The source tree is not read. |
| `compare` | Observe the manifest-selected installed and configured source files against the same complete manifest, retaining both full summaries. Missing source configuration is a fixed refusal. |

Each admitted request invokes exactly one existing public deployment producer: `listDeployments`, `showDeployment` or `verifyDeployment`, with source comparison enabled only for `compare`. The adapter returns the producer's full unchanged value. A completed negative observation has `ok:false` and MCP `isError:true` while retaining all counts, discrepancy and scope fields. It is not replaced by a generic exception. A thrown failure instead uses the fixed `{"ok":false,"error":{"code":"...","message":"..."}}` form. In particular, a manifest-document pin failure is different from an observed mismatch among its selected files.

Verification and comparison retain `coverage:"manifest-files-only"`, `extraFilesChecked:false`, `runtimeObserved:false`, `stableObservation:true` and `atomicSnapshot:false`. Stability checks do not create a filesystem freeze or an atomic snapshot. The manifest is bounded to 16 MiB and 1-100,000 selected rows. Selected files are read completely, with no aggregate file-byte or wall-time bound. No task store, process, provider or Game call is used, and the tool performs no operational write.

The complete result, including a factual negative result, must fit the 1,792-byte neutral application budget and the conservative 2,048-byte modern frame measured with the actual unchanged RPC ID. Otherwise `MCP_OUTPUT_TOO_LARGE` is returned. No rows, counts, versions or mismatch path are clipped; there is no pagination, prefix subset, reread-to-fit, detail spill or retry. A long complete list, version value or `firstMismatch` may therefore refuse honestly. An irreducibly large RPC ID can exceed the wire budget even for a fixed error; the adapter does not rewrite it.

| Fixed exception | Meaning |
| --- | --- |
| `DEPLOYMENT_NOT_CONFIGURED` | The project has no configured deployment with the selected ID. |
| `DEPLOYMENT_PROFILE_INVALID`, `DEPLOYMENT_ROOT_INVALID` | The selected deployment configuration or root is invalid. |
| `DEPLOYMENT_MANIFEST_INVALID`, `DEPLOYMENT_MANIFEST_MISMATCH` | The manifest is invalid or no longer matches its project-pinned digest. |
| `DEPLOYMENT_MEMBER_INVALID`, `DEPLOYMENT_MEMBER_DUPLICATE` | A manifest path is invalid, duplicated or collides with another path. |
| `DEPLOYMENT_CHANGED` | Selected deployment files changed during the observation. |
| `DEPLOYMENT_SOURCE_NOT_CONFIGURED` | The selected deployment has no configured source tree to compare. |
| `DEPLOYMENT_UNAVAILABLE` | The configured deployment could not be inspected; unrecognized failures expose no raw exception diagnostics. |

Invalid tool fields use `MCP_INPUT_INVALID`; normal project/profile errors retain their existing handling. Fixed exceptions do not copy raw messages, stacks or private filesystem paths. Successful and factual-negative observations preserve the producer's declared version values and relative mismatch paths, rather than applying arbitrary text redaction. The consumer adds no absolute root or manifest body to the output.

The launch-selected ordinary project and its current owner configuration remain authoritative in both read-only and caller modes. Caller attribution adds no permission, and the metadata route does not enter the Game adapter. Source-only profiles keep their five tools, omit this tool and refuse it before per-call project access. These observations do not install or prepare a release, bind a source, deliver files, launch an operation or authorize a writer. They establish no runtime/native/platform acceptance, task admission or external-operation retry permission.

Focused cases are defined in `test/qualification/deployment-observations-mcp.test.mjs`. This source description makes no PASS, installed/common-release or registered-host claim; existing integration and delivery ownership remain unchanged.

## Agent Census

Call `shift_agents_census` with an explicitly admitted normalized observation, for example `{"source":"observations/census.json","asOf":"2026-12-07T06:45:00.000Z"}`. The default `view` is `summary`; `page` reads one detail section. This tool reuses the [Agent Census](agent-census.md) producer. It does not collect activity, inspect task authority, import Usage records or infer live sessions or vacant roles. Counts describe the supplied observation and retain its coverage gaps.

The ordinary project stays fixed at launch. Each call reloads current policy and reads the source once through the guarded whole-file reader. The source must already be admitted by `sourceRead`, and its `projectId` must match. No task store, detail file or report cache is used. Source-only profiles do not expose this tool. A source refusal has no stdin or alternate-reader fallback.

`sha256` optionally pins the complete input file. `asOf` comes from the explicit argument or the admitted document; there is no wall-clock default. `timezone` falls back to the document and then UTC. `freshnessMinutes` is an integer from 1 to 60, default 30. Both checksum fields accept lowercase 64-digit hexadecimal values. Project, profile, actor, environment, collector, raw input and Usage options are outside the closed schema.

For `view: "page"`, `section` defaults to `roster`; other sections are `names`, `roles`, `coverage`, `excluded`, `unknownActivity`, `byMachine` and `byWorkstream`. `offset` defaults to zero and must be a nonnegative safe integer. `limitBytes` defaults to 900 and accepts 64–1200. The compact `names` section retains the producer's time zone, named-row metadata, evidence counts and `fullEvidenceSection: "roster"` reference. Any page-only field on a summary request is `CENSUS_PAGE_INVALID`; a positive offset without `snapshot` is `CENSUS_SNAPSHOT_REQUIRED`. Both relations are checked before per-call profile or source access.

Continue with the exact returned `nextOffset` and section `snapshot`, preserving source, as-of, timezone, freshness and section. Stop at null. Offsets count UTF-8 bytes. Chunks can split a large row or identifier; concatenating all chunks reconstructs the complete JSON section. `reportSnapshot` binds the whole report, so a change in another section also invalidates continuation. Input SHA and report/section snapshots have different scopes; current source policy is checked on every call.

The summary remains intact. Pages use the existing finite sizing sequence on the same report, with no source reread while fitting. The adapter measures nested text-result escaping against 1,792 bytes and conservatively measures the modern JSON-RPC frame using the actual request ID against 2,048 bytes. If no candidate fits, `CENSUS_OUTPUT_LIMIT` is returned without dropping counts or creating details. An irreducibly large request ID can exceed the total wire limit even for a fixed error; IDs are never truncated or replaced. These limits do not establish installed or host-connection acceptance.

## Game capabilities

Call `shift_game_capabilities` with `{}` for the complete capability catalogue or, for example, `{"operation":"input"}` for one known operation. The default `view` is `full`; explicit `{"view":"full"}` has the same response shape. `operation` must be one of the names in the declared enum. A known operation can be described even when the project's execution allowlist disables it. A filtered result includes `operationAccess.allowed`. Denial includes a fixed code and a recommended next step. Check `error.next` for profile, configuration and provider failures. This actor-free call inspects metadata; it does not grant permission to execute an operation.

Only ordinary task profiles expose this tool. The launch-selected project is reloaded through the existing Game API with current game policy and ordinary artifact-root checks. No task store is needed. Full view returns the producer's complete `result.value` or a fixed finite refusal. Tool input cannot bind an actor or override the project, profile, provider, configuration or environment.

Capabilities loads the project-selected, SHA-pinned trusted provider, constructs it and calls `describe`. It does not call `parse`, `validate` or `execute`. In Game API diagnostics, `providerCalled: false` means `execute` was not called; import, provider construction and `describe` may already have happened. Those trusted-code steps may have side effects, so read-only metadata is not a sandbox or a zero-I/O promise.

Opt into byte pages when the complete value does not fit one response:

```json
{"view":"page","offset":0,"limitBytes":900}
```

Page view also accepts the same optional `operation` filter. `offset` defaults to zero and must be a nonnegative safe integer. `limitBytes` is an integer from 64 to 900, default 900, and limits the raw UTF-8 chunk bytes. `snapshot`, when supplied, is a lowercase 64-digit SHA-256 value. A page-only field on a full request produces `GAME_CAPABILITIES_PAGE_INVALID`; a positive offset without `snapshot` produces `GAME_CAPABILITIES_SNAPSHOT_REQUIRED`. These relations are checked before per-call project/profile or provider access. Invalid object fields or values remain `MCP_INPUT_INVALID`; malformed protocol-level arguments may be rejected by the SDK before the tool handler.

Each page returns `{ok:true,schemaVersion:1,format:"json",snapshot,offset,nextOffset,totalBytes,chunk}`. Offsets and `totalBytes` count UTF-8 bytes of one complete JSON document plus its final LF. The document is `{projectId,operation,value}`: `operation` is the requested filter or null, and `value` is the unchanged complete public producer value. `snapshot` is the SHA-256 of those exact document bytes, so it binds the project, requested filter and complete value, even when two filters happen to return identical metadata.

Continue with the exact returned `nextOffset` and `snapshot`, retaining `view: "page"` and the same operation filter. Stop when `nextOffset` is null. Chunks are complete Unicode scalars but may be fragments of a JSON string, field or definition; concatenate them in order before parsing the document and using `value`. Do not increment by `limitBytes` or treat an individual chunk as a complete descriptor. A request at `offset: totalBytes` returns an empty terminal chunk; successful nonterminal pages always advance.

Each admitted page request obtains one fresh trusted description and rechecks the current project/provider policy. It does not reuse a cached discovery or call the provider again while fitting the response. After acquisition, an out-of-range or mid-scalar offset produces `GAME_CAPABILITIES_PAGE_INVALID`, and a supplied snapshot that no longer matches produces `GAME_CAPABILITIES_SNAPSHOT_MISMATCH`, including at offset zero. Existing project/provider refusals retain their meanings. A changing descriptor can therefore require restarting from offset zero; pages do not form an atomic multi-call observation.

Page fitting tries the finite raw-byte candidates 900, 450, 225, 112 and 64 against both the requested maximum and the complete response budget. It need not return the largest possible page. The whole value or page envelope is packaged as one text result and measured against 1,792 bytes for the neutral result and 2,048 bytes for a prospective modern JSON-RPC frame using the actual request ID, including newline and nested JSON escaping. The same conservative check applies to legacy clients. An oversized full value or a page for which no candidate fits produces fixed `MCP_OUTPUT_TOO_LARGE`; no fields are dropped, detail files created or discovery retried.

As with the other ID-aware tools, an irreducibly long ID can exceed the wire budget even for a fixed error and is never rewritten. Paging changes no CLI/provider API, profile policy, actor binding or game-operation permission. The ordinary catalogue has twenty-three tools and source-only profiles retain their five tools. This source adapter does not establish installed availability, host registration or native/live-game acceptance.

## Caller-bound OUTBOX metadata

`shift_outbox_list` is available only in [caller mode](mcp-caller-mode.md), for an ordinary project with its existing OUTBOX configuration. This OUTBOX list source cohort has 24 ordinary tools, 64 caller tools and five source-only tools; use the connected server's complete tools/list response for its installed capabilities. Default read-only and source-only instances omit this tool and refuse direct calls before per-call project or OUTBOX access. Passing an actor in a tool request cannot enable it.

Start with `{}`, or `{"after":null,"limit":20}`. The closed object accepts only `after` and `limit`. An omitted `after` or explicit null starts the live listing; otherwise use the complete original message ID returned as a cursor. Its form is `om-` followed by 16 lowercase hexadecimal characters, a hyphen, a lowercase hexadecimal UUID in 8-4-4-4-12 form, a hyphen and 64 lowercase hexadecimal characters. Do not add a file extension or normalize it. The default `limit` is 20; an explicit value must be a safe integer from 1 to 100. An own undefined value is invalid. Actor, recipient, directory, owner IDs, project, policy, snapshot, time and arbitrary path overrides are not accepted. Invalid object fields or values produce `MCP_INPUT_INVALID` before per-call project or OUTBOX I/O; malformed protocol arguments may be rejected by the SDK earlier.

The existing producer uses the launch actor and the current project configuration. A sender sees its own generated-message namespace; configured `ownerSessionIds` can enable the producer's broader view for that project. The current owner list is reloaded on each request, while the launch actor remains fixed. UUIDs and names are attribution and application filtering, not authentication or a new permission. Project and sender namespace checks precede opening eligible records; filters do not grant access to another namespace. Existing recipient, record schema, intent and timestamp validation remain in force.

The complete existing result has `ok`, `kind:"outbox-list"`, `scope`, `coverage`, `snapshot:false`, `legacy`, `complete`, `items`, `nextAfter` and `hasMore`. Each complete row retains `messageId`, `createdAt`, `senderId`, `senderNamePreview`, `titlePreview` and any producer-supplied `senderNameShortened` or `titleShortened` flags. The adapter adds no message body, path, request ID/digest or transport location. Preview shortening remains the producer's behavior; selected text is not covered by a guarantee of redacting arbitrary content.

The requested limit is an upper bound. The adapter first tries the complete acquired result. If framing requires fewer rows, it returns a prefix of whole rows from that same result, retaining all header and legacy fields unchanged. `hasMore` is true if the producer reports more or the adapter omits acquired rows. When it is true, `nextAfter` is the last actually exposed message ID; otherwise it is null. Build the next arguments as `{after:page.nextAfter,limit:20}` only when `page.hasMore` is true. The `complete` field describes the producer's generated-message coverage and may be true together with `hasMore:true`; it is not proof that the entire listing arrived in this page.

Each request invokes the existing `listOutbox` producer once on the current profile. Eligible bounded full message records are read internally to obtain previews, and a final nonfitting candidate may also be read. The producer reads the whole directory listing before enforcing its 10,000-entry ceiling. Returned rows therefore do not bound scan cost, internal reads or elapsed time, and there is no promise of exactly one open per exposed row. Continuations use live lexical order, not a snapshot token or an atomic multi-page view.

The complete text result must fit both the 1,792-byte serialized neutral-result limit and the conservative 2,048-byte modern JSON-RPC frame limit with the actual request ID and newline. This also applies to a true empty page. A nonempty acquired page must expose at least one whole row or return fixed `MCP_OUTPUT_TOO_LARGE`; it cannot become a false empty success. Fitting never calls the producer again, clips an ID, changes preview text, writes details or retries an operation. An irreducibly long request ID can exceed even a fixed error frame, so the existing conditional wire-limit qualification remains.

Configuration, namespace, record and scan failures retain fixed OUTBOX refusals such as `OUTBOX_NOT_CONFIGURED`, `OUTBOX_PROFILE_INVALID`, `OUTBOX_ACCESS_DENIED`, `OUTBOX_MESSAGE_INVALID`, `OUTBOX_MESSAGE_CHANGED`, `OUTBOX_SCAN_LIMIT` and the producer's `OUTBOX_OUTPUT_TOO_LARGE`. Existing path-confinement refusals remain fixed. Other acquisition failures become `OUTBOX_READ_UNAVAILABLE`, without raw messages, details or paths. A failure is never reported as an empty page; current-profile admission errors retain their existing handling.

This route does not invoke a store, doctor, inspector, Game command, detail writer, send or message-body tool. Loading the ordinary profile still performs its existing structural path metadata checks; this is not zero I/O. The listing is not delivery, read or acceptance evidence and grants no resend permission. The tool returns generated-message metadata from the configured namespace; legacy Markdown bodies are not opened. The contribution establishes no actual OUTBOX/profile adoption, native execution or installed/host availability. Focused cases are defined in `test/qualification/outbox-list-metadata-mcp.test.mjs`; that definition alone is not PASS evidence.

## Caller-bound OUTBOX content

`shift_outbox_show` is available only in [caller mode](mcp-caller-mode.md), for an ordinary project with its existing OUTBOX configuration. It reads one generated message admitted for the fixed launch actor under the current project policy. This OUTBOX show source cohort has 24 ordinary tools, 64 caller tools and five source-only tools; use the connected server's complete tools/list response for its installed capabilities. Default read-only and source-only instances omit this tool and refuse direct calls before per-call project or OUTBOX access.

The closed request requires `messageId`, using a complete original lowercase 121-character generated ID, such as one returned by `shift_outbox_list`. Optional fields are `offset`, `snapshot` and `sha256`; there is no trimming, coercion or file-extension form. An omitted offset means zero. A supplied offset must be a safe nonnegative integer counting UTF-8 bytes from the start of the stored file. Supplied snapshot and content hash must be complete lowercase 64-hex strings. A positive offset requires the snapshot, including when requesting the exact EOF position. Own undefined values are invalid.

For example, use an actual admitted row's ID for the initial request and the exact returned cursor and integrity fields for continuation:

```js
const firstArguments = { messageId: row.messageId };
// Only when page.nextOffset !== null:
const nextArguments = {
  messageId: page.messageId,
  offset: page.nextOffset,
  snapshot: page.snapshot,
  sha256: page.sha256
};
```

A content hash may also be supplied with offset zero to require known bytes. Tool arguments cannot supply actor, project, directory, recipient, owner IDs, path, time or `maxOutputBytes`. Malformed, missing or extra original fields, including a missing snapshot at positive offset, produce `MCP_INPUT_INVALID` before per-call profile or OUTBOX I/O. Malformed protocol-level arguments may instead be rejected by the SDK before the tool handler.

The complete result retains `ok`, `kind:"outbox-message-page"`, `messageId`, `offset`, `nextOffset`, `totalBytes`, `sha256`, `snapshot` and `chunk`. The chunk is a fragment of the entire raw stored UTF-8 JSON record, including its message text and other record fields. It preserves a leading BOM, whitespace and final newline when present. The tool neither extracts `message.text`, reserializes the parsed record nor redacts or normalizes its bytes. This differs from List's metadata-only return.

A page can end inside a JSON token or property, while never splitting a UTF-8 character. Reconstruct the exact file by concatenating chunks in returned offset order; do not parse individual fragments or normalize them. The accumulated UTF-8 byte length must equal `totalBytes`, and the full byte hash can be compared with `sha256`. Retain those original bytes, including any BOM or whitespace, when checking the hash before parsing a separate view. `nextOffset:null` marks the acquired message's EOF. An explicit request at `offset === totalBytes` returns an empty chunk only if the complete EOF envelope fits; an empty chunk is not a substitute for an unreturned nonterminal character.

After input validation, every request reloads the selected ordinary profile and its current OUTBOX configuration. The fixed actor remains the launch identity, while current configured owner membership determines whether another sender's generated message is visible. Namespace checks precede opening the body. Recipient, schema, intent, timestamp and path/file identity checks remain in the existing producer. A prior page, message ID, snapshot or matching hash does not bypass these checks. Owner revocation or changed recipient/project/kind policy can therefore refuse a continuation. Caller UUID/name are attribution and application filtering, not authentication or an additional grant.

After input and profile validation, the adapter calls the unchanged `showOutbox` producer once with its internal `maxOutputBytes:2048` setting. For an eligible message, the producer acquires and validates the bounded full record even for a short page or a true EOF request. I/O cost is not proportional to the exposed chunk; profile loading also retains its existing structural path metadata checks. The content SHA covers exact raw file bytes. The snapshot additionally binds project, message ID, configured root identity and file identity; replacement with identical bytes can still invalidate it. Valid but stale snapshot/hash values produce `OUTBOX_MESSAGE_CHANGED` after acquisition, while out-of-range or non-boundary offsets produce `OUTBOX_OFFSET_INVALID`. A supplied hash is checked on the first page too.

The adapter first tries the complete producer page under both the 1,792-byte serialized neutral-result limit and the conservative 2,048-byte modern JSON-RPC frame limit with the actual request ID and newline. A terminal full page is tried before adding any numeric continuation. If needed, it takes the largest fitting nonempty proper Unicode-scalar prefix of that same acquired chunk. It preserves every other field and computes `nextOffset = offset + Buffer.byteLength(prefix, 'utf8')`; every proper prefix continues, even when the original candidate reached EOF. This is a byte/character boundary, not a line, JSON-property or grapheme boundary.

Fitting performs no second producer call, file reread, serialization of the record, detail spill or operational retry. A nonterminal page that cannot expose one complete scalar returns fixed `MCP_OUTPUT_TOO_LARGE`; a true empty EOF page must also pass the full envelope checks. The producer's own `OUTBOX_OUTPUT_TOO_LARGE` remains a distinct fixed refusal. Very large RPC IDs can exceed even a fixed error frame, so the existing finite-ID wire-limit qualification remains conditional.

Configuration, namespace, malformed-record and path failures retain fixed OUTBOX refusals. Only producer acquisition uses the local fixed error map; unknown or foreign diagnostics become `OUTBOX_READ_UNAVAILABLE` without copying raw error messages, details, stacks or paths. Input, current-profile and MCP-budget failures retain their existing handling. A refusal is not content, EOF or proof of a missing message.

The route invokes no task store, Game command, inspector, send/resend, delivery or read-acknowledgement operation. Returning content does not prove recipient reading or acceptance. It opens the selected generated JSON message within the current configured namespace; legacy Markdown bodies are not opened. The source contribution does not establish installed or host availability or actual common-profile adoption. Focused cases are defined in `test/qualification/outbox-show-content-mcp.test.mjs`; their presence is not execution evidence.

## Fixed project, current policy

At launch, Shift records the canonical project root, its directory identity, project ID and normalized profile kind. Each operation reloads the current profile from that same project and rechecks the selected identity. The pinned kind is checked inside the loader before task storage or artifact resolution. A replaced project directory, changed project ID or changed profile kind requires a deliberate restart against the intended project.

Legitimate profile edits, including atomic profile-file replacement, take effect without restarting the server. Current source exclusions and revocation are enforced on the next call; the adapter does not invent an immutable startup permission ceiling. Source continuation tokens already bind the relevant source policy and refuse stale continuation after a change. Doctor can still report independently malformed optional capabilities.

The local operating-system account and project filesystem owner remain the authority. Stdio is a local process connection, not a remote authentication layer. Preserve the existing profile and its normal owner controls; do not create a replacement project or alter access policy to overcome a refusal.

## Exact output and continuation

A tool returns one text content block containing JSON. It does not duplicate that payload into `structuredContent`. The adapter allows at most 1,792 UTF-8 bytes for the serialized neutral tool-result object, including content escaping, error markers and the final newline. The reserved 256 bytes accommodate the pinned SDK's normal result metadata; qualification measures actual result bodies in both protocol eras against 2,048 bytes.

JSON-RPC envelopes and the client's correlation ID are separate transport overhead. An arbitrary client-supplied ID can itself be long, so this is not a universal 2,048-byte limit on every wire frame. SDK-owned negotiation or malformed-protocol errors are also outside Shift's application-result formatting contract. The official transport bounds an incoming message at 64 KiB.

For `shift_tasks_list`, page fitting additionally measures a prospective full JSON-RPC result with the actual request ID and the pinned SDK's modern result metadata, including the newline, against 2,048 bytes. This conservative check also applies to legacy clients. It retains the 1,792-byte neutral-result cap and shortens only the delivered row prefix or title preview. An indivisible identifier or required metadata that cannot fit produces the fixed `MCP_OUTPUT_TOO_LARGE` refusal. An arbitrarily long client ID can make even a fixed error frame exceed 2,048 bytes; the adapter does not change that ID, impose a new transport admission rule or promise a universal wire limit.

MCP pages can contain less text, fewer entries or fewer matches than the CLI's pages because the content block adds escaping and framing. Text is split only at Unicode scalar boundaries. Filenames, match spans and continuation values stay complete. For source reading and listing, the returned `nextOffset` reflects exactly the delivered UTF-8 bytes or entries; use that value rather than a fixed page size. Content hashes, snapshots and totals retain their core meanings. Following all read/list pages reconstructs the original source or complete permitted listing. A minimum item that cannot fit produces `MCP_OUTPUT_TOO_LARGE`, never a clipped item or silently missing source bytes.

Optional source-list `countBefore` uses a valid UTC timestamp with seconds and optional three-digit milliseconds, ending in `Z`. `countExtensions` is an array of one to 16 case-insensitively unique extensions, each a dot plus one to 16 ASCII letters or digits; it requires `countBefore`. Repeat the count options on continuation. The aggregate covers every permitted regular file in the directory scan, retains `atomic: false`, and survives MCP page shortening unchanged. Names are not filtered by these options. See [source listing](source-list.md#optional-age-counts) for strict age comparison, fields, snapshot changes and the distinction from cleanup eligibility.

For literal search, `nextOffset` is the first unreturned match's start. If MCP trims a native page, it resumes at the first removed span, including overlapping matches. Keep the query-bound `snapshot` for find continuation; use the separate `sourceSnapshot` when opening a hit with `shift_source_read`. The literal is at most 1,024 UTF-8 bytes, exact and untrimmed; results contain spans without snippets or a literal echo. See [source find](source-find.md) for byte positions, full-file screening and examples.

For recursive path lookup, `totalEntries` counts all matching descendant paths after the complete bounded permitted scan. Start at offset zero, then continue with the returned `nextOffset` and `snapshot`, repeating the directory and exact literal. MCP shortens only the entry page; paths, totals and snapshot stay complete. The literal is at most 1,024 UTF-8 bytes and is not echoed. Source roots, exclusions and symlink guards apply throughout the walk, with whole-operation refusal if a traversal bound prevents completion. See [source paths](source-paths.md) for matching, fixed bounds and metadata-change behavior.

## Errors and process lifetime

Shift-generated tool errors contain stable codes and fixed guidance. They do not echo rejected paths, argument values, private profile fields, filesystem exception text or stacks. SDK-owned malformed MCP envelopes may contain protocol validation or negotiation information supplied by the client; the adapter does not replace the SDK parser or pretend that callback error handling sanitizes all protocol behavior.

For two source refusals, the error can include an optional `details` object containing one finite diagnostic string:

| Error code | Only permitted detail | Values |
| --- | --- | --- |
| `SOURCE_READ_PATH_DENIED` | `reason` | `private-metadata`, `credential-filename`, `configured-deny` |
| `SOURCE_READ_CREDENTIAL_CONTENT` | `rule` | `pem-private-key`, `github-token`, `openai-token`, `anthropic-token`, `slack-token`, `aws-access-key-id` |

For example, an explicit source exclusion can return this JSON inside the ordinary error text block:

```json
{
  "ok": false,
  "error": {
    "code": "SOURCE_READ_PATH_DENIED",
    "message": "This private or excluded path is outside the source view.",
    "details": { "reason": "configured-deny" }
  }
}
```

A reason distinguishes the source policy check that refused the path. A rule names the signature family that matched during whole-file screening; it does not establish whether a credential works. These identifiers contain no matched value, position, source excerpt, filename or rejected path. Source reading and literal source search share the native refusals above.

Only an own data string with the exact code/field/value pairing is projected into a fresh object. Missing, malformed, unknown, inherited, accessor or mismatched metadata is omitted, as are all additional native detail fields; metadata inspection failures also omit the detail. Every other error retains its fixed code/message pair. Source listing and recursive path lookup retain their existing `SOURCE_LIST_PATH_DENIED` and `SOURCE_PATHS_PATH_DENIED` responses and aggregate exclusions. The same normal result-budget check applies after projection, and source admission is unchanged.

The dedicated executable imports the adapter dynamically inside its startup error boundary. A missing dependency or invalid startup selection produces a small fixed stderr error instead of Node's absolute-path stack. In normal server mode, stdout is reserved for MCP; the standalone `--check` mode emits its diagnostic JSON instead. No dependency is downloaded automatically during startup. The SDK owns negotiation, message framing and connection shutdown. Close the client's standard-input pipe to end this stdio connection; the adapter has no background schedule.

## Dependencies and packaging

The source pins `@modelcontextprotocol/server` to 2.4.0 and uses `@modelcontextprotocol/client` 2.4.0 only for development tests. The Node >=24 project baseline remains unchanged. The ordinary CLI does not import MCP modules.

From the source checkout, install the locked dependencies without lifecycle scripts, then run the focused transport tests:

```text
npm ci --ignore-scripts --no-audit --no-fund
npm run test:mcp
node --test test/mcp-runtime-check.test.mjs
```

The package declares the server as a bundled runtime dependency. A release must include that dependency graph, not just the tracked JavaScript files. Build a package with `npm pack --ignore-scripts`, extract it into a separate directory without the development checkout's module resolution, run the extracted MCP executable with `--check`, and verify ordinary client connection and CLI startup there. The SDK client is a test dependency, not a required installed client service. Existing SQLite and task-operation release qualification remains separate.

The implementation uses the official public `Server`, `fromJsonSchema`, `StdioServerTransport` and `serveStdio` interfaces. `serveStdio` selects the supported protocol era; direct legacy transport wiring alone does not establish support for modern clients. See the [official SDK releases](https://github.com/modelcontextprotocol/typescript-sdk/releases) and [protocol migration guidance](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/migration/support-2026-07-28.md). The lockfile and package integrity records identify the actual dependency bytes used for a source candidate.


## Find tasks by known text or run ID

`shift_tasks_list` accepts optional `state`, `role`, `resource`, `literal` (case-sensitive complete ID/title substring) and `runId` (exact current or retained historical run ID). All filters combine with AND. State is one of `open`, `in_progress`, `waiting`, `blocked`, `awaiting_author`, `completed` or `cancelled`; role and resource match exact task fields. Role IDs are nonblank and at most 200 UTF-16 units without surrounding whitespace. Resource IDs contain 1–128 ASCII letters, digits, dots, underscores, colons or hyphens, beginning with a letter or digit. Repeat the same filters with `nextOffset` as `offset` and the returned `snapshotId`. A changed filter or authority invalidates continuation. Filtered totals/counts cover matches; `sourceTotal` covers the full authority and `filters` names the applied filters without echoing their values. Run-filtered rows distinguish `current`, `history` and `current-and-history` in `runMatch`. Literal and run inputs are nonblank well-formed strings of at most 200 UTF-8 bytes without control characters. All filters are validated before project/storage I/O. Matching does not inspect arbitrary card fields, mutate state or start/inspect any process; follow a returned ID through the existing task/detail route before action.
