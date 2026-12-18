# Find source paths

`source paths` finds file and directory paths below an explicitly selected source directory. It checks permitted metadata and returns complete relative paths in small JSON pages.

```text
nomera-shift source paths src --literal room --project /path/to/project
nomera-shift source paths src --literal room --offset NEXT_OFFSET --snapshot SNAPSHOT --project /path/to/project
```

Both `DIR` and `--literal` are required. The selected project must already have the directory inside its configured `sourceRead` roots. The CLI uses the explicit `--project` selection before attempting source traversal.

## Matching and ordering

The literal is an exact, case-sensitive substring of the complete path relative to `DIR`. For example, `room` can match both `rooms` and `rooms/main.mjs`; `rooms/` matches paths below that named directory. The starting directory itself is not a result.

The literal must be nonempty, contain well-formed Unicode, occupy at most 1,024 UTF-8 bytes and contain no NUL. Spaces are retained. There is no glob or regular-expression syntax. Use an equals form such as `--literal=--draft` when the literal begins with a command-line option prefix.

Each result path is assembled from admitted filename segments joined with `/`. An ordinary backslash in a POSIX filename remains a literal character. Results use full-path UTF-8 byte order, independently of filesystem enumeration order. The returned entry types are the same permitted metadata types as [source listing](source-list.md); traversal descends only into ordinary directories.

## Complete pages and continuation

| Field | Meaning |
| --- | --- |
| `kind: "source-paths"`, `projectId` | Operation and explicitly selected project |
| `entries` | Complete `{path, type}` records relative to `DIR` |
| `totalEntries` | Total matching descendant paths in the complete permitted scan |
| `offset` | Number of matching paths before this page |
| `nextOffset` | First matching path not delivered, or `null` at the end |
| `snapshot` | Continuation token for the selected scope, literal and checked tree |
| `excludedCount` | Physical entries omitted by the existing source metadata policy; excluded subtrees are not opened |

The default page limit is 20 and the maximum is 100. JSON serialization may shorten a page further to fit the output budget. A path is always delivered whole. An empty result has `totalEntries: 0`, an empty `entries` array and `nextOffset: null` after the complete scan succeeds.

Start at offset zero to collect every match. Continue with the exact returned `nextOffset` and `snapshot`, repeating the same directory and literal. Changing only the page limit is allowed. A positive offset requires the prior snapshot. An offset equal to `totalEntries` produces an explicit empty end page; an offset beyond it is refused.

The snapshot binds the project, current source policy, canonical starting directory, exact literal and complete checked traversal inventory. A membership, path, entry type or identity change invalidates continuation, including changes outside the returned page. An in-place file-body edit that leaves directory membership and entry identities unchanged does not, by itself, invalidate this metadata snapshot. A stale token requires a fresh scan from offset zero.

## Traversal bounds

Every successful page follows a complete scan of the permitted tree, even when there are no matches or only one result is requested. The operation has fixed bounds:

| Bound | Maximum |
| --- | ---: |
| Physical entries encountered, including excluded entries | 10,000 |
| Visited directories, including `DIR` | 512 |
| Depth below `DIR` | 32 |
| Retained UTF-8 path bytes for traversal and rechecking | 2 MiB |

Reaching a bound that prevents completing a permitted subtree refuses the whole operation. Choose a narrower authorized starting directory when the tree exceeds these limits. A successful response never describes a sampled tree as complete.

Existing source roots, private-name rules, configured exclusions, canonical-path checks and symlink guards apply throughout the walk. The operation opens no file body, starts no task helper and writes no task or details record. Directory metadata and observed entry identities are rechecked after traversal; an observed change causes a refusal. These are checked filesystem observations, not an atomic filesystem snapshot.

The counts establish matching paths in this source view. They do not establish cleanup eligibility or permission to delete a result. [Optional source-list age counts](source-list.md#optional-age-counts) retain their separate one-directory behavior.

## MCP and developer API

The existing local stdio adapter exposes `shift_source_paths` with required `path` and `literal`, plus optional `offset`, `snapshot` and `limit`. Its launch configuration selects the project; tool arguments cannot change roots, profile or identity. See [the MCP connection guide](mcp-readonly.md) for runtime and client qualification.

The CLI permits at most 2,048 UTF-8 bytes for the JSON result including its newline. MCP budgets the entire neutral content wrapper at 1,792 bytes, so it may return fewer complete paths while retaining the same total and snapshot. An indivisible oversized item is refused. Use a closer authorized `DIR` to shorten relative paths when appropriate.

`findSourcePathsPage(profile, { path, literal, offset = 0, snapshot, limit = 20 })` returns the same bounded object as the CLI. The caller supplies the selected project profile and must enforce its own project authorization. The directory scanner remains an internal metadata implementation; it supplies no alternate scope or bypass option.
