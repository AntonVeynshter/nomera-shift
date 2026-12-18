# Agent activity census

The read-only `agents` command projects one explicitly supplied observation into a fixed-time agent census. It returns separate statistics, a named roster, role coverage and evidence gaps. It never acquires a machine, renews a lease, appoints a successor, reads a hidden provider log or launches a collector.

## Commands

Use the installed Shift entrypoint chosen by your project. A file source must already be readable under that project's source-read policy:

```sh
node /installed/nomera-shift/bin/nomera-shift.mjs agents summary --project /project --source observations/census.json --as-of 2026-12-07T06:45:00.000Z --timezone Europe/Berlin
node /installed/nomera-shift/bin/nomera-shift.mjs agents page --project /project --source observations/census.json --as-of 2026-12-07T06:45:00.000Z --timezone Europe/Berlin --section roster
```

A producer can instead pipe an intentionally published, normalized observation. This path opens no project profile, store or file, and requires explicit project-ID binding:

```sh
existing-authorized-observation-producer | node /installed/nomera-shift/bin/nomera-shift.mjs agents summary --input - --project-id example-project --as-of 2026-12-07T06:45:00.000Z --timezone Europe/Berlin
```

The producer above denotes the project's existing permitted collection route, not a command installed by this change. A source-read refusal is final for that attempt. Stdin is not permission to reread, copy or expose the refused object. Source-only profiles retain their existing source/doctor boundary; this command does not extend their operations. No profile initialization, replacement or root expansion is performed.

Both routes accept `--sha256 HASH` to pin the observation's bytes. Omit `--as-of` only when the observation itself supplies an explicit `asOf`. There is no moving-clock default. The display time zone defaults to UTC; a project's preferred zone belongs in its data or arguments.

Ordinary JSON output, including the newline, is at most 2,048 UTF-8 bytes. The summary contains the three window rows and complete report digest. Fetch separate `roster`, `roles` and `coverage` pages to build a full user-facing answer. Other sections are `excluded`, `unknownActivity`, `byMachine` and `byWorkstream`.

Continue a section with its returned `nextOffset` and `snapshot`, keeping the same input, as-of, timezone, optional usage selection and section. Offsets count UTF-8 bytes, not rows. The section document and page header bind the complete report with `reportSnapshot`; a change in another section invalidates the continuation too. An oversized roster entry remains readable across pages. `--limit-bytes` accepts 64–1200; wrappers may return a smaller chunk to preserve the output budget.

## MCP access to an admitted observation

The development `shift_agents_census` tool exposes this same producer to an ordinary-profile MCP connection. Use the launch-selected project's already admitted source, for example `{"source":"observations/census.json","view":"page","section":"names","asOf":"2026-12-07T06:45:00.000Z"}`. This is an optional consumer surface, not a collector or a task-authority census. See the [current MCP catalogue](mcp-readonly.md) for the ordinary-profile tool list. Source-only profiles retain their existing five tools and do not expose this adapter.

`view` defaults to `summary`. Optional `sha256`, `asOf`, `timezone` and `freshnessMinutes` select the same input and fixed-time projection as the CLI. Page-only fields are `section`, `offset`, `snapshot` and `limitBytes`; supplying any of them on a summary request is refused. A positive offset requires the returned snapshot before another source read. There is no project override, raw-input/stdin mode, Usage lookup or new permission grant.

