// Cache-stable prompts, pass 1 (docs/cache-stable-prompts-build-spec.md, Part B
// + E.1). Providers cache the longest identical start of a request, so two turns
// in a row must match down to the per-turn section. These pin:
//   - which lore may sit in the system message (stable entries only);
//   - sticky/cooldown timers, kept per conversation, that actually expire
//     (the page's version restarted a carried entry's timer every turn);
//   - the Discord layout: presence, availability and this turn's lore ride
//     in the per-turn section, never the system message;
//   - the two-turn property through the real history builder and assembly,
//     in my human's DM and in a shared room (which no longer slides).
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtempSync, writeFileSync } from 'node:fs';

const lore = await import('../src/tomes/tome-lore.js');
const timersStore = await import('../src/tomes/lore-timers.js');
const { loreForTurn } = await import('../src/tomes/room-lore.js');
const { discordPromptParts, buildHistoryForPrompt, assembleTurnMessages } = await import('../src/discord/discord-gateway.js');

const tmp = mkdtempSync(path.join(os.tmpdir(), 'pf-cache-stable-'));
let n = 0;
beforeEach(() => { timersStore.__setLoreTimersFileForTest(path.join(tmp, `timers-${++n}.json`)); });

// ── which lore is stable ────────────────────────────────────────────

test('only an always-on entry with nothing random or timed is stable', () => {
  assert.equal(lore.isStableLoreEntry({ constant: true }), true);
  assert.equal(lore.isStableLoreEntry({ constant: false, keys: ['x'] }), false);
  assert.equal(lore.isStableLoreEntry({ constant: true, sticky: 2 }), false);
  assert.equal(lore.isStableLoreEntry({ constant: true, cooldown: 1 }), false);
  assert.equal(lore.isStableLoreEntry({ constant: true, probability: 50 }), false);
  assert.equal(lore.isStableLoreEntry({ constant: true, probability: 50, useProbability: false }), true);
  assert.equal(lore.isStableLoreEntry({ constant: true, group: 'moods' }), false);
});

// ── timers ──────────────────────────────────────────────────────────

const tome = (entries) => [{ name: 'T', enabled: true, entries: Object.fromEntries(entries.map(e => [e.uid, { enabled: true, ...e }])) }];

/** Run activation turn by turn through the pure timer helpers. */
function runTurns(tomes, inputs) {
  let timers = {};
  const byUid = new Map(tomes.flatMap(t => Object.values(t.entries)).map(e => [e.uid, e]));
  return inputs.map((input) => {
    const aged = lore.ageLoreTimers(timers);
    const activated = lore.activateLore(tomes, input, { messages: [], opts: { scanDepth: 0 }, env: { timedEffects: aged } });
    const active = lore.activatedEntriesOf(activated).map(e => e.uid);
    timers = lore.settleLoreTimers({ before: timers, aged, activatedEntries: lore.activatedEntriesOf(activated), entryFor: (u) => byUid.get(u) });
    return active;
  });
}

test('a sticky entry stays for its turns, lets go, then waits out its cooldown', () => {
  const t = tome([{ uid: 'tea', keys: ['tea'], content: 'tea notes', sticky: 2, cooldown: 2 }]);
  const seen = runTurns(t, ['tea please', 'hello', 'hello', 'tea again', 'tea once more', 'tea!']);
  assert.deepEqual(seen.map(a => a.includes('tea')), [true, true, false, false, true, true],
    'fired, carried one more turn, let go, cooled down for a turn, fired again');
});

test('regression: a carried sticky entry does not restart its own timer (it used to stay forever)', () => {
  const t = tome([{ uid: 'a', keys: ['apple'], content: 'apple', sticky: 3 }]);
  const seen = runTurns(t, ['apple', 'x', 'x', 'x', 'x', 'x']);
  assert.deepEqual(seen.map(a => a.length), [1, 1, 1, 0, 0, 0]);
});

