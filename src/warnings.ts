/**
 * Hiding of known-false configuration warnings, e.g. Codex flagging the Windows desktop app's
 * `computer_use.windows.always_allowed_app_ids` as unrecognized (openai/codex#49484).
 */

const WARNING_METHODS = new Set(['warning', 'configWarning', 'deprecationNotice']);

/** Dotted config keys quoted in backticks, e.g. `computer_use.windows.always_allowed_app_ids`. */
export function configKeysIn(text: string): string[] {
  const keys = new Set<string>();
  for (const m of text.matchAll(/`([A-Za-z_][\w-]*(?:\.[\w-]+)+)`/g)) {
    keys.add(m[1]);
  }
  return [...keys];
}

/** True when a warning is only about config keys the user chose to hide. */
export function isHiddenWarning(method: string, params: any, hidden: readonly string[]): boolean {
  if (!WARNING_METHODS.has(method) || !hidden.length || !params) {
    return false;
  }
  const text = [params.message, params.summary, params.details].filter((v) => typeof v === 'string').join('\n');
  const keys = configKeysIn(text);
  return keys.length > 0 && keys.every((k) => hidden.includes(k));
}
