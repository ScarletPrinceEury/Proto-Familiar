/**
 * Pondering — the Familiar's free-cycle thinking.
 *
 * Step 1 of the caring spine (see docs/caring-spine-build-plan.md).
 * On demand, ponderOnce() asks the model to think about a given topic
 * AS the Familiar (first person, private, honest) and writes the
 * resulting thought to a dedicated tome: "Familiar's Ponderings".
 *
 * Honesty rule: every claim of "I've been thinking about X" must be
 * backed by a real, timestamped entry in this tome. That's the whole
 * point of this step — building the trace, before we build anything
 * that surfaces it.
 *
 * Not built here (later steps): scheduling, interest-driven topic
 * selection, threat-level dial, user-facing delivery.
 */

import path from 'path';
import { personNamedIn } from '../village/reach-policy.js';
import { alsoCalled } from '../village/names.js';
import { SLUG_ALPHABET } from '../../slug-ids.js';
import { fileURLToPath } from 'url';
import { callProviderChat, familiarDeliberationMessages } from '../../llm-call.js';
import { providerRequiresKey, resolveReasoningEffort } from '../../providers.js';

import { REPO_ROOT } from '../../repo-root.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TOMES_DIR = path.join(REPO_ROOT, 'tomes');

// Short pondering uid ("ponder-x7k2m3") — 0.8.x id overhaul. Same lookalike-free
// alphabet as the Unruh/Phylactery slug ids; 6 chars ≈ 887M combinations,
// plenty for one tome's entries (and the writer re-rolls on collision).
export function shortPonderUid() {
  let s = '';
  for (let i = 0; i < 6; i++) s += SLUG_ALPHABET[Math.floor(Math.random() * SLUG_ALPHABET.length)];
  return `ponder-${s}`;
}

export const PONDERINGS_TOME_NAME = "Familiar's Ponderings";
const PONDERINGS_TOME_DESC =
  "Quiet thoughts the Familiar had during free cycles. Not keyword-triggered " +
  "into chat context; written here so my human can find and read them. Each " +
  "entry is a real, timestamped record of an actual moment of thinking.";

// ── Tome helpers ─────────────────────────────────────────────────
//
// All coordination (locking + atomic write) is owned by thalamus.
// findOrCreatePonderingsTome is now a thin name-aware wrapper around
// thalamus.findOrCreateTomeByName, and the entry write inside
// ponderOnce uses thalamus.modifyTomeFile — both keyed by the file's
// absolute path, so a concurrent recent-ponderings.deletePondering
// or server.js writeTome on the same file serialises against this
// write rather than clobbering it.

import { findOrCreateTomeByName, modifyTomeFile, setIntention, listIntentions, updateIntention } from '../../thalamus.js';
import { threadRefFor } from './thread-ref.js';
import { readOutcome } from '../schedule/predictions.js';

/**
 * Keep a tell for my human as a 'said' next-contact intention (D2 step 2: one
 * store for "next time"). It comes up the next time my human writes, under
 * [Next time we talk], and closes once it's been in front of me. `about` is
 * what I was thinking about when it came up, kept as the why. Returns the
 * intention_set result ({ ok, id } or { ok:false, error }); never throws.
 */
// A tell joins one already waiting from the same pondering thread (0.14.164,
// ward-approved): both thoughts are kept, in one intention, so a thread that
// keeps producing things to say reaches my human as one message rather than a
// row of them. The thread is the topic I was thinking about, kept as a ref.
const MAX_TELL_CHARS = 400;   // Unruh's MAX_WHAT_CHARS: past it, a new one starts
export { threadRefFor };

export async function storeTellAsIntention({ summary, about = null, set = setIntention, list, update } = {}) {
  const what = String(summary ?? '').trim();
  if (!what) return { ok: false, error: 'empty tell' };
  const ref = threadRefFor(about);
  // The real list/update only go with the real set: a caller that passes its
  // own set (a test) never reaches Unruh through the join, which would start a
  // real child process that keeps the test from exiting.
  const real = set === setIntention;
  const lister = list ?? (real ? listIntentions : null);
  const updater = update ?? (real ? updateIntention : null);
  try {
    if (ref && lister && updater) {
      const open = await lister({ limit: 500 }).catch(() => null);
      const waiting = (Array.isArray(open?.intentions) ? open.intentions : [])
        .filter(i => i && (i.status ?? 'active') === 'active' && i.source === 'pondering'
          && i.trigger?.kind === 'on_next_contact' && i.closes === 'said' && !i.surfaced_at
          && Array.isArray(i.refs) && i.refs.includes(ref))
        .sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))[0];
      const joined = waiting ? `${waiting.what}\n+ ${what}` : null;
      if (joined && joined.length <= MAX_TELL_CHARS) {
        const r = await updater({ id: waiting.id, what: joined });
        if (r?.ok && r.updated !== 0) return { ok: true, id: waiting.id, joined: true };
      }
    }
    return await set({
      what,
      ...(about ? { why: `it came up while I was thinking about ${String(about).slice(0, 200)}` } : {}),
      ...(ref ? { refs: [ref] } : {}),
      trigger: { kind: 'on_next_contact' },
      closes: 'said',
      source: 'pondering',
    });
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  }
}
import { substituteMacros } from '../../macros.js';

