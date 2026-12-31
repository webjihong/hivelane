[한국어](ko/GUIDE.md) · **English**

# User guide

## 1. Screen layout

```
┌──────────────┬──────────────────────────────────────┐
│ To-dos     3 │                                      │
│ Lead         │   Center: the selected channel       │
│ Scripts      │   (To-dos/ Lead chat / team channel /│
│ Standing team ＋ │    PRs / Scripts / Settings)         │
│ Task teams   │                                      │
│ ──────────── │                                      │
│ Repositories · PRs │                                      │
│ [OK] CPU Memory                                     │
│ [Tokens] 69% used (resets Thursday)                 │
│ [Auth] Login expires 12/12   [Re-authenticate]      │
└──────────────┴──────────────────────────────────────┘
```

- **Channel dots**: blinking green = working · red = needs your decision / failed / down · yellow circle = paused · dotted = queued · gray = idle. The number next to it is unread replies.
- **Far-left strip**: **AI** (this screen) with your **organizations** right under it (colored squares, ⌘1–9; a green ring means that organization is working) and **Terminal**. See [12. Organizations](#12-organizations-workspaces).
- **Phone**: the first screen is the channel list (pick the organization at the top). The bottom tabs are Chat · PR · Terminal · Scripts · Settings.

### To-dos

One list that follows everything you asked for until it's done. It replaces the old Inbox, and everything the Inbox showed is still here.

| Section | What's in it |
|---|---|
| For you to decide | PM questions, command approvals, team proposals, failures, to-dos that need an answer, and things the Lead or a team **decided on its own** |
| Tabs: To do & in progress / Ready to deploy | What is left, split in two. The first has *Not started*, *Being built* and *Checking*; the second only what waits for the production deploy. The chosen tab stays after a refresh, and ←→ switches it |
| Progress by topic | What's left, one line per topic with the count at each stage and the total. Click a topic to see its to-dos. Topics waiting for your decision come first, then the ones with the most left. To-dos without a topic are under *Other* at the bottom. Topics with nothing in the tab are hidden; the stage counts show only in *To do & in progress* |
| Sending order | Only in *To do & in progress*. Items not sent to a team yet, in the order they will go. Folded |
| News | New replies and new PRs |
| Done | Folded by date. Cancelled items stay, with the reason |

- There are four stages: **Not started** (not sent yet) → **Being built** (sent to a team or in its hands) → **Checking** (the team says it's done and something is left to check) → **Ready to deploy** (checked on dev, only the production deploy left). Only items the Lead has marked are *Ready to deploy*; if it isn't known, the item stays in *Checking*.
- To-dos that need your answer aren't in the total; the topic shows them as "N to decide". Opened topics stay open after a refresh.
- Click a to-do to see your original message, how it's handled, the team's steps and the history. Edit title, Mark done and Cancel are there too.
- **Decided on its own** lists only visible changes, departures from your instruction, anything touching money or data, and rules that will keep applying. *OK* only marks it as read; work continues either way. What you type in *Change* goes to the Lead as a new instruction.
- To change the order, open **Sending order** and drag, or open a to-do and use ↑↓. There is one order across all topics; "Not started · #3 in line" inside a topic is that number. *Send now* sends an item right away.
- **Auto-send**: when a team reports done or is idle, its *Not started* items go out in order, up to 3 from the same area at a time. While a team is working, only urgent items are sent. Nothing is sent while the team has an open question, failed its last job, is paused or is waiting for another team, outside operating hours, or while a server restart is scheduled. Turn it off per organization inside *Sending order* or in Settings › Organizations.
- The second line shows the **current state**: a deploy or restart in progress, why the team is held up, then the latest result in one line. *Not started* and *Needs answer* show why they're waiting. The original reason for not sending right away is in the opened row.
- Tap **What the marks mean** at the top to see what each mark stands for (on a phone too).
- If *Ready to deploy* is wrong, tell the Lead and it will fix it (for example, "#12 still needs checking on dev").
- **On dev** means the PR was merged or the change reached the dev server. **Live** means a watched production deploy succeeded, so it appears only when the Lead set up a watch for that deploy.
- If a team leaves a to-do out of its plan, the plan is sent back once. If it's still missing, the Lead is told.
- Work handed to another organization updates here when that organization replies. Only the result of what you asked for (done, failed or cancelled) comes back; the team's other work is announced by its own Lead.
- In the Lead chat, the small "1 to-do · Being built" label under your message jumps to that item.
- *Messages not turned into to-dos* at the bottom helps you catch an instruction that was missed.
- Permanently deleting a chat message also deletes the text of the to-dos that came from it.

## 2. Handing work to the Lead

In the Lead channel, give instructions the way you'd normally talk.

> In the my-app repository, fix the show-password button on the login screen. Include tests.

1. The Lead refines the task and posts a **team proposal card** (project, kind of work, roles, models, budget).
2. Edit the card or **approve** it as is; the team is created and goes into the queue. (Auto-approval can be turned on in Settings.)
3. The engine checks resources and starts the team. The team works in a worktree dedicated to the task (branch `hivelane/<task id>`).
4. When it's done, the PM reports and you get a notification. Changed files and summaries are kept in the team details.

You can also ask the Lead for things like these:

| What you say | What the Lead does |
| --- | --- |
| "Who changed what in payments yesterday?" | Answers by searching the records |
| "Pause the app team" / "Do that one first" | Pause, resume, priority |
| "Why is my Mac slow?" | Diagnoses who's using CPU and memory |
| "Clean up git" | Shows unused worktrees and local branches split into Removable / Needs review / Kept → "Delete the removable ones" |
| "Learn this" / "Remember this" / "Forget that" | The Lead remembers procedures and facts (view and edit them under "What the Lead has learned"). The number on the button counts only the current organization; notes every Lead reads are shown separately as "Shared n" |
| "Create a check team" | Creates a standing team |

**How the Lead picks a team.** It looks at the *kind of work* and picks roles from the role list (Settings › Team templates › Roles).

| Kind of work | Default team |
| --- | --- |
| UI change, small change, edit to an existing feature | One developer |
| Large change, new feature | One developer, then one independent read-only review before reporting |
| Risky area: production, payments, DB migrations, infrastructure, security | PM + developer + QA; at least one verifying role is required |

A larger team needs a specific reason, shown on the card. If you name the members yourself, that wins. Several developers are used only when the work splits into parts that don't touch the same files; separate features become separate one-person teams.

You can change the kind of work and the members on the card. If a one-person job turns out bigger, the team asks for more members and the same session carries on as the PM.

**Attachments:** besides images you can attach documents — PDF, text and Markdown, CSV, JSON, code files and Office files (docx, xlsx, pptx, a text copy is extracted) — with the clip button, by dropping or pasting (images 10 MB, documents 20 MB). The Lead and teams open them directly.

**While the Lead thinks** the bubble shows elapsed time, what the Lead says it is doing and how long is left, the current step and its recent actions. **↩** on any message (or **Ask about this part** after selecting text) quotes it in your next message, in the Lead chat and in team channels. **🗑** deletes messages for good: this one, from here down, or several. It also removes them from search, summaries and the AI's session memory, and can't be undone.

**Messages sent while the Lead is working** wait in a **queue** shown above the input (🕒 *Waiting n*). For each one: **＋ Add to current work** (⌘Enter when sending; it reaches the Lead at its next tool step), **⏸ First** (⇧⌘Enter; the current turn stops, this one is handled, then the stopped work resumes by itself — *Don't resume* cancels that), back to *In order*, **✎ Edit** and **✕ Cancel** while it waits, and drag to reorder. The queue survives a server restart.

**Watches.** For long waits — a GitHub Actions run, PR checks, an ECS deploy or a long terminal command — the Lead registers a **watch** and ends its turn, so you can keep talking. Watches are checked every 30 seconds (time limit 120 minutes by default) and the Lead gets the result (failed job, last log lines) when they finish. They are listed above the input (👁) and can be cancelled there.

**Background tasks.** When the Lead leaves a command running (a test, a build, a local server), its answer still arrives at once and the status changes to *Answered · N background tasks running*.
- Each task shows its description, command (secrets masked) and running time. The button next to it stops only that task and its child processes.
- When a test or build finishes, the Lead picks up the result and continues by itself. You can send messages in the meantime.
- A task that runs longer than 30 minutes gets one reminder. Nothing is stopped automatically, except when the server stops, the team ends or is cleaned up, or the session has to be reopened because its tools or model changed.
- Teams wait for the results they need before reporting. Your instructions reach them while they wait, and their tasks show in the team channel.

<img src="images/en/background.png" alt="Answered, 2 background tasks running, in the Lead chat" width="800" />

**Waiting for another team.** Tell the Lead "start this after team A is done" or "after A's PR is merged". The team waits without using tokens, then starts with that team's result. If the other team fails, or two teams would wait for each other, the Lead is told. You can release the wait in the team channel.

**Ending a team on your condition.** Tell the Lead when a team should end ("end it once the tests pass") and the Lead records it with your words. The team channel shows *🏁 Auto-finish on completion: …* with **Cancel**. When the team reports done, the Lead checks the report against the condition and ends the team.

## 3. Team channels

- Your instructions appear on the right, the PM and Lead on the left. Hand-offs and reports exchanged between team members are collapsed into a single line.
- **PM questions and command approval requests** appear as cards above the input box. Click a button or answer in your own words and the team gets back to work right away.
- Instructions you send while the team is working are applied at the next step. **Cancel run** interrupts what it's doing right now.
- Buttons at the top: Pause / Resume / Restart, PRs from this team, **Team details** (to-dos, changed files, decision log, per-member activity stream, standing brief, environment).

### Changing a team's members

Ask the Lead, or use **Members** in Team details on the Mac. This works for task teams and standing teams.
- The conversation, work folder, branch and remaining members carry on. Before you save, you see who is added, removed and kept.
- If the team is working, the change is scheduled for a safe moment (a task team: between PM turns; a standing team: when it goes idle). You can cancel it until then.

### Standing teams

Create one with "**Standing team ＋**" in the channel list. Enter a name, project, template and standing brief, plus an optional check command and check interval.
If the check command fails (exit code ≠ 0), the team wakes up and looks at the output. Otherwise it uses no tokens.

**Changing the members (roles and headcount)**
- On the Mac, go to Settings › Standing teams › Edit › **Members** to add or remove roles and change headcount. You see what is added, removed and kept before saving. You can also just tell the Lead, e.g. "add a security reviewer to the ops team".
- The team, the PM conversation, the work folder, the branch and the remaining members' conversations all carry on. A removed member's conversation ends, but its records stay in Team details. The PM learns about the new line-up with its next instruction.
- If the team is working, the change is **scheduled** and applied when it goes idle. You can cancel it until then.
- Two or more members need a PM, and if the standing brief covers a risky area (production, payments, DB migrations, infrastructure, security) at least one verifying role must stay.
- The member limit is 5 by default (including the PM). Raise it to at most 12 on the Mac under Settings › Team templates › Roles › **Member limit**.
- Changing the **template** or **project** is different: that starts the members' conversations over.

**Environment**
- `Isolated` (default): reads only the repository's rules and uses only the tools for its role.
- `My environment`: uses your own global Claude Code settings, plugins, skills and MCP servers as is. Production commands show an approval card before they run; approving runs just that one command, once.

### Cleaning up worktrees and branches

When there are worktrees or local branches to clean up, a **Clean up worktrees & branches N** button appears next to "Finished teams" in the channel list (registered repositories are scanned every 10 minutes).
To clean up just one finished team, click **Clean up worktree** at the top of its team channel, to the left of "Team details" (the branch is kept · if there are uncommitted changes, it lists the files and asks once more).
Clicking the button shows a list per repository split into **Removable** (pre-checked) · **Needs review** (checking these discards uncommitted changes and commits that exist nowhere else) · **Kept** (in use, used in the last 12 hours, or the base branch; never deleted), and only what you select is deleted. Deleting only works on the Mac. Asking the Lead to "clean up git" uses the same rules.

### Finished teams · cleanup log

- **End task team**: when a task team reports done it no longer ends by itself. An **End task team** button appears in the Lead chat and the team channel; press it after checking the result to move the team to finished teams. If there is more to do, just give the next instruction. You can also tell the Lead to end it.
- **Back to task teams**: on the finished-teams page or a finished team's channel, **Back to task teams** reopens it in the same PM conversation. If its worktree was cleaned up, it is recreated from the kept branch and the kept changes are restored.
- **Lead and PRs**: when you ask, the Lead can create, merge and edit GitHub PRs on any branch (repository/release operations and git push stay blocked).

- Expanding "Finished teams" in the channel list shows the 20 most recent, and **View all** at the bottom takes you to the full finished-teams page (`#finished`). There you can search, filter by status (Done, Failed, Archived) and by repository, and load 50 more at a time. Teams that were archived after their worktree was cleaned up can also be opened here.
- The **Cleanup log** tab (`#finished/log`) shows, newest first, the worktrees and branches deleted from the UI, by the Lead, with team buttons, or automatically.
- Right before deleting a worktree, its changes (committed + uncommitted + new files) are saved to `~/.hivelane/archive/*.patch`. For branches that had unique commits, a commit patch and a restore command (`git branch <name> <sha>`) are saved. You can view them with **View changes** in the cleanup log or the file diff in team details, and the Lead can read them too. To restore, run `git apply <patch>` in the repository.
- **Auto-cleanup**: worktrees of task teams that finished more than 7 days ago (Settings › Lead & engine › Auto-clean finished team worktrees; 0 turns it off) are saved as patches and deleted. Branches are kept, and locked worktrees or ones with a program running inside are skipped.
- The UI only loads working teams and recently finished ones (within 7 days or the latest 20), so it stays fast even with hundreds of finished teams.

## 4. PRs

For each registered repository, open PRs and recently merged/closed PRs are fetched with `gh pr list` every 2 minutes.
Click a PR to expand its checks (with log links), reviews and mergeability, then pick a merge method (Merge commit, Squash, Rebase) and merge. This works from your phone, too. If protection rules or conflicts get in the way, GitHub refuses and the reason is shown.

The **repository** lines at the bottom of the sidebar run `git fetch` every 5 minutes to show ahead/behind counts and the number of uncommitted files; if you're behind, a **Pull** button appears.

## 5. Script buttons

Turn terminal commands you use often into buttons and run them from your Mac or phone.

1. **Scripts › Add** (on the Mac): project, name, command, working folder. "Pick from package.json scripts" lets you choose an `npm run …` directly.
2. For risky commands like production deploys or databases, turn on **Confirm before running** (it's turned on automatically if the name contains prod, deploy, db:, etc.).
3. When it runs, the output streams in real time, and the exit code and the last 10 runs are kept. It's stopped after 1 hour. `sudo` and `rm -rf /` are blocked.

## 6. Sidebar status lines

| Line | Contents |
| --- | --- |
| OK / Busy / Overloaded · CPU · Memory | The zone the Lead engine sees. Click to see who's using your Mac (Claude Code sessions, apps, each Hivelane team) |
| Tokens | Usage against your Claude plan limit and when it resets. Refreshed every 5 minutes (a lookup that uses no tokens) |
| Auth | When your Claude login expires (re-authenticating before then extends it). **Re-authenticate** runs the same login as `claude auth login` from the UI (open the link → log in → if a code appears, paste it) |

## 7. Settings

| Section | Contents |
| --- | --- |
| General | **Cost display**: show API-equivalent amounts ($) on screens and in reports. Decided once on first start (on if any account uses an API key, off if all are subscription logins), then your choice. When off, AI time, tokens and usage gauges still show, and budgets still apply |
| Display | Language (한국어 / English · by default the language chosen on the Mac app's setup screen), 11 themes (Default + 10 presets) and text size per area (left list, page, chat, input box) · all saved on this device only |
| Lead & engine | AI reply & notification language (한국어 / English · the language the Lead and teams answer in and that notifications and system messages use, separate from the screen language; by default the language chosen on the Mac app's setup screen (English if none)), Lead model, auto-approve team plans, default task budget, context limit, auto-clean finished team worktrees (7 days by default) · yellow/red zone thresholds, number of concurrent teams, heavy command slots |
| AI accounts | Organized in tabs ("Default & switching" · one tab per account · "+ Add account") · connect several Claude accounts (each keeps its own login · Log in button → approve in the browser) · add Codex (ChatGPT / OpenAI) accounts too (device code login or API key · "This Mac's Codex" uses ~/.codex) · once you add your own Claude account, "This Mac's default account" (~/.claude, the same login as Claude Code in the terminal) is hidden · plan usage per account (5-hour and weekly for Codex) · usage-based switching keeps the accounts you picked and only borrows the next account while one is over the threshold · choose the default account and the Lead account · when an account changes, the conversation file is moved to the new account so the same conversation continues (a new conversation from a summary only if the file can't be found) |
| Projects | Repository (choose in Finder · "Initialize git here" if it isn't a git repository · if there's no remote, "Connect remote" creates a new one on GitHub or links an existing URL), base branch, packages in team worktrees (link node_modules, install fresh, or none), dependency mode, default template, git permissions, protected branches, blocked/heavy commands |
| Standing teams | Create and shut down |
| Notifications | Reminder interval for unread replies, team alerts for Lead-assigned work (off by default), fallback alert minutes (5 by default), hold phone notifications while you use the Mac (on by default · away after 2 minutes · held for 3 minutes), Slack webhook, web push |
| Connections | External services (MCP) as tools: GitHub (token), Notion and Make (sign in), Slack (register an app, then sign in · step-by-step guide), your own MCP URL · tokens stay in the Mac Keychain · test connection · turn each one on per organization and pick the account · allowed / auto-approved items · Browser per organization · **claude.ai account connections**: the connections on each AI account's claude.ai sign-in (and claude-artifacts), turned on one by one per organization |
| Remote access | Owner Tailscale account · setup and troubleshooting: [13. Remote access](#13-remote-access-phone--tailscale) |
| Search | Used when the Lead looks up past records (team conversations, summaries, changed files, what it has learned, Lead conversations). Records are indexed automatically as they're created, and records missing vectors are filled in every 10 minutes. Shows index status (vector count, model, last indexed, errors). Vector search (Ollama or Voyage), otherwise full-text search only. Ollama can be installed (brew), started and its model downloaded with buttons in Settings › Search; Hivelane starts it when it starts and stops it when it stops (Homebrew itself needs your admin password, so install it yourself in a terminal) |
| Storage | What takes up how much space in the DB (activity logs, indexes, conversations, etc.), folder sizes (worktrees, patches, logs, images) and Ollama model size, DB compaction |
| Backup | Conversations, summaries, activity logs, settings and uploaded images in a single file (tar.gz) · automatic backup (off / every few hours (30 min, 1, 2, 3, 6, 12 hours) / daily / weekly · day and time; if missed, runs as soon as the Mac wakes; skipped if nothing changed) · keep the latest N · destinations: a folder on this Mac · Synology NAS (a folder connected in Finder, or WebDAV) · AWS S3 (including compatible services), several at once · passwords and secret keys are stored in the macOS Keychain · "Browse" shows that point in time's team conversations, summaries, activity logs and Lead conversations read-only · "Restore" first backs up the current state, then restarts the server and swaps it in (settings live in ~/.hivelane/backup.json, so they stay the same after a restore) · by default cleanup patches and the semantic search index are left out (turn on "Also back up cleanup patches" — code only — or untick "Leave out the semantic search index"; the index is rebuilt after a restore) · rules for what worktree cleanup patches leave out (size, extensions, folders) · uploads stream at any size |
| Shortcuts | Every action (general, AI, terminal, each snippet and script) with search, Change, clash warnings and reset · run panel options (fold after success, position/size reset) · in the Mac app: what a successful run does to the run panel window and whether floating terminal windows reopen · saved on this device |
| Team templates | **Roles**: the list the Lead builds teams from (access level, model, run mode, instructions, verifying or not) and the member limit · **Templates**: a set of roles (name, model, account, run mode, tools, instructions) · an empty account means the default account; members called through the Agent tool use the PM's account · Codex accounts can only be picked for "Separate session" members (read tools → read-only sandbox, verify/write → write access to the worktree only · network off · model is the Codex default) |

**Your phone stays quiet while you use the Mac** (you can turn this off in Settings › Notifications).

| Situation | Mac | Phone |
|---|---|---|
| Using the Mac (keyboard or mouse input in any app within 2 minutes) | At once | Only what you have not seen after 3 minutes |
| Mac locked or asleep, or no input for over 2 minutes | At once | At once |
| Using Hivelane on the phone | Not sent | At once |

Opening the conversation, answering the card or clicking the notification counts as seen. If several pile up, they arrive as one notification, "N notifications you have not seen", with questions and approvals first. If you step away or lock the screen while something is held, it is sent right away. Nothing is held when the Mac's state is unknown or the Mac cannot show notifications (app closed, permission off). Notifications already on the phone are cleared once seen, the next time you open Hivelane there or another notification arrives. Only the idle time and lock state are read on the Mac, never what you type. Slack always gets notifications at once.

**Who notifies — whoever gave the instruction.** Each event produces one notification (Slack, push and on-screen alike). Work the Lead assigned to a team (`send_to_team`, an approved proposal): when it's done or answered, only the Lead notifies you, with its conclusion and a link to the team; the team itself stays quiet (the result is still in the team channel with an unread mark). If the Lead hasn't passed it on within the fallback time (5 minutes by default), the team alert is sent instead, so nothing is ever left unannounced. Work you gave a team directly in its channel: only the team notifies. Things only you can answer (command approval, temporary permissions, budget cap): the team notifies with a link straight to that card, and the Lead doesn't repeat it. Failures, pauses and resource problems: only the Lead notifies. If instructions are mixed, whoever gave the last one decides. A reply to a request from another organization is announced only by that organization's Lead. Turn on **Team alerts for Lead-assigned work** in Settings › Notifications to also get the team alert.

**Progress and AI-time estimates.** When a team plans its work (`set_plan`), the PM gives each step an estimate in *AI minutes*, never human work-days, and the plan shows as "AI work ~N min (est. $N) + waiting for you". Hivelane records how long each job really took and what it cost, and shows the PM similar past jobs from the same organization as the basis for its estimate. Jobs estimated at 10 AI minutes or more (or running longer than 10 minutes) get a progress bar. The bar fills by finished steps weighted by their estimates, creeps forward inside the current step (stopping at 90% of that step), never goes backwards and only reaches 100% when the team reports. It pauses and changes color while the team waits for you, is paused or queued. The team channel shows one large bar with the step list (tap to expand). The Lead screen shows a foldable **In progress N** strip above the input, with teams waiting for you listed first. Tap a row to open that team. The sidebar shows a thin bar under each team, and the overview shows each organization's furthest-behind team.

<img src="images/en/progress.png" alt="In progress strip in the Lead chat" width="800" />

**Connections and the browser.** Hivelane gives sessions only the connections you set up; claude.ai account connections are off unless you turn one on for an organization (Settings › Connections › *claude.ai account connections*; each uses the claude.ai sign-in of that organization's AI account, and ⚠ shows when the account lacks it), and "My environment" teams use your own Claude Code MCP servers only if the organization allows it. Turn a connection on per organization and choose its account (one account per service per organization). Each template role gets None, Read only or Write allowed (default: the PM can write in one-person teams, otherwise read). Reading is immediate. An ordinary write asks once and is automatic after that. Risky actions (merge, deploy, delete, payments, running scenarios or scripts) ask every time, unless you choose **Auto-approve this item** on the card; you can revert that in Settings › Connections. The Lead reads freely but asks for every write. Approval cards offer **Once · For this task · Always for this tool · Always for this connection (risky items excluded) · Refuse · Always refuse this tool**, and pending cards can be allowed together. Sessions reach services through Hivelane on the Mac, which adds the current Keychain token to every request, so signing in again reaches running sessions at once. The browser runs on the Mac, one per organization. The default is a dedicated browser with its own profile, so sign-ins never mix across organizations; you can instead attach to your own Chrome through the Playwright extension. Pages are read freely. Sending, saving, submitting, paying and deleting show an approval card with a screenshot of the current screen. The AI never types passwords: when a site needs a sign-in, two-step verification or a CAPTCHA, the page the team or the Lead was on comes up on the Mac by itself, without taking your keystrokes from the app you are in. Answer the question card when you finish (for the Lead, press **Done**); if the address shows it is done, work continues without an answer. If you closed the window or want to do it later, press **Open window** on the card. From a phone, that only puts the window up on the Mac. Meanwhile the AI does not touch that tab, and other teams work in new tabs. To sign in ahead of time, use Settings › Connections › Browser › **Open on the Mac to sign in**. The window stays open after a turn ends, so you can take your time and the next turn continues in the same window. An unused window closes after 1 hour; while a team or the Lead waits for you to sign in or answer, it stays up to 12 hours (both can be changed there). You can close it yourself at any time. With **Hide window** on, the window stays out of sight, comes up only when something needs you, and hides again afterwards. Chrome keeps running while hidden, so sign-ins, tabs and half-typed input stay as they were; a second Chrome icon shows in the Dock while it runs. Restarting the server closes the window, and **Open window** opens that address again. Scripts that only read the page do not ask, once Chrome confirms they have no side effects. For a site that asks too often, choose **Allow everything on this site** on the card, or add it under Settings › Connections › Browser › **Sites allowed without asking**: clicks, saves, deletes and scripts there no longer ask. Only the exact site name counts (including the port for localhost), judged by the real address at that moment. Payments still ask unless you turn on **Payments too** for that site, and uploads always ask. Blocked sites and *Always refuse* come first. You can list allowed and blocked sites, and teams take turns in the browser.

<img src="images/en/connections.png" alt="Settings › Connections" width="800" />

### Restarting the server from your Mac or phone

New code or a new version takes effect after the server restarts. Press **Restart…** in the yellow banner at the top, or **Restart server…** at the bottom of Settings. It also works from your phone (remote owner account). Only requests pressed on a screen a person is using are accepted; the Lead and teams cannot restart the server.

| Choice | What it does |
|---|---|
| **Restart when idle** (default) | Restarts by itself once no team, Lead turn, background task, run panel command, terminal without tmux, or AI account sign-in is in progress. You see what it is waiting for and can cancel. |
| **Hold new turns and wait** | For when there is never an idle moment after scheduling. Current turns finish; new instructions are kept and handled after the restart. If they are not done within 30 minutes, work resumes and only the schedule stays. |
| **Restart now** | Lists what will be interrupted and asks once more. |

The **confirmation screen** shows the current commit and the commit after the restart, what changes, and whether the database structure changes.

**Checks before restart.** If any of them fails, the server does not restart and you see why.
- The new code is actually started with a copy of the database on another port. This trial server does not wake teams, and it cannot make outgoing connections or write outside its own folder.
- It also checks that the screen build matches the server code, free disk space (database size + 1 GB), the executable, and that there is a build to go back to.

**If the new server does not start, it goes back to the previous build by itself.**
- Each time the server starts, the running code, screen and packages are cloned to `~/.hivelane/fallback` (the last 2). A build is used for going back only after it has run for a minute without trouble.
- A watcher process, separate from the server, watches the new server. It rolls back if the server does not respond normally within 90 seconds, keeps crashing, or stops responding within 45 seconds after starting.
- Until it is confirmed healthy, the new server does not wake teams or accept changes.
- If the database structure changes, it is backed up right before to `~/.hivelane/backups/pre-restart-*.db`. A rollback restores that backup, so **records from while the new server was up are lost** (usually seconds, a few minutes at most). That database stays in `~/.hivelane/failed-restart-*`. If the structure is unchanged, the database is left alone and nothing is lost.
- To avoid loops, it restarts at most 5 times an hour. After two rollbacks with the same code, it is blocked until you get a new commit.

When it is done you see "Reconnected · commit" and get a notification (success, rolled back, or failed), and teams continue. Who restarted, when and from where is kept under **Past restarts** on the confirmation screen.

**Limits**
- This only applies what is already on the Mac. Get code (`git pull`) and build the screen (`npm run build`) on your Mac.
- It works only when the server runs as an always-on service (`npm run service:install` or the Mac app).
- The first restart that brings in this feature has to be done on your Mac.
- It cannot roll back if the Mac shuts down while watching, or if Homebrew removes the node the server was using.

## 8. AI accounts and models

Hivelane decides **who (which account) works with which model** per team and per role, and keeps work going when an account hits its limit.

### Connecting accounts (Settings › AI accounts)

| Type | How to connect | Where it can be used |
| --- | --- | --- |
| Claude | "+ Add account" › Claude › "Log in" → approve in the browser (if a code appears, paste it) | Lead · PM · all team members |
| Codex (OpenAI) | "+ Add account" › Codex › "Log in" → open the link and enter the one-time code shown, or use an OpenAI API key | "Separate session" members that a PM delegates work to |

- Each account keeps its own login (`~/.hivelane/accounts/…`). You can connect work and personal accounts side by side.
- Each account tab shows **plan usage** (5-hour and weekly %) and when it resets.
- Once you add your own Claude account, "This Mac's default account" (the same login as Claude Code in the terminal) is hidden. Switching accounts with `/login` in the terminal doesn't change the team accounts.

### Who uses which account and model

| Who | Where it's set | Model | Account |
| --- | --- | --- | --- |
| Lead | Settings › Lead & engine (model), Settings › AI accounts (Lead account) | Opus/Sonnet/Haiku | Lead account (default account if empty) |
| A team's PM | The `pm` role in the team template | Per role | Per role (default account if empty) |
| Separate session members | A role in the team template (run mode "Separate session") | Per role | Per role · **Codex accounts allowed** |
| Subagent members | A role in the team template (run mode "Subagent") | Per role | Same account as the PM |

For example, you can mix within a single team: "PM on Opus with the work account, developer on Sonnet with the personal account, reviews by Codex". When the Lead proposes a team it follows the template's setup, and you can change it on the proposal card.

### When a limit is reached: usage-based switching and continuing conversations

1. In Settings › AI accounts › "Default & switching", choose the mode (Off · Notify, switch with one click · Switch automatically), the threshold (e.g. 90%) and the switch order.
2. When an account's usage goes over the threshold, **your settings stay as they are**; only the places that were using that account borrow the next account in order (logged in, below the threshold, and of the same kind). It shows as "Borrowing".
3. When the limit resets and the original account drops below the threshold, it switches back automatically.
4. Even when the account changes, **the ongoing conversation (session) continues as is.** The conversation file is moved over to the new account, so members don't need to be briefed again from scratch (only if the file can't be found do they start over with a handed-over summary).

Switching only happens between Claude accounts, or between Codex accounts. Creating several subscriptions as the same person to get around limits may violate the services' terms, so connect accounts that are genuinely different, such as work and personal.

### When a login expires or is lost

- **Before it expires:** for accounts in use (default, Lead, roles, switch order) you get one notification **7 days and one 1 day before** the login ends, on the Mac and the phone. Tap it to open that account. Logging in again starts over with the new date. The account page and the sidebar "Auth" line show it too. Accounts whose expiry is unknown are not announced.
- **When the login is lost:** no new work starts on that account. If switching is "automatic" and another account is available, work continues there at once; otherwise the team rests as **"Waiting for login"**. You get **one notification per account**, not per team.
- **After you log in again,** the interrupted work and any instructions or messages kept in the meantime continue (they survive a server restart). Task teams start as the Mac has room, standing teams one at a time. If you log in to a different account, Hivelane tells you which account is blocked.
- Network and server errors are not treated as a lost login; they are retried as before.

## 9. Safety rails

- Teams can't write outside their own worktree (temporary folders are allowed). For shell commands, only real write targets count: redirections, and the target paths of commands such as `cp`, `mv`, `tee` and `sed -i`. If a team really needs it, it asks for approval, and once a person approves, that one command runs once. Files that a `node` or `python` script opens by itself can't be seen by this check.
- By default, commits, pushes, reset, rebase, worktree operations, production DB/deploy commands and sudo are blocked (adjustable per project). **Merging is done by a human.**
- You can set a cost cap per task; when it's exceeded, a human is asked.
- Remote access is allowed only for the owner account. Settings can only be changed on the Mac, except AI account login, choice and switching order, and turning super permission on or off.
- Changes, approvals and terminal input are accepted only from a screen a person is using: the Hivelane app, your everyday browser, or another device over Tailscale. If you see *Blocked: this did not come from a Hivelane screen*, open Hivelane in the app or a normal browser. On the Mac itself use `http://127.0.0.1:4310`, not the Tailscale address.
- **Lead terminal commands (`terminal_run`)** always go through a card unless you allowed that terminal: *Run once* · *Allow everything in this terminal for this task (except risky)* · *Always allow this terminal (except risky commands)* · *Refuse*. Allowances are per organization and per terminal (local folder or SSH host). Risky commands (rm -rf, DB drop/truncate, reboot, kill -9, service restarts, force push, reset --hard, `>` overwrites, production deploys, recursive chmod/chown…) ask every time. Production SSH servers have no *Always* button unless you turn on *Allow "Always allow" for production-server terminals* for the organization in Settings › Connections. Auto-allowed runs still post one line in the Lead chat and are logged; revoke allowances in Settings › Connections › *Allowed / auto-approved items*. **Allow all N** skips risky terminal cards.
- The Lead's deleting actions (git cleanup, shutting down standing teams, etc.) only run in a turn responding to a message you sent. Worktrees and branches that another Claude session might be using are left alone.

## 10. Terminal

The icon strip on the far left switches between **AI** (Lead, teams, everything above) and **Terminal**.

- **Groups:** click **+** at the top of the terminal list, give the group a name and a start folder (pick one of your projects or type a path). Every terminal you open in that group starts in that folder. Edit or delete a group with **⋯**.
- **Terminals:** **+** next to a group opens another terminal. Click the name at the top to rename it, **×** in the list to close it.
- **Rename:** double-click a group or terminal name (or use ✎ in the list, or double-click a tab).
- **Saved terminals and Run group:** in a group's **⋯** you can list saved terminals — a name, an optional subfolder and a start command (e.g. `api` · `api` · `npm run dev`). **Add open terminals** fills the list from what is open now. **▶** next to the group opens them all and runs each start command; ones that are already running are skipped.
- **Tabs and layout:** every terminal of the group is a tab at the top. Click a tab to show it in the current pane. To split the screen, drag **another** tab (or a pane's header) onto a pane — drop on its left, right, top or bottom edge to dock it there, or in the middle to swap. The tab that is already the only pane on screen has nowhere to go, so dragging it does nothing. While dragging, the target area is highlighted with its label. The split buttons open a new terminal to the right or below, and **×** on a pane removes it from the layout (the terminal keeps running). The layout is saved per group and per device.
- **SSH servers and tunnels:** a saved terminal can be **Local**, **SSH** (`user@host:22` or a `~/.ssh/config` alias, optional key file and a command to run after login) or **Tunnel** (port forwarding: `L 5432:localhost:5432`, `R 8080:localhost:3000`, `D 1080`). **Import ~/.ssh/config** adds your hosts. Connections use your Mac's `ssh`; keys stay in `~/.ssh`/ssh-agent and passwords are never stored. One login per server is shared, so the file panel and AI checks reuse it.
- **Snippets (⌘ Snippets):** save commands per group or for all groups and click to insert them — run immediately or just type. Wrap a part in braces (e.g. `tail -f logs/{file}.log`) to be asked for it.
- **Broadcast:** with several panes on screen, **Broadcast** sends every key to all visible panes (highlighted in gold).
- **Find and save output:** ⌘F (or 🔍) searches the pane's output; ⤓ saves it as a .txt file.
- **Files (SSH):** 📁 opens the server's files next to the terminal — browse, click a name to download, upload with the button or by dropping files (no overwriting; up to 50 MB).
- **Ask the Lead about your servers:** the Lead can list your terminals, read their output and run **read-only** checks on an SSH server or local folder (uptime, df, free, systemctl status, journalctl, docker ps/logs, kubectl get/logs, tail…).
- **The Lead runs commands with your OK:** for commands that change things, the Lead asks with a card (terminal, server, full command, reason — see [Safety rails](#9-safety-rails)). Once allowed, it types the command into that terminal, waits for the exit code and reads the output; you see it all on screen. Pagers are turned off for that command only, and it stops and tells you if a password, a y/n prompt or a pager is waiting for you. It never runs while you are typing in that terminal. A long command can run *detached*: the Lead gets the result as a watch event. If you'd rather run it yourself, the Lead can just type it in for you to press Enter.
- **Dashboard:** **Dashboard** at the top of the terminal list (shown when no terminal is open) works like an SSH client home screen:
  - **Quick connect:** type in the bar at the top to find a saved host, or type `user@host` and press Enter to connect right away without saving.
  - **Hosts:** group cards (click to filter, ▶ run, + terminal, ✎ edit) and a card per SSH host — click to connect; on hover: edit, files 📁 and **Ask the Lead to check** (the Lead runs read-only checks and reports). **+ New host** opens a side panel like an SSH client: address, name and group, SSH port, username and a key (pick one from `~/.ssh`, import a .pem or type a path — pasting `user@host:port` into the address fills the fields). Passwords are never saved; an optional command runs after login. **+ New group** creates a group. Switch between cards and a list, sort by name or recently used. Running terminals are shown as chips at the top.
  - **Keys:** the keys in `~/.ssh` with type, fingerprint, permissions (⚠ with a one-click fix if others can read the key), whether ssh-agent has them (**Add**), and which saved servers use them. **Import key** saves a .pem into `~/.ssh` with 0600 (never overwrites). Keys are never deleted from Hivelane.
  - **Port forwarding:** every saved tunnel with an on/off switch — on opens the tunnel, off disconnects it. **+ New tunnel** picks the type (Local / Remote / SOCKS), ports and the host to go through.
  - **Snippets:** edit all snippets in one table (name, command, which group, run immediately) and **Save**.
- **Copying from a terminal:**
  - **Drag** to select. It is copied right away and *Copied to clipboard* appears.
  - **Double-click** to copy a word.
  - **⌥ (Option) + drag** selects on screen without going through tmux; then **⌘C** copies it too.
  - **Right-click** copies the selection, or pastes from the clipboard when nothing is selected.
  - The mouse wheel still scrolls back through output.
- **Float a terminal:** ⧉ next to a terminal in the list (or ⇧⌘P) floats it so it stays visible and typeable on any screen — the same session, not a new shell. Drag the header to move it, any edge or corner to resize; each terminal remembers its place. In the **Mac app** it is a separate window you can put anywhere, even on another monitor; it stays above Hivelane by default, 📌 keeps it above all apps, and windows that were open reopen in the same place when the app starts again. ⇲ puts it back into the terminal screen; × closes only the window. In a browser it floats inside the page.
- **Run panel:** running a snippet or script with its shortcut shows a card over the current screen — status (running / waiting for a heavy-command slot / ✓ / ✕ with exit code and the last error line), live colored output, ■ stop, ⤢ enlarge, 📋 copy, >_ open in terminal, ↻ run again. Successes fold into a chip after a few seconds; failures stay open and notify you. Drag the header to move, edges and corners to resize. **Recent runs** (⇧⌘R) reopens past output. Commands that wait for input (vim, an ssh login, a REPL…) or items set to *Run in terminal* open in a terminal tab instead. In the Mac app the run panel is one window with a tab per run.
- **Shortcuts:** Settings › **Shortcuts** lists every action (general, AI, terminal, each snippet and script) with search, **Change**, clash warnings and reset; ⌘/ (or ?) shows them. In text boxes and terminals only ⌘ combinations act as shortcuts; Ctrl combinations always go to the shell.
<img src="images/en/run-panel.png" alt="Run panel" width="800" />

- **They keep running:** terminals live in the server, so closing the window or switching to AI doesn't stop them — open them again and the output is still there.
- **Server restarts:** if [tmux](https://github.com/tmux/tmux) is installed (`brew install tmux`), terminals run in Hivelane's own tmux sessions and survive server restarts and updates. Without tmux they stop when the server restarts, and automatic update restarts wait until you close them.
- **Phone:** the phone (Tailscale) can use terminals too, but only for the registered owner account.

## 11. Image generation (Codex)

<img src="images/en/image-gen.png" alt="Settings › Image generation (Codex)" width="900" />

Teams can create images (icons, sprites, concept art…) with the **image_generate** tool. The drawing is done by **Codex on this Mac, signed in with your ChatGPT subscription** — no API key.

- **Turn it on:** Settings › **Image generation (Codex)** › *Enable image generation*. Choose who may use it (all teams, or selected projects and teams), a **daily limit** (all teams combined), a **per-call limit** and a **time limit**. The codex path is detected automatically (`/opt/homebrew/bin/codex` or the one inside the ChatGPT app); you can set it by hand. Teams get the tool from their next turn.
- **What teams send:** `prompt`, `out_dir` (a path inside the team's work folder, e.g. `Assets/Art/Inbox/icon_ore`), and optionally `filename`, `size` (`1024x1024`, `1024x1536`, `1536x1024`), `n`, `background` (`transparent`/`opaque`) and up to 4 `reference_images` from the work folder to keep a series consistent.
- **What they get back:** the saved paths with size, whether the PNG is transparent, and how long it took — or a plain reason when it fails (usage limit reached, `codex login` needed, daily limit, path outside the work folder…). Existing files are never overwritten (`-2`, `-3` are added).
- **Safety:** files are written only inside the team's work folder; Codex runs read-only in an empty temporary folder and is told to only generate images. One request runs at a time; others wait in line.
- **Records:** every call is logged (team, who, prompt, files, time, success). See them on the team's page (**Image generation** panel) and in Settings with today's count.
- **Limits:** about 30 seconds to 2 minutes per image; usage counts against your ChatGPT plan; the requested size is a hint (e.g. 1254×1254 for 1024×1024); consistency across a series depends on reference images and precise prompts.

## 12. Organizations (workspaces)

<img src="images/en/orgs.png" alt="Organization switcher and Overview" width="900" />

Split unrelated work — e.g. a company platform and a game — into **organizations**. Each organization has its own **Lead** (conversation, session, brief), **standing and task teams**, **projects**, **proposals** and **Lead memory**; searches, timelines and change history default to that organization. The resource engine, AI accounts, notification channels, terminals and shared tools (image generation) stay common.

- **Switch:** the colored squares at the top of the far-left strip (⌘1–9). On a phone, use the organization picker at the top of the list. **▦ Overview** shows each organization's working and active teams, questions waiting for you, CPU/memory and total cost — never their content — and ends with a **+ Create organization** card. A link to another organization's team (e.g. from a notification) switches automatically.
- **Split for the first time:** Settings › **Organizations** › *Split into organizations*. Check the draft (organizations, project → organization, unassigned teams/proposals, Lead memory: an organization or **Shared**), then **Back up and split**. Nothing changes before you press it. The database is backed up to `~/.hivelane/backups/pre-orgs-….db`, the current Lead writes a summary of ongoing and pending work (kept as a file in the Lead folder) and continues in a new session; the other organizations' Leads start fresh. It waits if teams are working.
- **Per-organization priority:** in each organization card — **priority weight** (100 = normal; higher starts first and is paused last), **urgent goes first regardless of organization** (on by default) and **guarantee at least one team** (if none of its teams is running, its team goes first when a slot opens; not in the red zone). Also the Lead model, auto-approve and the organization's **Lead brief**.
- **Between organizations:** blocked by default. A Lead only forwards a message to another organization's Lead (`forward_to_org`) when you tell it to in that conversation, and searches everything only when you ask for "all".
- **Lead decides permission requests** (off by default): teams' command approvals and temporary-tool requests go to that organization's Lead, which allows them (once or for the task) or refuses them with a reason. If it can't decide within 5 minutes, or you answer first in the team channel, it's yours. Secrets and credentials, force pushes, direct pushes to protected or base branches, payments, production deploys and infrastructure, and hard-to-undo commands always come to you.
- **Super permission** (off by default; turn it on or off on the Mac or from the phone with the owner account): for a set time (1 hour, today, 7 days or until turned off), every permission request in the organization is allowed without asking, except anything involving money (payments, purchases, subscriptions, refunds, paid plans, ad spend) that you have not already allowed yourself with *Always allow this tool* or a site's *Payments too*. Money is judged by what a command, tool or button does, not by words in file names, searches or messages, and the card shows what matched. Hivelane can't see inside a script (`node x.js`, `npm run x`), so those are not stopped by name; the team is told to ask first when a script really spends money. Safety sub-options, on by default, still block sending secrets outside and destructive git and database commands. A red **Super permission ON** banner at the top turns it off in one click. On the phone you see what will go ahead without asking and when it ends, then confirm once more; tapping the expiry notification lets you extend it. The safety sub-options change only on the Mac. Turning it on or changing the duration notifies your other devices right away. Only requests made in the Hivelane app, your everyday browser or another device over Tailscale can turn it on; requests from team or Lead commands or the dedicated browser are refused and logged. Precedence: super permission, then the Lead, then you. Every decision, by the Lead or automatic, is listed under *Permission decisions* in the organization card.
- **Operating hours** (off by default): set a start and end time, days, a grace period and teams that are exempt. At the end time teams are told to wrap up and then pause; at the start time only the teams paused by the schedule resume. Instructions sent outside hours are kept and handled at the start, or you can turn teams on just this once.
- **Split work that can be split and run it in parallel** (off by default): the Lead and PMs first check for independent parts and run them as several teams or several developers, up to the number of lanes you choose (2–5, 3 by default).
  - Small work stays with one person. Files that overlap with another team are refused or put in order.
  - Developers in one team share a work folder. Each can edit only the files of their own lane, and only the PM edits shared files and uses git. Edits made through shell commands can't be blocked.
  - Approvals, verification and CPU/memory limits are unchanged. It uses more tokens, and test, build and CI time doesn't shrink.
- **Undo:** Settings › Organizations › **Merge organizations** puts everything back into the first organization (after another backup). You can also restore a backup file.
- **Phone:** switching, overview, answering and talking to the Lead work remotely; creating, moving, splitting and merging are Mac-only.

## 13. Remote access (phone · Tailscale)

Use Hivelane from your phone, at home or on the road. Part **13.1** covers Hivelane itself from start to finish. Part **13.2** explains the Tailscale features you may need around it (office network, exit node, VPN limits). Part **13.3** is a Tailscale command cheat sheet. Every name and address below is an **example**: use your own Mac name, tailnet name and network range.

### 13.1 Hivelane remote access, start to finish

#### How it fits together

```mermaid
flowchart LR
  subgraph mac["💻 Mac"]
    direction TB
    ui["Hivelane on the Mac<br/>http://127.0.0.1:4310<br/>(Mac screen · full access)"]
    rp["Hivelane remote port<br/>http://127.0.0.1:4312<br/>(phone · owner only)"]
    serve["tailscale serve<br/>https://my-mac.tailnet-xxxx.ts.net"]
    serve --> rp
  end
  phone["📱 Phone<br/>browser or home-screen app<br/>(Tailscale on)"] -- "HTTPS inside your tailnet" --> serve
```

- Hivelane has **two doors, both only inside the Mac** (`127.0.0.1`). Port **4310** is the Mac screen. Port **4312** (`HIVELANE_REMOTE_PORT`, default = main port + 2) is the remote door.
- **`tailscale serve`** connects the remote door to an `https://…ts.net` address that only devices signed in to **your tailnet** can open. Nothing is opened to the internet or to your Wi-Fi.
- Tailscale tells Hivelane **who** is connecting (the Tailscale login). Hivelane lets in only the **owner account** you register.

#### First-time setup

1. **Install Tailscale** on the Mac and the phone ([download](https://tailscale.com/download)) and sign in with the **same account** on both.
2. In the [Tailscale admin console](https://login.tailscale.com/admin/dns) › **DNS**, turn on **HTTPS Certificates** (once). serve needs it for the `https://` address.
3. **Turn on Hivelane's remote door** on the Mac:
   - **Mac app (DMG/Homebrew):** open **Settings › Remote access**. It checks Tailscale step by step and shows the exact command with a **Copy** button. Run it once in Terminal: `tailscale serve --bg 4312`. It survives reboots. If `tailscale` isn't found, see [13.3](#133-tailscale-command-cheat-sheet).
   - **Installed from source:** `npm run service:install` registers the server and runs the same `tailscale serve --bg 4312` for you (`scripts/service.ts install --tailscale`). `npm run service:status` prints the address.
4. **Check the connection** in **Settings › Remote access**. When it's ready, the address appears there (for example `https://my-mac.tailnet-xxxx.ts.net`) with a **Copy** button. In Terminal, `tailscale serve status` shows the same address with `proxy http://127.0.0.1:4312`.
5. **Open the address on the phone** (Tailscale on). The first time you'll see *"No remote access owner is registered yet…"*. That's expected: go to the next step.
6. **Register the owner** on the Mac (below), then reload on the phone.

#### The owner account

- **What it is:** the one Tailscale login (for example `me@example.com` or `me@github`) allowed to use Hivelane remotely. It is stored in Settings › Remote access › **Owner account**.
- **How to set it:** after you open the address on the phone once, **Settings › Remote access** shows your login under *Last remote access attempt*. Press **Make this account the owner**. You can also type it into **Owner account**. Only on the Mac.
- **Anyone else:** someone else in your tailnet gets *"Account not allowed: …"* (403). A tagged device (a server or shared device without a user) gets *"Remote access is only allowed from Tailscale user devices"* (403). Nothing is shown to them.
- **Changing it:** edit **Owner account** on the Mac. Clearing it blocks all remote access until you register again.

#### Use it like an app (home screen) and get notifications

| | Android (Chrome) | iPhone / iPad (Safari) |
| --- | --- | --- |
| Add to home screen | ⋮ menu › **Add to Home screen** / **Install app** | Share ⬆ › **Add to Home Screen** (iOS 16.4 or later for notifications) |
| Turn on notifications | Open Hivelane › **Settings › Notifications** › **Turn on notifications** › allow | Open the **home-screen app** (not a Safari tab) › Settings › Notifications › **Turn on notifications** › allow |
| Check | **Test notification**, or **Check notifications on this device** for a step-by-step diagnosis | Same |

- Notifications need **HTTPS with a trusted certificate**. The `…ts.net` address from serve qualifies; a bare IP address does not.
- **If the address changes** (for example the Mac's Tailscale name changed), the home-screen icon keeps the old one. Delete it, open the new address and add it again. Then turn notifications on again in that app.

#### What works remotely and what is Mac-only

Remote requests are checked on the server: anything that changes setup is refused with *"This can only be done on the Mac (remote is view-only)"*.

| Works from the phone (owner) | Mac only |
| --- | --- |
| Lead chat: instructions, questions, ↩ follow-ups, deleting your messages | **Settings** (all except parts of AI accounts: engine, notifications, connections, backups, search, image generation, remote access …) |
| Team channels: messages, answers, approval and permission cards, connection approval cards | **Templates** (create, edit, delete) |
| Approve or reject team proposals | **Projects** (add, edit, delete, git init, remote link) |
| Pause, resume, priority, retry, interrupt, **End task team**, reopen | **Organizations**: create, edit, split, merge, archive, move teams or projects between them |
| Switching organizations and the overview | **Standing teams**: create and edit |
| **Super permission**: on (1 hour, today, 7 days or until turned off; confirmed twice), off, change duration | Super permission safety sub-options (blocking secrets and hard-to-undo deletes, production SSH, expiry reminder) |
| PRs (view, merge) and running script buttons | Script buttons: add, edit, delete |
| Terminals (owner account only) | Closing or archiving teams, git cleanup, worktree cleanup |
| Turning on notifications on that phone | Connection sign-in and setup, browser setup |
| **AI accounts**: log in, log in again or cancel for existing accounts; default and Lead account; switching mode, threshold and order | AI accounts: add, rename, delete, OpenAI API key login |

#### Logging in to an AI account from the phone

1. In **Settings › AI accounts**, open the account (or tap "Re-authenticate" in the sidebar, or the "AI account login needed" notification) and tap **Log in again**.
2. **Claude:** **Open login page** → log in and tap "Authorize" → copy the code, come back, **Paste** → **Send**. **Codex:** copy the one-time code → enter it on the login page and approve; it finishes by itself.
3. You can switch apps or reload and continue (Claude 10 minutes, Codex 15 minutes). If you cancel, fail or run out of time, the existing login stays.

If you log in with a different account than before, the account page and a notification say so. Only when, from where and to which account is recorded, never codes or tokens. Logging in remotely also notifies the Mac.

#### Security

- **Tailnet only.** The address works only for devices signed in to your tailnet. It is not on the public internet.
- **Never use `tailscale funnel`** for Hivelane. Funnel puts the address on the internet. Settings › Remote access shows a red warning if funnel is on (`tailscale funnel reset` turns it off).
- **The remote port isn't reachable from outside the Mac.** Both ports listen only on `127.0.0.1`. Other computers on your Wi-Fi can't connect directly.
- **Lost phone:** in the [admin console](https://login.tailscale.com/admin/machines) › **Machines**, open the phone's ⋯ menu › **Remove…**. It loses access immediately. Signing in again on a new phone with the same account works as before.

#### Troubleshooting

| Symptom | Check, in order |
| --- | --- |
| The phone can't open the page | 1) Mac awake and Hivelane running: `curl -sI http://127.0.0.1:4312 \| head -1` → `HTTP/1.1 200 OK`. 2) `tailscale serve status` shows the address and `proxy http://127.0.0.1:4312`. 3) Tailscale is **on** on the phone, and it's the **only VPN** on. 4) The phone uses exactly the address from step 2. |
| "No remote access owner is registered yet" | Register the owner on the Mac (**Make this account the owner**). |
| "Account not allowed: …" | The phone is signed in to Tailscale with another account. Sign in with the owner account, or change the owner on the Mac. |
| "Remote access is only allowed from Tailscale user devices" | The device is tagged or shared. Use a device signed in as a user. |
| The home-screen icon opens an old or broken address | The Mac's Tailscale name changed. Fix serve ([13.2](#the-macs-tailscale-name-changed)), then add the new address to the home screen again. |
| No notifications | Settings › Notifications on **that phone** › **Check notifications on this device**. iPhone: notifications only work in the home-screen app (iOS 16.4+). Check that the phone allows notifications for the app or browser. |
| The phone keeps asking to sign in to Tailscale | The device key expired. Sign in again in the Tailscale app. For the always-on Mac, use **Disable key expiry** in the admin console so phone access doesn't stop one day. |
| Settings are greyed out on the phone | By design: except for AI accounts, settings change only on the Mac. |

### 13.2 Tailscale features around it

#### Where the office network comes in

```mermaid
flowchart LR
  phone["📱 Phone<br/>(Tailscale on)"] -- "https://my-mac.tailnet-xxxx.ts.net" --> ts(("Tailscale"))
  ts --> mac["💻 Mac<br/>serve → 127.0.0.1:4312"]
  mac -. "optional: subnet router" .-> office["🏢 Office network<br/>192.168.1.0/24"]
```

#### The Mac's Tailscale name changed

**Symptom:** the phone's saved address (or home-screen app) stops loading. `tailscale serve status` shows an address with a different name, or the name has a suffix such as `my-mac-1`. This can happen after reinstalling Tailscale, renaming the Mac or removing an old machine. serve stays tied to the old name.

**Fix:**

```bash
tailscale serve reset                                          # clear the old binding
tailscale serve --bg --https=443 http://127.0.0.1:4312         # connect again (same as: tailscale serve --bg 4312)
tailscale serve status                                         # note the new https://… address
```

Then open the **new address** on the phone. A home-screen app keeps the old address, so delete it and **Add to Home Screen** again. To stop this happening, fix the name in the admin console › **Machines** › the Mac › ⋯ › **Edit machine name** (turn off *Auto-generate from OS hostname*).

#### Phones can run only one VPN at a time

Android and iOS allow **one active VPN**. Tailscale counts as a VPN, so if you also use **WireGuard** (for example to reach the office), turning one on turns the other off. You can't use both at once. Choose one:

- **Recommended: Tailscale only**, with the Mac acting as a **subnet router** for the office network (below). One VPN then reaches both Hivelane and the office.
- Switch between them by hand when needed.
- Use WireGuard only (see the end of this part for the limits).

#### Reaching the office network through Tailscale (subnet router)

If the Mac sits **inside the office**, it can pass phone traffic for the office range (for example `192.168.1.0/24`) into that network. The phone then needs only Tailscale.

1. On the Mac, advertise the office range:

   ```bash
   tailscale set --advertise-routes=192.168.1.0/24
   ```

2. Admin console › **Machines** › the Mac › ⋯ › **Edit subnet routes...** → check the route → **Save**. (Not *Set up exit node*; that is a different feature, see below.)
3. On the phone, Tailscale only (turn WireGuard off). Make sure **Use Tailscale subnets** is on (Android: Tailscale settings; iOS: on by default).
4. Test on **mobile data** (Wi-Fi off), for example by opening an office server's IP such as `http://192.168.1.20`.

**Good to know:**

- It works only while the Mac is **on and in the office**. Office traffic from the phone passes through the Mac.
- **Other devices in your tailnet can reach the office range too.** Limit that with Tailscale access controls (ACLs) if you share the tailnet.
- **Undo:** `tailscale set --advertise-routes=` (empty), then remove the route in the admin console.
- IP forwarding: Tailscale on macOS normally handles this. Only if routes are approved and still don't work, check `sysctl net.inet.ip.forwarding` (1 = on).

#### Sending all traffic through the Mac (exit node)

| | Subnet router | Exit node |
| --- | --- | --- |
| What goes through the Mac | Only the office range (e.g. 192.168.1.0/24) | **All** internet traffic from the phone |
| Typical use | Reach office servers and devices | Public Wi-Fi safety, sites that only accept the office's IP |
| Admin console menu | **Edit subnet routes...** | **Set up exit node** / *Use as exit node* |

Setup: `tailscale set --advertise-exit-node`, approve it in the admin console (Machines › the Mac › ⋯ › **Edit route settings** › *Use as exit node*), then choose the Mac as the **exit node** in the phone's Tailscale app, and turn it off there when you're done. **Note:** everything becomes as fast as the office line, depends on the Mac staying on, and uses more battery. Don't confuse *Set up exit node* with *Edit subnet routes* in the menu.

#### If you must use WireGuard only

You can keep WireGuard and skip Tailscale, but opening Hivelane on an office IP needs care:

- Hivelane listens only on `127.0.0.1` by design. Binding it to an office address exposes it to everyone on that network.
- The owner check uses your Tailscale sign-in. Without Tailscale you'd need some other login protection in front of it.
- Installing as a home-screen app and receiving push notifications need **HTTPS with a trusted certificate**. A bare IP over http doesn't qualify.

For these reasons Tailscale (with a subnet router if you need the office) is the supported way.

### 13.3 Tailscale command cheat sheet

Checked against Tailscale 1.106 (`tailscale <command> --help`) and the [official CLI reference](https://tailscale.com/kb/1080/cli). The CLI changes between versions, so if a flag is refused, check `--help`. All names, addresses and outputs below are **examples**.

#### Before you start: `tailscale: command not found` on the Mac

| Tailscale app | How to run the command |
| --- | --- |
| **App Store** version | The CLI is inside the app: `/Applications/Tailscale.app/Contents/MacOS/Tailscale status`. For short commands, add `alias tailscale="/Applications/Tailscale.app/Contents/MacOS/Tailscale"` to `~/.zshrc` and open a new terminal. |
| **Standalone** version (download from tailscale.com) | Tailscale menu › **Settings** › *CLI integration* › **Show me how** › **Install Now** (admin password, macOS 13+). This installs `/usr/local/bin/tailscale`. The alias above also works. |

Check: `tailscale version` → `1.106.4` (and a commit line).

#### Status and diagnosis

| Command | When | Example output | Note |
| --- | --- | --- | --- |
| `tailscale status` | Is this Mac connected? Which devices are online? | `100.101.102.10  my-mac   me@  macOS  -`<br>`100.101.102.20  my-phone me@  iOS    active; direct …` | A device marked `offline` can't be reached. Add `--active` for only active ones. |
| `tailscale status --json` | Find one value, e.g. this Mac's DNS name | `tailscale status --json \| grep DNSName` → `"DNSName": "my-mac.tailnet-xxxx.ts.net."` | The JSON format may change between versions. |
| `tailscale ip -4` | This Mac's Tailscale IPv4 | `100.101.102.10` | Add a device name for another device: `tailscale ip -4 my-phone`. |
| `tailscale ping my-phone` | Is the path direct or relayed? | `pong from my-phone (100.101.102.20) via 203.0.113.5:41641 in 32ms` (direct) or `via DERP(tok)` (relay) | A relay (DERP) works but is slower. Stops after 10 pings or once direct. |
| `tailscale netcheck` | Slow or relayed connections | `UDP: true` · `Nearest DERP: Tokyo` · latencies | `UDP: false` means a firewall blocks direct paths. |
| `tailscale whois 100.101.102.20` | Who owns this Tailscale IP? | `Machine: my-phone … User: me@example.com` | Only works for addresses in your tailnet. |
| `tailscale version` | Version check before reporting a problem | `1.106.4` | Update from the app or the App Store. |

#### Hivelane phone access (serve)

| Command | When | Example output | Undo / caution |
| --- | --- | --- | --- |
| `tailscale serve status` | Is the phone address connected to Hivelane? | `https://my-mac.tailnet-xxxx.ts.net (tailnet only)`<br>`\|-- / proxy http://127.0.0.1:4312` | The name in the address must be the one the phone uses. |
| `tailscale serve --bg --https=443 http://127.0.0.1:4312` | First setup, or reconnecting after a name change | `Available within your tailnet: https://my-mac.tailnet-xxxx.ts.net/` | `--bg` keeps it after reboot. 4312 is Hivelane's remote port (`HIVELANE_REMOTE_PORT`). |
| `tailscale serve reset` | Clear an old or wrong serve setup | (no output) | Removes **all** serve settings on this Mac. Reconnect with the command above. |
| ~~`tailscale funnel …`~~ | **Never for Hivelane** | — | `serve` = tailnet only. `funnel` = **the whole internet**. If it was turned on: `tailscale funnel reset`. |

#### Office network (subnet router)

| Command | When | Example | Undo / caution |
| --- | --- | --- | --- |
| `tailscale set --advertise-routes=192.168.1.0/24` | On the Mac in the office: let tailnet devices reach the office range | Then approve in the admin console › Machines › the Mac › ⋯ › **Edit subnet routes...** | Comma-separate several ranges. Other tailnet devices can reach the range too, so limit with ACLs. |
| `tailscale set --advertise-routes=` | Stop sharing the office range | (empty value) | Also remove the route in the admin console. |
| `tailscale set --accept-routes` | On another **Mac/PC/Linux** device that should use those routes | — | Phones: the **Use Tailscale subnets** switch in the app instead. Off again: `--accept-routes=false`. |

#### All traffic through the Mac (exit node)

| Command | When | Example | Undo / caution |
| --- | --- | --- | --- |
| `tailscale set --advertise-exit-node` | Offer the Mac as an exit node | Then approve in the admin console (⋯ › **Edit route settings** › *Use as exit node*) | Stop offering: `--advertise-exit-node=false`. |
| `tailscale exit-node list` | Which devices can be exit nodes? | `my-mac  100.101.102.10  …` | — |
| `tailscale set --exit-node=my-mac` | On a **computer**: send all its internet traffic through my-mac | — | On a phone, pick the exit node in the Tailscale app. Turn off: `--exit-node=` (empty). |
| `tailscale set --exit-node-allow-lan-access` | Still reach your local printer or NAS while using an exit node | — | Off: `--exit-node-allow-lan-access=false`. |

#### Connection and account

| Command | When | Caution |
| --- | --- | --- |
| `tailscale up` / `tailscale down` | Connect / disconnect this device | `down` cuts phone access to Hivelane until `up`. Don't add flags to `up` casually: with flags, `up` expects the **complete** settings. Use `set` to change one thing. |
| `tailscale login` / `tailscale logout` | Sign in / sign out | `logout` **expires this device's key**. Signing in again may give it a new name (`my-mac-1`), so check `serve status` afterwards. |
| `tailscale switch --list`, `tailscale switch <account>` | Several Tailscale accounts on one Mac | serve and routes belong to the account in use. Switching changes the tailnet and the address. |
| `tailscale set --hostname=my-mac` | Fix the name this Mac reports | **If the name changes, the phone address changes.** Reconnect serve (`serve reset` → `serve --bg …`) and add the new address to the phone's home screen. A name set by hand in the admin console takes precedence. |
| `tailscale get hostname` | Show a current preference | — |

#### Send files (Taildrop)

| Command | When | Example |
| --- | --- | --- |
| `tailscale file cp report.pdf my-phone:` | Send a file to your own device | Note the trailing `:`. List targets: `tailscale file cp --targets`. |
| `tailscale file get ~/Downloads` | Take received files out of the inbox (mainly on Linux) | `--conflict=rename` keeps both when names clash. |

#### For support

| Command | When | Caution |
| --- | --- | --- |
| `tailscale bugreport` | Tailscale support asks for an identifier | Prints an ID like `BUG-…`. Share it only with Tailscale support. |
| `tailscale debug prefs` | See all current settings at once (routes, exit node, hostname …) | Debug output, not a stable format. Don't paste it publicly. |

#### By situation

| Situation | Order |
| --- | --- |
| **Phone can't open Hivelane** | `curl -sI http://127.0.0.1:4312 \| head -1` → `tailscale serve status` → `tailscale status` (Mac and phone online?) → phone: only Tailscale VPN on → same address as `serve status` |
| **Mac's Tailscale name changed** | `tailscale serve status` (see new name) → `tailscale serve reset` → `tailscale serve --bg --https=443 http://127.0.0.1:4312` → open the new address on the phone, add to home screen again → fix the name (admin console *Edit machine name*, or `tailscale set --hostname=my-mac`) |
| **Need the office network from outside** | On the office Mac: `tailscale set --advertise-routes=192.168.1.0/24` → admin console **Edit subnet routes...** ✓ Save → phone: Tailscale only, **Use Tailscale subnets** on → test on mobile data |
| **Public Wi-Fi, want it safe** | Mac: `tailscale set --advertise-exit-node` → admin console approve → phone app: choose my-mac as exit node → turn it off when done |
| **Phone allows only one VPN** | Turn WireGuard off, keep Tailscale on → reach the office through the subnet router (row above) |

#### Admin console buttons and matching commands

[login.tailscale.com](https://login.tailscale.com/admin/machines) › **Machines** › the device › ⋯ menu:

| Admin console | What it does | Command on the device |
| --- | --- | --- |
| **Edit subnet routes...** | Approve (or remove) office ranges the device advertises | `tailscale set --advertise-routes=…` (advertise) — approval is only here |
| **Edit route settings** › *Use as exit node* / **Set up exit node** | Approve the device as an exit node | `tailscale set --advertise-exit-node` — approval is only here |
| **Edit machine name** | Fix the name in the `…ts.net` address (turn off *Auto-generate from OS hostname*) | `tailscale set --hostname=…` changes the reported name; the console setting wins |
| **Disable key expiry** | Stop the device's sign-in from expiring (by default it must re-authenticate periodically, 180 days) | None. Good for the always-on Mac so phone access doesn't stop one day. |
| **Remove...** | Remove the device from the tailnet | `tailscale logout` on the device |
| **DNS › HTTPS Certificates** (Settings, not the ⋯ menu) | Lets `serve` use an `https://…ts.net` certificate | None. Needed once for Hivelane's phone address. |
| **Access controls** | Limit who can reach which device or range | None. Edit the policy file in the console. |
