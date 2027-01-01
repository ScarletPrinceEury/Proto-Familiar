/**
 * Context-sensitive tool surfacing (docs/tool-surfacing-build-spec.md).
 *
 * Decides WHICH tool modules travel on a turn — never what any tool does.
 * All decisions are cheap code (regex + block markers + a sticky TTL);
 * no LLM ever picks the tool set. The safety floor: CORE modules (incl.
 * both crisis tools and request_tools, the Familiar's own hand on the
 * toolbox lid) are ALWAYS advertised, regardless of triggers or settings.
 *
 * ⚠ Safety-adjacent per CLAUDE.md: changes to CORE membership or the
 * crisis rules need human sign-off.
 *
 * Recovery contract (the reason auto-surfacing is legal at all under the
 * "reachable BY the Familiar" rule): request_tools carries the full module
 * index in its always-visible description, and pulls a module's tools into
 * the SAME turn (next round of the tool loop). A miss costs one round.
 */

// ── Module map: every Familiar-facing tool belongs to exactly one ──────
// module. A parity test asserts full coverage of BUILTIN_TOOLS, so adding
// a tool without a module fails the suite instead of silently vanishing.
export const TOOL_MODULES = {
  // core — always advertised (time, memory in/out, id discovery, filing,
  // interests (human's call: they're character, not task), safety, the lid)
  get_datetime: 'core', get_session_info: 'core', organ_status: 'core', reader_doctor: 'core',
  recall: 'core', recall_timeframe: 'core', search_conversation: 'core', save_memory: 'core', save_to_tome: 'core',
  list_tomes: 'core', create_tome: 'core',   // the Familiar keeps its own themed tomes (reuse via list_tomes before create)
  edit_tome_entry: 'core', delete_tome_entry: 'core',   // fixing or taking out one of my entries, logged for my human's Restore (A4)
  read_tome: 'core',   // reading my own tomes on purpose: a quiet moment has no keyword to wake an entry (0.14.101)
  update_identity: 'core', schedule_find: 'core',
  // My identity edit tools travel together (0.14.75): a turn that can ADD to
  // identity can always cut, delete or rewrite too. When only the append was
  // core, a turn without memory-edit "removed" a duplicate by appending it twice
  // (first identity review). Villager turns use their own allowlist, so this
  // never reaches them.
  remove_from_identity: 'core', delete_identity_section: 'core', rewrite_identity_section: 'core',
  read_identity_file: 'core',
  interest_bump: 'core', interest_set_standing: 'core',
  bookmark_for_later: 'core',   // the Familiar's own initiative (nothing in a user msg triggers it) — always reachable, like the other interest-layer tools
  message_claude_code: 'core',  // also my own initiative; only composed while the Claude Code bridge is on

  contact_trusted_person: 'core', show_crisis_resources: 'core',
  flag_distress: 'core',   // safety: the Familiar's own read of distress → threat (ward-signed)
  get_trusted_contacts: 'core',   // pairs with contact_trusted_person
  request_tools: 'core',

  // schedule, split read/write (human's call: reads need result-reading,
  // writes don't — and they trigger differently)
  schedule_export: 'schedule-read',
  schedule_add_event: 'schedule-write', schedule_add_task: 'schedule-write',
  schedule_add_reminder: 'schedule-write', schedule_add_phase: 'schedule-write',
  schedule_add_need: 'schedule-write', schedule_assign_time: 'schedule-write', schedule_edit: 'schedule-write',
  schedule_snooze_task: 'schedule-write', schedule_resolve: 'schedule-write',
  schedule_delete: 'schedule-write', schedule_delete_many: 'schedule-write', schedule_link: 'schedule-write',
  schedule_push_to_google: 'schedule-write',  // keeps its gcalWriteEnabled gate too
  schedule_remove_from_google: 'schedule-write',  // same opt-in, native Google only
  template_upsert: 'schedule-write', template_delete: 'schedule-write',
  template_apply: 'schedule-write', template_list: 'schedule-read',
  gcal_list_calendars: 'schedule-read', gcal_attribute_calendar: 'schedule-write',
  schedule_add_hold: 'schedule-write', schedule_availability: 'schedule-read',
  schedule_set_lead: 'schedule-write',   // per-event alert lead (Initiative Pass 5)
  schedule_calibrate_link: 'schedule-write',   // grade a forecast after the fact (causal-chain fix)

  'memory-edit': undefined, // (namespace note only — real entries below)
  read_memory: 'memory-edit', read_memory_by_id: 'memory-edit',
  update_memory: 'memory-edit', update_memory_by_id: 'memory-edit',
  delete_memory: 'memory-edit', delete_memory_by_id: 'memory-edit', memory_delete_many: 'memory-edit',
  list_memories: 'memory-edit', move_memory_date: 'memory-edit',
  memorize_now: 'memory-edit',
  list_care_facts: 'memory-edit',

  create_graph_node: 'graph', find_graph_node: 'graph',
  update_graph_node: 'graph', delete_graph_node: 'graph',
  create_graph_edge: 'graph', find_graph_edges: 'graph',
  update_graph_edge: 'graph', delete_graph_edge: 'graph',

  village_lookup: 'village', village_upsert: 'village',
  relay_message: 'village', note_to_tell_villager: 'village',

  web_search: 'web', read_webpage: 'web', look_up: 'web',

  // weather — the sky over my human's day (W-B). Surfaced by leaving-the-house
  // language and by the readiness/stewardship agenda + a new outside event
  // landing on the calendar (exactly when the weather matters).
  weather_today: 'weather', set_current_location: 'weather', delete_location: 'weather',

  acknowledge_deferred_intent: 'acks', snooze_deferred_intent: 'acks',
  list_deferred_intents: 'acks', drop_deferred_intent: 'acks',
  memory_confirm_consent: 'acks', memory_drop_pending: 'acks',
  acknowledge_graduation: 'acks',
  acknowledge_disclosure: 'acks', keep_memory_private: 'acks', list_opened_facts: 'acks',
  // My identity cleanup proposals (0.14.78) travel with their block, like the
  // graduation and consent notices.
  apply_cleanup_proposal: 'acks', dismiss_cleanup_proposal: 'acks', list_cleanup_proposals: 'acks',
  // Reading my own recent thought in full — the expand path for the pondering
  // index, which renders on every ward turn, so the tool must always be reachable
  // (like recall). Ward-only: it's absent from the villager allowlist, so a
  // villager can never read my private ponderings through it.
  read_pondering: 'core',
  // My face (avatar piping): core, so it rides every ward turn and noticing
  // turn while an avatar app is showing it (composeActiveTools gates it on
  // that). Not on the villager allowlist.
  set_mood: 'core',

  list_files: 'files', read_file: 'files', search_sessions: 'files',

  convert_ids_to_slugs: 'maintenance',
  // My canary stamps (0.14.79): rarely used, so they travel with the
  // [Canary check] block or with talk about canaries/stamps.
  add_identity_canary: 'maintenance', list_identity_canaries: 'maintenance', retire_identity_canary: 'maintenance',

  set_day_start_anchor: 'stewardship',

  // intentions — my own forward commitments and rounds (Initiative Pass 3).
  // CORE / always-exposed (ward directive 2026-09): they're my own selfhood-
  // maintenance, like interests, and closing one out inline shouldn't cost a
  // request_tools round. So they ride every turn rather than surfacing on a
  // trigger.
  intention_set: 'core', intention_list: 'core',
  intention_drop: 'core', intention_done: 'core', intention_drop_many: 'core',   // intention tools are always exposed (ward directive 2026-09)
  intention_mark_fired: 'core',
  intention_visibility: 'core',

  // trackers (trackers build spec §3) — my human's private ledgers (mood,
  // sleep, pantry, laundry, upkeep gauges). WARD-ONLY (never in
  // villagerToolNames); surfaced by tracking language, by any existing
  // tracker's own label (trackerTermsRegex), and by the [Tracker cues] block.
  tracker_create: 'trackers', tracker_create_from_template: 'trackers',
  tracker_log: 'trackers', tracker_remove_item: 'trackers', tracker_read: 'trackers',
  tracker_list: 'trackers', tracker_adjust: 'trackers',

  // vision (vision build spec §6.5/§10) — looking again at an image + tying it
  // to a graph node. Surfaced whenever an image stand-in is in context.
  view_image: 'media', link_image_to_node: 'media', unlink_image_from_node: 'media',
  // measuring a picture's shape as text (image-raster.js) — not tied to seeing.
  measure_image: 'media',

  // browser (browser build spec §4) — the Familiar's own hands on the web, and
  // since 0.14.65 how it reads pages when browsing is on (composeActiveTools
  // pulls this module in with `web` then). Surfaced by URLs + browse-ish verbs;
  // ward-only executors, so a villager turn never reaches them even if the
  // module is advertised.
  browse_open: 'browser', browse_see: 'browser', browse_act: 'browser', browse_close: 'browser',
  browse_screenshot: 'browser', browse_tabs: 'browser', browse_history: 'browser', browse_handoff: 'browser',
  watch_page: 'browser', list_page_watches: 'browser', unwatch_page: 'browser',
};
delete TOOL_MODULES['memory-edit']; // the namespace note above, not a tool