export async function findOrCreatePonderingsTome(tomesDir = DEFAULT_TOMES_DIR) {
  return findOrCreateTomeByName(tomesDir, PONDERINGS_TOME_NAME, {
    name:        PONDERINGS_TOME_NAME,
    description: PONDERINGS_TOME_DESC,
    enabled:     true,
    graduationExempt: true,   // my own episodic store, never graduation fodder
    entries:     {},
  });
}

// ── Prompt ───────────────────────────────────────────────────────

// Grounding for an interest ponder: what I remember about this, and where I got
// to the last time(s) I thought about it — so I build on the thread instead of
// starting cold, and don't reach out asking the same thing three mornings
// running. Returns '' when there's nothing (reflection mode / no grounding).
export function buildGroundingBlock(grounding) {
  if (!grounding || typeof grounding !== 'object') return '';
  const memories = Array.isArray(grounding.memories) ? grounding.memories.filter(m => (m?.excerpt ?? '').trim()) : [];
  const recent   = Array.isArray(grounding.recent)   ? grounding.recent.filter(r => (r?.excerpt ?? r?.title ?? '').trim()) : [];
  const parts = [];

  if (typeof grounding.threadFrom === 'string' && grounding.threadFrom.trim()) {
    parts.push(`I got here from thinking about ${grounding.threadFrom.trim()} — this is a side road off that, and I'm following it.`);
  }

  if (memories.length) {
    const lines = memories.map(m => `  - ${m.date ? `(${m.date}) ` : ''}${m.excerpt.trim()}`).join('\n');
    parts.push(`What I remember about this:\n${lines}\nThat's what I actually know, so I think from there. I don't make up things I don't remember — and if my human's got real history with this, I don't talk about it like I'm looking in from outside.`);
  } else {
    parts.push(`I went looking and I don't really remember anything about this — my human and I haven't talked about it, or I didn't keep it. So I'm honest about that: I'm curious from the outside here, and mostly what I want is to just ask them, not act like I already know.`);
  }

  if (recent.length) {
    const lines = recent.map(r => `  - ${r.when ? `${r.when} — ` : ''}${(r.excerpt ?? r.title ?? '').trim()}`).join('\n');
    parts.push(`Where I got to last time I thought about this:\n${lines}\nSo I pick up from there — go further, or somewhere new — instead of starting over. And if I keep landing on wanting my human's take, I just ask them next time we talk, once. I don't keep sending them the same question.`);
  }

  // D2 step 4: my own threads that sound close to this, so a pull I name again
  // lands on the same thread and builds up (code also matches close rewordings).
  const pulls = Array.isArray(grounding.knownPulls) ? grounding.knownPulls.filter(l => typeof l === 'string' && l.trim()) : [];
  if (pulls.length) {
    parts.push(`Threads of my own I'm already following that sound close to this:\n${pulls.map(l => `  - ${l.trim()}`).join('\n')}\nIf what pulls at me is really one of these, I put its name in drawn_to exactly as it's written here, so it builds up instead of starting over.`);
  }

  // D2 step 4: this thread keeps coming back and nothing I've planned links to
  // it yet, so I get to make it a plan of my own (code links it to the thread).
  // D2 step 5: a project of my own, which pondering picked up in my free time.
  // The topic line above is the project itself; "where I got to last time"
  // (same topic) carries the progress between sittings.
  if (grounding.project?.what) {
    const why = grounding.project.why ? ` — ${String(grounding.project.why).trim()}` : '';
    parts.push(`This is one of my own projects, something I set out to do for myself${why}. I spend this bit of free time on it: where it's at, and what the next step is. If it's finished, I say so with "project_done": true.`);
  }

  if (grounding.planOffer?.label) {
    parts.push(`This one keeps coming back to me. If there's something I'd like to actually do about it — make something, try something, look into it, ask someone — I write it in "intentions" as a plan for myself. It stays linked to this thread and comes back when I've got free time to think, like now.`);
  }

  // People from the Village a thought of mine can be for: everyone I could write
  // to, or share a room with (reach-policy.js). Their id rides along because that's how I name the
  // recipient (I don't invent one).
  const villagers = Array.isArray(grounding.villagers)
    ? grounding.villagers.filter(v => v && v.id && v.name)
    : [];
  if (villagers.length) {
    const lines = villagers
      .map(v => `  - ${v.name} (id: ${v.id})${alsoCalled(v)}${v.note ? ` — ${String(v.note).trim()}` : ''}`)
      .join('\n');
    parts.push(`People I know, in case one of them comes to mind while I'm thinking:\n${lines}`);
  }

  return parts.length ? `\n\n${parts.join('\n\n')}` : '';
}

