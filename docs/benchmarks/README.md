# CLI response measurements

[Project overview](../../README.md) · [Raw measurements](results.csv) · [Experiment](context.mjs) · [Chart generator](chart.mjs)

How much text does an agent have to read to answer a specific question? This experiment compares two ways to get the same required facts from the same Shift project. Each pair is checked against an expected answer before the script records any results.

![Median output tokens for four questions using two approaches per question](../media/shift-context.svg)

## Results

Each row shows the median across 20 independent temporary projects. Token ranges give the minimum and maximum. Calls and bytes were constant across these trials.

| Question | Route | Calls | UTF-8 bytes | Output tokens | Range |
| --- | --- | ---: | ---: | ---: | ---: |
| Dependency chain | One `brief` per task | 4 | 3,493 | 906 | 888–920 |
| Dependency chain | `blockers` | 1 | 631 | 155 | 155–155 |
| Active checkpoint | `task show` + `details show` | 2 | 2,472 | 843.5 | 832–862 |
| Active checkpoint | `brief` | 1 | 1,090 | 339 | 329–350 |
| Released checkpoint | `task show` + `history` | 2 | 1,735 | 582.5 | 567–595 |
| Released checkpoint | `brief` | 1 | 961 | 273 | 265–280 |
| State and holder | `task show` | 1 | 772 | 247 | 239–253 |
| State and holder | `brief` | 1 | 1,090 | 339 | 329–350 |

A short question can favor a short task card. When all the reader needs is the current state and holder, `brief` returns 37.2% more tokens than `task show`. The extra fields become useful when the reader also needs the recorded progress and its source.

![Median UTF-8 bytes and call counts for the same eight routes](../media/shift-bytes.svg)

### Replication

A [second set of 20 fresh projects](replication.csv) reproduced every call count and byte count. The token medians differed by at most six tokens. The second run gave 900 versus 155 for dependencies, 844 versus 336.5 for active progress, 582 versus 270.5 after release and 246.5 versus 336.5 for status. Both runs led to the same choice of command for each question.

## What each comparison checks

1. **Dependency chain.** The project has four open tasks. The preview depends on a render, the render depends on the layout, and the layout depends on the title. Starting at `preview`, identify the entire path and the state of the task at its end. The first approach reads each task's direct dependencies with `brief --task ID` until it reaches a leaf. The second uses `blockers --task preview`.
2. **Active checkpoint.** An artist claims `title`, writes a sample file and records progress. A second session needs the task state, next step, progress author, progress text and evidence reference. Compare the task card plus one detail page with `brief --task title`.
3. **Released checkpoint.** The artist releases the task. Recover the same five facts, including the original progress author. The history route has a saved event position from the claim and reads only one release event alongside the current task card. The brief route must identify the progress as historical.
4. **State and holder.** While the artist still holds the task, request just its ID, state and holder UUID. This control uses one call on each side.

The two routes may return different additional fields. The assertions compare the facts needed for each question. Neither route is claimed to be the shortest possible implementation.

## Reproduce the experiment

Use the full Shift source checkout with Node.js 24 or later and npm. From the repository root, run the commands below. The tokenizer is a separate documentation dependency. The output files are written in the current benchmark directory, leaving the published sample intact.

```sh
cd docs/benchmarks
npm ci --ignore-scripts --no-audit --no-fund
node context.mjs 20 > repeat.csv
node chart.mjs repeat.csv > repeat.svg
node chart.mjs repeat.csv bytes > repeat-bytes.svg
```

On Windows PowerShell, use `npm.cmd` if needed. For shells that redirect text as UTF-16, use a UTF-8 terminal or run the last two commands from Command Prompt. The test creates a fresh project for each trial, uses separate session IDs for writing and reading, and removes only its own temporary directory. The script alternates the order of the two reads on successive trials.

## Measurement boundaries

- **Build.** NOMERA Shift `0.1.0-pilot.18`, macOS, Node.js `24.22.0`, npm `11.19.1`. The source tree digest before adding these documentation files was `90435e1d546d15d5cf231f97970730a8888530f3f281841f3e563007a15bc0ac`.
- **Calls.** Each call invokes the same `runCLI` entry used by the executable. The in-process harness records only the reads needed to answer the question. Project creation, task setup and writes are excluded.
- **Bytes and tokens.** Each complete JSON response includes its final newline. The script counts UTF-8 bytes and encodes each response separately using `js-tiktoken 1.0.21` with `o200k_base`. It sums those counts within each route. Generated identifiers and timestamps can change token counts across runs.
- **Statistics.** Each trial yields eight rows. For 20 trials the median is the mean of the 10th and 11th ordered values. Percentages use the difference between medians divided by the first median in each pair.
- **Scope.** These figures describe CLI output for a small synthetic project. They exclude prompts, tool definitions, transport wrappers, model responses, cached input, latency and billing. Other task histories, dependency graphs and tokenizers can give different results.

No model account or API request is involved in the measurements.
