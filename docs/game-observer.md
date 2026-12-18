# Explicit ordinary game observation

The optional `nomera-shift game observer` interface reads an already admitted ordinary
game endpoint through the existing Toolbox version-2 observer protocol. It
provides ten commands for session status, cached scene/state reads and retained
diagnostics. Each command must be explicitly permitted by the current profile.
The current project profile selects one exact descriptor and recorded session.
This interface never discovers other sessions, probes PIDs, acquires a game slot,
starts a game, sends input, pauses/resumes observers, or selects an owner route.

## Profile and admission

Configure the optional `game.observer` section. It can coexist with the normal
game provider and does not require that provider to be configured. The ordinary
Shift schemaVersion, storage and artifactRoots fields are still required; observer
operations do not resolve or open the native task helper.

```json
{
  "game": {
    "observer": {
      "protocol": "ordinary-v2",
      "descriptorFile": "/srv/example/observer-sessions/native-session.observer.json",
      "allowedRoots": ["/srv/example/observer-sessions"],
      "expectedSession": {
        "pid": 12345,
        "owner": "11111111-1111-4111-8111-111111111111",
        "label": "example-native",
        "sessionId": "22222222-2222-4222-8222-222222222222"
      },
      "commands": ["observer_status", "snapshot", "story_state"],
      "timeoutMs": 1500
    }
  }
}
```

These example identities and paths must be replaced with the project's admitted
session. Windows uses normalized absolute local paths in the same schema.
Descriptor roots are explicit and independent of artifact roots. Root-level
volumes, remote paths and symlink/junction paths are refused. No default project
name, machine path, permission exception or engine setting is compiled into Shift.

The profile does not itself grant access to somebody else's session. Deployment
must supply a descriptor already allowed by the project's current native/observer
policy. Existing reader refusals and timing/hold restrictions remain authoritative.
A public capability listing is not permission to read an unapproved descriptor.

The descriptor must be a bounded version-2 observer record, with readOnly true,
the exact four expected identity fields, a local observer port and a lower-case
64-hex private token. Only the local /observe endpoint is used. A valid createdUTC
is required; when expiresUTC is present it must be a valid future timestamp.
An omitted expiry does not establish cache freshness or perpetual admission.

Only the profile may select the descriptor, roots, expected native identity,
timeout or protocol. Callers cannot override them with arguments, environment
variables or an alternate module. `commands` explicitly permits a subset of the
ten commands; an empty list disables requests. The example above permits only
its three listed commands; adding code support does not expand an existing
profile. The timeout defaults to 1500 ms and accepts 250–25000 ms.

## CLI and library

```text
nomera-shift game observer capabilities --project PATH
nomera-shift game observer observer_status --project PATH --agent-id YOUR_UUID
nomera-shift game observer snapshot --scene main --project PATH
nomera-shift game observer story_state --keys '["doorOpen","phoneState"]' --limit 8 --offset 0 --project PATH
nomera-shift game details details:UUID --project PATH
```

`capabilities` reads current project configuration only. It does not open the
descriptor or contact a game. Optional actor attribution is your own UUID;
it never replaces the descriptor's recorded native owner.

| Command | Arguments | Evidence |
| --- | --- | --- |
| observer_status | None | Requires an observer/readOnly response with exact PID, owner, label and session ID echo. |
| snapshot | Optional scene, 1–256 characters | Reads the host's cached snapshot. |
| story_state | Optional limit 1–8, offset 0–4096, keys (up to eight strings of 1–128 characters), prefix (0–128 characters) | Reads authored state exposed by the host; no project-specific keys are assumed. |
| find | Optional limit 1–8, offset 0–Number.MAX_SAFE_INTEGER, scene (1–256), name/material (1–200 characters) | Reads a bounded authored-object page without requesting rendering. |
| material | Required id (1–256), optional scene (1–256 characters) | Reads already bound materials. |
| bounds | Required id (1–256), optional scene (1–256 characters) | Reads cached bounds; absent cache remains unavailable. |
| memory_owners | Optional limit 1–8, offset 0–4096, owner tag (0–128 characters) | Reads existing logical allocation tags and existing host process memory as distinct sources. |
| load_phases | Optional limit 1–8, offset 0–4096 | Reads existing PerformanceMeasure durations. |
| shader_programs | Optional limit 1–8, offset 0–4096, name (0–128 characters) | Reads cached compiled-program metadata and existing timings. |
| frame_functions | Optional limit 1–8, offset 0–4096 | Reads retained renderer-method timings. |

Unknown fields and commands are refused before the request. The strict input
schemas are taken from the existing observer server without importing or starting
that server.

```js
import { runGameObserver } from './src/game-observer.mjs';

const { value, exitCode } = await runGameObserver(
  '/srv/example/project',
  'story_state',
  { keys: ['doorOpen'], limit: 1 },
  { actor: { sessionUuid: '33333333-3333-4333-8333-333333333333' } },
);
```

A successful value includes the complete sanitized result, recordedSession and
the local request/response interval. `requestAttempted` means fetch was entered;
`responseReceived` means an HTTP Response object was received;
`responseBodyReceived` means the complete bounded body was read. None proves a
renderer update, a game action or a fresh cache.

