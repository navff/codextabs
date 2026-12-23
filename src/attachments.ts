import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * File attachments. Images go to the model as `localImage` input; every other file is passed as a
 * text block with its path on disk, and Codex reads it with its own tools (like the official IDE
 * extension does with open files). The block is a separate text item after the user's message, so the
 * thread preview still starts with what the user wrote.
 */

export interface Attachment {
  kind: 'image' | 'file';
  name: string;
  /** Path on disk when known (picked in a dialog or dropped from the Explorer). */
  path?: string;
  /** Contents as a data: URL when the file came from the clipboard or an OS drag (no path in a webview). */
  dataUrl?: string;
  size?: number;
}

export const BLOCK_START = '<attached_files>';
export const BLOCK_END = '</attached_files>';
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp']);

export function isImagePath(p: string): boolean {
  return IMAGE_EXT.has(path.extname(p).toLowerCase());
}

export function formatSize(bytes?: number): string {
  if (bytes === undefined || bytes < 0) {
    return '';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  const units = ['KB', 'MB', 'GB'];
  let v = bytes / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** Text block that tells Codex which files the user attached and where they are. */
export function attachmentBlock(files: { name: string; path: string; size?: number }[]): string {
  const lines = files.map((f) => {
    const size = formatSize(f.size);
    return `- ${f.name}${size ? ` (${size})` : ''}: ${f.path}`;
  });
  return [BLOCK_START, 'The user attached these files. Read them from disk when they are relevant to the request.', ...lines, BLOCK_END].join('\n');
}

/** Inverse of attachmentBlock, for showing past messages. Returns undefined for other text. */
export function parseAttachmentBlock(text: string): { name: string; path: string; size?: string }[] | undefined {
  const t = text.trim();
  if (!t.startsWith(BLOCK_START) || !t.endsWith(BLOCK_END)) {
    return undefined;
  }
  const files: { name: string; path: string; size?: string }[] = [];
  for (const line of t.split('\n')) {
    const m = /^- (.+?)(?: \(([^()]*)\))?: (.+)$/.exec(line.trim());
    if (m) {
      files.push({ name: m[1], size: m[2], path: m[3] });
    }
  }
  return files;
}

function safeName(name: string): string {
  const base = path.basename(name || 'file').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120);
  return base && base !== '.' && base !== '..' ? base : 'file';
}

/** Write a data: URL to a fresh temp folder, keeping the original file name. */
export function saveDataUrl(dataUrl: string, name: string, root = path.join(os.tmpdir(), 'codextabs')): string | undefined {
  const m = /^data:([^;,]*)(;base64)?,([\s\S]*)$/.exec(dataUrl);
  if (!m) {
    return undefined;
  }
  const dir = path.join(root, `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`);
  fs.mkdirSync(dir, { recursive: true });
  let file = safeName(name);
  if (!path.extname(file) && /^image\//.test(m[1])) {
    file += '.' + m[1].slice(6).replace('jpeg', 'jpg').replace('svg+xml', 'svg');
  }
  const full = path.join(dir, file);
  const data = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'utf8');
  fs.writeFileSync(full, data);
  return full;
}

/** Turn the user's text and attachments into Codex `UserInput` items. */
export function buildInput(text: string, attachments: Attachment[], save = saveDataUrl): unknown[] {
  const input: unknown[] = [];
  if (text.trim()) {
    input.push({ type: 'text', text, text_elements: [] });
  }
  const files: { name: string; path: string; size?: number }[] = [];
  for (const a of attachments) {
    const p = a.path ?? (a.dataUrl ? save(a.dataUrl, a.name) : undefined);
    if (!p) {
      continue;
    }
    if (a.kind === 'image') {
      input.push({ type: 'localImage', path: p });
    } else {
      files.push({ name: a.name || path.basename(p), path: p, size: a.size });
    }
  }
  if (files.length) {
    input.push({ type: 'text', text: attachmentBlock(files), text_elements: [] });
  }
  return input;
}

/**
 * Codex joins all text parts of the first message into the thread preview, attachment block included.
 * Keep what the user wrote; for a message with only files, name the files.
 */
export function previewTitle(preview: string): string {
  const text = String(preview || '');
  const stripped = text.replace(/<attached_files>[\s\S]*?(<\/attached_files>|$)/g, ' ').replace(/\s+/g, ' ').trim();
  if (stripped) {
    return stripped;
  }
  const names = [...text.matchAll(/^- (.+?)(?: \([^()]*\))?: /gm)].map((m) => m[1]);
  return names.length ? `📎 ${names.join(', ')}` : '';
}
