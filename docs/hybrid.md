# Hybrid project memory

A reviewer opens a new session to check a title screen. How should the text in `title.txt` end? Which tasks need checking if the file changes?

[Try the example](#two-sessions-one-decision) · [Set up an existing project](#start-locally) · [Use MCP](#commands-and-transport) · [Estimate model costs](#optional-model-connections-and-cost) · [Troubleshoot](#troubleshooting)

| What you need | Start with | What to check |
| --- | --- | --- |
| A decision you remember by name | `knowledge search` | Read the matching record and its source. |
| A previous attempt in a related task | `knowledge hybrid` with `context` | Inspect `why` for the ranking signals. Use `task` instead for strict membership. |
| The impact of changing a file | `knowledge graph` with `impact:true` | Follow the recorded links, then verify dependencies in the current tasks. |
| A hint when resuming work | `brief --task ID` | Look for `knowledge` or `knowledgeRef`. Check live directives and handoffs first. |

These reads work locally without a model. Hybrid search combines available signals. Vector results require matching document and query vectors.

## Two sessions, one decision

Use a source checkout with [dependencies installed](../README.md#run-from-source). Run the entire block in Bash or Zsh from the checkout root. It creates a new practice folder beside the checkout, enables only the Knowledge section of the sample profile there and leaves the folder available for inspection. No model, key or live project is needed.

The operator records a formatting decision and builds the local index. The reviewer gets a fresh session ID and reads the same project without operator privileges. The profile edit is for this new practice folder only.

```sh
(
  set -eu
  unset SHIFT_WORKER_ADMIN
  demo=$(node -p "require('node:fs').mkdtempSync(require('node:path').resolve('..','memory-demo-'))")
  session=$(node -p "require('node:crypto').randomUUID()")
  shiftctl() {
    node bin/nomera-shift.mjs "$@" --project "$demo" --agent-id "$session" --agent "$demoName"
  }
  demoName=operator
  shiftctl init --id lighthouse
  node --input-type=module - "$demo" <<'JS'
import fs from 'node:fs'
import path from 'node:path'
const file = path.join(process.argv[2], '.nomera-shift', 'profile.json')
const profile = JSON.parse(fs.readFileSync(file, 'utf8'))
const { knowledge } = JSON.parse(fs.readFileSync('examples/workers/profile.json', 'utf8'))
profile.knowledge = knowledge
fs.writeFileSync(file, JSON.stringify(profile, null, 2) + '\n')
JS
  shiftctl task create --id title --title "Write the title" \
    --acceptance "Five bytes, hello, no newline" --request-id create-title
  shiftctl task create --id preview --title "Check the title screen" \
    --acceptance "Reviewer confirms placement" --depends-on title --request-id create-preview
  (
    export SHIFT_WORKER_ADMIN="$session"
    shiftctl knowledge init
    shiftctl knowledge put --input '{
      "expected":0,
      "item":{
        "id":"title-format","category":"decision","title":"Title file format",
        "summary":"Save hello without a trailing newline.",
        "tasks":["title"],"files":["title.txt"],"source":"Title acceptance criterion"
      }
    }'
    shiftctl knowledge index
    shiftctl knowledge coverage
    shiftctl knowledge build
  )

  demoName=reviewer
  session=$(node -p "require('node:crypto').randomUUID()")
  shiftctl brief --task title
  shiftctl knowledge hints --input '{"task":"title"}'
  shiftctl knowledge hybrid \
    --input '{"context":"title","q":"trailing newline","compact":true,"limit":3}'
  shiftctl knowledge show --input '{"id":"title-format"}'
  shiftctl knowledge sources --input '{"id":"title-format"}'
  shiftctl knowledge graph --input '{"from":"File:title.txt","impact":true,"depth":5}'
  shiftctl blockers --task preview
  printf 'Practice folder: %s\n' "$demo"
)
```

**Check the result**

- `coverage` reports two eligible events (`applicable: 2`), two indexed events and an empty `gaps` array. The operator's manual record is separate from the task event count.
- The reviewer can find `title-format`. Its source points to the acceptance criterion. Its default confidence is `hypothesis` even though its category is `decision`. Check the criterion in the brief before relying on it.
- `graph` includes both `Task:title` and `Task:preview` in `affected`. The record connects the filename to the first task. The second depends on the first. The `blockers` path runs from `preview` to `title`. No file scan or build was needed to find this relationship.

Remove only the printed practice folder when finished. To try the retrieval tests on Windows, run `node --test test/workers/hybrid.mts` from the checkout in PowerShell. These tests use disposable fixtures and mock provider calls.

## Start locally

Use an initialized task project with Knowledge enabled as described in [local setup](workers.md#local-setup). In the reference examples, `shiftctl` stands for the [CLI with your project and session arguments](handoffs.md#read-the-work-first). Use your own project path and session, never the practice IDs. Set `SHIFT_WORKER_ADMIN` to the operator's UUID only in a dedicated operator process.

1. Run `shiftctl knowledge init`, then `shiftctl knowledge index` until `hasMore` is false. Each page covers up to 128 events. Use `knowledge coverage` to compare the cursor with the native head. The cursor is a scan position. It does not certify coverage.
2. Run `shiftctl knowledge build` until `hasMore` is false. This adds local graph and fragment tables to project SQLite. It upgrades earlier task snapshots in bounded groups, including invalid JSON left by oversized notes. Task dependencies, assignments, resources, blockers and review references survive independently of the text excerpt. When space runs out, the index retains complete recent notes that fit and marks the task details as truncated. The native journal remains authoritative. Repeating a completed build does not rewrite unchanged fragments. No server, model, key, Docker or extension loading is required.
3. Run `shiftctl brief --task JOB`. Follow `knowledgeRef` with `shiftctl knowledge hints --input '{"task":"JOB"}'`. List briefs, takeover lists, changes and blockers provide the same discovery route when the envelope has space. A detailed brief can show summaries inline. The compact route remains useful after a change of holder.
4. Use `shiftctl knowledge hybrid --input '{"context":"JOB","q":"connector timeout","compact":true,"limit":5}'`. Request full results for the author, evidence path, revision, time, confidence and ranking reasons. Use `knowledge show` and `knowledge sources` on an ID before applying it.
5. Keep the existing watch running where continuous indexing is wanted. Alternatively use regular operator index calls or worker ticks with `autoIndex`. A profile flag alone does not start a service. Index refreshes an existing projection. Finish any remaining projection pages with build. Brief and hybrid reads never dispatch a model.

When replacing a session, read the [current directives](directives.md) and [addressed handoffs](handoffs.md). A search result can explain a decision. Only the live task and project rules establish whether you can act.

## Commands and transport

Launch the [caller-bound server](mcp-caller-mode.md#launch-selection) with both agent flags and `SHIFT_EXTENSIONS=1` in the server environment. Reconnect and page through `tools/list`. On an ordinary task project, use `shift_knowledge` with these arguments to repeat the practice search. Leave `SHIFT_WORKER_ADMIN` unset for this read.

```json
{
  "action": "hybrid",
  "input": "{\"context\":\"title\",\"q\":\"trailing newline\",\"compact\":true,\"limit\":3}"
}
```

The `input` value is JSON **text**. To trace the file, send `{"action":"graph","input":"{\"from\":\"File:title.txt\",\"impact\":true,\"depth\":5}"}`. Keep the same caller and project throughout.

For a response with `encoding: "json-fragment"`, repeat the action and input with `offset` set to the returned `nextOffset` and the same `snapshot`. Put these fields alongside `action`. For CLI use `--offset` and `--snapshot`. Join the `text` fields in order and parse when `nextOffset` is null. Discard partial data on `STALE_PAGE`. Continuing `recall` this way rechecks the local result without another provider call. Check possible costs before restarting a stale recall.

| Action | Input and behavior |
| --- | --- |
| coverage | Operator. Optional after from nextAfter. Shows the sequence gap count, lag, eligible task events, indexed events and safe rejection references. Non-task policy events are outside the eligible count. |
| diagnose, retry | Operator. Diagnose accepts task and after. Retry takes one ref such as auto:comment:17 or one task ID in task. It rechecks current grants without advancing the main cursor. Fix a file grant and run index to retry a file. |
| build | Operator. Optional limit from 1 to 4096, default 512. Set reset only on the first recovery page. |
| hybrid | Read. Use q, context, seed, attempt, targetVersion, compact and limit. Modes are hybrid, knowledge, fts, graph and vector. Exact keys and full or shortened commit identifiers take priority. The result explains channel ranks. |
| graph | Read. Use from, optional to, direction in/out/both, relation, depth up to 8, limit up to 256, impact, hypotheses and asOf. The returned edges cite source revisions. A truncated traversal cannot exclude a path. |
| estimate | Operator. Dry run with kind embed or extract, optional batch, or q for a query. Use approved:true to price only the fragments already in the grant list, which stays fast on any corpus. Use documents with after from nextAfter to review the remaining hashes in pages. Each page counts its own documents, so a fragment that several documents share can return on a later page: deduplicate hashes before adding pages up. Shows missing hashes, provider space, denials, conservative maximum in USD micros and zero network requests. The damaged count is a subset of missing and must not be added a second time. |
| embed, extract | Operator. Process one paid or local batch. Repeat while hasMore. A completed space becomes active atomically. Extraction processes one distinct fragment per step. |
| encode, recall | Operator. Encode takes q. Recall encodes q then searches in one operation. Use hybrid to read the cached result. A refused or unavailable provider leaves a local fallback. |

Filter with project, task, agent, role, category, source, status, since, asOf, version and applies. Task is a strict membership filter. Context adds graph neighbors and matching directives. Version is an exact filter. Use targetVersion instead when comparing a failed attempt with a newer version. Applies allows unscoped evidence. Status accepts current, observed, hypothesis, confirmed, owner, failure or conflict. The conflict filter is also available on ordinary search. Explicit contradictions work in both directions. Different claims on a shared topic conflict only when their scopes overlap. An unscoped claim applies across environments. Both records must be visible and in effect even if only one matches the query. A history row shows any conflicts at its recording time, subject to current access. An initial observation can predate indexing. Editing or replacing a manual decision changes its state at the recorded transition time, even when the observation is older. Historical queries reconstruct recorded lexical and graph facts from retained revisions. Current access and withdrawal win. A historical result never restores a grant. Missing snapshots, unavailable files and revoked packets cannot be reconstructed as usable evidence. Use directive history for the administrative record.

## Structured records and sources

The operator may add links to an existing Knowledge item. Use typed strings such as `{"from":"Task:prepare","relation":"uses","to":"Tool:compiler"}`. Additional names use a capitalized type and a lower-case relation. Native task dependencies, holders, resources, reviews, commits, files, evidence, replacements and durable handoffs contribute edges without model calls. Directive edges come from the authoritative journal. Use graph with a file or version and impact enabled to trace related work. Cycle witnesses follow the direction of the returned edges regardless of the walk direction. Each cyclic edge has a witness. Rotations are deduplicated and the list need not enumerate every simple cycle. A depth or fan-out limit can leave cycles outside the explored graph. An inferred link is a hypothesis with its own confidence and model space. It cannot grant permissions or create an order.

Keep every path within the current source-read grants. Use files and directories for ordinary text, decisions for explicit owner sources only, and the optional knowledge.adapters array to label individual UTF-8 exports. Kinds are git, markdown, documentation, log, inbox, test, report, code and state. For example, add `{"kind":"test","path":"reports/last-run.txt"}`. For Git, export a reviewed range with `git log --format="%H%x09%s" -100` into an approved file using UTF-8. Review the export before adding it. The reader runs no repository hooks and never scans a home directory. Check both the [source byte limit and decoded text limit](workers.md#documents-and-access). Each section retains the source checksum.

## Optional model connections and cost

Start with the [operator policy](../examples/workers/policy.json) outside the project. Merge this example into its top level. Enable the named binding explicitly, select the actual models, provide matching tariffs and run `ai configure`. The example grants zero USD. Use a separate binding for extraction when desired.

```json
{
  "memory": {
    "embed": {"role":"knowledge-manager","model":"workstation","dimensions":384,"version":"encoder-v1","budget":{"day":0,"month":0}},
    "extract": {"role":"knowledge-manager","model":"workstation","version":"reader-v1","budget":{"day":0,"month":0}}
  }
}
```

The model field selects an existing provider ID. Use a loopback OpenAI-compatible embedding endpoint under the configured base URL, or choose the OpenAI wire with text-embedding-3-small or text-embedding-3-large. Set dimensions to a value the model supports. The embeddings request uses an input array, dimensions and float encoding. The response must have indexed embeddings and prompt token usage. Extraction uses the worker Responses, Messages or compatible chat adapter. Increase the operator version when the underlying weights or preprocessing change. Different models, provider endpoints, dimensions and fragment formats never share a vector space.

Keep the worker in local-only mode unless external use is approved. A remote request also requires an enabled role with knowledge and model access, external permission, approved mode, current rates, a matching file grant where applicable and an explicit grant array of reviewed fragment hashes for that operation. This includes remote queries. A dry run is not consent. Never grant a hash before inspecting the original content for personal, restricted or secret information. Pattern filters cannot establish consent. Bind credentials only through a supported environment key. Keep credentials outside profiles, arguments and logs.

Remove either operation from the policy to disable it independently and reconfigure. Reserve the worker ceiling before each dispatch against operation, project, role, family, daily and monthly limits. Review holds and measured costs with `ai expenses` and the run ID. Uncertain sends retain a hold. Reconcile them with provider evidence using the existing recovery and resolve actions. Do not retry an uncertain payment blindly. Review the next batch after a budget reset. Changing limits never requires repaying intact cached fragments.

### Check the cost before dispatch

In a configured operator process, estimate only the operations you intend to use.

```sh
shiftctl knowledge estimate --input '{"kind":"embed","batch":8}'
shiftctl knowledge estimate --input '{"q":"trailing newline"}'
shiftctl knowledge estimate --input '{"kind":"extract"}'
```

The estimates cover stored fragments, a single search phrase and proposed links, respectively. Inspect `missing`, `damaged`, `denied`, `batches` and `maxMicros` (1,000,000 USD micros = $1). Each estimate has `networkRequests: 0`. These figures use your configured rates and limits. Review the scope and grants for any denied fragments.

For approved vector search, run `knowledge embed` until `hasMore` is false, then `knowledge encode --input '{"q":"trailing newline"}'` for that exact phrase. Both operations can call a provider. Repeat the local `hybrid` search with the same phrase. Use `extract` separately for inferred edges. Check `ai expenses` for charges and outstanding holds.

### Backfill an existing project

1. Check the [operator prerequisites](workers.md#authorize-a-worker) with the owner. `USAGE_NOT_CONFIGURED` blocks both estimates. Preserve existing sources, limits, prices, roles, explicit file permissions and unresolved charges. The trusted policy file must be outside the project root and source grants. A key alone grants no permission. Configuring the worker clears its stop flag, so coordinate with the operator before any configuration change.
2. Select separate provider IDs and current tariffs for the embedding and extraction models. For OpenAI, select the Responses wire for both. Embeddings use the embeddings endpoint. Extraction requires strict structured outputs on the selected model. A rejected schema never triggers a fallback request. The Responses extraction contract is independent of the worker report format. Other extraction adapters retain the array contract.
3. Review both estimates to the final page. `denied` counts distinct rejected pending fragment hashes across the scan, including repeats across records only once. For embed, extract and an estimate with approved:true, fragments outside the grant list are counted in the index without opening their records, so the figure can include fragments whose source is no longer readable. An estimate can include unapproved hashes for review. Its batch ceiling can include those fragments. Never approve the list wholesale. Review each exact source span and its data classification separately for each operation. Each grant list accepts at most 2,048 hashes and the entire policy must fit in 262,144 bytes. Use smaller reviewed groups if necessary.
4. Check `ai expenses --input '{"role":"knowledge-manager"}'` with the configured role and inspect active limits and holds. Each call reserves the maximum for its request. Check project, role, provider family, operation and memory ceilings, rate limits and ledger capacity. Process one approved batch at a time. Embeddings accept up to 16 inputs per batch subject to size limits. Extraction sends one unique passage per call. Check `hasMore`, `denied`, costs and results before continuing. An exhausted grant list can leave denied work even when `hasMore` is false.
5. Check the graph with and without `hypotheses`. Each proposed endpoint combines a type with a verbatim source span. Unsupported spans invalidate the answer. A valid empty edge list is cached. An empty response is an error. Existing healthy cache entries and unresolved charge keys survive this wire change.

### Investigate a failed request

Use the `run` in the error with `ai results --input '{"id":"RUN_UUID"}'`. Inspect the run error and the attempt's `stage`, `error`, `providerRequestId`, `state` and `spent`. Only recognized opaque request headers are retained. The ID can be null. Older attempts can lack these fields.

- A `failed` run with a `measured` attempt has priced usage even if decoding, validation or cache publication failed. No rejected edges are cached. An explicit fresh extraction of a missing fragment can cost money again.
- An `unknown` attempt with no reliable usage retains its hold. A repeated request for the same fragment in the same space is blocked by `UNRESOLVED_CHARGES`. Preserve the model space, request evidence and hold until the operator can reconcile with provider evidence. Never rotate versions to bypass a hold.

## Troubleshooting

| Observation | Next check |
| --- | --- |
| `KNOWLEDGE_DISABLED` | Confirm the project ID. Ask the operator to check `knowledge.enabled` in the task project. |
| `OWNER_LAUNCH_REQUIRED` | Use an ordinary read or ask the operator to perform the maintenance step in a separate trusted process. |
| `BUILD_REQUIRED` | Have the operator finish `knowledge build`. Text search can work before the graph is ready. |
| No hint in a brief | Try `knowledge hints` for that task. Check the hint budget, matches and index coverage. Short briefs can omit a hint to preserve a pending run. |
| A search misses a known result | Check the exact ID with `show`, then source access, withdrawal, dates and filters. Try `context` instead of the stricter `task` filter. Check [coverage](../ADMIN_GUIDE.md#optional-memory-indexes) before rebuilding. |
| `truncated:true` in graph results | Narrow the starting node or relation. Confirm dependencies on the original tasks before ruling out an impact. |
| A recall contains `fallback` | Inspect the reason and the local matches. For `DAMAGED_QUERY`, follow the recovery procedure below before authorizing a new encoding. |

## Recovery and tradeoffs

Keep the native journal, Knowledge revisions and worker ledger in the normal backup. Do not delete the project database to reset a derived index. Run index to recover missing FTS rows. For missing graph rows or corrupt derived values, run build with `{"reset":true}` once, then plain build to completion. A reset retains valid sealed query and fragment results. Withdrawing or replacing a source removes its search results immediately. A shared fragment stays cached while a current, permitted revision needs it, even between build pages or before an unchanged revision has been projected again. Independently encoded queries have their own lifetime even when their text matches a withdrawn passage. If a build overlaps a model request, the result must still match an exact fragment of the original source under current permissions. A change to version metadata alone does not invalidate the result.

Unsealed queries from older indexes cannot be verified. An ordinary estimate reports them as damaged. Reset discards the unusable vector but retains the query hash and model space as a damage marker. Search ignores corrupt vectors. Recall returns DAMAGED_QUERY without dispatch until an explicit encode succeeds. After reviewing the estimate and grants, use explicit encode for a query, embed for document vectors or extract for inferred links. These operations recheck the cache and only request missing or damaged results. They can incur charges. A normal read never starts a repair. If the underlying SQLite file is damaged, use project restore procedures first. After source revocation rerun index and build for physical cleanup. Read paths check live file hashes and handoff validity before suggesting a source.

Vector similarity uses an exact scan of normalized local vectors. SQLite applies metadata restrictions before scoring. The best fragment of each eligible document competes for a bounded shortlist. Access checks still apply before ranking. Scan time depends on corpus size and vector dimension. Graph walks are bounded and cap adjacency reads. Current directives are separate from scores. Reciprocal ranks combine lexical, graph and vector candidates, with an explicit identifier tier and evidence adjustments. Compact output sacrifices detail for fewer pages. Use ordinary search for fast literal lookups or when the index is cold.