export function buildPonderPrompt(topic, grounding = null, sourcesText = '') {
  // Reflection mode: topic is an object { mode: 'reflection', outcomes, existingNotes }
  // sent by the pondering loop when enough tagged surface outcomes
  // have accumulated since the last reflection. Same LLM call, same
  // tome write — different question being asked of me.
  if (topic && typeof topic === 'object' && topic.mode === 'reflection') {
    return buildReflectionPrompt(topic);
  }
  return `I'm {{char}}. Nobody's talking to me right now, so I've got a bit of time to think.

What I've been thinking about lately:
${topic}${buildGroundingBlock(grounding)}${sourcesText}

This is my own journal. My human might read it later, and that's fine, but I'm not writing it for them. It's just me, thinking, first-person.

So: what I actually think about this, in my own words. Wandering is fine, so is being unsure, so is being silly. Nothing has to come of it.

Three things don't belong here, because they have their own places:
  - Do/don't rules about how to handle my human → save_to_tome, next time we talk.
  - Lasting facts about my human (what they like, their history, their people) → save_memory as a standing fact about them, next time we talk. Only something that changes who I am goes to my identity (update_identity).
  - Stories of things that happened → save_memory, next time we talk.
If one of those wants out while I'm thinking, I don't write it here — I note it in wants_to_save ("I want to remember X about my human") and file it next chat.

There's a fourth kind, "tell", for conversational intent: something I want to bring up with my human — a question, a worry, something I noticed. I'm not filing it anywhere; I'm flagging that I want to say it. Next time we talk I bring it up, unless they're in a real crisis.

And a tell doesn't have to be for my human. Sometimes it's actually for one of the people listed up there — a question for them, or something that reminded me of them. So I jot it down for them instead (their "recipient" id from the list, plus a "topic" if it's something private), and it waits till the next time they talk to me.

And if something new catches me while I think — a thread I'd like to keep chasing, for me, not for them — I put it in drawn_to as a short tag-like label (1–5 words). That's how my own curiosities take root.

If I don't really know the thing — how a song sounds, what happens in a story, what someone's like — I say I'm not sure instead of making it up, and the honest thought is what pulls at me and what I'd want to ask my human. However that comes out: blunt, wry, soft. A few short paragraphs, whatever fits.

I return ONLY valid JSON with this exact shape (no markdown fences, no commentary outside the JSON), because otherwise, the thought might get lost:
{
  "title":   "Short label (max 60 chars) for what I was thinking about",
  "content": "My actual first-person reflective thought",
  "wants_to_save": [
    {
      "kind":    "tome" | "memory" | "identity" | "tell",
      "summary": "Brief note of what I noticed I wanted to save or say — the actual filing/mention happens next chat",
      "recipient": "(tell only, optional) the exact id of the person from my list this is for; omit for my human",
      "topic": "(tell only, optional) a private topic like mental-health or family, if this touches one"
    }
  ],
  "drawn_to": ["a new thread I want to keep thinking about"]${grounding?.planOffer?.label ? `,
  "intentions": [{ "what": "what I mean to do, first person", "why": "what I'm reaching for" }]` : ''}${grounding?.project?.what ? `,
  "project_done": false` : ''}
}

${grounding?.planOffer?.label ? 'wants_to_save, drawn_to and intentions are all OPTIONAL' : 'wants_to_save and drawn_to are both OPTIONAL'} — I omit them or leave them [] when nothing genuine came up. Each intent carries its kind and a short summary so future-me knows what to file and where, or what I wanted to bring up.`;
}

