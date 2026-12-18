# Usage & Efficiency

Local, deterministic accounting for explicitly authorized AI/client exports and Shift measurement receipts. Requires Node 24 or newer. No model, billing API, network service, automatic schedule or new log discovery is used by collection and reporting. The implementation uses built-in SQLite; the existing MCP SDK dependency is unchanged.

This is an additive source module. Qualification of this branch does not publish a common Shift release or activate a project profile. The release integrator owns that step. The required product contract remains [usage-telemetry-spec.md](usage-telemetry-spec.md); provider semantics, licenses and integration choices are recorded in [usage-integrations.md](usage-integrations.md).

## 1. Configure one project explicitly

Add an optional usage section to an existing .nomera-shift/profile.json. Keep existing project identity, SQLite storage and policy. Paths below are illustrative and relative to the selected project, not permission to inspect any account's log directories.

~~~json
{
  "usage": {
    "schemaVersion": 1,
    "allowedRoots": ["authorized-usage"],
    "sources": [
      {
        "id": "api-export",
        "adapter": "openai-api",
        "path": "authorized-usage/closed-response.json",
        "scopeId": "approved-account-scope",
        "context": {
          "machineId": "machine-a",
          "agentId": "actual-caller-uuid",
          "sessionId": "actual-session-uuid",
          "role": "developer",
          "taskId": "actual-task-id",
          "attemptId": "actual-attempt-id",
          "phase": "development"
        }
      }
    ]
  }
}
~~~

Supply context only when supported by the source or its owner. Missing attribution stays unknown; the importing agent is not substituted for the actual caller. An agent successor retains its own session identity while sharing a task identity. Universal behavior lives in Shift; machine paths, project identities and project-specific evidence belong to project profiles.

Role attribution accepts the native role ID domain: a nonempty string of at most 200 UTF-16 code units (JavaScript string length) with no leading or trailing whitespace. Unicode is preserved verbatim; for example, a configured role of "Café lead" is selected with --role "Café lead". There is no implicit transliteration, trimming or catalogue join. A syntactically valid role identifies attribution; it does not grant task authority or prove catalogue membership.

Only configured source IDs can be imported. Source paths are bounded regular files under declared roots; traversal, symlinks/junctions, private credential paths and recognized sensitive source content are refused. No recursive account discovery. Default limits: source snapshot 64 MiB, 100,000 ledger records, ledger 128 MiB (configurable up to 256 MiB). JSONL parsing resumes after the last complete UTF-8 record; source identity and prefix hashes detect rewrites. Import currently rereads a bounded source snapshot to verify its prefix, then parses only the appended suffix. It does not claim incremental disk I/O.

Read commands never initialize the ledger or task store. Explicit import creates .nomera-shift/usage/ledger.sqlite, uses a transaction for records plus checkpoints, and uses DELETE journaling. Read refuses unsafe live sidecars instead of creating SQLite shared-memory files. The telemetry ledger is evidence storage, not a second authority for tasks. Count, record, source-checkpoint and conflict queries share one read transaction. Task-store and monitor observations retain their own separate snapshots.

## 2. CLI

~~~sh
nomera-shift usage status --project PROJECT
nomera-shift usage import --source api-export --project PROJECT --agent-id YOUR_SESSION_UUID
nomera-shift usage summary --project PROJECT
nomera-shift usage summary --task TASK --group-by machineId --project PROJECT
nomera-shift usage summary --from 2026-12-01T00:00:00Z --to 2026-12-07T00:00:00Z --project PROJECT
nomera-shift usage summary --group-by phase --outcomes yes --project PROJECT
nomera-shift usage page --project PROJECT
nomera-shift usage page --offset NEXT_OFFSET --snapshot SNAPSHOT --project PROJECT
nomera-shift usage export --format json --project PROJECT --agent-id YOUR_SESSION_UUID
nomera-shift usage export --format csv --project PROJECT --agent-id YOUR_SESSION_UUID
nomera-shift usage compare COMPARISON_ID --outcomes yes --project PROJECT
nomera-shift usage page --report compare --comparison COMPARISON_ID --outcomes yes --project PROJECT
~~~

