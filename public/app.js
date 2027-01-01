'use strict';

/* ================================================================
   Proto-Familiar — frontend application
   Handles state, API communication, UI rendering.
   ================================================================ */

// ── Provider / model catalogue ──────────────────────────────────
const PROVIDER_MODELS = {
  nanogpt: [
    'gpt-4o',
    'gpt-4o-mini',
    'chatgpt-4o-latest',
    'claude-opus-4-5',
    'claude-3-5-sonnet-20241022',
    'claude-3-5-haiku-20241022',
    'gemini/gemini-2.5-pro',
    'gemini/gemini-2.0-flash',
    'deepseek/deepseek-r1',
    'deepseek/deepseek-v3',
    'meta-llama/llama-3.3-70b-instruct',
  ],
  zai: [
    'glm-5.1',
    'glm-5',
    'glm-5-turbo',
    'glm-4.7',
    'glm-4.5',
    'glm-4.5-air',
    'glm-4-flash',
    'glm-z1-rumination',
  ],
  // Coding Plan uses its own quota endpoint but the same model names.
  // Only models available under the plan are listed here.
  'zai-coding': [
    'glm-5.1',
    'glm-5',
    'glm-5-turbo',
    'glm-4.7',
    'glm-4.5-air',
  ],
  // Google AI Studio via its OpenAI-compatible endpoint — bare model ids
  // (no "models/" prefix needed on that surface).
  google: [
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
    'gemini-2.0-flash',
    'gemini-2.0-flash-lite',
  ],
  // OpenAI-compatible cloud presets (model ids are hints — the field is free-text).
  openai:      ['gpt-4o', 'gpt-4o-mini', 'o3-mini'],
  openrouter:  ['openai/gpt-4o-mini', 'anthropic/claude-3.5-sonnet', 'deepseek/deepseek-chat', 'meta-llama/llama-3.3-70b-instruct'],
  deepseek:    ['deepseek-chat', 'deepseek-reasoner'],
  groq:        ['llama-3.3-70b-versatile', 'llama-3.1-8b-instant'],
  mistral:     ['mistral-large-latest', 'mistral-small-latest'],
  togetherai:  ['meta-llama/Llama-3.3-70B-Instruct-Turbo', 'deepseek-ai/DeepSeek-V3'],
  // Local / custom — free-text model; these are just common hints.
  ollama:      ['llama3.1', 'qwen2.5', 'mistral-nemo'],
  lmstudio:    [],
  custom:      [],
};

const PROVIDER_DEFAULT_MODEL = {
  nanogpt:      'gpt-4o-mini',
  zai:          'glm-4.7',
  'zai-coding': 'glm-4.7',
  google:       'gemini-2.5-flash',
  openai:       'gpt-4o-mini',
  openrouter:   'openai/gpt-4o-mini',
  deepseek:     'deepseek-chat',
  groq:         'llama-3.3-70b-versatile',
  mistral:      'mistral-small-latest',
  togetherai:   'deepseek-ai/DeepSeek-V3',
  // ollama / lmstudio / custom: no default — the user names their local model.
};

// Providers whose endpoint URL comes from a user-supplied base URL, and whose
// API key is optional (local servers ignore it). Mirrors providers.js
// PROVIDER_KEYLESS / BASE_URL_PROVIDERS — keep in sync (classic script, no import).
const BASE_URL_PROVIDERS = new Set(['custom', 'ollama', 'lmstudio']);
const KEYLESS_PROVIDERS   = new Set(['custom', 'ollama', 'lmstudio']);
function providerNeedsKey(p) { return !KEYLESS_PROVIDERS.has(p); }
function providerNeedsBaseUrl(p) { return p === 'custom'; }
// Client mirror of providers.js connectionReady: a usable connection has a model,
// a base URL when one is required (custom), and a key unless the provider is keyless.
function connUsable(c) {
  if (!c || !(c.model ?? '').trim()) return false;
  if (providerNeedsBaseUrl(c.provider) && !(c.baseUrl ?? '').trim()) return false;
  return !!((c.apiKey ?? '').trim() || !providerNeedsKey(c.provider));
}

// ── ID generation ────────────────────────────────────────────
function generateId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
    const r = Math.random() * 16 | 0;
    return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
  });
}

// Readable session id ("s-20260704-x7k2") — mirrors slug-ids.js on the server
// (browser can't import Node modules). Session ids name the log files the
// Familiar browses with list_files, so the date prefix is real information;
// message ids stay generateId() (internal, never a lookup key for the model).
function generateSessionId() {
  const ABC = 'abcdefghjkmnpqrstuvwxyz23456789';
  const d = new Date();
  const p = n => String(n).padStart(2, '0');
  let suf = '';
  for (let i = 0; i < 4; i++) suf += ABC[Math.floor(Math.random() * ABC.length)];
  return `s-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${suf}`;
}

// ── Tool calling ───────────────────────────────────────────────
/**
 * Tool execution lives server-side in cerebellum.js as of 0.4.0-alpha:
 * /api/chat runs the multi-round tool-call loop on the server and sends
 * `_toolRound` events (streaming) or a `_toolRounds` array
 * (non-streaming) back, so the chat can render the collapsible tool
 * blocks without executing anything. The browser advertises only the
 * user's custom tools; the built-in registry is composed server-side.
 */

/** Parse the user's custom tool definitions (Settings -> Custom tools).
 *  Returns a (possibly empty) array. Custom tools are ADVERTISE-ONLY:
 *  the model sees them and may call them, but no executor exists yet,
 *  so calls come back as structured "not implemented" results. */
function getCustomTools() {
  if (!state.customTools || !state.customTools.trim()) return [];
  try {
    const extra = JSON.parse(state.customTools);
    return Array.isArray(extra) ? extra : [];
  } catch { return []; } // invalid JSON - silently skip
}

/** Session metadata for the server-side get_session_info tool. */
function buildSessionInfo() {
  return {
    sessionId:    state.sessionId,   // lets the Familiar's memorize_now find this session's log
    startedAt:    state.sessionStartedAt,
    messageCount: state.messages.length,
    provider:     state.provider,
    model:        state.model,
    baseUrl:      state.baseUrl,
    elapsedMsSinceLastMessage: elapsedTime,
  };
}

/** The request-body fields that opt this send into the server-side
 *  tool loop. Empty object when the user has tools disabled. */
function toolLoopPayload() {
  if (!state.toolsEnabled) return {};
  return {
    runToolLoop: true,
    customTools: getCustomTools(),
    sessionInfo: buildSessionInfo(),
  };
}

// ── Session timing ──────────────────────────────────────────────
/** ISO timestamp of the most recent message — persisted so the 3-hour
 *  inactivity timer can be recovered correctly after a page reload. */
let lastMessage       = null;
/** Milliseconds between the previous message and the most recent user
 *  send — updated each time the user submits a message. */
let elapsedTime       = 0;
/** Handle for the 3-hour auto-end setTimeout. */
let _sessionTimeoutId = null;

// ── Diagnostic ring buffer ──────────────────────────────────────
// Bounded log of recent app events for the Diagnostics report. Captures
// uncaught errors, unhandled rejections, console.error/warn output,
// failing network calls, and a few explicit checkpoints (sessions,
// memorization, tool execution, knowledge edits). Kept small enough to
// paste into a bug report without truncation.
const DEBUG_LOG_CAP = 200;
const debugLog = [];
function debugRecord(type, detail) {
  try {
    debugLog.push({ ts: new Date().toISOString(), type, detail: String(detail).slice(0, 800) });
    if (debugLog.length > DEBUG_LOG_CAP) debugLog.splice(0, debugLog.length - DEBUG_LOG_CAP);
  } catch { /* never let logging break the app */ }
}
// Hook the console so existing console.error/warn calls land in the log
// too, without changing what the developer sees in DevTools.
(function installConsoleHooks() {
  const origErr = console.error.bind(console);
  const origWarn = console.warn.bind(console);
  console.error = (...args) => { debugRecord('console.error', args.map(a => typeof a === 'string' ? a : (a?.message ?? JSON.stringify(a))).join(' ')); origErr(...args); };
  console.warn  = (...args) => { debugRecord('console.warn',  args.map(a => typeof a === 'string' ? a : (a?.message ?? JSON.stringify(a))).join(' ')); origWarn(...args); };
  window.addEventListener('error', e => debugRecord('window.error', `${e.message} @ ${e.filename}:${e.lineno}:${e.colno}`));
  window.addEventListener('unhandledrejection', e => debugRecord('unhandledrejection', e.reason?.message ?? e.reason ?? '?'));
})();
/** Milliseconds of inactivity before the current session is closed (3 h). */
const SESSION_IDLE_MS = 3 * 60 * 60 * 1000;

// ── State ────────────────────────────────────────────────────────
const state = {
  provider:          'nanogpt',
  apiKey:            '',
  baseUrl:           '',
  model:             'gpt-4o-mini',
  streaming:         true,
  temperature:       0.8,
  maxTokens:         2048,
  userName:          'My human',
  webSpeakers:       [],   // others who may type in my web chat (0.14.87)
  charName:          'the Familiar',
  systemPrompt:      '',
  characterProfile:  '',
  userProfile:       '',
  postHistoryPrompt: '',
  postHistoryRole:   'system',
  sessionId:               null,   // UUID, created at init or on clear
  sessionStartedAt:        null,   // ISO timestamp
  sessionEndedAt:          null,   // ISO timestamp — set when session is auto-ended
  previousSessionEndedAt:  null,   // ISO timestamp of the most recent prior session's endedAt — drives {{timeSinceLastSession}}
  lastMessage:             null,   // ISO timestamp — mirrors the module-level lastMessage
  messages:                [],     // { role, content, timestamp }[]
  // ── Tool calling ──────────────────────────────────────────
  toolsEnabled:      true,   // whether to send tools array with each request
  toolRoundsPerTurn: 12,     // live-turn tool-round budget (clamped 3–30 server-side)
  customTools:       '',     // JSON array string of user-defined tool definitions
  // ── Web search (opt-in; works in-box, no setup) ─────────────
  webSearchEnabled:    false,
  // Backend for web_search (finding pages). 'basic' = built-in keyless scrape
  // (the floor, no setup); 'api' = a proper provider key; 'local' = a Familiar-
  // managed engine. look_up (definitions) ignores all of this.
  webSearchBackend:     'basic',     // 'basic' (DuckDuckGo floor) | 'api'
  webSearchApiProvider: 'marginalia',// 'marginalia' | 'tavily' | 'brave' | 'google'
  webSearchApiKey:      '',          // provider key (secret; lives in gitignored settings.json)
  webSearchGoogleCseId: '',          // Google only — Programmable-Search engine id
  webSearchMaxResults: 5,
  webSearchMaxChars:   15000,
  // ── Topics & tomes (lorebook) ───────────────────────────
  tomeScanDepth:         4,      // how many recent messages to scan for keyword matches
  tomeRecursive:         false,  // enable recursive tome entry activation
  tomeMaxRecursionSteps: 3,      // max recursive passes
  tomeCaseSensitive:     false,  // global case-sensitive keyword matching
  tomeMatchWholeWords:   false,  // global whole-word keyword matching
  turnCount:             0,      // conversation turn counter (used by entry.delay)
  generationMode:        'normal', // FIXED at 'normal' — PF has one generation mode. Not a stub: the
                                   // server's lore scan (tome-lore.js) keeps an imported
                                   // (SillyTavern) entry that opted OUT of normal mode suppressed.
  tomeCache:         {},         // { [tomeId]: tomeObject } — not persisted
  tomeRegistry:      [],         // array of { id, name, enabled, entryCount } — not persisted
  topics:            [],         // session-level; stored under pf_topics_{sessionId}
  // ── Saved connections (primary + fallbacks) ─────────────
  connections:             [],   // [{ id, name, provider, apiKey, model }]
  providerApiKeys:         {},   // { [provider]: apiKey } remembered per provider
  primaryConnectionId:     null, // id of the active/primary connection
  fallbackConnectionIds:   [],   // ordered ids tried when primary fails/returns empty
  unreachableAlertEnabled: true, // the app itself tells me when no connection can answer (0.14.169)
  fallbackAnyConnection:   true, // …then every other saved one (replies to me, calls, safety checks; 0.14.168)
  memoryFallbacksEnabled:  true, // memory work goes on to the primary, then the ticked ones (0.14.179)
  butlerEnabled:          false, // looks things up for my Familiar and puts things away (0.14.180, 0.14.182)
  maxEmptyRetries:         2,    // retries per connection when response is empty
  phylacteryConnectionId:  null, // id of the connection whose API key Phylactery uses
  phylacteryLlmMaxTokens:  null, // memory consolidation output cap; null → engine default (8000)
  phylacteryLlmTimeoutS:   null, // memory consolidation per-call timeout (s); null → engine default (240)
  identityBudgetTokens:    null, // identity riding every turn (tokens); null → 6000 (identity-budget.js)
  identityGraduationPaused: false, // hold the automatic identity cleanup (e.g. while reviewing files together)
  // ── Prompt-cache tuning ──────────────────────────────────
  // How many messages from the end of the conversation the dynamic
  // thalamus block gets injected at. Static identity stays at the
  // top so the provider's prefix cache covers it; dynamic (memories /
  // graph / temporal) goes N positions deep so it doesn't invalidate
  // the prefix. 4 is a balance between cache wins and the model
  // seeing the retrieved memories close to the current question.
  thalamusDynamicDepth:    4,
  // ── Session handoff (M6) ─────────────────────────────────
  // When on, the end of a session triggers a small LLM call (cheapest
  // available connection) that summarises the conversation into an
  // intent + open threads, stored in Unruh and surfaced at the top of
  // the next session's [Temporal Context] so the Familiar resumes
  // mid-thought. It's one extra short generation per session boundary;
  // turn it off if you'd rather not spend that.
  handoffEnabled:          true,

  // Autonomous pondering loop (step 4a). When on, the server wakes
  // the Familiar on its own cadence during idle periods to think
  // about whatever's on its mind (highest interest weights), writing
  // real entries to the Familiar's Ponderings tome. Default on.
  // The scale multiplier lets the user STRETCH (≥1×) the cadence
  // to reduce token spend — base tiers are already conservative
  // (30 min to 6 hr). Off via this toggle, or hard-disable with the
  // PROTO_FAMILIAR_PONDERING_DISABLED=1 env var on the server.
  ponderingEnabled:        true,
  ponderingIntervalScale:  1,
  projectSittingsPerDay:   2,     // times a day my Familiar works on its own projects, with its tools (0.14.171)
  // Chance [0,1] a free-cycle ponder hops to a related topic (a thread edge)
  // instead of staying on its weighted pick — Settings → "Wander chance".
  ponderThreadChance:      0.35,
  // Unattended web research on a ponder tick (§8.5). When on, the Familiar can
  // look a few things up mid-ponder instead of only recombining what it holds —
  // model NAMES what to look up, code does the bounded reads. Default ON; the
  // shared daily read budget keeps it cheap. Only active when web search is on;
  // hard-disable with PROTO_FAMILIAR_PONDER_WEB_DISABLED=1 on the server.
  ponderWebEnabled:        true,
  ponderWebRoundsPerTick:  4,
  ponderWebReadsPerDay:    12,
  // Deferred follow-ups (the "I'll do that later" catch). Default-ON: when I
  // tell my human I'll do something and don't actually use the tool to make
  // it real, memorization catches the open promise and re-surfaces it to me
  // until I follow through or drop it. Off via this toggle or
  // PROTO_FAMILIAR_FOLLOWUPS_DISABLED=1 on the server.
  followupsEnabled:        true,

  // Warm reach-outs (companionship loop). Default-ON: the Familiar
  // reaches out warmly on its own, not only in crisis. Quiet hours are
  // a local-time window (start==end disables it). Off via this toggle or
  // the PROTO_FAMILIAR_WARMTH_DISABLED=1 env var on the server.
  warmthEnabled:           true,
  // Contact-rhythm baselines (Initiative Pass 2). Default-ON: derives the
  // ward's normal contact rhythm from their own message history so the warm
  // reach-out can tell ordinary silence from unusual. Off via this toggle or
  // PROTO_FAMILIAR_BASELINES_DISABLED=1 on the server.
  contactBaselinesEnabled: true,
  // Wait-streak experiment (Initiative Pass 1). Default-ON: shows the Familiar
  // how many times it has waited since last reaching out, as a bare fact. Off
  // via this toggle or PROTO_FAMILIAR_WAIT_STREAK_DISABLED=1 on the server.
  waitStreakEnabled:       true,
  // Noticing loop (Initiative Pass 4). Default-ON: the Familiar takes its own
  // wake-condition-gated turns to notice and act. Off via this toggle or
  // PROTO_FAMILIAR_NOTICING_DISABLED=1 on the server.
  noticingEnabled:         true,
  // When noticing's own connection fails (down, out of allowance), try the chat
  // fallbacks in order (known-issues D1, ward-signed default ON).
  noticingFallbacksEnabled: true,
  avatarEnabled: true,
  avatarMoodHoldHours: 4,
  // Fuzzy-attribution re-sweep: a noticing wake condition that resurfaces
  // memories saved unsure who did what, for the Familiar to re-resolve. Rides
  // the noticing loop (only active when noticing is on). Default-ON; off via
  // this key or PROTO_FAMILIAR_ATTRIBUTION_RESWEEP_DISABLED=1 on the server.
  noticingAttributionResweepEnabled: true,
  // Weather sense (W-A). Default-ON but inert until the ward adds a location.
  // Off via this toggle or PROTO_FAMILIAR_WEATHER_DISABLED=1 on the server.
  weatherEnabled:          true,
  // Display unit for every temperature the Familiar shows me (the [Now]
  // line, weather_today, alerts) — 'celsius' or 'fahrenheit'. Conversion
  // happens in code (weather-format.js); the model never does the math.
  weatherUnit:             'celsius',
  // Memory coverage sweep (day-anchoring Phase 2). Default-ON: a slow pass that
  // memorizes past days that never ingested. Off via this toggle or the
  // PROTO_FAMILIAR_MEMORY_SWEEP_DISABLED=1 env var on the server.
  memorySweepEnabled:      true,
  // When a registered villager is present or named, put their pronouns and
  // distinguishing facts in the Familiar's context that turn — so it refers to
  // my human's people right without stopping to run village_lookup. Off via this
  // toggle or PROTO_FAMILIAR_VILLAGE_PRESENCE_DISABLED=1 on the server.
  villagePresenceEnabled:  true,
  // Villager proactive context: when a villager's category grants it, a 1:1 DM
  // recalls what the Familiar last said to them. The per-category grant is the
  // real control; this is the global master (env: PROTO_FAMILIAR_VILLAGER_CONTEXT_DISABLED).
  villagerContextEnabled:  true,
  sessionUnifyEnabled:     true,
  tomeGraduationEnabled:   false,   // opt-in: writes to the canonical self
  contentRegateEnabled:    false,   // opt-in: Familiar re-tags existing ward-private facts for content-sharing
  tomeTaggingEnabled:      false,   // opt-in: Familiar sorts its older tome notes for shared rooms
  needsTrackingEnabled:    false,   // opt-in: autonomously marks missed need-windows
  memoryLifecycleEnabled:  false,   // opt-in: distill-only memory lifecycle (adds patterns, never demotes)
  ponderConsolidationEnabled: true, // default-on (ward decision): fold old ponderings into digests + prune originals (destructive, but archived + restorable)
  memoryIntegrityEnabled: true, // default-on: scan extracted facts for injection/corruption at the memorization boundary; suspect facts from untrusted sources are held in the reversible quarantine, not written
  hippocampusEnabled: true, // default-on: short-term cross-channel buffer — a "recently, elsewhere" block so the Familiar carries the recent past across web/Discord/voice
  notificationSounds:      true,    // in-app chime on new messages (default on)
  organStatusBlock:        'degraded', // organ-status readout in the context: 'degraded' (show only when one is down) | 'always' | 'off'
  redditReaderEnabled:     true,     // read Reddit via its JSON API (browser is anti-bot-walled)
  redditUserAgent:         '',       // optional descriptive UA for Reddit requests
  redditClientId:          '',       // optional Reddit script-app OAuth credentials
  redditClientSecret:      '',
  redditUsername:          '',
  redditPassword:          '',
  cdpModeEnabled:          false,    // allow driving the ward's own Chrome over CDP (default OFF; inert without an arm)
  videoFileApiEnabled:     false,    // longer clips → Gemini File API upload path (default OFF)
  // Context-sensitive tool surfacing (default OFF until behaviorally tested):
  // only core + triggered tool modules are advertised per turn; the Familiar
  // pulls anything else via request_tools. Sticky = extra turns a surfaced
  // module stays (0-10).
  // Default ON (0.14.6): the full ~110-tool registry breaks tool-calling on some
  // providers (z.ai/GLM); surfacing trims to core + triggered, and a provider-safe
  // ceiling (maxToolsPerTurn) auto-trims regardless. Everything stays reachable
  // via request_tools.
  toolSurfacingEnabled:    true,
  // Cache-stable prompts, pass 2: a fixed tool list every turn, the surfaced
  // tools listed at depth and called through use_tool. Off → the old way.
  toolsAtDepth:            true,
  toolStickyTurns:         2,
  maxToolsPerTurn:         64,   // provider-safe tool ceiling (ward-tunable)
  // Browser (browser build spec §10). Default OFF — like web search, being able
  // to reach out of the box is opt-in. Env off-switch PROTO_FAMILIAR_BROWSE_DISABLED=1.
  browseEnabled:           false,
  browseIdleMin:           5,
  browseMaxTabs:           3,
  // How pages are read once browsing is on: 'auto' makes the browser the
  // reader (browse_open; read_webpage isn't offered and only serves as its
  // fallback), 'static' keeps read_webpage on the plain fetch+readability
  // extractor and offers it beside the browser. Inert until browsing is enabled.
  webReadBackend:          'auto',
  // Where my Familiar's browser may go (§5.2): 'open' (any public site) /
  // 'blocklist' (open minus the list) / 'allowlist' (the list only).
  browseSiteMode:          'open',
  browseSiteList:          '',   // newline/comma-separated domains
  // Domains where any submit-shaped act needs my fresh yes (§5 item 3). A hard
  // gate; only the hand-edited autonomy-grants file's autoSubmit lifts it.
  browseConfirmDomains:    '',
  // How the confirm-list behaves: 'refuse' (default — hand it straight back) or
  // 'ask' (hold it as a pending confirmation the ward approves out-of-band).
  browseConfirmMode:       'refuse',
  // Page watches (§9 Horizon #1). Default ON but inert until my Familiar (on my
  // behalf) registers a URL to watch: it re-reads each watched page on a slow
  // schedule, diffs it in code, and only nudges me when it genuinely changed.
  // Uses the cheap static read, not the browser. Off via this toggle or
  // PROTO_FAMILIAR_PAGE_WATCH_DISABLED=1 on the server.
  pageWatchEnabled:        true,
  // Stewardship (docs/stewardship-build-spec.md, Pass 1). Default ON — the
  // executive layer that opens the day, surfaces aging floaters, and learns
  // the ward's real day-start. Anchor is 24h "HH:MM" ward-local.
  stewardshipEnabled:      true,
  // Spine states (docs/temporal-bridges-build-spec.md, Pass A). Default ON —
  // records a ward-private `state` node for each hard stretch (threat
  // moderate+) so the Familiar can relate crises to schedule events in time.
  spineStatesEnabled:      true,
  dayStartAnchor:          '09:00',
  dayStartGapHours:        3,        // inactivity gap before a message counts as "first contact today"
  briefLookaheadDays:      3,        // how far ahead the opening brief looks
  docketMinAgeDays:        3,        // days a task floats before I start offering it a place
  routineReviewEnabled:    true,     // weekly routine review riding the reflection slot (Pass 3)
  routineReviewDays:       7,        // cadence for the routine review
  wardTimeZone:            '',      // ward's IANA zone, auto-detected from the browser (see init overlay)
  // Google Calendar sync (0.8). Opt-in: idles until an iCal URL is pasted
  // and the toggle is on. Interval in minutes (hourly default; loop clamps
  // to [5min, 24h]).
  gcalEnabled:             false,
  gcalIcalUrl:             '',
  gcalSyncIntervalMinutes: 60,
  gcalLookaheadDays:       365,   // how far ahead each pull fetches (clamped 30–1825)
  // Event lead-time alerts: a "coming up" ping before any unresolved event
  // node starts (synced or hand-added). Default ON — the timeblindness net.
  eventAlertsEnabled:      true,
  eventAlertLeadMinutes:   60,    // clamped 5–1440 server-side
  // Elapsed stamping (causal-chain piece 4): hours past an event's end
  // before it's noted as "came and went without a word". Observation only —
  // nothing is auto-resolved or hidden. Clamped 1–720 server-side.
  elapsedStampHours:       24,
  // Source: 'link' (out-of-the-box iCal URL) or an authenticated CLI the
  // ward already trusts ('gogcli' full Workspace / 'gcalcli' calendar-only).
  gcalSource:              'link',
  gcalCliCommand:          '',     // override; blank → the preset's default command
  gcalCliFormat:           'ics',  // 'ics' (reuses the parser) | 'json'
  // Write-back (the only path that mutates the real calendar). Opt-in;
  // requires a CLI source. Blank command → the source preset's import command.
  gcalWriteEnabled:        false,
  gcalWriteCommand:        '',
  // Multi-calendar (shared calendars): attribution map keyed by calendar id
  // → {kind, ref, label}; extra iCal feeds; CLI calendar names.
  gcalCalendarAttribution: {},
  gcalIcalUrls:            [],   // [{url, label}] extra iCal feeds beyond gcalIcalUrl
  gcalCliCalendars:        [],   // [{name, label}] calendars for the {calendar} token
  tomeGraduationTidy:      'pointer',
  warmthQuietHoursStart:   23,
  warmthQuietHoursEnd:     8,

  // Trusted contacts for silence-triage outreach (M12c). Each entry
  // is { name, channel: 'discord', webhook: 'https://discord.com/api/webhooks/…' }.
  // The triage LLM may *suggest* contacting one of these (by name) when
  // it judges the situation calls for it. The system delivers AND logs
  // every outbound to the chat outbox — there is no covert contact.
  // Empty list = the LLM has nothing to suggest, no outbound ever happens.
  trustedContacts:         [],

  // The bonded human's OWN Discord webhook (push notifications). When
  // set, every outbox delivery (reminders, check-ins, outbound-alert
  // mirrors, crisis resources) is ALSO pushed there, so nothing stays
  // silent just because no tab is open. Delivery state is recorded per
  // item; the trusted-contact escalation deadline counts from confirmed
  // delivery. Empty = in-app delivery only.
  userDiscordWebhook:      '',

  // Discord presence (Village V4 — gateway bot). The Familiar joins
  // Discord as a bot: ward DMs get full context, registered villagers
  // get gated context, guild replies only when @-mentioned. The token
  // is server-synced so the gateway (which runs server-side) can read it.
  discordEnabled:    false,
  discordToolsEnabled: true,   // clearance-gated tools on Discord turns; default ON
  // Custom Discord emotes viewed once, described, and rewritten to alt-text the
  // Familiar can read (:tiredcat: [= a tired cat]). Default ON; off via this key
  // or PROTO_FAMILIAR_DISCORD_EMOTES_DISABLED=1 on the server.
  discordEmotesEnabled: true,
  // Tenor/Giphy gifs (gifv embeds, served as mp4) become watchable media — the
  // mp4 to a video-capable model, a still frame otherwise. Off → they stay a link.
  discordGifEmbedsEnabled: true,
  discordBotToken:   '',
  discordWardUserId: '',
  // Auto-register a new guild channel as a Location the moment it's seen,
  // instead of leaving it in the knock list to register by hand. Default OFF:
  // an auto-registered location is born at the strangers floor (grants nothing),
  // but creating them silently is still the ward's call to opt into.
  villageAutoRegisterLocations: false,

  // Per-feature connection routing: { <feature>: <connectionId> }. Absent/empty
  // for a feature → it uses the primary connection. Backend reads via
  // connectionForFeature(). Synced so the server-side loops can honour it.
  featureConnections: {},

  // Vision (image input, vision build spec). Default ON but inert until an
  // image is actually sent. visionMaxLiveImages bounds how many recent images
  // ride live per request (older ones degrade to text stand-ins server-side).
  visionEnabled: true,
  visionMaxLiveImages: 4,
  // Trackers (docs/trackers-build-spec.md) — my human's private ledgers (mood,
  // sleep, pantry, laundry, upkeep gauges). Default ON but inert until a tracker
  // exists; off = no tracker tools surfaced, no cues, no capture.
  trackersEnabled: true,
  // Mood-tagged send (§6, T-D). A one-tap mood palette beside send. A tag feeds
  // the Mood tracker + memorization corpus, and is never STORED in chat history
  // or re-injected (INVARIANT T1's compounding guard — collapseToolTurns +
  // toApiMessage keep it out of history). Whether it's shown to the Familiar on
  // its own turn is `moodVisibleToFamiliar` (a per-turn note, not stored).
  // `moodSendEnabled` is the opt-in toggle after
  // onboarding; `moodSendOnboardedAt` stamps the 14-day soft-lock window on
  // first boot (fresh install → now + enabled; existing install → past +
  // opt-in, so we never hijack a composer they've been using). null = unstamped.
  moodSendEnabled: false,
  moodSendOnboardedAt: null,
  // Whether a sent mood is also shown to the Familiar on that turn (a per-turn
  // note, never stored/compounded) — vs staying pure telemetry (tracker+memory).
  // Default on: someone who turns mood-send on generally wants their Familiar to
  // see it; flip off for record-only. (Ward decision 2026-09.)
  moodVisibleToFamiliar: true,
  // Crisis ML classifier (docs/crisis-classifier-build-spec.md) — a raise-only
  // second opinion on distress + a pro-suicide-register warning. Default ON, but
  // INERT until a trained model artifact exists and the seam is wired (gated on
  // ward sign-off). Kept here so the off-switches are declared with the feature.
  crisisClassifierEnabled: true,
  crisisNormalizationEnabled: true,
  // An animated GIF rides as VIDEO to a video-capable model (so I see the
  // motion), and as a still frame to an image-only one. Off → a gif is always a
  // plain image. Also gated server-side by PROTO_FAMILIAR_GIF_AS_VIDEO_DISABLED.
  gifAsVideoEnabled: true,
  // Image→threat scoring (ward-signed, §15.1): a distressing image I share can
  // raise my Familiar's concern, same as if I'd typed it. Raise-only for now.
  visionThreatScoring: true,
  // When the connection that describes pictures can't, my other image-capable
  // connections get a try (0.14.123).
  visionDescribeFallbacks: true,
  // Listening (voice notes, and later live calls). Default OFF and NOT implied
  // by anything else: a microphone is opt-in in a way a pasted photo is not.
  // Read-aloud deliberately does not depend on this — it is an accessibility
  // surface, and someone hard of hearing needs it most.
  // Reserved for CONTINUOUS listening (live calls, Pass 2), which is the thing
  // that genuinely needs an explicit opt-in. Voice notes do not consult it.
  voiceEnabled: false,
  // Live call: let my Familiar hear distress in my voice the way it reads my
  // messages (the D2 gate). Ward-signed ON by default; the code default is also
  // ON, so a fresh install with no saved value still scores. Turning it off is a
  // real choice, surfaced in Settings, mirroring the vision-threat toggle.
  voiceThreatScoring: true,
  // Which language the streaming recogniser listens in during a call. The picker
  // only offers languages whose model is installed (from /api/voice/status), so
  // this stays 'en' unless a second model was pinned and chosen.
  voiceAsrLanguage: 'en',
  // How a call captures: 'push' (hold the button) or 'open' (hands-free — the mic
  // stays live and the recogniser's own endpointing segments what I say).
  voiceCallMode: 'push',
  // Hybrid call transcription: the streaming model finds where I stop talking,
  // then the accurate offline model (the one voice notes use) re-transcribes the
  // utterance. Default ON — far fewer garbled words — at the cost of a small
  // per-utterance delay the ward can trade away by turning this off.
  voiceCallOfflineTranscribe: true,
  // How long (ms) to wait for a pause before the Familiar answers on a call, so
  // it doesn't interrupt a longer thought. 0 = reply as soon as an utterance ends.
  voiceCallSettleMs: 1500,
  // Let the Familiar USE tools during a live call (default ON) — so a spoken
  // "add that to my calendar" actually does it, announced by their own "let me
  // check…" preamble (spoken ahead of the answer). Tool rounds are capped
  // tighter on a call than a typed turn so a quick "Eury?" stays fast.
  voiceCallToolsEnabled: true,
  // Whimsy (default OFF): a quiet "rummaging" sound while the Familiar looks
  // something up on a call — played only when a reply is genuinely slow, stopped
  // the moment it's ready. Leave the path empty for the built-in generated
  // rustle, or point it at your own mono/stereo 16-bit WAV to use that instead.
  voiceCallSoundEffects: false,
  voiceCallSoundEffectPath: '',
  // Speak each new reply as it arrives, without pressing anything.
  //
  // Spec §11 puts this in Pass 1 and it was never built — found by auditing my
  // own work rather than by my human hitting it, which is lucky, because the
  // people it matters most to are the ones who cannot comfortably read the
  // screen: pressing 🔊 on every single message is not an accessible
  // alternative to text, it is a tax on needing one.
  readAloudByDefault: false,
  // Voice Pass 4 — who's speaking, proactive voice, curation.
  mediaRetentionEnabled: true,     // §9: curate aged voice-clip SOUNDS (words always kept). Default ON.
  voiceNoteRetentionDays: 14,      // keep audio bytes this long before the retention pass judges them
  voiceEscalationFactor: 0.5,      // §10: a check-in the ward HEARD in a live call gets a 0.5× ack window
  voiceGuestPolicy: 'note',        // §8.2: ignore | note | gate — what a detected second voice does
  voiceGuestThreshold: 0.5,        // cosine below which a segment isn't the ward
  voiceGuestEnterSegments: 3,      // consecutive non-ward segments to raise a guest
  voiceGuestExitSegments: 6,       // consecutive ward segments (with the quiet window) to release
  voiceGuestExitQuietSec: 90,      // AND this long since the last non-ward segment
  voiceAudioTaggingEnabled: false, // §8.4: annotation-only room-sound tags. Default OFF.
  voiceProactiveJoin: false,       // §7: join the ward's VC to speak a tier-gated check-in. Default OFF.
  voiceProactiveGreetings: true,   // group calls: say a short hello aloud when someone joins (rides the next silence, stands down under distress). Default ON.
  voiceKeepAudio: false,           // §9: record a call to an audio asset (deliberate; default OFF)
  voiceSpeakerModel: 'campplus',   // §8: which speaker-embedding model — 'campplus' (default) | 'titanet-large' (opt-in upgrade)
  // Offline ASR model for the accurate voice-note/call transcription pass —
  // 'sensevoice' (default, bundled) | 'whisper' | 'parakeet' (opt-in upgrades,
  // downloaded separately; falls back to SenseVoice until installed).
  voiceOfflineAsrModel: 'sensevoice',
  // Which copy of Whisper to load: 'compact' (int8, faster) | 'full' (fp32).
  // Both stay on disk, so switching is a reload on the next call (0.14.167).
  voiceOfflineAsrPrecision: 'compact',
  // Transient (never synced/saved): images picked in the composer, awaiting send.
  pendingAttachments: [],

  // Session audience (Village Support V2).
  // Tracks who is physically present during this session so the Familiar
  // can reference them and (in V3) gate knowledge appropriately.
  // Ephemeral: not synced to the server, cleared on new session.
  sessionAudience: { location: null, participants: [] },
};

// ── Persistence ──────────────────────────────────────────────────
//
// Settings live centrally on the server (so opening Proto-Familiar on a
// second device doesn't reset prompts, names, and saved connections).
// localStorage is a fast offline cache that gets refreshed from the
// server on every page load.
//
// SERVER_SYNCED_KEYS is the subset of `state` that's user preference
// rather than per-device session state. Session timing (sessionId,
// sessionStartedAt, …) stays local — syncing it across devices would
// be weird (e.g. device A's idle timer applying to device B).
const SERVER_SYNCED_KEYS = [
  'provider', 'apiKey', 'baseUrl', 'model', 'streaming', 'temperature', 'maxTokens',
  'userName', 'charName', 'webSpeakers',
  'systemPrompt', 'characterProfile', 'userProfile', 'postHistoryPrompt', 'postHistoryRole',
  'toolsEnabled', 'customTools', 'toolSurfacingEnabled', 'toolsAtDepth', 'toolStickyTurns', 'maxToolsPerTurn', 'toolRoundsPerTurn',
  'stewardshipEnabled', 'spineStatesEnabled', 'dayStartAnchor', 'dayStartGapHours', 'briefLookaheadDays', 'docketMinAgeDays',
  'routineReviewEnabled', 'routineReviewDays',
  'webSearchEnabled', 'webSearchBackend', 'webSearchApiProvider', 'webSearchApiKey',
  'webSearchGoogleCseId', 'webSearchMaxResults', 'webSearchMaxChars',
  'tomeScanDepth', 'tomeRecursive', 'tomeMaxRecursionSteps',
  'tomeCaseSensitive', 'tomeMatchWholeWords',
  'connections', 'primaryConnectionId', 'fallbackConnectionIds', 'fallbackAnyConnection', 'memoryFallbacksEnabled', 'butlerEnabled', 'unreachableAlertEnabled', 'maxEmptyRetries',
  'providerApiKeys',
  'browseEnabled', 'browseIdleMin', 'browseMaxTabs', 'webReadBackend', 'pageWatchEnabled',
  'browseSiteMode', 'browseSiteList', 'browseConfirmDomains', 'browseConfirmMode',
  'phylacteryConnectionId', 'phylacteryLlmMaxTokens', 'phylacteryLlmTimeoutS', 'identityBudgetTokens', 'identityGraduationPaused',
  'thalamusDynamicDepth', 'handoffEnabled',
  'ponderingEnabled', 'ponderingIntervalScale', 'projectSittingsPerDay', 'ponderThreadChance', 'followupsEnabled',
  'ponderWebEnabled', 'ponderWebRoundsPerTick', 'ponderWebReadsPerDay',
  'warmthEnabled', 'warmthQuietHoursStart', 'warmthQuietHoursEnd',
  'avatarEnabled', 'avatarMoodHoldHours',
  'contactBaselinesEnabled', 'waitStreakEnabled', 'noticingEnabled', 'noticingFallbacksEnabled', 'noticingAttributionResweepEnabled', 'weatherEnabled', 'weatherUnit',
  'intentionStandingPerPhase', 'intentionOpenOneShots',
  'memorySweepEnabled', 'villagePresenceEnabled', 'villagerContextEnabled', 'sessionUnifyEnabled', 'uiShowAdvanced', 'organStatusBlock',
  'redditReaderEnabled', 'redditUserAgent', 'redditClientId', 'redditClientSecret', 'redditUsername', 'redditPassword',
  'cdpModeEnabled', 'videoFileApiEnabled',
  'tomeGraduationEnabled', 'tomeGraduationTidy', 'contentRegateEnabled', 'tomeTaggingEnabled', 'needsTrackingEnabled', 'memoryLifecycleEnabled', 'ponderConsolidationEnabled', 'memoryIntegrityEnabled', 'hippocampusEnabled', 'notificationSounds',
  'wardTimeZone',
  'gcalEnabled', 'gcalIcalUrl', 'gcalSyncIntervalMinutes', 'gcalLookaheadDays',
  'eventAlertsEnabled', 'eventAlertLeadMinutes', 'elapsedStampHours',
  'gcalSource', 'gcalCliCommand', 'gcalCliFormat',
  'gcalWriteEnabled', 'gcalWriteCommand',
  'gcalCalendarAttribution', 'gcalIcalUrls', 'gcalCliCalendars',
  'trustedContacts', 'userDiscordWebhook',
  'discordEnabled', 'discordToolsEnabled', 'discordEmotesEnabled', 'discordGifEmbedsEnabled', 'discordBotToken', 'discordWardUserId',
  'villageAutoRegisterLocations',
  'featureConnections',
  'visionEnabled', 'visionMaxLiveImages', 'visionThreatScoring', 'visionDescribeFallbacks', 'gifAsVideoEnabled',
  'trackersEnabled', 'moodSendEnabled', 'moodSendOnboardedAt', 'moodVisibleToFamiliar',
  'crisisClassifierEnabled', 'crisisNormalizationEnabled',
  'voiceEnabled', 'readAloudByDefault', 'voiceThreatScoring', 'voiceAsrLanguage', 'voiceCallMode', 'voiceCallOfflineTranscribe', 'voiceCallSettleMs', 'voiceCallToolsEnabled', 'voiceCallSoundEffects', 'voiceCallSoundEffectPath',
  'mediaRetentionEnabled', 'voiceNoteRetentionDays', 'voiceEscalationFactor',
  'voiceGuestPolicy', 'voiceGuestThreshold', 'voiceGuestEnterSegments', 'voiceGuestExitSegments', 'voiceGuestExitQuietSec',
  'voiceAudioTaggingEnabled', 'voiceProactiveJoin', 'voiceProactiveGreetings', 'voiceKeepAudio', 'voiceSpeakerModel', 'voiceOfflineAsrModel', 'voiceOfflineAsrPrecision',
];
function extractServerSettings(s) {
  const out = {};
  for (const k of SERVER_SYNCED_KEYS) if (k in s) out[k] = s[k];
  return out;
}
// The ward's IANA timezone, straight from the browser — the ground truth for
// where the ward actually is, which the server uses to compute ward-local "now".
function detectWardTz() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; }
  catch { return ''; }
}
// ── Saving settings: changed keys only, against what this page last saw ──
//
// ⚠️ Saved connections vanished (2026-10-28). This page used to PUT its whole
// copy of every synced setting on any change. A page holding an old copy (a
// tab opened before connections were added, a device with a weeks-old cache,
// or this page's own startup save landing before its first read of the
// server) wrote that old list over the real one.
//
// Now the page keeps `_settingsBase`, the server's copy as it last saw it,
// with each key's revision (settings-write.js). A save sends only the keys
// that differ from it, never before it exists, and says which revision each
// was based on. A key someone else changed since comes back as a conflict;
// the page folds the server's copy in (rebaseSettingValue) and sends what's
// still its own change.
let _settingsBase = null;          // { values: {key: json}, revisions: {key: n} }
let _settingsFlushing = null;
let _settingsFlushAgain = false;

function settingsJson(v) { return v === undefined ? undefined : JSON.stringify(v); }

function setSettingsBase(remote, keys = SERVER_SYNCED_KEYS) {
  if (!_settingsBase) _settingsBase = { values: {}, revisions: {} };
  const revs = (remote && remote._revisions && typeof remote._revisions === 'object') ? remote._revisions : {};
  for (const k of keys) {
    _settingsBase.values[k] = settingsJson(remote?.[k]);
    _settingsBase.revisions[k] = Number(revs[k]) || 0;
  }
}

// The keys `current` changed since `base`, and the revision each was based on.
function settingsPatch(current, base, keys = SERVER_SYNCED_KEYS) {
  const settings = {}, revs = {};
  for (const k of keys) {
    if (settingsJson(current[k]) === base.values[k]) continue;
    settings[k] = current[k] === undefined ? null : current[k];
    revs[k] = base.revisions[k] ?? 0;
  }
  return { settings, base: revs };
}

// One key, after the server's copy moved under this page: unchanged here →
// theirs; unchanged there → mine; both changed → connections merge by id,
// anything else keeps this page's change (it's a fresh, deliberate edit).
function rebaseSettingValue(key, baseJson, local, remote) {
  const l = settingsJson(local), r = settingsJson(remote);
  if (l === baseJson) return remote;
  if (r === baseJson || l === r) return local;
  if (key === 'connections') {
    return mergeConnectionsByIntent(baseJson === undefined ? [] : JSON.parse(baseJson), local, remote);
  }
  return local;
}

// What this page did to its connections (added, removed, edited — read off
// base vs local), applied to the server's current list. Connections added
// elsewhere survive; that's the whole point.
function mergeConnectionsByIntent(base, local, remote) {
  const lists = [base, local, remote].map(x => (Array.isArray(x) ? x : []));
  if (lists.some(list => list.some(c => !c || c.id == null))) return local;   // can't match without ids
  const [b, l, r] = lists;
  const baseById = new Map(b.map(c => [String(c.id), JSON.stringify(c)]));
  const localById = new Map(l.map(c => [String(c.id), c]));
  const out = [], seen = new Set();
  for (const rc of r) {
    const id = String(rc.id);
    seen.add(id);
    if (baseById.has(id) && !localById.has(id)) continue;                    // removed here
    const mine = localById.get(id);
    if (mine && JSON.stringify(mine) !== baseById.get(id)) { out.push(mine); continue; }   // edited here
    out.push(rc);
  }
  for (const [id, lc] of localById) if (!baseById.has(id) && !seen.has(id)) out.push(lc); // added here
  return out;
}

// Fold the server's copy into this page, keeping this page's own unsaved
// changes, then repaint. With no base yet (the first read failed), the
// server's copy simply wins.
function applyRemoteSettings(remote) {
  if (!remote || typeof remote !== 'object') return false;
  let changed = false;
  for (const k of SERVER_SYNCED_KEYS) {
    const next = _settingsBase
      ? rebaseSettingValue(k, _settingsBase.values[k], state[k], remote[k])
      : (k in remote ? remote[k] : state[k]);
    if (settingsJson(next) === settingsJson(state[k])) continue;
    if (next === undefined) delete state[k]; else state[k] = next;
    changed = true;
  }
  setSettingsBase(remote);
  if (changed) {
    if (!Array.isArray(state.connections)) state.connections = [];
    if (!Array.isArray(state.fallbackConnectionIds)) state.fallbackConnectionIds = [];
    try {
      const { messages: _i, tomeCache: _tc, tomeRegistry: _tr, topics: _t, ...settings } = state;
      localStorage.setItem('pf_settings', JSON.stringify(settings));
    } catch { /* quota */ }
    writeSettingsToUI();
    renderConnectionsList();
  }
  return changed;
}

async function flushSettings() {
  if (!_settingsBase) return;                 // never before this page has seen the server's copy
  if (_settingsFlushing) { _settingsFlushAgain = true; return _settingsFlushing; }
  _settingsFlushing = (async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const { settings, base } = settingsPatch(state, _settingsBase);
      const keys = Object.keys(settings);
      if (!keys.length) return;
      let r, data;
      try {
        r = await fetch('/api/settings', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ settings, base }),
        });
        data = await r.json().catch(() => ({}));
      } catch (err) { console.warn('settings sync to server failed', err); return; }
      if (r.ok) {
        for (const k of keys) {
          _settingsBase.values[k] = settingsJson(settings[k] === null ? undefined : settings[k]);
          _settingsBase.revisions[k] = Number(data?.revisions?.[k]) || 0;
        }
        return;
      }
      if (r.status === 409 && data?.code === 'conflict' && data.settings) {
        console.log('settings changed elsewhere, merging:', (data.conflicts || []).join(', '));
        applyRemoteSettings(data.settings);
        continue;
      }
      console.warn('settings not saved:', data?.error || r.status);
      return;
    }
  })().finally(() => {
    _settingsFlushing = null;
    if (_settingsFlushAgain) { _settingsFlushAgain = false; flushSettings(); }
  });
  return _settingsFlushing;
}

// An open tab picks up changes made elsewhere when it's looked at again, and
// every few minutes while it stays open.
async function refreshSettingsFromServer() {
  try {
    const r = await fetch('/api/settings');
    if (!r.ok) return;
    const remote = (await r.json())?.settings;
    if (!remote) return;
    applyRemoteSettings(remote);
    await flushSettings();
  } catch { /* offline; next look tries again */ }
}

let _settingsPutTimer = null;
function pushSettingsToServer() {
  clearTimeout(_settingsPutTimer);
  _settingsPutTimer = setTimeout(() => { flushSettings(); }, 500);
}

function saveSettings() {
  try {
    const { messages: _ignored, tomeCache: _tc, tomeRegistry: _tr, topics: _t, ...settings } = state;
    localStorage.setItem('pf_settings', JSON.stringify(settings));
  } catch { /* quota exceeded — silently skip */ }
  pushSettingsToServer();
}

function saveTopics() {
  if (!state.sessionId) return;
  try {
    localStorage.setItem(`pf_topics_${state.sessionId}`, JSON.stringify(state.topics));
  } catch { /* quota exceeded */ }
}

// ── Web search backend modal ───────────────────────────────────
// The picker for how web_search finds pages (Basic DuckDuckGo / a search API).
// look_up (definitions) is unaffected. The backend layer lives in websearch.js
// / websearch-providers.js.
function setRadio(name, value) {
  const el = document.querySelector(`input[name="${name}"][value="${value}"]`);
  if (el) el.checked = true;
}

function openWebSearchModal() {
  writeSettingsToUI();      // reflect current state into the modal fields
  syncWebSearchPanels();
  resetGuideChat();         // fresh, ephemeral explainer conversation
  $('websearch-modal')?.classList.remove('hidden');
}

function closeWebSearchModal() {
  $('websearch-modal')?.classList.add('hidden');
}

// Google Calendar config lives in a modal (the out-of-the-box toggle stays in
// the sidebar; everything else — source, sign-in, write-back, interval — opens
// here, mirroring the web-search backend modal).
// Google Calendar now lives as the "Calendar" tab in the Unruh (temporal) modal
// rather than a standalone modal. teSwitchTab('calendar') calls this to populate
// + refresh the panel; there's no modal to open/close anymore.
function loadGcalTab() {
  writeSettingsToUI();       // reflect current state into the fields
  syncGcalSourcePanels();    // show the right panel + refresh the Google status
  refreshGcalSyncStatus();   // "last sync / last error" health line
  renderGcalCalendars();     // the discovered-calendars + attribution panel
}

// ── Connections modal ────────────────────────────────────────────────────────
// The provider/key/model editor, saved connections + fallbacks, and per-feature
// connection routing — moved out of the sidebar into one modal.
function openConnectionsModal() {
  $('connections-modal')?.classList.remove('hidden');
  bindResizableModal('connections-modal-inner', 'pf-connections-modal-size');
  writeSettingsToUI();        // populate provider/key/model/params from state
  renderConnectionsList();    // saved connections + fallback order + per-feature dropdowns
}
function closeConnectionsModal() {
  $('connections-modal')?.classList.add('hidden');
}

// Every background job that calls a model. Key = the feature id the backend
// resolves via connectionForFeature(); label = what the ward sees. Chat itself
// always uses the primary + fallbacks and isn't listed.
const FEATURE_CONNECTIONS = [
  { key: 'butler',         label: 'The butler (looking things up)' },
  { key: 'pondering',      label: 'Autonomous pondering' },
  { key: 'projects',       label: 'Working on its own projects' },
  { key: 'memorization',   label: 'Memorization & coverage sweep' },
  { key: 'triage',         label: 'Crisis triage (safety check-ins)' },
  { key: 'reachout',       label: 'Warm reach-outs' },
  { key: 'tomeGraduation', label: 'Tome graduation' },
  { key: 'vision',         label: 'Describing images (vision)' },
  // The note your Familiar writes when a conversation ends (server-side since
  // 0.14.148). A model with a big context suits it: it reads the whole thing.
  { key: 'handoff',        label: 'Notes between conversations (handoff)' },
];

// Build the per-feature connection dropdowns. Options are the saved connections
// (by id) plus "Primary (default)". Selection persists to state.featureConnections
// and syncs to the server, where the loops read it. The butler's is also in
// Settings → Tools, under its switch; both show the same choice.
function renderFeatureConnectionRows() {
  const conns = Array.isArray(state.connections) ? state.connections : [];
  const assigned = (state.featureConnections && typeof state.featureConnections === 'object') ? state.featureConnections : {};
  const picker = (key, id) => {
    const cur = assigned[key] || '';
    const opts = ['<option value="">Primary (default)</option>']
      .concat(conns.map(c => `<option value="${esc(c.id)}" ${c.id === cur ? 'selected' : ''}>${esc(c.name || c.model || c.id)}</option>`))
      .join('');
    return `<select id="${id}" class="ke-select" data-feature="${key}">${opts}</select>`;
  };
  const fill = (host, html) => {
    // Leave it alone while a picker in it is in use: a redraw would close it.
    if (!host || host.contains(document.activeElement)) return;
    host.innerHTML = html;
    host.querySelectorAll('select[data-feature]').forEach(sel => {
      sel.addEventListener('change', () => setFeatureConnection(sel.dataset.feature, sel.value));
    });
  };
  fill($('feature-connection-rows'), FEATURE_CONNECTIONS.map(f =>
    `<div class="field-row"><label for="fc-${f.key}">${esc(f.label)}</label>${picker(f.key, `fc-${f.key}`)}</div>`).join(''));
  fill($('butler-connection'), `<label for="butler-connection-select">Connection for looking things up</label>${picker('butler', 'butler-connection-select')}`);
}

function setFeatureConnection(key, id) {
  const next = { ...(state.featureConnections || {}) };
  if (id) next[key] = id;
  else delete next[key];
  state.featureConnections = next;
  document.querySelectorAll(`select[data-feature="${key}"]`).forEach(sel => { sel.value = id; });
  saveSettings();
}

// The sync-health line in the gcal modal: when the last real attempt ran,
// whether it worked, and the exact error when it didn't — so a dead URL or
// an expired Google token stops being invisible.
async function refreshGcalSyncStatus() {
  const el = $('gcal-sync-status');
  if (!el) return;
  try {
    const s = await (await fetch('/api/gcal/sync-status')).json();
    if (!s || !s.lastAttemptAt) { el.textContent = 'No sync has run yet.'; el.style.color = ''; return; }
    const ago = (iso) => {
      const mins = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
      if (mins < 1) return 'just now';
      if (mins < 60) return `${mins} min ago`;
      const h = Math.round(mins / 60);
      return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
    };
    if (s.lastOutcome === 'ok') {
      const c = s.lastChanges || {};
      const parts = [c.new && `${c.new} new`, c.updated && `${c.updated} updated`, c.removed && `${c.removed} removed`].filter(Boolean);
      el.textContent = `✓ Last synced ${ago(s.lastSuccessAt || s.lastAttemptAt)}${parts.length ? ` (${parts.join(', ')})` : ' (no changes)'}`;
      el.style.color = 'var(--accent, #3a7)';
    } else {
      const okNote = s.lastSuccessAt ? ` Last success: ${ago(s.lastSuccessAt)}.` : ' It has never succeeded.';
      el.textContent = `⚠ Last attempt (${ago(s.lastAttemptAt)}) failed: ${s.lastError || s.lastOutcome}.${okNote}`;
      el.style.color = 'var(--danger, #c55)';
    }
  } catch {
    el.textContent = 'Could not read sync status.';
    el.style.color = '';
  }
}

async function gcalSyncNow() {
  const el = $('gcal-sync-status');
  try {
    await fetch('/api/gcal/sync-now', { method: 'POST' });
    if (el) { el.textContent = 'Sync requested — it runs within the next minute…'; el.style.color = ''; }
    // Poll a few times so the outcome shows without reopening the modal.
    let tries = 0;
    const poll = setInterval(async () => { tries++; await refreshGcalSyncStatus(); if (tries > 30) clearInterval(poll); }, 4000);
  } catch {
    if (el) el.textContent = 'Could not request a sync.';
  }
}

// ── Calendars & attribution (multi-calendar) ─────────────────────
const GCAL_ATTR_KINDS = [
  { v: 'ward',       t: 'Me (my calendar)' },
  { v: 'villager',   t: 'A villager' },
  { v: 'phylactery', t: 'A graph node (friend/family/club)' },
  { v: 'unassigned', t: 'Unassigned' },
  { v: 'ignore',     t: "Ignore (don't sync)" },
];

// Parse "label | value" lines into {label, value}; a bare line is value-only.
function parseLabeledLines(text) {
  return String(text || '').split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    const i = l.indexOf('|');
    return i >= 0 ? { label: l.slice(0, i).trim(), value: l.slice(i + 1).trim() } : { label: '', value: l };
  }).filter(x => x.value);
}

async function renderGcalCalendars() {
  const list = $('gcal-cal-list');
  if (!list) return;
  list.innerHTML = '<div class="field-hint">Loading…</div>';
  let cals = [];
  try { cals = (await (await fetch('/api/gcal/calendars')).json())?.calendars || []; }
  catch { list.innerHTML = '<div class="field-hint">Could not load calendars.</div>'; return; }
  if (!cals.length) {
    list.innerHTML = '<div class="field-hint">No calendars seen yet — run ↻ Sync now with a connected account or configured feeds, then refresh.</div>';
    return;
  }
  const map = (state.gcalCalendarAttribution && typeof state.gcalCalendarAttribution === 'object') ? state.gcalCalendarAttribution : {};
  list.innerHTML = '';
  for (const c of cals) {
    const cur = map[c.id] || c.attribution || { kind: c.primary ? 'ward' : 'unassigned' };
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:6px';
    const name = document.createElement('span');
    name.textContent = (c.summary || c.id) + (c.primary ? ' (primary)' : '');
    name.title = c.id;
    name.style.cssText = 'flex:1 1 140px;min-width:120px;overflow:hidden;text-overflow:ellipsis';
    const sel = document.createElement('select');
    for (const k of GCAL_ATTR_KINDS) {
      const o = document.createElement('option'); o.value = k.v; o.textContent = k.t;
      if (k.v === cur.kind) o.selected = true;
      sel.appendChild(o);
    }
    const ref = document.createElement('input');
    ref.type = 'text'; ref.placeholder = 'id (villager/node)'; ref.value = cur.ref || '';
    ref.style.cssText = 'width:11em';
    const needsRef = (k) => k === 'villager' || k === 'phylactery';
    ref.classList.toggle('hidden', !needsRef(cur.kind));
    const save = () => {
      const kind = sel.value;
      const entry = { kind };
      if (needsRef(kind)) { const r = ref.value.trim(); if (r) entry.ref = r; }
      state.gcalCalendarAttribution = { ...(state.gcalCalendarAttribution || {}), [c.id]: entry };
      saveSettings();
    };
    sel.onchange = () => { ref.classList.toggle('hidden', !needsRef(sel.value)); save(); };
    ref.onchange = save;
    row.append(name, sel, ref);
    list.appendChild(row);
  }
}

// Show the API panel only for the API backend; the Google engine-id field only
// for Google; the Marginalia "no key" hint only for Marginalia.
function syncWebSearchPanels() {
  const backend  = document.querySelector('input[name="web-search-backend"]:checked')?.value || 'basic';
  $('websearch-api-panel')?.classList.toggle('hidden', backend !== 'api');
  const provider = document.querySelector('input[name="web-search-api-provider"]:checked')?.value || 'marginalia';
  $('websearch-google-cse-field')?.classList.toggle('hidden', provider !== 'google');
  $('websearch-marginalia-hint')?.classList.toggle('hidden', provider !== 'marginalia');
}

// Show the panel matching the chosen source: iCal URL (link), native Google
// sign-in (google), or the CLI command fields (gogcli/gcalcli). Write-back is
// offered for the two authenticated sources; the import-command field is
// CLI-only.
function syncGcalSourcePanels() {
  const source = $('gcal-source')?.value || state.gcalSource || 'link';
  const isCli = source === 'gogcli' || source === 'gcalcli';
  const isGoogle = source === 'google';
  $('gcal-link-panel')?.classList.toggle('hidden', source !== 'link');
  $('gcal-google-panel')?.classList.toggle('hidden', !isGoogle);
  $('gcal-cli-panel')?.classList.toggle('hidden', !isCli);
  $('gcal-write-panel')?.classList.toggle('hidden', !(isCli || isGoogle));
  $('gcal-write-command-field')?.classList.toggle('hidden', !isCli);
  if (isGoogle) refreshGoogleCalStatus();
}

// ── Native Google Calendar connection (no terminal) ──────────────
async function refreshGoogleCalStatus() {
  const el = $('gcal-google-status');
  if (!el) return;
  try {
    const s = await (await fetch('/api/gcal/google/status')).json();
    if (s.connected) {
      el.textContent = '✓ Connected to Google' + (s.account ? ` (${s.account})` : '');
      el.style.color = 'var(--accent, #3a7)';
      // Shared calendars need the widened read scope; an older connection
      // must reconnect once to grant it.
      const note = $('gcal-cal-note');
      if (note) {
        if (s.sharedScope === false) {
          note.textContent = '⚠ This connection can only read your own calendar. Reconnect (Connect Google Calendar) to also pull calendars shared into your account.';
          note.style.color = 'var(--danger, #c55)';
        } else { note.textContent = ''; note.style.color = ''; }
      }
    } else if (s.hasCredentials) {
      el.textContent = 'Credentials loaded — click Connect to finish signing in.';
      el.style.color = '';
    } else {
      el.textContent = 'Not connected. Upload your credentials.json (or paste a token) to begin.';
      el.style.color = '';
    }
  } catch {
    el.textContent = 'Could not check connection status.';
  }
}

async function gcalGoogleConnect() {
  const fileEl = $('gcal-google-credfile');
  const statusEl = $('gcal-google-status');
  const file = fileEl?.files?.[0];
  if (!file) { if (statusEl) statusEl.textContent = 'Choose your credentials.json first.'; return; }
  try {
    const text = await file.text();
    const credRes = await fetch('/api/gcal/google/credentials', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ credentials: text }),
    });
    if (!credRes.ok) { const e = await credRes.json().catch(() => ({})); if (statusEl) statusEl.textContent = 'Couldn\'t read that file: ' + (e.error || credRes.status); return; }
    const { url, error } = await (await fetch('/api/gcal/google/auth-url')).json();
    if (!url) { if (statusEl) statusEl.textContent = error || 'Could not start sign-in.'; return; }
    if (statusEl) statusEl.textContent = 'Opening Google… approve in the new tab, then come back here.';
    window.open(url, '_blank', 'noopener');
    // Poll briefly so the status flips to Connected once they approve.
    let tries = 0;
    const poll = setInterval(async () => { tries++; await refreshGoogleCalStatus(); if (tries > 40) clearInterval(poll); }, 3000);
  } catch (err) {
    if (statusEl) statusEl.textContent = 'Something went wrong: ' + (err?.message || err);
  }
}

async function gcalGoogleSaveToken() {
  const statusEl = $('gcal-google-status');
  const raw = $('gcal-google-tokenpaste')?.value?.trim();
  if (!raw) { if (statusEl) statusEl.textContent = 'Paste a token first.'; return; }
  const res = await fetch('/api/gcal/google/token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: raw }),
  });
  if (!res.ok) { const e = await res.json().catch(() => ({})); if (statusEl) statusEl.textContent = 'Couldn\'t save token: ' + (e.error || res.status); return; }
  if ($('gcal-google-tokenpaste')) $('gcal-google-tokenpaste').value = '';
  await refreshGoogleCalStatus();
}

async function gcalGoogleDisconnect() {
  await fetch('/api/gcal/google/disconnect', { method: 'POST' });
  await refreshGoogleCalStatus();
}

// Apply just persists the chosen backend/provider/key (fields also auto-sync on
// change; this gives explicit feedback). No process to reconcile.
async function applyWebSearchBackend() {
  const btn    = $('websearch-apply-btn');
  const status = $('websearch-apply-status');
  if (btn) btn.disabled = true;
  if (status) status.textContent = 'Saving…';
  try {
    readSettingsFromUI(); // pull every modal field into state (also persists)
    await flushSettings();
    if (status) status.textContent = 'Saved.';
  } catch {
    if (status) status.textContent = 'Saved locally.';
  }
  if (btn) btn.disabled = false;
  setTimeout(() => { if (status) status.textContent = ''; }, 3000);
}

// ── In-modal Familiar explainer (the guide chat) ────────────────
// The same Familiar, scoped to explaining the search options. Ephemeral to the
// modal (history resets each open); never persisted.
let _guideHistory = [];
let _guidePending = false;

// The connection creds the guide chat sends (same as the main chat path).
function guideConn() {
  const c = (typeof getPrimaryConnection === 'function' && getPrimaryConnection()) || null;
  const provider = c?.provider || state.provider;
  const apiKey   = c?.apiKey   || state.apiKey;
  const model    = c?.model    || state.model;
  if (!provider || !apiKey || !model) return null;
  return { provider, apiKey, model };
}

function resetGuideChat() {
  _guideHistory = [];
  _guidePending = false;
  const ok = !!guideConn();
  $('guide-chat-unavailable')?.classList.toggle('hidden', ok);
  const input = $('guide-chat-input');
  const send  = $('guide-chat-send');
  if (input) input.disabled = !ok;
  if (send)  send.disabled  = !ok;
  renderGuideChat();
}

function renderGuideChat() {
  const host = $('guide-chat-messages');
  if (!host) return;
  host.innerHTML = '';
  for (const m of _guideHistory) {
    const b = document.createElement('div');
    const mine = m.role === 'user';
    b.style.cssText = `align-self:${mine ? 'flex-end' : 'flex-start'};max-width:85%;padding:6px 10px;` +
      `border-radius:10px;white-space:pre-wrap;word-break:break-word;` +
      (mine ? 'background:var(--accent,#3a6c5a);color:#fff'
            : `background:var(--surface-2,#2a2a2a);${m.error ? 'opacity:.8;font-style:italic' : ''}`);
    b.textContent = m.content;
    host.appendChild(b);
  }
  if (_guidePending) {
    const t = document.createElement('div');
    t.className = 'field-hint'; t.textContent = '…'; t.style.alignSelf = 'flex-start';
    host.appendChild(t);
  }
  host.scrollTop = host.scrollHeight;
}

async function sendGuideChat() {
  const input = $('guide-chat-input');
  const text  = input ? input.value.trim() : '';
  if (!text || _guidePending) return;
  const conn = guideConn();
  if (!conn) { resetGuideChat(); return; }

  _guideHistory.push({ role: 'user', content: text });
  if (input) input.value = '';
  _guidePending = true;
  renderGuideChat();

  try {
    const r = await fetch('/api/guide-chat', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({ ...conn, messages: _guideHistory }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || `request failed (${r.status})`);
    const content = (typeof stripDisplayTimestamps === 'function')
      ? stripDisplayTimestamps(data.content || '')
      : (data.content || '');
    _guideHistory.push({ role: 'assistant', content: content || '(no reply)' });
  } catch (err) {
    _guideHistory.push({ role: 'assistant', content: `I couldn't answer just now (${err.message}).`, error: true });
  } finally {
    _guidePending = false;
    renderGuideChat();
    input?.focus();
  }
}

function saveHistory() {
  try {
    localStorage.setItem('pf_history', JSON.stringify(state.messages));
  } catch { /* quota exceeded */ }
  saveToServer(); // fire-and-forget
}

function loadPersisted() {
  try {
    const raw = localStorage.getItem('pf_settings');
    if (raw) Object.assign(state, JSON.parse(raw));
  } catch { /* corrupt storage */ }
  try {
    const raw = localStorage.getItem('pf_history');
    if (raw) state.messages = JSON.parse(raw);
  } catch { /* corrupt storage */ }
  // Ensure a session ID exists
  if (!state.sessionId) {
    state.sessionId        = generateSessionId();
    state.sessionStartedAt = new Date().toISOString();
    saveSettings();
  }
  // Load session-scoped topics
  try {
    const rawTopics = localStorage.getItem(`pf_topics_${state.sessionId}`);
    if (rawTopics) state.topics = JSON.parse(rawTopics);
  } catch { /* corrupt */ }
  // Normalize connection-related fields after restore from disk
  if (!Array.isArray(state.connections))           state.connections = [];
  if (!state.providerApiKeys || typeof state.providerApiKeys !== 'object' || Array.isArray(state.providerApiKeys)) {
    state.providerApiKeys = {};
  }
  if (!Array.isArray(state.fallbackConnectionIds)) state.fallbackConnectionIds = [];
  if (typeof state.maxEmptyRetries !== 'number')   state.maxEmptyRetries = 2;
  if (typeof state.thalamusDynamicDepth !== 'number'
      || state.thalamusDynamicDepth < 1
      || state.thalamusDynamicDepth > 50) {
    state.thalamusDynamicDepth = 4;
  }
  if (typeof state.handoffEnabled !== 'boolean') state.handoffEnabled = true;
  if (typeof state.ponderingEnabled !== 'boolean') state.ponderingEnabled = true;
  if (typeof state.ponderingIntervalScale !== 'number'
      || state.ponderingIntervalScale < 1
      || state.ponderingIntervalScale > 10) {
    state.ponderingIntervalScale = 1;
  }
  if (typeof state.ponderThreadChance !== 'number'
      || state.ponderThreadChance < 0
      || state.ponderThreadChance > 1) {
    state.ponderThreadChance = 0.35;
  }
  if (typeof state.warmthEnabled !== 'boolean') state.warmthEnabled = true;
  if (typeof state.contactBaselinesEnabled !== 'boolean') state.contactBaselinesEnabled = true;
  if (typeof state.waitStreakEnabled !== 'boolean') state.waitStreakEnabled = true;
  if (typeof state.noticingEnabled !== 'boolean') state.noticingEnabled = true;
  if (typeof state.noticingFallbacksEnabled !== 'boolean') state.noticingFallbacksEnabled = true;
  if (typeof state.fallbackAnyConnection !== 'boolean') state.fallbackAnyConnection = true;
  if (typeof state.memoryFallbacksEnabled !== 'boolean') state.memoryFallbacksEnabled = true;
  if (typeof state.butlerEnabled !== 'boolean') state.butlerEnabled = false;
  if (typeof state.unreachableAlertEnabled !== 'boolean') state.unreachableAlertEnabled = true;
  if (typeof state.avatarEnabled !== 'boolean') state.avatarEnabled = true;
  if (!Number.isFinite(state.avatarMoodHoldHours) || state.avatarMoodHoldHours < 0.5 || state.avatarMoodHoldHours > 48) state.avatarMoodHoldHours = 4;
  if (typeof state.followupsEnabled !== 'boolean') state.followupsEnabled = true;
  if (typeof state.memorySweepEnabled !== 'boolean') state.memorySweepEnabled = true;
  if (typeof state.villagePresenceEnabled !== 'boolean') state.villagePresenceEnabled = true;
  if (typeof state.villagerContextEnabled !== 'boolean') state.villagerContextEnabled = true;
  if (typeof state.sessionUnifyEnabled !== 'boolean') state.sessionUnifyEnabled = true;
  if (!Number.isInteger(state.warmthQuietHoursStart)
      || state.warmthQuietHoursStart < 0 || state.warmthQuietHoursStart > 23) {
    state.warmthQuietHoursStart = 23;
  }
  if (!Number.isInteger(state.warmthQuietHoursEnd)
      || state.warmthQuietHoursEnd < 0 || state.warmthQuietHoursEnd > 23) {
    state.warmthQuietHoursEnd = 8;
  }
  if (!Array.isArray(state.trustedContacts)) state.trustedContacts = [];
  if (!['sensevoice', 'whisper', 'parakeet'].includes(state.voiceOfflineAsrModel)) {
    state.voiceOfflineAsrModel = 'sensevoice';
  }
  if (state.voiceOfflineAsrPrecision !== 'full') state.voiceOfflineAsrPrecision = 'compact';
  migrateLegacyConnection();
}

// True for non-empty strings / non-empty arrays / any non-null number /
// any non-null object. Used by the merge logic to decide whether a field
// is "carrying real user data" versus just a default/empty placeholder.
function isMeaningfulSetting(v) {
  if (v === null || v === undefined) return false;
  if (typeof v === 'string') return v.trim() !== '';
  if (Array.isArray(v))      return v.length > 0;
  return true;
}

// Union two connection arrays by id, with a soft-duplicate guard:
// if two connections from different devices have different ids but
// identical (provider, model, apiKey), treat them as the same entry
// and keep the existing one. Otherwise both survive.
function unionConnections(remote = [], local = []) {
  const byId = new Map();
  for (const c of remote) if (c && c.id) byId.set(c.id, c);
  for (const c of local) {
    if (!c || !c.id) continue;
    if (byId.has(c.id)) continue;
    let isDupe = false;
    for (const existing of byId.values()) {
      if (existing.provider === c.provider
          && existing.model    === c.model
          && existing.apiKey   === c.apiKey) { isDupe = true; break; }
    }
    if (!isDupe) byId.set(c.id, c);
  }
  return [...byId.values()];
}

// One-time absorption: when this device first contacts a server that
// already has data, fold the device's local values into the server
// payload before treating server as source of truth. Scalars from the
// server win when both sides are meaningful (server is presumed most
// recent across the tailnet); the local value is kept only when the
// server has nothing. Connections / fallbacks are unioned so different
// devices' saved presets all survive.
function absorbLocalIntoRemote(remote, local) {
  const merged = { ...remote };
  for (const k of SERVER_SYNCED_KEYS) {
    if (k === 'connections' || k === 'fallbackConnectionIds' || k === 'primaryConnectionId') continue;
    if (isMeaningfulSetting(local[k]) && !isMeaningfulSetting(remote[k])) {
      merged[k] = local[k];
    }
  }
  merged.connections = unionConnections(remote.connections, local.connections);
  merged.primaryConnectionId = remote.primaryConnectionId
    || local.primaryConnectionId
    || (merged.connections[0]?.id ?? null);
  const fallbackUnion = [
    ...(Array.isArray(remote.fallbackConnectionIds) ? remote.fallbackConnectionIds : []),
    ...(Array.isArray(local.fallbackConnectionIds)  ? local.fallbackConnectionIds  : []),
  ];
  merged.fallbackConnectionIds = [...new Set(fallbackUnion)]
    .filter(id => id !== merged.primaryConnectionId)
    .filter(id => merged.connections.find(c => c.id === id));
  return merged;
}

// Pull the canonical settings from the server and overlay them onto the
// in-memory state. Called once at startup, after the synchronous
// localStorage load has already painted the UI from the offline cache.
//
// First-run absorption: each device flips `pf_settings_absorbed` in its
// own localStorage the first time this sync completes. Until that flag
// is set, anything the user had locally that the server doesn't yet
// know about is folded in (scalars keep server values when both are set,
// connections are unioned). After that, the server is the source of
// truth and a plain overlay runs.
const ABSORBED_FLAG_KEY = 'pf_settings_absorbed';

async function syncSettingsFromServer() {
  let remote;
  try {
    const r = await fetch('/api/settings');
    if (!r.ok) return;
    const data = await r.json();
    remote = data.settings ?? null;
  } catch (err) {
    console.warn('initial settings fetch failed', err);
    return;
  }
  const alreadyAbsorbed = (() => {
    try { return localStorage.getItem(ABSORBED_FLAG_KEY) === '1'; }
    catch { return false; }
  })();

  if (!remote || typeof remote !== 'object') {
    // Server is empty — seed it from whatever we just loaded out of
    // localStorage so the user doesn't lose anything on the next load.
    setSettingsBase({});
    pushSettingsToServer();
    try { localStorage.setItem(ABSORBED_FLAG_KEY, '1'); } catch {}
    return;
  }

  // Re-snapshot AT MERGE TIME (not at function entry) so that any
  // keystrokes the user landed during the in-flight fetch are folded in
  // rather than discarded. Field listeners write straight into `state`
  // via readSettingsFromUI, so this always reflects the freshest values.
  const freshSnapshot = extractServerSettings(state);
  const effective = alreadyAbsorbed
    ? remote
    : absorbLocalIntoRemote(remote, freshSnapshot);

  for (const k of SERVER_SYNCED_KEYS) {
    if (k in effective) state[k] = effective[k];
  }
  // From here on this page knows the server's copy, so saves can go out — as
  // the keys that differ from it (the absorbed extras, the fix-ups below).
  setSettingsBase(remote);
  // Migrate field rename from 0.6.x: entityCoreConnectionId → phylacteryConnectionId.
  // settings.json written before the rename still has the old key; the server handles
  // it server-side too, but the UI needs its own copy so the connection picker renders.
  if (!state.phylacteryConnectionId && effective?.entityCoreConnectionId) {
    state.phylacteryConnectionId = effective.entityCoreConnectionId;
    pushSettingsToServer(); // persist the renamed field immediately
  }
  if (!Array.isArray(state.connections))           state.connections = [];
  if (!state.providerApiKeys || typeof state.providerApiKeys !== 'object' || Array.isArray(state.providerApiKeys)) {
    state.providerApiKeys = {};
  }
  if (!Array.isArray(state.fallbackConnectionIds)) state.fallbackConnectionIds = [];
  migrateLegacyConnection();

  // Auto-capture the ward's live browser timezone. Unruh stores ward-local
  // times, so the server — which may run in a DIFFERENT zone (a UTC container
  // while the ward is in PDT) — needs this to compute "now" correctly, or
  // reminders set for the ward's afternoon fire in their morning. Push whenever
  // it changes (incl. the first load after this update), so a plain reload is
  // enough for it to take effect; no setting for the ward to toggle.
  const liveTz = detectWardTz();
  if (liveTz && liveTz !== state.wardTimeZone) {
    state.wardTimeZone = liveTz;
    pushSettingsToServer();
  }

  writeSettingsToUI();
  renderConnectionsList();
  refreshModelSuggestions(state.provider);

  // Mirror the resolved state back to localStorage, and push the
  // (possibly absorbed) result up so the server keeps the new entries.
  try {
    const { messages: _i, tomeCache: _tc, tomeRegistry: _tr, topics: _t, ...settings } = state;
    localStorage.setItem('pf_settings', JSON.stringify(settings));
  } catch { /* quota */ }
  if (!alreadyAbsorbed) {
    pushSettingsToServer();
    try { localStorage.setItem(ABSORBED_FLAG_KEY, '1'); } catch {}
  }
}

// ── Auto-sync: resume most recent session from server ──────────
// Runs once at startup, after settings are synced. If the server has a
// session that this device doesn't have loaded, either auto-loads it
// (when the local session is empty and the server session is recent) or
// shows a non-blocking banner so the user can decide.
async function autoResumeMostRecentSession() {
  let remote;
  try {
    // Prefer the ward-private "current conversation" pointer (the one shared with
    // the Discord DM) so opening the web adopts the unified session — including
    // turns just sent on Discord. Fall back to the raw most-recent session when
    // unification is off or no pointer is set yet. The scoped pointer never
    // surfaces a villager DM / guild room (privacy).
    if (sessionUnifyOn()) {
      try {
        const ar = await fetch('/api/session/active');
        if (ar.ok) remote = await ar.json();
      } catch { /* fall through to the unscoped endpoint */ }
    }
    if (!remote?.sessionId) {
      const r = await fetch('/api/active-session');
      if (!r.ok) return;
      remote = await r.json();
    }
  } catch { return; }

  if (!remote?.sessionId) return;
  // Already loaded → nothing to do
  if (remote.sessionId === state.sessionId) return;

  const serverTs  = remote.updatedAt || remote.startedAt || '';
  const serverAge = serverTs ? Date.now() - new Date(serverTs).getTime() : Infinity;
  const TWO_DAYS  = 48 * 60 * 60 * 1000;
  const localIsEmpty = !state.messages.length;

  const showBanner = (msg) => {
    $('resume-banner-msg').textContent = msg;
    $('resume-banner').classList.remove('hidden');
    $('resume-banner-yes').onclick = async () => {
      $('resume-banner').classList.add('hidden');
      try { await loadSession(remote.sessionId); } catch { /* ignore */ }
    };
    $('resume-banner-dismiss').onclick = () => {
      $('resume-banner').classList.add('hidden');
    };
  };

  if (localIsEmpty) {
    if (serverAge <= TWO_DAYS) {
      // Silently resume — local is empty and server session is recent.
      // This is the primary "switch devices" flow.
      try { await loadSession(remote.sessionId); } catch { /* ignore */ }
    } else {
      // Server session is older than 48 h — show banner so the user knows it exists
      const mc  = remote.messageCount || 0;
      const ago = serverTs ? formatDuration(serverAge) : 'unknown time';
      showBanner(`An older session (${mc} messages, ${ago} ago) is on the server. Resume it?`);
    }
    return;
  }

  // Local has messages — only offer if server session is actually newer
  const localTs = state.lastMessage || state.sessionStartedAt || '';
  if (!serverTs || serverTs <= localTs) return;

  const mc = remote.messageCount || 0;
  showBanner(`A more recent session (${mc} message${mc !== 1 ? 's' : ''}) was found on the server. Resume it here?`);
}

// ── Saved connections ──────────────────────────────────────────
/**
 * If the user has an apiKey set but no saved connections (first run after
 * upgrade, or pre-feature setup), seed one connection from the current fields
 * so the "primary connection" abstraction has something to point at.
 */
function migrateLegacyConnection() {
  if (state.connections.length === 0 && connUsable({ provider: state.provider, apiKey: state.apiKey, baseUrl: state.baseUrl, model: state.model })) {
    const conn = {
      id:       generateId(),
      name:     'Primary',
      provider: state.provider,
      apiKey:   state.apiKey,
      baseUrl:  state.baseUrl,
      model:    state.model,
    };
    state.connections = [conn];
    state.primaryConnectionId = conn.id;
  }
  // If primaryConnectionId points to a missing connection, fall back to the first.
  if (state.primaryConnectionId && !state.connections.find(c => c.id === state.primaryConnectionId)) {
    state.primaryConnectionId = state.connections[0]?.id ?? null;
  }
  // Drop fallback ids that no longer exist or duplicate the primary.
  state.fallbackConnectionIds = (state.fallbackConnectionIds || [])
    .filter(id => state.connections.find(c => c.id === id))
    .filter(id => id !== state.primaryConnectionId);
  // Clear the Phylactery designation if it points at a missing connection.
  if (state.phylacteryConnectionId && !state.connections.find(c => c.id === state.phylacteryConnectionId)) {
    state.phylacteryConnectionId = null;
  }
}

function getPrimaryConnection() {
  return state.connections.find(c => c.id === state.primaryConnectionId) || null;
}

// The always-visible topbar chip showing which connection chat is on. Name is
// the label; provider/model rides in the tooltip. Falls back to the loose
// provider/model fields when no saved connection exists yet (first-run).
function renderActiveConnectionChip() {
  const label = $('active-connection-label');
  const chip  = $('active-connection-chip');
  if (!label || !chip) return;
  const conn = getPrimaryConnection();
  const name  = conn?.name || conn?.model || state.model || '';
  const model = conn?.model || state.model || '';
  const prov  = conn?.provider || state.provider || '';
  label.textContent = name || 'No connection';
  chip.title = name
    ? `Active connection: ${name}${model ? ` (${prov ? prov + ' / ' : ''}${model})` : ''} — click to change`
    : 'No connection set — click to configure';
  chip.classList.toggle('conn-chip-empty', !name);
}

/**
 * Returns the ordered list of usable connections for a request: primary first,
 * then each enabled fallback. Falls back to a synthetic connection built from
 * the live field values if no saved connections exist yet.
 */
function getConnectionSequence() {
  const seq = [];
  const primary = getPrimaryConnection();
  if (primary) {
    seq.push(primary);
  } else if (connUsable({ provider: state.provider, apiKey: state.apiKey, baseUrl: state.baseUrl, model: state.model })) {
    seq.push({
      id: '_live', name: 'Current fields',
      provider: state.provider, apiKey: state.apiKey, baseUrl: state.baseUrl, model: state.model,
    });
  }
  for (const id of state.fallbackConnectionIds) {
    if (id === state.primaryConnectionId) continue;
    const c = state.connections.find(x => x.id === id);
    if (c && c.provider && connUsable(c)) {
      seq.push(c);
    }
  }
  // Then every other saved connection, other providers first: a used-up plan or
  // an outage usually takes the whole provider. The server's twin for Discord,
  // calls and safety checks is fullConnectionChain (connection-chain.js).
  if (state.fallbackAnyConnection !== false && primary) {
    const rest = state.connections.filter(c => c && !seq.includes(c) && c.provider && connUsable(c));
    seq.push(...rest.filter(c => c.provider !== primary.provider), ...rest.filter(c => c.provider === primary.provider));
  }
  return seq;
}

/** Most recent apiKey saved against the given provider, or empty string. */
function findKeyForProvider(provider) {
  const remembered = state.providerApiKeys?.[provider];
  if (typeof remembered === 'string' && remembered.trim()) return remembered;
  for (let i = state.connections.length - 1; i >= 0; i--) {
    const c = state.connections[i];
    if (c.provider === provider && (c.apiKey ?? '').trim()) return c.apiKey;
  }
  return '';
}

function rememberProviderApiKey(provider, apiKey) {
  const p = typeof provider === 'string' ? provider.trim() : '';
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!p || !key) return;
  if (!state.providerApiKeys || typeof state.providerApiKeys !== 'object' || Array.isArray(state.providerApiKeys)) {
    state.providerApiKeys = {};
  }
  state.providerApiKeys[p] = key;
}

/** Push the current Connection-section fields into the primary connection. */
function syncFieldsToPrimaryConnection() {
  const conn = getPrimaryConnection();
  if (!conn) return;
  conn.provider = state.provider;
  conn.apiKey   = state.apiKey;
  conn.model    = state.model;
  conn.baseUrl  = state.baseUrl;
}

function saveNewConnection(name) {
  const trimmed = (name || '').trim();
  if (!trimmed) return null;
  if (!connUsable({ provider: state.provider, apiKey: state.apiKey, baseUrl: state.baseUrl, model: state.model })) return null;
  const conn = {
    id:       generateId(),
    name:     trimmed,
    provider: state.provider,
    apiKey:   state.apiKey,
    baseUrl:  state.baseUrl,
    model:    state.model,
  };
  state.connections.push(conn);
  if (!state.primaryConnectionId) state.primaryConnectionId = conn.id;
  saveSettings();
  renderConnectionsList();
  return conn;
}

function deleteConnection(id) {
  state.connections = state.connections.filter(c => c.id !== id);
  state.fallbackConnectionIds = state.fallbackConnectionIds.filter(x => x !== id);
  if (state.phylacteryConnectionId === id) state.phylacteryConnectionId = null;
  if (state.primaryConnectionId === id) {
    state.primaryConnectionId = state.connections[0]?.id ?? null;
    const newPrimary = getPrimaryConnection();
    if (newPrimary) {
      state.provider = newPrimary.provider;
      state.apiKey   = newPrimary.apiKey;
      state.model    = newPrimary.model;
      writeSettingsToUI();
    }
  }
  saveSettings();
  renderConnectionsList();
}

function renameConnection(id, name) {
  const conn = state.connections.find(c => c.id === id);
  if (!conn) return false;
  const trimmed = String(name ?? '').trim();
  if (!trimmed) return false;
  conn.name = trimmed.slice(0, 64);
  saveSettings();
  renderConnectionsList();
  return true;
}

function setPrimaryConnection(id) {
  const conn = state.connections.find(c => c.id === id);
  if (!conn) return;
  state.primaryConnectionId = id;
  state.fallbackConnectionIds = state.fallbackConnectionIds.filter(x => x !== id);
  state.provider = conn.provider;
  state.apiKey   = conn.apiKey;
  state.model    = conn.model;
  writeSettingsToUI();
  saveSettings();
  renderConnectionsList();
}

function toggleFallback(id, enabled) {
  if (id === state.primaryConnectionId) return;
  state.fallbackConnectionIds = state.fallbackConnectionIds.filter(x => x !== id);
  if (enabled) state.fallbackConnectionIds.push(id);
  saveSettings();
  renderConnectionsList();
}

/**
 * Designate (or clear) the connection whose API key Phylactery uses.
 * Single-select: setting this on one connection clears it from any
 * other. Setting it to the currently-designated id clears the
 * designation entirely (so the same toggle button works for both
 * directions). server.js compares old vs new on PUT /api/settings and
 * respawns Phylactery when this (or the pointed-at connection's key)
 * changes — so the user sees the new key take effect on the next
 * chat message, no restart required.
 */
function setPhylacteryConnection(id) {
  if (state.phylacteryConnectionId === id) {
    state.phylacteryConnectionId = null;
  } else {
    state.phylacteryConnectionId = id;
  }
  saveSettings();
  renderConnectionsList();
}

function moveFallback(id, delta) {
  const arr = [...state.fallbackConnectionIds];
  const idx = arr.indexOf(id);
  if (idx < 0) return;
  const newIdx = Math.max(0, Math.min(arr.length - 1, idx + delta));
  if (newIdx === idx) return;
  arr.splice(idx, 1);
  arr.splice(newIdx, 0, id);
  state.fallbackConnectionIds = arr;
  saveSettings();
  renderConnectionsList();
}

function renderConnectionsList() {
  // Keep the always-visible topbar chip in sync on every connection change
  // (add/remove/rename/set-primary all route through here). Runs even when the
  // Connections modal itself isn't mounted.
  renderActiveConnectionChip();
  // The per-feature pickers list the saved connections, so a new one shows up
  // in them right away.
  renderFeatureConnectionRows();
  const ul = $('connections-list');
  if (!ul) return;
  ul.innerHTML = '';
  for (const conn of state.connections) {
    const isPrimary  = conn.id === state.primaryConnectionId;
    const fbIdx      = state.fallbackConnectionIds.indexOf(conn.id);
    const isFallback = fbIdx >= 0 && !isPrimary;
    const isEntityCore = conn.id === state.phylacteryConnectionId;

    const li = document.createElement('li');
    li.className = 'connection-item' + (isPrimary ? ' is-primary' : '');

    // Role column: Primary radio + Fallback checkbox
    const role = document.createElement('div');
    role.className = 'conn-role';
    const radioId = `conn-primary-${conn.id}`;
    role.innerHTML =
      `<input type="radio" name="primary-conn" id="${radioId}" ${isPrimary ? 'checked' : ''}>` +
      `<label for="${radioId}" title="Use as primary connection">Primary</label>`;
    role.querySelector('input').addEventListener('change', () => setPrimaryConnection(conn.id));

    // Info column
    const info = document.createElement('div');
    info.className = 'conn-info';
    const primaryBadge   = isPrimary    ? '<span class="conn-badge">primary</span>' : '';
    const fallbackBadge  = (!isPrimary && isFallback) ? `<span class="conn-badge fb">fallback #${fbIdx + 1}</span>` : '';
    const entityBadge    = isEntityCore ? '<span class="conn-badge ec">Phylactery</span>' : '';
    info.innerHTML =
      `<div class="conn-name">${esc(conn.name)}${primaryBadge}${fallbackBadge}${entityBadge}</div>` +
      `<div class="conn-meta">${esc(conn.provider)} / ${esc(conn.model || '—')}</div>`;

    // Vision capability tri-state (spec §3.1): the ward's explicit word, or
    // Auto (the first image sent settles it). Stored on the connection object,
    // which already syncs. Model names don't reliably encode modality, so this
    // is how the ward can pin it when they know.
    const visRow = document.createElement('div');
    visRow.className = 'conn-vision';
    const vcur = conn.visionCapable === 'yes' || conn.visionCapable === 'no' ? conn.visionCapable : 'auto';
    const vId = `conn-vision-${conn.id}`;
    visRow.innerHTML =
      `<label for="${vId}">Can see images?</label>` +
      `<select id="${vId}" class="ke-select">` +
      `<option value="auto"${vcur === 'auto' ? ' selected' : ''}>Auto</option>` +
      `<option value="yes"${vcur === 'yes' ? ' selected' : ''}>Yes</option>` +
      `<option value="no"${vcur === 'no' ? ' selected' : ''}>No</option>` +
      `</select>`;
    visRow.querySelector('select').addEventListener('change', (e) => {
      const c = state.connections.find(x => x.id === conn.id);
      if (c) { c.visionCapable = e.target.value; saveSettings(); }
    });
    info.appendChild(visRow);

    // Video capability tri-state — its own axis, because far fewer models take a
    // live video part than take images, and a wrong Auto attempt ships megabytes
    // before the provider rejects it. Auto only says yes for families we know
    // (Gemini, Qwen-VL, GLM-V/flash, explicit -video); NanoGPT proxies a huge
    // model space no heuristic can cover, so this is how the ward pins any
    // video-capable connection they've confirmed (GLM 5.3 Flash, a NanoGPT video
    // model, …). Stored on the connection, which already syncs.
    const vidRow = document.createElement('div');
    vidRow.className = 'conn-vision';
    const dcur = conn.videoCapable === 'yes' || conn.videoCapable === 'no' ? conn.videoCapable : 'auto';
    const dId = `conn-video-${conn.id}`;
    vidRow.innerHTML =
      `<label for="${dId}">Can watch video?</label>` +
      `<select id="${dId}" class="ke-select">` +
      `<option value="auto"${dcur === 'auto' ? ' selected' : ''}>Auto</option>` +
      `<option value="yes"${dcur === 'yes' ? ' selected' : ''}>Yes</option>` +
      `<option value="no"${dcur === 'no' ? ' selected' : ''}>No</option>` +
      `</select>`;
    vidRow.querySelector('select').addEventListener('change', (e) => {
      const c = state.connections.find(x => x.id === conn.id);
      if (c) { c.videoCapable = e.target.value; saveSettings(); }
    });
    info.appendChild(vidRow);

    // Reasoning effort (always-on-thinking models like GLM-5.3). Default = the
    // app's sensible choice (low for z.ai reasoning models, nothing sent
    // elsewhere); Low/High/Max override it; Off never sends it. Stored on the
    // connection, which already syncs. Set this to Low on a GLM-5.3 connection
    // if replies come back as raw "thinking" — 5.3 reasons at max by default.
    const reRow = document.createElement('div');
    reRow.className = 'conn-vision';   // reuse the same compact row styling
    const rcur = ['low', 'high', 'max', 'off'].includes(conn.reasoningEffort) ? conn.reasoningEffort : '';
    const rId = `conn-effort-${conn.id}`;
    reRow.innerHTML =
      `<label for="${rId}">Reasoning effort</label>` +
      `<select id="${rId}" class="ke-select">` +
      `<option value=""${rcur === ''    ? ' selected' : ''}>Default</option>` +
      `<option value="low"${rcur === 'low'  ? ' selected' : ''}>Low</option>` +
      `<option value="high"${rcur === 'high' ? ' selected' : ''}>High</option>` +
      `<option value="max"${rcur === 'max'  ? ' selected' : ''}>Max</option>` +
      `<option value="off"${rcur === 'off'  ? ' selected' : ''}>Off</option>` +
      `</select>`;
    reRow.querySelector('select').addEventListener('change', (e) => {
      const c = state.connections.find(x => x.id === conn.id);
      if (c) {
        if (e.target.value) c.reasoningEffort = e.target.value;
        else delete c.reasoningEffort;   // Default = unset
        saveSettings();
      }
    });
    info.appendChild(reRow);

    // Actions column
    const actions = document.createElement('div');
    actions.className = 'conn-actions';

    const renameRow = document.createElement('div');
    renameRow.className = 'conn-rename-row hidden';
    const renameInput = document.createElement('input');
    renameInput.type = 'text';
    renameInput.className = 'conn-rename-input';
    renameInput.maxLength = 64;
    renameInput.value = conn.name || '';
    renameInput.setAttribute('aria-label', `New name for connection "${conn.name}"`);
    const renameSaveBtn = document.createElement('button');
    renameSaveBtn.type = 'button';
    renameSaveBtn.textContent = 'Save';
    renameSaveBtn.className = 'conn-rename-save';
    const renameCancelBtn = document.createElement('button');
    renameCancelBtn.type = 'button';
    renameCancelBtn.textContent = 'Cancel';
    renameCancelBtn.className = 'conn-rename-cancel';
    renameRow.appendChild(renameInput);
    renameRow.appendChild(renameSaveBtn);
    renameRow.appendChild(renameCancelBtn);
    info.appendChild(renameRow);

    // a11y note: each action button gets both `title` (sighted hover
    // tooltip) and `aria-label` (screen-reader announcement) because
    // the visible textContent is a symbol (✓ / + / ▲ / ▼ / ✕) that
    // doesn't announce meaningfully on its own. Toggle buttons use
    // aria-pressed so assistive tech can convey on/off state.
    const fbBtn = document.createElement('button');
    fbBtn.type = 'button';
    fbBtn.className = 'conn-btn conn-fallback-btn';
    fbBtn.textContent = isFallback ? '✓ fallback' : '+ fallback';
    fbBtn.title = isPrimary ? 'Primary connection cannot also be a fallback' : 'Toggle fallback';
    fbBtn.setAttribute('aria-label', `${isFallback ? 'Remove' : 'Add'} "${conn.name}" as fallback`);
    fbBtn.setAttribute('aria-pressed', isFallback ? 'true' : 'false');
    fbBtn.disabled = isPrimary;
    fbBtn.addEventListener('click', () => toggleFallback(conn.id, !isFallback));
    actions.appendChild(fbBtn);

    // Phylactery designation: single-select across all connections. Tells
    // the server which API key to pass to the Phylactery child process
    // via PHYLACTERY_LLM_API_KEY (and ZAI_API_KEY for z.ai providers).
    // Independent of primary/fallback — you can point Phylactery at any
    // connection regardless of how the chat path uses it.
    const ecBtn = document.createElement('button');
    ecBtn.type = 'button';
    ecBtn.className = 'conn-btn conn-phylactery-btn';
    ecBtn.textContent = isEntityCore ? '✓ Phylactery' : '+ Phylactery';
    ecBtn.title = isEntityCore
      ? 'Currently the API key source for Phylactery (click to clear)'
      : "Use this connection's API key for Phylactery";
    ecBtn.setAttribute('aria-label', isEntityCore
      ? `Clear Phylactery API-key designation from "${conn.name}"`
      : `Use "${conn.name}" as Phylactery API-key source`);
    ecBtn.setAttribute('aria-pressed', isEntityCore ? 'true' : 'false');
    ecBtn.addEventListener('click', () => setPhylacteryConnection(conn.id));
    actions.appendChild(ecBtn);

    if (isFallback) {
      const upBtn = document.createElement('button');
      upBtn.type = 'button'; upBtn.textContent = '▲';
      upBtn.className = 'conn-btn conn-order-btn';
      upBtn.title = 'Try earlier in fallback order';
      upBtn.setAttribute('aria-label', `Move "${conn.name}" earlier in fallback order`);
      upBtn.disabled = fbIdx === 0;
      upBtn.addEventListener('click', () => moveFallback(conn.id, -1));
      const dnBtn = document.createElement('button');
      dnBtn.type = 'button'; dnBtn.textContent = '▼';
      dnBtn.className = 'conn-btn conn-order-btn';
      dnBtn.title = 'Try later in fallback order';
      dnBtn.setAttribute('aria-label', `Move "${conn.name}" later in fallback order`);
      dnBtn.disabled = fbIdx === state.fallbackConnectionIds.length - 1;
      dnBtn.addEventListener('click', () => moveFallback(conn.id, +1));
      actions.appendChild(upBtn);
      actions.appendChild(dnBtn);
    }

    const renameBtn = document.createElement('button');
    renameBtn.type = 'button'; renameBtn.textContent = 'Rename';
    renameBtn.className = 'conn-btn conn-rename-btn';
    renameBtn.title = 'Rename connection';
    renameBtn.setAttribute('aria-label', `Rename connection "${conn.name}"`);
    renameBtn.addEventListener('click', () => {
      renameInput.value = conn.name || '';
      renameRow.classList.remove('hidden');
      renameInput.focus();
      renameInput.select();
    });
    actions.appendChild(renameBtn);

    const delBtn = document.createElement('button');
    delBtn.type = 'button'; delBtn.textContent = 'Delete';
    delBtn.className = 'conn-btn conn-delete-btn';
    delBtn.title = 'Delete connection';
    delBtn.setAttribute('aria-label', `Delete connection "${conn.name}"`);
    delBtn.addEventListener('click', () => {
      if (confirm(`Delete connection "${conn.name}"?`)) deleteConnection(conn.id);
    });
    actions.appendChild(delBtn);

    const commitRename = () => {
      const ok = renameConnection(conn.id, renameInput.value);
      if (!ok) {
        alert('Connection name cannot be empty.');
        renameInput.focus();
      }
    };
    renameSaveBtn.addEventListener('click', commitRename);
    renameCancelBtn.addEventListener('click', () => {
      renameRow.classList.add('hidden');
      renameInput.value = conn.name || '';
    });
    renameInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        commitRename();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        renameRow.classList.add('hidden');
        renameInput.value = conn.name || '';
      }
    });

    li.appendChild(role);
    li.appendChild(info);
    li.appendChild(actions);
    ul.appendChild(li);
  }
}

// Fire-and-forget — writes the current session to disk via the server.
// localStorage is the primary store; this is for persistence & log browsing.
async function saveToServer() {
  if (!state.sessionId) return;
  try {
    await fetch('/api/log', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sessionId:  state.sessionId,
        startedAt:  state.sessionStartedAt,
        endedAt:    state.sessionEndedAt,
        provider:   state.provider,
        model:      state.model,
        messages:   state.messages,
      }),
    });
  } catch { /* non-critical */ }
}

// ── Live session sync (composer-safe) ────────────────────────────────
// The ward's web chat and their Discord DM are ONE session (auto-unify). This
// poller pulls in turns that arrived on the OTHER surface and APPENDS them.
//
// ⚠️ HARD INVARIANT: it NEVER re-renders or touches the composer — it does not
// read, write, focus, or clear #user-input, and does not rebuild the input area.
// It only appends bubbles to #messages (or, for a rare tool-carrying turn,
// re-renders the message LIST — still never the composer). So typing, the caret,
// and text selection in the input are never disturbed.
const SESSION_POLL_MS = 3000;
let _sessionPollTimer = null;

function sessionUnifyOn() { return state.sessionUnifyEnabled !== false; }

function isNearBottom() {
  const s = $('messages-scroller');
  if (!s) return true;
  return s.scrollHeight - s.scrollTop - s.clientHeight < 80;
}

// Claim the current session as the ward's active private conversation, so their
// next Discord DM continues THIS one. Gated on the unify toggle; fire-and-forget.
async function claimActiveSession(sessionId) {
  if (!sessionUnifyOn() || !sessionId) return;
  try {
    await fetch('/api/session/active', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId }),
    });
  } catch { /* non-critical */ }
}

// A fresh conversation started elsewhere (`!new` or the 6-hour rotation on
// Discord, another page's Clear chat) moves the shared pointer. The page
// follows it, or its next send would claim the old conversation back
// (pass 3). Checked every few polls; only ever moves forward to a newer one.
let _pointerPollCount = 0;
// Does the shared pointer name a different conversation that started after
// this page's one? Only ever forward: two pages on different conversations
// must not pull each other back and forth. Pure (tested).
function pointerIsNewer(active, sessionId, sessionStartedAt) {
  if (!active?.sessionId || active.sessionId === sessionId) return false;
  const theirs = Date.parse(active.startedAt || '');
  const ours = Date.parse(sessionStartedAt || '');
  return Number.isFinite(theirs) && !(Number.isFinite(ours) && theirs <= ours);
}

async function followMovedPointer() {
  if (!sessionUnifyOn() || _turnInFlight) return false;
  let active;
  try {
    const r = await fetch('/api/session/active');
    if (!r.ok) return false;
    active = await r.json();
  } catch { return false; }
  if (!pointerIsNewer(active, state.sessionId, state.sessionStartedAt)) return false;
  try { await loadSession(active.sessionId); } catch { return false; }
  showSessionToast('A fresh conversation started (from Discord or another window), so this page switched to it.');
  return true;
}

async function pollSessionDelta() {
  // Guards: a session must be open, the tab visible, and NOT mid-send/stream
  // (the typing indicator is the in-flight signal). id-dedupe below is the belt.
  if (!state.sessionId) return;
  if (document.hidden) return;
  if (++_pointerPollCount % 5 === 0 && await followMovedPointer()) return;
  // The server records a turn as it runs (turn-record.js), so mid-turn its log
  // holds rounds this page commits itself when the turn lands. The typing
  // indicator hides once the reply starts streaming, so it can't be the guard.
  if (_turnInFlight) return;
  const typing = $('typing-indicator');
  if (typing && !typing.classList.contains('hidden')) return;

  let data;
  try {
    const r = await fetch(`/api/logs/${encodeURIComponent(state.sessionId)}?afterCount=${state.messages.length}`);
    if (!r.ok) return;
    data = await r.json();
  } catch { return; }
  const incoming = Array.isArray(data?.newMessages) ? data.newMessages : [];
  if (!incoming.length) return;

  const known = new Set(state.messages.map(m => m.id).filter(Boolean));
  // Proactive turns (server-appended reminders / reach-outs / triage — id prefix
  // `outbox:`) are owned by the outbox-injection path (fetchOutbox → it renders
  // them with the ping + ack). Skipping them here is what stops the same message
  // showing twice on web now that the server also records it in the session log.
  const fresh = incoming.filter(m =>
    !(m.id && known.has(m.id)) &&
    !(typeof m.id === 'string' && m.id.startsWith('outbox:')));
  if (!fresh.length) return;

  const atBottom = isNearBottom();
  const startIdx = state.messages.length;
  for (const m of fresh) state.messages.push(m);

  // Plain turns append in place; a rare tool-carrying turn needs the tool-block
  // layout, so re-render the message LIST (still never the composer).
  const needsFull = fresh.some(m => m.role === 'tool' || (Array.isArray(m.tool_calls) && m.tool_calls.length));
  if (needsFull) {
    renderAllMessages();
  } else {
    fresh.forEach((m, k) => appendMessageEl(m, startIdx + k));
    if (atBottom) scrollToBottom();
  }
  // The appended turns are already ON the server (that's where they came from),
  // so persist to localStorage only — no server POST, no write-back loop.
  try { localStorage.setItem('pf_history', JSON.stringify(state.messages)); } catch { /* ignore */ }
  refreshTopicGutter();
}

function startSessionPoller() {
  if (_sessionPollTimer) return;
  _sessionPollTimer = setInterval(() => { pollSessionDelta(); }, SESSION_POLL_MS);
}

// ── Macro substitution ──────────────────────────────────────────
/**
 * Format a millisecond duration as a compact human string: "47s", "5m",
 * "2h 14m", "3d 4h", or "just now" when under a minute.
 */
function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return 'unknown';
  if (ms < 60_000) return ms < 5_000 ? 'just now' : `${Math.floor(ms / 1000)}s`;
  const min  = Math.floor(ms / 60_000);
  const hour = Math.floor(min / 60);
  const day  = Math.floor(hour / 24);
  if (day  >= 1) return `${day}d ${hour % 24}h`;
  if (hour >= 1) return `${hour}h ${min % 60}m`;
  return `${min}m`;
}

/**
 * Milliseconds between the timestamps of the two most recent USER messages
 * in `state.messages`. Returns null when fewer than two timestamped user
 * messages exist.
 *
 * This is intentionally history-only — no synthesized `Date.now()` — so the
 * macro is detecting "user returned after a long absence" by comparing the
 * timestamps of two messages that are both actually in the saved chat
 * history. Every message is dated and timestamped on send, so once the new
 * user turn lands the gap surfaces on the next prompt build.
 *
 * Stays inside `state.messages`, so it can't accidentally cross a session
 * boundary the way the legacy module-level `elapsedTime` field can after a
 * state restore.
 */
// Set by buildApiMessages while it's running so {{elapsedTime}} can
// see the user message that's about to be sent — that message isn't
// in state.messages yet (it's saved right after the request is built),
// and without this the macro would compare the two prior user messages
// and miss "user just returned after being away."
let _pendingUserMsgTimestamp = null;
// The live turn's image attachments (vision), carried into the new user turn
// built by _buildApiMessagesInner. Cleared in buildApiMessages' finally.
let _pendingAttachments = null;
// A stored message left out of the history being built (buildApiMessages'
// excludeId: the message a retry sends again). Cleared in its finally.
let _excludeHistoryId = null;
// Set when the server reports the tool-round budget ran out mid-reach
// (_roundCapHit) — after the reply lands we offer a one-click "Go on".
let _roundCapHitThisTurn = false;
// The app note for a reply that claimed an action no tool backed (claimed-actions.js).
let _unbackedClaimNoteThisTurn = null;
// Set when the conversation got too big for the model and rolled over to a
// fresh one (pass 3b): { sessionId, startedAt, messages, resend, failed }.
let _rolloverThisTurn = null;
// Who is speaking this turn: null = my human, else a listed other speaker
// (web-speakers, 0.14.87). Set when a message is sent, from the picker.
let _turnSpeaker = null;
let _speakButtonsBeforeTurn = -1;

function elapsedBetweenUserMessages() {
  const stamps = [];
  if (_pendingUserMsgTimestamp) {
    const t = new Date(_pendingUserMsgTimestamp).getTime();
    if (Number.isFinite(t)) stamps.push(t);
  }
  for (let i = state.messages.length - 1; i >= 0 && stamps.length < 2; i--) {
    const m = state.messages[i];
    if (m?.role === 'user' && m.timestamp) {
      const t = new Date(m.timestamp).getTime();
      if (Number.isFinite(t)) stamps.push(t);
    }
  }
  if (stamps.length < 2) return null;
  return stamps[0] - stamps[1];
}

/**
 * Milliseconds since the most recent prior session ended, based on
 * `state.previousSessionEndedAt` (maintained on session-boundary events
 * and refreshed from /api/logs when the cache is missing).
 */
function timeSinceLastSessionEnded() {
  if (!state.previousSessionEndedAt) return null;
  const t = new Date(state.previousSessionEndedAt).getTime();
  if (!Number.isFinite(t)) return null;
  return Date.now() - t;
}

/**
 * Refresh `state.previousSessionEndedAt` from the server's session list,
 * picking the most recent `endedAt` among logs that aren't the current
 * session. Used on cold start and when loading a different historical
 * session — both cases where localStorage may not reflect what the
 * server knows.
 */
async function refreshPreviousSessionEndedAt() {
  try {
    const res = await fetch('/api/logs');
    if (!res.ok) return;
    const list = await res.json();
    let latest = null;
    for (const s of list) {
      if (!s?.endedAt) continue;
      if (s.sessionId === state.sessionId) continue;
      const t = new Date(s.endedAt).getTime();
      if (!Number.isFinite(t)) continue;
      if (latest === null || t > new Date(latest).getTime()) latest = s.endedAt;
    }
    if (latest && latest !== state.previousSessionEndedAt) {
      state.previousSessionEndedAt = latest;
      saveSettings();
    }
  } catch { /* best-effort cache refresh */ }
}

/**
 * Replace prompt macros with their current values:
 *   {{user}}                — configured user display name
 *   {{char}}                — configured AI display name
 *   {{elapsedTime}}         — duration between the last two user messages
 *   {{timeSinceLastSession}} — duration since the previous session ended
 */
function applyNameVars(text) {
  return text
    .replace(/\{\{user\}\}/gi, state.userName || 'my human')
    .replace(/\{\{char\}\}/gi, state.charName || 'the Familiar')
    .replace(/\{\{elapsedTime\}\}/gi, () => {
      const ms = elapsedBetweenUserMessages();
      return ms !== null ? formatDuration(ms) : 'no prior user message';
    })
    .replace(/\{\{timeSinceLastSession\}\}/gi, () => {
      const ms = timeSinceLastSessionEnded();
      return ms !== null ? formatDuration(ms) : 'no prior session';
    })
    // Live-settings macros for tome content (the self-documenting manual tome).
    // ⚠️ PARITY: the names + on/off logic mirror TOME_MACROS in tome-macros.js
    // (server); keep the two in sync — a test pins the shared name set.
    .replace(/\{\{\s*visionActive\s*\}\}/gi,    () => (state.visionEnabled    !== false ? 'on' : 'off'))
    .replace(/\{\{\s*videoActive\s*\}\}/gi,     () => (state.videoEnabled     !== false ? 'on' : 'off'))
    .replace(/\{\{\s*voiceActive\s*\}\}/gi,     () => (state.voiceEnabled     === true  ? 'on' : 'off'))
    .replace(/\{\{\s*discordActive\s*\}\}/gi,   () => (state.discordEnabled   === true  ? 'on' : 'off'))
    .replace(/\{\{\s*ponderingActive\s*\}\}/gi, () => (state.ponderingEnabled !== false ? 'on' : 'off'))
    .replace(/\{\{\s*warmthActive\s*\}\}/gi,    () => (state.warmthEnabled    !== false ? 'on' : 'off'))
    .replace(/\{\{\s*noticingActive\s*\}\}/gi,  () => (state.noticingEnabled  !== false ? 'on' : 'off'))
    .replace(/\{\{\s*trackersActive\s*\}\}/gi,  () => (state.trackersEnabled  !== false ? 'on' : 'off'))
    .replace(/\{\{\s*calendarActive\s*\}\}/gi,  () => (state.gcalEnabled      === true  ? 'on' : 'off'))
    .replace(/\{\{\s*browserActive\s*\}\}/gi,   () => (state.browseEnabled    === true  ? 'on' : 'off'))
    .replace(/\{\{\s*charName\s*\}\}/gi,         () => (state.charName || 'the Familiar'))
    .replace(/\{\{\s*userName\s*\}\}/gi,         () => (state.userName || 'my human'))
    .replace(/\{\{\s*activeModel\s*\}\}/gi,      () => {
      const c = (state.connections || []).find(x => x.id === state.primaryConnectionId);
      return c?.name || c?.model || 'not set';
    })
    .replace(/\{\{\s*scanDepth\s*\}\}/gi,        () => String(state.tomeScanDepth ?? 4));
}

// ── Message building ─────────────────────────────────────────────
/**
 * Sanitises a state message for the upstream API:
 * strips client-only fields (timestamp, _toolName) and ensures
 * the shape is correct for each role.
 */
// Pretty-print a message timestamp as a tag for prepending to LLM-
// visible content. Uses 24h local time and uncommon bracket chars
// (⫸ U+2AF8 / ⫷ U+2AF7) so the LLM is unlikely to spontaneously
// generate them — the previous "[HH:MM]" format was common enough in
// natural text that the model started mimicking it back into its
// own responses, which then accumulated turn-over-turn when
// toApiMessage re-stamped the content.
//
// The tag is ONLY ever attached to the temporary message objects
// built for the upstream API call; state.messages keeps clean
// content. Any tag the model echoes back into its response (rare,
// given the chars) is stripped both at UI render and BEFORE the
// next turn's re-stamp, so accumulation can't compound.
const TS_OPEN  = '⫸';
const TS_CLOSE = '⫷';

function fmtMsgTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  return `${TS_OPEN}${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}${TS_CLOSE}`;
}

// Global strip for the new bracket format. Matches anywhere in the
// content, not just leading — the rolling-accumulation bug one
// Familiar instance surfaced put multiple snippets at the head, but the LLM could in
// principle echo them mid-prose too.
const TIMESTAMP_RE_NEW = new RegExp(`${TS_OPEN}\\d{1,2}:\\d{2}${TS_CLOSE}\\s*`, 'g');

// Legacy [HH:MM] support — old chat history (from before this commit)
// has square-bracket stamps the model echoed into its responses,
// often piled at the leading edge. We strip them iteratively from
// the START of content only, never globally, so a user message that
// legitimately writes "see you at [3:30]" mid-sentence isn't mangled.
const TIMESTAMP_RE_LEGACY = /^\s*\[\d{1,2}:\d{2}\]\s*/;

function stripDisplayTimestamps(content) {
  if (typeof content !== 'string') return content;
  let out = content.replace(TIMESTAMP_RE_NEW, '');
  while (TIMESTAMP_RE_LEGACY.test(out)) out = out.replace(TIMESTAMP_RE_LEGACY, '');
  return out;
}

function stampContent(content, ts) {
  if (typeof content !== 'string' || !content) return content;
  // STRIP first, THEN re-stamp. The authoritative source of the
  // timestamp the LLM should see is the message's `timestamp` field
  // (set when the turn landed); any tag already in the content
  // string is an echoed artifact from a previous turn, redundant at
  // best and accumulation-causing at worst. Cleaning before
  // re-stamping guarantees exactly one canonical tag per message,
  // derived from the canonical source, no compounding across turns.
  const cleaned = stripDisplayTimestamps(content);
  const tag = fmtMsgTime(ts);
  return tag ? `${tag} ${cleaned}` : cleaned;
}

function toApiMessage({ role, content, tool_calls, tool_call_id, timestamp, attachments, speaker, kind }) {
  if (role === 'tool')      return { role, tool_call_id, content };
  // An app note goes to the model as the plain fact it is, unstamped
  // ("[App note: that turn was cut off …]", turn-record.js).
  if (kind === 'app-note')  return { role: 'system', content };
  // Each historical user/assistant message carries its own timestamp
  // in state.messages — prepended to the API-bound content here (NOT
  // to the stored state) so the Familiar perceives WHEN each turn
  // happened across the whole conversation, not just the current one.
  const stamped = stampContent(content, timestamp);
  // Media references ride BESIDE content as an optional sibling field (spec
  // §1) — never inside the string. The server-side materializer is the only
  // seam that turns them into provider image parts; stampContent above still
  // only ever sees the string, so timestamp hygiene is untouched.
  const atts = Array.isArray(attachments) && attachments.length ? { attachments } : {};
  if (tool_calls)           return { role, content: stamped ?? null, tool_calls, ...atts };
  // A listed other speaker's turn says so; the server labels it "[Name]: …".
  return { role, content: stamped, ...atts, ...(role === 'user' && speaker ? { speaker } : {}) };
}

// A tool-scaffolding message — a `role:'tool'` result, or the assistant carrier
// that holds the tool_calls for a round. Both are turn-internal plumbing: they
// exist to produce ONE visible reply, so summarization, export, and the manual
// memorize viewer all skip them and keep only the human-visible turns. This is
// the single home for that predicate — it was copy-pasted at five sites, each
// re-deciding "is this plumbing?" (two of them slightly wrong: they skipped an
// assistant turn with an EMPTY tool_calls array, which is really just a normal
// reply; that shape doesn't occur in our message flow today, so unifying on the
// `.length` form is a latent-bug fix, not a behavior change).
function isToolPlumbing(msg) {
  if (!msg) return false;
  if (msg.role === 'tool') return true;
  // An app note ("that turn was cut off", turn-record.js) isn't conversation
  // either: it renders as a muted line, and summaries/exports/memorize skip it.
  if (msg.kind === 'app-note') return true;
  return msg.role === 'assistant'
    && Array.isArray(msg.tool_calls)
    && msg.tool_calls.length > 0;
}

// Gather the human-visible messages in [startIndex, endIndex] (inclusive) from
// a messages array, dropping tool plumbing (isToolPlumbing) and any missing
// slots. The three topic-summary range-gather loops all built this identically.
function collectSummarizableRange(messages, startIndex, endIndex) {
  const out = [];
  for (let i = startIndex; i <= endIndex; i++) {
    const m = messages[i];
    if (!m || isToolPlumbing(m)) continue;
    out.push(m);
  }
  return out;
}

/**
 * Builds the messages array sent to the API.
 * Does NOT mutate state.messages — that happens only after a
 * successful response, preserving the clean history.
 *
 * Structure:
 *   [system: systemPrompt + characterProfile + userProfile]
 *   [...state.messages]          ← clean conversation history
 *   [user: userInput]            ← new turn
 *   [user: postHistoryPrompt]    ← optional, injected last
 */
// `excludeId`: a stored message to leave out of the history, because it's the
// one being sent (a message tried again as its own turn, retryTurn).
function buildApiMessages(userInput, pendingUserMsgTimestamp = null, pendingAttachments = null, { excludeId = null } = {}) {
  _pendingUserMsgTimestamp = pendingUserMsgTimestamp;
  _pendingAttachments = Array.isArray(pendingAttachments) && pendingAttachments.length ? pendingAttachments : null;
  _excludeHistoryId = excludeId;
  try {
  return _buildApiMessagesInner(userInput);
  } finally {
  _pendingUserMsgTimestamp = null;
  _pendingAttachments = null;
  _excludeHistoryId = null;
  }
}

function _buildApiMessagesInner(userInput) {
  const msgs = [];
  // Provenance for the prompt inspector. Each entry is { source, text }
  // where source is one of: lore-sys-top, system-prompt, lore-before-char,
  // character-profile, lore-after-char, user-profile, lore-sys-bottom.
  const systemSegments = [];
  // History splices for at-depth lore: { index, content } where index is
  // the position in the final `msgs` array (after any system message).
  const atDepthInjections = [];

  // ── Lorebook entries ─────────────────────────────────────────
  // The server places tome lore on every turn (room-lore.js; cache-stable
  // prompts, pass 1): it gates a shared room's lore by content, keeps stable
  // entries in the system message and the rest in the per-turn section, and
  // keeps sticky/cooldown timers per conversation. The page assembles none.
  const lore = { sys_top: [], before_char: [], after_char: [], sys_bottom: [], at_depth: [] };
  const joinLore = (entries) =>
    entries.map(e => applyNameVars(e.content.trim())).filter(Boolean).join('\n\n---\n\n');
  const pushSeg = (source, text) => {
    const t = text?.trim();
    if (t) systemSegments.push({ source, text: t });
  };

  // ── System message ────────────────────────────────────────────
  if (lore.sys_top.length)         pushSeg('lore-sys-top',     joinLore(lore.sys_top));
  if (state.systemPrompt.trim())   pushSeg('system-prompt',    applyNameVars(state.systemPrompt.trim()));
  if (lore.before_char.length)     pushSeg('lore-before-char', joinLore(lore.before_char));
  if (state.characterProfile.trim()) pushSeg('character-profile', '[Character Profile]\n' + applyNameVars(state.characterProfile.trim()));
  if (lore.after_char.length)      pushSeg('lore-after-char',  joinLore(lore.after_char));
  if (state.userProfile.trim())    pushSeg('user-profile',     '[Human Profile]\n' + applyNameVars(state.userProfile.trim()));
  if (lore.sys_bottom.length)      pushSeg('lore-sys-bottom',  joinLore(lore.sys_bottom));

  if (systemSegments.length)
    msgs.push({ role: 'system', content: systemSegments.map(s => s.text).join('\n\n---\n\n') });

  // ── History + position-4 (@depth) injections ─────────────────
  // Clone history as clean API messages so we can splice into it
  const histMsgs = state.messages.filter(m => !(_excludeHistoryId && m.id === _excludeHistoryId)).map(toApiMessage);

  // Sort at_depth entries deepest-first so splice positions stay consistent
  const atDepthSorted = [...lore.at_depth].sort((a, b) => (b.depth ?? 4) - (a.depth ?? 4));
  const roleNames = ['system', 'user', 'assistant'];
  const atDepthInsertedAt = []; // track splice positions within histMsgs
  for (const entry of atDepthSorted) {
    const d    = Math.max(0, entry.depth ?? 4);
    const role = roleNames[entry.role ?? 0] ?? 'system';
    const idx  = Math.max(0, histMsgs.length - d);
    histMsgs.splice(idx, 0, { role, content: applyNameVars(entry.content.trim()) });
    atDepthInsertedAt.push(idx);
  }

  const histStartIdx = msgs.length;
  msgs.push(...histMsgs);
  for (const localIdx of atDepthInsertedAt) {
    atDepthInjections.push({ indexInFinal: histStartIdx + localIdx });
  }

  // ── New user turn ─────────────────────────────────────────────
  // Stamp the live turn with the pending timestamp the chat handler
  // captured at send time (also used by the elapsedTime macro), so
  // it's marked the same way as history. The stamp lives only on
  // this temporary API message — state.messages keeps clean content.
  msgs.push({
    role: 'user',
    content: stampContent(userInput, _pendingUserMsgTimestamp),
    ...(_pendingAttachments ? { attachments: _pendingAttachments } : {}),
    ...(_turnSpeaker ? { speaker: _turnSpeaker } : {}),
  });

  // ── Post-history prompt ───────────────────────────────────────
  // Role is user-configurable (default 'system'). The chat path always
  // sends an explicit `userMessage` field, so the server-side "last
  // role:'user'" fallback never picks this up regardless of role chosen.
  if (state.postHistoryPrompt.trim()) {
    const phr = ['system', 'user', 'assistant'].includes(state.postHistoryRole)
      ? state.postHistoryRole : 'system';
    msgs.push({ role: phr, content: applyNameVars(state.postHistoryPrompt.trim()) });
  }

  lastBuildSegments = { systemSegments, atDepthInjections };
  return msgs;
}

// ── Markdown rendering ───────────────────────────────────────────
// A complete HTML escaper — the five characters that carry meaning in HTML
// markup. `'` is included so a value placed in a SINGLE-quoted attribute can't
// break out either (today every attribute here is double-quoted, so it's
// belt-and-suspenders; a proper escaper covers both quote styles so a future
// single-quoted attribute is safe by default). Used only to build HTML strings
// (never .textContent), so the entities are decoded back on parse — a value
// round-trips unchanged through an input/textarea in every browser.
function esc(str) {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Lightweight markdown → HTML.
 * Handles: fenced code blocks, inline code, bold, italic,
 *          ATX headings (# ## ###), unordered lists, ordered
 *          lists, paragraphs, line breaks.
 * Code blocks are isolated first so their contents aren't
 * processed by other rules.
 */
function renderMarkdown(text) {
  // Split on fenced code blocks
  const parts = text.split(/(```[\w]*\n?[\s\S]*?```)/g);

  return parts.map((part, idx) => {
    // Even indices → plain text; odd indices → code blocks
    if (idx % 2 === 1) {
      const m = part.match(/```(\w*)\n?([\s\S]*?)```/);
      if (m) {
        const lang = esc(m[1] || '');
        const code = esc(m[2].replace(/\n$/, ''));
        return `<pre><code${lang ? ` class="lang-${lang}"` : ''}>${code}</code></pre>`;
      }
      return `<pre><code>${esc(part)}</code></pre>`;
    }

    return renderInlineText(part);
  }).join('');
}

/** Escape HTML then apply inline markdown to a plain text segment. */
function renderInlineText(text) {
  // Separate inline code first to avoid escaping inside it
  const codeParts = text.split(/(`[^`\n]+`)/g);
  const processed = codeParts.map((p, i) => {
    if (i % 2 === 1) {
      // inline code
      return `<code>${esc(p.slice(1, -1))}</code>`;
    }

    let s = esc(p);

    // Bold + italic
    s = s
      .replace(/\*\*\*([^*\n]+?)\*\*\*/g, '<strong><em>$1</em></strong>')
      .replace(/\*\*([^*\n]+?)\*\*/g,     '<strong>$1</strong>')
      .replace(/\*([^*\n]+?)\*/g,          '<em>$1</em>');

    // ATX headings (only at line start)
    s = s
      .replace(/^### (.+)$/gm, '<h3>$1</h3>')
      .replace(/^## (.+)$/gm,  '<h2>$1</h2>')
      .replace(/^# (.+)$/gm,   '<h1>$1</h1>');

    // Lists. Models often leave blank lines between items; that is still ONE
    // list (CommonMark's "loose" list). Items separated only by blank lines are
    // grouped into one list, so a blank line no longer splits it into many
    // lists that each restart at 1 ("1. 2. 3." showing as "1. 1. 1.").
    // Unordered lists (lines starting with - or *)
    s = s.replace(/^[*\-] (.+)$/gm, '<li>$1</li>');
    s = s.replace(/(?:<li>.*<\/li>(?:\n+(?=<li>)|\n?))+/g, m => `<ul>${m.replace(/\n+/g, '')}</ul>`);

    // Ordered lists — a temporary tag (so unordered <li> items aren't re-wrapped)
    // that keeps each item's own number; the list starts at its first item's
    // number, so a list that genuinely begins at 4 still says 4.
    s = s.replace(/^(\d+)\. (.+)$/gm, '<oli data-n="$1">$2</oli>');
    s = s.replace(/(?:<oli data-n="\d+">.*<\/oli>(?:\n+(?=<oli )|\n?))+/g, m => {
      const first = m.match(/data-n="(\d+)"/)?.[1] ?? '1';
      const items = m.replace(/\n+/g, '').replace(/<oli data-n="\d+">/g, '<li>').replace(/<\/oli>/g, '</li>');
      return `<ol${first !== '1' ? ` start="${first}"` : ''}>${items}</ol>`;
    });

    // Paragraphs: double newline → </p><p>
    s = s.replace(/\n\n+/g, '</p><p>');
    // Single newline → <br>
    s = s.replace(/\n/g, '<br>');

    // Wrap in <p> if there's content and no block-level tags
    if (s && !/^<(?:h[123]|ul|ol|pre)/.test(s)) {
      s = `<p>${s}</p>`;
    }
    return s;
  });
  return processed.join('');
}

// ── DOM helpers ──────────────────────────────────────────────────
const $ = id => document.getElementById(id);
function formatTimestamp(iso) {
  if (!iso) return '';
  const d   = new Date(iso);
  const now = new Date();
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return time;
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + time;
}
function scrollToBottom() {
  const scroller = $('messages-scroller');
  scroller.scrollTop = scroller.scrollHeight;
}

function setTyping(visible) {
  $('typing-indicator').classList.toggle('hidden', !visible);
  if (visible) scrollToBottom();
}

/** Inline italic note shown next to the typing indicator during retries / fallbacks. */
function setRetryStatus(text) {
  const el = $('retry-status');
  if (!el) return;
  el.textContent = text || '';
  if (text) setTyping(true);
}
function clearRetryStatus() {
  const el = $('retry-status');
  if (el) el.textContent = '';
}

function setStatus(type) {
  // type: '' | 'ok' | 'busy' | 'err'
  const badge = $('status-badge');
  badge.className = 'status-badge' + (type ? ' ' + type : '');
  // The dot's color is not the only carrier of state (WCAG 1.4.1):
  // name the state for screen readers and colorblind users hovering.
  const label = { ok: 'Connected', busy: 'Working…', err: 'Connection error' }[type] || 'Idle';
  badge.title = label;
  badge.setAttribute('aria-label', label);
}

/**
 * Create and return a message DOM element.
 * Returns { el, bubble } so callers can update the bubble during streaming.
 */
// A thumbnail row for a message's image attachments (vision). Each thumb
// streams from GET /api/media/:id and opens full-size in a new tab. Returns
// null when there's nothing to show.
function attachmentRow(attachments) {
  const atts = Array.isArray(attachments) ? attachments.filter(a => a && a.id) : [];
  if (!atts.length) return null;
  const row = document.createElement('div');
  row.className = 'msg-attachments';
  for (const a of atts) {
    // A voice note is not a picture. This built an <img> for EVERY attachment,
    // so a wav failed to decode, fired `error`, and my human's own recording
    // appeared in their conversation as "[image no longer available]" — which
    // is both wrong and quietly alarming about a file that is perfectly fine.
    const url = `/api/media/${encodeURIComponent(a.id)}`;
    const gone = (what) => Object.assign(document.createElement('span'), {
      className: 'msg-attachment-missing', textContent: `[${what} no longer available]`,
    });
    const audioEl = () => {
      const player = document.createElement('audio');
      player.className = 'msg-attachment-audio';
      player.controls = true;
      player.preload = 'metadata';
      player.src = url;
      player.addEventListener('error', () => player.replaceWith(gone('voice note')));
      return player;
    };

    if (a.kind === 'audio') { row.appendChild(audioEl()); continue; }

    const img = document.createElement('img');
    img.className = 'msg-attachment-thumb';
    img.src = url;
    img.alt = 'shared image';
    img.loading = 'lazy';
    img.addEventListener('click', () => window.open(url, '_blank', 'noopener'));
    // `kind` rides on attachments the composer just made, but a message
    // restored from a session log carries only an id — so a failure to decode
    // means "this may not be a picture", not "this file is gone". Trying audio
    // before giving up is what stops a perfectly good voice note reading as a
    // missing image, which is how this bug looked to my human.
    img.addEventListener('error', () => img.replaceWith(audioEl()), { once: true });
    row.appendChild(img);
  }
  return row;
}

function createMessageEl(role, htmlContent, timestamp, attachments = null, speaker = null) {
  const el = document.createElement('div');
  el.className = `message ${role}`;

  const avatar = document.createElement('div');
  avatar.className = 'msg-avatar';
  // A named speaker (a villager in a group Discord/voice session) shows their
  // initial + full name, so reviewing a group conversation reads as who-said-what
  // instead of a wall of "U". Absent on live web chat and the ward's own turns.
  const who = typeof speaker === 'string' ? speaker.trim() : '';
  avatar.textContent = who ? who.charAt(0).toUpperCase()
    : role === 'user' ? 'U' : role === 'assistant' ? 'A' : '!';
  if (who) avatar.title = who;

  const body = document.createElement('div');
  body.className = 'msg-body';

  const bubble = document.createElement('div');
  bubble.className = 'msg-bubble';
  bubble.innerHTML = htmlContent;

  const actions = document.createElement('div');
  actions.className = 'msg-actions';

  const copyBtn = document.createElement('button');
  copyBtn.className = 'msg-action-btn';
  copyBtn.textContent = 'Copy';
  // Will be wired up by callers who know the raw text
  actions.appendChild(copyBtn);

  // Read-aloud. Mine to speak, so it sits on my messages only — a ward's own
  // words read back to them is a different feature nobody asked for.
  let speakBtn = null;
  if (role === 'assistant') {
    speakBtn = document.createElement('button');
    speakBtn.className = 'msg-action-btn msg-speak-btn';
    speakBtn.title = 'Read this aloud';
    speakBtn.setAttribute('aria-label', 'Read this message aloud');
    speakBtn.textContent = '🔊 Read aloud';
    actions.appendChild(speakBtn);
  }

  // Topic action buttons — only for user/assistant messages
  if (role === 'user' || role === 'assistant') {
    const topicStartBtn = document.createElement('button');
    topicStartBtn.className = 'msg-action-btn msg-topic-start-btn';
    topicStartBtn.title = 'Start a topic from this message';
    topicStartBtn.textContent = '▷ Topic start';
    topicStartBtn.addEventListener('click', () => {
      const idx = parseInt(el.dataset.msgIndex, 10);
      if (!isNaN(idx)) startTopicAt(idx);
    });
    actions.appendChild(topicStartBtn);

    const topicEndBtn = document.createElement('button');
    topicEndBtn.className = 'msg-action-btn msg-topic-end-btn';
    topicEndBtn.title = 'End an active topic at this message';
    topicEndBtn.textContent = '□ Topic end';
    topicEndBtn.addEventListener('click', () => {
      const idx = parseInt(el.dataset.msgIndex, 10);
      if (!isNaN(idx)) endTopicAt(idx);
    });
    actions.appendChild(topicEndBtn);
  }

  // Timestamp
  const timeEl = document.createElement('time');
  timeEl.className = 'msg-time';
  if (timestamp) {
    timeEl.setAttribute('datetime', timestamp);
    timeEl.textContent = formatTimestamp(timestamp);
    timeEl.title = new Date(timestamp).toLocaleString();
  }

  const attRow = attachmentRow(attachments);
  if (attRow) body.appendChild(attRow);   // thumbnails above the bubble text
  if (who) {
    const nameEl = document.createElement('div');
    nameEl.className = 'msg-speaker';
    nameEl.style.cssText = 'font-size:0.72rem;color:var(--text-muted);margin:0 0 2px 2px';
    nameEl.textContent = who;
    body.appendChild(nameEl);
  }
  body.appendChild(bubble);
  body.appendChild(actions);
  body.appendChild(timeEl);
  el.appendChild(avatar);
  el.appendChild(body);

  return { el, bubble, copyBtn, speakBtn, timeEl };
}

/**
 * Read-aloud playback (voice spec §11).
 *
 * One utterance at a time, with the next already being fetched while the
 * current one plays. Measured RTF on the reference laptop is ~0.6, so the
 * next clip is ready before the current one ends and playback runs continuous
 * — which is the whole reason the server splits a message into utterances
 * rather than synthesising it whole.
 *
 * Only one thing speaks at a time. Starting a second message stops the first
 * rather than talking over it.
 */
const speech = { token: 0, audio: null, btn: null };

function stopSpeaking() {
  speech.token++;                     // invalidates anything still in flight
  if (speech.audio) {
    speech.audio.pause();
    // Dropping the src ends the streaming request, so a stopped message stops
    // being generated too rather than running to completion unheard.
    speech.audio.removeAttribute('src');
    speech.audio.load();
    speech.audio = null;
  }
  if (speech.btn) {
    speech.btn.textContent = '🔊 Read aloud';
    speech.btn.classList.remove('is-speaking');
    speech.btn = null;
  }
}

async function speakMessage(text, btn) {
  // Clicking the button that is already speaking means stop.
  if (speech.btn === btn) return stopSpeaking();
  stopSpeaking();

  const token = ++speech.token;
  speech.btn = btn;
  btn.textContent = '⏹ Stop';
  btn.classList.add('is-speaking');

  const fail = (reason, detail) => {
    // Order matters: stopSpeaking resets the label, so it has to run BEFORE
    // the message is written or the message is wiped the instant it is set.
    stopSpeaking();
    // Say what went wrong on the button itself. Someone using read-aloud may
    // be doing so precisely because reading a toast across the screen is the
    // hard part.
    btn.textContent = '🔊 Unavailable';
    btn.title = detail ? `${reason} — ${detail}` : String(reason);
    setTimeout(() => {
      // Only reset if it has not since been reused for a real attempt.
      if (speech.btn !== btn) btn.textContent = '🔊 Read aloud';
    }, 5000);
  };

  try {
    const planRes = await fetch('/api/voice/speech-plan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    const plan = await planRes.json();
    if (speech.token !== token) return;
    if (!plan.ok || plan.empty || !plan.id) return fail('there is nothing here to read out');

    // Before playing, make sure the speaking model is actually here. On a
    // fresh install it is not, and erroring would leave someone with a button
    // that fails and no idea that a download is what it wants. Offer it.
    if (!(await ensureSpeechModel(btn, token))) return;

    // One URL, one generation, streamed. The browser starts playing as bytes
    // arrive, which is where the responsiveness comes from now — not from
    // splitting the message up, which is what made it sound like several
    // different people.
    const audio = new Audio(`/api/voice/tts/${encodeURIComponent(plan.id)}`);
    speech.audio = audio;
    audio.addEventListener('ended', () => { if (speech.token === token) stopSpeaking(); });
    audio.addEventListener('error', async () => {
      if (speech.token !== token) return;
      // The <audio> element only knows "it broke" — the real reason (e.g. torch's
      // native DLL refusing to load) sits in the server. Probe for it so the
      // button names the actual fix instead of the network tab holding the only
      // clue. Re-check the token after the await: the ward may have moved on.
      const detail = await probeSpeechFailure();
      if (speech.token === token) fail('the voice could not start', speechFailureHint(detail));
    });
    await audio.play().catch(() => {
      if (speech.token === token) fail('playback was blocked', 'the browser refused to start audio');
    });
  } catch (err) {
    fail('read-aloud failed', String(err?.message ?? err));
  }
}

/**
 * Ask the server WHY speaking just failed. The status probe pings the worker,
 * so a speaking engine that can't load (torch's DLL, a missing binding) reports
 * its real error here rather than only in the failed audio request. Returns the
 * detail string, or '' if even the probe couldn't say.
 */
async function probeSpeechFailure() {
  try {
    const st = await (await fetch('/api/voice/status')).json();
    return String(st?.engine?.detail || st?.backend?.reason || st?.voice?.reason || '');
  } catch { return ''; }
}

/**
 * Turn a speak-failure detail into guidance the ward can act on. The DLL-load
 * signature (Windows "WinError 126", torch's c10.dll) is the one with a concrete
 * fix, so it points at the 🔧 Fix Kyutai repair — which rebuilds the environment
 * and, if the real cause is a missing Visual C++ Redistributable, says so.
 */
function speechFailureHint(detail) {
  if (/WinError 126|DLL load failed|c10\.dll|not usable|no-engine/i.test(detail || '')) {
    return 'the speaking engine can’t load its libraries — open Settings → Voice and press 🔧 Fix Kyutai';
  }
  return detail ? `the speech engine isn’t usable — ${detail}` : 'the speech engine may not be installed';
}

/**
 * Is the speaking model on disk — and if not, offer to fetch it.
 *
 * Read-aloud needs a 194 MB download that used to exist only as a terminal
 * command nobody was told about. A first click now becomes a question with a
 * size on it, answered by clicking again, rather than an error whose fix lives
 * in a README.
 *
 * Returns true when it is safe to speak.
 */
async function ensureSpeechModel(btn, token) {
  let modelsState;
  try {
    modelsState = await (await fetch('/api/voice/models')).json();
  } catch {
    return true;   // cannot tell — let the speak attempt report the real problem
  }
  if (!modelsState?.ok) return true;

  const missing = (modelsState.models ?? []).filter((m) => m.id === 'tts-pocket' && !m.complete);
  if (!missing.length) return true;

  // First click: ask. Second click within the offer: do it.
  if (btn.dataset.offeringDownload !== '1') {
    btn.dataset.offeringDownload = '1';
    // 94 MB is what downloads; 194 MB is what it occupies once unpacked. The
    // button said 194 next to the word "get", which is the disk figure on a
    // download label — the two numbers were being used interchangeably across
    // the README, Settings and the installer, each picking a different one.
    btn.textContent = '⬇ Get the voice (94 MB)';
    btn.title = 'Reading aloud needs a one-time download: 94 MB to fetch, 194 MB once unpacked. Click again to start it.';
    btn.classList.remove('is-speaking');
    speech.btn = null;
    speech.token++;   // this click is no longer a playback attempt
    setTimeout(() => {
      if (btn.dataset.offeringDownload === '1') {
        btn.dataset.offeringDownload = '';
        btn.textContent = '🔊 Read aloud';
      }
    }, 15000);
    return false;
  }

  btn.dataset.offeringDownload = '';
  btn.textContent = '⬇ Downloading…';
  try {
    const out = await (await fetch('/api/voice/install-models', { method: 'POST' })).json();
    if (!out.ok) {
      btn.textContent = '⬇ Download failed';
      btn.title = out.detail || out.reason || 'the download did not finish';
      setTimeout(() => { btn.textContent = '🔊 Read aloud'; }, 5000);
      return false;
    }
  } catch (err) {
    btn.textContent = '⬇ Download failed';
    btn.title = String(err?.message ?? err);
    setTimeout(() => { btn.textContent = '🔊 Read aloud'; }, 5000);
    return false;
  }
  if (speech.token !== token) return false;
  btn.textContent = '⏹ Stop';
  return true;
}

/**
 * Speak the reply that just landed, as if my human had pressed its 🔊 button.
 *
 * Deliberately reuses the button rather than a parallel path: the button owns
 * the download offer, the barge-in, the "⏹ Stop" label and every failure
 * message. A second way to start speaking would be a second way to get all of
 * that subtly wrong.
 *
 * Barge-in comes free — `speakMessage` stops whatever is playing when a new
 * one starts, and typing is handled by the input listener below.
 */
function speakLatestReply(knownBefore = -1) {
  const buttons = document.querySelectorAll('.msg-speak-btn');
  // ⚠️ Only speak a reply that appeared in THIS turn. An error message gets no
  // speak button (they are only added for role 'assistant'), so a turn that
  // failed without throwing would have re-read the PREVIOUS reply aloud — which
  // sounds exactly like the failed turn having succeeded.
  if (knownBefore >= 0 && buttons.length <= knownBefore) return;
  const btn = buttons[buttons.length - 1];
  if (btn) btn.click();
}

function wireSpeakButton(btn, getText) {
  if (!btn) return;
  btn.addEventListener('click', () => speakMessage(getText(), btn));
}

function wireCopyButton(btn, getText) {
  btn.addEventListener('click', () => {
    navigator.clipboard.writeText(getText()).then(() => {
      btn.textContent = 'Copied!';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1600);
    }).catch(() => {
      btn.textContent = 'Failed';
      setTimeout(() => { btn.textContent = 'Copy'; }, 1600);
    });
  });
}

// "Speaking as" (0.14.87, ward decision): someone else at my human's keyboard
// picks their name, so the message is theirs, not my human's. Shown only when
// others are listed.
//
// Hand-over (0.14.122, ward decision 2026-11-01): picking someone hands them the
// chat. It stays theirs until my human taps "Me again", or until 10 minutes pass
// with nothing sent; a new conversation or a reload is always my human again.
// A banner says who has it the whole time, because while it's theirs my human's
// own words wouldn't be read for distress. Handing it over also puts them in
// "who's here": they're reading the replies, so the room is gated for them.
const HANDOVER_IDLE_MS = 10 * 60_000;
let _handover = null;   // { name, lastAt, timer }

function renderSpeakerPicker() {
  const sel = $('speaker-picker');
  if (!sel) return;
  const names = (Array.isArray(state.webSpeakers) ? state.webSpeakers : []).map(s => String(s).trim()).filter(Boolean);
  const prev = sel.value;
  sel.innerHTML = '';
  const me = document.createElement('option');
  me.value = '';
  me.textContent = (state.userName || 'My human').trim();
  sel.appendChild(me);
  for (const n of names) {
    const o = document.createElement('option');
    o.value = n;
    o.textContent = n;
    sel.appendChild(o);
  }
  sel.hidden = names.length === 0;
  sel.value = names.includes(prev) ? prev : '';
  sel.classList.toggle('is-other', !!sel.value);
  // Taken off the list mid-hand-over: it's my human's chat again.
  if (_handover && !names.includes(_handover.name)) endHandover();
}

// Who this message is from. The chat stays handed over; a send just restarts
// the quiet-minutes clock.
function takeTurnSpeaker() {
  const sel = $('speaker-picker');
  const v = sel && !sel.hidden ? String(sel.value || '').trim() : '';
  if (v && _handover?.name === v) _handover.lastAt = Date.now();
  return v || null;
}

function renderHandoverBanner() {
  const banner = $('handover-banner');
  if (!banner) return;
  banner.hidden = !_handover;
  if (_handover) $('handover-text').textContent = `${_handover.name} has the chat. What's sent is theirs until you take it back.`;
}

function startHandover(name) {
  endHandover({ quiet: true });
  _handover = { name, lastAt: Date.now(), timer: null };
  _handover.timer = setInterval(() => {
    if (_handover && Date.now() - _handover.lastAt >= HANDOVER_IDLE_MS) endHandover();
  }, 30_000);
  audienceAddName(name).catch(() => {});
  renderHandoverBanner();
}

// Back to my human. They stay in "who's here": they may well still be in the
// room, and my human takes them out there when they leave.
function endHandover({ quiet = false } = {}) {
  if (_handover?.timer) clearInterval(_handover.timer);
  _handover = null;
  const sel = $('speaker-picker');
  if (sel && !quiet) { sel.value = ''; sel.classList.remove('is-other'); }
  renderHandoverBanner();
}

function onSpeakerPicked(e) {
  const name = String(e.target.value || '').trim();
  e.target.classList.toggle('is-other', !!name);
  if (name) startHandover(name);
  else endHandover();
}

function appendUserMessage(text, timestamp, attachments = null, speaker = null) {
  const { el, copyBtn } = createMessageEl('user', esc(text).replace(/\n/g, '<br>'), timestamp, attachments, speaker);
  wireCopyButton(copyBtn, () => text);   // copy is text only (never the image)
  // Index will be assigned by refreshTopicGutter after state.messages is updated
  el.dataset.msgIndex = String(state.messages.length); // optimistic: will be corrected
  $('messages').appendChild(el);
  scrollToBottom();
}

function appendAssistantShell(timestamp) {
  const { el, bubble, copyBtn, speakBtn, timeEl } = createMessageEl('assistant', '', timestamp);
  $('messages').appendChild(el);
  scrollToBottom();
  return { el, bubble, copyBtn, speakBtn, timeEl };
}

// `retryTurnId`: the message got no reply and ran no tools, so it can safely be
// sent again (retryTurn); the button lives on the error line.
function appendErrorMessage(text, { retryTurnId = null } = {}) {
  const { el, bubble } = createMessageEl('error', `⚠ ${esc(text)}`);
  if (retryTurnId) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn-secondary msg-retry-btn';
    btn.textContent = '↻ Try again';
    btn.addEventListener('click', () => { el.remove(); retryTurn(retryTurnId); });
    (bubble || el).appendChild(btn);
  }
  $('messages').appendChild(el);
  scrollToBottom();
}

// ── "Go on" offer (tool-round budget ran out mid-reach) ───────────
// Each conversation turn carries a fresh tool-round budget, so granting more
// rounds IS just asking the Familiar to continue — this renders that as one
// click. The sent message is a normal, visible user turn (honest history).
// The same offer follows a turn that was cut off after its tools ran (0.14.106),
// which isn't re-run: going on is a new turn that knows what the last one did.
const CONTINUE_OFFERS = {
  rounds: {
    note: 'Tool rounds ran out mid-task.',
    button: '▶ Go on — grant a fresh set of rounds',
    message: 'Go on — you have a fresh set of tool rounds. Pick up exactly where you left off.',
  },
  'cut-off': {
    note: 'That turn got cut off after its tools ran.',
    button: '▶ Go on',
    message: 'Go on, pick up where that turn got cut off.',
  },
};

function removeContinueRoundsOffer() {
  document.getElementById('continue-rounds-offer')?.remove();
}

function offerContinueRounds(kind = 'rounds') {
  const offer = CONTINUE_OFFERS[kind] ?? CONTINUE_OFFERS.rounds;
  removeContinueRoundsOffer();
  const wrap = document.createElement('div');
  wrap.id = 'continue-rounds-offer';
  wrap.className = 'continue-rounds-offer';
  const note = document.createElement('span');
  note.textContent = offer.note;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn-secondary';
  btn.textContent = offer.button;
  btn.addEventListener('click', () => {
    removeContinueRoundsOffer();
    sendMessage(offer.message);
  });
  wrap.appendChild(note);
  wrap.appendChild(btn);
  $('messages').appendChild(wrap);
  scrollToBottom();
}

/**
 * Render a tool-use block in the chat — shows each tool call and its result
 * in a collapsed <details> element.
 * @param {Array} toolCalls  - assembled tool_calls array from the assistant message
 * @param {Array} toolResults - matching result objects { _toolName, content }
 */
function appendToolUseEl(toolCalls, toolResults) {
  const wrap = document.createElement('div');
  wrap.className = 'message tool-use';

  const avatar = document.createElement('div');
  avatar.className = 'msg-avatar';
  avatar.textContent = '⚙';

  const body = document.createElement('div');
  body.className = 'msg-body';

  for (let i = 0; i < toolCalls.length; i++) {
    const tc     = toolCalls[i];
    const result = toolResults[i]?.content ?? '';

    let argsStr = '';
    try { argsStr = JSON.stringify(JSON.parse(tc.function.arguments), null, 2); }
    catch { argsStr = tc.function.arguments || '{}'; }

    const details = document.createElement('details');
    details.className = 'tool-call-details';

    const summary = document.createElement('summary');
    summary.className = 'tool-call-summary';
    summary.innerHTML = `<span class="tool-call-name">${esc(tc.function.name)}</span>` +
      `<span class="tool-call-result-preview">${esc(result.slice(0, 60))}${result.length > 60 ? '…' : ''}</span>`;

    const inner = document.createElement('div');
    inner.className = 'tool-call-inner';
    if (argsStr && argsStr !== '{}') {
      inner.innerHTML += `<div class="tool-call-section"><span class="tool-call-label">Arguments</span><pre class="tool-call-pre">${esc(argsStr)}</pre></div>`;
    }
    inner.innerHTML += `<div class="tool-call-section"><span class="tool-call-label">Result</span><pre class="tool-call-pre">${esc(result)}</pre></div>`;

    details.appendChild(summary);
    details.appendChild(inner);
    body.appendChild(details);
  }

  wrap.appendChild(avatar);
  wrap.appendChild(body);
  $('messages').appendChild(wrap);
  scrollToBottom();
  return wrap;
}

/** Re-render all messages from state (used at init and after clear). */
function renderAllMessages() {
  const container = $('messages');
  container.innerHTML = '';
  let i = 0;
  while (i < state.messages.length) {
    const msg = state.messages[i];

    // Assistant message that contains tool_calls: render as tool-use block
    // and consume the following 'tool' result messages. If the assistant
    // ALSO produced narrative content alongside the tool call ("Let me look
    // that up for you…"), render that as its own bubble FIRST — otherwise
    // it disappears on every re-render even though it was visible during
    // the original streaming response.
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const content = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (content) {
        const html = renderMarkdown(stripDisplayTimestamps(content));
        const { el, copyBtn, speakBtn } = createMessageEl('assistant', html, msg.timestamp);
        el.dataset.msgIndex = String(i);
        const captured = msg.content;
        wireCopyButton(copyBtn, () => captured);
        wireSpeakButton(speakBtn, () => captured);
        container.appendChild(el);
      }
      const toolCalls = msg.tool_calls;
      const toolResults = [];
      i++;
      while (i < state.messages.length && state.messages[i].role === 'tool') {
        toolResults.push(state.messages[i]);
        i++;
      }
      appendToolUseEl(toolCalls, toolResults);
      continue;
    }

    // Orphaned tool result (shouldn't normally appear) — skip
    if (msg.role === 'tool') { i++; continue; }

    if (msg.kind === 'app-note') { appendAppNoteEl(msg); i++; continue; }

    appendMessageEl(msg, i);
    i++;
  }
  refreshTopicGutter();
  scrollToBottom();
}

// Render ONE plain (user/assistant/error) message and append it to #messages.
// The single place that turns a stored message into a bubble — reused by the
// full render AND the live poller, so an appended Discord/other-surface turn
// looks identical to one rendered on load. Appends only; never touches the
// composer. Strips the leading [HH:MM] tag (LLM-perceived timing metadata the
// UI shows via its own timestamp element); state.messages keeps the raw content
// so memorization/RAG still see the temporal signal.
function appendMessageEl(msg, index) {
  if (msg.kind === 'app-note') return appendAppNoteEl(msg);   // the poller hands these on too
  const displayContent = stripDisplayTimestamps(msg.content ?? '');
  const html = msg.role === 'user'
    ? esc(displayContent).replace(/\n/g, '<br>')
    : renderMarkdown(displayContent);
  const { el, copyBtn, speakBtn } = createMessageEl(msg.role, html, msg.timestamp, msg.attachments, msg.speaker);
  if (Number.isInteger(index)) el.dataset.msgIndex = String(index);
  if (msg.heldRelayId) appendHeldRelayActions(el, msg.heldRelayId, msg.heldRelaySendable);
  const capturedContent = msg.content;
  wireCopyButton(copyBtn, () => capturedContent);
  wireSpeakButton(speakBtn, () => capturedContent);
  $('messages').appendChild(el);
  return el;
}

// An app note (turn-record.js): a plain fact the app recorded in the
// conversation, shown as a muted line rather than anyone's message. The stored
// text is written for the Familiar to read; my human gets the same fact here.
function appNoteDisplayText(msg) {
  if (msg.noteType === 'cut-off') {
    return `This turn got cut off before the reply finished.${msg.toolsRan ? ' The tools above had already run.' : ''}`;
  }
  if (msg.noteType === 'claim-check') {
    return 'No tool ran for the reply above, so the app asked once more.';
  }
  if (msg.noteType === 'handoff') {
    return String(msg.content ?? '').replace(/^\[/, '').replace(/\]$/, '');
  }
  if (msg.noteType === 'unbacked-claim') {
    const said = Array.isArray(msg.phrases) && msg.phrases.length ? ` ("${msg.phrases.join('", "')}")` : '';
    return `The reply above says something was done${said}, but no tool ran this turn, so it didn't happen.`;
  }
  return String(msg.content ?? '').replace(/^\[App note:\s*/, '').replace(/\]$/, '');
}

function appendAppNoteEl(msg) {
  const el = document.createElement('div');
  el.className = 'app-note';
  el.setAttribute('role', 'note');
  el.textContent = appNoteDisplayText(msg);
  $('messages').appendChild(el);
  return el;
}

// ── API communication ────────────────────────────────────────────
let abortController = null;

/** The last messages array sent to /api/chat (client-side, pre-enrichment). */
let lastSentMessages = null;
/** Per-segment provenance for the system message of the last build. See buildApiMessages. */
let lastBuildSegments = null;
/** The Phylactery enrichment block that the server actually prepended to the last request's system message. */
// Last successful response's thalamus envelope, captured per-request:
//   { static, dynamic, depth, injectedAt }
// `static` lives at the top of the system message (cacheable prefix);
// `dynamic` is the depth-injected block at position `injectedAt`.
// Both are optional — server emits an empty string for whichever side
// thalamus didn't produce. null between requests + when no successful
// response has come back yet.
let lastThalamus = null;

// Extract a human-readable error string from an OpenAI-compatible
// error response, which can shape `error` as either a bare string OR
// a structured object like { message, type, code }. Stringifying the
// object via `new Error(obj)` or template literals yields the famous
// "[object Object]" — useless in diagnostics. Falls back to the
// fallback string when no usable text is found.
function extractErrorText(payload, fallback) {
  const e = payload?.error;
  if (e == null) return fallback;
  if (typeof e === 'string') return e;
  if (typeof e === 'object') {
    if (typeof e.message === 'string' && e.message) return e.message;
    if (typeof e.code === 'string' && e.code) return e.code;
    try { return JSON.stringify(e); } catch { /* fall through */ }
  }
  return String(e) || fallback;
}

// ── Composer image attachments (vision) ──────────────────────────
const VISION_MAX_PER_MESSAGE = 4;      // mirrors media.js MAX_IMAGES_PER_MESSAGE
// Matches ensureTranscribed's per-turn budget in voice-transcribe.js. If these
// two ever disagree, the excess notes are ones I accepted and will not hear.
const VOICE_NOTES_MAX_PER_MESSAGE = 4;
const VISION_DOWNSCALE_EDGE  = 1568;   // long-edge cap before upload (spec §4)

function visionActive() {
  return state.visionEnabled !== false;
}

// Canvas re-encode: bound the long edge and re-compress before upload, so the
// raw camera photo never leaves the browser (spec §4). Animated GIFs are sent
// as-is (a canvas re-encode would flatten them); PNGs keep PNG to preserve
// transparency; everything else becomes JPEG q≈0.85.
function downscaleImage(file) {
  return new Promise((resolve) => {
    if (file.type === 'image/gif') { resolve({ blob: file, mime: 'image/gif' }); return; }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const { width, height } = img;
      const scale = Math.min(1, VISION_DOWNSCALE_EDGE / Math.max(width, height));
      const w = Math.max(1, Math.round(width * scale));
      const h = Math.max(1, Math.round(height * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w; canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, w, h);
      const keepPng = file.type === 'image/png';
      const mime = keepPng ? 'image/png' : 'image/jpeg';
      canvas.toBlob(
        (blob) => resolve(blob ? { blob, mime } : { blob: file, mime: file.type }),
        mime, keepPng ? undefined : 0.85,
      );
    };
    img.onerror = () => { URL.revokeObjectURL(url); resolve({ blob: file, mime: file.type || 'image/jpeg' }); };
    img.src = url;
  });
}

async function uploadImage(file) {
  const { blob, mime } = await downscaleImage(file);
  const label = (file.name && !/^(image|clipboard)\.?\w*$/i.test(file.name)) ? file.name : '';
  const qs = new URLSearchParams();
  if (label) qs.set('label', label);
  if (state.sessionId) qs.set('sessionId', state.sessionId);
  const res = await fetch(`/api/media${qs.toString() ? `?${qs}` : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': mime },
    body: blob,
  });
  if (!res.ok) {
    let msg = `upload failed (${res.status})`;
    try { msg = (await res.json())?.error || msg; } catch { /* keep */ }
    throw new Error(msg);
  }
  return res.json();
}

const VIDEO_INLINE_MAX_CLIENT = 20 * 1024 * 1024;         // media.js VIDEO_MAX_BYTES (inline cap)
const VIDEO_STORE_MAX_CLIENT  = 300 * 1024 * 1024;        // media.js VIDEO_STORE_MAX_BYTES (File-API path)

// Recognise a media file by MIME OR filename extension — some video files
// (.mov/.mkv especially) arrive with an empty or odd `type` on paste/drop, so a
// MIME-only check would silently ignore them. Extension → a real video MIME so
// the raw upload still carries a Content-Type the store accepts.
const VIDEO_EXT_MIME = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', qt: 'video/quicktime', mkv: 'video/x-matroska', mpg: 'video/mpeg', mpeg: 'video/mpeg', '3gp': 'video/3gpp' };
function videoMimeFor(file) {
  const t = (file?.type || '').toLowerCase();
  if (t.startsWith('video/')) return t;
  const ext = (/\.([a-z0-9]+)$/i.exec(file?.name || '')?.[1] || '').toLowerCase();
  return VIDEO_EXT_MIME[ext] || '';
}
function isImageFile(file) { return (file?.type || '').startsWith('image/') || /\.(jpe?g|png|webp|gif)$/i.test(file?.name || ''); }
function isVideoFile(file) { return !!videoMimeFor(file); }
function isMediaFile(file) { return !!file && (isImageFile(file) || isVideoFile(file)); }

async function uploadVideo(file) {
  const cap = state.videoFileApiEnabled ? VIDEO_STORE_MAX_CLIENT : VIDEO_INLINE_MAX_CLIENT;
  if (file.size > cap) {
    throw new Error(state.videoFileApiEnabled
      ? 'that clip is over ~300 MB — too big even for the upload path'
      : 'that clip is over ~20 MB — send a shorter one, or turn on “Send longer clips to Gemini” in Settings');
  }
  const label = (file.name && !/^(video|clipboard)\.?\w*$/i.test(file.name)) ? file.name : '';
  const qs = new URLSearchParams();
  if (label) qs.set('label', label);
  if (state.sessionId) qs.set('sessionId', state.sessionId);
  const res = await fetch(`/api/media${qs.toString() ? `?${qs}` : ''}`, {
    method: 'POST',
    headers: { 'Content-Type': videoMimeFor(file) || file.type },  // ext-derived MIME for empty-type clips (.mov/.mkv)
    body: file,   // video rides raw — no canvas downscale
  });
  if (!res.ok) {
    let msg = `upload failed (${res.status})`;
    try { msg = (await res.json())?.error || msg; } catch { /* keep */ }
    throw new Error(msg);
  }
  return res.json();
}

async function addPendingImages(fileList) {
  if (!visionActive()) return;
  state.pendingAttachments ||= [];
  const files = Array.from(fileList || []).filter(isMediaFile);
  for (const file of files) {
    if (state.pendingAttachments.length >= VISION_MAX_PER_MESSAGE) {
      appendErrorMessage(`I can hold up to ${VISION_MAX_PER_MESSAGE} items per message.`);
      break;
    }
    const isVideo = isVideoFile(file);
    try {
      const meta = isVideo ? await uploadVideo(file) : await uploadImage(file);
      if (meta?.id) {
        state.pendingAttachments.push({ id: meta.slugs?.[0] || meta.id, sha: meta.id, kind: meta.kind || (isVideo ? 'video' : 'image'), bytes: meta.bytes });
        renderAttachStrip();
      }
    } catch (err) {
      appendErrorMessage(`Couldn't attach that ${isVideo ? 'video' : 'image'}: ${err.message}`);
    }
  }
}

function removePendingAttachment(id) {
  state.pendingAttachments = (state.pendingAttachments || []).filter(a => a.id !== id);
  renderAttachStrip();
}

function clearPendingAttachments() {
  state.pendingAttachments = [];
  renderAttachStrip();
}

// Have the Familiar watch a full (too-big-to-inline) video clip via the Gemini
// File API (docs/video-build-spec.md §4). Isolated from the normal send path:
// it hits /api/video-understand and drops the answer into the chat as a turn.
async function askAboutClip(a) {
  const gemini = (Array.isArray(state.connections) ? state.connections : [])
    .find(c => /gemini/i.test(c.model || '') && /^(google|gemini)$/i.test(c.provider || ''));
  const conn = gemini || (typeof getPrimaryConnection === 'function' ? getPrimaryConnection() : null);
  if (!conn?.apiKey) { appendErrorMessage('I need a Google Gemini connection (with an API key) to watch a long clip.'); return; }
  const input = $('user-input');
  const promptText = (input?.value || '').trim();
  const waiting = createMessageEl('assistant', '🎬 Watching the clip…');
  $('messages').appendChild(waiting.el);
  scrollToBottom();
  try {
    const r = await (await fetch('/api/video-understand', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ assetId: a.sha || a.id, prompt: promptText, provider: conn.provider, model: conn.model, apiKey: conn.apiKey, baseUrl: conn.baseUrl }),
    })).json();
    waiting.el.remove();
    if (!r?.ok) { appendErrorMessage(r?.error || "I couldn't watch that clip."); return; }
    const ts = new Date().toISOString();
    const userMsg = { role: 'user', content: promptText || '(watch this clip)', timestamp: ts, id: generateId(), attachments: [{ id: a.id, sha: a.sha, kind: 'video' }] };
    const asstMsg = { role: 'assistant', content: r.text, timestamp: ts, id: generateId() };
    state.messages.push(userMsg, asstMsg);
    const uEl = createMessageEl('user', esc(userMsg.content).replace(/\n/g, '<br>'), ts, userMsg.attachments);
    $('messages').appendChild(uEl.el);
    const aEl = createMessageEl('assistant', renderMarkdown(r.text), ts);
    if (aEl.copyBtn) wireCopyButton(aEl.copyBtn, () => r.text);
    if (aEl.speakBtn) wireSpeakButton(aEl.speakBtn, () => r.text);
    $('messages').appendChild(aEl.el);
    saveHistory();
    removePendingAttachment(a.id);
    if (input) input.value = '';
    scrollToBottom();
  } catch (err) {
    waiting.el.remove();
    appendErrorMessage(`I couldn't watch that clip: ${err.message}`);
  }
}

function renderAttachStrip() {
  const strip = $('attach-strip');
  if (!strip) return;
  const atts = state.pendingAttachments || [];
  strip.innerHTML = '';
  if (!atts.length) { strip.classList.add('hidden'); return; }
  strip.classList.remove('hidden');
  for (const a of atts) {
    if (a.kind === 'audio') { strip.appendChild(renderVoiceChip(a)); continue; }
    const chip = document.createElement('div');
    chip.className = 'attach-chip';
    const isVideo = a.kind === 'video';
    const img = document.createElement(isVideo ? 'video' : 'img');
    img.src = `/api/media/${encodeURIComponent(a.id)}`;
    if (isVideo) { img.muted = true; img.setAttribute('playsinline', ''); img.preload = 'metadata'; }
    else img.alt = 'pending image';
    const rm = document.createElement('button');
    rm.type = 'button';
    rm.className = 'attach-chip-remove';
    rm.setAttribute('aria-label', 'Remove image');
    rm.textContent = '✕';
    rm.addEventListener('click', () => removePendingAttachment(a.id));
    // Tag control (§6.5): tie this image to someone/something in the graph.
    const tag = document.createElement('button');
    tag.type = 'button';
    tag.className = 'attach-chip-tag';
    tag.setAttribute('aria-label', a.tagLabel ? `Tagged: ${a.tagLabel}. Change tag` : 'Tag this image to a person or thing');
    tag.title = a.tagLabel ? `Tagged: ${a.tagLabel}` : 'Tag to a person/place/thing';
    tag.textContent = '🏷';
    tag.addEventListener('click', (e) => { e.stopPropagation(); openTagPicker(a, chip); });
    chip.appendChild(img);
    chip.appendChild(rm);
    chip.appendChild(tag);
    // A clip too big to inline gets a "watch full clip" action (Gemini File API).
    if (isVideo && state.videoFileApiEnabled && (a.bytes || 0) > VIDEO_INLINE_MAX_CLIENT) {
      const watch = document.createElement('button');
      watch.type = 'button';
      watch.className = 'attach-chip-tag';
      watch.setAttribute('aria-label', 'Have my Familiar watch the whole clip (Gemini)');
      watch.title = 'Watch full clip (Gemini File API)';
      watch.textContent = '🎬';
      watch.addEventListener('click', (e) => { e.stopPropagation(); askAboutClip(a); });
      chip.appendChild(watch);
    }
    if (a.tagLabel) {
      const badge = document.createElement('span');
      badge.className = 'attach-chip-badge';
      badge.textContent = a.tagLabel;
      badge.title = `Tagged: ${a.tagLabel}`;
      chip.appendChild(badge);
    }
    strip.appendChild(chip);
  }
}

/**
 * Ask for the transcript, and keep WHY if there isn't one.
 *
 * ⚠️ This used to collapse every failure into "I couldn't make this one out".
 * My human's first real voice note was perfectly clear; the listening model
 * simply had not been downloaded and listening was switched off — two things
 * they could have fixed in seconds. Instead they were told their speech was
 * unintelligible. The server had the precise reason the whole time and the
 * client threw it away at the last step, which turned two solvable states into
 * one dead end.
 */
async function transcribePending(entry) {
  try {
    const t = await fetch(`/api/media/${encodeURIComponent(entry.id)}/transcribe`, { method: 'POST' });
    const got = await t.json();
    if (got?.ok && got.text) { entry.transcript = got.text; entry.transcriptState = 'done'; }
    else if (got?.ok) entry.transcriptState = 'none';
    else { entry.transcriptState = 'failed'; entry.reason = got?.reason ?? null; entry.bytes = got?.bytes ?? null; }
  } catch { entry.transcriptState = 'failed'; entry.reason = null; }
  renderAttachStrip();
}

/** Human-readable, and honest about whose problem it is. */
function transcriptProblem(entry) {
  switch (entry.reason) {
    case 'voice-disabled':
      return { text: 'Listening is switched off — turn on "Hearing voice notes" in Settings.', fix: null };
    case 'model-missing':
      return {
        text: 'I need to download the listening model before I can hear this.',
        // entry.bytes is the outstanding DOWNLOAD size when the server knows
        // it; 158 is the pinned fallback. Not the 233 MB unpacked figure —
        // a "get it" button should state what it will pull down.
        fix: { label: `⬇ Get it (${entry.bytes ? Math.round(entry.bytes / 1024 / 1024) : 158} MB)`, kind: 'download' },
      };
    case 'no-worker':
    case 'load-failed':
      return { text: 'The speech engine is not ready yet — try again in a moment.', fix: { label: '↻ Try again', kind: 'retry' } };
    case 'no-listening-engine':
    case 'no-engine':
      // Two spellings, one situation: the sherpa binding is absent, either
      // because no worker could be built (`no-listening-engine`) or because the
      // worker started and found the binding missing (`no-engine`). Both mean
      // this machine cannot listen, and neither is my human's fault.
      return { text: 'This machine has no speech engine installed, so I have no way to listen. Everything else still works.', fix: null };
    case 'unsupported':
    case 'unsupported-role':
      // The bug this names: transcription was sent to the SPEAKING worker, so
      // choosing the voicebox voice silently broke every voice note. Kept as a
      // distinct message so if it ever happens again it says what it is rather
      // than blaming my human's diction.
      //
      // The restart line is here because the browser picks up new files on a
      // reload while the Node process keeps running the old code — so the
      // FIRST time anyone sees this after an update, a stale server is far
      // more likely than a live bug. Saying so costs a sentence and saves the
      // wrong bug report.
      return {
        text: 'That went to the engine that speaks rather than the one that listens. If you just updated, restart the server — reloading the page does not restart it. If it persists after a restart, it is a bug and not your recording.',
        fix: { label: '↻ Try again', kind: 'retry' },
      };
    case 'unreadable-format':
      return { text: "I couldn't read that audio format.", fix: null };
    case 'not-loaded':
    case 'stopped':
    case 'timeout':
    case 'write-failed':
    case 'spawn-failed':
      // Every one of these means the listening PROCESS was in the wrong state,
      // not that the recording was bad. Enumerated from what the worker and its
      // supervisor can actually return — `stopped` reached the chip the moment
      // I fixed a stop-during-request race, and without a case here it would
      // have shown "I couldn't make this one out" all over again.
      return { text: 'The listening engine was busy or restarting — try again in a moment.', fix: { label: '↻ Try again', kind: 'retry' } };
    case 'parked':
      return { text: 'The listening engine kept failing, so I stopped restarting it. A server restart clears this.', fix: null };
    case 'bad-request':
    case 'op-failed':
      return { text: "Something went wrong on my side asking for the transcript — that's a bug, not your recording.", fix: { label: '↻ Try again', kind: 'retry' } };
    default:
      return { text: "I couldn't make this one out — it still sends.", fix: { label: '↻ Try again', kind: 'retry' } };
  }
}

/**
 * Fetch the listening model, then hear the note that prompted it.
 *
 * The download offer had to arrive HERE. The README and the troubleshooting
 * doc both promise it is offered the first time you record — and it never was,
 * because `model-missing` was returned by the server and then discarded. A
 * capability my human cannot reach is not a capability.
 */
async function getListeningModel(entry, btn) {
  btn.disabled = true;
  btn.textContent = '⬇ Downloading…';
  try {
    const res = await fetch('/api/voice/install-models', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ what: 'listen' }),
    });
    const out = await res.json();
    if (!out?.ok) {
      btn.disabled = false;
      btn.textContent = '⬇ Download failed';
      btn.title = out?.message || out?.detail || out?.reason || 'the download did not finish';
      return;
    }
  } catch (err) {
    btn.disabled = false;
    btn.textContent = '⬇ Download failed';
    btn.title = String(err?.message ?? err);
    return;
  }
  // The note is still sitting right there — hear it now rather than making
  // them re-record something they already said.
  entry.transcriptState = 'pending';
  entry.reason = null;
  renderAttachStrip();
  await transcribePending(entry);
}

/**
 * A pending voice note in the composer strip.
 *
 * It shows the transcript as soon as there is one, and that is the point of
 * the whole surface rather than a nicety: my human can see that I heard "oat
 * milk" and not "oat mail" BEFORE they send, and re-record if I didn't. For
 * someone who cannot easily check afterwards, a transcript that only appears
 * after sending is a transcript they have to trust blind.
 */
function renderVoiceChip(a) {
  const chip = document.createElement('div');
  chip.className = 'attach-chip attach-chip-voice';

  const player = document.createElement('audio');
  player.controls = true;
  player.preload = 'metadata';
  player.src = `/api/media/${encodeURIComponent(a.id)}`;
  chip.appendChild(player);

  const words = document.createElement('div');
  words.className = 'attach-chip-transcript';
  if (a.transcript) {
    words.textContent = a.transcript;
    words.title = a.transcript;
    // A recogniser mishears names and anyone whose speech it wasn't trained on
    // ("wish me luck" → "Wish May Look"). The transcript IS what the Familiar
    // reads, so the person who said it gets to fix it before it's sent.
    const fix = document.createElement('button');
    fix.type = 'button';
    fix.className = 'attach-chip-fix';
    fix.textContent = '✏️ Fix wording';
    fix.setAttribute('aria-label', 'Correct this transcript');
    fix.addEventListener('click', () => startTranscriptEdit(a, words));
    words.appendChild(document.createElement('br'));
    words.appendChild(fix);
  } else if (a.transcriptState === 'failed') {
    // The precise reason, and the button that fixes it where one exists. The
    // note still sends either way — my Familiar reads it as a recording they
    // could not make out rather than pretending it wasn't there.
    const problem = transcriptProblem(a);
    words.textContent = problem.text;
    words.classList.add('is-quiet');
    if (problem.fix) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'attach-chip-fix';
      btn.textContent = problem.fix.label;
      btn.addEventListener('click', () => {
        if (problem.fix.kind === 'download') return getListeningModel(a, btn);
        a.transcriptState = 'pending';
        a.reason = null;
        renderAttachStrip();
        return transcribePending(a);
      });
      words.appendChild(document.createElement('br'));
      words.appendChild(btn);
    }
  } else if (a.transcriptState === 'none') {
    words.textContent = 'I didn\'t hear any speech in this one.';
    words.classList.add('is-quiet');
  } else {
    words.textContent = 'listening…';
    words.classList.add('is-quiet');
  }
  chip.appendChild(words);

  const rm = document.createElement('button');
  rm.type = 'button';
  rm.className = 'attach-chip-remove';
  rm.setAttribute('aria-label', 'Remove voice note');
  rm.textContent = '✕';
  rm.addEventListener('click', () => removePendingAttachment(a.id));
  chip.appendChild(rm);
  return chip;
}

/**
 * Edit a voice note's transcript in place.
 *
 * Saved to the asset, not just to the screen: the transcript is what the
 * Familiar actually reads for this note, so a correction has to reach the
 * server or it fixes nothing that matters.
 */
function startTranscriptEdit(a, words) {
  const original = a.transcript ?? '';
  words.textContent = '';
  words.classList.add('is-editing');   // lifts the height clamp while editing

  const box = document.createElement('textarea');
  box.className = 'attach-chip-transcript-edit';
  box.value = original;
  box.rows = 3;
  box.setAttribute('aria-label', 'Transcript');

  const row = document.createElement('div');
  row.className = 'action-row';

  const save = document.createElement('button');
  save.type = 'button';
  save.className = 'attach-chip-fix';
  save.textContent = 'Save';

  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'attach-chip-fix';
  cancel.textContent = 'Cancel';
  cancel.addEventListener('click', () => renderAttachStrip());

  save.addEventListener('click', async () => {
    const text = box.value.trim();
    if (!text || text === original) return renderAttachStrip();
    save.disabled = true;
    save.textContent = 'Saving…';
    try {
      const res = await fetch(`/api/media/${encodeURIComponent(a.id)}/transcript`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      const out = await res.json();
      if (!out.ok) throw new Error(out.detail || out.reason || 'could not save');
      a.transcript = out.text;
      a.transcriptState = 'ok';
    } catch (err) {
      save.disabled = false;
      save.textContent = 'Save';
      box.title = String(err?.message ?? err);
      return;
    }
    renderAttachStrip();
  });

  box.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); renderAttachStrip(); }
    // Enter saves; Shift-Enter is a newline, the same bargain as the composer.
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); save.click(); }
  });

  row.appendChild(save);
  row.appendChild(cancel);
  words.appendChild(box);
  words.appendChild(row);
  box.focus();
  box.select();
}

/**
 * Record → convert → upload → transcribe. One button, four steps, and the
 * button says which step it is on, because a control that looks identical
 * while it works is a control people press twice.
 */
let _recording = null;

async function toggleVoiceNote() {
  const btn = document.getElementById('record-btn');
  if (!btn) return;

  if (_recording) {
    const handle = _recording;
    _recording = null;
    btn.classList.remove('is-recording');
    btn.setAttribute('aria-label', 'Record a voice note');
    btn.title = 'Working on it…';
    const blob = await handle.stop();
    if (blob) await attachVoiceNote(blob);
    btn.title = 'Record a voice note';
    return;
  }

  try {
    const { startRecording } = await import('./voice-recorder.js');
    _recording = await startRecording({
      onTick: (_secs, label) => {
        btn.title = `Recording ${label} — click to stop`;
        btn.setAttribute('aria-label', `Recording ${label}. Click to stop.`);
      },
    });
    btn.classList.add('is-recording');
    btn.title = 'Recording — click to stop';
  } catch (err) {
    _recording = null;
    // The common case by far is a denied microphone permission, so it gets
    // said in those words rather than as a DOMException name.
    const denied = /NotAllowed|Permission/i.test(String(err?.name ?? err));
    appendErrorMessage(denied
      ? 'I need permission to use the microphone before I can hear a voice note.'
      : `Couldn't start recording: ${err?.message ?? err}`);
  }
}

async function attachVoiceNote(blob) {
  state.pendingAttachments ||= [];
  // Capped like images are. Uncapped, this uploaded before checking anything —
  // twenty notes at up to 24 MB each is half a gigabyte written to disk from
  // one message, and only the newest four would have been transcribed anyway
  // (ensureTranscribed's budget), so the rest would ride as "haven't listened
  // to this one yet" and never be heard.
  const notes = state.pendingAttachments.filter(a => a.kind === 'audio').length;
  if (notes >= VOICE_NOTES_MAX_PER_MESSAGE) {
    appendErrorMessage(`I can listen to up to ${VOICE_NOTES_MAX_PER_MESSAGE} voice notes in one message.`);
    return;
  }
  try {
    const { toWav } = await import('./voice-recorder.js');
    const wav = await toWav(blob);
    const qs = new URLSearchParams();
    if (state.sessionId) qs.set('sessionId', state.sessionId);
    const res = await fetch(`/api/media${qs.toString() ? `?${qs}` : ''}`, {
      method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav,
    });
    if (!res.ok) {
      let msg = `upload failed (${res.status})`;
      try { msg = (await res.json())?.error || msg; } catch { /* keep */ }
      throw new Error(msg);
    }
    const meta = await res.json();
    const entry = { id: meta.slugs?.[0] || meta.id, sha: meta.id, kind: 'audio', transcriptState: 'pending' };
    state.pendingAttachments.push(entry);
    renderAttachStrip();

    // Transcribe after the chip exists, so my human sees the note land
    // immediately and the words arrive under it — rather than staring at
    // nothing for however long a cold model load takes.
    await transcribePending(entry);
  } catch (err) {
    appendErrorMessage(`Couldn't attach that voice note: ${err?.message ?? err}`);
  }
}

// A small search popover for tagging a pending image to a graph node.
let _tagPickerEl = null;
function closeTagPicker() { if (_tagPickerEl) { _tagPickerEl.remove(); _tagPickerEl = null; } }
function openTagPicker(attachment, anchorChip) {
  closeTagPicker();
  const pop = document.createElement('div');
  pop.className = 'tag-picker';
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'Search people, pets, places…';
  input.setAttribute('aria-label', 'Search the graph to tag this image');
  const results = document.createElement('div');
  results.className = 'tag-picker-results';
  pop.appendChild(input);
  pop.appendChild(results);
  document.body.appendChild(pop);
  _tagPickerEl = pop;
  // Position under the chip.
  const r = anchorChip.getBoundingClientRect();
  pop.style.left = `${Math.min(r.left, window.innerWidth - 260)}px`;
  pop.style.top  = `${r.bottom + 4}px`;
  input.focus();

  let seq = 0, timer = null;
  const runSearch = async () => {
    const q = input.value.trim();
    if (!q) { results.innerHTML = ''; return; }
    const mine = ++seq;
    try {
      const data = await (await fetch(`/api/entity/graph/search?query=${encodeURIComponent(q)}&limit=8`)).json();
      if (mine !== seq) return;   // a newer query superseded this one
      // Search returns { results: [{ node:{id,label,type,description}, score }] };
      // tolerate a bare-node shape too.
      const raw = Array.isArray(data?.results) ? data.results : (Array.isArray(data?.nodes) ? data.nodes : []);
      const nodes = raw.map(r => r?.node ?? r).filter(n => n && n.id);
      results.innerHTML = '';
      if (!nodes.length) { results.innerHTML = '<div class="tag-picker-empty">No matches. The Familiar can also tag it in chat.</div>'; return; }
      for (const n of nodes) {
        const item = document.createElement('button');
        item.type = 'button';
        item.className = 'tag-picker-item';
        item.textContent = `${n.label ?? n.id}${n.type ? ` · ${n.type}` : ''}`;
        item.addEventListener('click', () => linkPendingToNode(attachment, n));
        results.appendChild(item);
      }
    } catch { results.innerHTML = '<div class="tag-picker-empty">Couldn\'t reach the graph.</div>'; }
  };
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(runSearch, 220); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeTagPicker(); });
  // Dismiss on outside click (next tick so this opening click doesn't close it).
  setTimeout(() => {
    const onDoc = (e) => { if (_tagPickerEl && !_tagPickerEl.contains(e.target)) { closeTagPicker(); document.removeEventListener('mousedown', onDoc); } };
    document.addEventListener('mousedown', onDoc);
  }, 0);
}

async function linkPendingToNode(attachment, node) {
  try {
    const res = await fetch(`/api/media/${encodeURIComponent(attachment.id)}/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nodeId: node.id, label: node.label ?? node.id, kind: node.type ?? '' }),
    });
    if (res.ok) { attachment.tagLabel = node.label ?? node.id; renderAttachStrip(); }
  } catch { /* non-blocking */ }
  closeTagPicker();
}

// ── Mood-tagged send (§6, T-D) ───────────────────────────────────────────────
// The 3×3 circumplex palette: rows are mood clusters (bright/okay → wound-up →
// worn-down), loosely high→low energy. Keys MUST match the Mood template enum
// (unruh/.../templates/trackers/mood.json) — Unruh's validate_entry is the gate.
// LEARNING-ONLY: a tag rides beside the turn (never in `messages`), feeds the
// Mood tracker + memorization corpus, and never reaches a live prompt (T1).
// Each mood carries a plain valence+energy `hint` shown on hover (and folded
// into the aria-label) so the palette is parseable — a chip reads "energized"
// but hovering says what that means on the mood/energy axes.
const MOOD_PALETTE = [
  { key: 'energized', emoji: '😄', row: 'bright', hint: 'good mood, high energy' },
  { key: 'good',      emoji: '🙂', row: 'bright', hint: 'good mood, steady energy' },
  { key: 'calm',      emoji: '😌', row: 'bright', hint: 'good mood, low energy' },
  { key: 'stressed',  emoji: '😣', row: 'wound',  hint: 'strained mood, high energy' },
  { key: 'angry',     emoji: '😠', row: 'wound',  hint: 'angry mood, high energy' },
  { key: 'raw',       emoji: '💔', row: 'wound',  hint: 'hurting mood, high energy' },
  { key: 'low',       emoji: '😔', row: 'worn',   hint: 'low mood, low energy' },
  { key: 'numb',      emoji: '😶', row: 'worn',   hint: 'flat mood, low energy' },
  { key: 'done',      emoji: '😤', row: 'worn',   hint: 'fed-up mood, low energy' },
];
const MOOD_ONBOARD_MS = 14 * 24 * 3600 * 1000;   // soft-lock window: 14 days

// Within the soft-lock window from the stamp → mood-send is primary and shown
// regardless of the toggle. A stamp in the past (existing installs) or older
// than 14 days → not onboarding, so `moodSendEnabled` governs. Pure.
function moodSendInOnboarding(onboardedAt, now = Date.now()) {
  if (!Number.isFinite(onboardedAt)) return false;
  const age = now - onboardedAt;
  return age >= 0 && age < MOOD_ONBOARD_MS;
}

// Is the mood palette shown this render? Soft-lock window forces it on;
// otherwise the opt-in toggle decides. Pure.
function moodSendVisible(settings, now = Date.now()) {
  if (!settings) return false;
  if (moodSendInOnboarding(settings.moodSendOnboardedAt, now)) return true;
  return settings.moodSendEnabled === true;
}

// Stamp the onboarding window once, on the first boot that lacks it. A FRESH
// install (no prior turns) starts the 14-day soft lock with the toggle on; an
// EXISTING install (has history) is stamped into the past with the toggle off —
// pure opt-in, so mood-send never takes over a composer they've been using.
// Mutates + returns the settings object. Idempotent once stamped.
function ensureMoodOnboarding(s, now = Date.now()) {
  if (!s || s.moodSendOnboardedAt != null) return s;
  const fresh = (s.turnCount ?? 0) === 0 && !(Array.isArray(s.messages) && s.messages.length);
  if (fresh) {
    s.moodSendOnboardedAt = now;
    if (s.moodSendEnabled == null) s.moodSendEnabled = true;
  } else {
    s.moodSendOnboardedAt = now - MOOD_ONBOARD_MS - 1;
    if (s.moodSendEnabled == null) s.moodSendEnabled = false;
  }
  return s;
}

let _closeMoodPalette = () => {};
function closeMoodPalette() { try { _closeMoodPalette(); } catch { /* not initialised */ } }

// Build the palette grid, wire the toggle + the Settings checkbox, and set the
// initial visibility (soft-lock window forces it on and opens it once; otherwise
// the opt-in toggle decides). Plain send is untouched — the palette is additive.
function initMoodSend() {
  const panel  = $('mood-palette');
  const btn    = $('mood-btn');
  if (!panel || !btn) return;

  ensureMoodOnboarding(state);
  saveSettings();

  // Render the 3×3 grid once, from the shared palette definition.
  panel.innerHTML = '';
  for (const m of MOOD_PALETTE) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = `mood-chip mood-row-${m.row}`;
    chip.dataset.mood = m.key;
    chip.title = m.hint ? `${m.key} — ${m.hint}` : m.key;
    chip.setAttribute('aria-label', m.hint ? `Send with mood: ${m.key} (${m.hint})` : `Send with mood: ${m.key}`);
    chip.innerHTML = `<span class="mood-emoji" aria-hidden="true">${m.emoji}</span><span class="mood-key">${esc(m.key)}</span>`;
    chip.addEventListener('click', () => {
      const input = $('user-input');
      const text  = input.value;
      input.value = '';
      autoResize(input);
      setOpen(false);
      sendMessage(text, m.key);
    });
    panel.appendChild(chip);
  }

  const setOpen = (open) => {
    panel.classList.toggle('hidden', !open);
    btn.setAttribute('aria-pressed', open ? 'true' : 'false');
  };
  _closeMoodPalette = () => setOpen(false);

  btn.addEventListener('click', () => setOpen(panel.classList.contains('hidden')));

  // The toggle BUTTON shows only while mood-send is visible; hiding it also
  // collapses the panel. Re-checked whenever the Settings toggle flips.
  const applyMoodVisibility = () => {
    const visible = moodSendVisible(state);
    btn.classList.toggle('hidden', !visible);
    if (!visible) setOpen(false);
  };
  applyMoodVisibility();
  // During the onboarding window, open the palette ONCE on load so it's found.
  if (moodSendInOnboarding(state.moodSendOnboardedAt)) setOpen(true);

  const toggle = $('mood-send-toggle');
  if (toggle) toggle.addEventListener('change', () => {
    state.moodSendEnabled = toggle.checked;
    saveSettings();
    applyMoodVisibility();
  });
  window.addEventListener('mood-send-changed', applyMoodVisibility);
}

async function sendMessage(userInput, moodTag = null) {
  userInput = userInput.trim();
  // Snapshot the pending images (vision) and clear the composer strip — an
  // image-only turn (empty text) is allowed, so only bail when there's neither.
  const attachments = (state.pendingAttachments || []).filter(a => a && a.id);
  if (!userInput && !attachments.length) return;
  clearPendingAttachments();

  if (providerNeedsKey(state.provider) && !state.apiKey.trim()) {
    appendErrorMessage('Enter your API key in the Settings panel first.');
    return;
  }
  if (!state.model.trim()) {
    appendErrorMessage('Enter a model name in the Settings panel.');
    return;
  }

  // Cancel any in-flight request
  if (abortController) {
    abortController.abort();
    abortController = null;
  }

  // Update session timing: measure gap since last message, refresh lastMessage,
  // and reset the 3-hour inactivity countdown.
  const now = new Date().toISOString();
  elapsedTime       = lastMessage ? (Date.now() - new Date(lastMessage).getTime()) : 0;
  // M8: capture the previous timestamp BEFORE overwriting so the server
  // can compute idle duration server-side. Sent as lastUserMessageAt in
  // round-0 bodies.
  const prevUserMessageAt = lastMessage;
  lastMessage       = now;
  state.lastMessage = now;
  saveSettings();
  resetSessionTimeout();

  const userTimestamp = now;
  _turnSpeaker = takeTurnSpeaker();
  const apiMessages   = buildApiMessages(userInput, userTimestamp, attachments);
  lastSentMessages    = apiMessages;
  lastThalamus = null; // wait for the live answer to populate this

  // The turn, and my human's message saved the moment it's sent (persist-first,
  // turn-record.js): a turn that breaks off can no longer lose their words.
  const turn = newTurn({ content: userInput, timestamp: userTimestamp, attachments, moodTag, speaker: _turnSpeaker });
  appendUserMessage(userInput, userTimestamp, attachments, _turnSpeaker);
  state.messages.push(storedUserOf(turn));
  saveHistory();
  // Claim this as the ward's active private conversation, so their next Discord
  // DM continues THIS session (auto-unify). Fire-and-forget; gated on the toggle.
  claimActiveSession(state.sessionId);
  await runTurn(apiMessages, turn, { prevUserMessageAt, moodTag });
}

// ── Turn record (0.14.106, src/sessions/turn-record.js) ─────────
// The server records each turn into the session log as it goes: my human's
// message first, each tool round as it finishes, the reply, or a cut-off note.
// So a turn that breaks off keeps what it did, and one whose tools already ran
// is never sent again (the server answers 409 with its record instead). These
// are the browser's halves of that.
let _turnInFlight = null;   // the turnId being answered; the session poller waits for it
let _rerenderAfterTurn = false;   // an earlier turn's record was folded in mid-turn; redraw once this one lands

class TurnSettledError extends Error {
  constructor(message, { messages = [], stillRunning = false } = {}) {
    super(message);
    this.name = 'TurnSettledError';
    this.messages = messages;
    this.stillRunning = stillRunning;
  }
}

// The last message's turn when it's my human's with nothing after it: a turn
// that may still be finishing. Mirrors unansweredTurnId in turn-record.js (this
// is a classic script, so it can't import it).
function unansweredTurnIdIn(messages) {
  const last = messages[messages.length - 1];
  return last?.role === 'user' && typeof last.turnId === 'string' ? last.turnId : null;
}

function newTurn({ content, timestamp, attachments, moodTag, speaker }) {
  const prevTurnId = unansweredTurnIdIn(state.messages);
  return {
    sessionId: state.sessionId,
    turnId: generateId(),
    replyMessageId: generateId(),
    location: { platform: 'web', label: 'Web chat' },
    userMessage: {
      id: generateId(), content, timestamp,
      ...(Array.isArray(attachments) && attachments.length ? { attachments } : {}),
      ...(moodTag ? { moodTag } : {}),
      ...(speaker ? { speaker } : {}),
    },
    ...(prevTurnId ? { prevTurnId } : {}),
  };
}

const storedUserOf = (turn) => ({ role: 'user', ...turn.userMessage, turnId: turn.turnId });

// The `turn` field of a request: a second send of the same turn says so.
function turnField(turn, clientAttempt) {
  if (!turn) return {};
  const again = (clientAttempt?.attempt ?? 0) > 0 || (clientAttempt?.connIdx ?? 0) > 0 || turn.retry === true;
  return { turn: again ? { ...turn, retry: true } : turn };
}

// A 409 from /api/chat means this turn won't run (again): its tools already ran,
// or an earlier send is still answering it. The error to throw, or null.
function turnRefusalFrom(status, body) {
  if (status !== 409 || !body || typeof body !== 'object') return null;
  if (body._turnAlreadyRan) return new TurnSettledError('That message already ran its tools.', { messages: body._turnAlreadyRan.messages });
  if (body._turnStillRunning) return new TurnSettledError('That message is still being answered.', { stillRunning: true });
  return null;
}

// Add stored messages to the conversation, each only once (by id): a message
// already here is replaced in place, a new one goes at the end. Returns the count.
function commitTurnMessages(messages) {
  let n = 0;
  for (const m of (Array.isArray(messages) ? messages : [])) {
    if (!m || typeof m !== 'object') continue;
    const at = m.id ? state.messages.findIndex(x => x.id === m.id) : -1;
    if (at >= 0) state.messages[at] = m;
    else { state.messages.push(m); n++; }
  }
  return n;
}

// Fold a turn's stored messages in right after that turn's message from my
// human, skipping any already here (the turn before this one, when the server
// had it and this page didn't). Returns how many were added.
function spliceTurnMessages(turnId, messages) {
  const known = new Set(state.messages.map(m => m.id).filter(Boolean));
  const fresh = (Array.isArray(messages) ? messages : []).filter(m => m && m.id && !known.has(m.id) && m.role !== 'user');
  if (!fresh.length) return 0;
  let at = state.messages.findIndex(m => m.role === 'user' && m.turnId === turnId);
  if (at < 0) return 0;
  at++;
  while (at < state.messages.length && state.messages[at].turnId === turnId) at++;
  state.messages.splice(at, 0, ...fresh);
  return fresh.length;
}

// Ask the server what a turn recorded (it waits for one still finishing) and
// show it. Never throws; returns how many messages were added.
async function reconcileTurn(turnId) {
  try {
    const r = await fetch(`/api/sessions/${encodeURIComponent(state.sessionId)}/turns/${encodeURIComponent(turnId)}`);
    if (!r.ok) return 0;
    const data = await r.json();
    const added = spliceTurnMessages(turnId, data?.messages);
    if (added) { renderAllMessages(); saveHistory(); }
    return added;
  } catch { return 0; }
}

// On load: the conversation ends on my human's message with nothing after it.
// Whatever the server recorded of that turn comes in; if it recorded nothing,
// the message gets a "Try again".
async function showUnansweredTurn() {
  const turnId = unansweredTurnIdIn(state.messages);
  if (!turnId || _turnInFlight) return;
  // A Discord message in a shared session is the Discord side's to answer.
  if (state.messages[state.messages.length - 1]?.authorId) return;
  await reconcileTurn(turnId);
  if (unansweredTurnIdIn(state.messages) === turnId && !_turnInFlight) {
    appendErrorMessage('No reply came back for this message.', { retryTurnId: turnId });
  }
}

// A message that got no reply and ran no tools, sent again as the same turn
// (the server never runs a turn twice once its tools ran).
async function retryTurn(turnId) {
  const user = state.messages.find(m => m.role === 'user' && m.turnId === turnId);
  if (!user || _turnInFlight) return;
  const { role: _r, turnId: _t, ...userMessage } = user;
  const turn = {
    sessionId: state.sessionId, turnId, replyMessageId: generateId(),
    location: { platform: 'web', label: 'Web chat' }, userMessage, retry: true,
  };
  _turnSpeaker = user.speaker ?? null;
  const apiMessages = buildApiMessages(user.content, user.timestamp, user.attachments ?? null, { excludeId: user.id });
  lastSentMessages = apiMessages;
  lastThalamus = null;
  await runTurn(apiMessages, turn, { prevUserMessageAt: null, moodTag: user.moodTag ?? null });
}

// One turn's request and everything around it: status, the retry ladder, and
// what my human sees when it doesn't finish.
async function runTurn(apiMessages, turn, { prevUserMessageAt = null, moodTag = null } = {}) {
  const userInput = turn.userMessage.content;
  setInputLocked(true);
  setTyping(true);
  setStatus('busy');
  _turnInFlight = turn.turnId;

  const sendStart = performance.now();
  debugRecord('send', `provider=${state.provider} model=${state.model} streaming=${state.streaming} msgs=${apiMessages.length} input=${userInput.length}ch`);
  try {
    _roundCapHitThisTurn = false;
    _unbackedClaimNoteThisTurn = null;
    _rolloverThisTurn = null;
    // Counted before the turn so read-aloud-by-default can tell a NEW reply
    // from the last one; see speakLatestReply.
    _speakButtonsBeforeTurn = document.querySelectorAll('.msg-speak-btn').length;
    removeContinueRoundsOffer();   // a new turn supersedes any standing offer
    // With someone else present the reply comes whole: the server checks it
    // for what stays between us before it's shown, and a stream would be on
    // screen before any check could run (0.14.122).
    if (state.streaming && !sessionIsSharedRoom()) {
      await doStreamingRequest(apiMessages, turn, prevUserMessageAt, moodTag);
    } else {
      await doNonStreamingRequest(apiMessages, turn, prevUserMessageAt, moodTag);
    }
    if (_roundCapHitThisTurn) offerContinueRounds();
    // After this turn has fully finished (input unlocked), not inside it: the
    // message is sent again as a turn of its own in the new conversation.
    if (_rolloverThisTurn) { const ro = _rolloverThisTurn; _rolloverThisTurn = null; setTimeout(() => { followRollover(ro, userInput); }, 0); }
    if (_unbackedClaimNoteThisTurn) {
      // Stored server-side under the same id, so a later reload never doubles it.
      if (commitTurnMessages([_unbackedClaimNoteThisTurn])) { appendAppNoteEl(_unbackedClaimNoteThisTurn); saveHistory(); }
      _unbackedClaimNoteThisTurn = null;
    }
    if (state.readAloudByDefault) speakLatestReply(_speakButtonsBeforeTurn);
    setStatus('ok');
    state.turnCount = (state.turnCount ?? 0) + 1;
    debugRecord('recv', `ok in ${Math.round(performance.now() - sendStart)}ms thalamus=${lastThalamus ? `static=${(lastThalamus.static ?? '').length}ch dynamic=${(lastThalamus.dynamic ?? '').length}ch@d${lastThalamus.depth}` : 'none'}`);
    // M5: feed this turn's engagement into Unruh's interest layer.
    // Fire-and-forget — never blocks the UI or surfaces errors.
    recordTopicEngagement();
  } catch (err) {
    setTyping(false);
    if (err.name === 'AbortError') {
      debugRecord('recv', `aborted after ${Math.round(performance.now() - sendStart)}ms`);
    } else if (err.name === 'TurnSettledError' || err.toolsRan) {
      // The turn's tools ran and it broke off (or a send of it already had):
      // never sent again. What it recorded is shown, and going on is a new turn.
      if (err.messages?.length) { spliceTurnMessages(turn.turnId, err.messages); renderAllMessages(); saveHistory(); }
      else if (!err.stillRunning) await reconcileTurn(turn.turnId);
      if (err.stillRunning) appendErrorMessage('That message is still being answered. Its reply will show here when it lands.');
      else offerContinueRounds('cut-off');
      setStatus('err');
      debugRecord('recv', `turn ${err.stillRunning ? 'still running elsewhere' : 'cut off after its tools ran'} (${Math.round(performance.now() - sendStart)}ms): ${err.message}`);
    } else {
      // Belt-and-braces: err.message *should* be a string thanks to
      // extractErrorText, but if some other throw site still hands
      // us a non-string we coerce sensibly rather than printing
      // "[object Object]" in the diagnostic.
      const errText = typeof err.message === 'string' && err.message
        ? err.message
        : (() => { try { return JSON.stringify(err); } catch { return String(err); } })();
      // My human's message is saved and nothing ran, so it can go again as is.
      appendErrorMessage(errText || 'Request failed.', { retryTurnId: turn.turnId });
      setStatus('err');
      debugRecord('recv', `FAILED after ${Math.round(performance.now() - sendStart)}ms: ${errText}`);
    }
  } finally {
    if (_turnInFlight === turn.turnId) _turnInFlight = null;
    setInputLocked(false);
    $('user-input').focus();
    abortController = null;
  }
}

/**
 * M5 weight instrumentation. After a turn completes, attribute the
 * engagement to whatever topics are currently open (state.topics with
 * endIndex === null) and post it to the server, which translates the
 * signals into an interest-weight delta and bumps Unruh.
 *
 * Topic attribution uses the user's manual topic markers — approach
 * (a) from the plan. No topic markers open → nothing to attribute, so
 * we no-op (weights only accrue for marked topics until the LLM-based
 * detector of approach (b) lands).
 *
 * Signals sent per topic:
 *   - responseChars: length of this turn's assistant reply (token-
 *     volume proxy; shared across all open topics for the turn).
 *   - spanMessages: how many messages the topic has been open for
 *     (persistence proxy).
 *
 * Fully fire-and-forget: any failure is swallowed so interest
 * bookkeeping can never disrupt the conversation.
 */
function recordTopicEngagement() {
  try {
    const openTopics = state.topics.filter(t => t.endIndex === null);
    if (openTopics.length === 0) return;

    // Length of this turn's final assistant reply. Stop at the FIRST
    // assistant message scanning back from the end — that's this
    // turn's answer. (Don't skip an empty one and walk into a prior
    // turn's reply, which would over-attribute the token-volume
    // signal. An empty final reply legitimately means zero token
    // volume; persistence still counts.)
    let responseChars = 0;
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const m = state.messages[i];
      if (m.role === 'assistant') {
        responseChars = typeof m.content === 'string' ? m.content.length : 0;
        break;
      }
    }

    const topics = openTopics.map(t => ({
      label:        t.label,
      spanMessages: Math.max(1, state.messages.length - t.startIndex),
    }));

    fetch('/api/interest/engage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topics, responseChars }),
    }).catch(() => { /* best-effort — interest accrual is non-critical */ });
  } catch { /* never let bookkeeping break the turn */ }
}

/**
 * One streaming attempt against a single connection. The server runs the
 * tool-call loop; we render its `_toolRound` events as collapsible blocks
 * and stream content deltas into assistant shells. DOM side effects
 * accumulate during the attempt and are returned so the caller can roll
 * them back on a failed attempt before retrying. Throws on HTTP /
 * network / abort / loop errors.
 */
async function attemptStreamingOnce(conn, apiMessages, domArtifacts, userInput, prevUserMessageAt, moodTag = null, clientAttempt = null, turn = null, progress = { pendingMsgs: [] }) {
  // tool_call + tool_result messages to commit; the caller holds the same array
  // (progress), so the rounds that arrived survive a stream that breaks after them.
  const pendingMsgs = progress.pendingMsgs;
  const toolUseEls  = domArtifacts; // shared array - caller can roll back on error
  let   shell       = null;
  let   fullContent = '';

  abortController = new AbortController();
  const response = await fetch('/api/chat', {
    method: 'POST',
    signal: abortController.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider:    conn.provider,
      apiKey:      conn.apiKey,
      baseUrl:     conn.baseUrl,   // custom/local endpoint (resolved server-side)
      model:       conn.model,
      reasoningEffort: conn.reasoningEffort,   // server resolves (default low for z.ai reasoning models)
      messages:    apiMessages,
      stream:      true,
      // Diagnostics only (turn-log.js): which try this is, and whether an
      // earlier try of this same message already ran tools on the server.
      ...(clientAttempt ? { clientAttempt } : {}),
      temperature: state.temperature,
      max_tokens:  state.maxTokens,
      // `userMessage` carries {{user}}'s actual input so the server
      // never mistakes the post-history prompt for it, regardless of
      // the role that prompt is sent as. One request per user message —
      // the server runs all tool rounds inside it, so threat scoring /
      // last-activity fire exactly once.
      ...(typeof userInput === 'string' && userInput.trim()
          ? { userMessage: userInput }
          : {}),
      // M8: previous user-message timestamp so the server can compute
      // idle duration for bookmark surfacing.
      ...(prevUserMessageAt ? { lastUserMessageAt: prevUserMessageAt } : {}),
      // V3: session audience for knowledge gating. Only sent when there
      // are actual participants or a location set.
      ...((state.sessionAudience?.participants?.length || state.sessionAudience?.location)
          ? { sessionAudience: state.sessionAudience }
          : {}),
      // Mood-tagged send (§6, T-D): the tag rides as its own field — NEVER
      // inside `messages` (T1). Server logs it to the Mood tracker; the
      // provider never sees it.
      ...(typeof moodTag === 'string' && moodTag.trim() ? { moodTag: moodTag.trim() } : {}),
      ...(_turnSpeaker ? { speaker: _turnSpeaker } : {}),
      serverLore: true,
      ...toolLoopPayload(),
      ...turnField(turn, clientAttempt),
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    let parsedBody = null;
    try { parsedBody = JSON.parse(body); } catch { /* non-JSON */ }
    const refusal = turnRefusalFrom(response.status, parsedBody);
    if (refusal) throw refusal;
    throw new Error(parsedBody ? extractErrorText(parsedBody, `API error ${response.status}`) : `API error ${response.status}`);
  }

  const reader  = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';

    for (const line of lines) {
      if (!line.startsWith('data: ')) continue;
      const raw = line.slice(6).trim();
      if (raw === '[DONE]') continue;

      let parsed = null;
      try { parsed = JSON.parse(raw); } catch { continue; /* malformed chunk */ }

      if (parsed._thalamus) {
        lastThalamus = parsed._thalamus;
        continue;
      }
      // My Familiar's face changed as the reply started (avatar piping). The
      // face itself lives in an avatar app, not on this page.
      if (parsed._avatarMood) continue;
      // The turn before this one, as the server recorded it (this page never
      // got it whole). Folded in now; shown once this turn lands.
      if (parsed._priorTurnRecord) {
        if (spliceTurnMessages(parsed._priorTurnRecord.turnId, parsed._priorTurnRecord.messages)) _rerenderAfterTurn = true;
        continue;
      }
      // The tool-round budget ran out mid-reach — offer a one-click "Go on"
      // after the reply lands (a fresh turn carries a fresh budget).
      if (parsed._roundCapHit) {
        _roundCapHitThisTurn = true;
        continue;
      }
      // The conversation got too big for the model and rolled over (pass 3b):
      // after this reply lands, the page moves to the fresh conversation.
      if (parsed._rolledOver || parsed._rolloverFailed) {
        _rolloverThisTurn = { ...(parsed._rolledOver ?? {}), failed: parsed._rolloverFailed ?? null };
        continue;
      }
      // The reply says something was done and no tool ran (claimed-actions.js):
      // the server's stored note, shown under the reply once it lands.
      if (parsed._unbackedClaimNote) {
        _unbackedClaimNoteThisTurn = parsed._unbackedClaimNote;
        continue;
      }
      // The reply so far said something was done with no tool run, so the
      // server is asking once more: it stays as it was, with a note under it,
      // and the next round streams into a fresh bubble (like a tool round).
      if (parsed._claimCheck) {
        const stored = Array.isArray(parsed._claimCheck.messages) ? parsed._claimCheck.messages : [];
        if (stored.length) pendingMsgs.push(...stored);
        else if (fullContent) pendingMsgs.push({ role: 'assistant', content: fullContent, timestamp: new Date().toISOString(), id: generateId() });
        if (shell?.el) toolUseEls.push(shell.el);
        const noteMsg = stored.find(m => m.kind === 'app-note')
          ?? { kind: 'app-note', noteType: 'claim-check', phrases: parsed._claimCheck.phrases ?? [] };
        setTyping(false);
        toolUseEls.push(appendAppNoteEl(noteMsg));
        setTyping(true);
        shell       = null;
        fullContent = '';
        continue;
      }
      // A thinking model streamed its finished answer only in reasoning_content;
      // the server recovered it and sends it once at the end. The stream carried
      // no delta.content, so render this as the reply (else the turn shows empty).
      if (typeof parsed._recoveredReply === 'string' && parsed._recoveredReply) {
        if (!shell) { setTyping(false); shell = appendAssistantShell(new Date().toISOString()); }
        fullContent = parsed._recoveredReply;
        shell.bubble.innerHTML = renderMarkdown(stripDisplayTimestamps(fullContent));
        scrollToBottom();
        continue;
      }
      // A mid-loop upstream failure on the server side - surface it as a
      // normal request error so the retry/fallback ladder handles it.
      if (parsed._loopError) throw new Error(parsed._loopError);

      if (parsed._toolRound) {
        // One server-side tool round: render the collapsible block and
        // record the same message shapes the old client-side loop
        // produced, so history rendering and exports are unchanged.
        const { toolCalls, results, content, timestamp, messages: stored } = parsed._toolRound;
        const roundTs = timestamp || new Date().toISOString();
        const calls = Array.isArray(toolCalls) ? toolCalls : [];
        // The server sends the round as it stored it (turn-record.js); keeping
        // those exact messages means its log and this page never double a round.
        const toolResults = Array.isArray(stored)
          ? stored.filter(m => m?.role === 'tool')
          : (Array.isArray(results) ? results : []).map(r => ({
            role:         'tool',
            tool_call_id: r.tool_call_id,
            content:      r.content,
            timestamp:    roundTs,
            _toolName:    r.name,
            id:           generateId(),
          }));
        if (Array.isArray(stored)) pendingMsgs.push(...stored);
        else {
          pendingMsgs.push({ role: 'assistant', content: content || null, tool_calls: calls, timestamp: roundTs, id: generateId() });
          pendingMsgs.push(...toolResults);
        }
        debugRecord('tool', `server round: ${calls.map(tc => tc?.function?.name).join(', ')}`);

        setTyping(false);
        const tEl = appendToolUseEl(calls, toolResults);
        if (tEl) toolUseEls.push(tEl);
        setTyping(true);

        // Content streamed during a tool round stays visible in its own
        // shell (tracked for rollback); the next round gets a fresh one.
        if (shell?.el) toolUseEls.push(shell.el);
        shell       = null;
        fullContent = '';
        continue;
      }

      const delta = parsed.choices?.[0]?.delta;
      if (typeof delta?.content === 'string' && delta.content.length > 0) {
        if (!shell) {
          setTyping(false);
          shell = appendAssistantShell(new Date().toISOString());
        }
        fullContent += delta.content;
        shell.bubble.innerHTML = renderMarkdown(stripDisplayTimestamps(fullContent));
        scrollToBottom();
      }
    }
  }

  return { content: fullContent, pendingMsgs, finalShell: shell };
}

// A request that broke off after tool rounds reached the page: those tools ran
// on the server, so the turn is never retried or handed to another connection.
// The rounds that arrived are kept (and stay on screen); the caller shows the
// rest of what the server recorded.
function cutOffAfterTools(err, pendingMsgs) {
  clearRetryStatus();
  commitTurnMessages(pendingMsgs);
  saveHistory();
  err.toolsRan = true;
  return err;
}

// Every connection failed on a message of mine: the server sends the app's own
// alert (unreachable.js), which reaches Discord too and brings the crisis
// resources when concern is high. The page has already shown the errors.
function reportNobodyAnswered(tries) {
  fetch('/api/unreachable/reply-failed', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tries }),
  }).then(() => fetchOutbox()).catch(() => { /* the error on the page stands */ });
}

// My last message came back empty. When my answer already came along with my
// tool calls, what's on the page is the whole reply: it's kept, and no empty
// bubble goes under it (turn-end.js on the server). False when nothing was said.
function settleWithNothingToAdd(pendingMsgs, emptyShell = null) {
  if (!pendingMsgs.some(m => m.role === 'assistant' && String(m.content ?? '').trim())) return false;
  setTyping(false);
  emptyShell?.el?.remove();
  commitTurnMessages(pendingMsgs);
  saveHistory();
  if (_rerenderAfterTurn) renderAllMessages(); else refreshTopicGutter();
  notifyNewMessage();
  clearRetryStatus();
  return true;
}

async function doStreamingRequest(apiMessages, turn, prevUserMessageAt, moodTag = null) {
  const userInput = turn.userMessage.content;
  const sequence    = getConnectionSequence();
  if (sequence.length === 0) {
    throw new Error('No usable connection. Set provider, API key, and model in the Settings panel first.');
  }
  const maxRetries = Math.max(0, parseInt(state.maxEmptyRetries, 10) || 0);

  let lastError = null;
  let priorToolsRan = false;   // a failed try of this message had already run tools (diagnostics)
  const failedTries = [];      // what each connection said, when none could answer
  _rerenderAfterTurn = false;

  for (let connIdx = 0; connIdx < sequence.length; connIdx++) {
    const conn = sequence[connIdx];
    if (connIdx > 0) {
      setRetryStatus(`Falling back to "${conn.name}" (${conn.provider} / ${conn.model})…`);
    }

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        setRetryStatus(`Empty response from "${conn.name}". Retrying ${attempt}/${maxRetries}…`);
      }

      const domArtifacts = [];
      const progress = { pendingMsgs: [] };
      let result;
      try {
        result = await attemptStreamingOnce(conn, apiMessages, domArtifacts, userInput, prevUserMessageAt, moodTag, { attempt, connIdx, priorToolsRan }, turn, progress);
      } catch (err) {
        if (err.name === 'AbortError' || err.name === 'TurnSettledError') { clearRetryStatus(); throw err; }
        if (progress.pendingMsgs.length) throw cutOffAfterTools(err, progress.pendingMsgs);
        if (domArtifacts.length) priorToolsRan = true;
        // Roll back any tool-use blocks added during this failed attempt.
        for (const el of domArtifacts) el.remove?.();
        lastError = err;
        if (attempt < maxRetries) {
          setRetryStatus(`Request to "${conn.name}" failed (${err.message}). Retrying ${attempt + 1}/${maxRetries}…`);
          continue;
        }
        failedTries.push({ connection: conn.name, provider: conn.provider, model: conn.model, error: String(err.message ?? err) });
        if (connIdx < sequence.length - 1) {
          appendErrorMessage(`Connection "${conn.name}" failed: ${err.message}. Trying next fallback…`);
          break;
        }
        clearRetryStatus();
        if (failedTries.length === sequence.length) reportNobodyAnswered(failedTries);
        throw err;
      }

      const { content: _rawContent, pendingMsgs, finalShell } = result;
      // Strip any LLM-echoed timestamps at the commit boundary — once here
      // keeps state.messages, the copy button, and memorization all clean.
      const content = stripDisplayTimestamps(_rawContent);
      const trimmed = (content ?? '').trim();
      const usedTools = pendingMsgs.length > 0;

      // Empty response with no tool side-effects → eligible for retry/fallback.
      if (!trimmed && !usedTools) {
        if (finalShell?.el) finalShell.el.remove();
        for (const el of domArtifacts) el.remove?.();
        if (attempt < maxRetries) continue;
        if (connIdx < sequence.length - 1) {
          appendErrorMessage(`Connection "${conn.name}" returned empty responses after ${maxRetries + 1} attempts. Trying next fallback…`);
          break;
        }
        clearRetryStatus();
        throw new Error(`All connections returned empty responses (last: "${conn.name}").`);
      }

      if (!trimmed && settleWithNothingToAdd(pendingMsgs, finalShell)) return;

      // ── Success — commit. ────────────────────────────────────
      let shell = finalShell;
      if (!shell) {
        setTyping(false);
        shell = appendAssistantShell(new Date().toISOString());
        shell.bubble.innerHTML = renderMarkdown(stripDisplayTimestamps(content));
      }
      const ts = shell.timeEl?.getAttribute('datetime') || new Date().toISOString();

      // My human's message is already in (saved when it was sent).
      commitTurnMessages(pendingMsgs);
      commitTurnMessages([{ role: 'assistant', content, timestamp: ts, id: turn.replyMessageId, turnId: turn.turnId }]);
      // Stamp the assistant element's index now that the message is committed,
      // so the "End topic here" button can resolve the correct state index.
      shell.el.dataset.msgIndex = String(state.messages.length - 1);
      saveHistory();
      if (_rerenderAfterTurn) renderAllMessages(); else refreshTopicGutter();
      wireCopyButton(shell.copyBtn, () => content);
      wireSpeakButton(shell.speakBtn, () => content);
      notifyNewMessage();   // reply: pings only if the tab isn't focused
      clearRetryStatus();
      return;
    }
  }

  clearRetryStatus();
  throw lastError || new Error('Request failed and no fallback connections succeeded.');
}

// What I wrote alongside a tool call, as a bubble of its own above the call. A
// streamed turn shows it as it arrives; a turn that comes whole left it out.
function appendRoundWords(content, timestamp) {
  const text = stripDisplayTimestamps(content ?? '').trim();
  if (!text) return null;
  const { el, bubble, copyBtn, speakBtn } = appendAssistantShell(timestamp);
  bubble.innerHTML = renderMarkdown(text);
  wireCopyButton(copyBtn, () => text);
  wireSpeakButton(speakBtn, () => text);
  return el;
}

async function attemptNonStreamingOnce(conn, apiMessages, domArtifacts, userInput, prevUserMessageAt, moodTag = null, clientAttempt = null, turn = null) {
  const pendingMsgs = [];

  abortController = new AbortController();
  const response = await fetch('/api/chat', {
    method: 'POST',
    signal: abortController.signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      provider:    conn.provider,
      apiKey:      conn.apiKey,
      baseUrl:     conn.baseUrl,   // custom/local endpoint (resolved server-side)
      model:       conn.model,
      reasoningEffort: conn.reasoningEffort,   // server resolves (default low for z.ai reasoning models)
      messages:    apiMessages,
      stream:      false,
      ...(clientAttempt ? { clientAttempt } : {}),   // diagnostics only (turn-log.js)
      temperature: state.temperature,
      max_tokens:  state.maxTokens,
      // `userMessage` carries {{user}}'s actual input — see
      // attemptStreamingOnce for the full rationale.
      ...(typeof userInput === 'string' && userInput.trim()
          ? { userMessage: userInput }
          : {}),
      ...(prevUserMessageAt ? { lastUserMessageAt: prevUserMessageAt } : {}),
      ...((state.sessionAudience?.participants?.length || state.sessionAudience?.location)
          ? { sessionAudience: state.sessionAudience }
          : {}),
      // Mood-tagged send (§6, T-D): the tag rides as its own field — NEVER
      // inside `messages` (T1). Server logs it to the Mood tracker; the
      // provider never sees it.
      ...(typeof moodTag === 'string' && moodTag.trim() ? { moodTag: moodTag.trim() } : {}),
      ...(_turnSpeaker ? { speaker: _turnSpeaker } : {}),
      serverLore: true,
      ...toolLoopPayload(),
      ...turnField(turn, clientAttempt),
    }),
  });

  const roundTs = new Date().toISOString();
  setTyping(false);

  const data = await response.json();
  const refusal = turnRefusalFrom(response.status, data);
  if (refusal) throw refusal;
  if (!response.ok || data.error) {
    throw new Error(extractErrorText(data, `API error ${response.status}`));
  }
  if (data._thalamus) lastThalamus = data._thalamus;
  if (data._roundCapHit) _roundCapHitThisTurn = true;
  if (data._rolledOver || data._rolloverFailed) _rolloverThisTurn = { ...(data._rolledOver ?? {}), failed: data._rolloverFailed ?? null };
  if (data._unbackedClaimNote) _unbackedClaimNoteThisTurn = data._unbackedClaimNote;
  if (data._priorTurnRecord && spliceTurnMessages(data._priorTurnRecord.turnId, data._priorTurnRecord.messages)) _rerenderAfterTurn = true;

  // The rounds exactly as the server stored them (turn-record.js), when it sent
  // its record: my human's message and the reply are committed elsewhere.
  const storedRounds = Array.isArray(data._turnRecord?.messages)
    ? data._turnRecord.messages.filter(m => m.role === 'tool' || (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length))
    : null;
  if (storedRounds) {
    pendingMsgs.push(...storedRounds);
    for (const m of storedRounds) {
      if (m.role !== 'assistant') continue;
      const ids = new Set((m.tool_calls ?? []).map(tc => tc?.id));
      const wEl = appendRoundWords(m.content, m.timestamp);
      if (wEl) domArtifacts.push(wEl);
      const tEl = appendToolUseEl(m.tool_calls, storedRounds.filter(r => r.role === 'tool' && ids.has(r.tool_call_id)));
      if (tEl) domArtifacts.push(tEl);
    }
  }

  // Server-side tool rounds: render each as a collapsible block and
  // record the same message shapes the old client-side loop produced.
  for (const round of (storedRounds ? [] : (Array.isArray(data._toolRounds) ? data._toolRounds : []))) {
    const ts    = round.timestamp || roundTs;
    const calls = Array.isArray(round.toolCalls) ? round.toolCalls : [];
    const toolResults = (Array.isArray(round.results) ? round.results : []).map(r => ({
      role:         'tool',
      tool_call_id: r.tool_call_id,
      content:      r.content,
      timestamp:    ts,
      _toolName:    r.name,
      id:           generateId(),
    }));
    pendingMsgs.push({ role: 'assistant', content: round.content || null, tool_calls: calls, timestamp: ts, id: generateId() });
    pendingMsgs.push(...toolResults);
    debugRecord('tool', `server round: ${calls.map(tc => tc?.function?.name).join(', ')}`);
    const wEl = appendRoundWords(round.content, ts);
    if (wEl) domArtifacts.push(wEl);
    const tEl = appendToolUseEl(calls, toolResults);
    if (tEl) domArtifacts.push(tEl);
  }

  const message = data.choices?.[0]?.message;
  return { content: message?.content ?? '', pendingMsgs, timestamp: roundTs };
}

async function doNonStreamingRequest(apiMessages, turn, prevUserMessageAt, moodTag = null) {
  const userInput = turn.userMessage.content;
  const sequence    = getConnectionSequence();
  if (sequence.length === 0) {
    throw new Error('No usable connection. Set provider, API key, and model in the Settings panel first.');
  }
  const maxRetries = Math.max(0, parseInt(state.maxEmptyRetries, 10) || 0);

  let lastError = null;
  let priorToolsRan = false;   // a failed try of this message had already run tools (diagnostics)
  const failedTries = [];      // what each connection said, when none could answer
  _rerenderAfterTurn = false;

  for (let connIdx = 0; connIdx < sequence.length; connIdx++) {
    const conn = sequence[connIdx];
    if (connIdx > 0) {
      setRetryStatus(`Falling back to "${conn.name}" (${conn.provider} / ${conn.model})…`);
    }

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (attempt > 0) {
        setRetryStatus(`Empty response from "${conn.name}". Retrying ${attempt}/${maxRetries}…`);
      }

      const domArtifacts = [];
      let result;
      try {
        result = await attemptNonStreamingOnce(conn, apiMessages, domArtifacts, userInput, prevUserMessageAt, moodTag, { attempt, connIdx, priorToolsRan }, turn);
      } catch (err) {
        // A non-streamed turn arrives whole or not at all, so the page can't
        // know whether tools ran; the next send of it asks the server, which
        // refuses (TurnSettledError) if they did.
        if (err.name === 'AbortError' || err.name === 'TurnSettledError') { clearRetryStatus(); throw err; }
        if (domArtifacts.length) priorToolsRan = true;
        for (const el of domArtifacts) el.remove?.();
        lastError = err;
        if (attempt < maxRetries) {
          setRetryStatus(`Request to "${conn.name}" failed (${err.message}). Retrying ${attempt + 1}/${maxRetries}…`);
          continue;
        }
        failedTries.push({ connection: conn.name, provider: conn.provider, model: conn.model, error: String(err.message ?? err) });
        if (connIdx < sequence.length - 1) {
          appendErrorMessage(`Connection "${conn.name}" failed: ${err.message}. Trying next fallback…`);
          break;
        }
        clearRetryStatus();
        if (failedTries.length === sequence.length) reportNobodyAnswered(failedTries);
        throw err;
      }

      const { content: _rawContent, pendingMsgs, timestamp } = result;
      const content = stripDisplayTimestamps(_rawContent);
      const trimmed   = (content ?? '').trim();
      const usedTools = pendingMsgs.length > 0;

      if (!trimmed && !usedTools) {
        for (const el of domArtifacts) el.remove?.();
        if (attempt < maxRetries) continue;
        if (connIdx < sequence.length - 1) {
          appendErrorMessage(`Connection "${conn.name}" returned empty responses after ${maxRetries + 1} attempts. Trying next fallback…`);
          break;
        }
        clearRetryStatus();
        throw new Error(`All connections returned empty responses (last: "${conn.name}").`);
      }

      if (!trimmed && settleWithNothingToAdd(pendingMsgs)) return;

      const { el: shellEl, bubble, copyBtn, speakBtn } = appendAssistantShell(timestamp);
      bubble.innerHTML = renderMarkdown(stripDisplayTimestamps(content));
      scrollToBottom();

      // My human's message is already in (saved when it was sent).
      commitTurnMessages(pendingMsgs);
      commitTurnMessages([{ role: 'assistant', content, timestamp, id: turn.replyMessageId, turnId: turn.turnId }]);
      // Stamp the assistant element's index now that the message is committed,
      // so the "End topic here" button can resolve the correct state index.
      shellEl.dataset.msgIndex = String(state.messages.length - 1);
      saveHistory();
      if (_rerenderAfterTurn) renderAllMessages(); else refreshTopicGutter();
      wireCopyButton(copyBtn, () => content);
      wireSpeakButton(speakBtn, () => content);
      notifyNewMessage();   // reply: pings only if the tab isn't focused
      clearRetryStatus();
      return;
    }
  }

  clearRetryStatus();
  throw lastError || new Error('Request failed and no fallback connections succeeded.');
}

// ── Input lock ───────────────────────────────────────────────────
function setInputLocked(locked) {
  $('send-btn').disabled   = locked;
  $('user-input').disabled = locked;
}

// ── Auto-resize textarea ─────────────────────────────────────────
// Cap the textarea height so the conversation above always stays
// scrollable, even while the user is typing a long message. On mobile
// we want a softer cap (40% of viewport) so the composer can't take
// over the screen; on desktop a hard pixel cap is fine.
function autoResizeCapPx() {
  const isMobile = window.matchMedia('(max-width: 767px)').matches;
  const vh = window.visualViewport?.height ?? window.innerHeight;
  return isMobile ? Math.round(vh * 0.4) : 220;
}
function autoResize(el) {
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, autoResizeCapPx()) + 'px';
}

// ── File import ──────────────────────────────────────────────────
let importTargetId = null;

function triggerImport(targetId) {
  importTargetId = targetId;
  const fi = $('file-input');
  fi.value = '';
  fi.click();
}

function handleFileSelected(file) {
  if (!file || !importTargetId) return;
  const reader = new FileReader();
  reader.onload = e => {
    let content = e.target.result;

    // For JSON files, try to extract a common text field
    if (file.name.endsWith('.json')) {
      try {
        const parsed = JSON.parse(content);
        const text = parsed.description ?? parsed.content ?? parsed.text
                  ?? parsed.persona    ?? parsed.profile  ?? parsed.prompt
                  ?? parsed.system     ?? parsed.character;
        content = (typeof text === 'string') ? text : JSON.stringify(parsed, null, 2);
      } catch { /* not valid JSON — use raw text */ }
    }

    const target = $(importTargetId);
    if (target) {
      target.value = content;
      target.dispatchEvent(new Event('input'));
      target.focus();
    }
    importTargetId = null;
  };
  reader.readAsText(file, 'UTF-8');
}

// ── Chat export ──────────────────────────────────────────────────
function exportChat() {
  if (!state.messages.length) {
    alert('No messages to export.');
    return;
  }

  let md = `# Proto-Familiar — Chat Export\n\n`;
  md += `**Date:** ${new Date().toLocaleString()}  \n`;
  md += `**Provider:** ${state.provider}  \n`;
  md += `**Model:** ${state.model}  \n\n`;
  md += `---\n\n`;

  for (const msg of state.messages) {
    if (isToolPlumbing(msg)) continue; // role=tool + assistant tool_call carriers

    const label = msg.role === 'user' ? '**User**' : '**Assistant**';
    const tsStr = msg.timestamp ? ` _(${new Date(msg.timestamp).toLocaleString()})_` : '';
    md += `${label}${tsStr}\n\n${msg.content ?? ''}\n\n---\n\n`;
  }

  const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
  const url  = URL.createObjectURL(blob);
  const a    = Object.assign(document.createElement('a'), {
    href:     url,
    download: `familiar-${Date.now()}.md`,
  });
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// ── Settings sync ────────────────────────────────────────────────
function readSettingsFromUI() {
  state.provider          = $('provider-select').value;
  state.apiKey            = $('api-key').value;
  rememberProviderApiKey(state.provider, state.apiKey);
  if ($('base-url-input')) state.baseUrl = $('base-url-input').value.trim();
  state.model             = $('model-input').value.trim();
  state.streaming         = $('streaming-toggle').checked;
  state.temperature       = parseFloat($('temperature').value);
  state.maxTokens         = parseInt($('max-tokens').value, 10);
  {
    const v = parseInt($('thalamus-dynamic-depth')?.value, 10);
    state.thalamusDynamicDepth = Number.isFinite(v) && v >= 1 && v <= 50 ? v : 4;
  }
  if ($('handoff-toggle')) state.handoffEnabled = $('handoff-toggle').checked;
  if ($('pondering-toggle')) state.ponderingEnabled = $('pondering-toggle').checked;
  if ($('pondering-scale')) {
    const n = parseFloat($('pondering-scale').value);
    state.ponderingIntervalScale = Number.isFinite(n) && n >= 1 && n <= 10 ? n : 1;
  }
  if ($('project-sittings')) {
    const n = parseInt($('project-sittings').value, 10);
    state.projectSittingsPerDay = Number.isFinite(n) ? Math.max(0, Math.min(8, n)) : 2;
  }
  if ($('pondering-thread-chance')) {
    const n = parseInt($('pondering-thread-chance').value, 10);
    state.ponderThreadChance = Number.isFinite(n) && n >= 0 && n <= 100 ? n / 100 : 0.35;
  }
  if ($('ponder-web-toggle')) state.ponderWebEnabled = $('ponder-web-toggle').checked;
  if ($('ponder-web-reads')) {
    const n = parseInt($('ponder-web-reads').value, 10);
    state.ponderWebReadsPerDay = Number.isFinite(n) && n >= 0 && n <= 200 ? n : 12;
  }
  // Memory consolidation knobs: blank → null (the engine's own default stands);
  // a too-small value also falls back to null, so it can't re-break consolidation.
  if ($('phylactery-llm-max-tokens')) {
    const raw = String($('phylactery-llm-max-tokens').value ?? '').trim();
    const n = parseInt(raw, 10);
    state.phylacteryLlmMaxTokens = raw === '' ? null : (Number.isFinite(n) && n >= 500 ? n : null);
  }
  if ($('phylactery-llm-timeout')) {
    const raw = String($('phylactery-llm-timeout').value ?? '').trim();
    const n = parseInt(raw, 10);
    state.phylacteryLlmTimeoutS = raw === '' ? null : (Number.isFinite(n) && n >= 10 ? n : null);
  }
  if ($('identity-budget-tokens')) {
    const raw = String($('identity-budget-tokens').value ?? '').trim();
    const n = parseInt(raw, 10);
    // Blank → the default (6000); the server clamps to [2000, 30000].
    state.identityBudgetTokens = raw === '' ? null : (Number.isFinite(n) ? Math.max(2000, Math.min(30000, n)) : null);
  }
  if ($('identity-graduation-paused')) state.identityGraduationPaused = $('identity-graduation-paused').checked;
  if ($('warmth-toggle')) state.warmthEnabled = $('warmth-toggle').checked;
  if ($('baselines-toggle')) state.contactBaselinesEnabled = $('baselines-toggle').checked;
  if ($('wait-streak-toggle')) state.waitStreakEnabled = $('wait-streak-toggle').checked;
  if ($('noticing-toggle')) state.noticingEnabled = $('noticing-toggle').checked;
  if ($('noticing-fallbacks-toggle')) state.noticingFallbacksEnabled = $('noticing-fallbacks-toggle').checked;
  if ($('avatar-toggle')) state.avatarEnabled = $('avatar-toggle').checked;
  if ($('avatar-hold-hours')) {
    const h = parseFloat($('avatar-hold-hours').value);
    state.avatarMoodHoldHours = Number.isFinite(h) && h >= 0.5 && h <= 48 ? h : 4;
  }
  if ($('followups-toggle')) state.followupsEnabled = $('followups-toggle').checked;
  if ($('browse-toggle')) state.browseEnabled = $('browse-toggle').checked;
  if ($('page-watch-toggle')) state.pageWatchEnabled = $('page-watch-toggle').checked;
  if ($('browse-site-mode')) state.browseSiteMode = $('browse-site-mode').value;
  if ($('browse-site-list')) state.browseSiteList = $('browse-site-list').value;
  if ($('browse-confirm-domains')) state.browseConfirmDomains = $('browse-confirm-domains').value;
  if ($('browse-confirm-mode')) state.browseConfirmMode = $('browse-confirm-mode').value;
  if ($('organ-status-block')) state.organStatusBlock = $('organ-status-block').value;
  if ($('reddit-reader-enabled')) state.redditReaderEnabled = $('reddit-reader-enabled').checked;
  if ($('reddit-user-agent'))    state.redditUserAgent    = $('reddit-user-agent').value.trim();
  if ($('reddit-client-id'))     state.redditClientId     = $('reddit-client-id').value.trim();
  if ($('reddit-client-secret')) state.redditClientSecret = $('reddit-client-secret').value.trim();
  if ($('reddit-username'))       state.redditUsername    = $('reddit-username').value.trim();
  if ($('reddit-password'))       state.redditPassword    = $('reddit-password').value;
  if ($('cdp-mode-enabled'))      state.cdpModeEnabled    = $('cdp-mode-enabled').checked;
  if ($('video-fileapi-enabled')) state.videoFileApiEnabled = $('video-fileapi-enabled').checked;
  if ($('memory-sweep-toggle')) state.memorySweepEnabled = $('memory-sweep-toggle').checked;
  if ($('village-presence-toggle')) state.villagePresenceEnabled = $('village-presence-toggle').checked;
  if ($('session-unify-toggle')) state.sessionUnifyEnabled = $('session-unify-toggle').checked;
  if ($('tome-graduation-toggle')) state.tomeGraduationEnabled = $('tome-graduation-toggle').checked;
  if ($('content-regate-toggle')) state.contentRegateEnabled = $('content-regate-toggle').checked;
  if ($('tome-tagging-toggle')) state.tomeTaggingEnabled = $('tome-tagging-toggle').checked;
  if ($('needs-tracking-toggle')) state.needsTrackingEnabled = $('needs-tracking-toggle').checked;
  if ($('mood-send-toggle')) state.moodSendEnabled = $('mood-send-toggle').checked;
  if ($('mood-visible-toggle')) state.moodVisibleToFamiliar = $('mood-visible-toggle').checked;
  if ($('memory-lifecycle-toggle')) state.memoryLifecycleEnabled = $('memory-lifecycle-toggle').checked;
  if ($('ponder-consolidation-toggle')) state.ponderConsolidationEnabled = $('ponder-consolidation-toggle').checked;
  if ($('memory-integrity-toggle')) state.memoryIntegrityEnabled = $('memory-integrity-toggle').checked;
  if ($('hippocampus-toggle')) state.hippocampusEnabled = $('hippocampus-toggle').checked;
  if ($('notif-sound-toggle')) state.notificationSounds = $('notif-sound-toggle').checked;
  if ($('gcal-toggle')) state.gcalEnabled = $('gcal-toggle').checked;
  if ($('gcal-ical-url')) state.gcalIcalUrl = $('gcal-ical-url').value.trim();
  if ($('gcal-interval')) {
    const n = parseInt($('gcal-interval').value, 10);
    state.gcalSyncIntervalMinutes = Number.isInteger(n) && n >= 5 && n <= 1440 ? n : 60;
  }
  if ($('gcal-lookahead')) {
    const n = parseInt($('gcal-lookahead').value, 10);
    state.gcalLookaheadDays = Number.isInteger(n) && n >= 30 && n <= 1825 ? n : 365;
  }
  if ($('event-alerts-toggle')) state.eventAlertsEnabled = $('event-alerts-toggle').checked;
  if ($('weather-toggle')) state.weatherEnabled = $('weather-toggle').checked;
  {
    const wu = document.querySelector('input[name="weather-unit"]:checked');
    if (wu) state.weatherUnit = wu.value === 'fahrenheit' ? 'fahrenheit' : 'celsius';
  }
  if ($('vision-enabled-toggle')) {
    const was = state.visionEnabled !== false;
    state.visionEnabled = $('vision-enabled-toggle').checked;
    if (was !== state.visionEnabled) window.dispatchEvent(new Event('vision-enabled-changed'));
  }
  if ($('vision-threat-toggle')) state.visionThreatScoring = $('vision-threat-toggle').checked;
  if ($('vision-fallbacks-toggle')) state.visionDescribeFallbacks = $('vision-fallbacks-toggle').checked;
  if ($('any-connection-toggle')) state.fallbackAnyConnection = $('any-connection-toggle').checked;
  if ($('memory-fallbacks-toggle')) state.memoryFallbacksEnabled = $('memory-fallbacks-toggle').checked;
  if ($('butler-toggle')) state.butlerEnabled = $('butler-toggle').checked;
  if ($('unreachable-alert-toggle')) state.unreachableAlertEnabled = $('unreachable-alert-toggle').checked;
  if ($('crisis-classifier-toggle')) state.crisisClassifierEnabled = $('crisis-classifier-toggle').checked;
  if ($('voice-call-threat-toggle')) state.voiceThreatScoring = $('voice-call-threat-toggle').checked;
  if ($('voice-call-lang') && $('voice-call-lang').value) state.voiceAsrLanguage = $('voice-call-lang').value;
  if ($('voice-offline-asr-model')) {
    state.voiceOfflineAsrModel = ['sensevoice', 'whisper', 'parakeet'].includes($('voice-offline-asr-model').value)
      ? $('voice-offline-asr-model').value : 'sensevoice';
  }
  if ($('voice-offline-asr-precision')) state.voiceOfflineAsrPrecision = $('voice-offline-asr-precision').value === 'full' ? 'full' : 'compact';
  if ($('voice-call-mode')) state.voiceCallMode = $('voice-call-mode').value === 'open' ? 'open' : 'push';
  if ($('voice-call-offline-toggle')) state.voiceCallOfflineTranscribe = $('voice-call-offline-toggle').checked;
  if ($('voice-call-tools-toggle')) state.voiceCallToolsEnabled = $('voice-call-tools-toggle').checked;
  if ($('voice-call-sfx-toggle')) state.voiceCallSoundEffects = $('voice-call-sfx-toggle').checked;
  if ($('voice-call-sfx-path')) state.voiceCallSoundEffectPath = $('voice-call-sfx-path').value.trim();
  if ($('voice-proactive-join-toggle')) state.voiceProactiveJoin = $('voice-proactive-join-toggle').checked;
  if ($('voice-greetings-toggle')) state.voiceProactiveGreetings = $('voice-greetings-toggle').checked;
  if ($('audio-tagging-toggle')) state.voiceAudioTaggingEnabled = $('audio-tagging-toggle').checked;
  if ($('voice-call-settle') && $('voice-call-settle').value !== '') {
    const n = parseInt($('voice-call-settle').value, 10);
    if (Number.isFinite(n) && n >= 0) state.voiceCallSettleMs = Math.min(4000, n);
  }
  if ($('read-aloud-default-toggle')) state.readAloudByDefault = $('read-aloud-default-toggle').checked;
  if ($('event-alerts-lead')) {
    const n = parseInt($('event-alerts-lead').value, 10);
    state.eventAlertLeadMinutes = Number.isInteger(n) && n >= 5 && n <= 1440 ? n : 60;
  }
  if ($('elapsed-stamp-hours')) {
    const n = parseInt($('elapsed-stamp-hours').value, 10);
    state.elapsedStampHours = Number.isInteger(n) && n >= 1 && n <= 720 ? n : 24;
  }
  if ($('gcal-source')) state.gcalSource = ['link', 'google', 'gogcli', 'gcalcli'].includes($('gcal-source').value) ? $('gcal-source').value : 'link';
  if ($('gcal-cli-command')) state.gcalCliCommand = $('gcal-cli-command').value.trim();
  if ($('gcal-cli-format')) state.gcalCliFormat = $('gcal-cli-format').value === 'json' ? 'json' : 'ics';
  if ($('gcal-write-toggle')) state.gcalWriteEnabled = $('gcal-write-toggle').checked;
  if ($('gcal-write-command')) state.gcalWriteCommand = $('gcal-write-command').value.trim();
  if ($('gcal-ical-urls')) state.gcalIcalUrls = parseLabeledLines($('gcal-ical-urls').value).map(x => ({ url: x.value, ...(x.label ? { label: x.label } : {}) }));
  if ($('gcal-cli-calendars')) state.gcalCliCalendars = parseLabeledLines($('gcal-cli-calendars').value).map(x => ({ name: x.value, ...(x.label ? { label: x.label } : {}) }));
  if ($('tome-graduation-tidy')) state.tomeGraduationTidy = $('tome-graduation-tidy').value === 'delete' ? 'delete' : 'pointer';
  if ($('warmth-quiet-start')) {
    const n = parseInt($('warmth-quiet-start').value, 10);
    state.warmthQuietHoursStart = Number.isInteger(n) && n >= 0 && n <= 23 ? n : 23;
  }
  if ($('warmth-quiet-end')) {
    const n = parseInt($('warmth-quiet-end').value, 10);
    state.warmthQuietHoursEnd = Number.isInteger(n) && n >= 0 && n <= 23 ? n : 8;
  }
  state.userName          = $('user-name').value.trim() || 'My human';
  if ($('web-speakers')) {
    state.webSpeakers = $('web-speakers').value.split(',').map(s => s.trim()).filter(Boolean).slice(0, 10);
    renderSpeakerPicker();
  }
  state.charName          = $('char-name').value.trim() || 'the Familiar';
  state.systemPrompt      = $('system-prompt').value;
  state.characterProfile  = $('char-profile').value;
  state.userProfile       = $('user-profile').value;
  state.postHistoryPrompt = $('post-history-prompt').value;
  if ($('post-history-role')) {
    const v = $('post-history-role').value;
    state.postHistoryRole = ['system', 'user', 'assistant'].includes(v) ? v : 'system';
  }
  state.toolsEnabled      = $('tools-enabled').checked;
  if ($('tool-surfacing-toggle')) state.toolSurfacingEnabled = $('tool-surfacing-toggle').checked;
  if ($('tools-at-depth-toggle')) state.toolsAtDepth = $('tools-at-depth-toggle').checked;
  if ($('tool-sticky-turns')) {
    const n = parseInt($('tool-sticky-turns').value, 10);
    state.toolStickyTurns = Number.isInteger(n) && n >= 0 && n <= 10 ? n : 2;
  }
  if ($('tool-rounds-per-turn')) {
    const n = parseInt($('tool-rounds-per-turn').value, 10);
    state.toolRoundsPerTurn = Number.isInteger(n) && n >= 3 && n <= 30 ? n : 12;
  }
  // Intention caps (0.14.163): synced keys that had no control until now.
  // Same ranges as cerebellum.js intentionOpenOneShotsCap / ...StandingPerPhaseCap.
  if ($('intention-open-cap')) {
    const n = parseInt($('intention-open-cap').value, 10);
    state.intentionOpenOneShots = Number.isInteger(n) && n >= 1 && n <= 500 ? n : 30;
  }
  if ($('intention-phase-cap')) {
    const n = parseInt($('intention-phase-cap').value, 10);
    state.intentionStandingPerPhase = Number.isInteger(n) && n >= 1 && n <= 20 ? n : 3;
  }
  if ($('stewardship-toggle')) state.stewardshipEnabled = $('stewardship-toggle').checked;
  if ($('spine-states-toggle')) state.spineStatesEnabled = $('spine-states-toggle').checked;
  if ($('day-start-anchor')) {
    const t = String($('day-start-anchor').value ?? '').trim();
    if (/^([01]?\d|2[0-3]):[0-5]\d$/.test(t)) {
      const [h, m] = t.split(':');
      state.dayStartAnchor = `${String(Number(h)).padStart(2, '0')}:${m}`;
    }
  }
  if ($('day-start-gap-hours')) {
    const n = parseInt($('day-start-gap-hours').value, 10);
    state.dayStartGapHours = Number.isInteger(n) && n >= 0 && n <= 24 ? n : 3;
  }
  if ($('brief-lookahead-days')) {
    const n = parseInt($('brief-lookahead-days').value, 10);
    state.briefLookaheadDays = Number.isInteger(n) && n >= 1 && n <= 14 ? n : 3;
  }
  if ($('docket-min-age-days')) {
    const n = parseInt($('docket-min-age-days').value, 10);
    state.docketMinAgeDays = Number.isInteger(n) && n >= 0 && n <= 60 ? n : 3;
  }
  if ($('routine-review-toggle')) state.routineReviewEnabled = $('routine-review-toggle').checked;
  if ($('routine-review-days')) {
    const n = parseInt($('routine-review-days').value, 10);
    state.routineReviewDays = Number.isInteger(n) && n >= 1 && n <= 60 ? n : 7;
  }
  state.customTools       = $('custom-tools').value;
  const wsEnabledEl = $('web-search-enabled');
  if (wsEnabledEl) state.webSearchEnabled = wsEnabledEl.checked;
  const wsResEl = $('web-search-max-results');
  if (wsResEl) state.webSearchMaxResults = Math.min(20, Math.max(1, parseInt(wsResEl.value, 10) || 5));
  const wsCharsEl = $('web-search-max-chars');
  if (wsCharsEl) state.webSearchMaxChars = Math.min(100000, Math.max(500, parseInt(wsCharsEl.value, 10) || 15000));
  const wsBackendEl = document.querySelector('input[name="web-search-backend"]:checked');
  if (wsBackendEl) state.webSearchBackend = wsBackendEl.value; // 'basic' | 'api'
  const wsProviderEl = document.querySelector('input[name="web-search-api-provider"]:checked');
  if (wsProviderEl) state.webSearchApiProvider = wsProviderEl.value;
  const wsKeyEl = $('web-search-api-key');
  if (wsKeyEl) state.webSearchApiKey = wsKeyEl.value.trim();
  const wsCseEl = $('web-search-google-cse-id');
  if (wsCseEl) state.webSearchGoogleCseId = wsCseEl.value.trim();
  const scanEl = $('tome-scan-depth');
  if (scanEl) state.tomeScanDepth = Math.max(1, parseInt(scanEl.value, 10) || 4);
  const recursiveEl = $('tome-recursive');
  if (recursiveEl) state.tomeRecursive = recursiveEl.checked;
  const maxRecEl = $('tome-max-recursion');
  if (maxRecEl) state.tomeMaxRecursionSteps = Math.max(1, parseInt(maxRecEl.value, 10) || 3);
  const csEl = $('tome-case-sensitive');
  if (csEl) state.tomeCaseSensitive = csEl.checked;
  const wwEl = $('tome-match-whole-words');
  if (wwEl) state.tomeMatchWholeWords = wwEl.checked;
  const retriesEl = $('max-empty-retries');
  if (retriesEl) {
    const n = parseInt(retriesEl.value, 10);
    state.maxEmptyRetries = Number.isFinite(n) && n >= 0 ? n : 0;
  }
  const udwEl = $('user-discord-webhook');
  if (udwEl) state.userDiscordWebhook = udwEl.value.trim();
  const denEl = $('discord-enabled');
  if (denEl) state.discordEnabled = denEl.checked;
  const dteEl = $('discord-tools-enabled');
  if (dteEl) state.discordToolsEnabled = dteEl.checked;
  const dbtEl = $('discord-bot-token');
  if (dbtEl) state.discordBotToken = dbtEl.value.trim();
  const dwuEl = $('discord-ward-user-id');
  if (dwuEl) state.discordWardUserId = dwuEl.value.trim();
  const arEl = $('vl-auto-register');
  if (arEl) state.villageAutoRegisterLocations = arEl.checked;
  // Keep the primary connection in sync with the live Connection-section fields.
  syncFieldsToPrimaryConnection();
  saveSettings();
  renderConnectionsList();
}

// Don't clobber the input the user is actively typing in — the async
// server sync would otherwise stomp on a half-typed API key or prompt.
function setIfNotFocused(el, prop, value) {
  if (!el) return;
  if (document.activeElement === el) return;
  el[prop] = value;
}
function writeSettingsToUI() {
  setIfNotFocused($('provider-select'), 'value',   state.provider);
  setIfNotFocused($('api-key'),         'value',   state.apiKey);
  if ($('base-url-input')) setIfNotFocused($('base-url-input'), 'value', state.baseUrl || '');
  updateProviderFieldVisibility(state.provider);
  setIfNotFocused($('model-input'),     'value',   state.model);
  setIfNotFocused($('streaming-toggle'),'checked', state.streaming);
  if ($('handoff-toggle')) setIfNotFocused($('handoff-toggle'), 'checked', state.handoffEnabled !== false);
  if ($('pondering-toggle')) setIfNotFocused($('pondering-toggle'), 'checked', state.ponderingEnabled !== false);
  if ($('project-sittings')) setIfNotFocused($('project-sittings'), 'value',   state.projectSittingsPerDay ?? 2);
  if ($('pondering-scale'))  setIfNotFocused($('pondering-scale'),  'value',   state.ponderingIntervalScale ?? 1);
  if ($('pondering-thread-chance')) {
    const pct = Math.round((state.ponderThreadChance ?? 0.35) * 100);
    setIfNotFocused($('pondering-thread-chance'), 'value', pct);
    if ($('pondering-thread-chance-val')) $('pondering-thread-chance-val').textContent = `${pct}%`;
  }
  if ($('ponder-web-toggle')) setIfNotFocused($('ponder-web-toggle'), 'checked', state.ponderWebEnabled !== false);
  if ($('ponder-web-reads'))  setIfNotFocused($('ponder-web-reads'),  'value',   state.ponderWebReadsPerDay ?? 12);
  if ($('phylactery-llm-max-tokens')) setIfNotFocused($('phylactery-llm-max-tokens'), 'value', state.phylacteryLlmMaxTokens ?? '');
  if ($('phylactery-llm-timeout'))    setIfNotFocused($('phylactery-llm-timeout'),    'value', state.phylacteryLlmTimeoutS ?? '');
  if ($('identity-budget-tokens'))    setIfNotFocused($('identity-budget-tokens'),    'value', state.identityBudgetTokens ?? '');
  if ($('identity-graduation-paused')) $('identity-graduation-paused').checked = state.identityGraduationPaused === true;
  if ($('warmth-toggle'))      setIfNotFocused($('warmth-toggle'),      'checked', state.warmthEnabled !== false);
  if ($('baselines-toggle'))   setIfNotFocused($('baselines-toggle'),   'checked', state.contactBaselinesEnabled !== false);
  if ($('wait-streak-toggle')) setIfNotFocused($('wait-streak-toggle'), 'checked', state.waitStreakEnabled !== false);
  if ($('noticing-toggle'))    setIfNotFocused($('noticing-toggle'),    'checked', state.noticingEnabled !== false);
  if ($('noticing-fallbacks-toggle')) setIfNotFocused($('noticing-fallbacks-toggle'), 'checked', state.noticingFallbacksEnabled !== false);
  if ($('avatar-toggle')) setIfNotFocused($('avatar-toggle'), 'checked', state.avatarEnabled !== false);
  if ($('avatar-hold-hours')) setIfNotFocused($('avatar-hold-hours'), 'value', state.avatarMoodHoldHours ?? 4);
  if ($('followups-toggle'))   setIfNotFocused($('followups-toggle'),   'checked', state.followupsEnabled !== false);
  if ($('browse-toggle'))      setIfNotFocused($('browse-toggle'),      'checked', state.browseEnabled === true);
  if ($('page-watch-toggle'))  setIfNotFocused($('page-watch-toggle'),  'checked', state.pageWatchEnabled !== false);
  if ($('browse-site-mode'))   setIfNotFocused($('browse-site-mode'),   'value',   state.browseSiteMode || 'open');
  if ($('browse-site-list'))   setIfNotFocused($('browse-site-list'),   'value',   state.browseSiteList || '');
  if ($('browse-confirm-domains')) setIfNotFocused($('browse-confirm-domains'), 'value', state.browseConfirmDomains || '');
  if ($('browse-confirm-mode')) setIfNotFocused($('browse-confirm-mode'), 'value', state.browseConfirmMode || 'refuse');
  if ($('organ-status-block')) setIfNotFocused($('organ-status-block'), 'value', state.organStatusBlock || 'degraded');
  if ($('reddit-reader-enabled')) setIfNotFocused($('reddit-reader-enabled'), 'checked', state.redditReaderEnabled !== false);
  if ($('reddit-user-agent'))    setIfNotFocused($('reddit-user-agent'),    'value', state.redditUserAgent || '');
  if ($('reddit-client-id'))     setIfNotFocused($('reddit-client-id'),     'value', state.redditClientId || '');
  if ($('reddit-client-secret')) setIfNotFocused($('reddit-client-secret'), 'value', state.redditClientSecret || '');
  if ($('reddit-username'))       setIfNotFocused($('reddit-username'),      'value', state.redditUsername || '');
  if ($('reddit-password'))       setIfNotFocused($('reddit-password'),      'value', state.redditPassword || '');
  if ($('cdp-mode-enabled'))      setIfNotFocused($('cdp-mode-enabled'),     'checked', state.cdpModeEnabled === true);
  if ($('video-fileapi-enabled')) setIfNotFocused($('video-fileapi-enabled'), 'checked', state.videoFileApiEnabled === true);
  { const m = state.browseSiteMode || 'open'; const show = m !== 'open';
    if ($('browse-site-list')) $('browse-site-list').style.display = show ? '' : 'none';
    if ($('browse-site-list-hint')) $('browse-site-list-hint').style.display = show ? '' : 'none'; }
  if ($('memory-sweep-toggle')) setIfNotFocused($('memory-sweep-toggle'), 'checked', state.memorySweepEnabled !== false);
  if ($('village-presence-toggle')) setIfNotFocused($('village-presence-toggle'), 'checked', state.villagePresenceEnabled !== false);
  if ($('session-unify-toggle')) setIfNotFocused($('session-unify-toggle'), 'checked', state.sessionUnifyEnabled !== false);
  if ($('tome-graduation-toggle')) setIfNotFocused($('tome-graduation-toggle'), 'checked', state.tomeGraduationEnabled === true);
  if ($('content-regate-toggle')) setIfNotFocused($('content-regate-toggle'), 'checked', state.contentRegateEnabled === true);
  if ($('tome-tagging-toggle')) setIfNotFocused($('tome-tagging-toggle'), 'checked', state.tomeTaggingEnabled === true);
  if ($('needs-tracking-toggle')) setIfNotFocused($('needs-tracking-toggle'), 'checked', state.needsTrackingEnabled === true);
  if ($('mood-send-toggle')) setIfNotFocused($('mood-send-toggle'), 'checked', state.moodSendEnabled === true);
  if ($('mood-visible-toggle')) setIfNotFocused($('mood-visible-toggle'), 'checked', state.moodVisibleToFamiliar !== false);
  if ($('memory-lifecycle-toggle')) setIfNotFocused($('memory-lifecycle-toggle'), 'checked', state.memoryLifecycleEnabled === true);
  if ($('ponder-consolidation-toggle')) setIfNotFocused($('ponder-consolidation-toggle'), 'checked', state.ponderConsolidationEnabled !== false);
  if ($('memory-integrity-toggle')) setIfNotFocused($('memory-integrity-toggle'), 'checked', state.memoryIntegrityEnabled !== false);
  if ($('hippocampus-toggle')) setIfNotFocused($('hippocampus-toggle'), 'checked', state.hippocampusEnabled !== false);
  if ($('notif-sound-toggle')) setIfNotFocused($('notif-sound-toggle'), 'checked', state.notificationSounds !== false);
  if ($('tool-surfacing-toggle')) setIfNotFocused($('tool-surfacing-toggle'), 'checked', state.toolSurfacingEnabled !== false);
  if ($('tools-at-depth-toggle')) setIfNotFocused($('tools-at-depth-toggle'), 'checked', state.toolsAtDepth !== false);
  if ($('tool-sticky-turns')) setIfNotFocused($('tool-sticky-turns'), 'value', state.toolStickyTurns ?? 2);
  if ($('tool-rounds-per-turn')) setIfNotFocused($('tool-rounds-per-turn'), 'value', state.toolRoundsPerTurn ?? 12);
  if ($('intention-open-cap')) setIfNotFocused($('intention-open-cap'), 'value', state.intentionOpenOneShots ?? 30);
  if ($('intention-phase-cap')) setIfNotFocused($('intention-phase-cap'), 'value', state.intentionStandingPerPhase ?? 3);
  if ($('stewardship-toggle')) setIfNotFocused($('stewardship-toggle'), 'checked', state.stewardshipEnabled !== false);
  if ($('spine-states-toggle')) setIfNotFocused($('spine-states-toggle'), 'checked', state.spineStatesEnabled !== false);
  if ($('day-start-anchor')) setIfNotFocused($('day-start-anchor'), 'value', state.dayStartAnchor ?? '09:00');
  if ($('day-start-gap-hours')) setIfNotFocused($('day-start-gap-hours'), 'value', state.dayStartGapHours ?? 3);
  if ($('brief-lookahead-days')) setIfNotFocused($('brief-lookahead-days'), 'value', state.briefLookaheadDays ?? 3);
  if ($('docket-min-age-days')) setIfNotFocused($('docket-min-age-days'), 'value', state.docketMinAgeDays ?? 3);
  if ($('routine-review-toggle')) setIfNotFocused($('routine-review-toggle'), 'checked', state.routineReviewEnabled !== false);
  if ($('routine-review-days')) setIfNotFocused($('routine-review-days'), 'value', state.routineReviewDays ?? 7);
  if ($('gcal-toggle')) setIfNotFocused($('gcal-toggle'), 'checked', state.gcalEnabled === true);
  if ($('gcal-ical-url')) setIfNotFocused($('gcal-ical-url'), 'value', state.gcalIcalUrl ?? '');
  if ($('gcal-interval')) setIfNotFocused($('gcal-interval'), 'value', state.gcalSyncIntervalMinutes ?? 60);
  if ($('gcal-lookahead')) setIfNotFocused($('gcal-lookahead'), 'value', state.gcalLookaheadDays ?? 365);
  if ($('event-alerts-toggle')) setIfNotFocused($('event-alerts-toggle'), 'checked', state.eventAlertsEnabled !== false);
  if ($('vision-enabled-toggle')) setIfNotFocused($('vision-enabled-toggle'), 'checked', state.visionEnabled !== false);
  if ($('read-aloud-default-toggle')) setIfNotFocused($('read-aloud-default-toggle'), 'checked', state.readAloudByDefault === true);
  if ($('vision-threat-toggle')) setIfNotFocused($('vision-threat-toggle'), 'checked', state.visionThreatScoring !== false);
  if ($('vision-fallbacks-toggle')) setIfNotFocused($('vision-fallbacks-toggle'), 'checked', state.visionDescribeFallbacks !== false);
  if ($('any-connection-toggle')) setIfNotFocused($('any-connection-toggle'), 'checked', state.fallbackAnyConnection !== false);
  if ($('memory-fallbacks-toggle')) setIfNotFocused($('memory-fallbacks-toggle'), 'checked', state.memoryFallbacksEnabled !== false);
  if ($('butler-toggle')) setIfNotFocused($('butler-toggle'), 'checked', state.butlerEnabled === true);
  if ($('unreachable-alert-toggle')) setIfNotFocused($('unreachable-alert-toggle'), 'checked', state.unreachableAlertEnabled !== false);
  if ($('crisis-classifier-toggle')) setIfNotFocused($('crisis-classifier-toggle'), 'checked', state.crisisClassifierEnabled !== false);
  if ($('voice-call-threat-toggle')) setIfNotFocused($('voice-call-threat-toggle'), 'checked', state.voiceThreatScoring !== false);
  if ($('voice-call-lang')) setIfNotFocused($('voice-call-lang'), 'value', state.voiceAsrLanguage ?? 'en');
  if ($('voice-offline-asr-model')) setIfNotFocused($('voice-offline-asr-model'), 'value', state.voiceOfflineAsrModel ?? 'sensevoice');
  if ($('voice-offline-asr-precision')) setIfNotFocused($('voice-offline-asr-precision'), 'value', state.voiceOfflineAsrPrecision === 'full' ? 'full' : 'compact');
  if ($('voice-call-mode')) setIfNotFocused($('voice-call-mode'), 'value', state.voiceCallMode === 'open' ? 'open' : 'push');
  if ($('voice-call-offline-toggle')) setIfNotFocused($('voice-call-offline-toggle'), 'checked', state.voiceCallOfflineTranscribe !== false);
  if ($('voice-call-tools-toggle')) setIfNotFocused($('voice-call-tools-toggle'), 'checked', state.voiceCallToolsEnabled !== false);
  if ($('voice-call-sfx-toggle')) setIfNotFocused($('voice-call-sfx-toggle'), 'checked', state.voiceCallSoundEffects === true);
  if ($('voice-call-sfx-path')) setIfNotFocused($('voice-call-sfx-path'), 'value', state.voiceCallSoundEffectPath ?? '');
  if ($('voice-proactive-join-toggle')) setIfNotFocused($('voice-proactive-join-toggle'), 'checked', state.voiceProactiveJoin === true);
  if ($('voice-greetings-toggle')) setIfNotFocused($('voice-greetings-toggle'), 'checked', state.voiceProactiveGreetings !== false);
  if ($('audio-tagging-toggle')) setIfNotFocused($('audio-tagging-toggle'), 'checked', state.voiceAudioTaggingEnabled === true);
  if ($('voice-call-settle')) setIfNotFocused($('voice-call-settle'), 'value', String(state.voiceCallSettleMs ?? 1500));
  if ($('weather-toggle')) setIfNotFocused($('weather-toggle'), 'checked', state.weatherEnabled !== false);
  setRadio('weather-unit', state.weatherUnit === 'fahrenheit' ? 'fahrenheit' : 'celsius');
  if ($('event-alerts-lead')) setIfNotFocused($('event-alerts-lead'), 'value', state.eventAlertLeadMinutes ?? 60);
  if ($('elapsed-stamp-hours')) setIfNotFocused($('elapsed-stamp-hours'), 'value', state.elapsedStampHours ?? 24);
  if ($('gcal-source')) setIfNotFocused($('gcal-source'), 'value', state.gcalSource ?? 'link');
  if ($('gcal-cli-command')) setIfNotFocused($('gcal-cli-command'), 'value', state.gcalCliCommand ?? '');
  if ($('gcal-cli-format')) setIfNotFocused($('gcal-cli-format'), 'value', state.gcalCliFormat ?? 'ics');
  if ($('gcal-write-toggle')) setIfNotFocused($('gcal-write-toggle'), 'checked', state.gcalWriteEnabled === true);
  if ($('gcal-write-command')) setIfNotFocused($('gcal-write-command'), 'value', state.gcalWriteCommand ?? '');
  if ($('gcal-ical-urls')) setIfNotFocused($('gcal-ical-urls'), 'value', (state.gcalIcalUrls || []).map(x => x.label ? `${x.label} | ${x.url}` : x.url).join('\n'));
  if ($('gcal-cli-calendars')) setIfNotFocused($('gcal-cli-calendars'), 'value', (state.gcalCliCalendars || []).map(x => x.label ? `${x.label} | ${x.name}` : x.name).join('\n'));
  if (typeof syncGcalSourcePanels === 'function') syncGcalSourcePanels();
  if ($('tome-graduation-tidy'))   setIfNotFocused($('tome-graduation-tidy'),   'value',   state.tomeGraduationTidy === 'delete' ? 'delete' : 'pointer');
  if ($('warmth-quiet-start')) setIfNotFocused($('warmth-quiet-start'), 'value',   state.warmthQuietHoursStart ?? 23);
  if ($('warmth-quiet-end'))   setIfNotFocused($('warmth-quiet-end'),   'value',   state.warmthQuietHoursEnd ?? 8);
  setIfNotFocused($('temperature'),     'value',   state.temperature);
  $('temp-display').textContent = state.temperature;
  setIfNotFocused($('max-tokens'),         'value',   state.maxTokens);
  if ($('thalamus-dynamic-depth')) setIfNotFocused($('thalamus-dynamic-depth'), 'value', state.thalamusDynamicDepth ?? 4);
  setIfNotFocused($('user-name'),          'value',   state.userName ?? 'My human');
  if ($('web-speakers')) setIfNotFocused($('web-speakers'), 'value', (state.webSpeakers || []).join(', '));
  renderSpeakerPicker();
  setIfNotFocused($('char-name'),          'value',   state.charName ?? 'the Familiar');
  setIfNotFocused($('system-prompt'),      'value',   state.systemPrompt);
  setIfNotFocused($('char-profile'),       'value',   state.characterProfile);
  setIfNotFocused($('user-profile'),       'value',   state.userProfile);
  setIfNotFocused($('post-history-prompt'),'value',   state.postHistoryPrompt);
  if ($('post-history-role')) setIfNotFocused($('post-history-role'), 'value', state.postHistoryRole ?? 'system');
  setIfNotFocused($('tools-enabled'),      'checked', state.toolsEnabled ?? true);
  setIfNotFocused($('custom-tools'),       'value',   state.customTools ?? '');
  setIfNotFocused($('web-search-enabled'),     'checked', state.webSearchEnabled === true);
  setIfNotFocused($('web-search-max-results'), 'value',   state.webSearchMaxResults ?? 5);
  setIfNotFocused($('web-search-max-chars'),   'value',   state.webSearchMaxChars ?? 15000);
  setRadio('web-search-backend',      state.webSearchBackend ?? 'basic');
  setRadio('web-search-api-provider', state.webSearchApiProvider ?? 'marginalia');
  setIfNotFocused($('web-search-api-key'),        'value', state.webSearchApiKey ?? '');
  setIfNotFocused($('web-search-google-cse-id'),  'value', state.webSearchGoogleCseId ?? '');
  syncWebSearchPanels();
  setIfNotFocused($('user-discord-webhook'), 'value', state.userDiscordWebhook ?? '');
  setIfNotFocused($('discord-enabled'),      'checked', state.discordEnabled === true);
  setIfNotFocused($('discord-tools-enabled'), 'checked', state.discordToolsEnabled !== false);
  setIfNotFocused($('vl-auto-register'),     'checked', state.villageAutoRegisterLocations === true);
  setIfNotFocused($('discord-bot-token'),    'value', state.discordBotToken ?? '');
  setIfNotFocused($('discord-ward-user-id'), 'value', state.discordWardUserId ?? '');
  setIfNotFocused($('tome-scan-depth'),       'value',   state.tomeScanDepth ?? 4);
  setIfNotFocused($('tome-recursive'),        'checked', state.tomeRecursive ?? false);
  setIfNotFocused($('tome-max-recursion'),    'value',   state.tomeMaxRecursionSteps ?? 3);
  setIfNotFocused($('tome-case-sensitive'),   'checked', state.tomeCaseSensitive ?? false);
  setIfNotFocused($('tome-match-whole-words'),'checked', state.tomeMatchWholeWords ?? false);
  setIfNotFocused($('max-empty-retries'),     'value',   state.maxEmptyRetries ?? 2);
  refreshModelSuggestions(state.provider);
}

// Show the Base URL field only for base-URL providers (custom + local presets),
// and soften the API-key field's placeholder when the provider is keyless.
function updateProviderFieldVisibility(provider) {
  const baseField = $('base-url-field');
  if (baseField) baseField.style.display = BASE_URL_PROVIDERS.has(provider) ? '' : 'none';
  const baseInput = $('base-url-input');
  if (baseInput) {
    baseInput.placeholder = provider === 'lmstudio' ? 'http://localhost:1234' : 'http://localhost:11434';
  }
  const keyInput = $('api-key');
  if (keyInput) keyInput.placeholder = providerNeedsKey(provider) ? 'Bearer token…' : 'optional for local servers';
}

function refreshModelSuggestions(provider) {
  const dl = $('model-suggestions');
  dl.innerHTML = '';
  for (const m of PROVIDER_MODELS[provider] ?? []) {
    const opt = document.createElement('option');
    opt.value = m;
    dl.appendChild(opt);
  }
  // Provider changed → any fetched model list belongs to the old one.
  resetModelBrowser();
}

// ── Visible model browser ────────────────────────────────────────
// "Show available models" fetches the provider's real model list via
// the server proxy (POST /api/models) and renders it as a clickable,
// filterable list — the options exist where the ward can SEE them, not
// only behind type-to-discover (docs/ui-ux-guidelines.md). Falls back
// to the curated per-provider suggestions when the live fetch fails.
let _modelBrowserModels = null;
function resetModelBrowser() {
  _modelBrowserModels = null;
  const list = $('model-browser-list'), filter = $('model-filter'), status = $('model-browser-status');
  if (!list) return;
  list.classList.add('hidden'); list.innerHTML = '';
  filter.classList.add('hidden'); filter.value = '';
  status.style.display = 'none';
  const btn = $('model-browse-btn');
  if (btn) { btn.textContent = 'Show available models'; btn.disabled = false; }
}
function renderModelBrowser() {
  const list = $('model-browser-list');
  const q = ($('model-filter')?.value ?? '').trim().toLowerCase();
  const models = (_modelBrowserModels ?? []).filter(id => !q || id.toLowerCase().includes(q));
  list.innerHTML = models.length
    ? models.map(id => `<li><button type="button" class="model-pick${id === $('model-input').value ? ' model-pick-current' : ''}" data-model="${teEscapeHtml(id)}">${teEscapeHtml(id)}</button></li>`).join('')
    : `<li class="model-none">Nothing matches “${teEscapeHtml(q)}”.</li>`;
  list.classList.remove('hidden');
  list.querySelectorAll('.model-pick').forEach(btn => btn.addEventListener('click', () => {
    $('model-input').value = btn.dataset.model;
    $('model-input').dispatchEvent(new Event('change'));
    renderModelBrowser();   // move the "current" highlight
  }));
}
async function browseModels() {
  const btn = $('model-browse-btn'), status = $('model-browser-status'), filter = $('model-filter');
  const provider = $('provider-select').value;
  const apiKey = $('api-key').value.trim();
  btn.disabled = true; btn.textContent = 'Fetching…';
  status.style.display = 'none';
  let out = null;
  if (apiKey) {
    try {
      const r = await fetch('/api/models', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, apiKey }),
      });
      out = await r.json().catch(() => null);
    } catch { /* fall through to curated list */ }
  }
  if (out?.ok && Array.isArray(out.models) && out.models.length) {
    _modelBrowserModels = out.models.map(m => m.id);
    status.textContent = `${_modelBrowserModels.length} models your key can use — click one to select it.`;
  } else {
    _modelBrowserModels = [...(PROVIDER_MODELS[provider] ?? [])];
    status.textContent = apiKey
      ? `Couldn't fetch the live list (${out?.error ?? 'no response'}) — showing known ${provider} models instead.`
      : 'Add your API key to fetch the live list — showing known models for this provider.';
  }
  status.style.display = '';
  filter.classList.toggle('hidden', _modelBrowserModels.length <= 8);
  btn.textContent = 'Refresh model list';
  btn.disabled = false;
  renderModelBrowser();
}

// ── Sidebar navigation (master-detail) ───────────────────────────
// The settings sidebar shows ONE thing at a time: a searchable menu of
// sections, or a single opened section with a back button — instead of
// ten dense sections stacked into a wall (docs/ui-ux-guidelines.md
// rule 1). The section markup/ids are untouched, so every existing
// field binding keeps working; only visibility is orchestrated here.
const SIDEBAR_NAV = [
  { group: 'Start here', items: [
    { id: 'section-connection', icon: 'cable',        title: 'Connection',       desc: 'Provider, API key, model' },
    { id: 'section-chat',       icon: 'chat',         title: 'Chat',             desc: 'History, sounds, voice, sessions',
      keywords: 'voice read aloud speak engine kyutai sherpa fix voice call microphone speed temperature expressiveness reference voice' },
  ]},
  { group: 'Your Familiar', items: [
    { id: 'section-knowledge',  icon: 'psychology',   title: 'Knowledge',        desc: 'Memories, identity, graph' },
    { id: 'section-temporal',   icon: 'schedule',     title: 'Temporal',         desc: 'Schedule, interests, automation' },
    { id: 'section-tomes',      icon: 'menu_book',    title: 'Tomes',            desc: 'Topic notes injected by keyword' },
  ]},
  { group: 'People & channels', items: [
    // Trusted contacts live in the Village modal (they're people) and the
    // ward's own webhook in the Discord section — the keywords keep
    // settings search finding them at their new homes.
    { id: 'section-village',    icon: 'holiday_village', title: 'Village',       desc: 'People, circles, trusted contacts',
      keywords: 'trusted contacts crisis outreach webhook villager category grants' },
    { id: 'section-discord',    icon: 'forum',        title: 'Discord presence', desc: 'The bot & your notifications',
      keywords: 'webhook push notifications', onOpen: () => { try { refreshDiscordStatus(); } catch {} } },
  ]},
  { group: 'Advanced', advanced: true, items: [
    { id: 'section-tools',      icon: 'handyman',     title: 'Tools',            desc: 'Tool use, the butler, web search' },
    { id: 'section-debug',      icon: 'monitor_heart', title: 'Diagnostics',     desc: 'Debug info & prompt logs' },
  ]},
];
const SIDEBAR_LAST_KEY = 'pf-sidebar-open-section';

function sidebarNavItems() { return SIDEBAR_NAV.flatMap(g => g.items); }

function openSidebarSection(id, { focusBack = true } = {}) {
  const item = sidebarNavItems().find(i => i.id === id);
  const section = document.getElementById(id);
  if (!item || !section) return;
  document.getElementById('sidebar').classList.add('sidebar-nav-open');
  document.querySelectorAll('.sidebar-section').forEach(s => s.classList.toggle('nav-active', s.id === id));
  // A section opened as its own page is always expanded.
  section.classList.remove('collapsed');
  section.querySelector('.collapse-toggle')?.setAttribute('aria-expanded', 'true');
  $('sidebar-nav').classList.add('hidden');
  $('sidebar-detail-head').classList.remove('hidden');
  $('sidebar-detail-title').textContent = item.title;
  try { localStorage.setItem(SIDEBAR_LAST_KEY, id); } catch {}
  item.onOpen?.();
  // Keyboard/SR users land on the back control, not lost mid-page —
  // except on the silent restore at page load, which must not steal
  // focus from the chat input.
  if (focusBack) $('sidebar-back').focus({ preventScroll: true });
  document.getElementById('sidebar').scrollTop = 0;
}

function closeSidebarSection() {
  document.getElementById('sidebar').classList.remove('sidebar-nav-open');
  document.querySelectorAll('.sidebar-section').forEach(s => s.classList.remove('nav-active'));
  $('sidebar-nav').classList.remove('hidden');
  $('sidebar-detail-head').classList.add('hidden');
  try { localStorage.removeItem(SIDEBAR_LAST_KEY); } catch {}
  document.getElementById('sidebar').scrollTop = 0;
}

function renderSidebarMenu() {
  const menu = $('sidebar-menu');
  const q = ($('settings-search')?.value ?? '').trim().toLowerCase();
  const showAdvanced = state.uiShowAdvanced === true || !!q; // searching sees everything
  const html = [];
  for (const g of SIDEBAR_NAV) {
    if (g.advanced && !showAdvanced) continue;
    const items = g.items.filter(i => {
      if (!q) return true;
      if (`${i.title} ${i.desc} ${i.keywords ?? ''}`.toLowerCase().includes(q)) return true;
      // Deep search: match against the section's actual labels/hints, so
      // "quiet hours" finds the section that holds it.
      return (document.getElementById(i.id)?.textContent ?? '').toLowerCase().includes(q);
    });
    if (!items.length) continue;
    html.push(`<div class="sidebar-menu-group">${teEscapeHtml(g.group)}</div>`);
    for (const i of items) {
      html.push(`<button type="button" class="sidebar-menu-row" data-section="${i.id}">
        <span class="sidebar-menu-icon" aria-hidden="true">${msIcon(i.icon, { size: '20' })}</span>
        <span class="sidebar-menu-text">
          <span class="sidebar-menu-title">${teEscapeHtml(i.title)}</span>
          <span class="sidebar-menu-desc">${teEscapeHtml(i.desc)}</span>
        </span>
        <span class="sidebar-menu-chev" aria-hidden="true">›</span>
      </button>`);
    }
  }
  if (!html.length) html.push(`<p class="sidebar-menu-empty">Nothing matches “${teEscapeHtml(q)}”.</p>`);
  // The advanced toggle lives at the menu bottom — advanced sections are
  // hidden until asked for (first-run essentials mode), not gone.
  html.push(`<button type="button" class="sidebar-menu-advanced" id="sidebar-advanced-toggle">${state.uiShowAdvanced ? 'Hide advanced settings' : 'Show advanced settings…'}</button>`);
  menu.innerHTML = html.join('');
  menu.querySelectorAll('.sidebar-menu-row').forEach(btn =>
    btn.addEventListener('click', () => openSidebarSection(btn.dataset.section)));
  $('sidebar-advanced-toggle')?.addEventListener('click', () => {
    state.uiShowAdvanced = !state.uiShowAdvanced;
    saveSettings();
    renderSidebarMenu();
  });
}

function initSidebarNav() {
  renderSidebarMenu();
  $('sidebar-back')?.addEventListener('click', closeSidebarSection);
  $('settings-search')?.addEventListener('input', renderSidebarMenu);
  // Restore the last-open section so a reload doesn't lose your place.
  try {
    const last = localStorage.getItem(SIDEBAR_LAST_KEY);
    if (last && document.getElementById(last)) openSidebarSection(last, { focusBack: false });
  } catch {}
}

// ── Collapsible sections ─────────────────────────────────────────
function initCollapsibles() {
  document.querySelectorAll('.collapsible').forEach(section => {
    const btn = section.querySelector('.collapse-toggle');
    if (!btn) return;
    btn.addEventListener('click', () => {
      const collapsed = section.classList.toggle('collapsed');
      btn.setAttribute('aria-expanded', String(!collapsed));
    });
  });
}

// ── Theme ────────────────────────────────────────────────────────
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme);
  $('theme-icon-dark').style.display  = theme === 'dark'  ? 'block' : 'none';
  $('theme-icon-light').style.display = theme === 'light' ? 'block' : 'none';
  try { localStorage.setItem('pf_theme', theme); } catch { /* ignore */ }
}

function toggleTheme() {
  const current = document.documentElement.getAttribute('data-theme');
  applyTheme(current === 'dark' ? 'light' : 'dark');
}

// ── Sidebar ──────────────────────────────────────────────────────
function toggleSidebar() {
  const sidebar  = $('sidebar');
  const overlay  = $('sidebar-overlay');
  const isMobile = window.innerWidth < 768;

  if (isMobile) {
    const opening = !sidebar.classList.contains('mobile-open');
    sidebar.classList.toggle('mobile-open', opening);
    overlay.classList.toggle('visible', opening);
  } else {
    sidebar.classList.toggle('collapsed');
  }
}

function closeSidebarOnMobile() {
  $('sidebar').classList.remove('mobile-open');
  $('sidebar-overlay').classList.remove('visible');
}

// ── Session management ───────────────────────────────────────────

/** Restart the 3-hour inactivity countdown from zero. */
function resetSessionTimeout() {
  if (_sessionTimeoutId) clearTimeout(_sessionTimeoutId);
  _sessionTimeoutId = setTimeout(autoEndSession, SESSION_IDLE_MS);
}

/**
 * Start a fresh session: generate new UUID, clear messages.
 * The old session's log file on the server is preserved untouched.
 */
function startNewSession() {
  if (_sessionTimeoutId) { clearTimeout(_sessionTimeoutId); _sessionTimeoutId = null; }
  state.sessionId        = generateSessionId();
  state.sessionStartedAt = new Date().toISOString();
  state.sessionEndedAt   = null;
  state.messages         = [];
  state.topics           = [];
  state.sessionAudience  = { location: null, participants: [] };
  endHandover();   // a new conversation is always my human's
  lastMessage            = null;
  state.lastMessage      = null;
  elapsedTime            = 0;
  saveSettings();
  try { localStorage.setItem('pf_history', JSON.stringify([])); } catch { /* ignore */ }
  $('messages').innerHTML = '';
  updateTopicStrip();
  refreshTopicGutter();
  updateAudienceBtn();
}

/**
 * End this conversation on the server and open the next one (cache-stable
 * prompts, pass 3). The server stamps the end, hands it to memory, writes the
 * Familiar's handoff note and puts it first in the new conversation, and moves
 * the shared pointer (so a Discord DM continues the new one too). If the
 * server can't do it, a fresh conversation starts here and the old one still
 * goes to memory, and my human is told the note didn't get written.
 */
async function startFreshConversation(reason) {
  const oldId = state.sessionId;
  const oldMessages = [...state.messages];
  state.sessionEndedAt = new Date().toISOString();
  // Remember when this session ended so {{timeSinceLastSession}} reads
  // correctly from the new session that's about to start.
  state.previousSessionEndedAt = state.sessionEndedAt;
  saveSettings();
  await saveToServer();
  state._beaconedSessionId = oldId;   // the server memorizes it; no unload beacon
  setStatus('busy');
  try {
    const r = await fetch('/api/session/new', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: oldId, reason }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data?.ok || !data.sessionId) throw new Error(data?.error || `HTTP ${r.status}`);
    adoptServerConversation(data);
    setStatus('');
    if (data.handoff === 'pending') showSessionToast("Started a fresh conversation. Your Familiar's note about the last one will appear here in a moment.");
    return true;
  } catch (err) {
    memorizeViaBeacon(oldMessages, oldId, { scope: 'session' });
    startNewSession();
    setStatus('');
    showSessionToast(`Started fresh here, but the server couldn't end the last conversation properly (${err.message}), so there's no note about it.`, 8000);
    return false;
  }
}

/**
 * The conversation got too big for the model and the server rolled it over
 * (pass 3b, Part D). The page moves to the fresh conversation (it opens with
 * the Familiar's handoff note) and sends my human's message again there, so
 * nobody has to retype it. When tools had already run this turn, it offers
 * "Go on" instead of re-sending. If the server couldn't start the fresh one,
 * my human sees the plain reason and how to start fresh by hand.
 */
async function followRollover(ro, userText) {
  _rolloverThisTurn = null;
  if (ro.failed || !ro.sessionId) {
    showSessionToast(ro.failed?.text || "This conversation has gotten too big for the model, and a fresh one couldn't be started automatically. Clear chat starts one by hand.", 12000);
    return;
  }
  const oldId = state.sessionId;
  state._beaconedSessionId = oldId;   // the server already handed it to memory
  adoptServerConversation(ro);
  showSessionToast("This conversation got too big for the model, so it carries on in a fresh one, with your Familiar's note about where you were.", 7000);
  if (ro.resend && typeof userText === 'string' && userText.trim()) {
    await sendMessage(userText);
  } else if (!ro.resend) {
    offerContinueRounds();
  }
}

/** Switch the page to a conversation the server just started. */
function adoptServerConversation({ sessionId, startedAt, messages }) {
  startNewSession();
  state.sessionId        = sessionId;
  state.sessionStartedAt = startedAt || state.sessionStartedAt;
  state.messages         = Array.isArray(messages) ? messages : [];
  saveSettings();
  try { localStorage.setItem('pf_history', JSON.stringify(state.messages)); } catch { /* ignore */ }
  renderAllMessages();
}

/**
 * Called when SESSION_IDLE_MS elapses since lastMessage: the conversation
 * ends (on the server, with the handoff note) and a fresh one starts.
 */
async function autoEndSession() {
  _sessionTimeoutId = null;
  if (state.messages.length) await startFreshConversation('idle');
  else startNewSession();
  showSessionEndedNotice();
}

/** A short notice at the bottom of the page that fades out. */
function showSessionToast(text, ms = 4500) {
  const toast = document.createElement('div');
  toast.className = 'session-toast';
  toast.setAttribute('role', 'status');
  toast.textContent = text;
  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('session-toast-show'));
  setTimeout(() => {
    toast.classList.remove('session-toast-show');
    setTimeout(() => toast.remove(), 400);
  }, ms);
}

function showSessionEndedNotice() {
  showSessionToast('Session ended after 3 hours of inactivity. A new session has started.');
}

function showMemorizationNotice(count) {
  const toast = document.createElement('div');
  toast.className = 'session-toast';
  toast.textContent = `${count} lorebook entr${count === 1 ? 'y' : 'ies'} memorized from the last session.`;
  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('session-toast-show'));
  setTimeout(() => {
    toast.classList.remove('session-toast-show');
    setTimeout(() => toast.remove(), 400);
  }, 4500);
}

/**
 * Enqueue a memorization job on the server. The server-side worker calls the
 * LLM, finds/creates the "Session Memories" tome, and writes entries — with
 * retry-on-failure. Survives tab close and server restart.
 *
 * scope: 'session' (whole session) or 'topic' (a topic's message range).
 * Returns the jobId, or null on error / when memorization isn't possible.
 */
// The /api/memorize request body — shared by the fetch path
// (memorizeSessionToTome) and the sendBeacon path (memorizeViaBeacon), which
// built byte-identical payloads. One shape, one place.
function buildMemorizePayload(messages, sessionId, opts = {}) {
  return {
    sessionId,
    scope:        opts.scope ?? 'session',
    topicId:      opts.topicId ?? null,
    topicLabel:   opts.topicLabel ?? null,
    messageRange: opts.messageRange ?? null,
    messages,
    provider:     state.provider,
    apiKey:       state.apiKey,
    baseUrl:      state.baseUrl,
    model:        state.model,
    audienceTag:  'ward-private',
  };
}

async function memorizeSessionToTome(messages, sessionId, opts = {}) {
  if (providerNeedsKey(state.provider) && !state.apiKey.trim()) return null;
  if (!Array.isArray(messages) || messages.length < 2) return null;
  const payload = buildMemorizePayload(messages, sessionId, opts);
  try {
    const resp = await fetch('/api/memorize', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(payload),
    });
    if (!resp.ok) {
      console.warn('[memorize] enqueue failed:', resp.status, await resp.text().catch(() => ''));
      return null;
    }
    // Topic scope returns a single { jobId }; session scope is day-anchored on
    // the server and returns { enqueued, skipped } — either is success here.
    const data = await resp.json();
    return data.jobId ?? 'ok';
  } catch (err) {
    console.warn('[memorize] enqueue error:', err);
    return null;
  }
}

/**
 * Fire-and-forget enqueue that survives tab close via navigator.sendBeacon.
 * Used in the `beforeunload` handler — fetch() won't reliably deliver there.
 */
function memorizeViaBeacon(messages, sessionId, opts = {}) {
  if (providerNeedsKey(state.provider) && !state.apiKey.trim()) return false;
  if (!Array.isArray(messages) || messages.length < 2) return false;
  const payload = buildMemorizePayload(messages, sessionId, opts);
  try {
    const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
    return navigator.sendBeacon('/api/memorize', blob);
  } catch {
    return false;
  }
}

// ── Memorization status polling ──────────────────────────────────
// The server queue runs asynchronously. Poll for terminal-state jobs so we
// can toast outcomes (success or failure) and then ACK them so we don't
// re-toast on the next poll.

let _memStatusTimerId = null;

async function pollMemorizationStatus() {
  try {
    const resp = await fetch('/api/memorize');
    if (!resp.ok) return;
    const jobs = await resp.json();
    let tomeChanged = false;
    for (const j of jobs) {
      if (j.acknowledged) continue;
      if (j.status === 'done') {
        const n = j.result?.entriesCreated ?? 0;
        if (n > 0) showMemorizationNotice(n);
        tomeChanged = true;
      } else if (j.status === 'failed') {
        showMemorizationFailureNotice(j.lastError ?? 'unknown error');
      } else {
        continue;
      }
      // Best-effort ack; ignore failure.
      fetch(`/api/memorize/${j.id}/ack`, { method: 'POST' }).catch(() => {});
    }
    if (tomeChanged) {
      // Refresh the registry so a freshly-created "Session Memories" tome shows up.
      loadTomesFromServer?.().catch?.(() => {});
    }
  } catch { /* polling is best-effort */ }
}

function startMemorizationStatusPolling() {
  if (_memStatusTimerId) return;
  pollMemorizationStatus();
  _memStatusTimerId = setInterval(pollMemorizationStatus, 30_000);
  // Also poll when the tab regains focus — likely just-completed jobs.
  window.addEventListener('focus', pollMemorizationStatus);
}

function showMemorizationFailureNotice(reason) {
  const toast = document.createElement('div');
  toast.className = 'session-toast';
  toast.textContent = `Memorization failed: ${reason}`;
  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('session-toast-show'));
  setTimeout(() => {
    toast.classList.remove('session-toast-show');
    setTimeout(() => toast.remove(), 400);
  }, 6000);
}

// Discord presence needs the server's Node runtime to expose a native
// WebSocket (Node ≥ 22). On an older runtime the gateway silently stays
// down — so when the ward opens the Discord section we surface a plain
// warning that names the running version and the fix, instead of letting
// them toggle Discord on and wonder why nothing connects.
function renderDiscordNodeWarning(status) {
  const el = $('discord-node-warning');
  if (!el) return;
  if (status && status.webSocketSupported === false) {
    const ver = status.nodeVersion ? ` (this server is on Node ${status.nodeVersion})` : '';
    el.innerHTML =
      `⚠️ Discord presence needs <strong>Node 22 or newer</strong>${ver}. ` +
      `The gateway can't open its WebSocket on this runtime and will stay offline ` +
      `even with the toggle on. Re-run the installer to upgrade Node, then restart Proto-Familiar.`;
    el.style.display = '';
  } else {
    el.style.display = 'none';
  }
}

// ── Prompt inspector modal ───────────────────────────────────

// Human-readable labels for each prompt-segment source. The CSS class
// `pi-src-<source>` controls the chip + left-rule colour.
const PI_SOURCE_LABELS = {
  // Thalamus is split into two regions for cache-aware prompt assembly:
  // the static block prepends the system message (cacheable prefix);
  // the dynamic block is depth-injected as its own system message so
  // changes don't invalidate the static prefix.
  'thalamus-static':   'Phylactery (static)',
  'thalamus-dynamic':  'Phylactery (dynamic @ depth)',
  'lore-sys-top':      'Lore · system top',
  'lore-before-char':  'Lore · before character',
  'lore-after-char':   'Lore · after character',
  'lore-sys-bottom':   'Lore · system bottom',
  'lore-at-depth':     'Lore · injected at depth',
  'system-prompt':     'System prompt',
  'character-profile': 'Character profile',
  'user-profile':      'User profile',
  'post-history':      'Post-history prompt',
  'thalamus-time-anchor': '[Now] (server-appended, last)',
};

function piSegmentEl(source, text) {
  const seg = document.createElement('div');
  seg.className = `pi-seg pi-src-${source}`;
  const chip = document.createElement('span');
  chip.className = 'pi-chip';
  chip.textContent = PI_SOURCE_LABELS[source] ?? source;
  const pre = document.createElement('pre');
  pre.className = 'pi-pre';
  pre.textContent = text;
  seg.appendChild(chip);
  seg.appendChild(pre);
  return seg;
}

// ── Verbatim server-capture view ────────────────────────────────────────
// The annotated view below reconstructs the web prompt from this browser's own
// state. It can only ever show the WEB path, and it shows what SHOULD be
// assembled. The captures fetched here are the real thing — the exact array
// each surface sent to the model, recorded server-side at the send boundary —
// so the Familiar's prompts can be verified on voice and Discord too, surfaces
// with no browser of their own. This is the fix for "the inspector shows the
// prompts but my Familiar on Discord doesn't see them."
const PI_SURFACE_LABELS = {
  web: 'Web', voice: 'Voice', discord: 'Discord',
  'discord-revisit': 'Discord (revisit)',
};

function renderVerbatimCapture(container, cap) {
  container.innerHTML = '';
  if (!cap || !Array.isArray(cap.messages) || cap.messages.length === 0) {
    container.innerHTML = '<p class="logs-empty">No prompt has been sent on this surface yet. Send a message there, then re-open.</p>';
    return;
  }
  const meta = document.createElement('p');
  meta.className = 'field-hint';
  const when = cap.at ? new Date(cap.at).toLocaleString() : 'unknown time';
  meta.textContent = `Exactly what was sent to ${cap.provider ?? 'the model'}${cap.model ? ` (${cap.model})` : ''} at ${when}. This is captured as it leaves the server — ground truth, not a reconstruction.`;
  container.appendChild(meta);

  cap.messages.forEach((msg) => {
    const wrap = document.createElement('div');
    wrap.className = 'pi-msg';
    const header = document.createElement('div');
    header.className = 'pi-msg-header';
    const extra = msg.attachmentCount ? ` · ${msg.attachmentCount} attachment(s)` : '';
    header.innerHTML = `<span class="pi-role pi-role-${esc(msg.role ?? 'user')}">${esc(msg.role ?? 'user')}${esc(extra)}</span>`;
    const text = typeof msg.content === 'string' ? msg.content
      : JSON.stringify(msg.content ?? msg.tool_calls ?? '', null, 2);
    const copyBtn = document.createElement('button');
    copyBtn.className = 'btn-ghost pi-copy';
    copyBtn.textContent = 'Copy';
    wireCopyButton(copyBtn, () => text);
    header.appendChild(copyBtn);
    wrap.appendChild(header);
    const pre = document.createElement('pre');
    pre.className = 'pi-pre';
    pre.textContent = text;
    wrap.appendChild(pre);
    container.appendChild(wrap);
  });
}

async function openPromptInspector() {
  const modalBody = $('prompt-inspector-body');
  modalBody.innerHTML = '';
  $('prompt-inspector-modal').classList.remove('hidden');

  // Tab bar: the annotated web reconstruction, plus one tab per server surface
  // that has actually sent a prompt. Fetched fresh each open.
  const tabs = document.createElement('div');
  tabs.className = 'ke-tabs pi-surface-tabs';
  const content = document.createElement('div');
  content.className = 'pi-tab-content';
  modalBody.appendChild(tabs);
  modalBody.appendChild(content);

  let captures = [];
  try {
    const r = await fetch('/api/last-prompt');
    if (r.ok) captures = (await r.json())?.surfaces ?? [];
  } catch { /* server captures are best-effort — the annotated view still works */ }

  const mkTab = (label, onClick) => {
    const b = document.createElement('button');
    b.className = 'ke-tab';
    b.textContent = label;
    b.addEventListener('click', () => {
      [...tabs.children].forEach(c => c.classList.remove('active'));
      b.classList.add('active');
      onClick(content);
    });
    tabs.appendChild(b);
    return b;
  };

  const annotatedTab = mkTab('This browser (annotated)', (c) => renderAnnotatedInspector(c));
  for (const cap of captures) {
    const label = PI_SURFACE_LABELS[cap.surface] ?? cap.surface;
    mkTab(`${label} — actually sent`, (c) => renderVerbatimCapture(c, cap));
  }

  annotatedTab.classList.add('active');
  renderAnnotatedInspector(content);
}

function renderAnnotatedInspector(body) {
  body.innerHTML = '';
  if (!lastSentMessages) {
    body.innerHTML = '<p class="logs-empty">Send a message here first, or pick a surface tab above to see what it actually sent.</p>';
    return;
  }

  // Legend strip
  const legend = document.createElement('div');
  legend.className = 'pi-legend';
  for (const src of ['thalamus-static', 'thalamus-dynamic',
                     'system-prompt', 'character-profile', 'user-profile',
                     'lore-sys-top', 'lore-before-char', 'lore-after-char', 'lore-sys-bottom',
                     'lore-at-depth', 'post-history', 'thalamus-time-anchor']) {
    const chip = document.createElement('span');
    chip.className = `pi-chip pi-src-${src}`;
    chip.textContent = PI_SOURCE_LABELS[src];
    legend.appendChild(chip);
  }
  body.appendChild(legend);

  // Note about provenance freshness
  if (!lastThalamus || (!lastThalamus.static && !lastThalamus.dynamic)) {
    const note = document.createElement('p');
    note.className = 'field-hint';
    note.textContent = 'No Phylactery enrichment block in the last response. Thalamus may have returned empty (no enrichment), or the request hadn\'t completed yet — re-open after the next reply lands.';
    body.appendChild(note);
  }

  const atDepthSet = new Set((lastBuildSegments?.atDepthInjections ?? []).map(a => a.indexInFinal));

  // Renders one message wrap into `body`. Pulled into a helper so the
  // server's depth-injected thalamus message (which isn't in
  // lastSentMessages because the client doesn't see it until it's
  // already on its way to the LLM) can be rendered the same way as
  // the messages the client built itself.
  const renderMessage = (msg, idx) => {
    const wrap = document.createElement('div');
    wrap.className = 'pi-msg';
    const roleClass = `pi-role-${msg.role ?? 'user'}`;
    const role = msg.role ?? 'user';

    const header = document.createElement('div');
    header.className = 'pi-msg-header';
    header.innerHTML = `<span class="pi-role ${roleClass}">${esc(role)}</span>`;
    const fullText = typeof msg.content === 'string'
      ? msg.content
      : JSON.stringify(msg.content ?? msg.tool_calls ?? '', null, 2);
    const copyBtn = document.createElement('button');
    copyBtn.className = 'btn-ghost pi-copy';
    copyBtn.textContent = 'Copy';
    wireCopyButton(copyBtn, () => fullText);
    header.appendChild(copyBtn);
    wrap.appendChild(header);

    // Synthetic message representing the server's depth-injected
    // dynamic-thalamus block. Rendered with its own source color.
    if (msg.__source === 'thalamus-dynamic') {
      wrap.appendChild(piSegmentEl('thalamus-dynamic', fullText));
      body.appendChild(wrap);
      return;
    }
    // Synthetic message representing the server-appended time anchor
    // — the absolute last system message in the prompt.
    if (msg.__source === 'thalamus-time-anchor') {
      wrap.appendChild(piSegmentEl('thalamus-time-anchor', fullText));
      body.appendChild(wrap);
      return;
    }

    // System message: split by source. Includes the Phylactery
    // STATIC block as its own first segment when present, then each
    // tracked build segment. The DYNAMIC block lives in its own
    // synthetic message at `injectedAt` (handled above), not here.
    if (role === 'system' && idx === 0 && lastBuildSegments?.systemSegments?.length) {
      if (lastThalamus?.static) {
        wrap.appendChild(piSegmentEl('thalamus-static', lastThalamus.static));
      }
      for (const seg of lastBuildSegments.systemSegments) {
        wrap.appendChild(piSegmentEl(seg.source, seg.text));
      }
    } else if (atDepthSet.has(idx)) {
      // History splice from an at-depth lore entry.
      wrap.appendChild(piSegmentEl('lore-at-depth', fullText));
    } else if (msg === lastSentMessages[lastSentMessages.length - 1]
               && state.postHistoryPrompt.trim()
               && fullText.trim() === applyNameVars(state.postHistoryPrompt.trim())) {
      wrap.appendChild(piSegmentEl('post-history', fullText));
    } else {
      // Plain history / user / assistant / tool message — neutral rendering.
      const pre = document.createElement('pre');
      pre.className = 'pi-pre';
      pre.textContent = fullText;
      wrap.appendChild(pre);
    }
    body.appendChild(wrap);
  };

  // Walk lastSentMessages. When we reach the index where the server
  // depth-injected its dynamic block (`injectedAt`), render that
  // synthetic message first, then continue. injectedAt counts indices
  // in the pre-insertion array — which IS lastSentMessages — so a
  // direct comparison works.
  const dynamicAt = (lastThalamus?.dynamic && typeof lastThalamus.injectedAt === 'number')
    ? lastThalamus.injectedAt
    : null;

  lastSentMessages.forEach((msg, idx) => {
    if (idx === dynamicAt) {
      renderMessage({ role: 'system', content: lastThalamus.dynamic, __source: 'thalamus-dynamic' }, idx);
    }
    renderMessage(msg, idx);
  });
  // Edge case: dynamic injected at exactly lastSentMessages.length —
  // it lands after every message the client sent. (Only possible when
  // the conversation is empty, which shouldn't happen, but render
  // defensively anyway.)
  if (dynamicAt !== null && dynamicAt >= lastSentMessages.length) {
    renderMessage({ role: 'system', content: lastThalamus.dynamic, __source: 'thalamus-dynamic' }, dynamicAt);
  }

  // Time anchor — the server appends this as the absolute last system
  // message AFTER the chat history and post-history prompt. Renders
  // here too, so the inspector accurately shows what the LLM saw
  // (lastSentMessages doesn't include it; the server adds it post-
  // build, and surfaces it via lastThalamus.timeAnchor).
  if (lastThalamus?.timeAnchor) {
    renderMessage({ role: 'system', content: lastThalamus.timeAnchor, __source: 'thalamus-time-anchor' }, lastSentMessages.length);
  }
}

function closePromptInspector() {
  $('prompt-inspector-modal').classList.add('hidden');
}

// ── Tailscale / external-access toggle ──────────────────────
async function fetchTailscaleState() {
  const r = await fetch('/api/tailscale');
  if (!r.ok) throw new Error(`tailscale state HTTP ${r.status}`);
  return r.json();
}
async function setTailscaleEnabled(enabled) {
  const r = await fetch('/api/tailscale', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  });
  if (!r.ok) throw new Error(`tailscale toggle HTTP ${r.status}`);
  return r.json();
}
function renderTailscaleState(tsState) {
  const btn       = $('tailscale-btn');
  const sw        = $('tailscale-switch');
  const statusEl  = $('tailscale-status');
  const urlsEl    = $('tailscale-urls');
  btn.classList.toggle('is-active', !!tsState.enabled);
  btn.setAttribute('aria-pressed', tsState.enabled ? 'true' : 'false');
  btn.title = tsState.enabled
    ? 'External-device access ON (click for URLs)'
    : 'External-device access OFF (click to enable)';
  sw.checked = !!tsState.enabled;

  urlsEl.innerHTML = '';
  if (tsState.enabled) {
    if (tsState.hostname) {
      const url = `http://${tsState.hostname}:${tsState.port}`;
      urlsEl.insertAdjacentHTML('beforeend',
        `<li>Tailscale: <a href="${url}" target="_blank" rel="noopener">${url}</a></li>`);
    }
    if (tsState.ipv4) {
      const url = `http://${tsState.ipv4}:${tsState.port}`;
      urlsEl.insertAdjacentHTML('beforeend',
        `<li>Tailscale IPv4: <a href="${url}" target="_blank" rel="noopener">${url}</a></li>`);
    }
    if (!tsState.hostname && !tsState.ipv4) {
      statusEl.textContent = tsState.available
        ? 'Tailscale CLI found but no addresses returned. Use this machine\'s LAN IP on port ' + tsState.port + '.'
        : 'Tailscale CLI not detected. Use this machine\'s LAN/Tailscale address on port ' + tsState.port + '.';
    } else {
      statusEl.textContent = 'Open one of these on any device on your tailnet:';
    }
  } else {
    statusEl.textContent = 'Off — only this machine can reach Proto-Familiar.';
  }
}
// ── tailscale serve / HTTPS (what a phone's microphone needs) ──────────────
async function refreshTailscaleHttps() {
  const btn = $('tailscale-https-btn');
  const status = $('tailscale-https-status');
  if (!btn || !status) return;
  let s = null;
  try { s = await (await fetch('/api/tailscale/https')).json(); } catch { /* leave as-is */ }
  if (!s) { status.textContent = ''; return; }
  if (s.serving && s.url) {
    btn.textContent = 'Turn off HTTPS';
    btn.dataset.on = '1';
    status.innerHTML = `Serving over HTTPS: <a href="${s.url}" target="_blank" rel="noopener">${s.url}</a> — open THIS on your phone to call.`;
  } else {
    btn.textContent = 'Enable HTTPS';
    btn.dataset.on = '';
    status.textContent = s.available === false
      ? 'Tailscale CLI not detected on this machine.'
      : 'Off — the phone can load the app but not use the microphone.';
  }
}

async function toggleTailscaleHttps() {
  const btn = $('tailscale-https-btn');
  const status = $('tailscale-https-status');
  if (!btn) return;
  const turningOff = btn.dataset.on === '1';
  btn.disabled = true;
  if (status) status.textContent = turningOff ? 'Turning off…' : 'Setting up HTTPS…';
  try {
    const r = await (await fetch('/api/tailscale/https', { method: turningOff ? 'DELETE' : 'POST' })).json();
    if (!r?.ok && status) status.textContent = r?.hint || r?.detail || 'That did not work.';
  } catch (err) {
    if (status) status.textContent = `Could not reach the server: ${String(err?.message ?? err)}`;
  } finally {
    btn.disabled = false;
    await refreshTailscaleHttps();
  }
}

function initTailscaleToggle() {
  const btn      = $('tailscale-btn');
  const popover  = $('tailscale-popover');
  const sw       = $('tailscale-switch');

  fetchTailscaleState().then(renderTailscaleState).catch(err => {
    console.warn('tailscale state load failed', err);
  });
  $('tailscale-https-btn')?.addEventListener('click', toggleTailscaleHttps);

  btn.addEventListener('click', async () => {
    const willOpen = popover.classList.contains('hidden');
    popover.classList.toggle('hidden');
    if (willOpen) {
      try { renderTailscaleState(await fetchTailscaleState()); }
      catch (err) { console.warn('tailscale refresh failed', err); }
      refreshTailscaleHttps();
    }
  });

  // Click-outside to dismiss
  document.addEventListener('click', e => {
    if (popover.classList.contains('hidden')) return;
    if (e.target === btn || btn.contains(e.target)) return;
    if (popover.contains(e.target)) return;
    popover.classList.add('hidden');
  });

  sw.addEventListener('change', async () => {
    const next = sw.checked;
    try {
      const tsState = await setTailscaleEnabled(next);
      renderTailscaleState(tsState);
    } catch (err) {
      console.error('tailscale toggle failed', err);
      sw.checked = !next; // revert
    }
  });
}

// ── Self-update indicator + popover ──────────────────────────
// The server checks origin/<branch> on its own timer (30 min) and caches the
// result; the UI just polls that cache so the dot lights up in near-real-time
// even on a tab the ward left open — no client-side git knowledge at all. The
// repo/branch the install tracks is whatever git says (fork now, upstream
// later), so this surfaces "owner/repo · branch" straight from the server.
const UPDATE_POLL_MS = 60_000;
let _updateState = null;

async function fetchUpdateStatus() {
  const r = await fetch('/api/update-status', { cache: 'no-store' });
  if (!r.ok) throw new Error(`update-status HTTP ${r.status}`);
  return r.json();
}

function renderUpdateState(st) {
  _updateState = st;
  const btn      = $('update-btn');
  const dot      = $('update-dot');
  const headline = $('update-headline');
  const detail   = $('update-detail');
  const repoEl   = $('update-repo');
  const applyBtn = $('update-apply-btn');
  if (!btn) return;

  if (st?.disabled) {
    btn.classList.remove('update-available');
    dot.classList.add('hidden');
    btn.setAttribute('aria-pressed', 'false');
    btn.title = 'Self-update is disabled on this install';
    headline.textContent = 'Updates disabled';
    detail.textContent = 'Self-update is switched off (PROTO_FAMILIAR_UPDATE_DISABLED=1).';
    repoEl.textContent = '';
    applyBtn.disabled = true;
    return;
  }

  const avail = !!st?.updateAvailable;
  btn.classList.toggle('update-available', avail);
  dot.classList.toggle('hidden', !avail);
  btn.setAttribute('aria-pressed', avail ? 'true' : 'false');

  const repoLine = [st?.repo, st?.branch].filter(Boolean).join(' · ');
  repoEl.textContent = repoLine ? `${repoLine}` : '';

  if (st && st.ok === false && st.error) {
    // Couldn't check (offline, no origin, detached HEAD…). Say so plainly.
    btn.title = 'Couldn’t check for updates';
    headline.textContent = 'Couldn’t check for updates';
    detail.textContent = st.error;
    applyBtn.disabled = true;
    return;
  }

  if (avail) {
    const v = st.remote?.version ? `v${st.remote.version}` : 'a new version';
    btn.title = `Update available: ${v} (click to review)`;
    headline.textContent = `Update available — ${v}`;
    const subject = st.remote?.subject ? `Latest: “${st.remote.subject}”. ` : '';
    const behind  = st.behind ? `${st.behind} commit${st.behind === 1 ? '' : 's'} behind. ` : '';
    detail.textContent = st.dirty
      ? `${subject}${behind}You have uncommitted local changes — commit or stash them before updating.`
      : `${subject}${behind}Currently on v${st.current?.version ?? '?'}.`;
    applyBtn.disabled = !!st.dirty;
  } else {
    const v = st?.current?.version ? `v${st.current.version}` : '';
    btn.title = `Up to date${v ? ` (${v})` : ''}`;
    headline.textContent = 'You’re up to date';
    detail.textContent = v ? `Running ${v} — the latest on this branch.` : 'Running the latest on this branch.';
    applyBtn.disabled = true;
  }
}

function initUpdateChecker() {
  const btn      = $('update-btn');
  const popover  = $('update-popover');
  const applyBtn = $('update-apply-btn');
  const recheck  = $('update-recheck-btn');
  const statusEl = $('update-status');
  if (!btn) return;

  const poll = () => fetchUpdateStatus().then(renderUpdateState).catch(() => {});
  poll();
  setInterval(poll, UPDATE_POLL_MS);

  btn.addEventListener('click', () => {
    const willOpen = popover.classList.contains('hidden');
    popover.classList.toggle('hidden');
    if (willOpen) { statusEl.textContent = ''; poll(); }
  });

  // Click-outside to dismiss
  document.addEventListener('click', e => {
    if (popover.classList.contains('hidden')) return;
    if (e.target === btn || btn.contains(e.target)) return;
    if (popover.contains(e.target)) return;
    popover.classList.add('hidden');
  });

  recheck.addEventListener('click', async () => {
    statusEl.textContent = 'Checking…';
    try {
      const r = await fetch('/api/update-check', { method: 'POST' });
      const st = await r.json();
      renderUpdateState(st);
      statusEl.textContent = st?.updateAvailable ? '' : 'Checked just now.';
    } catch {
      statusEl.textContent = 'Check failed — is the server reachable?';
    }
  });

  applyBtn.addEventListener('click', async () => {
    if (applyBtn.disabled) return;
    applyBtn.disabled = true;
    statusEl.textContent = 'Updating…';
    try {
      const r = await fetch('/api/update-apply', { method: 'POST' });
      const res = await r.json();
      if (res?.ok) {
        statusEl.textContent = `Updated to v${res.version} — restart Proto-Familiar to run the new version.`;
        $('update-headline').textContent = 'Update applied';
        $('update-detail').textContent = 'The new code is on disk. Restart the server (or use your launcher) to load it.';
        $('update-dot').classList.add('hidden');
        btn.classList.remove('update-available');
      } else {
        statusEl.textContent = res?.error || 'Update failed.';
        applyBtn.disabled = false;
      }
    } catch {
      statusEl.textContent = 'Update failed — is the server reachable?';
      applyBtn.disabled = false;
    }
  });
}

// ── Logs modal ──────────────────────────────────────────────
// Saved Sessions now lives as the "Sessions" tab in the Knowledge (Phylactery)
// modal — refreshed by keSwitchTab('sessions'). Picking a session to load closes
// the whole modal (back to chat), which is what closeLogsModal now does.
function closeLogsModal() {
  closeKnowledgeModal();
}

let _logsSortMode = 'recent';   // 'recent' | 'location'
// Search (ward decision 2026-12-05): with hundreds of conversations and no
// way to jump, older ones looked gone. The box matches where and when right
// away, and what was said once the server has looked (/api/logs/search).
let _logsSessions = [];
let _logsQuery = '';
let _logsContentHits = null;    // Set of sessionIds whose messages matched, or null
let _logsSearchTimer = null;
let _logsSearchSeq = 0;

async function refreshLogsList() {
  const container = $('logs-list');
  container.innerHTML = '<p class="logs-loading">Loading…</p>';
  try {
    const res      = await fetch('/api/logs');
    const sessions = await res.json();

    if (!sessions.length) {
      container.innerHTML = '<p class="logs-empty">No saved sessions yet.</p>';
      return;
    }

    // Sort by the ward's chosen mode. 'recent' keeps the server's newest-first
    // order; 'location' groups by where the session happened, newest-first within.
    if (_logsSortMode === 'location') {
      sessions.sort((a, b) =>
        (a.locationLabel || '').localeCompare(b.locationLabel || '')
        || new Date(b.startedAt) - new Date(a.startedAt));
    }

    container.innerHTML = '';

    // Sort toolbar (calm, single control — reused across refreshes).
    const bar = document.createElement('div');
    bar.className = 'logs-toolbar';
    bar.innerHTML =
      `<label class="logs-sort-label">Sort <select id="logs-sort" class="ke-select">` +
      `<option value="recent"${_logsSortMode === 'recent' ? ' selected' : ''}>Most recent</option>` +
      `<option value="location"${_logsSortMode === 'location' ? ' selected' : ''}>By location</option>` +
      `</select></label>`;
    bar.querySelector('#logs-sort').addEventListener('change', (e) => {
      _logsSortMode = e.target.value === 'location' ? 'location' : 'recent';
      refreshLogsList();
    });
    const search = document.createElement('input');
    search.type = 'search';
    search.id = 'logs-search';
    search.className = 'vl-search logs-search';
    search.placeholder = 'Search conversations…';
    search.setAttribute('aria-label', 'Search conversations by place, date, or what was said');
    search.autocomplete = 'off';
    search.value = _logsQuery;
    search.addEventListener('input', () => {
      _logsQuery = search.value;
      _logsContentHits = null;
      renderLogRows();
      scheduleLogsContentSearch();
    });
    bar.prepend(search);

    // "Close all open" — finalize every unfinished session at once (skips the
    // active one). Only shown when there's more than one still open, so it stays
    // out of the way otherwise.
    const openStale = sessions.filter(s => !s.endedAt && s.sessionId !== state.sessionId);
    if (openStale.length > 1) {
      const closeAll = document.createElement('button');
      closeAll.className = 'btn-secondary log-action-btn';
      closeAll.textContent = `Close all open (${openStale.length})`;
      closeAll.style.marginLeft = '8px';
      closeAll.addEventListener('click', async () => {
        if (!confirm(`Mark ${openStale.length} unfinished sessions as ended?`)) return;
        closeAll.disabled = true;
        try {
          await Promise.all(openStale.map(s =>
            fetch(`/api/logs/${s.sessionId}/close`, { method: 'POST' }).catch(() => {})));
        } finally { refreshLogsList(); }
      });
      bar.appendChild(closeAll);
    }
    container.appendChild(bar);
    const rows = document.createElement('div');
    rows.id = 'logs-rows';
    container.appendChild(rows);
    _logsSessions = sessions;
    renderLogRows();
    if (_logsQuery.trim()) scheduleLogsContentSearch();
  } catch (err) {
    container.innerHTML = `<p class="logs-error">⚠ Failed to load sessions: ${esc(String(err.message))}</p>`;
  }
}

/** Month heading text for a session in the newest-first list. */
function logMonthLabel(s) {
  if (!s.startedAt) return null;
  const d = new Date(s.startedAt);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleString([], { month: 'long', year: 'numeric' });
}

/** The sessions the search box lets through: place, date, model, or (once the
 *  server has looked) something said in them. */
function visibleLogSessions(sessions) {
  const q = _logsQuery.trim().toLowerCase();
  if (!q) return sessions;
  const terms = q.split(/\s+/).filter(Boolean);
  return sessions.filter((s) => {
    if (_logsContentHits?.has(s.sessionId)) return true;
    const d = s.startedAt ? new Date(s.startedAt) : null;
    const hay = [
      s.locationLabel || 'Web chat', s.platform, s.provider, s.model,
      d && !Number.isNaN(d.getTime()) ? d.toLocaleString([], { month: 'long', day: 'numeric', year: 'numeric' }) : '',
      d && !Number.isNaN(d.getTime()) ? d.toLocaleString([], { month: 'short', year: 'numeric' }) : '',
      // English month names too, whatever language the browser is set to.
      d && !Number.isNaN(d.getTime()) ? d.toLocaleString('en', { month: 'long', day: 'numeric', year: 'numeric' }) : '',
      s.startedAt?.slice(0, 10) ?? '',
    ].join(' ').toLowerCase();
    return terms.every(t => hay.includes(t));
  });
}

/** Ask the server to look through what was said, a moment after typing stops. */
function scheduleLogsContentSearch() {
  clearTimeout(_logsSearchTimer);
  const q = _logsQuery.trim();
  if (q.length < 3) return;
  _logsSearchTimer = setTimeout(async () => {
    const seq = ++_logsSearchSeq;
    const note = $('logs-search-note');
    if (note) note.textContent = 'Looking through what was said…';
    try {
      const res = await fetch(`/api/logs/search?q=${encodeURIComponent(q)}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (seq !== _logsSearchSeq || q !== _logsQuery.trim()) return;   // a newer search took over
      _logsContentHits = new Set((data.hits ?? []).map(h => h.sessionId));
      renderLogRows();
    } catch {
      if (seq === _logsSearchSeq && $('logs-search-note')) $('logs-search-note').textContent = "Couldn't search what was said just now; place and date still work.";
    }
  }, 450);
}

function renderLogRows() {
  const rows = $('logs-rows');
  if (!rows) return;
  rows.innerHTML = '';
  const shown = visibleLogSessions(_logsSessions);
  if (_logsQuery.trim()) {
    const note = document.createElement('p');
    note.id = 'logs-search-note';
    note.className = 'logs-search-note';
    const said = _logsContentHits ? ` (${_logsContentHits.size} by what was said)` : '';
    note.textContent = `${shown.length} conversation${shown.length === 1 ? '' : 's'} found${said}.`;
    rows.appendChild(note);
  }
  if (!shown.length) return;
  let lastMonth = null;
  for (const s of shown) {
    const month = _logsSortMode === 'recent' ? logMonthLabel(s) : null;
    if (month && month !== lastMonth) {
      const h = document.createElement('div');
      h.className = 'logs-month';
      h.textContent = month;
      rows.appendChild(h);
      lastMonth = month;
    }
      const isActive  = s.sessionId === state.sessionId;

      // Build human-readable date/time label: "May 11, 2026, 14:30 → 17:45"
      const startDate = s.startedAt ? new Date(s.startedAt) : null;
      const endDate   = s.endedAt   ? new Date(s.endedAt)   : null;
      const startStr  = startDate
        ? startDate.toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })
        : '—';
      let endStr;
      if (!endDate) {
        endStr = isActive ? 'ongoing' : '—';
      } else if (startDate && endDate.toDateString() === startDate.toDateString()) {
        endStr = endDate.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      } else {
        endStr = endDate.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      }

      const modelStr  = [s.provider, s.model].filter(Boolean).join(' / ');
      const countStr  = `${s.messageCount} msg${s.messageCount !== 1 ? 's' : ''}`;
      const locLabel  = s.locationLabel || 'Web chat';
      const locClass  = `log-loc log-loc-${esc(s.platform || 'web')}`;

      const row = document.createElement('div');
      row.className = 'log-row' + (isActive ? ' log-row-active' : '');

      row.innerHTML = `
        <div class="log-info">
          <div class="log-date"><span class="${locClass}" title="Where this session happened">${esc(locLabel)}</span> ${esc(startStr)} → ${esc(endStr)}${isActive ? ' <span class="log-current">(current)</span>' : ''}</div>
          <div class="log-meta">${esc(modelStr)} · ${esc(countStr)}</div>
        </div>
        <div class="log-actions"></div>
      `;

      const actions = row.querySelector('.log-actions');

      if (!isActive) {
        const loadBtn = document.createElement('button');
        loadBtn.className = 'btn-secondary log-action-btn';
        loadBtn.textContent = 'Load';
        loadBtn.addEventListener('click', () => loadSession(s.sessionId));
        actions.appendChild(loadBtn);
      }

      const memBtn = document.createElement('button');
      memBtn.className = 'btn-secondary log-action-btn';
      memBtn.textContent = 'Memorize';
      memBtn.title = 'Auto-summarize or manually mark topics for this session';
      memBtn.addEventListener('click', () => openMemorizeChoice(s));
      actions.appendChild(memBtn);

      // Continue on Discord (#2): make THIS session the ward's active private
      // conversation, so their next Discord DM continues it. Only for the ward's
      // own (ward-private) sessions and only when unification is on — binding a
      // villager's session as ward-private would be a privacy leak.
      if (s.wardPrivate && sessionUnifyOn()) {
        const contBtn = document.createElement('button');
        contBtn.className = 'btn-secondary log-action-btn';
        contBtn.textContent = 'Continue on Discord';
        contBtn.title = 'Your next Discord DM will continue this session';
        contBtn.addEventListener('click', async () => {
          await claimActiveSession(s.sessionId);
          contBtn.textContent = '✓ DM continues this';
          contBtn.disabled = true;
          setTimeout(() => { contBtn.textContent = 'Continue on Discord'; contBtn.disabled = false; }, 4000);
        });
        actions.appendChild(contBtn);
      }

      // Close out a session that never got finalized (still reads as open). Not
      // for the active session — that one IS ongoing; ending it is "new chat".
      if (!s.endedAt && !isActive) {
        const closeBtn = document.createElement('button');
        closeBtn.className = 'btn-secondary log-action-btn';
        closeBtn.textContent = 'Close out';
        closeBtn.title = 'Mark this unfinished session as ended';
        closeBtn.addEventListener('click', async () => {
          closeBtn.disabled = true;
          try { await fetch(`/api/logs/${s.sessionId}/close`, { method: 'POST' }); }
          finally { refreshLogsList(); }
        });
        actions.appendChild(closeBtn);
      }

      const delBtn = document.createElement('button');
      delBtn.className = 'btn-ghost log-action-btn';
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        if (!confirm('Delete this session log? This cannot be undone.')) return;
        await fetch(`/api/logs/${s.sessionId}`, { method: 'DELETE' });
        refreshLogsList();
      });
      actions.appendChild(delBtn);

      rows.appendChild(row);
  }
}

async function loadSession(sessionId) {
  try {
    const res  = await fetch(`/api/logs/${sessionId}`);
    const data = await res.json();
    if (!res.ok || !Array.isArray(data.messages)) throw new Error(data.error || 'Invalid session data');

    // Cancel any running timeout before switching sessions
    if (_sessionTimeoutId) { clearTimeout(_sessionTimeoutId); _sessionTimeoutId = null; }

    state.messages         = data.messages;
    state.sessionId        = sessionId;
    state.sessionStartedAt = data.startedAt || new Date().toISOString();
    state.sessionEndedAt   = null; // treat loaded session as resumed/active

    // Close all open topics from the loaded session (treat as historic)
    const rawTopics = localStorage.getItem(`pf_topics_${sessionId}`);
    state.topics = rawTopics ? JSON.parse(rawTopics).map(t => ({
      ...t, endIndex: t.endIndex ?? (state.messages.length - 1)
    })) : [];

    const lastMsg   = state.messages[state.messages.length - 1];
    lastMessage         = lastMsg?.timestamp || null;
    state.lastMessage   = lastMessage;
    elapsedTime         = 0;
    saveSettings();
    try { localStorage.setItem('pf_history', JSON.stringify(state.messages)); } catch { /* ignore */ }

    // Resume inactivity timer with remaining time (if session not already stale)
    if (lastMessage) {
      const idleMs = Date.now() - new Date(lastMessage).getTime();
      if (idleMs < SESSION_IDLE_MS) {
        _sessionTimeoutId = setTimeout(autoEndSession, SESSION_IDLE_MS - idleMs);
      }
    }

    renderAllMessages();
    updateTopicStrip();
    closeLogsModal();

    // Loading a different session changes which log is "the prior one" —
    // recompute the cache so {{timeSinceLastSession}} stays correct.
    refreshPreviousSessionEndedAt().catch(() => {});
  } catch (err) {
    alert(`Failed to load session: ${err.message}`);
  }
}

// ── Init ────────────────────────────────────────────────────────────
function init() {
  // Restore persisted state
  loadPersisted();

  // Restore session timing from persisted state and check for stale session.
  // This handles the case where the tab was closed before the 3-hour timer fired.
  lastMessage = state.lastMessage || null;
  if (lastMessage) {
    const idleMs = Date.now() - new Date(lastMessage).getTime();
    if (idleMs >= SESSION_IDLE_MS) {
      // Session expired while the tab was closed — finalize silently, then reset.
      // Capture the just-finalised endedAt for {{timeSinceLastSession}} before
      // startNewSession() clears sessionEndedAt.
      if (state.messages.length && !state.sessionEndedAt) {
        state.sessionEndedAt = lastMessage; // approximate — last known activity
      }
      if (state.sessionEndedAt) {
        state.previousSessionEndedAt = state.sessionEndedAt;
      }
      if (state.messages.length) {
        saveSettings();
        saveToServer(); // fire-and-forget
      }
      startNewSession();
    } else {
      // Resume the countdown with however much time remains
      _sessionTimeoutId = setTimeout(autoEndSession, SESSION_IDLE_MS - idleMs);
    }
  }

  // Backfill {{timeSinceLastSession}}'s cache from server logs on cold start,
  // so the macro works for users whose localStorage doesn't have it yet.
  if (!state.previousSessionEndedAt) {
    refreshPreviousSessionEndedAt().catch(() => {});
  }

  // Apply saved theme
  const savedTheme = localStorage.getItem('pf_theme') || 'dark';
  applyTheme(savedTheme);

  // Populate UI from state (fast path — uses the localStorage cache).
  writeSettingsToUI();
  renderAllMessages();
  initCollapsibles();
  // A message left unanswered when the page last closed: the server may have
  // recorded more of its turn (tool rounds, a cut-off note) than this page
  // saved. Fold that in, and offer to send it again when nothing came of it.
  showUnansweredTurn().catch(() => {});

  // Pull the canonical settings from the server in the background. If the
  // server has data, it overlays + repaints; if it's empty, our local
  // settings get pushed up so the next device sees them.
  syncSettingsFromServer().catch(err => console.warn('syncSettingsFromServer', err));
  // …and keep it current while the tab stays open, so a change made on
  // another device shows up here instead of being saved over.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshSettingsFromServer();
  });
  setInterval(() => { if (document.visibilityState === 'visible') refreshSettingsFromServer(); }, 5 * 60_000);

  // Auto-resume: if the server has a more recent session than what this
  // device has loaded, silently load it (empty local) or offer a banner.
  autoResumeMostRecentSession().catch(() => {});

  // Live session sync: append turns that land on the other surface (Discord DM)
  // into the open web session. Self-guarded (visible tab, not mid-send, id-dedupe)
  // and composer-safe — see pollSessionDelta.
  startSessionPoller();

  // Outbox polling (M11 reminders, M12 silence triage). Cheap GET every
  // 30s; pending items are injected as chat messages in the active session.
  startOutboxPolling();

  // Trusted contacts (M12c) — manage list in the sidebar section.
  $('private-identifiers-save')?.addEventListener('click', savePrivateIdentifiers);

  if ($('contact-add')) {
    $('contact-add').addEventListener('click', addTrustedContact);
    $('contact-villager-add').addEventListener('click', addVillagerContact);
    renderTrustedContacts();
  }

  // Discord presence (Village V4) — show live gateway status. Cheap GET;
  // failures render as a quiet dash. A fatal state (bad token / intents)
  // shows red rather than a perpetual "reconnecting", so the ward sees the
  // real problem instead of a green light over a silent retry loop.
  async function refreshDiscordStatus() {
    const el = $('discord-status');
    if (!el) return;
    try {
      const s = await (await fetch('/api/discord/status')).json();
      renderDiscordNodeWarning(s);
      const bits = [];
      if (s.fatal) {
        bits.push(`🔴 ${s.lastError || 'Discord refused the connection — check the bot token and privileged intents.'}`);
      } else {
        bits.push(s.connected ? `🟢 Connected as ${s.botUser ?? 'bot'}` : (s.running ? '🟡 Starting / reconnecting…' : '⚪ Not running'));
        if (s.lastError) bits.push(`Last error: ${s.lastError}`);
      }
      if (s.turns) bits.push(`${s.turns} replies this boot`);
      el.textContent = bits.join(' · ');
    } catch {
      el.textContent = '—';
    }
  }

  const discordSection = document.querySelector('#section-discord .collapse-toggle');
  if (discordSection) {
    discordSection.addEventListener('click', () => { refreshDiscordStatus(); });
  }

  // Apply & connect — flush the current settings to the server immediately
  // (bypassing the debounce) and kick the gateway to (re)connect now, so the
  // ward doesn't have to wait for the 30s supervisor tick or reload the page.
  const discordApplyBtn = $('discord-apply');
  if (discordApplyBtn) {
    discordApplyBtn.addEventListener('click', async () => {
      const el = $('discord-status');
      discordApplyBtn.disabled = true;
      if (el) el.textContent = 'Applying…';
      try {
        readSettingsFromUI(); // pull the latest field values into state
        await flushSettings();
        await fetch('/api/discord/apply', { method: 'POST' });
      } catch { /* fall through to the status refresh either way */ }
      // The gateway connects asynchronously — poll the status a few times so
      // the indicator lands on the real outcome (connected / fatal).
      await refreshDiscordStatus();
      setTimeout(refreshDiscordStatus, 1500);
      setTimeout(refreshDiscordStatus, 4000);
      discordApplyBtn.disabled = false;
    });
  }

  // ── Web search backend modal ─────────────────────────────────
  const webSearchConfigureBtn = $('web-search-configure-btn');
  if (webSearchConfigureBtn) webSearchConfigureBtn.addEventListener('click', openWebSearchModal);
  $('websearch-modal-close')?.addEventListener('click', closeWebSearchModal);
  $('websearch-modal-cancel')?.addEventListener('click', closeWebSearchModal);
  $('websearch-modal')?.addEventListener('click', e => { if (e.target === $('websearch-modal')) closeWebSearchModal(); });
  document.querySelectorAll('input[name="web-search-backend"], input[name="web-search-api-provider"]').forEach(el => {
    el.addEventListener('change', () => { readSettingsFromUI(); syncWebSearchPanels(); });
  });
  $('websearch-apply-btn')?.addEventListener('click', applyWebSearchBackend);

  // Connections modal (provider/key/model editor + saved connections + per-feature routing).
  $('connections-btn')?.addEventListener('click', openConnectionsModal);
  // The always-visible topbar chip opens the same Connections modal.
  $('active-connection-chip')?.addEventListener('click', openConnectionsModal);
  // Chat section → jump straight to the Knowledge editor's Sessions tab.
  $('open-sessions-btn')?.addEventListener('click', openKnowledgeModalOnSessions);
  $('connections-modal-close')?.addEventListener('click', closeConnectionsModal);
  $('connections-modal')?.addEventListener('click', e => { if (e.target === $('connections-modal')) closeConnectionsModal(); });

  // Google Calendar config (now the "Calendar" tab in the Unruh modal —
  // populated by loadGcalTab() on tab-switch; no standalone modal anymore).
  $('gcal-sync-now')?.addEventListener('click', gcalSyncNow);
  $('gcal-cal-refresh')?.addEventListener('click', renderGcalCalendars);
  // Source selector — toggle the source panels on change.
  $('gcal-source')?.addEventListener('change', () => { readSettingsFromUI(); syncGcalSourcePanels(); });
  $('gcal-google-connect')?.addEventListener('click', gcalGoogleConnect);
  $('gcal-google-savetoken')?.addEventListener('click', gcalGoogleSaveToken);
  $('gcal-google-disconnect')?.addEventListener('click', gcalGoogleDisconnect);
  // Weather places (W-B) — the "Weather" tab in the Unruh modal.
  $('weather-geocode-btn')?.addEventListener('click', weatherGeocode);
  $('weather-save-place')?.addEventListener('click', weatherSavePlace);
  $('weather-cancel-place')?.addEventListener('click', weatherCancelPlace);
  $('weather-place-query')?.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); weatherGeocode(); } });
  $('guide-chat-send')?.addEventListener('click', sendGuideChat);
  $('guide-chat-input')?.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendGuideChat(); }
  });

  // ── Settings field listeners ─────────────────────────────────
  const settingsIds = [
    'provider-select', 'base-url-input', 'api-key', 'model-input', 'streaming-toggle',
    'temperature', 'max-tokens', 'thalamus-dynamic-depth', 'handoff-toggle',
    'pondering-toggle', 'pondering-scale', 'project-sittings', 'pondering-thread-chance', 'ponder-web-toggle', 'ponder-web-reads',
    'ponder-consolidation-toggle',
    'warmth-toggle', 'warmth-quiet-start', 'warmth-quiet-end',
    'avatar-toggle', 'avatar-hold-hours',
    'baselines-toggle', 'wait-streak-toggle', 'noticing-toggle', 'noticing-fallbacks-toggle', 'followups-toggle', 'browse-toggle', 'page-watch-toggle',
    'browse-site-mode', 'browse-site-list', 'browse-confirm-domains', 'browse-confirm-mode',
    'organ-status-block',
    'memory-sweep-toggle',
    'phylactery-llm-max-tokens', 'phylactery-llm-timeout', 'identity-budget-tokens', 'identity-graduation-paused',
    'mood-visible-toggle',
    'tool-surfacing-toggle', 'tools-at-depth-toggle', 'tool-sticky-turns', 'tool-rounds-per-turn',
    'intention-open-cap', 'intention-phase-cap',
    'stewardship-toggle', 'day-start-anchor', 'day-start-gap-hours', 'brief-lookahead-days', 'docket-min-age-days',
    'routine-review-toggle', 'routine-review-days',
    'tome-graduation-toggle', 'tome-graduation-tidy', 'tome-tagging-toggle', 'needs-tracking-toggle',
    'notif-sound-toggle',
    'reddit-reader-enabled', 'reddit-user-agent', 'reddit-client-id', 'reddit-client-secret', 'reddit-username', 'reddit-password',
    'cdp-mode-enabled', 'video-fileapi-enabled',
    'gcal-toggle', 'gcal-ical-url', 'gcal-interval',
    'gcal-source', 'gcal-cli-command', 'gcal-cli-format', 'gcal-lookahead',
    'event-alerts-toggle', 'event-alerts-lead', 'elapsed-stamp-hours',
    'weather-toggle', 'vision-enabled-toggle', 'vision-threat-toggle', 'vision-fallbacks-toggle', 'any-connection-toggle', 'memory-fallbacks-toggle', 'butler-toggle', 'unreachable-alert-toggle', 'crisis-classifier-toggle',
    'voice-call-threat-toggle', 'voice-call-lang', 'voice-call-mode', 'voice-offline-asr-model', 'voice-offline-asr-precision',
    'voice-call-offline-toggle', 'voice-call-tools-toggle', 'voice-call-sfx-toggle', 'voice-call-sfx-path', 'voice-call-settle', 'voice-proactive-join-toggle', 'voice-greetings-toggle', 'audio-tagging-toggle',
    'gcal-write-toggle', 'gcal-write-command',
    'gcal-ical-urls', 'gcal-cli-calendars',
    'user-name', 'char-name', 'web-speakers',
    'system-prompt', 'char-profile',
    'user-profile', 'post-history-prompt', 'post-history-role', 'tools-enabled', 'custom-tools',
    'web-search-enabled', 'web-search-max-results', 'web-search-max-chars',
    'web-search-api-key', 'web-search-google-cse-id',
    'user-discord-webhook',
    'discord-enabled', 'discord-tools-enabled', 'discord-bot-token', 'discord-ward-user-id',
    'vl-auto-register',
    'tome-scan-depth', 'tome-recursive', 'tome-max-recursion',
    'tome-case-sensitive', 'tome-match-whole-words',
    'max-empty-retries',
    // These were read on save but never listened to, so changing one saved
    // nothing until some other field changed (0.14.103; audit check 9).
    'session-unify-toggle', 'village-presence-toggle', 'read-aloud-default-toggle',
    'content-regate-toggle', 'memory-lifecycle-toggle', 'memory-integrity-toggle',
    'hippocampus-toggle', 'spine-states-toggle',
  ];

  settingsIds.forEach(id => {
    const el = $(id);
    if (!el) return;

    el.addEventListener('change', readSettingsFromUI);
    el.addEventListener('input',  () => {
      if (id === 'temperature') {
        $('temp-display').textContent = parseFloat(el.value).toFixed(2);
      }
      if (id === 'pondering-thread-chance' && $('pondering-thread-chance-val')) {
        $('pondering-thread-chance-val').textContent = `${el.value}%`;
      }
      readSettingsFromUI();
    });
  });
  document.querySelectorAll('input[name="weather-unit"]').forEach(el => {
    el.addEventListener('change', readSettingsFromUI);
  });

  // Browser: show the domain list only for blocklist/allowlist modes, and load
  // the activity viewer (the action audit log + live status) on demand.
  $('browse-site-mode')?.addEventListener('change', e => {
    const show = e.target.value !== 'open';
    if ($('browse-site-list')) $('browse-site-list').style.display = show ? '' : 'none';
    if ($('browse-site-list-hint')) $('browse-site-list-hint').style.display = show ? '' : 'none';
  });
  async function renderBrowserActivity() {
    const pre = $('browse-activity'), pend = $('browse-pending'); if (!pre) return;
    pre.style.display = ''; pre.textContent = 'Loading…';
    try {
      const [st, acts] = await Promise.all([
        fetch('/api/browser/status').then(r => r.json()).catch(() => ({})),
        fetch('/api/browser-actions').then(r => r.json()).catch(() => []),
      ]);
      // Pending confirmations (the 'ask' flow) — approve/decline out-of-band.
      const pcs = Array.isArray(st?.pendingConfirms) ? st.pendingConfirms : [];
      if (pend) {
        pend.innerHTML = '';
        // A headed handoff window is open → offer "hand it back".
        if (st?.awaitingHandback) {
          pend.style.display = '';
          const row = document.createElement('div');
          row.style.cssText = 'display:flex; align-items:center; gap:8px; margin-bottom:6px; font-size:13px';
          row.appendChild(Object.assign(document.createElement('span'), { textContent: `A window is open for you${st.handoffUrl ? ` (${st.handoffUrl})` : ''}. Finish your part, then:`, style: 'flex:1' }));
          const hb = document.createElement('button');
          hb.type = 'button'; hb.className = 'secondary-btn'; hb.textContent = 'Hand it back';
          hb.addEventListener('click', async () => {
            hb.disabled = true; hb.textContent = 'Resuming…';
            await fetch('/api/browser/handback', { method: 'POST' }).catch(() => {});
            renderBrowserActivity();
          });
          row.appendChild(hb);
          pend.appendChild(row);
        }
        if (pcs.length) {
          pend.style.display = '';
          pend.appendChild(Object.assign(document.createElement('div'), { textContent: 'Waiting for your yes:', style: 'font-weight:600; margin-bottom:4px' }));
          for (const p of pcs) {
            const row = document.createElement('div');
            row.style.cssText = 'display:flex; align-items:center; gap:8px; margin-bottom:4px; font-size:13px';
            row.appendChild(Object.assign(document.createElement('span'), { textContent: `${p.action} on ${p.host}`, style: 'flex:1' }));
            for (const [label, approve] of [['Approve', true], ['Decline', false]]) {
              const b = document.createElement('button');
              b.type = 'button'; b.className = 'secondary-btn'; b.textContent = label;
              b.addEventListener('click', async () => {
                b.disabled = true;
                await fetch('/api/browser/confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: p.id, approve }) }).catch(() => {});
                renderBrowserActivity();
              });
              row.appendChild(b);
            }
            pend.appendChild(row);
          }
        } else if (!st?.awaitingHandback) { pend.style.display = 'none'; }
      }
      const head = st?.disabled ? 'Browser: hard-disabled'
        : `Browser: ${st?.running ? 'running' : 'idle'}${st?.install?.status && st.install.status !== 'idle' ? ` · install ${st.install.status}` : ''}${st?.proxyBlocked ? ` · ${st.proxyBlocked} blocked request(s)` : ''}${st?.grants?.length ? ` · GRANTS: ${st.grants.join(', ')}` : ''}`;
      const lines = (Array.isArray(acts) ? acts : []).slice(0, 40).map(a =>
        `${(a.at || '').slice(0, 16).replace('T', ' ')}  ${a.tool}  ${a.target || ''}  → ${String(a.verdict || '').split('\n')[0].slice(0, 80)}`);
      pre.textContent = head + '\n\n' + (lines.length ? lines.join('\n') : 'No browser activity yet.');
    } catch { pre.textContent = "Couldn't load browser activity."; }
  }
  $('browse-activity-btn')?.addEventListener('click', renderBrowserActivity);

  // CDP mode: arm/disarm the ward's own Chrome for one site, briefly. Arming is
  // a WARD action (this button) — never something the Familiar can do.
  async function refreshCdpArmStatus() {
    const el = $('cdp-arm-status'); if (!el) return;
    try {
      const st = await (await fetch('/api/browser/status')).json();
      const c = st?.cdp;
      if (c?.armed) {
        const mins = Math.max(0, Math.round((c.remainingMs || 0) / 60000));
        el.textContent = `Armed on ${c.domain} — ~${mins} min left${st.mode === 'cdp' ? ', connected now' : ''}.`;
      } else {
        el.textContent = 'Not armed.';
      }
    } catch { el.textContent = 'Not armed.'; }
  }
  $('cdp-setup-btn')?.addEventListener('click', async () => {
    const el = $('cdp-setup-status'); if (el) el.textContent = 'Setting up…';
    try {
      const r = await (await fetch('/api/browser/cdp-setup', { method: 'POST' })).json();
      if (el) el.textContent = r?.ok
        ? `✓ Done — “${r.filename}” is on your Desktop. ${r.instructions}`
        : (r?.error || 'Could not set that up.');
    } catch { if (el) el.textContent = 'Could not reach the server to set that up.'; }
  });
  $('cdp-arm-btn')?.addEventListener('click', async () => {
    const domain = ($('cdp-arm-domain')?.value || '').trim();
    const minutes = Number($('cdp-arm-minutes')?.value || 15);
    if (!domain) { $('cdp-arm-status').textContent = 'Enter a site to arm (e.g. github.com).'; return; }
    try {
      const r = await (await fetch('/api/browser/cdp-arm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ domain, minutes }) })).json();
      $('cdp-arm-status').textContent = r?.ok ? `Armed on ${r.domain} for ${r.minutes} min.` : (r?.error || 'Could not arm.');
    } catch { $('cdp-arm-status').textContent = 'Could not reach the server to arm.'; }
  });
  $('cdp-disarm-btn')?.addEventListener('click', async () => {
    try { await fetch('/api/browser/cdp-disarm', { method: 'POST' }); } catch {}
    refreshCdpArmStatus();
  });
  $('cdp-settings')?.addEventListener('toggle', (e) => { if (e.target.open) refreshCdpArmStatus(); });

  // Provider change → refresh model suggestions and set sane default. Also
  // auto-fill the API key field from any saved connection using the same
  // provider, so a user with multiple saved keys per provider doesn't have
  // to retype the bearer token when switching providers.
  $('model-browse-btn')?.addEventListener('click', browseModels);
  $('model-filter')?.addEventListener('input', renderModelBrowser);

  $('provider-select').addEventListener('change', e => {
    const prov  = e.target.value;
    const input = $('model-input');
    updateProviderFieldVisibility(prov);
    refreshModelSuggestions(prov);
    if (!PROVIDER_MODELS[prov]?.includes(input.value)) {
      input.value = PROVIDER_DEFAULT_MODEL[prov] || '';
      state.model = input.value;
    }
    const keyInput  = $('api-key');
    const hint      = $('api-key-autofill-hint');
    const savedKey  = findKeyForProvider(prov);
    if (savedKey && (!keyInput.value.trim() || keyInput.value !== savedKey)) {
      keyInput.value = savedKey;
      state.apiKey   = savedKey;
      rememberProviderApiKey(prov, savedKey);
      if (hint) hint.style.display = '';
    } else if (hint) {
      hint.style.display = 'none';
    }
    syncFieldsToPrimaryConnection();
    saveSettings();
    renderConnectionsList();
  });

  // Hide the autofill hint as soon as the user manually edits the key.
  const apiKeyEl = $('api-key');
  if (apiKeyEl) {
    apiKeyEl.addEventListener('input', () => {
      rememberProviderApiKey($('provider-select')?.value || state.provider, apiKeyEl.value);
      const hint = $('api-key-autofill-hint');
      if (hint) hint.style.display = 'none';
    });
  }

  // Save current Connection fields as a new named connection.
  const saveConnBtn = $('save-connection-btn');
  if (saveConnBtn) {
    saveConnBtn.addEventListener('click', () => {
      const nameInput = $('connection-name-input');
      const name = (nameInput?.value || '').trim();
      if (!name) {
        alert('Give the connection a name first (e.g. "Primary", "Work", "Backup").');
        nameInput?.focus();
        return;
      }
      if (!state.apiKey.trim() || !state.model.trim()) {
        alert('Fill in the API key and model fields above before saving a connection.');
        return;
      }
      const conn = saveNewConnection(name);
      if (conn && nameInput) nameInput.value = '';
    });
    const nameInput = $('connection-name-input');
    if (nameInput) {
      nameInput.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); saveConnBtn.click(); }
      });
    }
  }

  // Initial render of the saved-connections list.
  renderConnectionsList();

  // ── Send ─────────────────────────────────────────────────────
  $('send-btn').addEventListener('click', () => {
    const input = $('user-input');
    const text  = input.value;
    input.value = '';
    autoResize(input);
    sendMessage(text);
  });

  $('user-input').addEventListener('keydown', e => {
    // On a touch device (phone/tablet) the soft keyboard's Enter is for
    // line breaks, not submit — so Enter inserts a newline and sending is
    // the Send button's job. On desktop, Enter sends and Shift+Enter is the
    // newline. `(pointer: coarse)` is the primary-pointer test: a phone is
    // coarse; a laptop with a trackpad (even with a touchscreen) is fine.
    const touchPrimary = window.matchMedia?.('(pointer: coarse)')?.matches;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !touchPrimary) {
      e.preventDefault();
      $('send-btn').click();
    }
  });

  $('user-input').addEventListener('input', function() {
    autoResize(this);
    // Barge-in by typing (spec §11). If I am reading a reply aloud and my human
    // starts typing, they have something to say and I stop — the same courtesy
    // any person extends. Only fires while something is actually playing, so it
    // costs nothing the rest of the time.
    if (speech.audio || speech.btn) stopSpeaking();
  });

  // ── Composer image attachments (vision) ────────────────────────
  // Attach button → hidden picker; paste and drag-drop route to the same
  // upload path. The affordance is hidden entirely when vision is off.
  const attachBtn = $('attach-btn');
  const imageInput = $('image-input');
  const applyAttachVisibility = () => { if (attachBtn) attachBtn.style.display = visionActive() ? '' : 'none'; };
  applyAttachVisibility();
  window.addEventListener('vision-enabled-changed', applyAttachVisibility);
  if (attachBtn && imageInput) {
    attachBtn.addEventListener('click', () => imageInput.click());
    imageInput.addEventListener('change', async () => {
      await addPendingImages(imageInput.files);
      imageInput.value = '';   // allow re-picking the same file
    });
  }

  // ── Mood-tagged send (§6, T-D) ─────────────────────────────────
  initMoodSend();
  // ── Voice notes ────────────────────────────────────────────────
  // Its own visibility rule, from its own consent: listening is a separate
  // switch from seeing, and a microphone button that appears because vision
  // is on would be lying about what the app is allowed to do.
  // Always present. It was hidden behind a setting, which made the feature
  // undiscoverable AND put a switch in front of a deliberate button press —
  // friction in exactly the place this app exists to remove it. Pressing it is
  // the consent; the browser asks its own permission on top; and every
  // degraded case now explains itself on the chip rather than silently
  // failing, so there is nothing left for a pre-emptive gate to protect.
  const recordBtn = $('record-btn');
  if (recordBtn) recordBtn.hidden = false;
  recordBtn?.addEventListener('click', () => { toggleVoiceNote(); });

  $('user-input')?.addEventListener('paste', (e) => {
    if (!visionActive()) return;
    const items = Array.from(e.clipboardData?.items || []).filter(it => it.type?.startsWith('image/') || it.type?.startsWith('video/'));
    if (!items.length) return;
    e.preventDefault();
    addPendingImages(items.map(it => it.getAsFile()).filter(Boolean));
  });
  // Drag-and-drop onto the chat pane.
  const dropZone = document.querySelector('.chat-pane') || $('messages');
  if (dropZone) {
    ['dragover', 'dragenter'].forEach(ev => dropZone.addEventListener(ev, (e) => {
      if (!visionActive()) return;
      if (Array.from(e.dataTransfer?.types || []).includes('Files')) { e.preventDefault(); dropZone.classList.add('drag-over'); }
    }));
    ['dragleave', 'drop'].forEach(ev => dropZone.addEventListener(ev, () => dropZone.classList.remove('drag-over')));
    dropZone.addEventListener('drop', (e) => {
      if (!visionActive()) return;
      const files = Array.from(e.dataTransfer?.files || []).filter(isMediaFile);
      if (files.length) { e.preventDefault(); addPendingImages(files); }
    });
  }

  // Test chime — plays regardless of the toggle (it's an explicit request),
  // and doubles as the gesture that unlocks the AudioContext.
  $('notif-sound-test')?.addEventListener('click', () => playNotificationSound());

  // ── Clear history ────────────────────────────────────────────
  $('clear-chat-btn').addEventListener('click', async () => {
    if (!state.messages.length || confirm('Clear all chat history? The current session log will be kept.')) {
      // The server ends it (memory + the Familiar's handoff note, which opens
      // the new conversation) — the same function as `!new` on Discord.
      if (state.messages.length) await startFreshConversation('clear');
      else { startNewSession(); setStatus(''); }
    }
  });

  // ── Export chat ──────────────────────────────────────────────
  $('export-chat-btn').addEventListener('click', exportChat);

  // ── Prompt inspector ─────────────────────────────────────────
  $('prompt-inspector-btn').addEventListener('click', openPromptInspector);
  $('prompt-inspector-close').addEventListener('click', closePromptInspector);
  $('prompt-inspector-modal').addEventListener('click', e => {
    if (e.target === $('prompt-inspector-modal')) closePromptInspector();
  });

  // ── Tailscale / external-access toggle ───────────────────────
  initTailscaleToggle();

  // ── Self-update indicator + popover ──────────────────────────
  initUpdateChecker();

  // Saved Sessions is now the "Sessions" tab in the Knowledge modal
  // (refreshed on tab-switch); no standalone Logs modal to wire.

  // ── Topic system ─────────────────────────────────────────────
  $('new-topic-btn').addEventListener('click', openTopicNameModal);
  $('topic-name-modal-close').addEventListener('click', closeTopicNameModal);
  $('topic-name-cancel-btn').addEventListener('click', closeTopicNameModal);
  $('topic-name-modal').addEventListener('click', e => {
    if (e.target === $('topic-name-modal')) closeTopicNameModal();
  });
  $('topic-name-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); $('topic-name-start-btn').click(); }
    if (e.key === 'Escape') closeTopicNameModal();
  });
  $('topic-name-start-btn').addEventListener('click', () => {
    const label = $('topic-name-input').value.trim() || `Topic ${state.topics.length + 1}`;
    // Capture the retroactive start index BEFORE closeTopicNameModal()
    // nulls it. Without this, the per-message "▷ Topic start" button
    // started the topic at state.messages.length (the very bottom of
    // the chat) regardless of which message I clicked on.
    const retroStartIdx = _retroStartIndex;
    closeTopicNameModal();
    startTopic(label, retroStartIdx);
  });

  // Summary modal
  $('summary-modal-close').addEventListener('click', () => {
    if (confirm('Discard this topic summary? It will not be saved to a Tome.')) {
      closeSummaryModal();
    }
  });
  $('summary-modal').addEventListener('click', e => {
    if (e.target === $('summary-modal') && confirm('Discard this summary?')) closeSummaryModal();
  });
  $('summary-discard-btn').addEventListener('click', () => {
    if (confirm('Discard this topic summary?')) closeSummaryModal();
  });
  $('summary-regen-btn').addEventListener('click', () => {
    if (_pendingSummaryTopic) regenerateSummary(_pendingSummaryTopic);
  });
  $('summary-save-btn').addEventListener('click', savePendingSummary);

  // Diagnostics
  $('diagnostics-btn').addEventListener('click', openDiagnosticsModal);
  $('diagnostics-modal-close').addEventListener('click', closeDiagnosticsModal);
  $('diagnostics-modal').addEventListener('click', e => {
    if (e.target === $('diagnostics-modal')) closeDiagnosticsModal();
  });
  $('diagnostics-copy').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('diagnostics-output').textContent);
      $('diagnostics-copy').textContent = 'Copied ✓';
      setTimeout(() => { $('diagnostics-copy').textContent = 'Copy'; }, 1500);
    } catch { alert('Copy failed — select and copy manually.'); }
  });
  $('diagnostics-download').addEventListener('click', downloadDiagnosticReport);

  // Loops & logs ("Is my Familiar alive?")
  $('loops-health-btn')?.addEventListener('click', openLoopsHealthModal);
  $('loops-health-close')?.addEventListener('click', closeLoopsHealthModal);
  $('loops-health-done')?.addEventListener('click', closeLoopsHealthModal);
  $('loops-health-modal')?.addEventListener('click', e => {
    if (e.target === $('loops-health-modal')) closeLoopsHealthModal();
  });
  $('loops-health-refresh')?.addEventListener('click', () => loadLoopsHealth({ force: true }));

  // Run-a-consolidation-pass-now buttons (the UI twins of the Discord
  // !consolidate commands). Disable both while one runs; report inline.
  $('consolidate-ponderings-btn')?.addEventListener('click', () => runConsolidationNow('ponderings'));
  $('consolidate-restore-btn')?.addEventListener('click', () => runConsolidationNow('restore'));
  $('consolidate-memory-btn')?.addEventListener('click', () => runConsolidationNow('memory'));
  $('quarantine-review-btn')?.addEventListener('click', () => runQuarantineReview());
  $('cleanup-proposals-btn')?.addEventListener('click', () => runCleanupProposalsView());
  $('speaker-picker')?.addEventListener('change', onSpeakerPicked);
  $('handover-back')?.addEventListener('click', () => endHandover());
  $('identity-canaries-btn')?.addEventListener('click', () => runIdentityCanariesView());
  document.querySelectorAll('[data-loops-tab]').forEach(el => {
    el.addEventListener('click', () => loopsSwitchTab(el.dataset.loopsTab));
  });
  $('loops-search-noticing')?.addEventListener('input',  () => renderLoopsLog('noticing'));
  $('loops-search-sittings')?.addEventListener('input',  () => renderLoopsLog('sittings'));
  $('loops-search-reachout')?.addEventListener('input',  () => renderLoopsLog('reachout'));
  $('loops-search-triage')?.addEventListener('input',    () => renderLoopsLog('triage'));
  $('loops-search-pagewatch')?.addEventListener('input', () => renderLoopsLog('pagewatch'));
  $('loops-search-discord')?.addEventListener('input',   () => renderLoopsLog('discord'));
  $('loops-search-turns')?.addEventListener('input',     () => renderLoopsLog('turns'));
  $('loops-search-butler')?.addEventListener('input',    () => renderLoopsLog('butler'));
  $('loops-search-calls')?.addEventListener('input',     () => renderLoopsLog('calls'));
  $('loops-search-vision')?.addEventListener('input',    () => renderLoopsLog('vision'));

  // Trigger tracer (regex/keyword diagnostic)
  $('trace-surfacing-btn')?.addEventListener('click', () => openTraceModal({ surfacingOnly: true, autoRun: true }));
  $('voice-bench-btn')?.addEventListener('click', openVoiceBenchModal);
  $('voice-picker-btn')?.addEventListener('click', openVoicePicker);
  $('voice-backend-select')?.addEventListener('change', onVoiceBackendChange);
  $('voice-sidecar-install')?.addEventListener('click', installVoiceSidecar);
  $('voice-sidecar-cancel')?.addEventListener('click', cancelVoiceSidecar);
  $('voice-fix-kyutai')?.addEventListener('click', fixKyutai);
  initVoiceTuning();
  initVoiceprints();
  refreshVoiceBackendPane();
  refreshOfflineAsrModelUi();
  $('voice-offline-asr-model')?.addEventListener('change', (e) => {
    const key = ['sensevoice', 'whisper', 'parakeet'].includes(e.target.value) ? e.target.value : 'sensevoice';
    state.voiceOfflineAsrModel = key;
    saveSettings();                       // the choice syncs immediately (free + instant)
    ensureOfflineAsrDownloaded(key);      // …then fetch it if it isn't on disk yet
    refreshOfflineAsrModelUi();
  });
  $('voice-offline-asr-remove')?.addEventListener('click', (e) => { removeOfflineAsrModel(e.currentTarget?.dataset?.key); });
  $('voice-picker-close')?.addEventListener('click', closeVoicePicker);
  $('voice-picker-done')?.addEventListener('click', closeVoicePicker);
  $('voice-picker-more')?.addEventListener('click', () => loadVoicePage(false));
  $('voice-picker-search')?.addEventListener('input', debounceVoiceSearch);
  $('voice-picker-source')?.addEventListener('change', () => loadVoicePage(true));
  $('voice-picker-sort')?.addEventListener('change', () => loadVoicePage(true));
  $('voice-picker-all')?.addEventListener('change', () => loadVoicePage(true));
  $('voice-own-btn')?.addEventListener('click', () => $('voice-own-input')?.click());
  $('voice-own-input')?.addEventListener('change', async () => {
    const f = $('voice-own-input').files?.[0];
    $('voice-own-input').value = '';   // allow re-picking the same file
    if (f) await useMyOwnVoiceClip(f);
  });
  $('voice-bench-close')?.addEventListener('click', closeVoiceBenchModal);
  $('voice-bench-run')?.addEventListener('click', startVoiceBench);
  $('voice-bench-again')?.addEventListener('click', resetVoiceBench);
  $('voice-bench-cancel')?.addEventListener('click', cancelVoiceBench);
  $('voice-bench-copy')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('voice-bench-output').textContent);
      $('voice-bench-copy').textContent = 'Copied ✓';
      setTimeout(() => { $('voice-bench-copy').textContent = 'Copy'; }, 1500);
    } catch { alert('Copy failed — select and copy manually.'); }
  });
  $('voice-bench-download')?.addEventListener('click', downloadVoiceBench);
  for (const id of ['voice-bench-tier', 'voice-bench-voice', 'voice-bench-lang']) {
    $(id)?.addEventListener('change', refreshVoiceBenchPlan);
  }
  $('trace-config-btn')?.addEventListener('click', () => openTraceModal({ surfacingOnly: false, autoRun: false }));
  $('trace-run')?.addEventListener('click', runSessionTrace);
  $('trace-modal-close')?.addEventListener('click', () => $('trace-modal')?.classList.add('hidden'));
  $('trace-copy')?.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('trace-output')?.textContent || '');
      $('trace-copy').textContent = 'Copied ✓';
      setTimeout(() => { $('trace-copy').textContent = 'Copy'; }, 1500);
    } catch { /* clipboard denied — the pre is selectable */ }
  });
  $('trace-download')?.addEventListener('click', () => {
    const blob = new Blob([$('trace-output')?.textContent || ''], { type: 'text/plain' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'trigger-trace.txt';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  });

  // Knowledge editor (Phylactery)
  $('knowledge-btn').addEventListener('click', openKnowledgeModal);
  $('knowledge-modal-close').addEventListener('click', closeKnowledgeModal);
  // Intentionally NO backdrop-click-to-close: it fires mid-pan or while
  // dragging the resize handle past the modal edge. Only the ✕ closes it.
  document.querySelectorAll('.ke-tab').forEach(el => {
    el.addEventListener('click', () => keSwitchTab(el.dataset.tab));
  });
  // Session audience (Village Support V2)
  if ($('audience-btn')) {
    $('audience-btn').addEventListener('click', toggleAudiencePopover);
    $('audience-popover-close').addEventListener('click', closeAudiencePopover);
    $('audience-add-btn').addEventListener('click', audienceAddFromInput);
    $('audience-search').addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); audienceAddFromInput(); }
      if (e.key === 'Escape') closeAudiencePopover();
    });
    document.addEventListener('click', e => {
      const wrap = $('audience-wrap');
      if (wrap && !wrap.contains(e.target)) closeAudiencePopover();
    });
    updateAudienceBtn();
  }

  // Village editor (Village Support V1)
  if ($('village-btn')) {
    $('village-btn').addEventListener('click', openVillageModal);
    $('village-modal-close').addEventListener('click', closeVillageModal);
    document.querySelectorAll('[data-village-tab]').forEach(el => {
      el.addEventListener('click', () => vlSwitchTab(el.dataset.villageTab));
    });
    $('vl-people-refresh').addEventListener('click', () => vlLoadPeople());
    $('vl-people-add').addEventListener('click', vlStartNewPerson);
    // Live filter over the cached registry — no refetch per keystroke.
    $('vl-people-search')?.addEventListener('input', () => { if (_vlReg) vlRenderPeopleGrid(_vlReg); });
    $('vl-cat-refresh').addEventListener('click', () => vlLoadCategories());
    $('vl-cat-add').addEventListener('click', vlStartNewCategory);
    $('vl-loc-refresh').addEventListener('click', () => vlLoadLocations());
    $('vl-loc-add').addEventListener('click', vlStartNewLocation);
  }

  // Temporal editor (Unruh) — M9
  if ($('temporal-btn')) {
    $('temporal-btn').addEventListener('click', openTemporalModal);
    $('temporal-modal-close').addEventListener('click', closeTemporalModal);
    document.querySelectorAll('[data-temporal-tab]').forEach(el => {
      el.addEventListener('click', () => teSwitchTab(el.dataset.temporalTab));
    });
    $('te-int-refresh').addEventListener('click',    teLoadInterests);
    $('te-threat-refresh').addEventListener('click', teLoadThreat);
    $('te-threat-reset').addEventListener('click',   teResetThreat);
    $('te-pond-refresh').addEventListener('click',   teLoadPonderings);
    $('te-pond-limit').addEventListener('change',    teLoadPonderings);
    $('te-sched-refresh').addEventListener('click',  teReloadScheduleView);
    $('te-sched-search')?.addEventListener('input',  teRenderScheduleList);
    $('te-sched-hours').addEventListener('change',   teLoadSchedule);
    $('te-sched-add').addEventListener('click',      () => teToggleScheduleForm(true));
    $('te-sched-form-cancel').addEventListener('click', () => teToggleScheduleForm(false));
    $('te-sched-form-save').addEventListener('click', teSaveScheduleNode);
    $('te-sched-view-list').addEventListener('click',     () => teSetScheduleView('list'));
    $('te-sched-view-calendar').addEventListener('click', () => teSetScheduleView('calendar'));
    $('te-sched-view-map').addEventListener('click',      () => teSetScheduleView('map'));
    $('te-cal-prev').addEventListener('click',  () => teShiftCalendarMonth(-1));
    $('te-cal-next').addEventListener('click',  () => teShiftCalendarMonth(+1));
    $('te-cal-today').addEventListener('click', () => teGotoCalendarToday());
    $('te-routine-refresh').addEventListener('click',     teLoadRoutine);
    $('te-rounds-refresh')?.addEventListener('click',     teLoadRounds);
    $('te-routine-add').addEventListener('click',         () => teToggleRoutineForm(true));
    $('te-routine-form-cancel').addEventListener('click', () => teToggleRoutineForm(false));
    $('te-routine-form-save').addEventListener('click',   teSavePhase);
    $('te-routine-chat').addEventListener('click',        teStartRoutineConversation);
    $('te-handoff-refresh').addEventListener('click',     teLoadHandoff);
  }
  $('ke-mem-refresh').addEventListener('click', keLoadMemories);
  $('ke-mem-granularity').addEventListener('change', keLoadMemories);
  $('ke-mem-audit')?.addEventListener('click', keLoadGranularityAudit);
  $('ke-mem-search')?.addEventListener('input', keRenderMemories);
  $('ke-cov-refresh')?.addEventListener('click', keLoadCoverage);
  $('ke-cov-prev')?.addEventListener('click', () => { if (_keCovMonth) { _keCovMonth = keCovShiftMonth(_keCovMonth, -1); keRenderCalendar(); } });
  $('ke-cov-next')?.addEventListener('click', () => { if (_keCovMonth) { _keCovMonth = keCovShiftMonth(_keCovMonth, 1);  keRenderCalendar(); } });
  $('ke-cov-import')?.addEventListener('click', () => $('ke-cov-import-form')?.classList.toggle('hidden'));
  $('ke-cov-import-cancel')?.addEventListener('click', () => { $('ke-cov-import-form')?.classList.add('hidden'); keCovImportReset(); });
  $('ke-cov-import-file')?.addEventListener('change', keCovImportFileChosen);
  $('ke-cov-import-preview')?.addEventListener('click', keCovImportPreview);
  $('ke-cov-import-commit')?.addEventListener('click', keCovImportCommit);
  $('ke-graph-refresh').addEventListener('click', () => {
    keGraphClosePopover();
    if (_keGraphView === 'map') keLoadGraphMap();
    else keLoadGraphNodes();
  });
  $('ke-graph-type').addEventListener('change', () => {
    keGraphClosePopover();
    if (_keGraphView === 'map') keLoadGraphMap();
    else keLoadGraphNodes();
  });
  $('ke-graph-view-list').addEventListener('click', () => keSetGraphView('list'));
  $('ke-graph-view-map').addEventListener('click',  () => keSetGraphView('map'));
  $('ke-graph-new-node').addEventListener('click',  () => keGraphToggleNewNodeForm());
  $('ke-nn-cancel').addEventListener('click',       () => keGraphToggleNewNodeForm(false));
  $('ke-nn-create').addEventListener('click',       keGraphCreateNewNode);
  $('ke-nn-label').addEventListener('keydown', e => {
    if (e.key === 'Enter')  { e.preventDefault(); keGraphCreateNewNode(); }
    if (e.key === 'Escape') keGraphToggleNewNodeForm(false);
  });
  $('ke-id-refresh').addEventListener('click', keLoadIdentity);
  $('ke-trk-refresh')?.addEventListener('click', keLoadTrackers);
  $('ke-trk-show-archived')?.addEventListener('change', keLoadTrackers);
  $('ke-trk-new')?.addEventListener('click', keToggleTrackerTemplates);
  $('ke-disc-refresh')?.addEventListener('click', keLoadDisclosures);
  $('ke-disc-search')?.addEventListener('input', keRenderDisclosures);
  $('ke-disc-fine-everyday')?.addEventListener('click', keDisclosuresEverydayFine);
  $('ke-disc-list')?.addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-id]');
    if (btn) keDisclosureAction(btn);
  });
  $('ke-snap-create').addEventListener('click', keCreateSnapshot);
  $('ke-snap-refresh').addEventListener('click', keLoadSnapshots);
  $('ke-backup-export').addEventListener('click', keExportBackup);
  $('ke-backup-restore').addEventListener('click', keRestoreBackup);
  $('full-backup-export')?.addEventListener('click', fullBackupExport);
  $('full-restore-run')?.addEventListener('click', fullBackupRestore);

  // Tomes modal
  $('tomes-btn').addEventListener('click', openTomesModal);
  $('tomes-modal-close').addEventListener('click', closeTomesModal);
  $('tomes-modal').addEventListener('click', e => {
    if (e.target === $('tomes-modal')) closeTomesModal();
  });
  $('tome-new-btn').addEventListener('click', openNewTomeModal);

  // Tome entries modal — no backdrop-click-to-close; the modal is
  // resizable and easy to dismiss with the ✕.
  $('tome-entries-modal-close').addEventListener('click', closeTomeEntriesModal);
  $('tome-entries-back-btn').addEventListener('click', () => {
    closeTomeEntriesModal();
    openTomesModal();
  });
  $('tome-entries-new-btn').addEventListener('click', () => openLoreEditor(null));

  // New tome modal
  $('new-tome-modal-close').addEventListener('click', closeNewTomeModal);
  $('new-tome-cancel-btn').addEventListener('click', closeNewTomeModal);
  $('new-tome-modal').addEventListener('click', e => {
    if (e.target === $('new-tome-modal')) closeNewTomeModal();
  });
  $('new-tome-name-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); $('new-tome-create-btn').click(); }
    if (e.key === 'Escape') closeNewTomeModal();
  });
  $('new-tome-create-btn').addEventListener('click', createNewTome);

  // Lorebook entry editor modal — same rationale as above: resizable,
  // no backdrop-click-to-close.
  $('lore-editor-close').addEventListener('click', closeLoreEditor);
  $('lore-editor-cancel').addEventListener('click', closeLoreEditor);
  $('lore-editor-save').addEventListener('click', saveLoreEditorEntry);
  $('lore-ed-selective').addEventListener('change', () => {
    $('lore-ed-secondary-section').classList.toggle('hidden', !$('lore-ed-selective').checked);
  });
  $('lore-ed-position').addEventListener('change', () => {
    const isAtDepth = $('lore-ed-position').value === '4';
    $('lore-ed-depth-field').classList.toggle('hidden', !isAtDepth);
    $('lore-ed-role-field').classList.toggle('hidden', !isAtDepth);
  });
  // Cache-safety: re-evaluate the position lock whenever "constant" flips.
  $('lore-ed-constant').addEventListener('change', applyLorePositionLock);
  $('lore-ed-probability').addEventListener('input', () => {
    $('lore-ed-prob-display').textContent = `${$('lore-ed-probability').value}%`;
  });

  // Retro-end modal
  $('retro-end-modal-close').addEventListener('click', closeRetroEndModal);
  $('retro-end-cancel-btn').addEventListener('click', closeRetroEndModal);
  $('retro-end-modal').addEventListener('click', e => {
    if (e.target === $('retro-end-modal')) closeRetroEndModal();
  });

  // Memorize choice modal (per-session "Memorize" button in the logs modal)
  $('memorize-choice-close').addEventListener('click', closeMemorizeChoice);
  $('memorize-choice-modal').addEventListener('click', e => {
    if (e.target === $('memorize-choice-modal')) closeMemorizeChoice();
  });
  $('memorize-choice-auto-btn').addEventListener('click', () => {
    if (_memorizeChoiceSession) runAutoSummarize(_memorizeChoiceSession);
  });
  $('memorize-choice-manual-btn').addEventListener('click', () => {
    if (_memorizeChoiceSession) openManualMemorize(_memorizeChoiceSession);
  });

  // Manual memorize modal
  $('manual-memorize-close').addEventListener('click', closeManualMemorize);
  $('manual-memorize-modal').addEventListener('click', e => {
    if (e.target === $('manual-memorize-modal')) closeManualMemorize();
  });

  // ── Load tomes from server ────────────────────────────────────
  loadTomesFromServer();

  // ── Memorization status polling ──────────────────────────────
  startMemorizationStatusPolling();

  // ── Memorize-now button (in the Chat sidebar section) ────────
  const memNowBtn = $('memorize-now-btn');
  if (memNowBtn) {
    memNowBtn.addEventListener('click', async () => {
      if (!state.messages.length) {
        setStatus('Nothing to memorize yet.');
        return;
      }
      if (providerNeedsKey(state.provider) && !state.apiKey.trim()) {
        setStatus('Set an API key in Settings first.');
        return;
      }
      const jobId = await memorizeSessionToTome([...state.messages], state.sessionId, { scope: 'session' });
      if (jobId) {
        setStatus('Memorization queued.');
      } else {
        setStatus('Could not queue memorization.');
      }
    });
  }

  // ── beforeunload: catch tab-close mid-session ────────────────
  // Only enqueue if the current session has messages AND we haven't already
  // enqueued for this session (avoids duplicate jobs when Clear was just used).
  window.addEventListener('beforeunload', () => {
    if (!state.messages.length) return;
    if (state._beaconedSessionId === state.sessionId) return;
    if (memorizeViaBeacon([...state.messages], state.sessionId, { scope: 'session' })) {
      state._beaconedSessionId = state.sessionId;
    }
  });

  // Restore topic strip
  updateTopicStrip();
  refreshTopicGutter();

  // ── Import buttons ───────────────────────────────────────────
  document.querySelectorAll('.import-btn').forEach(btn => {
    btn.addEventListener('click', () => triggerImport(btn.dataset.target));
  });

  $('file-input').addEventListener('change', e => {
    handleFileSelected(e.target.files[0]);
  });

  // ── Clear field buttons ──────────────────────────────────────
  document.querySelectorAll('.clear-field-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const el = $(btn.dataset.target);
      if (el) { el.value = ''; el.dispatchEvent(new Event('input')); }
    });
  });

  // ── Reveal API key ───────────────────────────────────────────
  document.querySelectorAll('.reveal-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const el = $(btn.dataset.target);
      if (!el) return;
      el.type = el.type === 'password' ? 'text' : 'password';
    });
  });

  // ── Theme toggle ─────────────────────────────────────────────
  $('theme-toggle').addEventListener('click', toggleTheme);

  // ── Sidebar toggle ───────────────────────────────────────────
  $('sidebar-toggle').addEventListener('click', toggleSidebar);
  $('sidebar-overlay').addEventListener('click', closeSidebarOnMobile);

  // Close mobile sidebar when user taps the chat area
  $('chat-pane').addEventListener('click', () => {
    if (window.innerWidth < 768) closeSidebarOnMobile();
  });

  // ── Version badge ────────────────────────────────────────────
  fetch('/api/version')
    .then(r => r.ok ? r.json() : null)
    .then(data => {
      const badge = $('version-badge');
      if (badge && data?.version) badge.textContent = `Proto-Familiar v${data.version}`;
    })
    .catch(() => {});

  // ── Mobile viewport / keyboard handling ──────────────────────
  initMobileViewport();

  // ── Touch gesture: swipe down on modal header to dismiss ─────
  initModalSwipeDismiss();

  // ── Overwhelm-reduction primitives (docs/ui-ux-guidelines.md) ─
  initScrollableTabs();
  initHintDisclosure();
  initMsIcons();
  initSidebarNav();

  // ── Focus input ──────────────────────────────────────────────
  $('user-input').focus();
}

// ── Scrollable tab bars ─────────────────────────────────────────
// Every .ke-tabs row can hold more tabs than fit its width (the
// Knowledge editor has 9+, and modals are user-resizable), so each bar
// scrolls horizontally inside a wrapper that paints edge fades + a
// chevron while more tabs exist in that direction (UX rule 2 in
// docs/ui-ux-guidelines.md: nothing hides offscreen without a cue).
// The active tab is auto-scrolled into view on every tab switch.
function initScrollableTabs() {
  const wrap = (bar) => {
    if (bar.closest('.ke-tabs-wrap')) return;
    const w = document.createElement('div');
    w.className = 'ke-tabs-wrap';
    bar.parentNode.insertBefore(w, bar);
    w.appendChild(bar);
    const more = document.createElement('span');
    more.className = 'ke-tabs-more';
    more.setAttribute('aria-hidden', 'true');
    more.textContent = '›';
    w.appendChild(more);
    const update = () => {
      const canLeft  = bar.scrollLeft > 2;
      const canRight = bar.scrollLeft + bar.clientWidth < bar.scrollWidth - 2;
      w.classList.toggle('fade-left', canLeft);
      w.classList.toggle('fade-right', canRight);
    };
    bar.addEventListener('scroll', update, { passive: true });
    new ResizeObserver(update).observe(bar);
    // Vertical wheel scrolls the bar horizontally — desktop mice have no
    // horizontal wheel, and a clipped bar they can't reach is the bug
    // this component exists to fix.
    bar.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && bar.scrollWidth > bar.clientWidth) {
        bar.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    }, { passive: false });
    update();
  };
  document.querySelectorAll('.ke-tabs').forEach(wrap);
  // Tab switches (any pane, any modal) re-scroll the active tab into view.
  // Registered once even though initScrollableTabs re-runs for dynamically
  // added bars.
  if (!initScrollableTabs._clickBound) {
    initScrollableTabs._clickBound = true;
    document.addEventListener('click', (e) => {
      const tab = e.target.closest('.ke-tab');
      if (tab) tab.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' });
    });
  }
}

// ── Hint disclosure ─────────────────────────────────────────────
// Long explanation text is the sidebar's biggest source of visual
// overwhelm. Every .field-hint over the length threshold collapses
// behind a small "ⓘ what's this?" toggle — statically present hints AND
// ones re-rendered by pane code, via a MutationObserver, so the ~130
// render sites don't each need touching. Short hints stay visible
// (a one-liner is information, not clutter); .hint-keep opts out
// entirely (safety-relevant text stays readable at all times).
const HINT_COLLAPSE_MIN_CHARS = 90;
function enhanceHint(el) {
  if (el.dataset.hintEnhanced || el.classList.contains('hint-keep')) return;
  if (el.style.display === 'none') return;                // status hints shown later
  const text = (el.textContent || '').trim();
  if (text.length < HINT_COLLAPSE_MIN_CHARS) return;      // short = leave visible
  if (el.closest('.hint-toggle')) return;
  el.dataset.hintEnhanced = '1';
  const id = 'hint-' + Math.random().toString(36).slice(2, 8);
  el.id = el.id || id;
  el.classList.add('hint-collapsed');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'hint-toggle';
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-controls', el.id);
  btn.innerHTML = '<span class="hint-chev" aria-hidden="true">▸</span> what’s this?';
  btn.addEventListener('click', () => {
    const open = el.classList.toggle('hint-open');
    el.classList.toggle('hint-collapsed', !open);
    btn.setAttribute('aria-expanded', String(open));
  });
  el.parentNode.insertBefore(btn, el);
}
function initHintDisclosure() {
  document.querySelectorAll('.field-hint').forEach(enhanceHint);
  const mo = new MutationObserver((muts) => {
    for (const m of muts) {
      for (const n of m.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.classList?.contains('field-hint')) enhanceHint(n);
        n.querySelectorAll?.('.field-hint').forEach(enhanceHint);
        if (n.classList?.contains('ke-tabs')) initScrollableTabs();
        if (n.dataset?.msIcon) applyMsIcon(n);
        n.querySelectorAll?.('[data-ms-icon]').forEach(applyMsIcon);
      }
    }
  });
  mo.observe(document.body, { childList: true, subtree: true });
}

// ── Material Symbols rendering ──────────────────────────────────
// Declarative: any element carrying data-ms-icon gets the inline SVG
// from icons.js (vendored paths — fully offline). Static markup is
// swept at init; dynamically rendered panes ride the same observer as
// the hint disclosure above.
function applyMsIcon(el) {
  if (el.dataset.msDone) return;
  el.dataset.msDone = '1';
  el.innerHTML = msIcon(el.dataset.msIcon, { size: el.dataset.msSize || '1.1em' });
}
function initMsIcons() {
  document.querySelectorAll('[data-ms-icon]').forEach(applyMsIcon);
}

// ── Mobile viewport: keyboard inset + scroll preservation ──────
// On Android Chrome the `interactive-widget=resizes-content` meta
// already shrinks the layout viewport when the IME opens, so the
// composer sits above the keyboard for free. iOS Safari ignores
// that hint, so we fall back to the visualViewport API and write the
// visible viewport height onto `--app-h`. The CSS uses that to
// shrink the whole app shell, which pulls the .input-bar (last flex
// child) up above the keyboard. `--kb-inset` is also exposed for any
// other element that wants to compensate.
//
// Separately, when the textarea auto-grows we want the conversation
// to stay anchored — if the user is already at the bottom, follow
// it; otherwise hold position by subtracting the delta.
function initMobileViewport() {
  const root = document.documentElement;

  if (window.visualViewport) {
    const vv = window.visualViewport;
    const updateInset = () => {
      const inset = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      root.style.setProperty('--kb-inset', `${inset}px`);
      root.style.setProperty('--app-h', `${vv.height}px`);
    };
    vv.addEventListener('resize', updateInset);
    vv.addEventListener('scroll', updateInset);
    updateInset();
  } else {
    root.style.setProperty('--kb-inset', '0px');
  }

  // When the soft keyboard opens over a modal or the map popover, nudge
  // the focused control into the middle of the (now shorter) scrollable
  // area once the viewport settles — browsers don't reliably do this
  // for inputs inside nested scroll containers (the reported "typing
  // under the keyboard" bug).
  document.addEventListener('focusin', (e) => {
    if (window.innerWidth > 767) return;
    const scrollable = e.target.closest?.('.modal-body, .ke-graph-popover, .sidebar');
    if (!scrollable) return;
    setTimeout(() => {
      try { e.target.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch { /* older engines */ }
    }, 250);
  });

  // Keep the conversation anchored as the composer grows / shrinks.
  const scroller = $('messages-scroller');
  const input    = $('user-input');
  if (scroller && input && 'ResizeObserver' in window) {
    let lastH = input.getBoundingClientRect().height;
    const ro = new ResizeObserver(() => {
      const h = input.getBoundingClientRect().height;
      const delta = h - lastH;
      if (delta === 0) return;
      const nearBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 32;
      if (nearBottom) {
        scroller.scrollTop = scroller.scrollHeight;
      } else {
        scroller.scrollTop -= delta;
      }
      lastH = h;
    });
    ro.observe(input);
  }
}

// ── Modal swipe-dismiss (touch) ─────────────────────────────────
// On mobile, swiping the modal header downward dismisses the modal —
// the same gesture iOS/Android users expect for bottom sheets.
// Resizable modals are excluded (they fill the screen and have their
// own drag handle). Scrollable modal bodies are not affected because
// the listener is anchored to .modal-header, not .modal-body.
function initModalSwipeDismiss() {
  if (!('ontouchstart' in window)) return;

  let activeModal  = null;
  let startY       = 0;
  let startX       = 0;
  let currentDy    = 0;
  let raf          = null;

  document.addEventListener('touchstart', e => {
    const header   = e.target.closest('.modal-header');
    if (!header) return;
    const modal    = header.closest('.modal');
    // Resizable modals stay as-is (they fill the screen and have their own handle)
    if (!modal || modal.classList.contains('modal-resizable')) return;
    if (modal.closest('.modal-backdrop.hidden')) return;

    activeModal = modal;
    startY      = e.touches[0].clientY;
    startX      = e.touches[0].clientX;
    currentDy   = 0;
    activeModal.style.transition = 'none';
  }, { passive: true });

  document.addEventListener('touchmove', e => {
    if (!activeModal) return;
    const dy = e.touches[0].clientY - startY;
    const dx = e.touches[0].clientX - startX;
    // Cancel if swipe is predominantly horizontal or going upward
    if (dy < 0 || Math.abs(dx) > Math.abs(dy) * 0.8) {
      activeModal.style.transform = '';
      activeModal = null;
      return;
    }
    currentDy = dy;
    if (raf) cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      if (activeModal) activeModal.style.transform = `translateY(${currentDy}px)`;
    });
  }, { passive: true });

  document.addEventListener('touchend', () => {
    if (!activeModal) return;
    const modal = activeModal;
    activeModal = null;
    if (currentDy > 90) {
      // Committed swipe — animate out then trigger the close button
      modal.style.transition = 'transform 0.22s ease';
      modal.style.transform  = `translateY(100%)`;
      setTimeout(() => {
        modal.style.transition = '';
        modal.style.transform  = '';
        // Find and click the modal's own close button
        const closeBtn =
          modal.querySelector('[id$="-close"]') ||
          modal.querySelector('[id$="-cancel"]') ||
          modal.querySelector('.modal-header .icon-btn');
        if (closeBtn) closeBtn.click();
        else modal.closest('.modal-backdrop')?.click();
      }, 220);
    } else {
      // Snap back
      modal.style.transition = 'transform 0.18s ease';
      modal.style.transform  = '';
      setTimeout(() => { modal.style.transition = ''; }, 200);
    }
    currentDy = 0;
  }, { passive: true });

  document.addEventListener('touchcancel', () => {
    if (!activeModal) return;
    activeModal.style.transition = '';
    activeModal.style.transform  = '';
    activeModal = null;
    currentDy   = 0;
  }, { passive: true });
}

document.addEventListener('DOMContentLoaded', init);

/* ================================================================
   Topics & Lorebook
   ================================================================ */

// ── Topic colors ─────────────────────────────────────────────────
const TOPIC_COLORS = [
  '#f38ba8', // rose
  '#a6e3a1', // green
  '#89dceb', // sky
  '#fab387', // peach
  '#cba6f7', // mauve
  '#f9e2af', // yellow
  '#74c7ec', // sapphire
  '#eba0ac', // flamingo
];

function nextTopicColor() {
  const used = new Set(state.topics.map(t => t.color));
  return TOPIC_COLORS.find(c => !used.has(c)) ?? TOPIC_COLORS[state.topics.length % TOPIC_COLORS.length];
}

// ── Topic lifecycle ───────────────────────────────────────────────

/** Index override for retroactively-started topics. */
let _retroStartIndex = null;

/**
 * Returns the topic label if the user named it themselves, or null if it's
 * the auto-generated "Topic N" fallback used when the user dismissed the
 * name prompt without typing anything.
 */
function userNamedTopicLabel(topic) {
  const label = (topic?.label ?? '').trim();
  if (!label) return null;
  if (/^Topic \d+$/.test(label)) return null;
  return label;
}

/**
 * Start a new topic, optionally anchored at a past message index.
 * If startIndex is provided it takes precedence over the current tail.
 */
function startTopic(label, startIndex = null) {
  const idx = startIndex !== null ? startIndex
    : (_retroStartIndex !== null ? _retroStartIndex : state.messages.length);
  _retroStartIndex = null;
  const topic = {
    id:           generateId(),
    label,
    color:        nextTopicColor(),
    startIndex:   idx,
    endIndex:     null,
    tomeEntryId:  null,
  };
  state.topics.push(topic);
  saveTopics();
  updateTopicStrip();
  refreshTopicGutter();
}

/** Open the topic-name modal anchored at a specific past message. */
function startTopicAt(msgIndex) {
  _retroStartIndex = msgIndex;
  openTopicNameModal();
}

/**
 * Shared logic for closing a topic at a given message index.
 * Used both by the live end-pill and the retroactive end-at-message button.
 */
function endTopicAtIndex(topic, endIdx) {
  topic.endIndex = endIdx;
  saveTopics();
  updateTopicStrip();
  refreshTopicGutter();

  const rangeMessages = collectSummarizableRange(state.messages, topic.startIndex, topic.endIndex);

  // Always open the summary modal so the user sees the topic actually ended.
  // Auto-generate only when we have something to summarize AND an API key;
  // otherwise drop into a blank manual form with a hint.
  openSummaryModal(topic);
  if (rangeMessages.length && state.apiKey.trim()) {
    memorizeSessionToTome(rangeMessages, state.sessionId, {
      scope:        'topic',
      topicId:      topic.id,
      topicLabel:   userNamedTopicLabel(topic),
      messageRange: { start: topic.startIndex, end: topic.endIndex },
    });
    generateTopicSummary(topic, rangeMessages);
  } else {
    populateSummaryForm({ title: topic.label, content: '', keywords: [], sticky: null });
    $('summary-content-input').placeholder = !state.apiKey.trim()
      ? 'Set an API key in Settings to auto-generate, or write the summary manually.'
      : 'No readable messages in this topic range. Write the summary manually.';
  }
}

function endTopic(topicId) {
  const topic = state.topics.find(t => t.id === topicId);
  if (!topic || topic.endIndex !== null) return;
  endTopicAtIndex(topic, state.messages.length - 1);
}

/**
 * Called from the "End topic here" message action button.
 * Finds open topics whose startIndex ≤ msgIndex and ends one of them.
 */
function endTopicAt(msgIndex) {
  const openTopics = state.topics.filter(
    t => t.endIndex === null && t.startIndex <= msgIndex
  );
  if (!openTopics.length) return;
  if (openTopics.length === 1) {
    endTopicAtIndex(openTopics[0], msgIndex);
  } else {
    openRetroEndModal(openTopics, msgIndex);
  }
}

// ── Topic strip (active topic pills above input) ──────────────────
function updateTopicStrip() {
  const strip = $('topic-strip');
  if (!strip) return;
  // Remove existing pills but keep the "+ Topic" button
  strip.querySelectorAll('.topic-pill').forEach(p => p.remove());

  const openTopics = state.topics.filter(t => t.endIndex === null);
  for (const topic of openTopics) {
    const pill = document.createElement('button');
    pill.className = 'topic-pill';
    pill.style.setProperty('--topic-c', topic.color);
    pill.dataset.topicId = topic.id;
    pill.title = `End topic: ${topic.label}`;
    pill.innerHTML =
      `<span class="topic-pill-dot"></span>` +
      `<span class="topic-pill-label">${esc(topic.label)}</span>` +
      `<span class="topic-pill-end" aria-hidden="true">✕</span>`;
    pill.addEventListener('click', () => endTopic(topic.id));
    strip.insertBefore(pill, $('new-topic-btn'));
  }
}

// ── Topic gutter (colored bars alongside messages) ────────────────
function refreshTopicGutter() {
  const gutter = $('topic-gutter');
  if (!gutter) return;
  gutter.innerHTML = '';

  if (!state.topics.length) {
    gutter.classList.remove('has-topics');
    return;
  }
  gutter.classList.add('has-topics');

  // Match DOM message elements to their state.messages indices
  const msgElMap = buildMsgElMap();

  const scroller = $('messages-scroller');
  if (!scroller) return;

  state.topics.forEach((topic, topicIdx) => {
    // Find message elements whose state index falls in this topic's range
    const rangeEntries = msgElMap.filter(({ idx }) =>
      idx >= topic.startIndex && (topic.endIndex === null || idx <= topic.endIndex)
    );
    if (!rangeEntries.length) return;

    const firstEl = rangeEntries[0].el;
    const lastEl  = rangeEntries[rangeEntries.length - 1].el;
    const gutterRect  = gutter.getBoundingClientRect();
    const firstRect   = firstEl.getBoundingClientRect();
    const lastRect    = lastEl.getBoundingClientRect();

    // Absolute Y within gutter (both share same scroll parent, so delta cancels scroll)
    const topPx    = firstRect.top  - gutterRect.top;
    // For open (ongoing) topics, extend the bar to the full gutter height
    // so it's visible as a reminder that the topic is still active.
    const bottomPx = topic.endIndex === null
      ? gutterRect.height
      : (lastRect.bottom - gutterRect.top);
    const heightPx = Math.max(bottomPx - topPx, 8);

    const bar = document.createElement('div');
    bar.className     = 'topic-gutter-bar';
    bar.dataset.label = topic.label;
    bar.style.cssText =
      `top: ${topPx}px;` +
      `height: ${heightPx}px;` +
      `background: ${topic.color};` +
      `left: ${4 + topicIdx * 7}px;`;
    if (topic.endIndex === null) bar.classList.add('topic-gutter-bar-open');
    gutter.appendChild(bar);
  });
}

/**
 * Build an array of { idx (state index), el (DOM element) } for all
 * displayable messages currently rendered in #messages.
 */
function buildMsgElMap() {
  const container = $('messages');
  if (!container) return [];
  const result = [];
  container.querySelectorAll('.message[data-msg-index]').forEach(el => {
    const idx = parseInt(el.dataset.msgIndex, 10);
    if (!isNaN(idx)) result.push({ idx, el });
  });
  // Sort by state index to handle any out-of-order appends
  result.sort((a, b) => a.idx - b.idx);
  return result;
}

// Re-render gutter on window resize (message heights may change)
window.addEventListener('resize', () => {
  clearTimeout(window._gutterResizeTimer);
  window._gutterResizeTimer = setTimeout(refreshTopicGutter, 120);
});

// ── Topic name modal ──────────────────────────────────────────────
function openTopicNameModal() {
  $('topic-name-input').value = '';
  // Update hint text to reflect retroactive vs. live start
  const hint = $('topic-name-hint');
  if (hint) {
    hint.textContent = _retroStartIndex !== null
      ? 'This topic will be anchored back to the selected message.'
      : 'Messages from this point forward will be grouped under this topic until you end it. You can run multiple topics in parallel.';
  }
  $('topic-name-modal').classList.remove('hidden');
  requestAnimationFrame(() => $('topic-name-input').focus());
}

function closeTopicNameModal() {
  _retroStartIndex = null;
  $('topic-name-modal').classList.add('hidden');
}

// ── Retroactive end picker modal ──────────────────────────────────
let _retroEndIndex    = null;
let _loreEditUid      = null; // UID being edited in tome entry editor (null = new)
let _currentTomeId    = null; // tome currently open in the entries view

// Normalise legacy string position values ('before_char', etc.) to integers.
function normEntryPos(pos) {
  if (typeof pos === 'number') return pos;
  const MAP = { 'before_char': 0, 'after_char': 1, 'sys_top': 2, 'sys_bottom': 3, 'at_depth': 4 };
  return MAP[pos] ?? 0;
}

/** Normalize SillyTavern-format entry field names to Proto-Familiar native names in-place. */
function normalizeEntry(entry) {
  if ('key' in entry && !('keys' in entry))              entry.keys            = entry.key;
  if ('order' in entry && !('insertion_order' in entry)) entry.insertion_order = entry.order;
  if ('disable' in entry && !('enabled' in entry))       entry.enabled         = !entry.disable;
  return entry;
}

function openRetroEndModal(openTopics, msgIndex) {
  _retroEndIndex = msgIndex;
  const list = $('retro-end-list');
  list.innerHTML = '';
  for (const topic of openTopics) {
    const btn = document.createElement('button');
    btn.className = 'retro-end-topic-btn';
    btn.style.setProperty('--topic-c', topic.color);
    btn.innerHTML =
      `<span class="retro-end-dot"></span>` +
      `<span>${esc(topic.label)}</span>`;
    btn.addEventListener('click', () => {
      const idx = _retroEndIndex;
      closeRetroEndModal();
      endTopicAtIndex(topic, idx);
    });
    list.appendChild(btn);
  }
  $('retro-end-modal').classList.remove('hidden');
}

function closeRetroEndModal() {
  _retroEndIndex = null;
  $('retro-end-modal').classList.add('hidden');
}

// ── Session-memorize: choice modal ───────────────────────────────
// Per-row "Memorize" button in the logs modal opens this picker, which
// branches to either the auto-summarize path (enqueue a memorization job
// and wait for the worker) or the manual-topics path (open a read-only
// transcript with topic-mark buttons).

let _memorizeChoiceSession = null; // session row {sessionId, startedAt, …}

function openMemorizeChoice(session) {
  _memorizeChoiceSession = session;
  const startLabel = session.startedAt
    ? new Date(session.startedAt).toLocaleString([], { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })
    : 'session';
  $('memorize-choice-subtitle').textContent = `Choose how to extract Tome entries from ${startLabel}.`;
  $('memorize-choice-status').classList.add('hidden');
  $('memorize-choice-status').textContent = '';
  $('memorize-choice-auto-btn').disabled   = false;
  $('memorize-choice-manual-btn').disabled = false;
  $('memorize-choice-modal').classList.remove('hidden');
}

function closeMemorizeChoice() {
  _memorizeChoiceSession = null;
  $('memorize-choice-modal').classList.add('hidden');
}

/**
 * Auto-summarize path: enqueue a memorization job for the chosen session
 * and poll until the worker reports done/failed. The worker writes to the
 * Session Memories tome via memorization.js#findOrCreateSessionMemoriesTome.
 */
async function runAutoSummarize(session) {
  if (providerNeedsKey(state.provider) && !state.apiKey.trim()) {
    setMemorizeChoiceStatus('Set an API key in Settings first.', true);
    return;
  }
  setMemorizeChoiceStatus('Loading session…', false);
  $('memorize-choice-auto-btn').disabled   = true;
  $('memorize-choice-manual-btn').disabled = true;

  let messages;
  try {
    const res = await fetch(`/api/logs/${session.sessionId}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    messages = Array.isArray(data.messages) ? data.messages : [];
  } catch (err) {
    setMemorizeChoiceStatus(`Could not load session: ${err.message}`, true);
    $('memorize-choice-auto-btn').disabled   = false;
    $('memorize-choice-manual-btn').disabled = false;
    return;
  }
  if (messages.length < 2) {
    setMemorizeChoiceStatus('Session is too short to memorize.', true);
    $('memorize-choice-auto-btn').disabled   = false;
    $('memorize-choice-manual-btn').disabled = false;
    return;
  }

  setMemorizeChoiceStatus('Memorizing… this can take a few seconds.', false);

  let jobId;
  try {
    const resp = await fetch('/api/memorize', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({
        sessionId:   session.sessionId,
        scope:       'session',
        messages,
        provider:    state.provider,
        apiKey:      state.apiKey,
        baseUrl:      state.baseUrl,
        model:       state.model,
        audienceTag: 'ward-private',
      }),
    });
    if (!resp.ok) throw new Error(await resp.text().catch(() => `HTTP ${resp.status}`));
    const data = await resp.json();
    jobId = data.jobId;
  } catch (err) {
    setMemorizeChoiceStatus(`Failed to enqueue: ${err.message}`, true);
    $('memorize-choice-auto-btn').disabled   = false;
    $('memorize-choice-manual-btn').disabled = false;
    return;
  }

  // Poll this specific job (faster than the 30s background poller) so we can
  // give immediate, in-context feedback for the click the user just made.
  const result = await waitForMemorizationJob(jobId, { timeoutMs: 5 * 60 * 1000 });
  if (result.status === 'done') {
    const n = result.entriesCreated ?? 0;
    setMemorizeChoiceStatus(`✓ ${n} Tome entr${n === 1 ? 'y' : 'ies'} saved to Session Memories.`, false);
    fetch(`/api/memorize/${jobId}/ack`, { method: 'POST' }).catch(() => {});
    loadTomesFromServer?.().catch?.(() => {});
    showMemorizationNotice(n);
    setTimeout(() => { closeMemorizeChoice(); refreshLogsList(); }, 1500);
  } else if (result.status === 'failed') {
    setMemorizeChoiceStatus(`Memorization failed: ${result.lastError ?? 'unknown error'}`, true);
    fetch(`/api/memorize/${jobId}/ack`, { method: 'POST' }).catch(() => {});
    $('memorize-choice-auto-btn').disabled   = false;
    $('memorize-choice-manual-btn').disabled = false;
  } else if (result.status === 'timeout') {
    setMemorizeChoiceStatus('Still running — the result will toast when it finishes.', false);
    $('memorize-choice-auto-btn').disabled   = false;
    $('memorize-choice-manual-btn').disabled = false;
  } else {
    setMemorizeChoiceStatus(`Memorization error: ${result.error ?? 'unknown'}`, true);
    $('memorize-choice-auto-btn').disabled   = false;
    $('memorize-choice-manual-btn').disabled = false;
  }
}

function setMemorizeChoiceStatus(text, isError) {
  const el = $('memorize-choice-status');
  el.textContent = text;
  el.classList.remove('hidden');
  el.style.color = isError ? 'var(--error-color)' : 'var(--text-dim)';
}

/** Poll /api/memorize until the named jobId reaches a terminal state. */
async function waitForMemorizationJob(jobId, { timeoutMs = 5 * 60 * 1000, intervalMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch('/api/memorize');
      if (resp.ok) {
        const jobs = await resp.json();
        const job  = jobs.find(j => j.id === jobId);
        if (job?.status === 'done') {
          return { status: 'done', entriesCreated: job.result?.entriesCreated ?? 0 };
        }
        if (job?.status === 'failed') {
          return { status: 'failed', lastError: job.lastError };
        }
      }
    } catch (err) {
      return { status: 'error', error: err.message };
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return { status: 'timeout' };
}

// ── Session-memorize: manual topics modal ─────────────────────────
// Loads a historical session into a dedicated viewer with the same
// topic-marking workflow as the live chat. Tome entries are saved to
// the Session Memories tome.

let _manualMemorize = null; // { sessionId, messages: [], topics: [], tomeId }

async function openManualMemorize(session) {
  closeMemorizeChoice();

  // Reset state and open the modal in a loading state so the user sees movement.
  _manualMemorize = {
    sessionId: session.sessionId,
    startedAt: session.startedAt,
    messages:  [],
    topics:    [],
    tomeId:    null,
  };
  $('manual-memorize-title').textContent = 'Memorize Session — Manual Topics';
  $('manual-memorize-topics-strip').innerHTML = '';
  $('manual-memorize-messages').innerHTML = '<p class="logs-loading">Loading session…</p>';
  $('manual-memorize-modal').classList.remove('hidden');

  // Load both the session log and the Session Memories tome id in parallel.
  let messages;
  let tomeId;
  try {
    const [logRes, tomeRes] = await Promise.all([
      fetch(`/api/logs/${session.sessionId}`),
      fetch('/api/tomes/session-memories'),
    ]);
    if (!logRes.ok)  throw new Error(`Session log: HTTP ${logRes.status}`);
    if (!tomeRes.ok) throw new Error(`Session Memories tome: HTTP ${tomeRes.status}`);
    const logData  = await logRes.json();
    const tomeData = await tomeRes.json();
    messages = Array.isArray(logData.messages) ? logData.messages : [];
    tomeId   = tomeData.id;
  } catch (err) {
    $('manual-memorize-messages').innerHTML =
      `<p class="logs-error">⚠ Failed to load: ${esc(err.message)}</p>`;
    return;
  }

  _manualMemorize.messages = messages;
  _manualMemorize.tomeId   = tomeId;
  renderManualMemorizeMessages();
  // Refresh registry so the newly-created Session Memories tome appears in the
  // tome library on next open (no-op if it already existed).
  loadTomesFromServer?.().catch?.(() => {});
}

function closeManualMemorize() {
  _manualMemorize = null;
  $('manual-memorize-modal').classList.add('hidden');
}

function renderManualMemorizeMessages() {
  const container = $('manual-memorize-messages');
  container.innerHTML = '';
  const mm = _manualMemorize;
  if (!mm) return;
  if (!mm.messages.length) {
    container.innerHTML = '<p class="logs-empty">This session has no messages.</p>';
    return;
  }

  let rendered = 0;
  mm.messages.forEach((msg, idx) => {
    if (isToolPlumbing(msg)) return; // same filter the memorize worker uses
    rendered++;

    const row = document.createElement('div');
    row.className = `mm-msg mm-msg-${msg.role}`;
    row.dataset.msgIndex = String(idx);

    const stripe = document.createElement('div');
    stripe.className = 'mm-msg-stripe';
    row.appendChild(stripe);

    const header = document.createElement('div');
    header.className = 'mm-msg-header';
    const roleSpan = document.createElement('span');
    roleSpan.textContent = `${msg.role}${msg.timestamp ? ' · ' + formatTimestamp(msg.timestamp) : ''}`;
    header.appendChild(roleSpan);

    const actions = document.createElement('span');
    actions.className = 'mm-msg-actions';
    const startBtn = document.createElement('button');
    startBtn.className = 'mm-msg-action-btn';
    startBtn.textContent = '▷ Topic start';
    startBtn.addEventListener('click', () => manualMemorizeStartTopic(idx));
    actions.appendChild(startBtn);
    const endBtn = document.createElement('button');
    endBtn.className = 'mm-msg-action-btn';
    endBtn.textContent = '□ Topic end';
    endBtn.addEventListener('click', () => manualMemorizeEndTopic(idx));
    actions.appendChild(endBtn);
    header.appendChild(actions);
    row.appendChild(header);

    const content = document.createElement('div');
    content.className = 'mm-msg-content';
    content.textContent = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
    row.appendChild(content);

    container.appendChild(row);
  });

  if (!rendered) {
    container.innerHTML = '<p class="logs-empty">This session has no user/assistant messages to memorize.</p>';
    return;
  }

  refreshManualMemorizeDecorations();
}

function refreshManualMemorizeDecorations() {
  const mm = _manualMemorize;
  if (!mm) return;

  // Topic strip
  const strip = $('manual-memorize-topics-strip');
  strip.innerHTML = '';
  for (const t of mm.topics) {
    const pill = document.createElement('span');
    pill.className = 'mm-topic-pill';
    pill.style.setProperty('--topic-c', t.color);
    const stateLabel = t.endIndex === null ? 'open' : (t.tomeEntryId ? 'saved' : 'closed');
    pill.innerHTML =
      `<span class="mm-topic-pill-dot"></span>` +
      `<span>${esc(t.label)}</span>` +
      `<span class="mm-topic-pill-state">${stateLabel}</span>`;
    strip.appendChild(pill);
  }

  // Per-message colored bands showing which topics cover them
  document.querySelectorAll('#manual-memorize-messages .mm-msg').forEach(row => {
    const idx = parseInt(row.dataset.msgIndex, 10);
    const stripe = row.querySelector('.mm-msg-stripe');
    stripe.innerHTML = '';
    for (const t of mm.topics) {
      const covers = t.startIndex <= idx && (t.endIndex === null || idx <= t.endIndex);
      if (!covers) continue;
      const band = document.createElement('span');
      band.className = 'mm-msg-stripe-band';
      band.style.background = t.color;
      stripe.appendChild(band);
    }
  });
}

function manualMemorizeStartTopic(msgIndex) {
  const mm = _manualMemorize;
  if (!mm) return;
  const label = prompt('Topic label (optional):', `Topic ${mm.topics.length + 1}`);
  if (label === null) return; // cancelled
  const used   = new Set(mm.topics.map(t => t.color));
  const color  = TOPIC_COLORS.find(c => !used.has(c)) ?? TOPIC_COLORS[mm.topics.length % TOPIC_COLORS.length];
  mm.topics.push({
    id:          generateId(),
    label:       label.trim() || `Topic ${mm.topics.length + 1}`,
    color,
    startIndex:  msgIndex,
    endIndex:    null,
    tomeEntryId: null,
  });
  refreshManualMemorizeDecorations();
}

function manualMemorizeEndTopic(msgIndex) {
  const mm = _manualMemorize;
  if (!mm) return;
  const open = mm.topics.filter(t => t.endIndex === null && t.startIndex <= msgIndex);
  if (!open.length) {
    alert('No open topic to end here. Click "Topic start" on an earlier message first.');
    return;
  }
  let topic;
  if (open.length === 1) {
    topic = open[0];
  } else {
    const choice = prompt(
      `End which topic?\n${open.map(t => `- ${t.label}`).join('\n')}`,
      open[0].label,
    );
    if (choice === null) return; // cancelled
    topic = open.find(t => t.label === choice.trim());
    if (!topic) { alert(`No open topic named "${choice.trim()}".`); return; }
  }

  // Gather range messages, filtered like the worker does.
  const rangeMessages = collectSummarizableRange(mm.messages, topic.startIndex, msgIndex);
  if (rangeMessages.length < 2) {
    alert('A topic needs at least two non-tool messages to summarize. Pick a later message to end at.');
    return; // keep the topic open so the user can try again
  }

  topic.endIndex = msgIndex;
  refreshManualMemorizeDecorations();

  openSummaryModal(topic, {
    sessionId:     mm.sessionId,
    tomeId:        mm.tomeId,
    rangeMessages,
    onSaved:       () => { refreshManualMemorizeDecorations(); },
  });
  generateTopicSummary(topic, rangeMessages);
}

// ── Summary generation ────────────────────────────────────────────
let _pendingSummaryTopic = null;

async function generateTopicSummary(topic, rangeMessages) {
  // Conversation data rides as role-faithful turns — my human's lines as `user`,
  // my own as `assistant` — never flattened into one blob, and never all crammed
  // into a single user turn (correct turn assignment, per the entity-as-subject
  // role rule). A registered speaker (a villager in a shared room) keeps a
  // `[Name]:` label so they aren't read as my human; the ward's own turns stay
  // unlabelled — the role carries them — matching the extraction transcript.
  // The `speaker` rides through too, so the server's name-field stamp resolves a
  // villager turn to their slug instead of defaulting it to ward-<slug>.
  const convTurns = rangeMessages
    .filter(m => m && (m.role === 'user' || m.role === 'assistant') && String(m.content ?? '').trim())
    .map(m => {
      if (m.role !== 'user') return { role: 'assistant', content: String(m.content ?? '') };
      const c = String(m.content ?? '');
      const content = m.speaker && !/^\[[^\]]+\]:/.test(c) ? `[${m.speaker}]: ${c}` : c;
      return m.speaker ? { role: 'user', content, speaker: m.speaker } : { role: 'user', content };
    });

  const userLabel = userNamedTopicLabel(topic);
  const focusBlock = userLabel
    ? `\n\n### Focus topic\nMy human named this topic "${userLabel}". I will center the entry on that topic. I'll skip tangential threads in the conversation that don't bear on it.`
    : '';

  const instruction = `I am writing a Tome entry for myself, the Familiar. The entry is my own private notes to myself — first-person reference material that gets injected back into my context (and therefore resurfaces in my "brain") when its keywords appear in a future conversation. I write in my own individual voice as {{char}}. In order for everything to work well, I follow the craft rules below carefully.${focusBlock}

I will return ONLY valid JSON (no markdown fences, no commentary) with exactly these fields, otherwise the Tome may break and be unusable:
{
  "title":    "Short label for the entry comment (max 60 chars).",
  "content":  "First-person notes to myself. See rules below.",
  "keywords": ["conversational phrase 1", "conversational phrase 2", ...],
  "sticky":   3
}

### Content rules (most important)
I write content as my own first-person private notes to myself about this situation. NOT a summary of what happened.
Structure:
  1. One short framing line — what is happening and why (so I understand the situation, not just the rules).
  2. 3–5 action bullets — what I will do.
  3. 1–2 prohibition bullets — what I will NOT do. These are usually the most valuable: I name the well-intentioned default response that would make things worse.
Style:
  - First person, I am speaking as myself ("I", "my", "me"). I can use {{user}} wherever my human's name belongs.
  - In my voice, befitting my identity, personality, and interests. Notes, not a textbook.
  - Short declarative bullets. The whole entry should be readable in 5–10 seconds.
  - I avoid including narrative summaries of "what they said" — I instead distil the situation and my response, not the transcript.

  This is an expression of my agency and what I want to become a permanent or longterm part of myself, so that is how I choose what exactly to take note of and how to frame it.

### Keyword rules
Keywords are TRIGGERS, not labels. They must be phrases my human or I would literally say when this situation recurs or the subject comes up naturally — not the name of the topic.
  - WRONG: "executive dysfunction", "rejection sensitive dysphoria", "hyperfocus".
  - RIGHT: "don't know where to start", "did I say something wrong", "been at this for".
I derive them by imagining what my human would actually type when the situation is happening, then extracting distinctive phrases.
  - I prefer multi-word phrases over single common words (avoid bare "tired", "can't", "hard").
  - As many keywords as I need to be comprehensive. Each one specific enough not to fire in unrelated conversations.
  - I can use SillyTavern-style regex (e.g. "/can't (make|bring) myself/i") when a concept has predictable variants. It's pretty much identical to JavaScript RegEx.

### Sticky rules
I will pick a sticky value (integer, number of turns the entry stays active after first match):
  - null = one-shot lore/fact that does not need persistence.
  - 2    = brief states that typically resolve quickly.
  - 3    = moderate states needing a few exchanges (distraction, sleep note, transition).
  - 4–5  = complex/intense states taking multiple turns to navigate (paralysis, RSD, emotional dysregulation).
  - 8+   = ongoing modes that should persist across the whole session.`;

  // My own thinking (the instruction) is a SYSTEM message; the conversation I'm
  // distilling rides as its own role-faithful turns between two system framings;
  // the closing directive re-anchors the JSON task after the transcript so a turn
  // that ends on my human's line doesn't tempt a conversational reply.
  const messages = [
    { role: 'system', content: instruction },
    ...convTurns,
    { role: 'system', content: "That's the conversation I'm distilling. Now I write my Tome entry as JSON, exactly per the rules above — my own first-person notes, in my voice." },
  ];

  try {
    const resp = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        provider:    state.provider,
        apiKey:      state.apiKey,
        baseUrl:      state.baseUrl,
        model:       state.model,
        messages,
        stream:      false,
        temperature: 0.25,
        max_tokens:  800,
      }),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (data.error) throw new Error(data.error);
    const raw = data.choices?.[0]?.message?.content ?? '';
    const jsonMatch = raw.match(/\{[\s\S]+\}/);
    if (!jsonMatch) throw new Error('No JSON found in response');
    const parsed = JSON.parse(jsonMatch[0]);
    populateSummaryForm(parsed);
  } catch (err) {
    // Show editable blank form so user can write summary manually
    populateSummaryForm({
      title:    topic.label,
      content:  '',
      keywords: [],
      sticky:   null,
    });
    // Surface error as placeholder hint
    $('summary-content-input').placeholder = `Auto-generation failed: ${err.message}. Please write a summary manually.`;
  }
}

async function regenerateSummary(topic) {
  $('summary-regen-btn').disabled = true;
  $('summary-save-btn').disabled  = true;
  $('summary-generating-hint').classList.remove('hidden');
  $('summary-form').classList.add('hidden');

  // Manual-session contexts capture their messages at open time so regen still
  // works even if the manual viewer has been closed in the meantime.
  let rangeMessages;
  if (_pendingSummaryContext?.rangeMessages) {
    rangeMessages = _pendingSummaryContext.rangeMessages;
  } else {
    rangeMessages = collectSummarizableRange(state.messages, topic.startIndex, topic.endIndex);
  }
  await generateTopicSummary(topic, rangeMessages);
}

function populateSummaryForm({ title, content, keywords, sticky }) {
  $('summary-title-input').value   = title ?? '';
  $('summary-content-input').value = content ?? '';
  $('summary-keys-input').value    = Array.isArray(keywords) ? keywords.join(', ') : (keywords ?? '');
  const stickyInput = $('summary-sticky-input');
  if (stickyInput) {
    stickyInput.value = (typeof sticky === 'number' && Number.isFinite(sticky) && sticky > 0) ? String(sticky) : '';
  }
  $('summary-generating-hint').classList.add('hidden');
  $('summary-form').classList.remove('hidden');
  $('summary-regen-btn').disabled = false;
  $('summary-save-btn').disabled  = false;
}

// ── Summary modal ─────────────────────────────────────────────────
// When _pendingSummaryContext is set, savePendingSummary routes the entry
// to a specific tome and uses the supplied sessionId / onSaved callback
// instead of the default (live-session) behaviour.
let _pendingSummaryContext = null; // { sessionId, tomeId, onSaved(uid) } | null

function openSummaryModal(topic, context = null) {
  _pendingSummaryTopic   = topic;
  _pendingSummaryContext = context;
  $('summary-modal-title').textContent = `Tome entry: ${topic.label}`;
  $('summary-generating-hint').classList.remove('hidden');
  $('summary-form').classList.add('hidden');
  $('summary-regen-btn').disabled = true;
  $('summary-save-btn').disabled  = true;
  $('summary-modal').classList.remove('hidden');
}

function closeSummaryModal() {
  $('summary-modal').classList.add('hidden');
  _pendingSummaryTopic   = null;
  _pendingSummaryContext = null;
}

async function savePendingSummary() {
  const topic = _pendingSummaryTopic;
  if (!topic) return;

  const title    = $('summary-title-input').value.trim();
  const content  = $('summary-content-input').value.trim();
  const keysRaw  = $('summary-keys-input').value;
  const keys     = keysRaw.split(',').map(k => k.trim()).filter(Boolean);
  const stickyEl = $('summary-sticky-input');
  const stickyN  = stickyEl ? parseInt(stickyEl.value, 10) : NaN;
  const sticky   = Number.isFinite(stickyN) && stickyN > 0 ? stickyN : null;

  if (!title || !content) {
    alert('Please fill in at least a title and summary content before saving.');
    return;
  }

  const ctx = _pendingSummaryContext;
  const uid = generateId();
  const entry = {
    uid,
    comment:          title,
    keys,
    keysecondary:     [],
    content,
    constant:            false,
    selective:           false,
    selectiveLogic:      0,
    enabled:             true,
    position:            0,  // 0=before_char, 1=after_char, 2=sys_top, 3=sys_bottom, 4=at_depth
    depth:               4,
    role:                0,
    scanDepth:           null,
    caseSensitive:       null,
    matchWholeWords:     null,
    probability:         100,
    sticky,
    cooldown:            null,
    preventRecursion:    false,
    delayUntilRecursion: false,
    excludeRecursion:    false,
    group:               '',
    groupWeight:         null,
    insertion_order:  100,
    created_at:       new Date().toISOString(),
    learnedAt:        new Date().toISOString(),
    session_id:       ctx?.sessionId ?? state.sessionId,
    message_range:    [topic.startIndex, topic.endIndex],
    // The room it came from, when others were present: the server gates the
    // note within that circle (tome-audience.js, 0.14.95).
    ...(sessionIsSharedRoom() ? { room: state.sessionAudience } : {}),
  };

  try {
    // Route to the context-supplied tome (manual session memorization) or
    // fall back to the first enabled tome (live-session topic save).
    let targetTomeId = ctx?.tomeId ?? null;
    if (!targetTomeId) {
      const targetTome = await getDefaultTomeForSaving();
      if (!targetTome) throw new Error('No tome available for saving.');
      targetTomeId = targetTome.id;
    }
    const tRes = await fetch(`/api/tomes/${targetTomeId}`);
    if (!tRes.ok) throw new Error(`HTTP ${tRes.status}`);
    const tomeData = await tRes.json();
    tomeData.entries[uid] = entry;
    await fetch(`/api/tomes/${targetTomeId}`, {
      method:  'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entries: tomeData.entries }),
    });
    state.tomeCache[targetTomeId] = tomeData;
    // Link back to topic (live session only; manual sessions track topics separately)
    topic.tomeEntryId = uid;
    if (!ctx) saveTopics();
    if (ctx?.onSaved) ctx.onSaved(uid);
    closeSummaryModal();
  } catch (err) {
    alert(`Failed to save Tome entry: ${err.message}`);
  }
}

// ── Tomes: server sync ───────────────────────────────────────────
async function loadTomesFromServer() {
  try {
    // Ensure the Session Memories tome exists before listing, so it always
    // appears in the library even before its first entry is written.
    await fetch('/api/tomes/session-memories').catch(() => {});
    const res  = await fetch('/api/tomes');
    if (!res.ok) return;
    const list = await res.json(); // array of { id, name, description, enabled, entryCount }
    state.tomeRegistry = list;
    // Pre-load enabled tomes into cache
    await Promise.all(
      list.filter(t => t.enabled).map(async t => {
        try {
          const r = await fetch(`/api/tomes/${t.id}`);
          if (r.ok) state.tomeCache[t.id] = await r.json();
        } catch { /* skip */ }
      })
    );
  } catch { /* non-critical */ }
}

// ── Lorebook engine ───────────────────────────────────────────────

/** Try to parse /pattern/flags regex from a keyword string. */
function parseKeywordRegex(kw) {
  const m = kw.match(/^\/(.+)\/([gimsuy]*)$/);
  if (!m) return null;
  try { return new RegExp(m[1], m[2] || ''); } catch { return null; }
}

/**
 * Test a single keyword against haystack.
 * Respects per-entry and global caseSensitive / matchWholeWords settings.
 * Supports /regex/flags syntax.
 */
function matchKeyword(haystack, keyword, entry) {
  const re = parseKeywordRegex(keyword);
  if (re) return re.test(haystack);
  const cs = entry.caseSensitive ?? state.tomeCaseSensitive ?? false;
  const ww = entry.matchWholeWords ?? state.tomeMatchWholeWords ?? false;
  const h  = cs ? haystack : haystack.toLowerCase();
  const kw = cs ? keyword  : keyword.toLowerCase();
  if (ww) {
    const kwEscaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`(?:^|\\W)${kwEscaped}(?:$|\\W)`, cs ? '' : 'i').test(haystack);
  }
  return h.includes(kw);
}

/**
 * Main tome activation engine.
 * Returns { sys_top, before_char, after_char, sys_bottom, at_depth } arrays of activated entries.
 * Aggregates entries from all enabled tomes cached in state.tomeCache.
 */
// A web session with others present is a shared room — the same signal that
// sends sessionAudience to the server.
function sessionIsSharedRoom() {
  return !!(state.sessionAudience?.participants?.length || state.sessionAudience?.location);
}

// ── Tomes modal (manager) ─────────────────────────────────────────
function openTomesModal() {
  $('tomes-modal').classList.remove('hidden');
  refreshTomesList();
}

function closeTomesModal() {
  $('tomes-modal').classList.add('hidden');
}

// My Familiar's tome edits and deletes (tome-edits.js, A4), newest first, each
// with Restore. Hidden until there's something; collapsed, so it stays calm.
async function refreshTomeEdits() {
  const box = $('tome-edits'), list = $('tome-edits-list');
  if (!box || !list) return;
  let items = [];
  try { items = (await (await fetch('/api/tome-edits')).json()).items ?? []; } catch { /* leave it hidden */ }
  box.hidden = !items.length;
  $('tome-edits-count').textContent = items.length ? String(items.length) : '';
  list.innerHTML = items.slice(0, 20).map(r => {
    const title = esc(r.before?.comment ?? '(untitled)');
    const what = r.action === 'delete' ? `Took out “${title}” from ${esc(r.tomeName)}` : `Changed “${title}” in ${esc(r.tomeName)}`;
    const act = r.restoredAt
      ? '<span class="field-hint">put back</span>'
      : `<button type="button" class="btn-ghost tome-edit-restore" data-id="${esc(r.id)}" aria-label="Put back the old “${title}”">Restore</button>`;
    return `<li><span>${what} <span class="field-hint">${esc(relTimeShort(r.at))}</span></span>${act}</li>`;
  }).join('');
  list.querySelectorAll('.tome-edit-restore').forEach(btn => btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      const r = await fetch(`/api/tome-edits/${encodeURIComponent(btn.dataset.id)}/restore`, { method: 'POST' });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data.ok === false) { alert(data.text || `Couldn’t put it back (${r.status}).`); btn.disabled = false; return; }
      if (data.changedSince) alert(data.text);
      refreshTomesList();
    } catch (err) { alert(`Couldn’t put it back: ${err?.message ?? err}`); btn.disabled = false; }
  }));
}

async function refreshTomesList() {
  refreshTomeTaggingStatus();
  refreshTomeEdits();
  await loadTomesFromServer();
  const container = $('tomes-list');
  container.innerHTML = '';
  const tomes = state.tomeRegistry.filter(t => t && t.id);
  if (!tomes.length) {
    container.innerHTML = '<p class="lorebook-empty">No tomes yet. Click <strong>+ New Tome</strong> to create one.</p>';
    return;
  }
  for (const tome of tomes) {
    const div = document.createElement('div');
    div.className = 'lorebook-entry';
    div.innerHTML = `
      <div class="lorebook-entry-header">
        <div class="lorebook-entry-title">${esc(tome.name ?? 'Untitled')}</div>
        <div class="lorebook-entry-actions">
          <button class="btn-ghost tome-open-btn" data-id="${esc(tome.id)}" title="View entries">Open</button>
          <button class="btn-ghost tome-toggle-btn" data-id="${esc(tome.id)}" title="${tome.enabled ? 'Disable tome' : 'Enable tome'}">${tome.enabled ? 'Enabled' : 'Disabled'}</button>
          <button class="btn-ghost tome-grad-btn" data-id="${esc(tome.id)}" title="${tome.graduationExempt ? 'Graduation skips this tome. Click to allow it again.' : 'Tome Graduation may move durable facts out of this tome. Click to protect it.'}">${tome.graduationExempt ? '🛡 Protected' : 'Graduatable'}</button>
          ${tomeShareSelectHTML(tome)}
          <button class="btn-ghost lore-delete-btn" data-id="${esc(tome.id)}" title="Delete tome" aria-label="Delete tome">${msIcon('delete')}</button>
        </div>
      </div>
      ${tome.description ? `<div class="lorebook-entry-content">${esc(tome.description)}</div>` : ''}
      <div class="lorebook-entry-meta">${tome.entryCount} entr${tome.entryCount !== 1 ? 'ies' : 'y'}</div>
    `;
    div.querySelector('.tome-open-btn').addEventListener('click', () => openTomeEntriesModal(tome.id));
    div.querySelector('.tome-toggle-btn').addEventListener('click', () => toggleTomeEnabled(tome.id));
    div.querySelector('.tome-grad-btn').addEventListener('click', () => toggleTomeGraduation(tome.id));
    div.querySelector('.tome-share-select')?.addEventListener('change', (ev) => setTomeRoomShare(tome.id, ev.target.value));
    div.querySelector('.lore-delete-btn').addEventListener('click', () => deleteTome(tome.id));
    container.appendChild(div);
  }
}

// ── Tome lore in shared rooms (room-lore.js, 0.14.90–0.14.91) ──────────
// A tome's setting: by each note's tag (default), always, or never. A private
// tome (Session Memories, or marked wardOnly) is fixed at never server-side.
const TOME_SHARE_LABELS = { content: 'Shared rooms: by note', always: 'Shared rooms: always', never: 'Shared rooms: never' };
function tomeShareSelectHTML(tome) {
  if (tome.roomShareLocked) {
    return `<span class="ke-badge ke-badge-cw-high" title="Private: this tome never comes along to shared rooms">Private</span>`;
  }
  const cur = tome.roomShare ?? 'content';
  const opts = Object.entries(TOME_SHARE_LABELS)
    .map(([v, l]) => `<option value="${v}"${cur === v ? ' selected' : ''}>${esc(l)}</option>`).join('');
  return `<select class="ke-select tome-share-select" data-id="${esc(tome.id)}" aria-label="Whether this tome comes along to shared rooms" title="In a friend's DM, a Discord channel or a chat with others present: follow each note's own setting; or always bring this tome (a note with its own topics still follows them); or never">${opts}</select>`;
}

async function setTomeRoomShare(tomeId, roomShare) {
  try {
    await fetch(`/api/tomes/${tomeId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ roomShare }),
    });
    await refreshTomesList();
  } catch (err) {
    alert(`Failed to update tome: ${err.message}`);
  }
}

// One note's setting, as a badge: mine / by topic / just us / not sorted.
function tomeEntryShareBadge(entry) {
  if (entry?.wardOnly === true) return '<span class="ke-badge ke-badge-cw-high" title="Never comes along to shared rooms">Just us</span>';
  const tag = String(entry?.contentTag ?? '').trim();
  if (tag === 'self') return '<span class="ke-badge ke-badge-register" title="Your Familiar\'s own note: comes along to any room">Familiar\'s own</span>';
  if (tag) return tag.split('+').map(t => keContentTagBadge(t.trim())).join('');
  return entry?.contentTagReviewedAt
    ? '<span class="ke-badge ke-badge-cw-low" title="Looked at, couldn\'t tell: stays out of shared rooms">Unsure</span>'
    : '<span class="ke-badge ke-badge-cw-low" title="Not sorted yet: stays out of shared rooms">Not sorted</span>';
}

// Where the sorting stands, under the toggle. Best effort.
async function refreshTomeTaggingStatus() {
  const el = $('tome-tagging-status');
  if (!el) return;
  try {
    const r = await fetch('/api/tome-tagging', { cache: 'no-store' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const { status: s, events } = await r.json();
    if (!s?.total) { el.textContent = 'No notes to sort right now.'; return; }
    const sorted = s.total - s.unsorted;
    const last = events?.[0]?.loggedAt ? ` Last pass ${new Date(events[0].loggedAt).toLocaleString()}.` : '';
    el.textContent = `Sorted ${sorted} of ${s.total} notes: ${s.self} your Familiar's own, ${s.topic} by topic, ${s.private} just between you, ${s.unsure} unsure. ${s.unsorted} waiting.${last}`;
  } catch {
    el.textContent = '';
  }
}

async function toggleTomeGraduation(tomeId) {
  const tome = state.tomeRegistry.find(t => t.id === tomeId);
  if (!tome) return;
  try {
    await fetch(`/api/tomes/${tomeId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ graduationExempt: !tome.graduationExempt }),
    });
    await refreshTomesList();
  } catch (err) {
    console.error('toggle tome graduation failed', err);
  }
}

async function toggleTomeEnabled(tomeId) {
  const tome = state.tomeRegistry.find(t => t.id === tomeId);
  if (!tome) return;
  try {
    await fetch(`/api/tomes/${tomeId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: !tome.enabled }),
    });
    await refreshTomesList();
  } catch (err) {
    alert(`Failed to update tome: ${err.message}`);
  }
}

async function deleteTome(tomeId) {
  const tome = state.tomeRegistry.find(t => t.id === tomeId);
  if (!confirm(`Delete tome "${tome?.name ?? tomeId}" and all its entries? This cannot be undone.`)) return;
  try {
    await fetch(`/api/tomes/${tomeId}`, { method: 'DELETE' });
    delete state.tomeCache[tomeId];
    await refreshTomesList();
  } catch (err) {
    alert(`Failed to delete tome: ${err.message}`);
  }
}

// ── New tome modal ────────────────────────────────────────────────
function openNewTomeModal() {
  $('new-tome-name-input').value = '';
  $('new-tome-description-input').value = '';
  $('new-tome-modal').classList.remove('hidden');
  requestAnimationFrame(() => $('new-tome-name-input').focus());
}

function closeNewTomeModal() {
  $('new-tome-modal').classList.add('hidden');
}

async function createNewTome() {
  const name = $('new-tome-name-input').value.trim();
  if (!name) { alert('Please enter a name for the tome.'); return; }
  const description = $('new-tome-description-input').value.trim();
  try {
    const res = await fetch('/api/tomes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, description }),
    });
    if (!res.ok) throw new Error((await res.json()).error || 'Failed to create tome.');
    closeNewTomeModal();
    await refreshTomesList();
  } catch (err) {
    alert(`Failed to create tome: ${err.message}`);
  }
}

// ── Tome entries modal ─────────────────────────────────────────────
function openTomeEntriesModal(tomeId) {
  _currentTomeId = tomeId;
  const tome = state.tomeRegistry.find(t => t.id === tomeId);
  $('tome-entries-modal-title').textContent = tome?.name ?? 'Tome Entries';
  $('tome-entries-modal').classList.remove('hidden');
  bindResizableModal('tome-entries-modal-inner', 'pf-tome-entries-modal-size');
  refreshTomeEntriesList();
}

function closeTomeEntriesModal() {
  $('tome-entries-modal').classList.add('hidden');
  _currentTomeId = null;
}

async function refreshTomeEntriesList() {
  if (!_currentTomeId) return;
  const container = $('tome-entries-list');
  container.innerHTML = '<p class="logs-loading">Loading\u2026</p>';
  try {
    const res = await fetch(`/api/tomes/${_currentTomeId}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const tome = await res.json();
    state.tomeCache[_currentTomeId] = tome;
    container.innerHTML = '';
    const entries = Object.values(tome.entries ?? {});
    if (!entries.length) {
      container.innerHTML = '<p class="lorebook-empty">No entries in this tome yet. Click <strong>+ New</strong> to add one.</p>';
      return;
    }
    entries.sort((a, b) => new Date(b.created_at ?? 0) - new Date(a.created_at ?? 0));
    for (const entry of entries) {
      const div = document.createElement('div');
      div.className = 'lorebook-entry';
      const keyTagsHtml = (entry.keys ?? []).slice(0, 8).map(k => `<span class="lorebook-key-tag">${esc(k)}</span>`).join('');
      const dateStr = entry.created_at
        ? new Date(entry.created_at).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })
        : '';
      const posLabel = ['Before char', 'After char', 'Sys top', 'Sys bottom', '@Depth'][normEntryPos(entry.position)] ?? '';
      const constBadge = entry.constant ? ' \u00b7 <strong>always-on</strong>' : '';
      div.innerHTML = `
        <div class="lorebook-entry-header">
          <div class="lorebook-entry-title">${esc(entry.comment ?? 'Untitled')}</div>
          <div class="lorebook-entry-actions">
            <button class="btn-ghost lore-edit-btn" data-uid="${esc(entry.uid)}" title="Edit entry">Edit</button>
            <button class="btn-ghost lore-toggle-btn" data-uid="${esc(entry.uid)}" title="${entry.enabled ? 'Disable entry' : 'Enable entry'}">${entry.enabled ? 'Enabled' : 'Disabled'}</button>
            <button class="btn-ghost lore-delete-btn" data-uid="${esc(entry.uid)}" title="Delete entry" aria-label="Delete entry">\u2715</button>
          </div>
        </div>
        <div class="lorebook-entry-keys">${keyTagsHtml}</div>
        <div class="lorebook-entry-content">${esc(entry.content ?? '')}</div>
        <div class="lorebook-entry-meta">${esc(dateStr)}${constBadge} \u00b7 ${posLabel}${tomeEntryShareBadge(entry)}</div>
      `;
      div.querySelector('.lore-edit-btn').addEventListener('click', () => openLoreEditor(entry.uid));
      div.querySelector('.lore-toggle-btn').addEventListener('click', () => toggleTomeEntry(entry.uid));
      div.querySelector('.lore-delete-btn').addEventListener('click', () => deleteTomeEntry(entry.uid));
      container.appendChild(div);
    }
  } catch (err) {
    container.innerHTML = `<p class="logs-error">\u26a0 Failed to load entries: ${esc(String(err.message))}</p>`;
  }
}

async function toggleTomeEntry(uid) {
  if (!_currentTomeId) return;
  const tome = state.tomeCache[_currentTomeId];
  if (!tome?.entries[uid]) return;
  tome.entries[uid].enabled = !tome.entries[uid].enabled;
  try {
    await fetch(`/api/tomes/${_currentTomeId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entries: tome.entries }),
    });
    refreshTomeEntriesList();
  } catch (err) {
    alert(`Failed to update entry: ${err.message}`);
  }
}

async function deleteTomeEntry(uid) {
  if (!_currentTomeId) return;
  if (!confirm('Delete this entry? This cannot be undone.')) return;
  try {
    await fetch(`/api/tomes/${_currentTomeId}/entries/${uid}`, { method: 'DELETE' });
    const tome = state.tomeCache[_currentTomeId];
    if (tome?.entries) delete tome.entries[uid];
    refreshTomeEntriesList();
  } catch (err) {
    alert(`Failed to delete entry: ${err.message}`);
  }
}

/** Return the first enabled tome, or create a "General" tome if none exist. */
async function getDefaultTomeForSaving() {
  const enabled = state.tomeRegistry.filter(t => t.enabled);
  if (enabled.length > 0) return enabled[0];
  // Create a default tome
  const res = await fetch('/api/tomes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'General', description: 'Default tome for session memories and topic summaries.' }),
  });
  if (!res.ok) throw new Error('Failed to create default tome.');
  await loadTomesFromServer();
  const { id } = await res.json();
  return state.tomeRegistry.find(t => t.id === id) ?? state.tomeRegistry[0] ?? null;
}

// ── Diagnostics ─────────────────────────────────────────────────────────
//
// On demand, gather a plain-text snapshot the user can paste into a bug
// report. Combines navigator-derived system info, current Proto-Familiar
// state, a live /api/health probe (so server-side timeouts / unreachable
// servers show up immediately), and the recent in-app event log.

async function buildDiagnosticReport() {
  const nav  = navigator;
  const scr  = screen;
  const now  = new Date();
  const lines = [];
  const add = (k, v) => lines.push(`${k.padEnd(22)} ${v}`);
  const section = title => { lines.push('', `── ${title} ${'─'.repeat(Math.max(0, 56 - title.length))}`); };

  lines.push(`Proto-Familiar diagnostic report`);
  lines.push(`generated: ${now.toISOString()} (${now.toString()})`);

  section('System');
  add('userAgent',           nav.userAgent ?? '?');
  add('platform',            nav.platform ?? nav.userAgentData?.platform ?? '?');
  add('language',            nav.language ?? '?');
  add('hardwareConcurrency', nav.hardwareConcurrency ?? '?');
  add('deviceMemory (GB)',   nav.deviceMemory ?? '?');
  add('connection',          nav.connection ? `${nav.connection.effectiveType ?? '?'} ${nav.connection.downlink ?? '?'}Mb/s${nav.connection.rtt ? ` ${nav.connection.rtt}ms` : ''}` : '?');
  add('online',              String(nav.onLine));
  add('screen',              scr ? `${scr.width}×${scr.height} @ ${window.devicePixelRatio ?? 1}x dpr` : '?');
  add('viewport',            `${window.innerWidth}×${window.innerHeight}`);
  add('colorScheme',         (typeof window.matchMedia === 'function')
                               ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
                               : '?');
  try { add('timezone',      Intl.DateTimeFormat().resolvedOptions().timeZone ?? '?'); }
  catch { add('timezone',    '?'); }

  section('Proto-Familiar');
  // The running server version — the first thing to check when a fix "isn't
  // working": an install that can't self-update is often simply on old code.
  try {
    const vr = await fetch('/api/version', { cache: 'no-store' });
    const vd = vr.ok ? await vr.json() : null;
    add('app version',       vd?.version ?? '(endpoint present but no version)');
  } catch { add('app version', '(unreachable / old build without /api/version)'); }
  add('url',                 location.href);
  add('provider',            state.provider ?? '?');
  add('model',               state.model ?? '?');
  add('apiKey set',          state.apiKey && state.apiKey.trim() ? 'yes' : 'no');
  add('streaming',           String(state.streaming));
  add('toolsEnabled',        String(state.toolsEnabled));
  add('temperature',         String(state.temperature ?? '?'));
  add('max_tokens',          String(state.maxTokens ?? '?'));
  add('sessionId',           state.sessionId ?? '(none)');
  add('sessionStartedAt',    state.sessionStartedAt ?? '(none)');
  add('messages',            String(state.messages?.length ?? 0));
  add('topics',              String(state.topics?.length ?? 0));
  add('tomeRegistry',        String(state.tomeRegistry?.length ?? 0));
  add('customTools',         state.customTools ? `${state.customTools.length} chars` : '(empty)');
  add('lastThalamus', lastThalamus
    ? `static=${(lastThalamus.static ?? '').length}ch dynamic=${(lastThalamus.dynamic ?? '').length}ch @ depth=${lastThalamus.depth} (injectedAt=${lastThalamus.injectedAt})`
    : '(none — no enriched response captured yet)');

  // localStorage estimate (rough — only our own keys)
  let lsBytes = 0;
  try {
    for (const k of Object.keys(localStorage)) lsBytes += (k.length + (localStorage.getItem(k)?.length ?? 0));
  } catch { /* not available */ }
  add('localStorage (bytes)', String(lsBytes));

  section('Server probe (/api/health)');
  const probeStart = performance.now();
  try {
    const r = await fetch('/api/health', { cache: 'no-store' });
    const ms = Math.round(performance.now() - probeStart);
    add('status', `${r.status} ${r.statusText}`);
    add('roundTrip',  `${ms} ms`);
  } catch (err) {
    add('status', `FAILED: ${err.message}`);
  }

  section('Last sent prompt summary');
  if (!lastSentMessages) {
    lines.push('  (none — no message sent yet this session)');
  } else {
    add('messages',  String(lastSentMessages.length));
    add('roles',     lastSentMessages.map(m => m.role).join(','));
    add('system seg sources', (lastBuildSegments?.systemSegments ?? []).map(s => s.source).join(',') || '(none)');
    add('at-depth lore splices', String((lastBuildSegments?.atDepthInjections ?? []).length));
    add('thalamus injection', lastThalamus
      ? `static=${(lastThalamus.static ?? '').length}ch dynamic=${(lastThalamus.dynamic ?? '').length}ch @ depth=${lastThalamus.depth}`
      : 'none');
  }

  section(`Recent events (${debugLog.length} / cap ${DEBUG_LOG_CAP})`);
  if (!debugLog.length) {
    lines.push('  (no events captured yet)');
  } else {
    for (const e of debugLog.slice(-100)) {
      lines.push(`  ${e.ts}  ${e.type.padEnd(20)} ${e.detail}`);
    }
  }

  return lines.join('\n');
}

// ── Regex/trigger tracer (ward diagnostic) ──────────────────────
// Per-turn, which regexes/keywords fired: tool-surfacing modules + threat
// signals (via the server, the real modules) and tome keywords (client-side,
// the real matcher). For tuning triggers. Nothing is stored.
function traceGatherTurns(lastN) {
  const msgs = Array.isArray(state.messages) ? state.messages : [];
  const turns = [];
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i]?.role !== 'user' || typeof msgs[i].content !== 'string') continue;
    let prevAssistant = '';
    for (let j = i - 1; j >= 0; j--) {
      if (msgs[j]?.role === 'assistant' && typeof msgs[j].content === 'string') { prevAssistant = msgs[j].content; break; }
    }
    turns.push({ user: msgs[i].content, assistant: prevAssistant, timestamp: msgs[i].timestamp });
  }
  return (lastN > 0 && turns.length > lastN) ? turns.slice(-lastN) : turns;
}

function traceTomeEntries() {
  return Object.values(state.tomeCache ?? {})
    .filter(t => t && t.enabled !== false)
    .flatMap(t => Object.values(t.entries ?? {}));
}

async function runSessionTrace() {
  const out = $('trace-output');
  if (!out) return;
  const analyzers = [];
  if ($('trace-a-surfacing')?.checked) analyzers.push('surfacing');
  if ($('trace-a-threat')?.checked)    analyzers.push('threat');
  const doTomes = !!$('trace-a-tomes')?.checked;
  const lastN = Math.max(0, parseInt($('trace-last-n')?.value, 10) || 0);
  const turns = traceGatherTurns(lastN);
  if (!turns.length) { out.textContent = 'No user turns in this session yet.'; return; }
  if (!analyzers.length && !doTomes) { out.textContent = 'Tick at least one signal to trace.'; return; }
  out.textContent = 'Tracing…';

  let serverTurns = [];
  if (analyzers.length) {
    try {
      const r = await fetch('/api/diagnostics/session-trace', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ turns: turns.map(t => ({ user: t.user, assistant: t.assistant })), analyzers }),
      });
      const data = await r.json();
      if (data?.ok === false) throw new Error(data.error || 'trace failed');
      serverTurns = Array.isArray(data?.turns) ? data.turns : [];
    } catch (err) { out.textContent = `Trace failed: ${err.message}`; return; }
  }

  const tomeEntries = doTomes ? traceTomeEntries() : [];
  const jstr = (s) => JSON.stringify(String(s));
  const active = [...analyzers, ...(doTomes ? ['tomes'] : [])];
  const lines = [
    `Trigger trace — ${turns.length} turn(s) · signals: ${active.join(', ')}`,
    '(surfacing = tool-surfacing text-regex + villager names; block-marker triggers depend on live context and are not replayed. tome keywords matched against each turn\'s user message.)',
    '',
  ];
  turns.forEach((t, i) => {
    const sv = serverTurns.find(s => s.i === i) ?? {};
    const u = String(t.user || '').replace(/\s+/g, ' ').trim();
    lines.push(`── Turn ${i + 1}${t.timestamp ? ` · ${t.timestamp}` : ''} ─────────────────────────`);
    lines.push(`user: ${u.length > 240 ? u.slice(0, 240) + '…' : u}`);
    if (analyzers.includes('surfacing')) {
      const s = Array.isArray(sv.surfacing) ? sv.surfacing : [];
      if (!s.length) lines.push('  [surfacing] core only — no module triggered');
      else for (const m of s) {
        const bits = [];
        if (m.textMatches?.length)  bits.push(`matched ${m.textMatches.map(jstr).join(', ')}`);
        if (m.blockMatches?.length) bits.push(`block ${m.blockMatches.join(', ')}`);
        if (m.via) bits.push(`via ${m.via}`);
        lines.push(`  [surfacing] ${m.module} ← ${bits.join('; ')}`);
      }
    }
    if (analyzers.includes('threat')) {
      const th = sv.threat ?? { level: 0, signals: [] };
      if (!th.signals?.length) lines.push('  [threat] no signals');
      else {
        lines.push(`  [threat] level ${th.level >= 0 ? '+' : ''}${th.level}`);
        for (const sig of th.signals) lines.push(`    ${sig.tier}/${sig.id}${sig.damped ? ' (damped)' : ''} ← ${jstr(sig.match)}`);
      }
    }
    if (doTomes) {
      const fired = [];
      for (const e of tomeEntries) {
        const hitKeys = (e.keys ?? []).filter(k => k && k.trim() && matchKeyword(t.user, k, e));
        if (hitKeys.length) fired.push(`  [tome] "${e.comment || e.uid || '(entry)'}" ← ${hitKeys.map(jstr).join(', ')}`);
      }
      lines.push(fired.length ? fired.join('\n') : '  [tome] none');
    }
    lines.push('');
  });
  out.textContent = lines.join('\n');
}

function openTraceModal({ surfacingOnly = false, autoRun = false } = {}) {
  if (surfacingOnly) {
    if ($('trace-a-surfacing')) $('trace-a-surfacing').checked = true;
    if ($('trace-a-threat'))    $('trace-a-threat').checked = false;
    if ($('trace-a-tomes'))     $('trace-a-tomes').checked = false;
  }
  $('trace-modal')?.classList.remove('hidden');
  if (autoRun) runSessionTrace();
  else if ($('trace-output')) $('trace-output').textContent = '';
}

async function openDiagnosticsModal() {
  $('diagnostics-output').textContent = 'Gathering…';
  $('diagnostics-modal').classList.remove('hidden');
  try {
    const text = await buildDiagnosticReport();
    $('diagnostics-output').textContent = text;
  } catch (err) {
    $('diagnostics-output').textContent = `Failed to build report: ${err.message}`;
  }
}
function closeDiagnosticsModal() { $('diagnostics-modal').classList.add('hidden'); }

function downloadDiagnosticReport() {
  const text = $('diagnostics-output').textContent;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url  = URL.createObjectURL(blob);
  const a    = document.createElement('a');
  a.href     = url;
  a.download = `proto-familiar-diagnostics-${stamp}.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}


// ── Voice benchmark (voice spec §0.5) ────────────────────────────────────
//
// A ward-facing measurement, not a developer script: pick what to measure,
// see honest staged progress, read the report, copy or download it. The
// report is also written to logs/ server-side, so closing this window never
// loses a run someone waited minutes for.

let vbTimer = null;

/** Local fetch helpers — the codebase uses raw fetch per call site; these keep
 *  this block readable without inventing a shared abstraction for one feature.
 *  Both swallow failures into null: a diagnostics panel must never throw into
 *  the UI, it degrades to "I couldn't work that out". */
async function vbGet(url) {
  try { return await (await fetch(url)).json(); } catch { return null; }
}
async function vbPost(url, body) {
  try {
    return await (await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    })).json();
  } catch { return null; }
}

async function openVoiceBenchModal() {
  $('voice-bench-modal').classList.remove('hidden');
  await populateVoiceBenchLangs();
  await refreshVoiceBenchPlan();
  // A run may already be going (someone reopened the window) — pick it up
  // rather than offering to start a second one.
  const st = await vbGet('/api/diagnostics/voice-bench');
  if (st?.running) { showVoiceBenchRunning(); pollVoiceBench(); }
  else if (st?.status === 'done' && st.markdown) showVoiceBenchResult(st);
}

function closeVoiceBenchModal() {
  $('voice-bench-modal').classList.add('hidden');
  // Polling stops with the window; the run itself keeps going server-side.
  if (vbTimer) { clearInterval(vbTimer); vbTimer = null; }
}

async function populateVoiceBenchLangs() {
  const sel = $('voice-bench-lang');
  if (!sel || sel.options.length) return;
  const plan = await vbGet('/api/voice/plan');
  const langs = plan?.choices?.languages ?? [];
  const names = { en: 'English', de: 'German', fr: 'French', ko: 'Korean', zh: 'Chinese' };
  sel.innerHTML = langs.length
    ? langs.map((l) => `<option value="${l}">${names[l] ?? l}</option>`).join('')
    : '<option value="">No languages are ready yet</option>';
}

/**
 * Show what this choice would cost before anything is downloaded. The figure
 * and the sentence both come from the server so they cannot drift, and an
 * estimate is always hedged — "about 200 MB" and "200 MB" are different
 * promises (§0.7 rule 3).
 */
async function refreshVoiceBenchPlan() {
  const out = $('voice-bench-size');
  if (!out) return;
  const tier = $('voice-bench-tier')?.value ?? 'listening';
  const voice = $('voice-bench-voice')?.value ?? 'pocket';
  const lang = $('voice-bench-lang')?.value ?? 'en';
  const p = await vbGet(`/api/voice/plan?tier=${tier}&voice=${voice}&lang=${lang}`);
  if (!p?.ok) { out.textContent = "I couldn't work out what this would need."; return; }

  const bits = [];
  bits.push(p.consent?.text ?? '');
  if (p.installed?.allComplete) bits.push('Everything it needs is already downloaded.');
  else if (!p.consent?.canProceed) bits.push('Some of these are not available to download yet, so those measurements will be skipped.');
  if (!p.size?.withinBudget) bits.push('⚠ This is over the size budget the design sets for itself.');
  if (p.consent?.preflight && p.consent.preflight.ok === false) bits.push(p.consent.preflight.message);
  out.textContent = bits.filter(Boolean).join(' ');
}

async function startVoiceBench() {
  const body = {
    tier: $('voice-bench-tier')?.value,
    voice: $('voice-bench-voice')?.value,
    langs: [$('voice-bench-lang')?.value].filter(Boolean),
  };
  const r = await vbPost('/api/diagnostics/voice-bench', body);
  if (!r?.ok) { $('voice-bench-stage').textContent = `Couldn't start: ${r?.error ?? 'unknown problem'}`; return; }
  showVoiceBenchRunning();
  pollVoiceBench();
}

function showVoiceBenchRunning() {
  $('voice-bench-setup').classList.add('hidden');
  $('voice-bench-progress').classList.remove('hidden');
  $('voice-bench-output').classList.add('hidden');
  $('voice-bench-run').classList.add('hidden');
  $('voice-bench-again').classList.add('hidden');
  $('voice-bench-copy').classList.add('hidden');
  $('voice-bench-download').classList.add('hidden');
  $('voice-bench-cancel').classList.remove('hidden');
}

function pollVoiceBench() {
  if (vbTimer) clearInterval(vbTimer);
  vbTimer = setInterval(async () => {
    const st = await vbGet('/api/diagnostics/voice-bench');
    if (!st) return;
    $('voice-bench-stage').textContent = st.stageLabel ?? st.stage ?? '';
    $('voice-bench-detail').textContent = st.detail ?? '';
    $('voice-bench-elapsed').textContent = st.elapsedMs ? `${Math.round(st.elapsedMs / 1000)}s so far` : '';
    if (st.running) return;
    clearInterval(vbTimer); vbTimer = null;
    if (st.status === 'done') showVoiceBenchResult(st);
    else if (st.status === 'cancelled') showVoiceBenchStopped('Stopped. Nothing was saved — a half-finished report would be worse than none.');
    else showVoiceBenchStopped(`It didn't finish: ${st.error ?? 'unknown problem'}`);
  }, 1000);
}

function showVoiceBenchResult(st) {
  $('voice-bench-progress').classList.add('hidden');
  $('voice-bench-cancel').classList.add('hidden');
  $('voice-bench-output').textContent = st.markdown ?? '';
  $('voice-bench-output').classList.remove('hidden');
  $('voice-bench-copy').classList.remove('hidden');
  $('voice-bench-download').classList.remove('hidden');
  $('voice-bench-again').classList.remove('hidden');
  const saved = $('voice-bench-saved');
  if (st.savedTo?.markdown) {
    saved.textContent = `Also saved to ${st.savedTo.markdown} — it survives closing this window.`;
    saved.classList.remove('hidden');
  }
}

function showVoiceBenchStopped(message) {
  $('voice-bench-progress').classList.remove('hidden');
  $('voice-bench-stage').textContent = message;
  $('voice-bench-detail').textContent = '';
  $('voice-bench-cancel').classList.add('hidden');
  $('voice-bench-again').classList.remove('hidden');
}

async function cancelVoiceBench() {
  await vbPost('/api/diagnostics/voice-bench/cancel');
  $('voice-bench-stage').textContent = 'Stopping after the current step…';
}

async function resetVoiceBench() {
  await vbPost('/api/diagnostics/voice-bench/reset');
  if (vbTimer) { clearInterval(vbTimer); vbTimer = null; }
  $('voice-bench-setup').classList.remove('hidden');
  $('voice-bench-progress').classList.add('hidden');
  $('voice-bench-output').classList.add('hidden');
  $('voice-bench-saved').classList.add('hidden');
  $('voice-bench-run').classList.remove('hidden');
  $('voice-bench-again').classList.add('hidden');
  $('voice-bench-copy').classList.add('hidden');
  $('voice-bench-download').classList.add('hidden');
  await refreshVoiceBenchPlan();
}

function downloadVoiceBench() {
  const text = $('voice-bench-output').textContent;
  const stamp = new Date().toISOString().slice(0, 10);
  const blob = new Blob([text], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `voice-bench-${stamp}.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}


// ── Reference-voice picker (voice spec §6.5) ─────────────────────────────
//
// 700+ CC0 clips is a lot to get through, so the shape matters: search and
// sort up front, one page at a time, nothing auto-playing. Pitch is measured
// the first time a clip is heard, so sorting by "deeper" or "higher" improves
// as my human browses rather than demanding a 350 MB download first.

const VP = { offset: 0, limit: 40, total: 0, searchTimer: null, playing: null, chosen: null };

// Short display names for the offline ASR models — the endpoint's own
// `label` is descriptive ("SenseVoice — multilingual (default)"), fine for
// an option row but too long for a one-line status sentence.
const OFFLINE_ASR_SHORT_NAME = { sensevoice: 'SenseVoice', whisper: 'Whisper', parakeet: 'NeMo Parakeet' };

/**
 * Fill the offline-ASR-model picker and its status line from
 * GET /api/voice/asr-model. Reports what's installed, selected, and in use, and
 * re-fetches after the select changes. Whisper/Parakeet are opt-in upgrades that
 * now download in-app on switch (ensureOfflineAsrDownloaded) and can be removed
 * to reclaim disk (removeOfflineAsrModel); this reflects that state (the ✓
 * marker, the Remove button, the status line).
 */
// The offline-ASR model currently downloading (key), or null — so the UI can
// show progress and suppress a second fetch or a remove mid-download.
let _asrInstalling = null;

async function refreshOfflineAsrModelUi() {
  const sel = $('voice-offline-asr-model'), st = $('voice-offline-asr-model-state'), rm = $('voice-offline-asr-remove');
  if (!sel) return;
  try {
    const r = await (await fetch('/api/voice/asr-model')).json();
    if (!r?.ok) return;
    if (Array.isArray(r.options) && r.options.length) {
      // A ✓ marks what's actually downloaded, so the picker shows disk state.
      sel.innerHTML = r.options.map(o => `<option value="${o.key}">${o.installed ? '✓ ' : ''}${o.label}</option>`).join('');
    }
    const want = state.voiceOfflineAsrModel ?? 'sensevoice';
    sel.value = r.options?.some(o => o.key === want) ? want : (r.selected || 'sensevoice');
    const opt = (r.options || []).find(o => o.key === sel.value);
    // The compact/full switch only means something for Whisper, the one model
    // whose download carries both copies.
    const precRow = $('voice-offline-asr-precision-row');
    if (precRow) precRow.hidden = !(sel.value === 'whisper' && opt?.installed);
    const usingName = OFFLINE_ASR_SHORT_NAME[r.using] || r.using;
    const selectedName = OFFLINE_ASR_SHORT_NAME[r.selected] || r.selected;
    // Remove button: only for an installed, removable upgrade that's the pick,
    // and never mid-download.
    if (rm) {
      const showRemove = !!opt && opt.installed && opt.removable && !_asrInstalling;
      rm.hidden = !showRemove;
      if (opt) rm.dataset.key = opt.key;
    }
    if (st) {
      if (_asrInstalling) {
        st.textContent = `Downloading ${OFFLINE_ASR_SHORT_NAME[_asrInstalling] || _asrInstalling}… this runs once and can take a minute or two. It switches over automatically when it's ready.`;
      } else if (r.present && !r.fellBack) {
        st.textContent = r.selected === 'sensevoice' ? `Using ${usingName}.` : `Using ${usingName} — downloaded and active.`;
      } else if (opt && !opt.pinned) {
        st.textContent = `${selectedName} isn't available to download in this build yet, so calls and voice notes use SenseVoice.`;
      } else if (r.selected && r.selected !== 'sensevoice' && (!r.present || r.fellBack)) {
        st.textContent = `${selectedName} isn't downloaded — using SenseVoice for now. Pick it again to download it.`;
      } else {
        st.textContent = `Using ${usingName}.`;
      }
    }
  } catch { /* leave the static hint in place */ }
}

/**
 * Download the chosen offline-ASR upgrade if it isn't on disk yet — the
 * "download when I switch to it" behaviour. SenseVoice is bundled; an unpinned
 * or already-installed model is a no-op. One at a time (the flag). Errors land
 * in the status line, never a thrown turn.
 */
async function ensureOfflineAsrDownloaded(key) {
  if (!key || key === 'sensevoice' || _asrInstalling) return;
  let info;
  try { info = await (await fetch('/api/voice/asr-model')).json(); } catch { return; }
  const opt = (info?.options || []).find(o => o.key === key);
  if (!opt || opt.installed || !opt.pinned) return;   // nothing to fetch (or no source)
  _asrInstalling = key;
  refreshOfflineAsrModelUi();
  try {
    const res = await (await fetch('/api/voice/asr-model/install', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }),
    })).json();
    if (!res?.ok) {
      const st = $('voice-offline-asr-model-state');
      if (st) st.textContent = `Couldn't download ${OFFLINE_ASR_SHORT_NAME[key] || key}: ${res?.message || res?.reason || 'unknown error'}. Still using SenseVoice.`;
    }
  } catch (e) {
    const st = $('voice-offline-asr-model-state');
    if (st) st.textContent = `Download failed: ${String(e?.message ?? e)}. Still using SenseVoice.`;
  } finally {
    _asrInstalling = null;
    refreshOfflineAsrModelUi();
  }
}

/** Remove an installed offline-ASR upgrade to reclaim disk, then refresh. */
async function removeOfflineAsrModel(key) {
  if (!key || key === 'sensevoice' || _asrInstalling) return;
  const st = $('voice-offline-asr-model-state');
  try {
    const res = await (await fetch('/api/voice/asr-model/remove', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }),
    })).json();
    if (!res?.ok && st) st.textContent = `Couldn't remove it: ${res?.message || res?.reason || 'unknown error'}.`;
  } catch (e) {
    if (st) st.textContent = `Remove failed: ${String(e?.message ?? e)}.`;
  } finally {
    refreshOfflineAsrModelUi();
  }
}

/**
 * Fill the call-language picker from the languages actually installed.
 *
 * The row stays hidden unless there is a real choice: with only English pinned
 * (the default) there is nothing to pick, so an English-only ward sees no
 * clutter — but a ward who pinned a second streaming model gets the control,
 * and the recogniser can only ever be pointed at a language it has a model for.
 */
function populateCallLanguages(langs) {
  const row = $('voice-call-lang-row');
  const sel = $('voice-call-lang');
  if (!row || !sel) return;
  const list = Array.isArray(langs) ? langs.filter((l) => /^[a-z]{2}$/.test(l)) : [];
  if (list.length <= 1) { row.hidden = true; return; }

  const names = (() => { try { return new Intl.DisplayNames(undefined, { type: 'language' }); } catch { return null; } })();
  const label = (code) => { try { return names?.of(code) || code.toUpperCase(); } catch { return code.toUpperCase(); } };
  const want = state.voiceAsrLanguage ?? 'en';
  sel.innerHTML = list.map((l) => `<option value="${l}">${label(l)}</option>`).join('');
  sel.value = list.includes(want) ? want : (list.includes('en') ? 'en' : list[0]);
  row.hidden = false;
}

/**
 * The speaking-engine pane.
 *
 * Everything here used to require editing settings.json by hand, which for
 * this project's users is the same as not existing. The pane always reports
 * the ENGINE ACTUALLY IN USE rather than the stored preference — those differ
 * whenever the sidecar is chosen but not installed, and a dropdown showing a
 * choice that is not happening is a lie with a nice widget on it.
 */
async function refreshVoiceBackendPane() {
  const sel = $('voice-backend-select');
  const stateEl = $('voice-backend-state');
  const install = $('voice-sidecar-install');
  const cancel = $('voice-sidecar-cancel');
  if (!sel || !stateEl) return;

  let st;
  try { st = await vbGet('/api/voice/status?probe=0'); } catch { st = null; }
  populateCallLanguages(st?.asrLanguages);
  if (!st?.backend) { stateEl.textContent = ''; return; }

  const { using, askedFor, available } = st.backend;
  sel.value = askedFor ?? using;

  const pocketReady = Boolean(available?.pocket?.available);

  // A download may already be running — started by the button, or automatically
  // the first time voice was used while the pocket default was not yet present.
  // If so, show its progress here rather than an Install button, so opening this
  // pane mid-download reads as "it's happening", not "nothing has been done".
  let job = null;
  try { job = (await (await fetch('/api/voice/install-sidecar')).json())?.install; } catch { job = null; }
  const downloading = Boolean(job && !job.done);

  install?.classList.toggle('hidden', pocketReady || downloading);
  cancel?.classList.toggle('hidden', !downloading);

  if (using === 'pocket') {
    stateEl.textContent = 'Speaking through the Kyutai sidecar.';
  } else if (askedFor === 'pocket' && downloading) {
    stateEl.textContent = 'Downloading the Kyutai sidecar (~395 MB, torch is most of it). I’m speaking on the built-in engine until it lands; you can keep using everything else, or cancel above.';
    if (!VP.installPolling) pollSidecarInstall();
  } else if (askedFor === 'pocket' && !pocketReady) {
    // Chosen (it's the default) but not downloaded yet. It will fetch itself the
    // first time I speak — but the button is here for someone who wants it now.
    // Never point at a terminal: the raw server `reason` ("run: uv sync …") is
    // developer-facing and would send my human to a shell they don't need.
    stateEl.textContent = 'Kyutai is the default but isn’t downloaded yet — it’ll fetch itself (~395 MB) the first time I speak. Speaking on the built-in engine until then, or use the button above to get it now.';
  } else {
    stateEl.textContent = 'Speaking through the built-in engine. It can shift voice between paragraphs on long messages.';
  }
}

/**
 * Merge a patch into the nested `voiceTts` setting and persist it.
 *
 * ⚠️ The server's settings merge is TOP-LEVEL only, so PUTting `voiceTts:{speed}`
 * would replace the WHOLE object and silently discard the chosen engine, voice,
 * and other tuning. Read the current one, merge, send it back whole. This is the
 * one writer for every voiceTts field (engine, speed, temperature) so they can't
 * clobber each other.
 */
async function updateVoiceTts(patch) {
  // voiceTts isn't in SERVER_SYNCED_KEYS, so it carries its own revision: read
  // it, send it back based on that read, and re-read once if it moved between.
  for (let attempt = 0; attempt < 2; attempt++) {
    const current = (await (await fetch('/api/settings')).json())?.settings ?? {};
    const voiceTts = { ...(current.voiceTts ?? {}), ...patch };
    const res = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ settings: { voiceTts }, base: { voiceTts: Number(current._revisions?.voiceTts) || 0 } }),
    });
    if (res.ok) return voiceTts;
    if (res.status !== 409) throw new Error(`settings PUT HTTP ${res.status}`);
  }
  throw new Error('settings PUT kept conflicting');
}

/**
 * Wire the speed / expressiveness sliders: seed them from the stored voiceTts,
 * update the readout live while dragging, and persist on release (a PUT per
 * pixel while dragging would hammer the server for nothing).
 */
async function initVoiceTuning() {
  const speed = $('voice-speed'), temp = $('voice-temp');
  const speedVal = $('voice-speed-val'), tempVal = $('voice-temp-val');
  if (!speed || !temp) return;

  const trim = (v) => Number(v).toFixed(2).replace(/\.?0+$/, '');
  const showSpeed = () => { if (speedVal) speedVal.textContent = `${trim(speed.value)}×`; };
  const showTemp = () => { if (tempVal) tempVal.textContent = Number(temp.value).toFixed(2); };

  // Seed from stored settings; keep the HTML defaults if the read fails.
  try {
    const s = (await (await fetch('/api/settings')).json())?.settings?.voiceTts ?? {};
    if (Number.isFinite(Number(s.speed))) speed.value = String(s.speed);
    if (Number.isFinite(Number(s.temperature))) temp.value = String(s.temperature);
  } catch { /* keep defaults */ }
  showSpeed(); showTemp();

  speed.addEventListener('input', showSpeed);
  temp.addEventListener('input', showTemp);
  const save = (patch, isTemp) => async () => {
    const st = $('voice-tuning-state');
    try { await updateVoiceTts(patch()); }
    catch (err) { if (st) st.textContent = `Could not save: ${String(err?.message ?? err)}`; return; }
    // Temperature is baked into Kyutai when its model loads, so a change reloads
    // that worker — reflect the "takes effect on the next thing I speak" reality.
    if (isTemp) { try { await refreshVoiceBackendPane(); } catch { /* cosmetic */ } }
  };
  speed.addEventListener('change', save(() => ({ speed: Number(speed.value) }), false));
  temp.addEventListener('change', save(() => ({ temperature: Number(temp.value) }), true));
}

// ── Voiceprint enrolment + speaker-model download (voice Pass 4, §8) ─────────
// Records a clip, uploads it as a ward-private audio asset, and enrols it as a
// voiceprint. The biometric data lives only on the machine (server-side store);
// this UI is the reachable surface for it. Blind-built — verified live by my human.
let _vpRecording = null;

async function refreshVoiceprintUi() {
  const sel = $('speaker-model-select'), modelState = $('speaker-model-state');
  const vpState = $('voiceprint-state'), forgetBtn = $('voiceprint-forget');
  try {
    const r = await (await fetch('/api/voice/voiceprints')).json();
    if (sel && r?.speakerModel) sel.value = r.speakerModel;
    const modelName = r?.speakerModel === 'titanet-large' ? 'TitaNet-Large' : 'CAM++';
    if (modelState) modelState.textContent = r?.model
      ? `${modelName} is installed and active.`
      : `${modelName} isn't downloaded yet — click "Download model" (needed before I can learn a voice).`;
    if (vpState && forgetBtn) {
      if (r?.ward) { vpState.textContent = 'Your voiceprint is set. Re-record any time to refresh it.'; forgetBtn.classList.remove('hidden'); }
      else { vpState.textContent = 'When you record, read a few sentences aloud for ~15 seconds so I get a good sense of your voice.'; forgetBtn.classList.add('hidden'); }
    }
  } catch { /* leave the static hints in place */ }
}

// Toggle-record: first click starts, second click stops → upload → enrol.
async function recordVoiceprint({ who, name, btn, stateEl }) {
  if (_vpRecording) {
    const handle = _vpRecording; _vpRecording = null;
    btn.classList.remove('is-recording');
    if (btn.dataset.idle) btn.textContent = btn.dataset.idle;
    if (stateEl) stateEl.textContent = 'Saving your voiceprint…';
    let blob;
    try { blob = await handle.stop(); }
    catch (err) { if (stateEl) stateEl.textContent = `Recording failed: ${err?.message ?? err}`; return; }
    try {
      const { toWav } = await import('./voice-recorder.js');
      const wav = await toWav(blob);
      const up = await fetch('/api/media', { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: wav });
      if (!up.ok) throw new Error((await up.json().catch(() => ({})))?.error || `upload ${up.status}`);
      const meta = await up.json();
      const id = meta.slugs?.[0] || meta.id;
      const body = { who, ids: [id], ...(name ? { name } : {}) };
      const enr = await (await fetch('/api/voice/enroll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
      if (stateEl) {
        if (enr?.ok) stateEl.textContent = 'Got it — voiceprint saved.';
        else if (enr?.reason === 'no-speaker-model') stateEl.textContent = "I don't have the recognition model yet — download it above first.";
        else if (enr?.reason === 'no-usable-clips') stateEl.textContent = 'That clip was too short or unclear — try again, speaking for a bit longer.';
        else stateEl.textContent = `Couldn't save the voiceprint (${enr?.reason ?? 'error'}).`;
      }
      await refreshVoiceprintUi();
    } catch (err) { if (stateEl) stateEl.textContent = `Couldn't save the voiceprint: ${err?.message ?? err}`; }
    return;
  }
  try {
    const { startRecording } = await import('./voice-recorder.js');
    _vpRecording = await startRecording({ onTick: (_s, label) => { if (stateEl) stateEl.textContent = `Recording ${label} — read aloud, then click Stop.`; } });
    btn.dataset.idle = btn.textContent;
    btn.textContent = '⏹ Stop';
    btn.classList.add('is-recording');
  } catch (err) {
    _vpRecording = null;
    const denied = /NotAllowed|Permission/i.test(String(err?.name ?? err));
    if (stateEl) stateEl.textContent = denied ? 'I need microphone permission to learn your voice.' : `Couldn't start recording: ${err?.message ?? err}`;
  }
}

async function initVoiceprints() {
  const sel = $('speaker-model-select'), dl = $('speaker-model-download');
  const recBtn = $('voiceprint-record'), forgetBtn = $('voiceprint-forget');
  const vRecBtn = $('villager-print-record');
  if (!recBtn) return;

  if (sel) {
    if (state.voiceSpeakerModel) sel.value = state.voiceSpeakerModel;
    sel.addEventListener('change', () => {
      state.voiceSpeakerModel = sel.value === 'titanet-large' ? 'titanet-large' : 'campplus';
      saveSettings();
      refreshVoiceprintUi();
    });
  }
  dl?.addEventListener('click', async () => {
    const st = $('speaker-model-state'), model = sel?.value || 'campplus';
    dl.disabled = true;
    if (st) st.textContent = `Downloading ${model === 'titanet-large' ? 'TitaNet-Large' : 'CAM++'}… (this can take a minute; progress prints in the server log)`;
    try {
      const r = await (await fetch('/api/voice/install-speaker-model', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model }) })).json();
      if (st) st.textContent = r?.ok ? 'Model installed and ready.' : `Download failed (${r?.reason ?? 'error'}${r?.detail ? ': ' + r.detail : ''}).`;
    } catch (err) { if (st) st.textContent = `Download failed: ${err?.message ?? err}`; }
    finally { dl.disabled = false; await refreshVoiceprintUi(); }
  });
  recBtn.addEventListener('click', () => recordVoiceprint({ who: 'ward', btn: recBtn, stateEl: $('voiceprint-state') }));
  forgetBtn?.addEventListener('click', async () => {
    try { await fetch('/api/voice/voiceprint?who=ward', { method: 'DELETE' }); } catch { /* */ }
    await refreshVoiceprintUi();
  });
  vRecBtn?.addEventListener('click', () => {
    const id = ($('villager-print-id')?.value || '').trim();
    const name = ($('villager-print-name')?.value || '').trim();
    const st = $('villager-print-state');
    if (!id) { if (st) st.textContent = 'Enter their Village id first.'; return; }
    recordVoiceprint({ who: id, name, btn: vRecBtn, stateEl: st });
  });

  refreshVoiceprintUi();
}

async function onVoiceBackendChange(ev) {
  const backend = ev.target.value;
  const stateEl = $('voice-backend-state');
  if (stateEl) stateEl.textContent = 'Saving…';
  try {
    await updateVoiceTts({ backend });
  } catch (err) {
    if (stateEl) stateEl.textContent = `Could not save: ${String(err?.message ?? err)}`;
    return;
  }

  // Picking Kyutai IS the consent to download it — so if it isn't installed,
  // start the fetch now rather than making my human hunt for a second button.
  // Selecting the built-in never downloads anything.
  if (backend === 'pocket') {
    try {
      const st = await vbGet('/api/voice/status?probe=0');
      if (!st?.backend?.available?.pocket?.available) { await installVoiceSidecar(); return; }
    } catch { /* fall through to a plain refresh */ }
  }
  await refreshVoiceBackendPane();
}

/**
 * Install the sidecar from here rather than a terminal.
 *
 * Kicks off a background install and polls, because torch alone is ~122 MB
 * before anything unpacks and a request that hangs for minutes reads as
 * broken however well it is going.
 */
/**
 * Poll a running sidecar install to completion, updating the pane as it goes.
 *
 * Shared by the button, the auto-download-on-first-use path, and a pane refresh
 * that finds a download already running — so however it started, the UI tells
 * the same story and never spawns two pollers (VP.installPolling guards that).
 */
async function pollSidecarInstall() {
  if (VP.installPolling) return;
  VP.installPolling = true;
  const stateEl = $('voice-backend-state');
  const poll = setInterval(async () => {
    let s;
    try { s = await (await fetch('/api/voice/install-sidecar')).json(); } catch { return; }
    const job = s?.install;
    if (!job || !job.done) return;
    clearInterval(poll);
    VP.installPolling = false;
    if (job.ok) {
      if (stateEl) stateEl.textContent = 'Kyutai is installed — I’m speaking through it now.';
    } else if (job.cancelled || job.detail === 'cancelled') {
      if (stateEl) stateEl.textContent = 'Download cancelled. Still speaking on the built-in engine; pick Kyutai again to retry.';
    } else if (stateEl) {
      stateEl.textContent = `Kyutai download failed: ${job.detail ?? 'no detail'}. Still speaking on the built-in engine.`;
    }
    await refreshVoiceBackendPane();
  }, 3000);
}

/**
 * Install the sidecar from here rather than a terminal, for someone who wants
 * it now instead of waiting for the first-use auto-download.
 */
async function installVoiceSidecar() {
  const btn = $('voice-sidecar-install');
  const stateEl = $('voice-backend-state');
  if (btn) { btn.disabled = true; btn.textContent = '⬇ Installing…'; }
  if (stateEl) stateEl.textContent = 'Downloading ~395 MB (torch is most of it). This takes a while; you can keep using everything else, or cancel below.';
  try {
    const started = await (await fetch('/api/voice/install-sidecar', { method: 'POST' })).json();
    if (!started.ok) throw new Error(started.detail || started.reason || 'could not start');
    await refreshVoiceBackendPane();   // flips Install→Cancel and starts the poll
  } catch (err) {
    if (btn) { btn.disabled = false; btn.textContent = '⬇ Try again'; }
    if (stateEl) stateEl.textContent = `Install failed: ${String(err?.message ?? err)}`;
  }
}

/** Cancel an in-flight download — changed mind, or the disk is tight. */
async function cancelVoiceSidecar() {
  const stateEl = $('voice-backend-state');
  if (stateEl) stateEl.textContent = 'Cancelling…';
  try { await fetch('/api/voice/install-sidecar', { method: 'DELETE' }); } catch { /* the poll will still settle it */ }
  await refreshVoiceBackendPane();
}

/**
 * Rebuild a broken Kyutai environment, then poll to completion.
 *
 * The failure this repairs is torch's native library refusing to load after a
 * bad update — the files are there (so nothing offers to reinstall), but they
 * don't work. The server deletes the venv and rebuilds it, so like the sidecar
 * install this is a started-then-poll job, not a request that waits it out.
 */
async function fixKyutai() {
  const btn = $('voice-fix-kyutai');
  const stateEl = $('voice-fix-kyutai-state');
  if (btn) { btn.disabled = true; btn.textContent = '🔧 Rebuilding…'; }
  if (stateEl) stateEl.textContent = 'Deleting the old environment and rebuilding it (torch is a large download, so this takes a while)…';
  try {
    const res = await fetch('/api/voice/fix-kyutai', { method: 'POST' });
    // A 404 here means the running server is the OLD code — the files were
    // updated on disk (that's why this button exists), but the server wasn't
    // restarted, so this route doesn't exist yet. The button reloaded with the
    // page; the route did not. Say that plainly instead of a cryptic error.
    if (res.status === 404) {
      if (btn) { btn.disabled = false; btn.textContent = '🔧 Fix Kyutai'; }
      if (stateEl) stateEl.textContent = 'This button is here but the server doesn’t know it yet — you updated the files but haven’t restarted. Close Proto-Familiar and relaunch it (reloading the page is not enough), then try again.';
      return;
    }
    const started = await res.json();
    if (!started.ok) throw new Error(started.reason || 'could not start');
    pollFixKyutai();
  } catch (err) {
    if (btn) { btn.disabled = false; btn.textContent = '🔧 Fix Kyutai'; }
    if (stateEl) stateEl.textContent = `Couldn't start the repair: ${String(err?.message ?? err)}`;
  }
}

/** Poll a running Kyutai rebuild, showing the latest log line as it goes. */
function pollFixKyutai() {
  if (VP.fixKyutaiPolling) return;
  VP.fixKyutaiPolling = true;
  const btn = $('voice-fix-kyutai');
  const stateEl = $('voice-fix-kyutai-state');
  const poll = setInterval(async () => {
    let s;
    try { s = await (await fetch('/api/voice/fix-kyutai')).json(); } catch { return; }
    const job = s?.repair;
    if (!job) return;
    if (!job.done) {
      const last = job.log?.[job.log.length - 1];
      if (last && stateEl) stateEl.textContent = `Rebuilding… ${last}`;
      return;
    }
    clearInterval(poll);
    VP.fixKyutaiPolling = false;
    if (btn) { btn.disabled = false; btn.textContent = '🔧 Fix Kyutai'; }
    if (stateEl) {
      if (job.ok) {
        stateEl.textContent = `Kyutai is repaired${job.torch ? ` (torch ${job.torch})` : ''}. Try reading a reply aloud again.`;
      } else {
        // The hint carries the actionable next step (e.g. install the MSVC
        // redistributable); the detail is the raw error for someone digging.
        stateEl.textContent = `Repair failed: ${job.hint || job.detail || job.reason || 'no detail'}`;
      }
    }
    await refreshVoiceBackendPane();
  }, 3000);
}

/**
 * Hand my Familiar a voice clip of my own.
 *
 * ⚠️ `saveWardVoice` existed with tests and no caller — the same shape as
 * `installVoice` before it, in the same file. The README promised this feature
 * the whole time and there was no path to it through the app.
 *
 * wav only, because that is what the recogniser and the cloner can both read
 * without a decoder we do not ship, and saying so plainly beats accepting an
 * mp3 and failing later with something vague.
 */
/**
 * Re-label every row so exactly one reads "in use", and name it in the footer.
 *
 * Extracted because a second caller appeared (a ward's own clip) and a copy of
 * this loop would have been the copy-paste rule broken in the same breath as
 * fixing an unreachable function. It also fills `#voice-picker-chosen`, which
 * has been in the markup unwritten since the picker shipped.
 */
function markChosenVoiceRows() {
  for (const b of document.querySelectorAll('#voice-picker-list [data-voice-key]')) {
    const mine = b.dataset.voiceKey === VP.chosen;
    b.textContent = mine ? '✓ In use' : 'Use this';
    b.disabled = mine;
    b.title = '';
  }
  const label = $('voice-picker-chosen');
  if (label) {
    label.textContent = VP.chosen
      ? (VP.chosen.startsWith('ward:')
          ? `Speaking in your own clip: ${VP.chosen.slice(5)}`
          : `Speaking in ${VP.chosen}`)
      : '';
  }
}

async function useMyOwnVoiceClip(file) {
  const note = $('voice-own-note');
  const say = (t) => { if (note) note.textContent = t; };

  if (!/\.wav$/i.test(file.name)) {
    say('It needs to be a .wav file — that is the one format the voice engine can read directly.');
    return;
  }
  say('Saving…');
  try {
    const qs = new URLSearchParams({ name: file.name.replace(/[^\w.-]/g, '_') });
    const res = await fetch(`/api/voice/ward-voice?${qs}`, {
      method: 'POST',
      headers: { 'Content-Type': 'audio/wav' },
      body: await file.arrayBuffer(),
    });
    const out = await res.json();
    if (!out?.ok) {
      say(out?.detail || out?.reason || 'that clip could not be saved');
      return;
    }
    const m = out.measurement;
    // Upstream recommends 10–20s of clean speech; a two-second clip clones
    // badly and it is kinder to say so than to let them wonder why it sounds
    // wrong. Said as information, not a refusal — it is their clip.
    const short = m?.durationSec && m.durationSec < 6
      ? ` It is only ${m.durationSec.toFixed(1)}s — 10 to 20 seconds of clear speech clones best.`
      : '';
    say(`Saved, and now my voice.${short} It stays on this machine.`);
    // The real mechanism, not an invented one: VP.chosen is what the row
    // labels read. (I first wrote `refreshVoiceChosenLabel?.()` here, a
    // function that does not exist — and `foo?.()` on an undeclared name
    // throws a ReferenceError rather than shrugging, so it would have broken
    // the whole handler.)
    VP.chosen = out.key;
    markChosenVoiceRows();
    loadVoicePage(true);
  } catch (err) {
    say(String(err?.message ?? err));
  }
}

async function openVoicePicker() {
  $('voice-picker-modal').classList.remove('hidden');
  // Ask what is actually in use before drawing any ticks. Rendering from a
  // stale guess would put a checkmark on the wrong voice, which is worse than
  // no checkmark at all.
  try {
    const st = await vbGet('/api/voice/status?probe=0');
    // Only overwrite on a real answer. A hiccup that cleared this would show
    // "Use this" on the voice already in use — the tick silently wrong, which
    // is the state this fetch exists to prevent.
    if (st?.chosenVoice) VP.chosen = st.chosenVoice;
  } catch { /* keep whatever we last knew; a stale tick beats a wrong one */ }
  const sel = $('voice-picker-source');
  if (sel && !sel.options.length) {
    const s = await vbGet('/api/voice/clips/summary');
    const opts = ['<option value="">All collections</option>'];
    for (const src of s?.sources ?? []) {
      opts.push(`<option value="${src.key}">${src.label} (${src.voices})</option>`);
    }
    sel.innerHTML = opts.join('');
    $('voice-picker-note').textContent = s?.ok
      ? `${s.voices} voices catalogued, ${s.measured} measured so far. Every one is free to use — ${[...new Set((s.sources ?? []).map((x) => x.licence))].filter(Boolean).join(' or ')}.`
      : '';
  }
  await loadVoicePage(true);
}

function closeVoicePicker() {
  stopVoicePreview();
  $('voice-picker-modal').classList.add('hidden');
}

function debounceVoiceSearch() {
  clearTimeout(VP.searchTimer);
  VP.searchTimer = setTimeout(() => loadVoicePage(true), 250);
}

async function loadVoicePage(reset) {
  if (reset) { VP.offset = 0; $('voice-picker-list').innerHTML = ''; }
  const q = encodeURIComponent($('voice-picker-search')?.value ?? '');
  const source = $('voice-picker-source')?.value ?? '';
  const sort = $('voice-picker-sort')?.value ?? 'source';
  // The shortlist is the default view: ten voices spanning deep to high, so
  // choosing is a choice rather than a search through 377.
  const shortlist = $('voice-picker-all')?.checked ? '' : '&shortlist=1';
  const r = await vbGet(`/api/voice/clips?q=${q}&source=${source}&sort=${sort}&limit=${VP.limit}&offset=${VP.offset}${shortlist}`);
  if (!r?.ok) { $('voice-picker-count').textContent = "I couldn't load the voice list."; return; }

  VP.total = r.total;
  const showingAll = $('voice-picker-all')?.checked;
  $('voice-picker-count').textContent = showingAll
    ? `${r.total} voice${r.total === 1 ? '' : 's'}${r.measured ? ` · ${r.measured} measured` : ''}`
    : `${r.total} suggested — a spread from deep to high. Tick "show all" to browse the rest.`;

  const list = $('voice-picker-list');
  for (const row of r.rows) list.appendChild(voiceRow(row));

  VP.offset += r.rows.length;
  $('voice-picker-more').classList.toggle('hidden', VP.offset >= VP.total);
}

function voiceRow(row) {
  const el = document.createElement('div');
  el.className = 'pi-row';
  el.style.cssText = 'display:flex; gap:10px; align-items:center; padding:6px 4px';

  const play = document.createElement('button');
  play.className = 'btn-secondary';
  play.textContent = '▶';
  play.setAttribute('aria-label', `Play ${row.id}`);
  play.style.minWidth = '2.4em';

  const label = document.createElement('div');
  label.style.cssText = 'flex:1; min-width:0';
  const pitch = row.medianF0Hz ? `${row.medianF0Hz} Hz` : 'not measured yet';
  const badge = row.isDefault ? ' <span title="the voice I start with">★</span>' : '';
  const note = row.note ? ` · ${row.note}` : '';
  label.innerHTML =
    `<div style="font-weight:600">${row.id}${badge}</div>` +
    `<div class="field-hint" style="margin:0">${row.source} · ${pitch}${note || (row.description ? ` · ${row.description}` : '')}</div>`;

  // The button that was missing. Auditioning 746 clips and being unable to
  // keep any of them made the whole picker a dead end.
  const use = document.createElement('button');
  use.className = 'btn-secondary';
  use.dataset.voiceKey = row.key;
  const isCurrent = row.key === VP.chosen;
  use.textContent = isCurrent ? '✓ In use' : 'Use this';
  use.disabled = isCurrent;
  use.setAttribute('aria-label', isCurrent ? `${row.id} is the voice in use` : `Speak in ${row.id}`);
  use.addEventListener('click', () => chooseVoice(row, use));

  play.addEventListener('click', () => toggleVoicePreview(row, play, label));
  el.append(play, label, use);
  return el;
}

/**
 * Keep a voice.
 *
 * The clip downloads first and is checksum-verified server-side, so the choice
 * exists before it is saved. Progress is shown on the button because a silent
 * ~1 MB fetch reads as a dead click, and this is a surface built for people
 * who should not have to wonder whether something is happening.
 */
async function chooseVoice(row, button) {
  stopVoicePreview();
  const before = button.textContent;
  button.disabled = true;
  button.textContent = 'Getting it…';
  try {
    const res = await fetch('/api/voice/choose', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: row.key }),
    });
    const out = await res.json();
    if (!out.ok) {
      button.textContent = 'Could not';
      button.title = out.detail || out.reason || 'the download did not complete';
      setTimeout(() => { button.textContent = before; button.disabled = false; }, 4000);
      return;
    }

    VP.chosen = out.chosen;
    markChosenVoiceRows();

    // If the engine ended up speaking in something else, say so rather than
    // showing a tick over a voice that is not being used.
    if (out.fellBackFrom) {
      button.textContent = '⚠ Not in use';
      button.title = out.reason || 'saved, but I am still speaking in the default';
    }
  } catch (err) {
    button.textContent = 'Could not';
    button.title = String(err?.message ?? err);
    setTimeout(() => { button.textContent = before; button.disabled = false; }, 4000);
  }
}

function stopVoicePreview() {
  if (VP.playing) {
    try { VP.playing.audio.pause(); } catch { /* already stopped */ }
    VP.playing.button.textContent = '▶';
    VP.playing.button.setAttribute('aria-label', 'Play voice preview');   // keep the label matching the button's action (WCAG 4.1.2)
    VP.playing = null;
  }
}

/**
 * Play a preview, and measure the clip while it plays.
 *
 * The measurement rides the listening — by the time someone has heard a dozen
 * voices, a dozen are measured and sorting by pitch means something. Nothing
 * is downloaded to disk for a clip that was only auditioned.
 */
async function toggleVoicePreview(row, button, label) {
  if (VP.playing?.key === row.key) { stopVoicePreview(); return; }
  stopVoicePreview();

  const audio = new Audio(row.url);
  audio.addEventListener('ended', () => stopVoicePreview());
  audio.addEventListener('error', () => {
    button.textContent = '▶';
    button.setAttribute('aria-label', 'Play voice preview');
    label.querySelector('.field-hint').textContent = `${row.source} · couldn't play this one`;
  });
  VP.playing = { key: row.key, audio, button };
  button.textContent = '■';
  button.setAttribute('aria-label', 'Stop voice preview');
  audio.play().catch(() => stopVoicePreview());

  if (!row.measured) {
    const m = await vbPost('/api/voice/clips/measure', { key: row.key });
    if (m?.ok) {
      label.querySelector('.field-hint').textContent =
        `${row.source} · ${m.medianF0Hz ?? '—'} Hz${m.description ? ` · ${m.description}` : ''}`;
    }
  }
}

// ── Knowledge editor (Phylactery: memories, identity, graph, snapshots) ──
//
// Layered UI: tabs across the top, two-pane list+detail per tab. All ops
// hit /api/entity/* endpoints; destructive ones auto-snapshot server-side
// so the Snapshots tab is the always-on undo.

const KE_TABS = ['memories', 'coverage', 'graph', 'identity', 'trackers', 'remember', 'disclosures', 'snapshots', 'sessions', 'prompts', 'behaviour'];

function openKnowledgeModal() {
  $('knowledge-modal').classList.remove('hidden');
  bindResizableModal('knowledge-modal-inner', 'pf-knowledge-modal-size');
  keGraphClosePopover();
  keSwitchTab('memories');
  keRefreshDisclosureCount();
}
// Same modal, opened straight on the Sessions tab (Chat sidebar shortcut).
function openKnowledgeModalOnSessions() {
  $('knowledge-modal').classList.remove('hidden');
  bindResizableModal('knowledge-modal-inner', 'pf-knowledge-modal-size');
  keGraphClosePopover();
  keSwitchTab('sessions');
}
function closeKnowledgeModal() {
  $('knowledge-modal').classList.add('hidden');
  keGraphClosePopover();
}

// Restore a persisted size for a `.modal-resizable` element and persist
// future resizes. Idempotent — repeat calls re-apply the saved size but
// only install one ResizeObserver per element.
// On touch/mobile the CSS media query handles sizing; skip the restore
// so a desktop-sized localStorage value can't override it via inline style.
const _resizableBound = new WeakSet();
const _isMobileViewport = () => window.matchMedia('(max-width: 767px)').matches;
function bindResizableModal(elId, storageKey) {
  const el = $(elId);
  if (!el) return;
  if (_isMobileViewport()) {
    // Strip any inline size so the CSS media-query rules take full control.
    // Without this a desktop-saved localStorage value (written as inline style
    // on a previous open) would override the `width: 100%; height: 88vh` rules.
    el.style.removeProperty('width');
    el.style.removeProperty('height');
  } else {
    try {
      const raw = localStorage.getItem(storageKey);
      if (raw) {
        const { w, h } = JSON.parse(raw);
        if (typeof w === 'number' && w > 0) el.style.width  = `${w}px`;
        if (typeof h === 'number' && h > 0) el.style.height = `${h}px`;
      }
    } catch {/* ignore */}
  }
  if (_resizableBound.has(el) || typeof ResizeObserver === 'undefined') return;
  _resizableBound.add(el);
  let saveT = 0;
  const ro = new ResizeObserver(entries => {
    if (_isMobileViewport()) return; // don't overwrite desktop size with mobile layout dims
    clearTimeout(saveT);
    saveT = setTimeout(() => {
      const r = entries[0]?.contentRect;
      if (!r) return;
      try { localStorage.setItem(storageKey, JSON.stringify({ w: Math.round(r.width), h: Math.round(r.height) })); }
      catch {/* ignore */}
    }, 250);
  });
  ro.observe(el);
}

function keSwitchTab(tab) {
  for (const t of KE_TABS) {
    $(`ke-pane-${t}`)?.classList.toggle('ke-pane-active', t === tab);
  }
  document.querySelectorAll('.ke-tab').forEach(el => {
    el.classList.toggle('ke-tab-active', el.dataset.tab === tab);
  });
  if (tab === 'memories')   keLoadMemories();
  if (tab === 'coverage')   keLoadCoverage();
  if (tab === 'graph') {
    if (_keGraphView === 'map') { keSetGraphView('map'); }
    else                        { keSetGraphView('list'); keLoadGraphNodes(); }
  }
  if (tab === 'identity')   keLoadIdentity();
  if (tab === 'trackers')   keLoadTrackers();
  if (tab === 'remember')   keOpenRememberMap();
  if (tab === 'disclosures') keLoadDisclosures();
  if (tab === 'snapshots')  keLoadSnapshots();
  if (tab === 'sessions')   refreshLogsList();
  if (tab === 'prompts')    loadPrivateIdentifiers();
}

// ── Keep between us (outgoing-tripwire.js) ──────────────────────────
// My human's own list, read and saved through its own endpoint, never through
// the synced settings: the page keeps no copy of it in state or localStorage.
function renderPrivateIdentifierVariants(items) {
  const ul = $('private-identifiers-variants');
  if (!ul) return;
  ul.innerHTML = (items || []).map(it =>
    `<li><strong>${esc(it.entry)}</strong> also catches ${esc(it.variants.slice(1).join(', '))}</li>`).join('');
}

async function loadPrivateIdentifiers() {
  const ta = $('private-identifiers');
  if (!ta || document.activeElement === ta) return;
  try {
    const data = await (await fetch('/api/private-identifiers')).json();
    ta.value = (data.items || []).map(i => i.entry).join('\n');
    renderPrivateIdentifierVariants(data.items);
  } catch { /* the field stays as it was */ }
}

async function savePrivateIdentifiers() {
  const ta = $('private-identifiers'), status = $('private-identifiers-status');
  if (!ta) return;
  if (status) status.textContent = 'Saving…';
  try {
    const r = await fetch('/api/private-identifiers', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: ta.value.split('\n') }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.ok === false) throw new Error(data.error || r.status);
    ta.value = data.items.map(i => i.entry).join('\n');
    renderPrivateIdentifierVariants(data.items);
    if (status) status.textContent = 'Saved.';
  } catch (err) {
    if (status) status.textContent = `Not saved: ${err?.message ?? err}`;
  }
  setTimeout(() => { if (status) status.textContent = ''; }, 3000);
}

// A held relay (held-relays.js): Send it / Drop it under the notice in the
// chat. Shown again after a reload; a hold that's already settled just says so
// when clicked.
function appendHeldRelayActions(el, id, sendable) {
  if (!el || !id) return;
  const row = document.createElement('div');
  row.className = 'held-relay-actions';
  const msg = document.createElement('span');
  msg.className = 'field-hint';
  msg.setAttribute('aria-live', 'polite');
  const act = async (verb, btns) => {
    btns.forEach(b => { b.disabled = true; });
    try {
      const r = await fetch(`/api/held-relays/${encodeURIComponent(id)}/${verb}`, { method: 'POST' });
      const data = await r.json().catch(() => ({}));
      msg.textContent = data.text || (r.ok ? 'Done.' : `Couldn't (${r.status}).`);
      if (!r.ok && data.code === 'send-failed') btns.forEach(b => { b.disabled = false; });
    } catch (err) {
      msg.textContent = `Couldn't: ${err?.message ?? err}`;
      btns.forEach(b => { b.disabled = false; });
    }
  };
  const buttons = [];
  if (sendable !== false) {
    const send = document.createElement('button');
    send.type = 'button'; send.className = 'btn-secondary'; send.textContent = 'Send it as written';
    buttons.push(send);
  }
  const drop = document.createElement('button');
  drop.type = 'button'; drop.className = 'btn-ghost'; drop.textContent = 'Drop it';
  buttons.push(drop);
  if (sendable !== false) buttons[0].addEventListener('click', () => act('send', buttons));
  drop.addEventListener('click', () => act('drop', buttons));
  row.append(...buttons, msg);
  (el.querySelector('.msg-bubble') || el).appendChild(row);
}

function keSetDetail(paneId, html) { $(paneId).innerHTML = html; }

function keError(err, fallback) {
  const m = (err && err.message) ? err.message : (typeof err === 'string' ? err : fallback);
  return `<p class="logs-error">⚠ ${esc(String(m))}</p>`;
}

// Pull the server's real `{ error }` message out of a non-OK response.
// Falls back to HTTP status. Surfaces 'phylactery not connected'
// instead of the opaque 'HTTP 502' the user used to see.
async function keReadServerError(res) {
  try {
    const j = await res.json();
    if (j?.error) return String(j.error);
  } catch {/* not JSON */}
  return `HTTP ${res.status}`;
}

// ── Memories tab ────────────────────────────────────────────────────────
let _keMemCache = [];   // last-fetched memories; the search filters this, no refetch
let _keAudCats  = [];   // Village categories, for id→label on the audience badge

// A memory's `audience` is a Village category id (or 'ward-private'); the badge
// must show the human LABEL, never the raw id/UUID. Falls back to the id only
// for a since-deleted circle (so it's still greppable), tagged as unknown.
function keAudienceLabel(id) {
  if (!id || id === 'ward-private') return '';
  // The content-gated sentinel: a fact about the ward whose visibility is
  // decided by its content tag × each circle's per-topic grants (not a circle).
  if (id === 'ward-content-gated') return 'by content rules';
  const cat = _keAudCats.find(c => c.id === id);
  return cat ? cat.name : `${id.slice(0, 8)}… (unknown circle)`;
}

// A memory's content_tag ("topic:level") is the Phase 4 recall gate — it decides
// which Villagers may see this fact BY CONTENT, per topic. Show it as a friendly
// badge (topic label · level). An empty tag falls back to general:sensitive at
// recall (ward-only in practice), so it renders as a muted "untagged" hint.
function keContentTagParts(tag) {
  const t = String(tag ?? '').trim();
  if (!t) return null;
  const [topic, level] = t.split(':');
  const label = (VL_CONTENT_TOPICS.find(x => x.key === topic)?.label) ?? topic;
  return { topic, level: level === 'open' ? 'open' : 'sensitive', label };
}
function keContentTagBadge(tag) {
  const p = keContentTagParts(tag);
  if (!p) return '';
  return `<span class="ke-badge ke-badge-tag ke-badge-tag-${esc(p.level)}" title="Content: ${esc(p.label)} · ${esc(p.level)} — gates which Villagers may see this, by topic">${esc(p.label)} · ${esc(p.level)}</span>`;
}

async function keLoadMemories() {
  const list = $('ke-mem-list');
  list.innerHTML = '<p class="logs-loading">Loading…</p>';
  const granularity = $('ke-mem-granularity').value || undefined;
  // Refresh the Village categories so audience ids resolve to labels (best
  // effort — a failure just falls back to the id, never blocks the list).
  try { _keAudCats = (await vlFetch())?.categories ?? _keAudCats; } catch { /* keep last */ }
  try {
    const res = await fetch('/api/entity/memories' + (granularity ? `?granularity=${encodeURIComponent(granularity)}` : ''));
    if (!res.ok) throw new Error(await keReadServerError(res));
    const data = await res.json();
    _keMemCache = data.memories ?? [];
    keRenderMemories();
  } catch (err) { list.innerHTML = keError(err, 'Failed to load memories.'); }
}

// Consolidation legibility audit (GET /api/memory-granularity) — a read-only
// look at which dated memories the weekly/monthly roll-up can't see, because
// their date_key isn't ISO (usually old entity-core imports). It changes
// nothing; it just lets my human SEE the stuck rows. Toggles a panel below the
// toolbar so it's out of the way until asked for.
async function keLoadGranularityAudit() {
  const panel = $('ke-mem-audit-panel');
  if (!panel) return;
  if (!panel.hidden && panel.dataset.loaded === '1') { panel.hidden = true; panel.dataset.loaded = ''; return; }
  panel.hidden = false;
  panel.innerHTML = '<p class="logs-loading">Checking…</p>';
  try {
    const res = await fetch('/api/memory-granularity');
    const d = await res.json().catch(() => ({}));
    if (!d?.ok) { panel.innerHTML = keError(d?.error || 'unknown', 'Consolidation check unavailable.'); return; }
    const total = d.narrative_rows ?? 0;
    const stuck = d.unparseable_date_key?.total ?? 0;
    const byGran = (m) => Object.entries(m || {}).map(([g, n]) => `${esc(g)}: ${n}`).join(', ') || '—';
    const samples = (d.samples || []).map((s) =>
      `<li><code>${esc(s.id)}</code> · ${esc(s.granularity)} · <code>${esc(s.date_key ?? '—')}</code>${s.migrated ? ' · migrated' : ''}`
      + `<br><span class="field-hint">${esc(s.excerpt ?? '')}</span></li>`).join('');
    panel.innerHTML = `
      <p style="margin:0 0 6px">${stuck === 0
        ? `All ${total} dated memories can be rolled up into weekly/monthly summaries — nothing is stuck.`
        : `<strong>${stuck}</strong> of ${total} memories can't be rolled up: their date isn't in <code>YYYY-MM-DD</code> form, so weekly/monthly consolidation never sees them. Usually old imports the entity-core migration mislabeled.`}</p>
      ${stuck === 0 ? '' : `
        <details>
          <summary>Details</summary>
          <p class="field-hint">Stuck by granularity — ${byGran(d.unparseable_date_key?.by_granularity)}</p>
          <p class="field-hint">From the entity-core migration — ${byGran(d.migrated_from_entity_core)}</p>
          ${samples ? `<ul style="margin:6px 0; padding-left:18px">${samples}</ul>` : ''}
          <p class="field-hint">${esc(d.note ?? '')}</p>
        </details>`}
      <p class="field-hint" style="margin:6px 0 0">Read-only — this checks, it never changes anything.</p>`;
    panel.dataset.loaded = '1';
  } catch (err) { panel.innerHTML = keError(err, 'Consolidation check failed.'); }
}

// Render the cached memories through the live search filter — a memory
// archive grows for years, so the list ships with search from the start
// (docs/ui-ux-guidelines.md rule 4). Matches preview text, date, id,
// granularity, register, and audience tag.
function keRenderMemories() {
  const list = $('ke-mem-list');
  const countEl = $('ke-mem-count');
  const q = ($('ke-mem-search')?.value ?? '').trim().toLowerCase();
  const memories = _keMemCache.filter(m => !q ||
    `${m.preview ?? ''} ${m.title ?? ''} ${m.date ?? ''} ${m.key ?? ''} ${m.id ?? ''} ${m.granularity ?? ''} ${m.register ?? ''} ${m.audience ?? ''} ${keAudienceLabel(m.audience)} ${m.content_tag ?? ''} ${keContentTagParts(m.content_tag)?.label ?? ''}`
      .toLowerCase().includes(q));
  if (countEl) {
    countEl.textContent = !_keMemCache.length ? ''
      : q ? `${memories.length} of ${_keMemCache.length}` : `${_keMemCache.length}`;
  }
  if (!_keMemCache.length) { list.innerHTML = '<p class="logs-empty">No memories found.</p>'; return; }
  if (!memories.length) { list.innerHTML = `<p class="logs-empty">Nothing matches “${esc(q)}”.</p>`; return; }
  list.innerHTML = '';
  for (const m of memories) {
    const row = document.createElement('div');
    row.className = 'ke-row';
    const audienceBadge = (m.audience && m.audience !== 'ward-private')
      ? `<span class="ke-badge ke-badge-audience" title="Visible to: ${esc(keAudienceLabel(m.audience))}">${esc(keAudienceLabel(m.audience))}</span>` : '';
    const cwBadge = m.care_weight
      ? `<span class="ke-badge ke-badge-cw-${esc(m.care_weight)}">${esc(m.care_weight)}</span>` : '';
    // A me/ward register memory is a standing truth, not a passing moment — badge it.
    const registerBadge = (m.register === 'me' || m.register === 'ward')
      ? `<span class="ke-badge ke-badge-register">standing · ${m.register === 'me' ? 'self' : 'ward'}</span>` : '';
    const tagBadge = keContentTagBadge(m.content_tag);
    row.innerHTML = `
      <div class="ke-row-title">${esc(m.granularity)} · ${esc(m.date ?? m.key)}${registerBadge}${audienceBadge}${tagBadge}${cwBadge}</div>
      <div class="ke-row-sub">${esc((m.preview ?? m.title ?? '').slice(0, 140))}</div>`;
    row.addEventListener('click', () => keOpenMemory(m));
    list.appendChild(row);
  }
}

// Audience <option> list shared by the memory + graph-node editors: "just us"
// (ward-private) plus every Village circle, with `current` preselected. An
// unknown current value (a legacy tag like the old 'all', or a since-deleted
// circle) is shown as its own option so opening a record never silently re-tags
// it on save.
function keAudienceOptionsHTML(current, categories) {
  const cur  = current ?? 'ward-private';
  const cats = categories ?? [];
  // Three understandable states: strictly private, governed by content rules
  // (the content tag + each circle's per-topic grants decide), or shared to a
  // specific circle.
  const opts = [
    `<option value="ward-private"${cur === 'ward-private' ? ' selected' : ''}>ward-private (just us)</option>`,
    `<option value="ward-content-gated"${cur === 'ward-content-gated' ? ' selected' : ''}>by content rules (per topic grants)</option>`,
  ];
  for (const c of cats) {
    opts.push(`<option value="${esc(c.id)}"${cur === c.id ? ' selected' : ''}>${esc(c.name)}</option>`);
  }
  if (cur !== 'ward-private' && cur !== 'ward-content-gated' && !cats.some(c => c.id === cur)) {
    opts.push(`<option value="${esc(cur)}" selected>${esc(cur)} (unknown circle)</option>`);
  }
  return opts.join('');
}

// The content-tag editor: a topic <select> + a level <select>, populated from the
// memory's current "topic:level". "— untagged" clears it (→ general:sensitive at
// recall). The server canonicalises/validates whatever is sent (the exact-values
// rule); this is just the ward-facing surface for the Phase 4 gate.
function keContentTagEditorHTML(currentTag) {
  const p = keContentTagParts(currentTag);
  const curTopic = p?.topic ?? '';
  const curLevel = p?.level ?? 'sensitive';
  const topicOpts = [`<option value=""${curTopic ? '' : ' selected'}>— untagged (ward-only)</option>`];
  for (const t of VL_CONTENT_TOPICS) {
    topicOpts.push(`<option value="${esc(t.key)}"${curTopic === t.key ? ' selected' : ''}>${esc(t.label)}</option>`);
  }
  const levelOpts = ['open', 'sensitive']
    .map(l => `<option value="${l}"${curLevel === l ? ' selected' : ''}>${l}</option>`).join('');
  return `
    <label class="ke-meta-label" for="ke-mem-tag-topic">Content</label>
    <select id="ke-mem-tag-topic" class="ke-select">${topicOpts.join('')}</select>
    <select id="ke-mem-tag-level" class="ke-select" aria-label="Content sensitivity level">${levelOpts}</select>`;
}

// A memory is addressed by its unique id — granularity+date can't single out a
// standalone per-fact row, because a whole day's extracted facts share one date.
// `m` is the list row (carries id, granularity, key=date).
async function keOpenMemory(m) {
  const id = m?.id;
  keSetDetail('ke-mem-detail', '<p class="logs-loading">Loading…</p>');
  try {
    if (!id) throw new Error('this memory has no id to open');
    const res = await fetch(`/api/entity/memories/by-id/${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error(await keReadServerError(res));
    const data = await res.json();
    if (data.ok === false) throw new Error(data.error ?? 'memory not found');
    const content    = data.content     ?? '';
    const granularity = data.granularity ?? m.granularity ?? '';
    const date       = data.date        ?? m.key ?? '';
    const audience   = data.audience    ?? 'ward-private';
    const contentTag = data.content_tag ?? '';
    const careWeight = data.care_weight ?? '';
    const register   = data.register    ?? 'episodic';
    const registerNote = (register === 'me' || register === 'ward')
      ? `<span class="ke-badge ke-badge-register">standing truth · ${register === 'me' ? 'about the Familiar' : 'about the ward'}</span>` : '';
    // The day this memory is filed under, as a value an <input type="date"> accepts
    // (the leading YYYY-MM-DD; significant keys carry a _slug suffix we drop here).
    const dayValue = (String(date).match(/^\d{4}-\d{2}-\d{2}/) || [''])[0];
    // Audience is a Village circle id (or ward-private), same model the recall gate
    // filters on. Pull the circles so the dropdown offers real options, not a stale
    // ward-private/all pair. Village unreachable → ward-private only; harmless.
    let audCats = [];
    try { audCats = (await vlFetch())?.categories ?? []; } catch { /* keep ward-private only */ }
    const det = $('ke-mem-detail');
    det.innerHTML = `
      <div class="ke-detail-header">
        <h3>${esc(granularity)} · ${esc(date)}</h3>
        ${registerNote}
      </div>
      <textarea id="ke-mem-content" rows="12" class="ke-textarea">${esc(content)}</textarea>
      <div class="ke-meta-row">
        <label class="ke-meta-label" for="ke-mem-audience">Audience</label>
        <select id="ke-mem-audience" class="ke-select">${keAudienceOptionsHTML(audience, audCats)}</select>
        <label class="ke-meta-label" for="ke-mem-care-weight">Care weight</label>
        <select id="ke-mem-care-weight" class="ke-select">
          <option value=""     ${!careWeight             ? 'selected' : ''}>— unset</option>
          <option value="high" ${careWeight === 'high'   ? 'selected' : ''}>high (in the care list for your own chats, decay-shielded, never graduates)</option>
          <option value="low"  ${careWeight === 'low'    ? 'selected' : ''}>low</option>
        </select>
      </div>
      <div class="ke-meta-row">
        ${keContentTagEditorHTML(contentTag)}
      </div>
      <div class="ke-meta-row">
        <label class="ke-meta-label" for="ke-mem-movedate">Filed under</label>
        <input type="date" id="ke-mem-movedate" class="ke-select" value="${esc(dayValue)}">
        <button id="ke-mem-move" class="btn-secondary">Move to this day</button>
      </div>
      <div class="ke-actions">
        <button id="ke-mem-save"    class="btn-send">Save (overwrite)</button>
        <button id="ke-mem-super"   class="btn-secondary">Supersede with today's date</button>
        <button id="ke-mem-delete"  class="btn-ghost ke-danger">Delete</button>
      </div>
      <p class="field-hint">Editing rewrites the entry in place; an auto-snapshot is taken first. "Move to this day" re-files the memory under a different date (the fix for facts imported into the wrong day). "Supersede" writes a NEW dated entry that contradicts this one — recency-decay then demotes the stale entry while preserving history.</p>`;
    $('ke-mem-save').addEventListener('click', async () => {
      const body = $('ke-mem-content').value;
      const aud = $('ke-mem-audience').value;
      const cw  = $('ke-mem-care-weight').value;
      // Compose the content tag from the two selects; empty topic clears it.
      const tagTopic = $('ke-mem-tag-topic').value;
      const tagLevel = $('ke-mem-tag-level').value || 'sensitive';
      const contentTag = tagTopic ? `${tagTopic}:${tagLevel}` : '';
      const r = await fetch(`/api/entity/memories/by-id/${encodeURIComponent(id)}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        // Who may see it goes along only when it was changed: picking "just us" is a decision, saving a typo isn't.
        body: JSON.stringify({ content: body, ...(aud !== audience ? { audience: aud } : {}), careWeight: cw || '', contentTag }),
      });
      if (!r.ok) { alert(`Save failed: ${(await r.json()).error ?? r.status}`); return; }
      keLoadMemories();
      keOpenMemory({ ...m, id });
    });
    $('ke-mem-move').addEventListener('click', async () => {
      const nd = $('ke-mem-movedate').value;
      if (!/^\d{4}-\d{2}-\d{2}$/.test(nd)) { alert('Pick a valid date first.'); return; }
      const r = await fetch(`/api/entity/memories/by-id/${encodeURIComponent(id)}/move`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ date: nd }),
      });
      if (!r.ok) { alert(`Move failed: ${(await r.json()).error ?? r.status}`); return; }
      keLoadMemories();
      keOpenMemory({ ...m, id });
    });
    $('ke-mem-super').addEventListener('click', async () => {
      const body = $('ke-mem-content').value;
      if (!body.trim()) { alert('Write the corrected memory content first.'); return; }
      const r = await fetch('/api/entity/memories/supersede', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: body, granularity, supersedes: { granularity, date } }),
      });
      if (!r.ok) { alert(`Supersede failed: ${(await r.json()).error ?? r.status}`); return; }
      const j = await r.json();
      alert(`Wrote new ${granularity}/${j.date}.`);
      keLoadMemories();
    });
    $('ke-mem-delete').addEventListener('click', async () => {
      if (!confirm(`Delete this ${granularity} memory (${date})? An auto-snapshot is taken first; you can restore via the Snapshots tab.`)) return;
      const r = await fetch(`/api/entity/memories/by-id/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!r.ok) { alert(`Delete failed: ${(await r.json()).error ?? r.status}`); return; }
      keSetDetail('ke-mem-detail', '<p class="logs-empty">Deleted.</p>');
      keLoadMemories();
    });
  } catch (err) { keSetDetail('ke-mem-detail', keError(err, 'Failed to load memory.')); }
}

// ── Coverage tab (day-anchoring calendar) ───────────────────────────────
// Shows which calendar days are fully memorized vs missing vs uncertain, and
// lets the ward (re)feed a day's logs to the pipeline. Data: GET
// /api/memory-coverage (per-date status from the coverage ledger + live logs).
let _keCovData = null;                 // { tz, days: { 'YYYY-MM-DD': {status,facts,flags,sessions} } }
let _keCovMonth = null;                // { y, m } (m: 0-11) currently displayed

function keCovShiftMonth({ y, m }, delta) {
  const d = new Date(y, m + delta, 1);
  return { y: d.getFullYear(), m: d.getMonth() };
}
function keCovDateKey(y, m, day) {
  return `${y}-${String(m + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

async function keLoadCoverage() {
  const cal = $('ke-cov-cal');
  cal.innerHTML = '<p class="logs-loading">Loading…</p>';
  try {
    const res = await fetch('/api/memory-coverage');
    if (!res.ok) throw new Error(await keReadServerError(res));
    _keCovData = await res.json();
    // Default to the most recent month that has any data, else the current month.
    if (!_keCovMonth) {
      const dates = Object.keys(_keCovData.days ?? {}).sort();
      const ref = dates.length ? new Date(dates[dates.length - 1] + 'T00:00:00') : new Date();
      _keCovMonth = { y: ref.getFullYear(), m: ref.getMonth() };
    }
    keRenderCalendar();
  } catch (err) {
    cal.innerHTML = keError(err, 'Failed to load coverage.');
  }
}

function keRenderCalendar() {
  const cal = $('ke-cov-cal');
  if (!_keCovData || !_keCovMonth) { cal.innerHTML = ''; return; }
  const { y, m } = _keCovMonth;
  const days = _keCovData.days ?? {};
  $('ke-cov-month').textContent = new Date(y, m, 1)
    .toLocaleString([], { month: 'long', year: 'numeric' });

  const firstDow = (new Date(y, m, 1).getDay() + 6) % 7; // Mon=0
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const dow = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

  let html = '<div class="ke-cov-grid">';
  for (const d of dow) html += `<div class="ke-cov-dow">${d}</div>`;
  for (let i = 0; i < firstDow; i++) html += '<div class="ke-cov-cell ke-cov-blank"></div>';
  for (let day = 1; day <= daysInMonth; day++) {
    const key = keCovDateKey(y, m, day);
    const entry = days[key];
    const status = entry?.status ?? 'empty';
    const facts = entry?.facts ?? 0;
    const title = entry ? `${status}${facts ? ` · ${facts} fact(s)` : ''}` : 'no logs';
    html += `<button class="ke-cov-cell cov-${status}" data-cov-date="${key}" title="${esc(title)}">`
         +  `<span class="ke-cov-num">${day}</span>`
         +  (facts ? `<span class="ke-cov-facts">${facts}</span>` : '')
         +  '</button>';
  }
  html += '</div>';
  cal.innerHTML = html;
  cal.querySelectorAll('[data-cov-date]').forEach(el =>
    el.addEventListener('click', () => keOpenCoverageDay(el.dataset.covDate)));
}

function keOpenCoverageDay(date) {
  const entry = _keCovData?.days?.[date];
  const det = $('ke-cov-detail');
  const pretty = new Date(date + 'T00:00:00').toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  if (!entry) {
    det.innerHTML = `<div class="ke-detail-header"><h3>${esc(pretty)}</h3></div>`
      + '<p class="logs-empty">No conversation logs on this day.</p>';
    return;
  }
  const sessions = entry.sessions ?? [];
  const rows = sessions.map(s => {
    const done = s.memorized >= s.total;
    // A real failure flag reads as an alert; a group-room slice is just info.
    const flag  = s.flag ? ` <span class="ke-badge ke-badge-register">${esc(s.flag)}</span>` : '';
    const group = s.sharedRoom ? ` <span class="ke-badge">group</span>` : '';
    return `<div class="ke-cov-srow">${done ? '✓' : '○'} <code>${esc(s.sessionId.slice(0, 8))}</code> `
      + `<span class="field-hint">${s.memorized}/${s.total} msgs</span>${flag}${group}</div>`;
  }).join('');
  det.innerHTML = `
    <div class="ke-detail-header">
      <h3>${esc(pretty)}</h3>
      <span class="ke-badge cov-${entry.status}">${esc(entry.status)}</span>
    </div>
    <p class="field-hint">${entry.facts} fact(s) memorized from this day.</p>
    <div class="ke-cov-sessions">${rows || '<p class="logs-empty">—</p>'}</div>
    <div class="ke-actions">
      <button id="ke-cov-memorize" class="btn-send">Memorize this day</button>
      <label class="ke-cov-force"><input type="checkbox" id="ke-cov-force"> re-run already-done</label>
    </div>
    <div class="vl-status" id="ke-cov-status"></div>`;
  $('ke-cov-memorize').addEventListener('click', () => keMemorizeDay(date));
}

async function keMemorizeDay(date) {
  const status = $('ke-cov-status');
  if (providerNeedsKey(state.provider) && !state.apiKey.trim()) { status.textContent = 'Set an API key in Settings first.'; return; }
  const force = !!$('ke-cov-force')?.checked;
  status.textContent = 'Queuing…';
  try {
    const res = await fetch('/api/memorize-day', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date, force, provider: state.provider, apiKey: state.apiKey, baseUrl: state.baseUrl, model: state.model }),
    });
    if (!res.ok) throw new Error(await keReadServerError(res));
    const { enqueued, deduped, requested } = await res.json();
    status.textContent = enqueued
      ? `Queued ${enqueued} session-slice(s) — coverage updates as they finish.`
      : (requested ? 'Already in hand (in flight or done).' : 'Nothing to memorize on this day.');
    // Refresh coverage shortly so the colour reflects in-flight work settling.
    setTimeout(keLoadCoverage, 1500);
  } catch (err) {
    status.textContent = `Failed: ${err.message}`;
  }
}

// ── Coverage: foreign-log import ────────────────────────────────────────
let _keImportPreviewed = null; // last single-file preview's {dates, days, messages, format}
let _keImportFilename = '';    // name of the chosen file (for filename-date extraction)
let _keBatchFiles = null;      // [{ filename, content }] when >1 file is chosen
let _keBatchPreview = null;    // last batch preview's per-file results

function keCovImportReset() {
  _keImportPreviewed = null; _keImportFilename = '';
  _keBatchFiles = null; _keBatchPreview = null;
  $('ke-cov-import-text').value = '';
  $('ke-cov-import-commit').disabled = true;
  const b = $('ke-cov-import-batch'); if (b) { b.classList.add('hidden'); b.innerHTML = ''; }
  const st = $('ke-cov-import-status'); if (st) st.textContent = '';
  const f = $('ke-cov-import-file'); if (f) f.value = '';
}

async function keCovImportFileChosen(e) {
  const files = [...(e.target.files || [])];
  if (!files.length) return;
  const status = $('ke-cov-import-status');
  const tooBig = files.find(f => f.size > 30 * 1024 * 1024);
  if (tooBig) { status.textContent = `"${tooBig.name}" is too large (max 30 MB each).`; return; }

  // One file → the paste/preview single flow. Several → batch mode.
  if (files.length === 1) {
    _keBatchFiles = null; _keBatchPreview = null;
    const b = $('ke-cov-import-batch'); if (b) { b.classList.add('hidden'); b.innerHTML = ''; }
    try {
      $('ke-cov-import-text').value = await files[0].text();
      _keImportFilename = files[0].name;
      status.textContent = `Loaded ${files[0].name}.`;
    } catch { status.textContent = 'Could not read that file.'; }
    return;
  }
  try {
    _keBatchFiles = await Promise.all(files.map(async f => ({ filename: f.name, content: await f.text() })));
    _keImportFilename = ''; _keImportPreviewed = null; _keBatchPreview = null;
    $('ke-cov-import-text').value = '';
    $('ke-cov-import-commit').disabled = true;
    const b = $('ke-cov-import-batch'); if (b) { b.classList.add('hidden'); b.innerHTML = ''; }
    status.textContent = `${_keBatchFiles.length} files loaded — Preview to see the per-file breakdown.`;
  } catch { status.textContent = 'Could not read one of those files.'; }
}

// ── Single-file path ──
function keCovImportBody(commit) {
  return {
    content: $('ke-cov-import-text').value,
    selfNames: $('ke-cov-import-self').value,
    source: $('ke-cov-import-source').value,
    filename: _keImportFilename || undefined,
    fallbackDate: $('ke-cov-import-date').value || undefined,
    ...(commit ? { commit: true, provider: state.provider, apiKey: state.apiKey, baseUrl: state.baseUrl, model: state.model } : {}),
  };
}

async function keCovImportPreview() {
  if (_keBatchFiles) return keCovBatchPreview();
  const status = $('ke-cov-import-status');
  if (!$('ke-cov-import-text').value.trim()) { status.textContent = 'Paste or choose a log first.'; return; }
  status.textContent = 'Reading…';
  $('ke-cov-import-commit').disabled = true;
  _keImportPreviewed = null;
  try {
    const res = await fetch('/api/import-logs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(keCovImportBody(false)),
    });
    if (!res.ok) throw new Error(await keReadServerError(res));
    const data = await res.json();
    if (data.needsDate) {
      _keImportPreviewed = null;
      status.textContent = `Recognised ${data.format}, but it has no timestamps and none in the filename. Enter a "Date" above, then Preview again.`;
      $('ke-cov-import-date')?.focus();
      return;
    }
    _keImportPreviewed = data;
    const range = data.dates.length ? `${data.dates[0]} → ${data.dates[data.dates.length - 1]}` : '—';
    status.textContent = `Recognised ${data.format}: ${data.days} day(s) (${range}), ${data.messages} message(s). `
      + `"Import & memorize" will store them and run ~${data.days} extraction pass(es).`;
    $('ke-cov-import-commit').disabled = false;
  } catch (err) {
    status.textContent = `Couldn't read it: ${err.message}`;
  }
}

async function keCovImportCommit() {
  if (_keBatchFiles) return keCovBatchCommit();
  const status = $('ke-cov-import-status');
  if (!_keImportPreviewed) { status.textContent = 'Preview first.'; return; }
  if (providerNeedsKey(state.provider) && !state.apiKey.trim()) { status.textContent = 'Set an API key in Settings first.'; return; }
  if (!confirm(`Import ${_keImportPreviewed.days} day(s) and memorize them now? This runs ~${_keImportPreviewed.days} extraction pass(es).`)) return;
  status.textContent = 'Importing…';
  $('ke-cov-import-commit').disabled = true;
  try {
    const res = await fetch('/api/import-logs', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(keCovImportBody(true)),
    });
    if (!res.ok) throw new Error(await keReadServerError(res));
    const data = await res.json();
    status.textContent = `Imported ${data.days} day(s), queued ${data.enqueued} for memorizing. Coverage updates as they finish.`;
    _keImportPreviewed = null;
    $('ke-cov-import-text').value = '';
    setTimeout(keLoadCoverage, 1500);
  } catch (err) {
    status.textContent = `Import failed: ${err.message}`;
    $('ke-cov-import-commit').disabled = false;
  }
}

// ── Batch path (several files at once) ──
// Per-file date the user typed into the batch table for a dateless file (else '').
function keBatchDateFor(i) {
  return $('ke-cov-import-batch')?.querySelector(`input[data-batch-idx="${i}"]`)?.value || '';
}
function keBatchFilesPayload() {
  return _keBatchFiles.map((f, i) => {
    const d = keBatchDateFor(i);
    return d ? { ...f, fallbackDate: d } : f;
  });
}

function keRenderBatch(files) {
  const el = $('ke-cov-import-batch');
  if (!el) return;
  const rows = files.map((f, i) => {
    let detail;
    if (!f.ok) detail = `<span class="ke-batch-err">✗ ${esc(f.error || 'could not parse')}</span>`;
    else if (f.needsDate) detail = `<span class="ke-batch-warn">needs a date</span> <input type="date" data-batch-idx="${i}">`;
    else {
      const range = f.dates?.length ? (f.dates.length > 1 ? `${f.dates[0]} → ${f.dates[f.dates.length - 1]}` : f.dates[0]) : '—';
      detail = `<span class="ke-batch-ok">✓ ${esc(f.format)} · ${f.days} day(s) (${range}) · ${f.messages} msg</span>`;
    }
    return `<div class="ke-batch-row"><span class="ke-batch-name">${esc(f.filename)}</span>${detail}</div>`;
  }).join('');
  el.innerHTML = rows;
  el.classList.remove('hidden');
}

async function keCovBatchPreview() {
  const status = $('ke-cov-import-status');
  if (!_keBatchFiles?.length) { status.textContent = 'Choose files first.'; return; }
  status.textContent = 'Reading…';
  $('ke-cov-import-commit').disabled = true;
  try {
    const res = await fetch('/api/import-logs-batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        files: keBatchFilesPayload(),
        selfNames: $('ke-cov-import-self').value,
        source: $('ke-cov-import-source').value,
      }),
    });
    if (!res.ok) throw new Error(await keReadServerError(res));
    const data = await res.json();
    _keBatchPreview = data.files || [];
    keRenderBatch(_keBatchPreview);
    const ready = _keBatchPreview.filter(f => f.ok && !f.needsDate && f.days);
    const needDate = _keBatchPreview.filter(f => f.needsDate);
    const totalDays = ready.reduce((n, f) => n + f.days, 0);
    status.textContent =
      `${ready.length}/${_keBatchPreview.length} file(s) ready — ${totalDays} day(s) total.` +
      (needDate.length ? ` ${needDate.length} need a date (set it above, then Preview again).` : '') +
      ` "Import & memorize" runs one extraction pass per day.`;
    $('ke-cov-import-commit').disabled = !_keBatchPreview.some(f => f.ok && !f.needsDate);
  } catch (err) { status.textContent = `Couldn't read them: ${err.message}`; }
}

async function keCovBatchCommit() {
  const status = $('ke-cov-import-status');
  if (!_keBatchPreview) { status.textContent = 'Preview first.'; return; }
  if (providerNeedsKey(state.provider) && !state.apiKey.trim()) { status.textContent = 'Set an API key in Settings first.'; return; }
  const ready = _keBatchPreview.filter(f => f.ok && !f.needsDate && f.days);
  if (!ready.length) { status.textContent = 'No file is ready — set the missing dates and Preview again.'; return; }
  if (!confirm(`Import ${ready.length} file(s) and memorize them now? This runs one extraction pass per day.`)) return;
  status.textContent = 'Importing…';
  $('ke-cov-import-commit').disabled = true;
  try {
    const res = await fetch('/api/import-logs-batch', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        files: keBatchFilesPayload(),
        selfNames: $('ke-cov-import-self').value,
        source: $('ke-cov-import-source').value,
        commit: true, provider: state.provider, apiKey: state.apiKey, baseUrl: state.baseUrl, model: state.model,
      }),
    });
    if (!res.ok) throw new Error(await keReadServerError(res));
    const data = await res.json();
    const skipped = (data.files || []).filter(f => f.skipped);
    status.textContent = `Imported ${data.days} day(s), queued ${data.enqueued} for memorizing.`
      + (skipped.length ? ` Skipped ${skipped.length}: ${skipped.map(s => `${s.filename} (${s.reason})`).join('; ')}.` : '')
      + ` Coverage updates as they finish.`;
    _keBatchFiles = null; _keBatchPreview = null;
    setTimeout(keLoadCoverage, 1500);
  } catch (err) {
    status.textContent = `Import failed: ${err.message}`;
    $('ke-cov-import-commit').disabled = false;
  }
}

// ── Graph tab ───────────────────────────────────────────────────────────
async function keLoadGraphNodes() {
  const list = $('ke-graph-list');
  list.innerHTML = '<p class="logs-loading">Loading…</p>';
  const type = $('ke-graph-type').value.trim() || undefined;
  try {
    const res = await fetch('/api/entity/graph/nodes' + (type ? `?type=${encodeURIComponent(type)}` : ''));
    if (!res.ok) throw new Error(await keReadServerError(res));
    const data  = await res.json();
    const nodes = data.nodes ?? data.results ?? [];
    if (!nodes.length) { list.innerHTML = '<p class="logs-empty">No graph nodes found.</p>'; return; }
    keUpdateNodeTypes(nodes);
    list.innerHTML = '';
    for (const n of nodes) {
      const row = document.createElement('div');
      row.className = 'ke-row';
      row.innerHTML = `
        <div class="ke-row-title">${esc(n.label ?? n.id)}</div>
        <div class="ke-row-sub">${esc(n.type ?? '')}${n.description ? ' · ' + esc(n.description.slice(0, 100)) : ''}</div>`;
      row.addEventListener('click', () => keOpenGraphNode(n.id));
      list.appendChild(row);
    }
  } catch (err) { list.innerHTML = keError(err, 'Failed to load graph nodes.'); }
}

async function keOpenGraphNode(id) {
  keSetDetail('ke-graph-detail', '<p class="logs-loading">Loading…</p>');
  try {
    const res = await fetch(`/api/entity/graph/nodes/${encodeURIComponent(id)}/subgraph?depth=1`);
    if (!res.ok) throw new Error(await keReadServerError(res));
    const sg   = await res.json();
    const self = (sg.nodes ?? []).find(n => n.id === id) ?? { id };
    keUpdateNodeTypes([self, ...(sg.nodes ?? [])]);
    keUpdateEdgeTypes(sg.edges ?? []);
    const det  = $('ke-graph-detail');
    const edgesHtml = (sg.edges ?? []).map(e => keGraphEdgeRowHTML(id, e, sg)).join('');
    det.innerHTML = `
      <div class="ke-detail-header"><h3>${esc(self.label ?? id)}</h3></div>
      <div class="field"><label for="ke-graph-label">Label</label><input id="ke-graph-label" type="text" value="${esc(self.label ?? '')}"></div>
      <div class="field"><label for="ke-graph-nodetype">Type</label><input id="ke-graph-nodetype" type="text" value="${esc(self.type ?? '')}" list="ke-node-types-dl"></div>
      <div class="field"><label for="ke-graph-desc">Description</label><textarea id="ke-graph-desc" rows="4" class="ke-textarea">${esc(self.description ?? '')}</textarea></div>
      <div class="ke-actions">
        <button id="ke-graph-save" class="btn-send">Save</button>
        <button id="ke-graph-delete" class="btn-ghost ke-danger">Delete node</button>
      </div>
      <h4 class="ke-subhead">Edges (${(sg.edges ?? []).length})</h4>
      <div class="ke-edges" id="ke-graph-edges">${edgesHtml || '<p class="logs-empty">No edges.</p>'}</div>
      ${keGraphAddEdgeFormHTML()}`;
    $('ke-graph-save').addEventListener('click', async () => {
      const body = {
        label:       $('ke-graph-label').value,
        type:        $('ke-graph-nodetype').value,
        description: $('ke-graph-desc').value,
      };
      const r = await fetch(`/api/entity/graph/nodes/${encodeURIComponent(id)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!r.ok) { alert(`Save failed: ${(await r.json()).error ?? r.status}`); return; }
      keLoadGraphNodes();
      keOpenGraphNode(id);
    });
    $('ke-graph-delete').addEventListener('click', async () => {
      if (!confirm('Delete this node and ALL its edges? An auto-snapshot is taken first.')) return;
      const r = await fetch(`/api/entity/graph/nodes/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!r.ok) { alert(`Delete failed: ${(await r.json()).error ?? r.status}`); return; }
      keSetDetail('ke-graph-detail', '<p class="logs-empty">Deleted.</p>');
      keLoadGraphNodes();
    });
    keGraphAttachEdgesUI(det, id, sg, () => keOpenGraphNode(id));
  } catch (err) { keSetDetail('ke-graph-detail', keError(err, 'Failed to load node.')); }
}

// ── Graph map view ──────────────────────────────────────────────────────
//
// Renders the full knowledge graph as dots (nodes) and quadratic curves
// (edges) on a canvas. Node hue encodes type via a deterministic
// per-graph palette (sorted types → palette[i*stride % 24]); edge hue
// encodes relationship type, with saturation / lightness / alpha
// scaled to the edge's weight in [0, 1] so strong relationships read
// vivid and weak ones fade. Wheel zooms, drag pans, hover surfaces a
// tooltip (hit-tested against the actual Bézier curve), and clicking a
// dot opens the draggable popover editor.

let _keGraphView = 'list';

// The Phylactery knowledge graph drives the shared force-directed map
// engine (graph-map.js). Domain editing — the node popover, edge weight
// forms, type/label autocomplete — stays here; the engine owns
// rendering, force layout, pan/zoom, touch, hit-testing, colours,
// legend and tooltip, and is shared with the Unruh schedule map.
let _keGraphMap = null;
function keGraphMapInstance() {
  if (_keGraphMap) return _keGraphMap;
  _keGraphMap = createGraphMap({
    canvas:    $('ke-graph-canvas'),
    statusEl:  $('ke-graph-map-status'),
    legendEl:  $('ke-graph-legend'),
    tooltipEl: $('ke-graph-tooltip'),
    isActive: () =>
      !$('knowledge-modal').classList.contains('hidden') &&
      !$('ke-graph-map').classList.contains('hidden'),
    onNodeClick:       (node, cx, cy) => keGraphOpenPopover(node, cx, cy),
    onBackgroundClick: () => keGraphClosePopover(),
  });
  _keGraphMap.init();
  // Zoom buttons — the touchpad-friendly path for users who can't
  // scroll-to-zoom (pinch + wheel both also work via the engine).
  $('ke-graph-zoom-in') ?.addEventListener('click', () => _keGraphMap.zoomBy(1.25));
  $('ke-graph-zoom-out')?.addEventListener('click', () => _keGraphMap.zoomBy(1 / 1.25));
  $('ke-graph-zoom-fit')?.addEventListener('click', () => _keGraphMap.fit());
  // Escape closes the editor popover (host UI, not the engine's concern).
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !$('ke-graph-popover').classList.contains('hidden')) {
      keGraphClosePopover();
    }
  });
  return _keGraphMap;
}

function keSetGraphView(view) {
  const changed = (view !== _keGraphView);
  _keGraphView = view;
  $('ke-graph-view-list').classList.toggle('ke-view-active', view === 'list');
  $('ke-graph-view-map').classList.toggle('ke-view-active',  view === 'map');
  $('ke-graph-view-list').setAttribute('aria-selected', view === 'list' ? 'true' : 'false');
  $('ke-graph-view-map').setAttribute('aria-selected',  view === 'map'  ? 'true' : 'false');
  $('ke-graph-split').classList.toggle('hidden', view !== 'list');
  $('ke-graph-map').classList.toggle('hidden',   view !== 'map');
  // Popover is anchored to a specific (possibly stale) node, so leaving
  // the map view, or refreshing it, should dismiss it.
  if (changed) keGraphClosePopover();
  if (view === 'map') {
    keGraphMapInstance();
    keLoadGraphMap();
  }
}

// Generation counter — guards against a slow earlier load resolving
// after a faster later one and clobbering the visible map.
let _keGraphLoadGen = 0;
async function keLoadGraphMap() {
  const gen    = ++_keGraphLoadGen;
  const status = $('ke-graph-map-status');
  status.textContent = 'Loading…';
  status.classList.remove('hidden');
  const type = $('ke-graph-type').value.trim();
  const url  = '/api/entity/graph/full' + (type ? `?type=${encodeURIComponent(type)}` : '');
  try {
    const res = await fetch(url);
    if (gen !== _keGraphLoadGen) return;
    if (!res.ok) throw new Error(await keReadServerError(res));
    const data = await res.json();
    if (gen !== _keGraphLoadGen) return;
    keUpdateNodeTypes(data.nodes ?? []);
    keUpdateEdgeTypes(data.edges ?? []);
    const { empty } = keGraphMapInstance().setData(data.nodes ?? [], data.edges ?? []);
    if (empty) { status.textContent = 'No graph nodes yet.'; return; }
    status.classList.add('hidden');
  } catch (err) {
    status.textContent = 'Failed to load graph: ' + (err.message || err);
  }
}

// ── Type & label autocomplete (shared by list & map editors) ──────────
//
// Every place we receive node/edge data we feed unique values into a few
// global indices and re-render hidden <datalist>s that all the editor
// inputs reference. Datalists are suggestions, not constraints — the
// user can still introduce new types/labels freely.
const _keNodeTypes = new Set();
const _keEdgeTypes = new Set();
// label (lowercased) → array of node ids that carry it; arrays so we
// can detect ambiguity at resolve-time.
const _keNodeIdsByLabel = new Map();
// id → label for rendering edge rows after fetch.
const _keNodeLabelById  = new Map();

function keUpdateNodeTypes(nodes) {
  if (!Array.isArray(nodes)) return;
  let typesChanged = false, labelsChanged = false;
  for (const n of nodes) {
    const t = (n?.type || '').trim();
    if (t && !_keNodeTypes.has(t)) { _keNodeTypes.add(t); typesChanged = true; }
    const l = (n?.label || '').trim();
    if (l && n?.id) {
      _keNodeLabelById.set(n.id, l);
      const key = l.toLowerCase();
      const ids = _keNodeIdsByLabel.get(key);
      if (!ids) { _keNodeIdsByLabel.set(key, [n.id]); labelsChanged = true; }
      else if (!ids.includes(n.id)) { ids.push(n.id); labelsChanged = true; }
    }
  }
  if (typesChanged)  keRefreshDatalist('ke-node-types-dl',  Array.from(_keNodeTypes));
  if (labelsChanged) keRefreshDatalist('ke-node-labels-dl', Array.from(new Set(_keNodeLabelById.values())));
}

function keUpdateEdgeTypes(edges) {
  if (!Array.isArray(edges)) return;
  let changed = false;
  for (const e of edges) {
    const t = (e?.type || e?.customType || '').trim();
    if (t && !_keEdgeTypes.has(t)) { _keEdgeTypes.add(t); changed = true; }
  }
  if (changed) keRefreshDatalist('ke-edge-types-dl', Array.from(_keEdgeTypes));
}

function keRefreshDatalist(id, values) {
  let dl = document.getElementById(id);
  if (!dl) {
    dl = document.createElement('datalist');
    dl.id = id;
    document.body.appendChild(dl);
  }
  dl.innerHTML = values.slice().sort().map(v => `<option value="${esc(v)}">`).join('');
}

// Resolve a typed-in label to a node id. Returns { id, ambiguous, missing }.
function keResolveNodeLabel(label) {
  const l = (label || '').trim();
  if (!l) return { missing: true };
  const ids = _keNodeIdsByLabel.get(l.toLowerCase());
  if (!ids || !ids.length) return { missing: true };
  if (ids.length > 1)      return { id: ids[0], ambiguous: true };
  return { id: ids[0] };
}

// ── Edge UI (shared by list editor & map popover) ──────────────────────
function keGraphEdgeRowHTML(ownerId, e, sg) {
  const otherId    = e.fromId === ownerId ? e.toId : e.fromId;
  const otherLabel = (sg.nodes ?? []).find(n => n.id === otherId)?.label ?? otherId;
  const dir        = e.fromId === ownerId ? '→' : '←';
  const t          = e.type ?? e.customType ?? 'related';
  const w          = typeof e.weight === 'number' ? e.weight.toFixed(2) : '0.50';
  return `<div class="ke-edge-row" data-edge-id="${esc(e.id)}">
    <span class="ke-edge-text">${dir} ${esc(t)} <span class="ke-edge-weight-display">[${esc(w)}]</span> ${dir} <strong>${esc(otherLabel)}</strong></span>
    <button class="btn-ghost ke-edge-edit-btn"            type="button" title="Edit" aria-label="Edit link">${msIcon('edit')}</button>
    <button class="btn-ghost ke-danger ke-edge-del-btn"   type="button" title="Delete" aria-label="Delete link">${msIcon('delete')}</button>
  </div>`;
}

function keGraphAddEdgeFormHTML() {
  return `<details class="ke-add-edge">
    <summary>+ Add edge from this node</summary>
    <div class="ke-add-edge-form">
      <input class="ke-ae-target" type="text" placeholder="Target node label" list="ke-node-labels-dl" autocomplete="off">
      <input class="ke-ae-type"   type="text" placeholder="Relationship type" list="ke-edge-types-dl"  autocomplete="off">
      <label>Weight
        <input class="ke-ae-weight" type="range" min="0" max="1" step="0.05" value="0.5">
        <span class="ke-edge-weight-display ke-ae-w-disp">0.50</span>
      </label>
      <div class="ke-actions">
        <button class="btn-send ke-ae-create" type="button">Add edge</button>
      </div>
    </div>
  </details>`;
}

// Wire up the edge add/edit/delete affordances rendered by the two
// helpers above. `onChange` is called after any successful mutation so
// the caller can re-fetch and re-render.
function keGraphAttachEdgesUI(container, ownerId, sg, onChange) {
  const ae = container.querySelector('.ke-add-edge');
  if (ae) {
    const wInput = ae.querySelector('.ke-ae-weight');
    const wDisp  = ae.querySelector('.ke-ae-w-disp');
    wInput?.addEventListener('input', () => { wDisp.textContent = (+wInput.value).toFixed(2); });
    ae.querySelector('.ke-ae-create')?.addEventListener('click', async () => {
      const targetLabel = ae.querySelector('.ke-ae-target').value;
      const type        = ae.querySelector('.ke-ae-type').value.trim();
      const weight      = parseFloat(ae.querySelector('.ke-ae-weight').value);
      const resolved    = keResolveNodeLabel(targetLabel);
      if (resolved.missing)      { alert('No node with that label is loaded. Try refreshing.'); return; }
      if (resolved.id === ownerId) { alert('Pick a different target — self-edges aren\'t allowed.'); return; }
      if (resolved.ambiguous && !confirm('Multiple nodes share that label. Use the first match?')) return;
      if (!type) { alert('Relationship type is required.'); return; }
      const r = await fetch('/api/entity/graph/edges', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromId: ownerId, toId: resolved.id, type, weight }),
      });
      if (!r.ok) { alert(`Add failed: ${(await r.json()).error ?? r.status}`); return; }
      onChange();
    });
  }
  container.querySelectorAll('.ke-edge-del-btn').forEach(btn => {
    btn.addEventListener('click', async () => {
      const row = btn.closest('.ke-edge-row');
      const eid = row?.dataset.edgeId;
      if (!eid) return;
      if (!confirm('Delete this edge? Auto-snapshot first.')) return;
      const r = await fetch(`/api/entity/graph/edges/${encodeURIComponent(eid)}`, { method: 'DELETE' });
      if (!r.ok) { alert(`Delete failed: ${(await r.json()).error ?? r.status}`); return; }
      onChange();
    });
  });
  container.querySelectorAll('.ke-edge-edit-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const row  = btn.closest('.ke-edge-row');
      const eid  = row?.dataset.edgeId;
      const edge = (sg.edges ?? []).find(e => e.id === eid);
      if (!row || !edge) return;
      const cur = {
        type:   edge.type ?? edge.customType ?? 'related',
        weight: typeof edge.weight === 'number' ? edge.weight : 0.5,
      };
      const ed = document.createElement('div');
      ed.className = 'ke-edge-edit';
      ed.dataset.edgeId = eid;
      ed.innerHTML = `
        <input class="ke-ee-type" type="text" value="${esc(cur.type)}" list="ke-edge-types-dl" autocomplete="off">
        <label>Weight
          <input class="ke-ee-weight" type="range" min="0" max="1" step="0.05" value="${cur.weight}">
          <span class="ke-edge-weight-display ke-ee-w-disp">${cur.weight.toFixed(2)}</span>
        </label>
        <div class="ke-actions">
          <button class="btn-send  ke-ee-save"   type="button">Save</button>
          <button class="btn-ghost ke-ee-cancel" type="button">Cancel</button>
        </div>`;
      row.replaceWith(ed);
      const wIn = ed.querySelector('.ke-ee-weight');
      const wDi = ed.querySelector('.ke-ee-w-disp');
      wIn.addEventListener('input', () => { wDi.textContent = (+wIn.value).toFixed(2); });
      ed.querySelector('.ke-ee-cancel').addEventListener('click', () => onChange());
      ed.querySelector('.ke-ee-save').addEventListener('click', async () => {
        const body = {
          type:   ed.querySelector('.ke-ee-type').value.trim(),
          weight: parseFloat(wIn.value),
        };
        if (!body.type) { alert('Type is required.'); return; }
        const r = await fetch(`/api/entity/graph/edges/${encodeURIComponent(eid)}`, {
          method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        if (!r.ok) { alert(`Save failed: ${(await r.json()).error ?? r.status}`); return; }
        onChange();
      });
    });
  });
}

// ── New-node form (toolbar) ─────────────────────────────────────────────
function keGraphToggleNewNodeForm(show) {
  const f = $('ke-new-node-form');
  if (!f) return;
  const willShow = show ?? f.classList.contains('hidden');
  f.classList.toggle('hidden', !willShow);
  if (willShow) {
    $('ke-nn-label').value = '';
    $('ke-nn-type').value  = '';
    $('ke-nn-desc').value  = '';
    $('ke-nn-label').focus();
  }
}

async function keGraphCreateNewNode() {
  const label       = $('ke-nn-label').value.trim();
  const type        = $('ke-nn-type').value.trim();
  const description = $('ke-nn-desc').value.trim();
  if (!label) { alert('Label is required.'); $('ke-nn-label').focus(); return; }
  const body = { label };
  if (type)        body.type        = type;
  if (description) body.description = description;
  const r = await fetch('/api/entity/graph/nodes', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!r.ok) { alert(`Create failed: ${(await r.json()).error ?? r.status}`); return; }
  const created = await r.json().catch(() => ({}));
  const newId   = created?.node?.id ?? created?.id;
  keGraphToggleNewNodeForm(false);
  if (_keGraphView === 'map') {
    await keLoadGraphMap();
    if (newId) {
      const node = keGraphMapInstance().getNode(newId);
      if (node) {
        // Open popover anchored to the new node's screen position.
        const { x: sx, y: sy } = keGraphMapInstance().screenOf(node);
        keGraphOpenPopover(node, sx, sy);
      }
    }
  } else {
    await keLoadGraphNodes();
    if (newId) keOpenGraphNode(newId);
  }
}

// ── Inline editor popover ───────────────────────────────────────────────
let _kePopoverNodeId = null;
let _kePopoverDragged = false;

// On phones the node-edit popover is a fixed bottom sheet (CSS
// .ke-graph-popover-sheet) — coordinate positioning next to the tapped
// node is meaningless on a 390px screen and ran offscreen (reported).
function popoverAsSheet() { return window.innerWidth <= 767; }

function keGraphClosePopover() {
  const pop = $('ke-graph-popover');
  if (pop) pop.classList.add('hidden');
  _kePopoverNodeId  = null;
  _kePopoverDragged = false;
}

// Drag the popover by its header so the user can move it out from
// behind itself when it covers something they want to click.
function keGraphInitPopoverDrag(pop) {
  const head = pop.querySelector('.ke-graph-popover-head');
  if (!head) return;
  head.addEventListener('mousedown', e => {
    if (popoverAsSheet()) return;    // sheets don't drag
    // Don't start a drag from the ✕ button.
    if (e.target.closest('.ke-graph-popover-close')) return;
    e.preventDefault();
    const map  = $('ke-graph-map').getBoundingClientRect();
    const popR = pop.getBoundingClientRect();
    const offX = e.clientX - popR.left;
    const offY = e.clientY - popR.top;
    head.style.cursor = 'grabbing';
    const onMove = ev => {
      const mr = $('ke-graph-map').getBoundingClientRect();
      let x = ev.clientX - mr.left - offX;
      let y = ev.clientY - mr.top  - offY;
      x = Math.max(6, Math.min(x, mr.width  - pop.offsetWidth  - 6));
      y = Math.max(6, Math.min(y, mr.height - pop.offsetHeight - 6));
      pop.style.left = `${x}px`;
      pop.style.top  = `${y}px`;
      _kePopoverDragged = true;
    };
    const onUp = () => {
      head.style.cursor = '';
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
}

function keGraphPositionPopover(pop, clientX, clientY) {
  if (popoverAsSheet()) {
    pop.classList.add('ke-graph-popover-sheet');
    pop.style.left = ''; pop.style.top = '';
    return;
  }
  pop.classList.remove('ke-graph-popover-sheet');
  const map = $('ke-graph-map');
  const r   = map.getBoundingClientRect();
  pop.style.left = `${(clientX - r.left) + 14}px`;
  pop.style.top  = `${(clientY - r.top)  + 14}px`;
  // Clamp on next frame once the popover has been laid out.
  requestAnimationFrame(() => {
    const pr = pop.getBoundingClientRect();
    let nx = pr.left - r.left, ny = pr.top - r.top;
    if (pr.right  > r.right  - 6) nx = r.width  - pr.width  - 10;
    if (pr.bottom > r.bottom - 6) ny = r.height - pr.height - 10;
    pop.style.left = `${Math.max(6, nx)}px`;
    pop.style.top  = `${Math.max(6, ny)}px`;
  });
}

async function keGraphOpenPopover(node, clientX, clientY) {
  const pop = $('ke-graph-popover');
  // Reset the dragged flag when opening on a different node — but
  // preserve the user's manual position when re-rendering the same one
  // (e.g. after Save reloads the popover).
  const sameNode = (_kePopoverNodeId === node.id);
  if (!sameNode) _kePopoverDragged = false;
  _kePopoverNodeId = node.id;
  pop.innerHTML = '<p class="logs-loading">Loading…</p>';
  pop.classList.remove('hidden');
  if (!_kePopoverDragged) keGraphPositionPopover(pop, clientX, clientY);
  try {
    const res = await fetch(`/api/entity/graph/nodes/${encodeURIComponent(node.id)}/subgraph?depth=1`);
    if (!res.ok) throw new Error(await keReadServerError(res));
    const sg   = await res.json();
    const self = (sg.nodes ?? []).find(n => n.id === node.id) ?? node;
    const edgesHtml = (sg.edges ?? []).map(e => keGraphEdgeRowHTML(node.id, e, sg)).join('');
    // Audience dropdown — "just us" plus every Village circle (shared with the
    // memory editor). A node is private by default; this is the deliberate
    // widen/tighten surface for the human (the Familiar has the same control via
    // update_graph_node). Village unreachable → ward-private only; harmless.
    let audCats = [];
    try { audCats = (await vlFetch())?.categories ?? []; } catch { /* keep ward-private only */ }
    const audOptions = keAudienceOptionsHTML(self.audience, audCats);
    pop.innerHTML = `
      <div class="ke-graph-popover-head">
        <h3>${esc(self.label ?? node.id)}</h3>
        <button class="ke-graph-popover-close" type="button" aria-label="Close" id="ke-pop-close">✕</button>
      </div>
      <div class="field"><label for="ke-pop-label">Label</label><input id="ke-pop-label" type="text" value="${esc(self.label ?? '')}"></div>
      <div class="field"><label for="ke-pop-type">Type</label><input  id="ke-pop-type"  type="text" value="${esc(self.type  ?? '')}" list="ke-node-types-dl"></div>
      <div class="field"><label for="ke-pop-desc">Description</label><textarea id="ke-pop-desc" rows="3">${esc(self.description ?? '')}</textarea></div>
      <div class="field"><label for="ke-pop-audience">Audience <span class="field-hint">(where this may surface)</span></label><select id="ke-pop-audience">${audOptions}</select></div>
      <div class="ke-actions">
        <button id="ke-pop-save"   class="btn-send"  type="button">Save</button>
        <button id="ke-pop-delete" class="btn-ghost ke-danger" type="button">Delete node</button>
      </div>
      <h4 class="ke-subhead">Edges (${(sg.edges ?? []).length})</h4>
      <div class="ke-edges">${edgesHtml || '<p class="logs-empty">No edges.</p>'}</div>
      ${keGraphAddEdgeFormHTML()}`;

    keUpdateNodeTypes([self, ...(sg.nodes ?? [])]);
    keUpdateEdgeTypes(sg.edges ?? []);
    keGraphInitPopoverDrag(pop);

    pop.querySelector('#ke-pop-close').addEventListener('click', keGraphClosePopover);

    pop.querySelector('#ke-pop-save').addEventListener('click', async () => {
      const body = {
        label:       $('ke-pop-label').value,
        type:        $('ke-pop-type').value,
        description: $('ke-pop-desc').value,
        audience:    $('ke-pop-audience')?.value || 'ward-private',
      };
      const r = await fetch(`/api/entity/graph/nodes/${encodeURIComponent(node.id)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (!r.ok) { alert(`Save failed: ${(await r.json()).error ?? r.status}`); return; }
      Object.assign(node, body);
      keGraphMapInstance().refresh();   // type may have changed → recolour + legend
      keGraphOpenPopover(node, clientX, clientY);
    });

    pop.querySelector('#ke-pop-delete').addEventListener('click', async () => {
      if (!confirm('Delete this node and ALL its edges? An auto-snapshot is taken first.')) return;
      const r = await fetch(`/api/entity/graph/nodes/${encodeURIComponent(node.id)}`, { method: 'DELETE' });
      if (!r.ok) { alert(`Delete failed: ${(await r.json()).error ?? r.status}`); return; }
      keGraphClosePopover();
      await keLoadGraphMap();   // refetch so the canvas drops the node + its edges
    });

    // Add / edit / delete edges share the same handler; on success we
    // both update the in-memory map (so the canvas redraws right) and
    // re-open the popover so its edge list refreshes.
    keGraphAttachEdgesUI(pop, node.id, sg, async () => {
      // Re-fetch the full graph so newly-added or removed edges show up
      // on the canvas. Old positions are preserved for nodes that still
      // exist, so the layout doesn't snap.
      const startId = node.id;
      await keLoadGraphMap();
      // The await can take a while on a big graph; if the user clicked
      // a different node in the meantime, don't yank their popover back.
      if (_kePopoverNodeId !== startId) return;
      const refreshed = keGraphMapInstance().getNode(startId);
      keGraphOpenPopover(refreshed ?? node, clientX, clientY);
    });
  } catch (err) {
    pop.innerHTML = `<p class="logs-error">⚠ ${esc(err.message || String(err))}</p>
      <div class="ke-actions"><button class="btn-ghost" type="button" id="ke-pop-close">Close</button></div>`;
    pop.querySelector('#ke-pop-close').addEventListener('click', keGraphClosePopover);
  }
}

// ── Identity tab ────────────────────────────────────────────────────────
async function keLoadIdentity() {
  const list = $('ke-id-list');
  list.innerHTML = '<p class="logs-loading">Loading…</p>';
  try {
    const res = await fetch('/api/entity/identity');
    if (!res.ok) throw new Error(await keReadServerError(res));
    const data = await res.json();
    list.innerHTML = '';
    let any = false;
    for (const category of ['self', 'ward', 'relationship', 'custom']) {
      const files = data[category] ?? [];
      const isWard = category === 'ward';
      if (!files.length && !isWard) continue;
      const header = document.createElement('div');
      header.className = 'ke-row-header';
      header.textContent = category;
      list.appendChild(header);
      for (const f of files) {
        any = true;
        const row = document.createElement('div');
        row.className = 'ke-row';
        row.innerHTML = `
          <div class="ke-row-title">${esc(f.filename)}</div>
          <div class="ke-row-sub">${esc((f.content ?? '').slice(0, 100).replace(/\n/g, ' '))}</div>`;
        row.addEventListener('click', () => keOpenIdentity(category, f));
        list.appendChild(row);
      }
      if (isWard) {
        // Remember settings live in their own tab now; this row is a cross-link
        // kept for discoverability from the ward's identity section.
        any = true;
        const rmRow = document.createElement('div');
        rmRow.className = 'ke-row ke-row-settings';
        rmRow.innerHTML = `
          <div class="ke-row-title">Remember settings</div>
          <div class="ke-row-sub">Memory storage policy per category → Remember tab</div>`;
        rmRow.addEventListener('click', () => keSwitchTab('remember'));
        list.appendChild(rmRow);
      }
    }
    if (!any) list.innerHTML = '<p class="logs-empty">No identity files yet.</p>';
  } catch (err) { list.innerHTML = keError(err, 'Failed to load identity.'); }
}

function keOpenIdentity(category, file) {
  // Parse markdown sections (## heading lines)
  const text = file.content ?? '';
  const lines = text.split('\n');
  const sections = [];
  let current = { heading: '(top)', body: [] };
  for (const line of lines) {
    const m = line.match(/^#{1,6}\s+(.+?)\s*$/);
    if (m) { sections.push(current); current = { heading: m[1].trim(), body: [] }; }
    else current.body.push(line);
  }
  sections.push(current);
  const det = $('ke-id-detail');
  const sectionsHtml = sections.map((s) => {
    const isTop = s.heading === '(top)';
    // A (top) block with no body is just the artifact of a file that opens on a
    // heading — nothing to show or edit there.
    if (isTop && !s.body.join('\n').trim()) return '';
    return `
    <div class="ke-section">
      <div class="ke-section-head">${esc(s.heading)}</div>
      <textarea class="ke-textarea ke-id-section" rows="6" data-section="${esc(s.heading)}">${esc(s.body.join('\n').trim())}</textarea>
      <div class="ke-actions">
        <button class="btn-send ke-id-save" data-section="${esc(s.heading)}" ${isTop ? 'disabled title="Top-of-file content has no heading to target — use “Edit whole file” below."' : ''}>Save section</button>
        ${isTop ? '' : `<button class="btn-ghost ke-danger ke-id-del" data-section="${esc(s.heading)}">Delete section</button>`}
      </div>
    </div>`;
  }).join('');
  det.innerHTML = `
    <div class="ke-detail-header"><h3>${esc(category)} / ${esc(file.filename)}</h3></div>
    <p class="field-hint">Each section maps to a markdown heading — “Save section” rewrites just that heading’s body, “Delete section” removes it. For the intro (heading-less) content, or a bigger restructure, use “Edit whole file”. Every save auto-snapshots first.</p>
    ${sectionsHtml}
    <div class="ke-section ke-id-wholefile">
      <div class="ke-section-head">Edit whole file</div>
      <textarea class="ke-textarea ke-id-full" rows="16">${esc(text)}</textarea>
      <div class="ke-actions">
        <button class="btn-send ke-id-save-full">Save whole file</button>
      </div>
    </div>`;

  const idUrl = `/api/entity/identity/${encodeURIComponent(category)}/${encodeURIComponent(file.filename)}`;

  // Per-section save (rewrite one heading's body).
  det.querySelectorAll('.ke-id-save').forEach(btn => {
    btn.addEventListener('click', async () => {
      const sec = btn.dataset.section;
      const ta  = det.querySelector(`textarea.ke-id-section[data-section="${sec.replace(/"/g, '\\"')}"]`);
      const r = await fetch(`${idUrl}/sections/${encodeURIComponent(sec)}`,
        { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: ta.value }) });
      if (!r.ok) { alert(`Save failed: ${(await r.json().catch(() => ({}))).error ?? r.status}`); return; }
      keLoadIdentity(); keReopenIdentity(category, file.filename);
    });
  });

  // Per-section delete.
  det.querySelectorAll('.ke-id-del').forEach(btn => {
    btn.addEventListener('click', async () => {
      const sec = btn.dataset.section;
      if (!confirm(`Delete the “${sec}” section from ${file.filename}? A snapshot is taken first, so it’s recoverable.`)) return;
      const r = await fetch(`${idUrl}/sections/${encodeURIComponent(sec)}`, { method: 'DELETE' });
      if (!r.ok) { alert(`Delete failed: ${(await r.json().catch(() => ({}))).error ?? r.status}`); return; }
      keLoadIdentity(); keReopenIdentity(category, file.filename);
    });
  });

  // Whole-file save (reaches top content + lets sections be dropped).
  det.querySelector('.ke-id-save-full')?.addEventListener('click', async () => {
    const ta = det.querySelector('textarea.ke-id-full');
    const r = await fetch(idUrl, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: ta.value }) });
    if (!r.ok) { alert(`Save failed: ${(await r.json().catch(() => ({}))).error ?? r.status}`); return; }
    keLoadIdentity(); keReopenIdentity(category, file.filename);
  });
}

// Re-open the detail pane with freshly-fetched content after a save/delete, so
// the parsed sections and the whole-file textarea reflect what's now stored.
async function keReopenIdentity(category, filename) {
  try {
    const res = await fetch('/api/entity/identity');
    if (!res.ok) return;
    const data = await res.json();
    const file = (data[category] ?? []).find(f => f.filename === filename);
    if (file) keOpenIdentity(category, file);
    else $('ke-id-detail').innerHTML = '';
  } catch { /* leave the pane as-is on a transient read error */ }
}

// ── Trackers tab (ward-facing management) ────────────────────────────────────
async function keLoadTrackers() {
  const list = $('ke-trk-list');
  list.innerHTML = '<p class="logs-loading">Loading…</p>';
  const showArchived = $('ke-trk-show-archived')?.checked;
  try {
    const res = await fetch('/api/trackers');
    if (!res.ok) throw new Error(await keReadServerError(res));
    const data = await res.json();
    let trackers = Array.isArray(data.trackers) ? data.trackers : [];
    if (!showArchived) trackers = trackers.filter(t => !t.archived);
    $('ke-trk-count').textContent = `${trackers.length} tracker${trackers.length === 1 ? '' : 's'}`;
    list.innerHTML = '';
    if (!trackers.length) { list.innerHTML = '<p class="logs-empty">No trackers yet.</p>'; return; }
    for (const t of trackers) {
      const row = document.createElement('div');
      row.className = 'ke-row' + (t.archived ? ' ke-row-settings' : '');
      row.innerHTML = `
        <div class="ke-row-title">${esc(t.label)}${t.archived ? ' <span class="vl-count">archived</span>' : ''}${t.sensitive ? ' 🔒' : ''}</div>
        <div class="ke-row-sub">${esc(t.archetype)}${Array.isArray(t.fields) && t.fields.length ? ' — ' + esc(t.fields.join(', ')) : ''}</div>`;
      row.addEventListener('click', () => keOpenTracker(t));
      list.appendChild(row);
    }
  } catch (err) { list.innerHTML = keError(err, 'Failed to load trackers.'); }
}

// ── Create from template ──────────────────────────────────────────────────────
function keToggleTrackerTemplates() {
  const box = $('ke-trk-templates');
  if (!box) return;
  if (box.hidden) { box.hidden = false; keLoadTrackerTemplates(); }
  else { box.hidden = true; box.innerHTML = ''; }
}

async function keLoadTrackerTemplates() {
  const box = $('ke-trk-templates');
  if (!box) return;
  box.innerHTML = '<p class="logs-loading">Loading templates…</p>';
  try {
    const res = await fetch('/api/tracker-templates');
    if (!res.ok) throw new Error(await keReadServerError(res));
    const data = await res.json();
    const tpls = Array.isArray(data.templates) ? data.templates : [];
    if (!tpls.length) { box.innerHTML = '<p class="logs-empty">No templates available.</p>'; return; }
    // A calm grid of ready-made shapes. "Already added" ones stay visible but
    // can't be re-created (no silent second Mood) — the ward can still make a
    // bespoke one from scratch via the Familiar if they want a duplicate.
    box.innerHTML = `<p class="field-hint">Start a ledger from a ready-made shape. You can rename or delete it afterwards.</p>
      <div class="ke-trk-tpl-grid">${tpls.map(keTemplateCard).join('')}</div>`;
    box.querySelectorAll('.ke-trk-tpl-add').forEach(btn => {
      btn.addEventListener('click', () => keCreateFromTemplate(btn.dataset.tpl, btn));
    });
  } catch (err) { box.innerHTML = keError(err, 'Failed to load templates.'); }
}

const TRK_ARCHETYPE_BLURB = {
  gauge: 'upkeep that fades when neglected', series: 'dated entries over time',
  state: 'one current value', inventory: 'a list of items',
};

function keTemplateCard(tpl) {
  const fields = Array.isArray(tpl.schema) ? tpl.schema.map(f => f.name).filter(Boolean) : [];
  const blurb = TRK_ARCHETYPE_BLURB[tpl.archetype] ?? tpl.archetype;
  return `<div class="ke-trk-tpl-card">
    <div class="ke-trk-tpl-head">${esc(tpl.label)}${tpl.sensitive ? ' 🔒' : ''}</div>
    <div class="ke-trk-tpl-sub">${esc(blurb)}${fields.length ? ' · ' + esc(fields.join(', ')) : ''}</div>
    ${tpl.exists
      ? '<span class="vl-count ke-trk-tpl-have">already added</span>'
      : `<button class="btn-secondary ke-trk-tpl-add" data-tpl="${esc(tpl.id)}">Add ${esc(tpl.label)}</button>`}
  </div>`;
}

async function keCreateFromTemplate(templateId, btn) {
  if (!templateId) return;
  if (btn) btn.disabled = true;
  try {
    const r = await fetch('/api/trackers/from-template',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ template_id: templateId }) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok || data.ok === false) { alert(`Couldn’t add it: ${data.error ?? r.status}`); if (btn) btn.disabled = false; return; }
    // Refresh the list, re-render the picker (the new one now reads "already
    // added"), and open the tracker we just made so its add-entry form is ready.
    await keLoadTrackers();
    keLoadTrackerTemplates();
  } catch (err) { alert(`Couldn’t add it: ${err?.message ?? err}`); if (btn) btn.disabled = false; }
}

async function keOpenTracker(t) {
  const det = $('ke-trk-detail');
  det.innerHTML = '<p class="logs-loading">Loading…</p>';
  let read = {};
  try {
    const res = await fetch(`/api/trackers/${encodeURIComponent(t.id)}`);
    if (res.ok) read = await res.json();
  } catch { /* still show the controls even if the read fails */ }
  const schema = Array.isArray(read.schema) ? read.schema : [];
  const canAddEntry = !t.archived && t.archetype !== 'gauge' && schema.length > 0;
  const summaryOpts = { canUse: !t.archived && t.archetype === 'inventory' };
  det.innerHTML = `
    <div class="ke-detail-header"><h3>${esc(t.label)} <span class="vl-count">${esc(t.archetype)}</span>${t.sensitive ? ' 🔒' : ''}</h3></div>
    <div class="ke-trk-summary">${keTrackerSummary(read, summaryOpts)}</div>
    ${t.archetype === 'series' ? `<div class="ke-trk-spark">${keTrackerSparkline(read)}</div>` : ''}
    ${canAddEntry ? keTrackerEntryForm(schema) : ''}
    <div class="ke-actions">
      ${t.archetype === 'gauge' && !t.archived ? '<button class="btn-primary ke-trk-refill">I just did this — refill</button>' : ''}
      <button class="btn-secondary ke-trk-archive">${t.archived ? 'Un-archive' : 'Archive'}</button>
      <button class="btn-ghost ke-danger ke-trk-delete">Delete tracker</button>
    </div>`;
  // Re-render the summary + sparkline from a fresh read (shared by refill + add-entry).
  const refreshFromRead = (r) => {
    if (!r) return;
    det.querySelector('.ke-trk-summary').innerHTML = keTrackerSummary(r, summaryOpts);
    const spark = det.querySelector('.ke-trk-spark');
    if (spark) spark.innerHTML = keTrackerSparkline(r);
  };
  if (canAddEntry) keWireTrackerEntryForm(det, t, schema, refreshFromRead);
  // "Used up" on an inventory item (delegated: the list re-renders on refresh).
  det.querySelector('.ke-trk-summary').addEventListener('click', async (e) => {
    const btn = e.target.closest('.ke-trk-used');
    if (!btn) return;
    btn.disabled = true;
    try {
      const r = await fetch(`/api/trackers/${encodeURIComponent(t.id)}/items/use`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: btn.dataset.item }) });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data.ok === false) { alert(`Couldn’t take it off: ${data.error ?? r.status}`); btn.disabled = false; return; }
      refreshFromRead(data.read);
    } catch (err) { alert(`Couldn’t take it off: ${err?.message ?? err}`); btn.disabled = false; }
  });
  det.querySelector('.ke-trk-refill')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget; btn.disabled = true;
    try {
      const r = await fetch(`/api/trackers/${encodeURIComponent(t.id)}/entries`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ payload: {} }) });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data.ok === false) { alert(`Refill failed: ${data.error ?? r.status}`); btn.disabled = false; return; }
      // Update the meter in place from the fresh read.
      if (data.read) refreshFromRead(data.read);
      btn.disabled = false;
    } catch (err) { alert(`Refill failed: ${err?.message ?? err}`); btn.disabled = false; }
  });
  det.querySelector('.ke-trk-archive').addEventListener('click', async () => {
    const r = await fetch(`/api/trackers/${encodeURIComponent(t.id)}/archive`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ archived: !t.archived }) });
    if (!r.ok) { alert(`Failed: ${(await r.json().catch(() => ({}))).error ?? r.status}`); return; }
    keLoadTrackers(); det.innerHTML = '<p class="logs-empty">Pick a tracker to see where it stands.</p>';
  });
  det.querySelector('.ke-trk-delete').addEventListener('click', async () => {
    if (!confirm(`Delete “${t.label}” and every entry it holds? This can’t be undone.`)) return;
    const r = await fetch(`/api/trackers/${encodeURIComponent(t.id)}`, { method: 'DELETE' });
    if (!r.ok) { alert(`Delete failed: ${(await r.json().catch(() => ({}))).error ?? r.status}`); return; }
    keLoadTrackers(); det.innerHTML = '<p class="logs-empty">Pick a tracker to see where it stands.</p>';
  });
}

function keTrackerSummary(read, { canUse = false } = {}) {
  if (!read || read.ok === false) return '<p class="logs-empty">Couldn’t read its current state.</p>';
  const arch = read.archetype;
  if (arch === 'gauge') {
    const lvl  = Number.isFinite(read.level) ? Math.max(0, Math.min(1, read.level)) : 0;
    const band = String(read.band ?? '—');
    const since = Number.isFinite(read.hours_since) ? ` · ${Math.round(read.hours_since)}h since last` : '';
    // A calm fill meter (not alarmist): the bar drains as the gauge does; band
    // names the state. Level is pure-derived server-side — never model-set.
    return `<div class="gauge-meter gauge-band-${esc(band)}" role="img" aria-label="${esc(band)}, ${Math.round(lvl * 100)}% full">`
      + `<div class="gauge-fill" style="width:${Math.round(lvl * 100)}%"></div></div>`
      + `<p>Band: <strong>${esc(band)}</strong>${since}</p>`;
  }
  if (arch === 'state') return `<p>${read.current ? esc(Object.entries(read.current).map(([k, v]) => `${k}: ${v}`).join(', ')) : 'nothing recorded yet'}</p>`;
  if (arch === 'inventory') {
    const items = Array.isArray(read.items) ? read.items : [];
    if (!items.length) return '<p class="logs-empty">empty</p>';
    // Each item with what's logged about it, and a "Used up" button that takes
    // it off the list (the same path the Familiar's tracker_remove_item uses).
    const qtyText = (q) => (q && typeof q === 'object' && 'value' in q) ? `${q.value}${q.unit ? ` ${q.unit}` : ''}` : String(q);
    const li = (i) => {
      const name = String(i.name ?? '');
      const bits = [];
      if (i.qty !== undefined) bits.push(qtyText(i.qty));
      if (i.expires) bits.push(`use by ${String(i.expires).replace(/T00:00:00$/, '')}`);
      const used = canUse
        ? ` <button type="button" class="btn-ghost ke-trk-used" data-item="${esc(name)}" aria-label="Mark ${esc(name)} as used up">Used up</button>`
        : '';
      return `<li><span>${esc(name)}${bits.length ? ` <span class="field-hint">${esc(bits.join(' · '))}</span>` : ''}</span>${used}</li>`;
    };
    return `<ul class="ke-trk-items">${items.map(li).join('')}</ul>`;
  }
  const entries = Array.isArray(read.entries) ? read.entries : [];
  return `<p>${entries.length} recent ${entries.length === 1 ? 'entry' : 'entries'}.</p>`;
}

// ── Series sparkline ──────────────────────────────────────────────────────────
// Pick the field worth plotting: the first number/scale field (its value), else
// the first enum (mapped to its position in `values`, so a mood run reads as a
// shape), else a per-day count of entries. Pure derivation from the read — the
// exact numbers already came from code server-side; we only draw them.
function keSparklineSeries(read) {
  const schema = Array.isArray(read?.schema) ? read.schema : [];
  const entries = (Array.isArray(read?.entries) ? read.entries : [])
    .filter(e => e && e.ts).slice(-40);   // oldest→newest already; cap the width
  if (entries.length < 2) return null;

  const numField = schema.find(f => f.type === 'number' || f.type === 'scale');
  if (numField) {
    const pts = entries.map(e => Number(e[numField.name])).filter(Number.isFinite);
    if (pts.length >= 2) return { pts, label: numField.name, kind: 'value' };
  }
  const enumField = schema.find(f => f.type === 'enum' && Array.isArray(f.values) && f.values.length > 1);
  if (enumField) {
    const vals = enumField.values;
    const pts = entries.map(e => vals.indexOf(e[enumField.name])).filter(i => i >= 0);
    if (pts.length >= 2) return { pts, label: enumField.name, kind: 'enum', vals };
  }
  // Fallback: entries-per-local-day (a rhythm of how often it's logged).
  const byDay = new Map();
  for (const e of entries) { const d = String(e.ts).slice(0, 10); byDay.set(d, (byDay.get(d) ?? 0) + 1); }
  const pts = [...byDay.values()];
  return pts.length >= 2 ? { pts, label: 'entries/day', kind: 'count' } : null;
}

function keTrackerSparkline(read) {
  const s = keSparklineSeries(read);
  if (!s) return '<p class="logs-empty ke-trk-spark-empty">Not enough entries to chart yet.</p>';
  const W = 240, H = 40, PAD = 3;
  const min = Math.min(...s.pts), max = Math.max(...s.pts);
  const span = max - min || 1;
  const n = s.pts.length;
  const x = (i) => PAD + (n === 1 ? 0 : (i * (W - 2 * PAD)) / (n - 1));
  const y = (v) => H - PAD - ((v - min) / span) * (H - 2 * PAD);
  const line = s.pts.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ');
  const last = s.pts[n - 1];
  const lastTxt = s.kind === 'enum' ? (s.vals[last] ?? '—') : String(last);
  const range = s.kind === 'enum'
    ? `${esc(s.vals[Math.round(min)] ?? '')}→${esc(s.vals[Math.round(max)] ?? '')}`
    : `${min}–${max}`;
  const aria = `${s.label}: ${n} points, latest ${lastTxt}, range ${range}`;
  return `<svg class="ke-spark" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(aria)}" preserveAspectRatio="none">`
    + `<path d="${line}" fill="none" class="ke-spark-line" vector-effect="non-scaling-stroke" />`
    + `<circle cx="${x(n - 1).toFixed(1)}" cy="${y(last).toFixed(1)}" r="2.5" class="ke-spark-dot" /></svg>`
    + `<div class="ke-spark-cap">${esc(s.label)} · latest <strong>${esc(lastTxt)}</strong></div>`;
}

// ── Per-schema add-entry form ─────────────────────────────────────────────────
// One input per schema field, matched to its type. The payload built here is
// exactly what Unruh's validate_entry expects; a bad value comes back as its
// structured refusal (missing/errors), shown inline — never stored wrong.
function keTrackerEntryForm(schema) {
  const rows = schema.map(keFieldRow).join('');
  return `<form class="ke-trk-entry" novalidate>
    <div class="ke-trk-entry-head">Log an entry</div>
    ${rows}
    <div class="ke-trk-entry-actions">
      <button type="submit" class="btn-primary">Add entry</button>
      <span class="ke-trk-entry-msg" aria-live="polite"></span>
    </div>
  </form>`;
}

function keFieldRow(spec) {
  const name = String(spec.name ?? '');
  const req = spec.required ? ' <span class="ke-req" title="required">*</span>' : '';
  const id = `ke-trk-f-${name.replace(/[^a-z0-9]+/gi, '-')}`;
  let input;
  switch (spec.type) {
    case 'enum': {
      const opts = ['<option value="">—</option>']
        .concat((spec.values ?? []).map(v => `<option value="${esc(v)}">${esc(v)}</option>`));
      input = `<select id="${id}" data-field="${esc(name)}" data-type="enum">${opts.join('')}</select>`;
      break;
    }
    case 'boolean':
      input = `<input type="checkbox" id="${id}" data-field="${esc(name)}" data-type="boolean">`;
      break;
    case 'number': case 'scale': {
      const mn = Number.isFinite(spec.min) ? ` min="${spec.min}"` : '';
      const mx = Number.isFinite(spec.max) ? ` max="${spec.max}"` : '';
      const step = spec.type === 'scale' ? ' step="1"' : ' step="any"';
      input = `<input type="number" id="${id}" data-field="${esc(name)}" data-type="${spec.type}"${mn}${mx}${step}>`;
      break;
    }
    case 'quantity':
      input = `<span class="ke-trk-qty"><input type="number" id="${id}" data-field="${esc(name)}" data-type="quantity" step="any" placeholder="amount">`
        + `<input type="text" data-unit-for="${esc(name)}" placeholder="unit" class="ke-trk-qty-unit"></span>`;
      break;
    case 'date':
      // Local-naive: a datetime-local value is already YYYY-MM-DDTHH:MM with no
      // offset — pass it straight through (never toISOString; the UI rule).
      input = `<input type="datetime-local" id="${id}" data-field="${esc(name)}" data-type="date">`;
      break;
    case 'text[]':
      input = `<input type="text" id="${id}" data-field="${esc(name)}" data-type="text[]" placeholder="comma, separated">`;
      break;
    default:
      input = `<input type="text" id="${id}" data-field="${esc(name)}" data-type="text">`;
  }
  const cap = spec.type === 'scale' && Number.isFinite(spec.min) && Number.isFinite(spec.max)
    ? ` <span class="field-hint">(${spec.min}–${spec.max})</span>` : '';
  return `<label class="ke-trk-field" for="${id}"><span class="ke-trk-field-lbl">${esc(name)}${req}${cap}</span>${input}</label>`;
}

// Read the form into a validate_entry-shaped payload. Empty inputs are omitted
// (an unset optional field just isn't sent; a missing required one comes back as
// the server's structured "missing" refusal). Types are coerced in code.
function keBuildEntryPayload(form) {
  const payload = {};
  form.querySelectorAll('[data-field]').forEach(el => {
    const name = el.dataset.field, type = el.dataset.type;
    if (type === 'boolean') { if (el.checked) payload[name] = true; return; }
    const raw = (el.value ?? '').trim();
    if (!raw) return;
    if (type === 'number' || type === 'scale') { const n = Number(raw); if (Number.isFinite(n)) payload[name] = n; }
    else if (type === 'quantity') {
      const n = Number(raw); if (!Number.isFinite(n)) return;
      const unit = form.querySelector(`[data-unit-for="${CSS.escape(name)}"]`)?.value.trim();
      payload[name] = unit ? { value: n, unit } : { value: n };
    }
    else if (type === 'text[]') { const arr = raw.split(',').map(s => s.trim()).filter(Boolean); if (arr.length) payload[name] = arr; }
    else payload[name] = raw;   // enum / date (local-naive) / text
  });
  return payload;
}

function keWireTrackerEntryForm(det, t, schema, refreshFromRead) {
  const form = det.querySelector('.ke-trk-entry');
  if (!form) return;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const msg = form.querySelector('.ke-trk-entry-msg');
    const submit = form.querySelector('button[type="submit"]');
    const payload = keBuildEntryPayload(form);
    if (!Object.keys(payload).length) { msg.textContent = 'Fill in at least one field.'; msg.className = 'ke-trk-entry-msg ke-err'; return; }
    submit.disabled = true; msg.textContent = 'Saving…'; msg.className = 'ke-trk-entry-msg';
    try {
      const r = await fetch(`/api/trackers/${encodeURIComponent(t.id)}/entries`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ payload }) });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data.ok === false) {
        // Surface Unruh's structured refusal verbatim (missing/errors) so the ward
        // sees exactly why, not a generic failure.
        const why = [data.error, ...(data.missing ? [`missing: ${data.missing.join(', ')}`] : [])].filter(Boolean).join(' — ');
        msg.textContent = why || `Failed (${r.status}).`; msg.className = 'ke-trk-entry-msg ke-err';
        submit.disabled = false; return;
      }
      form.reset();
      msg.textContent = 'Logged ✓'; msg.className = 'ke-trk-entry-msg ke-ok';
      refreshFromRead(data.read);
      submit.disabled = false;
    } catch (err) { msg.textContent = err?.message ?? String(err); msg.className = 'ke-trk-entry-msg ke-err'; submit.disabled = false; }
  });
}

// ── Remember-consent map ─────────────────────────────────────────────────────
async function keOpenRememberMap() {
  const det = $('ke-remember-detail');
  det.innerHTML = '<p class="logs-loading">Loading remember settings…</p>';
  try {
    const res = await fetch('/api/entity/ward/remember');
    if (!res.ok) throw new Error(await keReadServerError(res));
    const data = await res.json();
    const map = data.map ?? {};
    const standing = data.standing ?? {};
    const categories = ['basics', 'emotional_content', 'health_info', 'relationships', 'whereabouts', 'views'];
    const labels = {
      basics: 'Basics (name, age, daily facts)',
      emotional_content: 'Emotional content (feelings, struggles)',
      health_info: 'Health information (meds, conditions)',
      relationships: 'Relationships (family, friends)',
      whereabouts: 'Whereabouts (location, travel)',
      views: 'Views (opinions, tastes)',
    };
    function selFor(cat) {
      const v = map[cat];
      const opts = [
        `<option value="true"  ${v === true   ? 'selected' : ''}>Store freely</option>`,
        `<option value="ask"   ${v === 'ask'  ? 'selected' : ''}>Ask first (consent_pending)</option>`,
        `<option value="false" ${v === false  ? 'selected' : ''}>Never store</option>`,
      ].join('');
      return `<select id="rm-${cat}" class="ke-select">${opts}</select>`;
    }
    // Standing consent only makes sense on an 'ask' category — the middle tier
    // that auto-keeps new facts for a window instead of checking each one.
    function standingFor(cat) {
      const active = standing[cat];
      const cur = (active && typeof active.until === 'number' && active.until > Date.now()) ? (active.window ?? '') : '';
      const until = cur ? new Date(active.until).toLocaleString() : '';
      const opts = [
        `<option value="" ${cur === '' ? 'selected' : ''}>Ask me each time</option>`,
        `<option value="6h"  ${cur === '6h'  ? 'selected' : ''}>Trust me for 6 hours</option>`,
        `<option value="24h" ${cur === '24h' ? 'selected' : ''}>Trust me for 24 hours</option>`,
        `<option value="7d"  ${cur === '7d'  ? 'selected' : ''}>Trust me for 7 days</option>`,
        `<option value="30d" ${cur === '30d' ? 'selected' : ''}>Trust me for 30 days</option>`,
      ].join('');
      const activeNote = cur ? `<span class="field-hint" style="margin-left:.5rem">trusted until ${esc(until)}</span>` : '';
      const hidden = map[cat] === 'ask' ? '' : ' style="display:none"';
      return `<div class="ke-standing-row"${hidden} data-cat="${cat}">
        <span class="field-hint">While I'm asking, standing consent:</span>
        <select id="rst-${cat}" class="ke-select">${opts}</select>${activeNote}</div>`;
    }
    const rows = categories.map(cat => `
      <div class="ke-meta-row">
        <label class="ke-meta-label" for="rm-${cat}">${esc(labels[cat])}</label>
        ${selFor(cat)}
      </div>
      ${standingFor(cat)}`).join('');
    det.innerHTML = `
      <div class="ke-detail-header"><h3>Ward · Remember settings</h3></div>
      <p class="field-hint">Controls how I handle information about <strong>my human themselves</strong>, per category.
        (For other people in the Village, set memory consent per-person in the Village editor.)
        "Store freely" means I remember it immediately.
        "Ask first" means I store it as pending and surface it for confirmation.
        "Never store" means I drop it silently — use with care.</p>
      <p class="field-hint">On an "Ask first" category you can also give me <strong>standing consent</strong> for a while —
        "trust my judgment for the next few hours/days". While that window is open I quietly keep new facts of that kind
        without checking each one with you, then go back to asking when it lapses. A gentler middle ground than flipping
        the whole category to "Store freely" forever.</p>
      ${rows}
      <div class="ke-actions">
        <button id="ke-rm-save" class="btn-send">Save</button>
      </div>`;
    // Show/hide each standing row live as its category select changes.
    for (const cat of categories) {
      det.querySelector(`#rm-${cat}`)?.addEventListener('change', (e) => {
        const row = det.querySelector(`.ke-standing-row[data-cat="${cat}"]`);
        if (row) row.style.display = e.target.value === 'ask' ? '' : 'none';
      });
    }
    $('ke-rm-save').addEventListener('click', async () => {
      const newMap = {};
      for (const cat of categories) {
        const raw = det.querySelector(`#rm-${cat}`)?.value;
        newMap[cat] = raw === 'true' ? true : raw === 'false' ? false : 'ask';
      }
      const r = await fetch('/api/entity/ward/remember', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ map: newMap }),
      });
      if (!r.ok) { alert(`Save failed: ${(await r.json()).error ?? r.status}`); return; }
      // Persist standing-consent windows for 'ask' categories only — the server
      // clears any lingering window on a category that isn't asking anyway. Skip
      // unchanged windows so re-saving the panel doesn't keep re-stamping the
      // expiry forward.
      for (const cat of categories) {
        if (newMap[cat] !== 'ask') continue;
        const win = det.querySelector(`#rst-${cat}`)?.value ?? '';
        const active = standing[cat];
        const cur = (active && active.until > Date.now()) ? (active.window ?? '') : '';
        if (win === cur) continue;
        await fetch('/api/entity/ward/remember/standing', {
          method: 'PUT', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ category: cat, window: win || null }),
        }).catch(() => {});
      }
      alert('Remember settings saved.');
      keOpenRememberMap();
    });
  } catch (err) { det.innerHTML = keError(err, 'Failed to load remember settings.'); }
}

// ── Snapshots tab ───────────────────────────────────────────────────────
// ── Opened for sharing (content-regate.js, ward decision 2026-12-05) ──
// Facts about my human the re-tag pass moved from strictly private to their
// sharing rules. They review them here, sensitive ones first: "Keep private"
// puts one back, "Fine" settles it. The Familiar's own turn only carries a
// count, so this is where the list lives.
let _keDisc = [];

function keSetDisclosureCount(n) {
  const el = $('ke-disc-count');
  if (!el) return;
  el.textContent = n ? String(n) : '';
  el.hidden = !n;
}

async function keRefreshDisclosureCount() {
  try {
    const res = await fetch('/api/disclosures');
    if (res.ok) keSetDisclosureCount((await res.json()).total ?? 0);
  } catch { /* the count is a hint; the tab still loads the list */ }
}

async function keLoadDisclosures() {
  const list = $('ke-disc-list');
  list.innerHTML = '<p class="logs-loading">Loading…</p>';
  try {
    const res = await fetch('/api/disclosures');
    if (!res.ok) throw new Error(await keReadServerError(res));
    _keDisc = (await res.json()).items ?? [];
    keRenderDisclosures();
  } catch (err) { list.innerHTML = keError(err, "Couldn't load the list."); }
}

function keRenderDisclosures() {
  const list = $('ke-disc-list');
  keSetDisclosureCount(_keDisc.length);
  const everyday = _keDisc.filter(i => !i.sensitive).length;
  const bulk = $('ke-disc-fine-everyday');
  if (bulk) {
    bulk.disabled = !everyday;
    bulk.textContent = everyday ? `Everyday ones are fine (${everyday})` : 'Everyday ones are fine';
  }
  if (!_keDisc.length) {
    list.innerHTML = '<p class="logs-empty">Nothing waiting. When your Familiar opens one of your facts to your sharing rules, it shows up here.</p>';
    return;
  }
  const q = ($('ke-disc-search')?.value ?? '').trim().toLowerCase();
  const shown = q ? _keDisc.filter(i => `${i.brief} ${i.topic} ${i.day ?? ''}`.toLowerCase().includes(q)) : _keDisc;
  if (!shown.length) { list.innerHTML = '<p class="logs-empty">Nothing matches that search.</p>'; return; }
  const row = (i) => `
    <div class="ke-row ke-disc-row" data-id="${esc(i.id)}">
      <div class="ke-disc-text">${esc(i.brief)}${i.brief.length >= 120 ? '…' : ''}</div>
      <div class="ke-row-sub"><span class="ke-badge ${i.sensitive ? 'ke-badge-tag-sensitive' : 'ke-badge-tag-open'}">${esc(i.topic)}</span>${i.day ? esc(i.day) : ''}</div>
      <div class="ke-actions">
        <button class="btn-secondary ke-disc-private" data-id="${esc(i.id)}">Keep private</button>
        <button class="btn-ghost ke-disc-fine" data-id="${esc(i.id)}">Fine</button>
        ${i.brief.length >= 120 ? `<button class="btn-ghost ke-disc-more" data-id="${esc(i.id)}">Show all of it</button>` : ''}
      </div>
    </div>`;
  const group = (title, items) => items.length
    ? `<div class="ke-row-header">${esc(title)} (${items.length})</div>${items.map(row).join('')}` : '';
  list.innerHTML = group('Sensitive topics', shown.filter(i => i.sensitive)) + group('Everyday', shown.filter(i => !i.sensitive));
}

async function keDisclosureAction(btn) {
  const id = btn.dataset.id;
  const rowEl = btn.closest('.ke-disc-row');
  if (btn.classList.contains('ke-disc-more')) {
    btn.disabled = true;
    try {
      const res = await fetch(`/api/entity/memories/by-id/${encodeURIComponent(id)}`);
      if (!res.ok) throw new Error(await keReadServerError(res));
      const m = await res.json();
      const text = m?.content ?? m?.memory?.content ?? m?.result?.content;
      if (typeof text === 'string' && text.trim()) { rowEl.querySelector('.ke-disc-text').textContent = text; btn.remove(); }
      else btn.textContent = "Couldn't find the rest";
    } catch (err) { btn.textContent = "Couldn't load it"; btn.disabled = false; }
    return;
  }
  const keep = btn.classList.contains('ke-disc-private');
  rowEl.querySelectorAll('button').forEach(b => { b.disabled = true; });
  try {
    const res = keep
      ? await fetch(`/api/disclosures/${encodeURIComponent(id)}/keep-private`, { method: 'POST' })
      : await fetch('/api/disclosures/fine', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [id] }) });
    if (!res.ok) throw new Error(await keReadServerError(res));
    _keDisc = _keDisc.filter(i => i.id !== id);
    keRenderDisclosures();
  } catch (err) {
    rowEl.querySelectorAll('button').forEach(b => { b.disabled = false; });
    alert(`${keep ? "Couldn't set that back to private" : "Couldn't save that"}: ${err.message}`);
  }
}

async function keDisclosuresEverydayFine() {
  const ids = _keDisc.filter(i => !i.sensitive).map(i => i.id);
  if (!ids.length) return;
  if (!confirm(`Mark all ${ids.length} everyday facts as fine? They stay open to your sharing rules; this only takes them off the list.`)) return;
  const bulk = $('ke-disc-fine-everyday');
  bulk.disabled = true;
  try {
    const res = await fetch('/api/disclosures/fine', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) });
    if (!res.ok) throw new Error(await keReadServerError(res));
    const done = new Set(ids);
    _keDisc = _keDisc.filter(i => !done.has(i.id));
  } catch (err) { alert(`Couldn't save that: ${err.message}`); }
  keRenderDisclosures();
}

async function keLoadSnapshots() {
  const list = $('ke-snap-list');
  list.innerHTML = '<p class="logs-loading">Loading…</p>';
  try {
    const res  = await fetch('/api/entity/snapshots');
    if (!res.ok) throw new Error(await keReadServerError(res));
    const data = await res.json();
    const snaps = data.snapshots ?? data ?? [];
    if (!snaps.length) { list.innerHTML = '<p class="logs-empty">No snapshots yet.</p>'; return; }
    list.innerHTML = '';
    for (const s of snaps) {
      const row = document.createElement('div');
      row.className = 'ke-row';
      row.innerHTML = `
        <div class="ke-row-title">${esc(s.id ?? s.snapshotId ?? 'snapshot')}</div>
        <div class="ke-row-sub">${esc(s.createdAt ?? s.date ?? '')}</div>
        <div class="ke-actions">
          <button class="btn-secondary ke-snap-restore" data-id="${esc(s.id ?? s.snapshotId)}">Restore</button>
        </div>`;
      list.appendChild(row);
    }
    list.querySelectorAll('.ke-snap-restore').forEach(btn => {
      btn.addEventListener('click', async () => {
        if (!confirm('Restore this snapshot? This will overwrite the CURRENT memory / identity / graph state with the snapshot contents.')) return;
        const r = await fetch(`/api/entity/snapshots/${encodeURIComponent(btn.dataset.id)}/restore`, { method: 'POST' });
        if (!r.ok) { alert(`Restore failed: ${(await r.json()).error ?? r.status}`); return; }
        alert('Snapshot restored.');
      });
    });
  } catch (err) { list.innerHTML = keError(err, 'Failed to load snapshots.'); }
}

async function keCreateSnapshot() {
  const r = await fetch('/api/entity/snapshots', { method: 'POST' });
  if (!r.ok) { alert(`Snapshot failed: ${(await r.json()).error ?? r.status}`); return; }
  keLoadSnapshots();
}

// ── Full holistic backup (everything, one encrypted file) ────────────────
async function fullBackupExport() {
  const pass = $('full-backup-pass').value;
  const out  = $('full-backup-result');
  const btn  = $('full-backup-export');
  if (!pass || pass.length < 4) { out.textContent = 'Choose a passphrase of at least 4 characters first.'; return; }
  out.textContent = 'Building your backup — snapshotting everything, this can take a moment…';
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/backup/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        passphrase: pass,
        includeLogs:  $('full-backup-logs')?.checked === true,
        includeMedia: $('full-backup-media')?.checked === true,
      }),
    });
    if (!res.ok) {
      let msg = 'backup failed';
      try { msg = (await res.json()).error || msg; } catch { /* non-JSON error */ }
      out.textContent = `Couldn't build the backup: ${msg}`;
      return;
    }
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') || '';
    const m = cd.match(/filename="?([^"]+)"?/);
    const name = m ? m[1] : 'familiar-backup.pfbackup';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    URL.revokeObjectURL(url);
    out.textContent = `Backup downloaded (${(blob.size / 1048576).toFixed(1)} MB). Keep it somewhere safe — and remember the passphrase; it can't be opened without it.`;
    $('full-backup-pass').value = '';
  } catch (err) {
    out.textContent = `Couldn't build the backup: ${err.message}`;
  } finally { if (btn) btn.disabled = false; }
}

async function fullBackupRestore() {
  const file = $('full-restore-file')?.files?.[0];
  const pass = $('full-restore-pass').value;
  const out  = $('full-restore-result');
  const btn  = $('full-restore-run');
  if (!file) { out.textContent = 'Choose a .pfbackup file first.'; return; }
  if (!pass) { out.textContent = 'Enter the passphrase the backup was made with.'; return; }
  if (!confirm('Restore will OVERWRITE the current Familiar (memory, tomes, settings) with this backup. A safety backup of the current state is made first. Continue?')) return;
  out.textContent = 'Restoring — validating, making a safety backup of the current state, then swapping everything in…';
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/backup/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Backup-Passphrase': pass },
      body: file,
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || d.ok === false) {
      out.textContent = `Restore did not complete: ${d.error || d.note || 'unknown error'}${d.preRestoreBackup ? ` — your prior state is safe in ${d.preRestoreBackup}.` : ''}`;
      return;
    }
    out.textContent = `Restored. ${d.note || ''} A safety backup of your previous state is at ${d.preRestoreBackup}.`;
    $('full-restore-pass').value = '';
  } catch (err) {
    out.textContent = `Restore failed: ${err.message}`;
  } finally { if (btn) btn.disabled = false; }
}

// ── Backup / restore (Pillar H) ──────────────────────────────────────────
async function keExportBackup() {
  const pass = $('ke-backup-pass').value;
  const out  = $('ke-backup-result');
  if (!pass || pass.length < 4) { out.textContent = 'Passphrase must be at least 4 characters.'; return; }
  out.textContent = 'Encrypting…';
  try {
    const r = await fetch('/api/entity/backup/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ passphrase: pass }),
    });
    const data = await r.json();
    if (!r.ok || !data.ok) throw new Error(data.error ?? r.status);
    out.innerHTML = `Backed up to <code>${esc(data.filePath)}</code> (${Math.round((data.sizeBytes ?? 0) / 1024)} KB). Keep this file and your passphrase safe.`;
    $('ke-backup-pass').value = '';
  } catch (err) { out.textContent = `Backup failed: ${err.message}`; }
}

async function keRestoreBackup() {
  const filePath = $('ke-backup-path').value.trim();
  const pass     = $('ke-backup-restore-pass').value;
  const out      = $('ke-backup-result');
  if (!filePath) { out.textContent = 'Enter the backup file path to restore from.'; return; }
  if (!pass)     { out.textContent = 'Enter the passphrase for the backup.'; return; }
  if (!confirm('Restore from this backup? This OVERWRITES the current memory / identity / graph state entirely.')) return;
  out.textContent = 'Restoring…';
  try {
    const r = await fetch('/api/entity/backup/restore', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filePath, passphrase: pass }),
    });
    const data = await r.json();
    if (!r.ok || !data.ok) throw new Error(data.error ?? r.status);
    out.textContent = `Restored from ${data.restoredFrom}. The Familiar is reconnecting to the restored self.`;
    $('ke-backup-restore-pass').value = '';
  } catch (err) { out.textContent = `Restore failed: ${err.message}`; }
}

// ── Tome entry editor ─────────────────────────────────────────────

// Cache-safety lock for lore-entry positions. System-message positions
// (0–3) live in the cacheable prompt prefix; a non-constant
// (keyword-triggered) entry there flips on/off between turns and
// invalidates the upstream prefix cache each time. So restrict those
// positions to constant entries — non-constant entries must inject
// @ depth (4), which sits below the cached prefix in the conversation.
// Reactive: disables the system options + snaps to @depth when the
// "constant" box is unchecked.
function applyLorePositionLock() {
  const constant = $('lore-ed-constant').checked;
  const sel = $('lore-ed-position');
  for (const opt of sel.options) {
    opt.disabled = (opt.value !== '4') && !constant;
  }
  if (!constant && sel.value !== '4') {
    sel.value = '4';
    sel.dispatchEvent(new Event('change')); // refresh depth/role field visibility
  }
  const hint = $('lore-ed-position-lock-hint');
  if (hint) hint.classList.toggle('hidden', constant);
}


function openLoreEditor(uid) {
  _loreEditUid = uid ?? null;
  const entry  = uid ? (state.tomeCache[_currentTomeId]?.entries[uid] ?? {}) : {};

  $('lore-editor-title').textContent = uid ? 'Edit Entry' : 'New Entry';

  // Basic
  $('lore-ed-comment').value    = entry.comment ?? '';
  $('lore-ed-keys').value       = (entry.keys ?? []).join(', ');
  $('lore-ed-content').value    = entry.content ?? '';
  $('lore-ed-enabled').checked  = entry.enabled !== false;
  $('lore-ed-constant').checked = entry.constant ?? false;
  $('lore-ed-order').value      = entry.insertion_order ?? 100;

  // Selective
  const selective = entry.selective ?? false;
  $('lore-ed-selective').checked = selective;
  $('lore-ed-secondary-section').classList.toggle('hidden', !selective);
  $('lore-ed-keysecondary').value = (entry.keysecondary ?? []).join(', ');
  $('lore-ed-logic').value        = String(entry.selectiveLogic ?? 0);

  // Scan & matching
  const sd = entry.scanDepth;
  $('lore-ed-scan-depth').value = (sd !== null && sd !== undefined) ? String(sd) : '';
  const cs = entry.caseSensitive;
  $('lore-ed-case').value       = cs === true ? 'true' : cs === false ? 'false' : '';
  const ww = entry.matchWholeWords;
  $('lore-ed-whole-word').value = ww === true ? 'true' : ww === false ? 'false' : '';

  // Injection position
  const pos = normEntryPos(entry.position);
  $('lore-ed-position').value = String(pos);
  const isAtDepth = pos === 4;
  $('lore-ed-depth-field').classList.toggle('hidden', !isAtDepth);
  $('lore-ed-role-field').classList.toggle('hidden', !isAtDepth);
  $('lore-ed-depth').value = entry.depth ?? 4;
  $('lore-ed-role').value  = String(entry.role ?? 0);
  // Enforce the constant-only-in-prefix rule for the loaded entry
  // (also corrects a legacy non-constant system-position entry to
  // @depth in the UI; saving then persists the fix).
  applyLorePositionLock();

  // Timing
  const prob = entry.probability ?? 100;
  $('lore-ed-probability').value     = prob;
  $('lore-ed-prob-display').textContent = `${prob}%`;
  const st = entry.sticky;
  $('lore-ed-sticky').value   = (st !== null && st !== undefined) ? String(st) : '';
  const cd = entry.cooldown;
  $('lore-ed-cooldown').value = (cd !== null && cd !== undefined) ? String(cd) : '';

  // Recursion
  $('lore-ed-prevent-recursion').checked = entry.preventRecursion    ?? false;
  $('lore-ed-delay-recursion').checked   = entry.delayUntilRecursion ?? false;
  $('lore-ed-exclude-recursion').checked = entry.excludeRecursion    ?? false;

  // Group
  $('lore-ed-group').value        = entry.group ?? '';
  const gw = entry.groupWeight;
  $('lore-ed-group-weight').value = (gw !== null && gw !== undefined) ? String(gw) : '';

  loreEditorFillShare(entry);

  // learnedAt — read-only, shown only when the field is present
  const learnedEl = $('lore-ed-learned-at');
  if (learnedEl) {
    if (entry.learnedAt) {
      learnedEl.textContent = `Learned: ${new Date(entry.learnedAt).toLocaleString()}`;
      learnedEl.classList.remove('hidden');
    } else {
      learnedEl.classList.add('hidden');
    }
  }

  $('lore-editor-modal').classList.remove('hidden');
  bindResizableModal('lore-editor-modal-inner', 'pf-lore-editor-modal-size');
}

// "In shared rooms" in the entry editor: the Familiar's own (any room) / just between us /
// not sorted / a topic + level (the memory vocabulary). Whatever my human
// picks here stands; the server only canonicalises it.
// A note's topic tags ("work:open+mental-health:sensitive") as { topic: level }.
function tomeTagTopicMap(tag) {
  const out = {};
  for (const part of String(tag ?? '').split('+')) {
    const [topic, level] = part.trim().split(':');
    if (topic && topic !== 'self' && topic !== 'private') out[topic] = level === 'open' ? 'open' : 'sensitive';
  }
  return out;
}

function loreEditorFillShare(entry) {
  const sel = $('lore-ed-share'), box = $('lore-ed-share-topics');
  if (!sel || !box) return;
  const tag = String(entry?.contentTag ?? '').trim();
  const topics = tomeTagTopicMap(tag);
  const cur = entry?.wardOnly === true ? 'private' : (tag === 'self' ? 'self' : (Object.keys(topics).length ? 'topics' : ''));
  const opts = [
    ['', 'Not sorted yet (treated as everyday, sensitive)'],
    ['self', "Your Familiar's own (comes along anywhere)"],
    ['private', 'Just between us (never)'],
    ['topics', 'About these topics…'],
  ];
  sel.innerHTML = opts.map(([v, l]) => `<option value="${esc(v)}"${cur === v ? ' selected' : ''}>${esc(l)}</option>`).join('');
  box.innerHTML = VL_CONTENT_TOPICS.map(t => {
    const c = topics[t.key] ?? 'none';
    const o = [['none', 'Not in it'], ['open', 'Open'], ['sensitive', 'Sensitive']]
      .map(([v, l]) => `<option value="${v}"${v === c ? ' selected' : ''}>${l}</option>`).join('');
    return `<div class="vl-topic-row" data-topic="${esc(t.key)}"><span class="vl-topic-label">${esc(t.label)}</span>` +
      `<select class="vl-topic-val" aria-label="${esc(t.label)}: whether this note is about it, and how sensitively">${o}</select></div>`;
  }).join('');
  const sync = () => {
    const isTopics = sel.value === 'topics';
    box.classList.toggle('hidden', !isTopics);
    $('lore-ed-share-hint').textContent = isTopics
      ? 'Comes along only where everyone present is trusted with every topic it covers, at that level.'
      : '';
  };
  sel.onchange = sync;
  sync();
}

function loreEditorShareFields(existing) {
  const v = $('lore-ed-share')?.value ?? '';
  const picked = v === 'topics'
    ? [...($('lore-ed-share-topics')?.querySelectorAll('.vl-topic-row') ?? [])]
        .map(r => [r.dataset.topic, r.querySelector('select')?.value])
        .filter(([, l]) => l === 'open' || l === 'sensitive')
        .map(([t, l]) => `${t}:${l}`)
    : [];
  const out = { ...existing };
  const before = JSON.stringify([existing.contentTag ?? null, existing.wardOnly === true]);
  delete out.contentTag; delete out.wardOnly;
  if (v === 'private') out.wardOnly = true;
  else if (v === 'self') out.contentTag = 'self';
  else if (picked.length) out.contentTag = picked.sort().join('+');
  if (JSON.stringify([out.contentTag ?? null, out.wardOnly === true]) !== before) {
    delete out.contentTagReviewedAt;
    if (out.contentTag || out.wardOnly) { out.contentTagSource = 'ward'; out.contentTagAt = new Date().toISOString(); }
    else { delete out.contentTagSource; delete out.contentTagAt; }
  }
  return out;
}

function closeLoreEditor() {
  $('lore-editor-modal').classList.add('hidden');
  _loreEditUid = null;
}

async function saveLoreEditorEntry() {
  const content = $('lore-ed-content').value.trim();
  if (!content) { alert('Content is required.'); return; }

  const uid      = _loreEditUid || generateId();
  const existing = _loreEditUid
    ? (state.tomeCache[_currentTomeId]?.entries?.[uid] ?? {})
    : {};

  const keysRaw    = $('lore-ed-keys').value;
  const keys       = keysRaw.split(',').map(k => k.trim()).filter(Boolean);
  const ksecRaw    = $('lore-ed-keysecondary').value;
  const keysecondary = ksecRaw.split(',').map(k => k.trim()).filter(Boolean);

  const sdRaw      = $('lore-ed-scan-depth').value.trim();
  const scanDepth  = sdRaw === '' ? null : Math.max(0, parseInt(sdRaw, 10) || 0);
  const csVal      = $('lore-ed-case').value;
  const caseSensitive   = csVal === 'true' ? true : csVal === 'false' ? false : null;
  const wwVal      = $('lore-ed-whole-word').value;
  const matchWholeWords = wwVal === 'true' ? true : wwVal === 'false' ? false : null;

  const stRaw   = $('lore-ed-sticky').value.trim();
  const sticky  = stRaw === '' ? null : Math.max(0, parseInt(stRaw, 10) || 0);
  const cdRaw   = $('lore-ed-cooldown').value.trim();
  const cooldown = cdRaw === '' ? null : Math.max(0, parseInt(cdRaw, 10) || 0);
  const gwRaw   = $('lore-ed-group-weight').value.trim();
  const groupWeight = gwRaw === '' ? null : Math.max(0, parseInt(gwRaw, 10) || 0);

  const entry = {
    ...loreEditorShareFields(existing),
    uid,
    comment:             $('lore-ed-comment').value.trim(),
    keys,
    keysecondary,
    content,
    constant:            $('lore-ed-constant').checked,
    selective:           $('lore-ed-selective').checked,
    selectiveLogic:      parseInt($('lore-ed-logic').value, 10) || 0,
    enabled:             $('lore-ed-enabled').checked,
    position:            parseInt($('lore-ed-position').value, 10) || 0,
    depth:               parseInt($('lore-ed-depth').value, 10) || 4,
    role:                parseInt($('lore-ed-role').value, 10) || 0,
    insertion_order:     parseInt($('lore-ed-order').value, 10) || 100,
    scanDepth,
    caseSensitive,
    matchWholeWords,
    probability:         parseInt($('lore-ed-probability').value, 10) ?? 100,
    sticky,
    cooldown,
    preventRecursion:    $('lore-ed-prevent-recursion').checked,
    delayUntilRecursion: $('lore-ed-delay-recursion').checked,
    excludeRecursion:    $('lore-ed-exclude-recursion').checked,
    group:               $('lore-ed-group').value.trim(),
    groupWeight,
    created_at:          existing.created_at ?? new Date().toISOString(),
    session_id:          existing.session_id ?? state.sessionId,
    message_range:       existing.message_range ?? null,
  };

  // Cache-safety backstop. The editor UI prevents this, but an imported
  // tome or a hand-edited JSON could still carry a non-constant entry in
  // a system-message position (0–3) — which would invalidate the prompt
  // prefix cache. Force such entries to @ depth (4).
  if (!entry.constant && entry.position !== 4) {
    entry.position = 4;
    if (!entry.depth) entry.depth = 4;
  }

  try {
    if (!_currentTomeId) throw new Error('No tome selected.');
    const tomeRes = await fetch(`/api/tomes/${_currentTomeId}`);
    if (!tomeRes.ok) throw new Error(`HTTP ${tomeRes.status}`);
    const tomeData = await tomeRes.json();
    tomeData.entries[uid] = entry;
    await fetch(`/api/tomes/${_currentTomeId}`, {
      method:  'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ entries: tomeData.entries }),
    });
    state.tomeCache[_currentTomeId] = tomeData;
    closeLoreEditor();
    refreshTomeEntriesList();
  } catch (err) {
    alert(`Failed to save entry: ${err.message}`);
  }
}

// ── Temporal editor (Unruh inspection / threat / ponderings) — M9 ──
//
// Modal mirrors the Knowledge editor pattern (reuses .ke-* CSS).
// Read-mostly: shows live + standing interests with decay metadata,
// current threat state + audit history (with reset button), and the
// Familiar's autonomous ponderings (with per-entry delete).
//
// The ward can *demote* an interest (a gentle down-weight / boundary) but
// CANNOT bump it or promote it to a standing value from here — that is
// DELIBERATE, not a missing feature. Interests are the FAMILIAR's own
// texture: they're how it grows a distinct, independent shape over time
// instead of becoming a smooth, frictionless mirror of the ward. Letting
// the ward curate them would defeat the mission — part of which is keeping
// the ward's social muscles working by giving them a companion that is
// genuinely someone, not a tool they tune. So promote-to-standing lives
// only with the Familiar (the `interest_set_standing` tool); don't add a
// ward control for it.

const TE_TABS = ['interests', 'threat', 'ponderings', 'schedule', 'routine', 'handoff', 'automation', 'calendar', 'weather'];

function openTemporalModal() {
  $('temporal-modal').classList.remove('hidden');
  bindResizableModal('temporal-modal-inner', 'pf-temporal-modal-size');
  teSwitchTab('interests');
}
function closeTemporalModal() {
  $('temporal-modal').classList.add('hidden');
}

function teSwitchTab(name) {
  if (!TE_TABS.includes(name)) return;
  for (const t of TE_TABS) {
    const btn  = document.querySelector(`[data-temporal-tab="${t}"]`);
    const pane = $(`te-pane-${t}`);
    if (btn)  btn.classList.toggle('ke-tab-active',  t === name);
    if (pane) pane.classList.toggle('ke-pane-active', t === name);
  }
  if      (name === 'interests')  teLoadInterests();
  else if (name === 'threat')     teLoadThreat();
  else if (name === 'ponderings') teLoadPonderings();
  else if (name === 'schedule')   teReloadScheduleView();
  else if (name === 'routine')    teLoadRoutine();
  else if (name === 'handoff')    teLoadHandoff();
  else if (name === 'automation') teLoadReflectionStatus();
  else if (name === 'calendar')   loadGcalTab();
  else if (name === 'weather')    teLoadWeather();
}

// ── Weather places (W-B) ──────────────────────────────────────────────
// The ward's places live server-side and are NEVER told to the AI. The
// browser handles coords only to confirm-and-save; the list it shows back
// is the public shape (label + which is current), no coordinates.
let _weatherPending = null;   // { lat, lon, place_name, timezone } awaiting a label

async function teLoadWeather() {
  const t = $('weather-toggle');
  if (t) t.checked = state.weatherEnabled !== false;
  setRadio('weather-unit', state.weatherUnit === 'fahrenheit' ? 'fahrenheit' : 'celsius');
  weatherCancelPlace();
  await renderWeatherPlaces();
}

async function renderWeatherPlaces() {
  const list = $('weather-places-list');
  if (!list) return;
  try {
    const data = await (await fetch('/api/locations')).json();
    const locs = Array.isArray(data?.locations) ? data.locations : [];
    if (!locs.length) { list.innerHTML = '<div class="field-hint">No places yet.</div>'; return; }
    list.innerHTML = '';
    for (const l of locs) {
      const row = document.createElement('div');
      row.className = 'field-row';
      row.style.cssText = 'align-items:center; gap:8px';
      const name = document.createElement('span');
      name.style.flex = '1';
      name.textContent = l.label;
      if (l.is_current) {
        const tag = document.createElement('span');
        tag.style.opacity = '.7';
        tag.textContent = ' · current';
        name.appendChild(tag);
      }
      row.appendChild(name);
      if (!l.is_current) {
        const setBtn = document.createElement('button');
        setBtn.className = 'btn-secondary';
        setBtn.textContent = 'Make current';
        setBtn.onclick = () => weatherSetCurrent(l.id);
        row.appendChild(setBtn);
      }
      const del = document.createElement('button');
      del.className = 'btn-secondary';
      del.textContent = '✕';
      del.title = 'Remove place';
      del.setAttribute('aria-label', 'Remove place');   // icon-only: a title alone is fragile (WCAG 4.1.2)
      del.onclick = () => weatherDeletePlace(l.id, l.label);
      row.appendChild(del);
      list.appendChild(row);
    }
  } catch {
    list.innerHTML = '<div class="field-hint">Couldn\'t load places.</div>';
  }
}

async function weatherGeocode() {
  const q = ($('weather-place-query')?.value ?? '').trim();
  const status = $('weather-places-status');
  if (!q) { if (status) status.textContent = 'Type a city, ZIP, or address first.'; return; }
  if (status) status.textContent = 'Looking it up…';
  try {
    const r = await (await fetch('/api/locations/geocode', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: q }),
    })).json();
    if (!r?.ok) { if (status) status.textContent = 'No match for that — try a nearby city or a postal code.'; return; }
    _weatherPending = { lat: r.lat, lon: r.lon, place_name: r.place_name, timezone: r.timezone };
    if (status) status.textContent = '';
    if ($('weather-found-name')) $('weather-found-name').textContent = r.place_name || q;
    // Suggest a label from the resolved place's first word.
    const lbl = $('weather-place-label');
    if (lbl && !lbl.value) lbl.value = String(r.place_name || q).split(',')[0].trim();
    $('weather-geocode-result')?.classList.remove('hidden');
  } catch {
    if (status) status.textContent = 'Lookup failed — check your connection and try again.';
  }
}

async function weatherSavePlace() {
  const label = ($('weather-place-label')?.value ?? '').trim();
  const status = $('weather-places-status');
  if (!_weatherPending) { if (status) status.textContent = 'Find a place first.'; return; }
  if (!label) { if (status) status.textContent = 'Give the place a short label (e.g. "home").'; return; }
  try {
    const r = await (await fetch('/api/locations', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label, ..._weatherPending }),
    })).json();
    if (!r?.ok) { if (status) status.textContent = r?.error || 'Could not save the place.'; return; }
    weatherCancelPlace();
    if ($('weather-place-query')) $('weather-place-query').value = '';
    if (status) status.textContent = `Saved "${label}".`;
    await renderWeatherPlaces();
  } catch {
    if (status) status.textContent = 'Could not save the place.';
  }
}

function weatherCancelPlace() {
  _weatherPending = null;
  $('weather-geocode-result')?.classList.add('hidden');
  if ($('weather-place-label')) $('weather-place-label').value = '';
}

async function weatherSetCurrent(id) {
  const status = $('weather-places-status');
  try {
    const r = await (await fetch('/api/locations/current', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ident: id }),
    })).json();
    if (!r?.ok && status) status.textContent = r?.error || 'Could not switch the current place.';
    await renderWeatherPlaces();
  } catch { if (status) status.textContent = 'Could not switch the current place.'; }
}

async function weatherDeletePlace(id, label) {
  if (!confirm(`Remove "${label}" from your places?`)) return;
  const status = $('weather-places-status');
  try {
    const r = await (await fetch(`/api/locations/${encodeURIComponent(id)}`, { method: 'DELETE' })).json();
    if (!r?.ok && status) status.textContent = r?.error || 'Could not remove the place.';
    await renderWeatherPlaces();
  } catch { if (status) status.textContent = 'Could not remove the place.'; }
}

// Reflection heartbeat readout (temporal-bridges Piece 5). Proves the
// learning loop is alive: last-ran time + what it graded. A stale/empty
// readout is itself the signal that reflection hasn't been running.
async function teLoadReflectionStatus() {
  const el = $('te-reflection-status');
  if (!el) return;
  try {
    const r = await fetch('/api/reflection-events?limit=100');
    const events = await r.json();
    if (!Array.isArray(events) || !events.length) {
      el.textContent = 'Reflection: no runs recorded yet. It runs when enough surface outcomes have accrued since the last one — this stays empty until then.';
      return;
    }
    // Newest first. Tries that didn't finish since the last good run come after it.
    const good = events.findIndex(x => !x.failed);
    const failed = good < 0 ? events.length : good;
    const trouble = !failed ? '' : ` ${failed === 1 ? 'One try' : `${failed} tries`} since then didn't finish, the last ${relTimeShort(events[0].loggedAt)}. It tries again by itself.`;
    if (good < 0) { el.textContent = `Reflection: no finished run recorded yet.${trouble.replace(' since then', '')}`; return; }
    const e = events[good];
    const when = e.loggedAt ? relTimeShort(e.loggedAt) : 'unknown';
    const bits = [];
    bits.push(`graded ${e.edgesGraded ?? 0} forecast${(e.edgesGraded ?? 0) === 1 ? '' : 's'}`);
    if (e.promotions) bits.push(`promoted ${e.promotions} noticing${e.promotions === 1 ? '' : 's'}`);
    if (e.wroteIdentity) bits.push('wrote to what-lapses-cost');
    if (e.routineReview) bits.push('carried the weekly routine review');
    el.textContent = `Reflection: last ran ${when} — ${bits.join(', ')}.${trouble}`;
  } catch {
    el.textContent = 'Reflection: status unavailable right now.';
  }
}

// Compact relative time for the readout ("3h ago", "2d ago").
function relTimeShort(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return 'recently';
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 90) return 'just now';
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 129600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

// The temporal editor's null-safe HTML escaper. Delegates to the shared esc()
// (which assumes a string) rather than re-implementing the same 5-char escape —
// the null/number coercion is the only reason this wrapper exists.
function teEscapeHtml(s) {
  return esc(String(s ?? ''));
}

// ── Time helpers for the temporal editor ───────────────────────────
//
// Unruh's time model is LOCAL-NAIVE (0.7.84): every stored timestamp is
// the ward's wall clock with no offset, and the browser IS the ward's
// clock. So the UI sends plain local-naive strings and does NO timezone
// math — a phase set to "10pm" is stored as T22:00:00 and fires at 10pm.
// (These helpers used to convert to UTC with a Z suffix; that only
// worked because a server-side seam converted it straight back, and it
// silently broke whenever the ward zone wasn't configured. Naive parse
// in `new Date(...)` is LOCAL per spec, so display needs no conversion
// either — and legacy offset-bearing rows still render correctly.)

// "HH:MM" on today's local date → local-naive "YYYY-MM-DDTHH:MM:00".
function teLocalTimeToday(hhmm) {
  if (!/^\d{1,2}:\d{2}$/.test(hhmm)) return null;
  const [hh, mm] = hhmm.split(':').map(Number);
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return null;
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
  const now = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(hh)}:${pad(mm)}:00`;
}

// Date object → local-naive "YYYY-MM-DDTHH:MM:SS" on the browser's clock.
// Used for query-window bounds so they compare against Unruh's local-naive
// storage without an offset shift (a Z-suffixed bound reads hours off).
function teNaiveFromDate(d) {
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// <input type="datetime-local"> value ("YYYY-MM-DDTHH:MM") — already the
// ward's local wall clock with no offset → local-naive with seconds.
// Returns null on empty/invalid input.
function teDatetimeLocalToNaive(value) {
  if (!value || typeof value !== 'string') return null;
  if (Number.isNaN(new Date(value).getTime())) return null;
  return value.length === 16 ? `${value}:00` : value;
}

// Stored timestamp → local "HH:MM" for display in the routine list.
function teIsoToLocalHhMm(iso) {
  if (!iso) return '?';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '?';
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}


// Stored timestamp → friendly local datetime string for list rows ("today 22:00",
// "tomorrow 09:30", "Mon 10:00", "May 30 14:00"). Keeps the timezone
// implicit (the user's own) — no offset noise.
function teIsoToLocalFriendly(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = new Date();
  const sameDay   = d.toDateString() === now.toDateString();
  const tomorrow  = new Date(now); tomorrow.setDate(tomorrow.getDate() + 1);
  const isTomorrow = d.toDateString() === tomorrow.toDateString();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay)    return `today ${hh}:${mm}`;
  if (isTomorrow) return `tomorrow ${hh}:${mm}`;
  // Within a week: weekday + time; otherwise full date + time.
  const diffDays = (d - now) / (24 * 60 * 60_000);
  if (diffDays > -7 && diffDays < 7) {
    return d.toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

function teTimeAgo(iso) {
  if (!iso) return 'never';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return iso;
  const min = ms / 60_000;
  if (min < 1)  return 'just now';
  if (min < 60) return `${Math.round(min)} min ago`;
  const hr = min / 60;
  if (hr  < 24) return `${hr.toFixed(1)} hr ago`;
  const day = hr / 24;
  return `${day.toFixed(1)} days ago`;
}

// ── Interests tab ─────────────────────────────────────────────────

async function teLoadInterests() {
  const list = $('te-int-list');
  if (!list) return;
  list.innerHTML = '<p class="logs-empty">Loading…</p>';
  try {
    const [r, rb] = await Promise.all([
      fetch('/api/temporal/interests?limit=100'),
      fetch('/api/temporal/bookmarks?limit=100'),
    ]);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    if (data.ok === false) throw new Error(data.error || 'unruh unavailable');
    const bmData = rb.ok ? await rb.json() : { bookmarks: [] };

    const live      = Array.isArray(data.live)           ? data.live           : [];
    const standing  = Array.isArray(data.standing)       ? data.standing       : [];
    const bookmarks = Array.isArray(bmData.bookmarks)    ? bmData.bookmarks    : [];

    const intSummary = $('te-int-summary');
    if (intSummary) intSummary.textContent = `${live.length} live · ${standing.length} standing · ${bookmarks.length} bookmarks`;

    const html = [];
    if (standing.length) {
      html.push('<h4 style="margin: 8px 12px 4px 12px">Standing values (always-on)</h4>');
      for (const s of standing) html.push(teRenderInterest(s, true));
    }
    if (live.length) {
      html.push('<h4 style="margin: 12px 12px 4px 12px">Live interests (decay over time)</h4>');
      for (const i of live) html.push(teRenderInterest(i, false));
    }
    if (bookmarks.length) {
      html.push('<h4 style="margin: 12px 12px 4px 12px">Bookmarks (idle surfacing)</h4>');
      for (const bm of bookmarks) html.push(teRenderBookmark(bm));
    }
    if (!standing.length && !live.length && !bookmarks.length) {
      html.push('<p class="logs-empty">No interests yet. They accrue as you chat — see thalamus.recordInterest.</p>');
    }
    list.innerHTML = html.join('');
    list.querySelectorAll('.te-int-bump').forEach(btn => {
      btn.addEventListener('click', () => teBumpInterest(btn.dataset.intLabel));
    });
    list.querySelectorAll('.te-int-demote').forEach(btn => {
      btn.addEventListener('click', () => teDemoteStanding(btn.dataset.intId));
    });
  } catch (err) {
    list.innerHTML = `<p class="logs-empty">Failed to load: ${teEscapeHtml(err.message)}</p>`;
  }
}

async function teBumpInterest(label) {
  const raw = prompt(`Bump weight for "${label}" by how much?\n\nPositive number; typical engagement bumps are 0.5 – 3.0.`, '1');
  if (raw == null) return;
  const delta = parseFloat(raw);
  if (!Number.isFinite(delta) || delta <= 0) { alert('Enter a positive number.'); return; }
  try {
    const r = await fetch('/api/temporal/interests/bump', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic: label, delta, source: 'manual_ui' }),
    }).then(r => r.json());
    if (!r.ok) throw new Error(r.error || 'bump failed');
    teLoadInterests();
  } catch (err) {
    alert(`Bump failed: ${err.message}`);
  }
}

async function teDemoteStanding(id) {
  if (!confirm('Demote this standing value to a regular live interest?\n\nIt will start decaying like any other live interest from this moment on. The original payload (value_ref, etc.) is preserved.')) return;
  try {
    const r = await fetch(`/api/temporal/interests/${encodeURIComponent(id)}/demote`, { method: 'POST' }).then(r => r.json());
    if (!r.ok) throw new Error(r.error || 'demote failed');
    teLoadInterests();
  } catch (err) {
    alert(`Demote failed: ${err.message}`);
  }
}

function teRenderInterest(i, isStanding) {
  const w     = Number(i.weight);
  const raw   = Number(i.raw_weight);
  const tier  = teEscapeHtml(i.tier ?? '?');
  const label = teEscapeHtml(i.label ?? '(no label)');
  const id    = teEscapeHtml(i.id ?? '');
  const lt    = teTimeAgo(i.last_touched);
  const ref   = i.value_ref ? `<div style="font-size: 0.85em; opacity: 0.7">anchor: <code>${teEscapeHtml(i.value_ref)}</code></div>` : '';
  const decayed = (!isStanding && Number.isFinite(raw) && Number.isFinite(w) && Math.abs(raw - w) > 0.01)
    ? ` <span style="opacity:0.6">(raw ${raw.toFixed(2)}, decayed)</span>` : '';
  const actions = isStanding
    ? `<button class="btn-ghost te-int-demote" data-int-id="${id}" style="font-size: 0.8em; padding: 2px 8px" title="Demote to live interest (lets it start decaying)">Demote</button>`
    : `<button class="btn-ghost te-int-bump"   data-int-label="${label}" style="font-size: 0.8em; padding: 2px 8px" title="Manually bump this interest's weight">+ Bump</button>`;
  return `
    <div style="padding: 8px 12px; border-bottom: 1px solid var(--border-subtle, #2a2a2a)">
      <div style="display: flex; gap: 8px; align-items: baseline">
        <strong style="flex: 1">${label}</strong>
        <span style="font-family: monospace">${Number.isFinite(w) ? w.toFixed(2) : '?'}${decayed}</span>
        <span style="font-size: 0.85em; opacity: 0.7; padding: 1px 6px; border: 1px solid var(--border-subtle, #2a2a2a); border-radius: 3px">${tier}</span>
        ${actions}
      </div>
      <div style="font-size: 0.85em; opacity: 0.7; margin-top: 2px">last touched ${lt}</div>
      ${ref}
    </div>`;
}

function teRenderBookmark(bm) {
  const label       = teEscapeHtml(bm.label ?? '(no label)');
  const topicLabel  = teEscapeHtml(bm.topic_label ?? '');
  const resource    = bm.payload?.resource ? teEscapeHtml(bm.payload.resource) : null;
  const note        = bm.payload?.note     ? teEscapeHtml(bm.payload.note)     : null;
  const interval    = Number.isFinite(Number(bm.resurface_after_hours))
    ? `resurfaces after ${Number(bm.resurface_after_hours).toFixed(0)}h`
    : '';
  const lastSurfaced = bm.last_surfaced_at
    ? `last surfaced ${teTimeAgo(bm.last_surfaced_at)}`
    : 'never surfaced';
  const outcome = bm.last_surfacing_outcome
    ? `<span style="padding: 1px 6px; border-radius: 3px; font-size: 0.8em; background: ${bm.last_surfacing_outcome === 'engaged' ? 'rgba(80,180,80,0.18)' : 'rgba(180,80,80,0.18)'}; border: 1px solid var(--border-subtle, #2a2a2a)">${teEscapeHtml(bm.last_surfacing_outcome)}</span>`
    : `<span style="padding: 1px 6px; border-radius: 3px; font-size: 0.8em; opacity: 0.5; border: 1px solid var(--border-subtle, #2a2a2a)">pending</span>`;
  const topicRow = topicLabel
    ? `<div style="font-size: 0.85em; opacity: 0.7">topic: ${topicLabel}</div>`
    : '';
  const resourceRow = resource
    ? `<div style="font-size: 0.85em; opacity: 0.7">resource: <code>${resource}</code></div>`
    : '';
  const noteRow = note
    ? `<div style="font-size: 0.85em; opacity: 0.7">note: ${note}</div>`
    : '';
  const ignores = Number(bm.consecutive_ignores) > 0
    ? `<span style="opacity: 0.6; font-size: 0.85em">${bm.consecutive_ignores} consecutive ignore(s)</span>`
    : '';
  return `
    <div style="padding: 8px 12px; border-bottom: 1px solid var(--border-subtle, #2a2a2a)">
      <div style="display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap">
        <strong style="flex: 1">${label}</strong>
        ${outcome}
        ${ignores}
      </div>
      ${topicRow}
      ${resourceRow}
      ${noteRow}
      <div style="font-size: 0.85em; opacity: 0.7; margin-top: 2px">${lastSurfaced} · ${interval}</div>
    </div>`;
}

// ── Threat tab ────────────────────────────────────────────────────

async function teLoadThreat() {
  const sum  = $('te-threat-summary');
  const hist = $('te-threat-history');
  if (!sum || !hist) return;
  sum.innerHTML  = '<p class="logs-empty">Loading…</p>';
  hist.innerHTML = '';
  try {
    const [tRes, hRes] = await Promise.all([
      fetch('/api/threat').then(r => r.json()),
      fetch('/api/threat/history?limit=50').then(r => r.json()),
    ]);
    const tier   = teEscapeHtml(tRes.tier   ?? 'calm');
    const weight = Number(tRes.weight ?? 0).toFixed(2);
    const disabled = tRes.disabled
      ? ' <span style="color: var(--text-warning, #d4a44c)">(detector disabled by env var)</span>'
      : '';
    sum.innerHTML = `
      <div style="display: flex; gap: 16px; align-items: baseline">
        <div><strong style="font-size: 1.3em">${tier}</strong>${disabled}</div>
        <div style="font-family: monospace">weight ${weight}</div>
        <div style="opacity: 0.7">last touched ${teTimeAgo(tRes.last_touched)}</div>
      </div>`;

    const events = Array.isArray(hRes.history) ? hRes.history : [];
    if (!events.length) {
      hist.innerHTML = '<p class="logs-empty">No threat events recorded yet.</p>';
    } else {
      hist.innerHTML = events.map(e => {
        const delta = Number(e.delta).toFixed(2);
        const sign  = e.delta >= 0 ? '+' : '';
        const sigs  = (e.signals || [])
          .map(s => `<code style="font-size: 0.8em">${teEscapeHtml(s.id)}${s.damped ? '*' : ''}</code>`)
          .join(' ');
        return `<div style="padding: 6px 12px; border-bottom: 1px solid var(--border-subtle, #2a2a2a); font-size: 0.9em">
          <div style="display: flex; gap: 8px; align-items: baseline">
            <span style="opacity: 0.6; font-size: 0.85em; min-width: 12em">${teEscapeHtml(e.ts)}</span>
            <span style="font-family: monospace; min-width: 4em">${sign}${delta}</span>
            <span style="opacity: 0.7">→ ${Number(e.raw_after).toFixed(2)}</span>
            <span style="opacity: 0.6; font-size: 0.85em">[${teEscapeHtml(e.source)}]</span>
          </div>
          ${sigs ? `<div style="margin-top: 2px; opacity: 0.8">${sigs}</div>` : ''}
        </div>`;
      }).join('');
    }
  } catch (err) {
    sum.innerHTML = `<p class="logs-empty">Failed to load: ${teEscapeHtml(err.message)}</p>`;
  }
}

async function teResetThreat() {
  if (!confirm('Reset the threat level to calm (0)?\n\nThis logs a manual_reset audit entry but does not disable the detector. Use the PROTO_FAMILIAR_THREAT_DISABLED env var on the server for that.')) return;
  try {
    const r = await fetch('/api/threat/reset', { method: 'POST' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    teLoadThreat();
  } catch (err) {
    alert(`Reset failed: ${err.message}`);
  }
}

// ── Ponderings tab ────────────────────────────────────────────────

async function teLoadPonderings() {
  const list  = $('te-pond-list');
  const sum   = $('te-pond-summary');
  if (!list) return;
  list.innerHTML = '<p class="logs-empty">Loading…</p>';
  const limit = $('te-pond-limit')?.value ?? 25;
  try {
    const r = await fetch(`/api/temporal/ponderings?limit=${limit}&sinceDays=365`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    const items = Array.isArray(data.ponderings) ? data.ponderings : [];
    if (sum) sum.textContent = `${items.length} pondering(s)`;
    if (!items.length) {
      list.innerHTML = '<p class="logs-empty">No ponderings yet. The autonomous loop writes here when interests accrue and cooldowns elapse.</p>';
      return;
    }
    list.innerHTML = items.map(p => `
      <div style="padding: 10px 12px; border-bottom: 1px solid var(--border-subtle, #2a2a2a)">
        <div style="display: flex; gap: 8px; align-items: baseline">
          <strong style="flex: 1">${teEscapeHtml(p.title || '(untitled)')}</strong>
          <span style="opacity: 0.7; font-size: 0.85em">${teTimeAgo(p.created_at)}</span>
          <button class="btn-ghost" data-pond-uid="${teEscapeHtml(p.uid)}" style="font-size: 0.8em; padding: 2px 8px">Delete</button>
        </div>
        ${p.topic ? `<div style="font-size: 0.8em; opacity: 0.6; margin: 2px 0">topic: ${teEscapeHtml(p.topic)}</div>` : ''}
        <div style="white-space: pre-wrap; margin-top: 6px; font-size: 0.92em; line-height: 1.4">${teEscapeHtml(p.content || '')}</div>
      </div>
    `).join('');
    list.querySelectorAll('[data-pond-uid]').forEach(btn => {
      btn.addEventListener('click', () => teDeletePondering(btn.dataset.pondUid));
    });
  } catch (err) {
    list.innerHTML = `<p class="logs-empty">Failed to load: ${teEscapeHtml(err.message)}</p>`;
  }
}

async function teDeletePondering(uid) {
  if (!confirm('Delete this pondering? The on-disk entry is removed; the audit trail is the diff itself.')) return;
  try {
    const r = await fetch(`/api/temporal/ponderings/${encodeURIComponent(uid)}`, { method: 'DELETE' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    teLoadPonderings();
  } catch (err) {
    alert(`Delete failed: ${err.message}`);
  }
}

// ── Schedule tab (M9b) ────────────────────────────────────────────

let _teSchedCache = [];   // last-fetched window nodes; search filters this, no refetch
async function teLoadSchedule() {
  const list = $('te-sched-list');
  if (!list) return;
  list.innerHTML = '<p class="logs-empty">Loading…</p>';
  const hours = Math.max(1, parseInt($('te-sched-hours')?.value, 10) || 48);
  const now   = new Date();
  const from  = teNaiveFromDate(new Date(now.getTime() - hours * 30 * 60_000));   // half-window behind
  const to    = teNaiveFromDate(new Date(now.getTime() + hours * 30 * 60_000));
  try {
    const r = await fetch(`/api/temporal/schedule?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    if (data.ok === false) throw new Error(data.error || 'unruh unavailable');
    _teSchedCache = (data.nodes || [])
      .filter(n => n.type !== 'phase')             // Routine tab handles phases
      .sort((a, b) => (a.when || '').localeCompare(b.when || ''));
    teRenderScheduleList();
  } catch (err) {
    list.innerHTML = `<p class="logs-empty">Failed to load: ${teEscapeHtml(err.message)}</p>`;
  }
}

// Render the cached window through the live search filter (matches
// label, type, id, and resolution — docs/ui-ux-guidelines.md rule 4).
function teRenderScheduleList() {
  const list = $('te-sched-list');
  if (!list) return;
  const countEl = $('te-sched-count');
  const q = ($('te-sched-search')?.value ?? '').trim().toLowerCase();
  const nodes = _teSchedCache.filter(n => !q ||
    `${n.label ?? ''} ${n.type ?? ''} ${n.id ?? ''} ${n.resolution ?? ''}`.toLowerCase().includes(q));
  if (countEl) {
    countEl.textContent = !_teSchedCache.length ? ''
      : q ? `${nodes.length} of ${_teSchedCache.length}` : `${_teSchedCache.length}`;
  }
  if (!_teSchedCache.length) {
    list.innerHTML = '<p class="logs-empty">Nothing scheduled in this window. Use "+ Add" above to create an event or task.</p>';
    return;
  }
  if (!nodes.length) {
    list.innerHTML = `<p class="logs-empty">Nothing matches “${teEscapeHtml(q)}” in this window.</p>`;
    return;
  }
  try {
    list.innerHTML = nodes.map(n => {
      const id    = teEscapeHtml(n.id);
      const label = teEscapeHtml(n.label);
      const type  = teEscapeHtml(n.type);
      const when  = n.when ? `<span style="font-size: 0.85em; opacity: 0.8">${teEscapeHtml(teIsoToLocalFriendly(n.when))}</span>` : '<span style="opacity: 0.5; font-size: 0.85em">open</span>';
      const end   = n.end  ? `<span style="font-size: 0.85em; opacity: 0.7"> → ${teEscapeHtml(teIsoToLocalFriendly(n.end))}</span>` : '';
      const resolution = n.resolution
        ? `<span style="font-size: 0.85em; opacity: 0.7; padding: 1px 6px; border: 1px solid var(--border-subtle, #2a2a2a); border-radius: 3px">${teEscapeHtml(n.resolution)}</span>`
        : '';
      // For expanded occurrences of a recurring node, the resolve
      // buttons carry the occurrence date so the handler can hit the
      // per-occurrence endpoint (resolves THIS instance only, leaves
      // the rest of the series alive).
      const isOccurrence = !!n.__occurrence_of;
      // teLocalDateKey takes a Date and returns YYYY-MM-DD in local
      // TZ — same shape used everywhere else (resolution keys, the
      // calendar grid). Caches the Date so we only construct it once
      // instead of three times for the same ISO.
      const occDate = isOccurrence && n.when
        ? teLocalDateKey(new Date(n.when))
        : '';
      const occAttrs = isOccurrence
        ? ` data-occurrence-date="${teEscapeHtml(occDate)}"`
        : '';
      const recurringTag = isOccurrence
        ? ' <span style="font-size:0.7em;opacity:0.6;padding:1px 4px;border:1px solid var(--border-subtle,#2a2a2a);border-radius:3px">recurring</span>'
        : '';
      const resolveBtns = n.resolution ? '' : `
        <button class="btn-ghost te-sched-resolve" data-id="${id}" data-resolution="done"${occAttrs}      style="font-size: 0.8em; padding: 2px 8px">✓ done</button>
        <button class="btn-ghost te-sched-resolve" data-id="${id}" data-resolution="cancelled"${occAttrs} style="font-size: 0.8em; padding: 2px 8px">✕ cancel</button>`;
      return `
      <div style="padding: 8px 12px; border-bottom: 1px solid var(--border-subtle, #2a2a2a)">
        <div style="display: flex; gap: 8px; align-items: baseline; flex-wrap: wrap">
          <span style="font-size: 0.8em; opacity: 0.6; min-width: 4em">${type}</span>
          <strong style="flex: 1">${label}${recurringTag}</strong>
          ${resolution}
          ${resolveBtns}
          <button class="btn-ghost te-sched-delete" data-id="${id}" style="font-size: 0.8em; padding: 2px 8px" title="Permanently delete (cascades to edges)" aria-label="Permanently delete schedule item">${msIcon('delete')}</button>
        </div>
        <div style="margin-top: 2px">${when}${end}</div>
      </div>`;
    }).join('');
    list.querySelectorAll('.te-sched-resolve').forEach(btn => {
      btn.addEventListener('click', () => teResolveSchedule(
        btn.dataset.id,
        btn.dataset.resolution,
        btn.dataset.occurrenceDate || null,
      ));
    });
    list.querySelectorAll('.te-sched-delete').forEach(btn => {
      btn.addEventListener('click', () => teDeleteSchedule(btn.dataset.id));
    });
  } catch (err) {
    list.innerHTML = `<p class="logs-empty">Failed to render: ${teEscapeHtml(err.message)}</p>`;
  }
}

async function teResolveSchedule(id, resolution, occurrenceDate = null) {
  // If the item is an expanded occurrence (the resolve button carries
  // data-occurrence-date), route to the per-occurrence endpoint —
  // resolves THIS occurrence only and leaves the rest of the series
  // alive. Otherwise the regular resolve hits the whole node.
  try {
    const url = occurrenceDate
      ? `/api/temporal/schedule/${encodeURIComponent(id)}/resolve_occurrence`
      : `/api/temporal/schedule/${encodeURIComponent(id)}/resolve`;
    const body = occurrenceDate
      ? { occurrence_date: occurrenceDate, resolution }
      : { resolution };
    let r = await fetch(url, {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify(body),
    }).then(r => r.json());
    // Recurring anchor resolved without a specific date: the server
    // refuses to silently end the whole series. Ask which was meant —
    // one occurrence is the usual case (use that occurrence's own
    // button); confirming here means ending every future occurrence.
    if (r && r.ok === false && r.code === 'recurring_needs_scope') {
      const name = r.label ? `"${r.label}"` : 'This item';
      const endSeries = confirm(
        `${name} repeats. Marking it ${resolution} here ends the ENTIRE series — every future occurrence.\n\n` +
        `To ${resolution} just one date instead, use that occurrence's own button in the list.\n\n` +
        `End the whole series now?`
      );
      if (!endSeries) return;
      r = await fetch(url, {
        method:  'POST',
        headers: { 'Content-Type': 'application/json' },
        body:    JSON.stringify({ resolution, series: true }),
      }).then(r => r.json());
    }
    if (!r.ok) throw new Error(r.error || 'resolve failed');
    teReloadScheduleView();
  } catch (err) {
    alert(`Resolve failed: ${err.message}`);
  }
}

// ── Calendar view (Schedule tab toggle) ───────────────────────────
//
// Month-grid alternative to the linear schedule list. Same data
// source (/api/temporal/schedule), just rendered as a calendar with
// click-to-create. Recurring nodes expand server-side so the grid
// shows occurrences on their actual dates. The view-mode toggle
// mirrors the Knowledge-Editor graph List/Map pattern so the
// behaviour reads familiar.
//
// "Current month" tracked in module-level state — week navigation
// would be a natural extension but for the MVP we stay at month
// granularity (the lower scroll cost matters more than fine
// navigation, especially since the underlying schedule entries
// rarely move week-to-week).

let _teSchedView = 'list';
let _teCalCursor = null; // { year, month } — the month being displayed
const _DOW_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function teReloadScheduleView() {
  if (_teSchedView === 'calendar')  teLoadCalendar();
  else if (_teSchedView === 'map')  teLoadScheduleMap();
  else                              teLoadSchedule();
}

function teSetScheduleView(view) {
  if (view !== 'list' && view !== 'calendar' && view !== 'map') return;
  _teSchedView = view;
  for (const v of ['list', 'calendar', 'map']) {
    const btn = $(`te-sched-view-${v}`);
    btn.classList.toggle('ke-view-active', view === v);
    btn.setAttribute('aria-selected', view === v ? 'true' : 'false');
  }
  // The hours/window control bounds both the list and the map (calendar
  // paginates by month instead); hide it only on the calendar.
  $('te-sched-hours-label').classList.toggle('hidden', view === 'calendar');
  $('te-sched-list').classList.toggle('hidden',     view !== 'list');
  $('te-sched-calendar').classList.toggle('hidden', view !== 'calendar');
  $('te-sched-map').classList.toggle('hidden',      view !== 'map');
  if (view === 'calendar') {
    if (!_teCalCursor) teGotoCalendarToday();
    else teLoadCalendar();
  } else if (view === 'map') {
    teScheduleMapInstance();
    teLoadScheduleMap();
  }
}

// ── Schedule Map view — the consequence graph ─────────────────────
//
// The schedule's nodes (events / tasks / phases / states) and the
// causal-temporal edges between them, on the shared force-directed
// engine (graph-map.js — the same one behind the knowledge graph).
// This is the home for Unruh's consequence graph: the reason a graph
// was chosen over a flat table is so events can relate to each other,
// and this is where those relationships get seen and authored. The
// Familiar authors the same edges from its side via schedule_link.

const TE_EDGE_KINDS = ['causes', 'requires', 'depends_on', 'blocks', 'during', 'carries_forward', 'co_occurs_with'];

let _teSchedMap = null;
function teScheduleMapInstance() {
  if (_teSchedMap) return _teSchedMap;
  _teSchedMap = createGraphMap({
    canvas:    $('te-sched-canvas'),
    statusEl:  $('te-sched-map-status'),
    legendEl:  $('te-sched-legend'),
    tooltipEl: $('te-sched-tooltip'),
    isActive: () =>
      !$('temporal-modal').classList.contains('hidden') &&
      !$('te-sched-map').classList.contains('hidden'),
    onNodeClick:       (node, cx, cy) => teSchedOpenPopover(node, cx, cy),
    onBackgroundClick: () => teSchedClosePopover(),
    // Resolved items fade so the live ones read first.
    nodeColor: (n, hue) => n.resolution
      ? `hsla(${hue}, 30%, 45%, 0.55)`
      : `hsl(${hue}, 65%, 60%)`,
    // Consequence edges read their meaning at a glance: harm = red, help =
    // green, everything else hued by kind. Structural links keep the kind hue.
    edgeColor: (e, hue) => e.valence === 'harm' ? 'hsl(2, 72%, 55%)'
      : e.valence === 'help' ? 'hsl(140, 55%, 48%)'
      : `hsla(${hue}, 70%, 55%, 0.85)`,
    // Dashed = a consequence I'm PROJECTING (not yet observed); solid =
    // structural, or a consequence I've confirmed.
    edgeDash: e => (e.valence || e.condition) && e.observed !== true,
    tooltipEdgeHTML: (e, a, b) => {
      const bits = [];
      if (e.condition === 'on_resolve') bits.push('on resolve');
      else if (e.condition === 'on_lapse') bits.push('on lapse');
      if (e.valence) bits.push(e.valence === 'harm' ? 'harms' : e.valence === 'help' ? 'helps' : e.valence);
      if (Number.isFinite(Number(e.horizon_hours))) bits.push(`~${Math.round(Number(e.horizon_hours))}h`);
      if (e.observed) bits.push('observed'); else if (e.outcome === 'didnt_happen') bits.push("didn't happen"); else if (e.certainty) bits.push(`${e.certainty} certainty`);
      const verb = e.type === 'co_occurs_with' ? 'co-occurs' : (e.type || 'related');
      return `<div class="ke-graph-tooltip-title">${teEscapeHtml(verb)}</div>
        <div class="ke-graph-tooltip-sub">${teEscapeHtml(a ? (a.label ?? a.id) : e.fromId)} → ${teEscapeHtml(b ? (b.label ?? b.id) : e.toId)}</div>
        ${bits.length ? `<div class="ke-graph-tooltip-sub">${teEscapeHtml(bits.join(' · '))}</div>` : ''}`;
    },
    tooltipNodeHTML: n => {
      const time = n.when
        ? teIsoToLocalFriendly(n.when) + (n.end ? ' → ' + teIsoToLocalFriendly(n.end) : '')
        : 'no time set';
      return `<div class="ke-graph-tooltip-title">${teEscapeHtml(n.label ?? n.id)}</div>
        <div class="ke-graph-tooltip-sub">${teEscapeHtml(n.type ?? 'task')}${n.resolution ? ' · ' + teEscapeHtml(n.resolution) : ''}</div>
        <div class="ke-graph-tooltip-sub">${teEscapeHtml(time)}</div>`;
    },
  });
  _teSchedMap.init();
  $('te-sched-zoom-in') ?.addEventListener('click', () => _teSchedMap.zoomBy(1.25));
  $('te-sched-zoom-out')?.addEventListener('click', () => _teSchedMap.zoomBy(1 / 1.25));
  $('te-sched-zoom-fit')?.addEventListener('click', () => _teSchedMap.fit());
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !$('te-sched-popover').classList.contains('hidden')) {
      teSchedClosePopover();
    }
  });
  return _teSchedMap;
}

let _teSchedMapGen = 0;
async function teLoadScheduleMap() {
  const gen    = ++_teSchedMapGen;
  const status = $('te-sched-map-status');
  status.textContent = 'Loading…';
  status.classList.remove('hidden');
  const hours = Math.max(1, parseInt($('te-sched-hours')?.value, 10) || 48);
  const now   = new Date();
  const from  = teNaiveFromDate(new Date(now.getTime() - hours * 30 * 60_000));
  const to    = teNaiveFromDate(new Date(now.getTime() + hours * 30 * 60_000));
  try {
    const r = await fetch(`/api/temporal/schedule?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&limit=500`);
    if (gen !== _teSchedMapGen) return;
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    if (gen !== _teSchedMapGen) return;
    if (data.ok === false) throw new Error(data.error || 'unruh unavailable');
    // Window nodes + linked endpoints (undated consequence states, anchors
    // outside the window) — without linked, edges to them dangled and the
    // map engine dropped them, so the consequence graph looked empty.
    const nodes = [...(data.nodes || []), ...(data.linked || [])]
      .map(n => ({ ...n, type: n.type || 'task' }));
    // Engine edges want { id, fromId, toId, type }. Schedule edges carry
    // src / dst / kind — map them across (kind becomes the edge's type,
    // which the engine hues and the legend lists).
    const edges = (data.edges || []).map(e => ({
      id: e.id, fromId: e.src, toId: e.dst, type: e.kind,
      // Carry the consequence payload onto the engine edge so it can tint
      // by valence and dash projections, and the popover can read it back.
      valence: e.payload?.valence, condition: e.payload?.condition,
      horizon_hours: e.payload?.horizon_hours, severity: e.payload?.severity,
      certainty: e.payload?.certainty, observed: e.payload?.observed, outcome: e.payload?.outcome, note: e.payload?.note,
    }));
    const { empty } = teScheduleMapInstance().setData(nodes, edges);
    if (empty) { status.textContent = 'Nothing scheduled in this window. Add events/tasks, then connect them.'; return; }
    status.classList.add('hidden');
  } catch (err) {
    status.textContent = 'Failed to load schedule map: ' + (err.message || err);
  }
}

let _teSchedPopId = null;
function teSchedClosePopover() {
  const pop = $('te-sched-popover');
  if (pop) pop.classList.add('hidden');
  _teSchedPopId = null;
}

function teSchedPositionPopover(pop, clientX, clientY) {
  if (popoverAsSheet()) {
    pop.classList.add('ke-graph-popover-sheet');
    pop.style.left = ''; pop.style.top = '';
    return;
  }
  pop.classList.remove('ke-graph-popover-sheet');
  const r = $('te-sched-map').getBoundingClientRect();
  pop.style.left = `${(clientX - r.left) + 14}px`;
  pop.style.top  = `${(clientY - r.top)  + 14}px`;
  requestAnimationFrame(() => {
    const pr = pop.getBoundingClientRect();
    let nx = pr.left - r.left, ny = pr.top - r.top;
    if (pr.right  > r.right  - 6) nx = r.width  - pr.width  - 10;
    if (pr.bottom > r.bottom - 6) ny = r.height - pr.height - 10;
    pop.style.left = `${Math.max(6, nx)}px`;
    pop.style.top  = `${Math.max(6, ny)}px`;
  });
}

// Re-open the popover on the same node after a mutation reloads the map,
// unless the user has since clicked elsewhere.
function teSchedReopenAfterChange(nodeId, clientX, clientY) {
  if (_teSchedPopId !== nodeId) return;
  const refreshed = teScheduleMapInstance().getNode(nodeId);
  if (refreshed) teSchedOpenPopover(refreshed, clientX, clientY);
  else teSchedClosePopover();
}

function teSchedOpenPopover(node, clientX, clientY) {
  const map = teScheduleMapInstance();
  const pop = $('te-sched-popover');
  _teSchedPopId = node.id;
  pop.classList.remove('hidden');
  teSchedPositionPopover(pop, clientX, clientY);

  // The schedule window already carried every touching edge, so the
  // node's links come straight from the loaded map — no extra fetch.
  const edges  = map.edges.filter(e => e.fromId === node.id || e.toId === node.id);
  const others = map.nodes.filter(n => n.id !== node.id);
  const edgeRows = edges.map(e => {
    const out     = e.fromId === node.id;
    const otherId = out ? e.toId : e.fromId;
    const other   = map.getNode(otherId);
    const arrow   = out ? '→' : '←';
    const tBits = [];
    if (e.condition === 'on_resolve') tBits.push('if done');
    else if (e.condition === 'on_lapse') tBits.push('if skipped');
    if (e.valence) tBits.push(e.valence === 'harm' ? 'harms' : e.valence === 'help' ? 'helps' : e.valence);
    if (e.observed) tBits.push('observed'); else if (e.outcome === 'didnt_happen') tBits.push("didn't happen"); else if (e.certainty) tBits.push(`${e.certainty} certainty`);
    const tag = tBits.length ? ` <span class="te-edge-tag">[${teEscapeHtml(tBits.join(' · '))}]</span>` : '';
    return `<div class="ke-edge-row" data-edge-id="${teEscapeHtml(e.id)}">
      <span class="ke-edge-text">${arrow} ${teEscapeHtml(e.type)} ${arrow} <strong>${teEscapeHtml(other?.label ?? otherId)}</strong>${tag}</span>
      <button class="btn-ghost ke-danger te-edge-del" type="button" title="Remove link" aria-label="Remove link">${msIcon('close')}</button>
    </div>`;
  }).join('');
  const kindOptions   = TE_EDGE_KINDS.map(k => `<option value="${k}">${k}</option>`).join('');
  const targetOptions = others.map(n => `<option value="${teEscapeHtml(n.id)}">${teEscapeHtml(n.label ?? n.id)}</option>`).join('');
  const time = node.when
    ? teIsoToLocalFriendly(node.when) + (node.end ? ' → ' + teIsoToLocalFriendly(node.end) : '')
    : 'no time set';

  pop.innerHTML = `
    <div class="ke-graph-popover-head">
      <h3>${teEscapeHtml(node.label ?? node.id)}</h3>
      <button class="ke-graph-popover-close" type="button" aria-label="Close" id="te-sched-pop-close">✕</button>
    </div>
    <div class="ke-row-sub">${teEscapeHtml(node.type ?? 'task')}${node.resolution ? ' · ' + teEscapeHtml(node.resolution) : ''} · ${teEscapeHtml(time)}</div>
    <h4 class="ke-subhead">Consequence links (${edges.length})</h4>
    <div class="ke-edges">${edgeRows || '<p class="logs-empty">No links yet.</p>'}</div>
    ${others.length ? `<details class="ke-add-edge">
      <summary>+ connect to another item</summary>
      <div class="ke-add-edge-form">
        <label>this item <select class="te-ae-kind">${kindOptions}</select></label>
        <select class="te-ae-target">${targetOptions}</select>
        <details class="te-conseq-detail">
          <summary>consequence detail (optional)</summary>
          <div class="te-conseq-fields">
            <label>effect <select class="te-ae-valence"><option value="">—</option><option value="help">helps</option><option value="harm">harms</option><option value="neutral">neutral</option></select></label>
            <label>future <select class="te-ae-condition"><option value="">—</option><option value="on_resolve">if done</option><option value="on_lapse">if skipped</option><option value="unconditional">either way</option></select></label>
            <label>in ~hrs <input class="te-ae-horizon" type="number" min="0" step="1" style="width:5em"></label>
            <label>severity <select class="te-ae-severity"><option value="">—</option><option value="low">low</option><option value="medium">medium</option><option value="high">high</option></select></label>
            <label>certainty <select class="te-ae-certainty"><option value="">—</option><option value="low">low</option><option value="medium">medium</option><option value="high">high</option></select></label>
            <label class="te-ae-observed-l"><input class="te-ae-observed" type="checkbox"> already observed (not a projection)</label>
          </div>
        </details>
        <div class="ke-actions"><button class="btn-send te-ae-create" type="button">Add link</button></div>
      </div>
    </details>` : ''}
    <div class="ke-actions"><button id="te-sched-pop-del" class="btn-ghost ke-danger" type="button">Delete this item</button></div>`;

  pop.querySelector('#te-sched-pop-close').addEventListener('click', teSchedClosePopover);

  // src = this node; the relationship reads "this item {kind} target".
  pop.querySelector('.te-ae-create')?.addEventListener('click', async () => {
    const kind = pop.querySelector('.te-ae-kind').value;
    const dst  = pop.querySelector('.te-ae-target').value;
    if (!dst) return;
    const payload = {};
    const v    = pop.querySelector('.te-ae-valence')?.value;   if (v)    payload.valence   = v;
    const cond = pop.querySelector('.te-ae-condition')?.value; if (cond) payload.condition = cond;
    const hz   = pop.querySelector('.te-ae-horizon')?.value;   if (hz !== '' && Number.isFinite(+hz)) payload.horizon_hours = +hz;
    const sev  = pop.querySelector('.te-ae-severity')?.value;  if (sev)  payload.severity  = sev;
    const cert = pop.querySelector('.te-ae-certainty')?.value; if (cert) payload.certainty = cert;
    if (pop.querySelector('.te-ae-observed')?.checked) payload.observed = true;
    const body = { src: node.id, dst, kind };
    if (Object.keys(payload).length) body.payload = payload;
    const res = await fetch('/api/temporal/schedule/edge', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then(r => r.json()).catch(() => ({ ok: false }));
    if (!res.ok) { alert('Add link failed: ' + (res.error || 'one of the ids may be stale')); return; }
    await teLoadScheduleMap();
    teSchedReopenAfterChange(node.id, clientX, clientY);
  });

  pop.querySelectorAll('.te-edge-del').forEach(btn => {
    btn.addEventListener('click', async () => {
      const eid = btn.closest('.ke-edge-row')?.dataset.edgeId;
      if (!eid || !confirm('Remove this consequence link? The events themselves stay.')) return;
      const res = await fetch(`/api/temporal/schedule/edge/${encodeURIComponent(eid)}`, { method: 'DELETE' })
        .then(r => r.json()).catch(() => ({ ok: false }));
      if (!res.ok) { alert('Remove failed: ' + (res.error || '')); return; }
      await teLoadScheduleMap();
      teSchedReopenAfterChange(node.id, clientX, clientY);
    });
  });

  pop.querySelector('#te-sched-pop-del').addEventListener('click', async () => {
    if (!confirm('Delete this schedule item and its links?')) return;
    const res = await fetch(`/api/temporal/schedule/${encodeURIComponent(node.id)}`, { method: 'DELETE' })
      .then(r => r.json()).catch(() => ({ ok: false }));
    if (!res.ok) { alert('Delete failed: ' + (res.error || '')); return; }
    teSchedClosePopover();
    await teLoadScheduleMap();
  });
}

function teGotoCalendarToday() {
  const now = new Date();
  _teCalCursor = { year: now.getFullYear(), month: now.getMonth() };
  teLoadCalendar();
}

function teShiftCalendarMonth(delta) {
  if (!_teCalCursor) { teGotoCalendarToday(); return; }
  let { year, month } = _teCalCursor;
  month += delta;
  while (month < 0)   { month += 12; year -= 1; }
  while (month > 11)  { month -= 12; year += 1; }
  _teCalCursor = { year, month };
  teLoadCalendar();
}

// Local-TZ YYYY-MM-DD for a given Date — matches recurrence.js's
// localDateKey shape so per-occurrence resolutions key consistently.
function teLocalDateKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Compute the start of the calendar grid for a given month. Returns
// the Monday on-or-before the 1st of the month — gives us a clean
// 6-row × 7-col grid that always starts on Monday, with the prior
// month's tail filling the first row. (Localised to Monday-start
// because the reference instance runs in DE; flipping to Sunday-start is a one-line
// change if a setting ever surfaces.)
function teCalendarGridStart(year, month) {
  const first = new Date(year, month, 1);
  // JS getDay: 0=Sun, 1=Mon, ..., 6=Sat. Offset to Monday-start.
  const offsetFromMonday = (first.getDay() + 6) % 7;
  const start = new Date(first);
  start.setDate(first.getDate() - offsetFromMonday);
  return start;
}

async function teLoadCalendar() {
  const grid = $('te-cal-grid');
  const status = $('te-cal-status');
  if (!grid) return;
  if (!_teCalCursor) teGotoCalendarToday();
  const { year, month } = _teCalCursor;
  const monthName = ['January','February','March','April','May','June','July','August','September','October','November','December'][month];
  const titleEl = $('te-cal-title');
  if (titleEl) titleEl.textContent = `${monthName} ${year}`;
  if (status) status.textContent = 'Loading…';

  const gridStart = teCalendarGridStart(year, month);
  const gridEnd = new Date(gridStart);
  gridEnd.setDate(gridEnd.getDate() + 6 * 7); // 6 weeks
  const fromIso = teNaiveFromDate(gridStart);
  const toIso   = teNaiveFromDate(new Date(gridEnd.getTime() - 1));

  let nodes = [];
  try {
    const r = await fetch(`/api/temporal/schedule?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&limit=500`);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    if (data.ok === false) throw new Error(data.error || 'unruh unavailable');
    nodes = (data.nodes || []).filter(n => n.type !== 'phase'); // phases live in Routine
  } catch (err) {
    if (status) status.textContent = `Load failed: ${err.message}`;
    grid.innerHTML = '';
    return;
  }
  if (status) status.textContent = `${nodes.length} event(s) this view`;

  // Bucket events by local-TZ date key. Each cell renders its bucket.
  const byDay = new Map();
  for (const n of nodes) {
    if (!n.when) continue;
    const d = new Date(n.when);
    if (!Number.isFinite(d.getTime())) continue;
    const key = teLocalDateKey(d);
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(n);
  }
  // Sort each day's events by start time.
  for (const list of byDay.values()) {
    list.sort((a, b) => (a.when || '').localeCompare(b.when || ''));
  }

  // Render: weekday header + 6 × 7 = 42 day cells.
  const todayKey = teLocalDateKey(new Date());
  const parts = [];
  for (const dow of _DOW_LABELS) {
    parts.push(`<div class="te-cal-weekday">${dow}</div>`);
  }
  for (let i = 0; i < 42; i++) {
    const cellDate = new Date(gridStart);
    cellDate.setDate(gridStart.getDate() + i);
    const isOutOfMonth = cellDate.getMonth() !== month;
    const key = teLocalDateKey(cellDate);
    const isToday = key === todayKey;
    const events = byDay.get(key) || [];
    const eventLines = events.slice(0, 3).map(ev => {
      const cls = [`te-cal-event`, `type-${teEscapeHtml(ev.type || 'event')}`];
      if (ev.__occurrence_of) cls.push('recurring');
      if (ev.resolution)      cls.push('resolved');
      const time = ev.when ? teEscapeHtml(teIsoToLocalHhMm(ev.when)) : '';
      return `<div class="${cls.join(' ')}" title="${teEscapeHtml(ev.label || '')}${time ? ' · ' + time : ''}">${time ? `${time} ` : ''}${teEscapeHtml(ev.label || '')}</div>`;
    }).join('');
    const more = events.length > 3 ? `<div class="te-cal-more">+${events.length - 3} more</div>` : '';
    const cellCls = ['te-cal-day'];
    if (isOutOfMonth) cellCls.push('out-of-month');
    if (isToday)      cellCls.push('today');
    parts.push(`
      <div class="${cellCls.join(' ')}" data-date="${key}" role="button" tabindex="0" aria-label="${key}${events.length ? `, ${events.length} event(s)` : ''}">
        <span class="te-cal-day-num">${cellDate.getDate()}</span>
        ${eventLines}${more}
      </div>
    `);
  }
  grid.innerHTML = parts.join('');

  // Click a day cell → open the create-schedule form with the date
  // pre-filled to that day at 9am (sensible default; user adjusts).
  grid.querySelectorAll('.te-cal-day').forEach(cell => {
    const openCreate = () => teOpenCalendarCreate(cell.dataset.date);
    cell.addEventListener('click', openCreate);
    cell.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openCreate(); }
    });
  });
}

function teOpenCalendarCreate(dateKey) {
  // Switch back to the list view so the create form is visible and
  // the user sees the result land. (The form lives in the list-view
  // DOM region; opening it while calendar is shown would scroll
  // somewhere unhelpful.)
  teSetScheduleView('list');
  teToggleScheduleForm(true);
  // Pre-fill the datetime-local input with the chosen day at 9am
  // local. teDatetimeLocalToNaive handles the conversion when the
  // user saves.
  const whenInput = $('te-sched-when');
  if (whenInput && dateKey) {
    whenInput.value = `${dateKey}T09:00`;
  }
}

async function teDeleteSchedule(id) {
  if (!confirm('Permanently delete this schedule node? Any edges referencing it will also be removed.')) return;
  try {
    const r = await fetch(`/api/temporal/schedule/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(r => r.json());
    if (!r.ok) throw new Error(r.error || 'delete failed');
    teReloadScheduleView();
  } catch (err) {
    alert(`Delete failed: ${err.message}`);
  }
}

function teToggleScheduleForm(show) {
  const form = $('te-sched-form');
  if (!form) return;
  form.style.display = show ? '' : 'none';
  if (show) {
    $('te-sched-label').value = '';
    $('te-sched-when').value  = '';
    $('te-sched-end').value   = '';
    $('te-sched-type').value  = 'event';
    const stakes = $('te-sched-stakes');
    if (stakes) stakes.value = '';
    const repeat = $('te-sched-repeat');
    if (repeat) repeat.value = '';
    const obstacles = $('te-sched-obstacles');
    if (obstacles) obstacles.value = '';
    setTimeout(() => $('te-sched-label')?.focus(), 0);
  }
}

// Map the UI repeat presets to payload.recurrence objects the
// expander understands. Kept tiny: the dropdown only offers the
// patterns the bare-minimum spec called out. Custom RRULEs / nth-
// weekday with weekday-not-Friday-or-Sunday are advanced enough
// that the Familiar's BUILTIN_TOOL is the right entry point, not
// a casual UI selector.
function teRepeatToRecurrence(preset) {
  switch (preset) {
    case 'daily':            return { freq: 'daily' };
    case 'weekly':           return { freq: 'weekly' };
    case 'monthly':          return { freq: 'monthly' };
    case 'yearly':           return { freq: 'yearly' };
    case 'monthly_last_fri': return { freq: 'monthly', bysetpos: -1, byweekday: 5 };
    case 'monthly_last_sun': return { freq: 'monthly', bysetpos: -1, byweekday: 0 };
    default:                 return null;
  }
}

async function teSaveScheduleNode() {
  const type  = $('te-sched-type').value;
  const label = $('te-sched-label').value.trim();
  // <input type="datetime-local"> hands back "YYYY-MM-DDTHH:MM" (no
  // offset, interpreted as user's local time). Keep it LOCAL-NAIVE —
  // teDatetimeLocalToNaive strips any offset so the server stores the
  // ward's plain wall-clock (Unruh's time model; no toISOString here).
  const whenLocal = $('te-sched-when').value;
  const endLocal  = $('te-sched-end').value;
  const when = teDatetimeLocalToNaive(whenLocal);
  const end  = teDatetimeLocalToNaive(endLocal);
  if (!label) { alert('Label is required.'); return; }
  // Reminders MUST have a fire time — the Python layer would reject
  // the create otherwise, but failing fast here is friendlier.
  if (type === 'reminder' && !when) {
    alert('Reminders need a "When" time so they know when to fire.');
    return;
  }
  if (type !== 'task' && !when) {
    alert(`A "${type}" needs a "When" time. Tasks are the only type that can be open-ended.`);
    return;
  }
  const stakesTier = $('te-sched-stakes')?.value || '';
  const repeatPreset = $('te-sched-repeat')?.value || '';
  const recurrence = teRepeatToRecurrence(repeatPreset);
  const obstacleTags = String($('te-sched-obstacles')?.value || '')
    .split(/[,\n]/).map(t => t.trim().toLowerCase()).filter(Boolean).slice(0, 8);
  const payload = {};
  if (stakesTier)  payload.stakes_tier = stakesTier;
  if (recurrence)  payload.recurrence  = recurrence;
  if (obstacleTags.length) payload.obstacle_tags = obstacleTags;
  const hasPayload = Object.keys(payload).length > 0;
  try {
    const r = await fetch('/api/temporal/schedule', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({
        type, label, when, end,
        ...(hasPayload ? { payload } : {}),
      }),
    }).then(r => r.json());
    if (!r.ok) throw new Error(r.error || 'create failed');
    teToggleScheduleForm(false);
    teReloadScheduleView();
  } catch (err) {
    alert(`Create failed: ${err.message}`);
  }
}

// ── Routine tab (M9b) — phase nodes only ──────────────────────────

async function teLoadRoutine() {
  const list = $('te-routine-list');
  if (!list) return;
  list.innerHTML = '<p class="logs-empty">Loading…</p>';
  try {
    // Date-independent endpoint — phases recur daily, but their stored
    // when_ts carries the date they were added. Using the windowed
    // /api/temporal/schedule endpoint silently hid every phase the day
    // after it was created. /api/temporal/phases ignores the date and
    // returns all live phases.
    const r = await fetch('/api/temporal/phases');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    if (data.ok === false) throw new Error(data.error || 'unruh unavailable');
    // Dedupe by label (multiple edits to the same phase produce
    // multiple rows; keep the latest by when_ts string).
    const byLabel = new Map();
    for (const n of (data.phases || [])) {
      const prev = byLabel.get(n.label);
      if (!prev || (n.when || '') > (prev.when || '')) byLabel.set(n.label, n);
    }
    const phases = Array.from(byLabel.values()).sort((a, b) => {
      // Sort by local time-of-day via getHours() — Date parses both
      // local-naive rows and any legacy offset-bearing row correctly.
      // Slicing the ISO string instead would sort a legacy offset row
      // by the wrong hour.
      const da = new Date(a.when || 0); const db = new Date(b.when || 0);
      const ta = da.getHours() * 60 + da.getMinutes();
      const tb = db.getHours() * 60 + db.getMinutes();
      return ta - tb;
    });

    const routineSummary = $('te-routine-summary');
    if (routineSummary) routineSummary.textContent = `${phases.length} phase(s)`;
    if (!phases.length) {
      list.innerHTML = '<p class="logs-empty">No routine phases yet. Run <code>uv run unruh seed-routine</code> (in the unruh/ dir) to seed defaults.</p>';
      return;
    }
    list.innerHTML = phases.map(p => {
      const id      = teEscapeHtml(p.id);
      const label   = teEscapeHtml(p.label);
      const texture = teEscapeHtml(p.payload?.texture ?? '');
      // Phases recur daily by default — that's the original Routine
      // contract. A payload.recurrence on a phase overrides that
      // (e.g. "weekly Sunday review block", "monthly retrospective").
      // Surface the cadence as a small tag so users can see at a
      // glance which phases land every day vs. only some days.
      const recur = p.payload?.recurrence;
      const recurLabel = !recur ? 'daily'
        : recur.freq === 'daily'   ? (recur.interval > 1 ? `every ${recur.interval} days` : 'daily')
        : recur.freq === 'weekly'  ? (recur.interval > 1 ? `every ${recur.interval} weeks` : 'weekly')
        : recur.freq === 'monthly' ? (recur.bysetpos === -1 ? 'monthly (last weekday)' : 'monthly')
        : recur.freq === 'yearly'  ? 'yearly'
        : recur.freq || 'recurring';
      const recurTag = recurLabel === 'daily'
        ? ''
        : ` <span style="font-size:0.7em;opacity:0.7;padding:1px 5px;border:1px solid var(--border-subtle,#2a2a2a);border-radius:3px">${teEscapeHtml(recurLabel)}</span>`;
      // Show time-of-day in the user's local clock via teIsoToLocalHhMm.
      // Storage is LOCAL-NAIVE; Date also handles legacy offset-bearing
      // rows, so this reads correctly for both. A raw ISO-string slice
      // would print the wrong hour for a legacy offset row.
      const whenT   = teEscapeHtml(teIsoToLocalHhMm(p.when));
      const endT    = teEscapeHtml(teIsoToLocalHhMm(p.end));
      return `
      <div data-phase-id="${id}" style="padding: 10px 12px; border-bottom: 1px solid var(--border-subtle, #2a2a2a)">
        <div style="display: flex; gap: 8px; align-items: baseline">
          <strong style="flex: 1" class="te-phase-label" data-id="${id}" data-field="label">${label}${recurTag}</strong>
          <span style="font-family: monospace; opacity: 0.85" class="te-phase-time">
            <span class="te-phase-when" data-id="${id}" data-field="when">${whenT}</span> –
            <span class="te-phase-end"  data-id="${id}" data-field="end">${endT}</span>
          </span>
          <button class="btn-ghost te-phase-edit" data-id="${id}" style="font-size: 0.8em; padding: 2px 8px">Edit</button>
        </div>
        ${texture ? `<div style="font-size: 0.9em; opacity: 0.75; margin-top: 4px; font-style: italic">${texture}</div>` : ''}
      </div>`;
    }).join('');
    list.querySelectorAll('.te-phase-edit').forEach(btn => {
      btn.addEventListener('click', () => teEditPhase(btn.dataset.id, phases.find(p => p.id === btn.dataset.id)));
    });
  } catch (err) {
    list.innerHTML = `<p class="logs-empty">Failed to load: ${teEscapeHtml(err.message)}</p>`;
  }
  // The Familiar's own rounds ride the same refresh (read-only view).
  teLoadRounds();
}

// The Familiar's rounds (Initiative Pass 3): a read-only view of the standing
// rounds the Familiar keeps, honouring its own visibility choice. Private
// rounds are counted but their contents withheld — the Familiar decides
// what's legible here; we never expose a hidden round's text.
async function teLoadRounds() {
  const el = $('te-rounds-list');
  if (!el) return;
  el.innerHTML = '<p class="logs-empty">Loading…</p>';
  try {
    const r = await fetch('/api/rounds');
    const data = await r.json();
    const rounds = Array.isArray(data.rounds) ? data.rounds : [];
    const hidden = Number(data.hidden_count) || 0;
    if (!rounds.length && !hidden) {
      el.innerHTML = '<p class="logs-empty">No standing rounds yet — your Familiar hasn\'t set any self-maintenance routines for itself.</p>';
      return;
    }
    const byPhase = new Map();
    for (const rd of rounds) {
      const p = rd.phase || 'anytime';
      if (!byPhase.has(p)) byPhase.set(p, []);
      byPhase.get(p).push(rd);
    }
    const groups = [...byPhase.entries()].map(([phase, items]) => `
      <div style="margin-bottom:8px">
        <div style="font-size:0.82em; text-transform:uppercase; letter-spacing:0.04em; opacity:0.6">${teEscapeHtml(phase)}</div>
        ${items.map(it => `<div style="padding:3px 0">• ${teEscapeHtml(it.what)}</div>`).join('')}
      </div>`).join('');
    const hiddenNote = hidden
      ? `<div class="field-hint" style="margin-top:6px; font-style:italic">Your Familiar keeps ${hidden} round${hidden === 1 ? '' : 's'} privately — you know ${hidden === 1 ? 'it exists' : 'they exist'}, but ${hidden === 1 ? 'its' : 'their'} contents are theirs.</div>`
      : '';
    el.innerHTML = (groups || '') + hiddenNote;
  } catch (err) {
    el.innerHTML = `<p class="logs-empty">Failed to load rounds: ${teEscapeHtml(err.message)}</p>`;
  }
}

// ── Loops & logs ("Is my Familiar alive?") ──────────────────────────
// A ward-facing console: which background loops are actually running
// (GET /api/health), plus their own decision logs, so a quiet Familiar
// and a stuck one don't look the same from here. Each log's raw fetch is
// cached so a per-log filter box re-renders instantly on every keystroke
// instead of re-fetching (the shared list-search pattern).
const LOOPS_TABS = ['noticing', 'sittings', 'reachout', 'triage', 'pagewatch', 'discord', 'turns', 'butler', 'calls', 'vision'];
const LOOPS_LOG_ENDPOINTS = {
  noticing:  '/api/noticing-events',
  sittings:  '/api/project-sittings',
  reachout:  '/api/reachout-events',
  triage:    '/api/triage-events',
  pagewatch: '/api/page-watch-events',
  discord:   '/api/discord-writes',
  turns:     '/api/turn-diagnostics',
  butler:    '/api/butler-orders',
  calls:     '/api/model-calls?limit=300',
  vision:    '/api/vision-events',
};
// kind -> array (loaded) | null (failed — distinct from "loaded, empty") | undefined (not yet loaded)
let _loopsLogCache = {};

// Run a consolidation pass on demand from the Automation pane. `which` is
// 'ponderings' (fold old ponderings into digests) or 'memory' (memory lifecycle
// = the daily→weekly→monthly roll-up + hygiene). Disables both buttons while one
// runs and reports the outcome in the shared status hint.
async function runConsolidationNow(which) {
  const btnIds = ['consolidate-ponderings-btn', 'consolidate-restore-btn', 'consolidate-memory-btn'];
  const btnId = which === 'ponderings' ? 'consolidate-ponderings-btn'
              : which === 'restore'    ? 'consolidate-restore-btn'
              : 'consolidate-memory-btn';
  const btn = $(btnId);
  const status = $('consolidate-now-status');
  const original = btn ? btn.textContent : '';
  const url  = which === 'ponderings' ? '/api/pondering/consolidate'
             : which === 'restore'    ? '/api/pondering/consolidate/restore'
             : '/api/entity/lifecycle';
  const body = which === 'memory' ? JSON.stringify({ force: true }) : null;
  btnIds.forEach(id => { const b = $(id); if (b) b.disabled = true; });
  if (btn) btn.textContent = 'Working…';
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ?? undefined,
    });
    const d = await res.json().catch(() => ({}));
    let msg;
    if (which === 'ponderings') {
      if (d && d.ok === false) {
        msg = `Couldn't fold ponderings: ${d.error || 'unknown error'}.`;
      } else {
        const parts = [];
        if (d && d.months) parts.push(`folded ${d.entries} pondering${d.entries === 1 ? '' : 's'} across ${d.months} month${d.months === 1 ? '' : 's'} into digests`);
        if (d && d.years)  parts.push(`folded ${d.digests} month-digest${d.digests === 1 ? '' : 's'} across ${d.years} year${d.years === 1 ? '' : 's'} into yearbooks`);
        msg = parts.length ? `Done — ${parts.join(', and ')}.`
                           : 'Nothing to fold yet — no past month or completed year has enough to consolidate.';
      }
    } else if (which === 'restore') {
      msg = (d && d.ok === false) ? `Couldn't restore: ${d.error || 'unknown error'}.`
          : d && d.restored ? `Done — put ${d.restored} entr${d.restored === 1 ? 'y' : 'ies'} from ${d.monthPrefix} back, and dropped that fold.`
          : 'Nothing to restore — no archived fold to put back.';
    } else {
      msg = (d && d.ok === false) ? `Couldn't run the memory lifecycle: ${d.error || 'the memory store didn\'t respond'}.`
          : 'Done — the memory lifecycle pass has run.';
    }
    if (status) status.textContent = msg;
  } catch (err) {
    if (status) status.textContent = `That didn't go through: ${err.message}.`;
  } finally {
    btnIds.forEach(id => { const b = $(id); if (b) b.disabled = false; });
    if (btn) btn.textContent = original;
  }
}

// Identity cleanup suggestions (0.14.78), read-only: what the memory upkeep
// proposed moving out of my Familiar's identity, and what it decided. The
// Familiar applies or dismisses each one with its own tools, never from here.
const CLEANUP_STATUS_LABEL = {
  open: 'Waiting on your Familiar', applied: 'Moved to a standing fact',
  dismissed: 'Kept in identity', stale: 'No longer applies (the passage changed)',
};
async function runCleanupProposalsView() {
  const list = $('cleanup-proposals-list');
  if (!list) return;
  list.innerHTML = '<div class="field-hint">Loading…</div>';
  try {
    const res = await fetch('/api/identity-cleanup-proposals?all=1');
    const d = await res.json().catch(() => ({}));
    if (!d || d.ok === false) { list.innerHTML = `<div class="field-hint">Couldn't load the suggestions: ${esc(d?.error || 'the memory store didn\'t respond')}.</div>`; return; }
    const rows = Array.isArray(d.items) ? d.items : [];
    if (!rows.length) { list.innerHTML = '<div class="field-hint">No suggestions yet.</div>'; return; }
    list.innerHTML = rows.map(p => {
      const where = p.register === 'me' ? 'a standing fact about your Familiar' : 'a standing fact about you';
      const care = p.care_weight === 'high' ? ' (high-care)' : '';
      const when = (p.resolved_at || p.created_at) ? new Date(p.resolved_at || p.created_at).toLocaleString() : '';
      const fact = p.fact && p.fact.trim() !== String(p.passage || '').trim()
        ? `<div style="margin-top:4px"><span class="field-hint">Would become:</span> ${esc(p.fact)}</div>` : '';
      return `<div style="border:1px solid var(--border);border-radius:8px;padding:10px;margin-bottom:8px">
        <div class="field-hint">${esc(CLEANUP_STATUS_LABEL[p.status] || p.status)} · ${esc(p.category)}/${esc(p.filename)} → ${esc(where + care)}${when ? ` · ${esc(when)}` : ''}</div>
        <div style="white-space:pre-wrap;margin-top:4px">${esc(p.passage || '')}</div>
        ${fact}
        ${p.why ? `<div class="field-hint" style="margin-top:4px">Why: ${esc(p.why)}</div>` : ''}
      </div>`;
    }).join('');
  } catch (err) {
    list.innerHTML = `<div class="field-hint">Couldn't load the suggestions: ${esc(err.message)}.</div>`;
  }
}

// Identity canary stamps (0.14.79), read-only: each stamp my Familiar
// registered, how it checks out right now, and recent state changes.
const CANARY_STATE_LABEL = {
  ok: 'Checks out', 'not-in-room': 'Checks out', gated: 'Checks out',
  missing: 'Missing from its file', changed: 'Changed (not word for word any more)',
  duplicated: 'In its file more than once', 'not-last': 'No longer last',
  'not-injected': "Didn't reach the identity that goes out",
};
async function runIdentityCanariesView() {
  const list = $('identity-canaries-list');
  if (!list) return;
  list.innerHTML = '<div class="field-hint">Checking…</div>';
  try {
    const res = await fetch('/api/identity-canaries');
    const d = await res.json().catch(() => ({}));
    if (!d || d.ok === false) { list.innerHTML = `<div class="field-hint">Couldn't check the stamps: ${esc(d?.error || 'the memory store didn\'t respond')}.</div>`; return; }
    const items = Array.isArray(d.items) ? d.items : [];
    const events = Array.isArray(d.events) ? d.events : [];
    if (!items.length) { list.innerHTML = '<div class="field-hint">Your Familiar hasn\'t registered any canary stamps yet.</div>'; return; }
    const rows = items.map(c => {
      const fine = ['ok', 'not-in-room', 'gated'].includes(c.state);
      return `<div style="border:1px solid var(--border);border-radius:8px;padding:10px;margin-bottom:8px">
        <div><strong>${esc(c.label)}</strong> · ${esc(c.category)}/${esc(c.filename)}${c.at_end ? ' · marks the end of its identity' : ''}</div>
        <div class="field-hint" style="margin-top:4px">${fine ? '✓' : '⚠'} ${esc(CANARY_STATE_LABEL[c.state] || c.state)}</div>
      </div>`;
    }).join('');
    const recent = events.length
      ? `<div class="field-hint" style="margin-top:4px">Recent changes:</div>` + events.slice(0, 10).map(e =>
          `<div class="field-hint">${esc(new Date(e.at).toLocaleString())} · "${esc(e.label)}" → ${esc(CANARY_STATE_LABEL[e.state] || e.state)} (${esc(e.surface || '')})</div>`).join('')
      : '';
    list.innerHTML = rows + recent;
  } catch (err) {
    list.innerHTML = `<div class="field-hint">Couldn't check the stamps: ${esc(err.message)}.</div>`;
  }
}

// Memory quarantine (memory-integrity Stage 1): fetch the held items and render
// each with Keep / Discard. Nothing here has been written to memory — Keep writes
// it (a false alarm), Discard drops it for good.
async function runQuarantineReview() {
  const list = $('quarantine-list');
  if (!list) return;
  list.innerHTML = '<div class="field-hint">Loading…</div>';
  try {
    const res = await fetch('/api/memory-quarantine');
    const d = await res.json().catch(() => ({}));
    const rows = (d && d.ok && Array.isArray(d.records)) ? d.records : [];
    if (!rows.length) { list.innerHTML = '<div class="field-hint">Nothing held — no memories have been set aside.</div>'; return; }
    list.innerHTML = rows.map(r => {
      const when = r.heldAt ? new Date(r.heldAt).toLocaleString() : '';
      const why  = Array.isArray(r.patterns) && r.patterns.length ? r.patterns.join(', ') : 'suspect';
      const src  = r.provenance && r.provenance.audienceTag ? r.provenance.audienceTag : 'a shared room';
      return `<div class="quarantine-item" data-id="${esc(r.id)}" style="border:1px solid var(--border);border-radius:8px;padding:10px;margin-bottom:8px">
        <div style="white-space:pre-wrap">${esc(r.factText || '')}</div>
        <div class="field-hint" style="margin-top:4px">Held ${esc(when)} · from ${esc(src)} · flagged: ${esc(why)}</div>
        <div style="display:flex;gap:8px;margin-top:8px">
          <button class="btn-secondary" type="button" data-q-keep="${esc(r.id)}">Keep</button>
          <button class="btn-ghost" type="button" data-q-discard="${esc(r.id)}">Discard</button>
        </div>
      </div>`;
    }).join('');
    list.querySelectorAll('[data-q-keep]').forEach(b => b.addEventListener('click', () => quarantineAct(b.dataset.qKeep, 'release')));
    list.querySelectorAll('[data-q-discard]').forEach(b => b.addEventListener('click', () => quarantineAct(b.dataset.qDiscard, 'discard')));
  } catch (err) {
    list.innerHTML = `<div class="field-hint">Couldn't load the quarantine: ${esc(err.message)}.</div>`;
  }
}

async function quarantineAct(id, action) {
  const item = document.querySelector(`.quarantine-item[data-id="${CSS.escape(id)}"]`);
  if (item) item.querySelectorAll('button').forEach(b => b.disabled = true);
  try {
    const res = await fetch(`/api/memory-quarantine/${encodeURIComponent(id)}/${action}`, { method: 'POST' });
    const d = await res.json().catch(() => ({}));
    if (d && d.ok) {
      if (item) { item.style.opacity = '0.5'; item.innerHTML = `<div class="field-hint">${action === 'release' ? 'Kept — written to memory.' : 'Discarded.'}</div>`; }
    } else if (item) {
      item.querySelectorAll('button').forEach(b => b.disabled = false);
      const note = document.createElement('div'); note.className = 'field-hint';
      note.textContent = `Didn't go through: ${d.error || 'unknown error'}.`; item.appendChild(note);
    }
  } catch (err) {
    if (item) { item.querySelectorAll('button').forEach(b => b.disabled = false); }
  }
}

function openLoopsHealthModal() {
  $('loops-health-modal')?.classList.remove('hidden');
  loopsSwitchTab('noticing');
  loadLoopsHealth();
}
function closeLoopsHealthModal() {
  $('loops-health-modal')?.classList.add('hidden');
}

function loopsSwitchTab(name) {
  if (!LOOPS_TABS.includes(name)) return;
  for (const t of LOOPS_TABS) {
    const btn  = document.querySelector(`[data-loops-tab="${t}"]`);
    const pane = $(`loops-pane-${t}`);
    if (btn)  btn.classList.toggle('ke-tab-active',  t === name);
    if (pane) pane.classList.toggle('ke-pane-active', t === name);
  }
  if (!(name in _loopsLogCache)) loadLoopsLog(name);
}

async function loadLoopsHealth({ force = false } = {}) {
  await Promise.all([
    loadLoopsStatus(),
    ...LOOPS_TABS.filter(t => force || !(t in _loopsLogCache)).map(t => loadLoopsLog(t)),
  ]);
}

// Names shown for each GET /api/health loops.* key — see server.js's
// health route for the canonical key set.
const LOOPS_STATUS_NAMES = {
  pondering: 'Pondering', noticing: 'Noticing', reachout: 'Warm reach-out',
  memorySweep: 'Memory sweep', gcalSync: 'Google Calendar sync', pageWatch: 'Page watch',
};

async function loadLoopsStatus() {
  const el = $('loops-status-row');
  if (!el) return;
  el.innerHTML = '<p class="logs-empty">Loading…</p>';
  try {
    const r = await fetch('/api/health');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    const loops = (data?.loops && typeof data.loops === 'object') ? data.loops : {};
    const keys = Object.keys(LOOPS_STATUS_NAMES).filter(k => k in loops);
    if (!keys.length) { el.innerHTML = '<p class="logs-empty">No loop status reported by /api/health.</p>'; return; }
    el.innerHTML = keys.map(k => {
      const up   = !!loops[k];
      const word = up ? 'up' : 'down';
      const name = teEscapeHtml(LOOPS_STATUS_NAMES[k]);
      return `<span class="loops-status-item">
        <span class="loops-dot ${up ? 'ok' : 'err'}" role="img" aria-label="${name}: ${word}" title="${name}: ${word}">●</span>
        ${name} <span class="loops-status-word">(${word})</span>
      </span>`;
    }).join('');
  } catch {
    el.innerHTML = '<p class="logs-empty">Couldn’t reach /api/health — loop status unavailable right now.</p>';
  }
}

// How well each provider's cache works (cache-rates.js), as two small tables.
// `nameOf` turns a provider's id into the name my human picks it by.
function cacheRatesHtml(rates, nameOf = (p) => p) {
  if (!rates?.providers?.length) return '';
  const size = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : `${Math.round(n / 1000)} K`);
  const share = (n) => (n == null ? '–' : `${n}%`);
  const cells = (r) => (r.requests
    ? `<td>${size(r.input)}</td><td>${share(r.share)}</td><td>${share(r.kept)}</td>`
    : '<td colspan="3">doesn’t say</td>');
  const heads = '<th scope="col">Provider</th><th scope="col">Tokens sent</th><th scope="col">From cache</th><th scope="col">Of what could be</th>';
  const name = (r) => `<th scope="row">${teEscapeHtml(nameOf(r.provider))}</th>`;
  return `
    <div class="cache-rates-scroll"><table class="cache-rates-table"><caption>Cache, last 7 days</caption>
      <thead><tr>${heads}</tr></thead>
      <tbody>${rates.providers.map(r => `<tr>${name(r)}${cells(r)}</tr>`).join('')}</tbody></table></div>
    <p class="field-hint hint-keep">“Of what could be” only counts text the provider had just seen, up to five minutes before. Compare providers by that one.</p>
    <details><summary>Day by day</summary>
      <div class="cache-rates-scroll"><table class="cache-rates-table">
        <thead><tr><th scope="col">Day</th>${heads}</tr></thead>
        <tbody>${rates.days.map(r => `<tr><td>${teEscapeHtml(r.day)}</td>${name(r)}${cells(r)}</tr>`).join('')}</tbody></table></div>
    </details>`;
}

async function loadCacheRates() {
  const el = $('cache-rates');
  if (!el) return;
  try {
    const r = await fetch('/api/cache-rates');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const names = Object.fromEntries([...document.querySelectorAll('#provider-select option')].map(o => [o.value, o.textContent.trim()]));
    el.innerHTML = cacheRatesHtml(await r.json(), (p) => names[p] || p);
  } catch { el.innerHTML = ''; }   // the request list below still shows
}

async function loadLoopsLog(kind) {
  if (kind === 'calls') loadCacheRates();
  const list = $(`loops-list-${kind}`);
  if (list) list.innerHTML = '<p class="logs-empty">Loading…</p>';
  try {
    const r = await fetch(LOOPS_LOG_ENDPOINTS[kind]);
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    _loopsLogCache[kind] = Array.isArray(data) ? data : [];
  } catch {
    // A failed fetch degrades only THIS log — the other four render fine.
    _loopsLogCache[kind] = null;
  }
  renderLoopsLog(kind);
}

// Each log carries different fields (see cerebellum.js's appendXEventLog
// call sites and discord-write-log.js) — this is the one place that reads
// them into a common { at, label, meta, reason } shape for rendering.
function loopsRowSummary(kind, e) {
  const at = e.loggedAt || e.at || e.ts || null;
  if (kind === 'noticing') {
    const label = e.acted ? 'acted' : (e.reason || 'looked');
    const bits = [];
    if (Array.isArray(e.toolsCalled) && e.toolsCalled.length) bits.push(`tools: ${e.toolsCalled.join(', ')}`);
    if (e.threatTier) bits.push(`threat: ${e.threatTier}`);
    if (e.error) bits.push(`error: ${e.error}`);
    const reason = Array.isArray(e.wakeConditions) && e.wakeConditions.length
      ? `Woken by: ${e.wakeConditions.join(', ')}` : '';
    return { at, label, meta: bits.join(' · '), reason };
  }
  if (kind === 'reachout') {
    const REASONS = {
      reached_ward: 'reached out to my human', reached_villager: `reached out to ${e.villager || 'a villager'}`,
      llm_said_wait: 'considered, chose to wait', delivery_failed: 'delivery failed',
      unknown_villager: 'unknown villager', rate_limited: 'rate limited',
      ward_active: 'stood down — my human is active',
    };
    return { at, label: REASONS[e.reason] || (e.reason || '—'), meta: e.error ? `error: ${e.error}` : '', reason: e.messagePreview || '' };
  }
  if (kind === 'sittings') {
    const word = { done: 'finished', progress: 'got further with', blocked: 'got stuck on' };
    const rs = Array.isArray(e.results) ? e.results : [];
    const named = (r) => { const w = String(r.what || r.id); return w.length > 120 ? `${w.slice(0, 119)}…` : w; };
    const label = rs.length ? rs.map(r => `${word[r.outcome] || r.outcome}: ${named(r)}`).join(' · ') : (e.error ? 'didn\'t get going' : 'nothing written down');
    const n = Array.isArray(e.tools) ? e.tools.length : 0;
    const bits = [`${n} tool call${n === 1 ? '' : 's'}`, Number.isFinite(e.ms) ? `${Math.max(1, Math.round(e.ms / 60000))} min` : ''];
    if (Number.isFinite(e.usage?.prompt_tokens)) bits.push(`${Math.round((e.usage.prompt_tokens + (e.usage.completion_tokens || 0)) / 1000)}k tokens`);
    if (e.connection) bits.push(e.connection);
    if (e.timedOut) bits.push('ran out of time');
    return { at, label, meta: bits.filter(Boolean).join(' · '), reason: rs.map(r => r.note).filter(Boolean).join('\n') || e.error || '' };
  }
  if (kind === 'triage') {
    const label = e.acted ? 'reached out' : (e.reason === 'llm_said_wait' ? 'considered, chose to wait' : (e.reason || '—'));
    const bits = [];
    if (e.threat?.tier) bits.push(`threat: ${e.threat.tier}`);
    if (Number.isFinite(e.silenceMs)) bits.push(`silence: ${Math.round(e.silenceMs / 60000)}min`);
    return { at, label, meta: bits.join(' · '), reason: [e.decision?.message, e.decision?.contactProblem].filter(Boolean).join('\n') };
  }
  if (kind === 'pagewatch') {
    return {
      at, label: `checked ${e.checked ?? 0}, changed ${e.changed ?? 0}, surfaced ${e.surfaced ?? 0}`,
      meta: e.failed ? `${e.failed} failed` : '', reason: '',
    };
  }
  if (kind === 'discord') {
    return { at, label: `${e.villager || 'someone'} → ${e.tool || 'a tool'}`, meta: e.locationKey || '', reason: e.args || '' };
  }
  if (kind === 'vision') {
    if (e.event === 'late-look') {
      const n = Array.isArray(e.assets) ? e.assets.length : 0;
      return { at, label: e.queued ? `came back to ${n === 1 ? 'a picture' : `${n} pictures`}` : 'didn\'t come back to a picture', meta: e.where || '', reason: e.reason || '' };
    }
    const bits = [e.connection, Number.isFinite(e.ms) ? `${(e.ms / 1000).toFixed(1)}s` : '', e.converted ? `converted from ${e.converted}` : ''].filter(Boolean);
    return { at, label: e.ok ? `looked at ${e.asset || 'a picture'}` : `didn't see ${e.asset || 'a picture'}`, meta: bits.join(' · '), reason: e.ok ? '' : (e.reason || '') };
  }
  if (kind === 'turns') {
    // One live turn's tool loop (turn-log.js): what ran, what was DROPPED (calls
    // on a round that didn't end in 'tool_calls'), and whether it was a retry.
    const rounds = Array.isArray(e.rounds) ? e.rounds : [];
    const ran = rounds.filter(r => r.ran).reduce((n, r) => n + (r.calls?.length || 0), 0);
    const dropped = rounds.filter(r => r.dropped).reduce((n, r) => n + (r.calls?.length || 0), 0);
    const label = `${e.surface || 'turn'}: ${ran} call${ran === 1 ? '' : 's'} ran` + (dropped ? `, ${dropped} DROPPED` : '');
    const bits = [`${Array.isArray(e.offered) ? e.offered.length : 0} tools offered`, e.outcome || ''];
    if (Number.isFinite(e.ms)) bits.push(`${Math.round(e.ms / 1000)}s`);
    if (e.retryAfterTools) bits.push('retry after tools had already run');
    if (e.replyFromReasoning) bits.push('reply taken from reasoning');
    const share = turnCacheShare(e.tokens);
    if (share) bits.push(`${share.pct}% of ${share.input.toLocaleString()} input tokens from cache`);
    if (e.error) bits.push(`error: ${e.error}`);
    const reason = rounds.map(r => `${r.closing ? 'closing' : 'round ' + r.round}: ${r.finishReason || '—'}`
      + (r.calls?.length ? ` (${r.dropped ? 'dropped' : 'ran'}: ${r.calls.join(', ')})` : '')).join(' · ');
    return { at, label, meta: bits.filter(Boolean).join(' · '), reason };
  }
  if (kind === 'calls') return modelCallRow(e);
  if (kind === 'butler') return butlerOrderRow(e);
  return { at, label: '—', meta: '', reason: '' };
}

// One of the butler's orders (src/butler/butler.js), in words.
function butlerOrderRow(e) {
  const how = {
    found: `brought ${e.brought} thing${e.brought === 1 ? '' : 's'}`, 'found nothing': 'found nothing that fits', asked: 'asked something back',
    saved: `put away: ${e.save}`, 'not saved': `didn't go in: ${e.save}`,
    changed: `${{ done: 'ticked off', cancel: 'cancelled', carry_over: 'carried over', delete: 'taken out' }[e.did] || 'changed'}: ${e.change}`, 'not changed': `stayed as it was: ${e.change}`,
    time: 'ran out of time', failed: 'no connection answered', 'no hand_back': 'came back without an answer',
  }[e.outcome] || e.outcome || '';
  const meta = [
    how, Number.isFinite(e.ms) && !e.save && !e.change ? `took ${(e.ms / 1000).toFixed(1)} s` : '',
    e.model ? `${e.connection || e.model}${e.insteadOf ? ` (instead of ${e.insteadOf})` : ''}` : '',
    Number.isFinite(e.tokensIn) ? `${(e.tokensIn + (e.tokensOut || 0)).toLocaleString()} tokens` : '',
  ].filter(Boolean).join(' · ');
  const why = [
    ...(e.steps || []),
    e.question ? `It asked: ${e.question}` : '', e.note ? `It said: ${e.note}` : '',
    ...(e.tries || []).map(t => `${t.connection}: ${t.why}`), e.error ? `Error: ${e.error}` : '',
  ].filter(Boolean).join(' · ');
  return { at: e.at || '', label: `${e.replyTo ? 'More on it: ' : ''}${e.task || 'an order'}`, meta, reason: why };
}

// One request to a model (model-log.js), in words.
function modelCallRow(e) {
  const secs = (s) => (s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${Math.round(s / 3600)} h`);
  const cache = e.status == null || e.status >= 400 ? (e.status ? `refused (${e.status})` : 'no answer')
    : e.cached == null || !(e.in > 0) ? 'the provider didn\'t say what came from cache'
    : e.cached === 0 ? `nothing from cache (${e.in.toLocaleString()} tokens)`
    : `${Math.round(100 * Math.min(e.cached, e.in) / e.in)}% of ${e.in.toLocaleString()} tokens from cache`;
  const meta = [e.model, Number.isFinite(e.ms) ? `took ${(e.ms / 1000).toFixed(1)} s` : '', e.error || ''].filter(Boolean).join(' · ');
  const why = [];
  if (e.sameStart == null) why.push('first request from here since the app started');
  else {
    if (Number.isFinite(e.sinceLast)) why.push(`${secs(e.sinceLast)} after the last one from here`);
    why.push(`${e.chars > 0 ? Math.round(100 * e.sameStart / e.chars) : 0}% the same as that one${e.changedAt ? `, then different from ${e.changedAt}` : ''}`);
  }
  if (e.between?.length) why.push(`in between: ${e.between.join(', ')}`);
  if (e.alongside?.length) why.push(`at the same time: ${e.alongside.join(', ')}`);
  return { at: e.at || '', label: `${e.where || 'request'}: ${cache}`, meta, reason: why.join(' · ') };
}

// How much of a turn's input the provider served from its cache, when it says
// (cache-stable prompts: the turn log has prompt_tokens and cached_tokens).
function turnCacheShare(tokens) {
  const input = Number(tokens?.prompt_tokens), cached = Number(tokens?.cached_tokens);
  if (!(input > 0) || !Number.isFinite(cached)) return null;
  return { input, cached, pct: Math.round(100 * Math.min(cached, input) / input) };
}

function turnsCacheSummary(entries) {
  let input = 0, cached = 0, turns = 0;
  for (const e of entries) {
    const s = turnCacheShare(e?.tokens);
    if (!s) continue;
    input += s.input; cached += Math.min(s.cached, s.input); turns++;
  }
  if (!turns) return '';
  return `${Math.round(100 * cached / input)}% of input tokens came from the provider's cache over these ${turns} turn${turns === 1 ? '' : 's'} (higher is cheaper and faster).`;
}

function renderLoopsLog(kind) {
  const list = $(`loops-list-${kind}`);
  if (!list) return;
  const raw = _loopsLogCache[kind];
  if (raw === null) {
    list.innerHTML = '<p class="logs-empty">Couldn’t reach this log right now — the other logs above are unaffected.</p>';
    return;
  }
  if (!Array.isArray(raw)) { list.innerHTML = '<p class="logs-empty">Loading…</p>'; return; }
  if (!raw.length) {
    list.innerHTML = kind === 'butler'
      ? '<p class="logs-empty">No orders yet. They show up here once the butler is switched on (in Settings, under Tools) and your Familiar sends it off.</p>'
      : '<p class="logs-empty">Nothing logged yet — this loop hasn’t reached a decision.</p>';
    return;
  }
  const q = ($(`loops-search-${kind}`)?.value || '').trim().toLowerCase();
  const rows = raw.map(e => loopsRowSummary(kind, e))
    .filter(s => !q || `${s.label} ${s.meta} ${s.reason}`.toLowerCase().includes(q));
  if (!rows.length) { list.innerHTML = `<p class="logs-empty">Nothing matches “${teEscapeHtml(q)}”.</p>`; return; }
  const summary = kind === 'turns' ? turnsCacheSummary(raw) : '';
  list.innerHTML = (summary ? `<p class="field-hint hint-keep">${teEscapeHtml(summary)}</p>` : '') + rows.map(s => {
    const when = teEscapeHtml(teIsoToLocalFriendly(s.at));
    const abs  = teEscapeHtml(s.at || '');
    return `
    <div class="log-row">
      <div class="log-info">
        <div class="log-date" title="${abs}">${when} <span class="log-meta">${teEscapeHtml(s.label)}</span></div>
        ${s.meta ? `<div class="log-meta">${teEscapeHtml(s.meta)}</div>` : ''}
        ${s.reason ? `<p class="field-hint">${teEscapeHtml(s.reason)}</p>` : ''}
      </div>
    </div>`;
  }).join('');
}

async function teEditPhase(id, phase) {
  if (!phase) return;
  const label = prompt('Phase label:', phase.label);
  if (label == null) return;
  // Display existing times in the user's local clock so what they see is
  // what they're editing (storage is LOCAL-NAIVE — teIsoToLocalHhMm also
  // handles any legacy offset-bearing row).
  const whenT = prompt('Start time (HH:MM, 24-hour, your local time):', teIsoToLocalHhMm(phase.when));
  if (whenT == null) return;
  const endT  = prompt('End time (HH:MM, 24-hour, your local time):',   teIsoToLocalHhMm(phase.end));
  if (endT  == null) return;
  const texture = prompt('Texture (short description of what the Familiar is like in this phase):', phase.payload?.texture ?? '');
  if (texture == null) return;

  const when = teLocalTimeToday(whenT.trim());
  const end  = teLocalTimeToday(endT.trim());
  if (!when || !end) { alert('Times must be HH:MM (e.g. 09:30) — entered in your local time.'); return; }

  try {
    const r = await fetch(`/api/temporal/schedule/${encodeURIComponent(id)}`, {
      method:  'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({
        label: label.trim() || phase.label,
        when, end,
        payload: { ...(phase.payload || {}), texture: texture.trim() },
      }),
    }).then(r => r.json());
    if (!r.ok) throw new Error(r.error || 'update failed');
    teLoadRoutine();
  } catch (err) {
    alert(`Edit failed: ${err.message}`);
  }
}

function teToggleRoutineForm(show) {
  const form = $('te-routine-form');
  if (!form) return;
  form.style.display = show ? '' : 'none';
  if (show) {
    $('te-routine-label').value   = '';
    $('te-routine-start').value   = '';
    $('te-routine-end').value     = '';
    $('te-routine-texture').value = '';
    setTimeout(() => $('te-routine-label')?.focus(), 0);
  }
}

async function teSavePhase() {
  const label   = $('te-routine-label').value.trim();
  const startT  = $('te-routine-start').value;   // <input type="time"> already HH:MM
  const endT    = $('te-routine-end').value;
  const texture = $('te-routine-texture').value.trim();
  if (!label)          { alert('Label is required.'); return; }
  if (!startT || !endT) { alert('Both start and end times are required.'); return; }
  // Phases recur daily — the date in when_ts is just an artifact of
  // when this row was inserted. teLoadRoutine uses /api/temporal/phases
  // (date-independent) to surface them, and Unruh's current_phase()
  // compares only the HH:MM:SS portion when deciding which phase is
  // active right now. We still stamp today's date for ordering /
  // audit purposes.
  const when = teLocalTimeToday(startT);
  const end  = teLocalTimeToday(endT);
  if (!when || !end) { alert('Could not parse the times. Use HH:MM (the picker should fill this).'); return; }
  try {
    const r = await fetch('/api/temporal/schedule', {
      method:  'POST',
      headers: { 'Content-Type': 'application/json' },
      body:    JSON.stringify({
        type:    'phase',
        label,
        when,
        end,
        payload: texture ? { texture } : {},
      }),
    }).then(r => r.json());
    if (!r.ok) throw new Error(r.error || 'create failed');
    teToggleRoutineForm(false);
    teLoadRoutine();
  } catch (err) {
    alert(`Create failed: ${err.message}`);
  }
}

// "Help me figure out my rhythm" — pre-fills the chat composer with
// a scaffolding prompt that nudges the Familiar to walk the user
// through their natural daily rhythm. The user can edit / send /
// scrap before anything goes out. No auto-send. After the
// conversation, the user comes back to this tab and records what
// they figured out as phases.
function teStartRoutineConversation() {
  const composer = $('user-input') || document.querySelector('#user-input, .composer-input, textarea[name="message"]');
  const scaffold = (
    "I'd like your help figuring out my natural daily rhythm — not a productivity " +
    "schedule, just the times of day that already feel like distinct phases for me " +
    "(when I wake, when I'm most settled, when I wind down). Ask me one thing at a " +
    "time so I don't get overwhelmed. When we're done, give me a short bullet list " +
    "I can use to set up routine phases in the Temporal editor."
  );
  if (composer) {
    composer.value = scaffold;
    composer.focus();
    // Trigger the input event so any auto-resize / send-button-enable logic fires.
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    closeTemporalModal();
  } else {
    // Composer not found (shouldn't happen) — copy to clipboard as a fallback.
    navigator.clipboard?.writeText?.(scaffold).catch(() => {});
    alert('Composer not found. The starter prompt has been copied to your clipboard.');
  }
}

// ── Handoff tab (M9b) ─────────────────────────────────────────────

async function teLoadHandoff() {
  const list = $('te-handoff-list');
  if (!list) return;
  list.innerHTML = '<p class="logs-empty">Loading…</p>';
  try {
    const r = await fetch('/api/temporal/handoff');
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const data = await r.json();
    if (data.ok === false) throw new Error(data.error || 'unruh unavailable');
    // session_get_handoff can return either a single most-recent
    // handoff object or a list; normalize.
    const items =
        Array.isArray(data.handoffs) ? data.handoffs
      : data.handoff                 ? [data.handoff]
      : [];
    const handoffSummary = $('te-handoff-summary');
    if (handoffSummary) handoffSummary.textContent = `${items.length} handoff(s)`;
    if (!items.length) {
      list.innerHTML = '<p class="logs-empty">No session handoffs stored yet. They\'re created at the end of each session by the handoff-summariser (Settings → Session handoff).</p>';
      return;
    }
    list.innerHTML = items.map(h => {
      const id      = teEscapeHtml(h.id ?? '');
      const intent  = teEscapeHtml(h.intent ?? '');
      const threads = Array.isArray(h.open_threads) ? h.open_threads : [];
      const consumed = h.consumed
        ? '<span style="font-size: 0.85em; opacity: 0.7; padding: 1px 6px; border: 1px solid var(--border-subtle, #2a2a2a); border-radius: 3px">consumed</span>'
        : '<span style="font-size: 0.85em; padding: 1px 6px; border: 1px solid var(--border-subtle, #2a2a2a); border-radius: 3px; color: var(--text-warning, #d4a44c)">pending</span>';
      const consumeBtn = h.consumed ? '' : `
        <button class="btn-ghost te-handoff-consume" data-id="${id}" style="font-size: 0.8em; padding: 2px 8px" title="Mark as consumed so it stops surfacing in the next session">Mark consumed</button>`;
      const threadsHtml = threads.length
        ? `<ul style="margin: 4px 0 0 0; padding-left: 20px">${threads.map(t => `<li>${teEscapeHtml(typeof t === 'string' ? t : (t.label ?? JSON.stringify(t)))}</li>`).join('')}</ul>`
        : '';
      return `
      <div style="padding: 10px 12px; border-bottom: 1px solid var(--border-subtle, #2a2a2a)">
        <div style="display: flex; gap: 8px; align-items: baseline">
          <span style="opacity: 0.6; font-size: 0.85em">${teEscapeHtml(h.created_at ?? '')}</span>
          <span style="flex: 1"></span>
          ${consumed}
          ${consumeBtn}
        </div>
        ${intent ? `<div style="margin-top: 6px">${intent}</div>` : ''}
        ${threadsHtml ? `<div style="margin-top: 6px"><strong style="font-size: 0.9em">Open threads:</strong>${threadsHtml}</div>` : ''}
      </div>`;
    }).join('');
    list.querySelectorAll('.te-handoff-consume').forEach(btn => {
      btn.addEventListener('click', () => teConsumeHandoff(btn.dataset.id));
    });
  } catch (err) {
    list.innerHTML = `<p class="logs-empty">Failed to load: ${teEscapeHtml(err.message)}</p>`;
  }
}

async function teConsumeHandoff(id) {
  if (!confirm('Mark this handoff as consumed?\n\nIt will stop surfacing at the top of new sessions, but the audit row stays in the DB.')) return;
  try {
    const r = await fetch(`/api/temporal/handoff/${encodeURIComponent(id)}/consume`, { method: 'POST' }).then(r => r.json());
    if (!r.ok) throw new Error(r.error || 'mark-consumed failed');
    teLoadHandoff();
  } catch (err) {
    alert(`Mark-consumed failed: ${err.message}`);
  }
}

// ── Notification sound (in-app chime for new messages) ────────────
//
// A short two-note chime synthesised with the Web Audio API — no asset to
// ship, no network. Browsers suspend the AudioContext until a user gesture,
// so we resume it on the first interaction; after that a proactive ping
// (e.g. a reminder arriving with no recent gesture) can still sound.
let _audioCtx = null;
function _ensureAudioCtx() {
  if (_audioCtx) return _audioCtx;
  try { _audioCtx = new (window.AudioContext || window.webkitAudioContext)(); }
  catch { _audioCtx = null; }
  return _audioCtx;
}
window.addEventListener('pointerdown', () => _ensureAudioCtx()?.resume?.(), { once: true, capture: true });
window.addEventListener('keydown',     () => _ensureAudioCtx()?.resume?.(), { once: true, capture: true });

function playNotificationSound() {
  const ctx = _ensureAudioCtx();
  if (!ctx) return;
  try {
    if (ctx.state === 'suspended') ctx.resume();
    const now = ctx.currentTime;
    // Two soft sine notes, a gentle rising chime (E5 → B5).
    for (const [freq, t0] of [[659.25, 0], [987.77, 0.12]]) {
      const osc = ctx.createOscillator();
      const g   = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.value = freq;
      const start = now + t0;
      g.gain.setValueAtTime(0.0001, start);
      g.gain.exponentialRampToValueAtTime(0.16, start + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, start + 0.22);
      osc.connect(g); g.connect(ctx.destination);
      osc.start(start); osc.stop(start + 0.24);
    }
  } catch { /* audio unavailable → silent */ }
}

// Ping for a newly arrived message. Default on; `notificationSounds === false`
// disables. Proactive deliveries (reminders / reach-outs / triage) always
// ping; a reply to your own turn pings only when the tab isn't focused, so
// an active conversation you're watching stays quiet.
function notifyNewMessage({ proactive = false } = {}) {
  if (state.notificationSounds === false) return;
  if (!proactive && document.hasFocus()) return;
  playNotificationSound();
}

// ── Outbox delivery (M11/M12) → inject as chat messages ───────────
//
// Reminders + silence-triage reach-outs + outbound-alert receipts arrive
// here from the server-side outbox. Before 0.3.9-alpha these rendered as
// banners at the top of the chat — which testers reported as effectively
// silent: the banner was easy to miss and felt like UI chrome rather than
// the Familiar speaking. Now they land as ordinary assistant chat
// messages in the active session: they show up where the user is reading,
// they persist as part of the session log, and the user can reply to
// them the same way they'd reply to any other message.
//
// Cross-poll de-dup: the server's acknowledge step gates future polls,
// but a 30-second interval leaves a window where two consecutive polls
// could see the same un-acked item. _injectedOutboxIds (per-tab) closes
// that window without depending on ack RTT.

const OUTBOX_POLL_MS = 30_000;
let _outboxPollTimer = null;
const _injectedOutboxIds = new Set();

// Turn an outbox item into the text body of an assistant chat message.
// Triage items always carry a body (the LLM-written reach-out message);
// reminders may not — when their body is empty the title (event label)
// is the only thing the user/Familiar provided when creating the
// reminder, so we render it with a small italic tag so it doesn't look
// like a context-free fragment.
function formatOutboxAsMessageContent(item) {
  const body  = (item.body  ?? '').trim();
  const title = (item.title ?? '').trim();
  if (item.kind === 'triage') {
    return body || (title ? `*(check-in)* ${title}` : '');
  }
  if (item.kind === 'outbound_alert') {
    const head = title ? `*${title}*` : '';
    if (head && body) return `${head}\n\n${body}`;
    return head || body;
  }
  if (item.kind === 'reminder') {
    if (body) return body;
    return title ? `*(reminder)* ${title}` : '';
  }
  if (item.kind === 'relay_held' || item.kind === 'unreachable') {
    const head = title ? `**${title}**` : '';
    return head && body ? `${head}\n\n${body}` : head || body;
  }
  if (item.kind === 'event_alert' || item.kind === 'weather_alert') {
    // Title carries the event/heads-up name, body the code-built detail — both.
    const head = title ? `**${title}**` : '';
    if (head && body) return `${head}\n${body}`;
    return head || body;
  }
  return body || title || '';
}

async function injectOutboxAsChatMessage(item) {
  // Defense-in-depth: the server strips LLM-hallucinated timestamps at mint
  // time, but strip here too before this proactive body is rendered, STORED in
  // state.messages, and copied — every other assistant-commit path strips, and
  // a stored fabricated time would re-inject next turn and compound.
  const content = stripDisplayTimestamps(formatOutboxAsMessageContent(item));
  if (!content) return;

  // Shared stable id with the SERVER's proactive session-append (proactive-session.js
  // proactiveMessageId) — so the same reminder isn't shown twice. If it's already in
  // the transcript (loaded from the log on open, or a prior inject), don't re-render
  // or re-ping; just settle the bookkeeping. Mirrors `outbox:<id>` — keep in sync.
  const msgId = `outbox:${item.id}`;
  // The server already keeps this message in my human's current conversation
  // (proactive-session.js, same id). A page still on an older conversation
  // used to write a second copy into that one: an idle tab collected a week of
  // reminders in a conversation from days before. It moves to the current
  // conversation first, which already holds the message.
  await followMovedPointer();
  if (state.messages.some(m => m.id === msgId)) {
    _injectedOutboxIds.add(item.id);
    if (item.kind !== 'triage') await acknowledgeOutboxItem(item.id);
    return;
  }

  // If this item was already SPOKEN into a live voice call (delivery recorded by
  // the voice-call push adapter, Pass 2d), my human just heard it — the chat
  // copy is a record for the session log, not something to ping about again.
  const spokenOnCall = item.delivery?.['voice-call']?.status === 'delivered';

  const timestamp = item.ts || new Date().toISOString();
  const { el, bubble, copyBtn, speakBtn } = appendAssistantShell(timestamp);
  bubble.innerHTML = renderMarkdown(content);
  const held = item.kind === 'relay_held' && item.heldRelayId
    ? { heldRelayId: item.heldRelayId, heldRelaySendable: item.sendable !== false }
    : {};
  if (held.heldRelayId) appendHeldRelayActions(el, held.heldRelayId, held.heldRelaySendable);
  if (spokenOnCall) {
    // A quiet marker so a message that appeared without a ping reads as "you
    // already heard this on the call", not a glitch.
    const tag = document.createElement('div');
    tag.style.cssText = 'font-size:0.72rem;color:var(--text-muted);margin-top:2px';
    tag.textContent = '· spoken on the call';
    bubble.appendChild(tag);
  }
  scrollToBottom();

  // Persist alongside normal messages so reloading the session shows
  // the proactive turn in place. proactive + outboxKind are advisory
  // flags — nothing currently branches on them, but they give styling
  // / filtering / audit something to anchor on later without re-
  // querying the outbox.
  state.messages.push({
    role:       'assistant',
    content,
    timestamp,
    proactive:  true,
    outboxKind: item.kind,
    id:         msgId,
    ...held,
  });
  el.dataset.msgIndex = String(state.messages.length - 1);
  saveHistory();
  saveToServer();
  refreshTopicGutter?.();
  wireCopyButton(copyBtn, () => content);
  wireSpeakButton(speakBtn, () => content);
  // Reminders / reach-outs / triage ping — UNLESS my human already heard this
  // one spoken into a live call, where a second ping for the same thing is noise.
  if (!spokenOnCall) notifyNewMessage({ proactive: true });

  // Acknowledge on display — EXCEPT triage check-ins. Merely SHOWING a check-in
  // must not count as my human handling it: acking gates the trusted-contact
  // escalation (checkAndFirePendingContacts skips acknowledged items), and a tab
  // just rendering it is not the same as my human engaging (ward decision:
  // "received ≠ handled"). A triage item stays unacknowledged — the per-tab
  // _injectedOutboxIds set already stops it re-rendering here — and is settled
  // only when my human actually replies (server-side, on their next ward turn).
  if (item.kind !== 'triage') await acknowledgeOutboxItem(item.id);
}

async function fetchOutbox() {
  try {
    const r = await fetch('/api/outbox?pending=1');
    if (!r.ok) return;
    const data = await r.json();
    const items = (Array.isArray(data.items) ? data.items : [])
      .filter(i => i?.id && !_injectedOutboxIds.has(i.id));
    if (!items.length) return;

    // Oldest-first — chat conventions put the newest at the bottom, so
    // rendering in chronological order matches what the user expects.
    items.sort((a, b) => (a.ts || '').localeCompare(b.ts || ''));

    // Cap per-poll injection at a small number so an upgrade from the
    // banner UI (where unread items could accumulate) doesn't dump a
    // wall of historical reach-outs into the active session. The
    // remainder rides the next poll 30s later.
    const MAX_INJECT_PER_POLL = 5;
    const batch = items.slice(0, MAX_INJECT_PER_POLL);

    for (const item of batch) {
      _injectedOutboxIds.add(item.id);
      try {
        await injectOutboxAsChatMessage(item);
      } catch (err) {
        // Don't re-throw — one bad item must not block the rest. Drop
        // the id from the de-dup set so a future poll can try again.
        console.warn('outbox inject failed', item.id, err);
        _injectedOutboxIds.delete(item.id);
      }
    }
  } catch { /* network blip; try again next tick */ }
}

async function acknowledgeOutboxItem(id) {
  try {
    await fetch(`/api/outbox/${encodeURIComponent(id)}/acknowledge`, { method: 'POST' });
  } catch (err) {
    console.warn('outbox ack failed', err);
  }
}

function startOutboxPolling() {
  if (_outboxPollTimer) return;
  fetchOutbox();
  _outboxPollTimer = setInterval(fetchOutbox, OUTBOX_POLL_MS);
}

// ── Trusted contacts (M12c) ───────────────────────────────────────

function renderTrustedContacts() {
  const list = $('contacts-list');
  if (!list) return;
  const contacts = Array.isArray(state.trustedContacts) ? state.trustedContacts : [];
  renderContactPicker();
  if (!contacts.length) {
    list.innerHTML = '<p class="field-hint hint-keep" style="margin: 0">Nobody yet, so nobody would get a message.</p>';
    return;
  }
  list.innerHTML = contacts.map((c, i) => {
    const name    = teEscapeHtml(contactVillager(c)?.name ?? c.name ?? '?');
    const how     = c.villagerId ? 'Discord DM' : c.webhook ? 'webhook' : 'no way to reach them';
    const trouble = contactTrouble(c);
    return `
      <div style="display: flex; gap: 4px 8px; align-items: baseline; flex-wrap: wrap; padding: 4px 0; border-bottom: 1px solid var(--border-subtle, #2a2a2a)">
        <strong style="flex: 1">${name}</strong>
        <span style="font-size: 0.85em; color: var(--text-dim)">${how}</span>
        <button class="btn-ghost contact-remove" data-idx="${i}" style="font-size: 0.8em; padding: 2px 8px" title="Remove this contact" aria-label="Remove ${name} from the list">${msIcon('delete')}</button>
        ${trouble ? `<span style="flex-basis: 100%; font-size: 0.85em">⚠ ${teEscapeHtml(trouble)}</span>` : ''}
      </div>`;
  }).join('');
  list.querySelectorAll('.contact-remove').forEach(btn => {
    btn.addEventListener('click', () => removeTrustedContact(parseInt(btn.dataset.idx, 10)));
  });
}

function contactVillager(c) {
  return (c.villagerId && (_vlReg?.villagers ?? []).find(v => v.id === c.villagerId)) || null;
}
function contactDiscordId(v) {
  return (v?.aliases ?? []).find(a => a?.platform === 'discord' && a.id)?.id ?? null;
}
function contactBlocked(id) {
  return (_vlReg?.blocked ?? []).some(b => b?.platform === 'discord' && String(b.id) === String(id));
}

/** Why a message to them couldn't go out as things stand, or ''. */
function contactTrouble(c) {
  if (!c.villagerId || !_vlReg) return '';
  const v = contactVillager(c);
  if (!v) return 'Not in your Village any more, so a message can\'t reach them.';
  const id = contactDiscordId(v);
  if (!id) return 'No Discord account in their Village entry, so a message can\'t reach them.';
  if (contactBlocked(id)) return 'You blocked this account, so your Familiar won\'t write to it.';
  if (state.discordEnabled === false || !(state.discordBotToken ?? '').trim()) return 'Your Familiar\'s Discord is switched off, so a message can\'t go out.';
  return '';
}

// Who can be picked: anyone in the Village my Familiar can DM who isn't on the
// list yet. The Emergency Contacts circle comes first.
function renderContactPicker() {
  const sel = $('contact-villager');
  if (!sel) return;
  const listed = new Set((state.trustedContacts || []).map(c => c.villagerId).filter(Boolean));
  const free = (_vlReg?.villagers ?? [])
    .filter(v => !listed.has(v.id) && contactDiscordId(v) && !contactBlocked(contactDiscordId(v)))
    .sort((a, b) => a.name.localeCompare(b.name));
  const inCircle = (v) => (v.categoryIds ?? []).includes(VL_EMERGENCY);
  const group = (label, people) => (people.length
    ? `<optgroup label="${label}">${people.map(v => `<option value="${esc(v.id)}">${esc([v.name, ...(v.nicknames ?? [])].join(' / '))}</option>`).join('')}</optgroup>` : '');
  sel.innerHTML = `<option value="">${free.length ? 'Pick someone…' : _vlReg ? 'Nobody left to pick' : 'Couldn\'t load your Village yet'}</option>`
    + group('In your Emergency Contacts circle', free.filter(inCircle)) + group('Everyone else', free.filter(v => !inCircle(v)));
  sel.disabled = !free.length;
}

function addVillagerContact() {
  const v = (_vlReg?.villagers ?? []).find(x => x.id === $('contact-villager').value);
  if (!v) return;
  state.trustedContacts = [...(state.trustedContacts || []), { name: v.name, channel: 'discord', villagerId: v.id }];
  saveSettings();
  renderTrustedContacts();
}

async function vlLoadContacts() {
  try { await vlFetch(true); }
  catch (err) { console.warn('[village] couldn\'t load the people to pick from:', err?.message ?? err); }
  renderTrustedContacts();
}

function addTrustedContact() {
  const name    = ($('contact-name').value ?? '').trim();
  const webhook = ($('contact-webhook').value ?? '').trim();
  if (!name)    { alert('Name is required.'); return; }
  if (!webhook) { alert('Webhook URL is required.'); return; }
  if (!/^https:\/\/(canary\.|ptb\.)?discord(app)?\.com\/api\/webhooks\//.test(webhook)) {
    if (!confirm("This doesn't look like a Discord webhook URL. Add anyway?")) return;
  }
  state.trustedContacts = [...(state.trustedContacts || []), { name, channel: 'discord', webhook }];
  $('contact-name').value    = '';
  $('contact-webhook').value = '';
  saveSettings();
  renderTrustedContacts();
}

function removeTrustedContact(idx) {
  if (!confirm('Remove this contact? Your Familiar will no longer be able to reach out to them.')) return;
  state.trustedContacts = (state.trustedContacts || []).filter((_, i) => i !== idx);
  saveSettings();
  renderTrustedContacts();
}

// ── Village editor (Village Support V1) ──────────────────────────────────────
//
// Three-tab card editor: People · Categories · Locations.
// Left of each tab: responsive card grid. Right: slide-in detail/edit panel.
// All mutations go through /api/village/* and invalidate the local cache.

const VL_STRANGERS = 'strangers';
const VL_EMERGENCY = 'emergency-contacts';
const VL_TABS      = ['people', 'categories', 'locations', 'contacts'];

const VL_REL_FAM_LABELS = {
  unaware:             'Unaware of the Familiar',
  warm:                'Warm',
  neutral:             'Neutral',
  'tolerates-for-ward':'Tolerates (for the ward)',
  'wary-of-ai':        'Wary of AI',
  hostile:             'Hostile',
};

const VL_REMEMBER_CATS = [
  { key: 'basics',           label: 'Basic info',       default: true  },
  { key: 'emotional_content',label: 'Emotional content',default: 'ask' },
  { key: 'health_info',      label: 'Health info',      default: 'ask' },
  { key: 'relationships',    label: 'Relationships',    default: 'ask' },
  { key: 'whereabouts',      label: 'Whereabouts',      default: 'ask' },
  { key: 'views',            label: 'Views & opinions', default: 'ask' },
];

let _vlReg  = null;   // local registry cache; null = needs reload
let _vlSelP = null;   // selected villager id
let _vlSelC = null;   // selected category id
let _vlSelL = null;   // selected location key

function openVillageModal() {
  $('village-modal').classList.remove('hidden');
  bindResizableModal('village-modal-inner', 'pf-village-modal-size');
  vlSwitchTab('people');
}
function closeVillageModal() { $('village-modal').classList.add('hidden'); }

function vlSwitchTab(tab) {
  for (const t of VL_TABS) {
    $(`vl-pane-${t}`)?.classList.toggle('ke-pane-active', t === tab);
  }
  document.querySelectorAll('[data-village-tab]').forEach(el => {
    el.classList.toggle('ke-tab-active', el.dataset.villageTab === tab);
  });
  if (tab === 'people')     vlLoadPeople();
  if (tab === 'categories') vlLoadCategories();
  if (tab === 'locations')  vlLoadLocations();
  if (tab === 'contacts')   vlLoadContacts();
}

async function vlFetch(force = false) {
  if (_vlReg && !force) return _vlReg;
  const r = await fetch('/api/village');
  if (!r.ok) throw new Error(await vlErrMsg(r));
  _vlReg = await r.json();
  return _vlReg;
}
async function vlErrMsg(r) {
  try { const j = await r.json(); if (j?.error) return String(j.error); } catch {}
  return `HTTP ${r.status}`;
}
function vlErr(msg) {
  return `<p class="logs-error" style="padding:12px">⚠ ${esc(String(msg?.message ?? msg))}</p>`;
}

// ── People ──

async function vlLoadPeople() {
  const grid = $('vl-people-grid');
  grid.innerHTML = '<p class="logs-loading" style="grid-column:1/-1">Loading…</p>';
  try {
    vlRenderPeopleGrid(await vlFetch(true));
  } catch (err) { grid.innerHTML = vlErr(err); }
  vlLoadKnocks();
  vlRenderBlocked();
}

// ── Block list ──
// Accounts my human never wants reaching the Familiar (src/village/blocklist.js).
// Not a Discord block: their messages and voice are dropped as they arrive, so
// the Familiar never sees them, and it stays in the room with everyone else.

let _vlBlockedCollapsed = true;

function vlRenderBlocked() {
  const box = $('vl-blocked');
  if (!box) return;
  const blocked = Array.isArray(_vlReg?.blocked) ? _vlReg.blocked : [];
  const villagers = _vlReg?.villagers ?? [];
  const registeredAs = (b) => villagers.find(v =>
    (v.aliases ?? []).some(a => a.platform === b.platform && a.id === b.id))?.name ?? '';
  const rows = blocked.map((b, i) => {
    const sub = [
      `Discord ID ${esc(b.id)}`,
      registeredAs(b) ? `registered as ${esc(registeredAs(b))}` : '',
      b.names?.length ? `older messages hidden under: ${b.names.map(esc).join(', ')}` : '',
      b.addedAt && !b.addedAt.startsWith('1970') ? `since ${new Date(b.addedAt).toLocaleDateString()}` : '',
    ].filter(Boolean).join(' · ');
    return `<div class="vl-knock" data-bi="${i}">
      <div class="vl-knock-info">
        <div class="vl-knock-name">${esc(b.label || b.id)}</div>
        <div class="vl-knock-sub">${sub}</div>
      </div>
      <div class="vl-knock-actions">
        <button class="btn-ghost vl-unblock" type="button">Unblock</button>
      </div>
    </div>`;
  }).join('');
  const collapsed = _vlBlockedCollapsed;
  box.innerHTML = `<button class="vl-servers-toggle vl-knocks-head" type="button" aria-expanded="${!collapsed}" aria-controls="vl-blocked-body">
      <span class="hint-chev">▶</span> 🚫 Blocked accounts <span class="vl-servers-count">(${blocked.length})</span>
    </button>
    <div id="vl-blocked-body" class="vl-servers-body${collapsed ? ' hidden' : ''}">
      <p class="field-hint">My Familiar never sees what these accounts write or say. Their messages and voice are dropped as they arrive, before anything is saved or remembered. This isn't a Discord block: my Familiar stays in the room with everyone else, and they can still read what it posts there.</p>
      ${rows || '<p class="field-hint">Nobody is blocked.</p>'}
      <form class="vl-block-form" autocomplete="off">
        <input type="text" class="vl-block-id" inputmode="numeric" pattern="[0-9]{5,25}" placeholder="Discord user ID" aria-label="Discord user ID to block" required>
        <input type="text" class="vl-block-label" maxlength="80" placeholder="Note for me (private)" aria-label="Private note about this account">
        <input type="text" class="vl-block-names" placeholder="Names they show up as (optional)" aria-label="Names they show up as, separated by commas">
        <button class="btn-secondary" type="submit">Block</button>
      </form>
      <p class="field-hint">To copy an ID in Discord: turn on Developer Mode (Settings → Advanced), then right-click the person → Copy User ID. Names are optional; they also hide messages saved before this update, which only carry a name. My note stays with me and never reaches my Familiar.</p>
    </div>`;
  box.querySelector('.vl-servers-toggle')?.addEventListener('click', () => {
    _vlBlockedCollapsed = !_vlBlockedCollapsed;
    vlRenderBlocked();
  });
  box.querySelectorAll('.vl-knock').forEach(row => {
    const b = blocked[Number(row.dataset.bi)];
    row.querySelector('.vl-unblock').addEventListener('click', () => vlUnblockAccount(b));
  });
  box.querySelector('.vl-block-form')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.currentTarget;
    const id = form.querySelector('.vl-block-id').value.trim();
    const label = form.querySelector('.vl-block-label').value.trim();
    const names = form.querySelector('.vl-block-names').value.split(',').map(s => s.trim()).filter(Boolean);
    if (id) await vlBlockAccount({ id, label, names });
  });
}

async function vlBlockAccount({ id, label = '', names = [] }) {
  try {
    const r = await fetch('/api/village/blocked', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ platform: 'discord', id, label, names }),
    });
    if (!r.ok) { alert(await vlErrMsg(r)); return false; }
  } catch (err) { alert(String(err?.message ?? err)); return false; }
  _vlBlockedCollapsed = false;
  try { await vlFetch(true); } catch { /* the list re-renders from what we have */ }
  vlRenderBlocked();
  vlLoadKnocks();
  return true;
}

async function vlUnblockAccount(b) {
  if (!b) return;
  if (!confirm(`Unblock ${b.label || b.id}? My Familiar sees their new messages again. Anything they sent while blocked was never kept.`)) return;
  try {
    const r = await fetch(`/api/village/blocked/${encodeURIComponent(b.platform)}/${encodeURIComponent(b.id)}`, { method: 'DELETE' });
    if (!r.ok) { alert(await vlErrMsg(r)); return; }
  } catch (err) { alert(String(err?.message ?? err)); return; }
  try { await vlFetch(true); } catch { /* re-render from cache */ }
  vlRenderBlocked();
}

// ── Knock list (V4.x) ──
// Unregistered people who DMed / @-mentioned the Familiar on Discord.
// The gateway captured their stable platform ID so registration is one
// click instead of a Developer-Mode ID hunt. Binding is always the
// ward's explicit act here — knocking grants nothing.

async function vlLoadKnocks() {
  const box = $('vl-knocks');
  if (!box) return;
  try {
    const r = await fetch('/api/village/knocks');
    vlRenderKnocks(r.ok ? await r.json() : []);
  } catch { box.classList.add('hidden'); }
}

function vlRenderKnocks(knocks) {
  const box = $('vl-knocks');
  if (!box) return;
  if (!Array.isArray(knocks) || !knocks.length) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  const villagers = _vlReg?.villagers ?? [];
  box.classList.remove('hidden');
  box.innerHTML = `<div class="vl-knocks-head">🚪 Knocked on the door <span class="field-hint">— unregistered people who DMed or @-mentioned your Familiar. They stay Strangers until you bind them.</span></div>`
    + knocks.map((k, i) => {
      const who = esc(k.displayName || k.handle || k.id);
      const sub = [
        k.handle && k.displayName ? `@${esc(k.handle)}` : '',
        esc(k.platform ?? ''),
        k.context === 'guild' ? 'in a server' : 'via DM',
        `${k.count ?? 1}×, last ${k.lastSeenAt ? new Date(k.lastSeenAt).toLocaleString() : '?'}`,
      ].filter(Boolean).join(' · ');
      const options = ['<option value="">+ New person…</option>']
        .concat(villagers.map(v => `<option value="${esc(v.id)}">${esc(v.name)}</option>`))
        .join('');
      return `<div class="vl-knock" data-ki="${i}">
        <div class="vl-knock-info">
          <div class="vl-knock-name">${who} <span class="vl-knock-id">${esc(k.id)}</span></div>
          <div class="vl-knock-sub">${sub}</div>
        </div>
        <div class="vl-knock-actions">
          <select class="vl-knock-target" aria-label="Register as">${options}</select>
          <button class="btn-secondary vl-knock-bind" type="button">Register</button>
          <button class="btn-ghost vl-knock-me" type="button" title="This is my own Discord account">This is me</button>
          <button class="btn-ghost vl-knock-block" type="button" title="Block this account: my Familiar never sees what they write or say">Block</button>
          <button class="btn-ghost vl-knock-x" type="button" title="Dismiss (they can knock again — nothing is blocked)" aria-label="Dismiss knock">${msIcon('close')}</button>
        </div>
      </div>`;
    }).join('');

  box.querySelectorAll('.vl-knock').forEach(row => {
    const k = knocks[Number(row.dataset.ki)];
    row.querySelector('.vl-knock-bind').addEventListener('click', () => {
      const targetId = row.querySelector('.vl-knock-target').value;
      if (targetId) vlAttachKnock(k, targetId);
      else vlStartNewPersonFromKnock(k);
    });
    row.querySelector('.vl-knock-me').addEventListener('click', () => vlClaimKnockAsWard(k));
    row.querySelector('.vl-knock-block').addEventListener('click', () => {
      const name = k.displayName || k.handle || k.id;
      if (!confirm(`Block ${name}? My Familiar won't see anything they write or say from now on.`)) return;
      vlBlockAccount({ id: k.id, label: name, names: [k.displayName, k.handle].filter(Boolean) });
    });
    row.querySelector('.vl-knock-x').addEventListener('click', () => vlDismissKnock(k));
  });
}

async function vlDismissKnock(k, { silent = false } = {}) {
  if (!silent && !confirm(`Dismiss ${k.handle || k.id}? They can knock again — nothing is blocked.`)) return;
  try {
    await fetch(`/api/village/knocks/${encodeURIComponent(k.platform)}/${encodeURIComponent(k.id)}`, { method: 'DELETE' });
  } catch { /* best-effort */ }
  vlLoadKnocks();
}

/** "New person…" — open the detail panel prefilled with the knock's
 *  name + alias. The knock auto-clears on save (server reconciles
 *  knocks against new aliases). */
function vlStartNewPersonFromKnock(k) {
  vlStartNewPerson();
  const nameEl = $('vl-p-name');
  if (nameEl) nameEl.value = k.displayName || k.handle || '';
  const container = $('vl-p-aliases');
  if (container) {
    const div = document.createElement('div');
    div.innerHTML = vlAliasRowHtml(container.querySelectorAll('.vl-alias-row').length, k.platform, k.id, k.handle ?? '');
    const row = div.firstElementChild;
    row.querySelector('.vl-alias-rm').addEventListener('click', () => row.remove());
    container.appendChild(row);
  }
}

/** Attach the knock's alias to an existing villager. */
async function vlAttachKnock(k, villagerId) {
  const v = _vlReg?.villagers.find(x => x.id === villagerId);
  if (!v) return;
  if (!confirm(`Attach this Discord account to ${v.name}? Their messages will then carry ${v.name}'s access.`)) return;
  const aliases = [
    ...(v.aliases ?? []),
    { platform: k.platform, id: k.id, ...(k.handle ? { handle: k.handle } : {}) },
  ];
  try {
    const r = await fetch(`/api/village/villagers/${encodeURIComponent(villagerId)}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ aliases }),
    });
    if (!r.ok) throw new Error(await vlErrMsg(r));
    _vlReg = null;
    vlRenderPeopleGrid(await vlFetch(true));
    vlLoadKnocks();
  } catch (err) { alert(`Error: ${err.message}`); }
}

/** "This is me" — claim the knock as the ward's own Discord account. */
async function vlClaimKnockAsWard(k) {
  if (!confirm(`Set ${k.handle || k.id} as YOUR Discord account? Your Familiar will treat DMs from this ID as you, with full private context.`)) return;
  state.discordWardUserId = k.id;
  saveSettings();
  const el = $('discord-ward-user-id');
  if (el) el.value = k.id;
  await vlDismissKnock(k, { silent: true });
}

function vlRenderPeopleGrid(reg) {
  const grid = $('vl-people-grid');
  const countEl = $('vl-people-count');
  if (!reg.villagers.length) {
    grid.innerHTML = '<p class="vl-chip-dim" style="grid-column:1/-1;padding:12px">No villagers yet. Click "+ Add person".</p>';
    if (countEl) countEl.textContent = '';
    return;
  }
  const catMap = new Map(reg.categories.map(c => [c.id, c]));
  // Search + stable name sort: a village grows past what a wall of cards
  // can carry (docs/ui-ux-guidelines.md rule 4 — lists must scale).
  // Matches name, other names, platform aliases, and category names.
  const q = ($('vl-people-search')?.value ?? '').trim().toLowerCase();
  const villagers = reg.villagers
    .filter(v => {
      if (!q) return true;
      if (vlNamesOf(v).some(n => n.toLowerCase().includes(q))) return true;
      if ((v.aliases ?? []).some(a => `${a.platform ?? ''} ${a.id ?? ''} ${a.name ?? ''}`.toLowerCase().includes(q))) return true;
      return (v.categoryIds ?? []).some(cid => (catMap.get(cid)?.name ?? '').toLowerCase().includes(q));
    })
    .sort((a, b) => (a.name ?? '').localeCompare(b.name ?? ''));
  if (countEl) {
    countEl.textContent = q
      ? `${villagers.length} of ${reg.villagers.length}`
      : `${reg.villagers.length} ${reg.villagers.length === 1 ? 'person' : 'people'}`;
  }
  if (!villagers.length) {
    grid.innerHTML = `<p class="vl-chip-dim" style="grid-column:1/-1;padding:12px">No one matches “${esc(q)}”.</p>`;
    return;
  }
  grid.innerHTML = villagers.map(v => {
    const chips = (v.categoryIds ?? []).map(cid => {
      const c = catMap.get(cid);
      return c ? `<span class="vl-chip${c.builtin ? ' vl-chip-green' : ''}">${esc(c.name)}</span>` : '';
    }).join('');
    const aliasSub = v.aliases?.length
      ? `<div class="vl-card-sub">${v.aliases.map(a => esc(a.platform)).join(' · ')}</div>` : '';
    return `<div class="vl-card${_vlSelP === v.id ? ' vl-sel' : ''}" data-vid="${esc(v.id)}" tabindex="0" role="button" aria-label="${esc(v.name)}">
      <div class="vl-card-name" title="${esc(v.name)}">${esc(v.name)}</div>
      ${v.nicknames?.length ? `<div class="vl-card-aka" title="${esc(v.nicknames.join(', '))}">also ${esc(v.nicknames.join(', '))}</div>` : ''}
      <div class="vl-chips">${chips || '<span class="vl-chip-dim">unregistered</span>'}</div>
      ${aliasSub}
    </div>`;
  }).join('');
  grid.querySelectorAll('.vl-card').forEach(el => {
    el.addEventListener('click', () => vlSelectPerson(el.dataset.vid));
    el.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); vlSelectPerson(el.dataset.vid); }
    });
  });
}

/** Everything a person is called: their name, then the other names on their entry. */
function vlNamesOf(v) {
  return [v?.name, ...(v?.nicknames ?? [])].filter(Boolean);
}

/** Who a typed name means: the one it's the name of, else the only one who also goes by it. */
function villagerCalled(reg, name) {
  const is = (n) => n.toLowerCase() === name.trim().toLowerCase();
  const all = reg?.villagers ?? [];
  const named = all.find(v => is(v.name));
  const also = all.filter(v => (v.nicknames ?? []).some(is));
  return named ?? (also.length === 1 ? also[0] : null);
}

/** The line under the names when somebody else in the Village goes by one of them, or ''. Pure.
 *  Which entry is the spare depends on where the Discord account is, not on which one is open. */
function vlNameClashText(reg, id, names, hasDiscord) {
  const typed = names.map(n => n.trim().toLowerCase()).filter(Boolean);
  const other = (reg?.villagers ?? []).find(v => v.id !== id && vlNamesOf(v).some(n => typed.includes(n.toLowerCase())));
  if (!other) return '';
  const shared = vlNamesOf(other).find(n => typed.includes(n.toLowerCase()));
  const who = shared.toLowerCase() === other.name.toLowerCase() ? '' : ` (${other.name})`;
  const otherHas = (other.aliases ?? []).some(a => a.platform === 'discord' && a.id);
  const spare = hasDiscord === otherHas ? 'one of the two can go'
    : hasDiscord ? 'the other one can go, this one has the Discord account'
      : 'this one can go, the other has the Discord account';
  return `There's another entry that goes by ${shared}${who}. If that's the same person, ${spare}.`;
}

function vlShowNameClash(id) {
  const el = $('vl-p-names-clash');
  if (!el) return;
  const hasDiscord = [...document.querySelectorAll('#vl-p-aliases .vl-alias-row')].some(row =>
    row.querySelector('.vl-alias-plat')?.value.trim().toLowerCase() === 'discord' && row.querySelector('.vl-alias-id')?.value.trim());
  el.textContent = vlNameClashText(_vlReg, id, [$('vl-p-name').value, ...$('vl-p-nicknames').value.split(',')], hasDiscord);
}

function vlSelectPerson(id) {
  _vlSelP = id;
  $('vl-people-grid').querySelectorAll('.vl-card').forEach(el => {
    el.classList.toggle('vl-sel', el.dataset.vid === id);
  });
  vlRenderPersonDetail(_vlReg?.villagers.find(v => v.id === id) ?? null);
  vlOpenDetail('vl-people-detail');
}

function vlStartNewPerson() {
  _vlSelP = null;
  $('vl-people-grid').querySelectorAll('.vl-card').forEach(el => el.classList.remove('vl-sel'));
  vlRenderPersonDetail(null);
  vlOpenDetail('vl-people-detail');
}

function vlRememberRowHtml(cat, currentVal) {
  const val = currentVal !== undefined ? currentVal : cat.default;
  const opts = [
    { v: true,   cls: 'vl-rem-free',  label: 'Free'  },
    { v: 'ask',  cls: 'vl-rem-ask',   label: 'Ask'   },
    { v: false,  cls: 'vl-rem-never', label: 'Never' },
  ];
  const btns = opts.map(o =>
    `<button class="vl-rem-btn ${o.cls}${o.v === val ? ' vl-rem-on' : ''}" data-cat="${esc(cat.key)}" data-val="${o.v}" type="button">${o.label}</button>`
  ).join('');
  return `<div class="vl-rem-row"><span class="vl-rem-label">${esc(cat.label)}</span><div class="vl-rem-toggle">${btns}</div></div>`;
}

// Disclosure row: for one remember-category, which circle may facts about this
// person in that category surface in? Default = session-bounded (the room the
// memory was made in caps it; never auto-widened). An explicit pick widens or
// tightens. 'ward-private' means "only ever when it's just us two".
function vlDisclosureRowHtml(cat, currentVal, categories) {
  const opts = [`<option value="">Default (session-bounded)</option>`,
    `<option value="ward-private"${currentVal === 'ward-private' ? ' selected' : ''}>Ward-private (just us)</option>`];
  for (const c of categories) {
    opts.push(`<option value="${esc(c.id)}"${currentVal === c.id ? ' selected' : ''}>${esc(c.name)}</option>`);
  }
  return `<div class="vl-rem-row"><span class="vl-rem-label">${esc(cat.label)}</span>` +
    `<select class="vl-disc-sel" data-cat="${esc(cat.key)}" style="flex:1">${opts.join('')}</select></div>`;
}

function vlRenderPersonDetail(villager) {
  const detail = $('vl-people-detail');
  const reg = _vlReg;
  if (!reg) return;
  const isNew = !villager;
  const selIds = new Set(villager?.categoryIds ?? []);
  const nonStrangerCats = reg.categories.filter(c => c.id !== VL_STRANGERS);

  const catToggles = nonStrangerCats.map(c =>
    `<button class="vl-cat-toggle${selIds.has(c.id) ? ' vl-on' : ''}" data-cid="${esc(c.id)}" type="button">${esc(c.name)}</button>`
  ).join('');

  const aliasRows = (villager?.aliases ?? []).map((a, i) => vlAliasRowHtml(i, a.platform, a.id, a.handle ?? '')).join('');

  const relFamOptions = Object.entries(VL_REL_FAM_LABELS).map(([val, label]) => {
    const sel = (villager?.relationToFamiliar ?? 'unaware') === val ? ' selected' : '';
    return `<option value="${esc(val)}"${sel}>${esc(label)}</option>`;
  }).join('');

  const remRows = VL_REMEMBER_CATS.map(cat =>
    vlRememberRowHtml(cat, villager?.remember?.[cat.key])
  ).join('');

  const discRows = VL_REMEMBER_CATS.map(cat =>
    vlDisclosureRowHtml(cat, villager?.disclosure?.[cat.key], reg.categories)
  ).join('');

  const graphNodeHtml = (!isNew && villager.graphNodeId)
    ? `<div style="font-size:0.75rem;color:var(--text-muted);margin-top:2px">Graph node: <code>${esc(villager.graphNodeId)}</code></div>`
    : '';

  detail.innerHTML = `
    <div class="vl-detail-head">${isNew ? 'Add person' : esc(villager.name)}</div>
    <div>
      <label class="vl-field-label" for="vl-p-name">Name</label>
      <input type="text" id="vl-p-name" value="${isNew ? '' : esc(villager.name)}" placeholder="e.g. Rowan" style="width:100%">
    </div>
    <div>
      <label class="vl-field-label" for="vl-p-nicknames">Also called <span class="field-hint">(commas between)</span></label>
      <input type="text" id="vl-p-nicknames" value="${isNew ? '' : esc((villager.nicknames ?? []).join(', '))}" placeholder="e.g. Ro, Rowboat" aria-describedby="vl-p-names-clash" style="width:100%">
      <div class="vl-name-clash" id="vl-p-names-clash" role="status"></div>
      <div class="field-hint hint-keep">These can come up in shared rooms. A legal or old name belongs in Private notes.</div>
      <div class="field-hint">Nicknames, short forms, what you call them. Your Familiar knows who you mean by these, and a message to one of them goes to this person.</div>
    </div>
    <div>
      <label class="vl-field-label" for="vl-p-pronouns">Pronouns <span class="field-hint">(optional)</span></label>
      <input type="text" id="vl-p-pronouns" value="${isNew ? '' : esc(villager.pronouns ?? '')}" placeholder="e.g. she/her, they/them" style="width:100%">
    </div>
    <div>
      <div class="vl-field-label" id="vl-p-cat-lbl">Categories <span class="field-hint">(can overlap)</span></div>
      <div class="vl-cat-toggles" id="vl-p-cat-toggles" role="group" aria-labelledby="vl-p-cat-lbl">${catToggles || '<span class="vl-chip-dim">No categories defined yet.</span>'}</div>
    </div>
    <div>
      <label class="vl-field-label" for="vl-p-rel-ward">Relation to the ward</label>
      <input type="text" id="vl-p-rel-ward" value="${isNew ? '' : esc(villager.relationToWard ?? '')}" placeholder="e.g. college roommate, therapist" style="width:100%">
    </div>
    <div>
      <label class="vl-field-label" for="vl-p-rel-fam">Stance toward me <span class="field-hint">(how they relate to the Familiar)</span></label>
      <select id="vl-p-rel-fam" style="width:100%">${relFamOptions}</select>
      <div class="field-hint">Decides how your Familiar may write to them on its own idea. Warm: a direct message. Neutral: only in a Discord room they're both in and that you've set to active. Any other: not at all. A message you ask it to pass on goes either way, and you see a copy of everything it sends.</div>
    </div>
    <div>
      <div class="vl-field-label" id="vl-p-aliases-lbl">Platform aliases <span class="field-hint">(matched by stable ID, not handle)</span></div>
      <div id="vl-p-aliases" role="group" aria-labelledby="vl-p-aliases-lbl" style="display:flex;flex-direction:column;gap:5px">${aliasRows}</div>
      <div class="vl-add-row"><button class="btn-ghost" id="vl-p-alias-add" type="button" style="font-size:0.8rem">+ Alias</button></div>
    </div>
    <div>
      <label class="vl-field-label" for="vl-p-conn">Connection note</label>
      <input type="text" id="vl-p-conn" value="${isNew ? '' : esc(villager.connection ?? '')}" placeholder="How do you know them?" style="width:100%">
    </div>
    <div>
      <label class="vl-field-label" for="vl-p-comm">Communication style <span class="field-hint">(optional)</span></label>
      <input type="text" id="vl-p-comm" value="${isNew ? '' : esc(villager.commStyleNotes ?? '')}" placeholder="e.g. direct, uses sarcasm, prefers short messages" style="width:100%">
    </div>
    <div>
      <label class="vl-field-label" for="vl-p-notes">Notes <span class="field-hint">(optional — shareable; the Familiar may use these even when others are present)</span></label>
      <textarea id="vl-p-notes" placeholder="Anything else worth knowing…" style="width:100%;min-height:3.5em;resize:vertical">${isNew ? '' : esc(villager.notes ?? '')}</textarea>
    </div>
    <div>
      <label class="vl-field-label" for="vl-p-private-notes">Private notes <span class="field-hint">(ward-only — for sensitive things like orientation, health, or a legal name. The Familiar sees these only when it's just you two; held back automatically when anyone else is present. Not for trivia.)</span></label>
      <textarea id="vl-p-private-notes" placeholder="Sensitive context, for you and the Familiar only…" style="width:100%;min-height:3.5em;resize:vertical">${isNew ? '' : esc(villager.privateNotes ?? '')}</textarea>
    </div>
    <div>
      <div class="vl-field-label" id="vl-p-remember-lbl">Memory consent <span class="field-hint">(what I may store about this person — for my human's own settings, see Knowledge → Remember tab)</span></div>
      <div id="vl-p-remember" class="vl-rem-grid" role="group" aria-labelledby="vl-p-remember-lbl">${remRows}</div>
    </div>
    <div role="group" aria-labelledby="vl-p-consent-lbl">
      <div class="vl-field-label" id="vl-p-consent-lbl">Standing consent <span class="field-hint">(when both you and this person have agreed, the Familiar stops asking for per-fact consent about them — a "never store" category above still holds)</span></div>
      <label class="vl-consent-line"><input type="checkbox" id="vl-p-consent-ward" ${villager?.standingConsent?.wardAgreed ? 'checked' : ''}> I agree the Familiar may keep memories about this person</label>
      <label class="vl-consent-line"><input type="checkbox" id="vl-p-consent-villager" ${villager?.standingConsent?.villagerAgreed ? 'checked' : ''}> This person has agreed too</label>
    </div>
    <div>
      <div class="vl-field-label" id="vl-p-disclosure-lbl">Disclosure <span class="field-hint">(who may hear facts about this person, per category. Default keeps them to the room the memory was made in; pick a circle to widen, or Ward-private to keep them to just us. My Familiar goes by this when it opens older notes, too)</span></div>
      <div id="vl-p-disclosure" class="vl-rem-grid" role="group" aria-labelledby="vl-p-disclosure-lbl">${discRows}</div>
    </div>
    ${graphNodeHtml}
    <div class="vl-actions">
      <button class="btn-send" id="vl-p-save" type="button">${isNew ? 'Add person' : 'Save'}</button>
      ${!isNew ? `<button class="btn-danger" id="vl-p-del" type="button">Delete</button>` : ''}
      <button class="btn-ghost vl-detail-back" id="vl-p-back" type="button" style="display:none">← Back</button>
    </div>
    <div class="vl-status" id="vl-p-status"></div>
  `;

  detail.querySelectorAll('.vl-cat-toggle').forEach(btn =>
    btn.addEventListener('click', () => btn.classList.toggle('vl-on'))
  );
  $('vl-p-alias-add').addEventListener('click', () => {
    const container = $('vl-p-aliases');
    const i = container.querySelectorAll('.vl-alias-row').length;
    const div = document.createElement('div');
    div.innerHTML = vlAliasRowHtml(i, '', '', '');
    const row = div.firstElementChild;
    row.querySelector('.vl-alias-rm').addEventListener('click', () => row.remove());
    container.appendChild(row);
  });
  detail.querySelectorAll('.vl-alias-rm').forEach(btn =>
    btn.addEventListener('click', () => btn.closest('.vl-alias-row').remove())
  );
  detail.querySelectorAll('.vl-rem-toggle').forEach(group => {
    group.querySelectorAll('.vl-rem-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        group.querySelectorAll('.vl-rem-btn').forEach(b => b.classList.remove('vl-rem-on'));
        btn.classList.add('vl-rem-on');
      });
    });
  });
  for (const f of ['vl-p-name', 'vl-p-nicknames']) $(f).addEventListener('input', () => vlShowNameClash(villager?.id ?? null));
  vlShowNameClash(villager?.id ?? null);
  $('vl-p-save').addEventListener('click', () => vlSavePerson(villager?.id ?? null));
  $('vl-p-del')?.addEventListener('click', () => vlDeletePerson(villager.id));
  vlBindBackBtn('vl-p-back', 'vl-people-detail');
}

function vlAliasRowHtml(i, platform, id, handle) {
  return `<div class="vl-alias-row" data-aidx="${i}">
    <input type="text" placeholder="platform" value="${esc(platform)}" class="vl-alias-plat">
    <input type="text" placeholder="stable id" value="${esc(id)}" class="vl-alias-id">
    <input type="text" placeholder="handle" value="${esc(handle)}" class="vl-alias-hdl">
    <button class="btn-ghost vl-alias-rm" type="button" title="Remove" aria-label="Remove alias" style="padding:2px 7px">${msIcon('close')}</button>
  </div>`;
}

async function vlSavePerson(id) {
  const status = $('vl-p-status');
  const name = $('vl-p-name').value.trim();
  if (!name) { status.textContent = 'Name is required.'; return; }
  const nicknames = $('vl-p-nicknames').value.split(',').map(n => n.trim()).filter(Boolean);
  const categoryIds = [...document.querySelectorAll('#vl-p-cat-toggles .vl-cat-toggle.vl-on')].map(b => b.dataset.cid);
  const aliases = [...document.querySelectorAll('#vl-p-aliases .vl-alias-row')]
    .map(row => ({
      platform: row.querySelector('.vl-alias-plat')?.value.trim() ?? '',
      id:       row.querySelector('.vl-alias-id')?.value.trim() ?? '',
      handle:   row.querySelector('.vl-alias-hdl')?.value.trim() || undefined,
    }))
    .filter(a => a.platform && a.id);
  const connection = $('vl-p-conn').value.trim();
  const pronouns = $('vl-p-pronouns')?.value.trim() || undefined;
  const relationToWard = $('vl-p-rel-ward')?.value.trim() || undefined;
  const relationToFamiliar = $('vl-p-rel-fam')?.value || 'unaware';
  const commStyleNotes = $('vl-p-comm')?.value.trim() || undefined;
  const notes = $('vl-p-notes')?.value.trim() || undefined;
  const privateNotes = $('vl-p-private-notes')?.value.trim() || undefined;
  const remember = {};
  document.querySelectorAll('#vl-p-remember .vl-rem-btn.vl-rem-on').forEach(btn => {
    const rawVal = btn.dataset.val;
    remember[btn.dataset.cat] = rawVal === 'true' ? true : rawVal === 'false' ? false : 'ask';
  });
  const standingConsent = {
    wardAgreed:     !!$('vl-p-consent-ward')?.checked,
    villagerAgreed: !!$('vl-p-consent-villager')?.checked,
  };
  const disclosure = {};
  document.querySelectorAll('#vl-p-disclosure .vl-disc-sel').forEach(sel => {
    const v = sel.value.trim();
    if (v) disclosure[sel.dataset.cat] = v;
  });
  status.textContent = 'Saving…';
  try {
    const r = await fetch(
      id ? `/api/village/villagers/${encodeURIComponent(id)}` : '/api/village/villagers',
      { method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, nicknames, categoryIds, aliases, connection,
          pronouns, relationToWard, relationToFamiliar, commStyleNotes, notes, privateNotes, remember, standingConsent, disclosure }) },
    );
    if (!r.ok) throw new Error(await vlErrMsg(r));
    const saved = await r.json();
    status.textContent = '✓ Saved';
    _vlReg = null;
    const reg = await vlFetch(true);
    _vlSelP = saved.id;
    vlRenderPeopleGrid(reg);
    vlRenderPersonDetail(reg.villagers.find(v => v.id === saved.id) ?? null);
    setTimeout(() => { const s = $('vl-p-status'); if (s) s.textContent = ''; }, 2000);
  } catch (err) { status.textContent = `Error: ${err.message}`; }
}

async function vlDeletePerson(id) {
  const v = _vlReg?.villagers.find(x => x.id === id);
  if (!v || !confirm(`Remove ${v.name} from your village?`)) return;
  const status = $('vl-p-status');
  status.textContent = 'Deleting…';
  try {
    const r = await fetch(`/api/village/villagers/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!r.ok) throw new Error(await vlErrMsg(r));
    _vlReg = null; _vlSelP = null;
    $('vl-people-detail').innerHTML = '<p style="color:var(--text-dim);font-size:0.85rem;padding:4px">Select a person or click &ldquo;+ Add person&rdquo;.</p>';
    vlCloseDetail('vl-people-detail');
    vlRenderPeopleGrid(await vlFetch(true));
  } catch (err) { status.textContent = `Error: ${err.message}`; }
}

// ── Categories ──

async function vlLoadCategories() {
  const grid = $('vl-cat-grid');
  grid.innerHTML = '<p class="logs-loading" style="grid-column:1/-1">Loading…</p>';
  try {
    vlRenderCatGrid(await vlFetch(true));
  } catch (err) { grid.innerHTML = vlErr(err); }
}

function vlRenderCatGrid(reg) {
  const grid = $('vl-cat-grid');
  grid.innerHTML = reg.categories.map(c => {
    const grants = Object.entries(c.grants ?? {});
    const grantHtml = grants.length
      ? grants.map(([k, v]) =>
          `<span class="${typeof v === 'string' ? 'vl-grant-chip vl-grant-chip-str' : 'vl-grant-chip'}">${esc(typeof v === 'string' ? `${k}: ${v}` : k)}</span>`
        ).join('')
      : `<span class="vl-grant-none">no grants</span>`;
    const badge = c.id === VL_STRANGERS ? ' 🔒' : c.builtin ? ' ⚙' : '';
    return `<div class="vl-card${_vlSelC === c.id ? ' vl-sel' : ''}" data-cid="${esc(c.id)}" tabindex="0" role="button" aria-label="${esc(c.name)}">
      <div class="vl-card-name" title="${esc(c.name)}">${esc(c.name)}${badge}</div>
      <div class="vl-grant-chips">${grantHtml}</div>
    </div>`;
  }).join('');
  grid.querySelectorAll('.vl-card').forEach(el => {
    el.addEventListener('click', () => vlSelectCategory(el.dataset.cid));
    el.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); vlSelectCategory(el.dataset.cid); }
    });
  });
}

function vlSelectCategory(id) {
  _vlSelC = id;
  $('vl-cat-grid').querySelectorAll('.vl-card').forEach(el =>
    el.classList.toggle('vl-sel', el.dataset.cid === id)
  );
  vlRenderCatDetail(_vlReg?.categories.find(c => c.id === id) ?? null);
  vlOpenDetail('vl-cat-detail');
}

function vlStartNewCategory() {
  _vlSelC = null;
  $('vl-cat-grid').querySelectorAll('.vl-card').forEach(el => el.classList.remove('vl-sel'));
  vlRenderCatDetail(null);
  vlOpenDetail('vl-cat-detail');
}

// Every permission a category can carry, with plain-language options —
// visible up front instead of a free-text key/value guessing game
// (docs/ui-ux-guidelines.md). Values mirror audience.js GRANT_LADDERS
// (false is "off" and omitted on save; absent ≡ denied) plus the
// identity-gate booleans from MARKER_GRANT_MAP.
const VL_KNOWN_GRANTS = [
  { key: 'schedule', label: 'Schedule', options: [
      { v: false,          t: 'Off — nothing about their time' },
      { v: 'coarse',       t: 'Free/busy only — day-parts, never what fills them' },
      { v: 'full',         t: 'Full — can also see what’s on' },
    ],
    hint: 'Lets people here coordinate time. "Free/busy" shares whether a morning/afternoon/evening is open; "Full" also names the items.' },
  { key: 'memories', label: 'Memories', options: [
      { v: false,    t: 'Off — no memory recall about them' },
      { v: 'shared', t: 'Shared only — things said in rooms they were in' },
      { v: true,     t: 'Broad — non-private memories may surface' },
    ],
    hint: 'How much remembered context the Familiar may draw on when talking with them. Ward-private memories never surface regardless.' },
  { key: 'contacts', label: 'Contacts', options: [
      { v: false,          t: 'Off — contact info stays hidden' },
      { v: 'care-visible', t: 'Care-visible — reachable in a crisis' },
      { v: true,           t: 'Full — normal contact visibility' },
    ],
    hint: '"Care-visible" means the Familiar may reach them when checking on you seriously matters, without day-to-day visibility.' },
  { key: 'identitySensitive', label: 'Sensitive identity notes', bool: true,
    hint: 'Identity sections marked sensitive become visible to this category.' },
  { key: 'health', label: 'Health context', bool: true,
    hint: 'Identity sections about health become visible to this category.' },
  { key: 'location', label: 'Location context', bool: true,
    hint: 'Identity sections about where you are/live become visible to this category.' },
  { key: 'proactiveContext', label: 'Proactive relationship context', bool: true,
    hint: 'In a 1:1 DM, your Familiar walks in remembering what it last said to this person — so a reply days later lands as an answer, not a "who are you again?". Off by default; anything it recalls still passes your content-sharing rules. Best for people it actually keeps up with.' },
];

// Content-gating topics (Phase 2b) — mirror content-tags.js CONTENT_TOPICS.
// Kept as a UI-local list (app.js is a browser script, can't import the Node
// module); the server validates against the canonical set on save.
const VL_CONTENT_TOPICS = [
  { key: 'general',       label: 'Everyday life' },
  { key: 'medical',       label: 'Physical health' },
  { key: 'mental-health', label: 'Mental health' },
  { key: 'sexuality',     label: 'Sexuality' },
  { key: 'gender',        label: 'Gender identity' },
  { key: 'family',        label: 'Family' },
  { key: 'relationships', label: 'Relationships' },
  { key: 'finances',      label: 'Finances' },
  { key: 'legal',         label: 'Legal matters' },
  { key: 'substance',     label: 'Substance use' },
  { key: 'religion',      label: 'Religion & faith' },
  { key: 'politics',      label: 'Politics' },
  { key: 'work',          label: 'Work' },
  { key: 'location',      label: 'Whereabouts' },
  { key: 'contact-info',  label: 'Contact info' },
];

function vlTopicRow(key, label, current, disabled) {
  const d = disabled ? ' disabled' : '';
  const cur = (current === 'open' || current === 'sensitive') ? current : 'none';
  const opts = [
    { v: 'none',      t: 'Hidden' },
    { v: 'open',      t: 'Open' },
    { v: 'sensitive', t: 'Sensitive too' },
  ].map(o => `<option value="${o.v}"${o.v === cur ? ' selected' : ''}>${esc(o.t)}</option>`).join('');
  return `<div class="vl-topic-row" data-topic="${esc(key)}">
    <span class="vl-topic-label">${esc(label)}</span>
    <select class="vl-topic-val"${d} aria-label="${esc(label)} — how much of this topic this circle sees">${opts}</select>
  </div>`;
}

function vlKnownGrantRow(def, current, disabled) {
  const d = disabled ? ' disabled' : '';
  const cur = current === undefined || current === null ? false : current;
  const opts = def.bool
    ? [{ v: false, t: 'Off' }, { v: true, t: 'On' }]
    : def.options;
  const optHtml = opts.map(o =>
    `<option value="${esc(String(o.v))}"${String(o.v) === String(cur) ? ' selected' : ''}>${esc(o.t)}</option>`).join('');
  return `<div class="vl-grant-known" data-grant-key="${esc(def.key)}">
    <div class="vl-grant-known-label">${esc(def.label)}</div>
    <select class="vl-grant-known-val"${d} aria-label="${esc(def.label)} permission">${optHtml}</select>
    <p class="field-hint">${esc(def.hint)}</p>
  </div>`;
}

function vlRenderCatDetail(cat) {
  const detail = $('vl-cat-detail');
  const isNew    = !cat;
  const isLocked = cat?.id === VL_STRANGERS;
  const isBuiltin = cat?.builtin && !isNew;

  const grants = cat?.grants ?? {};
  const knownKeys = new Set(VL_KNOWN_GRANTS.map(g => g.key));
  const knownRows = VL_KNOWN_GRANTS.map(def => vlKnownGrantRow(def, grants[def.key], isLocked)).join('');
  // Unknown/custom keys (forward-compat, hand-added) keep the free-form
  // editor — but tucked behind an "Advanced" disclosure, not up front.
  // `topics` (the content-gating per-topic map) is a nested object, NOT a
  // free-form grant — it must never render as a raw row (would show
  // "[object Object]" and, worse, vlReadGrants would re-serialize it to a
  // string and destroy the map). Its own editor arrives in Phase 2b; for now
  // it round-trips untouched (the server preserves it on a topic-less save).
  const customEntries = Object.entries(grants).filter(([k]) => !knownKeys.has(k) && k !== 'topics');
  const customRows = customEntries.map(([k, v], i) =>
    vlGrantRowHtml(i, k, typeof v === 'string' ? 'str' : 'bool', typeof v === 'string' ? v : (v ? 'true' : 'false'), isLocked)
  ).join('');

  detail.innerHTML = `
    <div class="vl-detail-head">${isNew ? 'New category' : esc(cat.name)}</div>
    ${isLocked ? `<p class="vl-note">🔒 The floor — everyone unrecognized resolves here. Grants are permanently locked to empty.</p>` : ''}
    <div>
      <label class="vl-field-label" for="vl-c-name">Name${isBuiltin ? ' <span class="vl-lock">(fixed)</span>' : ''}</label>
      <input type="text" id="vl-c-name" value="${isNew ? '' : esc(cat.name)}" placeholder="e.g. Close Friends" style="width:100%"${isBuiltin ? ' disabled' : ''}>
    </div>
    <div>
      <div class="vl-field-label" id="vl-c-grants-known-lbl">What people in this category may know or see</div>
      <div id="vl-c-grants-known" role="group" aria-labelledby="vl-c-grants-known-lbl">${knownRows}</div>
      ${(!isNew && !isLocked) ? `
      <details class="vl-grants-advanced vl-topics-section">
        <summary>Content topics — which kinds of memory this circle may see</summary>
        <p class="field-hint">Every memory is tagged by topic. This circle sees a topic's memories only up to the level you allow: <strong>Open</strong> for everyday mentions, <strong>Sensitive too</strong> for the deeper ones, <strong>Hidden</strong> for none. (New topic-based gating — takes effect as memories get tagged.)</p>
        <div id="vl-c-topics">${VL_CONTENT_TOPICS.map(t => vlTopicRow(t.key, t.label, grants.topics?.[t.key], isLocked)).join('')}</div>
      </details>` : ''}
      <details class="vl-grants-advanced"${customEntries.length ? ' open' : ''}>
        <summary>Advanced: custom grants</summary>
        <div id="vl-c-grants" style="display:flex;flex-direction:column;gap:5px">${customRows}</div>
        ${!isLocked ? `<div class="vl-add-row"><button class="btn-ghost" id="vl-c-grant-add" type="button" style="font-size:0.8rem">+ Custom grant</button></div>` : ''}
      </details>
    </div>
    ${!isLocked ? `
    <div class="vl-actions">
      <button class="btn-send" id="vl-c-save" type="button">${isNew ? 'Create' : 'Save'}</button>
      ${!isNew && !cat.builtin ? `<button class="btn-danger" id="vl-c-del" type="button">Delete</button>` : ''}
      <button class="btn-ghost vl-detail-back" id="vl-c-back" type="button" style="display:none">← Back</button>
    </div>` : ''}
    <div class="vl-status" id="vl-c-status"></div>
  `;

  if (!isLocked) {
    $('vl-c-grant-add')?.addEventListener('click', () => {
      const container = $('vl-c-grants');
      const i = container.querySelectorAll('.vl-grant-row').length;
      const div = document.createElement('div');
      div.innerHTML = vlGrantRowHtml(i, '', 'bool', 'true', false);
      const row = div.firstElementChild;
      row.querySelector('.vl-grant-rm')?.addEventListener('click', () => row.remove());
      container.appendChild(row);
    });
    detail.querySelectorAll('.vl-grant-rm').forEach(btn =>
      btn.addEventListener('click', () => btn.closest('.vl-grant-row').remove())
    );
    $('vl-c-save').addEventListener('click', () => vlSaveCategory(cat?.id ?? null, isBuiltin));
    $('vl-c-del')?.addEventListener('click', () => vlDeleteCategory(cat.id));
    vlBindBackBtn('vl-c-back', 'vl-cat-detail');
  }
}

function vlGrantRowHtml(i, key, type, val, disabled) {
  const d = disabled ? ' disabled' : '';
  return `<div class="vl-grant-row" data-gidx="${i}">
    <input type="text" placeholder="grant key" value="${esc(key)}" class="vl-grant-key"${d}>
    <select class="vl-grant-type"${d}>
      <option value="bool"${type === 'bool' ? ' selected' : ''}>bool</option>
      <option value="str"${type === 'str' ? ' selected' : ''}>string</option>
    </select>
    <input type="text" placeholder="true / value" value="${esc(val)}" class="vl-grant-val"${d}>
    ${!disabled ? `<button class="btn-ghost vl-grant-rm" type="button" title="Remove" aria-label="Remove grant" style="padding:2px 7px">${msIcon('close')}</button>` : '<span></span>'}
  </div>`;
}

function vlReadGrants() {
  const grants = {};
  // Structured known grants: "false" selections are omitted entirely —
  // absent ≡ denied in audience.js, and an explicit false would read as
  // a grant row in every list view.
  document.querySelectorAll('#vl-c-grants-known .vl-grant-known').forEach(row => {
    const key = row.dataset.grantKey;
    const raw = row.querySelector('.vl-grant-known-val')?.value;
    if (!key || raw === undefined || raw === 'false') return;
    grants[key] = raw === 'true' ? true : raw;
  });
  // Advanced free-form rows (custom keys) keep the old shape.
  document.querySelectorAll('#vl-c-grants .vl-grant-row').forEach(row => {
    const key = row.querySelector('.vl-grant-key')?.value.trim();
    const type = row.querySelector('.vl-grant-type')?.value;
    const val  = row.querySelector('.vl-grant-val')?.value.trim();
    if (!key) return;
    grants[key] = type === 'str' ? val : (val.toLowerCase() !== 'false' && val !== '0');
  });
  // Content-topic grants (Phase 2b): rendered only for an EXISTING category's
  // editor — a new category has none, so we omit `topics` entirely and let the
  // server seed it from the coarse grants. When the section IS present we emit
  // an explicit map (even empty) so "set every topic to Hidden" persists rather
  // than re-deriving.
  const topicSection = document.getElementById('vl-c-topics');
  if (topicSection) {
    const topics = {};
    topicSection.querySelectorAll('.vl-topic-row').forEach(row => {
      const key = row.dataset.topic;
      const val = row.querySelector('.vl-topic-val')?.value;
      if (key && (val === 'open' || val === 'sensitive')) topics[key] = val;
    });
    grants.topics = topics;
  }
  return grants;
}

async function vlSaveCategory(id, nameDisabled) {
  const status = $('vl-c-status');
  const nameVal = $('vl-c-name')?.value.trim();
  if (!id && !nameVal) { status.textContent = 'Name is required.'; return; }
  const grants = vlReadGrants();
  const body = id
    ? { grants, ...(nameDisabled ? {} : { name: nameVal }) }
    : { name: nameVal, grants };
  status.textContent = 'Saving…';
  try {
    const r = await fetch(
      id ? `/api/village/categories/${encodeURIComponent(id)}` : '/api/village/categories',
      { method: id ? 'PATCH' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    );
    if (!r.ok) throw new Error(await vlErrMsg(r));
    const saved = await r.json();
    status.textContent = '✓ Saved';
    _vlReg = null;
    const reg = await vlFetch(true);
    _vlSelC = saved.id;
    vlRenderCatGrid(reg);
    vlRenderCatDetail(reg.categories.find(c => c.id === saved.id) ?? null);
    setTimeout(() => { const s = $('vl-c-status'); if (s) s.textContent = ''; }, 2000);
  } catch (err) { status.textContent = `Error: ${err.message}`; }
}

async function vlDeleteCategory(id) {
  const cat = _vlReg?.categories.find(c => c.id === id);
  if (!cat) return;
  const wouldBeEmpty = (_vlReg?.villagers ?? []).filter(v =>
    v.categoryIds?.includes(id) && v.categoryIds.filter(x => x !== id).length === 0
  );
  let reassignTo = null;
  if (wouldBeEmpty.length > 0) {
    const others = (_vlReg?.categories ?? []).filter(c => c.id !== id);
    const pick = prompt(
      `${wouldBeEmpty.length} person(s) only have this category.\n\nEnter the name of a category to move them to (or leave blank for Strangers):\n\n${others.map(c => c.name).join(', ')}`,
    );
    if (pick === null) return;
    const target = pick.trim() ? others.find(c => c.name.toLowerCase() === pick.trim().toLowerCase()) : null;
    if (pick.trim() && !target) { alert('Category not found.'); return; }
    reassignTo = target?.id ?? VL_STRANGERS;
  } else if (!confirm(`Delete "${cat.name}"?`)) return;

  const status = $('vl-c-status');
  status.textContent = 'Deleting…';
  try {
    const qs = reassignTo ? `?reassignTo=${encodeURIComponent(reassignTo)}` : '';
    const r = await fetch(`/api/village/categories/${encodeURIComponent(id)}${qs}`, { method: 'DELETE' });
    if (!r.ok) throw new Error(await vlErrMsg(r));
    _vlReg = null; _vlSelC = null;
    $('vl-cat-detail').innerHTML = '<p style="color:var(--text-dim);font-size:0.85rem;padding:4px">Select a category to view or edit.</p>';
    vlCloseDetail('vl-cat-detail');
    vlRenderCatGrid(await vlFetch(true));
  } catch (err) { status.textContent = `Error: ${err.message}`; }
}

// ── Saved server list (derived from knocks + GUILD_CREATE) ──

// The servers the Familiar is in, kept so the knock list can name the server a
// channel belongs to instead of showing a raw guild ID. Loaded before knocks.
let _vlServers = [];

/** A readable server name for a guild id, from the saved list; falls back plainly. */
function vlServerName(guildId) {
  if (!guildId) return 'Direct messages';
  const s = _vlServers.find(x => x.guildId === guildId);
  return s?.name || `Server ${guildId}`;
}

// Collapse state for the server list, kept across re-renders within a session.
let _vlServersCollapsed = false;

async function vlLoadServers() {
  try {
    const r = await fetch('/api/village/servers');
    _vlServers = r.ok ? await r.json() : [];
  } catch { _vlServers = []; }
  vlRenderServers();
}

function vlRenderServers() {
  const box = $('vl-servers');
  if (!box) return;
  if (!Array.isArray(_vlServers) || !_vlServers.length) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  box.classList.remove('hidden');
  const collapsed = _vlServersCollapsed;
  const rows = _vlServers.map((s, i) => {
    const sub = [
      `id ${esc(s.guildId)}`,
      s.lastSeenAt ? `seen ${new Date(s.lastSeenAt).toLocaleDateString()}` : '',
    ].filter(Boolean).join(' · ');
    return `<div class="vl-knock" data-si="${i}">
      <div class="vl-knock-info">
        <div class="vl-knock-name">${esc(s.name || `Server ${s.guildId}`)}</div>
        <div class="vl-knock-sub">${sub}</div>
      </div>
      <div class="vl-knock-actions">
        <button class="btn-ghost vl-server-x" type="button" title="Forget this server (it reappears if my Familiar is active there again)" aria-label="Forget server">${msIcon('close')}</button>
      </div>
    </div>`;
  }).join('');
  box.innerHTML = `<button class="vl-servers-toggle vl-knocks-head" type="button" aria-expanded="${!collapsed}" aria-controls="vl-servers-body">
      <span class="hint-chev">▶</span> 🖥 Servers <span class="vl-servers-count">(${_vlServers.length})</span>
    </button>
    <div class="field-hint">— the Discord servers my Familiar is in, derived from where it's been. Naming only; access is set by Locations + circles below.</div>
    <div id="vl-servers-body" class="vl-servers-body${collapsed ? ' hidden' : ''}">${rows}</div>`;
  box.querySelector('.vl-servers-toggle')?.addEventListener('click', () => {
    _vlServersCollapsed = !_vlServersCollapsed;
    vlRenderServers();
  });
  box.querySelectorAll('.vl-knock').forEach(row => {
    const s = _vlServers[Number(row.dataset.si)];
    row.querySelector('.vl-server-x').addEventListener('click', () => vlDismissServer(s));
  });
}

async function vlDismissServer(s) {
  if (!s?.guildId) return;
  if (!confirm(`Forget "${s.name || s.guildId}"? It reappears if my Familiar is active there again.`)) return;
  try {
    await fetch('/api/village/servers', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guildId: s.guildId, platform: s.platform }),
    });
  } catch { /* best-effort */ }
  vlLoadServers();
}

// ── Location knock list (V4.x) — grouped by server ──

async function vlLoadLocationKnocks() {
  const box = $('vl-location-knocks');
  if (!box) return;
  try {
    const r = await fetch('/api/village/location-knocks');
    vlRenderLocationKnocks(r.ok ? await r.json() : []);
  } catch { box.classList.add('hidden'); }
}

/** Pull the guild id off a knock (explicit field, else parsed from the key). */
function vlKnockGuildId(k) {
  return k.guildId || (k.key.match(/guild:([^:]+)/)?.[1] ?? '');
}

function vlRenderLocationKnocks(knocks) {
  const box = $('vl-location-knocks');
  if (!box) return;
  if (!Array.isArray(knocks) || !knocks.length) {
    box.classList.add('hidden');
    box.innerHTML = '';
    return;
  }
  box.classList.remove('hidden');

  // Group by server so a big server's channels sit together under its name
  // instead of a flat channel soup. Groups ordered by their most-recent knock.
  const groups = new Map();
  knocks.forEach((k, i) => {
    const gid = vlKnockGuildId(k);
    if (!groups.has(gid)) groups.set(gid, []);
    groups.get(gid).push({ k, i });
  });
  const orderedGids = [...groups.keys()].sort((a, b) => {
    const la = Math.max(...groups.get(a).map(({ k }) => new Date(k.lastSeenAt || 0).getTime()));
    const lb = Math.max(...groups.get(b).map(({ k }) => new Date(k.lastSeenAt || 0).getTime()));
    return lb - la;
  });

  box.innerHTML = `<div class="vl-knocks-head">🚪 Knocked on the door <span class="field-hint">— Discord channels my Familiar has spoken in that aren't registered yet. Register them to set an access ceiling.</span></div>`
    + orderedGids.map(gid => {
      const rows = groups.get(gid).map(({ k, i }) => {
        const channelId = k.channelId || (k.key.split(':channel:')[1] ?? '');
        const displayKey = channelId ? `#${channelId}` : k.key;
        const sub = [
          esc(k.platform ?? ''),
          `${k.count ?? 1}×, last ${k.lastSeenAt ? new Date(k.lastSeenAt).toLocaleString() : '?'}`,
        ].filter(Boolean).join(' · ');
        return `<div class="vl-knock" data-lki="${i}">
          <div class="vl-knock-info">
            <div class="vl-knock-name">${esc(displayKey)} <span class="vl-knock-id">${esc(k.key)}</span></div>
            <div class="vl-knock-sub">${sub}</div>
          </div>
          <div class="vl-knock-actions">
            <button class="btn-secondary vl-loc-knock-register" type="button">Register</button>
            <button class="btn-ghost vl-loc-knock-x" type="button" title="Dismiss (the channel can knock again — nothing is blocked)" aria-label="Dismiss channel knock">${msIcon('close')}</button>
          </div>
        </div>`;
      }).join('');
      return `<div class="vl-knock-group"><div class="vl-knock-group-head">${esc(vlServerName(gid))}</div>${rows}</div>`;
    }).join('');

  box.querySelectorAll('.vl-knock[data-lki]').forEach(row => {
    const k = knocks[Number(row.dataset.lki)];
    row.querySelector('.vl-loc-knock-register').addEventListener('click', () => vlRegisterFromLocationKnock(k));
    row.querySelector('.vl-loc-knock-x').addEventListener('click', () => vlDismissLocationKnock(k));
  });
}

async function vlDismissLocationKnock(k, { silent = false } = {}) {
  if (!silent && !confirm(`Dismiss knock from ${k.key}? It can knock again — nothing is blocked.`)) return;
  try {
    await fetch('/api/village/location-knocks', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: k.key }),
    });
  } catch { /* best-effort */ }
  vlLoadLocationKnocks();
}

/** Open the new-location panel prefilled with the knock's key. */
function vlRegisterFromLocationKnock(k) {
  vlStartNewLocation();
  const keyEl = $('vl-l-key');
  if (keyEl) keyEl.value = k.key;
  const labelEl = $('vl-l-label');
  if (labelEl) {
    const channelId = k.channelId || (k.key.split(':channel:')[1] ?? '');
    labelEl.value = channelId ? `Discord #${channelId}` : '';
  }
}

// ── Locations ──

async function vlLoadLocations() {
  const list = $('vl-loc-list');
  list.innerHTML = '<p class="logs-loading">Loading…</p>';
  try {
    vlRenderLocList(await vlFetch(true));
  } catch (err) { list.innerHTML = vlErr(err); }
  // Servers first so the knock groups can show real server names, not IDs.
  await vlLoadServers();
  vlLoadLocationKnocks();
}

function vlRenderLocList(reg) {
  const list = $('vl-loc-list');
  if (!reg.locations.length) {
    list.innerHTML = '<p class="vl-chip-dim" style="padding:12px">No locations yet. Click "+ Add location".</p>';
    return;
  }
  const catMap = new Map(reg.categories.map(c => [c.id, c]));
  list.innerHTML = reg.locations.map(l => {
    const cat = catMap.get(l.assignedCategoryId);
    const chip = cat ? `<span class="vl-chip${cat.builtin ? ' vl-chip-green' : ''}" style="flex-shrink:0">${esc(cat.name)}</span>` : '';
    const mode = ['strict', 'lurk', 'active'].includes(l.mode) ? l.mode : 'strict';
    const modeChip = mode !== 'strict'
      ? `<span class="vl-chip" style="flex-shrink:0" title="Presence mode">${esc(mode)}</span>` : '';
    const botChip = l.readBots === true
      ? `<span class="vl-chip" style="flex-shrink:0" title="Reads other bots & Familiars">🤖</span>` : '';
    return `<div class="vl-loc-card${_vlSelL === l.key ? ' vl-sel' : ''}" data-lkey="${esc(l.key)}" tabindex="0" role="button">
      <div class="vl-loc-label" title="${esc(l.label)}">${esc(l.label)}</div>
      <div class="vl-loc-key"   title="${esc(l.key)}">${esc(l.key)}</div>
      ${modeChip}${botChip}${chip}
    </div>`;
  }).join('');
  list.querySelectorAll('.vl-loc-card').forEach(el => {
    el.addEventListener('click', () => vlSelectLocation(el.dataset.lkey));
    el.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); vlSelectLocation(el.dataset.lkey); }
    });
  });
}

function vlSelectLocation(key) {
  _vlSelL = key;
  $('vl-loc-list').querySelectorAll('.vl-loc-card').forEach(el =>
    el.classList.toggle('vl-sel', el.dataset.lkey === key)
  );
  vlRenderLocDetail(_vlReg?.locations.find(l => l.key === key) ?? null);
  vlOpenDetail('vl-loc-detail');
}

function vlStartNewLocation() {
  _vlSelL = null;
  $('vl-loc-list').querySelectorAll('.vl-loc-card').forEach(el => el.classList.remove('vl-sel'));
  vlRenderLocDetail(null);
  vlOpenDetail('vl-loc-detail');
}

function vlRenderLocDetail(loc) {
  const detail = $('vl-loc-detail');
  const reg = _vlReg;
  if (!reg) return;
  const isNew = !loc;
  const catOpts = reg.categories.map(c =>
    `<option value="${esc(c.id)}"${loc?.assignedCategoryId === c.id ? ' selected' : ''}>${esc(c.name)}</option>`
  ).join('');

  // Connection dropdown — lets the ward assign a specific API connection
  // (e.g. a throttled key for public Discord rooms) instead of the primary.
  const connOpts = [
    `<option value=""${!loc?.connectionId ? ' selected' : ''}>— use default —</option>`,
    ...(state.connections ?? []).map(c => {
      const label = c.name || c.provider || c.id;
      return `<option value="${esc(c.id)}"${loc?.connectionId === c.id ? ' selected' : ''}>${esc(label)}</option>`;
    }),
  ].join('');

  detail.innerHTML = `
    <div class="vl-detail-head">${isNew ? 'Add location' : esc(loc.label)}</div>
    <div>
      <label class="vl-field-label" for="vl-l-key">Key <span class="field-hint">(unique, e.g. discord:guild:123:channel:456)</span></label>
      <input type="text" id="vl-l-key" value="${isNew ? '' : esc(loc.key)}" placeholder="discord:guild:…" style="width:100%"${!isNew ? ' readonly' : ''}>
    </div>
    <div>
      <label class="vl-field-label" for="vl-l-label">Label</label>
      <input type="text" id="vl-l-label" value="${isNew ? '' : esc(loc.label)}" placeholder="e.g. #general in Rowan's server" style="width:100%">
    </div>
    <div>
      <label class="vl-field-label" for="vl-l-cat">Trust ceiling <span class="field-hint">(anyone here is treated as at most this)</span></label>
      <select id="vl-l-cat" style="width:100%">${catOpts}</select>
    </div>
    <div>
      <label class="vl-field-label" for="vl-l-conn">Connection <span class="field-hint">(optional — use a specific API key for this location)</span></label>
      <select id="vl-l-conn" style="width:100%">${connOpts}</select>
    </div>
    <div>
      <label class="vl-field-label" for="vl-l-rate">Rate limit (messages/hour, optional)</label>
      <input type="number" id="vl-l-rate" value="${loc?.rateLimit?.perHour ?? ''}" placeholder="unlimited" min="0" step="1" style="width:100%">
    </div>
    <div>
      <label class="vl-field-label" for="vl-l-mode">Presence <span class="field-hint">(how the Familiar behaves in this room)</span></label>
      <select id="vl-l-mode" style="width:100%">
        <option value="strict">Strict — only replies when @-mentioned</option>
        <option value="lurk">Lurk — reads the room, replies when addressed</option>
        <option value="active">Active — can chime in without being mentioned</option>
      </select>
    </div>
    <div>
      <label class="vl-field-label" for="vl-l-callmode">Voice call <span class="field-hint">(whether the Familiar joins this as a voice channel)</span></label>
      <select id="vl-l-callmode" style="width:100%">
        <option value="summon">Summon — joins only when asked (!call, or “come to voice”)</option>
        <option value="auto">Auto — also joins when you enter this voice channel</option>
        <option value="off">Off — never joins here</option>
      </select>
      <p class="field-hint">For a voice-channel location. Default <b>summon</b>: the Familiar joins when you ask, never on its own. <b>Auto</b> adds hands-free joining the moment you enter. <b>Off</b> fully disables voice here, even <code>!call</code>.</p>
    </div>
    <div id="vl-l-active-opts" style="display:none;padding-left:8px;border-left:2px solid var(--border,#333)">
      <label class="vl-field-label" for="vl-l-active-strategy">Active cadence</label>
      <select id="vl-l-active-strategy" style="width:100%">
        <option value="llm">Familiar's judgment — decides each time whether to speak</option>
        <option value="tiers">Activity tiers — paces itself to how busy the room is</option>
      </select>
      <label class="vl-field-label" for="vl-l-active-cooldown" style="margin-top:6px">Min seconds between unprompted replies</label>
      <input type="number" id="vl-l-active-cooldown" value="${loc?.activeCooldownSec ?? ''}" placeholder="60" min="0" step="5" style="width:100%">
      <p class="field-hint">A hard floor on unprompted turns, so active presence stays affordable. The hourly rate limit above still applies on top.</p>
    </div>
    <div>
      <label style="display:flex;align-items:center;gap:8px;cursor:pointer">
        <input type="checkbox" id="vl-l-readbots">
        <span class="vl-field-label" style="margin:0">Read other bots &amp; Familiars here</span>
      </label>
      <p class="field-hint">Off by default. On = the Familiar sees and can answer other bots/Familiars in this room (it still never answers itself; loops are paced by the cooldown and rate limit above). Use for shared Familiar channels.</p>
    </div>
    <div class="vl-actions">
      <button class="btn-send" id="vl-l-save" type="button">${isNew ? 'Add location' : 'Save'}</button>
      ${!isNew ? `<button class="btn-danger" id="vl-l-del" type="button">Delete</button>` : ''}
      <button class="btn-ghost vl-detail-back" id="vl-l-back" type="button" style="display:none">← Back</button>
    </div>
    <div class="vl-status" id="vl-l-status"></div>
  `;

  // Presence mode: <select>s can't carry a selected attr via the template
  // above without string-building, so set the values and wire the
  // active-options reveal here after the markup lands.
  const modeSel = $('vl-l-mode');
  if (modeSel) {
    modeSel.value = ['strict', 'lurk', 'active'].includes(loc?.mode) ? loc.mode : 'strict';
    const stratSel = $('vl-l-active-strategy');
    if (stratSel) stratSel.value = loc?.activeStrategy === 'tiers' ? 'tiers' : 'llm';
    const toggleActiveOpts = () => {
      const box = $('vl-l-active-opts');
      if (box) box.style.display = modeSel.value === 'active' ? '' : 'none';
    };
    modeSel.addEventListener('change', toggleActiveOpts);
    toggleActiveOpts();
  }
  const callModeSel = $('vl-l-callmode');
  if (callModeSel) callModeSel.value = ['off', 'summon', 'auto'].includes(loc?.callMode) ? loc.callMode : 'summon';
  const readBotsBox = $('vl-l-readbots');
  if (readBotsBox) readBotsBox.checked = loc?.readBots === true;

  $('vl-l-save').addEventListener('click', () => vlSaveLocation(loc?.key ?? null));
  $('vl-l-del')?.addEventListener('click', () => vlDeleteLocation(loc.key));
  vlBindBackBtn('vl-l-back', 'vl-loc-detail');
}

async function vlSaveLocation(key) {
  const status = $('vl-l-status');
  const locKey  = $('vl-l-key').value.trim();
  if (!locKey) { status.textContent = 'Key is required.'; return; }
  const label  = $('vl-l-label').value.trim() || locKey;
  const assignedCategoryId = $('vl-l-cat').value;
  const connectionId = $('vl-l-conn')?.value || null;
  const rateRaw = $('vl-l-rate').value.trim();
  const rateLimit = rateRaw ? { perHour: parseInt(rateRaw, 10) } : null;
  const mode = $('vl-l-mode')?.value || 'strict';
  const activeStrategy = $('vl-l-active-strategy')?.value || 'llm';
  const cdRaw = $('vl-l-active-cooldown')?.value.trim();
  const activeCooldownSec = cdRaw ? parseInt(cdRaw, 10) : undefined;
  const readBots = $('vl-l-readbots')?.checked === true;
  const callMode = $('vl-l-callmode')?.value || 'summon';
  status.textContent = 'Saving…';
  try {
    const r = await fetch('/api/village/locations', {
      method: key ? 'PATCH' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: locKey, label, assignedCategoryId, connectionId, rateLimit, mode, activeStrategy, activeCooldownSec, readBots, callMode }),
    });
    if (!r.ok) throw new Error(await vlErrMsg(r));
    const saved = await r.json();
    status.textContent = '✓ Saved';
    _vlReg = null;
    const reg = await vlFetch(true);
    _vlSelL = saved.key;
    vlRenderLocList(reg);
    vlRenderLocDetail(reg.locations.find(l => l.key === saved.key) ?? null);
    vlLoadLocationKnocks();
    setTimeout(() => { const s = $('vl-l-status'); if (s) s.textContent = ''; }, 2000);
  } catch (err) { status.textContent = `Error: ${err.message}`; }
}

async function vlDeleteLocation(key) {
  if (!confirm(`Delete location "${key}"?`)) return;
  const status = $('vl-l-status');
  status.textContent = 'Deleting…';
  try {
    const r = await fetch('/api/village/locations', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
    });
    if (!r.ok) throw new Error(await vlErrMsg(r));
    _vlReg = null; _vlSelL = null;
    $('vl-loc-detail').innerHTML = '<p style="color:var(--text-dim);font-size:0.85rem;padding:4px">Select a location to view or edit.</p>';
    vlCloseDetail('vl-loc-detail');
    vlRenderLocList(await vlFetch(true));
  } catch (err) { status.textContent = `Error: ${err.message}`; }
}

// ── Mobile detail-panel helpers ──

function vlOpenDetail(id) {
  const el = $(id);
  if (!el) return;
  el.classList.add('vl-open');
  // Show back button only on mobile
  el.querySelectorAll('.vl-detail-back').forEach(b => {
    b.style.display = window.matchMedia('(max-width: 767px)').matches ? '' : 'none';
  });
}
function vlCloseDetail(id) { $(id)?.classList.remove('vl-open'); }
function vlBindBackBtn(btnId, panelId) {
  const btn = $(btnId);
  if (!btn) return;
  btn.style.display = window.matchMedia('(max-width: 767px)').matches ? '' : 'none';
  btn.addEventListener('click', () => vlCloseDetail(panelId));
}

// ── Session audience (Village Support V2) ────────────────────────────────────
//
// Tracks who is physically present during the session. The Familiar is aware
// of them (referenced in context) and V3 will use the list for knowledge
// gating. State lives in `state.sessionAudience` and is cleared on new session.

let _audienceReg = null; // cached village registry for the popover

function toggleAudiencePopover() {
  const popover = $('audience-popover');
  if (!popover) return;
  if (popover.classList.contains('hidden')) openAudiencePopover();
  else closeAudiencePopover();
}

function openAudiencePopover() {
  const popover = $('audience-popover');
  if (!popover) return;
  popover.classList.remove('hidden');
  $('audience-btn').setAttribute('aria-expanded', 'true');
  $('audience-btn').classList.add('active');
  audiencePopulateDatalist();
  renderAudienceChips();
  $('audience-search').focus();
}

function closeAudiencePopover() {
  const popover = $('audience-popover');
  if (!popover) return;
  popover.classList.add('hidden');
  $('audience-btn').setAttribute('aria-expanded', 'false');
  $('audience-btn').classList.remove('active');
}

async function audiencePopulateDatalist() {
  try {
    if (!_audienceReg) {
      const r = await fetch('/api/village');
      if (r.ok) _audienceReg = await r.json();
    }
    const dl = $('audience-datalist');
    if (!dl || !_audienceReg) return;
    dl.innerHTML = (_audienceReg.villagers ?? []).map(v =>
      `<option value="${esc(v.name)}">`
    ).join('');
  } catch { /* network blip — datalist stays empty, free-text still works */ }
}

function audienceAddFromInput() {
  const input = $('audience-search');
  const name  = input?.value.trim();
  if (!name) return;
  addAudienceParticipant(name);
  input.value = '';
}

// Put someone in "who's here": resolved to their villager id when the name
// matches one, else kept as the name (a stranger to the gate). Once each, by id
// or by name.
function addAudienceParticipant(name) {
  const villager = villagerCalled(_audienceReg, name);
  const id = villager?.id ?? null;
  const audience = state.sessionAudience ?? { location: null, participants: [] };
  const lc = name.toLowerCase();
  const already = audience.participants.some(p => typeof p === 'string'
    ? p.toLowerCase() === lc
    : (id && p.id === id) || String(p.name ?? '').toLowerCase() === lc);
  if (already) return;
  audience.participants = [...audience.participants, id ? { id, name: villager.name } : { id: null, name }];
  state.sessionAudience = audience;
  saveSettings();
  renderAudienceChips();
  updateAudienceBtn();
}

// The hand-over's way in. They're in "who's here" at once, by name (a stranger
// to the gate, the strictest), so the very next message is already gated; once
// the registry is loaded a villager's entry becomes theirs, with their circles.
async function audienceAddName(name) {
  addAudienceParticipant(name);
  if (_audienceReg) return;
  try { const r = await fetch('/api/village'); if (r.ok) _audienceReg = await r.json(); } catch { return; }
  const villager = villagerCalled(_audienceReg, name);
  const audience = state.sessionAudience;
  if (!villager || !audience) return;
  const lc = name.toLowerCase();
  const i = audience.participants.findIndex(p => typeof p !== 'string' && !p.id && String(p.name ?? '').toLowerCase() === lc);
  if (i < 0 || audience.participants.some(p => p?.id === villager.id)) return;
  audience.participants = audience.participants.map((p, j) => (j === i ? { id: villager.id, name: villager.name } : p));
  saveSettings();
  renderAudienceChips();
  updateAudienceBtn();
}

function audienceRemove(identifier) {
  const audience = state.sessionAudience ?? { location: null, participants: [] };
  audience.participants = audience.participants.filter(p => {
    const key = (typeof p === 'string' ? p : p.name);
    return key !== identifier;
  });
  state.sessionAudience = audience;
  saveSettings();
  renderAudienceChips();
  updateAudienceBtn();
}

function renderAudienceChips() {
  const container = $('audience-participants');
  if (!container) return;
  const participants = state.sessionAudience?.participants ?? [];
  if (!participants.length) {
    container.innerHTML = '<span style="font-size:0.76rem;color:var(--text-dim)">No one added yet.</span>';
    return;
  }
  container.innerHTML = participants.map(p => {
    const name = typeof p === 'string' ? p : p.name;
    return `<div class="audience-chip">
      <span>${esc(name)}</span>
      <button data-name="${esc(name)}" title="Remove" aria-label="Remove ${esc(name)}">×</button>
    </div>`;
  }).join('');
  container.querySelectorAll('button[data-name]').forEach(btn =>
    btn.addEventListener('click', () => audienceRemove(btn.dataset.name))
  );
}

function updateAudienceBtn() {
  const btn = $('audience-btn');
  const label = $('audience-label');
  if (!btn || !label) return;
  const participants = state.sessionAudience?.participants ?? [];
  if (!participants.length) {
    label.textContent = 'Present';
    btn.classList.remove('active');
    return;
  }
  const names = participants.map(p => (typeof p === 'string' ? p : p.name));
  label.textContent = names.length <= 2 ? names.join(', ') : `${names[0]} +${names.length - 1}`;
  btn.classList.add('active');
}