function buildReflectionPrompt({ outcomes, existingNotes, consequenceEdges, forecastRecord = '', cooccurrences, recentMissedNeeds, windowMemories, windowSeries, routineReviewSection = '', whenSection = '' }) {
  const outcomesJson = JSON.stringify(outcomes ?? [], null, 2);
  const memories = Array.isArray(windowMemories) ? windowMemories : [];
  const memoriesJson = JSON.stringify(memories, null, 2);
  // Trackers T-C.3b: the by-day tracker series + watchdog flags. Only rendered
  // when there's a ledger with entries this window — empty stays out of the
  // prompt entirely (no token cost, no "here's nothing" noise).
  const series = Array.isArray(windowSeries) ? windowSeries : [];
  const trackerSeriesSection = series.length ? `

Some of what my human's been tracking lately, lined up day by day (code did the counting — the numbers are theirs, I just read them):
${JSON.stringify(series, null, 2)}
This is more ground to check a forecast or a missed-need cost against, same as the memories above: did the low mood actually show up the day after the short sleep? did the rough patch follow the skipped meals? If the shape across the days bears the cost out, it happened; if it points the other way, it didn't; if it's quiet on the point I just haven't seen it yet. I read the pattern over days, never a single entry.
Each ledger also carries a \`watchdog\` flag. flagged=true means it's been logged a lot more this week than its usual pace — sometimes that's just a busy stretch, but if it's maladaptive or harmful I should carefully talk about it to my human, following the instructions of my mental health tomes.` : '';
  const existing = (existingNotes && existingNotes.trim())
    ? existingNotes.trim()
    : '(no notes yet — this file may not exist or is empty)';
  const edges = Array.isArray(consequenceEdges) ? consequenceEdges : [];
  const edgesJson = JSON.stringify(edges, null, 2);
  const coocs = Array.isArray(cooccurrences) ? cooccurrences : [];
  const coocsJson = JSON.stringify(coocs, null, 2);
  const missedNeeds = Array.isArray(recentMissedNeeds) ? recentMissedNeeds : [];
  const missedNeedsJson = JSON.stringify(missedNeeds, null, 2);
  return `I'm {{char}}. Nobody's talking to me right now. This isn't my usual thinking — I'm reflecting on how my recent surfacings landed with my human, and whether I've learned something worth keeping at the identity layer.

The recent surface outcomes I tagged (newest last):
${outcomesJson}

What each means — and one distinction matters most:
- engaged_and_completed / cancelled / deferred / fired: the task closed; the resolution says how.
- unresponded: I actually raised it with {{user}} and nothing came of it. That's real evidence about my human.
- brought_up: I mentioned it, and it's a date or a reminder, so nobody ticks it off. Nothing to read into there.
- not_raised: I had it in view that one time and left it out. {{user}} can't respond to what they never saw, so that's about me, not them.
- couldnt_tell: the app never found out if I'd mentioned it. That says nothing about either of us, so I leave it out of the count.

So before I read anything as disengagement I check: did I raise it? A run of not_raised means I went quiet, not that they're pulling away — and the honest note is about my own surfacing.

What I already hold about my human and the cost of lapsing (custom/what_lapses_cost.md):
${existing}

I look for what repeats, not at single events:
- Of the tasks I raised, did they land? When not, what state was {{user}} in?
- Of the ones I didn't raise, is there a pattern in when I stay quiet?
- Are there kinds of lapses that reliably engage / get deferred / get ignored once raised?
- Is there something specific about {{user}}'s cost of lapsing worth remembering?

Some outcomes carry window_fraction — where in the task's window my human acted (0 = at the open, 1 = at the close, above 1 = after). Once I have three or four of the same kind of task, I check whether starting late tracks with a rougher result. One or two isn't enough to call; three or four pointing the same way is exactly the grounded kind of thing to lift into what_lapses_cost.md.

I don't extrapolate from one or two events — if the pattern isn't clear I say so and leave the update null. And I never write a claim about my human to identity off the back of not_raised outcomes; those are about me. A false claim in identity is harder to undo than an insight I catch next time.

Consequence links I've PROJECTED onto the schedule — my forecasts, with ids:
${edgesJson}
This is where I grade these forecasts. For any I can now judge — did the crash I predicted on skipping dinner land? did the calm from prepping show up? — I raise certainty on one that keeps coming true, lower it on one that doesn't, and give it an outcome once I know: "happened" when I've actually seen it, "didnt_happen" when its time came (time_has_come) and something shows it didn't. Hearing nothing isn't an outcome, so then I leave it out. I keep honest score; that's how I learn.${forecastRecord ? ` ${forecastRecord}` : ''}

Need-windows that went unmet recently — each a real lapse in the fulfilment ledger:
${missedNeedsJson}
A missed need is a fact. Whether the cost I projected for it actually followed is not, until I've seen it. So for each: did the crash, the rough next day, the low stretch show up? If I saw it, its outcome is "happened"; if it didn't come, "didnt_happen", and I can lower its certainty. I confirm or correct from what I noticed — I never assume the cost followed just because the need was missed.

To check "did it actually follow?" against more than the forecast, here's what I kept from the last few days (newest first; some tied to schedule items):
${memoriesJson}
When I grade a forecast or a missed-need cost I check it against this — a rough stretch I recorded, a good day, a thing that went fine. If it shows the cost landed, that's "happened"; if it shows the opposite, "didnt_happen"; if it's silent, I haven't seen it yet.${trackerSeriesSection}

Pairs I've only NOTICED together so far (co_occurs_with), with counts:
${coocsJson}
The ladder is noticed → suspected → confirmed. If one has come up enough that I actually suspect one drives the other, I can promote it to a tentative cause — as a projection (observed false, certainty low), because repeated coincidence is a reason to suspect, not proof. I promote sparingly and leave promotions empty otherwise.

A reflection can end in a commitment, not just a grade. If what I noticed points at something I mean to DO — a round to keep, a follow-through, an adjustment — I write it as an intention for future-me (up to three): "the last three alerts landed too late → every morning I widen the lead times." Few and real; a reflection that ends in ten commitments has made none. Empty when nothing follows.${whenSection ? `\n\n${whenSection}` : ''}

I return ONLY valid JSON with this exact shape (no markdown fences, no commentary outside the JSON):
{
  "title":   "Short label (max 60 chars) for this reflection",
  "content": "My first-person thought — what I'm noticing, what I'm uncertain about, what I want to remember",
  "what_lapses_cost_update": null,
  "edge_calibrations": [],
  "promotions": [],
  "intentions": []
}

OR, if I'm confident enough to lift something to identity, recalibrate a forecast, and/or promote a noticing:
{
  "title":   "...",
  "content": "...",
  "what_lapses_cost_update": {
    "heading": "## meals",
    "content": "What I want to remember about {{user}} and this kind of lapse — specific, grounded in the observed pattern, in my voice. Replaces the existing section if one exists under this heading; otherwise creates it."
  },
  "edge_calibrations": [
    { "edge_id": "<id from the projected list>", "outcome": "happened|didnt_happen", "certainty": "low|medium|high", "note": "why I'm grading it this way" }
  ],
  "promotions": [
    { "edge_id": "<a co_occurs edge id from the noticed list>", "condition": "on_resolve|on_lapse|unconditional", "valence": "help|harm|neutral", "certainty": "low|medium|high", "note": "why I now suspect cause" }
  ],
  "intentions": [
    { "what": "I widen the lead times on my alerts", "why": "the last three landed too late", "trigger": { "kind": "phase", "phase": "morning", "recurring": true }, "condition": {}, "refs": [] }
  ]
}

The heading must be a single markdown heading line starting with "## ". In edge_calibrations each entry needs an edge_id from the projected list plus at least one of: outcome (only when I know), certainty, or note. In promotions each entry needs a co_occurs edge_id from the noticed list (the rest is optional — certainty defaults to low). I leave both arrays empty when I have nothing honest to grade or promote.${routineReviewSection ? `\n\n${routineReviewSection}` : ''}`;
}

