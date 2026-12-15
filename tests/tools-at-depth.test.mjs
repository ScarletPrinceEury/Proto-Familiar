// Tools at depth (cache-stable prompts, pass 2): a fixed tool list every
// turn, the surfaced tools listed in the per-turn section and called through
// use_tool. docs/cache-stable-prompts-build-spec.md Part A + E.2.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
process.env.PROTO_FAMILIAR_UNRUH_DISABLED = '1';

const {
  composeActiveTools, composeDiscordTools, runToolCallLoop, executeToolCall, planNoticingTools,
} = await import('../cerebellum.js');
const {
  planTurnTools, formatDepthTools, runUseTool, executeCall, useToolContext, closestNames, USE_TOOL_NAME, toolsWithRequested,
} = await import('../src/tools/tools-at-depth.js');
const { effectiveCall, effectiveName } = await import('../src/util/effective-call.js');
const { callSignature } = await import('../src/util/round-calls.js');
const { collapseToolTurns, lastTurnRecord } = await import('../message-sanitize.mjs');
const { describeRound } = await import('../src/diagnostics/turn-log.js');
const { formatToolRoster } = await import('../tool-surfacing.js');
const { discordPromptParts } = await import('../src/discord/discord-gateway.js');

const SETTINGS = { webSearchEnabled: true, weatherEnabled: true, toolSurfacingEnabled: true };
const names = (tools) => tools.map((t) => t.function.name);
const full = (s = SETTINGS) => composeActiveTools([], s, { visionCapable: false });
const surfaced = (mods, s = SETTINGS) => composeActiveTools([], s, { modules: new Set(mods), visionCapable: false });

afterEach(() => { delete process.env.PROTO_FAMILIAR_TOOLS_AT_DEPTH_DISABLED; });

// ── The plan ───────────────────────────────────────────────────────────────

test('the tool list is the same whatever surfaces; the rest goes to depth', () => {
  const a = planTurnTools({ full: full(), surfaced: surfaced(['schedule-write']), settings: SETTINGS });
  const b = planTurnTools({ full: full(), surfaced: surfaced(['graph', 'village']), settings: SETTINGS });
  assert.equal(a.mode, 'depth');
  assert.deepEqual(a.tools, b.tools, 'byte-identical tool lists across turns');
  assert.equal(JSON.stringify(a.tools), JSON.stringify(b.tools));
  assert.equal(names(a.tools).at(-1), USE_TOOL_NAME);
  assert.ok(names(a.depth).includes('schedule_add_reminder'));
  assert.ok(!names(a.depth).includes('create_graph_node'));
  assert.ok(names(b.depth).includes('create_graph_node'));
  assert.ok(!names(a.tools).includes('schedule_add_reminder'), 'surfaced tools are not in the fixed list');
});

test('the crisis tools, request_tools, web and weather stay directly callable', () => {
  const p = planTurnTools({ full: full(), surfaced: surfaced([]), settings: SETTINGS });
  for (const n of ['flag_distress', 'show_crisis_resources', 'contact_trusted_person', 'request_tools', 'web_search', 'weather_today']) {
    assert.ok(names(p.tools).includes(n), `${n} is in the fixed list`);
  }
  assert.ok(p.tools.length <= 64);
  assert.deepEqual(p.depth, []);
  assert.equal(p.depthBlock, '');
});

test('everything the surface may use is reachable through use_tool, listed or not', () => {
  const p = planTurnTools({ full: full(), surfaced: surfaced([]), settings: SETTINGS });
  assert.ok(p.allowed.has('create_graph_node'), 'a module not surfaced this turn is still allowed');
  assert.ok(!p.allowed.has(USE_TOOL_NAME));
});

test('custom tools past the ceiling go to depth; core is never trimmed', () => {
  const custom = Array.from({ length: 40 }, (_, i) => ({ type: 'function', function: { name: `my_tool_${i}`, description: 'x', parameters: { type: 'object', properties: {} } } }));
  const all = composeActiveTools(custom, SETTINGS, { visionCapable: false });
  const p = planTurnTools({ full: all, surfaced: composeActiveTools(custom, SETTINGS, { modules: new Set(), visionCapable: false }), settings: SETTINGS });
  assert.equal(p.tools.length, 64);
  const core = full().filter((t) => names(full()).includes(t.function.name));
  for (const n of ['flag_distress', 'recall', 'request_tools']) assert.ok(names(p.tools).includes(n));
  assert.ok(names(p.depth).includes('my_tool_39'), 'the overflow is listed at depth');
  assert.ok(core.length);
});

