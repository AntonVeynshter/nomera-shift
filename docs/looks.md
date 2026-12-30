# Show work to a person

An agent shows what it changed, with pictures before and after. A person looks at them on one page and answers with one press. Work that is sent back becomes the agent's task again, with the person's words.

## Try it without an agent

```sh
nomera-shift look demo
```

The command opens a page with invented pictures. Drag on the picture to mark a place, write what should change there and press **Send back**. The pretend agent takes the task again and sends new pictures, and your mark is still beside them. Press **Accept**. Nothing is left behind after Ctrl+C. No engine, key or account is used.

## Connect your agents

In your project folder run

```sh
nomera-shift connect
```

It lists every file it wants to change and why, and asks. `--details` shows the exact lines. An agent or a script without a terminal sees the list only and has to add `--yes`. `nomera-shift connect --undo` shows and takes back the same changes. Files you did not edit since return byte for byte. What you added in between stays, also if you connected more than once, and also a hook of yours beside the one of Shift. Only the lines between the marks `shift:start` and `shift:end` belong to Shift: write yours outside of them, connecting again replaces everything inside. Your tasks and pictures stay.

| | Claude Code | Codex |
| --- | --- | --- |
| Tool | `.mcp.json` | `.codex/config.toml` |
| Hooks | `.claude/settings.local.json` | `.codex/hooks.json` |
| Short rules | `CLAUDE.md` | `AGENTS.md` |
| Once by hand | Trust the folder when asked | Trust the folder, then type `/hooks` and allow the Shift hooks. Until then Codex ignores them |

Agents on another computer can work on the same page, see [One page for two computers](second-computer.md).

Add `--claude` or `--codex` to connect only one. All worktrees of a repository share one project, and `connect` writes these files into each of them. Run it again after you add a worktree. New files with paths of your computer are added to `.git/info/exclude`, so they do not get into a commit.

The hooks do the remembering.

- At the start the agent sees its task, or what you sent back.
- Before a command that starts the editor (Unreal, Unity, Godot or Blender) Shift checks whether somebody else is using it. If so, the command does not run and the agent is told who has it and its place in line. Otherwise the turn is taken for it and given back at the end of its answer. Its place in line stays, also for an agent that comes back an hour later, and at its next start it hears when it is its turn. A scripted run that ends its session keeps the place only if it said when it returns (`turn` with `back`), or if the same session has come back before. A run with a new session each time leaves the line.
- While the agent works, its task stays its own. Words you write on the page reach it with your next message or at the end of its answer.

For another program use `--shared "name=program"`, for example `--shared "editor=MyEngine"`. An agent can also ask by itself with the action `turn`.

What the clients cannot do. Neither client can be interrupted in the middle of a step, so your words arrive at the next pause. Codex starts its tools in the background, so its very first call may come too early and fail once. Shift recognizes the start of a program by its command. A script that starts the editor under another name passes unnoticed. If Shift itself fails, Claude Code asks you and Codex shows a warning and continues.

## Your page

```sh
nomera-shift open
```

The page exists only on this computer and only while the command runs. It refreshes by itself.

