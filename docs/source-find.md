# Find a literal in one authorized source file

Use source find to locate a source region before reading it. It searches one file under the selected project's explicit `sourceRead` policy and returns exact byte ranges. Select the project explicitly:

```text
nomera-shift source find src/example.mjs --literal readSourcePage --project PATH
nomera-shift source find src/example.mjs --literal readSourcePage --offset NEXT_OFFSET --snapshot SEARCH_SNAPSHOT --project PATH
nomera-shift source find src/example.mjs --literal=--project --project PATH
```

The equals spelling in the last example searches for an option name beginning with `--`; it uses the ordinary CLI argument parser. Quote spaces and other shell-sensitive characters for your shell. Whitespace-only literals are valid and are not trimmed. The placeholder tokens above stand for the exact values returned by the preceding result.

## Exact matches and continuation

The API is `findSourcePage(profile, { path, literal, offset = 0, snapshot, sha256, limit = 20 })`.

- `literal` is a nonempty, well-formed Unicode string of at most 1,024 UTF-8 bytes. Matching is case-sensitive and exact, including whitespace, BOM and CRLF. There is no regular expression interpretation or Unicode normalization.
- Matches include overlaps: searching `aaaa` for `aa` returns spans `[0,2)`, `[1,3)` and `[2,4)`.
- Each `matches` item contains `{ start, end }`, measured in zero-based UTF-8 bytes from the original file. The end is exclusive. These are byte offsets, not JavaScript string indexes, line numbers or character counts.
- `offset` is an inclusive search start. It must lie within the file at a Unicode scalar boundary. A positive offset requires the search `snapshot`. At offset zero, a supplied snapshot still checks for change.
- `limit` is a maximum number of matches per page, from 1 through 100, default 20. The complete JSON result plus newline fits 2,048 UTF-8 bytes, so a page can contain fewer matches.
- `nextOffset` is the first unreturned match's start. Continue with that exact value, the same literal and the search snapshot. It is null only when the remaining search has actually been exhausted.
- An empty file, no matches or a request exactly at EOF returns an empty match array and null after validating any supplied snapshot. There is no total-match-count claim.

The result also contains `ok`, `kind: "source-find"`, `projectId`, the requested `offset`, `totalBytes`, `sha256`, `snapshot` and `sourceSnapshot`. It contains no source snippet or literal echo.

The search snapshot binds the matching-semantics version, exact literal and native source snapshot. It excludes the page limit and offset, so a caller can change page size while continuing. A changed literal, file or relevant source policy invalidates continuation. An optional `sha256` pins the expected full file checksum independently.

## Open a hit with the source reader

Use `sourceSnapshot`, not the query-bound search snapshot, when opening a match with the existing reader:

```text
nomera-shift source read src/example.mjs --offset MATCH_START --snapshot SOURCE_SNAPSHOT --sha256 FILE_SHA256 --project PATH
```

The file hash, source snapshot and match start come from the find result. The reader performs its normal freshness and policy checks before returning an exact UTF-8 page. A changed file or policy requires starting a new search.

## Authority, work limits and errors

Find uses the same explicit roots, excluded paths, file-size cap, confined descriptor read, path/ancestor/file identity checks and full-file text screening as [source reading](source-read.md). Artifact roots do not grant source access. Protected paths, links/junctions, unsupported text and recognized credential values retain the existing `SOURCE_READ_*` refusals.

The entire bounded file is validated before any match or empty result is returned. An early match does not skip screening the rest of the file. The literal is not subjected to an extra credential-word classifier; ordinary code identifiers and search terms remain usable.

Each request acquires and validates the whole bounded file once, then searches its bytes for at most `limit + 1` matches. It does not reconstruct the file through repeated reader pages. A continuation request performs a fresh acquisition and validation. There is no persistent source cache, recursive directory search, task-store access, helper execution, detail copy or project-state change.

Malformed search arguments use `SOURCE_FIND_INPUT_INVALID`, `SOURCE_FIND_LITERAL_INVALID`, `SOURCE_FIND_OFFSET_INVALID` or `SOURCE_FIND_LIMIT_INVALID`. Missing or changed continuation tokens use `SOURCE_FIND_SNAPSHOT_REQUIRED` or `SOURCE_FIND_SNAPSHOT_MISMATCH`. A complete match that cannot fit the result uses `SOURCE_FIND_OUTPUT_TOO_LARGE`. Errors do not echo the literal or source body.

## MCP

A qualified release containing the [read-only MCP adapter](mcp-readonly.md) exposes the same operation as `shift_source_find`. Its closed argument schema accepts `path`, `literal` and the optional search arguments above. The project remains fixed by server launch configuration and current policy is reloaded for every call.

MCP framing can reduce the number of spans returned. Matches remain complete; the adapter advances to the first removed match's start, preserving overlaps and the two snapshot meanings. Follow the returned cursor instead of assuming a fixed page size. Source-level or local SDK acceptance alone does not establish an installed ChatGPT connection.