MCP preserves the existing section byte cursor, complete reconstructed rows and whole-report binding. It applies the text-wrapper and actual request-ID budget while fitting candidates from the same observation. An intact summary or page that cannot fit returns fixed `CENSUS_OUTPUT_LIMIT` guidance; it is not clipped or exported to a detail file. See [the MCP contract](mcp-readonly.md#agent-census) for exact fields, conditional wire limits and current-policy checks. A refused source is never reread through another path or mode.

## Observation contract

The input is one UTF-8 JSON object, at most one MiB, with `schema: "shift.agent-evidence.v1"`, a `projectId` and distinct `machines` identifiers. The optional arrays are `identities`, `events`, `coverage` and `roles`. Optional `roleCoverage` declares the catalogue's `status`, `expectedRoles`, `observedAt`, `evidenceRef` and explanatory `reason`. An absent catalogue is unavailable, rather than a claim that no work exists. An explicit complete empty catalogue is distinct; missing pages, a count mismatch, stale or future observations remain partial or unavailable. Keep raw histories, private machine paths, credentials, capture orchestration and project-specific criticality in the project's authorized storage. The generic report includes only declared normalized fields.

| Array | Fields and meaning |
| --- | --- |
| identities | `id`, `name`, `aliases`, `sessionType` (mother/daughter/unknown), `parentId`, `evidenceRef`, and optional `observedAt`/`at`. The reference must identify the primary identity/lineage evidence. |
| events | `id`, `source`, `sourceId`, `machineId`, `occurredAt`, `actorId` and/or `actorName`, `kind`, `action`, `role`, `task`, `evidenceRef`; optional `outcome` and `assignmentId`. |
| coverage | `machineId`, `source`, explicit `from`/`to`, `status` (complete/partial/unavailable), `reason`, `evidenceRef`. Coverage is a producer declaration backed by a retained source, not a fact inferred from event count. |
| roles | Existing role projection rows: `id`, `title`, `criticality`, `configured`, `status`, `activeTasks`, `unassignedTasks`, `expiredAssignments`, `unknownAssignments`, `holders`, plus `observedAt` and `evidenceRef`. Each holder carries its session UUID, task IDs and lease expiry, and an assignment ID when available. |

Required evidence families are `git`, `files` and `desktop-commander` on every declared machine. `usage` is auxiliary. Every instant must include a timezone; ambiguous local strings and invalid calendar dates do not become activity. A producer must convert its source clock using the machine's observed timezone and retain the original value as private evidence.

Supported event kinds are `agent_action`, `verified_result`, `heartbeat`, `file_indication`, `status_poll` and `unknown`. Strong counts use only attributed actions/results with an evidence reference. A failed deliberate action can show an active executor while its outcome remains failed; it is not a verified successful result. Heartbeats, polling, file modification times, token counts, open games and stale assignments do not prove an active executor.

## Identity and counting

Each row counts one canonical agent ID in each applicable window. UUID casing is normalized. Explicitly evidenced aliases can resolve to one ID; similar names and a shared prefix do not prove identity or parentage. Two UUIDs sharing a name remain two sessions, and an ambiguous alias remains unattributed. Type/parent conflicts stay visible. A known daughter without a confirmed mother remains a daughter with unknown parentage. An explicitly declared mother name is retained separately as `parentNameClaim` when the parent's session identity is unresolved; that label is never converted into a confirmed parent ID.

All windows use the inclusive intervals `[asOf - 60 minutes, asOf]`, `[asOf - 30 minutes, asOf]` and `[asOf - 15 minutes, asOf]`. Thus an action ten minutes old appears in all three. Future events and events outside the hour are excluded. Exact source/event duplicates do not inflate activity; contradictory rows under the same event identity are excluded rather than arbitrarily selected.

The roster contains the canonical identity, type and parent, observed machines/roles/tasks, latest confirmed action and latest verified result, UTC and requested local time, evidence references and window membership. Counts are computed from that same roster. Machine/workstream subtotals overlap when a session worked in more than one place; their sum is not the unique project total.

Unknown actor events and weaker indications are separate from agents of unknown session type. `unknownActivity` counts only supplied normalized events. Coverage observations can retain producer-reported raw counters (`records`, `inWindow`, `strong`, `excluded`, `unattributed`, `omittedOutputs`) separately, with exact intervals and evidence references. They may overlap across observations and must not be summed into agent counts; absent or invalid counters remain null. The tool does not invent an agent count for unattributed events. Recent activity is a statement about the observation interval, not a claim that the session is still running now.

## Coverage and roles

For each declared machine and required source family, the report merges explicit complete intervals and emits exact missing intervals inside the hour. A missing, partial, unavailable or invalid interval remains visible with its reason. A bounded command-history sample is not a complete history merely because its transport succeeded. Missing command output, unobserved tool kinds, unreachable Git refs, an unreadable WORK tree or a tail after capture must be recorded explicitly.

A mirrored Git commit proves that a commit is present on a machine; it does not prove that its author acted on that machine. A UUID mentioned in a recipient filename, script body or nested command is not the executor of the outer tool call. Keep these cases as uncertain unless primary evidence resolves them.

Role criticality comes from the supplied project profile projection. The census selects fresh evidenced assignment rows and preserves conflicts, unassigned work, expired assignments and unknown ownership. A current holder's recent action must bind to its task/role and, when supplied, assignment ID. An old executor's action does not replace the current holder. Recent action on the same task is displayed separately from current-assignment activity. A current holder is treated as actively covering that assignment only when the observed event carries its exact assignment ID; standard projections without that ID remain uncertain. The default activity freshness is 30 minutes, configurable from 1 to 60 with `--freshness-minutes`. No role is reassigned automatically.

## Usage & Efficiency reuse

Time normalization, report digesting, byte pagination and source/credential policy reuse existing Shift modules. `--usage yes` on a configured source route reads one existing Usage ledger observation without importing or opening the task helper. It adds explicitly attributed records as auxiliary unknown indications. Usage timestamps may represent session starts; imported-at time and token totals are never promoted to confirmed activity. A partial ledger remains partial. Requested but unconfigured or unreadable Usage remains visible as unavailable auxiliary coverage; the known census still works, with no alternate reader or import attempted. Stdin mode performs no ledger lookup.

The project should reuse its existing collectors and retained source outputs when producing normalized events. This module supplies no competing private-log reader, DC transport, automatic history fetch or schedule.

## Acceptance and presentation

For a real slice, retain the input digest, exact installed entry/version, common as-of, captured source ranges and the report digest. Inspect disputed identities against the original referenced events. For each of the three rows, independently filter the complete roster's `windows` and reconcile mother/daughter/unknown/total. Retrieve all pages needed for the named roster and role/coverage sections under the same report snapshot.

A human-facing response should show the statistics table separately from the named roster, followed by open critical roles and exact source gaps. Label incomplete observations as observed minima. Source tests and a run from a development checkout are not installed acceptance; after integration, repeat the standard command against the installed release and the same retained observation, then verify a fresh slice through the existing permitted producer.

### Work without a classified role

A native role projection may contain an explicit `id: null` bucket. It remains in the output as `classification: "unclassified-work"`, with its active tasks and expired assignments intact; its role ID and criticality stay null and it is not configured. Unknown ownership with expired assignments yields `pickupState: "review-expired"` and `pickupRequired: null`; expiry is a reason to check a handoff, not proof of vacancy.

The summary's `roles.total` counts projection rows, `roles.configured` counts configured named roles, and `roles.unclassifiedWork` counts the null-ID bucket. Catalogue coverage distinguishes `observedRoles` (non-null IDs), `observedRows`, and `unclassifiedWorkRows`. Declare `expectedRoles` as the number of named catalogue roles, not the native projection's total including its unknown bucket. A complete observed catalogue is only the caller's declared scope; a partial service profile must not be presented as a complete project role map.

The null bucket never matches an event merely because its role is also null. Holder activity requires an explicit matching task ID. Confirmation of a current assignment additionally requires the same actor and assignment ID within the live lease; a multi-task holder aggregate must not be given one guessed assignment ID.

### Collector limits and retained history

Coverage observations retain eleven optional producer counters: `records`, `inWindow`, `strong`, `excluded`, `unattributed`, `omittedOutputs`, `outsideWindow`, `unknownTime`, `missingOutputs`, `emittedEvents`, `omittedEvents`. The latter fields prevent a bounded normalized output from silently hiding omitted actions or records with unknown clocks. Counters describe source records; overlapping dimensions and observations must not be added into agent totals.

When supplied, `retainedFrom`, `retainedTo` and bounded `missingIntervals` survive in each observation's `retention` detail. Endpoints are inclusive. A known first/last record is excluded from a leading/trailing missing interval by one millisecond. These reported retention boundaries do not prove complete history inside the span and remain separate from the census's completeness/attribution gaps. Invalid dates or intervals outside the declared observation are marked `status: "invalid"`, with `completeHistoryProven: false`; they do not silently become complete coverage.

A producer's complete-coverage claim is downgraded when it also reports omitted normalized events or records with unknown times. Missing command results alone do not erase an observed attempt: result uncertainty remains distinct from activity coverage. Source coverage never establishes authenticated identity, complete session typing or current liveness.

## Compact named list

Use `agents page --section names` for the operational named list, with the same input, cutoff, time zone and snapshot continuation as other sections. It preserves each agent's name and name status, session type, confirmed or unknown parentage, machines, roles, tasks, latest confirmed action and latest verified result (including their evidence references), Berlin/local time and all window memberships. The `machines`, `roles` and `tasks` arrays contain observed values during the reporting hour; they do not assert a current assignment or live session. The latest action's location is `lastAction.machineId`.

The names view omits the repeated historical-event list, identity-reference list and alias list. `evidenceCount` reports how many confirmed event references remain in the full row. `fullEvidenceSection: "roster"` points to the unchanged detailed roster for a primary-source investigation. A long history therefore does not have to be downloaded to answer who is working where. Both views use the same `reportSnapshot`; each section has its own continuation hash. Existing `roster` pages and the default section remain available unchanged.

## Open work by role

Each role can supply `openTasks` and `openTasksCoverage` from the existing authority snapshot. Native `summarizeRoles` preserves every non-completed task here, including expired, unassigned and unknown assignments that do not appear among live holders. No extra task read is required. Each item retains its ID, revision, declared state, full title, declared next action, assignment state and observation time, plus the last known assignment's ID, nullable generation, holder UUID/name and expiry when valid. These are task metadata, not confirmed actions, verified results or a declaration that the previous holder is working now.

The census whitelists this list, keeps its provenance and sorts by task ID. `assignmentAtCutoff` is `live-lease`, `expired-lease`, `unassigned` or `unknown`; it requires a fresh, evidenced and internally consistent observation. A live lease alone does not establish an active executor. The task observation may not be newer than its enclosing role observation or the report cutoff. Unknown states, invalid metadata and conflicting duplicate IDs stay explicit; conflicting copies retain only the task ID with unknown metadata and all supplied evidence references. Tied role observations with different worklists retain the union of task IDs as unknown placeholders; their separate proofs and declared counts remain in `conflictingObservations`, and no expected total is chosen. Completed entries are excluded from this open list and mark coverage partial. An absent list is unavailable and cannot mean an empty queue.

`openTasksCoverage` states expected active tasks, returned unique IDs, omitted IDs when countable, the producer's reported counts, observation time, provenance and concrete reasons for uncertainty. Complete coverage requires fresh evidence, a supplied complete declaration with the exact native scope string `non-completed tasks in the supplied authority snapshot`, matching expected/returned counts and no omitted, invalid, duplicate or conflicting rows. An unrecognized declared scope remains visible and partial. Empty or long declared next-action strings are preserved within the existing one-MiB input budget, including the native empty default. Its scope is only non-completed tasks in the supplied authority snapshot; complete coverage of that list does not expand the project's role catalogue. Worklist, coverage and worklist provenance differences also participate in same-time role-observation conflict detection. Existing holder, capacity, pickup and lifecycle decisions remain separate; this view neither transfers a task nor turns a withdrawn candidate into a completed task.

For large native role rows, follow the returned `detailRef` and `jsonPointer` to the immutable full detail. Census `roles` pages retain the complete normalized list across the existing UTF-8 byte pages. Missing details must be reported as missing coverage; a compact native stub is not an empty worklist.

## Repeatable observation input

A producer can use the pure [observation run descriptor](agent-observation.md) to assemble an existing `shift.agent-evidence.v1` document from supplied retained histories, explicit clock and capture receipts, qualified identities, source coverage and a complete role snapshot. It reuses the retained-history normalizer and keeps one cutoff across machines. The helper does not acquire data, read a profile, execute commands or change the `agents` CLI contract. Project collection routes, machine paths and evidence permissions remain with the project.
