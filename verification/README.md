# Verification guide

The code changes use the existing event journal, task assignment generation, request receipts, trusted inspection, budgets and Knowledge projection. Read the [user workflow](../docs/handoffs.md). This directory is for developers. The installed CLI has no verification hook or Java requirement.

## Reproduce from a source checkout

Use Node 24 with SQLite and FTS5 and the locked npm development dependencies. All new functional source is strict TypeScript. Rebuild the checked-in ESM after changing `workers/*.mts`. The adapter files remain JavaScript.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run build:workers
npm run check:workers
npm run check:verification
npm run test:handoff
npm run demo:handoff
npm run test:generated
FC_SEED=908172 npm run test:extended
npm run verify:mutations
npm run measure:handoff
```

PowerShell users can set the same variables using `$env:FC_SEED = '908172'`. Clear overrides after use. The full integration command is `npm test` at independent acceptance. It includes the ordinary regression file and excludes TLC, deliberate mutants, the benchmark and long randomized jobs.

For a supplied failing seed choose the same tier, locked dependency versions and group. Set `FC_GROUP`, `FC_SEED` and `FC_PATH` to the values in the failure, for example `FC_GROUP=release FC_SEED=17321 FC_PATH=0:0:0 npm run test:generated`. A path from a failing mutant may cease to identify a failure in a repaired build. Use `npm run verify:mutations` to recreate the fault first. `FC_RUNS` overrides the run count per selected group. Fast-check shrinks inputs and action lists. Its local minimum can depend on the shrink order. Keep the reduced behavior as a named regression, without any real project data. The tests never load production tasks, configured providers or a hosted model.

For TLC use a local Java runtime (tested with Java 21) and the official [v1.8.0 tools jar](https://github.com/tlaplus/tlaplus/releases/download/v1.8.0/tla2tools.jar). No jar or runtime is shipped. The launcher checks its SHA-256, `b6cd3c359d6b9f5ee8af6699fb8e0e87606cbbff644954fbe79fd8f4b68da6f7`. Set `JAVA_HOME` if Java is outside PATH.

```sh
export TLA_JAR=/absolute/path/to/tla2tools.jar
npm run verify:models
npm run verify:faults
TLA_MODEL=Handoffs npm run verify:models
```

A normal run requires clean termination and a successful TLC verdict. The fault run changes the constant in disposable copies. It requires a safety or temporal counterexample and rejects an infrastructure failure. To inspect an individual trace, copy the matching pair of files to a scratch directory, set `Fault` in that copy to the one-based position in `check.mts` and run `java -cp "$TLA_JAR" tlc2.TLC -workers 1 -seed 42 -config Assignment.cfg Assignment.tla` there, substituting the relevant module name.

## Boundaries of the checks

These are six finite transition systems. TLC enumerates reachable states with fingerprinting and checks temporal properties under the declared fairness conditions. There is no machine-checked inductive theorem, unbounded refinement proof or claim about all SQLite, network and process executions. Counts are separate state spaces. Their sum is a workload measure. It is not a composed state count.

| Module and finite bound | Safety checked in `Safe` | Progress checked in `Progress` and assumptions | Distinct states |
| --- | --- | --- | ---: |
| Assignment, one job, two holders, three grants, two progress updates | At most one lease, matching generation, saved progress, one result per finish receipt. Recovery cannot clear a successor. | Weakly fair take and finish. The finite run eventually finishes or exhausts the grant bound with no live holder. Exhaustion is not a successful finish. | 64 |
| Handoffs, three authorized tasks, two editions, one transfer, four work levels | Every current edition reaches each intended task. Withdrawal and replacement remove visibility and preserve history. Local reads, retry and transfer do not hide another task. | Weakly fair reconnection. A live edition becomes reachable online or is superseded or withdrawn. No promise that a human reads it. | 10,244 |
| Queue, three jobs, normal, disabled and two-node cycle configurations | Only available work with completed prerequisites runs. Cycle diagnosis is sound for this topology. | Weak fairness per enabled job and diagnostic. The independent job progresses, the normal queue drains and the two-node cycle is reported. | 12 |
| Workers, one operation, one configuration change, one dispatch | At most one attempt and publication, no lost committed release, no new effect after cancellation. | Weakly fair recovery and strong fairness for recurring online execution and cleanup opportunities. A reply can be unknown. Terminal work releases its own claim and a confirmed release converges to done. | 60 |
| Budget, two competing requests, one unit, one rollover | Atomic admission, unique settlement, no automatic resend, unknown holds carry across the boundary until settlement evidence. | Weakly fair reservation and timeout. Sent requests leave sent. An external settlement may never arrive. | 93 |
| Knowledge, one fact, one reopening, evidence loss or change, one owner decision | Eligibility, generation and proof gate current facts. Owner resolution takes precedence. Reindexing has one logical row. | Weakly fair indexing after the finite updates converge. The cache eventually agrees with the source. | 138 |

### Two paper arguments, independent of bounded enumeration

These inductions concern abstract rules with `Fault = 0`. They do not prove a correspondence between implementation traces and the rules.

**Visibility for one replacement chain.** Fix any nonempty finite set of authorized recipient tasks. Permit any finite number of editions in `Handoffs`, keeping the guards and atomic actions unchanged. Write `A = history minus removed` for the active set. The invariant is that history is the prefix from 1 through `last`, `A` is empty or the singleton containing `last`, and each recipient sees exactly `A` after excluding the sentinel zero.

Initially the prefix and all visible sets are empty. If a send is enabled, there is no predecessor or the last edition is active. The action appends one fresh number, retires the predecessor when present and assigns that number to every recipient. This gives exactly the new singleton and preserves the prefix. Withdrawal removes the sole active number and clears all visible fields while leaving history unchanged. Acknowledgment, observation, transfer, retry, disconnect, reconnect and stuttering change none of the relevant fields. These cases exhaust the transitions, proving the invariant by induction on trace length. This requires a fixed audience, atomic journal transitions and stable task identities. It establishes no guarantee of human attention, permission changes, pagination or interaction between independent chains.

**Unit reservation bound.** Generalize `Budget` to any finite set of distinct one-shot operations, a fixed positive integer cap `B`, an admission check `Used < B`, and monotonically increasing, never reused period IDs. Assume serialized rechecks at reservation and at most one unit per actual settlement. The invariants are `Pending = charge` and `Used <= B`, with `Used` the cardinality of the union of all outstanding holds and settled paid operations born in this period.

Both sets start empty. A plan records intent only. Reservation removes a still-new operation from the plan set, adds one pending operation and one identical hold, and can raise usage by one only from a value strictly below `B`. A timeout preserves its hold. Settlement requires a pending operation, removes that hold and moves the operation to a terminal state. It adds at most one current paid member in exchange and cannot settle that operation again. Retry and stuttering change neither set. Advancing the period drops previously settled members and keeps all outstanding holds. This proves both invariants by induction. A reduced cap, higher final provider charge, clock rollback and non-atomic admission are outside the argument. Tests cover selected cases separately.

### Where the models meet

* Assignment supplies the current generation to Handoffs and Workers. The concrete fence also contains a task revision and assignment identity. Journal sequences order proofs, replacement and cancellation. The multi-process tests exercise this boundary in the real store.
* Queue readiness precedes assignment. The models assume available storage, execution capacity and a fair scheduler. A disabled role with an unmet prerequisite cannot unblock its own dependents. Longer or changing graphs belong to the native graph and integration tests.
* Workers never convert a timeout into permission to spend again. Budget models one quoted unit per admitted operation. The implementation uses integer micro-units, provider limits and separate UTC periods. Variable tariffs, spend above a quote and reduced limits require implementation tests. Lowering a cap cannot undo an existing hold.
* Knowledge reads current evidence, while Handoffs preserves audit history. The search projection cannot certify provider output, authenticate an artifact or infer that a person acted. The application must enforce permissions, causal links and trusted evidence.

The abstraction assumes atomic durable local commits, no external rewriting of the journal, stable request identity, a coherent clock for leases and billing, correct trusted verifiers, and eventual availability only where the progress property requires it. Lost replies and offline processes are allowed. A fair environment does not guarantee a provider's exactly-once behavior. No liveness guarantee is made for absent staff, exhausted budgets, a permanently broken disk or an unavailable provider. A changed scope, larger bound or new retry rule needs an explicit rerun.

## Implementation checks

The reference state tracks holder index, generation, last progress, publication IDs, read membership and the current set. It has no SQL, role policy engine, scoring logic or worker implementation. `fc.asyncModelRun` drives real Store commands. After each step the test reads both tasks through the CLI and compares the journal and projected brief. A controlled clock forces expiry. Other properties exercise removal of roles, Knowledge revisions and reindexing, UTC month ends, changing budgets, parallel mocked calls, old-period unknown holds, loss of a reply, cancellation, retry, recovery after transfer and concurrent writers. Worker tests reconstruct the gap between two durable writes in disposable databases. Child clients share a start barrier and real SQLite. A seed fixes generated inputs, while OS scheduling and fresh session identities remain outside the seed.

`npm run demo:handoff` uses a simulated trusted inspection and real event storage. It records preparation, publishes once, checks three personal summaries, links actual observations, leaves one recipient silent, transfers a third, and exits a child process with status 73 after committing a correction without returning its reply. A retry returns the prior receipt. The organizer sees three current recipients and the earlier work in history. A second case separates technical acceptance, owner approval and reopening. The scenario models a process exit, without simulating hardware loss or a real external delivery.

### Negative controls

`verify:mutations` uses a temporary copy under the checkout for each code substitution, restores the copy between cases and removes it at the end. Each selected clean group must pass first. A failing process counts only if it reports the intended assertion with a counterexample and shrink details. No working source file is modified. The substitutions isolate historical fault mechanisms. They are not benchmarks of the exact old releases.

| Fault family | TLC witness | Seeded implementation check | Additional integration boundary |
| --- | --- | --- | --- |
| Missing progress on wait with release | Assignment 1 | `release` loses the checkpoint | Long histories, older journal formats |
| Stranded claim or stale cleanup | Workers 3, Assignment 2 | `recovery` skips cleanup, also checks a successor | Concurrent clients, timeout, storage errors |
| Disabled first role | Queue 1 | `queue` selects an orphan | Real role policy and cursor pagination |
| Confirmed publication retired | Workers 1 | `delivery` drops the applying receipt | Process boundaries and changed policy |
| Parallel overbooking | Budget 1 | `budget` ignores outstanding holds | Real SQLite writer admission and billing calendars |
| Duplicate event result | Assignment 3, Handoffs 4 | `journal` duplicates a projected event | Short receipt expiry, transport retries |
| Stale fact | Knowledge 1 | `knowledge` ignores withdrawal | Changed files, manual evidence, access revocation |
| Missing recipient | Handoffs 1 | `journal` loses the first address | Response framing, snapshots, bound MCP |

A model counterexample alone says that a design would allow the fault. Only a failing implementation check links a symptom to executable code. Size limits, CLI help, packaged branding, redaction rules, operating system behavior and exact SQL transactions require integration coverage.

## Design decisions and alternatives

The failure was a mismatch between the place where a result was recorded and the places people read. A new search ranking, a longer note excerpt or an instruction to poll all source tasks leaves the routing decision implicit. Copying one report per recipient makes correction and withdrawal a multi-write operation. A new task per delivery would change queue ordering, verification and workload counts.

A task is the smallest durable address in this system. A role can have many independent assignments and can disappear. An actor can rotate, and an assignment can expire before its recipient returns. Role and session views are useful selectors, while the actual write lists explicit task IDs. The sender does not acquire a recipient's task, overwrite the recipient's plan or satisfy a dependency. A recipient can relate a work event to a particular edition when the relationship is known. Automatically selecting the next event would give false credit for unrelated work.

The native request journal already retains an immutable receipt identity and event sequence. The request namespace uses its existing unique index. An operation check prevents a similarly named comment from becoming a delivery. Source writes check the source revision and guard the observed recipient cards. Recipient writes check their own lease and guard the source against replacement. A compact notice is a projection. The original report lives in one event, with a reference from each receipt. The optional search index contains a derived observation. No new durable table, server, process, polling loop or user confirmation is required.

The [Paperclip issue workflow](https://docs.paperclip.ing/guides/day-to-day/issues/) and [inbox policy](https://docs.paperclip.ing/reference/api/inbox-agent-policy/) informed explicit routing. [Temporal message passing](https://docs.temporal.io/encyclopedia/workflow-message-passing) distinguishes sending from receiving a result. [LangGraph interrupts](https://docs.langchain.com/oss/javascript/langgraph/interrupts) illustrate resumable state and why effects before a restart need replay protection. These projects have MIT-licensed repositories ([Paperclip](https://github.com/paperclipai/paperclip/blob/master/LICENSE), [Temporal](https://github.com/temporalio/temporal/blob/main/LICENSE), [LangGraph JS](https://github.com/langchain-ai/langgraphjs/blob/main/LICENSE)). Adopting another workflow runtime, checkpoint store or issue system creates extra state ownership and upgrade work. None is bundled.

The [AWS design experience](https://www.amazon.science/publications/how-amazon-web-services-uses-formal-methods) supports modelling the decisions that are hardest to review. [Microsoft Coyote](https://microsoft.github.io/coyote/overview/how/) illustrates controlled interleavings but targets .NET. [FoundationDB simulation](https://apple.github.io/foundationdb/testing) motivates controlling time and failure points. The existing injected Store clock, isolated SQLite fixtures and provider mocks give useful control without emulating an entire environment.

* [TLA+ and TLC](https://docs.tlapl.us/using%3Atlc%3Astart) are established tools for explicit-state checking and temporal counterexamples. The [tools repository](https://github.com/tlaplus/tlaplus/blob/master/LICENSE) is MIT licensed. Keep the downloaded jar and its third-party components out of the product. One process at a time, a 512 MiB heap limit, a fixed seed and narrow domains keep runs small. Enlarging all bounds at once risks a product of the state counts.
* [PlusCal](https://docs.tlapl.us/learning%3Apluscal) translates procedural descriptions into TLA+. These small protocol actions already fit direct TLA+, avoiding generated translations to maintain. [Apalache](https://apalache-mc.org/docs/apalache/index.html) offers symbolic checking, with an [Apache-2.0 distribution](https://github.com/apalache-mc/apalache/blob/main/LICENSE) and additional solver dependencies. Consider it for deeper data domains where the explicit state count becomes the limiting factor. There is no solver-based or machine-checked proof here.
* [fast-check](https://fast-check.dev/docs/guides/model-based-testing/) has reusable command models, shrinking and replay. Version 5.0.1 and its single additional dependency pure-rand 8.4.2 are MIT licensed and development-only. [XState graph traversal](https://stately.ai/docs/model-based-testing) can enumerate paths for a declared machine. A separately implemented complete statechart would duplicate the product here. The selected properties use smaller independent observations. Concurrency checks use native child processes, so scheduling-dependent failures still need logs.
* [SQLite FTS5](https://www.sqlite.org/fts5.html) supports a second prefix query after exact tokens. The existing index suffices. A whole-token stem check filters prefix collisions. This small nominal fallback covers regular endings and selected short forms. The [Russian Snowball algorithm](https://snowballstem.org/algorithms/russian/stemmer.html) treats more parts of speech. A complete morphological dictionary, embeddings or a hosted semantic index would add package size, operational cost or model use. No custom tokenizer, language data download or reindex is needed. A stem can still conflate distinct nouns, and exact hits can fill the result limit.

## Measurement protocol

`npm run measure:handoff` alternates two warm in-process command paths with fresh equivalent disposable projects and two discarded warm-ups. By default both use the current executable. To compare with the actual prior source, set `SHIFT_BASE` to a trusted compatible checkout with its locked dependencies installed. Set `SHIFT_SAMPLES=41` to reproduce the sample size. Each trial starts with the same known source coordinates. Setup, startup, identity flags, transport, human delays and environment discovery are outside the comparison. Byte counts include the JSON command argument vectors without the common identity/project flags and all response bytes.

The manual path publishes a source note, posts three pointers, reads three recipient briefs, and retrieves the source report through three source briefs. The addressed path publishes once, reads the same three recipient briefs, then retrieves the edition three times. Both assert visibility and the expected checksum for all three readers. An idle sample averages three task briefs before publication. This microbenchmark does not predict polling intervals or project-wide tail latency. The journal index avoids scanning ordinary comments but reconstructing deliveries is linear in retained handoff events and may also inspect subsequent decisions for linked work. Monitor this cost before considering another durable index.

### Recorded development sample

Node 24.22.0, macOS, local SQLite, prior accepted source compared with the candidate. A single session used `SHIFT_BASE=../baseline SHIFT_SAMPLES=41 SHIFT_STRESS=1 npm run measure:handoff`. The numbers are observations from this test workload. They are unsuitable as absolute pass thresholds on other hosts.

| Metric | Manual | Addressed |
| --- | ---: | ---: |
| Publisher writes | 4 | 1 |
| Duplicate routing notes | 3 | 0 |
| Commands including three discoveries and three full reads | 10 | 7 |
| Publisher bytes | 2,835 | 623 |
| Three recipient brief bytes including arguments | 4,212 | 3,621 |
| Total bytes | 12,315 | 7,412 |
| Median publication time | 11.511 ms | 2.591 ms |
| Three discovery reads, median | 3.764 ms | 3.784 ms |
| Full exchange, median | 18.699 ms | 9.199 ms |
| Full exchange, p95 | 20.482 ms | 10.117 ms |
| Idle task brief, median | 1.119 ms | 1.173 ms |
| Idle task brief, p95 | 1.334 ms | 1.484 ms |

Savings came primarily from removing three writes. Discovery latency alone was similar. `SHIFT_STRESS=1` adds a separate synthetic test with 11 reads at each history depth. At 0, 50, 250 and 1,000 retained editions, median target brief time was 1.062, 1.280, 2.352 and 6.037 ms. At 1,000, an unrelated task took 5.408 ms. This checks growth in the handoff journal, without claiming representative production traffic.

| Developer command | Elapsed | Observed outcome |
| --- | ---: | --- |
| `check:workers` and `check:verification` | 4.98 s and 0.65 s | Strict checks |
| `test:handoff` | 2.56 s | 16 focused scenarios including the two demo tests |
| `test:generated` | 5.71 s | 102 cases in nine groups, seed 17321 |
| `test:extended` | 37.90 s | 816 cases in nine groups, seed 908172 |
| `verify:models` | 4.28 s | Six bounded checks passed |
| `verify:faults` | 9.26 s | 18 invariant and two temporal counterexamples |
| `verify:mutations` | 12.16 s | Eight targeted code faults detected after passing controls |
| `measure:handoff` with stress | 6.52 s | Comparison and history growth sample |

The eight isolated faulty processes took 404, 644, 375, 577, 844, 1,019, 412 and 1,013 ms in the order of the negative controls table. The other time includes healthy control runs and isolation. The missing progress case reduced to one release with a zero marker and no reacquisition. The overbooking case needed one slot, three submissions, no budget cut and one recheck. The full integration suite and final acceptance are separate from these measurements.
