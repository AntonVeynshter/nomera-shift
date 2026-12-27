# Knowledge and AI workers

Knowledge indexes project experience locally. A worker runs an existing role against a specific task and leaves an advisory result. Both features are opt-in. Neither changes the acceptance policy. Ordinary sessions still work with the same roles, assignments and commands.

## Try it without any provider

Use a source checkout, Node 24 or later with FTS5, npm and an empty disposable workspace. From the checkout run the following.

```sh
npm ci --ignore-scripts --no-audit --no-fund
npm run check:workers
npm run test:workers
npm run demo:workers
npm run measure:workers
```

The demo is also one of the focused tests. Run it individually for a visible walkthrough. It creates a temporary project and synthetic identities, intercepts every provider call in process, checks all twelve milestones and deletes its own fixture. Its citations, rates and model replies are synthetic. It does not read a live account, use real credentials or contact a search service. See the [design notes](workers-design.md) for what the measurements mean.

## Local setup

Start with an initialized task project. Source-only projects cannot enable these features. In the examples below, `shiftctl` denotes the installed CLI executable or the source entry shown in your README. Pass `--project PATH --agent-id UUID --agent NAME` on each call, using an actual project path and the current session identity. The examples use POSIX shell quoting for JSON. PowerShell users can pass the same JSON text as a single argument.

Merge the `knowledge` section from [the profile fragment](../examples/workers/profile.json) into the existing private project profile. Do not overwrite storage, acceptance, identity, existing grants, roles or other project fields. No model or usage configuration is needed for Knowledge. For an operator-only process set `SHIFT_WORKER_ADMIN` to that operator's existing session UUID. Leave this variable unset for ordinary agents. Like the local CLI, this assumes a trusted installation, controlled launch environment and private filesystem. A session UUID provides attribution. It is not a password. Do not offer an operator shell or its environment to untrusted callers.

```sh
shiftctl knowledge init
shiftctl knowledge put --input '{"expected":0,"item":{"id":"headers","category":"solution","title":"RangeError in readHeader","summary":"Reject lengths below eight before decoding.","source":"boundary-test","confidence":"confirmed","evidence":["unit.log"]}}'
shiftctl knowledge search --input '{"q":"readHeader RangeError","limit":3}'
shiftctl knowledge show --input '{"id":"headers"}'
shiftctl knowledge sources --input '{"id":"headers"}'
shiftctl knowledge history --input '{"id":"headers"}'
shiftctl knowledge index
shiftctl brief --task TASK_ID
```

Only the operator can initialize, curate, index and control a watcher. Read operations use the existing task project. `knowledge index` consumes at most 128 native events per call. Continue while `hasMore` is true. Each pass refreshes changed tasks and their comments, events, review records, run history and evidence. It checks allowed documents by checksum. Unchanged documents do not get new versions. For continuous local operation use `knowledge watch --input '{"intervalMs":5000}'` in a terminal. Stop with Ctrl+C or `knowledge stop` in another operator terminal. When using the AI loop, `knowledge.autoIndex` runs the same pass on each tick. Use one of these routes.

### Documents and access

Use the existing [source grants](source-read.md) first. Add explicit project-relative paths to `knowledge.files` and `knowledge.decisions` or directories to `knowledge.directories`. Lists are nonrecursive. Only put authoritative, owner-controlled documents in `decisions`. The source reader enforces its byte limit first. The indexer accepts nonempty UTF-8 text without NUL characters up to 2,000,000 UTF-16 code units after trimming. It splits ordinary documents into sections of at most 64,000 units. The Git adapter reads one commit per line, up to 4,096 lines. Keep the combined selection within 1,000 files when expanding directories. Index failures are counted by code. A changed, revoked or missing document is suppressed on read even before the next pass. Historical metadata can remain. Removing a source or withdrawing a record is not a physical purge. Protect backups accordingly.

`knowledge.redact` is an array of literal case-insensitive exclusions. The built-in credential check rejects recognized secret material. Never add keys to instructions, arguments, filenames, project documents, examples or evidence. Review all grants, including images and log files. No detector can establish that arbitrary project data is safe to share.

### Entries and search

A record needs `id`, `title`, `summary`, `source` and `category`. Use any category or one of `decision`, `solution`, `failure`, `architecture`, `research`, `procedure`, `constraint` and `domain`. Optional fields include `details`, `tasks`, `version`, `commit`, `files`, `artifacts`, `applies`, `evidence`, `related`, `topic`, `claim`, `contradicts` and `expires` in UTC. Author, date and revision are recorded by the service. Identifiers beginning with `auto:` or `worker:` are reserved.

