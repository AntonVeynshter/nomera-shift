# Game operations through a project provider

Shift's optional game entry point connects a project-selected game provider to
the same CLI used for tasks. Game requests do not initialize or open the task
store. The provider, project policy
and existing native admission remain responsible for a real game operation.

This source adds a compatibility path to an existing Toolbox package and a
small provider interface for other integrations. It does not claim that a
game is installed, that an operating system is qualified, or that all Toolbox
internals have already moved into Shift.

## Commands

Select a project and use your own session UUID. For permissions and missing providers, see [Diagnose game input](#diagnose-game-input).

```text
nomera-shift game --help
nomera-shift game capabilities --project PATH
nomera-shift game capabilities --operation input --project PATH
nomera-shift game builds --project PATH
nomera-shift game status --project PATH
nomera-shift game owner-status --project PATH
nomera-shift game run-report --run ABSOLUTE_PATH_OR_last --project PATH
nomera-shift game owner-claim --agent-id UUID --agent-name OWN_NAME --project PATH
nomera-shift game start --profile BUILD_ID --agent-id UUID --project PATH
nomera-shift game attach --profile BUILD_ID --pid PID --agent-id UUID --project PATH
nomera-shift game snapshot --session-id SESSION_ID --agent-id UUID --project PATH
nomera-shift game input --session-id SESSION_ID --agent-id UUID --action move --forward 1 --duration-ms 250 --project PATH
nomera-shift game capture --session-id SESSION_ID --agent-id UUID --request-id FRAME_ID --project PATH
nomera-shift game logs --session-id SESSION_ID --agent-id UUID --project PATH
nomera-shift game memory --session-id SESSION_ID --agent-id UUID --project PATH
nomera-shift game stop --session-id SESSION_ID --agent-id UUID --project PATH
nomera-shift game details details:UUID --project PATH
```

Other provider operations are observe, focus, ping and close-abandoned. Use
capabilities for their current argument contracts. Configured operations and
a process listing do not prove a ready connection or native permission.
A successful input dispatch does not prove a visible effect: observe the
ordinary game state and successive frames.

Global project options work before or after the game command. --help and
--version do not dispatch a game operation. Game requests reject caller
configuration/module/root/environment overrides. The request's agent UUID must
match an explicitly supplied actor; UUIDs provide attribution, not OS
authentication. The local project/profile owner and provider code are trusted.

An ordinary-profile MCP client can inspect the same descriptor metadata with `shift_game_capabilities`, using `{}` or `{"operation":"input"}`. These calls retain the complete-value response; `view: "full"` is an explicit equivalent. For a descriptor that exceeds one response, `{"view":"page","offset":0,"limitBytes":900}` starts UTF-8 JSON pages, with an optional operation filter. Continue with the returned `nextOffset` and `snapshot` to reconstruct `{projectId,operation,value}` plus its final LF; `value` contains the complete unchanged descriptor metadata. Each page obtains one fresh description, and a changed project/filter/value snapshot is refused. This call needs no actor and does not dispatch the described operation. Trusted provider import, construction and `describe` may still have effects; `providerCalled: false` refers only to `execute`. See [MCP Game capabilities](mcp-readonly.md#game-capabilities) for the closed arguments, byte and wire budgets, reconstruction and fixed refusals. Source-only profiles do not expose this tool. The filtered CLI and MCP responses include `operationAccess.allowed`. A disabled operation remains discoverable with `GAME_OPERATION_NOT_ALLOWED` and a suggested next step. A missing project profile, an unconfigured provider, a missing module and a provider failure have separate diagnostics. Follow `error.next` and check the existing project before trying again. Short CLI output keeps the permission decision alongside the detail reference.

## Optional caller-bound MCP

The same existing Game API is available through `shift_game_execute` and `shift_game_details` in explicit [caller mode](mcp-caller-mode.md). Both startup flags `--agent-id OWN_SESSION_UUID --agent OWN_AGENT_NAME` are required. The fixed actor is attribution; current project policy, native ownership and the provider's typed admission still apply. A request's `input.agentId`, when supplied, must match that actor. Result images remain separate content, and complete large output is recovered through immutable details issued by the same adapter.

The [project delivery consumer](project-delivery.md) requires its own declaration and preserves the original job identity.

Retain the original session/run and observed result after an uncertain Game response. Closing the MCP connection does not stop the game, cancel a delivery operation or authorize another start. Source composition and donor SDK results do not establish installation or an actual registered client's native use.

## Saved run report

Use `game run-report --run ABSOLUTE_PATH_OR_last` to read one completed saved
run. The project must explicitly enable `run-report` and select a provider
supporting this operation. The API input is `{run}`; caller attribution is
optional and does not become a reader option. The operand must be an absolute
local file path or the exact word `last`, without controls or parent traversal,
within 2048 characters and 4096 UTF-8 bytes.

For Toolbox, the existing pinned comparison entry must also export
`makeReader` and `readRun`. The bridge calls those original functions once
each with the current trusted `runCompare` scope. It does not parse metrics
again, compare a run with itself, invoke a legacy shell report or inspect the
current game. Existing compare-only modules continue to support comparison.

A successful result has `savedRunOnly:true` and preserves the complete original
report in `result`, including unknown values, source units and additional
fields. A large CLI result retains a whole-report details pointer and may show
complete original summary fields within the 2048-byte budget. Omitted fields
are available through details; absence from the summary is not missing evidence
in the saved report. Reading details does not execute the reader again.

`last` follows the source's configured latest pointer or its existing closed-run
selection and refusal rules. It is not a live-process or free-slot observation.
A successful read, an end label or a saved PID does not accept a run, establish
current ownership or verify a build. Report roots, optional sidecars and source
format availability remain the selected provider's contract.

## Owner and activity observation

The optional owner-status operation observes the selected machine's current
game/build activity through its existing provider. For Toolbox, configure and
pin activityModule as described in the adapter documentation. The bridge calls
inspectMachineActivity with readOnly:true and retains its original structured
observation and activityText. It does not reconstruct a classifier.

This operation accepts no provider arguments. Global caller attribution is
optional and never substituted for an observed owner. The project must explicitly
enable owner-status. Creation and description do not load machine configuration
or run the inspector; each execution freshly loads the current selected config.

The Toolbox collector reads its machine-wide activity namespace and OS process
inventory. Its installed host layout can take precedence over projectRoot;
artifact roots do not isolate this observation to a project directory. A result
such as free, abandoned or an owner UUID is an observation, not permission to
claim, control or close a game. Subsequent actions retain their own admission.
No result is automatically published to a monitoring store or relabeled as
evidence from another source revision. CLI details may be written locally when
needed to retain a large observation.

## Optional ownership acquisition

`owner-claim` requires both an explicit project allowlist entry and a provider
that publishes this operation. Supported machines and admission remain the
selected provider's contract. The reviewed Mac Toolbox implementation acquires
only a genuinely free machine under its existing activity, coordination and
viewer locks; it does not launch, close or adopt a live game.

Pass your own UUID and name through `--agent-id` and `--agent-name`; API input
uses `{agentId, agentName}`. The provider validates the name. Shift's `--agent`
and `actor.name` remain attribution metadata and are not injected into provider
arguments. When an actor is supplied, the request UUID must match it.

A supporting Toolbox package also accepts `--agent-name` for `start`. The
reviewed Mac fresh-start path can acquire the free machine inside that same
provider call; Shift does not send a separate claim first. Resume, attach and
status retain the provider's distinct admission paths.

Packages without the descriptor refuse
`owner-claim` with `GAME_TOOLBOX_OPERATION_UNSUPPORTED` before
execution. Existing start arguments remain unchanged; supply the name option
only when the selected provider advertises it. An error after claim execution
begins has an unknown mutation outcome and must not be retried automatically.

## Project policy

The current .nomera-shift/profile.json supplies an explicit game.operations allowlist.
An absent provider or an operation removed from that list fails closed. Each
request reloads the project profile, checks the policy snapshot before dispatch,
and preserves the provider's original session, gate and activity directories.

For the reused Toolbox runtime, see [the adapter](game-toolbox-adapter.md).
Keep its configured native/package/version policy and process guards. Do not
create a parallel lock directory for a game already controlled through Toolbox.
No game command silently grants a native slot, changes another agent's UUID,
claims a task, or repeats a provider execution.

A project may instead select a trusted local module:

```json
{
  "game": {
    "adapter": "module",
    "module": "integrations/game-provider.mjs",
    "sha256": "<64 hexadecimal characters for that entry module>",
    "operations": ["builds", "status"],
    "configuration": {}
  }
}
```

The example is the game section of an existing valid project profile. Both
adapters require explicit operations; extending that list is a project policy
decision, not a way to bypass the provider's own native checks.

## Provider interface

A module exports gameProviderApiVersion = 1 and createGameProvider. The latter
receives only projectId, projectRoot and the profile's configuration object:

```js
export const gameProviderApiVersion = 1;
export async function createGameProvider(context) {
  return {
    parse(operation, argv) { /* validated CLI arguments */ },
    validate(operation, input) { /* normalized typed arguments */ },
    describe(operation) { /* descriptor or complete catalogue; no native call */ },
    async execute(operation, input) {
      // Retain existing project/native/session checks in this implementation.
      return { text: '...', code: 0, structuredContent: {}, content: [] };
    },
  };
}
```

These methods form a trusted code boundary, not a sandbox. Parse and validate
must perform no game operation. Execute is called at most once per request.
The provider's regular entry file is SHA-pinned and links/junctions in its path
are refused. A changed entry digest selects a fresh import. Relative transitive
dependencies remain trusted package code and may be cached by Node; use a new
immutable versioned package directory for dependency changes. An entry hash
does not certify every transitive file.

The library API is runGameCommand(projectPath, operation, input, {actor}), where
actor is {sessionUuid, name}. A loaded project identity may also be supplied;
it is reloaded and compared before the operation. For session operations input
contains agentId and the appropriate session/process fields. Provider APIs
determine exact engine and platform availability.

## Output and recovery

CLI text is at most 2048 UTF-8 bytes. Larger results have an immutable details
reference. The short game result retains available complete session/process
identity fields within the budget; an oversized field gets an explicit detail
pointer. Use game details with the returned offset to read omitted state.
The details route also works without opening task storage.

Library results separate value, exitCode and image content. A provider may return
text and image blocks together. The original top-level text and structured
result stay in value.text and value.result. Additional text is preserved in
value.providerContent, in the provider's original block order. Each text entry
has type and text; each image entry has type, imageIndex (a zero-based index into
the separate image content array) and mimeType. This metadata appears only when
there is a text block, so existing image-only results keep their shape.

The returned content array contains images only. Images do not become base64
inside the JSON or details. Image results include imageCount; results with text
blocks include textBlockCount. A shortened result includes a /providerContent
detail pointer so additional text remains available without bypassing the
2048-byte text budget. Image-capable clients may use the separate image blocks;
the provider's capture reference remains part of its structured result.
For a CLI file artifact, use the optional [image output](game-image-output.md)
client option on capture or observe. It saves one already returned image and
retains the complete game result in details.

At most four provider content blocks are accepted. Top-level text plus all
additional text blocks share a 1 MiB UTF-8 limit. Existing image type, encoding
and size checks still apply; unknown content block types are refused. A malformed
result can be rejected after the provider has executed. That outcome records
providerCalled:true and retryOperation:false; validation never retries the
operation.

Typed provider refusal codes remain visible. Arbitrary driver error messages
and stacks are withheld. Unknown input outcomes retain safe phase and dispatch
diagnostics and retryOperation:false. If execution returned but writing its
output failed, GAME_RESULT_OUTPUT_FAILED reports providerCalled:true. Inspect
the same process/session rather than issuing another start or input.

## Qualification limits

Disposable provider and adapter tests check routing, policy changes, argument
parity, one call, output recovery and preservation of backend refusals. A check
against public Toolbox source can additionally establish compatibility with that
exact revision. Neither establishes ordinary visible gameplay.

Keep Windows/macOS/Linux, CDP/Godot/Unreal and individual operation qualification
separate. A configured or described command does not create missing support.
Cross-agent live-session transfer, raw controller input and backend-specific
start/stop support require their own implementation and ordinary acceptance.


## Diagnose game input

From the source root, use `node bin/nomera-shift.mjs game capabilities --operation input --project "PATH"`. The equivalent MCP call is `shift_game_capabilities` with `{"operation":"input"}`. Use a configured task project and its trusted provider. Discovery can load and query the provider, but never sends input to the game.

| Result | What to check |
| --- | --- |
| `ok:true`, `operationAccess.allowed:true` | Policy permits the operation. Check the actual session, focus and provider prerequisites separately. |
| `ok:true`, `operationAccess.allowed:false` | Discovery succeeded. Read `operationAccess.code` and `operationAccess.next`. Ask the owner to review the permitted operations. |
| `GAME_PROJECT_MISSING` or `GAME_PROFILE_MISSING` | Verify the directory and its existing profile. Implicit discovery can return `PROJECT_NOT_FOUND`. |
| `GAME_NOT_CONFIGURED` | The project has no configured game provider. |
| `GAME_PROVIDER_MISSING` or `GAME_PROVIDER_CHANGED` | Have the owner verify the installed module and its pinned digest. |
| `GAME_PROVIDER_FAILED` | Inspect the provider logs and its local dependencies. |

For a refusal, follow `error.next` when present. A shortened response can still carry the permission decision. Read the referenced details if you need the full descriptor. A capability check gives no evidence that a previous game command ran.

## Explicit ordinary observer

The separate `game observer` route provides status, cached scene/state reads
and retained diagnostics for one profile-selected, already admitted observer descriptor.
See [ordinary game observation](game-observer.md) for its independent scope,
expected-session binding, single-request protocol and freshness limitations.
It does not replace the game provider's `observe` or `snapshot` operations.
