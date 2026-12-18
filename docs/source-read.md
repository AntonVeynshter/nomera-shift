# Read project source

`source read` reads a bounded page of an explicitly permitted local text file. It uses the same exported `readSourcePage` function as in-process callers. It does not open the task database, write detail records, change assignments or launch anything. This source contribution needs inclusion in a qualified release before it is available in an installed Shift. It does not itself add or register an MCP server.

## Configure the source scope

The project filesystem owner selects source directories or exact files through its existing profile authority. Source permission is independent of artifact verification. An existing `artifactRoots` entry does not enable reading source, and an absent `sourceRead` section returns `SOURCE_READ_NOT_CONFIGURED`.

```json
{
  "sourceRead": {
    "roots": ["src", "docs", "test"],
    "files": ["DECISIONS.md"],
    "deniedPaths": ["src/private"],
    "maxFileBytes": 1048576
  }
}
```

Relative paths resolve from the selected project. Explicit absolute paths can identify other authorized source. `roots` grants directories; `files` grants exact pathnames. Either array may be omitted or empty, with one to 32 entries in total. Up to 128 denied paths exclude exact files or subtrees. The optional file limit defaults to 1 MiB and cannot exceed 16 MiB. A malformed configuration is an error. Shift never falls back to another directory or changes the profile after a refusal. A missing source directory does not create it.

An exact file grant authorizes read and literal search of that pathname only. It does not expose a parent listing, siblings, descendants or another hard-link name; directory operations still require a declared directory root. On POSIX, use the configured path spelling rather than assuming case folding. A missing unrelated file grant does not block another admitted read. An authorized [source-only profile](source-only-profile.md) can provide this scope without task storage or artifact settings.

Each configured exclusion retains its original absolute path. When native resolution succeeds, its resolved filesystem path is excluded as well. Equivalent spellings recognized by that native resolver share the exclusion. Configured paths are not globally lowercased. If an exclusion cannot be resolved, its original path remains excluded. Resolving an exclusion grants no source access: requested source paths still pass the existing scope and symbolic-link checks.

Private Shift/Git metadata, recognized credential filenames, symbolic links and junctions are excluded from this source view. Project-specific private paths belong in `deniedPaths`, even when they are inside a permitted source directory. Selecting a source root is an access decision by the existing project authority; an agent must not add roots or remove exclusions to overcome a refusal.

The local filesystem owner remains the security boundary. This CLI does not authenticate remote identities or create access that the operating system denies. A service exposing the API must enforce its own authenticated project scope before calling it.

## Read and continue exactly

To discover filenames first, use `nomera-shift source list src --project PATH`. It lists immediate permitted children without opening file bodies and returns complete names with bounded continuation. Listing a file does not establish that its contents will pass a read. See [source listing](source-list.md).

```text
nomera-shift source read src/example.mjs --project /path/to/project
nomera-shift source read src/example.mjs --line 40 --project /path/to/project
nomera-shift source read src/example.mjs --offset NEXT_OFFSET --snapshot SNAPSHOT --project /path/to/project
nomera-shift source read src/example.mjs --sha256 EXPECTED_SHA256 --project /path/to/project
```

The first page returns `chunk`, `offset`, `nextOffset`, `totalBytes`, the content `sha256` and a `snapshot` token. Offsets count original UTF-8 bytes. Follow the actual `nextOffset` and `snapshot` until `nextOffset` is null. A positive offset requires a snapshot. A supplied SHA-256 additionally requires the entire file to match the expected bytes; a hash is an integrity check, not an access grant.

Every successful response, including JSON escaping and its final newline, fits in 2,048 UTF-8 bytes. Pages preserve UTF-8 characters, a BOM when present, line endings and source bytes. Nothing is silently truncated or redacted. A long line can span pages. The returned chunk is a page, not a complete file unless it covers the entire byte range. Concatenating the unchanged file's pages reconstructs its original text.