- Use `expected:0` to insert or the current revision to replace a full record. `replaces` supersedes a manual or worker record in the same transaction. The operator can withdraw a worker interpretation without rewriting its history. Repeated extraction of the same item cannot silently restore it. Use `knowledge withdraw --input '{"id":"headers","expected":1}'` to retract it. `show` accepts a historical `revision`. History returns the latest 100 revision headers.
- Confidence progresses from `hypothesis` to `observed`, `confirmed` or `owner`. The latter two require evidence. Operator review establishes the authority of manually submitted evidence. Generated research remains a hypothesis. A solution worker records the exact accepted review or a verified task title and evidence only after native completion of the task and its known corrections. The AI interpretation is separate and advisory.
- Use matching `topic` and distinct `claim` values for machine-checkable disagreement within overlapping scopes. Use `contradicts` for explicit links. This flags candidates for review. It does not infer general semantic contradiction. Current owner records receive the largest authority boost.
- `search` takes plain text `q` and exact optional filters `task`, `version`, `category`, `related` and `applies`. It normalizes Unicode and quotes the individual terms for FTS5. Use exact filters for versions or task identifiers with punctuation. `limit` is 1–50. The default is five. Stale and withdrawn entries leave the current results.
- `brief --task` adds only matched hints, up to `knowledge.limit` (default four, maximum five). `briefTokens` defaults to 650, with a three-byte planning heuristic. Set it to zero to suppress hints. The existing CLI/MCP byte limits take precedence and critical handoff facts keep their space. Read details via `knowledge show`. A missing index yields an ordinary brief.

## Authorize a worker

1. Merge the usage portion of the profile fragment, preserving current sources and prices. The existing usage ledger requires explicit `allowedRoots` and `sources` arrays. Empty arrays are valid for worker-only accounting. Merge the sample roles into the actual registry, or use existing IDs in the bindings. If a durable role policy is active, use its normal role management route. A binding cannot add a role.
2. Copy the [operator policy template](../examples/workers/policy.json) outside the project, repositories and source grants. Give the operator exclusive write access. Set `projectId` and the absolute `root` to the selected project. Set `SHIFT_WORKER_POLICY` to the absolute path of this private file in the operator process. This is the upper bound on endpoints, models, grants and budgets.
3. Replace each placeholder model and its matching usage tariff. Delete unused model entries. For a first local run, keep `mode` at `local-only`, use a loopback endpoint and a locally available model. The examples have no active bindings. The example prices and limits are fictional and do not establish funding.
4. Configure and inspect the planned transmission. Enable a role only when satisfied. A manual request creates a durable queue entry. Run a tick or a foreground loop to process it.

```sh
shiftctl ai configure
shiftctl ai diagnose --input '{"role":"researcher"}'
shiftctl ai preview --input '{"role":"researcher","task":"TASK_ID"}'
shiftctl ai enable --input '{"role":"researcher"}'
shiftctl ai run --input '{"request":"investigation-1","role":"researcher","task":"TASK_ID"}'
shiftctl ai tick
shiftctl ai status
shiftctl ai results --input '{"id":"RUN_UUID"}'
shiftctl ai expenses --input '{"role":"researcher"}'
```

The request key is scoped to the project. Reusing the same key and operands returns the original run IDs. Never use a fresh key to recover a missing reply. `ai status` shows the last 50 runs and the loop heartbeat. `ai results` includes the result, attempts, token counters, failure code and correction link. Large read responses have `encoding=json-fragment`. Repeat the same operation and inputs with `--offset NEXT --snapshot HASH` and join the `text` fields before parsing JSON. Stop at a null `nextOffset`. Restart a read on `STALE_PAGE`.

### Provider settings

| Wire | Connection and required settings |
| --- | --- |
| `openai` | Set `endpoint` to `https://api.openai.com/v1` and `family` to `openai`. Uses `/responses`, `store:false` and a bearer credential. |
| `anthropic` | Set `endpoint` to `https://api.anthropic.com/v1` and `family` to `anthropic`. Uses `/messages`, `x-api-key` and the Messages API version header. |
| `compatible` | Supply the approved HTTPS API base, provider family and actual model ID. Uses `/chat/completions` with a non-streaming response and `max_tokens`. |
| `local` | Supply a loopback base such as `http://127.0.0.1:11434/v1`. Uses the compatible wire. A credential is optional. Verify that the local service itself does not forward data. |

