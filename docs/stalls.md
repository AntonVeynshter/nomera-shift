# Reading stalled work

## For project owners

Use `blockers --stalls --project .` for one overview. Add one of `--role developer`, `--task upload` or `--me`. Use the same caller and selector with `--page` for another page. The blockers MCP tool accepts `{"stalls":true,"role":"developer"}` and an optional `page`. The selection uses the existing task authority and caller identity. Omit the flag for the original graph.

The measure of progress is an accepted result. Counts of records, commits and calls are not productivity metrics. Never use this view to rank people. `attention` counts tasks with observations worth inspecting across the entire selection. Tasks with these observations come first. Inspect the task revision with `task show ID`, the event sequence in history or the renewal with `request show ID`. Old short receipts can expire. Follow any retained detail before acting. Reissue the overview if a page becomes stale.

- `sameNext` counts consecutive observed renewals keeping one step on one assignment. Whitespace is folded. Changed or missing steps, gaps and new custody break the count. A plan edit ends the previous streak even if someone restores that text before the next renewal. A title change or whitespace-only edit preserves it. Unobserved task revisions break continuity.
- `sameError` counts observations of the current blocker in this assignment. Only a change or an entry into the blocked state samples it. Time, common paths, process IDs and random identifiers are removed for comparison. Standalone numeric status codes such as `HTTP/403` and `HTTP/404` stay distinct. Ambiguous forms such as `label/123` retain the number. Check the original text. Two distinct problems can share a signature. The latest eight distinct signatures are kept.
- `returns` counts recorded technical or owner rejections since the last completed cycle or reopening. A return remains a task fact across a change of holder. The history window covers the latest 128 task events. An incomplete history gives a lower bound. Review requests use the existing `#review` note convention.
- `expired-in-progress` identifies expired custody while the task still says in progress. A missing live holder on a prerequisite is a project issue. The dependent remains waiting. Inspect its gates before arranging coverage.
- An existing run, a directive stop, review, owner decision, open question or occupied resource takes precedence. An unknown operation requires inspection before any restart. No action, release, escalation, stop, closure or permission follows automatically.
- `hoursWithoutAcceptance` is elapsed wall time in a known unfinished cycle. This includes time away. Silence alone never causes an alert. `unknown` means insufficient evidence. Shift cannot see work done outside it.

## Configuration and storage

The comparison recognizes numeric subcodes, adjacent sentence boundaries and quoted or bracketed paths. A period after a slash code used to be part of some stored signatures. The reader and writer recognize that earlier form and continue its existing count. They never add two counts together or reconstruct missing observations. If an earlier version discarded the only diagnostic, three new observations are needed at the default threshold.

All fields in the optional project profile section are positive integers. The defaults are shown below.

```json
{"stalls":{"renewals":4,"errors":3,"returns":2,"hours":8}}
```

The hours setting affects context only. Invalid settings fail the stalls query and leave ordinary commands usable. No worker extension, memory index or model is required. Existing projects start observing on the first new renewal or blocker change. There is no reconstruction of lost checkpoints. A single optional table, `shift_observations_v1`, holds hashes, counters, timestamps and references in the task database. Sampling follows replay checks in the same transaction. Returning to the previous build leaves this data unused. A logical export and restore can start a new window.

## Checking the measurement

With Node 24 and the locked dependencies, run `node --test --test-concurrency=1 test/workers/stalls.mts test/workers/measure-stalls.mts`. The latter runs 24 labeled temporary histories through CLI and MCP. For comparison, copy just the measurement file into the same test directory of the original build and set `SHIFT_STALL_CONTROL=1` for that process only. The original graph has no alert field. The comparison counts visible expired in-progress rows and unassigned open prerequisites as a simple proxy. It cannot establish how a person would interpret those rows.
