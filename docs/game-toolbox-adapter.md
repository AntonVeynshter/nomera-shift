# Existing Toolbox game provider

This adapter exposes an existing, project-selected Toolbox game implementation
through Shift. It is a compatibility bridge, not an independent replacement of
the native runtime. It does not copy project paths, owner rules, story fields or
game implementation into the generic product.

## Project configuration

The trusted project profile selects one immutable installed package and its
existing machine configuration. Configuration is not accepted from game command
arguments. All paths below are illustrative and must be replaced by the
project's already authorized package and configuration.

```json
{
  "game": {
    "adapter": "toolbox",
    "operations": ["builds", "status"],
    "toolbox": {
      "root": "/absolute/versioned/game-tools",
      "module": "game-session.mjs",
      "argsModule": "game-session-args.mjs",
      "configModule": "machine-config.mjs",
      "configFile": "/absolute/project/machine.json",
      "sha256": {
        "game-session.mjs": "<64 hexadecimal characters>",
        "game-session-args.mjs": "<64 hexadecimal characters>",
        "machine-config.mjs": "<64 hexadecimal characters>"
      }
    }
  }
}
```

The required `game.adapter` selects this bridge. The required `game.operations`
explicitly lists operations enabled by the trusted project profile. This example
is deliberately limited to `builds` and `status`; it enables no game start,
attachment, input or close. Enable additional supported operations only within
the project's existing authority. Shift's outer game executor enforces this
allowlist; importing the low-level provider directly is not that policy entry.

The three entry names shown are defaults and may be omitted. An entry name is a
relative .mjs path inside the selected package; traversal, absolute entries,
URLs and backslash-separated entry names are refused. Root and configuration
paths must be absolute local paths. Symlinks and junctions in their ancestor
chains are refused. No path is inferred from WORK, the current directory or a
different agent's installation.

By default the adapter checks the SHA-256 of the three selected direct entry
modules and the comparison and activity entries when configured. The optional
[source manifest](game-source-manifest.md) additionally checks the publisher's
explicitly declared files, including all selected entries. It does not discover
static or dynamic dependency closure or verify the publisher's identity.
Use an immutable versioned package root, retain its complete dependencies and
qualify its release through the project's existing procedure. Node caches
relative transitive imports, so updating a package in place is not supported.
The adapter reserves the root's manifest digest or legacy mode before imports;
switching modes or manifest versions in that process is refused. Entry and
manifest checks do not isolate trusted imported code from the operating system.

For owner and activity observation, additionally select
game.toolbox.activityModule as a relative .mjs entry, for example
machine-activity.mjs, and add its exact digest to the same sha256 map. Keep the
three required entry pins. Explicitly enable owner-status in game.operations.
The optional entry participates in the same path, digest and declared-manifest
checks. An absent entry refuses this operation; there is no shell fallback.

The entry must export inspectMachineActivity(config, options) and
activityText(observation). The adapter supplies the exact current loaded config
and the literal options {readOnly: true}, once per execution. It accepts no
caller-selected inspector options, platform override, namespace or identity.
The existing read-only path skips remembering observed builds; the default
Toolbox run-owner shell route must not be used as a substitute.

The returned observation and rendered text remain opaque source data. The
collector's machine-wide host namespace and process inventory are not restricted
by Shift artifact roots. Unknown and historical evidence, source-specific
coverage and owner classifications retain their original meaning; none grants
native control. This bridge does not change the Monitoring normalizer, write a
monitoring capture or claim qualification of a particular operating system.
Tests with a fixture entry establish routing and preservation only.

Package entries are checked before any entry is imported, after imports, and
before provider operations. Stable reads use regular files, bounded byte counts,
file identity checks and SHA-256. The adapter does not invoke game execution or
read machine configuration during creation or description. Importing the selected
trusted package still evaluates its module initialization.

## Stored run reader

For `run-report`, select `game.toolbox.compareModule` as a relative `.cjs` or
`.mjs` entry in the same immutable package, add its exact digest to the existing
`sha256` map and explicitly enable the operation. Keep the three original entry
pins. The comparison entry still exports `execute` and `render`; the additional
`makeReader(config)` and `readRun(reader, run)` exports enable single-run reading.
Absent or incomplete additional exports leave existing comparison available and
refuse `run-report` before configuration loading. CommonJS uses the existing
version/cache fence; the optional declared manifest covers the same entry.

