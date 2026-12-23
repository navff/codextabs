import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { AppServer, ServerNotification, ServerRequest } from './appServer';
import { Attachment, buildInput, isImagePath, previewTitle } from './attachments';
import { makeTitle } from './history';
import { isHiddenWarning } from './warnings';

export type Mode = 'default' | 'readOnly' | 'auto' | 'full';

export interface ModelInfo {
  id: string;
  displayName: string;
  description: string;
  isDefault: boolean;
  efforts: string[];
  defaultEffort: string;
}

export interface AuthState {
  signedIn: boolean;
  label?: string;
}

/** What a chat tab needs from the extension. */
export interface ChatHost {
  readonly server: AppServer;
  readonly extensionUri: vscode.Uri;
  models(): Promise<ModelInfo[]>;
  auth(): Promise<AuthState>;
  login(kind: 'chatgpt' | 'apiKey'): Promise<void>;
  bind(threadId: string, session: ChatSession): void;
  changed(): void;
  newSession(): void;
  installCli(): void;
  retryCli(): void;
  log(line: string): void;
}

const MODE_OVERRIDES: Record<Mode, { approvalPolicy?: string; sandboxPolicy?: unknown }> = {
  default: {},
  readOnly: { approvalPolicy: 'on-request', sandboxPolicy: { type: 'readOnly', networkAccess: false } },
  auto: {
    approvalPolicy: 'on-request',
    sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  },
  full: { approvalPolicy: 'never', sandboxPolicy: { type: 'dangerFullAccess' } },
};

let counter = 0;

export class ChatSession implements vscode.Disposable {
  static readonly viewType = 'codexTabs.chat';

  readonly index = ++counter;
  threadId?: string;
  title: string;
  busy = false;
  readonly createdAt = new Date();
  private activeTurnId?: string;
  private model?: string;
  private effort?: string;
  private mode: Mode;
  private ready = false;
  private queue: unknown[] = [];
  private readonly pending = new Map<string, ServerRequest>();
  private readonly disposables: vscode.Disposable[] = [];
  private disposed = false;
  private readonly onDisposeEmitter = new vscode.EventEmitter<void>();
  readonly onDidDispose = this.onDisposeEmitter.event;