test('off (setting or env): the surfaced tools go in the list, as before', () => {
  const off = planTurnTools({ full: full(), surfaced: surfaced(['graph']), settings: { ...SETTINGS, toolsAtDepth: false } });
  assert.equal(off.mode, 'direct');
  assert.ok(names(off.tools).includes('create_graph_node'));
  assert.ok(!names(off.tools).includes(USE_TOOL_NAME));
  assert.equal(useToolContext(off), null);
  process.env.PROTO_FAMILIAR_TOOLS_AT_DEPTH_DISABLED = '1';
  assert.equal(planTurnTools({ full: full(), surfaced: surfaced(['graph']), settings: SETTINGS }).mode, 'direct');
});

test('no surfacing: the full list goes out as it always did', () => {
  const p = planTurnTools({ full: full(), surfaced: null, settings: SETTINGS });
  assert.equal(p.mode, 'direct');
  assert.equal(p.tools.length, Math.min(64, full().length));
});

test('the depth list is plain JSON lines, no native call wording', () => {
  const block = formatDepthTools(surfaced(['graph']).filter((t) => t.function.name === 'find_graph_node'));
  const [head, ...lines] = block.split('\n');
  assert.equal(head, '[My other tools this turn: I call them with use_tool]');
  assert.equal(lines.length, 1);
  const o = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(o), ['name', 'description', 'parameters']);
  assert.equal(o.name, 'find_graph_node');
  assert.doesNotMatch(block, /<tools>|<tool_call>|you may call/i);
  assert.equal(formatDepthTools([]), '');
});

test('noticing: the same tools, the surfaced ones at depth; the knock and its pacing stay direct', () => {
  const s = { ...SETTINGS };
  const a = planNoticingTools(s, { modules: new Set(['graph']) });
  const b = planNoticingTools(s, { modules: new Set(['village']) });
  assert.deepEqual(a.tools, b.tools);
  for (const n of ['reach_out_to_ward', 'set_next_check', 'schedule_resolve', 'flag_distress']) assert.ok(names(a.tools).includes(n), n);
  assert.ok(!names(a.tools).includes('contact_trusted_person'), 'escalation stays with triage');
  assert.ok(!a.allowed.has('contact_trusted_person'));
  assert.ok(names(a.depth).includes('create_graph_node'));
});

test('Discord: the depth list rides the per-turn section, last', () => {
  const p = discordPromptParts({ staticBlock: 'ID', dynamic: '[Now] 10:00', lore: { perTurn: 'LORE' }, depthTools: 'DEPTH' });
  assert.equal(p.dynamic, '[Now] 10:00\n\nLORE\n\nDEPTH');
  assert.doesNotMatch(p.systemContent, /DEPTH/);
  const ward1 = planTurnTools({ full: composeDiscordTools({ isWard: true, settings: SETTINGS }), surfaced: composeDiscordTools({ isWard: true, settings: SETTINGS, modules: new Set(['graph']) }), settings: SETTINGS });
  const ward2 = planTurnTools({ full: composeDiscordTools({ isWard: true, settings: SETTINGS }), surfaced: composeDiscordTools({ isWard: true, settings: SETTINGS, modules: new Set(['files']) }), settings: SETTINGS });
  assert.equal(JSON.stringify(ward1.tools), JSON.stringify(ward2.tools));
});

// ── use_tool ───────────────────────────────────────────────────────────────

function fakeCtx(plan) {
  return { _useTool: useToolContext(plan) };
}

test('use_tool runs the real tool through the surface executor, with the real name', async () => {
  const plan = planTurnTools({ full: full(), surfaced: surfaced(['graph']), settings: SETTINGS });
  const seen = [];
  const exec = async (name, argsJson) => { seen.push([name, JSON.parse(argsJson)]); return 'done'; };
  const out = await runUseTool(JSON.stringify({ name: 'find_graph_node', arguments: { query: 'tea' } }), exec, fakeCtx(plan));
  assert.equal(out, 'done');
  assert.deepEqual(seen, [['find_graph_node', { query: 'tea' }]]);
  // arguments given as a JSON string still work
  await runUseTool({ name: 'find_graph_node', arguments: '{"query":"cats"}' }, exec, fakeCtx(plan));
  assert.deepEqual(seen.at(-1), ['find_graph_node', { query: 'cats' }]);
});

