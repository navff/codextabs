import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { test } from 'node:test';
import { loadHistory, parseRollout } from '../history';

const ID = '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';

function newFormat(cwd: string, prompt: string): string {
  return [
    JSON.stringify({ timestamp: '2026-12-20T10:00:00.000Z', type: 'session_meta', payload: { id: ID, timestamp: '2026-12-20T10:00:00.000Z', cwd, cli_version: '0.80.0' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `<environment_context>\n  <cwd>${cwd}</cwd>\n</environment_context>` }] } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: prompt }] } }),
  ].join('\n') + '\n{"truncated":';
}

test('parses new rollout format and skips injected context', () => {
  const r = parseRollout(newFormat('/work/app', 'Fix   the\nlogin bug'), `rollout-2026-12-20T10-00-00-${ID}.jsonl`);
  assert.ok(r);
  assert.strictEqual(r.id, ID);
  assert.strictEqual(r.cwd, '/work/app');
  assert.strictEqual(r.title, 'Fix the login bug');
  assert.strictEqual(r.startedAt.toISOString(), '2026-12-20T10:00:00.000Z');
});

test('parses old format, takes cwd from environment_context and id from file name', () => {
  const raw = [
    JSON.stringify({ timestamp: '2025-08-01T09:00:00Z', instructions: null }),
    JSON.stringify({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context><cwd>/old/proj</cwd></environment_context>' }] }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Write tests' } }),
  ].join('\n');
  const r = parseRollout(raw, `/x/rollout-2025-08-01T09-00-00-${ID}.jsonl`);
  assert.ok(r);
  assert.strictEqual(r.id, ID);
  assert.strictEqual(r.cwd, '/old/proj');
  assert.strictEqual(r.title, 'Write tests');
});

test('loadHistory walks dated folders and filters by workspace', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codextabs-'));
  const day = path.join(dir, '2026', '12', '20');
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(path.join(day, `rollout-2026-12-20T10-00-00-${ID}.jsonl`), newFormat('/work/app', 'A'));
  fs.writeFileSync(path.join(day, 'rollout-2026-12-20T11-00-00-11111111-2222-3333-4444-555555555555.jsonl'), newFormat('/other', 'B'));
  assert.strictEqual(loadHistory({ dir, limit: 10 }).length, 2);
  const only = loadHistory({ dir, limit: 10, cwds: ['/work/app/'] });
  assert.strictEqual(only.length, 1);
  assert.strictEqual(only[0].title, 'A');
  assert.strictEqual(loadHistory({ dir: path.join(dir, 'missing'), limit: 10 }).length, 0);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('skips internal sub-agent sessions', () => {
  const reviewer = [
    JSON.stringify({ type: 'session_meta', payload: { id: ID, cwd: '/w', source: { subagent: 'review' } } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'x' } }),
  ].join('\n');
  assert.strictEqual(parseRollout(reviewer, 'a.jsonl'), undefined);
  const guardian = [
    JSON.stringify({ type: 'session_meta', payload: { id: ID, cwd: '/w', source: 'exec' } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'The following is the Codex agent history whose request action you are assessing' } }),
  ].join('\n');
  assert.strictEqual(parseRollout(guardian, 'b.jsonl'), undefined);
});

test('finds the prompt after a large pasted image', () => {
  const big = 'A'.repeat(600 * 1024);
  const raw = [
    JSON.stringify({ type: 'session_meta', payload: { id: ID, cwd: '/w' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_image', image_url: 'data:image/png;base64,' + big }] } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Why is this broken?' } }),
  ].join('\n');
  assert.strictEqual(parseRollout(raw, 'c.jsonl')?.title, 'Why is this broken?');
});