The output explicitly retains `cacheFreshness:"unreported"`,
`actionEffect:"unverified"`, `processIdentityVerified:false`,
`nativeOwnershipVerified:false` and `retryOperation:false`. The descriptor has
no verified OS process birth or executable/build identity. Snapshot and story
requests carry expectedSession; unlike status, they do not require a host identity
echo. Their identityEvidence is therefore descriptor-and-request.

Known credential fields are omitted and exact private token/path echoes are
redacted before API, CLI or details output. `resultRedacted:true` makes these
changes explicit. A key collision or unsupported depth is refused; bounded
arrays and objects are never silently truncated. Missing or redacted state
cannot satisfy a predicate that needs the omitted value.

CLI JSON stays within 2048 UTF-8 bytes. If needed, the complete sanitized value
is written once to immutable details. The short response keeps the recorded
session, request diagnostics and evidence qualifiers, with a whole /result
reference. A details-write failure reports the completed request accurately and
does not send another observer request.

## Source reuse and repaired admission gap

Adapted from earlier game tooling by AntonVeynshter (MIT).
Version-2 admission and sanitization are
adapted from `ordinary-observer.mjs`; the ten argument contracts come from
`ordinary-server.mjs`. The original engine host and protocol are unchanged.

The original composition admitted a descriptor through readObserver and then
reopened it in callGame. Session-field comparison did not pin the port, token or
expiry from the admission read. The new transport opens one bounded descriptor
through a guarded file handle and derives both admission and request parameters
from that same private snapshot. It checks pathname/ancestor identity, contents
and expiry immediately before the single POST and after receiving the body.
Current profile identity/content is checked before dispatch, after receiving
the bounded body, and before returning the result.

A changed descriptor or policy invalidates the response. The client cannot make
filesystem checks atomic with a remote host; it never claims that the endpoint
remained unchanged for the whole interval. Host enforcement of expectedSession,
timing and pause guards remains required. Request times are local observations,
not host cache timestamps or action sequence evidence.

## Failure and qualification boundaries

Redirects are refused. The request body is at most 8192 UTF-8 bytes and the
observer response at most 2000 bytes. The client preserves safe typed refusal
codes and withholds raw exception messages, private descriptors and stacks.
Timeouts, invalid bodies, mismatched identities and changed admission return no
verified result. HTTP/body progress remains available in safe error details.

No automatic retry, discovery fallback, owner fallback or observer resume occurs.
Read-only access may still be refused by a timing or pause guard. A caller must
inspect the same admitted session and current policy before making a later,
separate request.

Fixture tests qualify the client contract, file admission and output behavior.
They do not prove an installed ordinary host, any engine bootstrap, live game
ownership, fresh action feedback, or scenario acceptance. Those checks remain
separate for each machine, operating system, engine and existing native owner.
The scenario runner and machine activity normalizer retain their own interfaces;
observer responses never become an acknowledged-control or launch fact here.


## Scene reads and retained diagnostics

The seven additional commands use the same one-request observer transport. Their
input schemas and read-only descriptions come from ordinary-server.mjs at the
source revision above. The admitted client source does not include the engine
host implementation or typed response schemas for these commands. Their declared
cached/retained behavior therefore still needs qualification on an existing
admitted host; client fixtures cannot certify renderer side effects.

```text
nomera-shift game observer find --name Door --limit 8 --offset 0 --project PATH
nomera-shift game observer material --id object-id --scene main --project PATH
nomera-shift game observer bounds --id object-id --project PATH
nomera-shift game observer memory_owners --owner-tag renderer --limit 8 --project PATH
nomera-shift game observer load_phases --offset 0 --limit 8 --project PATH
nomera-shift game observer shader_programs --name water --limit 8 --project PATH
nomera-shift game observer frame_functions --offset 0 --limit 8 --project PATH
```

In the library API, memory_owners accepts args.owner as the logical allocation
filter required by the original schema. The CLI calls this --owner-tag to make
its meaning explicit; --owner is refused. This filter never changes the profile's
expectedSession.owner, private token or native admission. Existing response
identity checks remain in force. If a host uses a top-level owner response field
for a logical tag, that response is refused as an identity mismatch until its
actual schema is qualified; this adapter does not guess another meaning.

Missing values remain missing or unavailable; a reported zero remains zero.
No host diagnostics are synthesized or normalized here. Do not combine logical
allocation tags with OS process memory or interpret them as native ownership.
PerformanceMeasure names are not automatically startup phases. Cached shader
metadata does not establish a complete shader set or future compilation cost;
retained renderer timings are not a fresh frame benchmark.

Pagination is an explicit subsequent request. Follow only pointers the host
actually returned; no nextOffset, complete coverage or stable multi-page snapshot
is invented. The observer find page is limited to eight items even though the
separate owner interface permits larger pages. material and bounds require an ID
and accept no pagination fields. Reading absent bounds never requests a new bounds
calculation. The client requests no material compilation, new profiling window
or installation of renderer callbacks.

Owner-only object_cost and frame_cost measurements, move/undo/redo/capture and
observer pause/resume/gate controls are excluded. An unavailable observer result
does not fall back to those operations. cacheFreshness and actionEffect remain
unreported/unverified for every additional command.
