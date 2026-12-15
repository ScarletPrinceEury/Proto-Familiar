// tools-at-depth.js — a fixed tool list, the rest at depth (cache-stable
// prompts, pass 2; docs/cache-stable-prompts-build-spec.md Part A).
//
// Providers cache the longest identical start of a request, and the tool list
// comes first. Surfacing used to send a different list every turn, so nothing
// after it was ever cached. Now:
//   - the provider's `tools` list is FIXED for a surface: core, the
//     settings-gated tools that don't change from turn to turn (web, weather,
//     the calendar write, view_image), the surface's own tools, my human's
//     custom tools, and use_tool;
//   - the tools surfaced this turn are listed as plain JSON in the per-turn
//     section ([My other tools this turn: I call them with use_tool]), and I
//     call them with use_tool({name, arguments}).
// A live test (2026-12-05) settled the format: native call wording at depth
// made providers bend calls onto the one listed tool; use_tool plus a plain
// JSON list worked on every model tried.
//
// use_tool runs anything this surface and room may use (the full composition,
// not just the depth list), through the surface's own executor, so every gate
// that reads a tool's name sees the real name. Off: the `toolsAtDepth`
// setting or PROTO_FAMILIAR_TOOLS_AT_DEPTH_DISABLED=1 put surfaced tools back
// in `tools`, as before.

import {
  TOOL_MODULES, CORE, ALL_MODULES, toolCeiling, enforceToolCeiling,
} from '../../tool-surfacing.js';
import { USE_TOOL_NAME, parseCallArgs } from '../util/effective-call.js';

export { USE_TOOL_NAME };

export const USE_TOOL = {
  type: 'function',
  function: {
    name: USE_TOOL_NAME,
    description: "I use this to call any of my tools that isn't in my direct list: the ones in [My other tools this turn], or one I know from my manual. name is the tool's name; arguments is an object with its arguments.",
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The tool\'s name, e.g. "schedule_add_reminder".' },
        arguments: { type: 'object', description: "The tool's arguments, as its own parameters describe them." },
      },
      required: ['name'],
    },
  },
};

export function toolsAtDepthOn(settings) {
  if (process.env.PROTO_FAMILIAR_TOOLS_AT_DEPTH_DISABLED === '1') return false;
  return settings?.toolsAtDepth !== false;   // default on
}

// Whole modules that are in the fixed list whenever their settings allow them.
const FIXED_MODULES = new Set([CORE, 'web', 'weather']);
// Single tools from other modules that are settings-gated, not turn-dependent.
// Not schedule_push_to_google (0.14.162): sitting in the direct list while
// schedule_edit was a step away, it took three calls meant for schedule_edit
// (a provider bends a name it doesn't know onto a listed one) and put them in
// my human's real calendar. A tool that changes their calendar is never the
// nearest one to reach.
const FIXED_NAMES = new Set(['view_image']);

const nameOf = (t) => t?.function?.name ?? '';
const isCore = (t) => TOOL_MODULES[nameOf(t)] === CORE;

/**
 * Whether a tool belongs in the fixed list. A tool with no module is a
 * surface's own (the Discord voice tools, noticing's knock) or one of my
 * human's custom tools: fixed for that surface. `alsoFixed` adds names a
 * surface always carries (noticing's always-tools).
 */
export function isFixedTool(t, alsoFixed = null) {
  const name = nameOf(t);
  const mod = TOOL_MODULES[name];
  return mod === undefined || FIXED_MODULES.has(mod) || FIXED_NAMES.has(name) || !!alsoFixed?.has(name);
}

const moduleRank = (name) => {
  const i = ALL_MODULES.indexOf(TOOL_MODULES[name]);
  return i < 0 ? ALL_MODULES.length : i;
};

/** The depth list block: one JSON object per line. '' when empty. */
export function formatDepthTools(tools) {
  const list = Array.isArray(tools) ? tools.filter(nameOf) : [];
  if (!list.length) return '';
  const lines = list.map((t) => JSON.stringify({
    name: t.function.name,
    description: t.function.description ?? '',
    parameters: t.function.parameters ?? { type: 'object', properties: {} },
  }));
  return ['[My other tools this turn: I call them with use_tool]', ...lines].join('\n');
}