test('use_tool: unknown names, itself, missing arguments and a closed turn run nothing', async () => {
  const plan = planTurnTools({ full: full(), surfaced: surfaced([]), settings: SETTINGS });
  let ran = 0;
  const exec = async () => { ran++; return 'ran'; };
  const unknown = await runUseTool({ name: 'find_graph_nodes', arguments: {} }, exec, fakeCtx(plan));
  assert.match(unknown, /no tool called find_graph_nodes here\. Nothing ran\. Closest: .*find_graph_node/);
  assert.match(await runUseTool({ name: 'use_tool', arguments: {} }, exec, fakeCtx(plan)), /not itself/);
  const required = full().find((t) => t.function.name === 'find_graph_node').function.parameters.required ?? [];
  if (required.length) assert.match(await runUseTool({ name: 'find_graph_node', arguments: {} }, exec, fakeCtx(plan)), /needs .*Nothing ran/);
  assert.match(await runUseTool({ name: 'find_graph_node' }, exec, {}), /isn't open on this turn/);
  assert.match(await runUseTool({ arguments: {} }, exec, fakeCtx(plan)), /needs a tool name/);
  assert.equal(ran, 0);
});

test('a gated turn can\'t reach past its allowlist, and a disallowed name reads like an unknown one', async () => {
  const villager = composeDiscordTools({ isVillager: true, grants: { schedule: 'read' }, settings: SETTINGS });
  const ctx = { _useTool: { allowed: new Map(villager.map((t) => [t.function.name, t])), fixedNames: new Set() } };
  let ran = 0;
  const exec = async () => { ran++; return 'ran'; };
  const hidden = await runUseTool({ name: 'delete_memory', arguments: { id: 'x' } }, exec, ctx);
  const madeUp = await runUseTool({ name: 'zzz_not_a_tool', arguments: {} }, exec, ctx);
  assert.equal(ran, 0);
  assert.match(hidden, /^There's no tool called delete_memory here\. Nothing ran\./);
  assert.match(madeUp, /^There's no tool called zzz_not_a_tool here\. Nothing ran\./);
  assert.ok(!/delete_memory/.test(hidden.split('Closest:')[1] ?? ''), 'never suggests a tool the room can\'t use');
});

test('closestNames ranks shared words and near spellings first', () => {
  assert.deepEqual(closestNames('schedule_add_remind', ['recall', 'schedule_add_reminder', 'schedule_find', 'web_search']).slice(0, 2), ['schedule_add_reminder', 'schedule_find']);
});

// ── Bookkeeping names the real tool ────────────────────────────────────────

const viaUse = (name, args, id = 'c1') => ({ id, type: 'function', function: { name: 'use_tool', arguments: JSON.stringify({ name, arguments: args }) } });
const direct = (name, args, id = 'c2') => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

test('effectiveCall opens use_tool; a direct call is itself', () => {
  assert.deepEqual(effectiveCall(viaUse('schedule_find', { query: 'tea' })), { name: 'schedule_find', args: { query: 'tea' }, via: 'use_tool' });
  assert.equal(effectiveName(direct('recall', { query: 'x' })), 'recall');
  assert.equal(effectiveName({ function: { name: 'use_tool', arguments: 'not json' } }), 'use_tool');
});

test('use_tool(x, a) and x(a) are the same call for the per-reply limit', () => {
  assert.equal(callSignature(viaUse('schedule_find', { query: 'tea', limit: 3 })), callSignature(direct('schedule_find', { limit: 3, query: 'tea' })));
});

test('records, the last-turn line and the turn log name the tool inside use_tool', () => {
  const msgs = [
    { role: 'user', content: 'find tea' },
    { role: 'assistant', content: null, tool_calls: [viaUse('find_graph_node', { query: 'tea' })] },
    { role: 'tool', tool_call_id: 'c1', content: 'found: tea-ritual-x7' },
    { role: 'assistant', content: 'Found it.' },
    { role: 'user', content: 'thanks' },
  ];
  const collapsed = collapseToolTurns(msgs, { records: true });
  const record = collapsed.find((m) => m.role === 'system');
  assert.match(record.content, /find_graph_node/);
  assert.doesNotMatch(record.content, /use_tool/);
  assert.match(lastTurnRecord(msgs), /find_graph_node/);
  const r = describeRound({ round: 0, finishReason: 'tool_calls', toolCalls: [viaUse('find_graph_node', {})], ran: true });
  assert.deepEqual(r.calls, ['find_graph_node']);
  assert.deepEqual(r.viaUseTool, ['find_graph_node'], 'the log says it went through use_tool');
  assert.equal(describeRound({ round: 0, finishReason: 'tool_calls', toolCalls: [direct('recall', {})], ran: true }).viaUseTool, undefined);
});

test('the roster names this turn\'s use_tool tools', () => {
  const p = planTurnTools({ full: full(), surfaced: surfaced(['graph']), settings: SETTINGS });
  const roster = formatToolRoster(p.tools, p.depth);
  assert.match(roster, /Through use_tool this turn: .*create_graph_node/);
  assert.doesNotMatch(roster, /More I can pull in with request_tools: [^.]*\bgraph\b/);
  assert.doesNotMatch(roster.split('Through use_tool')[0], /use_tool/);
});

test('request_tools: what I pull in joins the list for the rest of the turn', async () => {
  const plan = planTurnTools({ full: full(), surfaced: surfaced([]), settings: SETTINGS });
  const ctx = { _useTool: useToolContext(plan), _requestedModules: new Set() };
  const out = await executeToolCall('request_tools', JSON.stringify({ modules: 'graph, web' }), ctx);
  assert.match(out, /In my tool list for the rest of this turn, so I call them directly: .*create_graph_node/);
  assert.match(out, /Already in my direct list: .*web_search/);
  assert.match(out, /After this turn they stay in my use_tool list/);
  assert.deepEqual([...ctx._requestedModules].sort(), ['graph', 'web'], "they ride the next turns' depth lists");
  const grown = toolsWithRequested(plan, ctx._requestedModules, SETTINGS);
  assert.deepEqual(names(grown).slice(0, plan.tools.length), names(plan.tools), 'the fixed list comes first, unchanged');
  assert.ok(names(grown).includes('create_graph_node'));
  assert.ok(grown.length <= 64, 'never past the ceiling');
  assert.equal(toolsWithRequested(plan, new Set(), SETTINGS), null, 'nothing pulled in → the list stays');
});

test('request_tools: past the ceiling, the rest stay on use_tool with their schemas', async () => {
  const plan = planTurnTools({ full: full(), surfaced: surfaced([]), settings: SETTINGS });
  const tight = { ...SETTINGS, maxToolsPerTurn: plan.tools.length + 2 };
  const ctx = { _useTool: useToolContext(plan), _requestedModules: new Set() };
  const out = await executeToolCall('request_tools', JSON.stringify({ modules: 'graph' }), ctx);
  assert.ok(out.length);
  const grown = toolsWithRequested(plan, new Set(['graph']), tight);
  assert.equal(grown.length, plan.tools.length + 2);
  const { requestedToolsText } = await import('../src/tools/tools-at-depth.js');
  const text = requestedToolsText(['graph'], useToolContext(plan), tight);
  assert.match(text, /The list is full, so these I call with use_tool\./);
  assert.match(text, /"name":"[a-z_]+graph[a-z_]*"/);
});

// A provider that only takes listed tool names bends a call to any other name
// onto the nearest listed one (2026-12-11: list_care_facts came back as
// list_tomes five times). This stub does the same.
function bendingProvider(wanted) {
  return (tools) => {
    const listed = (tools ?? []).map((t) => t.function.name);
    if (listed.includes(wanted)) return wanted;
    return closestNames(wanted, listed, 1)[0];
  };
}

test("pipeline: after request_tools, a call by the tool's own name reaches it, even on a provider that bends unlisted names", async () => {
  const plan = planTurnTools({ full: full(), surfaced: surfaced([]), settings: SETTINGS });
  assert.ok(!names(plan.tools).includes('list_care_facts'));
  const toolCtx = { wardPrivate: true, _useTool: useToolContext(plan), _requestedModules: new Set() };
  const ran = [];
  const executeTool = async (name) => { ran.push(name); return `ran ${name}`; };
  const bend = bendingProvider('list_care_facts');
  let round = 0;
  const callUpstream = async (msgs, tools) => {
    const offered = tools ?? plan.tools;
    round++;
    if (round === 1) return { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [direct('request_tools', { modules: 'memory-edit' }, 'c1')] } }] };
    if (round === 2) return { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [direct(bend(offered), {}, 'c2')] } }] };
    return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Read them.' } }] };
  };
  const realExec = async (name, argsJson, ctx) => (name === 'request_tools' ? executeToolCall(name, argsJson, ctx) : executeTool(name));
  await runToolCallLoop({
    callUpstream, baseMessages: [{ role: 'user', content: 'what are my care facts?' }], executeTool: realExec, toolCtx,
    rosterTools: plan.tools, depthTools: plan.depth,
    getTools: () => toolsWithRequested(plan, toolCtx._requestedModules, SETTINGS) ?? undefined,
  });
  assert.deepEqual(ran, ['list_care_facts'], 'not bent onto list_tomes');
});

