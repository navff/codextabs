# CodexTabs

Chat with **OpenAI Codex** in editor tabs. Open as many sessions as you like side by side, each with a clean chat interface: streaming answers, collapsible commands and diffs, and approval prompts. A sidebar session manager lists running sessions and lets you continue any past conversation in one click.

![CodexTabs chat](docs/screenshot.png)

## Features

- **Chat in editor tabs.** Every session is a tab in the editor area. Split, drag and arrange them like files.
- **Parallel sessions.** Run several Codex conversations at once; the sidebar shows which ones are working.
- **Readable transcript.** Markdown answers with code blocks and tables, a timeline of what Codex did (files read, commands run, edits with `+/−` stats and diffs, web searches, plans), and how long each turn took.
- **Approvals inline.** When Codex wants to run a command or change files, you get a card with *Allow*, *Allow for this session*, *Always allow* or *Deny*.
- **A real input box.** Enter to send, Shift+Enter for a new line, attach any files with "+", paste or drag them in (images go to the model as images, other files as paths Codex reads), pick the model, reasoning effort and permission mode, stop with Esc. Typing while Codex works adds your message to the running turn.
- **Session manager.** *Active* lists open tabs; *History* lists past conversations for this workspace, titled by their first prompt. Click one to continue it in a tab.
- **Survives reloads.** Open tabs come back with their conversation after a window reload.
- **Terminal mode too.** `CodexTabs: New Codex Session in Terminal (TUI)` opens the classic Codex TUI in a tab.

## Requirements

The [Codex CLI](https://github.com/openai/codex) 0.180 or newer:

```bash
npm install -g @openai/codex
```

If Codex is missing, the chat tab shows an **Install with npm** button; CodexTabs picks the CLI up as soon as npm finishes, no reload needed.

Sign in from the chat tab (ChatGPT account or API key) or run `codex login` once. CodexTabs talks to Codex through `codex app-server`, the same protocol the official IDE integration uses, so it shares your login, `~/.codex/config.toml`, MCP servers and session history with the CLI.

### "Installed, but `codex` is not found"

`npm install -g` puts commands into npm's global folder (`npm prefix -g`, plus `/bin` on macOS and Linux). If Node was installed from a tarball, with nvm or Volta, that folder is often not on `PATH`, so typing `codex` in a terminal fails.

CodexTabs does not depend on `PATH`: it also looks in npm's global folder, nvm, Volta, `~/.local/opt/node-*/bin`, `/usr/local/bin`, `/opt/homebrew/bin` and `%APPDATA%\npm`, and uses what it finds. It tells you once which folder to add to `PATH` so the CLI works in a terminal too, for example:

```bash
echo 'export PATH="$(npm prefix -g)/bin:$PATH"' >> ~/.bashrc && source ~/.bashrc
```

If Codex lives somewhere else, set `codexTabs.codexPath` to the full path of the executable.

### Example: Sol in Full access for every new tab

```json
"codexTabs.defaultModel": "gpt-6.2-sol",
"codexTabs.defaultMode": "full"
```

## Permission modes

| Mode | What Codex may do |
| --- | --- |
| Default permissions | Whatever `~/.codex/config.toml` says |
| Read only | Read files; asks before any change |
| Agent | Edit files in the workspace; asks before going outside it or using the network |
| Full access | Everything, without asking and without a sandbox |

## Commands

| Command | Description |
| --- | --- |
| `CodexTabs: New Codex Session` (Ctrl+Alt+Shift+C) | New chat tab in the active editor group |
| `CodexTabs: New Codex Session to the Side` | New chat tab in a split |
| `CodexTabs: Resume Last Codex Session` | Continue the most recent conversation |
| `CodexTabs: Resume Codex Session` | Pick a past conversation |
| `CodexTabs: Rename Session` / `Close Session` | Manage a tab |
| `CodexTabs: New Codex Session in Terminal (TUI)` | Classic terminal UI in a tab |
| `CodexTabs: Sign In to Codex` | Sign in with ChatGPT |
| `CodexTabs: Install Codex CLI` | Run `npm install -g @openai/codex` and pick it up |
| `CodexTabs: Choose Default Model for New Tabs` | Pick the default model from the models Codex offers |
| `CodexTabs: Choose Default Reasoning Effort for New Tabs` | Pick the default reasoning effort |
| `CodexTabs: Show Log` | Codex app-server log |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `codexTabs.codexPath` | `codex` | Command or full path of the Codex CLI. With the default, CodexTabs also searches npm's global folder and other common install locations |
| `codexTabs.defaultMode` | `default` | Permission mode for new tabs: `default`, `readOnly`, `auto` (Agent) or `full` (Full access) |
| `codexTabs.defaultModel` | `""` | Model for new tabs by Codex id, e.g. `gpt-6.2-sol`; empty = Codex default |
| `codexTabs.defaultEffort` | `""` | Reasoning effort for new tabs, e.g. `high`; empty = the model's default |
| `codexTabs.openBeside` | `false` | Open new tabs in a split |
| `codexTabs.historyLimit` | `30` | How many past conversations to list |
| `codexTabs.historyAllProjects` | `false` | List conversations from all projects |
| `codexTabs.hiddenConfigWarnings` | `["computer_use.windows.always_allowed_app_ids"]` | Config keys whose "unrecognized setting" warnings are hidden; the default is a known false warning ([openai/codex#49484](https://github.com/openai/codex/issues/49484)) |
| `codexTabs.extraArgs` | `[]` | Extra arguments for terminal (TUI) sessions |
| `codexTabs.sessionsDir` | `""` | Session logs folder, used only if the app-server cannot list sessions |
| `codexTabs.showEditorTitleButton` | `true` | "New Codex Session" button in the editor title bar |

## Development

```bash
npm install
npm test          # compile + unit tests
npm run package   # build codextabs-<version>.vsix
```

Press **F5** in VS Code to launch an Extension Development Host.

Pushes to `main` run tests and publish CodexTabs to the VS Code Marketplace. In the Navff publisher settings, configure Trusted Publishing for the GitHub repository `navff/codextabs` and workflow `ci.yml`. CI uses the version in `package.json` if it is newer than the Marketplace version. Otherwise it increments the published patch version in the runner only. Pull requests only build and test.

For GitHub releases, push a tag `vX.Y.Z`. GitHub Actions builds the `.vsix`, attaches it to a GitHub release and publishes to the VS Code Marketplace (`VSCE_PAT` secret) and Open VSX (`OVSX_PAT` secret) when those secrets are set.

## Publisher

CodexTabs is published on the VS Code Marketplace by [navff](https://marketplace.visualstudio.com/manage/publishers/navff).

## Disclaimer

CodexTabs is an independent community extension and is not affiliated with or endorsed by OpenAI.

## License

[MIT](LICENSE). Bundles [marked](https://github.com/markedjs/marked) (MIT).