  constructor(
    private readonly host: ChatHost,
    readonly panel: vscode.WebviewPanel,
    readonly cwd: string | undefined,
    threadId?: string,
    title?: string,
  ) {
    this.threadId = threadId;
    this.title = title ?? 'New Codex session';
    const config = vscode.workspace.getConfiguration('codexTabs');
    this.mode = config.get<Mode>('defaultMode', 'default');
    this.model = config.get<string>('defaultModel', '').trim() || undefined;
    this.effort = config.get<string>('defaultEffort', '').trim() || undefined;

    panel.iconPath = vscode.Uri.joinPath(host.extensionUri, 'media', 'codex.svg');
    panel.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(host.extensionUri, 'media')],
    };
    panel.webview.html = this.html();
    this.setTitle(this.title);
    if (threadId) {
      host.bind(threadId, this);
    }

    this.disposables.push(
      panel.webview.onDidReceiveMessage((m) => this.onMessage(m).catch((e) => this.showError(e))),
      panel.onDidDispose(() => this.dispose()),
      panel.onDidChangeViewState(() => host.changed()),
    );
  }

  get active(): boolean {
    return this.panel.active;
  }

  reveal(): void {
    this.panel.reveal(undefined, false);
  }

  private setTitle(title: string): void {
    this.title = title;
    this.panel.title = makeTitle(title, 32);
    this.host.changed();
  }

  private post(msg: unknown): void {
    if (this.ready) {
      void this.panel.webview.postMessage(msg);
    } else {
      this.queue.push(msg);
    }
  }

  private showError(e: unknown): void {
    const message = e instanceof Error ? e.message : String(e);
    if (e instanceof Error && e.name === 'CliMissingError') {
      this.postCli({ missing: true, message });
      this.setBusy(false);
      return;
    }
    this.host.log(`[chat ${this.threadId ?? 'new'}] ${message}`);
    this.post({ type: 'error', message });
    this.setBusy(false);
  }

  private setBusy(busy: boolean, turnId?: string): void {
    this.busy = busy;
    this.activeTurnId = busy ? turnId ?? this.activeTurnId : undefined;
    this.post({ type: 'busy', busy });
    this.host.changed();
  }

  // ---------------------------------------------------------------- webview

  private async onMessage(m: any): Promise<void> {
    switch (m?.type) {
      case 'ready':
        return this.onReady();
      case 'send':
        return this.send(String(m.text ?? ''), toAttachments(m));
      case 'interrupt':
        if (this.threadId && this.activeTurnId) {
          await this.host.server.call('turn/interrupt', { threadId: this.threadId, turnId: this.activeTurnId });
        }
        return;
      case 'answer':
        return this.answer(String(m.id), m.result);
      case 'setModel':
        this.model = m.model || undefined;
        this.effort = m.effort || undefined;
        return;
      case 'setMode':
        this.mode = m.mode as Mode;
        return;
      case 'openLink':
        if (/^https?:\/\//i.test(m.url)) {
          await vscode.env.openExternal(vscode.Uri.parse(m.url));
        }
        return;
      case 'openFile':
        return this.openFile(String(m.path ?? ''));
      case 'login':
        await this.host.login(m.kind === 'apiKey' ? 'apiKey' : 'chatgpt');
        this.post({ type: 'auth', auth: await this.host.auth() });
        return;
      case 'newSession':
        this.host.newSession();
        return;
      case 'pickImages':
      case 'pickFiles':
        return this.pickFiles();
      case 'dropUris':
        return this.addPaths((Array.isArray(m.uris) ? m.uris : []).map((u: string) => vscode.Uri.parse(u)).filter((u: vscode.Uri) => u.scheme === 'file').map((u: vscode.Uri) => u.fsPath));
      case 'hideWarning': {
        const keys: string[] = Array.isArray(m.keys) ? m.keys.filter((k: unknown) => typeof k === 'string') : [];
        if (keys.length) {
          const config = vscode.workspace.getConfiguration('codexTabs');
          const current = config.get<string[]>('hiddenConfigWarnings', []);
          await config.update('hiddenConfigWarnings', [...new Set([...current, ...keys])], vscode.ConfigurationTarget.Global);
        }
        return;
      }
      case 'installCli':
        this.host.installCli();
        return;
      case 'retryCli':
        this.host.retryCli();
        return;
      case 'openSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'codexTabs.codexPath');
        return;
    }
  }

  private async onReady(): Promise<void> {
    this.ready = true;
    const queued = this.queue;
    this.queue = [];
    let cliOk = true;
    const models = await this.host.models().catch((e: Error) => {
      cliOk = false;
      this.postCli({ missing: e.name === 'CliMissingError', message: e.message });
      return [] as ModelInfo[];
    });
    const auth = cliOk ? await this.host.auth().catch(() => ({ signedIn: true })) : { signedIn: true };
    this.checkDefaults(models);
    void this.panel.webview.postMessage({
      type: 'init',
      threadId: this.threadId,
      cwd: this.cwd,
      models,
      cliOk,
      mode: this.mode,
      model: this.model,
      effort: this.effort,
      auth,
    });
    for (const q of queued) {
      void this.panel.webview.postMessage(q);
    }
    if (this.threadId && cliOk) {
      await this.loadHistory();
    }
  }

  /** Re-send models, auth and history, e.g. after the Codex CLI was installed. */
  reinit(): void {
    if (this.ready) {
      this.ready = false;
      void this.onReady().catch((e) => this.showError(e));
    }
  }

  postCli(state: { missing: boolean; message: string }): void {
    this.post({ type: 'cli', ...state });
  }

  /** Drop a configured model or effort that this Codex does not offer, and say so. */
  private checkDefaults(models: ModelInfo[]): void {
    if (!models.length) {
      return;
    }
    const warn = (message: string) => this.post({ type: 'event', method: 'warning', params: { threadId: this.threadId ?? null, message } });
    if (this.model && !models.some((m) => m.id === this.model)) {
      warn(`Model "${this.model}" from the codexTabs.defaultModel setting is not available. Using the Codex default model. Available: ${models.map((m) => m.id).join(', ')}.`);
      this.model = undefined;
    }
    const model = models.find((m) => m.id === this.model) ?? models.find((m) => m.isDefault);
    if (this.effort && model && model.efforts.length && !model.efforts.includes(this.effort)) {
      warn(`Reasoning effort "${this.effort}" from the codexTabs.defaultEffort setting is not supported by ${model.displayName}. Supported: ${model.efforts.join(', ')}.`);
      this.effort = undefined;
    }
  }

  private async loadHistory(): Promise<void> {
    const threadId = this.threadId!;
    this.post({ type: 'loading', loading: true });
    try {
      const res = await this.host.server.call('thread/resume', {
        threadId,
        cwd: this.cwd ?? null,
        excludeTurns: true,
      });
      const thread = res?.thread;
      if (thread) {
        this.setTitle(thread.name || previewTitle(thread.preview) || this.title);
        if (thread.status?.type === 'active') {
          this.setBusy(true);
        }
      }
      const turns = await this.host.server.call('thread/turns/list', {
        threadId,
        limit: 40,
        sortDirection: 'desc',
        itemsView: 'full',
      });
      const list = (turns?.data ?? []).slice().reverse();
      const running = list.find((t: any) => t.status === 'inProgress');
      if (running) {
        this.setBusy(true, running.id);
      }
      this.post({ type: 'history', turns: list, more: !!turns?.nextCursor });
    } finally {
      this.post({ type: 'loading', loading: false });
    }
  }

  private async ensureThread(): Promise<string> {
    if (this.threadId) {
      return this.threadId;
    }
    const res = await this.host.server.call('thread/start', {
      cwd: this.cwd ?? null,
      model: this.model ?? null,
    });
    const id: string = res.thread.id;
    this.threadId = id;
    this.host.bind(id, this);
    this.post({ type: 'thread', threadId: id });
    return id;
  }

  private async send(text: string, attachments: Attachment[]): Promise<void> {
    if (!text.trim() && !attachments.length) {
      return;
    }
    const input = buildInput(text, attachments);
    if (!input.length) {
      return;
    }
    const threadId = await this.ensureThread();
    if (this.title === 'New Codex session' && (text.trim() || attachments.length)) {
      this.setTitle(text.trim() || attachments.map((a) => a.name).join(', '));
    }

    if (this.busy && this.activeTurnId) {
      await this.host.server.call('turn/steer', { threadId, input, expectedTurnId: this.activeTurnId });
      return;
    }
    this.setBusy(true);
    const res = await this.host.server.call('turn/start', {
      threadId,
      input,
      model: this.model ?? null,
      effort: this.effort ?? null,
      ...MODE_OVERRIDES[this.mode],
    });
    if (res?.turn?.id && this.busy) {
      this.activeTurnId = res.turn.id;
    }
  }

  private async pickFiles(): Promise<void> {
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: true,
      openLabel: 'Attach',
      defaultUri: this.cwd ? vscode.Uri.file(this.cwd) : undefined,
    });
    if (uris) {
      await this.addPaths(uris.map((u) => u.fsPath));
    }
  }

  /** Attach files that already exist on disk (dialog, Explorer drag): pass their paths, no copy. */
  private async addPaths(paths: string[]): Promise<void> {
    const items: Attachment[] = [];
    for (const p of paths) {
      let st: fs.Stats;
      try {
        st = fs.statSync(p);
      } catch {
        continue;
      }
      if (!st.isFile()) {
        void vscode.window.showWarningMessage(`Only files can be attached: ${p}`);
        continue;
      }
      const image = isImagePath(p);
      // Small images get a data URL just for the thumbnail; the model still gets the path.
      const preview = image && st.size < 8 * 1024 * 1024 ? `data:image/${path.extname(p).slice(1).toLowerCase().replace('jpg', 'jpeg')};base64,${fs.readFileSync(p).toString('base64')}` : undefined;
      items.push({ kind: image ? 'image' : 'file', name: path.basename(p), path: p, size: st.size, dataUrl: preview });
    }
    if (items.length) {
      this.post({ type: 'attachments', items });
    }
  }

  private async openFile(raw: string): Promise<void> {
    let p = raw.replace(/^file:\/\//, '');
    try {
      p = decodeURIComponent(p);
    } catch {
      // keep as is
    }
    let line: number | undefined;
    const hash = /#L(\d+)/.exec(p);
    if (hash) {
      line = Number(hash[1]);
      p = p.replace(/#.*$/, '');
    }
    const colon = /^(.*?):(\d+)(?::\d+)?$/.exec(p);
    if (colon && !/^[a-zA-Z]$/.test(colon[1])) {
      p = colon[1];
      line = Number(colon[2]);
    }
    if (!path.isAbsolute(p) && this.cwd) {
      p = path.join(this.cwd, p);
    }
    if (!fs.existsSync(p)) {
      void vscode.window.showWarningMessage(`File not found: ${p}`);
      return;
    }
    if (!line) {
      // Any file type: let VS Code pick the editor (text, image, PDF viewer extension, binary prompt…).
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(p), { viewColumn: vscode.ViewColumn.Beside, preview: true });
      return;
    }
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(p));
    const pos = line ? new vscode.Position(Math.max(0, line - 1), 0) : undefined;
    await vscode.window.showTextDocument(doc, {
      viewColumn: vscode.ViewColumn.Beside,
      preview: true,
      selection: pos ? new vscode.Range(pos, pos) : undefined,
    });
  }

  // ---------------------------------------------------------------- server traffic

  handleNotification(n: ServerNotification): void {
    const hidden = vscode.workspace.getConfiguration('codexTabs').get<string[]>('hiddenConfigWarnings', []);
    if (isHiddenWarning(n.method, n.params, hidden)) {
      return;
    }
    switch (n.method) {
      case 'turn/started':
        this.setBusy(true, n.params.turn?.id);
        break;
      case 'turn/completed':
        this.setBusy(false);
        break;
      case 'thread/name/updated':
        if (n.params.threadName) {
          this.setTitle(n.params.threadName);
        }
        break;
      case 'serverRequest/resolved': {
        const id = String(n.params.requestId ?? n.params.id ?? '');
        if (this.pending.delete(id)) {
          this.post({ type: 'requestResolved', id });
        }
        break;
      }
    }
    this.post({ type: 'event', method: n.method, params: n.params });
  }

  handleRequest(r: ServerRequest): void {
    this.pending.set(String(r.id), r);
    this.post({ type: 'request', id: String(r.id), method: r.method, params: r.params });
    if (!this.panel.visible) {
      void vscode.window.showInformationMessage(`Codex needs your approval in "${makeTitle(this.title, 40)}"`, 'Show').then((pick) => {
        if (pick) {
          this.reveal();
        }
      });
    }
  }

  private answer(id: string, result: unknown): void {
    const req = this.pending.get(id);
    if (!req) {
      return;
    }
    this.pending.delete(id);
    this.host.server.respond(req.id, result);
    this.post({ type: 'requestResolved', id });
  }

  postAuth(auth: AuthState): void {
    this.post({ type: 'auth', auth });
  }

  serverExited(): void {
    for (const id of this.pending.keys()) {
      this.post({ type: 'requestResolved', id });
    }
    this.pending.clear();
    if (this.busy) {
      this.showError(new Error('Codex app-server stopped. Send a message to restart it.'));
    }
  }

  async rename(name: string): Promise<void> {
    this.setTitle(name);
    if (this.threadId) {
      await this.host.server.call('thread/name/set', { threadId: this.threadId, name }).catch(() => undefined);
    }
  }

  // ---------------------------------------------------------------- html

  private html(): string {
    const w = this.panel.webview;
    const media = (f: string) => w.asWebviewUri(vscode.Uri.joinPath(this.host.extensionUri, 'media', f)).toString();
    const nonce = crypto.randomBytes(16).toString('base64');
    const csp = [
      `default-src 'none'`,
      `img-src ${w.cspSource} data:`,
      `style-src ${w.cspSource}`,
      `font-src ${w.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${media('chat.css')}">
<title>Codex</title>
</head>
<body data-logo="${media('codex.svg')}">
<div id="app">
  <main id="scroller"><div id="messages"></div></main>
  <footer id="bottom">
    <div id="requests"></div>
    <div id="status" hidden><span class="spinner"></span><span id="status-text">Working…</span><span id="status-hint">Esc to interrupt</span></div>
    <div id="composer">
      <div id="attachments"></div>
      <textarea id="input" rows="1" placeholder="Ask Codex to build, fix or explain anything…"></textarea>
      <div id="toolbar">
        <button id="attach" class="icon-btn" title="Attach files (or paste / Shift+drag them here)">+</button>
        <select id="model" title="Model"></select>
        <select id="effort" title="Reasoning effort"></select>
        <select id="mode" title="Permissions">
          <option value="default" title="Approval and sandbox settings from ~/.codex/config.toml">Default permissions</option>
          <option value="readOnly" title="Codex reads files and asks before any change">Read only</option>
          <option value="auto" title="Codex edits files in the workspace and asks before going outside it">Agent</option>
          <option value="full" title="Codex runs everything without asking, no sandbox">Full access</option>
        </select>
        <span class="spacer"></span>
        <span id="context" title="Context window used"></span>
        <button id="send" class="send-btn" title="Send (Enter)"></button>
      </div>
    </div>
  </footer>
</div>
<script nonce="${nonce}" src="${media('vendor/marked.umd.js')}"></script>
<script nonce="${nonce}" src="${media('chat.js')}"></script>
</body>
</html>`;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const r of this.pending.values()) {
      this.host.server.respond(r.id, declineFor(r.method));
    }
    this.pending.clear();
    if (this.threadId && this.host.server.running) {
      this.host.server.request('thread/unsubscribe', { threadId: this.threadId }).catch(() => undefined);
    }
    this.disposables.forEach((d) => d.dispose());
    this.onDisposeEmitter.fire();
    this.onDisposeEmitter.dispose();
    this.panel.dispose();
  }
}

