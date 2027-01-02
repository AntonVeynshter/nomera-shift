# Show work to a person

Ask for a change, see who is working on it and review the result. The agent submits the work. You decide whether to accept it. The task keeps the pictures, notes and decisions together.

## Try it without an agent

```sh
nomera-shift look demo
```

On the first card, choose **Good** for **Light on the planks** and **Fix** for **Lamp color**. Mark the lamp on the pier and ask for warmer light. Press **Send back**, then try **Undo**. Send it again. After the countdown, scroll down to Fox's new picture. The planks stay approved. Choose **Good** for the lamp and press **Accept** when ready.

In **All tasks**, look for the life ring. Read the suggestion, close the task, then reopen it in **History**. Try **New from this** on another card and leave the box clear to keep both tasks open.

Open the lamp in **All tasks** to see the picture that started the request. Try choosing the mist and listening to the footsteps. **History** already has a choice and a return. **Usage** contains invented counts and prices. The agents follow a short script and cannot interpret new requests. Ctrl+C stops the demo and removes its temporary project.

For commands in a checkout, see [Run from source](setup.md#run-from-source).

## Connect your agents

Run `nomera-shift connect` in your project folder. Review the changes before agreeing. Use `--details` to see the lines, or `--claude` or `--codex` for one client. Start a new session and trust the folder if asked. **In Codex, type `/hooks` and allow the Shift hooks.**

| What changes | Claude Code | Codex |
| --- | --- | --- |
| Tool connection | `.mcp.json` | `.codex/config.toml` |
| Hooks | `.claude/settings.local.json` | `.codex/hooks.json` |
| Instructions | `CLAUDE.md` | `AGENTS.md` |

Git worktrees share one project. Run `connect` again after adding a worktree. Keep your instructions outside the `shift:start` and `shift:end` marks. Use `nomera-shift connect --undo` to remove Shift's changes and keep your own edits, tasks and pictures.

See [Setup](setup.md) for other clients. With [two computers](second-computer.md), open the page where the project lives.

## Your page

```sh
nomera-shift open
```

The command opens your browser and prints a private address for this computer. Use `nomera-shift open --no-browser` to open it yourself. Closing the tab leaves the command running. Stop it with Ctrl+C.

The page updates automatically. Choose English, Russian or German at the top. English is the default. Changing language reloads the project page, so finish drafts first. Your words stay in their original language.

| Where | What you can do |
| --- | --- |
| **Waiting for you** | Compare results and answer each card. |
| **Now** | See each agent's task, computer, start time, last contact and anything holding them up. |
| **All tasks** | Search by task or agent. Filter by state or expand work untouched for a week. Open a task to see the request, people, attempts and related tasks. |
| **History** | Find decisions and work finished without review, grouped by day. Open a row to see the pictures, notes and selected version. |
| **Usage** | See measured token counts, review times, attempts and time spent waiting. |

### Ask for a change

Choose **New task**, write one sentence and press **Add task**. You can also paste pictures, drag them in or click **Choose pictures**. Circle a detail or draw a rectangle, describe the change and add the task. Queue up to 100 pictures in the browser. Skip any you do not need. Each picture you submit starts its own task and becomes **Before**. The agent supplies **After**.

[Receive from phone](phone.md) lets you open a separate link for one photo and note. It closes after use or ten minutes. Use trusted home Wi-Fi and keep the code private. HTTP sends the key, photo and words without encryption.

### Review a result

- **With points**, choose **Good** or **Fix** for each part, up to six. For example, keep the lighting and ask for a smaller boat. If a point needs work, press **Send back**. On the next attempt, good parts stay checked under **Accepted earlier**. Once all are good, press **Accept**.
- **Without points**, use **What to keep** for parts you like. Describe fixes under **What should change?** and send back. If nothing needs fixing, accept.
- **For separate work**, choose **New from this**. Describe the next task. Check **Accept this work** to approve the result too. Leave the box clear to keep the current card waiting.
- **With alternatives**, choose one of two to four versions and accept it with an optional note. Or explain what needs changing and press **Send all back**.

Open a picture to enlarge it. Drag on **After** to mark up to eight places, even at full size. Add words for each mark and link it to a point if useful. With the picture focused, Enter adds a box, arrows move it and Shift with arrows resizes it. For video, choose **Mark this frame** first. The agent gets a marked copy. The original stays intact.

Switch between recordings to hear the same moment in each one. Listening to a version does not select it. Press **Note this time** and describe what you hear. In history, press the time to jump to that recording and moment. Playback depends on your browser.

### Close a task or make another

When you settled something in chat or no longer need it, press **Close task** on the waiting card or in the task window. No picture or explanation is required. The × only closes the window. In **All tasks**, select up to 50 tasks and close them together. If another tab changed one, check the titles shown and select again as needed. A suggestion from an agent leaves the task open. Choose **Close task** or **No**. Shift remembers a declined reason.

**New from this** also works in a task window. Type the new request and check **Close this task** if the old task is finished. The new task keeps a link, pictures, your words and approved points. Select a phrase in a previous reply to mark what to keep. Check the preview and remove that phrase if needed. The new task stays available even if you reopen the original. Choose **Standing rule** instead to add your words to the project's standing rules.

If the worker already had a change in flight at closing time, the result can still arrive on a separate card. Its message includes the time you closed the original. Answering this new card leaves the original closed.

### Change your mind

After **Close task**, **New from this**, **Accept** or **Send back**, use the bottom bar to undo for **eight seconds**. Keep reviewing while the timers run. Each answer has its own timer, and a group counts as one action. Press the countdown to send now. Outside a dialog, Escape undoes the most recent pending action.

Leaving or reloading the page asks the browser to send immediately. If Shift stops, reopen the page and check **History** for delivery before sending again. A saved draft lets you recover prepared words, marks and choices. Review them and sign again if required. If the page could not save a draft, keep the tab open. Browser or computer shutdown can interrupt delivery.

Later, choose **Reopen task** in **History** to restore a closed task. An unanswered card returns with the same pictures. For an accepted submission, open the task in **History** or **All tasks**, choose **Return to work**, explain what changed and confirm. History keeps both decisions and links between tasks.

### Coordinate work

In **Now**, use **Write** to send a message or **To the top** to prioritize an available task. Agents get updates when they check in. Shift cannot interrupt a running step or wake a closed chat.

Under **Shared**, check who has the editor and who is waiting. Use **I need it** to request a turn and **Give back** before quitting. Otherwise a turn can stay yours for up to 12 hours. Before taking an abandoned turn, check that the previous user's program has closed.

The hooks recognize common Unreal, Unity, Godot and Blender commands. For another program use `nomera-shift connect --shared "editor=MyEngine"`. A wrapper can hide a launch. Shift cannot close a running editor.

### Read the totals

In **Usage**, group records by task, agent, model, day or week. When a chat supplies no token count, the page shows **Unknown**. Cost estimates require known prices. See [Usage](usage.md) to choose which logs to import and set rates.

Closing a task does not count as acceptance. Closed tasks stay out of first-try and response time calculations. Actual work and recorded usage remain visible.

Check first-try acceptances, average attempts, time waiting for you, time from request to acceptance and total queue time. A work start means an agent took a task. Recorded time can include idle time. Replacing an unanswered submission counts as another submission on the same attempt. Small samples are flagged.

## What Shift checks before you look

Shift can reject damaged files, identical before and after pictures, or an unchanged result you already sent back. To answer a question, an agent can repeat a picture once with a new note.

File times and recorded edits can reveal an outdated picture, for example when an agent edits the same file before and after taking it. Changes inside the editor may go unseen. Inconclusive checks appear on the card.

Shift can flag flat images, different sizes or small changes. It cannot verify the viewpoint or judge the result. It skips pixel comparisons for video, sound and pictures supplied with your requests.

## Rules

When sending work back, choose **Always** beside a note. Edit the wording and choose the project or the named place. For a repeated request Shift may offer **Make it a rule**. You decide. Remove old rules under **Your rules** with **Delete**.

Rules are [directives](directives.md). Agents receive the ones that apply when taking work. A submission can pause until the agent reads an outstanding rule. Shift cannot tell whether the result follows it.

## What an answer proves

The record says where you answered and whether you signed. Agent tools cannot approve work or change rules. A program with your account's access could still act as you.

For stronger proof, run `nomera-shift look key FILE` in your own terminal. Choose a new file outside the project. Keep it and its backup out of agents' reach. From then on, select the file on the page to answer, close, restore, reopen, create a related task, dismiss a suggestion or change a rule. The browser sends the signature and keeps the key local. Projects with a [registered owner](project-owner-setup.md) require the owner's signature.

For simple unsigned cards, `nomera-shift look accept LOOK` and `nomera-shift look return LOOK "what should change"` take effect immediately in your interactive terminal.

`nomera-shift look save review.html` saves waiting cards and media in a new file. Anyone with the file can view it. Answer on the live page.

## For agents

See the [agent guide](agent-guide.md) for commands. Connected clients use `shift_look`. The short commands `look send`, `look doing`, `look answers` and `look suggest` remember your identity by agent name within the project. Give each agent a distinct, consistent name.

| Action | Fields and effect |
| --- | --- |
| `next` | No fields. Take or resume a task. Read feedback and rules. Returned work goes to the agent that sent it. After 30 minutes without a sign of that agent, or when the person moves it to the top, whoever asks next takes it over with all of the feedback. If the request includes `before`, submit just the new result for that task. |
| `submit` | Give `task`, or a `title` for new work. Set `new` to true for separate work while holding a task. Supply `after` and optionally `before`, or use `unseen` to explain how to check a change without pictures. Optional fields include `place`, `build`, `note` and `points`. |
| `send` | Same media and review fields. Starts new work unless you give `task`. Allows an explicitly selected file outside the project. |
| `doing` | Report `text`, optional `task` and `machine` for **Now**. This does not claim work. |
| `suggest` | Send `task` and a short `reason` for closing it. Only the person decides. |
| `answers` | Read replies to your submissions, closures, wishes and rules. Optional `place` filters rules. |
| `list`, `show` | List your waiting cards, set `all` to include answered ones, or give `look` to inspect one submission. |
| `note` | Give `task` and `text`. Set `ask` to true for a question. |
| `rules` | Read standing rules, optionally for a `place`. |
| `turn` | Request `name` with an optional `reason`. Use `done` to release it, `checked` after confirming the prior use ended, or `back` for minutes until this same session returns. |

For a choice, use `variants` with two to four different files, each with a unique `name` and a `file`. Use visual media or sound throughout a set. Leave out `before`, `after`, `unseen` and `points`.

Supported files are PNG, JPEG, WebP, GIF, MP4, WebM, WAV, MP3, OGG, M4A and FLAC, up to 24 MiB each. Use files inside the project or its worktrees for `submit`. If a reply is lost, repeat the same submission. A new result can replace an unanswered one.

Submitting leaves ordinary work waiting for the person. Tasks requiring a file check, deployment or independent review keep those checks.
