// Next-contact intentions come back (D2 step 1, docs/known-issues-fix-plans.md).
//
// An 'on_next_contact' intention used to have no way back into a conversation.
// These tests pin the Node half: when a contact starts (the activity clock),
// the [Next time we talk] block, and — through the real enrich() with stub
// Phylactery/Unruh clients — that the block only appears on a live turn in my
// human's own room with my human speaking, is capped, and marks only the
// 'said' items it showed.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  CONTACT_GAP_MS, contactStartFor, contactSinceFor, recordUserActivity, getLastUserActivity,
} from '../src/sessions/last-activity.js';
import {
  NEXT_CONTACT_CAP, capNextContact, saidIdsOf, nextContactEnabled, __setContactSinceForTest,
} from '../src/schedule/next-contact.js';
import { formatTemporalContext } from '../src/schedule/temporal-format.js';

const MIN = 60_000;
const T0 = Date.parse('2026-12-05T17:00:00Z');

// ── When a contact starts ───────────────────────────────────────────

describe('contact start, from the activity clock', () => {
  it('a first message, or one after the gap, starts a contact', () => {
    assert.equal(contactStartFor(null, T0), T0);
    assert.equal(contactStartFor({ ms: T0 - CONTACT_GAP_MS, contactStartedMs: T0 - 99 * MIN }, T0), T0);
  });

  it('a message inside the gap carries the contact under way', () => {
    assert.equal(contactStartFor({ ms: T0 - 5 * MIN, contactStartedMs: T0 - 40 * MIN }, T0), T0 - 40 * MIN);
  });

  it('an older record with no contact start leaves it unknown until the next gap', () => {
    assert.equal(contactStartFor({ ms: T0 - 5 * MIN }, T0), null);
  });

  it('a live turn reads the same contact whether this message was stamped yet or not', () => {
    const before = { ms: T0 - 2 * 60 * MIN, contactStartedMs: T0 - 3 * 60 * MIN };   // last contact, hours ago
    const after  = { ms: T0, contactStartedMs: T0 };                                    // this message's own stamp
    assert.equal(contactSinceFor(before, T0), T0);
    assert.equal(contactSinceFor(after, T0), T0);
    assert.equal(contactSinceFor(null, T0), T0);
    assert.equal(contactSinceFor({ ms: T0 - MIN }, T0), null);
  });

  it('recordUserActivity keeps the start across a conversation and resets after a quiet stretch', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pf-contact-'));
    try {
      const at = (ms) => new Date(ms).toISOString();
      await recordUserActivity({ tomesDir: dir, ts: at(T0) });
      assert.equal((await getLastUserActivity({ tomesDir: dir })).contactStartedMs, T0);
      await recordUserActivity({ tomesDir: dir, ts: at(T0 + 10 * MIN) });
      assert.equal((await getLastUserActivity({ tomesDir: dir })).contactStartedMs, T0, 'same conversation, same contact');
      await recordUserActivity({ tomesDir: dir, ts: at(T0 + 10 * MIN + CONTACT_GAP_MS) });
      const r = await getLastUserActivity({ tomesDir: dir });
      assert.equal(r.contactStartedMs, T0 + 10 * MIN + CONTACT_GAP_MS, 'back after a quiet stretch: a new contact');
      assert.equal(r.ms, T0 + 10 * MIN + CONTACT_GAP_MS, 'lastUserMessageAt reads as before');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

// ── The block ───────────────────────────────────────────────────────

describe('[Next time we talk] rendering', () => {
  it('shows each item with whether it closes by saying or doing, and how many wait', () => {
    const out = formatTemporalContext({
      intentions_next_contact: [
        { id: 'ask-trip-aa', what: 'I ask how the trip went', closes: 'said' },
        { id: 'file-recipe-bb', what: 'I file the recipe', closes: 'done', why: 'they asked me to keep it' },
      ],
      intentions_next_contact_more: 2,
    });
    assert.match(out, /\[Next time we talk\]/);
    assert.match(out, /\(ask-trip-aa\) I ask how the trip went · say/);
    assert.match(out, /\(file-recipe-bb\) I file the recipe · do — because they asked me to keep it/);
    assert.match(out, /…and 2 more \(intention_list shows them\)/);
  });

  it('renders nothing when nothing is waiting', () => {
    assert.doesNotMatch(formatTemporalContext({ intentions_next_contact: [] }), /Next time we talk/);
  });

  it('caps oldest-first and names the said ones among those shown', () => {
    const items = Array.from({ length: 7 }, (_, n) => ({ id: `i${n}`, what: `item ${n}`, closes: n % 2 ? 'said' : 'done' }));
    const { shown, more } = capNextContact(items);
    assert.equal(shown.length, NEXT_CONTACT_CAP);
    assert.ok(NEXT_CONTACT_CAP <= 2, 'one or two at a time (ward decision, 0.14.170)');
    assert.equal(more, 7 - NEXT_CONTACT_CAP);
    assert.deepEqual(saidIdsOf(shown), ['i1']);
  });

  it('one that names a day goes before the ones that can wait', () => {
    const items = [{ id: 'a', what: 'ask about the garden' }, { id: 'b', what: 'ask if the 3 March booking is confirmed' }, { id: 'c', what: 'tell them about the heron', why: 'before Friday' }];
    assert.deepEqual(capNextContact(items).shown.map(i => i.id), ['b', 'c']);
    assert.deepEqual(capNextContact([items[0], { id: 'm', what: 'ask what may come of it' }]).shown.map(i => i.id), ['a', 'm'], '"may" is not a date');
  });

  it('has an off-switch', () => {
    assert.equal(nextContactEnabled({}), true);
    assert.equal(nextContactEnabled({ PROTO_FAMILIAR_NEXT_CONTACT_DISABLED: '1' }), false);
  });
});

// ── Through the real enrich(), with stub Phylactery and Unruh ─────────

describe('enrich() brings next-contact intentions back', () => {
  let thalamus;
  const calls = [];
  const waiting = Array.from({ length: 7 }, (_, n) => ({
    id: `next-${n}`, what: `next-contact thing ${n}`, closes: n === 0 || n === 6 ? 'said' : 'done',
    trigger: { kind: 'on_next_contact' }, condition: {},
  }));
  const text = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj) }] });

  before(async () => {
    thalamus = await import('../thalamus.js');
    thalamus.__setPhylacteryClientForTest({ callTool: async () => text({ ok: true, items: [], results: [], nodes: [] }) });
    thalamus.__setUnruhClientForTest({
      callTool: async ({ name, arguments: args }) => {
        calls.push({ name, args });
        if (name === 'temporal_context') {
          return text({
            ts: args.now,
            schedule: { phase: null, window: [], edges: [], linked: [] },
            routine: [], interests: { standing: [], live: [] },
            handoff: { intent: null, open_threads: [], id: null },
            gcal_projection: [], intentions_due: [], bookmarks: [],
            // Unruh lists these only when a contact was passed.
            intentions_next_contact: args.contact_since ? waiting : [],
            intentions_practice: args.contact_since ? [
              { id: 'habit-a1', what: 'I stop checking the oven twice', created_at: args.now, marks: [], trigger: { kind: 'practice' } },
              { id: 'habit-b2', what: 'I stop checking the oven light', created_at: args.now, marks: [], trigger: { kind: 'practice' } },
            ] : [],
          });
        }
        return text({ ok: true, nodes: [], intentions: [], items: [] });
      },
    });
    __setContactSinceForTest(Date.parse('2026-12-05T17:00:00Z'));
  });
  after(() => { __setContactSinceForTest(undefined); });

  const tick = () => new Promise(r => setImmediate(r));
  const callsOf = (name) => calls.filter(c => c.name === name);

  it('my human speaking in their own room: two shown, the rest counted, the said one counted as shown', async () => {
    calls.length = 0;
    const out = await thalamus.enrich('hi, I\'m back, I kept checking the oven', { liveTurn: true, wardSpeaking: true });
    await tick();
    assert.match(out.dynamic, /\[Next time we talk\]/);
    assert.match(out.dynamic, /\(next-1\) next-contact thing 1 · do/);
    assert.doesNotMatch(out.dynamic, /next-contact thing 2/, 'two at a time');
    assert.match(out.dynamic, /…and 5 more/);
    assert.deepEqual(out.nextContactShown.map(i => i.id), ['next-0', 'next-1'], 'handed to the said check');
    assert.match(out.dynamic, /\[A habit I'm working on\] \(habit-a1\) I stop checking the oven twice — not caught yet/);
    assert.equal(out.dynamic.split('[A habit').length, 2, 'one habit at most');
    const tc = callsOf('temporal_context').at(-1);
    assert.match(tc.args.contact_since, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/, 'a local-naive contact start, worked out in code');
    const marks = callsOf('intention_mark_surfaced');
    assert.equal(marks.length, 1);
    assert.deepEqual(marks[0].args.ids, ['next-0'], 'only the said one that was shown — next-6 waited behind the cap');
    assert.equal(marks[0].args.contact_since, tc.args.contact_since, 'counted for this conversation');
  });

  it('someone else speaking (a listed web speaker, the bridge): nothing shown, nothing marked', async () => {
    calls.length = 0;
    const out = await thalamus.enrich('hello from Claude Code', { liveTurn: true, wardSpeaking: false });
    await tick();
    assert.doesNotMatch(out.dynamic, /Next time we talk/);
    assert.equal(callsOf('temporal_context').at(-1)?.args.contact_since, undefined);
    assert.equal(callsOf('intention_mark_surfaced').length, 0);
  });

  it('a shared room, even with my human speaking: nothing shown, nothing marked', async () => {
    calls.length = 0;
    const out = await thalamus.enrich('hi all', { liveTurn: true, wardSpeaking: true, audience: 'friends', audiences: ['friends'], topicGrants: {} });
    await tick();
    assert.doesNotMatch(out.dynamic, /Next time we talk/);
    for (const c of callsOf('temporal_context')) assert.equal(c.args.contact_since, undefined);
    assert.equal(callsOf('intention_mark_surfaced').length, 0);
  });

  it('every link I made comes along in my human\'s own room only', async () => {
    const asked = async (over) => { calls.length = 0; await thalamus.enrich('hi', { liveTurn: true, wardSpeaking: true, ...over }); return callsOf('temporal_context').map(c => c.args.all_links); };
    assert.deepEqual(await asked(), [true]);
    // Somebody else there who may see my human's schedule: the short view.
    assert.deepEqual(await asked({ audience: { schedule: 'full' }, audiences: ['friends'], topicGrants: {} }), [undefined]);
  });

  it('not a live turn (a prompt preview): nothing shown, nothing marked', async () => {
    calls.length = 0;
    const out = await thalamus.enrich('preview', { wardSpeaking: true });
    await tick();
    assert.doesNotMatch(out.dynamic, /Next time we talk/);
    assert.equal(callsOf('intention_mark_surfaced').length, 0);
  });

  it('switched off: nothing shown, nothing marked', async () => {
    calls.length = 0;
    process.env.PROTO_FAMILIAR_NEXT_CONTACT_DISABLED = '1';
    try {
      const out = await thalamus.enrich('hi', { liveTurn: true, wardSpeaking: true });
      await tick();
      assert.doesNotMatch(out.dynamic, /Next time we talk/);
      assert.equal(callsOf('intention_mark_surfaced').length, 0);
    } finally { delete process.env.PROTO_FAMILIAR_NEXT_CONTACT_DISABLED; }
  });
});
