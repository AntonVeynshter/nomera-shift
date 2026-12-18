# Save one returned game image

The optional --image-output client option saves the image already returned by
game capture or game observe. It uses the current project provider and its
existing admission checks. The command performs one game request and writes a
new local file only after validating the received image.

```text
nomera-shift game capture --session-id SESSION_ID --agent-id UUID --image-output ABSOLUTE_NEW_FILE.png --project PATH
nomera-shift game observe --image-output ABSOLUTE_NEW_FILE.png --agent-id UUID [PROVIDER_OPTIONS] --project PATH
```

Use the provider's current capabilities for the ordinary capture/observe
arguments. The client removes --image-output before forwarding those arguments.
Other game operations reject this option. Without it, the existing result and
separate image content behavior are unchanged.

## Destination and current project policy

The destination must be a normalized absolute PNG, JPEG or WebP filename under
the selected project's existing artifactRoots. Its parent directory must already
exist and be a real directory owned by the process user on POSIX. Redirected
paths, symlinks/junctions, existing output names and paths outside the approved
roots are refused. The command does not create destination directories.

The profile and path identities are checked before the game request and again
after it. Revocation or replacement prevents further writes; it never triggers
another capture. The existing provider remains responsible for native ownership,
input/session guards and engine/platform support. The client option adds no
native permission and does not change the project configuration.

Choose a new output name for each intended capture. Even an existing file with
the same bytes is not replaced. A request whose reply was lost must be reconciled
using its existing session, capture reference and output file.

## Receipt and complete game result

The CLI returns one JSON receipt within 2048 UTF-8 bytes. Its complete filename,
codes, states and detail reference are never shortened. A filename whose
worst-case receipt cannot fit is rejected before the game request.

The receipt identifies the project, operation and provider, and separates these
facts:

- requestAttempted means the client entered runGameCommand.
- providerCalled records whether that call reached the provider's execute method.
  It does not prove a native action or visible game effect.
- providerResponseReceived is true when the normalized game result returned,
  false when the provider was not called, and null when a post-dispatch error
  leaves the presence of a raw provider response unknown.
- providerExitCode preserves the returned provider status when available.
- detail refers to the complete original value, including original text,
  structured game state and any ordered providerContent metadata.

A returned game result is saved to immutable details before creating the image
file, including a nonzero provider result. Images remain separate; their base64
payload is not inserted into details or the receipt. If current policy or the
filesystem prevents saving details, the receipt does not claim a saved result.

| Artifact state | Meaning |
| --- | --- |
| SAVED | A successful provider result contained one valid image; a new file was written, synced and read back with identical bytes and SHA-256. |
| NOT_SAVED | No destination file was created by this request. A game request may already have occurred; inspect its separate fields. |
| PARTIAL | The destination file was created, but the complete write, readback or final identity/policy checks did not succeed. The file remains for inspection. |

image metadata describes the validated received bytes. artifact.readbackVerified
is true only for SAVED. Safe provider refusal codes remain visible. Local failures
identify their own stage and safe cause; raw exception messages are omitted.
retryOperation remains false in every outcome. No failure overwrites or deletes
a file, repeats the provider call, or opens a backend capture path.

ok:true and exit code zero certify local image saving. visualAcceptance is always
false. A PNG accompanied by state:null or stateUnavailable remains a frame with
missing state. Neither saving it nor hashing it proves an intended scene change,
input effect, sound, complete route or author acceptance.

## Library interface

```js
import { runGameImageOutput } from './src/game-image-output.mjs';

const saved = await runGameImageOutput(project, 'capture',
  { sessionId, agentId: actor.sessionUuid },
  { actor, file: absoluteNewFilename });
```

The result contains receipt, exitCode, separate content image blocks and, when
the core returned, the original value. The latter remains available to the
library caller even if a later local write fails. The optional argv path is for
the CLI's validated provider options, as in runGameCommand.

## Reused implementation and qualification

Adapted from earlier game tooling by AntonVeynshter (MIT).
The generic Shift module uses the actual direct provider interface and current
artifact roots; it does not invent an MCP route or route hash.

The existing canonical base64, PNG/JPEG/WebP signature, matching extension,
exclusive creation, file identity, single-link, sync and exact readback checks
are retained. The writer limits decoded images to 24 MiB. The outer game
envelope has its own existing 24 MiB base64-string limit; both apply.

Source fixtures and filesystem checks establish this client behavior. Installed
provider execution, visible gameplay and each claimed machine/engine/input
combination need their own evidence. The client does not implement a scenario
runner, native ownership transfer or gamepad input.
