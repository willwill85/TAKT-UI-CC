# Changelog

## Unreleased — layout cleanup + DockTerm rework

**TAKT in your Cloudflare account**
- `bash scripts/cloud.sh deploy <address>` puts the pages, names, labels, settings, paired devices and notifications into your own Cloudflare account, on no machine of yours. Your machines connect to it by themselves; conversations, terminals and files stay on them. See docs/CLOUD.md.
- Computers can be paired there too and get the full workbench in the browser.

**Phone: machines, labels and colours as on the computer**
- 对话 is grouped by machine, by label or by time. Every machine and label has the colour it has on the computer; sections and projects fold and stay folded. Machine and label filters can be combined.
- Labels can be made, renamed and recoloured on the phone.
- 运行, 文件, 机器, the new-conversation list and the head of a conversation show machine, project and label the same way.
- The send button no longer runs over the edge of the input box on narrow phones.

**TAKT on a server**
- TAKT can move from your computer to a server that is always on (`bash scripts/hub.sh move <server>`): projects, names, labels, settings and the phone page. The computer then only opens it over SSH, and the phone keeps working while the computer is off. Mac tools and Syncthing pause until it is back. `hub.sh back` undoes it. See docs/HUB.md.
- There the file panel, uploads and moves work on the machine itself, without a synced copy.
- The status bar and the phone show which computers are on.
- `scripts/link-machines.sh`: your machines reach each other over SSH, and with `--mount` see each other's disks as folders.

**A keyboard for the terminal on the phone**
- The terminal has an input line of its own: a tap opens the keyboard. A line goes out when you send it (Chinese input and dictation work), or every key at once with 逐键. ⌨ opens and closes the keyboard.
- 配对新设备: a paired phone can let another device in, without the computer.

