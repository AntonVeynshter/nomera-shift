# Optional Game-to-MCP adapter source

The library boundary in src/mcp-game-adapter.mjs registers no tool or transport by itself. The separate [caller-mode integration](mcp-caller-mode.md) now connects it to the existing server and stdio entry with explicit startup identity. Default read-only behavior and the capability-description tool remain unchanged. Source integration does not publish a common release or establish installed, registered-client or native gameplay acceptance.

The module reuses the documented runGameCommand API and immutable detail helpers. It does not implement a provider, shell launcher, game lock, session store, task authority, or native admission rule.


## Trusted host integration

Construct one adapter for one trusted launch actor and one fixed SDK server identity:

~~~js
const adapter = createGameMcpAdapter({
  actor: { sessionUuid: launchActorUuid, name: launchActorName },
  serverInfo: actualSdkServerInfo,
  runGameCommand,
  detailWriter,
  readDetailPage,
  isGameError: error => error instanceof ShiftError,
});
~~~

These are startup dependencies supplied by the existing host, never tool arguments. The actor is defensively copied, normalized and frozen. The server identity is copied and frozen. A caller cannot replace either through a request.

For every operation, the host must retain its existing canonical project/root/kind binding and obtain the current loaded project identity through its existing scope and current-profile checks. Pass that loaded identity to the adapter; it contains root, privateRoot and projectId. The adapter captures and freezes those own-data identity fields at each call and uses that same view across asynchronous API, writer and reader work. Mutating the host's original object cannot redirect a pending result into another project. Source-only profiles are refused. The existing Game API remains responsible for reloading project policy, checking the provider pin and operation allowlist, validating provider input, and native ownership/activity checks.

The existing server's caller-mode sibling registers these execution/detail schemas with source-only exclusion and explicit write/read annotations. Its launch options and outcome-preserving scope fence are documented in [caller mode](mcp-caller-mode.md). The common release owner still has to compose and qualify the complete package, deliver it through the normal release route and verify the actual client configuration. This library has no plugin registration hook and cannot extend an older installed catalogue by itself.

The UUID and name provide attribution. They are not operating-system authentication. Trusted launcher admission remains the host's responsibility.

## Execution request

GAME_MCP_EXECUTION_SCHEMA is a closed outer object with required operation and input. The operation must be one of the eighteen existing executable Game API names. Capabilities and details are separate routes and are not accepted here.

~~~json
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
~~~

Call adapter.execute(currentProfile, request, actualMcpRequestId). Provider-specific typed validation remains authoritative; the input object is not a new universal native schema.

An input agentId, when supplied, must match the launch actor. It is not injected into no-argument operations. The actor name is not rewritten into provider agentName. An input profile, where the provider defines it, is a build selector; it cannot replace the launch-selected project profile.

Project, actor, module, configuration, environment, provider, policy, signal and operation-context override fields are rejected before the Game API. Input is copied before the asynchronous call. Accessors, symbol keys, custom record prototypes, sparse arrays, unsupported values, excessive nesting and excessive size are rejected. The adapter invokes the supplied runGameCommand exactly once with the captured actor. It does not claim, attach, renew, resume, stop, generate a session UUID, retry, or infer a free native slot on the caller's behalf.

A status request may supply an own-data `sha256` string of exactly 64 hexadecimal characters as the provider's snapshot-continuation digest. The adapter forwards it unchanged, including its letter case, at offset zero or a later offset. The provider still validates its status schema and snapshot. The field remains forbidden for every other operation; it cannot select or replace a provider, module or project pin.

Returned session identifiers remain provider values. A later input or stop must use the exact appropriate session identifier, the same admitted caller and current provider policy. A live MCP connection is not a native-session identifier.

## Output and budgets

The output is a normal MCP content result. Its first block contains JSON text. Any images follow in the Game API's validated image-index order.

| Quantity | Bound or behavior |
| --- | --- |
| Neutral text and media-header envelope | 1,792 UTF-8 bytes, including JSON escaping and newline |
| Prospective modern JSON-RPC text and media-header envelope | 2,048 UTF-8 bytes with the actual request ID and supplied SDK server identity |
| Request ID | String or safe integer; at most 512 bytes after JSON encoding |
| Aggregate image base64 payload | At most 24 MiB; the trusted host may choose a smaller mediaBytes |
| Image blocks | At most four, PNG/JPEG/WebP; no truncation, reencoding or recapture |
| Execution request | At most 32,768 encoded UTF-8 bytes, depth at most 16 and at most 4,096 visited JSON values |