export const CORE = 'core';
export const ALL_MODULES = [...new Set(Object.values(TOOL_MODULES))];

// Human-readable index for request_tools' description — generated from the
// map so it can't drift from reality.
export const MODULE_INDEX =
  'schedule-write (add/re-time/snooze/resolve/delete/link calendar items, several at once too, requirement templates, push to Google), ' +
  'schedule-read (export an item as .ics/link, list requirement templates), ' +
  'memory-edit (read/update/delete/list/move my memories, several at once too, memorize-now, review my care list), ' +
  'graph (my knowledge web: nodes + relationships), ' +
  'village (the people around my human: lookup/upsert, relay, Discord DM), ' +
  'web (search, read pages, look up facts), ' +
  'weather (the sky over my human\'s day today/tomorrow, and moving between their saved places), ' +
  'acks (inspect/file/snooze/drop my own pending deferred intents & tells, confirm/drop memory consent, graduation notices, apply/dismiss my identity cleanup proposals), ' +
  'files (list/read my own folder, search back through my past sessions), ' +
  'maintenance (id tidy-up, register/list/retire my identity canary stamps), ' +
  'stewardship (set the day-start time I open my human\'s day on), ' +
  'media (look again at an image shared earlier, measure a picture\'s shape as a text grid, tie an image to someone/something in my graph), ' +
  'trackers (my human\'s private ledgers: mood, sleep, the pantry, laundry, upkeep gauges — list/create/log/read/adjust, and taking used-up stuff off a list), ' +
  'browser (open a web page in my own browser to read it or use it — click, fill, scroll, follow a flow)';