/**
 * This turn's tools for one surface. Pure.
 *
 * @param {object}  p
 * @param {Array}   p.full       everything this surface may use this turn, every
 *                               gate applied, registry order (surface extras and
 *                               custom tools last)
 * @param {?Array}  p.surfaced   the narrowed composition for this turn's modules;
 *                               null when surfacing doesn't apply (then the full
 *                               list goes out as it always did)
 * @param {?Set}    p.priority   fresh triggers, for the old mode's ceiling trim
 * @param {object}  p.settings
 * @param {?Set}    p.alsoFixed  names this surface always carries directly
 * @returns {{ mode:'depth'|'direct', tools:Array, depth:Array, depthBlock:string,
 *             allowed:?Map, fixedNames:?Set }}
 *   `allowed` (depth mode) is what use_tool may run: the full composition.
 */
export function planTurnTools({ full, surfaced = null, priority = null, settings = {}, alsoFixed = null }) {
  const all = Array.isArray(full) ? full.filter(nameOf) : [];
  const ceiling = toolCeiling(settings);
  if (!Array.isArray(surfaced) || !toolsAtDepthOn(settings)) {
    return {
      mode: 'direct',
      tools: enforceToolCeiling(Array.isArray(surfaced) ? surfaced : all, ceiling, priority instanceof Set ? { priorityModules: priority } : {}),
      depth: [], depthBlock: '', allowed: null, fixedNames: null,
    };
  }
  const order = new Map(all.map((t, i) => [nameOf(t), i]));
  const fixedAll = [];
  const rest = [];
  for (const t of all) (isFixedTool(t, alsoFixed) ? fixedAll : rest).push(t);
  // Under the ceiling with one slot for use_tool. Core is never trimmed; any
  // overflow (my human's custom tools sit last) goes to depth instead.
  const room = Math.max(fixedAll.filter(isCore).length, ceiling - 1);
  let fixed = fixedAll;
  const overflow = [];
  if (fixedAll.length > room) {
    const keep = new Set(fixedAll.filter(isCore));
    for (const t of fixedAll) { if (keep.size >= room) break; keep.add(t); }
    fixed = fixedAll.filter((t) => keep.has(t));
    overflow.push(...fixedAll.filter((t) => !keep.has(t)));
  }
  const surfacedNames = new Set(surfaced.map(nameOf));
  const depth = [...overflow, ...rest.filter((t) => surfacedNames.has(nameOf(t)))]
    .sort((a, b) => (moduleRank(nameOf(a)) - moduleRank(nameOf(b))) || ((order.get(nameOf(a)) ?? 0) - (order.get(nameOf(b)) ?? 0)));
  const tools = [...fixed, USE_TOOL];
  return {
    mode: 'depth',
    tools,
    depth,
    depthBlock: formatDepthTools(depth),
    allowed: new Map(all.map((t) => [nameOf(t), t])),
    fixedNames: new Set(tools.map(nameOf)),
  };
}

/** What a turn's tool context carries for use_tool and request_tools. */
export function useToolContext(plan) {
  return plan?.mode === 'depth' ? { allowed: plan.allowed, fixedNames: plan.fixedNames } : null;
}

// ── Running a call ──────────────────────────────────────────────────────────

function editDistance(a, b) {
  const m = a.length, n = b.length;
  let prev = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[n];
}

/** Up to five allowed names closest to one that isn't. */
export function closestNames(name, names, max = 5) {
  const want = String(name ?? '').toLowerCase();
  const parts = new Set(want.split(/[_\s-]+/).filter(Boolean));
  return [...names]
    .map((n) => {
      const shared = n.split('_').filter((p) => parts.has(p)).length;
      const contains = n.includes(want) || want.includes(n) ? 3 : 0;
      return { n, score: editDistance(want, n) - 4 * shared - contains };
    })
    .sort((a, b) => a.score - b.score || a.n.localeCompare(b.n))
    .slice(0, max)
    .map((x) => x.n);
}

/**
 * Run one use_tool call: check the name against what this turn may use,
 * check the required arguments, then hand the real tool to the surface's own
 * executor. An unknown name and a not-allowed name get the same answer, so a
 * gated turn can't probe for tools it can't use. Results are plain facts.
 */
