[한국어](CHANGELOG.ko.md) · **English**

# Changelog

Versions follow [Semantic Versioning](https://semver.org/): **major.feature.fix** (e.g. 1.2.3). The middle number goes up only for big features; smaller features, improvements and fixes go up the last number.
The Mac app (DMG) for each version is published on [Releases](https://github.com/webjihong/hivelane/releases).

## Unreleased

### Changed
- **To-dos are grouped by topic.** Below *For you to decide*, each topic gets one line with the count at each stage and the total. Click it to see its to-dos with their current state and a four-step mark. The stages are *Not started · Being built · Checking · Ready to deploy* (before: *To send · Sent/In progress · Checking*). The second line shows the current state or result instead of the old reason for not sending. The Lead decides which items only need a production deploy; until then they stay in *Checking*.
- **What is left is split into two tabs: *To do & in progress* and *Ready to deploy*.** Items waiting for a deploy no longer mix with work in progress. Each tab shows its count, and your choice stays after a refresh. If search results are only in the other tab, you are told, and a link to a to-do opens the tab it is in.
- **One place for the sending order.** Drag in *Sending order*, or open a to-do and use ↑↓. *Not started* items inside a topic also show their place in the overall order.
- **New folders with very many files are shown as one line.** When a new folder holds more than 200 files, *Changed files* lists the folder once with its file count. Team details show up to 500 changed files and the total.
- **Changed-file entries are no longer added to meaning-based (vector) search.** They are only a path and line counts, yet could make up most of the vectors. Word search still finds them. Existing vectors are not deleted. To remove them and shrink the database, stop the server and run `npm run db:slim` ([steps, in Korean](docs/ko/SLIM_VECTORS.md)).

### Fixed
- **Reindexing with the same model no longer stops with an error.** If it fails partway or the server stops, the existing vectors are kept.
- **Numbered lists no longer show 1, 1, 1.** Numbers appear as written even with code boxes or paragraphs in between, and two-digit numbers are not cut off.
- **The server no longer freezes for moments, leaving Send and uploads unresponsive.** At the end of every team turn it read all new files and rewrote the whole list; with tens of thousands of files that could stop the entire server for over 10 seconds. Now only the differences are written, in small steps. Search, search index status, the *Storage* calculation and removing vectors from backups run on another thread. Finding which team opened a PR no longer rereads the whole history every 2 minutes, only new entries.
- **Messages don't get lost or sent twice.** If there is no answer for 20 seconds, your text and attachments stay and *Send again* appears. A resend is handled only once even if the first one did arrive. After 2 seconds you can cancel sending, and each attachment can be cancelled or retried. Text you add while waiting is kept.
- **You are told when the server isn't answering.** A bar at the top shows for how long and disappears when it answers.
- **Your requests are no longer refused because the Mac is busy.** If the access check can't finish in time, nothing is processed and the screen sends it again by itself. Unchecked requests are still never accepted.
- **The reason for a freeze is logged.** If the server stops for more than 2 seconds, the last request, query and job are written to `server.log` as `[stall]`. Queries over 1 second are logged too (without values).
- **Only the results you asked another organization for come back.** Once a team took on a request, all its later reports also went to the requesting organization, and its own lead stayed silent about them. Replies now follow the to-do number, not the team: the report that finishes the requested to-do is sent back once, and everything else is announced by the team's own lead. If one report covers both, both sides hear about it. Links left by older versions are cleaned up on first start.

## 1.10.0 — 2026-12-31

**If you use 1.9.0, please upgrade.** This version also tightens access checks: changes are accepted only from a screen a person is using.

### Upgrade notes
- **Back up first.** Settings › Backup › *Back up now*. The first start upgrades the database (small additions; existing teams, chats and settings are kept). There is no automatic downgrade: to go back to 1.9.0, restore that backup.
- **Restart the server on your Mac after upgrading.** Until then the old Inbox stays, a yellow **Server restart needed** banner appears and most of the new parts stay off. From the next update on, you can restart from Hivelane itself, also from your phone.
- **Scripts and `curl` can no longer make changes.** Changes, approvals and terminal input must come from the Hivelane app, your everyday browser or your own device over Tailscale. On the Mac use `http://127.0.0.1:4310`. If something is blocked, Hivelane says why and what to do.
- **New teams start with one person.** The old default for large changes and new features (PM + developer + QA) is gone. Existing teams, and roles and templates you made, are unchanged.
- **Two options start on:** *Hold phone notifications while you use the Mac* (Settings › Notifications) and *Auto-send* for to-dos (per organization). Both can be turned off.

### Added
- **To-dos.** Replaces the Inbox. One list follows each instruction from To send to In progress to Done. Questions, approvals and proposals are still at the top.
  - Of the things the Lead or a team decided on its own, only the ones you should know about appear, with *OK* and *Change*.
  - Your messages in the Lead chat show a small "1 to-do · In progress" label.
  - If the Lead forgets to record an instruction, the server does it, and messages that never became a to-do are listed.
  - A to-do missing from a team's plan is sent back once, then the Lead is told.
- **Automatic sending.** When a team finishes its work, the next to-do is sent in the order you set. You can turn it off per organization.
- **Restart the server from your Mac or phone.** Restart when idle, or now after seeing what will be interrupted. The new code is test-started with a copy of the database first. If the new server doesn't come up, a separate watcher brings back the previous build.
- **AI accounts from your phone.** Log in again, choose the default and Lead accounts, and change the switching order.
- **Login expiry.** You are told 7 days and 1 day before an AI account login ends. If a login is lost, teams on that account wait or switch, and the interrupted work continues after you log in again.
- **Super permission from your phone:** on, off and duration, confirmed twice, with a notice on your other devices.
- **Phone notifications wait while you use the Mac.** Only what you haven't seen after 3 minutes goes to the phone. Step away or lock the screen and it is sent at once.
- **Allow a whole site in the browser.** Allow one site instead of answering a card for each action. Payments are a separate switch per site, and file uploads still ask. Scripts that only read a page no longer ask.

### Changed
- **One person by default, plus one independent review.** Every kind of work now starts as a one-person team. Large changes and new features are asked to get one read-only review from a separate context before the final report. Risky areas still require a verifying role. The Lead must give a specific reason for a larger team.
- **Fewer repeated tests.** Teams run only the tests for what they changed; the full suite runs once, in CI or at the end.
- The Lead can compare time from instruction to report, merge and production by team make-up, before and after this change.
- **"Hide the window" for the browser** now keeps the same window alive. When a sign-in or another step needs you, the page you need appears, and it hides again when you're done.

### Fixed
- **The browser window closed at the end of a turn**, so there was no time to sign in.
- **Commands were stopped as "money" because of a word** in a file name, search or message. Only what the command or button does counts now, and the card shows what matched.
- **Writes outside the work folder were judged by text.** Test code and patterns were blocked by mistake. Now only real write targets count, and an approved command runs once.
- **Starting a login and not finishing it could erase the old one** (Codex accounts and external connections).
- On phones the Lead's *Thinking* card could hardly be folded. Now the whole top row folds and unfolds it, the open card takes at most a third of the screen, and it shrinks to one row while the keyboard is up. The background task card in team channels works the same way.
- An instruction sent at the moment a team finished its report was not delivered.
- The number on *What the Lead has learned* counted every organization. It now counts the current one and shows shared notes separately.
- AI account and organization settings overflowed on narrow phone screens.

## 1.9.0 — 2026-12-23

### Upgrade notes
- **Back up first.** Settings › Backup › *Back up now*. The first start upgrades the database (6 small additions; existing teams, chats and settings are kept). There is no automatic downgrade: to go back to 1.8.1, restore that backup.
- **Restart the server after upgrading.** Almost everything below is on the server. Until then a yellow **Server restart needed** banner appears and the new parts stay off.
- **Teams are now put together from roles, not from a fixed template.** The Lead picks roles from a list by *kind of work*. UI changes, small changes and edits to existing features get one developer. Large changes and new features get PM + developer + QA. Risky areas (production, payments, DB migrations, infrastructure, security) always need a verifying role. Your templates still work and their roles were added to the list.
- **New options start off:** *Operating hours* and *Split work that can be split and run it in parallel*, both per organization.
- **Super permission also turns on "Lead decides permission requests"** while it is active. It goes back to your setting when it ends.
- **Background commands behave differently.** When the Lead has answered, the turn ends at once even if a command it started is still running. Background tasks are stopped when the server stops, when a team ends or is cleaned up, and when the session has to be reopened because its tools or model changed.

### Added
- **"Answered · N background tasks running".** The Lead used to look like it was *thinking* for as long as a server or watch command it had started kept running, and its answer, the notification and the next message all waited.
  - Now the answer and notification arrive at once, and you can keep talking.
  - Each task shows its description, command (secrets masked) and running time, with a button that stops only that task and its child processes.
  - When a test or build finishes, the Lead picks up the result and continues by itself.
  - After 30 minutes you get one reminder. Nothing is stopped automatically.
  - Teams still wait for results they need before reporting, but your instructions now reach them while they wait.
- **Role assembly and kinds of work.** The proposal card shows the kind of work, the members and why. You can change them on the card, and the same safety rules are checked again.
- **A one-person team can grow midway.** If the job turns out bigger, it asks for more members. The same session becomes the PM and carries on.
- **Change a team's members after it was created** (standing and task teams). The conversation, work folder and branch stay. If the team is working, the change waits for a safe moment and can be cancelled.
- **Wait for another team.** A team can wait until another team reports done or its PR is merged, then starts by itself with that result. Circular waits are refused, and you can release a wait.
- **Splitting policy** (per organization, off by default, 2–5 lanes, 3 by default). The Lead and PMs first check whether a job has independent parts, and run them as several teams or several developers.
  - Overlapping files are detected before a team is proposed.
  - Developers in one team share a work folder, so each may only edit the files of their own lane. Edits made through shell commands can't be blocked.
  - Verification, approvals and resource limits stay the same. When the Mac is busy, work isn't split.
  - Results are recorded so split and unsplit work can be compared. Test, build and CI time doesn't shrink by splitting.
- **Operating hours** (per organization, off by default). Teams pause and resume at set times and days, with a grace period and exceptions. Instructions sent outside hours are kept and handled at the start.
- **The Lead can reopen a finished task team** and give it the next instruction, in the same conversation and work folder.
- **Where the time went:** each job shows time to first edit, hand-offs, queueing, commands and AI replies. Uncommitted changes show while a team works.

### Improved
- **"Thinking" says exactly what is happening:** a command running, the next step being worked out, or waiting for your approval, a heavy-command slot or a background task. Actions and watches share one card.
- **Super permission warns you 15 minutes before it ends** (optional) and tells you when it has ended.
- **Fewer repeated searches and tests in teams.** A PM's hand-off now includes the files already read and the checks already run, and PMs make small fixes themselves.

### Fixed
- **The Lead stayed "thinking" after its final answer** when publishing an artifact started a live-update watcher, or when Claude Code never signalled the end of the turn.
- **All tools were refused** in turns started by a background-task notification.
- **Read tools of connections were treated as writes** when their name starts with the service name, such as `notion-fetch`. Read-only roles couldn't use them.
- **Creating a team with several members could rarely fail** because two members got the same ID.
- **Reopening a team whose work folder had been deleted** now restores the folder.

## 1.8.1 — 2026-12-17

### Upgrade notes
- **Restart the server after upgrading.** The fix is on the server. Lead and team sessions don't need to be started again: the next turn picks it up.
- **Writes to shared artifacts now ask every time.** This covers artifacts shared with people, your organization or the public. *Always allow this connection* no longer covers them, because a change shows up at once for everyone it is shared with.

### Fixed
- **claude-artifacts writes were refused with "don't ask mode".**
  - **When:** publishing or editing an artifact that is already shared failed (`publish_files`, `edit_version`). It failed even after you allowed it on the Hivelane card.
  - **Why:** Claude Code asks a person to confirm every write to a shared artifact, and Hivelane sessions run in a mode that refuses such prompts.
  - **Fix:** sessions with claude-artifacts turned on now pass that confirmation only to calls you allowed through Hivelane (card or saved allowance). Everything else is still refused.
- **Changes to claude.ai account connections are logged.** Turning a connection on or off per organization is now recorded in the permission log and the server log. Before, there was no record of who turned it on or when.

## 1.8.0 — 2026-12-17

### Upgrade notes
- **Restart the server after upgrading.** Almost everything below is on the server: the Lead queue, watches, `terminal_run`, cost records, the CPU handling and the new settings. Until then a yellow **Server restart needed** banner appears and the new parts stay off.
- **Past costs are recalculated once, on the first restart.**
  - The DB is backed up first to `~/.hivelane/backups/pre-cost-recalc-<time>.db`.
  - Old values are kept and can be restored (`POST /api/costs/recalc/revert`, Mac only).
  - Records that can no longer be recalculated keep their old value and are marked.
  - Expect team and Lead totals to drop sharply: they had been inflated (see *Fixed*).
- **Cost display default:** decided once on first start. It is off when every AI account is a subscription (Pro, Max) login, and on if any account uses an API key. Change it in Settings › General › **Cost display**. Budgets and caps still apply when it is off.
- **CPU handling changed:** when only the CPU is busy, running turns are no longer cut off. New heavy commands (tests, builds) and new teams wait for a slot instead. Teams are paused only under memory pressure.
- **Terminal approval buttons mean something new:**
  - *Always allow this terminal (except risky commands)* now allows **every** ordinary command in that terminal, not just the same command.
  - *For this task* also covers the whole terminal and ends with the task.
  - Risky commands still ask every time.
  - Production SSH servers have no *Always* button unless you turn it on per organization in Settings › Connections.
  - Earlier "same command" allowances keep working.

### Added
- **Lead queue: keep talking while the Lead works.**
  - Messages sent while the Lead is thinking wait in a visible queue above the input.
  - Per message:
    - **Add to current work** (⌘Enter): it reaches the Lead at its next tool step.
    - **Handle first** (⇧⌘Enter): the current turn stops, and the stopped work resumes by itself afterwards (*Don't resume* cancels that).
    - Back to *In order*, plus edit, cancel and drag to reorder.
  - The queue survives restarts. Shortcuts can be changed in Settings › Shortcuts.
- **Watches: long waits leave the Lead free.**
  - The Lead registers a watch for a GitHub Actions run, PR checks, an ECS deploy or a detached terminal command, then ends its turn.
  - Watches are checked every 30 seconds (120-minute limit by default).
  - When one finishes, the Lead gets the result: conclusion, failed job and step, and the last log lines.
  - Active watches show above the input (👁) and can be cancelled there.
- **The Lead runs terminal commands with your OK (`terminal_run`).**
  - **The approval card shows** the terminal, the local folder or SSH host (production highlighted), the full command (secrets masked) and the reason.
  - **Choices:** once, this terminal for this task, always this terminal, or refuse.
  - **Running:** the Lead types the command, waits for the exit code and returns the last lines.
  - **When it stops:** if a password, a y/n prompt or a pager is waiting, it stops and hands over to you. It never runs while you are typing in that terminal.
  - **Pagers** (less, `AWS_PAGER`…) are turned off for that command only.
  - **Detached runs:** with `detach`, a long command runs without blocking and its result comes back as a watch event.
  - **Batch answers:** approval cards can be answered from your phone and in batches (*Allow all N* skips risky terminal cards).
  - **Records:** every run is in the permission log and leaves one line in the Lead chat, auto-allowed runs included.
- **Ending a team on your condition:** tell the Lead when a team should end ("end it once the tests pass"). The condition is recorded only with your own words. The team channel shows *🏁 Auto-finish on completion: … · Cancel*, and the Lead ends the team when the report meets it.
- **Cost display on/off** (Settings › General). When off:
  - **Hidden:** every $ amount on screen (team header, channel, members, finished teams, overview, progress estimate).
  - **Instructions:** the Lead and teams are told to report in AI minutes and tokens only.
  - **Still shown:** AI time, tokens and usage gauges.
- **Lead and team "thinking" area:**
  - **New look:** small centered text above the input (elapsed time, what it's doing now, time left) and a thin animated line on the input's top edge.
  - **Links:** *Actions n ▾ · Waiting n ▾ · Watching n ▾* open the timeline, queue and watches. They show ▾/▴, have tooltips, keyboard support and 32px touch targets.
  - **Empty lists** draw no link or card.
- **Lead actions show what they do:** each step has a title with its target, for example *Read: server/app.ts*, *Search: …* or *Ran in api: npm test*. Durations under 10 seconds show tenths of a second (*0.3 s*) instead of "0 s". Repeated steps fold into *×3*, failures show their first error line, and hovering shows the command.
- **`send_to_team` can mark a message as a new instruction** instead of the answer to the team's pending question. The question stays open.
- **`get_task_status` returns a summary by default**, with `detail: true` for everything. Big teams no longer overflow the output limit.

### Fixed
- **Costs were heavily over-recorded.** Claude Code reports a running total per session, and it was being added in full every turn. One team showed $6,134 against about $252 real. Only the increase is recorded now, and per-turn budget limits now account for what the session already spent.
- **Stall alarms after waiting for you:** time spent waiting for your answer, a finish confirmation or a pause no longer counts as a stall. Before, alarms like "stalled 267 min" fired right after you answered.
- **CPU pauses cut turns off, which then re-ran their tests.** This kept the CPU at 99%. See *Upgrade notes*.
- **Read-only tools were refused** in Lead turns started by a background-task notification: reading a log, `gh run view`, team status… Clearly read-only tools and commands are now allowed explicitly.
- **File-overlap alerts** compare only changes not yet merged into the base branch, between teams that are actually working. Before, hundreds of files already in `dev` were flagged.
- **Large idle sessions:** a session over 300k tokens that sat idle for an hour now restarts from a summary instead of rewriting the whole cache.
- **`terminal_run` with the AWS CLI** stopped in `less` and the next steps never ran.
- **Terminal approval cards kept coming back** when the Lead varied a command slightly. See *Upgrade notes*.

## 1.7.1 — 2026-12-16

### Upgrade notes
- **Restart the server after upgrading.** The terminal copy fix includes a new tmux setting. A restart applies it to terminals that are already open too.
- **Upgrade the Mac app** with `brew upgrade --cask hivelane` or the DMG. The floating-window fixes (restore, error screen, waiting for the server) are in the app itself.

### Fixed
- **Copying from terminals:**
  - **What was wrong:** dragging or double-clicking to select text in a terminal did not copy it. tmux mouse mode (kept for wheel scrolling) took the selection.
  - **Fix:** tmux now sends the selection to the screen, which copies it and shows *Copied to clipboard*. This works in terminals, in floating windows and in the Mac app's separate windows.
  - **New ways to copy:** ⌥+drag selects on screen and ⌘C copies. Right-click copies the selection, or pastes when nothing is selected.
- **Mac app separate terminal windows:**
  - **Wrong screen after a restart:** after a server restart with a new screen build, the windows could reopen as the whole app (narrow phone layout). A window now always opens its own terminal.
  - **Server unreachable:** the window shows *can't open · retry · close* and reopens by itself when the server is back.
  - **Reconnecting:** terminals reconnect automatically after a disconnect and show *reconnecting…*.
  - **Restoring at launch:** the app waits for a slow-starting server before restoring windows. Terminals that were closed are dropped from the list. With an older server, windows fall back to in-app floating windows.
- **Separate windows now show notices** such as *Copied to clipboard*.

### Internal
- A hidden test mode for the Mac app (`HIVELANE_TEST_HIDDEN=1`): no Dock or menu bar icon, invisible windows, no focus stealing. Automated tests no longer flash on screen.

## 1.7.0 — 2026-12-16

### Upgrade notes
- **Smaller Mac app: the DMG is 443MB → 131MB.** The AI executables are no longer bundled.
  - **On first run** the app downloads Claude Code: about 150MB, about 310MB unpacked. An internet connection is required.
  - **Codex** (about 155MB) is downloaded only when you turn on image generation. It is not downloaded at all if codex is already on this Mac (ChatGPT app, Homebrew …).
- **When upgrading an installed app**, the server downloads Claude Code once when it starts. Until it finishes, Lead and team runs wait; the screens and records stay usable.
- **Restart the server after upgrading.** The download banner needs the new server.
- **Installs from source are unaffected.** They keep using the executables in `node_modules`.

### Added
- **On-demand AI executables:** downloaded only from the official npm registry, at the exact version this app was built with.
  - **Verification:** each file is checked against the sha512 fingerprint in the app's lock data. A mismatch is discarded, never used.
  - **Storage:** files go to `~/.hivelane/bin/<package>@<version>/`. Only the current version is kept.
  - **Version changes:** when an update needs a new version, only that version is downloaded and the old one is removed.
  - **Interruptions:** an interrupted download resumes where it stopped.
  - **Running:** the executable permission is set and any quarantine flag is cleared. The executables keep their Anthropic / OpenAI Developer ID signatures.
- **First-time setup:** a new **AI executable (Claude Code)** step shows MB, MB total and time left, then opens the control room.
- **Download banner:** progress shows at the top of the control room, with **Retry** on failure.
- **Manual install** for blocked networks: put the downloaded file in place and click Retry, and it is verified and unpacked offline. See the Mac app guide, section 1-12.

### Fixed
- **Mac app language setting:** the server now saves the language chosen on the setup screen. The request was being refused before.

## 1.6.0 — 2026-12-16

### Upgrade notes
- **Restart the server after upgrading.** The run panel, document attachments, backup options and the new Lead activity card need the new server. Until then a yellow **Server restart needed** banner appears at the top and the new parts stay off.
- **Separate windows for floating terminals and the run panel need this version of the Mac app.** Run `brew upgrade --cask hivelane`, or install the DMG. Older apps and browsers use in-app floating windows instead.
- **Backups are smaller by default.**
  - Worktree cleanup patches (`archive/`) and the semantic search index are no longer included. Turn them back on in Settings › Backup.
  - The search index is rebuilt automatically after a restore.
  - New cleanup patches leave out binaries, data folders and large files, and keep a list of what they left out.

### Added
- **Shortcuts:** a new Settings › Shortcuts screen lists every action, with search, change and reset.
  - **Defaults:** ⌘/ for help, ⌘1–9 for organizations, ⇧⌘L for the Lead chat, ⌘J to switch AI ↔ terminal, ⌥⌘↓/↑ for team channels.
  - **Terminal:** ⌘T new, ⌘D / ⇧⌘D split, ⇧⌘] / [ tabs, ⇧⌘W close, ⌘F search, ⇧⌘S snippets, ⇧⌘P float.
  - **Snippets and scripts:** each one can get its own key.
  - **Clashes:** you're warned, and the key moves to the new action.
  - **Rules:** in text boxes and terminals only ⌘ combinations count, and Ctrl combinations always go to the shell.
- **Type straight into the chat:** on the Lead chat or a team channel, any letter you type goes into the input box, even if you haven't clicked it.
- **Run panel:** snippets and scripts started by shortcut show their progress and result in a card over the current screen.
  - **Status:** running, waiting for a heavy-command slot, success, or failure with the exit code and the last error line highlighted.
  - **Output:** live, with ANSI colours.
  - **Buttons:** stop, enlarge, copy, open in terminal, run again.
  - **Successes:** fold into a chip after a few seconds. **Failures:** stay open and notify you.
  - **Placement:** move the card by its header and resize it from any edge or corner. Position and size are saved.
  - **Recent runs (⇧⌘R):** reopen past output, even after a restart.
  - **Interactive commands** (vim, ssh logins, REPLs …) open in a terminal tab instead.
  - **Masking:** tokens and secrets in the output are hidden.
- **Floating terminals:** ⧉ on a terminal, or ⇧⌘P, floats it.
  - **Same session:** it stays usable on any screen and is the same tmux session, not a new shell.
  - **In the Mac app:** it's a real window you can put anywhere, including other monitors. By default it stays above Hivelane; 📌 keeps it above all apps. Windows reopen in the same place after a restart.
  - **Run panel in the Mac app:** one window with a tab per run.
- **Document attachments:** attach PDF, text, CSV, JSON, code, docx, xlsx and pptx to the Lead or a team, by clip button, drag or paste.
  - The Lead and teams read them directly. Office files also get a plain-text copy.
  - Attachments are removed when you delete the message.
- **Lead activity card:** while the Lead thinks you see one card with the elapsed time, what it's doing in plain words and the time left.
  - A small timeline of its actions opens from the card.
  - When the Lead answers, a line like "6 actions · 1m 12s" stays above the answer.
- **Remote access guide:** a new chapter 13 (English and Korean) covers:
  - phone setup from start to finish, and the owner account
  - what works remotely, and troubleshooting
  - Tailscale subnet routers and exit nodes, and a command cheat sheet
  - A help link was added to Settings › Remote access.

### Changed
- **Backups stream to WebDAV and S3,** so file size no longer matters. Previously a backup over 2 GiB failed.
- **Patch viewer:** shows which files were left out of a cleanup patch.

### Fixed
- **"e.steps is not iterable" screen error:** happened when the screen was rebuilt before the server restarted.
  - The screen now reads server data defensively, and errors are contained to the part that failed.
  - A server/screen version check shows the restart banner.
  - A test catches data-shape changes made without a version bump.
- **Huge patches:** a patch of several GB could break the patch viewer and the Lead's patch reading. Only the beginning is read now.

## 1.5.0 — 2026-12-15

### Upgrade notes
- **Restart the server after upgrading** so connections use the new token relay. You don't need to sign in again: sessions now reach external services through Hivelane on the Mac, which adds the current Keychain token to every request.
- **claude.ai account connections stay off by default.** You can now turn each one on per organization (Settings › Connections › *claude.ai account connections*). Nothing attaches until you do.
- **New organization options are off by default:** *Lead decides permission requests* and *Super permission*.
- **Deleting chat messages cannot be undone.** It also clears the matching AI session memory. Existing backups, notifications already sent, replies already delivered to other organizations and git commits still keep the text.

### Added
- **Super permission** (organization option, off by default). While it's on, every permission request from that organization's teams and Lead is allowed without asking. That includes blocked commands, production-command approvals, push, PR merge, releases, temporary tools, and external-connection writes, risky items and browser actions.
  - **Only money stays with you:** payments, purchases, subscriptions, transfers, refunds, payment methods, paid plans, ad spend, payment-type connection tools and browser pay/buy buttons.
  - **Safety sub-options** (on by default, can be turned off):
    - Block sending secrets or tokens outside.
    - Block force or delete pushes, pushes to protected branches, `rm -rf` on root and dropping databases.
  - **Turning it on and off:** only on the Mac, with a confirmation and a duration (1 hour, today, 7 days or until turned off). It switches itself off when the time runs out.
  - **Visibility:** a red **Super permission ON** banner at the top of the screen, with a one-click off, and a red ring on the organization icon.
  - **Record:** every automatic allow is logged in the team channel and in Settings › Organizations › *Permission decisions*.
  - **Precedence:** super permission, then the Lead's decision, then you.
- **Lead decides permission requests** (organization option, off by default). Command approvals and temporary-tool requests from teams go to that organization's Lead. The Lead allows them (once or for the task) or refuses them, always with a reason, and the team carries on right away.
  - **Goes back to you:** if the Lead doesn't decide within 5 minutes, or if you answer first in the team channel.
  - **Hard limits always stay with you:** secrets and credentials, force pushes, direct pushes to protected or base branches, payments, production deploys and infrastructure, and commands that are hard to undo.
  - **Test pre-releases:** a test pre-release on a repository that GitHub confirms is private can be decided by the Lead.
  - **Record:** every decision is kept in Settings › Organizations › *Permission decisions*, shown as cards. Long commands fold, and token-like strings are masked.
- **claude.ai account connections, per connection.** Settings › Connections lists the connections on each AI account's claude.ai sign-in (for example Notion, Google Sheets, Figma, Claude Docs) plus **claude-artifacts**.
  - **Per organization:** turn on each one, and choose whether the Lead uses it too.
  - **Warnings:** a ⚠ appears when an organization's AI account doesn't have that connection or must sign in to it on claude.ai.
  - **Approval rules:** the same as for other connections. For example, reading an artifact is immediate, and editing or publishing it needs approval.
  - **claude-artifacts** runs through the `claude` installed on the Mac. The built-in Artifact tool is always refused, so publishing goes through the approval card.
- **Follow-up questions in chat:** **↩** on any message, or **Ask about this part** after selecting text, quotes it in your next message. The Lead or team sees exactly which answer you mean, and the quote links back to the original.
- **Delete chat messages for good:** use 🗑 on a message, choosing this message, from here down, or several at once.
  - **What's removed:** the message from the conversation, search indexes, summaries and event copies; quotes of it; its attached images; and the AI session memory that contained it.
  - **Audit record:** only who deleted, when and how many messages. The content isn't kept.
- **What the Lead is doing while it thinks:** the "Thinking" bubble shows elapsed time, the task and estimate the Lead reported (new `report_progress` tool), the current step and recent actions. The Lead is told to report on anything longer than a minute.
- **Token gauge per account:** the usage at the top is now the AI account used where you are looking, either that team's account or the organization Lead's. It follows automatic account switches.
  - **Hover:** lists every account with its usage, reset time and where it's used.
  - **Stale values:** marked "as of N min ago".
  - **Unreadable usage:** shows why, for example login required or an API-key account.

### Changed
- **Connections use a token relay on the Mac** (`/mcp-proxy`). Sessions no longer carry a fixed token, so a new sign-in or refresh applies to running Lead and team sessions immediately.
  - **Refreshing:** tokens refresh 1 minute before they expire, and a 401 triggers one refresh and retry. A GitHub token imported from gh is re-imported.
  - **When refresh fails:** the connection is marked expired, you're notified, and the Lead and teams are told to ask you to sign in again.
- **Approval cards offer more choices:** Once, For this task, Always for this tool, Always for this whole connection (risky items excluded), Refuse and Always refuse this tool.
  - Allowed tools aren't asked again within the same task.
  - Pending cards can be allowed together.
- Make: only running and deleting scenarios count as risky.

### Fixed
- When a job the Lead assigned included your answer to a question (temporary tool, command approval, budget, confirmation), the finished result went to you instead of back to the Lead. The team now treats only actual instructions as "who asked".
- Usage for added accounts read as "unknown" for the first seconds after the server started; accounts are now read at startup.

## 1.4.0 — 2026-12-03

### Upgrade notes
- **claude.ai account connectors (Gmail, Drive, Calendar, Slack …) no longer attach to Hivelane sessions.** They used to join every Lead and team session regardless of organization. Connect the services you want again in **Settings › Connections**, and turn each one on per organization.
- **"My environment" teams** use the MCP servers from your own Claude Code only when the organization allows it (Settings › Organizations › *Allow my MCP servers for "My environment" teams*, off by default).
- **Plans must include AI-minute estimates.** `set_plan` refuses a plan with a step that has no estimate (`est_min`, or "~N min" in the step text). Plans made before the upgrade get a provisional estimate, and the team is asked once to fill them in.

### Added
- **Connections (MCP)**: Settings › Connections lets the Lead and teams use external services as tools.
  - **Sign-in first:**
    - GitHub uses **Import gh sign-in** (your gh CLI login on this Mac).
    - Notion and Make use **Sign in**.
    - Slack: copy one manifest, create the app "From a manifest", paste the Client ID and Secret, then sign in.
    - **Add your own** detects from the URL whether it supports sign-in, needs a token or needs no auth.
    - Entering a token yourself is kept under "Advanced".
  - **Tokens stay in the Mac Keychain**, never in the database, logs or backups. Sign-ins refresh automatically. **Test connection** lists the tools and sorts them into read, write and risky.
  - **Per organization:** turn each connection on and pick the account (one account per service), and decide whether the Lead uses it too.
  - **Per template role:** None, Read only or Write allowed.
  - **Approval rules:**
    - Reads are immediate.
    - An ordinary write asks once and is automatic after that.
    - Risky actions (merge, deploy, delete, payments, running scenarios or scripts) ask every time, unless you choose **Auto-approve this item**. You can revert that in Settings.
    - The Lead reads freely but asks for every write.
    - Approval cards appear in the team channel or the Lead chat and on your phone.
- **Browser control**: one browser per organization, running on the Mac.
  - The default is a **dedicated browser** with its own profile, so sign-ins never mix across organizations. You can instead attach to **your Chrome** through the Playwright extension.
  - Reading pages is immediate. Sending, saving, submitting, paying and deleting show an approval card with a screenshot of the current screen.
  - The AI never types passwords or verification codes. When a sign-in or CAPTCHA is needed, it asks you to sign in on the Mac, using **Open on the Mac to sign in**.
  - You can list allowed and blocked sites, and teams take turns in the browser.
- **Progress bars and AI-time estimates:**
  - Plans carry per-step estimates in AI minutes, never human work-days.
  - The bar fills by finished steps weighted by their estimates and creeps forward inside the current step, stopping at 90% of that step. It never goes backwards, and reaches 100% only when the team reports. It pauses and changes color while the team waits for you or is paused.
  - The team channel shows a large bar with the step list.
  - The Lead chat shows a foldable **In progress N** strip at the top, with teams waiting for you listed first.
  - The sidebar shows thin bars, and the overview shows each organization's furthest-behind team.
  - Hivelane records the real AI time and cost of every job and gives the PM similar past jobs as the basis for estimates.
- **Cross-organization replies**: when a request forwarded from another organization's Lead is handed to a team, the team's answer goes back to that Lead automatically. If the change needs a server restart, a "deployed" follow-up is sent after the restart.
- **"What the Lead learned"** is split into tabs per organization (shared + each organization).
- Terminal: selecting text (drag or double-click) copies it right away and shows "Copied to clipboard".
- Chat code blocks have a **Copy** button.

### Changed
- **Notifications: whoever gave the instruction notifies.** Each event produces one notification.
  - Work the Lead assigned: only the Lead notifies, with its conclusion and a link to the team. If the Lead hasn't passed it on within the fallback time (5 minutes by default), the team alert is sent instead.
  - Work you gave a team directly: only the team notifies.
  - Approvals, permissions and budget: the team notifies with a link to that card.
  - Failures and pauses: only the Lead notifies.
  - Settings › Notifications adds **Team alerts for Lead-assigned work** and the fallback time.
  - The same rule applies on screen: results of Lead-assigned work no longer add unread badges or "Now" items. The team channel record is unchanged.
- Chat input drafts are kept per conversation: one per organization for the Lead, one per team. Switching organizations no longer carries text (or attached images) across.
- All copy buttons use one helper. It falls back to the old copy method on phones over http, and if copying fails it selects the text for you.

### Fixed
- A task team waiting on a PM question wasn't woken when the Lead sent it an instruction; the instruction now answers the question. **Resume** no longer claims success when the question is still open.
- After a restart, the time a team had already worked was dropped from the progress measurement.
- Slack's redirect URL was empty in the setup guide on servers that hadn't restarted yet.

## 1.3.3 — 2026-12-02

### Fixed
- After splitting into organizations, the "unread replies" reminder (phone push, Mac notification) kept counting Lead answers you had already read, because it used the old single read marker while the screen marks them as read per organization. Reminders now count per organization and open that organization's Lead chat.

## 1.3.2 — 2026-12-02

### Fixed
- When a task team was waiting for **End task team**, an instruction from the Lead was queued but never delivered. The team now picks it up right away (questions meant for you — budget, approvals, tool permissions — still wait for you).
- Settings › Image generation showed only the current organization's projects and teams; it is a shared setting, so it now lists all of them, and the log shows team names.

### Changed
- Team and member costs are labeled **API-equiv. $…** with a tooltip: it is the token usage priced at Claude API rates, not a bill — with a Pro/Max subscription you are not charged this. The default budget is based on the same figure.
- README, website and user guide updated with new screenshots (organizations, End task team, image generation).

## 1.3.1 — 2026-12-01

### Changed
- Organization icons show a steady **working** mark (green ring and dot, no blinking) while that organization's teams or Lead are working.
- Finished teams, the "Clean up N" button, the finished-teams page, the cleanup log and the worktree/branch cleanup window now show only the current organization's items. Recent finished teams are kept per organization, so a busy organization no longer pushes another's out of the list.
- While worktrees and branches are being checked after a server restart, the button shows "Clean up …" instead of disappearing.

### Fixed
- A server running from the repository now also rebuilds the web screen when it restarts itself for a new version (otherwise the old screen stayed).

## 1.3.0 — 2026-12-01

### Task teams: you decide when they end
- When a task team reports **done**, it no longer ends by itself. An **End task team** button appears in the Lead chat and in the team channel; press it after checking the result. Need more? Just give the next instruction. The Lead asks whether to end it and only ends it (`finish_team`) when you tell it to.
- **Back to task teams**: reopen any finished team from the finished-teams page or its channel. It continues in the same PM conversation; if its worktree was cleaned up, it is recreated from the kept branch and the kept changes are restored.

### The Lead and GitHub PRs
- The Lead can now create, merge, edit and close GitHub PRs on any branch when you ask (it checks the PR's checks and target branch first). Repository and release operations and `git push` stay blocked.

### Organizations
- The organization switcher now hangs right under the **AI** button (terminals stay shared), and clicking an organization always switches — including from another organization's team channel and from the terminal, which now jump to that organization's **Now**.
- **Overview** has a **+ Create organization** card at the end. The cost on each card is now labeled as the total of active and recently finished teams.

## 1.2.0 — 2026-12-01

### Organizations (workspaces)
- Split unrelated work into **organizations**. Each one has its own **Lead** (conversation, session, brief, model), **standing and task teams**, **projects**, **proposals** and **Lead memory**. Records search, timelines and change history default to the current organization; the Lead looks across all of them only when you ask for "all". The resource engine, AI accounts, notification channels, terminals and shared tools stay common.
- **Switcher:** colored squares at the top of the far-left strip, **⌘1–9**, a picker at the top of the list on phones, and **Overview** (working teams, questions waiting for you, CPU/memory and today's cost per organization — never their content). Notifications show the organization name and open in it.
- **Per-organization priority:** a priority weight (100 = normal), "urgent goes first regardless of organization" (on by default) and "guarantee at least one team" (on by default; not in the red zone) — set in Settings › Organizations.
- **Between organizations:** blocked by default. A Lead forwards a message to another organization's Lead (`forward_to_org`) only when you tell it to, and can't act on other organizations' teams. Memory can be **Shared** (read by every Lead, deleted only by you).
- **Split for the first time — Settings › Organizations › "Back up and split":** nothing changes until you press it. Before splitting, the **database is backed up automatically** (`~/.hivelane/backups/pre-orgs-….db`), the current Lead writes a summary of ongoing and pending work (kept as a file) and continues in a new session, and the assignment happens in one transaction. It waits while teams are working. **You can undo it any time with "Merge organizations"** (which backs up again first) or by restoring the backup.
- Remote (phone): switching, overview, answering and talking to the Lead. Creating, moving, splitting and merging organizations are Mac-only.
- Upgrading is safe: on first start everything goes into one organization and works exactly as before.

### Image generation for teams
- New team tool **image_generate**: teams create PNGs (icons, sprites, concept art) with **Codex on this Mac, signed in with your ChatGPT subscription** — no API key. Files are saved only inside the team's work folder; Codex runs read-only; per-call and daily limits, a time limit and one-at-a-time queueing; clear messages for usage limits and `codex login`. Every call is logged on the team page. Turn it on in Settings › Image generation (Codex).

## 1.1.1 — 2026-12-01

### Added
- **Update now** for Homebrew installs: when a new version is out, the card on **Now** and the version line in **Settings** have an **Update now** button that runs `brew update` and `brew upgrade --cask hivelane` for you. It shows progress, success or failure with the brew output, and the server restarts on the new version once no team is working. DMG and source installs keep their usual instructions.

### Changed
- Terminal dashboard: host cards show the full `user@host`, and the hover buttons no longer take space from the text. The menu item reads "Keys" in English.

## 1.1.0 — 2026-12-01

### Terminal: SSH servers and a dashboard
- **SSH hosts and tunnels** as saved terminals: `user@host:port` or a `~/.ssh/config` alias, an optional key and a command after login; tunnels for port forwarding (`L` / `R` / `D`). Import hosts from `~/.ssh/config`. One login per server is shared, and keys and passwords are never stored.
- **Dashboard** like an SSH client home screen: a quick connect bar (find a saved host or type `user@host` and press Enter), group and host cards (connect, edit, files, ask the Lead to check), card/list view and sorting, running terminals at the top.
- **New host panel**: address, name and group, SSH port, username and key (pick one from `~/.ssh`, import a .pem or type a path). Pasting `user@host:port` fills the fields, and the ssh command is previewed.
- **SSH keys**: the keys in `~/.ssh` with type, fingerprint, permissions (one-click fix), ssh-agent status (Add) and which hosts use them; import a .pem with 0600. Keys are never deleted.
- **Port forwarding** page with an on/off switch per tunnel, and a **snippets** page to edit all snippets in one table.
- **Snippets** (⌘ Snippets) per group, with `{placeholders}` asked for when inserted; **Broadcast** typing to all visible panes; **find** (⌘F) and **save** output; an **SSH file panel** to browse, download and upload.
- **The Lead can look at your terminals**: list them, read their output and run read-only checks on an SSH server or local folder (uptime, df, logs, docker ps…). Commands that change things are typed into your terminal, never run by the Lead.

### Fixed
- The terminal screen could crash with "React error #300" when switching between the dashboard and a terminal.

## 1.0.5 — 2026-12-01

### Fixed
- Terminal ✎ rename did nothing in the Mac app (Electron cannot show the browser's prompt dialog). Names are now edited in place in the list, tabs and pane headers: Enter or click away to save, Esc to cancel.
- In light themes the buttons in the terminal group panel were white text on white.

### Changed
- ✎ and × in the terminal list only appear on mouse hover (always visible on touch devices).
- Dragging the tab that is already the only pane now explains that there is nowhere to move it and how to split instead; tab tooltips and the guide say the same.

## 1.0.4 — 2026-12-01

### Terminal
- Rename groups and terminals: double-click the name, use ✎ in the list, or double-click a tab.
- Saved terminals per group: a name, an optional subfolder and a start command (e.g. `api` · `api` · `npm run dev`). "Add open terminals" fills the list from what is open now. **▶ Run group** opens them all and runs each start command; ones already running are skipped.
- Tabs at the top for every terminal in the group. Drag a tab (or a pane's header) onto another pane and drop it on the left, right, top or bottom edge to dock it there, or in the middle to swap. The drop area is highlighted with a label while you drag. Layouts are saved per group and per device.

### Fixed
- With tmux, start commands were printed twice because they were typed before the prompt appeared.

## 1.0.3 — 2026-12-01

### Terminal
- New icon strip on the far left switches between **AI** and **Terminal** (phone: a "Terminal" tab at the bottom).
- Terminal groups: a name and a start folder (pick a project or type a path); every terminal opened in the group starts there. Several terminals per group, rename, close, fold.
- Split a terminal side by side or top and bottom (up to 4 panes); the layout is saved per device.
- Terminals keep running when you close the window. With tmux installed (`brew install tmux`) they also survive server restarts and updates.
- The phone can use terminals too, only for the registered owner account.

### Updates
- Hivelane checks GitHub for a new version on start and every 6 hours. A banner on the Inbox, the bottom of Settings and the menu bar show how to update for your install (Homebrew, DMG or source), plus one notification per new version.

### Language
- The Mac app's first setup screen lets you choose English or 한국어 (English by default). The choice is used for the menu bar, the control room's default language and AI replies.
- README, changelog and guides on GitHub are now English by default; Korean lives in README.ko.md, CHANGELOG.ko.md and docs/ko.

### Other
- Homebrew install and update (`brew tap` this repo, `brew trust`, `brew install --cask hivelane`), and an introduction site on GitHub Pages.
- License changed from MIT to PolyForm Noncommercial 1.0.0 for new versions (noncommercial use is free; commercial use needs a separate license). Versions up to 1.0.2 stay under MIT.

## 1.0.2 — 2026-11-26

### Fixed
- "Clean up team" failed when the worktree had already been removed: if the folder is gone or git no longer knows it, it is recorded as already cleaned and the team is archived. Git cleanup now also clears the team's worktree record when it removes a team folder.
- Instructions, answers and Lead chat were limited to 8,000 characters → now 100,000 (standing briefs 20,000), with a clear message before sending if you go over.
- When started as a service or Mac app, the server could not read the Mac language and defaulted AI replies and notifications to English → it now uses the Mac system language.
- Codex accounts showed up in the default and Lead account pickers.

### Changed
- AI accounts "Switch order": separate Claude and Codex lists, reordered by dragging rows (the row follows your pointer and the others slide aside; touch and keyboard work too).
- Creating, uploading to or editing a GitHub release is no longer hard-blocked: it runs once after a human approves that exact command. Deleting releases, merging PRs and the like stay blocked, and commands that cannot run even with approval are reported as "a human must run this" instead of asking for approval.

## 1.0.1 — 2026-11-26

### Korean and English
- UI language: Settings › Display › Language (한국어 / English). Saved per device; the first run follows the Mac/browser language. The Mac app's menu bar and first-run setup follow the Mac language.
- AI reply & notification language: Settings › Lead & engine. Set to English and the Lead, PMs and members answer in English, and notifications, errors and system messages are in English too (existing records stay as they are).
- English docs: README.en.md, docs/en (install, Mac app, user guide) and English screenshots.

### Also
- Team ids in text (tm-…, s-…) are shown as "team name · id" chips that open the team. Notifications write them as "name (id)".
- The app version is read from package.json and shown in the UI and integrations.
- "Clean up team": one button for finished, failed, paused, queued or waiting task teams (ends the conversation, saves worktree changes as a patch and deletes the folder while keeping the branch, moves the team to finished teams). Same in team details, the team channel and the finished-teams list; it replaces "Clean up worktree". The Lead does the same when you ask it to close a team (archive_team).

## 1.0.0 — 2026-11-26

The first official release.

### Lead and teams
- Hand work to the Lead AI in a chat and it proposes a team (PM, developer, QA, reviewer, models, budget); approve it and the team is created and gets to work.
- Each team works separately in its own git worktree, and its stage (Plan → Build → Check → Report), to-dos, what each member is doing and its cost are shown in real time.
- When a team gets stuck it posts a question, and you answer with buttons in the Inbox. Production DB and deploy commands run only after human approval.
- Standing teams: always-on teams you instruct directly without going through the Lead (checks, incident response) that revive themselves if they die.
- Lead engine: pauses and resumes teams based on CPU and memory, and queues heavy commands (tests, builds).

### AI accounts
- Connect multiple Claude accounts, pick an account per role, and see plan usage per account.
- Usage-based switching (Off · Notify, switch with one click · Switch automatically): past the threshold, the next account is borrowed, and the original returns once the limit resets. Ongoing conversations continue even when the account changes.
- Codex (OpenAI) accounts: run as Separate session members that a PM delegates work to (sandboxed to the worktree, network off).

### Records and backup
- Every conversation, tool run, changed file and summary is stored in SQLite, with Korean-aware search (optional vector search).
- Backup: a folder on this Mac, Synology NAS (connected folder or WebDAV) and AWS S3 (including compatible services); automatic every 30 minutes to weekly, skipped when nothing changed, number of backups to keep, read-only "Browse", and restore.

### UI
- Messenger-style web UI (Mac and phone); phone access limited to your own devices via Tailscale; web push, Slack and macOS notifications.
- Mac app (DMG): first-run setup guide, honeycomb menu bar icon (working / needs you), macOS notifications.
- PRs (checks, reviews, merging), repository status, script buttons, git cleanup, 11 themes and text sizes.
