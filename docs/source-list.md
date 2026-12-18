# Discover project source files

Use `source list` to discover the immediate children of an explicitly permitted source directory, then pass the chosen path to `source read`.

```text
nomera-shift source list src --project /path/to/project
nomera-shift source list src --offset NEXT_OFFSET --snapshot SNAPSHOT --project /path/to/project
nomera-shift source list src --limit 10 --project /path/to/project
nomera-shift source read src/example.mjs --project /path/to/project
```

The project must be explicit. The new listing uses the existing `sourceRead` profile described in [source reading](source-read.md); it does not introduce another scope or inherit permission from `artifactRoots`. An absent source policy stays unavailable. It never creates a missing directory, changes the policy or substitutes another project after a refusal. Inclusion in a qualified release is required before this source contribution becomes an installed command.

## Exact names and bounded pages

The response contains `entries` with complete `name` and `type` values (`file` or `directory`), plus `offset`, `nextOffset`, `totalEntries`, `excludedCount` and `snapshot`. Names are basenames within the requested directory, sorted by their UTF-8 bytes. The command is nonrecursive; list a returned subdirectory explicitly to inspect its children.

Offsets count permitted entries, not bytes or filesystem enumeration positions. Continue with the returned `nextOffset` and the same `snapshot` until `nextOffset` is null. A positive offset requires that snapshot. `--limit` accepts one to 100 entries and defaults to 20, but the output byte budget may produce a smaller page. Complete JSON including its newline stays within 2,048 UTF-8 bytes. Names are never silently shortened. A name that cannot fit alone produces a safe explicit refusal rather than an unusable fragment.

`totalEntries` is the complete permitted entry count observed in this bounded scan. `excludedCount` counts entries outside the returned source view without revealing their names. It is separate from entries left for later pages. An empty successful page at offset zero means there were no permitted entries in the completed scan; it does not mean the underlying directory contained no excluded entries.

A scan admits at most 10,000 immediate directory entries, including excluded ones, and retains at most 2 MiB of path bytes. Exceeding either limit produces a scan-limit error instead of returning a sampled list as complete. No recursive search or glob syntax is implied.

## Optional age counts

Add an explicit UTC cutoff to count permitted regular files by modification time while keeping the same list of names:

```text
nomera-shift source list notes --count-before 2026-12-05T17:21:00Z --count-extensions .md,.txt --project /path/to/project
nomera-shift source list notes --count-before 2026-12-05T17:21:00Z --count-extensions .md,.txt --offset NEXT_OFFSET --snapshot SNAPSHOT --project /path/to/project
```

`--count-before` accepts a valid UTC calendar instant with seconds and optional three-digit milliseconds, ending in `Z`. The response normalizes it to the millisecond form. A file matches the age test only when its observed modification time is strictly earlier than the cutoff; equality does not match. Comparison uses the filesystem's nanosecond timestamp. The caller chooses the cutoff; Shift does not infer a TTL or use a moving current time.

Optional `--count-extensions` is a comma-separated list of one to 16 unique extensions. Each extension is a dot followed by one to 16 ASCII letters or digits. Matching uses the final filename extension without regard to case. Values are normalized to lowercase and sorted; empty tokens, spaces and duplicates after case folding are rejected. This option requires `--count-before`. If omitted, every permitted regular file participates in the age test.

The additive `fileStats` object describes the entire permitted directory scan, including entries outside the returned page:

| Field | Meaning |
| --- | --- |
| `before` | Normalized explicit cutoff |
| `extensions` | Normalized selection, or `null` for all regular files |
| `regularFileCount` | All permitted regular files |
| `matchingExtensionCount` | Permitted regular files matching the extension selection |
| `regularBeforeCount` | Matching regular files whose modification time is strictly before the cutoff |
| `coverage` | `all-permitted-entries-in-directory` |
| `atomic` | `false`: checked metadata observations, not an atomic filesystem snapshot |

Counts do not filter `entries`, change their order, include directories with matching suffixes or include excluded files and links. The normal scan cap and policy exclusions still apply. An unreadable entry or an observed change causes a whole-operation refusal; no partial counts are returned.

Repeat the same count options on every continuation page. In this mode the snapshot additionally binds the normalized count parameters and modification times of every permitted regular file, including off-page files, nonmatching extensions and files currently newer than the cutoff. Changing any of those observed modification times invalidates continuation. Without count options, an in-place modification-time change retains the original listing snapshot behavior.

These counts describe one permitted directory view. They are not a cleanup candidate count: they do not establish protection manifests, task references, legacy references, deletion authority or project-wide inventory completeness. No file body is opened, cache written or helper started. Both CLI and MCP output budgets include the aggregate; MCP may shorten the name page while retaining the complete `fileStats`.

## Scope and filesystem changes

Private `.nomera-shift` and `.git` metadata, project `deniedPaths`, protected credential files, symbolic links, junctions and unsupported entries are outside this view. A normal source directory named `credentials` is allowed unless the project excludes it. Names containing recognizable credential values are protected without returning the matched value. Ordinary names containing words such as `token`, `password` or `secret` are not rejected merely for those words. Unsupported filename encodings are not replaced with misleading characters.

Child exclusions use the resolved directory spelling consistently. Configured exclusions retain both their original absolute paths and any successfully resolved filesystem paths, so aliases recognized by the native resolver share the exclusion. Unresolved exclusions keep their original path protection; configured paths are not globally lowercased.

The listing opens directories and inspects filesystem metadata; it does not open source-file bodies. A listed file may still fail a later read because of its content, encoding, size or a filesystem change. Listing is not content verification or a grant of additional access.

The snapshot binds the selected project, source policy, observed directory identity and permitted listing with entry identities. A changed listing, replaced entry or changed policy requires restarting at the first page. Observed changes during a scan cause a safe refusal. The snapshot describes checked filesystem observations; it does not establish an atomic snapshot against a privileged concurrent writer. The local filesystem owner remains the trust boundary.

## Independent operation

Source listing does not open the task database, resolve or execute the task helper, create detail records, cache filenames, alter an assignment or launch a process. Missing unrelated artifact directories do not block it. Safe error codes distinguish invalid input, missing configuration, outside-scope paths, inaccessible or changed directories, excessive scans and stale continuation. Error output does not echo private paths or hidden names.

Do not change roots, identities or exclusions, or copy a refused object elsewhere, to force a listing. Correct the existing project through its normal authority or take independent work. Installed project qualification and an authenticated future MCP adapter are separate from this source API.

## Developer API

`listSourcePage(profile, { path, offset = 0, snapshot, limit = 20, countBefore, countExtensions })` returns the same bounded object as the CLI. `countExtensions` is an array in the API and MCP; it is comma-separated only in the CLI. The caller supplies the selected project profile and must enforce its own project authorization. Shared source metadata rules keep listing and reading consistent; the existing source reader retains its independent content checks.