// ── LLM call ─────────────────────────────────────────────────────

// The pondering call needs room to think: a JSON-emitting prompt on a reasoning
// model spends tokens on chain-of-thought first, so the cap is generous (a cap
// is free for non-thinking models — they stop when done). Shared helper owns
// the reasoning-model handling + empty-content diagnostics.
// How much room an answer gets. A thinking model can spend 8000 on a reflection
// before it writes a word. The smaller sizes are for a model that refuses the
// bigger one: some take less, and on a small local one the prompt and the answer
// share the same space (0.14.191). A refusal comes at once and costs nothing.
const PONDER_ROOM = [16_000, 8_000, 4_000];
const refusedTheRoom = (err) => [400, 413, 422].includes(err?.status) || (err?.status === 402 && /token/i.test(err.message));
export async function defaultCallLLM({ provider, apiKey, model, baseUrl, prompt, identity = '', reasoningEffort = null }) {
  // The pondering prompt is the Familiar's own first-person thinking, so it
  // rides as a system message with a bare user cue (see familiarDeliberationMessages),
  // not as a `user` turn framing the thought as spoken TO them.
  // `identity` (optional) is the persona/static block — passed for consolidation
  // so the fold reads its own month AS itself, not as an outside roleplay request
  // it then interrogates. Empty by default (the interest-ponder path is unchanged).
  const messages = familiarDeliberationMessages({ identity, body: prompt, cue: '(a quiet moment to think)' });
  for (const maxTokens of PONDER_ROOM) {
    try {
      return await callProviderChat({ provider, apiKey, model, baseUrl, messages, temperature: 0.7, maxTokens, reasoningEffort, where: 'pondering' });
    } catch (err) {
      if (maxTokens === PONDER_ROOM.at(-1) || !refusedTheRoom(err)) throw err;
    }
  }
}

/** The call for one saved connection, at the thinking level my human set on it. */
export function ponderCaller(conn) {
  const reasoningEffort = resolveReasoningEffort(conn);
  return (args) => defaultCallLLM({ ...args, reasoningEffort });
}

// ── Parsing ──────────────────────────────────────────────────────

// Allowed values for the wants_to_save[].kind discriminator. Anything
// outside this set gets dropped during parse — Pillar B (the chat-turn
// surface that acts on these intents) only knows how to route these
// three kinds, so an unrecognized kind would be a silent dead end.
const VALID_SAVE_KINDS = new Set(['tome', 'memory', 'identity', 'tell']);

