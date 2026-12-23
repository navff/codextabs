import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AppServer, ServerNotification, ServerRequest } from './appServer';
import { AuthState, ChatHost, ChatSession, ModelInfo, declineFor } from './chatPanel';
import { defaultSessionsDir, loadHistory, makeTitle } from './history';

function cfg() {
  return vscode.workspace.getConfiguration('codexTabs');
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
  return days < 30 ? `${days}d` : d.toLocaleDateString();
}

function quoteArg(a: string): string {
  if (/^[\w@%+=:,./-]+$/.test(a)) {
    return a;
  }
  return process.platform === 'win32' ? `"${a.replace(/"/g, '\\"')}"` : `'${a.replace(/'/g, `'\\''`)}'`;
}

function workingDir(): string | undefined {
  const editorUri = vscode.window.activeTextEditor?.document.uri;
  const folder = (editorUri && vscode.workspace.getWorkspaceFolder(editorUri)) || vscode.workspace.workspaceFolders?.[0];
  return folder?.uri.fsPath;
}

/** A past conversation, as shown in the History section. */
interface PastThread {
  id: string;
  title: string;
  cwd?: string;
  updatedAt: Date;
}

// ---------------------------------------------------------------------------
// Controller: owns the app-server and every chat tab.
// ---------------------------------------------------------------------------

class Controller implements ChatHost, vscode.Disposable {
  server: AppServer;
  readonly sessions = new Set<ChatSession>();
  private readonly byThread = new Map<string, ChatSession>();
  private readonly changedEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changedEmitter.event;
  private readonly historyEmitter = new vscode.EventEmitter<void>();
  readonly onHistoryChanged = this.historyEmitter.event;
  private modelsCache?: Promise<ModelInfo[]>;
  private authCache?: Promise<AuthState>;
  private loginWaiter?: (ok: boolean, error?: string) => void;
  private startFailureShown = false;

  constructor(
    readonly ctx: vscode.ExtensionContext,
    private readonly output: vscode.OutputChannel,
  ) {
    this.server = this.createServer();
  }

  get extensionUri(): vscode.Uri {
    return this.ctx.extensionUri;
  }

  log(line: string): void {
    this.output.appendLine(line);
  }

  private createServer(): AppServer {
    const command = cfg().get<string>('codexPath', 'codex').trim() || 'codex';
    const server = new AppServer({
      command,
      cwd: workingDir(),
      clientVersion: this.ctx.extension.packageJSON.version,
      log: (l) => l && this.log(l),
    });
    server.on('notification', (n: ServerNotification) => this.onNotification(n));
    server.on('request', (r: ServerRequest) => this.onRequest(r));
    server.on('exit', (code: number | null) => {
      this.log(`[app-server] exited with code ${code}`);
      this.modelsCache = undefined;
      this.authCache = undefined;
      for (const s of this.sessions) {
        s.serverExited();
      }
    });
    const start = server.start.bind(server);
    server.start = () =>
      start().catch((e: Error) => {
        this.reportStartFailure(command, e);
        throw e;
      });
    return server;
  }

  /** Recreate the server after settings that affect how it is launched changed. */
  restartServer(): void {
    this.server.dispose();
    this.modelsCache = undefined;
    this.authCache = undefined;
    this.startFailureShown = false;
    this.server = this.createServer();
  }

  private reportStartFailure(command: string, e: Error): void {
    this.log(`[app-server] failed to start: ${e.message}`);
    if (this.startFailureShown) {
      return;
    }
    this.startFailureShown = true;
    const install = 'Install Codex CLI';
    void vscode.window
      .showErrorMessage(
        `CodexTabs could not start "${command} app-server": ${e.message}. Install the Codex CLI (npm i -g @openai/codex) or set "codexTabs.codexPath".`,
        install,
        'Open Settings',
        'Show Log',
      )
      .then((pick) => {
        this.startFailureShown = false;
        if (pick === install) {
          const t = vscode.window.createTerminal({ name: 'Install Codex CLI' });
          t.show();
          t.sendText('npm install -g @openai/codex@latest');
        } else if (pick === 'Open Settings') {
          void vscode.commands.executeCommand('workbench.action.openSettings', 'codexTabs.codexPath');
        } else if (pick === 'Show Log') {
          this.output.show();
        }
      });
  }

  // ----------------------------------------------------------------- routing

  private onNotification(n: ServerNotification): void {
    const threadId: string | undefined = n.params?.threadId ?? n.params?.thread?.id;
    if (threadId) {
      this.byThread.get(threadId)?.handleNotification(n);
    }
    switch (n.method) {
      case 'account/login/completed':
        this.authCache = undefined;
        this.loginWaiter?.(!!n.params.success, n.params.error ?? undefined);
        void this.broadcastAuth();
        break;
      case 'account/updated':
        this.authCache = undefined;
        void this.broadcastAuth();
        break;
      case 'thread/started':
      case 'thread/name/updated':
      case 'turn/completed':
      case 'thread/archived':
      case 'thread/deleted':
        this.historyEmitter.fire();
        break;
    }
  }

  private onRequest(r: ServerRequest): void {
    const threadId: string | undefined = r.params?.threadId;
    const session = threadId ? this.byThread.get(threadId) : undefined;
    if (session) {
      session.handleRequest(r);
      return;
    }
    if (r.method === 'item/tool/call' || r.method === 'account/chatgptAuthTokens/refresh' || r.method === 'attestation/generate') {
      this.server.respondError(r.id, `${r.method} is not supported by CodexTabs`, -32601);
    } else {
      this.server.respond(r.id, declineFor(r.method));
    }
  }

  // ----------------------------------------------------------------- ChatHost

  bind(threadId: string, session: ChatSession): void {
    this.byThread.set(threadId, session);
    this.changed();
  }

  changed(): void {
    this.changedEmitter.fire();
  }

  newSession(): void {
    void this.open({});
  }

  models(): Promise<ModelInfo[]> {
    if (!this.modelsCache) {
      this.modelsCache = this.server
        .call('model/list', {})
        .then((res: any) =>
          (res?.data ?? [])
            .filter((m: any) => !m.hidden)
            .map(
              (m: any): ModelInfo => ({
                id: m.model ?? m.id,
                displayName: m.displayName ?? m.model,
                description: m.description ?? '',
                isDefault: !!m.isDefault,
                efforts: (m.supportedReasoningEfforts ?? []).map((e: any) => e.reasoningEffort),
                defaultEffort: m.defaultReasoningEffort ?? '',
              }),
            ),
        )
        .catch((e) => {
          this.modelsCache = undefined;
          throw e;
        });
    }
    return this.modelsCache;
  }

  auth(): Promise<AuthState> {
    if (!this.authCache) {
      this.authCache = this.server
        .call('account/read', {})
        .then((res: any): AuthState => {
          const a = res?.account;
          if (!a) {
            return { signedIn: !res?.requiresOpenaiAuth };
          }
          return { signedIn: true, label: a.type === 'chatgpt' ? a.email ?? 'ChatGPT' : a.type };
        })
        .catch((e) => {
          this.authCache = undefined;
          throw e;
        });
    }
    return this.authCache;
  }

  private async broadcastAuth(): Promise<void> {
    const auth = await this.auth().catch(() => undefined);
    if (auth) {
      for (const s of this.sessions) {
        s.postAuth(auth);
      }
    }
  }

  async login(kind: 'chatgpt' | 'apiKey'): Promise<void> {
    if (kind === 'apiKey') {
      const apiKey = await vscode.window.showInputBox({ prompt: 'OpenAI API key', password: true, ignoreFocusOut: true });
      if (!apiKey) {
        return;
      }
      await this.server.call('account/login/start', { type: 'apiKey', apiKey });
      this.authCache = undefined;
      return;
    }
    const res = await this.server.call('account/login/start', { type: 'chatgpt' });
    if (res?.authUrl) {
      await vscode.env.openExternal(vscode.Uri.parse(res.authUrl));
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Waiting for ChatGPT sign-in in your browser…', cancellable: true },
      (_p, token) =>
        new Promise<void>((resolve) => {
          const done = (ok: boolean, error?: string) => {
            this.loginWaiter = undefined;
            clearTimeout(timer);
            if (!ok && error) {
              void vscode.window.showErrorMessage(`Codex sign-in failed: ${error}`);
            }
            resolve();
          };
          const timer = setTimeout(() => done(false), 10 * 60 * 1000);
          this.loginWaiter = done;
          token.onCancellationRequested(() => {
            if (res?.loginId) {
              this.server.call('account/login/cancel', { loginId: res.loginId }).catch(() => undefined);
            }
            done(false);
          });
        }),
    );
    this.authCache = undefined;
  }

  // ----------------------------------------------------------------- sessions

  findByThread(threadId: string): ChatSession | undefined {
    return this.byThread.get(threadId);
  }

  list(): ChatSession[] {
    return [...this.sessions].sort((a, b) => a.index - b.index);
  }

  adopt(panel: vscode.WebviewPanel, opts: { threadId?: string; cwd?: string; title?: string }): ChatSession {
    const session = new ChatSession(this, panel, opts.cwd ?? workingDir(), opts.threadId, opts.title);
    this.sessions.add(session);
    session.onDidDispose(() => {
      this.sessions.delete(session);
      if (session.threadId && this.byThread.get(session.threadId) === session) {
        this.byThread.delete(session.threadId);
      }
      this.changed();
    });
    this.changed();
    return session;
  }

  async open(opts: { thread?: PastThread; beside?: boolean }): Promise<ChatSession | undefined> {
    if (opts.thread) {
      const existing = this.byThread.get(opts.thread.id);
      if (existing) {
        existing.reveal();
        return existing;
      }
    }
    const beside = opts.beside ?? cfg().get<boolean>('openBeside', false);
    const panel = vscode.window.createWebviewPanel(
      ChatSession.viewType,
      'Codex',
      { viewColumn: beside ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, 'media')] },
    );
    const cwd = opts.thread?.cwd && fs.existsSync(opts.thread.cwd) ? opts.thread.cwd : workingDir();
    return this.adopt(panel, { threadId: opts.thread?.id, cwd, title: opts.thread?.title });
  }

  /** Past threads for the History section (app-server first, rollout files as fallback). */
  async history(): Promise<PastThread[]> {
    const limit = cfg().get<number>('historyLimit', 30);
    if (limit <= 0) {
      return [];
    }
    const allProjects = cfg().get<boolean>('historyAllProjects', false);
    const folders = vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath) ?? [];
    try {
      const res = await this.server.call('thread/list', {
        limit,
        sortKey: 'updated_at',
        sourceKinds: ['cli', 'vscode', 'appServer', 'unknown'],
        cwd: allProjects || !folders.length ? null : folders,
      });
      return (res?.data ?? [])
        .filter((t: any) => !t.parentThreadId && !t.ephemeral)
        .map(
          (t: any): PastThread => ({
            id: t.id,
            title: makeTitle(t.name || t.preview || '(empty session)'),
            cwd: t.cwd,
            updatedAt: new Date((t.updatedAt ?? t.createdAt ?? 0) * 1000),
          }),
        );
    } catch (e) {
      this.log(`[history] thread/list failed, reading rollout files: ${(e as Error).message}`);
      const dir = cfg().get<string>('sessionsDir', '').trim() || defaultSessionsDir();
      return loadHistory({ dir, limit, cwds: allProjects ? undefined : folders }).map((h) => ({
        id: h.id,
        title: h.title,
        cwd: h.cwd,
        updatedAt: h.modifiedAt,
      }));
    }
  }

  dispose(): void {
    for (const s of [...this.sessions]) {
      s.dispose();
    }
    this.server.dispose();
    this.changedEmitter.dispose();
    this.historyEmitter.dispose();
  }
}

// ---------------------------------------------------------------------------
// Sessions tree
// ---------------------------------------------------------------------------

type Node = { kind: 'group'; group: 'active' | 'history' } | { kind: 'active'; session: ChatSession } | { kind: 'history'; thread: PastThread };

class SessionsTree implements vscode.TreeDataProvider<Node> {
  private readonly emitter = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.emitter.event;
  private past: PastThread[] = [];
  private loading?: Promise<void>;
  private stale = true;

  constructor(private readonly c: Controller) {
    c.onDidChange(() => this.emitter.fire(undefined));
    c.onHistoryChanged(() => this.refresh());
  }

  refresh(): void {
    this.stale = true;
    this.emitter.fire(undefined);
  }

  pastThreads(): PastThread[] {
    return this.past;
  }

  private async load(): Promise<void> {
    if (!this.stale) {
      return;
    }
    if (!this.loading) {
      this.loading = this.c
        .history()
        .then((p) => {
          this.past = p;
        })
        .catch(() => undefined)
        .finally(() => {
          this.stale = false;
          this.loading = undefined;
        });
    }
    return this.loading;
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (!node) {
      await this.load();
      if (!this.c.sessions.size && !this.past.length) {
        return [];
      }
      return [
        { kind: 'group', group: 'active' },
        { kind: 'group', group: 'history' },
      ];
    }
    if (node.kind === 'group' && node.group === 'active') {
      return this.c.list().map((session) => ({ kind: 'active', session }) as Node);
    }
    if (node.kind === 'group' && node.group === 'history') {
      return this.past.map((thread) => ({ kind: 'history', thread }) as Node);
    }
    return [];
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'group') {
      if (node.group === 'active') {
        const item = new vscode.TreeItem(`Active · ${this.c.sessions.size}`, vscode.TreeItemCollapsibleState.Expanded);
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
      const item = new vscode.TreeItem(s.title, vscode.TreeItemCollapsibleState.None);
      item.id = `active-${s.index}`;
      const color = s.busy ? 'charts.orange' : s.active ? 'charts.blue' : 'charts.green';
      item.iconPath = new vscode.ThemeIcon(s.busy ? 'loading~spin' : 'circle-filled', new vscode.ThemeColor(color));
      item.description = s.busy ? 'working' : relativeTime(s.createdAt);
      item.tooltip = s.threadId ? `${s.title}\n${s.threadId}` : s.title;
      item.contextValue = 'activeSession';
      item.command = { command: 'codexTabs.focusSession', title: 'Show Session', arguments: [node] };
      return item;
    }

    const t = node.thread;
    const open = this.c.findByThread(t.id);
    const item = new vscode.TreeItem(t.title, vscode.TreeItemCollapsibleState.None);
    item.id = `history-${t.id}`;
    const showFolder = cfg().get<boolean>('historyAllProjects', false) && t.cwd;
    item.description = (open ? 'open · ' : '') + (showFolder ? `${relativeTime(t.updatedAt)} · ${path.basename(t.cwd!)}` : relativeTime(t.updatedAt));
    item.iconPath = new vscode.ThemeIcon('comment-discussion');
    const md = new vscode.MarkdownString();
    md.appendText(t.title);
    md.appendMarkdown(`\n\n**ID:** \`${t.id}\`\n\n`);
    if (t.cwd) {
      md.appendMarkdown(`**Folder:** \`${t.cwd}\`\n\n`);
    }
    md.appendMarkdown(`**Last activity:** ${t.updatedAt.toLocaleString()}\n\n_Click to continue in a tab_`);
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
  const output = vscode.window.createOutputChannel('CodexTabs');
  const c = new Controller(ctx, output);
  const tree = new SessionsTree(c);
  const view = vscode.window.createTreeView('codexTabs.sessions', { treeDataProvider: tree });
  ctx.subscriptions.push(output, c, view);

  ctx.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(ChatSession.viewType, {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel, state: any) {
        c.adopt(panel, { threadId: state?.threadId, cwd: state?.cwd });
      },
    }),
  );

  view.onDidChangeVisibility((e) => e.visible && tree.refresh());

  const sessionFrom = (arg: unknown): ChatSession | undefined => {
    const n = arg as Node | undefined;
    if (n && n.kind === 'active') {
      return n.session;
    }
    return c.list().find((s) => s.active);
  };

  const pickThread = async (): Promise<PastThread | undefined> => {
    const threads = await c.history();
    if (!threads.length) {
      void vscode.window.showInformationMessage('No past Codex sessions for this workspace.');
      return undefined;
    }
    const pick = await vscode.window.showQuickPick(
      threads.map((t) => ({ label: t.title, description: `${relativeTime(t.updatedAt)}${t.cwd ? ' · ' + path.basename(t.cwd) : ''}`, detail: t.id, t })),
      { placeHolder: 'Continue which Codex session?', matchOnDetail: true },
    );
    return pick?.t;
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand('codexTabs.newSession', () => c.open({})),
    vscode.commands.registerCommand('codexTabs.newSessionToSide', () => c.open({ beside: true })),
    vscode.commands.registerCommand('codexTabs.resumeLast', async () => {
      const [last] = await c.history();
      if (last) {
        await c.open({ thread: last });
      } else {
        void vscode.window.showInformationMessage('No past Codex sessions for this workspace.');
      }
    }),
    vscode.commands.registerCommand('codexTabs.resumeSession', async (arg?: Node) => {
      const thread = arg && arg.kind === 'history' ? arg.thread : await pickThread();
      if (thread) {
        await c.open({ thread });
      }
    }),
    vscode.commands.registerCommand('codexTabs.focusSession', (arg?: Node) => sessionFrom(arg)?.reveal()),
    vscode.commands.registerCommand('codexTabs.renameSession', async (arg?: Node) => {
      const s = sessionFrom(arg);
      if (!s) {
        void vscode.window.showInformationMessage('Select a Codex session to rename.');
        return;
      }
      const name = await vscode.window.showInputBox({ prompt: 'Session name', value: s.title });
      if (name && name !== s.title) {
        await s.rename(name);
        tree.refresh();
      }
    }),
    vscode.commands.registerCommand('codexTabs.closeSession', (arg?: Node) => sessionFrom(arg)?.dispose()),
    vscode.commands.registerCommand('codexTabs.copySessionId', async (arg?: Node) => {
      const id = arg?.kind === 'history' ? arg.thread.id : arg?.kind === 'active' ? arg.session.threadId : undefined;
      if (id) {
        await vscode.env.clipboard.writeText(id);
        vscode.window.setStatusBarMessage(`Copied ${id}`, 3000);
      }
    }),
    vscode.commands.registerCommand('codexTabs.refresh', () => tree.refresh()),
    vscode.commands.registerCommand('codexTabs.toggleAllProjects', async () => {
      await cfg().update('historyAllProjects', !cfg().get<boolean>('historyAllProjects', false), vscode.ConfigurationTarget.Global);
    }),
    vscode.commands.registerCommand('codexTabs.signIn', () => c.login('chatgpt')),
    vscode.commands.registerCommand('codexTabs.showLog', () => output.show()),
    vscode.commands.registerCommand('codexTabs.newTerminalSession', () => {
      const cmd = cfg().get<string>('codexPath', 'codex').trim() || 'codex';
      const t = vscode.window.createTerminal({
        name: 'Codex CLI',
        cwd: workingDir(),
        iconPath: vscode.Uri.joinPath(ctx.extensionUri, 'media', 'codex.svg'),
        location: { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      });
      t.sendText([cmd, ...cfg().get<string[]>('extraArgs', [])].map(quoteArg).join(' '), true);
      t.show(false);
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('codexTabs.codexPath')) {
        c.restartServer();
      }
      if (e.affectsConfiguration('codexTabs')) {
        tree.refresh();
      }
    }),
  );
}

export function deactivate(): void {
  // The controller is disposed through ctx.subscriptions.
}
