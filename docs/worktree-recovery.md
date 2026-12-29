# Resume uncommitted work

Run from the checkout with your usual project and session arguments. A single checkout can be inferred
from the current directory or declared project-relative files. For a client launched elsewhere, select
the checkout once on the normal arrival call. Use an existing permitted folder under the project.

```sh
shiftctl session arrive --input '{"task":"design","request":"visit-3","worktree":"copies/draft"}'
```

The same JSON works on caller-bound `shift_session`, action `arrive`. The selection belongs to this
assignment. Another session cannot bind the task. Use a new request to change an explicit selection.
A linked client cannot specify a host checkout. Its file declarations still reserve the named paths.
Only locally declared files count toward checkout inference. Older implicit selections carry no
proof of a local choice. After upgrading, select the checkout on the host before relying on another
observation or a task-based impact lookup. An unconfirmed inventory is reported as unknown.
Existing locks and explicit selections remain in force. No search of neighboring folders is performed.

Check a task after the holder's assignment has expired.

```sh
shiftctl session recover --input '{"task":"design"}'
```

With caller-bound MCP use `shift_session`, action `recover` and the same JSON in input.
A live assignment or uncertain expiry blocks the read. No release, takeover or process action occurs.
Check the recorded run and current restrictions before using ordinary takeover controls.
An expired assignment cannot establish whether a process is still running.

Personal task recommendations leave the recorded checkout and snapshot unchanged on both interfaces.
A successful holder call such as a task brief or session arrival can record the latest observed Git worktree,
commit ID, changed and new paths, sizes and checksums. File contents stay in the worktree.
Source exclusions, credential names and link restrictions apply. With configured grants only
permitted paths are eligible. Without a local Git checkout the inventory remains unknown.
The recorded time is important. Later edits can exist on disk. Compare before resuming.
Remote clients see only the host's records through authorized operations.
Independent working directories on another machine are outside this observation.
Read paths relative to the reported checkout. Visibility is enforced in project coordinates.
When source grants are configured they must cover the selected checkout. A linked Git worktree
also needs the common repository within the permitted project. Do not grant the entire project.
A holder can see worktreeStatus on an ordinary visit or task brief. WORKTREE_REQUIRED means choose
a checkout. WORKTREE_AMBIGUOUS means several match. WORKTREE_DENIED needs an owner policy decision.
A stale or unknown observation includes snapshotReason. Verify before acting.
A short visit keeps the observation warning and points to the task brief for detail. Retrying the
visit reports its original observation. Use a fresh request to sample again after a correction.

Long results retain the stop, blocker, operation and next step first.
Use `{"task":"design","detail":true}` and the returned offset and snapshot for all eligible paths.
A missing or partial inventory never proves that the working tree is clean.
