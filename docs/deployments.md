# Verify a project's installed files

The deployment reader compares an explicitly selected installation with an
agreed, SHA-256-pinned inventory. It reuses Shift's confined artifact reader.
It does not open or initialize task storage, start a process or write into the
installation. A long response can create an immutable
detail record under the selected project's existing `.nomera-shift/details`.

## Profile

Configure a named deployment under the project's existing authority. Paths and
manifest field mappings belong in this local profile, outside the product:

```json
{
  "deployments": {
    "game": {
      "root": "published/application",
      "sourceRoot": "delivery/selected-source",
      "manifest": {
        "path": "delivery/approved-inventory.json",
        "sha256": "THE_AGREED_64_HEX_SHA256",
        "versions": {
          "game": "/release",
          "engine": "/engine/commit"
        }
      }
    }
  }
}
```

This is an addition to the existing profile, not a replacement for its storage,
artifact-root, acceptance or runner settings. Relative paths resolve against the
project; an absolute path must be explicitly configured. Deployment roots are
separate from artifact roots. Neither supplies authority to alter the other.
There is no CLI option to substitute an arbitrary root.

The expected manifest pin must come from the approved delivery/source record.
Do not hash an unreviewed candidate and change the profile merely to make a check
pass. The reader never updates this pin.

The default inventory format is:

```json
{
  "release": "game-42",
  "engine": { "commit": "approved-engine-revision" },
  "files": [
    { "path": "game.js", "bytes": 123, "sha256": "THE_EXPECTED_64_HEX_SHA256" }
  ]
}
```

The manifest is at most 16 MiB and contains between one and 100000 selected rows.
Every row is checked. Empty inventories, missing hashes/sizes, traversal, absolute
member paths, symbolic links, junctions and portable path collisions are refused.
Case and Unicode normalization collisions are refused on every platform so a
manifest cannot refer to different file sets on Windows and Linux.

An existing inventory can be used without rewriting it. Set `rowsPointer` to its
JSON-pointer array, `pathKey`, `bytesKey` and `sha256Key` to its row field names,
and optionally strip one explicit path prefix:

```json
{
  "rowsPointer": "/rows",
  "pathKey": "source",
  "bytesKey": "bytes",
  "sha256Key": "sha256",
  "stripPrefix": "resources/app/"
}
```

These fields belong inside `manifest`. Every path must have the selected prefix;
rows outside it are rejected, never silently skipped. Version pointers select at
most 16 short scalar values. A missing version value remains `null`.

## Commands

```text
nomera-shift deployment list --project PATH
nomera-shift deployment show game --project PATH
nomera-shift deployment verify game --project PATH
nomera-shift deployment compare game --project PATH
```

`list` lists configured IDs; it does not prove that their targets exist.
`show` verifies the manifest pin and shows declared metadata without hashing
installed files. `verify` hashes every listed member of the configured installed
root. `compare` additionally checks the configured source root against the same
manifest. A missing source root configuration is an explicit error.

A successful verification returns `manifest-match`. A stable missing or changed
member returns `manifest-mismatch`, a nonzero CLI exit status, factual counts and
the first discrepancy. Read errors, unsafe paths and changes during the
observation produce errors; they never become a successful partial result.

Each file is checked through its actual open descriptor. After both selected
trees have been read, the reader rechecks all recorded path/file identities and
the manifest. This catches an earlier member changing during a later hash
without hashing unchanged files twice. The result is explicitly
`atomicSnapshot: false`; an operating-system snapshot or installation write lock
is not acquired.

## Meaning and limits of a result

`declaredVersions` comes from the pinned manifest. `filesVerified` records whether
the actual listed files were checked. It does not turn a version label into a
claim about an executable that is currently running.

Coverage is `manifest-files-only` and `extraFilesChecked: false`. An unlisted
plugin or stale file is outside this check. Use a project's existing full-tree or
engine compatibility adapter where its acceptance criterion requires that.
Source and installed files must both match the same approved inventory for
`compare` to pass.

Receipt of a package, its installation, file verification, game execution and
visual acceptance remain separate facts. This reader establishes the file check.
It does not install a packet, interpret engine-specific compatibility rules,
claim a task, renew an assignment, accept a player's experience or recover an
interrupted installer. Start and resume approved build/install commands through
the existing task lifecycle, preserving the original task, resource, attempt and
run IDs.

Responses retain the existing 2048-byte limit. Follow a returned `detail` with
`nomera-shift details show REF --project PATH`; these detail reads also work without
opening task storage. The library functions `listDeployments`, `showDeployment`
and `verifyDeployment` return the same complete observations to local callers.

## Use an agreed inventory as a task criterion

`task create --deployment ID --title TEXT --acceptance TEXT` stores a
`deployment-manifest` criterion from this project's already pinned manifest.
It is mutually exclusive with `--artifact` and `--sha256`. Creation validates
the nonempty selected manifest, but does not require the target to be installed.

The stored `expectedBinding` retains schema/version, project and deployment IDs,
absolute target and manifest paths, manifest SHA-256, JSON row pointer, field
names and stripped prefix. Its `bindingSha256` detects a changed mapping.
Defaults and normalized lexical paths are compared by meaning; a normal target
directory replacement is allowed. No host name or new machine authority is
inferred. Task and evidence remain in the selected local project store.

`task verify` records bounded `technical-deployment-manifest` evidence linked
to the existing task revision, holder and assignment generation. Its CLI result
uses `manifestSha256`, `bindingSha256`, file/byte counts and explicit coverage
limits; it does not label the manifest digest as the generated receipt's digest.
`task finish` rechecks actual files and relevant profile mapping using the
stored expectations. Successful technical acceptance preserves any required
author-acceptance step and all existing task/run gates.

Lost create responses use the original request ID. Replay preserves the saved
criterion and still compares every explicit CLI input through the canonical
request ledger. It does not consult a later profile to replace historical pins.
A later verification does consult the current mapping and refuses drift.

This criterion uses installed-manifest mode only. Standalone `deployment compare`
can compare source and installed trees, but that extra observation is not an
implicit task criterion. Runtime/game acceptance and unlisted files remain
outside the reported proof. See [the existing-installer recipe](project-delivery.md)
for the full task/run sequence.