For a keyed provider, `keyEnv` names one operator environment variable matching `SHIFT_AI_KEY_[A-Z0-9_]+`. Inject the value through the operator's secret manager. Never pass the value as an argument or configuration property. Redirects are rejected. For external inference both `mode: "approved"` and `external: true` on the role are mandatory. Each endpoint with an authorized key must be trusted by its operator. `ai probe --input '{"model":"responses"}'` performs an explicit model-list GET. Visibility in that list does not prove inference compatibility. Preview does no provider I/O. It describes the initial context, scope, image hashes and planned query. It does not pin later task data, tool output or future web results.

Capabilities start empty. Declare `features` individually as `images`, `structured`, `tools`, `cache` or `effort` only when verified. Supply `efforts` for reasoning levels and `imageTokens` as a conservative cap per image. `window` and `output` are model limits. `context` is the role input budget. The input estimate counts serialized UTF-8 bytes plus headroom and image allowances. It is not a provider tokenizer. Compatible services must support the selected fields, normal finish reasons and measured usage counters. They may implement caching internally. Omit unsupported features.

### Grants, events and controls

The [four examples](../examples/workers/policy.json) are data. A new combination of existing role ID, instructions and grants needs no code. Keep the operator policy outside the repo and re-run `ai configure` after editing it or prices and source policy. Changes invalidate incompatible queued requests. The operator must explicitly re-evaluate them.

| Setting | Meaning |
| --- | --- |
| `models`, `fallbacks` | IDs from the provider list. Multiple primary IDs request separate opinions. The optional `model` on `run` selects one. Fallbacks apply only after explicit rate rejection, within `retries` and `delayMs`. A free route cannot automatically switch to a paid one. |
| `execution` | `assist` leaves the current holder in place. `claim` uses a native conditional claim on an open, unheld task for that role. The worker releases its own assignment after the result. It cannot finish, accept or take over work. |
| `artifact`, `cross` | Use `report`, `review` or `solution`. Cross review excludes the declared producer family. Supply revision-bound `authors` entries with `task`, `revision` and `family` or use unambiguous measured provider metadata for the holder. A missing identity stops strict review. Changes to the attributed work while queued invalidate the review. When the correction author belongs to the initial reviewer's family, a recheck can use another explicitly approved primary model. |
| `sources`, `taskRoles` | Permit only needed values from `task`, `history`, `brief`, `knowledge`, `evidence`, `activity`, `sources`, `diff`, `tests`, `images` and `web`. A native brief additionally needs task and evidence grants. Activity covers up to 60 recent task summaries. An empty task role filter permits any task role in that project. |
| `files` | Provide objects with `path` and `kind` matching a source channel. Use the existing source reader for source text, owner-prepared Git patches, tests and evidence. Pin `sha256` for immutable input. PNG or JPEG files always need a digest, an artifact grant and a size at most 4 MiB. No shell is exposed. |
| `tools` | `read` expands one selected file. `lookup` searches local knowledge. `publish` adds an advisory comment. `propose` includes suggested fixes. `create` needs a configured `fixRole` and a validated changes verdict. `remember` permits a knowledge entry. Each action is checked separately. |
| `steps`, `seconds`, `parallel` | Bound model turns, elapsed run time and role concurrency. Project and provider concurrency also apply. The model entry's `rpm` limits dispatches in the family over the last minute. |
| `trigger` | `created`, `review`, `blocked`, `question`, `answer`, `released`, `completed`, `repeated-error`, `decision` and `recheck` consume native changes. Manual `run` is direct. A transfer, an explicit `#review` note or technical completion can request review. The second equal blocker is a repeat. Owner decisions use a linked task or the binding's `anchor`. `whenMissing` suppresses automatic research on a matching verified solution. |

Web search is optional. The policy's `search` contains an HTTPS `endpoint`, optional `keyEnv` and flat `fee` in USD micros. A role needs the `web` channel, explicit external approval and a fixed public `query` from the policy. Only `{"query":"..."}` is sent to that operator-configured service. It must return `{"results":[{"url":"https://example.org/doc","snippet":"..."}]}` with up to eight items. There is no model-generated public query. Without a configured service the prompt marks web access unavailable. Every supplied reference must exist in the source list. This does not establish that a citation supports a claim.

