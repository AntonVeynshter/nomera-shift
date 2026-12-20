# Caller-bound mode in the existing MCP entry

The existing `bin/nomera-shift-mcp.mjs` executable supports an explicit caller mode for native task operations and verification, Game execution/details, OUTBOX reads and Delivery. These tools share the identity fixed by the admitted launcher. Default launch remains read-only. Source publication, a qualified common package, installation selection and a registered client's actual tool use are separate results.

Test paths in this guide refer to the full source tree. The npm package includes only the three workload helpers under test/fixtures/handoff/.


## Explicit project initialization

Select an existing directory and the initialization mode at server launch:

```text
node /qualified/package/bin/nomera-shift-mcp.mjs --project /new-project --initialize task
node /qualified/package/bin/nomera-shift-mcp.mjs --project /new-source-view --initialize source-only
```

This mode takes no agent flags. Starting the server and listing tools do not
initialize the directory. Each server exposes just its selected tool:

| Launch mode | Tool | Optional arguments | Native effect |
| --- | --- | --- | --- |
| `task` | `shift_init` | `id`, `artifactRoot`, `runnerModule`, `team` (only `standard`) | Creates the profile and initializes its SQLite task authority |
| `source-only` | `shift_init_source_only` | `id` | Creates only the source-only profile; source access remains unconfigured |

The directory and mode cannot be changed by tool arguments. Both tools call the
same initialization sequence as CLI, with the original request context. Native
existing-namespace rules apply: ordinary init may reuse an ordinary empty
`.nomera-shift` directory; source-only init refuses any existing `.nomera-shift` entry.
An existing profile is never replaced, and a repeated successful init is refused
rather than represented as a task-request replay.

After success, restart normally to use the project's tools. The initialization
server keeps its single-tool catalogue. If a later phase fails, `initialization`
reports the known published profile and whether storage is `not-started`,
`unconfirmed` or `initialized`. Inspect that same directory before another
initialization attempt; the error response does not write details or retry.

## Launch selection

The launch example below uses an existing project and a qualified package. Its paths and identity values are placeholders; this source offer does not establish an installed entry or an actual client's launch configuration:

```text
node /qualified/package/bin/nomera-shift-mcp.mjs --project /project --agent-id OWN_SESSION_UUID --agent OWN_CALLSIGN
```

Both agent flags are required to select caller mode. With neither flag, the same command starts the existing read-only mode. There is no environment, task-holder, request-ID or project-profile fallback for caller identity. Duplicate flags, unknown options, missing values, partial identity and malformed identity refuse before importing the SDK/server or loading a project. `--project=PATH` and other equals forms are not part of this grammar. Values beginning with `--` are ambiguous flag tokens and are refused.

The UUID uses the existing case-insensitive hexadecimal 8-4-4-4-12 shape; no new UUID-version or variant restriction is imposed. The name must contain a non-whitespace character and be at most 200 JavaScript UTF-16 code units. The original name string, including surrounding spaces, is preserved; the UUID is copied and lowercased. The parser freezes a fresh options object and actor. The adapter independently copies and freezes the actor again. This startup domain is not a UTF-8 byte limit or Unicode normalization operation. Existing read-only JSON schemas retain their own published domains.

Identity is attribution supplied by the admitted launcher, not operating-system authentication. Requests cannot change it. The Game API retains current project policy, provider pin, operation allowlist, typed input and native ownership checks. Provider `agentName` is not overwritten with the attribution name. A request's optional `input.agentId` must match the fixed caller.

| Launch/profile selection | Catalogue |
| --- | --- |
| Ordinary task profile, no actor flags | 24 observational tools, including `shift_tasks_show`, `shift_requests_show`, `shift_history`, `shift_command_check`, `shift_deployments`, `shift_tasks_next`, `shift_tasks_acceptance`, `shift_tasks_text` and `shift_details_show` |
| Ordinary task profile, both actor flags | Includes `shift_brief`, `shift_changes`, `shift_blockers` and permitted writes |
| Source-only profile, with or without valid actor flags | The same five source/doctor tools; no Game adapter is constructed |
| Exactly `--check` | Runtime diagnostic only; no project or transport |