export async function runUseTool(rawArgs, executeTool, ctx) {
  const allowed = ctx?._useTool?.allowed;
  if (!(allowed instanceof Map)) return "use_tool isn't open on this turn. Nothing ran.";
  const args = parseCallArgs(rawArgs);
  const name = typeof args?.name === 'string' ? args.name.trim() : '';
  if (!name) return 'use_tool needs a tool name: {"name": "…", "arguments": {…}}. Nothing ran.';
  if (name === USE_TOOL_NAME) return 'use_tool calls my other tools, not itself. Nothing ran.';
  const tool = allowed.get(name);
  if (!tool) {
    const near = closestNames(name, allowed.keys());
    return `There's no tool called ${name} here. Nothing ran.${near.length ? ` Closest: ${near.join(', ')}.` : ''}`;
  }
  let inner = typeof args.arguments === 'string' ? parseCallArgs(args.arguments) : args.arguments;
  if (inner == null) inner = {};
  if (typeof inner !== 'object' || Array.isArray(inner)) return `The arguments for ${name} have to be an object. Nothing ran.`;
  const required = Array.isArray(tool.function?.parameters?.required) ? tool.function.parameters.required : [];
  const missing = required.filter((k) => inner[k] === undefined || inner[k] === null);
  if (missing.length) return `${name} needs ${missing.join(', ')}, and that wasn't given. Nothing ran.`;
  return executeTool(name, JSON.stringify(inner), ctx);
}

/**
 * Run one tool call through a surface's executor, opening a use_tool call
 * first. Every tool loop runs its calls through this.
 */
export function executeCall(tc, executeTool, ctx) {
  const name = tc?.function?.name ?? '';
  const raw = tc?.function?.arguments ?? '';
  return name === USE_TOOL_NAME ? runUseTool(raw, executeTool, ctx) : executeTool(name, raw, ctx);
}

// ── request_tools: what I pull in joins the list for the rest of the turn ──
// Some providers only let a model call tools that are in the request's list,
// and bend a call to any other name onto the nearest listed one: after
// request_tools, a list_care_facts call came back as list_tomes five times in
// a row (2026-12-11, GLM). So a module I ask for joins the tool list itself
// for the rest of that turn, as far as the provider-safe ceiling leaves room;
// anything past that stays on use_tool. The turn's first round, and every
// next turn, keep the fixed list, so only the rounds after a request_tools
// miss the cache.

function pulledIn(useTool, modules, settings) {
  const allowed = useTool?.allowed instanceof Map ? useTool.allowed : new Map();
  const fixed = useTool?.fixedNames instanceof Set ? useTool.fixedNames : new Set();
  const wanted = modules instanceof Set ? modules : new Set(modules ?? []);
  const already = [];
  const extra = [];
  for (const [name, t] of allowed) {
    if (!wanted.has(TOOL_MODULES[name])) continue;
    (fixed.has(name) ? already : extra).push(t);
  }
  const room = Math.max(0, toolCeiling(settings) - fixed.size);
  return { already, listed: extra.slice(0, room), viaUse: extra.slice(room) };
}

/**
 * The tool list for the rest of a turn after request_tools pulled modules in
 * (tools at depth): the fixed list, then the pulled-in tools that fit under
 * the ceiling. null when nothing new joins (the caller keeps its list).
 */
export function toolsWithRequested(plan, requested, settings = {}) {
  if (plan?.mode !== 'depth' || !(requested instanceof Set) || !requested.size) return null;
  const { listed } = pulledIn(useToolContext(plan), requested, settings);
  return listed.length ? [...plan.tools, ...listed] : null;
}

/**
 * request_tools' answer on a turn with tools at depth: which tools I can now
 * call directly, any the list had no room for (their schemas, for use_tool),
 * and what was already there. After this turn they ride the next turns'
 * use_tool lists (sticky).
 */
export function requestedToolsText(modules, useTool, settings = {}) {
  const { already, listed, viaUse } = pulledIn(useTool, modules, settings);
  const parts = [];
  if (listed.length) parts.push(`In my tool list for the rest of this turn, so I call them directly: ${listed.map(nameOf).join(', ')}.`);
  if (viaUse.length) parts.push(`${formatDepthTools(viaUse)}\nThe list is full, so these I call with use_tool.`);
  if (already.length) parts.push(`Already in my direct list: ${already.map(nameOf).join(', ')}.`);
  if (!parts.length) return `None of the ${[...new Set(modules ?? [])].join(', ')} tools are switched on here.`;
  if (listed.length || viaUse.length) parts.push('After this turn they stay in my use_tool list for the next few turns.');
  return parts.join('\n\n');
}