// ── Triggers ───────────────────────────────────────────────────────────
// A module surfaces when its regex matches the turn text (user message +
// the Familiar's previous reply) OR a marker block is present in the
// injected dynamic context. Deliberately "somewhat generous" (human's
// words): a false positive costs a few hundred tokens once; a false
// negative costs one request_tools round. Tuned from the miss log.
const TRIGGERS = {
  'schedule-write': {
    text: /\b(remind(er)?s?|schedul\w*|calendar|appointment|task|to-?dos?|deadline|due|postpone|resched\w*|cancel\w*|snooze|every (day|week|month|morning|night)|routine|phase|tonight|tomorrow|next (week|month)|at \d{1,2}([:.]\d{2})?\s?(am|pm)\b|\d{1,2}([:.]\d{2})\s?(am|pm)?\b|done with|finished|habit|meal|meds|medication|template|prerequisite|before I (can|go)|leaving the house|clean clothes|laundry|hold\b|keep (\w+ )?(free|clear)|block off|protect (the |my )?(day|time))\b/i,
    // Blocks that invite schedule ACTION travel with the write tools. The
    // stewardship agenda offers aging floaters a place → I need the write
    // tools to give them a time on the spot.
    blocks: ['[Surface candidates', "[New on my human's calendar", '[My stewardship',
      // The projection cue + the hindsight questions both invite link work
      // (schedule_link / schedule_calibrate_link) — the tools travel with them.
      '[Coming up with nothing hanging off it yet]', 'Recently past, not yet examined'],
  },
  stewardship: {
    text: null,  // block-driven: the anchor-adjust tool travels with the agenda
    blocks: ['[My stewardship'],
  },
  'schedule-read': {
    text: /\b(export|\.ics|add (it |this )?to (my|the|your) calendar|calendar (file|link)|template|shared calendar|whose calendar|calendars?\b|availab(le|ility)|free\/busy|am I free|when (am|are) (I|you) free)\b/i,
    blocks: [],
  },
  'memory-edit': {
    text: /\b(memor(y|ies)|remember(ed)?\b|forget|you (said|told|mentioned)|last (time|week|month)|back (then|when)|journal|diary|wrong date|that day|identity (files?|sections?)|standing facts?|care (list|facts?|block)|high[- ]care)\b/i,
    blocks: [],
  },
  graph: {
    text: /\b(relationship(s)? (between|with)|connected|knows?\b|who (is|was) \w+ to|graph|web of)\b/i,
    blocks: [],
  },
  village: {
    text: /\b(discord|relay|dm\b|message (to|for|from)|tell (them|him|her)|villager|the village|send \w+ a)\b/i,
    blocks: ['[CARE CHECK'],  // trusted-contact-adjacent flows
  },
  web: {
    text: /\b(search|look (it|this|that|him|her|them)? ?up|google|online|internet|web(site|page)?|news|weather|price of|what does .{1,40} mean|definition)\b/i,
    blocks: [],
  },
  browser: {
    // Using a page, not just reading it: a URL, or interaction verbs. Generous
    // by design — the ward-only executors mean a stray match costs only tokens.
    text: /(https?:\/\/\S+|\bwww\.\S+|\b(open (the |that |this )?(page|site|link|url|tab)|browse|click|fill (in|out)?|log ?in|sign ?in|log into|check ?out|add to (cart|basket)|book (a|the|it)|order (it|the|a)|navigate|on (the|that) (site|page|website)|submit the form|scroll (down|the page))\b)/i,
    blocks: [],
  },
  weather: {
    // Leaving-the-house / outdoor language (generous, per the miss-log rule):
    // a false surface costs a few hundred tokens; a missed one, a request_tools
    // round while my human is deciding whether to go out.
    text: /\b(weather|forecast|rain(ing|y)?|snow(ing)?|umbrella|sunny|cloud(y|s)?|storm|windy?|heat\b|hot out|cold out|freezing|outside|go(ing)? out|head(ing)? (to|out)|errand|walk\b|hike|cycl(e|ing)|drive over|leave the house|leaving the house|hang (the )?laundry|dress warm|coat\b|jacket)\b/i,
    // A new outside event on the calendar, and the readiness/stewardship agenda,
    // are exactly when the sky matters — the tools travel with them.
    blocks: ["[New on my human's calendar", '[My stewardship'],
  },
  acks: {
    // Block-driven (the notice + its tools travel together) AND text-driven:
    // language about my OWN pending queue surfaces list/drop/acknowledge so I
    // can audit it on demand — the block only appears when the system decides
    // to, so I need a way to reach the queue myself (the "reachable BY the
    // Familiar" rule). Generous by design: a false surface costs a few hundred
    // tokens once; a miss, one request_tools round.
    text: /\b(deferred intents?|pending (tells?|intents?)|my tells?\b|(identity )?clean-?up (proposals?|suggestions?)|things? I (meant|wanted) to (tell|say|bring up)|already (told|said|answered|covered) (that|it|you)|audit (my|the) (tells?|intents?|queue))\b/i,
    blocks: ['[Deferred intents from my free time]', '[PENDING MEMORY CONSENT', '[GRADUATION NOTICE', '[Cleanup proposals for my identity', '[Opened for sharing]'],
  },
  files: {
    // list/read my own folder + search my past sessions. The glance-back intent
    // ("where did I say that", "in the group chat") surfaces search_sessions.
    // So does being asked to remember a conversation ("do you remember when we…",
    // ward decision 2026-12-05): without it I answered from memory alone.
    text: /\b(your (files|folder|logs?)|session logs?|our (conversation|chat|talk|sessions?) (on|from|about)|read (the|your) \w+ (file|log|tome)|where (did|do) (i|we|you) (say|mention|talk|bring (it|that) up)|find (that|the|our|where) (conversation|chat|session|thread)|search (my|our|your|the|back through) (logs?|sessions?|chats?|conversations?)|in the (group|other) (chat|room|server)|glance back|(do|did|don'?t|can) you (still )?(remember|recall)|remember (when|that time|the time|how|what) (we|i|you)|(we|you and i|i) (talked|spoke|chatted|were talking) about|the (other|last) time we|(a while|some time) (back|ago) we)\b/i,
    blocks: [],
    // A file's name ("notes.md", "logs/night.jsonl") or a folder brings them too
    // (0.14.173): a message that named a file and read_file had none of the words
    // above, so I had nothing to open it with. Only kinds read_file can open
    // (text), and not a web address.
    also: /(?<![\w/@.-])(?!\/\/)(?:[\w.-]*[/\\])*[\w.-]+\.(?:md|txt|jsonl?|csv|log|ya?ml)\b|\b(?:in|from|into|to|inside|open|check) (?:my|your|our|the) (?:[\w-]+ ){0,2}folder\b/i,
  },
  maintenance: {
    text: /\b(convert|tidy|migrate|old ids?|hex ids?|canar(y|ies)|stamps?)\b/i,
    blocks: ['[Canary check'],
  },
  intentions: {
    // The intention tools are CORE now (always exposed — ward directive 2026-09),
    // so this module holds no tools and never surfaces. Left as a no-op key (not
    // deleted) so the `[Intentions coming due]` context block, if referenced
    // elsewhere, has a harmless home; the tools ride every turn regardless.
    text: null,
    blocks: [],
  },
  trackers: {
    // Tracking language + the ledger vocabulary (mood, sleep, pantry, laundry,
    // meds, cycle, going out). Generous by design (the "somewhat generous"
    // rule): a false surface costs a few hundred tokens once; a miss costs one
    // request_tools round. A registered tracker's OWN label also surfaces the
    // module (trackerTermsRegex, wired in selectModules like villager names).
    // Eating and running-out language is here too (0.14.108): something used up
    // has to come off the pantry, and "what can I eat?" needs it read first.
    text: /\b(track(er|ing)?|log (it|this|that)|inventory|pantry|groceries|grocery|laundry|slept|sleep(ing)?|meds?|medication|took my|period|menses|cycle|cramps|went out(side)?|left the house|mood|hydrat\w*|drank|drink water|ate\b|eat(ing)?|eaten|meal|food|hungry|snack\w*|breakfast|lunch|dinner|cook(ed|ing)?|fridge|freezer|leftovers|ran out|run(ning)? out|out of|used (it |them |the |all )?up|the last (of|one)|finished (off |up )?(the|my)|threw (it |them |that )?(out|away)|tossed|went bad|gone off|expired|bought|shopping)\b/i,
    blocks: ['[Tracker cues]', '[Pantry — use first]', '[Likely period window]', '[Might be worth offering to track]'],
  },
  media: {
    // Surfaced by look-again / recognition language, OR whenever an image
    // stand-in is in context (the `[image <id>: …]` marker) — that's exactly
    // when view_image / link_image_to_node become reachable and useful.
    // Shape-measuring words and picture file names surface measure_image.
    text: /\b(look again|see (it|that|the (photo|picture|image))|which (photo|picture|image)|the (photo|picture|image) (of|I sent|you sent)|recognise|recognize|is (that|this) (the same|my)|tag (the|this) (photo|picture|image)|whose (photo|picture)|silhouette|measure (the |this |that |an? )?(image|picture|png|shape|outline|glyph|logo|icon)|trace (the |this |that |its )?(outline|shape|image|picture|glyph|logo)|ascii (art|raster|grid)|[\w-]+\.(png|jpe?g|webp|gif|svg))\b/i,
    blocks: ['[image '],
  },
};

/**
 * Extra dynamic pattern: any registered villager name in the turn text
 * surfaces the village module. Names are escaped; 1–2 char names skipped
 * (too collision-prone).
 */
export function villagerNameRegex(names = []) {
  const safe = names
    .filter(n => typeof n === 'string' && n.trim().length >= 3)
    .map(n => n.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return safe.length ? new RegExp(`\\b(${safe.join('|')})\\b`, 'i') : null;
}

/**
 * Extra dynamic pattern (trackers build spec §3): any EXISTING tracker's own
 * label in the turn text surfaces the `trackers` module — the villagerNameRegex
 * precedent applied to the ledger registry. Labels are escaped; 1–2 char labels
 * skipped (too collision-prone). So "how's my Spoons doing?" reaches the tracker
 * tools even though "spoons" isn't in the static vocabulary.
 */
export function trackerTermsRegex(labels = []) {
  const safe = labels
    .filter(l => typeof l === 'string' && l.trim().length >= 3)
    .map(l => l.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return safe.length ? new RegExp(`\\b(${safe.join('|')})\\b`, 'i') : null;
}

// A tool called by its exact name brings its group up, whatever else the
// message says (0.14.173). Built from the map, so a new tool is covered the day
// it's added. Part of a longer name isn't a match.
const TOOL_NAME_RE = new RegExp(
  `(?<!\\w)(?:${Object.keys(TOOL_MODULES).filter(n => TOOL_MODULES[n] !== CORE).join('|')})(?!\\w)`, 'gi');

/** The tools named in `text` → Map(module → the names as written). Core is left out: it's always there. */
export function toolsNamedIn(text) {
  const out = new Map();
  for (const [name] of String(text ?? '').matchAll(TOOL_NAME_RE)) {
    const mod = TOOL_MODULES[name.toLowerCase()];
    if (!out.has(mod)) out.set(mod, []);
    if (!out.get(mod).includes(name)) out.get(mod).push(name);
  }
  return out;
}

/**
 * Diagnostic: explain WHY each module would surface for a turn — which regex
 * matched which substrings, which block markers were present, which villager
 * names hit. Pure; drives the ward-facing regex tracer (no effect on live
 * selection). Returns [{ module, textMatches:[...], blockMatches:[...], via }].
 */
export function explainSelection({ turnText = '', dynamicBlock = '', villagerNames = [], trackerLabels = [] } = {}) {
  const collect = (re, hay) => {
    if (!re) return [];
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    return [...new Set([...String(hay).matchAll(g)].map(m => m[0]).filter(Boolean))];
  };
  const out = [];
  for (const [mod, trig] of Object.entries(TRIGGERS)) {
    const textMatches = [...new Set([...collect(trig.text, turnText), ...collect(trig.also, turnText)])];
    const blockMatches = (trig.blocks || []).filter(b => dynamicBlock.includes(b));
    if (textMatches.length || blockMatches.length) out.push({ module: mod, textMatches, blockMatches });
  }
  const nameRe = villagerNameRegex(villagerNames);
  const nameMatches = collect(nameRe, turnText);
  if (nameMatches.length) out.push({ module: 'village', textMatches: nameMatches, blockMatches: [], via: 'villager-name' });
  const trkRe = trackerTermsRegex(trackerLabels);
  const trkMatches = collect(trkRe, turnText);
  if (trkMatches.length) out.push({ module: 'trackers', textMatches: trkMatches, blockMatches: [], via: 'tracker-label' });
  for (const [mod, names] of toolsNamedIn(turnText)) out.push({ module: mod, textMatches: names, blockMatches: [], via: 'tool-name' });
  return out;
}

/**
 * Pick this turn's modules. Pure — sticky state is passed in/out.
 *
 * @param {object} p
 * @param {string} p.turnText      user message + previous assistant reply
 * @param {string} p.dynamicBlock  the assembled injected context (markers)
 * @param {string[]} [p.villagerNames]
 * @param {string[]} [p.trackerLabels] existing tracker labels → surface `trackers`
 * @param {Set<string>} [p.sticky] modules still inside their sticky TTL
 * @returns {Set<string>} modules to advertise (core NOT included — it's
 *          implicit and unconditional at the compose layer)
 */
export function selectModules({ turnText = '', dynamicBlock = '', villagerNames = [], trackerLabels = [], sticky = new Set() } = {}) {
  const out = new Set(sticky);
  for (const [mod, trig] of Object.entries(TRIGGERS)) {
    if (trig.text?.test(turnText) || trig.also?.test(turnText)) { out.add(mod); continue; }
    if (trig.blocks.some(m => dynamicBlock.includes(m))) out.add(mod);
  }
  const nameRe = villagerNameRegex(villagerNames);
  if (nameRe && nameRe.test(turnText)) out.add('village');
  const trkRe = trackerTermsRegex(trackerLabels);
  if (trkRe && trkRe.test(turnText)) out.add('trackers');
  for (const mod of toolsNamedIn(turnText).keys()) out.add(mod);
  return out;
}

// ── Sticky TTL (per session, in-memory) ────────────────────────────────
// A module surfaced/used/requested stays for `stickyTurns` further live
// turns (default 2 — ward-tunable via toolStickyTurns). Server restart
// clears it; worst case is one request_tools round.
const _sticky = new Map();  // sessionId → Map(module → remaining turns)

export function stickyModulesFor(sessionId) {
  const m = _sticky.get(sessionId);
  return m ? new Set(m.keys()) : new Set();
}

/** Advance one live turn: decay TTLs, then refresh the surfaced set. */
export function tickSticky(sessionId, surfacedModules, stickyTurns = 2) {
  if (!sessionId) return;
  const ttl = Math.max(0, Math.min(10, Number(stickyTurns) || 0));
  let m = _sticky.get(sessionId);
  if (!m) { m = new Map(); _sticky.set(sessionId, m); }
  for (const [mod, left] of m) (left <= 1) ? m.delete(mod) : m.set(mod, left - 1);
  if (ttl > 0) for (const mod of surfacedModules) m.set(mod, ttl);
  if (_sticky.size > 200) _sticky.delete(_sticky.keys().next().value); // drift cap
}

export function resetSticky() { _sticky.clear(); }

// ── Tool roster at depth (0.14.74) ─────────────────────────────────────────
// Providers put the tools schema at the very top of the prompt. Deep into a
// long conversation the model loses track of what it actually has: in the first
// identity review it narrated calls it never made, and "called" a tool that
// wasn't in its set that turn. The schema stays where providers want it (the
// model needs it to call anything); this is a short, names-only reminder that
// rides the time anchor at the END of the context every round, where the model
// is actually reading. Hard off-switch PROTO_FAMILIAR_TOOL_ROSTER_DISABLED=1.

/**
 * This round's tools as one short first-person block, grouped by module, plus
 * the groups I could still pull in, plus the one rule that stops narrated calls.
 * '' when there are no tools (a closing text round) or the roster is off.
 */
export function formatToolRoster(tools, depthTools = [], { perReply = null } = {}) {
  if (process.env.PROTO_FAMILIAR_TOOL_ROSTER_DISABLED === '1') return '';
  const names = (Array.isArray(tools) ? tools : []).map(t => t?.function?.name).filter(n => n && n !== 'use_tool');
  if (!names.length) return '';
  const viaUse = (Array.isArray(depthTools) ? depthTools : []).map(t => t?.function?.name).filter(Boolean);
  const byModule = new Map();
  for (const n of names) {
    const m = TOOL_MODULES[n] ?? 'my own';
    if (!byModule.has(m)) byModule.set(m, []);
    byModule.get(m).push(n);
  }
  const groups = [...byModule].map(([m, ns]) => `${m}: ${ns.join(', ')}`).join('; ');
  const depthModules = new Set(viaUse.map(n => TOOL_MODULES[n]).filter(Boolean));
  const more = ALL_MODULES.filter(m => m !== CORE && !byModule.has(m) && !depthModules.has(m));
  return `[Tools I can call right now (${groups}).`
    + (viaUse.length ? ` Through use_tool this turn: ${viaUse.join(', ')}.` : '')
    + (more.length ? ` More I can pull in with request_tools: ${more.join(', ')}.` : '')
    + " A tool only runs when I actually call it. If I don't see its result in this turn, it didn't run."
    // The per-reply call limit, known before a big batch (0.14.164).
    + (Number.isFinite(perReply) && perReply > 0 ? ` One reply runs at most ${perReply} calls; past that they don't run, and I can make them in my next reply.` : '')
    // Ward-asked, Familiar-agreed (0.14.83): "can I?" gets a cheap, honest answer.
    + " If something I'd need isn't here, I just say I can't do that from here, in my own voice, and move on. A missing tool is a gap in my kit, nothing I did wrong.]";
}

/** The time anchor with this round's tool roster under it (either may be empty).
 *  `depthTools`: this turn's tools reached through use_tool (pass 2). `opts.note`: a line
 *  for this one request, last of all (src/butler/worth-it.js). */
export function anchorWithToolRoster(timeAnchor, tools, depthTools = [], opts = {}) {
  return [timeAnchor, formatToolRoster(tools, depthTools, opts), opts.note].filter(Boolean).join('\n\n');
}

/** Validate request_tools input → known module names ('all' → every one). */
export function normalizeRequestedModules(raw) {
  const asked = (Array.isArray(raw) ? raw : String(raw ?? '').split(/[\s,]+/))
    .map(x => String(x).trim().toLowerCase()).filter(Boolean);
  if (asked.includes('all')) return { modules: ALL_MODULES.filter(m => m !== CORE), unknown: [] };
  const known = [], unknown = [];
  for (const a of asked) (ALL_MODULES.includes(a) && a !== CORE ? known : unknown).push(a);
  return { modules: known, unknown };
}

// ── Provider-safe tool ceiling ─────────────────────────────────────────────
// The full built-in registry is ~110 tools / ~110 KB of JSON schema. Some
// providers (z.ai / GLM especially) break tool-calling ENTIRELY when handed a
// list that large — the reported "tool use failed until I turned surfacing on".
// So surfacing is no longer just a nicety: a provider-safe ceiling makes the
// system trim itself whenever the composed list would overflow, whatever the
// ward's toggle says. Everything stays reachable via request_tools (core), so a
// trimmed turn costs at most one recovery round, never a lost capability.
//
// ⚠️ ward-review value: 64 is a conservative default (well under what broke z.ai,
// comfortably above core + a few modules). Tunable via settings.maxToolsPerTurn
// or PROTO_FAMILIAR_MAX_TOOLS; revisit if a provider needs lower/higher.
export const SAFE_TOOL_CEILING = 64;

export function toolCeiling(settings = {}) {
  const env = parseInt(process.env.PROTO_FAMILIAR_MAX_TOOLS, 10);
  if (Number.isFinite(env) && env > 0) return env;
  const s = parseInt(settings?.maxToolsPerTurn, 10);
  if (Number.isFinite(s) && s > 0) return s;
  return SAFE_TOOL_CEILING;
}

/**
 * Decide whether to narrow this turn's tools. Default-ON (the safe default for
 * large-registry providers); the ward can turn the toggle off, but the ceiling
 * still forces narrowing when the full list would overflow a provider. The hard
 * env off-switch disables the whole feature (advanced/debug — can break z.ai).
 * @param {{ settings?: object, fullCount?: number }} p
 */
export function shouldSurface({ settings = {}, fullCount } = {}) {
  if (process.env.PROTO_FAMILIAR_TOOL_SURFACING_DISABLED === '1') return false;
  if (settings?.toolSurfacingEnabled !== false) return true;           // default ON
  return Number.isFinite(fullCount) && fullCount > toolCeiling(settings); // ceiling net
}

/**
 * Last-resort hard cap so a turn can NEVER exceed the provider-safe ceiling,
 * even if many modules surfaced at once. CORE tools (safety + request_tools, the
 * recovery hatch) are always kept; the overflow is dropped from the rest and
 * stays reachable via request_tools. Pure.
 *
 * `priorityModules` (the modules the Familiar EXPLICITLY pulled via request_tools
 * this turn) are kept right after core, ahead of everything else. Without this,
 * the trim ran in registry order — and the browser module (the largest, and
 * dead-last in the registry) was wiped whenever the sticky+requested union
 * overflowed, so a just-requested module silently never arrived. That broke the
 * whole point of the recovery hatch: a module you ask for must never be the one
 * the ceiling drops. Overflow now comes off the non-requested `rest` first; only
 * a request so large that core+requested alone overflow (e.g. "all") slices in.
 */
export function enforceToolCeiling(tools, ceiling = SAFE_TOOL_CEILING, { priorityModules = null } = {}) {
  if (!Array.isArray(tools) || tools.length <= ceiling) return tools;
  const prio = priorityModules instanceof Set && priorityModules.size ? priorityModules : null;
  const core = [], priority = [], rest = [];
  for (const t of tools) {
    const m = TOOL_MODULES[t?.function?.name];
    if (m === CORE) core.push(t);
    else if (prio && prio.has(m)) priority.push(t);
    else rest.push(t);
  }
  const kept = [...core, ...priority];
  return [...kept, ...rest].slice(0, Math.max(kept.length, ceiling));
}
