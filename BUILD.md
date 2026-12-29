# Connect a local build

Use a fresh practice project first. This exercise runs the current Node executable, waits twelve seconds and writes a title file. It demonstrates an explicit transfer while the demo demonstrates lease expiry. No other session should use this directory.

From a source tree use the commands below. From an archive installation replace `node bin/nomera-shift.mjs` with `node node_modules/nomera-shift/bin/nomera-shift.mjs` and `node examples/configure.mjs` with `node node_modules/nomera-shift/examples/configure.mjs`. Use the same working directory in both shells.

## Release identity

The root package.json version is authoritative. Edit it once, run `npm run sync:version` and commit
the updated lock and generated runtime with it. Run `npm run check:version` for the CLI and both MCP
server identities. The protocol number has its own lifecycle. Rebuild the checker itself with
`npm run build:version` after editing its TypeScript source.

The 0.2.0 release starts this sequence. Use 0.2.1 for fixes, 0.3.0 for added functionality and 1.0.0
for the stable release. After that, increment the major number for incompatible changes.
A version alone cannot identify a build. Match the managed manifest revision to the full Git commit.
For projected packages, record the package.json sourceCommitSha256 with the archive checksum.
It is the SHA-256 of the lowercase full input commit ID in ASCII without a newline.

## Prepare

Run each step separately in PowerShell or a macOS shell. Stop if the directory exists or a command fails. Read the example configuration script before running it.

```sh
mkdir ../practice-build
node bin/nomera-shift.mjs init --id practice-build --project ../practice-build
node examples/configure.mjs ../practice-build
node bin/nomera-shift.mjs command check title-build.json --resource build-slot --project ../practice-build
```

Generate a fresh UUID in each of two terminals with the command below. Substitute the respective values for `UUID_A` and `UUID_B` throughout.

```sh
node -p "require('node:crypto').randomUUID()"
```

## Terminal A

The title must contain five bytes spelling `hello`. The resource prevents another task from claiming the build slot while the outcome remains unresolved.

```sh
node bin/nomera-shift.mjs task create --id title --title "Build title" --resource build-slot --acceptance "Five bytes, hello" --artifact title.txt --sha256 2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824 --request-id create-title --project ../practice-build --agent-id UUID_A --agent Alice
node bin/nomera-shift.mjs task claim title --revision 1 --request-id claim-title --project ../practice-build --agent-id UUID_A --agent Alice
node bin/nomera-shift.mjs task start title --command title-build.json --attempt first --request-id start-title --project ../practice-build --agent-id UUID_A --agent Alice
node bin/nomera-shift.mjs task transfer title --to-agent-id UUID_B --to-agent Bob --reason "Continue the same build" --request-id transfer-title --project ../practice-build --agent-id UUID_A --agent Alice
```

Keep the original run ID. If the start response was lost, check `request show start-title` and the task before proceeding. An initial unknown observation can occur while the process starts.

## Terminal B

```sh
node bin/nomera-shift.mjs brief --task title --project ../practice-build --agent-id UUID_B --agent Bob
node bin/nomera-shift.mjs task resume title --request-id inspect-title --project ../practice-build --agent-id UUID_B --agent Bob
```

Confirm Bob holds the assignment, the resource is `build-slot` and the run ID matches. For a running operation, wait and inspect again using a **fresh** request ID. An inspection during startup or finalization can report `unknown`. Compare the original `receiptRef` and the runner's `terminal.json` in the same directory. Check the run ID, process identity, outcome and artifact references. When the original outcome becomes available, use `task resume title` again with a fresh request ID. If it remains uncertain, leave the resource protected and contact the operator. Never run a second start to resolve uncertainty. Continue only after `runState` is `completed`.

```sh
node bin/nomera-shift.mjs task verify title --project ../practice-build --agent-id UUID_B --agent Bob
```

Copy the complete `verificationRef` into `VERIFICATION_REF` before finishing.

```sh
node bin/nomera-shift.mjs task finish title --evidence "VERIFICATION_REF" --request-id finish-title --project ../practice-build --agent-id UUID_B --agent Bob
node bin/nomera-shift.mjs task show title --project ../practice-build --agent-id UUID_B --agent Bob
```

Confirm the task is completed. For your own build, have the authorized operator review a new command file with an absolute executable, separate arguments, project-relative working directory, resource, expected output files and one result among them. Pin the SHA-256 of the exact JSON bytes in the selected profile's local runner. Review any scripts and inputs separately, set the matching task resource and agree on a real acceptance criterion. Keep expected hashes independent of the output under test. See the [local lifecycle](docs/lifecycle.md) and [handoff rules](docs/agent-guide.md#5-continue-an-existing-operation).
