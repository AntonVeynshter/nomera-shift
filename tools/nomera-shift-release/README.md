# Shift release operator

This independent operator prepares and verifies complete immutable packages. It uses Node 24 or later and Node builtins only. The application, its SQLite data and its project authority remain separate.

## Source and compatibility

Use this operator for managed Shift releases prepared from Git. Install the npm archive with npm instead.

New packages have `storage: { "adapter": "sqlite" }`, no `helper` field and a Node minimum of at least 24. The producer rejects a `helperBinary` option and retired Beads backend/helper paths. Those exclusions are case-insensitive for portable Windows paths. The required application entries, SQLite client and Store must be actual inventoried source files.

Existing manifests without a `storage` field retain the old strict helper contract, including the helper's real bytes and the vendor manifest agreement. This is verification compatibility for an existing selected slot, not permission to build, install or roll back to a retired backend. No backend or native helper is included in this operator's source.

## Normal commands and inputs

Run `node tools/nomera-shift-release/bin/nomera-shift-release.mjs COMMAND --config /absolute/request.json`. JSON paths, versions, exact Git revision, inventory/archive pins, disk reserves and project choices are explicit caller inputs.

- `freeze-runtime` reads the exact source package/lock and a qualified installed dependency tree, retaining the complete production dependency closure. It does not install dependencies or execute package scripts.
- `prepare` reads immutable Git blobs, the pinned runtime payload and optional pinned archive writer. It creates a fresh package, complete inventory and immutable attempt evidence. It never fetches, publishes, installs or edits a profile.
- `verify` checks the trusted manifest pin, every path/byte/hash, the exact tree and platform/runtime conditions.
- `stage` copies a fully verified package into a content-addressed installation slot, without changing the selector.
- `activate` re-verifies the staged release and changes `current.json` only under the caller's exact observed SHA-256 and the existing cooperative deployment lock. Unrelated pointer fields survive. Existing processes are not stopped.
- `launch-mcp` verifies the current selector, staged receipt and full payload before starting one foreground child. It preserves stdio and the optional complete `--agent-id UUID --agent NAME` pair. Omitting both gives the existing read-only caller mode. The launcher does not initialize a profile or database.

The operator also supports extraction, file deltas, explicit adoption of a compatible installation pointer and rollback. Activation keeps the former slot as the previous version.

Supply the reserve for the target installation, including room for staging and rollback.

After an error or lost reply, preserve the original intent, outputs and selector; reconcile that attempt before another mutation. No automatic retry, stale-pointer reset or alternate storage route is introduced here.

## Tests

`test/release-sqlite-package.test.mjs` is a top-level test discovered by the existing ordinary `npm test` wildcard, with no script or threshold changes. Development feedback can use `node --test test/release-sqlite-package.test.mjs` in an isolated source tree.

Tests use an existing Git executable on PATH or NOMERA_SHIFT_TEST_GIT. They create local fixture commits and verify legacy helper bytes without executing them.

Successful fixtures are removed; failed fixtures retain their exact path in the test diagnostic. The tests cover real helper-free prepare, runtime pinning, missing/tampered/extra files, incompatible manifest fields, portable retired paths, legacy contract, normal stage/activate/CAS, protected data preservation, selected payload integrity and actual child exit/close. They do not claim a live installation, platform rollout, full project qualification or module acceptance.
