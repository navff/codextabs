import * as assert from 'assert';
import { test } from 'node:test';
import { configKeysIn, isHiddenWarning } from '../warnings';

const KEY = 'computer_use.windows.always_allowed_app_ids';
const real = 'Codex is ignoring 1 unrecognized configuration setting. Check for typos or deprecated settings. user (C:\\Users\\navff\\.codex\\config.toml): `computer_use.windows.always_allowed_app_ids` is ignored.';

test('hides a warning that only mentions hidden keys', () => {
  assert.deepStrictEqual(configKeysIn(real), [KEY]);
  assert.strictEqual(isHiddenWarning('warning', { message: real }, [KEY]), true);
  assert.strictEqual(isHiddenWarning('configWarning', { summary: 'Codex is ignoring 1 unrecognized configuration setting.', details: '`' + KEY + '` is ignored.' }, [KEY]), true);
});

test('keeps warnings that mention other keys, no keys, or when nothing is hidden', () => {
  const two = 'Codex is ignoring 2 unrecognized configuration settings: `' + KEY + '`, `model_reasoning_efort.x` are ignored.';
  assert.strictEqual(isHiddenWarning('warning', { message: two }, [KEY]), false);
  assert.strictEqual(isHiddenWarning('warning', { message: 'Falling back from WebSockets to HTTPS transport.' }, [KEY]), false);
  assert.strictEqual(isHiddenWarning('warning', { message: real }, []), false);
  assert.strictEqual(isHiddenWarning('turn/started', { message: real }, [KEY]), false);
});
