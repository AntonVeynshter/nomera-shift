# NOMERA Shift

Your coding agent shows you what it changed, with pictures before and after. You accept with one press, or mark a place and say what should change there, and your words become the agent's next task. What you want every time becomes a rule.

![The page with a lamp on a pier before and after a change, a marked place with a sentence, and the buttons Accept and Send back](docs/media/look-page.svg)

## Try it in ten minutes

You need Node.js 24 or later, npm and Git. No engine, account or key.

```sh
git clone https://github.com/AntonVeynshter/nomera-shift.git
cd nomera-shift
npm ci --ignore-scripts --no-audit --no-fund
node bin/nomera-shift.mjs look demo
```

A page opens with invented pictures. Drag a box around the lamp, write "warmer light", press **Send back** and watch a pretend agent take the task again. Then press **Accept**.

Now with your own project and Claude Code or Codex. Run both commands in the project folder.

```sh
node PATH_TO/nomera-shift/bin/nomera-shift.mjs connect
node PATH_TO/nomera-shift/bin/nomera-shift.mjs open
```

`connect` lists every change before it writes and takes them back with `--undo`. After that the agent sees its task at the start, sends you pictures by itself and waits its turn when another agent or you are using the editor. `open` is your page. It works only on this computer and closes with the command.

In Windows PowerShell use `npm.cmd` if the script wrapper of `npm` is blocked.

## What you get

| Part | What it does for you |
| --- | --- |
| **One page for you** | What waits for your answer, who works on what, where somebody is stuck. Add a task in one sentence or write to an agent. [Your page](docs/looks.md#your-page) |
| **Marks and rules** | Point at the place instead of describing it. What you ask for twice can become a rule that every agent reads before it shows you the next result. [Rules](docs/looks.md#rules) |
| **Fewer wasted looks** | Identical, outdated and damaged pictures go back to the agent before you see them. [What is checked](docs/looks.md#what-shift-checks-before-you-look) |
| **One at a time in the editor** | Unreal, Unity, Godot, Blender or your own program. The next agent waits its turn, and so do you. Whoever comes only once an hour keeps the place. [Shared things](docs/looks.md#connect-your-agents) |
| **Two computers** | Agents on a second computer work on the same page, over an SSH key that can do nothing else. [How to set it up](docs/second-computer.md) |
| **Work that outlives a chat** | Tasks, progress, running builds and evidence stay with the project. A new session continues from there. [How a team uses it](docs/setup.md#how-a-team-uses-it) |
| **Project memory** | Find an earlier decision and what depends on it, without calling a model. [Memory](docs/hybrid.md) |

Everything is stored in your project folder in SQLite. There is no server to run and no cloud service. Shift works with any model through its command line and as a Model Context Protocol (MCP) server.

## What it does not do

- It does not start agents, open terminals or manage subscriptions. You or your scheduler do that.
- It cannot stop a program that is already running, and it does not notice an editor started by a script under another name.
- Without a signature the page protects you from an agent that accepts its own work by mistake, not from one that wants to cheat. [What an answer proves](docs/looks.md#what-an-answer-proves)
- `connect` knows Claude Code and Codex. Other agents use the [MCP server or the command line](docs/setup.md#connect-an-mcp-client).
- This is a pilot release. The page is in English and was tried in Chrome on macOS. The test suite runs on Windows.

## Would it help my project?

Think about the last time you opened a new chat. Did you have to explain what was finished, find the latest build or describe in words what looked wrong? Shift keeps those details with the task. If you finish each task in one conversation and look at the result there, you probably do not need it.

You can also ask your agent. Give it the link to this repository.

> Read the NOMERA Shift README. Would you recommend Shift for this project? Use one recent task to show what it would save us, what extra work it would add and how we could get started.

## When an agent disappears

A build can run longer than the session that started it. This demo shows what happens then, with two scripted clients and a temporary project.

```sh
node bin/nomera-shift.mjs demo
```

The first client starts a job and exits. The second is refused while the first still holds the task, takes over once that time runs out and finishes the same job. The last line shows `"starts":1`: nothing was started twice. [What the output means](docs/setup.md#the-handoff-demo)

## Run from source

Shift runs from the checkout you cloned above. Keep it apart from your project folder and check it with

```sh
node bin/nomera-shift.mjs --version
node bin/nomera-shift-mcp.mjs --check
```

Both should return `"ok":true`. [Setup](docs/setup.md) covers an npm archive, a team with roles, MCP clients and several machines.

## Documentation

| I want to… | Start here |
| --- | --- |
| Look at work and answer | [Show work to a person](docs/looks.md) |
| Set up Shift for a team or another client | [Setup](docs/setup.md) |
| Learn tasks, evidence and handoffs in one exercise | [User guide](USER_GUIDE.md) |
| Back up, recover, update or set permissions | [Administrator guide](ADMIN_GUIDE.md) |
| Tell an agent how to work here | [Agent instructions](AGENTS.md) |
| Give instructions to several agents | [Directives](docs/directives.md) and [handoffs](docs/handoffs.md) |
| Look up a command | [Agent guide](docs/agent-guide.md) and [short notes](docs/quick-notes.md) |
| See where the project is going | [Product direction](docs/product-direction.md) |

## Where it comes from

NOMERA Shift was originally developed as an internal tool for *NOMERA*, a psychological narrative game created with the assistance of multiple autonomous AI agents working concurrently across several physical machines. The need to coordinate development, manage shared resources, preserve progress across sessions and independently verify results shaped its architecture. Over time, it evolved into a general-purpose coordination system for AI-assisted projects.

## Development

Run `npm test` in a checkout with dependencies installed and Git on your path. When you report a problem, include the Git revision or archive digest next to the version.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Third-party notices](THIRD_PARTY.md) · [MIT license](LICENSE)