Filters: from, to, provider, model, client, agent-filter (agentId), session, role, task, run, attempt, machine, phase and quality. Grouping accepts the corresponding canonical field name (for example agentId, taskId, machineId), plus day. Day means UTC day. Periods are half-open [from,to); require real calendar timestamps, an explicit timezone and at most millisecond precision. A session aggregate's final timestamp is not request-level timing; narrowed time windows are marked incomplete.

quality selects records that contain a field of that quality; it never relabels other fields. Measured, estimated and unknown remain distinct in each metric.

Ordinary responses are at most 2,048 UTF-8 bytes. The brief always retains input/output counters and prioritizes other known metrics. omittedMetrics/omittedSources disclose omitted detail. Pages recompute a read-only report, carry a content snapshot and preserve UTF-8 boundaries. Changed reports require restarting at offset zero. Pages do not inherit preceding command options: repeat the same filters and group-by to retrieve the intended groups; the brief only shows their count. Reading does not write a detail cache. Export is an explicit write: a new UUID filename beneath .nomera-shift/usage/exports, exclusive creation, no overwrite, with size and SHA-256 returned. CSV is a long table with units, coverage and scope on each row; formulas in text dimensions are escaped. The appended groupKind column distinguishes aggregate, value and unknown groups while preserving the original thirteen columns and displayed group names. The final omittedGroups column repeats the number of groups omitted by the report's group limit on each row; the original fourteen columns keep their positions and meanings. Zero means no groups were omitted; a blank cell means the summary did not declare this metadata. Group omission does not change the complete selected aggregate totals or their observation coverage. JSON contains all supported normalized metrics and evidence metadata without automatically copying configured source paths or conversation bodies. Explicit observation/evidence references are caller-supplied; keep those references non-sensitive.

--outcomes yes is CLI opt-in observation of the authoritative task inventory; caller-bound MCP export uses outcomes:true for the same explicit observation. It reads the existing SQLite authority without initializing it. If the store, snapshot or task is unavailable, accepted counts remain unavailable. It is not necessary for token reporting. Large inventories retain the existing bounds and snapshot-continuation checks.

## 3. Supported source adapters

| Adapter | Input and accounting boundary |
| --- | --- |
| openai-api | Explicit JSON response objects or JSONL responses, including versioned Responses/Chat Completions usage forms. Input cache/reasoning subsets are not added to totals. Missing cache-write details remain unknown. |
| anthropic-api | Native Messages usage; total input is uncached + cache read + cache write only when all required disjoint fields are known. 5-minute/1-hour cache writes remain separate. |
| gemini-api | usageMetadata; canonical input/output reflect documented prompt/tool-prompt/candidate/thought semantics. Raw provider totals and bounded modality partitions are retained for consistency checks. Cached modality counts are subsets, not additional input. |
| claude-code | SDK result.usage for one main-loop turn. A failed result with a valid positive token component retains its known counters as partial subtotals; zero-only failure placeholders remain unknown. Assistant placeholders and cumulative result.modelUsage are not added. Subagent coverage is not assumed. |
| claude-transcript | Per-message usage observation; ambiguous finality remains partial. Does not silently merge with SDK turn/session totals. |
| codex | Default cumulative session snapshot, replaced only on a safe same-source continuation. response-id request mode is explicit. Forks, unknown baseline, mixed models and synthetic context-window totals are not fabricated into measured requests. |
| estimated-usage | Explicit numeric tokenizer result for available visible content, with estimator name/version/model/contentScope/contentSha256. No hidden prompts/reasoning or complete-session claim. |
| shift-audit | Existing neutral gateway JSONL. Distinct tool calls, backend dispatch attempts and protocol requests; delivered serialized result bytes stay distinct from observed/captured stdout and stderr. Closing totals validate the stream and are not added again. |
| shift-sdk-receipt | Existing closed SDK qualification receipt. Passed receipt calls count observed tools/call operations only. cliCount and byte maxima are numeric provenance, not summable token/byte totals. |
| shift-pilot-receipt | One supported original closed pilot receipt as complete JSON. Validated SDK/CLI row tables supply separately scoped calls and byte totals; lifecycle, setup and invocation evidence retain their own boundaries. Session mode is the default; explicit request mode expands supported SDK/CLI tables. |
| shift-scenario-evidence | One complete JSON evidence page, or a JSON array of pages, produced under shift.scenario-evidence-index.v1. Validated invocation intervals supply provider adapter entries; page/run accounting totals are not additional events. |