- On top is what waits for you. Click a picture to see it in full size and switch between before and after.
- Drag on the picture after the change to mark a place, up to eight, each with its own words. It works in full size too. For a video press **Mark this frame** first. With the keyboard, Enter adds a box, arrow keys move it and with Shift they resize it. The agent gets your words, the places and a copy of the picture with the marks. The file it sent stays as it was. On its next try your earlier marks are shown beside and on the new picture.
- One line under the pictures says what Shift could not prove, see [below](#what-shift-checks-before-you-look).
- **Always**, next to your words, makes a [rule](#rules) of them.
- **In work** has one line per task: who does it, what they are doing, when they were last heard, where they are stuck. Write to the agent, add a task in one sentence, or move one to the top.
- **Shared** shows who uses the editor and who is next. Press **I need it** to be next in line, and **Give back** when you finish. If an agent extends its turn, you see until when it can last at most. Shift cannot stop a program that is already running. While the page is open your place is kept.
- **Last 7 days** says how much you accepted and sent back, how long work waited for you and how long agents waited for a shared thing.

In your own terminal `nomera-shift look accept LOOK` and `nomera-shift look return LOOK "what should change"` do the same.

For your phone, `nomera-shift look save evening.html` writes one file with what waits for you, pictures included. It has no buttons. Send it only to people who may see the pictures, and answer on the computer.

## What Shift checks before you look

An agent hears at once, with the reason, when

- before and after are the same picture, also if only the file was saved again,
- it is exactly the picture you already sent back,
- the file is empty, cut off or a recording that was not finished,
- the picture was saved more than five minutes before the agent took the task and Shift saw no edit before it, or it is older than the one you answered last,
- the agent changed the work after the picture was saved. The hooks of Claude Code and Codex note which files they edit. A change counts if the same file was already edited before the picture, or if none was. Notes, logs, tests, dot files and changes made by other programs are not counted.

If you only asked something, the agent may answer in its note and send the same picture once more. The card says so.

If nobody can see the change, such as a sound or speed, the agent sends it with `unseen` and says how to notice it. You read that on the card. Pictures are optional then.

A wrong refusal costs more than a picture that slips through, so whatever Shift cannot prove is only a line on the card: no build named, almost no difference, a small change and where it is, different sizes, one flat colour, another file changed after the picture, a picture that is older than the work but may show it. Shift compares averages of small tiles, so grain does not count as a change. Movement does, and then the line stays away. PNG pictures are compared when they arrive, other formats in your browser. Videos are not compared. Shift does not check that both pictures show the same place, and a program can give a file any time it likes.

## Rules

Press **Always** next to your words, correct the sentence and choose the whole project or only this place. When you ask for almost the same a second time, Shift offers to make it a rule. Without your press there is none. All rules are listed on your page, and **Delete** removes one.

Agents get the rules that apply when they take a task, and at the start of a session. If one of them has not read a rule yet, its submission stops once and shows it. They cannot make, change or delete rules, and Shift does not check that a rule was followed.

A rule is an ordinary [directive](directives.md) with the effect `notice`, so history and export include it. A place is the text the agent gives as `place`, whatever its letter case. Rules are not signed.

## For agents

Connected clients have one tool, `shift_look`. The CLI has the same actions, `nomera-shift look ACTION --input JSON` with your usual `--project`, `--agent-id` and `--agent`.

| Action | Input | Result |
| --- | --- | --- |
| `next` | none | Your task, work the person sent back, or the next open task. It is assigned to you. `marks` are places as left, top, width and height in shares of the picture, `picture` is the copy with the marks, `rules` apply to this work |
| `submit` | `task` or `title`, `after`, optional `before`, `place`, `build`, `note`, `unseen` | The task waits for the person. Take other work. `personAlsoReads` is the line on the card |
| `rules` | optional `place` | What the person wants every time |
| `list`, `show` | `all`, `look` | What waits, and how an answer was given |
| `note` | `task`, `text`, optional `ask` | Progress, or a question to the person |
| `turn` | `name`, optional `done`, `checked`, `back` | Use a shared thing, or give it back. Called again it makes the turn longer, up to `latest`. `back` is the number of minutes until you return, if you leave now |

Use PNG, JPEG, WebP, GIF, MP4 or WebM up to 24 MB from the project folder or one of its worktrees. Shift keeps a copy of the exact bytes. The same pictures for the same task are one submission, so repeat the call if a reply was lost. Newer pictures replace those that were not answered yet. Take both pictures from the same place, after the scene and its shaders have finished loading. Shift cannot check that.

A submission finishes the technical part of an ordinary task and leaves it in `awaiting_author`. Accepting completes it, and tasks that depend on it can start. Tasks checked by a file hash, a deployment or an independent review keep those checks and cannot be finished with a picture.

## What an answer proves

An agent has no action to accept its own work, and the terminal commands refuse a shell without a terminal. **Without a signature this protects against a mistake, not against an agent that wants to cheat.** An agent with your user account can open the page or the database like you can. The record says how each answer was given: on the page or in the terminal, signed or not.

If you need more, create a key with `nomera-shift look key FILE` in your own terminal. From then on every answer needs that file. You choose it on the page, and only the signature leaves the browser. Keep the file where agents cannot read it, for example under another user account. A project with a [registered owner](project-owner-setup.md) always needs that owner's signature.
