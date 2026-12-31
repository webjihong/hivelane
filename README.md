<p align="center">
  <img src="web/public/icon-512.png" width="96" alt="Hivelane logo" />
</p>

<h1 align="center">Hivelane</h1>

<p align="center">
  <b>A control room on your Mac: run several AI dev teams and hand them work through a messenger</b><br />
  Tell the Lead AI what you need. It sets up a team for each job, the teams work in parallel, and you only step in when a decision is needed.
</p>

<p align="center">
  <a href="#getting-started">Getting started</a> ·
  <a href="#what-it-can-do">What it can do</a> ·
  <a href="#how-it-compares-to-similar-tools">Compared with similar tools</a> ·
  <a href="#faq">FAQ</a> ·
  <a href="docs/GUIDE.md">User guide</a> ·
  <a href="https://webjihong.github.io/hivelane/">Website</a>
</p>

[한국어](README.ko.md) · **English**

<p align="center">
  <img src="docs/images/en/po-chat.png" alt="Handing work to the Lead in chat and getting a table of team status back" width="900" />
</p>

---

## What is Hivelane?

AI coding tools such as Claude Code are smart, but they handle **one task at a time, with you sitting at the terminal**.
With several tasks, you end up juggling terminal windows, remembering who is doing what, and shutting things down yourself when your Mac slows to a crawl.

Hivelane turns this into something that works **like a company**.

| At a company | In Hivelane |
|---|---|
| You tell your manager "please take care of this" | You tell the **Lead** (an AI) in a chat |
| The manager puts together the right team | The Lead **proposes a team** (one developer by default, more roles when the job needs them), and the team is created when you approve |
| Teams work at their own desks at the same time | Each team works at the same time in its **own separate working folder** (git worktree) |
| When a decision is needed, they ask you | When a team gets stuck it posts a **question**, and you answer with one click |
| When the office gets crowded, schedules are adjusted | The **Lead engine** watches your Mac's CPU and memory and pauses and resumes teams |
| Meeting notes and reports are kept | Every conversation, command and changed file is **recorded**, searchable and backed up |

Everything runs **on your Mac**. Your code and records never go to another server, and Hivelane uses the Claude (or ChatGPT) subscription you already have.

### Who it's for

- **Solo developers and small teams** running several projects at once on a single Mac
- People who already use Claude Code and want to **hand off several tasks at once and just check the results**
- People who want to **follow progress and answer from their phone** on the go
- People who want AI working on their Mac, but with **risky things like production databases and deploys always requiring their approval**

---

## What it can do

### 1. Say what you need, and the Lead builds a team

Say something like "Payment went through, but the order still shows as awaiting payment. Please fix it," and the Lead sizes up the job and proposes a team put together from roles: one developer from start to finish, plus one independent read-only review for a large change or new feature, and always a verifying role for risky work. Approve it and the team is created and starts right away. Ask "Give me a rundown of where the teams are" and you get a table (screenshot above).

**Keep talking while the Lead works.** Messages you send while the Lead is thinking line up in a visible **queue** above the input. You can let one wait its turn, **add it to the current work** (⌘Enter) or **handle it first** (⇧⌘Enter; the interrupted work resumes by itself afterwards), and edit, cancel or reorder them. Long waits such as CI runs, PR checks, ECS deploys or long terminal commands go to **watches**: the Lead ends its turn and is told when they finish. If the Lead leaves a server or a test running, you still get the answer at once: *Answered · N background tasks running* lists each task with a button to stop it.

<img src="docs/images/en/background.png" alt="Lead chat: Answered, 2 background tasks running, each with its command, running time and a stop button" width="900" />

### 2. Teams work on their own while you watch

<img src="docs/images/en/team-detail.png" alt="Team channel and team details: stage, what each agent is doing, summary, to-dos" width="900" />