The snapshot binds the selected project, path, source policy, file content and observed path/file identity. A modification or replacement requires restarting the read. Even a replacement with identical bytes invalidates the previous snapshot. Each read checks the existing path and descriptor before and after bounded reading. This detects observed changes; it is not an operating-system sandbox against a privileged process racing filesystem operations.

## Start at a line

Use `--line N` to start the first page at a one-based line number:

```text
nomera-shift source read src/example.mjs --line 40 --project /path/to/project
```

The native equivalent is `readSourcePage(profile, { path: 'src/example.mjs', line: 40 })`. Supply either `line` or `offset`; an explicitly present offset conflicts even when it is zero. Native callers must omit an unused selector property rather than pass `undefined`.

A line selection starts a read and does not require a snapshot. The reader performs the same single guarded whole-file acquisition, content screening, optional SHA check and supplied-snapshot check before locating the line. The response retains the ordinary `source-page` shape: `offset` is the selected line's actual UTF-8 byte position, `chunk` is a bounded page that may cross lines, and `nextOffset` continues in bytes. Continue with the returned offset and snapshot, omitting `--line`; stop when `nextOffset` is null.

Line starts follow LF bytes. CRLF counts as one separator, while a bare CR remains content. Line 1 starts at byte zero, including any BOM. An empty file has line 1; a trailing LF creates a final empty line whose page has an empty chunk and no continuation. A line beyond those starts is refused. The reader scans the acquired bytes without building an array indexed by the requested line number.

| Native error | Meaning |
| --- | --- |
| `SOURCE_READ_INPUT_INVALID` | Both line and offset were explicitly supplied |
| `SOURCE_READ_LINE_INVALID` | Line is not a positive safe integer |
| `SOURCE_READ_LINE_OUT_OF_RANGE` | The requested line has no start in the admitted file |

The CLI accepts a decimal integer for `--line` and rejects malformed or zero values with `ARGUMENT_INVALID` before calling the reader. MCP schema validation can likewise reject invalid scalar arguments before the native API. All source access and continuation checks remain applicable to line selection.

## CLI project discovery errors

`source read` retains automatic discovery when exactly one ordinary ancestor project is found. A source-only profile requires explicit `--project PATH` selection; discovery never discards it to choose another ancestor.
If discovery is ambiguous, the CLI returns `AMBIGUOUS_PROJECT` with guidance to
supply `--project PATH`, without listing the ancestor directory paths. Explicit
selection still reads the intended project. Finite source diagnostics such as
`details.reason` for exclusions and `details.rule` for credential screening remain
available; the discovery implementation and source access policy are unchanged.

## Useful refusals

Errors distinguish missing configuration, invalid source arguments, paths outside the source scope, private/excluded paths, symlink or path changes, unsupported file content, excessive size, stale continuation and a failed expected hash. They contain stable codes and safe guidance, not the rejected source, raw external exceptions or credential values. A denial does not produce a copy in `.nomera-shift/details`.

Ordinary identifiers, property names, comments and environment lookups containing words such as `token`, `password`, `secret` or `Authorization` do not make a source file secret. Additional content screening looks for a finite set of recognizable credential values, including private-key material and specific provider-token formats. It does not detect every possible secret and does not replace correct source scope or project exclusions. A matching value causes a refusal of the whole read, including when the selected page would not contain that value. Diagnostics identify the rule without exposing the matched value.

A refusal should lead to its stated correction: select the intended configured project, use an authorized source path, restart a changed snapshot, choose text within the configured limit, or remove actual credentials from source through the ordinary project workflow. Do not copy a denied file to another directory, reinterpret Git membership as permission, or disable policy to force a read.

## Qualification

Source tests cover exact reconstruction and output limits, credential-related program text, secret-value protection, configured exclusions, path and file changes, invalid text, unrelated unavailable task storage and CLI/API parity. They use disposable fixtures. Installed availability, the installed project's source policy and any future MCP exposure require their own observed qualification; source tests do not establish them.
