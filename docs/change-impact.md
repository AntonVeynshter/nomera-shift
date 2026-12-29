# Follow up after a change

Run in the existing project using your usual identity. Caller-bound MCP uses
`shift_files` with the same action and JSON text in `input`.

```sh
shiftctl files impact --input '{"request":"change-42","paths":["site/logo.svg"],"map":"rules.json"}'
shiftctl files impact --input '{"request":"change-43","commit":"3f60bd9"}'
shiftctl files impact --input '{"request":"change-44","task":"design","commit":"3f60bd9"}'
shiftctl files impact --input '{"request":"change-45","worktree":"copies/draft","commit":"3f60bd9"}'
shiftctl files rechecks --input '{"scan":"change-42"}'
shiftctl files rechecks --input '{"task":"home"}'
```

Use a new request per change and keep the original input on retry. A scan records advice.
No review or task status changes. A task brief can surface the flag for that same revision.
Honor all stops and blockers. The first three checks cover distinct groups of tasks where possible.
A recommendation without complete links cannot certify safety. Inspect uncovered work separately.
The uncovered count refers to the checks in this reply. Use offset and snapshot to read large results.
Both literal paths and Git changes are checked against the project source policy, even at the root.
Excluded paths contribute to unknown coverage without naming the files. A scan preserves its original
evidence. If access narrows, reading or replaying a scan can fail. Request a new scan with a new ID.

For a project with several checkouts, use the task from [the holder's visit](worktree-recovery.md)
or a permitted checkout path. A commit is looked up only there. An unknown object is an error.
A client running directly in the checkout may omit both selectors. Never use both together.
Only the latest assignment generation can supply a saved checkout, including after release.
Windows checkout aliases use the platform's path comparison.
By default explicit paths are project-relative. With a checkout or task selector, supply paths
relative to that checkout. A task bound to `front` with `files: page.txt` matches the project path
`front/page.txt`. Neither `back/page.txt` nor a root-level `page.txt` matches that declaration.
A declaration already starting with the checkout path uses that prefix once. File claims,
project rules, absolute evidence inside the project and reported paths stay in project coordinates.
File sets, verification references and recorded evidence work automatically.
Source lines may include `files: site/*.svg`, `tags: identity, home` and `checks: header smoke`.
Only an explicitly shared check can cover multiple cards. Give a source-readable JSON file as map
to add project relationships. Resolve all rule paths from the project root.

```json
[{"paths":["site/**"],"tasks":["home"],"tags":["identity"],"checks":["header smoke"]}]
```

A path or explicit task match is direct. A consumer of affected work has a dependency.
A matching tag alone is a guess, including downstream guesses. Missing or inaccessible evidence
requires inspection. Git uses a local object and includes both sides of a rename and all parents of a merge.
Older claim receipts can refer to an earlier edit on the same task. Check the observed revision and reason.