Each team has its own channel where you can see, in real time, its stage (**Plan → Build → Check → Report**), its to-do list, what each member (agent) is doing right now, and how much it has spent (cost display can be turned off in Settings; it is off by default when every account is a subscription login). Click a member to see which commands it ran and which files it changed. You can jump in at any time to give instructions directly or pause the team.

Longer jobs get a **progress bar**. Each plan step carries an estimate in AI minutes (never human work-days), and the bar fills as steps finish. It pauses while a team waits for you, and it never goes backwards. The Lead chat shows every team's bar in a foldable **In progress** strip, with teams waiting for you listed first.

**Teams adapt as the work goes.** A one-person team can grow into a full team midway, and you can change a team's members without losing its conversation. A team can **wait for another team** to finish or for its PR to be merged, then start by itself. With the **splitting policy** (per organization, off by default), independent parts of a job run side by side.

<img src="docs/images/en/progress.png" alt="Lead chat with the In progress strip: one bar per team, teams waiting for you first, remaining AI minutes" width="900" />

### 3. You only make the decisions

<img src="docs/images/en/now.png" alt="To-dos: questions that need an answer, teams at work" width="900" />

**To-dos** follows every instruction until it's done, with **what needs your answer** at the top. When a team finishes, the next to-do is sent in the order you set (you can turn this off). You answer a team's question right there with option buttons. When answers or reports arrive, you're notified via macOS notifications, phone push notifications or Slack.

<img src="docs/images/en/team-finish.png" alt="A task team that reported done, with an End task team button" width="900" />

A task team that finishes doesn't close itself: you check the result and press **End task team** (in the team channel or the Lead chat), or just give the next instruction. You can also tell the Lead beforehand ("end it once the tests pass"), and the team is ended automatically when its report meets that condition. Finished teams can be brought **back to task teams** later, and the Lead can create and merge GitHub PRs for you when you ask.

You can hand off decisions, too. **Lead decides permission requests** (an organization option) lets the Lead allow or refuse teams' command and tool requests, giving a reason each time. Secrets, force pushes, payments and production deploys still come to you. For a busy stretch, **Super permission** allows everything except money for a set time (1 hour, today or 7 days), with a red banner while it's on. Every decision is logged.

### 4. Standing teams, always on call

<img src="docs/images/en/standing-team.png" alt="Asking a standing team (ops check team) directly and getting the conclusion first" width="900" />

For things you ask for often, like server checks or incident response, set up a **standing team** and instruct it directly without going through the Lead. Answers always come as "one-line conclusion + supporting evidence". If it dies, it revives itself.

### 5. On your phone, too

<p>
  <img src="docs/images/en/mobile.png" alt="Phone: To-dos" width="260" />
  &nbsp;&nbsp;
  <img src="docs/images/en/mobile-team.png" alt="Phone: team channel" width="260" />
</p>

