import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** A past Codex CLI session found in the rollout logs. */
export interface HistorySession {
  id: string;
  file: string;
  title: string;
  cwd?: string;
  startedAt: Date;
  modifiedAt: Date;
}

const UUID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const HEAD_BYTES = 4 * 1024 * 1024;
const MAX_FILES_SCANNED = 600;

/** Text blocks Codex injects as "user" messages that are not real prompts. */
const SYSTEM_PREFIXES = [
  '<environment_context',
  '<user_instructions',
  '<permissions',
  '<turn_aborted',
  '<user_shell_command',
  '# AGENTS.md',
  '# Context from my IDE',
  '<attached_files>',
];

/** Prompts of internal sub-agent sessions (approval reviewer, compaction, …). */
const SUBAGENT_PREFIXES = ['The following is the Codex agent history'];

export function defaultSessionsDir(): string {
  const codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
  return path.join(codexHome, 'sessions');
}

function readHead(file: string): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
    return buf.subarray(0, n).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function textOf(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    const parts = content
      .map((c) => (c && typeof c === 'object' && typeof (c as any).text === 'string' ? (c as any).text : ''))
      .filter(Boolean);
    return parts.length ? parts.join('\n') : undefined;
  }
  return undefined;
}

function isRealPrompt(text: string): boolean {
  const t = text.trimStart();
  return t.length > 0 && !SYSTEM_PREFIXES.some((p) => t.startsWith(p));
}

export function makeTitle(text: string, max = 80): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? oneLine.slice(0, max - 1) + '…' : oneLine;
}

/** Parse the head of one rollout-*.jsonl file. Tolerates old and new log formats. */
export function parseRollout(raw: string, file: string): Omit<HistorySession, 'modifiedAt'> | undefined {
  let id: string | undefined;
  let cwd: string | undefined;
  let started: string | undefined;
  let title: string | undefined;
  let subagent = false;

  for (const line of raw.split('\n')) {
    if (!line.trim()) {
      continue;
    }
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue; // truncated last line or garbage
    }
    if (!obj || typeof obj !== 'object') {
      continue;
    }
    const payload = obj.payload && typeof obj.payload === 'object' ? obj.payload : obj;

    if (obj.type === 'session_meta' || (!id && typeof obj.id === 'string' && !obj.type)) {
      id = id ?? payload.id;
      cwd = cwd ?? payload.cwd;
      started = started ?? payload.timestamp ?? obj.timestamp;
      const src = payload.source;
      if (src && typeof src === 'object' && ('subagent' in src || 'subAgent' in src)) {
        subagent = true;
      }
      continue;
    }
    if (obj.type === 'turn_context' && !cwd && typeof payload.cwd === 'string') {
      cwd = payload.cwd;
    }

    let text: string | undefined;
    if (payload.type === 'message' && payload.role === 'user') {
      text = textOf(payload.content);
    } else if (payload.type === 'user_message' && typeof payload.message === 'string') {
      text = payload.message;
    }
    if (text) {
      if (!cwd) {
        const m = /<cwd>([^<]+)<\/cwd>/.exec(text);
        if (m) {
          cwd = m[1].trim();
        }
      }
      if (!title && isRealPrompt(text)) {
        if (SUBAGENT_PREFIXES.some((p) => text!.trimStart().startsWith(p))) {
          subagent = true;
        }
        title = makeTitle(text);
      }
    }
    if (id && cwd && title) {
      break;
    }
  }

  id = id ?? UUID_RE.exec(path.basename(file))?.[1];
  if (!id || subagent) {
    return undefined;
  }
  const startedAt = started ? new Date(started) : undefined;
  return {
    id,
    file,
    cwd,
    title: title ?? '(no prompt yet)',
    startedAt: startedAt && !isNaN(startedAt.getTime()) ? startedAt : new Date(0),
  };
}

/** List rollout files newest first (directories are YYYY/MM/DD, names start with a timestamp). */
function listRolloutFiles(dir: string, out: string[], max: number): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  for (const e of entries) {
    if (out.length >= max) {
      return;
    }
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      listRolloutFiles(full, out, max);
    } else if (e.isFile() && e.name.endsWith('.jsonl')) {
      out.push(full);
    }
  }
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    let r = path.resolve(p);
    if (process.platform === 'win32' || process.platform === 'darwin') {
      r = r.toLowerCase();
    }
    return r.replace(/[\\/]+$/, '');
  };
  return norm(a) === norm(b);
}

const cache = new Map<string, { key: string; parsed: ReturnType<typeof parseRollout> }>();

export interface LoadOptions {
  dir?: string;
  limit: number;
  /** Keep only sessions started in one of these folders. Empty or undefined = all. */
  cwds?: string[];
}

export function loadHistory(opts: LoadOptions): HistorySession[] {
  const dir = opts.dir || defaultSessionsDir();
  if (opts.limit <= 0) {
    return [];
  }
  const files: string[] = [];
  listRolloutFiles(dir, files, MAX_FILES_SCANNED);

  const result: HistorySession[] = [];
  for (const file of files) {
    let parsed: ReturnType<typeof parseRollout>;
    let mtime: Date;
    try {
      const st = fs.statSync(file);
      mtime = st.mtime;
      const key = `${st.mtimeMs}:${st.size}`;
      const hit = cache.get(file);
      if (hit && hit.key === key) {
        parsed = hit.parsed;
      } else {
        parsed = parseRollout(readHead(file), file);
        cache.set(file, { key, parsed });
      }
    } catch {
      continue;
    }
    if (!parsed) {
      continue;
    }
    if (opts.cwds && opts.cwds.length) {
      if (!parsed.cwd || !opts.cwds.some((c) => samePath(c, parsed!.cwd!))) {
        continue;
      }
    }
    result.push({ ...parsed, modifiedAt: mtime });
    if (result.length >= opts.limit) {
      break;
    }
  }
  result.sort((a, b) => b.modifiedAt.getTime() - a.modifiedAt.getTime());
  return result;
}
