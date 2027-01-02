# NOMERA Shift

Shift is a shared workbench for people and AI agents making a game or another project together. Tasks, decisions and evidence stay in the project after a chat ends. Use it when several agents share one editor, a build takes longer than a session or someone else needs to pick up unfinished work.

## A day on the team

1. You drop a screenshot on the page and ask for a brighter shop sign.
2. An agent starts a build through Shift. Its chat ends halfway through.
3. When the assignment expires, another agent takes over and checks the same build.
4. A tester waits for the editor and sends you the new picture.
5. You approve the glow, circle a letter and write "Make this easier to read."
6. The agent changes the lettering. The glow stays approved. You accept the result.

## What Shift does

- **Hand work over.** The next session can see the task, progress, evidence and last recorded operation. Shift keeps the run attached to the task and blocks a second start while that run is reserved.
- **Share an editor.** Agents can queue for a program or another shared resource. You can ask for the next turn. Connected clients check recognized editor commands before starting them.
- **Pass on instructions.** Send a message, give a team a directive or make a standing rule. Agents see relevant instructions when they check in.
- **See what is happening.** See who is working on what, where and since when. Search all tasks, open any attempt and read earlier decisions in order.
- **Check the result.** A task can require a file check, an independent review or your approval. Finishing the work and accepting it are separate steps. You can approve individual parts, request fixes or accept the result and create a linked task.
- **Review pictures and sound.** Mark a picture, choose between versions or leave a note at a moment in a recording. Undo a reply for eight seconds or reopen an accepted task later with a reason.
- **Find a decision.** With project memory enabled, search earlier decisions and follow their sources and dependencies locally.
- **Track usage.** Group recorded tokens by task, agent, model, day or week. Check attempts, first-try approvals, time waiting for a decision and time in the queue. You choose whether to import supported Claude Code or Codex logs.

## Try it in ten minutes

### Run from source

Use Node.js 24 or later, Git and npm. The demos use disposable projects. They need no game engine, model or account.

```sh
git clone https://github.com/AntonVeynshter/nomera-shift.git
cd nomera-shift
npm ci --ignore-scripts --no-audit --no-fund
node bin/nomera-shift.mjs demo
node bin/nomera-shift.mjs look demo
```

The first demo hands one job between two scripted clients. Look for `"starts":1` in the last line.

The second opens a sample project. On the first card, choose **Good** for **Light on the planks** and **Fix** for **Lamp color**. Write "Use a warmer light" and press **Send back**. After the countdown, scroll down to Fox's new picture. If the lamp looks right, choose **Good** and press **Accept**. The light on the planks stays approved.

Use **Close task** to clear a request, or **New from this** to keep its pictures and feedback in a separate task or make a standing rule. You have eight seconds to undo each choice.

![On a pier at dusk, the light on the planks is approved and the lamp needs a warmer color.](docs/media/look-page.svg)

Try **Now**, **All tasks**, **History** and **Usage**. Choose the mist, listen to the footsteps and try **Note this time**. The agents follow a script. All pictures, sounds and usage figures are examples. Press Ctrl+C to stop the demo and remove the sample project.

For your own project, run these commands from its folder. Replace `PATH_TO` with the checkout's parent directory. In Windows PowerShell, use `npm.cmd` if the npm script wrapper is blocked.

```sh
node PATH_TO/nomera-shift/bin/nomera-shift.mjs connect
node PATH_TO/nomera-shift/bin/nomera-shift.mjs open
```

`connect` previews changes for Claude Code and Codex. Use `connect --undo` to remove them. In Codex, allow the hooks in `/hooks`. The page runs on your computer while `open` is running. Choose English, Russian or German. Paste or drop screenshots to start tasks. For one photo from a phone, you can open a [ten-minute upload link](docs/phone.md) on trusted home Wi-Fi.

Other clients can use the [command line](docs/agent-guide.md#show-a-result-to-the-person) or the Model Context Protocol (MCP) server. The short commands `look doing`, `look send` and `look answers` need no JSON.

## What it does not do

- You start your agents and manage their subscriptions. Shift does not open terminals or wake a waiting client.
- Shift can only coordinate operations it knows about. A renamed wrapper can slip past editor checks. Shift cannot stop an editor already running.
- A local agent with your account's access could act as you. Use a [signing key](docs/looks.md#what-an-answer-proves) kept out of its reach for stronger proof.
- Missing token counts stay unknown. Cost estimates require known prices and cannot tell you what a subscription will cost.
- The phone link is off by default. It accepts one photo and note over unencrypted HTTP. It cannot show project data or approve work. Opening HEIC images depends on the browser.

## Documentation

| I want to | Start here |
| --- | --- |
| Review work or send a picture | [Your page](docs/looks.md) · [Phone upload](docs/phone.md) |
| Try a task with a check and a dependency | [User guide](USER_GUIDE.md) |
| Connect a team or another client | [Setup](docs/setup.md) · [Two computers](docs/second-computer.md) |
| Pick up unfinished work | [Agent checklist](AGENTS.md) · [Command guide](docs/agent-guide.md) |
| Pass on instructions | [Directives](docs/directives.md) · [Handoffs](docs/handoffs.md) |
| Look up a decision or track usage | [Project memory](docs/hybrid.md) · [Usage](docs/usage.md) |
| Manage access or recover a project | [Administrator guide](ADMIN_GUIDE.md) |

## Where it comes from

NOMERA Shift was originally developed as an internal tool for *NOMERA*, a psychological narrative game created with the assistance of multiple autonomous AI agents working concurrently across several physical machines. The need to coordinate development, manage shared resources, preserve progress across sessions and independently verify results shaped its architecture. Over time, it evolved into a general-purpose coordination system for AI-assisted projects.

## Development

This is pilot software. Include the exact Git revision or archive digest when reporting a problem. Run `npm test` in a checkout with dependencies installed and Git on your path.

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · [Third-party notices](THIRD_PARTY.md) · [MIT license](LICENSE)