/** The "no" answer for each kind of server request. */
export function declineFor(method: string): unknown {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { decision: 'cancel' };
    case 'applyPatchApproval':
    case 'execCommandApproval':
      return { decision: 'abort' };
    case 'item/permissions/requestApproval':
      return { permissions: {}, scope: 'turn' };
    case 'item/tool/requestUserInput':
      return { answers: {} };
    case 'mcpServer/elicitation/request':
      return { action: 'decline', content: null, _meta: null };
    default:
      return {};
  }
}

/** Attachments from a webview `send` message; also accepts the old `images: string[]` form. */
function toAttachments(m: any): Attachment[] {
  const out: Attachment[] = [];
  for (const a of Array.isArray(m.attachments) ? m.attachments : []) {
    if (a && (typeof a.path === 'string' || typeof a.dataUrl === 'string')) {
      out.push({
        kind: a.kind === 'image' ? 'image' : 'file',
        name: String(a.name ?? 'file'),
        // A path given with a data URL came from addPaths: prefer the real file.
        path: typeof a.path === 'string' ? a.path : undefined,
        dataUrl: typeof a.path === 'string' ? undefined : a.dataUrl,
        size: typeof a.size === 'number' ? a.size : undefined,
      });
    }
  }
  for (const url of Array.isArray(m.images) ? m.images : []) {
    if (typeof url === 'string') {
      out.push({ kind: 'image', name: 'image', dataUrl: url });
    }
  }
  return out;
}
