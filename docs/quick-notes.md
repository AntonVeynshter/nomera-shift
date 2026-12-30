# Replace coordination notes

Use your existing project, CLI path and session. Set the three values once per shell.
PowerShell 7
```powershell
$cli='shiftctl'; $project=$PWD.Path; $session=$env:SHIFT_SESSION
function shiftq { & $cli session note --input "$args" --project $project --agent-id $session --agent editor }
```
macOS zsh
```sh
cli=shiftctl; project="$PWD"; session="$SHIFT_SESSION"
shiftq() { "$cli" session note --input "$*" --project "$project" --agent-id "$session" --agent editor; }
```
Use an executable path for shiftctl and your assigned UUID for SHIFT_SESSION.
Use these examples in either shell. Replace editor with your name and choose fresh short IDs.
```sh
shiftq take r1 studio export
shiftq free r1
shiftq edit e1 build draft art/logo.svg
shiftq give e1 report.log 'Exported logo | Review colors'
shiftq tell m1 Keep the blue cover
shiftq read m1
shiftq blocked m1 Waiting for approval
shiftq done m1
```
TAKE reserves or queues. Start only on owned. Confirm offers with a new take ID.
FREE names the original take ID. A late retry cannot free a new reservation.
EDIT claims files for a task you hold. Check conflicts before editing. In Russian notes this step is called BERU, "I take".
GIVE releases those files and the task with proof, result and next step. In Russian notes it is OTDAYU, "I hand over".
After edits to the assignment use the full commands with a fresh fence.
Tell sends a project paraphrase. Read records receipt on full delivery. Report blocked or done.
Keep the same ID and input on retry. Do not reuse stale receipts for new work.
For paths with spaces, long messages or narrower audiences use the full JSON operations.
Caller-bound MCP uses shift_session with action note and the same line after shiftq as input.
Use the above wrapper only on the host. A linked client needs a work grant with notes enabled.
On a linked Mac replace the function body with `"$cli" link work example note --input "$*";`
Use the approved alias and project ID in place of work and example. Never initialize a second project.
Linked MCP uses shift_link action note and input {"line":"take r1 studio export"}.