```sh
shiftctl ai bind --input '{"role":"researcher","model":"workstation","tools":["lookup"],"trigger":["blocked"],"parallel":1}'
shiftctl ai provider --input '{"model":"messages","enabled":false}'
shiftctl ai budget --input '{"scope":"role","target":"researcher","day":10000,"month":100000}'
shiftctl ai serve --input '{"intervalMs":3000}'
shiftctl ai cancel --input '{"id":"RUN_UUID"}'
shiftctl ai disable --input '{"role":"researcher"}'
shiftctl ai stop
```

`bind` can select approved tools, models, sources, triggers and smaller execution bounds. `provider` controls allowed entries. Keep a primary model for each binding. `budget` selects `project`, `provider` (target family) or `role`. Limits cannot exceed the operator policy. `serve` is a foreground command. Run it separately from interactive work and stop it from another terminal or by signal. The first configuration starts at the current event cursor. Existing tasks can be requested directly. A tick consumes up to 64 events. Work generated by workers does not recursively trigger new assignments. Closing a linked correction can schedule one review of the original task. A recheck cannot create another correction automatically.

## Accounting and recovery

All budget amounts, per-image fees and request fees are integer millionths of a US dollar. Use [existing usage tariffs](usage.md) in dollars per million tokens, with matching currency, family, exact model, price ID and effective dates. Use split-cache rates where applicable. A flat tariff explicitly treats all input at the same rate. Output reasoning tokens are a subset of output. Do not bill them again. Image tokens included in input are priced once. Add a per-image fee only when the provider bills a separate charge. Use `usage summary --client worker` for the shared usage records and `ai expenses` for local limits, holds and recent attempts including separately configured search fees.

The ledger reserves a worst-case step before sending. The run cap `maxCost` spans retries and steps. Daily and monthly resets use UTC `resetHour` and `resetDay`. Day 31 clamps to the last available day. Unresolved holds span resets. Local limits cover this worker installation and depend on correctly configured upper bounds. They cannot control other clients, undisclosed fees or tariff changes. A measured or manually reconciled charge above its reservation suspends dispatch. Resolve remaining holds, investigate the pricing discrepancy, correct the policy and explicitly acknowledge the investigation with `ai configure --input '{"acknowledgeOverrun":"review record reference"}'`. This retains the charge. Plain configuration cannot lift this suspension.

A lost reply, ambiguous HTTP failure, invalid usage or interruption after dispatch leaves an unknown outcome and a reservation. The next tick recovers expired leases. It never automatically repeats an unknown paid request. Check the original request, native comments and provider evidence. Only after independent reconciliation use `ai resolve --input '{"attempt":"ATTEMPT_UUID","chargedMicros":0,"evidence":"verified receipt reference"}'` with the actual supported amount. This settles the hold without replay or claiming a missing model result. An invalid report with valid counters is charged and rejected. Cancellation after a send may still cost money.

Local budget and provider balance are different. Provider, bonus and purchased credit balances are reported as unknown. Strict `bonus-only` mode refuses inference because these integrations have no verified bonus-only spending control. The worker cannot buy credits, set up replenishment or authorize a transition to paid use.

## Operating limits and recovery checks

### Knowledge and evidence

A generated solution depends on the native completion evidence for the original task and every linked correction. Shift checks the current approval reference and the bytes of pinned review artifacts before presenting a solution as current. Keep distinct accepted test logs at immutable paths. Reopening a task, changing evidence or adding an unfinished correction removes the current confirmation from search, brief and research suppression. Historical revisions stay available. Inspect the `current` flag when reading a revision. The indexer refreshes an existing solution from accepted evidence on closure without another paid extraction. The record key is stable across corrections. With automatic indexing off, run `knowledge index` through the changed events.

The indexer restores a missing FTS5 table or missing projection rows from the current versions. It does not publish decisions again. Do not treat this repair as recovery from loss of the underlying SQLite database. Explicit contradictions are visible in both directions as long as both records are applicable and accessible. The researcher compares subject terms when deciding whether a verified solution already exists. A resolved question does not trigger a new investigation when its original event is collected. An explicit manual request can still investigate it.

### Approval boundaries