Each execution freshly loads the selected machine configuration and requires an
explicit plain `runCompare` object. The bridge invokes `makeReader(config)`
once and `readRun(reader, run)` once. It preserves the normalized report without
renaming fields or interpreting unknown metrics. There is no single-run renderer
in the reviewed source, so the bridge supplies a fixed explanatory text and
leaves the complete report to Shift's ordinary bounded output/details layer.

The source's `runCompare.allowedRoots` govern report reads independently of
Shift artifact roots. Optional latest-run pointers, queue/evidence paths and
sidecars remain trusted configuration, never request arguments. The reviewed
Toolbox reader supports its existing Linux state files and historical report formats.
Format support makes no claim about live execution on a particular operating
system or compatibility with other engines.

The reviewed reader performs filesystem reads only. Its limits are per file
and logical discovery counts, not a total I/O or time bound. It does not provide
an atomic snapshot across evidence files or a guaranteed nonblocking file open.
Preserve those limits and typed source refusals. Successful reading does not
prove live game state, ownership, a free slot, source revision or run acceptance.
Shift may write a local details artifact to retain a large returned report.

## JavaScript contract

```js
import { createToolboxGameProvider } from './src/game-toolbox.mjs';

const provider = await createToolboxGameProvider(trustedProjectProfile);
const args = provider.parse('status', [
  '--view', 'processes',
  '--limit', '4',
]);
const result = await provider.execute('status', args);
```

Methods after asynchronous creation:

- `parse(operation, argv)` synchronously calls the existing `parseGameArgs`.
- `validate(operation, args)` synchronously calls the existing
  `validateGameArgs`.
- `execute(operation, args)` validates again, freshly loads the exact configured
  machine file using its existing `loadMachine(file)`, and calls
  `executeGame('game-' + operation, normalizedArgs, {config})`.
- `describe()` returns an array; `describe(operation)` returns one descriptor.
  Each descriptor contains `operation`, upstream `command`, `description`,
  `inputSchema`, `writes`, `help` and `example`. The caller pages and limits
  this potentially large catalogue.

Operations omit the upstream `game-` prefix: `builds`, `status`, `start`,
`attach`, `snapshot`, `input`, and the other actually published operations.
An operation absent from the pinned package is explicitly unsupported.
The upstream typed parser rejects extra configuration, environment, module and
actor override fields. The normal upstream `agentId` remains the current
caller's identity supplied by Shift; this adapter never substitutes a profile
owner's UUID or another agent's identity.

The result preserves `text`, integer `code`, and the optional original
`structuredContent` and `content`, including images. Backend exceptions are
re-thrown without replacement so their typed refusal and unknown-outcome fields
remain available to Shift's safe public formatter. Descriptions and results are
not themselves the public bounded response. The driver preserves the original
backend result fields; Shift's outer formatter applies its byte budget and safe
projection. Oversized CLI results use the existing detail mechanism; follow the
returned reference with `nomera-shift game details details:UUID --project PATH`
(and `--offset N` for continuation), rather than replaying the game operation.
Backend diagnostic fields pass through the public error allowlist, not raw
exception output.

## Preserved authority and state

The exact machine configuration returned by its existing loader reaches the
existing executor. There is no overlay, derived owner, parallel session store,
new launch command, retry loop or environment override. Every execute call
reloads configuration, allowing legitimate changes between calls; an atomic
replacement during its read causes a refusal rather than a mixed snapshot.

The configured session directory, evidence directory, machine activity journal
and operation gate remain those already used by the provider. Keep them shared
during any period where both Shift and Toolbox operate the same native game.
This prevents a second lock namespace from allowing competing launches.

The existing provider decides game ownership, process birth and executable
identity, live build exclusion, input delivery, close eligibility, file access
and unknown-outcome reconciliation. Merely configuring the bridge grants no
native slot or permission to change those records. An explicitly enabled
`owner-claim`, or a fresh `start` when supported by the selected provider, may
request acquisition through that executor's existing free-machine admission.
The adapter does not edit owner records itself, create a second authority or
repeat an unknown mutation. See the [ownership contract](game-runtime.md#optional-ownership-acquisition)
for explicit caller identity and compatibility with older packages.

## Provider scope

Capabilities depend on the exact selected package. Check its descriptor before use.
Qualification must cover the selected package and actual ordinary route. The
adapter's source tests can establish routing, refusal, integrity and result
preservation. They do not establish an installed native launch or gameplay.
