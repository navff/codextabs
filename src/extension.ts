import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { HistorySession, defaultSessionsDir, loadHistory, makeTitle } from './history';

const NAME_PREFIX = 'Codex';

interface ActiveSession {
  terminal: vscode.Terminal;
  label: string;
  index: number;
  resumedId?: string;
  createdAt: Date;
}

function cfg() {
  return vscode.workspace.getConfiguration('codexTabs');
}

function sessionsDir(): string {
  const configured = cfg().get<string>('sessionsDir', '').trim();
  return configured || defaultSessionsDir();
}

function relativeTime(d: Date): string {
  const s = Math.round((Date.now() - d.getTime()) / 1000);
  if (s < 60) {
    return 'now';
  }
  const m = Math.round(s / 60);
  if (m < 60) {
    return `${m}m`;
  }
  const h = Math.round(m / 60);
  if (h < 24) {
    return `${h}h`;
  }
  const days = Math.round(h / 24);
  if (days < 30) {
    return `${days}d`;
  }
  return d.toLocaleDateString();
}

function quoteArg(a: string): string {
  if (/^[\w@%+=:,./-]+$/.test(a)) {
    return a;
  }
  return process.platform === 'win32' ? `"${a.replace(/"/g, '\\"')}"` : `'${a.replace(/'/g, `'\\''`)}'`;
}

/** Find an executable on PATH, the way a shell would. */
function onPath(cmd: string): boolean {
  if (path.isAbsolute(cmd)) {
    return fs.existsSync(cmd);
  }
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    for (const ext of exts) {
      if (dir && fs.existsSync(path.join(dir, cmd + ext))) {
        return true;
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Session manager
// ---------------------------------------------------------------------------

class SessionManager implements vscode.Disposable {
  private readonly sessions = new Map<vscode.Terminal, ActiveSession>();
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;
  private readonly disposables: vscode.Disposable[] = [];
  private checkedCli = false;

  constructor(private readonly ctx: vscode.ExtensionContext) {
    // Adopt Codex terminals restored after a window reload.
    for (const t of vscode.window.terminals) {
      if (t.name.startsWith(NAME_PREFIX)) {
        this.track(t, t.name);
      }
    }
    this.disposables.push(
      vscode.window.onDidCloseTerminal((t) => {
        if (this.sessions.delete(t)) {
          this.changed.fire();
        }
      }),
      vscode.window.onDidChangeActiveTerminal(() => this.changed.fire()),
    );
  }

  list(): ActiveSession[] {
    return [...this.sessions.values()].sort((a, b) => a.index - b.index);
  }

  get(t: vscode.Terminal): ActiveSession | undefined {
    return this.sessions.get(t);
  }

  findByResumedId(id: string): ActiveSession | undefined {
    return this.list().find((s) => s.resumedId === id);
  }

  private nextIndex(): number {
    const used = new Set(this.list().map((s) => s.index));
    let i = 1;
    while (used.has(i)) {
      i++;
    }
    return i;
  }

  private track(terminal: vscode.Terminal, label: string, resumedId?: string): ActiveSession {
    const m = /^Codex (\d+)$/.exec(label);
    const s: ActiveSession = {
      terminal,
      label,
      index: m ? Number(m[1]) : this.nextIndex(),
      resumedId,
      createdAt: new Date(),
    };
    this.sessions.set(terminal, s);
    this.changed.fire();
    return s;
  }

  private workingDir(): string | undefined {
    const editorUri = vscode.window.activeTextEditor?.document.uri;
    const folder = (editorUri && vscode.workspace.getWorkspaceFolder(editorUri)) || vscode.workspace.workspaceFolders?.[0];
    return folder?.uri.fsPath;
  }

  private async ensureCli(cmd: string): Promise<boolean> {
    if (this.checkedCli || onPath(cmd)) {
      this.checkedCli = true;
      return true;
    }
    const install = 'Install with npm';
    const anyway = 'Launch anyway';
    const pick = await vscode.window.showWarningMessage(
      `Codex CLI ("${cmd}") was not found on PATH. Install it with "npm i -g @openai/codex" or set "codexTabs.codexPath".`,
      install,
      anyway,
      'Open Settings',
    );
    if (pick === install) {
      const t = vscode.window.createTerminal({ name: 'Install Codex CLI' });
      t.show();
      t.sendText('npm install -g @openai/codex');
      return false;
    }
    if (pick === 'Open Settings') {
      void vscode.commands.executeCommand('workbench.action.openSettings', 'codexTabs.codexPath');
      return false;
    }
    if (pick === anyway) {
      this.checkedCli = true;
      return true;
    }
    return false;
  }

  async open(opts: { resume?: HistorySession | 'last'; beside?: boolean } = {}): Promise<ActiveSession | undefined> {
    const cmd = cfg().get<string>('codexPath', 'codex').trim() || 'codex';
    if (!(await this.ensureCli(cmd))) {
      return undefined;
    }

    const args = [...cfg().get<string[]>('extraArgs', [])];
    let resumedId: string | undefined;
    let cwd = this.workingDir();
    if (opts.resume === 'last') {
      args.unshift('resume', '--last');
    } else if (opts.resume) {
      resumedId = opts.resume.id;
      args.unshift('resume', resumedId);
      if (opts.resume.cwd && fs.existsSync(opts.resume.cwd)) {
        cwd = opts.resume.cwd;
      }
    }

    const index = this.nextIndex();
    const label = opts.resume && opts.resume !== 'last' ? `${NAME_PREFIX}: ${makeTitle(opts.resume.title, 40)}` : `${NAME_PREFIX} ${index}`;
    const beside = opts.beside ?? cfg().get<boolean>('openBeside', false);

    const terminal = vscode.window.createTerminal({
      name: label,
      cwd,
      iconPath: vscode.Uri.joinPath(this.ctx.extensionUri, 'media', 'codex.svg'),
      location: { viewColumn: beside ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active, preserveFocus: false },
      env: { CODEX_TABS: '1' },
    });
    const session = this.track(terminal, label, resumedId);
    session.index = index;
    terminal.sendText([cmd, ...args].map(quoteArg).join(' '), true);
    terminal.show(false);
    return session;
  }

  focus(s: ActiveSession): void {
    s.terminal.show(false);
  }

  async rename(s: ActiveSession): Promise<void> {
    const name = await vscode.window.showInputBox({ prompt: 'Session name', value: s.label });
    if (!name || name === s.label) {
      return;
    }
    s.terminal.show(false);
    // Give VS Code a moment to make this terminal the active one before renaming it.
    await new Promise((r) => setTimeout(r, 150));
    await vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name });
    s.label = name;
    this.changed.fire();
  }

  close(s: ActiveSession): void {
    s.terminal.dispose();
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
    this.changed.dispose();
  }
}

// ---------------------------------------------------------------------------
// Tree view
// ---------------------------------------------------------------------------

type Node =
  | { kind: 'group'; group: 'active' | 'history' }
  | { kind: 'active'; session: ActiveSession }
  | { kind: 'history'; session: HistorySession };

class SessionsTree implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  private history: HistorySession[] = [];
  private historyLoaded = false;

  constructor(private readonly manager: SessionManager) {
    manager.onDidChange(() => this.changed.fire(undefined));
  }

  refresh(): void {
    this.historyLoaded = false;
    this.changed.fire(undefined);
  }

  getHistory(): HistorySession[] {
    if (!this.historyLoaded) {
      const allProjects = cfg().get<boolean>('historyAllProjects', false);
      const folders = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [];
      this.history = loadHistory({
        dir: sessionsDir(),
        limit: cfg().get<number>('historyLimit', 30),
        cwds: allProjects ? undefined : folders,
      });
      this.historyLoaded = true;
    }
    return this.history;
  }

  getChildren(node?: Node): Node[] {
    if (!node) {
      const active = this.manager.list();
      const history = this.getHistory();
      if (!active.length && !history.length) {
        return []; // shows the welcome view
      }
      return [
        { kind: 'group', group: 'active' },
        { kind: 'group', group: 'history' },
      ];
    }
    if (node.kind === 'group' && node.group === 'active') {
      return this.manager.list().map((session) => ({ kind: 'active', session }) as Node);
    }
    if (node.kind === 'group' && node.group === 'history') {
      return this.getHistory().map((session) => ({ kind: 'history', session }) as Node);
    }
    return [];
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'group') {
      if (node.group === 'active') {
        const n = this.manager.list().length;
        const item = new vscode.TreeItem(`Active · ${n}`, vscode.TreeItemCollapsibleState.Expanded);
        item.iconPath = new vscode.ThemeIcon('zap');
        item.id = 'group-active';
        return item;
      }
      const all = cfg().get<boolean>('historyAllProjects', false);
      const item = new vscode.TreeItem(all ? 'History · all projects' : 'History', vscode.TreeItemCollapsibleState.Expanded);
      item.iconPath = new vscode.ThemeIcon('history');
      item.id = 'group-history';
      return item;
    }

    if (node.kind === 'active') {
      const s = node.session;
      const item = new vscode.TreeItem(s.label, vscode.TreeItemCollapsibleState.None);
      const isActive = vscode.window.activeTerminal === s.terminal;
      item.iconPath = new vscode.ThemeIcon('circle-filled', new vscode.ThemeColor(isActive ? 'charts.orange' : 'charts.green'));
      item.description = relativeTime(s.createdAt);
      item.tooltip = s.resumedId ? `${s.label}\nResumed session ${s.resumedId}` : s.label;
      item.contextValue = 'activeSession';
      item.command = { command: 'codexTabs.focusSession', title: 'Show Session', arguments: [node] };
      return item;
    }

    const h = node.session;
    const item = new vscode.TreeItem(h.title, vscode.TreeItemCollapsibleState.None);
    const showFolder = cfg().get<boolean>('historyAllProjects', false) && h.cwd;
    item.description = showFolder ? `${relativeTime(h.modifiedAt)} · ${path.basename(h.cwd!)}` : relativeTime(h.modifiedAt);
    item.iconPath = new vscode.ThemeIcon('comment-discussion');
    const md = new vscode.MarkdownString();
    md.appendText(h.title);
    md.appendMarkdown(`\n\n**ID:** \`${h.id}\`\n\n`);
    if (h.cwd) {
      md.appendMarkdown(`**Folder:** \`${h.cwd}\`\n\n`);
    }
    md.appendMarkdown(`**Last activity:** ${h.modifiedAt.toLocaleString()}\n\n_Click to resume in a new tab_`);
    item.tooltip = md;
    item.contextValue = 'historySession';
    item.command = { command: 'codexTabs.resumeSession', title: 'Resume', arguments: [node] };
    return item;
  }
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