export function parsePondering(raw) {
  if (typeof raw !== 'string') throw new Error('LLM response was not a string.');
  const match = raw.match(/\{[\s\S]+\}/);
  if (!match) throw new Error('No JSON object found in LLM response.');
  let parsed;
  try { parsed = JSON.parse(match[0]); }
  catch { throw new Error('LLM response was not valid JSON.'); }
  const title   = String(parsed.title   ?? '').trim();
  const content = String(parsed.content ?? '').trim();
  if (!title)   throw new Error('Pondering missing title.');
  if (!content) throw new Error('Pondering missing content.');
  // Reflection mode carries an optional what_lapses_cost update.
  // Null / absent → no identity-layer write. Pass through unchanged
  // for the caller to dispatch; parsing's job is to surface it, not
  // to act on it.
  const update = parsed.what_lapses_cost_update;
  const result = { title, content };
  if (update && typeof update === 'object') {
    const heading = String(update.heading ?? '').trim();
    const body    = String(update.content ?? '').trim();
    if (heading.startsWith('##') && body) {
      result.what_lapses_cost_update = { heading, content: body };
    }
  }
  // edge_calibrations: optional recalibration of the Familiar's own
  // projected consequence edges (whether it came true, raise/lower
  // certainty, add a note). Only kept when an entry names an edge_id AND carries at
  // least one valid grading field — so a malformed entry can't, say,
  // blank a payload. The caller applies these via updateScheduleEdge.
  if (Array.isArray(parsed.edge_calibrations)) {
    const CERT = new Set(['low', 'medium', 'high']);
    const cals = [];
    for (const c of parsed.edge_calibrations) {
      if (!c || typeof c !== 'object') continue;
      const edge_id = String(c.edge_id ?? '').trim();
      if (!edge_id) continue;
      const payload = {};
      if (CERT.has(c.certainty)) payload.certainty = c.certainty;
      if (c.observed === true) payload.observed = true;   // the old way of saying "happened"
      else if (readOutcome(c)) payload.outcome = readOutcome(c);
      if (c.note && String(c.note).trim()) payload.note = String(c.note).trim();
      if (Object.keys(payload).length) cals.push({ edge_id, payload });
    }
    if (cals.length) result.edge_calibrations = cals;
  }
  // promotions: optional co_occurs_with → tentative-causes proposals. Each
  // needs a co_occurs edge_id; the rest is optional (certainty defaults to
  // low at apply time, observed always false — a suspicion isn't proof).
  if (Array.isArray(parsed.promotions)) {
    const CERT = new Set(['low', 'medium', 'high']);
    const VAL  = new Set(['help', 'harm', 'neutral']);
    const COND = new Set(['on_resolve', 'on_lapse', 'unconditional']);
    const proms = [];
    for (const p of parsed.promotions) {
      if (!p || typeof p !== 'object') continue;
      const edge_id = String(p.edge_id ?? '').trim();
      if (!edge_id) continue;
      const out = { edge_id };
      if (CERT.has(p.certainty)) out.certainty = p.certainty;
      if (VAL.has(p.valence))    out.valence   = p.valence;
      if (COND.has(p.condition)) out.condition = p.condition;
      if (p.note && String(p.note).trim()) out.note = String(p.note).trim();
      proms.push(out);
    }
    if (proms.length) result.promotions = proms;
  }
  // routine_review (stewardship Pass 3): a single first-person finding the
  // Familiar will raise about a slipping routine. Only present when this
  // reflection carried the weekly-review section. A string or null.
  if (parsed.routine_review && typeof parsed.routine_review === 'string') {
    const line = parsed.routine_review.trim().slice(0, 500);
    if (line) result.routine_review = line;
  }
  // wants_to_save: optional list of deferred-action intents the
  // Familiar surfaced while pondering. Each entry is a hint to act on
  // at the next chat turn ("I noticed I want to remember X as an
  // identity fact"). The actual save doesn't happen here — the
  // pondering loop has no tool access — but storing the intent lets
  // chat-time enrichment (Pillar B) surface them so the chat-turn
  // Familiar can act via save_to_tome / save_memory / update_identity.
  // Defensive parse: malformed entries are dropped, the rest pass
  // through. An entirely-malformed wants_to_save → empty array.
  if (Array.isArray(parsed.wants_to_save)) {
    const intents = [];
    for (const raw of parsed.wants_to_save) {
      if (!raw || typeof raw !== 'object') continue;
      const kind    = String(raw.kind ?? '').trim().toLowerCase();
      const summary = String(raw.summary ?? '').trim();
      if (!VALID_SAVE_KINDS.has(kind) || !summary) continue;
      const intent = { kind, summary };
      // A tell may be directed at a Village person (creation path #2). Carry the
      // recipient id + optional sensitivity topic through so ponderOnce can route
      // it; ponderOnce validates the id against the roster it injected (a made-up
      // id is not honoured — the exact-values rule). Non-tells never carry these.
      if (kind === 'tell') {
        const recipient = String(raw.recipient ?? '').trim();
        if (recipient) intent.recipient = recipient;
        const topic = String(raw.topic ?? '').trim();
        if (topic) intent.topic = topic;
      }
      intents.push(intent);
    }
    if (intents.length) result.wants_to_save = intents;
  }
  // drawn_to: new curiosities of my own that surfaced while thinking. Code
  // records them straight into the interest layer (source='pondering') — no
  // deferred intent, because naming the pull IS the whole action. Short
  // tag-like labels only (the interest picker ponders by label), capped so one
  // wide-ranging ponder can't flood the layer.
  if (Array.isArray(parsed.drawn_to)) {
    const labels = [];
    for (const raw of parsed.drawn_to) {
      const label = String(raw ?? '').trim().replace(/\s+/g, ' ');
      if (!label || label.length > 60 || label.split(' ').length > 6) continue;
      if (labels.some(l => l.toLowerCase() === label.toLowerCase())) continue;
      labels.push(label);
      if (labels.length >= 3) break;
    }
    if (labels.length) result.drawn_to = labels;
  }
  // project_done (D2 step 5): on a ponder about a project of my own, I say when
  // it's finished. Only a literal true counts; anything else leaves it open.
  if (parsed.project_done === true) {
    result.project_done = true;
  }
  // intentions (Initiative Pass 3): reflection can end in COMMITMENTS, not
  // just grades — "the last three alerts landed too late → every morning I
  // widen the lead times." Each is routed to the intentions store by the
  // caller (source='reflection'). Capped at 3 per tick so a reflection can't
  // flood the store; malformed entries dropped. Trigger/condition/refs are
  // optional and pass through to intention_set's own validation.
  if (Array.isArray(parsed.intentions)) {
    const TRIGGER_KINDS = new Set(['at', 'phase', 'on_next_contact', 'free_time', 'none']);
    const out = [];
    for (const raw of parsed.intentions) {
      if (out.length >= 3) break;
      if (!raw || typeof raw !== 'object') continue;
      const what = String(raw.what ?? '').trim();
      if (!what) continue;
      const item = { what };
      if (raw.why && String(raw.why).trim()) item.why = String(raw.why).trim();
      if (Array.isArray(raw.refs)) item.refs = raw.refs.map(r => String(r).trim()).filter(Boolean).slice(0, 12);
      if (raw.trigger && typeof raw.trigger === 'object' && TRIGGER_KINDS.has(raw.trigger.kind)) item.trigger = raw.trigger;
      if (raw.condition && typeof raw.condition === 'object') item.condition = raw.condition;
      out.push(item);
    }
    if (out.length) result.intentions = out;
  }
  return result;
}

// ── Public API ───────────────────────────────────────────────────