// ── Pipeline (E.2): the shared tool loop runs a depth tool through use_tool ─

test('pipeline: a stub model calls use_tool; the real executor runs the inner tool and the records name it', async () => {
  const plan = planTurnTools({ full: full(), surfaced: surfaced(['files']), settings: SETTINGS });
  assert.ok(names(plan.depth).includes('list_files'));
  const toolCtx = { wardPrivate: true, _useTool: useToolContext(plan) };
  const surfaceSaw = [];
  // A surface executor that gates by name (like noticing's or the villager audit).
  const executeTool = (name, argsJson, ctx) => { surfaceSaw.push(name); return executeToolCall(name, argsJson, ctx); };
  const sent = [];
  let round = 0;
  const callUpstream = async (msgs, tools) => {
    sent.push({ tools: tools ?? null, msgs });
    round++;
    if (round === 1) {
      return { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [viaUse('list_files', { dir: 'docs' }, 'call-1')] } }] };
    }
    return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'The docs folder has the specs.' } }] };
  };
  const rounds = [];
  const { data, toolRounds } = await runToolCallLoop({
    callUpstream, baseMessages: [{ role: 'system', content: 'ID' }, { role: 'user', content: 'what is in docs?' }],
    timeAnchor: '[Now] 10:00', executeTool, toolCtx, rosterTools: plan.tools, depthTools: plan.depth,
    onRound: (r) => rounds.push(r),
  });
  assert.equal(data.choices[0].message.content, 'The docs folder has the specs.');
  assert.deepEqual(surfaceSaw, ['list_files'], 'the surface executor saw the real tool, not use_tool');
  const result = toolRounds[0].results[0].content;
  assert.match(result, /cache-stable-prompts-build-spec\.md/, 'the real list_files ran');
  assert.deepEqual(rounds[0].calls, ['list_files']);
  const anchor = sent[0].msgs.at(-1).content;
  assert.match(anchor, /Through use_tool this turn: .*list_files/);
  const history = collapseToolTurns([
    { role: 'user', content: 'what is in docs?' },
    { role: 'assistant', content: null, tool_calls: toolRounds[0].toolCalls },
    ...toolRounds[0].results.map((r) => ({ role: 'tool', tool_call_id: r.tool_call_id, content: r.content })),
    { role: 'assistant', content: 'The docs folder has the specs.' },
  ], { records: true });
  assert.match(history.find((m) => m.role === 'system').content, /I called list_files \(returned: docs:/);
});

test('pipeline: on a gated turn use_tool can\'t reach a tool the room isn\'t allowed', async () => {
  const villager = composeDiscordTools({ isVillager: true, grants: {}, settings: SETTINGS });
  const toolCtx = { wardPrivate: false, _useTool: { allowed: new Map(villager.map((t) => [t.function.name, t])), fixedNames: new Set() } };
  const surfaceSaw = [];
  const executeTool = (name, argsJson, ctx) => { surfaceSaw.push(name); return executeToolCall(name, argsJson, ctx); };
  let round = 0;
  const { toolRounds } = await runToolCallLoop({
    callUpstream: async () => (++round === 1
      ? { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [viaUse('list_files', { path: '.' })] } }] }
      : { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }] }),
    baseMessages: [{ role: 'user', content: 'hi' }], executeTool, toolCtx,
  });
  assert.deepEqual(surfaceSaw, [], 'nothing reached the executor');
  assert.match(toolRounds[0].results[0].content, /no tool called list_files here\. Nothing ran\./);
});

test('executeCall passes direct calls straight through', async () => {
  const out = await executeCall(direct('get_datetime', {}), async (n) => `ran ${n}`, {});
  assert.equal(out, 'ran get_datetime');
});
