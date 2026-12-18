# Source-only profiles

A source-only profile provides source reads and diagnostics without defining task storage, a runner or another task authority. Select it with the existing explicit project locator:

```text
nomera-shift doctor --project /path/to/source-view
nomera-shift-mcp --project /path/to/source-view
```

The selected directory contains its own `.nomera-shift/profile.json`. Use a separate source-view directory when the project already has a task profile. Create or change this configuration only through the owner's existing authority. This feature never replaces an existing task profile.

## Create an unconfigured view

This source contribution adds an explicit initializer for a new, already existing project directory:

```text
nomera-shift init --source-only --project /path/to/source-view --id published-source-view
```

Omit `--id` to generate a `project-UUID` identifier. The new mode accepts only `--project`, `--id`, `--source-only`, help and version options. It does not accept task, helper, runner, artifact, source-root, exact-file or configuration-copy options.

The directory must have no `.nomera-shift` entry at all. An existing directory, orphaned or malformed layout, file, symlink or junction is refused without opening its contents. Initialization creates only:

```json
{
  "schemaVersion": 1,
  "kind": "source-only",
  "projectId": "published-source-view"
}
```

There is no `sourceRead` grant, task store or helper setting. The bounded response reports `sourceConfigured: false`; doctor reports an unconfigured view, and source operations retain `SOURCE_READ_NOT_CONFIGURED`. Declaring any permitted source remains a separate action under the project's existing authority. Do not create a replacement view to bypass a refused project or object.

Creation claims a fresh namespace, writes the profile exclusively and flushes it before validation. It is not a transaction across directory creation and profile persistence: a write, flush or final-validation failure can leave an empty namespace or partial profile. Preserve that original entry and reconcile it through the existing owner route. The initializer does not remove uncertain output, retry, overwrite or adopt it; another initialization of that entry is refused.

Initialization does not register an MCP host or change an existing project.

## Declare the permitted source

A source-only profile has this closed shape:

```json
{
  "schemaVersion": 1,
  "kind": "source-only",
  "projectId": "published-source-view",
  "sourceRead": {
    "files": ["/srv/public-project/DECISIONS.md"],
    "roots": ["/srv/public-project/src"],
    "deniedPaths": ["/srv/public-project/src/private"],
    "maxFileBytes": 1048576
  }
}
```

The example paths are placeholders for already authorized source. Use native absolute paths on the selected machine, or relative paths based on the source-view directory. On Windows, escape backslashes in JSON. Configuring a file does not copy it, change filesystem permissions or change an existing refusal.

Only `schemaVersion`, `kind`, `projectId` and `sourceRead` belong in a source-only configuration. Storage, artifact roots, runner settings, acceptance policy, OUTBOX and deployment settings are refused. The loaded profile contains no generated database or helper location. `sourceRead` may be absent so that diagnostics can report an unconfigured view; source operations still require a valid positive grant.

An ordinary project profile continues to omit `kind`. Missing storage does not implicitly make an ordinary profile source-only, and unknown kinds are refused.

## Separate file and directory permission

`sourceRead.files` grants exact pathnames. `sourceRead.roots` grants directories. Either array may be omitted or empty, but a configured source policy must contain between one and 32 entries in total. Existing denied-path and file-size limits remain in force.

```text
nomera-shift source read /srv/public-project/DECISIONS.md --project /path/to/source-view
nomera-shift source find /srv/public-project/DECISIONS.md --literal "decision" --project /path/to/source-view
nomera-shift source list /srv/public-project/src --project /path/to/source-view
nomera-shift source paths /srv/public-project/src --literal ".mjs" --project /path/to/source-view
```

An exact file grant does not authorize its parent directory, siblings, descendants or another hard-link name. A file-only policy supports reading and literal search of its admitted files. Listing, recursive path lookup and age counts require an explicit directory root; they do not enumerate a parent directory to discover the granted file.

File references must match a configured resolved pathname under the platform's path rules. On POSIX, use the configured spelling even if the filesystem also recognizes a different case spelling. Shift does not globally lowercase POSIX names. After positive path admission, the existing native path checks still apply. A configured spelling that the filesystem resolves to the intended ordinary file can be used, while a different hard-link spelling gains no implicit permission.