The RPC fixtures preserve legal 512-byte IDs and reject over-cap IDs. Command-check exercises real frame overflow on quote-capable filesystems. Windows rejects that filename. Its legal filename succeeds, and a separate controlled producer tests the dispatcher's refusal in both protocol modes. Native end-to-end overflow on Windows remains unverified.

Use the connected server's complete `tools/list` response for live input schemas and annotations, following `nextCursor` until it is absent. For [hybrid memory](hybrid.md#commands-and-transport), launch an ordinary task profile with both actor flags and `SHIFT_EXTENSIONS=1`. Reconnect and look for `shift_knowledge`. The optional tools also include `shift_ai`, `shift_handoff` and `shift_directive`. Leave `SHIFT_WORKER_ADMIN` unset for ordinary sessions. The default read-only connection does not advertise these extensions.

Use `--check` to test runtime imports. Verify the actual tool list in a connected client.

Both ordinary and caller modes expose [committed request metadata](mcp-readonly.md#committed-request-metadata) through `shift_requests_show` and [event history metadata](mcp-readonly.md#event-history-metadata) through `shift_history`. Each uses the launch-selected project without taking an actor argument or invoking the Game adapter. Request lookup retains the original request ID; history returns complete selected rows and the last exposed sequence cursor, with no snapshot token. These historical task-authority views are separate from Game result details or lifecycle attempts. Fixed caller attribution does not authenticate either read or grant task authority.

Both modes also expose [approved command checks](mcp-readonly.md#approved-command-checks) through `shift_command_check`. It uses the existing producer and current project approvals, performs real declared-file reads and returns its complete observations without entering Game, launching a process or granting execution authority. Its portable command reference and optional resource ID retain their existing domains; the complete result uses the actual request-ID output budget.

[Deployment observations](mcp-readonly.md#deployment-observations) are also shared through `shift_deployments`: choose `list`, `show`, `verify` or `compare` with the declared ID relation. The existing producer reads current configuration and, where selected, complete manifest/file data. Full factual mismatch observations remain distinguishable from fixed exceptions; neither grants installation, delivery, launch or writer authority, and no Game hook is called.

[Advisory task selection](mcp-readonly.md#advisory-task-selection) uses `shift_tasks_next` with optional `role`, `resource` and `skip`. Bound mode uses the launch identity and follows [personal recommendations](agent-guide.md#personal-recommendations). Unbound mode selects unassigned work. Neither route changes an assignment or calls Game. Source-only profiles retain five tools.

[Stored task acceptance content](mcp-readonly.md#stored-task-acceptance-content) is shared through `shift_tasks_acceptance`. It is separate from metadata-only `shift_tasks_show`: required original `taskId` and optional byte `offset`/`snapshot` return pages of a complete JSON-plus-newline document containing the current task revision and full stored acceptance envelope, including valid extension fields. Positive offsets require the token before per-call I/O. Every admitted page, including EOF, acquires one existing whole-authority snapshot; output fitting can repeat serialization, not acquisition. The finite page candidates and actual-request-ID budgets can refuse without truncating data or creating detail records. This reads no referenced artifact, performs no verification or task mutation, and confers no author approval, authentication or new authority. The fixed caller is not forwarded as a new task permission or Game operation; source-only profiles remain at five tools.

[Stored task text](mcp-readonly.md#stored-task-text) is shared through `shift_tasks_text`. Required original `taskId` and optional byte `offset`/`snapshot` return the complete stored title and next action in a JSON-plus-newline document bound to project, task and revision. The title retains its 10,000-UTF-16-unit domain; next action may be empty, whitespace or longer and is never fabricated when missing. Each admitted page, including EOF, acquires one existing whole-authority snapshot. The finite page candidates can repeat serialization and hashing without another acquisition, and the complete result must fit the neutral and actual-request-ID budgets. This is unredacted content, not an assignment, execution approval, evidence check or permission to open referenced objects. It does not change TaskShow metadata or Acceptance content, forward the caller as a task permission or invoke Game. Source-only profiles retain five tools.

## Caller-bound native task operations

Use the launch command above to expose the native task operations advertised by the selected release. They take direct closed input objects, without the Game `{operation,input}` wrapper. The task handlers and `shift_tasks_verify` use the same fixed launch actor as Game, OUTBOX and Delivery; a tool call cannot replace it. Default read-only and source-only modes do not expose these operations.

Native task mutations use the existing project Store and its applicable authorization, ownership, revision and assignment checks. Catalogue presence grants no task authority and does not initialize a missing Store. Retain the original mutation `requestId` and supplied fences; a historical receipt replay does not grant a new assignment or permission to launch. After an uncertain response, reconcile that request and task through the supported inspection interfaces before deciding what to do next.

`shift_tasks_release` uses the same final-generation recovery as `task release`. A configured coordinator acting under their own grant can explicitly release a named, expired assignment at `Number.MAX_SAFE_INTEGER - 1` on an active task with a pending run. The server inspects that run and requires verified completion or failure. Clients cannot supply a result. The original request and fences replay without another inspection.

`shift_tasks_renew` additionally requires `renewalNumber`, the nonnegative safe integer originally observed on the assignment. The CLI equivalent is `--renewal-number N`. Keep this value with the original request ID, assignment ID/generation, revision and input; never refresh it when retrying a lost reply. An absent legacy field remains absent and is not a zero default. Assigned-task metadata preserves the stored number and expiry when present. Retain the service's committed number and expiry for reconciliation; a newer task observation is not the historical result.

`shift_tasks_verify` performs the stored task criterion's verification and returns its verification reference on success. It does not finish the task or record a Store mutation receipt. Repeating this call performs another verification, not receipt replay. Task completion through `shift_tasks_finish` is a separate native mutation with its own current policy and task/assignment checks.

## Caller-bound OUTBOX send

`shift_outbox_send` is available for a task profile in caller mode. Its closed input is `{title,text,requestId}`. The title and text must be nonblank and fit 512 and 32768 UTF-8 bytes respectively. Choose a stable request ID matching `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}` and retain it before calling. The selected project and fixed launch actor determine attribution; the current profile determines the OUTBOX directory and recipient.

The adapter delegates once to the same `sendOutbox` service used by `nomera-shift outbox send`. An identical request under the same sender returns the existing immutable message with `replayed:true`; changing its intent returns `REQUEST_ID_CONFLICT`. A successful receipt describes local file publication (`written:true`, `delivery:"local-file"`), not recipient acknowledgement.

On `OUTBOX_PUBLICATION_UNKNOWN`, retain the top-level `requestId`, `messageId` and `mayHavePublished` fields, then reconcile that same request in the original configured OUTBOX. Do not generate a replacement request. A later scope or response failure preserves an already returned publication receipt alongside the error. The route admits its recovery envelope before dispatch and bounds complete MCP frames, including the actual RPC ID. It creates no task database or task detail and is absent from read-only and source-only mode.

The default test suite includes `test/outbox-send-mcp.test.mjs`, covering both SDK protocol eras, CLI replay, UTF-8 limits and publication recovery.

## Caller-bound role-policy update

`shift_roles_policy_update` accepts the closed input `{requestId,expectedPolicyRevision,delta}`. Retain the complete original delta object, observed revision and stable request ID. The request ID is a nonblank string of at most 200 UTF-16 units; the revision is an explicitly supplied positive safe integer or `null` for unknown. Native receipt-first processing preserves the original intent and validates fresh domain changes. An identical replay uses the same request, revision and delta; a different intent under that request remains a native conflict. Fresh partial updates require an existing policy header.

The fixed launch actor is attribution. Fresh changes require an actual live held role from the selected profile's `policy.rolePolicyAuthorityRoleIds` in the same native project view; no supplied UUID, role label or caller identity alone grants it. See [project role configuration](roles-bootstrap.md#project-configuration) for explicit lists and migration of existing profiles; an omitted or empty list grants no fresh authority. Canonical receipts are checked before a refusal based on current authority configuration, including a malformed field. The adapter reuses the native policy normalizer and caller with one original operation context through profile selection, Store and detail publication. It invokes one native update and closes the acquired Store once.

A fitting result returns the complete native policy receipt. A larger result uses the real native immutable detail writer; read its returned `details:` reference through the existing CLI detail route for the same project. The bounded reply retains whole project/request IDs, policy revision, event sequence, role count and actual replay/commit facts. Later scope, output or close failure preserves an already observed committed result and its supported error/cause fields; an expired deadline does not relabel that known result as an absent effect. Keep the original request for reconciliation. Complete MCP frames include the actual RPC ID.

The shared carrier also exposes shift_roles_policy_seed with closed requestId and explicit null expectedPolicyRevision, and shift_roles_create/shift_roles_update with closed requestId, explicit nullable expectedPolicyRevision and complete role. These descriptors use the same native receipt-first caller and original operation context. Create and update are native full-definition upserts; no missing field is filled in by MCP. The existing policy must be seeded for these upserts. Exact requests retain the native historical receipt. `shift_roles_retire` accepts only `{requestId, expectedPolicyRevision, roleId}` and uses the same native held-role authority and receipt-first path. Supply `expectedPolicyRevision` explicitly as a positive safe integer or `null`; retain the same `requestId` and complete input for replay. Ordinary read-only and source-only catalogues remain at 24 and five.

## Caller-bound OUTBOX listing

Caller mode also exposes `shift_outbox_list`, a read-only tool over the project's existing generated OUTBOX namespace. Start with `{}` or `{"after":null,"limit":20}`; continue using the actual returned `nextAfter` only while `hasMore` is true. The closed input accepts only a nullable complete message cursor and an integer limit from 1 to 100. No tool-call actor, directory, recipient or owner override is accepted.

The fixed launch actor selects the sender view; the current project's configured owner list can admit the producer's broader project view. This is application filtering and attribution, not authentication or a new grant. Eligible full records are read internally for metadata previews, but no message body is returned. The page remains live, with `snapshot:false`, and `complete` describes generated-message coverage rather than delivery or a frozen listing.

The full [OUTBOX metadata contract](mcp-readonly.md#caller-bound-outbox-metadata) specifies unchanged preview/header fields, whole-row prefix fitting, truthful cursor continuation and fixed refusals under the neutral and actual-request-ID budgets. The route calls no Game hook and does not send, accept, resend or expose arbitrary files. It is absent from the default read-only and source-only catalogues. New focused cases are defined in `test/qualification/outbox-list-metadata-mcp.test.mjs`.

## Caller-bound OUTBOX content

`shift_outbox_show` reads a generated message under the same fixed launch identity and current OUTBOX admission. Supply its complete original `messageId`; the optional fields are byte `offset`, `snapshot` and `sha256`. A positive offset requires a syntactically valid snapshot before per-call I/O; its match is checked during acquisition. Continue only with the actual returned `nextOffset`, snapshot and hash, until `nextOffset` is null.

The result pages the entire raw stored UTF-8 JSON record, including message text and other record fields, with BOM, whitespace and final newline preserved when present. It is content access; `shift_outbox_list` continues to return metadata only. Reconstruct chunks in byte-offset order before parsing, and hash the original reconstructed bytes.

Current owner membership, recipient configuration, namespace and file identity are checked on every page. Prior tokens do not replace admission. One existing producer invocation acquires the bounded full record; output fitting uses only that acquired page, first trying the whole result and then a nonempty proper Unicode-scalar prefix. It preserves integrity fields and computes the continuation from actual UTF-8 bytes. A true empty EOF response also needs to fit; a failed read or oversized first scalar is never an empty success.

The [full content contract](mcp-readonly.md#caller-bound-outbox-content) defines closed inputs, unchanged page fields, fixed refusals and conditional neutral/actual-ID frame limits. Show reuses the existing actor binding and changes no Game adapter or launch API. It performs no send, resend, delivery or read acknowledgement and supplies no authentication or new grant. Ordinary read-only and source-only catalogues remain unchanged. Focused cases are defined in `test/qualification/outbox-show-content-mcp.test.mjs`.

## Game tool requests

`shift_game_execute` accepts the adapter's closed outer `{operation,input}` schema. `operation` selects one of the eighteen existing executable Game operations. For example, a consumer uses the exact session returned by its own admitted start:

```json
{
  "operation": "input",
  "input": {
    "agentId": "11111111-1111-4111-8111-111111111111",
    "sessionId": "provider-returned-session",
    "action": "move",
    "forward": 1,
    "durationMs": 250
  }
}
```

The example UUID is synthetic. Use the actual fixed caller and provider's typed input. The execution tool is conservatively annotated as potentially destructive, non-idempotent, open-world and not read-only, even though its operation set also contains observations. It never silently claims, retries, attaches, resumes or stops a game.

`shift_game_details` accepts `{detail,offset?}` and is read-only and idempotent. It admits only a reference issued by that server instance's adapter for the same project identity. A second instance cannot use the same underlying detail reader to admit another instance's reference. Read-only source profiles never advertise either tool.

Each caller-bound server has its own catalogue/validator array and Game adapter. The existing read-only factory remains read-only even when a host passes an incidental actor option. Discover capabilities through the selected server's complete `tools/list` response and explicit launch mode. Adapter framing uses that server's identity and the actual unmodified MCP request ID.

## Image output and shared details

`shift_game_image_output` is available in caller mode for a task profile. Its closed input is `{operation,input,file}`: `operation` is `capture` or `observe`, `input` retains the provider's typed input and fixed caller admission, and `file` names a new image file under the selected project's artifact roots. Preserve the complete native receipt and its original `details:<UUID>` reference. After an uncertain result, inspect the same operation and output file before another capture; the route never automatically repeats capture or observe.

`shift_details_show` is available in both ordinary read-only and caller modes for task profiles. Its closed input is `{detail,offset?}`, where `detail` is an existing `details:<UUID>` reference in the launch-selected project and `offset` is a nonnegative UTF-8 byte offset, defaulting to zero. Continue with the actual returned `nextOffset` until it is null. The tool pages the existing immutable detail file without invoking Game or repeating the image operation. These are temporary independent publications: identical output receives separate references, each expires one hour after creation without read-based extension, and the 256 MiB per-project limit includes metadata. Oldest available entries may be evicted earlier; an expired or evicted reference returns `DETAIL_EXPIRED`. Temporary details do not replace permanent evidence or request reconciliation. See [detail lifetime and quota](detail-content-reuse.md#lifetime-and-quota). Source-only profiles expose neither tool and retain their five-tool catalogue.

## Current scope and known execution facts

Every Game call validates its closed arguments, reloads the launch-selected project's current task profile through the existing canonical scope fence, and passes the loaded identity into the adapter. The adapter's own admission receives the original JSON, so validator normalization cannot silently discard an attempted authority override. Results pass through as complete MCP content, including separate images, `isError` and immutable-detail references. The old text-only formatter is not applied to Game results. The [adapter's metadata/media limits](mcp-game-adapter.md#output-and-budgets) remain in force.

The server checks directory identity again after the adapter returns. This final check can fail after the Game API has already acted. Each execute request therefore has a separate `AsyncLocalStorage` observation around the trusted callback. Concurrent calls cannot borrow one another's outcome facts.

| Observation when the outer scope/output boundary fails | Response facts |
| --- | --- |
| Trusted callback was never entered | `providerCalled:false`, `retryOperation:false` |
| Callback entered, no reliable dispatch fact | `providerCalled:null`, `operationOutcome:"unknown"`, no retry |
| Nominal API diagnostic explicitly proves no provider call | `providerCalled:false`; no invented unknown outcome when the diagnostic did not supply one |
| Trusted API returned successfully | `providerCalled:true`, `dispatchResultReceived:true`, `operationOutcome:"unavailable"`, no retry |

The boundary retains supported own-data nominal booleans and diagnostics. Safe `sessionId`/`runId` identifiers are limited to 1–128 ASCII letters, digits, dot, underscore and hyphen, starting with a letter or digit. Raw messages, stacks, getters, inherited fields and arbitrary code-shaped values are not copied. This projection applies to the host's outer failure tail; ordinary adapter results and its established refusals pass through unchanged. An entered callback alone does not establish a provider call. A known return must never be relabelled as a pre-dispatch failure.

Details use a separate read-only tail and never enter `gameCommand`. No new store, replay registry or private-output relocation is introduced. The adapter's in-memory reference admission does not survive a fresh server instance; use existing permitted CLI recovery for older references instead of rerunning an uncertain operation.

## Process lifetime

The existing official `serveStdio` and `StdioServerTransport` remain the transport. Input remains bounded at 65,536 bytes. Caller mode constructs its fixed server instance before opening stdio. Closing the client's stdin ends the connection under the SDK's normal lifecycle.

The executable registers `SIGINT` and `SIGTERM` callbacks with a shared once-only close guard. Closing the transport does not send `Game.stop`, cancel a native operation, release ownership or prove that a native child exited. When finishing an owned game visit, use the normal Game stop/reconciliation route and retain its observed result before planned disconnection. Never stop another owner's game because a client connection closed.

## Host API

`createCallerBoundServer` and `startCallerBoundStdio` take `projectPath`, `actor` and the existing `env`, `inventoryReader` and `taskReader` options. They also allow trusted startup callbacks `gameCommand`, `gameDetailWriter` and `gameDetailReader`, defaulting to the actual imported Game/format APIs, plus `gameImageOutput`, defaulting to `runGameImageOutput`. The composed Delivery route adds `deliveryCommand`, `deliveryDetailWriter` and `deliveryDetailReader`, defaulting to the imported Delivery/format APIs. Nominal error recognition remains the actual `ShiftError` class. These callbacks are library-host dependencies, never tool-call arguments or launch CLI flags. There is no adapter-factory, per-request identity, provider-name, implicit stop or cancellation injection.

`createReadOnlyServer`, `startReadOnlyStdio`, `createCallerBoundServer` and `startCallerBoundStdio` also accept the trusted `createOperationContext` factory, defaulting to `createExecutionContext`. Each `tools/call` request captures one context; OUTBOX send, image output and shared detail reads keep that original context through the request. This factory is a library-host option, never a tool-call argument or launch CLI flag.

Caller binding shares one captured launch identity among native task operations and verification, Game, OUTBOX metadata and content, and Delivery. The existing `gameCommand` type check still runs first. A copy-only `copyGameMcpActorInput` helper delegates to the adapter's unchanged bounded JSON copier; it does not independently validate actor semantics. The unchanged Game constructor receives that detached copy and retains its actor/serverInfo copy and combined actor, serverInfo, dependency and media validation order. Only after successful construction does the server retain its private frozen actor, with a lowercase UUID and original name.

The original actor is traversed once; the unchanged adapter makes another copy of detached JSON data. Proxy traps may run during the initial traversal, so this is neither a one-total-copy nor a side-effect-free guarantee. Additional actor fields and malformed values retain the existing refusals. Later mutation of the supplied actor cannot split the native task, Game, OUTBOX and Delivery identities. Source-only skips caller binding and adapter construction; existing startup-option evaluation and project capture still occur. The Delivery composition adds the documented trusted Delivery callbacks; Game error/observation handling, server identity and media budgets retain their existing behavior.

`createReadOnlyServer` and `startReadOnlyStdio` retain their existing authority and behavior. Both modes retain the inherited task-show, task inventory, source, role, Usage, Census and capability code and share the committed-request, event-history, approved-command-check and deployment-observation views.
