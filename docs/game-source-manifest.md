# Declared Toolbox source manifest

The optional source manifest verifies an approved inventory of files in the
project-selected Toolbox package. It catches a changed dependency even when
the three direct entry modules retain their original SHA-256 values.
The package publisher remains responsible for complete dependencies, immutable
deployment and the native runtime's existing release requirements.

## Opt in through the trusted project profile

Add `sourceManifest` to an existing `game.toolbox` selection:

```json
{
  "sourceManifest": {
    "file": "approved-source-manifest.json",
    "sha256": "<SHA-256 of the exact approved manifest bytes>"
  }
}
```

The example is illustrative. Calculate the digest from the publisher's approved
raw file, then retain it in the project's existing profile. The manifest file
is relative to the selected package root and must end in `.json`.
A command argument cannot select or replace this setting. An omitted setting
preserves direct-entry verification; `null`, an incomplete object or unknown
fields are refused.

The manifest has exactly `schemaVersion` and `files`. Each file row has exactly
`path`, `bytes` and `sha256`:

```json
{
  "schemaVersion": 1,
  "files": [
    {
      "path": "game-session.mjs",
      "bytes": 12345,
      "sha256": "<SHA-256 of the exact approved file bytes>"
    }
  ]
}
```

This one-row example shows the schema, not a usable complete package.
Include every selected runtime, argument and configuration **module**, plus
the comparison module when configured. Their manifest digests must match the
existing direct-entry pins, and their paths must match the selected relative
entry paths exactly. Declare all other dependencies needed by that package.
The machine configuration data file remains outside this inventory.

## Admission and bounds

| Item | Limit or requirement |
| --- | --- |
| Manifest | Nonempty regular file, at most 64 KiB; approved raw SHA-256 |
| Inventory | 1–128 file rows, no case-folded duplicate paths |
| One declared file | 0–8 MiB; exact byte count and SHA-256 |
| Declared total | At most 32 MiB |
| Relative path | 1–256 portable ASCII characters, slash-separated |
| Selected direct entries | All present with their independently approved pins |

Paths reject traversal, empty components, backslashes, drive/stream separators,
Windows reserved names, trailing dots/spaces and other nonportable filename
characters. Symlink and junction components are refused. The manifest cannot
list itself. Neither the manifest nor any declared file may equal the selected
machine configuration path; this exclusion conservatively ignores case on every
platform and occurs before its content would be read. This is a path exclusion,
not discovery of other hardlinks or an inventory of sensitive files.

Reads use bounded regular file descriptors, an extra byte to detect growth,
SHA-256, and file/path identity checks before and after the read. The complete
declared set is checked again for replacement during an inventory pass.
The verifier never generates or edits the approved manifest or project profile.

Provider checks run before its first package import, after the imports and at
the adapter's existing parse, validate, describe and execute checkpoints.
The existing check after the configuration loader and the comparison executor
is preserved. A native game operation does not gain a new post-execution
verification or automatic retry. The file checks are observations at these
checkpoints; they do not seal the directory between checks.

## Content-only inspection

A publisher or deployment reviewer can inspect an already loaded trusted
profile without loading the Toolbox modules:

```js
import { inspectToolboxGameSource } from './src/game-toolbox.mjs';

const report = inspectToolboxGameSource(trustedProjectProfile);
```

This synchronous library API accepts the same profile object as
`createToolboxGameProvider`; it does not discover a project or accept a project
path. It reads the selected direct entries and, when configured, the approved
manifest and its declared files. It does not import provider code, invoke the
configuration loader, open the task store, reserve an execution version or call
a native game operation. No new CLI command is included.

A successful manifest report contains:

```js
{
  ok: true,
  kind: 'game-toolbox-source-report',
  mode: 'declared-file-manifest',
  manifestSha256: '...',
  declaredFileCount: 22,
  declaredBytes: 718688,
  directEntryCount: 4,
  declaredInventoryVerified: true,
  dependencyClosureVerified: false,
  moduleImportsPerformed: false,
  configurationLoaded: false,
  executionFenceReserved: false,
  nativeAcceptance: false
}
```

Counts are illustrative, not product defaults. In legacy mode, `mode` is
`entry-pins-only`; the manifest digest/count/bytes are `null` and
`declaredInventoryVerified` is `false`. A successful content inspection does
not establish valid module syntax, successful import or a working native
provider. The report does not select a version for a later execution.

## Process cache boundary

Before its first awaited import, provider creation reserves the canonical
package root and either its approved manifest digest or legacy loading mode.
Repeated or concurrent creation with the same mode and digest is allowed.
A different manifest, or a switch between legacy and manifest mode for that
root in the same process, returns `GAME_TOOLBOX_VERSION_CHANGED`.
A failed import retains its reservation. Root keys conservatively ignore case
on Windows and macOS, including case-sensitive macOS volumes; roots that differ
only by case may therefore need separate processes. The existing comparison
CommonJS entry fence remains in place. No import or require cache is cleared.

Use a new immutable package directory or a fresh process for a version change.
The fence records only loads managed by this adapter. It cannot certify
unrelated prior ESM imports, prevent other code from changing files, or prove
that bytes subsequently loaded by Node equal the bytes checked earlier.
Trusted module imports still evaluate their initialization.

## Qualification limits and deployment

This manifest verifies only declared content. It does not discover static or
dynamic dependency closure, validate every engine/OS helper, authenticate a
publisher, sandbox code or establish installed, native or visual acceptance.
An undeclared dynamic dependency remains outside the report.

Existing provider-specific release manifests, native helpers, configuration,
session ownership, activity journals and build exclusion still apply. A
minimal source bundle may fail those existing guards. This generic manifest
does not impersonate a provider's historical release format or authorize
relocating its journal or session directories.

Keep source inspection, release packaging, installed command qualification and
ordinary game acceptance as separate recorded results. See the
[compatibility adapter](game-toolbox-adapter.md) for the execution contract.
