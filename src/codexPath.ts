import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Finds the Codex CLI. `npm install -g` often puts it in a folder that is not on PATH
 * (a Node tarball in ~/.local/opt, nvm, Volta, %APPDATA%\npm, …), so PATH alone is not enough.
 */

export interface CodexLocation {
  /** Command to spawn: a bare name when found on PATH, otherwise an absolute path. */
  command: string;
  /** Folder holding the executable when it is not on PATH; prepend it to the child's PATH so `#!/usr/bin/env node` resolves. */
  dir?: string;
  onPath: boolean;
}

const isWin = process.platform === 'win32';
const NAMES = isWin ? ['codex.cmd', 'codex.exe', 'codex.bat', 'codex'] : ['codex'];

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function findIn(dir: string, names = NAMES): string | undefined {
  for (const n of names) {
    const p = path.join(dir, n);
    if (isFile(p)) {
      return p;
    }
  }
  return undefined;
}

export function findOnPath(cmd: string, envPath = process.env.PATH ?? ''): string | undefined {
  const names = isWin && !path.extname(cmd) ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';').map((e) => cmd + e.toLowerCase()).concat(cmd) : [cmd];
  for (const dir of envPath.split(path.delimiter)) {
    if (dir) {
      const hit = findIn(dir, names);
      if (hit) {
        return hit;
      }
    }
  }
  return undefined;
}

function npmGlobalPrefix(): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(isWin ? 'npm.cmd' : 'npm', ['prefix', '-g'], { timeout: 8000, shell: isWin, windowsHide: true }, (err, stdout) => {
      const out = String(stdout ?? '').trim();
      resolve(err || !out ? undefined : out);
    });
  });
}

function nvmDirs(): string[] {
  const base = process.env.NVM_DIR || path.join(os.homedir(), '.nvm');
  const versions = path.join(base, 'versions', 'node');
  try {
    return fs
      .readdirSync(versions)
      .sort()
      .reverse()
      .map((v) => path.join(versions, v, 'bin'));
  } catch {
    return [];
  }
}

/** Places worth checking when codex is not on PATH, most likely first. */
export function candidateDirs(npmPrefix?: string): string[] {
  const home = os.homedir();
  const dirs: string[] = [];
  if (npmPrefix) {
    dirs.push(isWin ? npmPrefix : path.join(npmPrefix, 'bin'));
  }
  if (process.env.npm_config_prefix) {
    dirs.push(isWin ? process.env.npm_config_prefix : path.join(process.env.npm_config_prefix, 'bin'));
  }
  if (isWin) {
    if (process.env.APPDATA) {
      dirs.push(path.join(process.env.APPDATA, 'npm'));
    }
    if (process.env.LOCALAPPDATA) {
      dirs.push(path.join(process.env.LOCALAPPDATA, 'Volta', 'bin'), path.join(process.env.LOCALAPPDATA, 'pnpm'));
    }
  } else {
    dirs.push(
      path.join(home, '.local', 'bin'),
      path.join(home, '.npm-global', 'bin'),
      path.join(home, '.volta', 'bin'),
      path.join(home, '.bun', 'bin'),
      path.join(home, 'Library', 'pnpm'),
      path.join(home, '.local', 'share', 'pnpm'),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      ...nvmDirs(),
    );
    // Node tarballs unpacked under ~/.local/opt or /opt (node-vXX-linux-x64/bin).
    for (const base of [path.join(home, '.local', 'opt'), '/opt']) {
      try {
        for (const d of fs.readdirSync(base).filter((n) => n.startsWith('node')).sort().reverse()) {
          dirs.push(path.join(base, d, 'bin'));
        }
      } catch {
        // missing folder
      }
    }
  }
  return [...new Set(dirs)];
}

/**
 * Resolve the command to start Codex with.
 * `configured` is the codexTabs.codexPath setting; anything other than plain "codex" is used as given.
 */
export async function resolveCodex(configured: string): Promise<CodexLocation | undefined> {
  const cmd = configured.trim() || 'codex';
  if (cmd !== 'codex') {
    if (path.isAbsolute(cmd)) {
      return isFile(cmd) ? { command: cmd, dir: path.dirname(cmd), onPath: false } : undefined;
    }
    return findOnPath(cmd) ? { command: cmd, onPath: true } : undefined;
  }
  if (findOnPath('codex')) {
    return { command: 'codex', onPath: true };
  }
  const prefix = await npmGlobalPrefix();
  for (const dir of candidateDirs(prefix)) {
    const hit = findIn(dir);
    if (hit) {
      return { command: hit, dir, onPath: false };
    }
  }
  return undefined;
}

/** Environment for a child process started from `loc`. */
export function envFor(loc: CodexLocation, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (!loc.dir) {
    return { ...base };
  }
  const key = isWin ? Object.keys(base).find((k) => k.toUpperCase() === 'PATH') ?? 'Path' : 'PATH';
  return { ...base, [key]: loc.dir + path.delimiter + (base[key] ?? '') };
}
