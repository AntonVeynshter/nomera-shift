# Source lists and credits

Put third-party files in a dedicated directory. Give the project source reader access to that directory
and to each source list. Use project-relative paths. Keep unrelated files and credentials outside both.
The scanner never downloads links, changes an asset or interprets a license as permission to sell.

```sh
shiftctl files sources --input '{"request":"audit-1","root":"vendor","lists":["sources.json","art.csv"]}'
shiftctl files findings --input '{"scan":"audit-1"}'
shiftctl files credits --input '{"scan":"audit-1"}'
shiftctl files sources --input '{"request":"audit-2","root":"vendor","lists":["sources.json","art.csv"],"baseline":"audit-1"}'
```

On caller-bound MCP use `shift_files` with the same action and JSON input string.
Keep each request for retries. Each scan keeps immutable checksums and attribution in the project database.
For large results join the JSON fragments by offset and snapshot, then pass nextStart as start for findings.
Filter findings with issue or use all true to include clean files. Credits returns plain text in text.

```json
[
  {"path":"vendor/shapes/**","title":"Shape collection","author":"A. Lee","url":"https://example.org/shapes","license":"Terms on file","sale":"yes"}
]
```

Use a JSON array, a sources array in a JSON object, CSV, TSV or a simple pipe-delimited Markdown table.
Use path or a JSON paths array. Columns File, Creator, Link, Licence and Commercial are also accepted.
Optional sha256 applies to one exact file. For a group use a hashes object mapping paths to SHA-256 digests.
Set sale to yes, no or unknown according to recorded terms. An explicit noncommercial restriction is flagged
even with a contradictory yes. For example, “Commercial use prohibited” with sale set to yes
requires an owner decision in the findings and in the corresponding credit.
Repeated spaces and wording such as “No resale” and “Not for commercial use” also count.
A separate credit requirement leaves an explicit resale ban in force. A waiver such as
“No permission in writing is required” leaves an unknown sale declaration unresolved.
Credits preserve the supplied terms. The owner decides how those terms apply.
Silence or conflicting attribution also requires an owner decision.
A checksum can only detect change since a known reference. Unknown comparisons and skipped paths
remain visible. Review missing sources, missing files, duplicate matches and restricted terms before using credits.
Use a fresh scan after editing a list. A directory changing during a scan can require another pass.
