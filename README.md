<div align="center">
  <img src="assets/icon.png" width="128" alt="Roam icon" />
  <h1>roam-desktop</h1>
  <p>Desktop app for <a href="https://github.com/roam-agent/roam-sdk">roam</a> — multi-tab AI agent sessions with profile management, built on Electron and embedding <code>@roam-agent/roam-sdk</code> directly in the main process (no CLI subprocess).</p>
  <p>
    <a href="https://github.com/roam-agent/roam-desktop/releases/latest"><img src="https://img.shields.io/github/v/release/roam-agent/roam-desktop?label=release" alt="Latest release" /></a>
  </p>
  <img src="assets/demo.gif" width="820" alt="Roam demo: asking the agent to create and run hello.py — streaming reply, thinking block, write-tool diff and bash output" />
</div>

## Installation

1. **Download** the package for your platform from the [GitHub releases page](https://github.com/roam-agent/roam-desktop/releases/latest):
   - **macOS**: `Roam-<version>.dmg` — open it and drag **Roam** into `/Applications`. The build is ad-hoc signed and not notarized, so on first launch use **right-click → Open** (or allow it under System Settings → Privacy & Security).
   - **Windows (x64)**: `Roam-<version>-win-x64.msi` — run the installer (accept the UAC prompt): it installs to `C:\Program Files\Roam` and adds a Start-menu shortcut; uninstall via Settings → Apps. New versions replace the old one in place. The build is unsigned, so SmartScreen may intervene on first run — **More info → Run anyway**.
2. **Authenticate** — add a provider token under Settings → Profiles (⌘, / Ctrl+,). Roam uses the same `~/.pi/agent` directory as the pi CLI and creates it on first use; an existing setup (and its sessions and profiles) is picked up as-is. On Windows that's `%USERPROFILE%\.pi\agent`.

## Usage

### Starting a chat

On launch you land on the **Roam** screen — type what you want to work on and press Enter (or click **New chat**, or press ⌘N/Ctrl+N anywhere). The first chat is a **project** chat: it asks for a **working folder**, the session's CWD where the agent reads and edits files. Every tab is one agent session; the + button at the end of the tab bar opens another, and tabs are switched with ⌘⇧[ / ⌘⇧] (Ctrl on Windows/Linux). Drafts and pending attachments are kept per-tab and park/restore as you switch.

The startup box completes while it types, before any session exists: **`@`** browses the folder the chat will open in (and attaches files with the paperclip on a row), **`/`** lists the prompt templates and skills that folder + profile resolve. Same menus, keys and look as the composer's — there are no "@" / "/" insert buttons.

The two/three cards under the box — **folder**, **profile**, **permissions** — open a picker hanging under the card; a pick applies, updates the card (the profile card also shows that profile's own model) and closes it, and clicking the card again folds the picker shut.

### Cowork tabs

Pick **Cowork** in the kind switch above the box (**Tab** toggles it, Shift+Tab still cycles permissions) or answer **Cowork tab** to the **New tab** dialog (⌘N): the folder card disappears — there is nothing to pick — and the button reads **Start cowork**. A cowork tab works in a **scratch workspace of its own**: the host mints `~/.roam-desktop/cowork/<YYYYMMDD-HHMMSS-xxxx>/` for that session (Windows: `%USERPROFILE%\\.roam-desktop\\cowork\\…`, override the home with `ROAM_DESKTOP_HOME`) and the agent runs there, so throwaway work never needs an empty folder to be prepared first.

The kind is **derived from where the session lives**, not stored: any session whose cwd is under `~/.roam-desktop/cowork` is a cowork tab, so resuming, forking or restoring one keeps the kind without a flag to migrate. In a cowork tab the CWD is never shown — the composer placeholder reads `Message pi… (cowork)` and the tab carries a ✦ mark — and there is **no Files panel at all**: a scratch workspace nobody picked is not something to browse, so the rail's Files button reads disabled, **View → Toggle File Tree** (⌘⌥B) is disabled, and the command palette has no *Toggle files* row. `/cd` is **disabled** in every surface: it is absent from the `/` menu, *Change folder…* is disabled (and absent from the command palette), and the host refuses it with *“A cowork tab stays in its own workspace, so /cd is disabled. Open a project tab to work in a folder.”*

A cowork tab has no folder to remember a profile for, so it **does not inherit one**: it always starts under the **app default profile** — the one marked *Make default* in **Settings → Profiles** (also what a fresh folder with no memory gets) — and the profile card above the box follows the kind switch, showing that default in Cowork and the folder's remembered profile in Project. That holds after the last tab closes too: the blank pane keeps the kind it was left on and re-resolves the profile from it, so a pane left on Cowork comes back under the app default rather than the newest session's folder profile. With no default profile set, starting a cowork tab reports that instead of guessing.

### The chat box

- The rounded 3-line input takes long drafts (they scroll inside); **Enter** sends, **Shift+Enter** is a newline, **Esc** stops the agent while it streams.
- **Paperclip** — attach files or folder paths to your message. Sent attachments come back in your own bubble as chips, each with a ↗ to open it and a **Save as…** pill beside it (a lone attachment keeps those words; in a group of files the pill drops its label and becomes a small export glyph in one aligned column, so six files don't stack six buttons — hover it or read its tooltip to see which file it saves): the dialog defaults into Downloads and **copies** — the original stays where you sent it from, so the chip never breaks. A snippet in an answer that names an existing file gets the same **Save as…**, next to its Copy.
- Pictures attached to a prompt render as thumbnails, with the same **Save as…** pill beneath them (the same copy, for the same reason).
- **⋯ menu** — per-session capabilities: rename, clone (branch with full history), change folder (`/cd` — disabled in a cowork tab), fork from message, rewind, and create/improve `AGENTS.md` (`/init`).
- **✎** — round-trip the draft through your external editor (also ⌘⌥E / Ctrl+Alt+E).
- **🎙 mic** — dictate into the draft with the OS's own recognizer (macOS Speech framework, Windows `System.Speech`) — no cloud round-trip, no model download. Click to start, speak, and the words stream into the box dimmed-until-settled above you; **⏎** stops and *keeps* the words (it never sends the turn), **Esc** throws the recording away, and ✓/✕ do the same with the mouse. A finished take lands where the caret was, space-padded. It also **listens in every language the machine is set up for**: macOS has one recognizer per language and none that spans them, and a recognizer handed the wrong language does not fail — it returns phonetically plausible nonsense, which is how a Mandarin take used to come back as English. So the take is probed in each candidate (System Settings → Dictation → Languages first, then the system languages), the one that actually heard words at a real confidence listens to the rest — with the audio it already heard replayed into it, so nothing is lost to the decision — and Settings → Dictation can pin a single language instead (*Follow the system* is the default). Windows has one engine per installed language pack and only one engine can hold the microphone, so there it picks the recognizer for the most likely language rather than racing them. macOS asks for Microphone and Speech Recognition once per app; if you have refused, the mic stays visible in amber and clicking it opens the privacy pane, and a build whose bundle never declared why it wants the microphone keeps a dim ringed mic that re-asks on click — a mic that has been shown never silently disappears. ⌘⇧D is the chord. The same mic sits beside the answer field of a question the agent asks (including its `Other` box), in the editor card, and in the **new-chat card's** tools row — the blank pane has no tab yet, so the first prompt is dictated there or not at all.
- **`/`** — typing a slash at line start pops the session-executable commands (extension commands, prompt templates, skills) with arrow-key selection. The path argument of `/export` and `/cd` gets the same file/folder picker as an `@` mention: it pops right after the command's space and completes cwd-relative paths (plus `~/`, typed `../`, and absolute paths; `/cd` lists directories only). Enter on a folder walks into it, Enter on a file completes the path.
- **Steering** — sending while the agent is still working queues the message as *steer* (redirect now) or *follow-up* (run after); the "⇢ next: …" chip in the status strip toggles the mode, ✕ clears the queue.

### Status strip & tool output

Above the chat box the status strip carries the model & thinking-level pickers (the model list offers every model the runtime has credentials for — the tab's profile models first, in their configured order — so a profile-created tab can switch to another model without editing the profile), a skills popover, manual compact (abortable), the queue chip, the last exchange's usage & cost, and a right-aligned context-usage gauge. In the transcript, thinking blocks and tool executions are collapsible rows — file edits render as colorful diffs, bash runs show their output.

### History sidebar (left)

All past sessions, newest first, with a search box matching titles and full transcript content — **↓** from the box walks into the results, **↑/↓** step, **Enter** opens the highlighted row (**Esc** releases the highlight, the ✕ clears the query). **⌘B** toggles the panel, **⌘R** (or the header ⟳) reloads it. Click a row to resume the session in a new tab — or to activate the tab if it's already open. Drag the panel's right edge to resize (double-click restores the default width); the width is persisted. Transcripts are not deletable from the UI.

A **cowork** session is marked with the cowork sparkle instead of the ordinary session glyph, and its meta line stops at `time · N msg`: its cwd is a scratch workspace the app minted (`~/.roam-desktop/cowork/…`), not a folder anyone chose, so there is none to print — and none in the row's tooltip either. Work in flight still wins the glyph slot (the live dot), so a cowork session that is currently working looks like any other running one. Rows are shaped main-side (`SessionListItemDTO.kind` from `isCoworkPath`), so the renderer never re-derives the kind.

### File tree (right)

The active session's working folder as a lazy tree. Agent edits appear automatically. The panel is headed by the `Files` title and the working folder's name — a cowork tab has none (see [Cowork tabs](#cowork-tabs): the rail button and ⌘⌥B are disabled there) — deliberately no fold control of its own: it is folded from the rail's **Files** button or **View → Toggle File Tree** (⌘⌥B / Ctrl+Alt+B), and that rail button reads as active (accent pill) exactly while the panel is on screen. Rows carry a caret, an amber folder glyph or a file glyph, and a mono name. Click a folder to expand it (folders aren't selected; the highlight marks a file), double-click any row to reveal it in Finder/Explorer, or **right-click any row** for *Attach to prompt* (the path lands in the composer as a chip), *Reveal in Finder*, and *Copy path*. Toggle with **View → Toggle File Tree** (⌘⌥B / Ctrl+Alt+B); the panel is drag-resizable, hides itself when no tab is open, and a folded panel leaves nothing floating over the chat.

### Profiles & settings

Profiles (model/provider credentials, in `~/.pi/profiles.json`, materialized to isolated agent dirs like the `pipi` CLI's) are managed from the native app menu; each tab shows its profile as a badge. A profile's models are edited as a row list: each row is a free-text model id with a **▾** drop list of the models the SDK reports for that profile's provider (the `roam --as <name> --list-models` data) — anything else can still be typed, so an off-catalogue endpoint stays usable. The first filled row is the default (badged); right-click a row for **Set as default** (moves it to the top) or **Remove model**; **+ Add model** holds up to three. **⌘,** opens Settings: **Editors** (picker of installed blocking-GUI editors for the ✎ button), **Compaction** (auto-compact on/off, compact-at threshold, context floor and window cap — the same controls as the TUI `/settings`). Light & dark themes follow the system by default; **⌘⇧L** (or the rail button) cycles System → Daylight → Midnight and the glyph shows the mode you are in — a monitor means the app is following macOS, sun/moon mean a pinned override, which Settings → Appearance also sets.

### Shortcuts

| | macOS | Windows/Linux |
| --- | --- | --- |
| New chat | ⌘N | Ctrl+N |
| Close tab | ⌘W | Ctrl+W |
| Previous / next tab | ⌘⇧[ / ⌘⇧] | Ctrl+Shift+[ / ] |
| Toggle history sidebar | ⌘B | Ctrl+B |
| Reload history list | ⌘R | Ctrl+R |
| Toggle file tree | ⌘⌥B | Ctrl+Alt+B |
| Edit draft in external editor | ⌘⌥E | Ctrl+Alt+E |
| Dictate into the draft | ⌘⇧D | Ctrl+Shift+D |
| Settings | ⌘, | Ctrl+, |
| Stop the agent | Esc | Esc |

Every button that has a shortcut shows the chord in its hover tooltip.

## Features

- **Multiple tabs**, one agent session per tab, in two kinds: a **project** tab works inside a folder you pick, a **cowork** tab gets its own scratch workspace under `~/.roam-desktop/cowork/<stamp>/` and never shows or changes a CWD (the kind is derived from that path, so it survives resume/fork/restore; `/cd` is disabled everywhere in it)
- **Session history sidebar** managed through SDK APIs (`SessionManager.listAll` / `search` / `deleteSession`): flat list ordered by last activity (newest first), a search box matching titles and full transcript content via the SDK, streaming indicator per open session, the active tab's session highlighted, click activates an already-open tab (or resumes into a new one); a row's hover ⋯/trash offers rename, fork, export and delete (a live tab is closed first, and a sweep already in flight cannot revive the deleted row); drag the panel's right edge to resize it (double-click restores the default; the width is persisted), reload the list with the header ⟳ button or ⌘R/Ctrl+R, and hide or show it with the header « button or ⌘B/Ctrl+B (hidden, only a » button remains at the window's edge). The listing is **cache-first** (`src/main/session-list.ts`): a full store sweep parses every transcript (~3 s / 650 MB on a big store), so the last finished listing is kept on disk and served in ~5 ms on launch and on every focus refresh, with one background sweep at a time (stale after 30 s) whose rows are pushed to the window — and on a cold store the sweep's partial rows stream in while it runs, so the list fills progressively instead of waiting blank. Searching costs the same sweep, so matches stream too: the first hits land in ~300 ms and the list keeps filling until the settled set arrives, and a newer query aborts the running sweep rather than queueing behind it.
- **Profile management** delegated to `@roam-agent/roam-sdk`'s pi-hub profile API (profiles in `~/.pi/profiles.json`), via the native app menu and a per-tab profile badge; a profile's model rows pair a free-text id field with a **▾** suggestion list fed by the SDK's `listAvailableModels` (typing any id stays legal), and a right-click row menu sets the default or removes the model
- Full streaming chat UI: markdown rendering, right-aligned gradient prompt bubbles with their attachment chips inside,
  one avatar + speaker line per turn, a thinking pill that previews its reasoning on one line while folded and
  opens to the full text, one-line tool receipts (icon · tinted tool chip ·
  argument summary · status), compaction and retry notices
- **Session capabilities** per tab, driven by SDK APIs — a "⋯" menu right of the paperclip in the composer: rename, clone (in-place branch with full history), change folder (`/cd` — disabled in a cowork tab, which has no folder to change), fork from message, rewind, create/improve `AGENTS.md` (`/init`)
- **Dialogs**: an agent's question (`ask_user` select/confirm/input) is modal for its tab and answered only through its own controls — a click outside no longer dismisses it, so a stray click can't cancel what the agent is waiting on. A yes/no question does answer to its buttons' keys, though (Enter = Yes, Esc = No), so the plan-mode entry prompt takes one keystroke; the app's own yes/no confirmations (e.g. the session-restart prompt after a package change) open on **Yes** and answer to **Enter = Yes** / **Esc = No**. An `ask_user` question that carries reading is drawn as a question card: header chip and "question i of n" dots, each option's name plus its description and a `Recommended` chip, an `Other` row that opens a typing field — with the dictation mic — and arrow/Enter answers on the highlighted row (Esc skips). Tab stays inside the box — it walks the dialog's own controls and wraps, so it can never hand focus back to the window behind the overlay.
- **Chat box**: a fixed 3-line rounded input (long drafts scroll inside) whose bottom strip carries the paperclip, the "⋯" session menu and the ✎ external-editor button on the left and a round Send (↑, Esc = Stop while streaming) on the right; the chatbox and its status line are per-tab — drafts and pending attachments park and restore as you switch tabs
- **Composer status strip** (above the chat box): model & thinking-level pickers (the model list shows all runtime-available models, the tab profile's own models first), skills popover (click to insert `/skill:name`), manual compact with abort-while-compacting, the send-mode/queue chip, the last exchange's usage & cost, and a right-aligned context-usage gauge
- **Slash-command menu**: typing `/` at the start of a line pops the session-executable commands (extension commands, prompt templates, skills) with arrow-key selection, like the TUI
- **Steering queue**: sending while the agent streams queues the message as steer or follow-up — the "⇢ next: …" chip in the status strip toggles the mode and ✕ clears the queue
- **Compaction settings** under Settings (⌘,) → Compaction: auto-compact on/off (default profile's agent dir, shared with pipi), compact-at threshold, context floor and context-window cap — same controls as the TUI `/settings`
- **External editor** for the chat draft: the ✎ button in the chat box's bottom strip (also ⌘⌥E / Ctrl+Alt+E) round-trips the draft through an external editor; Settings (⌘,) → Editors is a picker of installed blocking-GUI editors (VS Code, GVim, Sublime, Zed, …, probed on PATH plus the well-known install dirs — `/usr/local/bin`, `/opt/homebrew/bin` on macOS; the VS Code/VSCodium/Cursor/Sublime/Zed/Vim locations on Windows — since Finder/Dock/Start-menu launches get a minimal PATH), stored as absolute commands and re-resolved at spawn; the command is hand-editable (portable installs, wrapper scripts) with Reset restoring the detected one. There is no system default ($VISUAL/$EDITOR) — pick one explicitly. Terminal editors have no TTY here
- **Pinned chrome**: tab bar, composer status strip and input row never move — only the message area and the history list scroll, each independently
- **Tab & panel shortcuts** (⌘ on macOS, Ctrl elsewhere): ⌘N (or the ⌘T alias, or the + button — sits right after the last tab, pinned to the bar's right edge when the tabs overflow) for a new chat/tab, ⌘W close tab (on other windows, e.g. Settings, ⌘W closes the window; ⌘⇧W always closes the main window), ⌘⇧[ / ⌘⇧] cycle tabs, ⌘B toggle the history panel, ⌘R reload the history list, ⌘⌥E edit the draft in the external editor, ⌘, settings — buttons that have a shortcut show it in their hover tooltip
- Light & dark themes, following the system appearance by default: settings.json's `desktopTheme` is `system`/`light`/`dark`, and ⌘⇧L + the rail button cycle all three (the rail glyph shows the mode — monitor = follows macOS, sun/moon = pinned) with the choice persisted across launches