You connect only from your own phone through [Tailscale](https://tailscale.com) (nothing is exposed to the internet). Add it to your Home Screen to use it like an app and get push notifications. While you use the Mac, the phone only gets what you haven't seen after 3 minutes. From the phone you can also restart the server, log in to AI accounts again and turn on Super permission. With the Mac app, the honeycomb icon in the menu bar tells you when teams are working and when something needs your attention.

### 6. Keeping your Mac from struggling: the Lead engine

Every 5 seconds it measures CPU and memory and adjusts how many teams run according to three zones: **OK / Busy / Overloaded**. When things get busy it pauses the least urgent teams first, and resumes them when there's room again. Heavy commands like tests and builds run one after another from a **queue**, so several teams building at once can't freeze your Mac. When only the CPU is busy, running turns are not cut off: new heavy commands and new teams wait instead. Teams are paused only under memory pressure.

### 7. Records, search and backup

<img src="docs/images/en/backup.png" alt="Settings › Backup: automatic backup schedule, destinations, list of backups" width="900" />

Conversations, tool runs, changed files and summaries are all kept and searchable in Korean, too ("Which files changed yesterday?"). Records are backed up automatically to **a folder on this Mac, a Synology NAS or AWS S3**, anywhere from every 30 minutes to once a week, and you can **browse** past backups without touching your current records.

### 8. AI accounts and models per team, and work that continues when limits run out

- **Multiple accounts**: Connect several Claude accounts and Codex (OpenAI) accounts, and see each account's plan usage (5-hour and weekly %).
- **A model and account for each team and role**: Choose per role, even within one team, e.g. "PM on Opus with the work account, developer on Sonnet with the personal account, reviews by Codex". The Lead gets its own choice too.
- **Uninterrupted tokens**: When the account in use passes a threshold (e.g. 90%), the next account is borrowed, and it switches back automatically once the limit resets. Even when the account changes, **the ongoing conversation continues as is**, so members don't have to start over.

For details, see [User guide › AI accounts and models](docs/GUIDE.md#8-ai-accounts-and-models).

### 9. A built-in terminal for your projects and servers

<img src="docs/images/en/terminal-dashboard.png" alt="Terminal dashboard: quick connect bar, groups, SSH hosts and running local terminals" width="900" />

The **Terminal** icon on the far left (under AI) opens a terminal that lives in the Hivelane server, so it keeps running when you close the window, and with tmux it survives server restarts and updates.

- **Groups with a start folder**: e.g. *Local dev* in your project folder with `api`, `site` and `worker` saved with their start commands. **▶** opens them all and runs each command.
- **Tabs and drag-to-split layouts**: drag a tab onto the left, right, top or bottom of a pane to dock it. **Broadcast** types into every visible pane at once.
- **SSH client dashboard**: a quick connect bar (`user@host`), host cards by group, card/list view, a side panel for new hosts (address, port, username, key), **SSH keys** from `~/.ssh` (permissions, fingerprint, ssh-agent, import .pem), **port forwarding** with on/off switches and a **snippets** editor. Passwords and keys are never stored in Hivelane.
- **Files over SSH**: browse, download and upload next to the terminal.
- **Ask the Lead to check a server**: the Lead can read your terminals and run **read-only** checks (uptime, df, logs, docker ps…) on a saved SSH server, then report what's wrong.
- **Let the Lead run commands, with your OK**: the Lead can ask to run a command in one of your terminals. A card shows the terminal, the server (production highlighted), the full command and the reason. Choose *Run once*, *Allow everything in this terminal for this task* or *Always allow this terminal*. Risky commands (rm -rf, DB drop, restarts, force push, production deploys…) ask every time, and *Always* is off for production servers unless you turn it on. Long runs can be handed to a **watch** so the Lead is free while they finish.

<img src="docs/images/en/terminal-split.png" alt="Three terminals of one group split side by side and top to bottom" width="900" />

- **Float a terminal** (⧉ or ⇧⌘P): keep it visible on any screen. In the Mac app it's a real window you can put on another monitor, above Hivelane or above all apps (📌), back in the same place after a restart.
- **Run panel**: run a snippet or script with a shortcut and watch it in a card over whatever you're looking at — live colored output, success/failure with the last error line, stop, run again, open in terminal, and **Recent runs** (⇧⌘R).
- **Shortcuts** for almost everything (Settings › Shortcuts, ⌘/ for help), including a key per snippet or script.

<img src="docs/images/en/run-panel.png" alt="Run panel cards over the Lead chat: a passed test run, a failed type check with its error line, a running dev server log" width="900" />

<img src="docs/images/en/terminal-float.png" alt="A terminal floated over the Lead chat" width="900" />

For details, see [User guide › Terminal](docs/GUIDE.md#10-terminal).

### 10. Organizations: one Lead per area of work

<img src="docs/images/en/orgs.png" alt="Organization switcher under the AI button and the Overview with a card per organization" width="900" />

Keep unrelated work apart — say, your company platform and a side game. Each **organization** has its own Lead, standing and task teams, projects and Lead memory, and its records search stays inside it, so nothing leaks between them and no tokens are wasted on context that doesn't matter. Switch with the colored squares on the far left (⌘1–9), see every organization's progress at a glance in **Overview**, and give each one its own **priority policy** (weight, "urgent goes first", "at least one team"). The resource engine, AI accounts and notifications stay shared.

The first split is a button — Settings › Organizations › **Back up and split** — and it **backs up the database first**; **Merge organizations** undoes it. See [User guide › Organizations](docs/GUIDE.md#12-organizations-workspaces).

### 11. Connections and browser control

<img src="docs/images/en/connections.png" alt="Settings › Connections: GitHub via gh sign-in, Notion and Make sign-in, per-organization switches, tool counts by read / write / risky" width="900" />

Give the Lead and teams external services as tools (MCP).
- **Sign-in first:** GitHub imports your gh CLI sign-in. Notion and Make use **Sign in**. Slack needs one copied manifest. Any other MCP URL is detected automatically.
- **Tokens stay in the Mac Keychain.** Each organization turns on its own connections and accounts, and each template role gets None, Read only or Write allowed.
- **Approvals:** reads are immediate, an ordinary write asks once, and risky actions (merge, deploy, delete, payments) ask every time.
- **Browser control:** teams can also use a **browser on the Mac**, one per organization with its own sign-ins. Sending, saving, submitting and paying show an approval card with a screenshot, and the AI never types passwords.
- **Approval choices:** Once, For this task, Always for this tool, Always for this connection, or Refuse. Tokens go through Hivelane on the Mac, so a new sign-in reaches running sessions at once.
- **claude.ai account connections** (Notion, Sheets, Figma, claude-artifacts …) are off by default. Turn each one on per organization; it uses the claude.ai sign-in of that organization's AI account.

See [User guide › Settings](docs/GUIDE.md#7-settings).

### 12. And more

- **Image generation for teams**: teams can create icons, sprites and concept art with Codex on your Mac (ChatGPT subscription, no API key), saved straight into their work folder, with daily limits and a log per call. See [User guide › Image generation](docs/GUIDE.md#11-image-generation-codex).

  <img src="docs/images/en/image-gen.png" alt="Settings › Image generation (Codex): enable, limits, who can use it, recent images" width="900" />
- **Attach documents**: PDF, text, CSV, JSON, code and Office files (docx, xlsx, pptx) go to the Lead or a team like images — paste, drop or the clip button.
- **Smaller, safer backups**: uploads stream to your NAS or S3 at any size; cleanup patches and the search index are left out unless you turn them on.
- **Chat tools**: ask a follow-up about any message or a selected part of it (**↩**), delete messages for good, including the AI's memory of them (🗑), and see what the Lead is doing, for how long and how much is left while it thinks.
- **Token gauge per account**: the usage at the top belongs to the AI account used where you're looking. Hover to see all accounts.
- **Updates**: Hivelane checks for new versions; Homebrew installs update with one **Update now** button.

- **PRs, repositories, scripts**: See checks and reviews on open PRs and merge them, and run frequently used terminal commands with a button (from your phone, too).
- **Operating hours**: per organization, pause teams at night or on weekends and resume them on schedule (off by default).
- **Safety rails**: Teams can't write outside their own working folder, and dangerous commands like `git push --force` and `rm -rf` are blocked. Production database and deploy commands only run after **human approval**. Commits and pushes must be allowed per project.

---

## How it works

```mermaid
flowchart LR
  me([Me<br/>Mac · phone]) -- instructions via chat --> po[Lead AI]
  po -- team proposal --> me
  po -- creates team on approval --> t1 & t2 & t3
  subgraph mac[My Mac]
    direction TB
    t1[Team A<br/>PM · dev · QA]
    t2[Team B<br/>PM · dev]
    t3[Standing team<br/>ops checks]
    eng{{Lead engine<br/>watches CPU · memory<br/>heavy command queue}}
    db[(Records<br/>SQLite)]
  end
  eng -. pause · resume .-> t1 & t2 & t3
  t1 & t2 & t3 -- questions · reports --> me
  t1 & t2 & t3 --> db
  t1 -- git worktree --> repo[(My repository)]
```

- Team members run on the [Claude Agent SDK](https://docs.anthropic.com/en/docs/claude-code/sdk) (= Claude Code), and optionally on the [Codex SDK](https://github.com/openai/codex).
- Each task gets a **new branch + git worktree** in the repository, so it never mixes with the folder you're working in or with other teams.
- A single server (Node) runs on your Mac at all times, and the UI is a web page served by that server (the Mac app is a wrapper around that web page).

---

## How it compares to similar tools

There are already several tools for running multiple AI coding agents at once. Most focus on **"launching lots of sessions for you"**; Hivelane adds **"dividing up and managing the work"** on top of that.

| | Plain Claude Code | Parallel-session tools<br/>(e.g. [Conductor](https://www.conductor.build), [Claude Squad](https://github.com/smtg-ai/claude-squad), Crystal, Vibe Kanban) | Cloud agents<br/>(e.g. Codex cloud, Devin) | **Hivelane** |
|---|---|---|---|---|
| Who divides up the work | You | You (instructing each session yourself) | You (per task) | **The Lead AI proposes the team**, you approve |
| Roles within one task | One agent (+ subagents) | One agent per session | One agent | **One developer plus an independent review, or a PM with developers, QA and reviewers** |
| Task isolation | Same folder | git worktree | Cloud container | git worktree |
| Mac load management | None | Mostly none | N/A (cloud) | **Pauses and resumes teams based on CPU and memory, heavy command queue** |
| Human check-ins | Answer in the terminal | Per session in the app | On the web | **Questions gathered at the top of To-dos, answered with buttons** · approval required for production commands |
| Phone | Limited | Mostly desktop-only | Web | **Messenger-style web + push notifications** (Tailscale) |
| Always-on teams | None | None | None | **Standing teams** (checks and incident response, revive themselves) |
| Unit for choosing model and account | One per session | One per session (task) | Per task | Model and account **per role within a team** (mix Claude and Codex) |
| When usage limits run out | Wait, or log in again yourself | Wait, or switch yourself | Depends on your plan | **Switches to the next account automatically, conversation continues as is** · switches back once the limit resets |
| Records | Session history | Per session | Inside the service | **Search across every conversation, command and change + NAS/S3 backups** |
| Where code and data live | Your Mac | Your Mac | Cloud | Your Mac |
| Cost | Your subscription | Your subscription (+ app fees in some cases) | Separate fees | Your existing Claude / ChatGPT subscription; Hivelane itself is free (MIT) |

> Information about other tools is a summary of what their public materials said as of November 2026, so it may have changed since. If you prefer handling each session yourself, a parallel-session tool may suit you better; if work has to continue while your Mac is off, a cloud agent may be a better fit.

**In one line**: if other tools are "a desk that spawns several AI workers," Hivelane is closer to "setting up a small company, with a manager and teams, inside your Mac."

---

## Getting started

You'll need **macOS** (Apple Silicon recommended) and a **Claude subscription** (Pro, Max, etc.; you just need to be logged in to `claude`, no API key required). To use Codex, you'll also need a ChatGPT subscription or an OpenAI API key.

### Install with Homebrew (easiest) — one-line updates

```bash
brew tap webjihong/hivelane https://github.com/webjihong/hivelane
brew trust webjihong/hivelane     # Homebrew 7+: allow this tap
brew install --cask hivelane

# when a new version is out (or click "Update now" in Hivelane)
brew upgrade --cask hivelane
```

Open Hivelane and click "Install server and start". After an update the server restarts on the new version by itself once no team is working. Like the DMG, the first launch needs "Open Anyway" once (not notarized yet).

### Install the Mac app (recommended), no terminal needed

1. Download `Hivelane-<version>-arm64.dmg` from **[the latest release](https://github.com/webjihong/hivelane/releases/latest)**.
2. Open the DMG and drag Hivelane into your **Applications** folder.
3. If you get an "unidentified developer" warning the first time you open it, click **System Settings › Privacy & Security › Open Anyway** once.
4. On the setup screen, click **"Install server and start"**, then finish logging in to Claude.

You don't need to install anything else, such as Node.js. A detailed walkthrough for first-timers (connecting your phone, updating to a new version, uninstalling) is in the **[Mac app guide](docs/MAC_APP.md)**. What changed in each version is in the [changelog](CHANGELOG.md).

<details>
<summary><b>Install from source (optional): for developers who want to modify the code or build it themselves</b></summary>

You'll need Node 22 or later and git.

```bash
git clone https://github.com/webjihong/hivelane.git
cd hivelane
npm install
npm run service:install   # builds the UI → starts automatically when you log in to your Mac (launchd) → tailscale serve for your phone (if installed)
open http://127.0.0.1:4310
```

For details (always-on mode, phone access, updating and uninstalling, troubleshooting), see the **[installation guide](docs/INSTALL.md)**.

</details>

### Your first 5 minutes

1. In **Settings › Projects**, pick the git repository you want teams to work on (choose the folder in Finder).
2. Tell the **Lead** channel what you want done. For example: "The product list in shop-web is slow. Find the cause and fix it."
3. On the team proposal card from the Lead, click **Approve and start**.
4. Follow progress in the team channel and answer any questions. When the team finishes, its report and changed files are kept.

> The UI follows your Mac or browser language the first time (Korean or English). AI replies and notifications are Korean by default; to get them in English, set **Settings › Lead & engine › AI reply & notification language** to English.

---

## Good to know

- Hivelane lets **AI modify files and run commands on your Mac**. There are guards (no writing outside the working folder, dangerous commands blocked, approval for production commands), but they're not perfect. Back up important repositories and review the "Blocked commands" in each project's settings.
- Teams use **your Claude (or ChatGPT) subscription usage**. Running many teams at once will hit your limits quickly. You can set a budget cap per task, and see usage (%) in the sidebar.
- Remote access is allowed **only within your Tailscale network**, and only for the registered owner account. Don't expose it directly to the internet.

## FAQ

<details>
<summary><b>Do I need an API key? How much does it cost?</b></summary>

No. If you're logged in to `claude` (Claude Code) on your Mac, Hivelane runs on that subscription. Hivelane itself is free (MIT). Costs come out of your subscription usage, and the UI shows each team's spend (estimated in dollars) and your plan usage (%).
</details>

<details>
<summary><b>Does it work on Windows or Linux?</b></summary>

Only macOS is supported for now (it relies on Mac features such as launchd for always-on running, macOS notifications and the menu bar, and sleep prevention).
</details>

<details>
<summary><b>What if my Mac shuts down or goes to sleep?</b></summary>

While the server is running, it keeps your Mac from sleeping (when plugged in). After a shutdown and restart, the server comes back up on its own and teams pick up where they left off. Any automatic backups that were missed run as soon as the Mac wakes up.
</details>

<details>
<summary><b>What if the AI breaks my code?</b></summary>

Teams only make changes in a separate branch and working folder created for each task, so your own working folder and main branch stay untouched. Commits and pushes must be allowed per project, and a finished team's working folder is cleaned up only after its changes are saved as a patch.
</details>

<details>
<summary><b>I already use Claude Code subagents and parallel sessions. Why this?</b></summary>

You keep using them. Hivelane's team members are Claude Code, and you can even let them use your own Claude Code settings, plugins and MCP servers (the per-team "Environment" setting). On top of that, Hivelane divides up the work, manages your Mac's load, and gathers questions, reports and records in one place.
</details>

<details>
<summary><b>Is the UI Korean only?</b></summary>

No. The UI is available in Korean and English. Choose it in **Settings › Display › Language**; it's saved per device. The language the Lead and teams answer in, and that notifications are written in, is a separate setting: **Settings › Lead & engine › AI reply & notification language**. You pick the language (English by default) on the Mac app's first setup screen; that choice becomes the default for the menu bar, the control room and AI replies. Some docs, such as the design spec, are only available in Korean.
</details>

---

## Documentation

| Document | Contents |
|---|---|
| [Mac app guide](docs/MAC_APP.md) | **Recommended way to install.** Installing and using the DMG (no terminal), updating to a new version, making a release |
| [Changelog](CHANGELOG.md) | What changed in each version |
| [Installation guide](docs/INSTALL.md) | (Optional) Installing from source, always-on mode, phone access (Tailscale), updating and uninstalling, troubleshooting |
| [User guide](docs/GUIDE.md) | Screen layout, handing work to the Lead, team channels, PRs and scripts, settings, safety rails |
| [Spec](docs/SPEC.md) | Design and behavior rules (for developers, Korean only) |

## Development

```bash
npm run dev          # server (4310, tsx watch) + UI (4311, Vite)
npm test             # unit tests (vitest)
npm run typecheck
npm run e2e          # run one team on a practice repository with real Claude (Haiku) (a few cents)
```

During development, use a separate data folder, e.g. `HIVELANE_HOME=/tmp/hl-dev npm run dev`, so you don't mix it with your real data.

Changes are accepted only from a screen a person is using (the app or a normal browser), so scripts and `curl` get 403. For automated checks start a separate server with `HIVELANE_TEST_SERVER=1` plus its own `HIVELANE_HOME` and `HIVELANE_PORT`; it has no effect on the default data folder or port.

Push to `main` with `npm run push` (add `-- --dry` to only list the commits), not `git push`: it pushes as the repository owner's account for that run only, without switching your active `gh` account or git settings.

<details>
<summary>Retaking the README screenshots (with fake demo data)</summary>

```bash
HIVELANE_HOME=/tmp/hl-demo npx tsx scripts/readme-demo.ts            # fake projects, teams, conversations → prints team ids
HIVELANE_HOME=/tmp/hl-demo HIVELANE_PORT=4391 npx tsx server/index.ts  # demo server (in another terminal)
HL_URL=http://127.0.0.1:4391 HL_TEAMS='<JSON printed above>' npx electron scripts/readme-shots.mjs   # docs/images/*.png
```

Don't take them with real data (names, emails and paths may show up).
</details>

<details>
<summary>Code structure</summary>

```
server/
  index.ts            boot, shutdown, sleep prevention
  store.ts            SQLite access (all records)
  agents/             Agent SDK and Codex runners · path and command guards · role instructions
  teams/              team creation, PM turn loop, questions/answers, pause/resume, standing teams, recovery · PM-only tools
  po/                 Lead agent and tools · engine (measurement, policy) · heavy command slots · plan usage · re-authentication
  accounts.ts         multiple AI accounts · usage-based switching
  backup/             backup (folder on this Mac, WebDAV, S3) · browse · restore
  projects/           worktrees, PRs, repository status, git cleanup
  search/             FTS5 (Korean trigram) + optional vector search
  http/app.ts         REST, SSE, access control
web/src/              React UI (channel list, To-dos, Lead, team channels, PRs, scripts, settings), PWA
desktop/              Mac app (Electron): first-run setup, menu bar, notifications
shared/               types and helpers shared by server and UI
```
</details>

## License

[PolyForm Noncommercial 1.0.0](LICENSE) — free to use and modify for **noncommercial purposes** (personal use, study, research, nonprofits). **Commercial use** (work at a company, paid services, resale) needs a separate license — please ask via [GitHub issues](https://github.com/webjihong/hivelane/issues).

Versions up to v1.0.2 were released under MIT and stay under MIT.