**Overview, and the small things of every day**
- 总览 (⌘⇧O, or the button on top of the sidebar): the running conversations of all machines in four lanes, 等你确认 / 正在跑 / 做完没看 / 空闲. A card shows what Claude is doing right now, for how long, and the lines this turn added and removed. Questions are answered on the card (with the command they are about), replies and stopping too; everything also works with the keyboard. An answer names the question it was given for: if another one is on screen by then, nothing is sent.
- The sidebar says under each live conversation what it is doing, its question or Claude's last words, with the changed lines. A third view, 状态, groups by state; conversations can be pinned to the top.
- Saved prompts: a button in the input box, the same list on the computer and on the phone. Click to put one in, or send it at once.
- Select text in a conversation and 引用 it; the quote goes along with the next message.
- 顺便问: while Claude works, ask something on the side (Claude Code's `/btw`). It does not interrupt, and stays out of the conversation.
- 退回到这里 under each of your messages opens Claude Code's `/rewind` at that message. The conversation is cut there at once and the message is back in the input box.
- Background tasks show as a strip above the input box on narrow windows and on the phone, with their time and a stop button. A message Claude has not read yet is half transparent.
- New themes: Nord, Tokyo Night, Catppuccin (dark and light) and Gruvbox, the terminal in the same colours.
- ⌘/ shows every shortcut.
- Fixed: a conversation made with `/fork` (or `claude --bg`) runs in the background, and its tab showed the terminal's own empty session instead: wrong title, state and an empty conversation. The tab now follows the fork, and opening one that is running uses `claude attach` instead of a resume that can't work.
- Fixed: after a rewind, or when a message was sent more than two minutes after the last answer, the message could be missing from the conversation view until it was opened again (newer Claude Code versions write messages without the run they belong to).

- Phone: no empty strip below the page when TAKT is opened from the home screen of an iPhone. iOS makes a page with a transparent status bar too short, so TAKT no longer asks for one; an icon keeps what it was added with, so add it again. Until then the strip is smaller and has the colour of the page. The input box also sits right on the keyboard.

**Notifications on the phone, search in what was said**
- A paired phone can notify you when Claude waits for an answer or is done (Web Push, encrypted for that phone, no account or app needed). A tap opens the conversation; notifications already dealt with are taken back. Off until you turn it on: 机器 → 这台手机 → 开启通知. Notifications also say what Claude answered last.
- 不再通知 in the menu of a conversation silences it on the computer and on every phone.
- The search in the sidebar, in ⌘K and on the phone also finds what was said, in all conversations of all machines. A hit opens the conversation at that place, however far back. Each machine keeps the words of its own conversations in `~/.cache/takt-search` (about a thousandth of the transcripts, readable by you only); the first search reads them once, later ones take a fraction of a second.
- Stopping checks that Claude stopped: an open menu can take the first Esc for itself, so it is pressed again while the same turn still runs, and TAKT says when it did not help. A queued message that starts next is not cut off.
- Automatic closing leaves sessions alone in which a command Claude started still runs in the background (a build, a dev server).
- The macOS app's terminal names the server again while it reconnects; bash 3.2 swallowed the name and printed two broken characters.
- Watching the sessions costs a machine about a third less per look, and a look every 5 s instead of 2 s while no TAKT window is visible.

**Conversation: as much to read as in the terminal**
- 简洁 no longer folds a whole turn into one row. It reads in the order it happened: what Claude says between steps, then one row per group of steps with what it was for (the description Claude gave it), what it consisted of, failures and its own time.
- Changed files show with lines added and removed and the first changed lines; open one for the whole diff. The reason a step failed stands under its group.
- Background commands, subagents and monitors that end are named with their result (后台命令失败（退出码 1） · npm run build); the one that woke Claude names the divider of its turn.
- While Claude works, the running step shows its time and the status line at the end the task it is on, the turn's time and the tokens so far. A finished turn says how long it took, how many files it changed and when it ended.
- Scripts (Code Mode) count as running until their result arrives. An automatic compaction in the middle of a turn no longer makes the turn look finished. In 详细 each group shows its own time instead of the turn's, and step names are no longer cut off on a phone.

**TAKT on your phone (optional, off by default)**
- `bash scripts/remote-access.sh takt.example.com` puts a phone page on a host name of your own through a Cloudflare Tunnel: which conversations wait for you, run or are done, and the conversation itself with answering, sending, attachments and stopping. Phones are paired with a one-time QR code and can be removed at any time. Terminals, files, settings and MCP are not reachable through it. See [docs/REMOTE.md](docs/REMOTE.md).
- The "Trust this folder?" question of newer Claude Code versions counts as waiting for you.

**Conversation: subagents and background tasks**
- The subagents a turn starts stand under it as a card: what each one is doing right now, model, steps and time, live. A click opens its own conversation in a pane at the right, which follows along while it works.
- A column beside the conversation lists the plan (进度) and everything that runs in the background (subagents, background commands, monitors), finished ones folded. A background command opens with its output. On a narrow window the column becomes a chip above the input box; the button in the context bar opens and closes it and shows how many run.
- A running subagent or command can be stopped from there. TAKT does it through Claude Code's own `/tasks` panel, on the row of exactly that task; when two have the same name it stops nothing and says so.
- While only background subagents are left, the status line says how many Claude waits for instead of repeating the last command.

**Opening a conversation is faster**
- The end of every conversation is kept on this computer (`<TAKT_HOME>/chat-cache`, compressed, readable by you only, 80 conversations / 30 days) and shown at once, while the current state is fetched. A thin line on top shows that it is still loading; a conversation opened for the first time shows a placeholder instead of the "start Claude" greeting.
- Conversations whose Claude is running are read ahead in the background while TAKT is open, also those without a tab, and kept current (only what was added; one read at a time per machine). Opening one shows its latest state at once.
- Transcript pages and the reader itself travel compressed (about a third of the bytes).

**Fixes**
- After a page reload in a browser, the terminal answered old questions in the replayed output again and typed `1;2c0;276;0c` into the shell, which also broke starting Claude there.
- "Continued in another Claude window" no longer shows when only a note of Claude Code's own followed the last answer.

**Conversation: first message, pictures, links, scrolling, models**
- A message sent before Claude runs in the tab (a new tab, a conversation just reopened) starts Claude and goes out once its input box is there, instead of being refused or typed into the shell. A question Claude asks on the way is shown first; the message follows the answer.
- Pictures an answer or a message points at by path show as thumbnails (click to enlarge); web addresses and file paths are links also in inline code, in your own messages and in command output. Pictures on the web stay links and are never loaded unasked.
- Loading earlier turns keeps the text you are reading where it is, also in the macOS app (WebKit has no scroll anchoring), and goes on loading when you are already at the very top.
- The model menu lists versions (Opus 5.6, Opus 5.5 …) from what Claude Code on that machine knows; older ones under 更多型号.
- The prompt outline on the right also shows in 简洁. The "+" button opens the file chooser in the macOS app. Stopping a tab whose terminal is gone says so.

**The macOS app's terminal follows the theme**
- Light, dark and 跟随系统 also apply to the native terminal, and programs that ask are told (through tmux): a Claude Code whose theme is `auto` switches along. In a browser, colours meant for a dark terminal are darkened on the light themes.

**Terminal reconnect**
- After a network drop the tab no longer fills with mouse-escape garbage (`ESC[<35;…M`): the SSH launcher resets the terminal modes tmux left on and discards input queued during the outage. Dead links are detected in ~30 s instead of 90 s.

**Claude usage per account (UsageBar style)**
- Each machine's usage is read with Claude Code's own `/usage`: TAKT starts Claude Code in a hidden tmux server on the node (`tmux -L takt-usage`, apart from every terminal tab), types `/usage`, reads "Current session / Current week" off the screen and `/exit`s. No API calls, no credentials; the account (email, plan) comes from Claude Code's ~/.claude.json and its usage cache only adds exact reset times when it matches what /usage showed. Runs every 15 min while TAKT is open (设置 → 用量: 10 / 15 / 30 / 60 min or off), one machine at a time, never twice within a minute; offline machines are skipped.
- Status bar: one split ring per account (upper half 5-hour, lower half weekly remaining, amber ≤ 25 %, red ≤ 10 %); click for UsageBar-like cards with remaining %, reset countdowns, plan and machines (accounts shared by several machines are merged); machines without numbers (API-key / gateway logins) are listed in one line. The composer's context popover, the empty conversation and the home screen show the same numbers.

**Conversation no longer jumps while Claude works**
- "Working" was read from the last 14 lines of the screen only, so a todo list or output preview under the spinner flipped it to idle and back: the "正在思考" line and the running steps appeared and vanished. The spinner is now found above the input box, and a brief idle reading is held for 1.8 s.
- Todo lists below the spinner are no longer taken for streamed reply text; streamed text is kept through screen redraws and until the transcript delivers the same text (no gap in between).
- Thinking blocks stay one line (showing the newest thought while active) instead of opening and snapping shut.

**UI redesign (quieter, Prism-style)**
- Sidebar: header is just name + search (⌘K) + ⋯; a "新建对话" row (in the current tab's project); one "全部机器 ▾" dropdown holds the machine and tag filters; default view "最近" lists every conversation by time (今天 / 昨天 / 过去 7 天 …) with project + machine on the right, "项目" keeps the machine → project tree (counts only on hover); search highlights matches; settings and the machine manager moved to the bottom.
- Headless Claude Code runs (`claude -p` / SDK: title generators, scripted checks) no longer show up as conversations, and a continued session's "This session is being continued…" summary is not used as its title.
- Right panel: 目录 and 预览 are tabs with the full height (a button switches back to the split); it starts closed in the conversation view and on the home screen and opens by itself when a file is previewed; open/closed is remembered per view.
- Conversation: "(no content)" and repeated CLI notices are dropped, notices are one quiet line and long ones fold; turn times over 6 h show as "超过 6 小时" (they included waiting on background tasks); reply footers only on the latest reply (others on hover); content fades out under a floating composer; "回到最新" sits centered above it; a prompt outline on the right edge (hover for the list, Alt+↑/↓ to jump between questions); "展开 / 折叠全部步骤" moved to the context bar.
- Composer: model and thinking effort in one menu ("Opus 5.5 · 中") with a check on the current model; the context ring's popover also shows 5-hour / weekly usage with reset times (from Claude Code's own cache) and the ring turns amber / red when either runs low; send / stop follow the theme accent; Claude Code's prompt suggestion is back (placeholder + "Tab 填入", read from the tmux screen, never offered while Claude works); sending when no Claude runs in the tab asks first instead of typing into the shell.
- Empty conversation: greeting, where the tab lives, "启动 Claude" when Claude is not running, the project's other conversations and usage, with the composer centered right below. Home screen (no tab): greeting, 新建对话, recent conversations and machine status.
- Machines dialog: one card per machine with live status, latency and conversation count; the form opens only when editing or adding; machines can be deleted.
- Visual system: font sizes reduced to one scale (10 badges · 11 meta · 12.5 UI · 14 body · 16 · 20); monospace only for code, paths and commands; fewer outlines (status bar, badges); the sidebar is darker than the canvas in dark themes; the status bar hides Tailscale unless SSH is down and "修复连接" unless something is broken.
- Settings: 界面密度 (舒适 / 紧凑); the 对话宽度 slider works again (the conversation CSS overrode it).

**Layout**
- Tab bar: one compact `终端 | 对话` switch (⌘E) instead of four separate DockTerm toggles; rarely used actions moved into a `⋯` menu; tabs show machine badge + title, middle-click closes.
- One context bar under the tabs for both views (machine · path · status · actions) replaces the CLI hint bar and the DockTerm sub-bar.
- Right panel and status bar use short labels; details moved to tooltips (per-node SSH latency, MCP failures, sync backlog).
- Narrow windows (≤1280px) get slimmer side panels.

**Sidebar with many machines**
- Machine filter is a wrapping chip row (with session counts) instead of a segmented control that silently overflowed; hidden when there is only one machine.
- Fixed project groups being squeezed and clipped when the list overflows (flex-shrink + overflow:hidden).
- The list no longer jumps back to the top on every background refresh.
- Machine sections in the "all machines" view can be folded; "clear filters" link; duplicate "全部" tag chip removed.

**DockTerm (conversation view)**
- Incremental transcript reading: the node returns only bytes appended since the last poll, pre-compacted (tool results/images dropped), and the browser receives deltas (`epoch`/`ver`) — no more 512 KB over SSH every second.
- Full history: older messages page in when scrolling to the top (`/api/chat-history`), with the scroll position anchored.
- Correct transcript resolution: exact Claude project slug (no more showing a sub-project's conversation in the root tab), the Claude process's real cwd and `--session-id`/`-r` flag, transcripts shown by other tabs are excluded, `/clear` is followed. New tabs launch `claude --session-id <tab id>`.
- Status is read from the visible tmux pane only (stale "esc to interrupt" in scrollback no longer pins "working"); permission prompts show the whole dialog (command, diff) and support multi-select and free-text answers.
- Keyed rendering: messages are rendered once and updated by id, so text selection, scroll position and expanded blocks survive polling; reading older messages is never interrupted by auto-scroll; "N 条新消息" jump button.
- New Markdown renderer: fenced code with language + copy, headings inside paragraphs, nested/task lists, quotes, links, tables in a horizontal scroller.
- Composer: optimistic "sending" bubble, Enter delay scaled to paste size (long prompts were sometimes never submitted), Esc only interrupts when Claude is busy, ↑ history never overwrites a draft, confirm before sending to a shell without Claude, number keys answer prompts.
- Adaptive polling (1 s busy / 2 s idle / paused in background), per-tab view mode remembered across reloads.

**DockTerm: images, files, usage, model**
- Images in the conversation are shown inline: pasted screenshots (read from the node's transcript on demand and cached on the Mac), images returned by tools (e.g. `Read` of a PNG, screenshot MCP tools), `![](path)` and image paths mentioned in replies. Click for a full-size viewer.
- File paths in replies, user messages and tool rows (`Read`/`Edit`/`Write`) are links: click previews on the right, ⌘-click opens with the Mac app, ⌥-click reveals in Finder; CAD/EDA/office files open in their app directly.
- Everything is previewed/opened from the Mac's disk: the Syncthing mirror when the file is there, otherwise a one-time SSH copy into `~/.takt-ai/cache` (re-used while size/mtime are unchanged, pruned after 7 days). `open` only launches documents; code opens in the text editor; anything executable is only revealed.
- Usage (5-hour + weekly, like `/usage`) as two small rings inside the composer (yellow ≥ 75, red ≥ 90): fetched by the node from Anthropic's usage endpoint with its own Claude login when the conversation view opens and every 10 minutes — nothing is typed into the terminal and the token never leaves the node.
- Model + effort switch under the composer: shows what the conversation is actually using (from the latest reply), the model list (with supported effort levels) is fetched once per node; switching runs `/model` / `/effort` in that session, refused while Claude is busy.

**DockTerm: attachments, typing while Claude works, sidebar**
- Paste (⌘V) or drop images and files into the conversation: they appear as chips above the input (image thumbnails, file type + size, × to remove, click a failed one to retry) and upload immediately over SSH to `<session cwd>/.takt/uploads/` (git-ignored via a `*` .gitignore). Sending appends their paths so Claude reads them; sent messages show the attachments instead of the raw paths. Rich text that only carries a rendered picture (Excel, Word) still pastes as text.
- Typing while Claude works: the macOS app no longer moves keyboard focus to the hidden native terminal when the conversation view sends input (conversation input now goes through tmux on the node; the Swift side only focuses a visible terminal). Messages sent while Claude works are marked "排队中"; sending is held back while a permission prompt is open.
- Terminal-output image cards no longer pop up over the conversation view, and paths with dotted folders (`.takt/uploads`, `.cache`) are recognised.
- Sidebar hides sessions that never got a real title (opened but never used: "会话 1a2b3c4d", "<project> · 终端" …); they appear with their first prompt as title once used. Renamed sessions always show; Claude Code's own `ai-title` is used when a session has no text prompt.

**DockTerm: stuck "Pasting…", stale "排队中", menus under the terminal**
- Attachments are sent as `[附件] <path>` lines. A bare image path on its own line made Claude Code inline the image: it looks up the clipboard (`xclip -o`, which hangs forever on nodes where `xclip` is a copy-only shim, leaving "Pasting…" on screen) and drops any Enter that arrives meanwhile, so the message was never sent. Old messages with bare paths still render as attachments.
- Submitting a paste waits on the node until Claude Code's "Pasting…" footer is gone before pressing Enter; if it never clears (8 s), Enter is left out and the bubble turns red ("没有提交 · Claude Code 停在「Pasting…」") instead of pretending to be queued.
- Messages typed while Claude works are mostly handed over mid-turn as `queued_command` records, not user records: they are now shown in the conversation and clear their "排队中" bubble. A bubble that still has no transcript entry after Claude has been idle for 8 s is removed with a hint to look at the terminal.
- Attachments upload into the folder the Claude process actually runs in (falls back to the tab's folder), so Claude can read them without a permission prompt.
- Tag and ⋯ menus open at the top level of the page; menus from the sidebar stay inside the sidebar, and any dialog (incl. appearance settings) or menu that overlaps the macOS app's native terminal hides it while open — HTML can't be drawn over that native view.
- Machines in the sidebar (filter chips, machine headers) use a small server icon with a status dot instead of a plain dot, so they no longer look like project tags.

**Security**
- Restored the documented Host/Origin guard (HTTP + WebSocket) that went missing in `efd9650`: web pages can no longer drive the workbench API or type into terminals.
- HTML/SVG previews are served with a CSP sandbox so a page from a node can't call the workbench API.

**Fixes**
- Web terminal no longer duplicates its history on every reconnect; an ended session shows a notice and reconnects on key press.
- macOS app: implement JS `alert/confirm/prompt` panels (previously `confirm()` always returned false, e.g. deleting a session never worked).
- "桌面分屏" button crashed on missing elements.

## 1.0.0 — first public release

- Multi-node workbench: any number of Linux hosts, each with its own local mirror folder, Syncthing folder and MCP tunnel.
- Codex-style sidebar: machine switch, projects → conversations, tags with colour filter, "see all" folding, rename/delete.
- Local SQLite state store — the sidebar is served from the database and never loses entries when a server is offline.
- Persistent terminals (ssh + tmux) with auto-reconnect; native SwiftTerm engine in the macOS app, xterm.js/node-pty in the browser.
- Local file mirror with instant preview, drag & drop in/out of the terminal.
- One-click node provisioning including **automatic two-way Syncthing pairing**.
- Local MCP server with 23 tools, reverse-tunnelled to every node; generic multi-node watchdog with tunnel self-heal.
- Security hardening: loopback-only servers, Host/Origin validation, bearer-token auth on MCP, `mac_host_exec` = ask by default.
- Scripts: `install`, `start`, `stop`, `doctor`, `build-app`, `remote-bootstrap`.
