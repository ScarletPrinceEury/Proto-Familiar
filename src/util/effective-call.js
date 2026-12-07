// effective-call.js — which tool a call really runs (cache-stable prompts, pass 2).
//
// Tools outside my fixed list are called through one tool, use_tool
// ({ name, arguments }). Anything that reads which tool ran — the app records
// of past turns, the last-turn line, the turn log, the call-limit signature,
// sticky surfacing — reads the tool inside, never "use_tool". Dependency-free
// so the history sanitizer and the diagnostics can import it.

export const USE_TOOL_NAME = 'use_tool';

/** A call's arguments as an object; null when they don't parse. */
export function parseCallArgs(raw) {
  if (raw && typeof raw === 'object') return raw;
  const s = String(raw ?? '').trim();
  if (!s) return {};
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch { return null; }
}

/**
 * The tool a call runs and its arguments: { name, args, via? }. A use_tool
 * call names the tool inside (`via: 'use_tool'`). `rawArgs` is set when the
 * arguments didn't parse, so a caller can still tell two calls apart.
 */
export function effectiveCall(tc) {
  const name = tc?.function?.name ?? '';
  const raw = tc?.function?.arguments ?? '';
  const args = parseCallArgs(raw);
  if (name === USE_TOOL_NAME && args && typeof args.name === 'string' && args.name.trim()) {
    const inner = typeof args.arguments === 'string' ? parseCallArgs(args.arguments) : args.arguments;
    return { name: args.name.trim(), args: inner && typeof inner === 'object' && !Array.isArray(inner) ? inner : {}, via: USE_TOOL_NAME };
  }
  return args === null ? { name, args: {}, rawArgs: String(raw) } : { name, args };
}

/** Just the name: the tool inside a use_tool call, else the call's own. */
export function effectiveName(tc) {
  return effectiveCall(tc).name;
}
