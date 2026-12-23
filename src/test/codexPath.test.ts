import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { envFor, resolveCodex } from '../codexPath';

function fakeExe(dir: string, name = 'codex'): string {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, name);
  fs.writeFileSync(p, '#!/bin/sh\n');
  fs.chmodSync(p, 0o755);
  return p;
}

test('resolveCodex finds codex on PATH, in a Node tarball folder, or by absolute path', { skip: process.platform === 'win32' }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codextabs-path-'));
  const saved = { HOME: process.env.HOME, PATH: process.env.PATH, NVM_DIR: process.env.NVM_DIR, npm_config_prefix: process.env.npm_config_prefix };
  try {
    process.env.HOME = path.join(tmp, 'home');
    process.env.NVM_DIR = path.join(tmp, 'nvm');
    delete process.env.npm_config_prefix;
    const empty = path.join(tmp, 'empty');
    fs.mkdirSync(empty);
    process.env.PATH = empty; // no npm, no codex

    assert.strictEqual(await resolveCodex('codex'), undefined);

    // npm -g into a Node tarball under ~/.local/opt that is not on PATH
    const tarballBin = path.join(process.env.HOME, '.local', 'opt', 'node-v24.24.0-linux-x64', 'bin');
    const exe = fakeExe(tarballBin);
    const loc = await resolveCodex('codex');
    assert.deepStrictEqual(loc, { command: exe, dir: tarballBin, onPath: false });
    assert.ok(envFor(loc!, { PATH: '/usr/bin' }).PATH!.startsWith(tarballBin + path.delimiter));

    // on PATH wins
    const onPath = path.join(tmp, 'bin');
    fakeExe(onPath);
    process.env.PATH = onPath;
    assert.deepStrictEqual(await resolveCodex('codex'), { command: 'codex', onPath: true });

    // explicit absolute path from settings
    const custom = fakeExe(path.join(tmp, 'custom'), 'my-codex');
    assert.deepStrictEqual(await resolveCodex(custom), { command: custom, dir: path.dirname(custom), onPath: false });
    assert.strictEqual(await resolveCodex(path.join(tmp, 'nope')), undefined);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
