// The butler hands originals back by position, so every lookup has to say exactly
// where its items stand (the `_items` hook). These run the real lookups over stub
// services: each item a lookup reports must be in the text it returned, in order,
// and what a mark fetches "whole" must be the whole thing.

import { test, before } from 'node:test';
import assert from 'node:assert/strict';

process.env.PROTO_FAMILIAR_PHYLACTERY_DISABLED = '1';
process.env.PROTO_FAMILIAR_UNRUH_DISABLED = '1';

const { executeToolCall, initCerebellumTools, readSettingsSync } = await import('../cerebellum.js');
const { __setPhylacteryClientForTest, __setUnruhClientForTest } = await import('../thalamus.js');
const { createResults, placeItems } = await import('../src/butler/results.js');
const { substituteMacros } = await import('../macros.js');
const { searchWeb } = await import('../src/search/websearch.js');

const CUT = { id: 'kiln-day-k2', granularity: 'daily', date: '2026-01-02', score: 0.9, truncated: true, chars: 900, excerpt: 'The kiln.\n1. first shelf\n2. second shelf […]' };
const WHOLE = { id: 'glaze-a1', granularity: 'significant', date: '2026-01-03', score: 0.7, excerpt: 'Glaze is for {{user}}.' };
const KILN = 'The kiln.\n1. first shelf\n2. second shelf\n\nAnd the end of it, which the search had cut.';
const INTENTIONS = [
  { id: 'ask-about-the-kiln-x1', what: 'Ask about the kiln', why: 'It hummed.', trigger: { kind: 'at', at: '2099-01-02T09:00:00' }, status: 'active' },
  { id: 'glaze-notes-x2', what: 'Glaze notes', trigger: { kind: 'free_time' }, status: 'active' },
];
const answers = {
  memory_search: { results: [CUT, WHOLE] }, memory_by_timerange: { results: [CUT, WHOLE] },
  memory_list: { memories: [{ id: CUT.id, granularity: 'daily', date: '2026-01-02', content: KILN }] },
  memory_read_by_id: { ok: true, id: CUT.id, granularity: 'daily', date: '2026-01-02', content: KILN },
  graph_node_search: { results: [{ id: 'kiln-n1', label: 'Kiln', type: 'object', description: 'Red.' }, { id: 'glaze-n2', label: 'Glaze', type: 'topic' }] },
  graph_subgraph: { nodes: [{ id: 'kiln-n1', label: 'Kiln' }, { id: 'glaze-n2', label: 'Glaze' }], edges: [{ id: 'e-1', fromId: 'kiln-n1', toId: 'glaze-n2', type: 'needs' }] },
  schedule_find: { ok: true, matches: [{ id: 'fire-it-x1', type: 'event', label: 'Fire it', when: '2099-01-02T09:00:00', payload: {} }, { id: 'buy-clay-x2', type: 'task', label: 'Buy clay', payload: {} }] },
  intention_list: { ok: true, intentions: INTENTIONS },
  tracker_list: { ok: true, trackers: [{ id: 'clay-t1', label: 'Clay', archetype: 'stock' }, { id: 'heat-t2', label: 'Heat', archetype: 'log', sensitive: true }] },
};
const client = { callTool: async ({ name }) => ({ content: [{ type: 'text', text: JSON.stringify(answers[name] ?? { ok: true }) }] }) };
const TOMES = [{ id: 't1', name: 'Workshop', enabled: true, entries: {
  1: { uid: 1, comment: 'Kiln care', keys: ['kiln'], content: 'Sweep the kiln.\n\nThen rest it.', enabled: true },
  2: { uid: 2, comment: 'Glaze', keys: ['glaze'], content: 'Two coats on the kiln shelf.', enabled: true },
} }];

before(() => {
  __setPhylacteryClientForTest(client);
  __setUnruhClientForTest(client);
  initCerebellumTools({
    readTomes: async () => TOMES, listTomes: async () => [{ name: 'Workshop', entries: 2 }, { name: 'Garden', entries: 1 }],
    getVillageRegistry: async () => ({ categories: [], locations: [], villagers: [{ id: 'sam-v1', name: 'Sam', aliases: [], notes: 'Throws pots.' }, { id: 'kim-v2', name: 'Kim', aliases: [] }] }),
  });
});