The text-envelope measurements replace each image data string with an empty string but retain its complete block headers. Media bytes are measured separately. This is deliberately not a 2,048-byte whole-image/frame claim. Valid base64 payload adds at most the declared media cap to the measured frame envelope. measureGameMcpEnvelope exposes the exact neutralBytes, frameBytes and mediaBytes calculation for host qualification.

Overlong or invalid correlation IDs refuse before the Game API. They are never rewritten. An irreducibly large incoming ID can still make a transport-generated refusal exceed a short-frame budget; the surrounding SDK/transport owner must retain that limitation rather than claim a universal frame bound.

For a fitting value, the complete Game API value is JSON-encoded unchanged. A nonzero exitCode, or value.ok:false, sets isError:true. Images are kept separate from JSON and detail files. The value's text, result, null/unknown readiness, ordered providerContent metadata and imageIndex mapping are preserved.

If the complete value does not fit, the adapter calls the existing detailWriter(profile)(value) once. Its string reference is returned in a bounded recovery result:

~~~json
{
  "ok": true,
  "kind": "game-mcp-result",
  "operation": "capture",
  "exitCode": 0,
  "shortened": true,
  "detail": "details:11111111-1111-4111-8111-111111111111",
  "providerCalled": true,
  "retryOperation": false,
  "media": { "delivered": true, "retained": false }
}
~~~

The immutable detail contains the complete value, including original text and structured/mixed-content metadata. It never contains the separate image payload. A media-limit refusal may preserve this value but explicitly reports media delivered:false and retained:false. A detail reference is not a promise of later binary-image recovery.

A returned API result followed by a local serialization, media or detail-write failure is an output failure after execution. It cannot be relabelled as a pre-dispatch refusal, and the adapter never invokes the operation again.

## Error facts

Errors use content[0].text JSON of the form {ok:false,error:{code,message,details}} and isError:true. Messages and recognized codes come from a finite public allowlist. Raw provider messages, stacks, arbitrary code-shaped strings, getters and whole error detail objects are not emitted.

| Observed point | providerCalled | Retained behavior |
| --- | --- | --- |
| Adapter argument/caller refusal | false | No Game API invocation |
| Nominal API refusal with an explicit boolean | The supplied true or false | Preserve supported nested diagnostics |
| API exception without reliable dispatch facts | null | Outcome remains unknown |
| Successful API return, then local output failure | true | dispatchResultReceived:true and output unavailable |
| Nonzero returned exit code | Preserved by the returned value or recovery result | isError:true even with text and images |

All adapter error/recovery projections state retryOperation:false. Supported optional facts include operationOutcome unknown/unavailable, phase post-observation, dispatchResultReceived and originalCode GAME_COMMAND_TIMEOUT. Unsupported private values are omitted. A false providerCalled means execute was not called; it is not a blanket claim that trusted provider import or construction had no effects.

The adapter does not implement mutation deduplication. Repeating an MCP call is not a safe reconciliation strategy for an unknown native outcome. Use the existing operation/session evidence and approved recovery route.

## Confined detail continuation

Call adapter.details(currentProfile, {detail, offset}, actualMcpRequestId). Offset defaults to zero and is an exact nonnegative UTF-8 byte offset. The request is closed and accepts only a canonical details:UUID reference plus offset.

The adapter admits only references that this same actor-bound adapter issued through its own writer for the same loaded root, privateRoot and projectId. It does not expose unrelated pre-existing task/private detail output. An unknown reference or another project refuses before the detail reader.

This admission map is in memory. Restarting the adapter does not automatically admit older references. Existing permitted CLI recovery remains available under its existing rules. Durable MCP client/server restart admission is not implemented or claimed by this source component; no new authority registry or task/session store is created.

The existing readDetailPage is called once per requested page and never redispatches Game. A returned page may need a smaller scalar-safe prefix to fit MCP escaping and framing. The adapter computes nextOffset from the actual delivered UTF-8 bytes, preserves detail and totalBytes, retains U+FEFF, and returns null only at the true end. It never returns a nonterminal empty page or skips an indivisible first scalar.