test('pipeline: loreForTurn keeps timers per conversation on disk', async () => {
  const dir = mkdtempSync(path.join(tmp, 'tomes-'));
  writeFileSync(path.join(dir, 'T-Tome.json'), JSON.stringify({ name: 'T', enabled: true, entries: {
    tea: { uid: 'tea', enabled: true, keys: ['tea'], content: 'TEA', sticky: 2, contentTag: 'self' },
  } }));
  const turn = (content, timerKey) => loreForTurn({ content, settings: { tomeScanDepth: 0 }, tomesDir: dir, timerKey });
  assert.match((await turn('tea time', 's-1')).perTurn, /TEA/);
  assert.match((await turn('anyway', 's-1')).perTurn, /TEA/, 'carried in the same conversation');
  assert.equal((await turn('anyway', 's-2')).perTurn, '', 'another conversation has its own timers');
  assert.equal((await turn('anyway', 's-1')).perTurn, '', 'and the run ends');
});

// ── the Discord layout ──────────────────────────────────────────────

test('Discord: the system message holds only what is the same every turn', () => {
  const p = discordPromptParts({
    staticBlock: 'IDENTITY', coreSeg: 'CORE', lore: { lead: 'STABLE-LEAD', tail: 'STABLE-TAIL', perTurn: 'KEYWORD-LORE' },
    presence: 'PRESENCE', availability: 'AVAILABILITY', dynamic: '[Now] 18:00',
  });
  assert.equal(p.systemContent, 'STABLE-LEAD\n\n---\n\nIDENTITY\n\n---\n\nCORE\n\n---\n\nSTABLE-TAIL');
  assert.equal(p.dynamic, '[Now] 18:00\n\nPRESENCE\n\nAVAILABILITY\n\nKEYWORD-LORE');
});

// ── two turns in a row (E.1) ────────────────────────────────────────

const T0 = Date.parse('2026-12-05T10:00:00Z');
const at = (i) => new Date(T0 + i * 60_000).toISOString();
function session(count, audienceTag) {
  const messages = [];
  for (let i = 0; i < count; i++) {
    messages.push({ id: `m${i}`, role: i % 2 ? 'assistant' : 'user', content: `line ${i}`, timestamp: at(i), ...(audienceTag && !(i % 2) ? { speaker: i % 4 ? 'Sam' : 'Robin' } : {}) });
  }
  return { sessionId: 's-test', audienceTag: audienceTag ?? 'ward-private', messages };
}

/** A Discord turn's messages, through the real builders. */
function discordTurn(sess, userText, { lore: l, presence, dynamic }) {
  const { systemContent, dynamic: turnDynamic } = discordPromptParts({
    staticBlock: 'IDENTITY', coreSeg: 'CORE', lore: l, presence, availability: '', dynamic,
  });
  const convo = [...buildHistoryForPrompt(sess), { role: 'user', content: userText }];
  return assembleTurnMessages({ systemContent, convo, dynamic: turnDynamic, depth: 4 });
}

function assertSharedPrefix(first, next, label) {
  const dyn = first.findIndex((m, i) => i > 0 && m.role === 'system' && /^\[Now\]/.test(m.content));
  assert.ok(dyn > 1, `${label}: the per-turn section is below the history start`);
  assert.deepEqual(next.slice(0, dyn), first.slice(0, dyn), `${label}: everything above the per-turn section repeats exactly`);
}

for (const [label, audienceTag, size] of [['my human\'s DM', null, 24], ['a shared room past the old 30-line window', 'friends', 80]]) {
  test(`pipeline: two turns in a row match down to the per-turn section — ${label}`, () => {
    const s1 = session(size, audienceTag);
    const first = discordTurn(s1, 'what about tea?', {
      lore: { lead: 'STABLE', tail: '', perTurn: 'TEA NOTES' }, presence: 'Robin is talking to me.', dynamic: '[Now] 10:30',
    });
    const s2 = { ...s1, messages: [...s1.messages,
      { id: 'u', role: 'user', content: 'what about tea?', timestamp: at(size) },
      { id: 'a', role: 'assistant', content: 'Tea is good.', timestamp: at(size + 1) }] };
    const next = discordTurn(s2, 'and the garden?', {
      lore: { lead: 'STABLE', tail: '', perTurn: 'GARDEN NOTES' }, presence: 'Sam is talking to me.', dynamic: '[Now] 10:32',
    });
    assertSharedPrefix(first, next, label);
  });
}
