# Usage integrations and accounting research

Verified: 2026-12-06. Scope: the local-first Node.js 24 Usage & Efficiency module. This document supports [the normative supplement](usage-telemetry-spec.md); it records integration choices and accounting constraints, not a claim that every adapter or machine is qualified.

## Decision

Keep a provider-neutral local ledger and deterministic reporting in Shift. Reuse existing Shift measurement and stream-observer evidence. Use ccusage optionally for a configured-source summary import or independent cross-check. Keep OpenTelemetry as a versioned interoperability boundary. LiteLLM pricing and Langfuse export are optional; no mandatory proxy, server, SaaS account, new model invocation, or automatic external export is needed.

Implementation status in this branch: the native source adapters are listed in [usage.md](usage.md). A ccusage subprocess/import bridge, OpenTelemetry exporter, LiteLLM bridge and Langfuse export integration are not shipped. The external-tool options above are researched interoperability recommendations; they are not extra installed dependencies or currently callable source adapters.

An aggregate imported from another tool remains an aggregate. Do not invent individual requests, task attribution, or exact event times from daily/session totals. Do not merge aggregate snapshots into a request ledger until their overlap and coverage can be reconciled. The same operation observed by a CLI, proxy and collector is one operation.

## ccusage integration contract

Use an explicitly selected source/root and pinned version, with `--json --offline`. Set `CCUSAGE_TELEMETRY_DISABLED=1` in the child process environment. Official release telemetry is enabled by default; offline pricing mode alone is not the telemetry opt-out. Avoid changing global user settings. See [telemetry](https://ccusage.com/guide/telemetry).

Treat its cost as an API-equivalent estimate. JSON may encode an unpriced model as numeric zero with `missingPricing` or `unpricedModels`; Shift must display unknown pricing, not free usage. Preserve `storedCost` separately from calculated cost. A stored client estimate is not an invoice. Model breakdowns overlap row totals; report views also overlap. An unexplained `totalTokens` remainder is not a new priced token category. See [JSON schema notes](https://ccusage.com/guide/json-output).

Client-specific scope:

- [Claude Code](https://ccusage.com/guide/claude/): supported local project transcripts. Explicit configured roots take precedence; source retention limits historical completeness.
- [Codex](https://ccusage.com/guide/codex/): JSONL and compressed rollouts, including archived sessions and subagents. The importer must recognize active/archive copies and copied parent history. A missing parent/boundary makes fork accounting uncertain. Logged usage cannot recover absent compaction records. Native logs do not establish USD charges. Preserve a documented fallback model as a fallback, never as the known model.
- [Gemini CLI](https://ccusage.com/guide/gemini/): configured `GEMINI_DATA_DIR`, commonly `~/.gemini/tmp`, with per-project chat JSON/JSONL. Cache and thought accounting differ from Claude. Beta parser support is not a guarantee for every installed CLI version.

For Shift, ccusage is especially useful as a broad-source summary reader. Request-level attribution and exact cross-source deduplication still require stable source identities. When ccusage summaries are the only evidence, expose their source, period, models, limitations and aggregate scope rather than manufacturing request rows.

## Canonical token semantics

Store raw numeric usage alongside normalized fields, source/client version and per-field quality. Null means unknown. Explicit zero means the source reports zero under a recognized schema. Unsupported omissions must not silently become zero.

| Source | Canonical input | Canonical output | Subsets and limitations |
| --- | --- | --- | --- |
| OpenAI Responses usage | `input_tokens` | `output_tokens` | `input_tokens_details.cached_tokens` is part of input; `output_tokens_details.reasoning_tokens` is part of output. Do not add either again. Preserve cache writes and their 30-minute/12-hour subdivisions. Ordinary uncached input is input minus billed cache reads minus writes when all are known. |
| Anthropic Messages usage | `input_tokens + cache_creation_input_tokens + cache_read_input_tokens` | `output_tokens` | Input is reported in disjoint categories. Cache creation TTL details subdivide cache creation; they are not additional input. A complete total requires all relevant categories or a schema-defined omission rule. |
| Gemini GenerateContent usageMetadata | `promptTokenCount + toolUsePromptTokenCount`, where both components are known | `candidatesTokenCount + thoughtsTokenCount`, where both components are known | `cachedContentTokenCount` is included in prompt. Preserve tool-use prompt and thought counts separately. The current documented total spans all four primary components. Unknown components require limited coverage, not an invented complete total. |
| Codex response-level usage | Preserve the mapped `input_tokens` | Preserve the mapped `output_tokens` | `cached_input_tokens`, `cache_write_input_tokens`, `reasoning_output_tokens` are breakdowns. Cumulative context snapshots require their own accounting path; see below. |

Official references:

- [OpenAI Responses API usage fields](https://developers.openai.com/api/reference/resources/responses/methods/retrieve), [OpenAI usage/observability explanation](https://developers.openai.com/api/docs/guides/agents-api/observability), [cache accounting and cost formula](https://developers.openai.com/api/docs/guides/prompt-caching).
- [Anthropic prompt caching accounting](https://platform.claude.com/docs/en/build-with-claude/prompt-caching).
- [Gemini GenerateContent UsageMetadata](https://aistudio.google.com/api-reference/generate-content).
- [Codex protocol source](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/protocol.rs); this is a moving source reference, so runtime support must be qualified against the actual installed client's version.

The current OpenAI caching guide makes billed reads, writes and ordinary input disjoint. The 30-minute and 12-hour write counts sum to the write total; write rates replace the ordinary input rate for those tokens rather than adding a second charge. Preserve the write-TTL breakdown and use the qualified model/tier's prices. Older records without write fields require their own documented schema rule, or unknown disjoint uncached input.

All formulas above are schema-specific. They do not make a token from different tokenizers equivalent work. Preserve modality and provider/model identity. Compare workload efficiency only under the normative comparability contract.

## Claude Code and Agent SDK traps

The [Agent SDK cost guide](https://code.claude.com/docs/en/agent-sdk/cost-tracking) documents distinct scopes:

- Assistant messages may share one API message ID. Count that request once. Per-step output can be a placeholder from response start; do not certify it as final output.
- Result `usage` covers the current turn/main loop; it excludes subagents. Result `modelUsage` and `total_cost_usd` are cumulative and may include restored session history.
- Resume cost restoration changed at Claude Code v2.1.277. Clear/reset/new commands start a new accounting segment. Do not sum successive cumulative results.
- Error results can contain zeroed or incomplete counters. Retain prior confirmed evidence and mark the uncovered part unknown.
- SDK money fields are client-side estimates.

The [monitoring contract](https://code.claude.com/docs/en/monitoring-usage) provides `request_id`, `client_request_id`, `session.id` and usage on API events. Transcript `requestId` corresponds to API `request_id`; row `message.uuid` is different from API `message.id`. Event sequence is per process and can restart inside a resumed session. Cache TTL counters may be zero when breakdown is absent; the parent cache-creation count takes precedence over that ambiguity. `subagent_completed.total_tokens` describes its final request footprint, not its entire run. Request events/metrics must be scoped correctly.

[Transcript JSONL is explicitly internal and version-dependent](https://code.claude.com/docs/en/sessions#where-transcripts-are-stored). Prefer supported telemetry when already available. A transcript adapter needs versioned fixtures and a quality warning for incomplete output, finality or identity. Importing existing logs does not authorize turning on raw prompt/body logging.

Recommended request identity: namespaced provider identity plus server request/message ID, with aliases for available client IDs. Use source namespace/session evidence when global uniqueness is not established. Treat late records as revisions of that request, never additional calls. Prefer a demonstrably final observation over a partial one; conflicting finals remain a surfaced conflict, not a silent maximum.

## Codex cumulative usage and fork handling

The [official protocol source](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/protocol.rs) defines `TokenUsageRecord` with `response_id`, `thread_id`, `turn_id`, `session_id`, `root_turn_id`, model, per-response `usage`, and cumulative turn/thread usage. When available, use response identity and per-response usage. Do not also add turn/thread totals.

Older `TokenUsageInfo` has `total_token_usage` and `last_token_usage`. The source accumulates the former from the latter. One event can also carry rate-limit information; repeated snapshots are not automatically new requests. The `last_usage_includes_reasoning` flag concerns retained reasoning in context accounting, not an instruction to add reasoning to output. A synthetic context-full path can set only `total_tokens`; that is not complete measured token consumption.

Shift's cumulative adapter should:

1. Maintain a checkpoint for the logical source/session and generation, independent of file path.
2. Use a single qualified representation: per-response events where complete, otherwise cumulative differences within a known segment. Do not sum both last and total.
3. Treat unchanged snapshots as no new observed consumption. Treat decreases/reset/truncation as a boundary to investigate; never clamp negative differences to zero and silently continue.
4. Exclude copied fork history only with parent/boundary evidence. Count new child requests once. If history cannot be reconciled, expose uncertainty or keep the ambiguous aggregate outside additive totals.
5. Deduplicate active/archive/compressed copies and moved files by logical source identity.
6. Do not infer request count from cumulative updates: a delta can cover multiple calls.

These are implementation requirements derived from the protocol and [ccusage's documented Codex handling](https://ccusage.com/guide/codex/), not a claim that all older rollout variants are supported.

## OpenTelemetry export mapping

Use the OpenTelemetry GenAI semantic conventions appropriate to your collector version.

- `gen_ai.client.inference.usage.input_tokens`
- `gen_ai.client.inference.usage.output_tokens`
- `gen_ai.client.inference.usage.cache_read.input_tokens`
- `gen_ai.client.inference.usage.cache_write.input_tokens`
- `gen_ai.client.inference.usage.reasoning.output_tokens`

The last three report subsets. The `operation.input_tokens` and `operation.output_tokens` histograms describe distributions, not the primary total/cost accounting path. Record known positive contributions, including consumption on failed operations; use unknown modality when necessary. Avoid summing agent, inference and gateway spans describing the same operation. Sampled traces cannot establish complete totals.

The exporter must expose its mapping version and preserve the local ledger's richer provenance/unknown coverage. Do not silently mix legacy and current instruments in one total. High-cardinality task/session IDs belong in bounded evidence/traces rather than uncontrolled metric dimensions.

## Pricing, byte measurements and overhead

LiteLLM's [token utilities](https://docs.litellm.ai/docs/tokenize) and [cost helpers](https://docs.litellm.ai/docs/completion/token_usage) are useful, but a tokenizer fallback is an estimate. Provider counting endpoints may be network calls; do not invoke them merely to fill a missing field. Pricing tables are community-maintained and can lag. Pin source/effective date, model/tier, currency, cache rates and any inferred model alias. A local API-equivalent estimate must remain separate from actual billing and subscription allocation.

Langfuse can [ingest usage and cost or infer cost](https://langfuse.com/docs/observability/features/token-and-cost-tracking); that does not make inferred cost authoritative billing or discover missing browser-chat tokens. Export metadata/counters only by default, with an explicit destination. Ordinary ChatGPT content estimates cover only accessible text under a named tokenizer/version; unseen context and reasoning remain unknown.

Measure overhead with existing permitted local data and synthetic fixtures, without new model calls: processed bytes/records, elapsed wall time, process CPU/RSS or clearly labeled approximations, peak retained state, checkpoint/report sizes and output bytes. Use identical input snapshots and cold/warm conditions when comparing. No numerical overhead claim is made by this research. UTF-8 bytes of a serialized payload are a byte measure; only a measured transport boundary establishes transport bytes.

## Efficiency claims and closed capture evidence

A complete import means the selected source records were processed. It does not prove that every attempt, agent, model call or recovery step belonging to a task was captured.

Before a qualified closed-capture verifier exists, report measured baseline/candidate amounts and observed deltas, with the supplied workload/settings assumptions. Keep verified savings unavailable. If a conditional observed reduction is shown, name it as conditional, keep it separate from `savingPercent`, and list the operator declarations on which it depends. Matching a scope digest or supplying an evidence filename alone does not establish capture completeness.

A future closed-capture receipt should bind, at minimum:

- receipt schema/version, capture identity, project, variant, task, run and every included attempt;
- fixed start/end boundaries, clock basis, and source manifests with source/client versions and stable identities;
- exact source content hashes, covered record ranges/checkpoints, deduplication policy, and the resulting report snapshot hash;
- expected versus observed requests/attempts, clean closure, missing/error/truncated records, conflicts and explicitly excluded sources;
- capture scope and the mechanism that proves all permitted execution routes inside that scope were observed;
- authoritative outcome snapshot, task revision, acceptance evidence and any required author acceptance.

The verifier must check those bindings against actual evidence. Unknown tokens, unobserved routes, failed closure or unmatched attempts prevent a verified token-saving claim. Normal ChatGPT's inaccessible internals remain outside proof, regardless of how complete a local tool log looks. Any equivalence of workload, settings, cache conditions and success criteria that is only declared must remain labeled as such.

Use a pinned cohort of accepted tasks and include its failed/retried attempts. No denominator is inferred from filenames, exit code zero or a successful parser run. Unassigned usage, an incomplete view, a narrowed time/model/agent filter, mixed tokenizer systems and a zero accepted-task denominator prevent a complete per-accepted-task efficiency ratio. Summed request durations are not elapsed workflow time; parallel/nested work needs a separately defined wall-clock measurement.

## Additional provider metadata caveats

The current [Claude SDK Usage reference](https://code.claude.com/docs/en/agent-sdk/typescript#usage) includes `output_tokens_details.thinking_tokens`. Its meaning is a retokenized thinking breakdown; streamed assistant values can be placeholders, and a result value of zero can mean no provider breakdown. Preserve those distinctions rather than certifying an exact generation count or known zero.

[Anthropic's assigned service tier](https://platform.claude.com/docs/en/api/service-tiers) is per request. A single categorical value on an aggregate does not establish that every included request used one tariff. [Google's SDK UsageMetadata](https://googleapis.github.io/js-genai/release_docs/interfaces/types.UsageMetadata.html) distinguishes Gemini API `serviceTier` from Vertex `trafficType`; do not interchange them or infer tier from model name. SDK field naming may also differ from raw REST payloads, requiring a separate versioned mapping.

## Efficiency reducer and recovery evidence

`src/usage-efficiency.mjs` exposes the pure function `deriveEfficiency(records, { outcomes, recoveryReceipts })`. It accepts a reconciled ledger view (at most 100,000 records) and performs no file access, network access, model calls, task updates or clock observations. Duplicate event identities must be reconciled by the ledger first. Missing metrics remain unknown, exact decimal counters remain strings, and measured and estimated subtotals stay separate. Phase summaries include all canonical metrics and the observed provider/model identities; mixed token systems are not treated as comparable.

Classification uses only explicit `event.phase`: `development`, `coordination`, `testing`/`qa`, `context-recovery`/`recovery`, otherwise `unclassified`. Roles, tool names and content are not classified heuristically. Distinct observed attempts use the project/task/attempt identity and preserve their agent and session identities. Version 1 leaves terminal attempt outcomes unknown: final usage means finalized accounting, not success; abandoned work cannot be inferred from silence. Known task classifications are separately reported as accepted, awaiting author, verified but unaccepted, unverified, or missing. Only a `shift-task-store` snapshot with matching project/task identity can supply these outcomes. Missing outcomes are not failed tasks.

Observed run counts require actual run identities and matching trusted task-store inspections. A verification reference alone does not establish a run. A current run is counted as technically verified only when its task's technical-acceptance confirmation matches the run ID, evidence and verification time; this prevents a prior rejected attempt's retained verification from verifying a later run. Archived runs use the verification attached by the task store when that run was archived. Operational completion is still distinct from task acceptance.

Recovery receipts have this minimum shape (identifiers below are illustrative):

```json
{
  "schemaVersion": 1,
  "projectId": "example-game",
  "taskId": "example-task",
  "predecessorSessionId": "session-before",
  "successorSessionId": "session-after",
  "successorStartedAt": "2026-12-06T11:00:00.000Z",
  "firstVerifiedActionAt": "2026-12-06T11:00:10.000Z",
  "verificationRef": "verification:example-receipt",
  "observationSources": {
    "successorStartedAt": "observer:session-after:start",
    "firstVerifiedActionAt": "task-store:example-task:verification"
  }
}
```

Both distinct sessions must be observed under the same project and task. The verification reference must match the authoritative `lastVerified.verification` reference and `task.evidence`; exactly one optional `verification:` prefix is normalized. The endpoint must equal the authoritative `lastVerified.at` timestamp, and a known verifier session must be the successor. Explicit clock source references are required. The pure reducer does not open or authenticate those references: the start clock is an observer-receipt measurement supplied by the caller, while the endpoint is linked to task authority. A caller-provided arbitrary endpoint with a valid evidence name is rejected. Missing clocks, invalid calendar dates, submillisecond precision, conflicting receipts, different task/project/session identities and negative intervals produce unknown values with reasons.

The resulting field is `successorToVerifiedActionMs`. The input name `firstVerifiedActionAt` is retained, but `firstVerifiedActionProven` remains false: a task snapshot proves the matching verification endpoint, not that no earlier action occurred. Disappearance time and downtime remain unavailable. The aggregate `totalLatencyMs` is the sum of supported intervals, not elapsed project time or a causal estimate of recovery cost. Duplicate receipts for one successor and verification count once; conflicting claims for that identity are excluded. The pure reducer accepts at most 10,000 receipts. The current project-profile interface has a stricter limit of 1,000 recovery receipts and 1 MiB for that configuration array. Detail lists are capped at 100 items with explicit omitted counts.

## Gemini modality mapping correction

Verified against the [Google GenerateContent reference](https://aistudio.google.com/api-reference/generate-content) on 2026-12-06. Its usage metadata supplies four modality arrays, with TEXT, IMAGE, VIDEO, AUDIO, DOCUMENT and MODALITY_UNSPECIFIED counts. Cached content belongs to the prompt; it is not additional input. The request total comprises prompt, tool-use prompt, candidates and thoughts. Candidate modality details do not classify the separate thought count.

| Provider array | Normalized partition | Partition total |
| --- | --- | --- |
| promptTokensDetails | prompt | promptInputTokens |
| cacheTokensDetails | cache | cacheReadTokens, a subset of the prompt |
| candidatesTokensDetails | candidates | candidateOutputTokens |
| toolUsePromptTokensDetails | toolUsePrompt | toolInputTokens |

The corrected normalizer adds bounded modality metadata: schemaVersion 1, provider google, overall status, recomputed knownNonText, four partitions and fixed diagnostic codes. Each partition contains a missing, valid, unverified or invalid status, enum-keyed exact decimal counts and fixed reasons. The exported sanitizeUsageModality(value, metrics) checks the shape, component totals, aggregate consistency and cache subsets again; it does not trust supplied derived flags. Unsupported metadata versions return null. Recognized malformed metadata remains explicitly invalid. No prompt, response, arbitrary modality string or content field is preserved. Numeric raw fields use only the four documented array names and bounded entry indexes.

A missing array remains unknown. An empty array establishes zero modality components only when its reported partition total is also known zero. Exact combined audio/image metrics require complete, consistent partitions for the relevant input/output scope; cached modality counts are never added again. Unknown thought modality prevents a complete output-modality claim. A reported AUDIO count can therefore remain visible in partition metadata even when the complete audioInputTokens metric is unknown.

Pricing continues to support explicit local token tariff scenarios. Known positive image, audio, video or document counts require modality-aware pricing and return MODALITY_PRICE_REQUIRED; this change does not implement such tariffs. Malformed, duplicate, inconsistent or contradictory data returns MODALITY_BREAKDOWN_INVALID. A positive unspecified component returns MODALITY_BREAKDOWN_UNVERIFIED. Freshly mapped records with absent arrays may retain the existing conditional owner-supplied tariff scenario, with MODALITY_BREAKDOWN_INCOMPLETE explicitly listed; that amount does not establish a text-only request or a bill.

Older Google rows can lack modality metadata because the earlier mapper discarded the arrays. They remain unpriced with MODALITY_MAPPING_UNAVAILABLE when evaluated against an otherwise applicable local tariff. The ledger must not fabricate a new missing-array marker for those rows: missing original data and discarded original data are different situations. The current unchanged-source import fast path does not re-normalize historical rows, so repeating the ordinary import alone does not recover them. Historical refresh needs separately verified original source evidence and a dedicated provenance-preserving migration; no such migration is shipped by this correction.