export function activate(ctx: vscode.ExtensionContext): void {
  const manager = new SessionManager(ctx);
  const tree = new SessionsTree(manager);
  const view = vscode.window.createTreeView('codexTabs.sessions', { treeDataProvider: tree, showCollapseAll: false });
  ctx.subscriptions.push(manager, view);

  // Refresh history when Codex writes session logs.
  let timer: NodeJS.Timeout | undefined;
  const scheduleRefresh = () => {
    if (timer) {
      clearTimeout(timer);
    }
    timer = setTimeout(() => tree.refresh(), 1500);
  };
  let watcher: fs.FSWatcher | undefined;
  const startWatcher = () => {
    watcher?.close();
    watcher = undefined;
    try {
      const dir = sessionsDir();
      if (fs.existsSync(dir)) {
        watcher = fs.watch(dir, { recursive: true }, scheduleRefresh);
        watcher.on('error', () => undefined);
      }
    } catch {
      // Recursive watching is not available everywhere; terminal events still refresh the view.
    }
  };
  startWatcher();
  ctx.subscriptions.push({
    dispose: () => {
      watcher?.close();
      if (timer) {
        clearTimeout(timer);
      }
    },
  });
  view.onDidChangeVisibility((e) => e.visible && tree.refresh());

  const activeFrom = (arg: unknown): ActiveSession | undefined => {
    const n = arg as Node | undefined;
    if (n && n.kind === 'active') {
      return n.session;
    }
    const t = vscode.window.activeTerminal;
    return t ? manager.get(t) : undefined;
  };

  const pickHistory = async (): Promise<HistorySession | undefined> => {
    const items = tree.getHistory().map((h) => ({
      label: h.title,
      description: `${relativeTime(h.modifiedAt)}${h.cwd ? ' · ' + path.basename(h.cwd) : ''}`,
      detail: h.id,
      h,
    }));
    if (!items.length) {
      void vscode.window.showInformationMessage(`No Codex sessions found in ${sessionsDir()}.`);
      return undefined;
    }
    return (await vscode.window.showQuickPick(items, { placeHolder: 'Resume which Codex session?', matchOnDetail: true }))?.h;
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand('codexTabs.newSession', () => manager.open()),
    vscode.commands.registerCommand('codexTabs.newSessionToSide', () => manager.open({ beside: true })),
    vscode.commands.registerCommand('codexTabs.resumeLast', () => manager.open({ resume: 'last' })),
    vscode.commands.registerCommand('codexTabs.resumeSession', async (arg?: Node) => {
      const h = arg && arg.kind === 'history' ? arg.session : await pickHistory();
      if (!h) {
        return;
      }
      const open = manager.findByResumedId(h.id);
      if (open) {
        manager.focus(open);
      } else {
        await manager.open({ resume: h });
      }
    }),
    vscode.commands.registerCommand('codexTabs.focusSession', (arg?: Node) => {
      const s = activeFrom(arg);
      if (s) {
        manager.focus(s);
      }
    }),
    vscode.commands.registerCommand('codexTabs.renameSession', async (arg?: Node) => {
      const s = activeFrom(arg);
      if (s) {
        await manager.rename(s);
      } else {
        void vscode.window.showInformationMessage('Select a Codex session to rename.');
      }
    }),
    vscode.commands.registerCommand('codexTabs.closeSession', (arg?: Node) => {
      const s = activeFrom(arg);
      if (s) {
        manager.close(s);
      }
    }),
    vscode.commands.registerCommand('codexTabs.copySessionId', async (arg?: Node) => {
      if (arg && arg.kind === 'history') {
        await vscode.env.clipboard.writeText(arg.session.id);
        void vscode.window.setStatusBarMessage(`Copied ${arg.session.id}`, 3000);
      }
    }),
    vscode.commands.registerCommand('codexTabs.refresh', () => tree.refresh()),
    vscode.commands.registerCommand('codexTabs.toggleAllProjects', async () => {
      const current = cfg().get<boolean>('historyAllProjects', false);
      await cfg().update('historyAllProjects', !current, vscode.ConfigurationTarget.Global);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('codexTabs.sessionsDir')) {
        startWatcher();
      }
      if (e.affectsConfiguration('codexTabs')) {
        tree.refresh();
      }
    }),
  );
}

export function deactivate(): void {
  // Terminals are owned by VS Code; nothing to clean up.
}
