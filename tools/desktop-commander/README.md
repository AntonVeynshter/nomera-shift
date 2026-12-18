# Desktop Commander launcher for Shift

Use one short, project-specific command from a fresh shell. Requires Node 24 or newer and an existing Shift project. This optional tool lives outside the Shift package. It does not install Shift, change PATH or initialize the selected project.

## Set up once

Run these commands from this directory. Replace the sample paths. Use a protected output directory that survives release changes. Keep the two source files together for setup. Only the generated executable is needed afterward.

Windows PowerShell

```powershell
node .\test.cjs C:/Tools/nomera-shift/current.json
node .\setup.cjs C:/Team/v.cjs C:/Project C:/Tools/nomera-shift/current.json
node C:/Team/v.cjs UUID NAME task list --limit 1
```

macOS with a stable POSIX launcher

```sh
node ./test.cjs /opt/team/nomera-shift/nomera-shift
node ./setup.cjs /opt/team/v.cjs /work/project /opt/team/nomera-shift/nomera-shift
/opt/team/v.cjs UUID NAME task list --limit 1
```

Use a working Node 24 binary for setup. On POSIX, the generated file uses this absolute interpreter path, which must be whitespace-free and at most 120 bytes. Regenerate it if the interpreter moves. The POSIX mode is 0700. Use a separate file for each OS account. A selector is also supported on POSIX. To remove the launcher, delete only the generated file. Setup refuses to overwrite an existing output.

## Use from a new chat

Select the correct device in Desktop Commander. Use your own UUID and name. Confirm the selected installation supports the requested commands with `--help` and check the project ID.

Keep the exact operands, original request ID and assignment fences before a write. If the shell is still running, collect output with read_process_output on the same device and PID. Keep previous output too. A missing line or process termination does not establish whether a mutation committed. Use request show RID and task show ID to reconcile the original operation. Never restart an unknown run based on an expired lease.

## Boundaries

* Pass the command words first. Supply the complete UUID and name every time. The entry rejects project and actor overrides and removes inherited Shift identity defaults in its child. It does not authenticate a caller. The project's normal trusted-caller model and all permissions still apply. Do not copy a previous holder's identity.
* The selector route checks the current release location on every invocation. It relies on the installation owner for integrity and does not fall back to another slot. A native POSIX launcher owns its own release selection.
* The child receives an argument vector without another shell. Quote values in the outer shell and never interpolate untrusted output into commands. Normal errors and exit status are preserved. Launcher failures use a separate shift-launch diagnostic.
* Shift alone produces the output and pagination. Follow the native nextOffset until null. The CLI uses up to 2,048 bytes per ordinary line including LF (src/format.mjs and src/cli.mjs). The 1,792-byte application limit applies to Shift MCP results (src/mcp-server.mjs). Desktop Commander adds separate framing.

## Tests and measurements

test.cjs creates and removes one private fixture. It checks caller isolation, override refusals, replay, byte-for-byte agreement with direct CLI Unicode pages, error propagation and file creation. Run it against a trusted existing installation as shown above. It never takes a live project path.
