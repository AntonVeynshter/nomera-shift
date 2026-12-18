# Independent immutable detail files

Each successful `detailWriter` invocation returns the reference of its own complete immutable file, including when another response has identical bytes. This implements the independent-publication requirement in the approved M13 0.3.0 specification, sections 4 and 6.

## Publication and compatibility

The writer generates a fresh random UUIDv4 and delegates to `writeRetainedDetail`, which serializes the supplied value exactly once through `writeImmutableJson` and completes the existing write, flush and close sequence after retention admission. It passes the resulting publication object to `onPublication` and returns `details:` followed by that object's ID. Native JSON serialization behavior, publication warnings and failures retain the existing writer contract.

Publication never reuses a response through `.nomera-shift/details-index/sha256-v1`; the former content-reuse helper is removed. Retention accounts for legacy metadata and removes associated indexes with discarded payloads. A legacy index cannot redirect a read or authorize deletion of unrelated artifacts.

`detailWriter` and `readDetailPage` keep their public signatures. The existing byte offsets, UTF-8 reconstruction, response and execution budgets, and caller/project admission remain in their respective formatter and adapter interfaces. Reading a detail does not repeat its provider operation.

## Lifetime and quota

Every successful publication is an independent immutable file, even when its content matches an earlier response. It expires one hour after creation, and reads never extend that lifetime. Temporary details, including their metadata, share a 256 MiB project limit. Before exceeding that limit, publication evicts the oldest available entries, including entries less than an hour old. If sufficient space cannot be made, publication fails without erasing an already known operation result. An expired or evicted reference returns `DETAIL_EXPIRED`.

A temporary detail reference is not permanent evidence or a durable replay receipt. Preserve the original request identity and durable evidence through their existing contracts; expired details do not authorize repeating an uncertain action.

## Verification and composition

The independent-publication tests cover sequential, concurrent and separate-process writers, exact contents, serialization and I/O failures, legacy references and indexes, publication callbacks, and Game/Delivery admission. The MCP load scenario retains its workload and transport checks while requiring one file for every successful create response and historical replay, with no content-reuse index.

This source change provides the independent-publication part of M13. The shared M13 retention work supplies creation-based expiry, the project quota, metadata cleanup and the activity cleanup schedule before the combined implementation is promoted. This document is not a module-acceptance or installation result.