Private Shift/Git metadata, credential filenames, configured lexical and native exclusions, symlinks and junctions remain protected. Whole-file UTF-8, control-byte, size, credential-content and checksum checks still apply before any text is returned. A file grant that now names a directory is refused. An unrelated missing grant does not prevent reading another admitted file.

Continuation binds the admitted file, selected grant and source policy. Replacing the file or changing the policy requires a fresh snapshot. Directory-only configurations keep their existing snapshot behavior. See [source reading](source-read.md) for byte offsets, reconstruction and safe refusals.

## Source operations are explicit

A source-only profile must be selected with `--project`. Automatic ancestor discovery never selects it or discards it to choose an enclosing task project. Multiple ancestor profiles may still produce the existing ambiguity refusal. Ordinary `source read` discovery remains available for an ordinary project profile.

Valid source-only operations are `doctor`, `source read`, `source list`, `source find` and `source paths`. Task reads and mutations, history, request replay, details, OUTBOX and deployment commands are refused before task storage, helper or runner resolution. The fixed refusal is `SOURCE_ONLY_OPERATION_REFUSED`. An implicit source-only selection returns `SOURCE_ONLY_PROJECT_REQUIRED`.

`nomera-shift init` without `--source-only` retains ordinary task-project initialization. Neither mode replaces an existing profile; the source-only mode additionally refuses any existing `.nomera-shift` entry with `PROJECT_ALREADY_INITIALIZED`. There is no automatic migration.

The direct task-store API also rejects options whose observed `kind` is `source-only` before reading database, helper or clock options. This preserves the typed profile boundary. Arbitrary code that supplies unrelated raw database paths remains subject to its own authority; source-only mode is not an operating-system sandbox or an authentication mechanism.

## Diagnostics without task dependencies

For a source-only view, doctor reports:

```json
{
  "profileKind": "source-only",
  "task": {
    "state": "disabled",
    "code": "SOURCE_ONLY_PROFILE",
    "storeOpened": false,
    "operationTested": false
  }
}
```

This is an excerpt of the complete report. Doctor does not resolve an environment-selected or packaged helper for this mode. Source directory and exact-file counts distinguish present, missing and refused entries. Issues identify numeric `rootIndex` or `fileIndex` values and fixed codes; one shared issue limit keeps the report bounded.

Exact-file inspection uses metadata only. It does not open the source body or hash it. Private, excluded, linked, nonregular, oversized or observably changed files are not advertised as present. Metadata presence still does not establish that text or credential screening will accept the file. The report retains `operationTested: false` and exposes no configured paths.

## MCP scope and profile updates

The MCP launcher continues to accept the same `--project DIR` option and closed tool schemas. At launch, it binds the canonical directory, project ID, profile kind and checked directory identities. Calls reload only that selected profile.

The owner may replace the profile atomically to update source policy. Revocation applies on the next call. Changing the profile kind or project identity returns `MCP_PROJECT_CHANGED`; the new kind is checked before any ordinary task-storage resolution. Restart with the intended explicit selection after a deliberate identity change. Client tool arguments cannot choose a profile or create task authority.

The existing result budgets, continuation and legacy/modern SDK behavior remain in effect. Source qualification does not establish installed availability or a ChatGPT connection.

## Developer entry points

`initializeSourceProject(directory, { id })` creates the same unconfigured profile in an explicitly selected existing directory; omit `id` for a generated identifier. It returns the source-purpose loaded profile after checking the written bytes and identity, with task-helper and artifact resolution disabled. Its options accept only `id`; it does not copy configuration or grant source access.

`loadProject(directory, { purpose: 'source', resolveTaskHelper: false, resolveArtifactRoots: false })` explicitly loads the selected view for source operations. Its default purpose remains `task`, which refuses source-only mode. Diagnostics use `purpose: 'doctor'` and can defer capability validation to report malformed optional source configuration.

`expectedKind` is an internal loader consistency check used by MCP. It is checked before kind-specific resolution. Neither loader purpose nor an expected kind is a caller identity or a permission grant.
