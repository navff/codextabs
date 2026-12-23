import { ChildProcess, spawn } from 'child_process';
import { EventEmitter } from 'events';

/**
 * Minimal client for `codex app-server`: newline-delimited JSON-RPC over stdio.
 * One server process is shared by every chat tab; messages are routed by threadId.
 */

export type RequestId = number | string;

export interface ServerNotification {
  method: string;
  params: any;
}

export interface ServerRequest {
  id: RequestId;
  method: string;
  params: any;
}

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

interface Pending {
  method: string;
  resolve: (v: any) => void;
  reject: (e: Error) => void;
}

export interface AppServerOptions {
  /** Finds the executable and the environment to run it with; rejects when Codex is not installed. */
  resolve: () => Promise<{ command: string; env: NodeJS.ProcessEnv }>;
  args?: string[];
  cwd?: string;
  clientVersion: string;
  log?: (line: string) => void;
}

export class AppServer extends EventEmitter {
  private proc?: ChildProcess;
  private buf = '';
  private nextId = 1;
  private readonly pending = new Map<RequestId, Pending>();
  private starting?: Promise<any>;
  private disposed = false;
  /** Result of the last successful `initialize`. */
  info?: { userAgent: string; codexHome: string; platformOs: string };

  constructor(private readonly opts: AppServerOptions) {
    super();
  }

  get running(): boolean {
    return !!this.proc && this.proc.exitCode === null && !this.proc.killed;
  }

  /** Start the server (once) and complete the initialize handshake. */
  start(): Promise<any> {
    if (this.starting && this.running) {
      return this.starting;
    }
    this.starting = this.doStart().catch((e) => {
      this.starting = undefined;
      throw e;
    });
    return this.starting;
  }

  private async doStart(): Promise<any> {
    const isWin = process.platform === 'win32';
    const { command, env } = await this.opts.resolve();
    const cmd = isWin && /\s/.test(command) && !command.startsWith('"') ? `"${command}"` : command;
    const args = [...(this.opts.args ?? []), 'app-server'];
    this.opts.log?.(`[app-server] starting ${command} ${args.join(' ')}`);
    const proc = spawn(cmd, args, {
      cwd: this.opts.cwd,
      // codex is usually an npm .cmd shim on Windows, which needs a shell.
      shell: isWin,
      env: { ...env, RUST_LOG: env.RUST_LOG ?? 'error' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;
    this.buf = '';

    await new Promise<void>((resolve, reject) => {
      const onError = (e: Error) => reject(e);
      proc.once('error', onError);
      proc.once('spawn', () => {
        proc.off('error', onError);
        resolve();
      });
    });

    proc.on('error', (e) => this.opts.log?.(`[app-server] ${e.message}`));
    proc.stdout!.setEncoding('utf8');
    proc.stdout!.on('data', (chunk: string) => this.onData(chunk));
    proc.stderr!.setEncoding('utf8');
    proc.stderr!.on('data', (chunk: string) => this.opts.log?.(chunk.replace(/\x1b\[[0-9;]*m/g, '').trimEnd()));
    proc.on('exit', (code, signal) => {
      if (this.proc !== proc) {
        return;
      }
      this.proc = undefined;
      this.starting = undefined;
      const err = new RpcError(`Codex app-server exited (${signal ?? code})`);
      for (const p of this.pending.values()) {
        p.reject(err);
      }
      this.pending.clear();
      if (!this.disposed) {
        this.emit('exit', code, signal);
      }
    });

    const init = await this.request('initialize', {
      clientInfo: { name: 'codextabs', title: 'CodexTabs', version: this.opts.clientVersion },
      capabilities: { experimentalApi: true, requestAttestation: false },
    });
    this.notify('initialized');
    this.info = init;
    return init;
  }

  private onData(chunk: string): void {
    this.buf += chunk;
    let nl: number;
    while ((nl = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (!line) {
        continue;
      }
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        this.opts.log?.(`[app-server] unparsable line: ${line.slice(0, 200)}`);
        continue;
      }
      this.dispatch(msg);
    }
  }

  private dispatch(msg: any): void {
    if (msg.method && msg.id !== undefined && msg.id !== null) {
      this.emit('request', { id: msg.id, method: msg.method, params: msg.params ?? {} } as ServerRequest);
    } else if (msg.method) {
      this.emit('notification', { method: msg.method, params: msg.params ?? {} } as ServerNotification);
    } else if (msg.id !== undefined) {
      const p = this.pending.get(msg.id);
      if (!p) {
        return;
      }
      this.pending.delete(msg.id);
      if (msg.error) {
        p.reject(new RpcError(msg.error.message ?? `${p.method} failed`, msg.error.code, msg.error.data));
      } else {
        p.resolve(msg.result);
      }
    }
  }

  private write(obj: unknown): void {
    if (!this.proc?.stdin?.writable) {
      throw new RpcError('Codex app-server is not running');
    }
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  request<T = any>(method: string, params?: unknown): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const id = this.nextId++;
      this.pending.set(id, { method, resolve, reject });
      try {
        this.write({ id, method, params: params ?? {} });
      } catch (e) {
        this.pending.delete(id);
        reject(e);
      }
    });
  }

  /** Start the server if needed, then send the request. */
  async call<T = any>(method: string, params?: unknown): Promise<T> {
    await this.start();
    return this.request<T>(method, params);
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  respond(id: RequestId, result: unknown): void {
    try {
      this.write({ id, result });
    } catch {
      // server gone; nothing to answer
    }
  }

  respondError(id: RequestId, message: string, code = -32000): void {
    try {
      this.write({ id, error: { code, message } });
    } catch {
      // server gone
    }
  }

  dispose(): void {
    this.disposed = true;
    this.proc?.kill();
    this.proc = undefined;
    this.removeAllListeners();
  }
}