async function look(name, args = {}) {
  const items = [];
  const text = await executeToolCall(name, JSON.stringify(args), { wardPrivate: true, _items: (f) => items.push(...f) });
  return { text, items, plain: await executeToolCall(name, JSON.stringify(args), { wardPrivate: true }) };
}
const macros = (s) => substituteMacros(s, readSettingsSync());

for (const [name, args, count] of [
  ['recall', { query: 'kiln' }, 2], ['recall_timeframe', { from: '2026-01-01', to: '2026-01-05' }, 2], ['list_memories', {}, 1],
  ['find_graph_node', { query: 'kiln' }, 2], ['find_graph_edges', { nodeId: 'kiln-n1' }, 1],
  ['schedule_find', { query: 'i' }, 2], ['intention_list', {}, 2], ['tracker_list', {}, 2], ['village_lookup', {}, 2],
  ['list_tomes', {}, 2], ['read_tome', { tome: 'Workshop' }, 2], ['read_tome', { query: 'kiln' }, 2],
]) {
  test(`${name} ${JSON.stringify(args)}: its items are where it says`, async () => {
    const { text, items, plain } = await look(name, args);
    assert.equal(text, plain, 'the butler reads what I would read');
    const resolved = items.map((i) => (typeof i === 'string' ? macros(i) : { ...i, text: macros(i.text) }));
    assert.equal(resolved.length, count, text);
    const placed = placeItems(text, resolved);
    assert.equal(placed.length, count, `every item is in the text:\n${text}\n${JSON.stringify(items)}`);
    const keys = resolved.map((i) => i.key).filter(Boolean);
    assert.equal(new Set(keys).size, keys.length, 'no two items share a key');
    assert.ok(!keys.some((k) => /undefined|null/.test(k)), keys.join(' '));
  });
}

test('a mark on the start of something brings all of it', async () => {
  for (const [name, args, whole] of [
    ['recall', { query: 'kiln' }, KILN], ['list_memories', {}, KILN],
    ['read_tome', { tome: 'Workshop' }, 'Sweep the kiln.\n\nThen rest it.'], ['intention_list', {}, 'why: It hummed.'],
  ]) {
    const { text, items } = await look(name, args);
    const r = createResults();
    r.add({ name, args, text, items });
    const at = r.marks.findIndex((m) => m.more && (name !== 'intention_list' || m.key.includes('kiln')));
    assert.ok(at >= 0, `${name} knows how to fetch the rest`);
    const got = await r.originals(r.pick(at + 1).picked, (n, a) => executeToolCall(n, JSON.stringify(a), { wardPrivate: true }));
    assert.ok(got.text.includes(whole), got.text);
    assert.ok(!/didn't come through/.test(got.text), got.text);
  }
});

test('a search says when it was cut short', async () => {
  const cut = await look('recall', { query: 'kiln', limit: 2 });
  assert.match(cut.text, /\n\(The 2 closest\. A higher limit, up to 20, or other words can turn up more\.\)/);
  assert.doesNotMatch(cut.plain, /closest/, 'only my butler needs that, I know my own limit');
  assert.doesNotMatch((await look('recall', { query: 'kiln' })).text, /closest/, 'two came, five were asked for');
});

test('a memory by its id says which one it is, and still comes as one text', async () => {
  const { text, items } = await look('read_memory_by_id', { id: CUT.id });
  assert.deepEqual(items, [{ of: `memory:${CUT.id}` }]);
  const r = createResults();
  r.add({ name: 'read_memory_by_id', args: { id: CUT.id }, text, items });
  assert.ok((await r.originals(r.pick('r1').picked)).text.includes(KILN));
});

test('a web search: one item per hit', async () => {
  const html = ['a', 'b'].map((x) => `<div class="result results_links_deep">
    <div class="links_main">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2F${x}">Result ${x}</a>
      <a class="result__snippet">About ${x}.</a>
    </div>
  </div>`).join('\n');
  const items = [];
  const text = await searchWeb('clay', {}, {
    fetchFn: async (href) => ({ ok: true, url: href, status: 200, headers: { get: () => null }, text: async () => html }), lookupFn: async () => [{ address: '93.184.216.34', family: 4 }],
  }, { onItems: (f) => items.push(...f) });
  assert.equal(items.length, 2, text);
  assert.equal(placeItems(text, items).length, 2);
  assert.match(items[1].text ?? items[1], /https:\/\/example\.com\/b/);
});
