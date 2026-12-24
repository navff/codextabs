# Changelog

## 0.2.8 — 2026-12-24

- New logo: a plain circle with a command prompt inside, without the second outer ring.
- The button in the editor title bar that opens a new Codex tab is now a small round logo instead of "+".

## 0.2.7 — 2026-12-23

- Attach any file, not only images: the "+" button picks any files, and you can paste or drag them in (Shift+drag from the Explorer). Images go to the model as images; other files are passed to Codex as paths it reads from disk. Files picked with "+" or dragged from the Explorer are not copied; pasted or dropped files are saved to a temporary folder.
- Attached files show as cards with an icon, name and size in the input box, and as clickable chips in the sent message.
- Session titles in the history no longer include the attached-files list.

## 0.2.6 — 2026-12-23

- New setting `codexTabs.hiddenConfigWarnings` hides warnings about chosen config keys. By default it hides the false "unrecognized setting" warning for `computer_use.windows.always_allowed_app_ids`, which the ChatGPT desktop app writes on Windows ([openai/codex#49484](https://github.com/openai/codex/issues/49484)). Config warnings also get a "Don't show again" link.
- Commands are shown the way the agent wrote them: `powershell.exe -Command`, `cmd /c` and `bash -lc` wrappers, quoting artefacts and `$env:…=…;` preambles are removed; the full original command is in the tooltip.
- PowerShell steps get the same friendly titles as shell ones: Get-Content → Read, Get-ChildItem → Listed, Select-String → Searched.
- Paths inside the workspace are shown relative to it on Windows too.

## 0.2.5 — 2026-12-23

- Settings: "Choose from available models…" and "Choose from the efforts the model supports…" links open a picker filled from Codex, since VS Code settings cannot show a dynamic dropdown. Also available as commands.
- Default Mode shows readable labels (Default permissions, Read only, Agent, Full access).
- The chosen value shows in the Settings editor right away instead of after the field loses focus.

## 0.2.4 — 2026-12-23

- New settings `codexTabs.defaultModel` and `codexTabs.defaultEffort` choose the model and reasoning effort for new chat tabs; a model or effort that Codex does not offer is reported in the tab and ignored.

## 0.2.3 — 2026-12-23

- New icon: a `>_` prompt in a circle instead of a folder.

## 0.2.2 — 2026-12-23

- Warnings are now one compact line with a "Details" fold-out instead of a wall of yellow text; HTML error pages from proxies are stripped and the HTTP status is shown in the summary.
- The same warning is shown only once per tab; config warnings link to the line in `config.toml`.
- Error cards get a short title with collapsible details; "not signed in" (HTTP 401) errors offer Sign in buttons.

## 0.2.1 — 2026-12-23

- Finds the Codex CLI even when npm's global folder is not on `PATH` (Node tarballs, nvm, Volta, `%APPDATA%\npm`, …) and says once which folder to add to `PATH`.
- Chat tabs show a "Codex CLI is not installed" banner with Install, Retry and Set path buttons instead of failing silently.
- After "Install with npm", CodexTabs detects when npm finishes and reconnects every open tab without a reload.
- New command "CodexTabs: Install Codex CLI".

## 0.2.0 — 2026-12-23

- New chat interface instead of a terminal: Markdown answers, a timeline of commands, file edits with diffs, plans and web searches, inline approval cards, and an input box with image paste, model, reasoning effort and permission mode pickers.
- Talks to Codex through `codex app-server`; one server process is shared by all tabs.
- History comes from Codex itself, so sessions show their real first prompt; internal sub-agent sessions are hidden.
- Tabs survive window reloads and reload their conversation.
- Sign in with ChatGPT or an API key from the chat tab.
- The classic TUI is still available as "New Codex Session in Terminal (TUI)".

## 0.1.0 — 2026-12-23

- First release: Codex CLI sessions as editor tabs, session manager with Active and History sections, resume past or last session, rename and close sessions, settings for CLI path, extra args, split placement and history filter.
