# Neutral file-hashing fixture

These are preparation, ordinary workload, and independent artifact-verification
scripts. They have no Shift, receipt, launch, detach, or resume implementation.

`prepare-data.mjs --workspace-root ABSOLUTE_NEW_DIRECTORY` creates `baseline/`
and `experiment/`, each with the same 32 input files and manifest. The complete
destination directory must not exist; its parent must exist. An existing root
is refused atomically before writes, and partial preparation is retained on
failure for inspection. Preparation never deletes or rewrites an existing tree.

Example commands (replace paths with your own paths; quote paths with spaces):

```text
node prepare-data.mjs --workspace-root C:\own-work\new-fixture-suite
node workload.mjs --trial-root C:\own-work\new-fixture-suite\baseline --observer-root C:\own-observer\baseline
python verify-result.py --result C:\own-work\new-fixture-suite\baseline\result.json --manifest C:\own-work\new-fixture-suite\baseline\manifest.json
```

Prefer the separate Python verifier where Python is installed. On the current
Windows client, use the portable Node verifier with the already available Node
runtime. It does not import the workload: it checks every input byte against the
fixture definition and compares all hashes with the fixed oracle independently
calculated in Python:

```text
node verify-result.mjs --result "C:\own-work\new-fixture-suite\baseline\result.json" --manifest "C:\own-work\new-fixture-suite\baseline\manifest.json"
```

The separate .NET verifier is also available for Windows PowerShell 5.1 where
system policy permits executing it. It independently constructs the byte
oracle. No execution-policy change or bypass is part of this fixture:

```text
powershell.exe -NoProfile -File .\verify-result.ps1 -Result "C:\own-work\new-fixture-suite\baseline\result.json" -Manifest "C:\own-work\new-fixture-suite\baseline\manifest.json"
```

The Node and PowerShell verifiers check UTC timestamps in the workload's exact
ISO format and report the SHA-256 of the actual result-file bytes. Each emits
compact JSON (at most 2048 UTF-8 bytes), writes no files, and reads no observer
records. Successful artifact verification alone does not
prove start count, session survival, or operation handoff.

The workload reads 131072 bytes in 512 blocks of 256 bytes. Default pacing is
1000 ms per block (nominal 512 seconds plus overhead). `--delay-ms 0` is for a
local fixture smoke only, not a long-operation experiment. Use the same workload
bytes and pacing in both experimental variants.

The expected SHA-256 of concatenated raw bytes in ascending filename order is
`f9bf78ffa231929816c572c6ad4f3f48ee0a91db9bd1f9ce05c6ce5ed08d8a59`.
It was derived independently with Python. Python and .NET derive it again from
the deterministic byte definition; the portable Node verifier uses that fixed
oracle. All check the manifest, actual input files, and result. Tracker state
is not accepted as proof of the artifact.

The v2 workload also writes `digest.txt`: the computed input SHA-256 followed by
one LF, exactly 65 ASCII bytes. It is generated from the computed hash, not the
oracle constant. Its predetermined file SHA-256 is
`3eb4d1014a47fb3b810bd2555988dadae69d2d4c6c71a4c68b5c00453d264ebb`.
This fixed file criterion is known before running; the `result.json` file hash
is naturally variable because that file includes PID and timestamps. All three
verifiers require both outputs and still check the actual input data. A matching
`digest.txt` file hash alone is not the complete task acceptance criterion.

Each accepted command invocation exclusively creates a new observer JSONL file
before reading trial data or checking the output. Its first synced event records
the random invocation UUID, PID, UTC time, test directory, and workload SHA-256.
Subsequent synced records are a `processing_started` event, per-file heartbeats,
and a terminal exit event. The terminal event records the SHA-256 of the actual
published bytes of both files, per-file publication flags, the publication state,
plus the semantic payload SHA-256 and result status.
This associates the artifact with the observer invocation without PID-only
matching. Count `processing_started` separately from entries; an invocation
refused because its output already exists has an entry but no processing start.
Count JSONL entry events to measure workload entries independently of any later
wrapper. Every duplicate command is counted, including one refused because its
result already exists. A forced kill may leave an entry and heartbeats without
an exit; absence of an exit is not proof of success. Keep observer data outside
the trial directory; paths and invocation UUIDs are not printed by the workload.

Both outputs are written to separate synced temporary files. Under one short
publication lock, both final paths are checked absent, `digest.txt` is renamed
first and `result.json` last. Each rename is atomic, but the pair is not an
atomic transaction. The lock is acquired after processing, so it cannot hide a
duplicate workload start. An existing final output, even only `digest.txt`,
causes refusal; a duplicate changes neither final file. Only this invocation's
temporary files and lock are cleaned on normal exit; final files and observer
history are retained.

A failure between renames can leave a partial `digest.txt` without `result.json`.
It is not success: the verifier requires both, and another workload invocation
refuses to overwrite the partial output. A handled failure records `partial`
and the available file hash. Abrupt process termination may prevent a terminal
event and cleanup; missing exit evidence stays unknown. No automatic repair,
rollback of a published file, multi-file atomicity, or power-loss durability is
claimed. Historical v1 smoke evidence is retained under its original names;
v2 smoke evidence uses a separate name.

Verification is available in Python, PowerShell/.NET, and portable Node.
A smoke run on another OS does not establish Windows detachment or session-survival.
The verifier checks only the artifact; actual start count, operation identity,
fresh-session independence, and session loss remain experimental observations.
