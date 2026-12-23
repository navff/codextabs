# CodexTabs

Run several **OpenAI Codex CLI** sessions side by side — each one in its own tab in the editor area, just like regular files. A sidebar session manager shows what is running and lets you resume any past conversation in one click.

![CodexTabs icon](media/icon.png)

## Features

- **Codex in editor tabs.** Every session opens as a tab in the central editor area, not in the bottom panel. Split, drag and arrange them like any editor.
- **Parallel sessions.** Start as many as you need: `Codex 1`, `Codex 2`, … each with its own conversation.
- **Session manager.** The CodexTabs view in the activity bar lists:
  - **Active** sessions — click to jump to the tab, rename or close inline.
  - **History** — past Codex conversations for this workspace (read from `~/.codex/sessions`), titled by their first prompt. Click to resume it in a new tab (`codex resume <id>`).
- **Resume last session** with one button.
- Editor title button and keyboard shortcut **Ctrl+Alt+Shift+C** (**Cmd+Alt+Shift+C** on macOS) for a new session.

## Requirements

The [Codex CLI](https://github.com/openai/codex) must be installed and signed in:

```bash
npm install -g @openai/codex
codex login
```

If `codex` is not found, CodexTabs offers to install it.

## Commands

| Command | Description |
| --- | --- |
| `CodexTabs: New Codex Session` | Open a new Codex tab in the active editor group |
| `CodexTabs: New Codex Session to the Side` | Open a new Codex tab in a split |
| `CodexTabs: Resume Last Codex Session` | `codex resume --last` in a new tab |
| `CodexTabs: Resume Codex Session` | Pick a past session to resume |
| `CodexTabs: Rename Session` / `Close Session` | Manage the current session tab |
| `CodexTabs: Toggle History: This Workspace / All Projects` | Switch the History filter |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `codexTabs.codexPath` | `codex` | Command that starts the Codex CLI |
| `codexTabs.extraArgs` | `[]` | Extra arguments for every session, e.g. `["--model", "gpt-5-codex"]` |
| `codexTabs.openBeside` | `false` | Open new sessions in a split instead of the active group |
| `codexTabs.sessionsDir` | `""` | Codex session logs folder (defaults to `$CODEX_HOME/sessions` or `~/.codex/sessions`) |
| `codexTabs.historyLimit` | `30` | How many past sessions to show |
| `codexTabs.historyAllProjects` | `false` | Show history from all projects |
| `codexTabs.showEditorTitleButton` | `true` | Show the "New Codex Session" button in the editor title bar |

## How it works

Each session is a VS Code terminal placed in the editor area that runs the Codex CLI in the workspace folder. Nothing is proxied: Codex keeps using your own login, config (`~/.codex/config.toml`) and session logs.

## Development

```bash
npm install
npm test          # compile + unit tests
npm run package   # build codextabs-<version>.vsix
```

Press **F5** in VS Code to launch an Extension Development Host.

Releases: push a tag `vX.Y.Z`. GitHub Actions builds the `.vsix`, attaches it to a GitHub release and publishes to the VS Code Marketplace (`VSCE_PAT` secret) and Open VSX (`OVSX_PAT` secret) when those secrets are set.

## Disclaimer

CodexTabs is an independent community extension and is not affiliated with or endorsed by OpenAI.

## License

[MIT](LICENSE)