For JSONL, the adapter default is appropriate for Claude/Codex/audit; format may be explicitly json or jsonl. Do not mix request-level and cumulative sources for the same scope without a qualified reconciliation policy. Repeated copies with stable request identity deduplicate. A genuine retry with a new request ID counts separately. Conflicting final observations and mixed granularities are retained as uncertainty and excluded from totals, rather than silently overwritten. A deliberate conflict-resolution interface is not yet provided.

### Failed client results and normalization versions

The claude-code mapper uses normalization version 2. If a failed native result contains at least one valid positive token component, each available normalized component keeps its existing quality. Missing or invalid siblings remain unknown. A zero-only, missing or invalid-only failed usage object stays unavailable because a crash can emit zero-filled placeholders. Status remains partial, with PARTIAL_USAGE and CLAUDE_ERROR_USAGE_INCOMPLETE; a known subtotal does not establish complete coverage or accepted work. num_turns is not converted to model calls, and modelUsage is not added to usage. The [SDK's documented failure and scope limits](https://code.claude.com/docs/en/agent-sdk/cost-tracking#track-costs-on-failed-conversations) explain why these distinctions matter.

Partial provider records remain ineligible for tariff-based pricing. Capturing client cost from failed results also remains unavailable in this version; no bill, subscription allocation or full-session price is inferred. The mapper version is an internal normalization contract, separate from the producer's SDK/CLI version.

Stored sources record their adapterVersion. An absent legacy value means version 1; malformed values produce USAGE_ADAPTER_VERSION_INVALID. Only claude-code advances to version 2; other adapters remain at version 1. Reading an older claude-code source retains its recorded values and adds SOURCE_ADAPTER_VERSION_CHANGED with incomplete coverage. Import refuses it with USAGE_ADAPTER_REIMPORT_REQUIRED before parsing/replacing its data or advancing its checkpoint, including unchanged and appended source files.

Existing claude-code imports also require quiet DELETE-mode storage before opening on write. A present journal, WAL or SHM sidecar produces USAGE_STORAGE_BUSY; a non-DELETE database header produces USAGE_STORAGE_REFUSED. These checks cover the observed storage state and preserve the existing transaction-level version check. They do not establish a concurrent crash-recovery or race guarantee.

To obtain the new normalization, use a separate explicitly owned project/profile root with the same declared project ID and existing source/scope identities, configure the authorized source files, and perform an explicit import there. The ledger path remains fixed beneath that profile root. Preserve the earlier ledger for audit, and select one normalized representation per scope for reports; the two versions are not additive datasets. There is no automatic migration of earlier unknown counters from stored rawUsage.

### Closed pilot receipts and Scenario pages

The exact producer contracts are implemented in the [pilot receipt projector](../src/usage-pilot-receipts.mjs) and [Scenario evidence projector](../src/usage-scenario.mjs). Both consume existing evidence using ordinary local code.

Add these entries to usage.sources when the corresponding original evidence files are already authorized and available. This is a replacement usage fragment for the example project; preserve any existing sources and allowed roots that the project still needs.

~~~json
{
  "usage": {
    "schemaVersion": 1,
    "allowedRoots": ["authorized-usage"],
    "sources": [
      {
        "id": "pilot-sdk",
        "adapter": "shift-pilot-receipt",
        "format": "json",
        "mode": "session",
        "path": "authorized-usage/sdk-receipt.json",
        "scopeId": "approved-pilot-observation",
        "context": { "machineId": "machine-a", "phase": "testing" }
      },
      {
        "id": "scenario-pages",
        "adapter": "shift-scenario-evidence",
        "format": "json",
        "path": "authorized-usage/scenario-pages.json",
        "scopeId": "approved-scenario-observation",
        "context": { "machineId": "machine-a", "phase": "testing" }
      }
    ]
  }
}
~~~

~~~sh
nomera-shift usage import --source pilot-sdk --project PROJECT --agent-id YOUR_SESSION_UUID
nomera-shift usage import --source scenario-pages --project PROJECT --agent-id YOUR_SESSION_UUID
nomera-shift usage summary --provider shift --group-by client --project PROJECT
nomera-shift usage page --provider shift --group-by client --project PROJECT
~~~

Use the actual project path and your own registered session UUID. The importer hashes the original file bytes; no receiptSha256, kind or binding field needs to be added to the source entry. Supported attribution belongs in context. A supported producer receipt is required: an arbitrary JSON object with counters is insufficient. Structural and arithmetic validation does not authenticate a producer or prove that the declared receipt set captures all work.

The pilot adapter accepts a single whole JSON receipt up to 1 MiB, with bounded row tables; JSONL and arrays of unrelated receipts are refused. Configure separate source files for separate receipts. Session mode produces component aggregates. With mode set to request, supported SDK MCP-result, SDK CLI and lifecycle CLI tables produce one event per recorded row. Request granularity here describes an observed service/CLI row, not an AI model request. The receipt closing time remains observedAt; a row without an execution timestamp retains timestamp null. Other receipt components can remain session aggregates in either mode. Choose one mode for the same observation: importing aggregate and expanded copies is an overlap, not extra usage.

The pilot parser validates the supported SDK, packaged setup, lifecycle and closed qualifier-invocation forms and preserves exact original receipt SHA-256 and size. Setup wrappers reference sibling SDK evidence without counting that sibling again. Explicit lifecycle payloadStarts can contribute workloadStarts; grants, entries, task-start verbs and wrapper-reported starts do not substitute for that counter. A nonzero qualifier exit remains recorded failure evidence and does not prove that no side effects occurred. Refusal-detail linkage and closed success/failure window verification are lower-level APIs with additional explicit evidence bindings; the ordinary profile/CLI does not expose a blanket window-verification command.

Scenario input is the producer evidence page, not a run directory or a referenced sidecar. Limits are 1,000 pages, 64 KiB per encoded page, 64 MiB total, 100 items per page and 50,000 items per snapshot. Only full supported invocation evidence contributes providerEntries. Missing pages or details retain incomplete coverage; contradictory snapshots or immutable invocation contributions are quarantined. Run accounting totals cross-check the observed controller scope and are never added to invocation totals. Recorded controller model calls are not agent model calls, and a recorded controller duration without verified interval boundaries stays raw provenance rather than an additive durationMs.

Source-native Scenario and pilot task/run/attempt identities remain under source.scenario or source.receipt. They are not automatically Shift task IDs, actual agent sessions or accepted results. Set context.taskId, context.runId, context.attemptId, context.agentId and context.sessionId only when there is an explicit supported binding. Omitted values remain null. For Scenario events a supported context.timestamp supplies the timestamp; the import time is not substituted. Both local receipt adapters use provider shift; model identity and token/model-call counts stay unknown. The parser does not run the Scenario controller, launch a workload, open referenced files or prove native/task acceptance.

### Separate measurement counters

| Metric | What a supported source can establish | Boundary |
| --- | --- | --- |
| providerEntries | Recorded application/provider adapter entries, including validated Scenario invocation calls. | This is distinct from a backend dispatch, model call or native workload start. |
| cliCalls | Explicit observed CLI invocations in supported closed row tables. | An exit outcome does not establish task acceptance. |
| cliOutputBytes | Sum of the supported rows' measured UTF-8 stdout bytes. | Stderr, wrapper process output, tool payloads and model tokens have separate meanings. |
| mcpSdkResultBytes | Sum of official SDK tool-result serialization sizes under the receipt's declared boundary. | Neutral application output, catalogue replies and outer JSON-RPC envelopes are not added to this counter. |

These counters appear in the same JSON/CSV summaries and phase/group totals as other metrics. Missing observation remains null with unknown quality; none of these quantities can fill missing model-token usage. Byte maxima remain provenance and are not multiplied into totals. Counters observing different layers of one operation must not be added as if they were distinct requests.

### Reading earlier schema-1 ledgers

Earlier rows that predate these four metrics are read through an additive compatibility view. Missing fields are returned as unknown with METRIC_NOT_IN_SOURCE_SCHEMA; zero is never manufactured. Read commands do not migrate or rewrite stored JSON, fingerprints or source checkpoints. Equivalent reimports retain legacy fingerprint compatibility when the only differences are the newly introduced unknown dimensions. This compatibility view does not reconstruct measurements that the old mapper never stored.

Counts are exact unsigned decimal strings, with a 128-digit ingestion bound. Unsafe JSON numeric integers are not silently rounded. Every field has measured/estimated/unknown quality and a reason when unavailable. The supported normalized list is shared with reports, including cache TTLs, reasoning, modalities, tool input and reported provider totals. These breakdowns are not all mutually additive. Token systems are identified by provider/model; cross-model totals describe native token units, not equal computation.

Gateway records do not measure model tokens or prove model requests/workload starts. The SDK receipt's byte maxima cannot establish aggregate bytes. Process-output bytes, delivered MCP result bytes and outer JSON-RPC serialized frames have different boundaries. Models behind an unobserved route remain unknown, including ordinary ChatGPT's hidden usage.

## 4. Costs

No bundled price list is treated as current truth. The local owner may supply usage.prices: bounded versioned tariff rows with id, provider, exact model, source, effectiveFrom, optional effectiveTo, currency, optional serviceTier, mode and perMillion decimal rates. Rates support up to nine fractional places per million; exact arithmetic yields up to fifteen fractional places for amounts. Currencies are not added together.

Supported modes:

- flat requires cacheTreatment: "uniform-input-rate" and inputTokens/outputTokens rates. This explicitly declares a uniform input tariff scenario.
- split-cache prices uncachedInputTokens/cacheReadTokens/cacheWriteTokens/outputTokens. A positive write count with a known provider TTL schema requires cacheWriteTtl and evidence that all writes use that TTL.
- split-cache-ttl prices uncachedInputTokens/cacheReadTokens/outputTokens plus both provider TTL fields: cacheWrite5mTokens/cacheWrite1hTokens for Anthropic, or cacheWrite30mTokens/cacheWrite12hTokens for OpenAI. TTL counts must partition the write total exactly.

Unknown components, ambiguous overlapping rates, inconsistent input partitions, unsupported multimodal pricing and unverified served tiers prevent a charge-like calculation. When a uniform tariff scenario can be calculated despite incomplete modality/tier information, that uncertainty remains an assumption. Derived estimates never become measured counts. Reasoning already included in output is not billed a second time by this engine. Rates are supplied, not fetched or asserted as current.

Google records now retain the documented prompt/cache/candidate/tool modality partitions. Positive AUDIO, IMAGE, VIDEO or DOCUMENT usage requires dedicated modality pricing; malformed, duplicate or contradictory partitions remain unpriced. Missing arrays remain unknown, and a conditional uniform scenario discloses MODALITY_BREAKDOWN_INCOMPLETE. Positive MODALITY_UNSPECIFIED remains unpriced. Earlier Google rows without modality metadata cannot establish whether arrays were absent or discarded by the old mapper: an otherwise matching tariff returns MODALITY_MAPPING_UNAVAILABLE. Repeating an unchanged-source import does not recover those arrays. There is no reprocess or historical-refresh command in this release; original evidence and a separately qualified correction are required. See [the modality correction contract](usage-integrations.md#gemini-modality-mapping-correction).

apiEquivalent is an estimate under the supplied tariff. Each currency bucket retains a sorted, deduplicated union of the tariff assumptions for the records included in its amount. Brief reports keep those conditions beside the amount; CSV preserves them in the existing cost scope cell without changing its columns. Missing assumptions in a legacy summary remain explicitly unknown. cost.clientReported contains non-additive client session snapshots (retained from event.reportedCost), including Claude total_cost_usd; different snapshots are not summed or silently interpreted as deltas. actual stays null without a separately verified exact-record billing receipt supplied through the internal report/cost API. No billing connector is configured by default. Subscription invoices, limits and messages are separate; token tariffs do not prove subscription spend or an allocation per request.

Brief reports retain the first three API-equivalent currency buckets in the full report order. While this array is present, cost.omittedCurrencies reports the number of additional buckets, or zero when none are omitted; a priced zero is still a bucket. Retained amounts and their assumptions remain unchanged. If the output byte budget requires replacing the entire cost object, detailsRequired: true signals that the full report is needed and the currency array and its omission count are absent. Full JSON and CSV exports retain all currency buckets.

## 5. Efficiency and recovery

The full JSON report contains efficiency. Explicit phase values classify development, coordination, testing and context-recovery; qa/recovery are documented aliases. Unclassified events remain unclassified. Roles do not imply a phase. Phase totals use the same exact measured/estimated/unknown counters. Summed event durations are not wall-clock elapsed time.

Distinct attempts use project/task/attempt identity and retain actual agents/sessions. Final usage is not a successful attempt. Terminal attempt status stays unknown without qualified attempt outcome receipts. Tasks require the authoritative verification and acceptance policy. Awaiting author acceptance is separate from accepted work. Runs require actual linked run identities and matching inspections; a task's verification reference alone does not establish a run.

Accepted-result denominators use the same pure task-evidence classification as efficiency. A usable acceptance snapshot must declare authority shift-task-store, complete: true and the selected project. Each selected task must have one unambiguous same-project row and an object-shaped native verification with a supported reference matching task.evidence after normalization. Accepted tasks also require an explicit boolean requiresAuthorAcceptance policy. Completed tasks count as accepted only when that policy is satisfied; awaiting-author and verified-but-unaccepted tasks stay separate. Missing, malformed, duplicate or wrongly bound task evidence, or a classification of AUTHOR_ACCEPTANCE_POLICY_UNKNOWN, makes the accepted denominator unavailable instead of counting only a convenient known subset. Observed resource totals remain available. Efficiency may still classify known rows from an incomplete snapshot, but that partial view cannot authorize a denominator or comparison. This checks supplied task-store metadata; it does not open an external proof or establish its authenticity.

Optional usage.recoveryReceipts are explicit observer projections. Each receipt requires schemaVersion: 1, projectId, taskId, predecessorSessionId, successorSessionId, successorStartedAt, firstVerifiedActionAt, verificationRef and observationSources.{successorStartedAt,firstVerifiedActionAt}. See the exact JSON example in [the integration notes](usage-integrations.md). Both distinct sessions must be observed on the same task. The endpoint must match task-authority verification time/reference and known verifier session. Duplicate receipts coalesce; conflicting receipts cannot contribute a duration.

The measured output is successorToVerifiedActionMs. firstVerifiedActionProven remains false: matching a verification endpoint does not prove that no earlier action occurred. Disappearance downtime and causal recovery overhead are not inferred. Missing identity, clock or proof gives null with a reason.

## 6. Comparisons

Configure usage.comparisons with id, schemaVersion:1, and left/right variant metadata. Each side declares taskId, provider, model, modelVersion, settingsDigest, cacheCondition, workloadDigest, acceptanceDigest, environmentDigest and measurementScopeDigest. Both variants must match those conditions; task IDs must differ, outcomes must be accepted, all observed attempts must be included, and input/output coverage must be measured and complete.

Comparison additionally binds each supplied accepted outcome to the strictly accepted task evidence in that side's summary, including project/task and verification identity. A supplied snapshot ID must match on both sides of that binding; a missing or different counterpart blocks the comparison. When both IDs are absent, coherent task evidence can support only a conditional comparison. A closed-capture comparison still requires a genuine snapshot ID. An external accepted: true flag cannot replace that check. Invalid or ambiguous acceptance keeps resource totals visible but blocks deltas and conditional or capture-scoped reduction percentages. Reference normalization is used for matching; the original task evidence spelling is retained for existing capture receipt bindings.

Both configured variants are projected from one materialized ledger transaction state, including events, source checkpoints and global conflicts. Each side retains the existing task-filter, overlap, unknown-attribution and coverage rules. An import committed after that read appears in a later comparison. The internal readUsageViews API accepts a dense batch of 1–16 filter objects and validates every filter and pagination bound before reading storage; standalone readUsage keeps its existing behavior. This shared ledger state is separate from the task-store snapshot and the capture evidence bound above.

An operator declaration alone permits a conditional observed-record comparison. It does not prove task-wide capture or causal savings. The output separates:

- conditionalObservedReductionPercent: exact rational comparison under the declared conditions, when the observed counters qualify.
- measuredReductionWithinCapturePercent: additionally requires a valid capture binding on both sides.
- savingPercent: null; verifiedSavings: false. This module does not claim independently proven project-wide or causal savings.

Optional captures.baseline/captures.shift receipts bind the report's observation digest, exact source SHA/byte snapshots, full recorded attempt set, explicit closed clock window, observer/version/scope, scope evidence reference and the accepted task snapshot/verification. Observation hashes also bind exact totals, record identities and values. The pure verifier states its assumptions: source completeness beyond the observed route, workload equality and observer authenticity are not independently established.

Version 1 refuses coarse session/turn aggregates as closed request-window proof. Capture metadata is capped at 1 MiB; a large capture can be unavailable while ordinary numeric reports remain usable. A zero denominator has no percentage. Mixed provider/model systems and token-unknown tool-audit records conservatively block token comparisons; no conversion from bytes or fabricated zeros is used to make a comparison pass.

## 7. MCP and monitoring

The existing read-only stdio server adds shift_usage_status, shift_usage_summary, shift_usage_page and shift_usage_compare. The selected project is fixed at server startup. Tool arguments cannot change project, roots or source paths. filters use canonical field names. The page tool supports summary/status/compare, JSON or summary CSV, byte offset and snapshot.

No import/export mutation, task-store mutation, model call, network service or background collector is exposed through these tools. Unknown authoritative outcomes block comparison in this server. Neutral application results are capped at 1,792 bytes including escaping and newline, retaining the existing 256-byte SDK metadata reserve; actual transport framing is measured separately.

### Caller-bound export

An ordinary task profile with a fixed caller also exposes shift_usage_export. Its closed arguments are optional format (json by default, or csv), filters, groupBy and outcomes (false by default). It calls the same report builder and exclusive file writer as usage export in the CLI. The server fixes the project and actor; arguments cannot provide a report, path, actor, source file or runtime context. Read-only and source-only servers do not expose this write.

The complete native receipt contains ok, schemaVersion, projectId, export, bytes, sha256 and format. The file is a new UUID-named artifact under .nomera-shift/usage/exports, at most 16 MiB; the response does not upload it or create a second detail artifact. JSON decimal counters and CSV formula escaping are unchanged. The full receipt, JSON escaping, actual request ID and SDK framing must fit before file creation.

One original operation context covers profile admission, read-only ledger snapshots, optional task outcomes and the file write. An expired context stops before the next I/O phase; acquired handles are still closed. If a file was created but a later phase fails, USAGE_EXPORT_INCOMPLETE retains its relative path, format, acknowledged write/sync/path-check/close flags and causeCode. bytes and sha256 describe the intended content only when the complete write returned successfully. A false flag does not prove that no physical effect occurred. retryOperation:false means inspect that file before requesting another export. Successfully completed native close preserves the normal success receipt even if the clock expires immediately afterwards.

### Caller-bound import

The fixed-caller server exposes shift_usage_import with exactly one argument: sourceId, the ID of an explicitly configured local source. Project, actor, path, adapter, parser, raw records and runtime settings come from the existing selected profile or trusted server launch; the tool does not accept overrides. Read-only and source-only servers do not expose this write.

CLI usage import and this tool call the same service over importUsage. Successful results retain the native counts, coverage, source checkpoint and status, plus the fixed caller's collectedBy UUID. Existing JSONL continuation, source-rotation checks, revision/conflict accounting and the single source transaction are unchanged. An unchanged source still refreshes its existing checkedAt record.

The original request context covers source observation, ledger admission and transaction phases. A complete success or confirmed-COMMIT cleanup-error response must fit before either COMMIT. On size refusal, events/checkpoint and an unchanged source's checkedAt update are rolled back; a private directory or SQLite schema may already exist because native bootstrap precedes that transaction. No coverage fields are truncated to make a write fit.

After an acknowledged COMMIT, expiry cannot discard the complete result. If ledger close fails, USAGE_IMPORT_CLOSE_FAILED preserves committed:true, closed:false, the complete result, causeCode and retryOperation:false. The close flag records acknowledgment; it does not prove the handle is still physically open. A COMMIT that throws is not labeled confirmed, and a cleanup failure does not replace the original failure. The service performs no automatic retry, extra ledger readback, detail publication or network collection.

### Optional monitor integration

The [optional source bridge](../src/usage-monitor.mjs) exposes readUsageMonitorPanel, projectUsageMonitor, attachUsageMonitor and formatMonitorWithUsage. The reader performs one existing usage-summary read. Without a usage configuration, the bridge performs no ledger read and leaves the owner monitor record unchanged. The projection preserves exact decimal counters, measured/estimated subtotals, unknown-record counts, coverage and bounded detail pointers; it does not open task storage, import data or make model calls.

Usage scope defaults to project-wide observed events. A monitor integrator can supply explicit usageFilters using the canonical usage filter names and half-open UTC period semantics. The monitor's task, holder, role, owner-requirement and time filters are not inherited: their selection semantics differ from usage-event filters. Use the same explicit usage filters when requesting detail through shift_usage_page or the usage page CLI.

The attached report.usage section has its own snapshot and projection digest. It does not redefine the monitor dataVersion or delta: deltaSupported is false for this attachment, and atomicWithMonitor is false. Compact output always signals the attached section or its required detail, within the owner's existing output budget. The owner monitor can still retain its own report artifact; the usage projection's read-only behavior does not change that separate operation.

Freshness uses recorded source lastCheckedAt and an explicit integration-supplied maxAgeMs threshold. Missing clocks or threshold yield unknown freshness. lastImportedAt separately records the last changed import; an explicit unchanged-source recheck can advance lastCheckedAt without adding usage. These are integration function options and recorded source timestamps, not extra usage profile fields.

Check the monitor integration with an isolated project before enabling it for a team.

## 8. Validation and operational limits

From the source root, run `npm run test:usage`. Check the configured provider separately with representative data.

Private source exports, ledgers and billing data stay outside Git. Keep only the generic module, documented schemas and synthetic fixtures in the product repository. A project can retain numeric qualification receipts and source hashes under its own operations policy. No raw prompt/tool content is required for ordinary reporting.

No fleet transfer, unattended schedule, external telemetry service, price fetching, automatic conflict repair, hidden ChatGPT collector or causal savings claim is enabled. These are explicit extension boundaries, not silent substitutes for missing evidence.