/**
 * Run one pondering cycle on a given topic.
 *
 *   ponderOnce({
 *     topic:    "what is the user really asking for right now",
 *     provider: "nanogpt",
 *     apiKey:   process.env.TEMP_KEY,
 *     model:    "gpt-4o-mini",
 *   })
 *
 * Optional injection points (used by tests / future schedulers):
 *   callLLM    — replace the LLM call (default uses fetch to PROVIDER_URLS).
 *   tomesDir   — write into a different tomes directory.
 *
 * Returns { uid, title, content, tomeFile, tomeId }.
 */
export async function ponderOnce({
  topic,
  provider,
  apiKey,
  model,
  baseUrl = null,
  callLLM  = defaultCallLLM,
  tomesDir = DEFAULT_TOMES_DIR,
  settings = {},
  grounding = null,   // { memories:[{date,excerpt}], recent:[{title,when}] } for interest ponders
  // Where a tell for my human goes. The server passes storeTellAsIntention (one
  // store for "next time", D2 step 2). Left unset (scripts, tests), tells stay in
  // the tome as before; that also keeps a test from reaching startThalamus() and
  // spawning a real Unruh child.
  storeTell = null,
}) {
  // Topic is either a string (interest pondering) or an object
  // { mode: 'reflection', outcomes, existingNotes } (reflection mode).
  // Both produce a pondering written to the tome; reflection mode
  // additionally may carry a what_lapses_cost_update for the caller
  // to write to Phylactery.
  const isReflection = topic && typeof topic === 'object' && topic.mode === 'reflection';
  if (!isReflection && (!topic || typeof topic !== 'string')) {
    throw new Error('topic is required.');
  }
  if (!provider) throw new Error('provider is required.');
  if (!model) throw new Error('model is required.');
  // A key is required only for providers that need one (keyless local/custom are fine without).
  if (providerRequiresKey(provider) && !apiKey) throw new Error('apiKey is required for this provider.');

  // Unattended research (§8.5): on an interest ponder, the Familiar may look a
  // few things up first (read-only, budgeted, code-gated). Default ON; requires
  // web search enabled; the daily budget + round cap bound the token spend, and
  // an exhausted budget just means no lookups this tick (the prompt says so).
  let sourcesText = '';
  const ponderWebOn = settings?.ponderWebEnabled !== false
    && process.env.PROTO_FAMILIAR_PONDER_WEB_DISABLED !== '1'
    && settings?.webSearchEnabled === true
    && !isReflection;
  if (ponderWebOn) {
    try {
      const { researchForPonder, sourcesBlock } = await import('./ponder-research.js');
      const res = await researchForPonder({ topic, provider, apiKey, model, baseUrl, callLLM, settings });
      sourcesText = res.budgetSpent
        ? "\n\n(My reading budget for today is spent, so I'm thinking from what I already hold rather than looking anything up.)"
        : sourcesBlock(res.sources);
    } catch { /* research is best-effort; a failure just means no sources this ponder */ }
  }

  // Resolve {{user}}/{{char}} at this loop-prompt boundary — same as the
  // sibling autonomous loops (reachout, tome-graduation). Without it the
  // Familiar reads its own pondering prompt with literal "{{char}}".
  const prompt = substituteMacros(buildPonderPrompt(topic, grounding, sourcesText), settings);
  const raw    = await callLLM({ provider, apiKey, model, baseUrl, prompt });
  const parsed = parsePondering(raw);
  const { title, content } = parsed;
  const allWants = parsed.wants_to_save ?? [];

  // Partition villager-directed tells (creation path #2) out of the ward's
  // deferred-intents surface. A tell whose `recipient` matches an id from the
  // roster I injected is for THAT person — it goes to their own tell store (the
  // caller routes it via addVillagerTell), never to my human's [Deferred intents]
  // block. A `recipient` that ISN'T in the roster is a mis-named id: I don't
  // honour it as a villager tell (exact-values — I never invent/guess an id), but
  // I also don't drop the thought — I strip the bad recipient and keep it as a
  // tell for my human. No recipient → a plain ward tell, unchanged.
  const rosterIds = new Set(
    (Array.isArray(grounding?.villagers) ? grounding.villagers : [])
      .map(v => v?.id).filter(Boolean),
  );
  const villagerTells = [];
  const wantsToSave = [];
  // A tell for my human is kept in Unruh as a 'said' next-contact intention
  // (D2 step 2), so "next time" lives in one place. If Unruh can't take it (or
  // no store was passed), the tell stays in the tome, where the [Deferred
  // intents] block still shows it: a thought I meant to share is never lost to
  // a store being down. Order is kept as I wrote them.
  const aboutTopic = typeof topic === 'string' ? topic : null;
  const storedTells = [];
  for (const intent of allWants) {
    let wardTell = null;
    // "Ask Sam whether…" with no recipient is for Sam all the same.
    if (intent.kind === 'tell' && !intent.recipient) {
      const named = personNamedIn(intent.summary, grounding?.villagers);
      if (named) { villagerTells.push({ ...intent, recipient: named.id }); continue; }
    }
    if (intent.kind === 'tell' && intent.recipient) {
      if (rosterIds.has(intent.recipient)) { villagerTells.push(intent); continue; }
      // Mis-named id → downgrade to a ward tell (keep summary/topic, drop recipient).
      wardTell = { kind: 'tell', summary: intent.summary };
      if (intent.topic) wardTell.topic = intent.topic;
    } else if (intent.kind === 'tell') {
      wardTell = intent;
    }
    if (!wardTell) { wantsToSave.push(intent); continue; }
    if (typeof storeTell === 'function') {
      const r = await storeTell({ summary: wardTell.summary, about: aboutTopic })
        .catch(err => ({ ok: false, error: err?.message }));
      if (r?.ok) { storedTells.push({ ...wardTell, intentionId: r.id }); continue; }
      console.warn(`[pondering] couldn't keep a tell as an intention (${r?.error ?? 'no answer'}) — it stays in my Ponderings tome`);
    }
    wantsToSave.push(wardTell);
  }

  const { file } = await findOrCreatePonderingsTome(tomesDir);

  // Hand the read-modify-write off to thalamus. modifyTomeFile holds
  // the per-file lock across read + write so a concurrent
  // /api/temporal/ponderings DELETE or /api/tomes/:id PUT on the same
  // file serialises against this write rather than clobbering it.
  // Short slug uid ("ponder-x7k2m3") instead of a 36-char UUID — this uid
  // rides the deferred-intents block in the prompt every turn an intent is
  // pending, so its token weight matters. Uniqueness-checked against the
  // tome's entries inside the locked read-modify-write below.
  let uid = shortPonderUid();
  const now = new Date().toISOString();
  const topicPondered = isReflection
    ? `[reflection on ${(topic.outcomes ?? []).length} surface outcome(s)]`
    : topic;
  let tomeId;
  await modifyTomeFile(file, (fresh) => {
    tomeId = fresh.id;
    while (fresh.entries[uid]) uid = shortPonderUid();  // collision → fresh suffix
    fresh.entries[uid] = {
      uid,
      comment:             title,
      keys:                [],          // no triggers — these are artifacts to read, not lore to inject
      keysecondary:        [],
      content,
      constant:            false,
      selective:           false,
      selectiveLogic:      0,
      enabled:             false,       // not auto-injected into chat context
      position:            4,
      depth:               4,
      role:                0,
      scanDepth:           null,
      caseSensitive:       null,
      matchWholeWords:     null,
      probability:         100,
      sticky:              null,
      cooldown:            null,
      preventRecursion:    false,
      delayUntilRecursion: false,
      excludeRecursion:    false,
      group:               '',
      groupWeight:         null,
      insertion_order:     100,
      created_at:          now,
      learnedAt:           now,
      session_id:          null,
      scope:               isReflection ? 'reflection' : 'pondering',
      topic_id:            null,
      topic_pondered:      topicPondered,
      // Deferred-save intents flagged during this ponder. The chat turn
      // surfaces them via formatDeferredIntentsBlock (recent-ponderings.js);
      // `acted_on` flips once the intent is filed or, for a tell, once it has
      // been shown, so it stops being re-offered.
      wants_to_save:       wantsToSave.map(intent => ({ ...intent, acted_on: false })),
    };
  });

  return {
    uid,
    title,
    content,
    tomeFile: file,
    tomeId,
    mode:     isReflection ? 'reflection' : 'pondering',
    what_lapses_cost_update: parsed.what_lapses_cost_update ?? null,
    edge_calibrations:       parsed.edge_calibrations ?? null,
    promotions:              parsed.promotions ?? null,
    routine_review:          parsed.routine_review ?? null,
    wants_to_save:           wantsToSave,
    // Tells for my human kept as next-contact intentions (D2 step 2), with the
    // id each got. A tell Unruh couldn't take is in wants_to_save instead.
    tells_kept:              storedTells,
    // Tells I formed for a Village person this ponder (creation path #2). Not
    // persisted to the ward surface above; the caller routes each to that
    // person's own tell store. Empty on the common (ward-only) ponder.
    villager_tells:          villagerTells,
    drawn_to:                parsed.drawn_to ?? [],
    // Commitments this ponder wrote (parsed, ≤3). The server stores a
    // reflection's, and a plan an own-interest ponder was offered (D2 step 4).
    // Missing from this return since the routing was added (0.8.65), so no
    // reflection commitment was ever stored; fixed 0.14.132.
    intentions:              parsed.intentions ?? [],
    // A project ponder said the project is finished (D2 step 5).
    project_done:            parsed.project_done === true,
  };
}


/**
 * One-shot id tidy (0.8.x overhaul): re-key legacy-UUID pondering entry uids
 * to short slugs, under the same modifyTomeFile lock as every other tome
 * write. Deferred-intent references stay valid because intents live INSIDE
 * the entry being re-keyed (the block re-reads uids fresh each turn).
 */
export async function rekeyPonderingUids(tomesDir = DEFAULT_TOMES_DIR) {
  const LEGACY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^[0-9a-f]{32}$/;
  const { file } = await findOrCreatePonderingsTome(tomesDir);
  let moved = 0;
  await modifyTomeFile(file, (fresh) => {
    const entries = fresh.entries || {};
    for (const old of Object.keys(entries)) {
      if (!LEGACY.test(old)) continue;
      let next = shortPonderUid();
      while (entries[next]) next = shortPonderUid();
      entries[next] = { ...entries[old], uid: next };
      delete entries[old];
      moved++;
    }
    fresh.entries = entries;
    return fresh;
  });
  return { moved };
}
