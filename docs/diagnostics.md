# Diagnose the selected project's capabilities

Use the release's `doctor` command before guessing why an operation is unavailable:

```text
nomera-shift doctor --project /path/to/project
```

`--project` is required. Doctor does not discover ancestor profiles implicitly, so an ambiguity cannot expose unrelated private project paths. This source contribution must be included in a qualified release before the command exists in an installed Shift. The command reports safe configuration and filesystem prerequisites for the selected project. It does not expose the raw profile, owner identities, command arguments, credentials or private paths. A successful diagnostic response means the inspection completed; it does not mean every optional capability is configured or a real operation succeeded.

The reported top-level `projectId` is the actual identifier from the selected profile. Use it when preparing a binding for that project. Doctor internally loads and validates the profile and performs the bounded filesystem metadata checks described below.

## What the report establishes

- **Tasks:** an ordinary task profile selects a SQLite file relative to `.nomera-shift`. Doctor checks its path and file metadata without opening the database, creating it or reading its contents. An absent file reports `SQLITE_NOT_CREATED`; an existing regular file remains unverified with `SQLITE_NOT_OPENED`. Invalid, linked or nonregular paths remain unavailable. A source-only profile instead reports `task.state: "disabled"` with `SOURCE_ONLY_PROFILE` and performs no task-storage inspection.
- **Source reading:** whether the optional scope is configured, its limits, and how many configured source directories and exact files are present, missing or refused. Issues use `rootIndex` or `fileIndex` and safe codes, with one shared bounded issue list. Configured exclusions retain their lexical spellings and successful native resolutions; a matching root is reported as `SOURCE_ROOT_EXCLUDED`, including an equivalent root spelling recognized by native resolution. A missing root that matches a lexical exclusion remains refused. Exact-file inspection checks metadata without opening or hashing its body. Private, excluded, linked, nonregular, oversized or observably changed files are refused. Directory or file presence does not prove that a source read will pass content and snapshot checks.
- **OUTBOX:** whether the optional adapter is configured and its intended directory is present under the supported path rules. No message is sent or opened, and write permissions or successful publication are not inferred from a directory's presence.

Malformed optional source or OUTBOX configuration is reported for that capability without concealing the other capabilities. Base project schema and profile paths remain required. Ordinary profiles retain storage structural validation; the closed [source-only variant](source-only-profile.md) deliberately has no task storage. Ordinary task, OUTBOX and source commands retain their existing validation. Missing artifact-only directories do not block these diagnostics.

## Read the exact state

An absent optional feature is **not configured**. A missing optional directory is **unavailable**; a SQLite file that has not been initialized is explicitly **configured** with `SQLITE_NOT_CREATED`. A symlink or junction refusal remains distinct from absence. File presence does not establish database validity or operational acceptance. A partial set of source directories or exact files is shown with counts and a bounded list of issues; omitted issues are counted rather than silently presented as a complete list.

All responses fit within 2,048 UTF-8 bytes after JSON encoding, including the newline. Diagnostics do not create generic detail records, initialize a replacement project, create missing directories, change policy, claim a task or renew an assignment. A path or file that changes during inspection produces an uncertain/unavailable result rather than an invented success.

Use the reported capability and error code to correct the existing project setup through its normal authority, or continue an independent task. Do not initialize another project, change identities or broaden roots to bypass a refusal. Game/build ownership, native operation acceptance, connected MCP availability and successful process handoff are separate observations; this command neither performs nor proves them.

## Developer API

`inspectProject(profile, { deadlineMs, operationContext })` produces the same bounded diagnostic object used by the CLI. The caller supplies a loaded, validated base project profile. Diagnostic loading can defer optional capability validation so that this function can report each capability independently. One original execution context covers the metadata checks. This is a reporting path; ordinary command validation defaults are unchanged.