- `create` can open a correction with a reference to the original review. Only `propose` permits automatically copying a recommended fix into the task or a public advisory comment. A permitted recheck includes `correctionEvidence` and `correctionHistory` under the corresponding source grants. Review results retain a context digest and the hashes of the files reviewed in `inputs`. Changes before publication can result in `STALE_INPUT`. Inspect the saved report and re-evaluate the current material.
- Image preflight checks the file pin, bounds and container structure. It verifies PNG chunks and checksums, and JPEG frame, scan and end markers. This does not decode the pixels or assess their content. A corrupted image should be replaced before a new request.
- A model-list probe follows at most 32 pages at the configured origin. For [Anthropic model lists](https://platform.claude.com/docs/en/api/models/list) it uses `after_id`. Other adapters support `has_more` with `after`. The probe does not follow arbitrary continuation URLs or infer feature support from the listing.

### Queue and spending

The foreground loop reloads approved settings between passes. A pending request tied to a previous policy fails with `POLICY_CHANGED`. Each binding needs a primary model even when disabled. To remove the last model, edit the operator policy to replace it or remove the binding. Check `serviceError`, `stopped` and the heartbeat if the foreground process exits. An expired pre-send claim ends with `DURATION_LIMIT` and releases its own assignment. A large `tick` returns state counts and all run IDs within the output limit. Read each ID with `ai results`. Never rerun a mutation to read a later page.

A claimed run records its pending release in the existing usage ledger before acquiring the task. After an interruption, `ai tick` or `ai configure` checks terminal claims even for disabled roles. It releases only a live holder whose task, session, assignment ID and generation match the original claim receipt. The first pass on an older ledger also checks current holders for interrupted claims. If the task store refuses cleanup, inspect `releaseErrors` in `ai status` for up to ten run IDs and error codes. A later pass retries cleanup without another provider call. The original charge or unresolved hold stays in place.

After the run deadline, recovery checks the effects checkpoint and the matching native release receipt before applying a new policy. A delivered operation becomes `done` without publishing again. A measured response alone cannot prove delivery. Under the same policy, a disabled role can have a `ready` result awaiting publication until enabled.

The worker checks tariff applicability before search or inference. A service tier that the adapter cannot request is inapplicable. For Messages, missing cache creation or read counters leave the charge uncertain because the raw input count excludes those components. An explicit zero remains a measured value. Estimated components appear separately in the attempt history. A rejected search retries the approved query with the original model and its budget pool. The search rate counter is separate from inference. An explicit rejection costs zero and a successful search consumes its configured fee once. A missing reply keeps the reservation until reconciliation.

## MCP

Launch the existing [caller-bound server](mcp-caller-mode.md) with `SHIFT_EXTENSIONS=1` to expose `shift_knowledge` and `shift_ai`. The default read-only catalogue stays unchanged. Use the same operator launch controls as the CLI. Keep operator mode in a dedicated trusted client. An input example is `{"action":"search","input":"{\"q\":\"readHeader\"}"}`. `input` is JSON text. Optional `offset` and `snapshot` are adjacent arguments. Use `run` plus `tick` for a bounded manual invocation. The long-running `serve` and `watch` commands are CLI-only. Do not infer completion from an enqueue response.

## Hybrid memory

See [actions, CLI and MCP examples](hybrid.md) for coverage, recovery, graph traversal, local retrieval and opt-in worker calls.

## Configure pickup guidance

With Knowledge enabled, use the existing index, `limit` and `briefTokens`. No additional service or model is involved. Keep owner instructions in directives. Identify authoritative documentation under `decisions` and provide evidence for owner or confirmed manual records. Retire obsolete records with replacement or withdrawal. The decision category alone does not establish authority.

Connect a record to a task through `tasks`, to a role through `role`, to a path through `files`, or to a resource through a typed link to `Resource:printer`. A task can include `parent:catalogue`, `#returns` or `lib/index.ts` in its source, title or plan. Use `related:["#returns"]` or a typed tag link for a matching label. The matcher also uses native dependencies. These text annotations never create real dependencies. Normalized Russian and German endings support mixed text. Weak matches across unrelated fields are filtered. Read explicit search results when a paraphrase or a short term is missing.

A source label identifies provenance. Declare file matches in `files`, `artifacts` or typed file links. An owner record, decision or constraint tied to specific tasks only applies to those tasks and their explicit children or dependents. A shared file, resource or tag cannot extend that scope. A task brief allocates space to the checkpoint and its evidence before considering even a short hint reference.

The [agent instructions](agent-guide.md#read-guidance-at-pickup) cover feedback. Each project keeps a local `hint-delivery.sqlite` in its private directory. The deliveries table stores project, session, task, entry, revision, time and optional vote. Count votes by value for a descriptive sample only. They never suppress, confirm or revoke anything. The first successful rendering records the delivery, so an interrupted connection may require an explicit reread. Constraints and owner guidance stay eligible at every pickup. Native restrictions, blockers and recovery always take priority. Removing this ledger offline resets delivery and vote history without changing task state. Rollback requires only the older build.
