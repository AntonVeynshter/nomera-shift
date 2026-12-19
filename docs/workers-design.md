# Design and measurement notes

Read the [operator guide](workers.md) for configuration, safety and recovery. This extension adds advisory execution and retrieval to the existing coordination model. The acceptance boundary stays with the native task protocol.

## Decisions

| Choice | Reason and ongoing cost |
| --- | --- |
| Strict TypeScript on Node 24 | The existing CLI, server, Store, usage normalizer and release code are ESM. TypeScript adds compile-time checks and fits their process model. Go offers easy binary deployment but needs an extra bridge to the Store, platform builds and parallel policy maintenance. Rust offers tight memory control but requires a native build and packaging matrix. Neither solves dominant API latency or avoids SQLite contention. These are engineering judgments, not cross-language benchmarks. |
| Generated ESM checked into source | Installed clients can run the shipped modules immediately, including from an npm archive. Native [Node type stripping](https://nodejs.org/api/typescript.html) has restrictions inside dependencies. The price is a rebuild and drift check whenever the typed source changes. Edit `workers/*.mts`, run `npm run build:workers`, then `npm run check:workers`. Acceptance should rebuild from a clean checkout and check `git diff --exit-code -- src/workers`. TypeScript and Node declarations are development dependencies. Runtime validation uses the existing MIT-licensed Zod package. |
| Same SQLite authorities | Knowledge versions, index and cursor live in the task database. The existing usage database owns worker settings, dispatch attempts, queue and reservations next to normalized usage records. Native tasks, claims, releases, comments, event receipts, roles and review are accessed through Store. No server, second task system, external vector store or broker is required. |
| Optional event consumer | Synchronous model calls in existing CLI paths would block unrelated tasks. Opportunistic processing alone makes no progress when clients are idle. The loop polls durable native events and the decision cursor. Most installations can start with one-shot ticks. No event listener runs in ordinary clients. Knowledge can run alone. |
| SQLite FTS5 with immutable revisions | [FTS5](https://sqlite.org/fts5.html) supports local lexical ranking with the Unicode tokenizer. Token matches, authority, scope, category and recency influence rank. Ownership and scoped conflicts remain inspectable. No embeddings or model are needed. This cannot find arbitrary paraphrases or provide full language-specific segmentation. |
| Explicit provider wires | Each wire implements one request encoder and response decoder in `workers/providers.mts`. The registry, feature declaration and validation schema bound the capabilities. To extend it, add a wire, explicit endpoint rules, a decoder, billing mapping and protocol fixtures. Provider credentials and HTTP bodies never belong in the persisted policy overrides. |
| Conservative uncertainty | Usage normalization, event validation and cost estimation are reused. The ledger admits a dispatch and its hold in one SQLite write. No lock spans a provider call. Settlement commits the usage event and validated continuation together. The shared cost estimator handles pricing. The attempts table adds reservations, separate service fees and unresolved delivery. No global transaction spans the network, Store and ledger. |

## Recovery model

1. Read native changes after the committed cursor. Insert unique role/model/event operations and advance that cursor in the same usage transaction. A manual request stores the operand digest and original IDs. Execution never treats an assignment renewal as productive work.
2. Select work under a SQLite writer lock. Check the operator policy digest, enabled state, concurrency and provider limits. A claim-mode binding uses the existing assignment generation and revision. Assist mode does not displace a holder.
3. Build the approved prompt, recheck source restrictions, validate capabilities, and reserve the maximum allowed input, output and explicit charges. Mark dispatch before handing requests to the network. A crash in this narrow gap can cause a conservative hold even if nothing was sent.
4. Save validated source references, search results or bounded tool requests at each step. The next step rebuilds approved context. An expired pre-send lease is checked against the original deadline, including for a disabled role. An elapsed deadline ends the operation and releases its own claim. An expired dispatched attempt becomes unknown. Explicit rejection can use the configured bounded backoff. Invalid usage or a lost paid response requires manual reconciliation. Cancellation cannot guarantee a provider refund.
5. Apply an advisory comment with a stable request ID, a content-derived correction key and a separate knowledge record when authorized. Read recorded effects before recovery. Changed task revisions can prevent delivery. A saved result is available for investigation even if subsequent publication fails. A linked correction can schedule one review of its parent. Rechecks cannot recursively create other tickets.

## External references and reuse review

The following sources informed the design. This is a review of published interfaces and code licenses. No third-party agent runtime is embedded, and these products were not benchmarked head-to-head.

| Reference | Useful idea | Integration and licensing considerations |
| --- | --- | --- |
| [Paperclip](https://github.com/paperclipai/paperclip) and [heartbeats](https://docs.paperclip.ing/guides/welcome/key-concepts/) | Wake on relevant work and show budget state. | MIT. Its company, task and agent service would duplicate project authority. |
| [OpenAI Agents SDK for JS](https://github.com/openai/openai-agents-js) and [tracing](https://openai.github.io/openai-agents-js/guides/tracing/) | Explicit tool boundaries and typed results. | MIT. A second runner and tracing pipeline would require additional privacy controls. |
| [Claude Agent SDK](https://github.com/anthropics/claude-agent-sdk-typescript) | Separate tool authorization from model requests. | The TypeScript SDK is subject to [commercial terms](https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/LICENSE.md). A coding-agent process and shell capability exceed advisory needs. |
| [Vercel AI SDK](https://github.com/vercel/ai) and [tool calls](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling) | Schema-driven tools and step bounds. | Apache-2.0. A strong alternative for more provider types. Extra adapters and retry semantics must fit the reservation contract. |
| [LiteLLM](https://github.com/BerriAI/litellm) | Compatibility layer and consistent usage. | MIT core with separately licensed enterprise material. An existing approved proxy can use the compatible wire. Shift does not install a proxy. |
| [LangGraph](https://github.com/langchain-ai/langgraph) and [durable execution](https://docs.langchain.com/oss/python/langgraph/durable-execution) | Preserve step results across interruption. | MIT. A graph/checkpoint runtime is unnecessary for the bounded request loop. |
| [CrewAI](https://github.com/crewAIInc/crewAI) | Role-oriented instructions. | MIT. A Python role and task runtime would duplicate existing grants and lifecycle. |
| [AutoGen](https://github.com/microsoft/autogen) | Distinct participants for design and critique. | MIT code and CC BY 4.0 documentation. A team conversation runtime adds message state without solving native task acceptance. |
| [Mem0](https://github.com/mem0ai/mem0) | Extract and consolidate observations. | Apache-2.0. Model extraction and vector retrieval add cost and dependencies for exact API and failure lookups. |
| [Letta](https://github.com/letta-ai/letta) | Keep working context small and durable memory inspectable. | Apache-2.0. Stateful agents introduce another context lifecycle. |
| [Graphiti](https://github.com/getzep/graphiti) and [temporal graph documentation](https://help.getzep.com/graphiti/getting-started/welcome) | Preserve supersession and temporal validity. | Apache-2.0. A graph backend and entity extraction are unnecessary for explicit links. |
| [LLM](https://github.com/simonw/llm) | Local CLI, model adapters and explicit plugin choices. | Apache-2.0. The Python CLI is a useful reference. It does not own this project's roles or budgets. |

## Provider contracts and financial limits

- [OpenAI structured outputs](https://developers.openai.com/api/docs/guides/structured-outputs), [reasoning](https://developers.openai.com/api/docs/guides/reasoning) and [web search](https://developers.openai.com/api/docs/guides/tools-web-search/) inform Responses payloads, token subsets and tool selection. The implementation uses a separately approved search request to prevent a model from choosing what to disclose.
- [Anthropic Messages](https://platform.claude.com/docs/en/api/messages/create), [prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) and [untrusted tool results](https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-async-tool-output-safely) inform content blocks, separate input/cache counts and trust boundaries. [Ollama compatibility](https://docs.ollama.com/api/openai-compatibility) illustrates why compatible services require explicit capabilities.
- [OpenAI organization costs](https://developers.openai.com/api/reference/resources/admin/subresources/organization/subresources/usage/methods/costs) and [Claude usage and cost analytics](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api) are suitable reconciliation references. A cost report does not authorize or guarantee a bonus-only debit for the next request. The operator does not grant organization-admin credentials here. See [OpenAI prepaid billing](https://help.openai.com/en/articles/8264644-setting-up-and-managing-prepaid-api-billing) and [Claude billing](https://support.claude.com/en/articles/8977456-how-do-i-pay-for-my-claude-api-usage) for account controls.

## Reproducible measurements

Use `npm run measure:workers` from source. The workload creates 25 synthetic tasks, indexes their first 50 projections and stores 72 documents across twelve labeled queries with weaker alternatives. It performs 48 searches and alternates enabled and disabled reads in the same process, with warmup. The control is the same Shift code with its optional knowledge section absent. The context comparison reads three matching records in full, including JSON pages, then compares their serialized UTF-8 bytes with the knowledge hints alone. This is an example of a particular reading strategy, not a token billing claim.

| Observation | Development sample on macOS, Node 24.22.0 |
| --- | ---: |
| First index / unchanged pass | 28.94 ms / 3.06 ms |
| Incremental database growth across the fixture | 802,816 bytes |
| Search median / p95 | 2.00 ms / 2.98 ms |
| Correct first result / correct within three | 12 of 12 / 12 of 12 |
| Matches for one absent diagnostic | 0 |
| Median task brief without / with hints | 1.68 ms / 2.55 ms |
| Median task show without / with Knowledge | 12.78 ms / 12.36 ms |
| Three complete records / embedded hints | 10,521 bytes / 370 bytes |
| Read calls for complete records / enriched brief | 10 / 1 |

A separate `npm run demo:workers` simulates a boundary error, retrieves a partial answer, launches research, checks a reference, finishes native work, detects a regression, creates a correction, rechecks, records verified evidence, hands off to a new session and identifies duplicate investigations. It asserts five model calls, one search, 1,465 USD micros in test charges and zero real spend. Its scripted answers check wiring and validation. They do not measure actual model judgment.

## Limits to consider before deployment

- This is a trusted local operator model. The operator file and launch environment are security boundaries. Shell access to those resources is privileged. Exact URL membership limits invented references but cannot verify the interpretation of a source. No model evaluation proves a prompt-injection defense.
- Documents are rechecked for permission and identity. The index stores bounded snapshots, not a complete archive. Large documents, old imported events without retained content and historical revisions may require consulting original records. Curated records use explicit provenance. Automatic contradictions are limited to explicit links and comparable claims.
- The model sees only the approved context. Provide a reviewed patch and test log for code reviews. The worker does not check out Git, run builds or generate screenshots. A tool call causes a new bounded request with the approved result and prior request description. Sessions are not stored at the provider by this application. Provider retention policies still apply.
- Budget windows are local, in USD, across one project's worker operations. Other tools and projects are outside these ceilings. The usage summary may report partial coverage when no external usage sources are configured. Billing reconciliation, price changes, unsupported modalities, overrun suspension and unknown paid attempts deserve operator review. No live provider behavior was verified in this offline exercise.
- Back up both existing project databases together when workers have stopped. The legacy task-only export is not a worker or knowledge backup. Do not copy queue state to a second active installation.
