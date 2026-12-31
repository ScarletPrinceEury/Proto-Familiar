// discord-gateway.js — bidirectional Discord presence (Village V4)
//
// I inhabit Discord through this adapter: DMs with my human and with
// registered villagers, and guild channels when I'm @-mentioned. Each
// location is its own session flowing through the same enrich() spine
// as the web chat — with the V3 knowledge gate deciding what context
// I receive in each room before anything is fetched.
//
// Design contract: docs/village-support-design.md "Discord gateway
// adapter". Key properties:
//   - Fails independently: nothing here can take down the web chat
//     path. Every handler is wrapped; a dead gateway logs and retries.
//   - Hard off-switch: PROTO_FAMILIAR_DISCORD_DISABLED=1 (env), plus
//     the discordEnabled settings toggle the ward controls in the UI.
//   - DM policy: my human (discordWardUserId) → ward-private full
//     context. Registered villagers → gated context per their
//     categories. Unregistered users → silently ignored.
//   - Guild policy: I reply only when @-mentioned (or directly
//     replied-to). Audience = location ceiling ∩ accumulated
//     participants — fail-closed, an unassigned room is Strangers.
//   - No tools on Discord turns (V4): the gate bounds what I know;
//     no tool surface bounds what a prompt-injection could do.
//   - Memorization: when a session idles past SESSION_IDLE_ROTATE_MS
//     and a fresh session is created, the old session is enqueued for
//     autonomous memorization (Pillar C). The stored audienceTag on the
//     session log gates what context each fact carries into Phylactery.
//
// Transport: native WebSocket (Node ≥ 22; stable global). If the
// runtime lacks it, the adapter logs loudly and stays down — degraded,
// never crashing.

import path from 'path';
import { fileURLToPath } from 'url';
import { promises as fsp } from 'fs';
import { randomUUID } from 'crypto';
import { sessionSlugId } from '../../slug-ids.js';

import { enrich, withLock, getScheduleWindow, listRecurring, getMemoriesBySubject, listVillagerTells, dropVillagerTell, confirmConsentMemories, dropPendingMemories } from '../../thalamus.js';
import { buildAvailabilityBlock, availabilityNodes } from '../schedule/schedule-availability.js';
import { isModelGoneError, noteModelGone, usableConnection } from '../util/models-gone.js';
import { anyConnectionFallback, chainCaller, connectionLabel, failureReason, fallbackWorthy, fullConnectionChain } from '../util/connection-chain.js';
import { noteAnswered, noteNobodyAnswered } from '../safety/unreachable.js';
import { getRegistry, DEFAULT_LOCATION_MODE, DEFAULT_ACTIVE_STRATEGY, DEFAULT_ACTIVE_COOLDOWN_SEC, locationCallMode, DEFAULT_CALL_MODE, upsertLocation } from '../village/village.js';
import { roomGate, audienceTagFor } from '../village/audience.js';
import { othersPresentLine } from '../village/outgoing-tripwire.js';
import { buildVillagePresenceBlock, villagePresenceOn } from '../village/village-presence.js';
import { buildVillagerContextBlock, villagerContextOn } from '../warmth/villager-context.js';
import { thoughtsFor, formatHeldThoughts, settleHeldThoughts } from '../village/held-thoughts.js';
import { noteInRoom, seedRoomPresence } from '../village/room-presence.js';
import { channelIdOf } from '../village/reach-person.js';
import { appendRelayLine } from '../village/relay-log.js';
import { villageNames } from '../village/names.js';
import { readSettingsSync, primaryConnectionFrom, composeDiscordTools, runToolCallLoop, executeToolCall, VILLAGER_WRITE_TOOLS, toolRoundsPerTurn } from '../../cerebellum.js';
import { selectModules, stickyModulesFor, tickSticky, shouldSurface, toolCeiling, enforceToolCeiling, TOOL_MODULES } from '../../tool-surfacing.js';
import { planTurnTools, useToolContext, toolsWithRequested } from '../tools/tools-at-depth.js';
import { effectiveName } from '../util/effective-call.js';
import { toolsRan, turnWords, allWordsOf } from '../util/turn-end.js';
import { replaceFile, readFileSteady } from '../util/busy-file.js';
import { logTurn, toolNames, turnLogEnabled } from '../diagnostics/turn-log.js';
import { catchPromisesAfterTurn } from '../schedule/promise-catch.js';
import { settleSaidAfterTurn } from '../schedule/said-check.js';
import { saveAsset, MEDIA_MAX_BYTES, IMAGE_MIME_EXT, VIDEO_MIME_EXT, VIDEO_MAX_BYTES, MAX_IMAGES_PER_MESSAGE } from '../vision/media.js';
import { materializeAttachments, resolveVisionCapable, ensureDescribed, describeAsset } from '../vision/vision.js';
import { watchLateLook } from '../vision/late-look.js';
import { parseEmotes, rewriteEmotes, readEmoteCache, describeUnseenEmotes, emotesDisabled } from './discord-emotes.js';
import { parseGifEmbeds, labelFromGifPage, mediaFilename, gifEmbedsDisabled } from './discord-gif-embeds.js';
import { hearVoiceNotes } from '../voice/voice-transcribe.js';
import { extractTurnReply, deadlineSignal, isTimeoutError, isUsageLimitError } from '../../llm-call.js';
import { sendWithNames } from '../../name-field.js';
import { logDiscordWrite } from './discord-write-log.js';
import { enqueueSessionByDay, readConsentPending, pruneConsentPending } from '../memory/memorization.js';
import { newWardConversation, endingDeps, rollOverConversation } from '../sessions/conversation-endings.js';
import { isContextOverflow, approxTokens } from '../sessions/rollover.js';
import { startNewConversation } from '../sessions/new-conversation.js';
import {
  isConsentCommand, parseConsentCommand, buildConsentMenu, applyConsentSet, consentHelpText,
  CONSENT_CID, buildConsentHomeView, buildCategoryView, buildMemoriesView, buildPendingView, buildDoneView,
} from '../village/villager-consent.js';
import { findVillagerByAlias } from '../village/village.js';
import { writeSettings } from '../../settings-write.js';
import { loreForTurn } from '../tomes/room-lore.js';
import {
  isQueueCommand, QUEUE_CID,
  buildQueueHomeView, buildQueueItemView, buildQueueDoneView, buildQueueText,
} from '../ward/ward-consent-queue.js';
import {
  isConnectionCommand, CONN_CID, DEFAULT_VALUE, FEATURE_CONNECTIONS,
  buildConnHomeView, buildFeaturesView, buildFeatureView, buildConnDoneView, buildConnText,
  buildEffortsView, buildEffortView, isSettableEffort,
} from '../ward/ward-connections.js';
import { resolveProviderUrl, authHeader, connectionReady, resolveReasoningEffort } from '../../providers.js';
import { scoreThreatMessage } from '../safety/crisis-classifier.js';
import { recordThreat } from '../safety/threat-tracker.js';
import { recordUserActivity } from '../sessions/last-activity.js';
import { buildWaitStreakLine, recordWait, recordProactive } from '../safety/wait-streak.js';
import { recordKnock, recordLocationKnock, recordServer } from '../village/knocks.js';
import { gateRoomReply } from '../safety/outgoing-filter.js';
import { releaseRefusalText } from '../village/held-relays.js';
import { enqueueOutbox, acknowledgePendingByKind } from '../safety/outbox.js';
import { writeSessionLog as writeSessionLogShared, mergeMessages as mergeSessionMessages } from '../sessions/session-log.js';
import { getSessionBinding, setSessionBinding, WARD_PRIVATE_KEY, SESSION_IDLE_ROTATE_MS } from '../sessions/session-bindings.js';

// Auto-unify: the ward's Discord DM shares ONE session with their web private
// chat (both bind to the ward-private pointer). Default ON; the ward toggle
// ("One conversation across web & Discord") and a hard env off-switch both turn
// it off. Villager DMs and guild rooms are never unified.
function sessionUnifyEnabled() {
  if (process.env.PROTO_FAMILIAR_SESSION_UNIFY_DISABLED === '1') return false;
  return readSettingsSync()?.sessionUnifyEnabled !== false;   // default ON
}
import { substituteMacros } from '../../macros.js';
import { coreSystemSegment, postHistoryMessage } from '../../core-prompts.js';
import { recordOutgoingPrompt } from '../sessions/prompt-capture.js';
import { stripLlmTimestamps, collapseToolTurns, injectDynamicAtDepth, resolveDynamicDepth, lastTurnRecord, isToolRecord, isAppNote } from '../../message-sanitize.mjs';
import { createTurnRecorder } from '../sessions/turn-record.js';
import { takeReplyMood } from '../avatar/avatar-state.js';
import { noteReply } from '../avatar/avatar-feed.js';
import { buildTimeAnchorBlock } from '../../relative-time.js';
import { modelSignal } from '../diagnostics/model-signal.js';
import { startModelCall } from '../diagnostics/model-log.js';
import { readWeatherNowLine, readWeatherVagueLine } from '../weather/weather-mirror.js';
import { sanitizeExternal } from '../../injection-guard.js';
import { recordEvent as hippoRecord } from '../memory/hippocampus.js';
import { BLOCKED_NAME, blockedIds, isBlockedAccount, withoutBlockedLines } from '../village/blocklist.js';
import { stripDsmlToolCalls } from '../util/text-tool-calls.js';
import { checkForUpdate, applyUpdate, updateDisabled } from '../../updater.js';

import { REPO_ROOT } from '../../repo-root.js';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOGS_DIR  = path.join(REPO_ROOT, 'logs');
const MAP_FILE  = path.join(REPO_ROOT, 'tomes', '.discord-map.json');

// Discord's REST API. PROTO_FAMILIAR_DISCORD_API_BASE points it at a local fake
// for route tests (tests/helpers/fake-discord.mjs). Only a loopback http URL is
// honoured, so a stray setting can never send the bot token anywhere else.
const API_BASE = discordApiBase(process.env.PROTO_FAMILIAR_DISCORD_API_BASE);
export function discordApiBase(raw) {
  const s = String(raw ?? '').trim();
  if (/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(s)) return s.replace(/\/+$/, '');
  return 'https://discord.com/api/v10';
}

// GUILDS | GUILD_VOICE_STATES | GUILD_MESSAGES | DIRECT_MESSAGES | MESSAGE_CONTENT
// MESSAGE_CONTENT is a privileged intent — the ward must enable it on
// the bot's application page (Developer Portal → Bot → Privileged
// Gateway Intents) or guild messages arrive with empty content.
// GUILD_VOICE_STATES (bit 7) is NOT privileged and is what delivers the
// VOICE_STATE_UPDATE dispatches the voice bridge needs (Pass 3).
export const GATEWAY_INTENTS = (1 << 0) | (1 << 7) | (1 << 9) | (1 << 12) | (1 << 15);

const DISCORD_REPLY_LIMIT   = 1900;       // hard API limit 2000; headroom
const INPUT_CHAR_CAP        = 4000;       // per inbound message
const SUPERVISOR_TICK_MS    = 30_000;
const MAX_BACKOFF_MS        = 60_000;

// Close codes after which re-identifying is pointless (bad token, bad
// intents, sharding required). We stop and wait for a config change.
const FATAL_CLOSE_CODES = new Set([4004, 4010, 4011, 4012, 4013, 4014]);

// ── Per-location rate-limit bucket (V5) ──────────────────────────
// Simple hourly token bucket persisted to tomes/.rate-limits.json.
// { [locationKey]: { count: N, windowStartMs: T } }
const RATE_LIMITS_FILE = path.join(REPO_ROOT, 'tomes', '.rate-limits.json');
let _rl = {};
let _rlLoaded = false;

async function loadRateLimits() {
  if (_rlLoaded) return;
  try {
    const raw = await fsp.readFile(RATE_LIMITS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    _rl = (typeof parsed === 'object' && parsed !== null) ? parsed : {};
  } catch { _rl = {}; }
  _rlLoaded = true;
}

async function saveRateLimits() {
  try {
    const tmp = RATE_LIMITS_FILE + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(_rl, null, 2), 'utf8');
    await fsp.rename(tmp, RATE_LIMITS_FILE);
  } catch (err) {
    console.warn('[discord] rate-limits save failed:', err?.message ?? err);
  }
}

// Returns { ok: true } or { ok: false, resetAt: epochMs }.
// Does NOT consume a slot — call consumeRateSlot() after delivery.
export function checkRateLimit(locationKey, perHour) {
  if (!Number.isFinite(perHour) || perHour <= 0) return { ok: true };
  const now = Date.now();
  const WINDOW_MS = 3_600_000;
  const bucket = _rl[locationKey];
  if (!bucket || now - bucket.windowStartMs >= WINDOW_MS) {
    _rl[locationKey] = { count: 0, windowStartMs: now };
    return { ok: true };
  }
  if (bucket.count >= perHour) return { ok: false, resetAt: bucket.windowStartMs + WINDOW_MS };
  return { ok: true };
}

export function consumeRateSlot(locationKey) {
  if (_rl[locationKey]) _rl[locationKey].count++;
}

export function resetRateLimitState() { _rl = {}; }

/** The outbox origin of a location's rate-limit notice: one per window. */
export function rateLimitNoticeOrigin(locationKey, resetAt) {
  return `rate-limit:${locationKey}:${resetAt}`;
}

// ── Timestamp formatting ──────────────────────────────────────────

function formatMsgTime(isoString) {
  try {
    const d = new Date(isoString);
    if (isNaN(d)) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  } catch { return ''; }
}

// The user/assistant history a Discord turn feeds the model: tool scaffolding
// collapsed (collapseToolTurns), the whole session in every room, each line timestamp-
// stamped and carrying its speaker + any media attachments. The live turn and
// the [later:…] revisit path built this identically — one builder now.
export function buildHistoryForPrompt(session, registry = null) {
  // Lines from an account my human blocked stay out (blocklist.js) — the ones
  // stored before the block, since nothing new from them is stored at all.
  // App records of real tool runs ride along (web parity); in a shared room they
  // name the calls only (0.14.106). App notes ("that turn was cut off") too.
  const wardRoom = (session.audienceTag ?? 'ward-private') === 'ward-private';
  const kept = collapseToolTurns(withoutBlockedLines(session.messages ?? [], registry), { records: true, recordResults: wardRoom })
    .filter(m => m.role === 'user' || m.role === 'assistant' || isToolRecord(m) || isAppNote(m));
  // The whole session, in every room, like the web chat (ward decisions
  // 2026-12-05: the 30-line window was never signed off, and a window that
  // slides moves the start of the history every turn, so nothing after the
  // system message can be cached). A session still starts fresh after 6 h of
  // quiet; a room that outgrows the model rolls over (cache-stable spec, Part D).
  return kept
    .map(m => {
      if (isToolRecord(m) || isAppNote(m)) return { role: 'system', content: m.content };
      const clean = stripLlmTimestamps(m.content);
      return {
        role: m.role,
        content: m.timestamp ? `[${formatMsgTime(m.timestamp)}] ${clean}` : clean,
        // Speaker rides through so the name-field stamp resolves who said it: the
        // ward's stored turns carry no speaker (→ ward-<slug>), a villager's carries
        // their name (→ their slug). Assistant turns ignore it (role carries them).
        ...(m.role === 'user' && m.speaker ? { speaker: m.speaker } : {}),
        // Media references ride beside content into the materializer (§5) so a
        // past image message replays as a live image or a stand-in, not lost.
        ...(Array.isArray(m.attachments) && m.attachments.length ? { attachments: m.attachments } : {}),
      };
    });
}

// The "[Last turn …]" line for a Discord turn's anchor. session.messages already
// ends with this turn's message (saved before the model call), so it reads as
// is. It used to get a placeholder added for that message as well, which left
// no previous turn to find: the line never appeared on Discord. In a shared
// room it names the calls only (0.14.106).
export function discordLastTurnLine(session, audienceTag) {
  return lastTurnRecord(session?.messages ?? [], { results: audienceTag === 'ward-private' });
}

// ── Deferred presence — [later:…] revisit token (V9) ─────────────

const REVISIT_FILE    = path.join(REPO_ROOT, 'tomes', '.discord-revisits.json');
const REVISIT_MIN_MS  = 5  * 60_000;   // 5-minute floor
const REVISIT_MAX_MS  = 60 * 60_000;   // 1-hour ceiling
const REVISIT_MAX_DEFER = 2;           // may re-defer this many times total

let revisitTimer = null;

/** Parse a [later:…] token — whole-message OR leading ("[later:20m]
 * because they might wrap up…" defers, trailing reasoning discarded).
 * Returns ms until the revisit, or null. */
export function parseDeferToken(text) {
  const m = String(text ?? '').trim().match(/^\[later:([^\]]+)\]/i);
  if (!m) return null;
  const val = m[1].trim().toLowerCase();
  // Named buckets
  if (val === 'soon')       return 15 * 60_000;
  if (val === 'later')      return 45 * 60_000;
  if (val === 'much-later') return REVISIT_MAX_MS;
  // Relative duration: 15m, 30min, 1h, 2h etc.
  const rel = val.match(/^(\d+)\s*(m(?:in)?|h(?:rs?)?)$/);
  if (rel) {
    const n    = parseInt(rel[1], 10);
    const isH  = rel[2].startsWith('h');
    const ms   = n * (isH ? 3_600_000 : 60_000);
    return Math.min(Math.max(ms, REVISIT_MIN_MS), REVISIT_MAX_MS);
  }
  // Absolute wall-clock: 21:30 or 21:30:00 (server local time)
  const abs = val.match(/^(\d{1,2}):(\d{2})(?::\d{2})?$/);
  if (abs) {
    const now    = new Date();
    const target = new Date(now);
    target.setHours(parseInt(abs[1], 10), parseInt(abs[2], 10), 0, 0);
    if (target <= now) target.setDate(target.getDate() + 1);
    const ms = target - now;
    return Math.min(Math.max(ms, REVISIT_MIN_MS), REVISIT_MAX_MS);
  }
  return null;
}

export function isDeferToken(text) {
  return parseDeferToken(text) !== null;
}

async function readRevisits() {
  try { return JSON.parse(await fsp.readFile(REVISIT_FILE, 'utf8')); }
  catch (err) {
    // ENOENT is the normal empty-queue case — silent. A parse error means a
    // corrupt file (e.g. a crash mid-write): pending revisits would vanish
    // silently, so log it loudly rather than swallow the diagnostic.
    if (err?.code !== 'ENOENT') {
      console.warn('[discord] revisits file unreadable — treating queue as empty:', err?.message ?? err);
    }
    return [];
  }
}

async function writeRevisits(list) {
  await fsp.mkdir(path.dirname(REVISIT_FILE), { recursive: true });
  const tmp = `${REVISIT_FILE}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(list, null, 2), 'utf8');
  await fsp.rename(tmp, REVISIT_FILE);
}

async function cancelRevisitsForLocation(locationKey) {
  try {
    const list = await readRevisits();
    const pruned = list.filter(r => r.locationKey !== locationKey);
    if (pruned.length !== list.length) {
      await writeRevisits(pruned);
      // The live timer may have been pointing at an entry we just pruned —
      // re-arm so it reflects the current queue and a superseded revisit
      // can't fire from a stale closure.
      armRevisitTimer().catch(() => {});
    }
  } catch { /* best-effort */ }
}

async function armRevisitTimer() {
  if (revisitTimer) { clearTimeout(revisitTimer); revisitTimer = null; }
  try {
    const list = await readRevisits();
    if (!list.length) return;
    const next = list.slice().sort((a, b) => a.dueAt - b.dueAt)[0];
    const delay = Math.max(1000, next.dueAt - Date.now());
    // A concurrent arm may have set a timer during the await above — clear it
    // before replacing it so we never leave an orphaned timeout firing from a
    // stale closure (the fireRevisit claim guard backstops this too).
    if (revisitTimer) clearTimeout(revisitTimer);
    revisitTimer = setTimeout(() => { fireRevisit(next).catch(err => console.error('[discord] fireRevisit failed:', err?.message ?? err)); }, delay);
    revisitTimer.unref?.();
  } catch (err) {
    console.warn('[discord] armRevisitTimer failed:', err?.message ?? err);
  }
}

async function fireRevisit(item) {
  // The gateway may have been torn down between when this timer was set and
  // when it fired — clearTimeout can't stop a callback already queued on the
  // event loop. Speaking through a closed/stale gw would post with an invalid
  // token (or throw). If we're no longer running, stand down silently.
  if (!gw.running) return;
  // Claim the item. If it's no longer in the queue, a real incoming message
  // (or a re-arm) already superseded this revisit — honour the supersession
  // and stand down rather than speaking from a stale timer closure.
  try {
    const list = await readRevisits();
    if (!list.some(r => r.id === item.id)) {
      console.log(`[discord] revisit: ${item.locationKey} already superseded — standing down`);
      armRevisitTimer().catch(() => {});
      return;
    }
    await writeRevisits(list.filter(r => r.id !== item.id));
  } catch { /* read/write failed — fall through and still attempt the turn */ }
  armRevisitTimer().catch(() => {});

  const settings  = readSettingsSync();
  const registry  = await getRegistry();
  const regLoc    = (registry.locations ?? []).find(l => l.key === item.locationKey);
  if (!regLoc) { console.log(`[discord] revisit: location ${item.locationKey} no longer registered — dropping`); return; }

  const locConnId = regLoc?.connectionId;
  const conn = (locConnId
    ? (settings.connections ?? []).find(c => c?.id === locConnId && connectionReady(c))
    : null) ?? primaryConnectionFrom(settings);
  if (!connectionReady(conn)) { console.log('[discord] revisit: no connection — dropping'); return; }

  const channelId = channelIdOf(item.locationKey);
  if (!channelId) { console.log(`[discord] revisit: can't resolve a channel from ${item.locationKey} — dropping`); return; }

  const label   = regLoc.label ?? `Discord channel`;
  const session = await sessionForLocation(item.locationKey, label, 'group');

  // Same knowledge gate the live path applies: a revisit speaks into a
  // SHARED room, so it must never carry ward-private context. The gate is
  // resolved from the room + accumulated participants, identical to handleTurn.
  const audienceInput = { location: item.locationKey, participants: session.participants };
  const { audienceGrants, audienceTag, audienceVisible, audienceTopics } = resolveLocationGate(audienceInput, registry);

  const enriched = await enrich('', { audience: audienceGrants, audiences: audienceVisible, topicGrants: audienceTopics, liveTurn: false })
    .catch(() => ({ static: '', dynamic: '' }));

  // [Village] presence — a revisit has no fresh inbound line, so the room's
  // accumulated participants are the whole signal for who's here. privateNotes
  // stay ward-only via the gate (a revisit is always a shared room).
  if (villagePresenceOn(settings)) {
    try {
      const vBlock = buildVillagePresenceBlock({
        registry,
        text: '',
        participants: session.participants,
        wardPrivate: audienceTag === 'ward-private',
        wardName: settings?.userName || '',
      });
      if (vBlock) enriched.dynamic = (enriched.dynamic || '') + (enriched.dynamic ? '\n\n' : '') + vBlock;
    } catch { /* non-critical — a Village read never blocks the turn */ }
  }

  const directedAt = carriedExchange(withoutBlockedLines(session.messages, registry));
  const lateLook   = item.reason === 'late-look';
  const preamble   = presenceBlock({
    kind: 'guild', locationLabel: label, speakerName: null,
    participants: session.participants, settings,
    ambient: true, ambientStrategy: regLoc.activeStrategy ?? DEFAULT_ACTIVE_STRATEGY,
    directedAt, revisitNote: lateLook ? 'late-look' : true,
    waitStreakLine: buildWaitStreakLine({ settings }),
  });

  // Same four core prompts the live path folds in — a revisit is still the
  // Familiar being itself in this room, so it carries its identity too.
  const coreSeg = coreSystemSegment(settings);
  // Presence describes this moment, so it rides in the per-turn section.
  const { systemContent, dynamic: turnDynamic } = discordPromptParts({
    staticBlock: enriched.static, coreSeg, presence: preamble, dynamic: enriched.dynamic,
  });
  const history = buildHistoryForPrompt(session, registry);

  const phMsg = postHistoryMessage(settings);
  // Same web-parity order as the live turn: dynamic is depth-injected above the
  // last few turns, not dropped after all history; the [Now] anchor sits last.
  // A revisit is a single (no-tool) call, so the anchor is appended directly.
  const convo = [
    ...history,
    { role: 'user', content: lateLook ? '[— the picture from a moment ago: I\'ve had a look now —]' : '[— quiet moment, checking back —]' },
    ...(phMsg ? [phMsg] : []),
  ];
  const revisitAnchor = buildTimeAnchorBlock({
    now: Date.now(),
    lastUserMessageAt: null,
    timeZone: settings?.wardTimeZone || null,
    weatherLine: audienceTag === 'ward-private'
      ? readWeatherNowLine({ unit: settings?.weatherUnit })
      : readWeatherVagueLine(),
  }) || '';
  // Pictures in the room's history read the same as on a live turn (stand-ins,
  // or live image parts on a connection that sees).
  const { messages: apiMessages } = await discordTurnVision([
    ...assembleTurnMessages({ systemContent, convo, dynamic: turnDynamic, depth: resolveDynamicDepth(settings) }),
    ...(revisitAnchor ? [{ role: 'system', content: revisitAnchor }] : []),
  ], { conn, settings, audienceTag, audienceVisible });
  recordOutgoingPrompt('discord-revisit', { messages: apiMessages, model: conn?.model, provider: conn?.provider });

  const rawReply = await callChat({ conn, messages: apiMessages, settings, sessionId: session.sessionId ?? null });

  if (isAmbientAbstain(rawReply)) {
    console.log(`[discord] revisit: dropped (abstained) in ${item.locationKey}`);
    return;
  }

  if (isDeferToken(rawReply) && item.deferCount < REVISIT_MAX_DEFER) {
    const ms = parseDeferToken(rawReply);
    const newEntry = { id: randomUUID(), locationKey: item.locationKey, dueAt: Date.now() + ms, deferCount: item.deferCount + 1, queuedAt: new Date().toISOString() };
    const list = await readRevisits();
    await writeRevisits([...list.filter(r => r.locationKey !== item.locationKey), newEntry]);
    armRevisitTimer().catch(() => {});
    // Wait-streak (Pass 1): a re-defer is another taken wait choice.
    Promise.resolve(recordWait('discord-defer')).catch(() => {});
    console.log(`[discord] revisit: re-deferred (${item.deferCount + 1}/${REVISIT_MAX_DEFER}) in ${item.locationKey} — next in ${Math.round(ms/60_000)}min`);
    return;
  }

  // If somehow a defer-token came back but we've exhausted re-defers, treat as abstain.
  if (isDeferToken(rawReply)) {
    console.log(`[discord] revisit: defer cap reached in ${item.locationKey} — dropping`);
    return;
  }

  // Same delivery spine as the live path: Pillar D filter, send, persist,
  // rate slot, status. No new incoming message, so priorMessages is empty.
  await deliverReply(gw, {
    rawReply, audienceTag, apiMessages, conn, settings,
    channelId, session, locationKey: item.locationKey, regLoc, priorMessages: [],
  });
  // Wait-streak (Pass 1): a revisit where I actually spoke is a proactive
  // payoff — the streak resets.
  Promise.resolve(recordProactive('revisit')).catch(() => {});
  console.log(`[discord] revisit: spoke in ${item.locationKey}`);
}

// ── Active-presence pacing (Village V8) ──────────────────────────
//
// In 'active' rooms I can speak without being addressed. Two backstops
// keep that from running away with the token budget or flooding a room:
//   1. A hard cooldown (the location's activeCooldownSec) between the
//      unprompted TURNS I take — counted on every attempt, including
//      ones where I end up staying quiet, so abstaining can't make me
//      reconsider on the very next message.
//   2. The V5 hourly rate limit, enforced in handleTurn as usual.
// Activity rate (for the 'tiers' strategy) is tracked from a short
// rolling window of recent inbound messages per location. All of this
// is in-memory and volatile — cadence doesn't need to survive a
// restart, and starting fresh just means one prompt re-evaluation.
const ACTIVITY_WINDOW_MS = 600_000;            // 10 min of recent messages kept
const ACTIVITY_MAX_SAMPLES = 60;

// Active-mode reply batching (V8.x). In active mode a burst of unprompted
// messages used to draw one reply per message; instead they coalesce into ONE
// reply to the whole block — the way a person catches up on a few lines at once.
// The settle window adapts to the room's pace (quiet rooms settle fast, busy
// rooms wait a beat longer for the burst to finish), clamped, with a hard age
// ceiling so a never-quiet room still gets answered. ONLY ambient/active turns
// batch — a direct @-mention always replies immediately. Off-switch:
// PROTO_FAMILIAR_DISCORD_BATCH_DISABLED=1 falls back to per-message replies.
const BATCH_SETTLE_MIN_MS = 2_000;
const BATCH_SETTLE_MAX_MS = 12_000;
const BATCH_MAX_AGE_MS     = 25_000;

const DEFAULT_TIER_CONFIG = {
  windowMs:    300_000,   // 5 min rate window for tiering
  mediumMin:   4,         // ≥ this many msgs/window → at least 'medium'
  fastMin:     12,        // ≥ this many → 'fast'
  slowMult:    1,         // effective cooldown = activeCooldownSec × mult
  mediumMult:  5,         // a busy-but-not-frantic room: I just glance in
  fastMult:    1.5,       // lively discussion: engaged, still not every line
};

const ambientState = new Map(); // locationKey → { lastTurnAt, recentTs: number[] }

function ambientFor(locationKey) {
  let st = ambientState.get(locationKey);
  if (!st) { st = { lastTurnAt: 0, recentTs: [] }; ambientState.set(locationKey, st); }
  return st;
}

/** Record an inbound message timestamp for activity-rate tiering. */
function recordGuildActivity(locationKey, now = Date.now()) {
  const st = ambientFor(locationKey);
  st.recentTs.push(now);
  const cutoff = now - ACTIVITY_WINDOW_MS;
  st.recentTs = st.recentTs.filter(t => t >= cutoff).slice(-ACTIVITY_MAX_SAMPLES);
}

/** Stamp that an unprompted turn was just attempted (starts the cooldown). */
function markAmbientTurn(locationKey, now = Date.now()) {
  ambientFor(locationKey).lastTurnAt = now;
}


/**
 * Settle window for active-mode reply batching, adapted to room pace. Waits a
 * little longer than the typical recent gap between messages — so a live burst
 * is caught whole — and settles to the floor when the room is quiet. Clamped to
 * [BATCH_SETTLE_MIN_MS, BATCH_SETTLE_MAX_MS]. Pure / exported for tests.
 */
export function adaptiveSettleMs(recentTs = [], now = Date.now()) {
  const ts = (recentTs ?? [])
    .filter(t => Number.isFinite(t) && now - t < 60_000)
    .sort((a, b) => a - b);
  if (ts.length < 2) return BATCH_SETTLE_MIN_MS; // quiet → settle fast
  const gaps = [];
  for (let i = 1; i < ts.length; i++) gaps.push(ts[i] - ts[i - 1]);
  gaps.sort((a, b) => a - b);
  const median = gaps[Math.floor(gaps.length / 2)];
  // ~1.5× a typical gap detects "the burst paused" without over-waiting.
  return Math.max(BATCH_SETTLE_MIN_MS, Math.min(BATCH_SETTLE_MAX_MS, Math.round(median * 1.5)));
}

// Pending active-mode batches: locationKey → { msg, decision, firstAt, timer }.
// `msg` is the latest message in the burst (the eventual reply's trigger); every
// earlier message has already been folded into the room's session log so the one
// reply sees the whole block as history.
const ambientBatches = new Map();

function scheduleAmbientBatch(gw, d, decision) {
  const key = decision.locationKey;
  const now = Date.now();
  let batch = ambientBatches.get(key);
  if (batch) {
    // A newer message supersedes the held trigger — fold the previous one into
    // the room's log (observed, no reply) so it stays in history, and make THIS
    // the new trigger. Enqueued so it serializes ahead of the reply turn.
    const prevMsg = batch.msg, prevDec = batch.decision;
    enqueueTurn(key, () => observeMessage(gw, prevMsg, prevDec)).catch(() => {});
    batch.msg = d;
    batch.decision = decision;
  } else {
    batch = { msg: d, decision, firstAt: now, timer: null };
    ambientBatches.set(key, batch);
  }
  const settle  = adaptiveSettleMs(ambientFor(key).recentTs, now);
  const ageLeft = BATCH_MAX_AGE_MS - (now - batch.firstAt);
  const waitMs  = Math.max(0, Math.min(settle, ageLeft));
  if (batch.timer) clearTimeout(batch.timer);
  batch.timer = setTimeout(() => {
    ambientBatches.delete(key);
    markAmbientTurn(key); // cooldown starts when the batch actually fires
    enqueueTurn(key, (turn) => handleTurn(gw, batch.msg, batch.decision, turn))
      .catch(err => console.error('[discord] batched ambient turn failed:', err?.message ?? err));
  }, waitMs);
  batch.timer.unref?.();
}

// A direct (addressed) reply or a teardown cancels a pending ambient batch: fold
// its held trigger into the log so the message isn't lost, then drop the timer.
// (The addressed reply that follows will see it in history.)
function cancelAmbientBatch(gw, locationKey) {
  const batch = ambientBatches.get(locationKey);
  if (!batch) return;
  if (batch.timer) clearTimeout(batch.timer);
  ambientBatches.delete(locationKey);
  if (gw && batch.msg) enqueueTurn(locationKey, () => observeMessage(gw, batch.msg, batch.decision)).catch(() => {});
}

function clearAmbientBatches() {
  for (const b of ambientBatches.values()) { if (b.timer) clearTimeout(b.timer); }
  ambientBatches.clear();
}

/**
 * Decide whether to take an unprompted turn in an active room. Pure:
 * all state comes in as arguments so it's unit-testable.
 *
 *   - 'llm' strategy: a single cooldown gate. When it passes I make the
 *     turn and the model itself chooses whether to speak (it can abstain).
 *   - 'tiers' strategy: the busier the room, the longer I hold off
 *     (effective cooldown = activeCooldownSec × the tier's multiplier),
 *     so I pace myself to the room instead of answering every line.
 *
 * @returns {{ act: boolean, reason: string, tier?: string }}
 */
export function decideAmbientReply({
  strategy = DEFAULT_ACTIVE_STRATEGY, now = Date.now(), lastTurnAt = 0,
  recentMsgTimestamps = [], cooldownMs = DEFAULT_ACTIVE_COOLDOWN_SEC * 1000,
  tierConfig = DEFAULT_TIER_CONFIG,
} = {}) {
  const since = lastTurnAt ? now - lastTurnAt : Infinity;
  if (strategy === 'tiers') {
    const rate = recentMsgTimestamps.filter(t => now - t <= tierConfig.windowMs).length;
    let tier, mult;
    if (rate >= tierConfig.fastMin)        { tier = 'fast';   mult = tierConfig.fastMult; }
    else if (rate >= tierConfig.mediumMin) { tier = 'medium'; mult = tierConfig.mediumMult; }
    else                                   { tier = 'slow';   mult = tierConfig.slowMult; }
    return since < cooldownMs * mult
      ? { act: false, reason: 'tier-cooldown', tier }
      : { act: true,  reason: 'tier', tier };
  }
  // 'llm' (default): a plain cooldown; the model decides whether to speak.
  return since < cooldownMs ? { act: false, reason: 'cooldown' } : { act: true, reason: 'llm' };
}

// ── Pure helpers (unit-tested in tests/discord-gateway.test.mjs) ──

/** Location key for a MESSAGE_CREATE payload — matches the registry's
 *  locations[].key convention from the design doc. */
export function discordLocationKey(msg) {
  if (msg?.guild_id) return `discord:guild:${msg.guild_id}:channel:${msg.channel_id}`;
  return `discord:dm:${msg?.channel_id}`;
}

/**
 * Decide what to do with an inbound message. Pure: registry, ward id,
 * and bot id come in as arguments. Fail-closed: anything unrecognized
 * is ignored (DMs) or floored (guilds, via the audience resolver).
 *
 * Returns { action: 'ignore', reason } or
 * { action: 'respond', kind: 'ward-dm'|'villager-dm'|'guild',
 *   isWard, villager: villager|null, speakerName, locationKey,
 *   audience: null | { location, participants } }.
 */
export function classifyMessage(msg, { registry, botUserId, wardUserId }) {
  if (!msg || typeof msg !== 'object') return { action: 'ignore', reason: 'malformed' };
  const author = msg.author ?? {};
  // My own messages are ALWAYS ignored — a Familiar never answers itself,
  // whatever a location's settings say. This is the inner loop guard and
  // sits above the readBots opt-in deliberately.
  if (author.id && author.id === botUserId) return { action: 'ignore', reason: 'own-message' };
  // My human's block list (blocklist.js): a blocked account's message stops
  // here, before it is stored, scored, ingested, recorded as a knock or
  // answered. My human is checked first, so no list can take their words
  // (and the safety path that reads them) away.
  if (!(wardUserId && author.id === wardUserId)
    && isBlockedAccount(registry, { platform: 'discord', id: author.id })) {
    return { action: 'ignore', reason: 'blocked', locationKey: discordLocationKey(msg) };
  }
  // Other bots (including other Familiars) are ignored by default — the
  // outer loop guard. A location can opt in via readBots, in which case
  // the bot's message flows through normal classification below: answered
  // when addressed, paced by the room's mode/cooldown otherwise.
  if (author.bot) {
    const loc = (registry?.locations ?? []).find(l => l.key === discordLocationKey(msg));
    if (loc?.readBots !== true) return { action: 'ignore', reason: 'bot-author' };
  }
  const content = typeof msg.content === 'string' ? msg.content.trim() : '';
  // A message with no text but WITH an image/video is still a message — my human
  // sending a picture with no caption used to be dropped here entirely, so the
  // Familiar never registered it (the reported text-less-image bug). Let it
  // through when it carries media; the normal respond/observe classification and
  // the arrival-time ingest take over from there.
  const hasMedia = Array.isArray(msg.attachments)
    && msg.attachments.some(a => isDiscordImageAttachment(a) || isDiscordVideoAttachment(a));
  if (!content && !hasMedia) return { action: 'ignore', reason: 'no-content' };

  const isWard = !!(wardUserId && author.id === wardUserId);
  const villager = isWard ? null : (registry?.villagers ?? []).find(v =>
    v.aliases.some(a => a.platform === 'discord' && a.id === author.id),
  ) ?? null;
  const speakerName = villager?.name
    ?? (isWard ? null : (author.global_name || author.username || 'someone'));
  const locationKey = discordLocationKey(msg);

  if (!msg.guild_id) {
    // ── DM ──
    if (isWard) {
      return { action: 'respond', kind: 'ward-dm', isWard: true, villager: null, speakerName: null, locationKey, audience: null };
    }
    if (villager) {
      // A DM's readers are fully enumerable (the villager + me), so the
      // participant grants gate it. Include the location only when the
      // ward has registered this DM as a location (an assigned ceiling
      // is honored; an unregistered DM must not auto-floor a known
      // villager the way an unenumerable guild room must).
      const registered = (registry?.locations ?? []).some(l => l.key === locationKey);
      return {
        action: 'respond', kind: 'villager-dm', isWard: false, villager, speakerName, locationKey,
        audience: {
          location: registered ? locationKey : null,
          participants: [{ id: villager.id, name: villager.name }],
        },
      };
    }
    return { action: 'ignore', reason: 'unregistered-dm' };
  }

  // ── Guild channel ──
  const mentioned = Array.isArray(msg.mentions) && msg.mentions.some(u => u?.id === botUserId);
  const repliedTo = msg.referenced_message?.author?.id === botUserId;
  const addressed = mentioned || repliedTo;

  // Audience: ALWAYS the location key (unassigned room → Strangers via
  // the resolver) plus the speaker. The ward never appears as a
  // participant — the gate intersects the room, not its owner.
  const participants = isWard ? [] : [
    villager ? { id: villager.id, name: villager.name } : { id: null, name: speakerName },
  ];
  const audience = { location: locationKey, participants };
  const base = { kind: 'guild', isWard, villager, speakerName, locationKey, audience };

  // Being addressed always earns a reply, whatever the room's mode.
  if (addressed) return { action: 'respond', ambient: false, ...base };

  // Not addressed → the location's presence mode decides (V8).
  const loc = (registry?.locations ?? []).find(l => l.key === locationKey);
  const mode = (loc?.mode === 'lurk' || loc?.mode === 'active') ? loc.mode : DEFAULT_LOCATION_MODE;
  if (mode === 'active') {
    return {
      action: 'respond', ambient: true, ...base,
      activeStrategy: loc?.activeStrategy ?? DEFAULT_ACTIVE_STRATEGY,
      activeCooldownSec: Number.isFinite(loc?.activeCooldownSec) ? loc.activeCooldownSec : DEFAULT_ACTIVE_COOLDOWN_SEC,
    };
  }
  if (mode === 'lurk') return { action: 'observe', ...base };
  return { action: 'ignore', reason: 'not-mentioned' };
}

/** Split a reply into Discord-sized chunks, preferring newline/space breaks. */
export function chunkReply(text, limit = DISCORD_REPLY_LIMIT) {
  const out = [];
  let rest = String(text ?? '').trim();
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < limit * 0.5) cut = rest.lastIndexOf(' ', limit);
    if (cut < limit * 0.5) cut = limit;
    out.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) out.push(rest);
  return out;
}

/** Merge a speaker into a session's accumulated participants (by id,
 *  falling back to case-insensitive name for unknowns). Ward excluded
 *  by callers. Returns a new array; never mutates. */
export function mergeParticipant(participants, entry) {
  const list = Array.isArray(participants) ? [...participants] : [];
  if (!entry) return list;
  const exists = list.some(p =>
    (entry.id && p.id === entry.id) ||
    (!entry.id && !p.id && p.name?.toLowerCase() === entry.name?.toLowerCase()),
  );
  if (!exists) list.push(entry);
  return list;
}

/** Resolve Discord user-mention tokens (<@id>, <@!id>) in message text to
 *  readable @Name form, so a multi-party room stays legible to me. Raw
 *  snowflakes make it impossible to tell who a message is aimed at — the
 *  difference between "<@837…> Liar" and "@Hogsworth Liar" is the
 *  difference between butting into an exchange and recognising it isn't
 *  mine. Names resolve in priority: my own character name for my id, a
 *  registered villager's configured name, then the mentioned user's
 *  display name from the payload, then a plain @someone. */
export function resolveMentions(content, { mentions = [], botUserId = null, charName = 'the Familiar', villagers = [], blocked = null } = {}) {
  const text = String(content ?? '');
  if (!/<@!?\d+>/.test(text)) return text;
  const villagerName = (id) => (villagers ?? []).find(v =>
    (v.aliases ?? []).some(a => a.platform === 'discord' && a.id === id))?.name ?? null;
  const fromPayload = new Map();
  for (const u of (Array.isArray(mentions) ? mentions : [])) {
    if (u?.id) fromPayload.set(u.id, u.global_name || u.username || null);
  }
  const nameFor = (id) => {
    if (botUserId && id === botUserId) return charName || 'the Familiar';
    // A blocked account's display name is their own text — it stays out too.
    if (blocked?.has(id)) return BLOCKED_NAME;
    return villagerName(id) ?? fromPayload.get(id) ?? 'someone';
  };
  return text.replace(/<@!?(\d+)>/g, (_m, id) => `@${nameFor(id)}`);
}

/**
 * Inbound Discord text made prompt-safe in ONE place: mention tokens
 * resolved to names, capped, and — for anyone who is NOT my human — passed
 * through the injection guard so a villager or stranger can't smuggle
 * fake role markers / override phrases into my context.
 *
 * The guard is surgical (span-level redaction of near-unambiguous
 * adversarial patterns; everything else byte-identical), so a villager
 * genuinely relaying distress ("Rowan needs help right now") passes
 * untouched — sanitization can never swallow a crisis signal, only the
 * adversarial span itself. And it is DELIBERATELY skipped for my human:
 * their words are never altered (threat scoring must read exactly what
 * they said, and rewriting their distress as "[removed:…]" could make
 * triage misread genuine crisis as a jailbreak). Outbound text — my own
 * replies, relays either direction — never goes through this: the guard
 * is for third-party INBOUND text only, which is what keeps the relay
 * system and trusted-contact delivery structurally unblockable by it.
 */
export function inboundContent(msg, { botUserId, charName, villagers, isWard, speakerName, blocked = null } = {}) {
  const resolved = resolveMentions(String(msg?.content ?? ''), {
    mentions: msg?.mentions, botUserId, charName, villagers, blocked,
  }).slice(0, INPUT_CHAR_CAP);
  if (isWard) return resolved;
  return sanitizeExternal(resolved, { source: 'discord', context: `discord/${speakerName ?? 'unknown speaker'}` });
}

/** Names this message is explicitly aimed at, other than me — @-mentions
 *  of other users (people OR other Familiars) plus a reply to someone
 *  else's message. Lets an active-mode Familiar tell "this is between
 *  them" from open-room chatter, so it doesn't barge into an exchange
 *  pointed at another participant. Villager names preferred; de-duped. */
// The name I actually use for a Discord user: their Village name if I
// know them, else their Discord display name. One basis everywhere, so a
// person reads the same across @-mentions, name-prefixes, and the
// carried-exchange logic below.
function nameForUser(user, villagers = []) {
  const byVillager = (villagers ?? []).find(v =>
    (v.aliases ?? []).some(a => a.platform === 'discord' && a.id === user?.id))?.name;
  return byVillager ?? user?.global_name ?? user?.username ?? null;
}

/** How a stored/replayed turn is labelled so a multi-party transcript stays
 *  legible to me. In a shared room (a guild channel) EVERY speaker is
 *  name-prefixed — my human included, marked `(WARD)` — so I never read their
 *  words as my own or a villager's (the reported confusion: I kept thinking my
 *  human had said things they hadn't). A one-on-one ward DM stays unprefixed —
 *  there's only us, nothing to disambiguate. A villager is always prefixed,
 *  DM or room, as before. The label is baked into the stored content so it
 *  replays identically across turns. */
export function attributeUserContent({ isWard, kind, speakerName, wardName, content }) {
  const body = String(content ?? '');
  if (isWard) return kind === 'guild' ? `[${wardName} (WARD)]: ${body}` : body;
  return speakerName ? `[${speakerName}]: ${body}` : body;
}

export function directedAtOthers(msg, { botUserId = null, villagers = [], blocked = null } = {}) {
  const names = [];
  const add = (user) => {
    if (!user?.id || user.id === botUserId) return;
    const name = blocked?.has(user.id) ? BLOCKED_NAME : nameForUser(user, villagers);
    if (name && !names.includes(name)) names.push(name);
  };
  for (const u of (Array.isArray(msg?.mentions) ? msg.mentions : [])) add(u);
  if (msg?.referenced_message?.author) add(msg.referenced_message.author);
  return names;
}

/** Did this message pull me in — @-mention me, or reply to something I
 *  said? If so, an exchange that was running between other people has
 *  turned toward the room (or me), and must NOT be carried forward as
 *  "not mine" on the next untagged line. */
export function messageNamesBot(msg, botUserId) {
  if (!botUserId) return false;
  if ((Array.isArray(msg?.mentions) ? msg.mentions : []).some(u => u?.id === botUserId)) return true;
  if (msg?.referenced_message?.author?.id === botUserId) return true;
  return false;
}

/** An ambient turn's triggering line often carries no structured pointer
 *  — "@Nichtschwert, you and I?" is tagged, but Nichtschwert's untagged
 *  "sure, what's up?" that follows is not, even though it plainly belongs
 *  to the same two-person thread. I read the recent room to carry that
 *  forward: the most recent message that named only other people (and did
 *  not pull me in) marks a live exchange; its parties are the speaker plus
 *  the people they named. If the person speaking now is one of them, this
 *  line continues their thread, not an opening for me. Built on the
 *  structured per-message `targets`/`namedMe` recorded at persist time —
 *  no parsing of display text, so it stays reliable code, not a guess
 *  about tone. Returns the other parties' names, or [] if the room reads
 *  as open. */
export function carriedExchange(messages, { currentSpeaker = null, lookback = 5, maxAgeMs = 60 * 60_000 } = {}) {
  const now    = Date.now();
  const recent = (Array.isArray(messages) ? messages : [])
    .filter(m => m?.role === 'user')
    .filter(m => !m?.timestamp || (now - new Date(m.timestamp).getTime()) < maxAgeMs)
    .slice(-lookback);
  for (let i = recent.length - 1; i >= 0; i--) {
    const m = recent[i];
    if (m?.namedMe) return [];
    const targets = Array.isArray(m?.targets) ? m.targets.filter(Boolean) : [];
    if (targets.length === 0) continue;
    const party = [...new Set([m.speaker, ...targets].filter(Boolean))];
    if (currentSpeaker && party.includes(currentSpeaker)) {
      return party.filter(n => n !== currentSpeaker);
    }
    return party;
  }
  return [];
}

// ── Availability for a permitted villager (Pass 4) ───────────────
// On a villager-DM turn, if the ward has granted this villager the `schedule`
// grant ('coarse' | 'full'), fetch the window and build the LABEL-FREE
// availability block so the Familiar can coordinate. Absent grant → '' (the
// villager never learns anything about the schedule). Never throws.
//
// OBSERVABLE by rule: this path used to fail SILENTLY — a permitted villager
// whose block came back empty, or a villager the ward expected to have the
// grant but doesn't, produced no log at all, so "my Familiar seemed unaware it
// could schedule" was undiagnosable. Every villager-DM turn now logs the
// resolved schedule grant and the block size, so the next attempt says plainly
// whether the grant resolved and whether the coordinating block was injected.
// `getWindow` is injectable for tests.
export async function availabilityBlockFor(decision, audienceGrants, { getWindow = getScheduleWindow, getRecurring = listRecurring, now = Date.now } = {}) {
  try {
    if (decision?.kind !== 'villager-dm') return '';
    const who = decision.speakerName ?? decision.villager?.name ?? 'a villager';
    const grant = audienceGrants?.schedule;
    if (grant !== 'coarse' && grant !== 'full') {
      console.log(`[discord] availability: ${who} has schedule grant=${grant ?? 'none'} — no coordination block (they can't arrange time)`);
      return '';
    }
    const nowMs = now();
    const win = await availabilityNodes({ days: 7, nowMs, getWindow, listRecurring: getRecurring });
    const nodes = win.nodes;
    const block = buildAvailabilityBlock(nodes, { grant, nowMs, days: 7 });
    console.log(`[discord] availability: ${who} grant=${grant} → coordination block ${block.length} chars (${nodes.length} schedule nodes)`);
    return block;
  } catch (err) {
    console.error('[discord] availability block failed:', err?.message ?? err);
    return '';
  }
}

// ── Presence preamble (my own orientation, first person) ─────────

export function presenceBlock({ kind, locationLabel, speakerName, participants, settings, ambient = false, ambientStrategy = DEFAULT_ACTIVE_STRATEGY, directedAt = [], revisitNote = false, waitStreakLine = '' }) {
  const lines = ['[Discord Presence]'];
  if (kind === 'ward-dm') {
    lines.push(
      'I am in a private Discord DM with {{user}} — same bond, different window. ' +
      'I am still myself here: same voice, same temperament, same continuity.',
    );
  } else if (kind === 'villager-dm') {
    lines.push(
      `I am in a private Discord DM with ${speakerName} — someone from {{user}}'s Village, not {{user}} themselves. ` +
      'I am still myself: same voice, same temperament. The context I carry into this room is what my human has granted this person; whatever I don\'t find in my context, I simply don\'t have here.',
    );
    // Capability awareness: I am not stuck merely talking here. If something said
    // matters to {{user}}, I can hand it up to them myself (I don't have to be
    // in a DM with {{user}} to reach them); and within what {{user}} has cleared
    // this person for, I can actually act — the tools I hold this turn are the
    // ones their clearance allows, and I only reach for what's genuinely there.
    lines.push(
      `If ${speakerName} says something {{user}} would want to know or act on, I pass it up to {{user}} myself rather than promising and leaving it — and within this person's clearance I can act here, not only talk.`,
    );
    // Consent transparency: the person I'm talking with has their own say
    // over what I keep about them, right here in this DM.
    lines.push(
      `${speakerName} has their own say over what I remember about them: typing \`!consent\` here shows them everything I hold about them and lets them change what I may keep (keep / ask first / never). If they wonder what I know about them, or seem uneasy about being remembered, I tell them about it.`,
    );
  } else {
    const present = (participants ?? []).map(p => p.name).filter(Boolean).join(', ');
    lines.push(
      `I am speaking in ${locationLabel} — a shared Discord channel, not my private chat with {{user}}. ` +
      (present ? `People I've seen here this session: ${present}. ` : '') +
      'Anyone in this room can read what I say. I am still myself: same voice, same temperament.',
    );
  }
  // Memory legibility (any room that isn't {{user}} alone): my recall here is a
  // FILTERED view of my own memory and graph — I see only what this room is
  // cleared for, so ward-private things I hold won't surface and that absence is
  // the gate doing its job, not a gap in me. What I learn here is likewise tagged
  // for this room's circle. I reason from what I have, and I don't assume the
  // full picture.
  if (kind !== 'ward-dm') {
    lines.push(
      'What I remember here is filtered to this room: I only recall what this audience is cleared for, ' +
      'so anything I hold that\'s just for {{user}} and me stays out of view here — that\'s the gate working, not a hole in my memory. ' +
      'What I learn here is kept for this room\'s circle in turn.',
      othersPresentLine(),
    );
  }
  lines.push(
    'I keep replies Discord-sized — well under 1800 characters, usually a few sentences. ' +
    'I write as a person in the conversation, not as a service announcing itself.',
  );
  // Ambient turn (active mode): no one @-mentioned me, but people know
  // I'm around. I get to choose whether to speak. `directedAt` carries the
  // people whose exchange this is when there is one — either named on this
  // line or carried forward from a thread they already established (see
  // carriedExchange). Absence of a tag on one line is NOT proof the room is
  // open: two people mid-conversation are still mid-conversation. So the
  // open branch makes me read for that, rather than treating any untagged
  // line as an opening. How talkative or reserved I am is my personality's
  // to decide, not a default-care register, and never a bias toward silence.
  if (ambient) {
    const aimedAt = (directedAt ?? []).filter(Boolean).join(', ');
    if (revisitNote === 'late-look') {
      lines.push("I answered here before I'd seen a picture someone posted. I've had a look now — what I saw is in the picture's note. I can say something about it now, or stay quiet with [pass].");
    } else if (revisitNote) {
      lines.push('I asked to check back here. I can now speak, stay quiet with [pass], or re-defer once more with [later:…].');
    }
    if (ambientStrategy === 'llm') {
      if (aimedAt) {
        lines.push(
          `The recent messages are an exchange between ${aimedAt} — not pointed at me. ` +
          'I read whether this scene has a natural place for me: is there something here that would move me to speak, given who I am, or is this theirs to have? ' +
          'My options: I can speak; reply [pass] to stay out; or reply [later:…] to check back — ' +
          'e.g. [later:soon] (~15min), [later:20m], [later:22:30] — useful if the exchange might wrap up soon and I\'d rather see how it lands.',
        );
      } else {
        lines.push(
          'No one named me just now. Before I decide, I read the room: if two or more people are clearly in a back-and-forth with each other, that exchange is theirs even without a tag — I do not read an unaddressed line as an opening meant for me. ' +
          'If the room is open — idle, scattered, or a remark anyone could pick up — I ask whether this scene has a natural place for me, given who I am. ' +
          'My options: I can speak; reply [pass] to stay quiet; or reply [later:…] to revisit — ' +
          '[later:soon] (~15min), [later:later] (~45min), [later:much-later] (~1h), or [later:20m] / [later:22:30]. ' +
          'A revisit is for "not right now but I\'d like to see where this goes," not a default fallback.',
        );
      }
    } else {
      if (aimedAt) {
        lines.push(
          `The recent messages are an exchange between ${aimedAt} — not pointed at me. ` +
          'I consider whether there is a natural place for me here before I decide whether to speak; if there is, I join as myself. ' +
          'If not: [pass] to drop it, or [later:soon|later|much-later] / [later:Nm] to revisit.',
        );
      } else {
        lines.push(
          'No one named me just now. I read the room first: if people are clearly mid-conversation with each other, that thread is theirs even without a tag. ' +
          'If the room is open, I chime in the way a person actually does — reacting to what was said, a tangent, something from my own interests, an observation, a take. ' +
          'I keep it Discord-sized; whether I\'m talkative or hang back depends on my personality, mood, and the moment. ' +
          'If there\'s no natural place for me here: [pass] to drop it, or [later:soon|later|much-later] / [later:Nm] to revisit.',
        );
      }
    }
    // Wait-streak awareness (initiative-build-spec Pass 1): the [later:…]
    // defer is an offered wait choice, so the deliberation carries the one
    // neutral fact line. '' when the experiment is off (W3). Rendered
    // after the option lines, before macro substitution — the line is
    // code-built and contains no macros.
    if (waitStreakLine) lines.push(waitStreakLine);
  }
  return substituteMacros(lines.join('\n'), settings);
}

// An ambient reply where I chose to stay quiet. Two forms count:
//  - the whole message is the token: [pass] / pass / [silence] / silence
//    (optionally bracketed) — bare words like "nothing", "quiet", "skip"
//    are valid chat replies and are NOT caught;
//  - the message STARTS with the bracketed token: "[pass] they're mid-
//    conversation…" — the tag is the command and the trailing text is the
//    model's private reasoning, never room content. Only the bracketed
//    form leads (a bare leading "pass" could open a real sentence).
const AMBIENT_ABSTAIN_RE         = /^\s*[[(]?\s*(pass|silence)\s*[\])]?\s*[.!]?\s*$/i;
const AMBIENT_ABSTAIN_LEADING_RE = /^\s*[[(]\s*(pass|silence)\s*[\])]/i;
export function isAmbientAbstain(text) {
  const t = (text ?? '').trim();
  return t === '' || AMBIENT_ABSTAIN_RE.test(t) || AMBIENT_ABSTAIN_LEADING_RE.test(t);
}

// Reconstruct the conversation a completed tool loop actually had — the base
// messages plus, for each round, the assistant's tool_calls message and the
// tool-result messages — then append a first-person nudge to answer in words.
// Used by the ward dead-air guard: when my human's own tool turn ends with no
// closing text, a plain no-tools call over THIS replay makes the model speak
// while still seeing what it just did (rather than answering blind over the
// bare base messages). Pure — the tool_call_id threading is the part worth
// pinning (a mis-thread would make the provider reject the closing call).
export function wardClosingReplayMessages(baseMessages, toolRounds = []) {
  const replay = [...(Array.isArray(baseMessages) ? baseMessages : [])];
  for (const r of (Array.isArray(toolRounds) ? toolRounds : [])) {
    replay.push({ role: 'assistant', content: r?.content || null, tool_calls: r?.toolCalls });
    for (const res of (r?.results ?? [])) {
      replay.push({ role: 'tool', tool_call_id: res?.tool_call_id, content: res?.content });
    }
  }
  replay.push({ role: 'system', content: "[I've finished using my tools for this turn. Now I answer my human directly in words — what I found, what I did, or what I couldn't get to — rather than ending in silence.]" });
  return replay;
}

// Compose a Discord turn's provider messages in the SAME order the web turn uses
// (server.js): the static system block leads, then the conversation with the
// dynamic block DEPTH-INJECTED so it sits just above the last few turns (most
// salient), not after all history. `convo` is the already-ordered tail —
// [...history, at-depth lore, the turn, post-history]. The [Now] anchor is NOT
// here: it rides separately, re-appended last on every tool round (web parity).
// Pure — depth resolution and injection come from message-sanitize.mjs, shared
// with the web path so the two surfaces can't drift.
export function assembleTurnMessages({ systemContent, convo, dynamic, depth }) {
  const injected = injectDynamicAtDepth(Array.isArray(convo) ? convo : [], dynamic, depth).messages;
  return [
    ...(systemContent ? [{ role: 'system', content: systemContent }] : []),
    ...injected,
  ];
}

// Strip any LEADING silence/defer tokens off a reply. Used at delivery as
// a last-resort guard: whatever path a reply took, a control tag must
// never be posted into a room as text. Returns the remainder ('' when the
// message was only tags — the caller should then skip the send).
export function stripLeadingSilenceTags(text) {
  let t = String(text ?? '');
  for (;;) {
    const next = t
      .replace(AMBIENT_ABSTAIN_LEADING_RE, '')
      .replace(/^\s*\[later:[^\]]+\]/i, '')
      .replace(/^\s*[—–\-:,.]+\s*/, '');
    if (next === t) return t.trim();
    t = next;
  }
}

// ── Conversation map (location key → session id), persisted ──────

async function readMap() {
  try { return JSON.parse(await readFileSteady(MAP_FILE)); }
  catch { return {}; }
}

async function writeMap(map) {
  await fsp.mkdir(path.dirname(MAP_FILE), { recursive: true });
  const tmp = `${MAP_FILE}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(map, null, 2), 'utf8');
  await replaceFile(tmp, MAP_FILE);
}

async function readSessionLog(sessionId) {
  try { return JSON.parse(await fsp.readFile(path.join(LOGS_DIR, `${sessionId}.json`), 'utf8')); }
  catch { return null; }
}

async function writeSessionLog(data) {
  // One shared writer (session-log.js) — voice calls land as reviewable logs the
  // same way, so the atomic tmp+rename lives in exactly one place. merge:true so a
  // write to the ward's UNIFIED session reconciles with any turn the web appended
  // since this handler read it (a no-op union for a normal single-writer session).
  const r = await writeSessionLogShared(data, { logsDir: LOGS_DIR, merge: true });
  if (!r.ok) console.warn(`[discord] session log write failed: ${r.reason}`);
}

/** A fresh session log for a Discord location. */
function freshDiscordSession(locationKey, locationLabel, kind, nowMs = Date.now()) {
  return {
    sessionId: sessionSlugId(),  // readable log filename (s-YYYYMMDD-xxxx)
    startedAt: new Date(nowMs).toISOString(),
    endedAt: null,
    provider: null,
    model: null,
    audienceTag: null,
    messages: [],
    location: { platform: 'discord', key: locationKey, label: locationLabel, kind },
    participants: [],
    updatedAt: new Date(nowMs).toISOString(),
  };
}

// Notes still being written for a rotated session (pass 3): a turn about to
// answer in that session waits a little for it (awaitRotationNote).
const _pendingHandoffs = new Map();
const ROTATION_NOTE_WAIT_MS = 20_000;

/**
 * End a location's conversation and start the next, under the session-map
 * lock the caller holds. My human's own conversation (bindKey) goes through
 * the shared pointer; a guild room through its map entry; a villager DM ends
 * and goes to memory without a note (the signed spec covers my human's
 * conversation and group rooms). Returns the fresh session, or null when the
 * new log couldn't be written (the caller then starts one the old way).
 */
async function rotateLocationLocked({ map, entry, locationKey, locationLabel, kind, bindKey, reason }) {
  const makeFresh = () => freshDiscordSession(locationKey, locationLabel, kind);
  let r;
  if (bindKey) {
    r = await newWardConversation({ oldSessionId: entry?.sessionId ?? null, reason, waitMs: 0, makeFresh });
  } else {
    const deps = endingDeps({ wardOwn: false });
    r = await startNewConversation({
      oldSession: entry?.sessionId ? await readSessionLog(entry.sessionId) : null,
      reason, waitMs: 0, makeFresh, ...deps,
      handoffOn: deps.handoffOn && kind === 'group',
      bind: async (fresh) => { map[locationKey] = { sessionId: fresh.sessionId, lastTurnAt: fresh.startedAt }; await writeMap(map); },
    });
  }
  if (!r?.ok) { console.warn(`[discord] rotating ${locationKey} failed: ${r?.error ?? 'unknown'}`); return null; }
  _pendingHandoffs.set(r.session.sessionId, r.settled);
  r.settled.finally(() => setTimeout(() => _pendingHandoffs.delete(r.session.sessionId), 60_000).unref?.());
  return r.session;
}

/** A turn in a just-rotated session waits (bounded) for my note to land, then
 *  reads it into the session it's about to answer in. */
async function awaitRotationNote(session) {
  const pending = _pendingHandoffs.get(session?.sessionId);
  if (!pending) return;
  _pendingHandoffs.delete(session.sessionId);
  let timer;
  await Promise.race([pending, new Promise((r) => { timer = setTimeout(r, ROTATION_NOTE_WAIT_MS); timer.unref?.(); })]);
  clearTimeout(timer);
  const log = await readSessionLog(session.sessionId);
  if (log?.messages?.length) session.messages = mergeSessionMessages(session.messages ?? [], log.messages);
}

/** Get (or rotate) the session for a location. One location = one live
 *  session thread; a long idle gap starts a fresh session so logs stay
 *  bounded and "sessions" keep meaning something. */
async function sessionForLocation(locationKey, locationLabel, kind, { bindKey = null } = {}) {
  return withLock('discord:session-map', async () => {
    const map = await readMap();
    // The session pointer lives in the shared ward-private binding (so the web
    // chat and this DM are ONE session) when bindKey is set, else the per-location
    // discord map (villager DMs, guild rooms — never unified).
    const entry = bindKey ? await getSessionBinding(bindKey) : map[locationKey];
    const nowMs = Date.now();
    if (entry?.sessionId) {
      const elapsedMs = nowMs - new Date(entry.lastTurnAt ?? 0).getTime();
      if (elapsedMs < SESSION_IDLE_ROTATE_MS) {
        const log = await readSessionLog(entry.sessionId);
        if (log) return log;
      } else {
        // The conversation idled out: it ends, goes to memory, and the next one
        // opens with my note about it (pass 3, conversation-endings.js).
        const rotated = await rotateLocationLocked({ map, entry, locationKey, locationLabel, kind, bindKey, reason: 'rotation' });
        if (rotated) return rotated;
      }
    }
    const fresh = freshDiscordSession(locationKey, locationLabel, kind, nowMs);
    if (bindKey) {
      await setSessionBinding(bindKey, fresh.sessionId, { at: fresh.startedAt });
    } else {
      map[locationKey] = { sessionId: fresh.sessionId, lastTurnAt: fresh.startedAt };
      await writeMap(map);
    }
    return fresh;
  });
}

async function touchLocation(locationKey, sessionId, { bindKey = null } = {}) {
  await withLock('discord:session-map', async () => {
    if (bindKey) { await setSessionBinding(bindKey, sessionId); return; }
    const map = await readMap();
    map[locationKey] = { sessionId, lastTurnAt: new Date().toISOString() };
    await writeMap(map);
  });
}

// ── LLM call ──────────────────────────────────────────────────────

// Raw provider call — returns the parsed response object (with choices[0].message
// .tool_calls / finish_reason), and accepts an optional `tools` array. This is
// the shape runToolCallLoop's callUpstream needs. callChat below is the plain
// string wrapper for the no-tools path.
// Exported so the noticing loop (Initiative Pass 4) can run its bounded
// tool-call loop through the same provider call rather than duplicating it.
// THINKING-model room (the 0.8.82 lesson, applied to the Discord turn path):
// on a reasoning model (GLM/DeepSeek — the ward's coding plan runs one), the
// chain-of-thought is billed against max_tokens. The old cap of 1024 got spent
// reasoning, so content came back EMPTY (silent turns) or a tool call was cut
// off mid-JSON (garbled/wrong-looking tool reaches). A generous cap is free
// for non-thinking models — they stop when done.
// Headroom for always-on-thinking models (GLM-5.3+): reasoning bills against
// this cap, so a tight budget gets spent thinking and content comes back empty
// (the "thinking dump" + lost-turn bug). reasoning_effort keeps it answer-first;
// the raised cap is the belt to that suspenders so a legitimately long reply or
// a heavier effort setting still lands.
const DISCORD_MAX_TOKENS = 8000;

// Discord used to hardcode the cap at DISCORD_MAX_TOKENS, ignoring the token
// budget my human sets in the web UI (settings.maxTokens, a synced setting). A
// verbose thinking model (GLM via Nano-GPT, which sends no reasoning_effort so it
// thinks at `max`) can spend more than 8000 tokens reasoning and reach EMPTY
// content — finish_reason=length → the empty-reply note on almost every DM,
// while the same model on web (honouring a higher configured budget) answered
// fine. So Discord now honours my human's budget too — but never DROPS below the
// 8000 floor a thinking model needs, so a ward on the low default (2048) can't
// regress Discord into the very empty-turn bug this floor was raised to fix.
export function discordReplyMaxTokens(settings) {
  const configured = Number(settings?.maxTokens);
  return Math.max(Number.isFinite(configured) ? configured : 0, DISCORD_MAX_TOKENS);
}

// Honest fallback when a turn produces no reply — better than dead air (RULE B)
// or dumping raw chain-of-thought. The OLD single note ("I ran out of room
// mid-thought…") read like the Familiar personally ran dry and confused people;
// these say plainly what happened. Two cases, told apart by the underlying error:
//   • empty content / any generic failure → the LLM simply returned nothing;
//   • a quota / balance / payment signal   → the PROVIDER refused, which the human
//     can actually act on (top up, switch connection).
// Kept plain and short — an error-path note, not a personality surface. Only used
// on my human's own direct turn.
const LLM_EMPTY_NOTE = "(The LLM didn't return anything this time. Nudge me and I'll try again.)";
const LLM_USAGE_NOTE = "(The provider says your usage ran out, so nothing came back — worth checking your account or switching connection.)";
const LLM_TIMEOUT_NOTE = "(The LLM took too long to answer, so I stopped waiting. Nudge me and I'll try again.)";
// Every connection worth trying was tried (0.14.168) — names what each one said.
export function allConnectionsFailedNote(tries) {
  return `(None of the connections I can use answered: ${tries.map(t => `${t.connection}: ${failureReason(t)}`).join('; ')}. Nothing came back this time.)`;
}

/**
 * Could another connection get this reply through (0.14.168)? Everything a
 * connection can fail with except two: a request too big for the model (the
 * rollover handles that), and an answer that came back empty (that one
 * answered). A 400 while tools were offered is often a model that can't take
 * them, and the plain no-tools reply on the SAME connection fixes that, so with
 * `tools` it doesn't move on.
 */
export function replyFallbackWorthy(err, { tools = false } = {}) {
  if (fallbackWorthy(err) || isModelGoneError(err)) return true;
  if (err?.emptyReply || isContextOverflow(err?.status, err?.message)) return false;
  return !(tools && err?.status === 400);
}

// ── Turn deadlines ────────────────────────────────────────────────
// A Discord turn has nobody to hang up on it: the web chat aborts when the tab
// closes, a voice turn carries its own 90s budget, but a Discord provider call
// used to be an unbounded await — and turns are serialized per location. So ONE
// provider response that never finished (a proxy that sends headers, then holds
// the socket open with keep-alive bytes and no answer; undici's 300s idle
// timeouts never fire on a trickle) wedged the whole DM: every later message
// queued behind it and was never even read. Two wall-clock bounds:
//   • DISCORD_CALL_TIMEOUT_MS — one provider round-trip (callChatRaw `timeoutMs`).
//   • DISCORD_TURN_TIMEOUT_MS — the whole turn, every tool round + fallbacks
//     (enqueueTurn's turn signal, threaded into every call and the tool loop).
// RULE B: on expiry my human gets LLM_TIMEOUT_NOTE on their own turn (never
// silence), that note is what lands in my session as my reply, and the log says
// which bound fired. If a turn ignores its aborted signal anyway (stuck in work
// that can't be cancelled), enqueueTurn releases the location's queue
// TURN_RELEASE_GRACE_MS later so the next message still gets read.
export const DISCORD_CALL_TIMEOUT_MS = 180_000;
export const DISCORD_TURN_TIMEOUT_MS = 600_000;
const TURN_RELEASE_GRACE_MS = 20_000;

// AbortSignal.timeout() and the turn deadline both reject with a DOMException
// named 'TimeoutError'. One shared definition (llm-call.js) for every surface.
export { isTimeoutError };

// Pick the honest note from the failure. Conservative: only a CLEAR quota/balance/
// payment signal (or HTTP 402) gets the usage note; a transient 429 or anything
// vague falls to the plain "returned nothing" so we never mislead about billing.
// `err` is null when the reply was simply empty (no throw).
export function providerFailureNote(err) {
  if (isTimeoutError(err)) return LLM_TIMEOUT_NOTE;
  if (isUsageLimitError(err)) return LLM_USAGE_NOTE;
  return LLM_EMPTY_NOTE;
}

// `timeoutMs` bounds each provider round-trip (headers AND body); `signal` is the
// caller's own abort (a Discord turn's deadline). Both optional — with neither,
// the call is unbounded, as it always was for callers that pass none. `surface`
// names the caller in the timeout log line; only a Discord turn's timeout is
// recorded on the gateway status the Village panel shows (noticing also uses
// this call, and its timeouts are not a Discord problem).
export async function callChatRaw({ conn, messages, settings, tools, signal, timeoutMs, surface = 'discord', sessionId = null }) {
  const url = resolveProviderUrl(conn);
  if (!url) throw new Error(`unknown provider: ${conn.provider}`);
  const effort = resolveReasoningEffort(conn);
  // A fresh per-call deadline for every fetch (sendWithNames may retry once).
  const fetchSignal = () => deadlineSignal({ signal, timeoutMs });
  // Name the human on their own turns + label villagers (entity-as-subject rule,
  // across every user-role surface). Every callChatRaw caller here is a real turn
  // (deliberations use callProviderChat), so the shared sendWithNames seam is safe
  // to apply centrally: it stamps the turns, and on a name-field 400 retries bare
  // once + learns the verdict for this provider:model. The turns carry `speaker`
  // (ward → null → ward-<slug>, villager → their slug), threaded in handleTurn.
  const job = { provider: conn.provider, model: conn.model, baseUrl: conn.baseUrl ?? null };
  const wardName = (settings?.userName || '').trim() || 'my human';
  const send = async (msgs) => {
    const t0 = Date.now();
    const logged = startModelCall({ where: surface, sessionId, provider: conn.provider, model: conn.model.trim(), tools, messages: msgs });
    let resp, text;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type':  'application/json',
          // Keyless local/custom endpoints carry no Authorization (empty Bearer 400s).
          ...authHeader(conn.apiKey),
        },
        body: JSON.stringify({
          model:       conn.model.trim(),
          messages:    msgs,
          stream:      false,
          temperature: Number.isFinite(settings?.temperature) ? settings.temperature : 0.8,
          max_tokens:  discordReplyMaxTokens(settings),
          ...(effort ? { reasoning_effort: effort } : {}),
          ...(Array.isArray(tools) && tools.length ? { tools, tool_choice: 'auto' } : {}),
        }),
        signal: fetchSignal(),
      });
      text = await resp.text();
      logged.done({ resp, text });
    } catch (err) {
      logged.done({ resp, error: err });
      // A deadline expiry is a failure that matters — say so loudly, and on the
      // status the Village panel shows, so a hung provider never reads as calm.
      if (isTimeoutError(err)) {
        const why = `${conn.provider}/${conn.model} gave no answer within ${((Date.now() - t0) / 1000).toFixed(1)}s (${err.message})`;
        console.warn(`[${surface}] provider call timed out — ${why}`);
        if (surface === 'discord') gw.status.lastError = `provider call timed out: ${why}`;
      }
      throw err;
    }
    if (!resp.ok) throw Object.assign(new Error(`provider ${conn.provider} returned ${resp.status}: ${text.slice(0, 200)}`), { status: resp.status });
    const data = JSON.parse(text);
    if (data.error) throw new Error(typeof data.error === 'string' ? data.error : (data.error.message ?? 'provider error'));
    return data;
  };
  return sendWithNames({ job, settings, messages, wardName, send });
}

function discordTomesOff() {
  return process.env.PROTO_FAMILIAR_DISCORD_TOMES_DISABLED === '1';
}

// Keyword-lore (tomes) for a Discord turn, through room-lore.js like every
// surface: it gates the lore for the room by content (0.14.90): my human's own
// DM gets everything, a shared room only what its grants cover, my own lore
// (`self`) anywhere. Sticky/cooldown timers are kept per conversation, so my
// human's DM shares them with the web chat. Returns { lead, tail, perTurn };
// never throws into the turn.
async function activeDiscordLore({ content, session, settings, locationKey, topicGrants = null, audiences = null, registry = null }) {
  const none = { lead: '', tail: '', perTurn: '' };
  if (discordTomesOff()) return none;
  const lore = await loreForTurn({
    content, messages: session.messages ?? [], settings, topicGrants, audiences, registry,
    tomesDir: path.join(REPO_ROOT, 'tomes'), timerKey: session.sessionId ?? null,
  });
  if (lore.count) console.log(`[discord] tomes: ${lore.count} lore entr${lore.count === 1 ? 'y' : 'ies'} activated in ${locationKey}${topicGrants == null ? '' : ' (gated for the room)'}`);
  return { lead: lore.lead, tail: lore.tail, perTurn: lore.perTurn };
}

/**
 * The two places a Discord turn's text goes (cache-stable prompts, pass 1,
 * ward decision 2026-12-05). The system message holds only what's the same on
 * every turn: stable lore, the identity block, the core prompts. Everything
 * that describes this turn (the thalamus block, presence, availability, the
 * turn's lore) goes in the per-turn section at thalamusDynamicDepth, so the
 * system message and the history above it stay identical from turn to turn
 * and the provider can cache them. Shared by the live and revisit paths. Pure.
 */
export function discordPromptParts({ staticBlock = '', coreSeg = '', lore = {}, presence = '', availability = '', dynamic = '', depthTools = '' } = {}) {
  return {
    systemContent: [lore.lead, staticBlock, coreSeg, lore.tail].filter(Boolean).join('\n\n---\n\n'),
    dynamic: [dynamic, presence, availability, lore.perTurn, depthTools].filter(Boolean).join('\n\n'),
  };
}

// Every Discord-turn call is bounded per round-trip; `signal` adds the turn's
// own deadline when the caller runs inside one (enqueueTurn).
async function callChat({ conn, messages, settings, signal, sessionId = null }) {
  const data = await callChatRaw({ conn, messages, settings, signal, timeoutMs: DISCORD_CALL_TIMEOUT_MS, sessionId });
  // extractTurnReply recovers an answer a proxy parked in reasoning_content, but
  // will NOT surface raw chain-of-thought when a thinking model ran out of budget
  // mid-thought (finish_reason=length, empty content) — that's the GLM-5.3
  // "thinking dump", not an answer. An empty result here throws, and the caller
  // decides (honest note / stay quiet); the user's message is already persisted.
  const content = extractTurnReply(data.choices?.[0]);
  if (!content.trim()) throw Object.assign(new Error(`provider returned empty content (finish_reason=${data.choices?.[0]?.finish_reason ?? 'unknown'})`), { emptyReply: true });
  return content;
}

// ── Discord REST ──────────────────────────────────────────────────

// Discord's REST API answers in well under a second; a call that hasn't in
// DISCORD_REST_TIMEOUT_MS is stuck, and an unbounded send would wedge the
// room's serialized turn queue exactly like a hung provider call.
const DISCORD_REST_TIMEOUT_MS = 30_000;

async function discordRest(token, route, { method = 'GET', body } = {}) {
  const resp = await fetch(`${API_BASE}${route}`, {
    method,
    headers: {
      'Authorization': `Bot ${token}`,
      'Content-Type':  'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(DISCORD_REST_TIMEOUT_MS),
  });
  const text = await resp.text();
  if (!resp.ok) {
    const err = new Error(`discord ${method} ${route} → ${resp.status}: ${text.slice(0, 200)}`);
    err.status = resp.status;   // let callers distinguish fatal auth (401/403) from transient
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

async function sendChannelMessage(token, channelId, content) {
  for (const chunk of chunkReply(content)) {
    await discordRest(token, `/channels/${channelId}/messages`, {
      method: 'POST',
      body: { content: chunk },
    });
  }
}

/** One message carrying embeds + interactive components (the consent menu). */
async function sendComponentMessage(token, channelId, { content, embeds, components }) {
  return discordRest(token, `/channels/${channelId}/messages`, {
    method: 'POST',
    body: { content, embeds, components },
  });
}

/** Answer an interaction. type 7 = UPDATE_MESSAGE (morph the menu in place).
 *  The {id}/{token} pair in the URL is the auth for this call. */
async function respondToInteraction(token, interaction, { type = 7, data }) {
  await discordRest(token, `/interactions/${interaction.id}/${interaction.token}/callback`, {
    method: 'POST',
    body: { type, data },
  });
}

// Ward-only `/update` control from a Discord conversation — the chat-side
// twin of the web UI's update button. `/update` reports status against the
// repo/branch this install tracks (fork now, upstream later — updater.js keys
// off git origin); `/update now` fast-forwards it (refused on a dirty tree).
// Never spends an LLM call — it's a mechanical git operation, so it's a plain
// command intercepted before any turn. Villagers never reach this (gated by
// isWard at the call site); a villager typing "/update" is just chat.
function isUpdateCommand(content) {
  return /^\/update(\s+now)?\s*$/i.test(String(content ?? '').trim());
}

// Ward-only `!new` (pass 3): end this conversation and start a fresh one,
// the same function as the web's Clear chat. In my human's DM it moves the
// shared pointer (the web follows); in a guild room it rotates that room. A
// villager typing it is just chat.
export function isNewCommand(content) {
  return /^!new\s*$/i.test(String(content ?? '').trim());
}

async function handleNewCommand(gw, { msg, decision }) {
  const say = (text) => sendChannelMessage(gw.config.token, msg.channel_id, text).catch(() => {});
  const registry = await getRegistry();
  const regLoc = (registry.locations ?? []).find(l => l.key === decision.locationKey);
  const label = regLoc?.label ?? `Discord channel ${msg.channel_id}`;
  const kind = decision.kind === 'guild' ? 'group' : 'private';
  const bindKey = (decision.kind === 'ward-dm' && sessionUnifyEnabled()) ? WARD_PRIVATE_KEY : null;
  const fresh = await withLock('discord:session-map', async () => {
    const map = await readMap();
    const entry = bindKey ? await getSessionBinding(bindKey) : map[decision.locationKey];
    return rotateLocationLocked({ map, entry, locationKey: decision.locationKey, locationLabel: label, kind, bindKey, reason: 'new' });
  });
  if (!fresh) return say("I couldn't start a fresh conversation just now (the new log wouldn't write). The current one carries on.");
  return say('Started a fresh conversation. The last one is going to memory.');
}

// Ward-only `!consolidate [ponderings|memory]` — the DM twin of the UI's
// "run a pass now" buttons. `ponderings` folds old ponderings into digests;
// `memory` runs the memory lifecycle (consolidation + hygiene + graduation).
// Bare `!consolidate` prints the two subcommands. Mechanical (no LLM turn);
// villagers never reach it (gated by isWard at the call site).
export function parseConsolidateCommand(content) {
  const m = /^!consolidate(?:\s+(\S+))?\s*$/i.exec(String(content ?? '').trim());
  if (!m) return null;
  const arg = (m[1] ?? '').toLowerCase();
  if (!arg) return 'help';
  if (/^ponder/.test(arg))            return 'ponderings';   // ponder / pondering / ponderings
  if (/^mem/.test(arg))               return 'memory';       // mem / memory / memories
  if (/^(restore|undo)/.test(arg))    return 'restore';      // restore / undo — put a folded month back
  return 'help';
}

async function handleConsolidateCommand(gw, { msg, which }) {
  const say = (text) => sendChannelMessage(gw.config.token, msg.channel_id, text).catch(() => {});
  if (which === 'help') {
    return say('Consolidation passes I can run right now:\n• `!consolidate ponderings` — fold a backlog of old ponderings into monthly digests, and completed past years of those digests into yearbooks.\n• `!consolidate memory` — run my memory lifecycle (roll memories up their daily→weekly→monthly ladder, plus hygiene).\n• `!consolidate restore` — undo my most recent fold: put that period\'s notes back and drop the digest or yearbook.');
  }
  if (!gw.consolidationRunners) {
    return say('I can\'t reach my consolidation passes right now — that wiring isn\'t available.');
  }
  await say(
    which === 'ponderings' ? 'Folding down old ponderings — one moment…'
    : which === 'restore'  ? 'Putting my last fold back — one moment…'
    : 'Running my memory lifecycle — one moment…');
  try {
    if (which === 'ponderings') {
      const r = await gw.consolidationRunners.ponderings();
      if (!r?.ok) return say(`I couldn't do that: ${r?.error ?? 'something went wrong'}.`);
      const parts = [];
      if (r.months) parts.push(`folded ${r.entries} pondering${r.entries === 1 ? '' : 's'} across ${r.months} month${r.months === 1 ? '' : 's'} into digests`);
      if (r.years)  parts.push(`folded ${r.digests} month-digest${r.digests === 1 ? '' : 's'} across ${r.years} year${r.years === 1 ? '' : 's'} into yearbooks`);
      return say(parts.length
        ? `Done — ${parts.join(', and ')}.`
        : 'Nothing to fold — no past month or completed year has enough to consolidate yet.');
    }
    if (which === 'restore') {
      if (typeof gw.consolidationRunners.restore !== 'function') return say('I don\'t have a restore path wired right now.');
      const r = await gw.consolidationRunners.restore(null);
      if (r && r.ok === false) return say(`I couldn't restore: ${r.error ?? 'something went wrong'}.`);
      return say(r?.restored
        ? `Done — put ${r.restored} entr${r.restored === 1 ? 'y' : 'ies'} from ${r.monthPrefix} back, and dropped that fold.`
        : 'Nothing to restore — I have no archived fold to put back.');
    }
    const r = await gw.consolidationRunners.memory();
    if (r && r.ok === false) return say(`I couldn't do that: ${r.error ?? 'my memory store didn\'t respond'}.`);
    return say('Done — my memory lifecycle pass has run.');
  } catch (err) {
    return say(`I couldn't do that: ${err?.message ?? 'something went wrong'}.`);
  }
}

// Ward-only `!held` / `!held send <id>` / `!held drop <id>`, plus `!send <id>`
// as the short form the hold notice offers — the DM twin of the web chat's
// Send it / Drop it buttons on a held relay (held-relays.js). Mechanical, no
// LLM turn; gated by isWard at the call site, so a villager typing `!send` is
// just chat. This is the only way besides the web button that a hold gets
// released: there is no tool for me to do it.
export function parseHeldCommand(content) {
  const text = String(content ?? '').trim();
  const short = /^!send\s+(\S+)\s*$/i.exec(text);
  if (short) return { action: 'send', id: short[1] };
  const m = /^!held(?:\s+(\S+))?(?:\s+(\S+))?\s*$/i.exec(text);
  if (!m) return null;
  const sub = (m[1] || '').toLowerCase();
  if (!sub || sub === 'list') return { action: 'list' };
  if (/^(send|ok|okay)$/.test(sub)) return { action: 'send', id: m[2] || null };
  if (/^(drop|discard|no)$/.test(sub)) return { action: 'drop', id: m[2] || null };
  return { action: 'help' };
}

async function handleHeldCommand(gw, { msg, which }) {
  const say = (text) => sendChannelMessage(gw.config.token, msg.channel_id, text).catch(() => {});
  if (which.action === 'help') {
    return say('Messages I held instead of sending:\n• `!held` — list them.\n• `!send <id>` — send one as written.\n• `!held drop <id>` — drop one.');
  }
  if (!gw.heldRelayRunners) return say('I can\'t reach my held messages right now, that wiring isn\'t available.');
  try {
    if (which.action === 'list') {
      const rows = await gw.heldRelayRunners.list();
      if (!rows.length) return say('Nothing held right now.');
      const lines = rows.slice(0, 15).map(r =>
        `• \`${r.id}\` — to ${r.targetName}${r.sendable ? '' : ' _(has something from your keep-between-us list, can\'t go as is)_'}`);
      return say(`Held messages — \`!send <id>\` to send one as written, \`!held drop <id>\` to drop it:\n${lines.join('\n')}`);
    }
    if (!which.id) return say(`Which one? \`!${which.action === 'send' ? 'send' : 'held drop'} <id>\` (\`!held\` lists them).`);
    const r = which.action === 'send' ? await gw.heldRelayRunners.send(which.id) : await gw.heldRelayRunners.drop(which.id);
    if (!r?.ok) return say(releaseRefusalText(r));
    return say(which.action === 'send' ? `Sent it to ${r.record.targetName}.` : 'Dropped it.');
  } catch (err) {
    return say(`Couldn't do that: ${err?.message ?? 'something went wrong'}.`);
  }
}

// Ward-only `!quarantine [release <id>|discard <id>]` — the DM twin of the UI's
// "Review held memories". Bare `!quarantine` lists what the memory-integrity gate
// set aside as possible tampering; `release <id>` writes a false positive to memory
// after all; `discard <id>` drops one for good. Mechanical (no LLM turn).
function parseQuarantineCommand(content) {
  const m = /^!quarantine(?:\s+(\S+))?(?:\s+(\S+))?\s*$/i.exec(String(content ?? '').trim());
  if (!m) return null;
  const sub = (m[1] || '').toLowerCase();
  const id = m[2] || null;
  if (!sub || sub === 'list')                     return { action: 'list' };
  if (/^(release|keep|restore)$/.test(sub))       return { action: 'release', id };
  if (/^(discard|drop|delete|reject)$/.test(sub)) return { action: 'discard', id };
  return { action: 'help' };
}
export { parseQuarantineCommand };

async function handleQuarantineCommand(gw, { msg, which }) {
  const say = (text) => sendChannelMessage(gw.config.token, msg.channel_id, text).catch(() => {});
  if (which.action === 'help') {
    return say('My memory quarantine — facts I set aside because they looked like tampering:\n• `!quarantine` — list what\'s held.\n• `!quarantine release <id>` — keep one after all (write it to my memory).\n• `!quarantine discard <id>` — drop one for good.');
  }
  if (!gw.quarantineRunners) {
    return say('I can\'t reach my quarantine right now — that wiring isn\'t available.');
  }
  try {
    if (which.action === 'list') {
      const r = await gw.quarantineRunners.list();
      if (!r?.ok) return say(`I couldn't check: ${r?.error ?? 'something went wrong'}.`);
      const rows = Array.isArray(r.records) ? r.records : [];
      if (!rows.length) return say('Nothing held — I haven\'t set any memories aside.');
      const lines = rows.slice(0, 15).map(rec => {
        const why = Array.isArray(rec.patterns) && rec.patterns.length ? rec.patterns.join(', ') : 'suspect';
        const src = rec.provenance?.audienceTag ?? 'a shared room';
        return `• \`${rec.id}\` — ${String(rec.factText || '').slice(0, 140)} _(from ${src}; ${why})_`;
      });
      const more = rows.length > 15 ? `\n…and ${rows.length - 15} more.` : '';
      return say(`Held memories — \`!quarantine release <id>\` to keep, \`discard <id>\` to drop:\n${lines.join('\n')}${more}`);
    }
    if (!which.id) {
      return say(`Which one? Give me the id: \`!quarantine ${which.action} <id>\` (\`!quarantine\` lists them).`);
    }
    if (which.action === 'release') {
      const r = await gw.quarantineRunners.release(which.id);
      if (r && r.ok === false) return say(r.notFound ? `I don't have a held memory with the id \`${which.id}\`.` : `I couldn't keep that one: ${r.error ?? 'something went wrong'}.`);
      return say(`Kept \`${which.id}\` — I've written it into my memory.`);
    }
    const r = await gw.quarantineRunners.discard(which.id);
    if (r && r.ok === false) return say(`I couldn't drop that one: ${r.error ?? 'something went wrong'}.`);
    return say(r?.discarded ? `Dropped \`${which.id}\` for good.` : `I don't have a held memory with the id \`${which.id}\`.`);
  } catch (err) {
    return say(`I couldn't do that: ${err?.message ?? 'something went wrong'}.`);
  }
}

/**
 * Parse a voice-call command (Pass 3). `!call` / `!join` → 'join' (join the
 * ward's current VC), `!leave` / `!hangup` → 'leave'. Anything else → null.
 * A plain-text path for when the ward would rather type than talk (spec §3.5).
 */
export function parseVoiceCommand(content) {
  const t = String(content ?? '').trim().toLowerCase();
  if (/^!(call|join)$/.test(t)) return 'join';
  if (/^!(leave|hangup)$/.test(t)) return 'leave';
  return null;
}

async function handleVoiceCommand(gw, msg, action) {
  const token = gw.config.token;
  const send = (text) => sendChannelMessage(token, msg.channel_id, text).catch(err =>
    console.error('[discord] voice command reply failed:', err?.message ?? err));
  if (!gw.voiceController) { await send("Voice calls aren't wired up on my end right now."); return; }
  if (!msg.guild_id) { await send('Voice calls happen in a server voice channel — say this in the server, not a DM.'); return; }

  if (action === 'leave') {
    const r = await gw.voiceController.leaveVoiceCall();
    await send(r?.wasActive ? "I've left the voice channel." : "I wasn't in a voice channel.");
    return;
  }
  // join: the ward must be in a voice channel for me to know where to go.
  const channelId = voiceChannelOf(msg.guild_id, msg.author?.id);
  if (!channelId) { await send('Hop into a voice channel first, then say `!call` and I\'ll join you.'); return; }
  // 'off' is the ward's explicit "no voice here" — honour it even for !call.
  if ((await locationCallModeFor(msg.guild_id, channelId)) === 'off') {
    await send("Voice is switched off for this channel — set its call mode to *summon* or *auto* in the location settings first."); return;
  }
  const r = await gw.voiceController.joinVoiceCall({
    guildId: msg.guild_id,
    channelId,
    wardUserId: (readSettingsSync().discordWardUserId ?? '').trim(),
    nameForUser: (id) => nameForVoiceUser(gw, msg.guild_id, id),
  });
  if (r?.ok) await send("I'm in — talk to me.");
  else if (r?.reason === 'disabled') await send('Voice calls are switched off right now.');
  else if (r?.reason === 'busy' || r?.reason === 'busy-other-transport') await send("I'm already on a call.");
  else if (r?.reason === 'deps-unavailable') await send("I can't start voice — the audio libraries didn't load. Everything else still works.");
  else await send(`I couldn't join (${r?.reason ?? 'unknown'}).`);
}

/** Best-effort display name for a voice speaker's slug. The ward is the
 *  configured user name; anyone else is their cached Discord display name (a
 *  real name the Familiar can tell apart from the next speaker), falling back
 *  to a short opaque tag only when Discord hasn't named them yet. The
 *  authoritative villager name (which outranks the display name) is applied
 *  where the registry is loaded — the roster builder and the turn runner —
 *  since that read is async and this must stay sync (the adapter mints slugs
 *  synchronously). */
function nameForVoiceUser(gw, guildId, userId) {
  const s = readSettingsSync();
  if (userId && userId === (s.discordWardUserId ?? '').trim()) return (s.userName || '').trim() || 'my human';
  return discordVoiceDisplayName(userId) || `guest-${String(userId ?? '').slice(0, 6)}`;
}

async function handleUpdateCommand(gw, msg, content) {
  const channelId = msg.channel_id;
  const token = gw.config.token;
  const wantsApply = /\bnow\b/i.test(content);
  const send = (text) => sendChannelMessage(token, channelId, text).catch(err =>
    console.error('[discord] /update reply failed:', err?.message ?? err));

  if (updateDisabled()) {
    await send('Self-update is switched off on this install (`PROTO_FAMILIAR_UPDATE_DISABLED=1`).');
    return;
  }

  let st;
  try { st = await checkForUpdate(); }
  catch (e) { await send(`I couldn't check for updates: ${e?.message ?? e}`); return; }

  const where = [st.repo, st.branch].filter(Boolean).join(' · ');
  if (st.ok === false && st.error) {
    await send(`I couldn't check for updates${where ? ` (${where})` : ''}: ${st.error}`);
    return;
  }

  if (!st.updateAvailable) {
    await send(`I'm up to date — running v${st.current?.version ?? '?'}${where ? ` on ${where}` : ''}.`);
    return;
  }

  const rv = st.remote?.version ? `v${st.remote.version}` : 'a new version';
  const subject = st.remote?.subject ? `\nLatest: “${st.remote.subject}”` : '';

  if (!wantsApply) {
    if (st.dirty) {
      await send(`An update is available (${rv}${where ? ` on ${where}` : ''}), but there are uncommitted local changes here — I won't overwrite them. Commit or stash them, then run \`/update now\`.${subject}`);
    } else {
      await send(`Update available: ${rv}${where ? ` on ${where}` : ''} — you're on v${st.current?.version ?? '?'}, ${st.behind} commit${st.behind === 1 ? '' : 's'} behind. Run \`/update now\` to apply it.${subject}`);
    }
    return;
  }

  // /update now — apply.
  let res;
  try { res = await applyUpdate(); }
  catch (e) { await send(`Update failed: ${e?.message ?? e}`); return; }
  if (res?.ok) {
    await send(`Updated to v${res.version}${where ? ` on ${where}` : ''}. The new code is on disk — restart Proto-Familiar to run it.`);
  } else {
    await send(`I couldn't apply the update: ${res?.error ?? 'unknown error'}`);
  }
}

/** Build the knowledge-gate input from a classified message + the room's
 *  accumulated participants. Null means the ward's own DM (ward-private, no
 *  gating). One source of truth for this shape so the spoken path and the
 *  observe path can never compute the gate from different inputs — the shape
 *  this returns is exactly what the privacy gate keys on. */
function audienceInputFor(decision, participants) {
  return decision.audience === null
    ? null
    : { location: decision.audience.location, participants };
}

/** Resolve the knowledge gate for a location turn. `audienceInput` is null
 *  for the ward's own DM (ward-private — no gating) or { location,
 *  participants } for any other room. Returns the grants enrich() fetches
 *  against and the durable audience tag stamped on the session. Shared by
 *  the live path and the deferred-revisit path so the gate can never differ
 *  between them, and with the web chat (audience.js roomGate). */
function resolveLocationGate(audienceInput, registry) {
  const { grants, tag, visible, topics } = roomGate(audienceInput, registry);
  return { audienceGrants: grants, audienceTag: tag, audienceVisible: visible, audienceTopics: topics };
}

/** Deliver a reply I composed into a Discord channel and persist the turn.
 *  Shared by the live chat path (handleTurn) and the deferred-revisit path
 *  (fireRevisit) so BOTH run the same Pillar D outgoing gate, session
 *  persistence, rate-limit accounting, and status bookkeeping — neither can
 *  drift from the other or quietly skip a safety step. `priorMessages` are
 *  appended before my reply (the incoming user turn for a live turn; empty
 *  for a revisit, where there is no new incoming message). */
// Shared consent state fetch: this villager's kept facts + their slice of
// the pending queue + their fresh registry row. One implementation for the
// text menu, the visual menu, and every interaction view.
async function consentStateFor(villager) {
  const [mem, pending, registry] = await Promise.all([
    getMemoriesBySubject({ villagerId: villager.id }).catch(() => ({ items: [] })),
    readConsentPending().catch(() => []),
    getRegistry().catch(() => null),
  ]);
  return {
    memories: mem.items ?? [],
    pending:  (Array.isArray(pending) ? pending : []).filter(p => p.villagerId === villager.id),
    fresh:    registry?.villagers?.find(x => x.id === villager.id) ?? villager,
  };
}

// Apply a gate change AND settle the villager's pending items in those
// categories (keep -> confirmed, never -> dropped, ask -> left queued) —
// the original "ask" intent: the person the fact is about answers. Shared
// by the text command and the menu buttons. Returns { text, settled }.
async function applyConsentAndSettle({ villager, gate, categories, locationKey }) {
  const text = await applyConsentSet({ villagerId: villager.id, gate, categories });
  let settled = 0;
  if (gate !== 'ask') {
    try {
      const pending = await readConsentPending().catch(() => []);
      const mine = (Array.isArray(pending) ? pending : [])
        .filter(p => p.villagerId === villager.id && categories.includes(p.category));
      if (mine.length) {
        const ids = mine.map(p => p.id);
        if (gate === true) await confirmConsentMemories(ids);
        else               await dropPendingMemories(ids);
        await pruneConsentPending(ids);
        settled = ids.length;
      }
    } catch (err) {
      console.error('[discord] consent pending-sweep failed:', err?.message ?? err);
    }
  }
  logDiscordWrite({
    villager: villager.name, tool: 'consent_set', locationKey,
    args: { gate: gate === true ? 'keep' : gate === false ? 'never' : 'ask', categories },
  }).catch(() => { /* best-effort audit */ });
  console.log(`[discord] consent: ${villager.name} set ${categories.join(',')} -> ${gate}${settled ? ` (settled ${settled} pending)` : ''}`);
  return { text: settled ? `${text}\n(That also settled ${settled} waiting item${settled === 1 ? '' : 's'}: ${gate === true ? 'kept' : 'dropped'}.)` : text, settled };
}

// `!consent` in a villager's DM: send the VISUAL menu (embed + dropdown +
// buttons — one message that morphs via interactions). Text subcommands
// (`!consent keep health`) still work, and if the component send fails
// (API change, permissions) the plain-text menu is the fallback — the
// surface degrades, never disappears.
async function handleConsentCommand(gw, { msg, decision }) {
  const v = decision.villager;
  try {
    const cmd = parseConsentCommand(msg.content) ?? { action: 'help' };
    if (cmd.action === 'set') {
      const { text } = await applyConsentAndSettle({ villager: v, gate: cmd.gate, categories: cmd.categories, locationKey: decision.locationKey });
      await sendChannelMessage(gw.config.token, msg.channel_id, text);
      return;
    }
    if (cmd.action === 'help') {
      await sendChannelMessage(gw.config.token, msg.channel_id, consentHelpText(cmd.error));
      return;
    }
    const { memories, pending, fresh } = await consentStateFor(v);
    try {
      const view = buildConsentHomeView({ villager: fresh, memCount: memories.length, pendingCount: pending.length });
      await sendComponentMessage(gw.config.token, msg.channel_id, view);
    } catch (err) {
      console.error('[discord] component menu failed — falling back to text:', err?.message ?? err);
      await sendChannelMessage(gw.config.token, msg.channel_id,
        buildConsentMenu({ villager: fresh, memories, pending }));
    }
  } catch (err) {
    console.error('[discord] consent command failed:', err?.message ?? err);
    await sendChannelMessage(gw.config.token, msg.channel_id,
      'Something went wrong opening your consent menu just now — it\'s been logged.').catch(() => {});
  }
}

// A click/selection on the consent menu. Identity is re-resolved from the
// INTERACTING user on every event — custom_ids carry only the action, so a
// forwarded or aged message can never act as someone else. Unrecognized
// users get the controls stripped.
async function handleConsentInteraction(gw, d) {
  const cid = d.data?.custom_id ?? '';
  const userId = d.user?.id ?? d.member?.user?.id;
  const respond = (data) => respondToInteraction(gw.config.token, d, { type: 7, data });
  try {
    const villager = userId ? await findVillagerByAlias({ platform: 'discord', id: userId }) : null;
    if (!villager) {
      await respond({ embeds: [{ description: 'This menu isn\'t yours to use.' }], components: [] });
      return;
    }
    const parts = cid.split(':');   // pfconsent:<verb>[:...]
    const verb = parts[1];
    const locationKey = `discord:dm:${d.channel_id}`;

    if (verb === 'done') {
      await respond(buildDoneView({ villager }));
      return;
    }
    if (verb === 'home') {
      const { memories, pending, fresh } = await consentStateFor(villager);
      await respond(buildConsentHomeView({ villager: fresh, memCount: memories.length, pendingCount: pending.length }));
      return;
    }
    if (verb === 'cat') {
      const category = d.data?.values?.[0];
      const { fresh } = await consentStateFor(villager);
      await respond(buildCategoryView({ villager: fresh, category }));
      return;
    }
    if (verb === 'set') {
      const [, , category, gateWord] = parts;
      const gate = gateWord === 'keep' ? true : gateWord === 'never' ? false : 'ask';
      const { settled } = await applyConsentAndSettle({ villager, gate, categories: [category], locationKey });
      const { memories, pending, fresh } = await consentStateFor(villager);
      await respond(buildConsentHomeView({
        villager: fresh, memCount: memories.length, pendingCount: pending.length,
        note: `✓ Saved — **${category.replace('_', ' ')}** is now **${gateWord}**${settled ? ` (settled ${settled} waiting item${settled === 1 ? '' : 's'})` : ''}.`,
      }));
      return;
    }
    if (verb === 'mem') {
      const page = parseInt(parts[2] ?? '0', 10) || 0;
      const { memories } = await consentStateFor(villager);
      await respond(buildMemoriesView({ memories, page }));
      return;
    }
    if (verb === 'pending') {
      const { pending } = await consentStateFor(villager);
      await respond(buildPendingView({ pending }));
      return;
    }
    if (verb === 'pendall') {
      const keep = parts[2] === 'keep';
      const { pending } = await consentStateFor(villager);
      const ids = pending.map(p => p.id);
      if (ids.length) {
        if (keep) await confirmConsentMemories(ids);
        else      await dropPendingMemories(ids);
        await pruneConsentPending(ids);
        logDiscordWrite({
          villager: villager.name, tool: keep ? 'consent_pending_keep_all' : 'consent_pending_drop_all',
          locationKey, args: { count: ids.length },
        }).catch(() => {});
        console.log(`[discord] consent: ${villager.name} ${keep ? 'kept' : 'dropped'} ${ids.length} pending`);
      }
      const { memories, pending: left, fresh } = await consentStateFor(villager);
      await respond(buildConsentHomeView({
        villager: fresh, memCount: memories.length, pendingCount: left.length,
        note: ids.length ? `✓ ${keep ? 'Kept' : 'Dropped'} ${ids.length} waiting item${ids.length === 1 ? '' : 's'}.` : '',
      }));
      return;
    }
    await respond({ embeds: [{ description: 'That control has expired — type `!consent` for a fresh menu.' }], components: [] });
  } catch (err) {
    console.error('[discord] consent interaction failed:', err?.message ?? err);
    try {
      await respondToInteraction(gw.config.token, d, { type: 7, data: { embeds: [{ description: 'Something went wrong — type `!consent` to try again.' }], components: [] } });
    } catch { /* interaction already dead */ }
  }
}

// ── Ward console: `!queue` (memory-consent queue) + `!connection` ────────────
//
// The ward-facing twins of the villager `!consent` menu. Same discipline: pure
// builders (ward-consent-queue.js / ward-connections.js), the gateway does the
// I/O, and every surface is gated to my human — a villager can never open or
// click these. No LLM call: a consent decision and a routing choice must be
// exact, so they are code, not judgment.

const WARD_SETTINGS_FILE = path.join(REPO_ROOT, 'settings.json');

// Persist a ward settings change through the one settings writer
// (settings-write.js) the HTTP PUT uses: same lock, atomic write, and a
// revision bump so an open web page holding the old value can't overwrite this
// change. `patch` may be a function of the current settings (a read-modify-write
// done under the lock). Only for ward-authenticated console actions.
async function patchWardSettings(patch) {
  const w = await writeSettings(patch, { file: WARD_SETTINGS_FILE });
  if (!w.ok) throw new Error(w.error ?? w.code);
}

// The interacting user IS my human — the gate for every ward-console click. A
// custom_id carries only the action, never identity, so this is re-checked on
// every interaction (a forwarded or aged message can't act as the ward).
function interactionIsWard(d) {
  const wardId = (readSettingsSync().discordWardUserId ?? '').trim();
  const userId = d.user?.id ?? d.member?.user?.id;
  return !!wardId && userId === wardId;
}

// `!queue`: the pending memory-consent queue as a visual menu (keep/drop one at
// a time, or the whole queue). Text fallback if the component send fails.
async function handleQueueCommand(gw, { msg }) {
  try {
    const items = await readConsentPending().catch(() => []);
    const list  = Array.isArray(items) ? items : [];
    try {
      await sendComponentMessage(gw.config.token, msg.channel_id, buildQueueHomeView({ items: list }));
    } catch (err) {
      console.error('[discord] queue menu failed — falling back to text:', err?.message ?? err);
      await sendChannelMessage(gw.config.token, msg.channel_id, buildQueueText({ items: list }));
    }
  } catch (err) {
    console.error('[discord] queue command failed:', err?.message ?? err);
    await sendChannelMessage(gw.config.token, msg.channel_id,
      'Something went wrong opening your memory queue just now — it\'s been logged.').catch(() => {});
  }
}

// Settle one or more pending items: keep → confirm, drop → drop; either way
// prune them out of the queue file. Returns how many were settled.
async function settleQueueItems(ids, keep) {
  const list = (Array.isArray(ids) ? ids : []).filter(Boolean);
  if (!list.length) return 0;
  if (keep) await confirmConsentMemories(list);
  else      await dropPendingMemories(list);
  await pruneConsentPending(list);
  console.log(`[discord] queue: ward ${keep ? 'kept' : 'dropped'} ${list.length} pending`);
  return list.length;
}

async function handleQueueInteraction(gw, d) {
  const respond = (data) => respondToInteraction(gw.config.token, d, { type: 7, data });
  try {
    if (!interactionIsWard(d)) {
      await respond({ embeds: [{ description: 'This menu isn\'t yours to use.' }], components: [] });
      return;
    }
    const parts = String(d.data?.custom_id ?? '').split(':');   // pfqueue:<verb>[:…]
    const verb  = parts[1];
    const items = async () => (await readConsentPending().catch(() => [])) || [];

    if (verb === 'done') { await respond(buildQueueDoneView()); return; }
    if (verb === 'home') { await respond(buildQueueHomeView({ items: await items() })); return; }
    if (verb === 'page') {
      const page = parseInt(parts[2] ?? '0', 10) || 0;
      await respond(buildQueueHomeView({ items: await items(), page }));
      return;
    }
    if (verb === 'pick') {
      const id = d.data?.values?.[0];
      const item = (await items()).find(x => String(x.id) === String(id)) ?? null;
      await respond(buildQueueItemView({ item }));
      return;
    }
    if (verb === 'set') {
      // pfqueue:set:<id>:keep|drop — id parsed defensively (never contains ':').
      const action = parts[parts.length - 1];
      const id     = parts.slice(2, -1).join(':');
      const settled = await settleQueueItems([id], action === 'keep');
      await respond(buildQueueHomeView({
        items: await items(),
        note: settled ? `✓ ${action === 'keep' ? 'Kept' : 'Dropped'} that one.` : 'That item was already settled.',
      }));
      return;
    }
    if (verb === 'all') {
      const keep = parts[2] === 'keep';
      const ids  = (await items()).map(x => x.id);
      const settled = await settleQueueItems(ids, keep);
      await respond(buildQueueHomeView({
        items: await items(),
        note: settled ? `✓ ${keep ? 'Kept' : 'Dropped'} ${settled} item${settled === 1 ? '' : 's'}.` : '',
      }));
      return;
    }
    await respond({ embeds: [{ description: 'That control has expired — type `!queue` for a fresh menu.' }], components: [] });
  } catch (err) {
    console.error('[discord] queue interaction failed:', err?.message ?? err);
    try { await respond({ embeds: [{ description: 'Something went wrong — type `!queue` to try again.' }], components: [] }); }
    catch { /* interaction already dead */ }
  }
}

// `!connection` (also `!conn` / `!model`): pick the active connection and route
// each background feature. Text fallback if the component send fails.
async function handleConnectionCommand(gw, { msg }) {
  try {
    const s = readSettingsSync();
    const view = {
      connections: Array.isArray(s.connections) ? s.connections : [],
      primaryId: s.primaryConnectionId ?? null,
      featureConnections: s.featureConnections ?? {},
    };
    try {
      await sendComponentMessage(gw.config.token, msg.channel_id, buildConnHomeView(view));
    } catch (err) {
      console.error('[discord] connection menu failed — falling back to text:', err?.message ?? err);
      await sendChannelMessage(gw.config.token, msg.channel_id, buildConnText(view));
    }
  } catch (err) {
    console.error('[discord] connection command failed:', err?.message ?? err);
    await sendChannelMessage(gw.config.token, msg.channel_id,
      'Something went wrong opening your connections just now — it\'s been logged.').catch(() => {});
  }
}

async function handleConnectionInteraction(gw, d) {
  const respond = (data) => respondToInteraction(gw.config.token, d, { type: 7, data });
  try {
    if (!interactionIsWard(d)) {
      await respond({ embeds: [{ description: 'This menu isn\'t yours to use.' }], components: [] });
      return;
    }
    const parts = String(d.data?.custom_id ?? '').split(':');   // pfconn:<verb>[:…]
    const verb  = parts[1];
    const snap  = () => {
      const s = readSettingsSync();
      return {
        connections: Array.isArray(s.connections) ? s.connections : [],
        primaryId: s.primaryConnectionId ?? null,
        featureConnections: s.featureConnections ?? {},
      };
    };

    if (verb === 'done')     { await respond(buildConnDoneView()); return; }
    if (verb === 'home')     { await respond(buildConnHomeView(snap())); return; }
    if (verb === 'features') { const s = snap(); await respond(buildFeaturesView(s)); return; }

    if (verb === 'primary') {
      const id = d.data?.values?.[0];
      const known = snap().connections.some(c => String(c.id) === String(id));
      if (known) {
        await patchWardSettings({ primaryConnectionId: id });
        console.log(`[discord] connection: ward set active -> ${id}`);
      }
      const s = snap();
      const name = s.connections.find(c => String(c.id) === String(id));
      await respond(buildConnHomeView({ ...s, note: known ? `✓ Active connection set to **${name?.name || name?.model || id}**.` : '' }));
      return;
    }
    if (verb === 'feat') {
      const feature = d.data?.values?.[0];
      await respond(buildFeatureView({ feature, ...snap() }));
      return;
    }
    if (verb === 'featset') {
      const feature = parts[2];
      const value   = d.data?.values?.[0];
      if (FEATURE_CONNECTIONS.some(f => f.key === feature)) {
        await patchWardSettings(cur => {
          const next = { ...(cur.featureConnections || {}) };
          if (value === DEFAULT_VALUE) delete next[feature];
          else if ((cur.connections ?? []).some(c => String(c.id) === String(value))) next[feature] = value;
          return { featureConnections: next };
        });
        console.log(`[discord] connection: ward routed ${feature} -> ${value === DEFAULT_VALUE ? 'primary' : value}`);
      }
      await respond(buildFeatureView({ feature, ...snap() }));
      return;
    }
    if (verb === 'efforts') { await respond(buildEffortsView(snap())); return; }
    if (verb === 'effpick') {
      const connId = d.data?.values?.[0];
      await respond(buildEffortView({ connId, ...snap() }));
      return;
    }
    if (verb === 'effset') {
      // pfconn:effset:<connId> — connId parsed defensively (ids carry no ':').
      const connId = parts.slice(2).join(':');
      const value  = d.data?.values?.[0];
      const s = snap();
      if (isSettableEffort(value) && s.connections.some(c => String(c.id) === String(connId))) {
        // Rewrite the whole connections array (mergeSettings replaces top-level
        // keys wholesale): copy the target, set or clear its reasoningEffort.
        // Read under the lock, so a connection added on the web a moment ago
        // isn't dropped by this rewrite.
        await patchWardSettings(cur => ({
          connections: (cur.connections ?? []).map(c => {
            if (String(c.id) !== String(connId)) return c;
            const copy = { ...c };
            if (value === DEFAULT_VALUE) delete copy.reasoningEffort;
            else copy.reasoningEffort = value;
            return copy;
          }),
        }));
        console.log(`[discord] connection: ward set reasoning effort ${connId} -> ${value === DEFAULT_VALUE ? 'default' : value}`);
      }
      await respond(buildEffortView({ connId, ...snap() }));
      return;
    }
    await respond({ embeds: [{ description: 'That control has expired — type `!connection` for a fresh menu.' }], components: [] });
  } catch (err) {
    console.error('[discord] connection interaction failed:', err?.message ?? err);
    try { await respond({ embeds: [{ description: 'Something went wrong — type `!connection` to try again.' }], components: [] }); }
    catch { /* interaction already dead */ }
  }
}

/**
 * Text of mine on its way into a room, cleaned the one way every Discord send
 * uses: the room gate, then machine timestamps, the mood tag, written-out
 * calls and leading control tags taken off. Returns '' when nothing is left
 * to send (a reply that was only control tags means I chose silence).
 */
async function prepareRoomText({ rawText, audienceTag, apiMessages, conn, settings, signal, locationKey }) {
  // The room gate (outgoing-filter.js gateRoomReply): the Pillar D semantic
  // filter, then my human's keep-between-us list swapped for "[private]".
  // Ward-private (the ward's own DM) fast-paths; every other room goes
  // through it before I say anything.
  let reply = rawText;
  if (audienceTag !== 'ward-private' && rawText) {
    const gated = await gateRoomReply({
      draftText:    rawText,
      audienceTag,
      // Bounded like every turn call; a timed-out rewrite fails CLOSED to the
      // filter's safe refusal, never through to the unfiltered draft.
      callUpstream: async (msgs) => callChat({ conn, messages: msgs, settings, signal }),
      baseMessages: apiMessages,
      privateList:  settings?.privateIdentifiers,
    });
    reply = gated.text;
    if (gated.blocked)        console.log(`[discord] outgoing filter exhausted budget — safe refusal sent (audience=${audienceTag})`);
    else if (gated.rewritten) console.log(`[discord] outgoing filter rewrote reply (audience=${audienceTag})`);
  }

  reply = stripLlmTimestamps(reply);
  // A [mood:…] tag changes my face and never posts (avatar piping).
  reply = takeReplyMood(reply, { surface: 'discord' });
  // A call written out as DSML markup never posts into a room (text-tool-calls.js).
  reply = stripDsmlToolCalls(reply);
  // Last-resort guard: a leading [pass]/[silence]/[later:…] is a control
  // token, never room content — strip it whatever path led here. A reply
  // that was ONLY tags means I chose silence; sending nothing is the
  // faithful delivery of that choice.
  const untagged = stripLeadingSilenceTags(reply);
  if (untagged !== reply) {
    console.log(`[discord] stripped leading control tag before delivery (audience=${audienceTag})`);
    reply = untagged;
  }
  return reply || '';
}

/** After text of mine reached a room: the desk face, and "recently, elsewhere". */
function noteSentText({ text, audienceTag, settings, locationKey, turnId = null }) {
  // A face on my human's desk says it too, when it was said to them alone.
  noteReply({ text, surface: 'discord', audienceTag, turnId });
  // Record my own words into the cross-channel buffer so "recently, elsewhere"
  // carries both sides of a Discord exchange onto my other surfaces.
  // Fire-and-forget; 'me' is trusted (not injection-guarded).
  if (settings?.hippocampusEnabled !== false && process.env.PROTO_FAMILIAR_HIPPOCAMPUS_DISABLED !== '1') {
    hippoRecord({ surface: 'discord', locationKey, speaker: 'me', audienceTag: audienceTag || 'ward-private', text }).catch(() => {});
  }
}

/**
 * What I wrote alongside a tool round goes out when that round ends, the way
 * the web chat streams it. On 2026-12-05 a whole answer written in a round
 * that also filed memories never reached my human: only the last round's text
 * was posted, and that round said nothing but that it had closed. Same
 * cleaning and room gate as a reply; the turn's record already holds the text.
 * Never throws into the turn.
 */
export async function postRoundText(gw, { content, audienceTag, apiMessages, conn, settings, channelId, locationKey, signal, turnId = null }) {
  try {
    if (typeof content !== 'string' || !content.trim()) return;
    const text = await prepareRoomText({ rawText: content, audienceTag, apiMessages, conn, settings, signal, locationKey });
    if (!text) return;
    await sendChannelMessage(gw.config.token, channelId, text);
    noteSentText({ text, audienceTag, settings, locationKey, turnId });
  } catch (err) {
    console.warn(`[discord] couldn't post the text from a tool round in ${locationKey}:`, err?.message ?? err);
  }
}

async function deliverReply(gw, { rawReply, audienceTag, apiMessages, conn, settings, channelId, session, locationKey, regLoc, priorMessages = [], signal, turnId = null }) {
  const reply = await prepareRoomText({ rawText: rawReply, audienceTag, apiMessages, conn, settings, signal, locationKey });
  if (!reply) {
    console.log(`[discord] reply was only control tags — nothing sent to ${locationKey}`);
    return;
  }
  await sendChannelMessage(gw.config.token, channelId, reply);
  noteSentText({ text: reply, audienceTag, settings, locationKey, turnId });

  // Persist the turn. Sessions land in logs/ exactly like web sessions
  // and stay listable by the ward in the UI — no hidden conversations.
  const now = new Date().toISOString();
  session.messages = [
    ...(session.messages ?? []),
    ...priorMessages,
    { id: randomUUID(), role: 'assistant', content: reply, timestamp: now, ...(turnId ? { turnId } : {}) },
  ];
  await noteDelivered(gw, { conn, audienceTag, session, locationKey, regLoc, at: now });
  return reply;
}

// My words are out: save the conversation, count the turn, use its rate slot.
async function noteDelivered(gw, { conn, audienceTag, session, locationKey, regLoc, at: now = new Date().toISOString() }) {
  session.provider    = conn.provider;
  session.model       = conn.model;
  session.audienceTag = audienceTag;
  session.updatedAt   = now;
  await writeSessionLog(session);
  await touchLocation(locationKey, session.sessionId);

  // V5: consume one rate-limit slot after successful delivery. Hydrate the
  // bucket state first — a revisit can reach here (after a restart, armed on
  // READY) before any inbound message has loaded it, and saving an unloaded
  // {} would clobber the persisted buckets. loadRateLimits is idempotent.
  if (regLoc?.rateLimit?.perHour) {
    await loadRateLimits();
    consumeRateSlot(locationKey);
    saveRateLimits().catch(() => {});
  }

  gw.status.turns += 1;
  gw.status.lastTurnAt = session.updatedAt;
}

/**
 * Relay a message the Familiar composed into a Discord channel or to a
 * villager's DM. This is the V6 relay_message delivery half — cerebellum
 * owns the target resolution + ward mirror + the restricted-memory gate;
 * this function only knows Discord.
 *
 * Provide exactly one of:
 *   - channelId       — send straight to that channel (guild room or known DM).
 *   - recipientUserId — open/create a DM with that Discord user, then send.
 *
 * Reads the bot token from Settings (so it works whether or not the
 * gateway's WebSocket is currently up — delivery is a plain REST call).
 * Never throws: returns { ok: false, error } on any failure so the tool
 * path stays clean.
 */
// A relay is recorded where it landed (0.14.160): the message goes into the
// recipient's own conversation as my line, so when they answer, my turn there
// sees what I sent, and a line goes to logs/relays.jsonl. It used to leave no
// trace I could read back. Only for callers that ask (`record`): the pushes to
// my human's own DM are already in our conversation. Queued behind any turn in
// that room (same per-location order as a reply), not awaited, never fatal: the
// message already went out.
export function relayLocationKey({ channelId, isDm, registry }) {
  const id = String(channelId ?? '');
  if (!id) return null;
  const loc = (registry?.locations ?? []).find(l => channelIdOf(l?.key) === id);
  if (loc) return { key: loc.key, label: loc.label ?? null, kind: /^discord:dm:/.test(loc.key) ? 'private' : 'group' };
  return isDm ? { key: `discord:dm:${id}`, label: null, kind: 'private' } : null;
}

async function recordRelay({ channelId, isDm, message, label, registry }) {
  const where = relayLocationKey({ channelId, isDm, registry });
  const at = new Date().toISOString();
  let sessionId = null;
  if (where) {
    const roomLabel = where.label ?? label ?? (where.kind === 'group' ? `Discord channel ${channelId}` : 'Discord DM');
    const session = await sessionForLocation(where.key, roomLabel, where.kind);
    session.messages = [...(session.messages ?? []), { id: randomUUID(), role: 'assistant', content: message, timestamp: at, relayed: true }];
    session.updatedAt = at;
    await writeSessionLog(session);
    await touchLocation(where.key, session.sessionId);
    sessionId = session.sessionId;
  }
  await appendRelayLine({ at, to: label ?? null, channelId: String(channelId), locationKey: where?.key ?? null, sessionId, text: message });
  return { sessionId, locationKey: where?.key ?? null };
}

// `mention` ({ id, name }) opens a room message by addressing one person: Discord
// gets the ping, my own record gets the name.
export async function relayToDiscord({ channelId, recipientUserId, message, registry = null, record = null, mention = null } = {}) {
  try {
    if (!message || typeof message !== 'string' || !message.trim()) {
      return { ok: false, error: 'no message to relay' };
    }
    // I don't open a DM with an account my human blocked (blocklist.js).
    if (recipientUserId && isBlockedAccount(registry ?? await getRegistry(), { platform: 'discord', id: String(recipientUserId) })) {
      return { ok: false, error: "that account is on my human's block list, so I don't message it" };
    }
    const settings = readSettingsSync();
    const token = typeof settings?.discordBotToken === 'string' ? settings.discordBotToken.trim() : '';
    if (!token) return { ok: false, error: 'Discord is not configured (no bot token)' };
    if (settings?.discordEnabled === false) return { ok: false, error: 'Discord is turned off in Settings' };

    let targetChannel = channelId ?? null;
    if (!targetChannel && recipientUserId) {
      const dm = await discordRest(token, '/users/@me/channels', {
        method: 'POST',
        body: { recipient_id: String(recipientUserId) },
      });
      targetChannel = dm?.id ?? null;
    }
    if (!targetChannel) return { ok: false, error: 'could not resolve a Discord channel for the target' };

    await sendChannelMessage(token, targetChannel, mention?.id ? `<@${mention.id}> ${message}` : message);
    const said = mention?.name ? `@${mention.name} ${message}` : message;
    const isWard = recipientUserId && String(recipientUserId) === String(settings?.discordWardUserId ?? '');
    if (record && !isWard) {
      const reg = registry ?? await getRegistry().catch(() => null);
      const recorded = enqueueTurn(
        relayLocationKey({ channelId: targetChannel, isDm: !channelId, registry: reg })?.key ?? `relay:${targetChannel}`,
        () => recordRelay({ channelId: targetChannel, isDm: !channelId, message: said, label: record.label ?? null, registry: reg }),
      );
      recorded.catch(err => console.error('[discord] recording a relay failed (it was sent):', err?.message ?? err));
      if (record.wait) await recorded.catch(() => {});
    }
    return { ok: true, channelId: targetChannel, recorded: !!record && !isWard };
  } catch (err) {
    return { ok: false, error: err?.message ?? String(err) };
  }
}

// ── Turn handler ──────────────────────────────────────────────────

// Serialize turns per location so concurrent messages can't interleave
// session-log writes. Every link runs under a deadline (see "Turn deadlines"):
// `fn` receives `turn = { signal, abandoned }` — the signal aborts at
// `deadlineMs` (thread it into every provider call), and if `fn` STILL hasn't
// settled `graceMs` later the link is released anyway with `turn.abandoned`
// set, so one wedged turn can never hold every later message in this room
// hostage. The abandoned turn keeps running in the background; it checks
// `turn.abandoned` before it delivers anything, so a late answer never lands
// out of order. Exported for tests (deadline/grace are injectable there).
const turnChains = new Map();

export function enqueueTurn(locationKey, fn, { deadlineMs = DISCORD_TURN_TIMEOUT_MS, graceMs = TURN_RELEASE_GRACE_MS } = {}) {
  const prev = turnChains.get(locationKey) ?? Promise.resolve();
  const run = () => runTurnWithDeadline(locationKey, fn, { deadlineMs, graceMs });
  const next = prev.then(run, run);
  // The stored link swallows rejections — the caller of enqueueTurn gets
  // the real `next` and handles the error; the chain must never become
  // an unhandled rejection.
  const stored = next.catch(() => {}).then(() => {
    if (turnChains.get(locationKey) === stored) turnChains.delete(locationKey);
  });
  turnChains.set(locationKey, stored);
  return next;
}

function runTurnWithDeadline(locationKey, fn, { deadlineMs, graceMs }) {
  const ac = new AbortController();
  // deadlineAt lets the tool loop close in words before the abort (0.14.156).
  const turn = { signal: ac.signal, abandoned: false, deadlineAt: Date.now() + deadlineMs };
  let deadlineTimer = null;
  let releaseTimer = null;
  const work = Promise.resolve().then(() => fn(turn));
  const release = new Promise((resolve) => {
    deadlineTimer = setTimeout(() => {
      console.warn(`[discord] turn in ${locationKey} hit its ${Math.round(deadlineMs / 1000)}s deadline — aborting its provider calls`);
      ac.abort(new DOMException(`Discord turn exceeded its ${Math.round(deadlineMs / 1000)}s deadline`, 'TimeoutError'));
      releaseTimer = setTimeout(() => {
        turn.abandoned = true;
        gw.status.failures += 1;
        gw.status.lastError = `a turn in ${locationKey} hung past its deadline and was abandoned`;
        console.error(`[discord] turn in ${locationKey} still hadn't finished ${Math.round(graceMs / 1000)}s after its deadline — abandoning it and releasing the queue so later messages here are read`);
        // The turn's own "say why" hook (handleTurn sets it on my human's direct
        // turns) — abandoning must not mean silence. Best-effort, never blocks.
        if (typeof turn.onAbandon === 'function') {
          Promise.resolve().then(() => turn.onAbandon())
            .catch(err => console.error(`[discord] abandoned-turn note failed in ${locationKey}:`, err?.message ?? err));
        }
        resolve();
      }, graceMs);
    }, deadlineMs);
  });
  // Clear BOTH timers whichever side wins — an uncleared race timer holds the
  // event loop open (the 25s test-suite hang lesson from ensureDescribed).
  return Promise.race([work, release]).finally(() => {
    clearTimeout(deadlineTimer);
    clearTimeout(releaseTimer);
  });
}

// Presence without speaking (V8 lurk, and active turns I choose to sit
// out): I take the message INTO the room's session so the conversation
// accumulates, but I send nothing and spend no LLM call. This is what
// "reading the room" means — when someone finally turns to me, I have
// what was said. Deliberately threat-neutral: observing never moves the
// ward's last-activity clock or threat tier (that stays on the reply
// path, out of the safety-critical surface).
// ── Discord image ingest (vision build spec §5, Pass 3) ───────────
// Discord CDN attachment URLs are ephemeral (signed, expiring), so image
// attachments are fetched and stored AT ARRIVAL, not at read time. Bounded
// fetch via the media proxy's own resize params (long edge 1568) — the same
// downscale bound the browser applies, without adding an image library. Who
// gets ingested: the ward always; a registered villager yes (room context,
// stamped with the room's audienceTag + origin.speaker provenance); a stranger
// never (their message text flows through the gate, but their bytes aren't
// stored). Caps: MAX_IMAGES_PER_MESSAGE per message + a per-location hourly cap.
const DISCORD_MEDIA_EDGE = 1568;
const DISCORD_IMAGE_MIMES = new Set(Object.keys(IMAGE_MIME_EXT));

function discordVisionOff() {
  if (process.env.PROTO_FAMILIAR_VISION_DISABLED === '1') return true;
  try { return readSettingsSync()?.visionEnabled === false; } catch { return false; }
}

export function clampDiscordMediaPerHour(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 20;
  return Math.max(0, Math.min(200, Math.round(v)));
}

// Does a Discord attachment look like an image we ingest? By declared mime, or
// (when Discord omits content_type) by the filename extension. Pure.
export function isDiscordImageAttachment(att) {
  const mime = String(att?.content_type || '').split(';')[0].trim();
  if (DISCORD_IMAGE_MIMES.has(mime)) return true;
  return /\.(jpe?g|png|webp|gif)$/i.test(att?.filename || '');
}

const DISCORD_VIDEO_MIMES = new Set(Object.keys(VIDEO_MIME_EXT));
// Does a Discord attachment look like a video we ingest? Declared mime, else the
// filename extension. Pure. Video is NOT resized (there's no video resizer) —
// it's fetched raw and size-capped, so only short clips ingest inline.
export function isDiscordVideoAttachment(att) {
  const mime = String(att?.content_type || '').split(';')[0].trim();
  if (DISCORD_VIDEO_MIMES.has(mime)) return true;
  return /\.(mp4|webm|mov|mkv|mpe?g|3gp)$/i.test(att?.filename || '');
}

// The download URL for a Discord image, downscaled via the media proxy's own
// resize params (long edge `edge`) when dimensions are known and exceed it.
// Falls back to the plain proxy_url/url. Pure; returns '' when there's no url.
export function discordResizeUrl(att, edge = DISCORD_MEDIA_EDGE) {
  const base = att?.proxy_url || att?.url;
  if (!base) return '';
  // A GIF is fetched RAW — Discord's media proxy flattens a resized gif to a
  // single still frame, which would throw away the animation before it ever
  // reaches me. Size is still bounded by MEDIA_MAX_BYTES at the fetch, so a
  // huge gif is skipped rather than truncated (an over-cap gif just stands in).
  const isGif = /image\/gif/i.test(att?.content_type || '') || /\.gif$/i.test(att?.filename || '');
  if (isGif) return base;
  const w = Number(att.width), h = Number(att.height);
  if (att?.proxy_url && Number.isFinite(w) && Number.isFinite(h) && Math.max(w, h) > edge) {
    try {
      const scale = edge / Math.max(w, h);
      const u = new URL(base);
      u.searchParams.set('width', String(Math.max(1, Math.round(w * scale))));
      u.searchParams.set('height', String(Math.max(1, Math.round(h * scale))));
      return u.toString();
    } catch { return base; }
  }
  return base;
}

// Per-location hourly ingest counter (in-memory; a restart resetting it is
// harmless — the cap only guards a busy room from pumping the disk).
const _discordMediaHourly = new Map();
function discordMediaHourCount(locationKey) {
  const now = Date.now();
  const arr = (_discordMediaHourly.get(locationKey) ?? []).filter(t => now - t < 3600_000);
  _discordMediaHourly.set(locationKey, arr);
  return arr.length;
}
function noteDiscordMediaIngest(locationKey) {
  const arr = _discordMediaHourly.get(locationKey) ?? [];
  arr.push(Date.now());
  _discordMediaHourly.set(locationKey, arr);
}

// Fetch one Discord image attachment, downscaled via the media proxy's resize
// params, bounded by a timeout + MEDIA_MAX_BYTES. Returns {buffer, mime} or null.
async function fetchDiscordImage(att, { timeoutMs = 8000 } = {}) {
  try {
    const url = discordResizeUrl(att);
    if (!url) return null;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let res;
    try { res = await fetch(url, { signal: ac.signal }); }
    finally { clearTimeout(timer); }
    if (!res.ok) return null;
    const mime = (res.headers.get('content-type') || att.content_type || '').split(';')[0].trim();
    if (!IMAGE_MIME_EXT[mime]) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > MEDIA_MAX_BYTES) return null;
    return { buffer: buf, mime };
  } catch { return null; }
}

// Fetch one Discord VIDEO attachment RAW (no resizer exists for video), bounded
// by a timeout + VIDEO_MAX_BYTES (the inline cap — a bigger clip is skipped, not
// truncated). Returns {buffer, mime} or null.
async function fetchDiscordVideo(att, { timeoutMs = 12000 } = {}) {
  try {
    const url = att?.url || att?.proxy_url;
    if (!url) return null;
    // Skip an over-cap clip by its declared size before spending the download.
    if (Number.isFinite(Number(att?.size)) && Number(att.size) > VIDEO_MAX_BYTES) return null;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    let res;
    try { res = await fetch(url, { signal: ac.signal }); }
    finally { clearTimeout(timer); }
    if (!res.ok) return null;
    let mime = (res.headers.get('content-type') || att.content_type || '').split(';')[0].trim();
    if (!VIDEO_MIME_EXT[mime]) {
      // Discord sometimes serves video as octet-stream — fall back to the ext.
      const m = /\.(mp4|webm|mov|mkv|mpe?g|3gp)$/i.exec(att?.filename || '');
      const byExt = { mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mkv: 'video/x-matroska', mpg: 'video/mpeg', mpeg: 'video/mpeg', '3gp': 'video/3gpp' }[(m?.[1] || '').toLowerCase()];
      if (!byExt) return null;
      mime = byExt;
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length || buf.length > VIDEO_MAX_BYTES) return null;
    return { buffer: buf, mime };
  } catch { return null; }
}

// Ingest a message's image AND video attachments at arrival (CDN urls expire).
// Returns { attachments:[{id,kind,mime}], failed:<count> }. Never throws — a
// failed fetch is a count, not an error. Images are downscaled; video is fetched
// raw and size-capped (VIDEO_MAX_BYTES → only short clips ingest inline). The
// SAME audience rule and caps apply to both.
export async function ingestDiscordMedia(msg, decision, { audienceTag, sessionId }) {
  if (discordVisionOff()) return { attachments: [], failed: 0 };
  const atts = Array.isArray(msg.attachments) ? msg.attachments : [];
  // Ward always; registered villager yes; stranger never — their pictures are
  // never fetched or stored, only counted, so I know one was there (0.14.123,
  // ward-approved; see mediaArrivalNote).
  if (!decision.isWard && !decision.villager) {
    const images = atts.filter(isDiscordImageAttachment).length;
    const videos = atts.filter(a => !isDiscordImageAttachment(a) && isDiscordVideoAttachment(a)).length;
    return { attachments: [], failed: 0, notKept: { images, videos } };
  }
  const settings = readSettingsSync() || {};
  const videoOff = process.env.PROTO_FAMILIAR_VIDEO_DISABLED === '1';
  // Images first, then video — a mixed message favours the pictures under the cap.
  const items = [
    ...atts.filter(isDiscordImageAttachment).map(a => ({ att: a, kind: 'image' })),
    ...(videoOff ? [] : atts.filter(a => !isDiscordImageAttachment(a) && isDiscordVideoAttachment(a)).map(a => ({ att: a, kind: 'video' }))),
  ];
  // Tenor/Giphy gifs aren't attachments — they arrive as gifv EMBEDS, served as
  // mp4. Ingest the mp4 as a video (motion for a video-capable model, same as an
  // uploaded animated gif); when video is off or the embed only has a poster,
  // take the still thumbnail as an image. A pseudo-attachment ({url,filename})
  // rides the same fetchers as a real attachment.
  if (!gifEmbedsDisabled(settings)) {
    // parseGifEmbeds reads external embed data — keep a malformed embed from
    // throwing out of an ingest the caller treats as never-throwing.
    try {
      for (const g of parseGifEmbeds(msg)) {
        const label = labelFromGifPage(g.page);
        if (!videoOff && g.videoUrl) {
          items.push({ att: { url: g.videoUrl, width: g.width, height: g.height, filename: mediaFilename(g.videoUrl, 'gif.mp4') }, kind: 'video', label });
        } else if (g.imageUrl) {
          items.push({ att: { url: g.imageUrl, width: g.width, height: g.height, filename: mediaFilename(g.imageUrl, 'gif.png') }, kind: 'image', label });
        }
      }
    } catch (err) {
      console.error('[discord] gif-embed parse failed:', err?.message ?? err);
    }
  }
  if (!items.length) return { attachments: [], failed: 0 };
  const cap = clampDiscordMediaPerHour(settings.discordMediaPerHour);
  const out = [];
  let failed = 0;
  for (const { att: a, kind, label } of items.slice(0, MAX_IMAGES_PER_MESSAGE)) {
    if (discordMediaHourCount(decision.locationKey) >= cap) break;
    // Per-item fail-soft: a fetch OR a store failure (the fetchers return null,
    // but saveAsset does real disk I/O and CAN throw on a full/broken disk) is a
    // `failed` count, never a throw — this is what makes the "Never throws"
    // contract above true and keeps a bad save off the chat turn (vision §3: no
    // image path may 500 a turn; it degrades to the "[image failed to load]" note).
    try {
      const got = kind === 'video' ? await fetchDiscordVideo(a) : await fetchDiscordImage(a);
      if (!got) { failed++; continue; }
      const meta = await saveAsset({
        buffer: got.buffer, mime: got.mime,
        origin: { surface: 'discord', sessionId: sessionId ?? null, speaker: decision.isWard ? null : (decision.speakerName ?? null) },
        audienceTag: audienceTag || 'ward-private',
        label: label || a.filename || '',
      });
      if (meta?.id) { out.push({ id: meta.slugs?.[0] ?? meta.id, kind: meta.kind, mime: meta.mime }); noteDiscordMediaIngest(decision.locationKey); }
      else failed++;
    } catch (err) {
      console.error('[discord] media ingest failed:', err?.message ?? err);
      failed++;
    }
  }
  return { attachments: out, failed };
}

/**
 * The note a Discord message carries for media that didn't come in: a fetch
 * that failed, and pictures/videos from someone not in the village, which the
 * app never keeps. Appended to the message's content, '' when there's nothing.
 */
export function mediaArrivalNote({ failed = 0, notKept = null } = {}) {
  const lines = [];
  if (failed > 0) lines.push('[image failed to load]');
  const images = notKept?.images ?? 0;
  const videos = notKept?.videos ?? 0;
  const n = images + videos;
  if (n > 0) {
    const what = n === 1 ? (images ? 'a picture' : 'a video')
      : images && videos ? `${n} pictures and videos`
      : `${n} ${images ? 'pictures' : 'videos'}`;
    lines.push(`[${what} from someone I don't know — the app doesn't keep those, so I can't see ${n === 1 ? 'it' : 'them'}]`);
  }
  return lines.length ? `\n${lines.join('\n')}` : '';
}

/**
 * A guild channel with no Location entry just had activity. Two jobs, both
 * fire-and-forget so a turn is never blocked:
 *   1. Remember the SERVER it belongs to — names the Locations server list
 *      and groups this channel's knock under it (best-effort, in case the
 *      GUILD_CREATE that would have named it was missed).
 *   2. Either auto-create a Location for the channel (ward opted in) or drop
 *      it in the knock list for one-click registration. An auto-created
 *      location is born at the strangers floor (`upsertLocation` default), so
 *      it grants NOTHING until the ward assigns it a circle — the same "a
 *      knock grants nothing" guarantee, just pre-listed.
 */
function noteUnregisteredGuild(gw, { locationKey, guildId, channelId }) {
  const name = guildId ? gw.guildNames.get(guildId) : undefined;
  if (guildId) recordServer({ guildId, name, platform: 'discord' }).catch(() => { /* best-effort */ });
  if (!locationKey) return;
  if (readSettingsSync()?.villageAutoRegisterLocations === true) {
    const label = `${name ? `${name} — ` : ''}channel ${channelId ?? ''}`.trim();
    upsertLocation({ key: locationKey, label }).catch(() => { /* best-effort */ });
  } else {
    recordLocationKnock({ key: locationKey, platform: 'discord', guildId, channelId }).catch(() => { /* best-effort */ });
  }
}

async function observeMessage(gw, msg, decision) {
  const registry = await getRegistry();
  const regLoc = (registry.locations ?? []).find(l => l.key === decision.locationKey);
  const label  = regLoc?.label ?? `Discord channel ${msg.channel_id}`;

  if (decision.kind === 'guild' && !regLoc) {
    noteUnregisteredGuild(gw, { locationKey: decision.locationKey, guildId: msg.guild_id, channelId: msg.channel_id });
  }

  const session = await sessionForLocation(decision.locationKey, label, 'group');
  if (decision.villager) noteInRoom({ locationKey: decision.locationKey, villagerId: decision.villager.id });
  if (!decision.isWard && decision.speakerName) {
    session.participants = mergeParticipant(session.participants, {
      id: decision.villager?.id ?? null,
      name: decision.speakerName,
    });
  }
  const audienceTag = audienceTagFor(audienceInputFor(decision, session.participants), registry);
  // Resolve mention tokens here too so what I read back later is legible;
  // non-ward text passes the injection guard (see inboundContent).
  const content = inboundContent(msg, {
    botUserId: gw.botUserId,
    charName: readSettingsSync()?.charName, villagers: registry.villagers,
    isWard: decision.isWard, speakerName: decision.speakerName, blocked: blockedIds(registry),
  });
  // Ingest image attachments at arrival (§5) — observing counts too, so when
  // someone finally turns to me I can see what the room was looking at. A
  // failed fetch degrades to a visible note, never blocks.
  const obsMedia = await ingestDiscordMedia(msg, decision, { audienceTag, sessionId: session.sessionId });
  const obsAttachments = obsMedia.attachments;
  const failNote = mediaArrivalNote(obsMedia);
  const wardName = (readSettingsSync()?.userName || '').trim() || 'my human';
  const userContent = attributeUserContent({
    isWard: decision.isWard, kind: decision.kind, speakerName: decision.speakerName, wardName, content,
  }) + failNote;
  // Same structured signals as a spoken turn, so a lurked-then-active room
  // can still see whose exchange a later untagged line continues.
  const turnSpeaker = nameForUser(msg.author, registry.villagers) ?? decision.speakerName ?? null;
  const msgTargets  = directedAtOthers(msg, { botUserId: gw.botUserId, villagers: registry.villagers, blocked: blockedIds(registry) });
  const msgNamedMe  = messageNamesBot(msg, gw.botUserId);
  // authorId: the speaker's Discord id, so a later block can hide this line
  // (withoutBlockedLines). It is never rendered into a prompt.
  session.messages = [
    ...(session.messages ?? []),
    { id: randomUUID(), role: 'user', content: userContent, timestamp: new Date().toISOString(), speaker: turnSpeaker, authorId: msg.author?.id ?? null, targets: msgTargets, namedMe: msgNamedMe, ...(obsAttachments.length ? { attachments: obsAttachments } : {}) },
  ];
  session.audienceTag = audienceTag;
  session.updatedAt   = new Date().toISOString();
  await writeSessionLog(session);
  await touchLocation(decision.locationKey, session.sessionId);
  gw.status.observed = (gw.status.observed ?? 0) + 1;
}

// `turn` is enqueueTurn's deadline handle ({ signal, abandoned }); null when a
// caller runs a turn outside the queue (tests), which leaves only the per-call bound.
// The turn's recorder settles however the turn ends: a turn abandoned after its
// tools ran keeps a cut-off note beside them (turn-record.js).
/**
 * Roll a Discord room's conversation over when it's outgrown the model (pass
 * 3b, Part D): my line (in my human's own room, written in my voice; in a
 * shared room the plain default), the rollover note, then the room's next
 * conversation, opening with my handoff. Posts the line. Returns true when the
 * message should be answered again in the fresh conversation (no tool ran yet
 * and it was addressed to me), false otherwise.
 */
async function rollOverDiscordTurn(gw, { msg, decision, session, rec, conn, audienceTag, label, bindKey, apiMessages }) {
  const kind = decision.kind === 'guild' ? 'group' : 'private';
  const ro = await rollOverConversation({
    oldSessionId: session.sessionId, rec, model: conn?.model, provider: conn?.provider,
    wardOwn: audienceTag === 'ward-private',
    sizeTokens: approxTokens(apiMessages), messageCount: session.messages?.length ?? null,
    startNext: async () => {
      const fresh = await withLock('discord:session-map', async () => {
        const map = await readMap();
        const entry = bindKey ? await getSessionBinding(bindKey) : map[decision.locationKey];
        return rotateLocationLocked({ map, entry, locationKey: decision.locationKey, locationLabel: label, kind, bindKey, reason: 'rollover' });
      });
      return fresh ? { ok: true, session: fresh, handoff: 'pending' } : { ok: false, error: "the new conversation's log wouldn't write" };
    },
  });
  const line = stripLlmTimestamps(ro.line);
  const say = (text) => sendChannelMessage(gw.config.token, msg.channel_id, text).catch(() => {});
  if (!ro.ok) { await say(`${line}

${ro.text}`); return false; }
  if (ro.toolsRan) {
    await say(`${line}

(The tools I'd started this turn did run. Say "go on" and I'll pick it up from my note.)`);
    return false;
  }
  await say(line);
  return !decision.ambient;
}

async function handleTurn(gw, msg, decision, turn = null) {
  const recHolder = { rec: null, lateLook: null };
  try { return await answerTurn(gw, msg, decision, turn, recHolder); }
  finally {
    await recHolder.rec?.settle();
    // Started after the turn is done, so the late look can't run beside it.
    if (recHolder.lateLook) startLateLook(recHolder.lateLook);
  }
}

// The vision step of a Discord turn (§3), shared by a live turn and a revisit:
// the same seam as the web path, applied once to the assembled array so it rides
// every tool round. Gated turn → the room's visible-audience set (fail-closed);
// ward → no gate. A blind connection (text-only, or z.ai-coding describe-only)
// gets the shared images described first, bounded and timed, so their stand-ins
// say what I saw on THIS turn; `pending` lists the ones still being looked at.
// Never throws into the reply path.
async function discordTurnVision(apiMessages, { conn, settings, audienceTag, audienceVisible, visionCapable = null }) {
  const out = { messages: apiMessages, visionCapable: false, pending: [] };
  if (discordVisionOff()) return out;
  try {
    out.visionCapable = typeof visionCapable === 'boolean' ? visionCapable : await resolveVisionCapable(conn, settings);
    if (!out.visionCapable) {
      const d = await ensureDescribed(apiMessages, settings);
      if (d.described) console.log(`[discord] described ${d.described} image(s) before the turn`);
      out.pending = d.pending ?? [];
    }
    const mat = await materializeAttachments(apiMessages, {
      connection: conn, settings,
      visibleAudiences: audienceTag === 'ward-private' ? null : audienceVisible,
    });
    out.messages = mat.messages;
    if (mat.imagesLive || mat.imagesStoodIn) console.log(`[discord] vision: ${mat.imagesLive} live + ${mat.imagesStoodIn} stand-in image(s) (audience=${audienceTag})`);
    // Anything still undescribed (over the sync cap) gets a background look.
    for (const id of (mat.stoodInUndescribed ?? [])) {
      describeAsset(id, settings).catch(() => {});
    }
  } catch (err) {
    console.error('[discord] vision materialize failed (passing through):', err?.message ?? err);
  }
  return out;
}

// Whether this turn's connection sees, worked out before the prompt is
// assembled (the tool plan needs it: view_image). Never throws.
async function discordVisionCapable(conn, settings) {
  if (discordVisionOff()) return false;
  try { return await resolveVisionCapable(conn, settings); }
  catch (err) { console.warn('[discord] vision capability check failed (treating this turn as blind):', err?.message ?? err); return false; }
}

// When I last started answering in each room — a late look is only worth it
// when I haven't answered there since (that turn already saw the picture).
const _lastAnsweredAt = new Map();

// Wait for the pictures a turn answered while still looking; when they land in
// time and I haven't answered in that room since, queue the room's late look.
function startLateLook({ pending, locationKey, turnAt }) {
  watchLateLook({
    pending, turnAt, where: locationKey,
    queue: async (assetIds) => {
      if ((_lastAnsweredAt.get(locationKey) ?? 0) > turnAt) return;
      await queueLateLookRevisit(locationKey, assetIds);
    },
  }).catch(() => {});
}

// A late look rides the revisit queue: a real turn in the room supersedes it,
// and it can't re-defer ([later:] reads as a pass).
async function queueLateLookRevisit(locationKey, assetIds) {
  const list = await readRevisits();
  await writeRevisits([...list, {
    id: randomUUID(), locationKey, dueAt: Date.now(), deferCount: REVISIT_MAX_DEFER,
    queuedAt: new Date().toISOString(), reason: 'late-look', assetIds,
  }]);
  armRevisitTimer().catch(() => {});
}

async function answerTurn(gw, msg, decision, turn, recHolder) {
  const turnSignal = turn?.signal;
  const turnAt = Date.now();
  _lastAnsweredAt.set(decision.locationKey, turnAt);
  const settings = readSettingsSync();
  const registry = await getRegistry();
  await loadRateLimits();

  // My human addressing me here is genuine engagement — the escalation VETO for
  // pending check-ins, the same as a web/voice reply (ward decision: display
  // never acks a triage item; only actually replying does). This is the Discord
  // reply-ack the /api/chat seam couldn't cover (Discord text has its own turn
  // path). WARD messages only — a villager's message must never settle my
  // human's check-ins. Fire-and-forget; never blocks or throws into the turn.
  if (decision.isWard) {
    acknowledgePendingByKind('triage').catch(err =>
      console.error('[discord] triage stand-down on ward reply failed:', err?.message ?? err));
  }

  // V5: per-location connection routing. Use the location's designated
  // connection if one is configured and valid; fall back to primary.
  const regLoc = (registry.locations ?? []).find(l => l.key === decision.locationKey);
  const locConnId = regLoc?.connectionId;
  const primaryConn = primaryConnectionFrom(settings);
  // A room's own connection whose model the provider retired is passed over
  // for the main one (models-gone.js, 0.14.164); the turn below also switches
  // the moment it meets one.
  let conn = usableConnection((locConnId
    ? (settings.connections ?? []).find(c => c?.id === locConnId && connectionReady(c))
    : null) ?? primaryConn, primaryConn);

  if (!connectionReady(conn)) {
    gw.status.lastError = 'no connection configured — cannot reply';
    console.warn('[discord] inbound message but no connection configured; staying silent');
    return;
  }

  // V5: rate-limit enforcement. When exhausted, stay quiet and tell my human
  // ONCE per rate-limit window (keyed on the window's reset time, seen or not:
  // their page acknowledges each notice as it shows it, so an unseen-only
  // check sent one per blocked message, 0.14.157).
  if (regLoc?.rateLimit?.perHour) {
    const rl = checkRateLimit(decision.locationKey, regLoc.rateLimit.perHour);
    if (!rl.ok) {
      const resetMins = Math.ceil((rl.resetAt - Date.now()) / 60_000);
      console.log(`[discord] rate limit hit for ${decision.locationKey} — silent until ${new Date(rl.resetAt).toISOString()}`);
      enqueueOutbox({
        kind: 'rate-limit',
        originId: rateLimitNoticeOrigin(decision.locationKey, rl.resetAt),
        onceForOrigin: true,
        title: `Rate limit reached in ${regLoc.label ?? decision.locationKey}`,
        body: `I've reached the hourly message limit for this location (${regLoc.rateLimit.perHour}/hr). I'll stay quiet there until the window resets in about ${resetMins} minute${resetMins === 1 ? '' : 's'}.`,
      }).catch(() => {});
      return;
    }
  }

  // Resolve <@id> mention tokens to @Name BEFORE truncation so the room
  // stays legible to me — I can tell who each message is aimed at instead
  // of seeing raw snowflakes. (registry resolved at the top of handleTurn.)
  // Non-ward text passes the injection guard; my human's words stay raw —
  // threat scoring below must read exactly what they said (inboundContent).
  const content  = inboundContent(msg, {
    botUserId: gw.botUserId,
    charName: settings?.charName, villagers: registry.villagers,
    isWard: decision.isWard, speakerName: decision.speakerName, blocked: blockedIds(registry),
  });
  const nowIso   = new Date().toISOString();

  // Villager consent self-service: `!consent` in a villager's own DM is a
  // CODE surface, not a chat turn — a consent menu must be exact, so no
  // LLM is consulted and no session turn is recorded. (In the ward's DM
  // the same command just points at the Village UI, where they already
  // hold the full controls.)
  if (isConsentCommand(msg.content)) {
    if (decision.kind === 'villager-dm') {
      await handleConsentCommand(gw, { msg, decision });
      return;
    }
    if (decision.kind === 'ward-dm') {
      await sendChannelMessage(gw.config.token, msg.channel_id,
        '`!consent` is the villagers\' menu about themselves. For your own controls here: `!new` to start a fresh conversation, `!queue` to review what I\'m holding for your OK, `!connection` to pick where I run. Your full settings live in the web app\'s Village and Connections panels.').catch(() => {});
      return;
    }
    // In a guild room: ignore quietly (personal data never renders in a room).
  }

  // Ward speech counts as ward activity wherever it happens — the
  // silence-triage clock and the threat detector follow my human, not
  // a particular window. Villager speech must never move either.
  if (decision.isWard) {
    recordUserActivity().catch(err =>
      console.error('[discord] recordUserActivity failed:', err?.message ?? err));
    try {
      const { level, signals } = scoreThreatMessage(content, { settings: readSettingsSync() || {} });
      if (level !== 0) {
        console.log(`[discord] threat scored ${level >= 0 ? '+' : ''}${level} on ward message`);
        recordThreat({ delta: level, source: 'discord', signals })
          .catch(err => console.error('[discord] recordThreat failed:', err?.message ?? err));
      }
    } catch (err) {
      console.error('[discord] threat scoring failed:', err?.message ?? err);
    }
  }

  // Session: load-or-rotate, accumulate the speaker, derive the label.
  // (regLoc already resolved at the top of handleTurn for V5 routing)
  const label  = regLoc?.label
    ?? (decision.kind === 'guild' ? `Discord channel ${msg.channel_id}` : `Discord DM`);

  // Unregistered guild channel: remember its server (names the list, groups
  // the knock) and either auto-register it or drop a knock — see the helper.
  // Fire-and-forget; registration/auto-registration grants nothing.
  if (decision.kind === 'guild' && !regLoc) {
    noteUnregisteredGuild(gw, { locationKey: decision.locationKey, guildId: msg.guild_id, channelId: msg.channel_id });
  }
  // The ward's DM shares the ward-private session with their web chat (auto-unify);
  // villager DMs and guild rooms keep their own per-location session.
  const bindKey = (decision.kind === 'ward-dm' && sessionUnifyEnabled()) ? WARD_PRIVATE_KEY : null;
  const session = await sessionForLocation(decision.locationKey, label, decision.kind === 'guild' ? 'group' : 'private', { bindKey });
  // Just rotated after a long gap: my note about the last conversation is
  // being written; wait a little so this reply has it (pass 3).
  await awaitRotationNote(session);
  // A real incoming message supersedes any pending revisit for this location.
  cancelRevisitsForLocation(decision.locationKey).catch(() => {});
  if (decision.villager && decision.kind === 'guild') noteInRoom({ locationKey: decision.locationKey, villagerId: decision.villager.id });
  if (!decision.isWard && decision.speakerName) {
    session.participants = mergeParticipant(session.participants, {
      id: decision.villager?.id ?? null,
      name: decision.speakerName,
    });
  }

  // Audience re-resolved per turn from ACCUMULATED participants — a
  // stranger who spoke earlier in this session still tightens the gate
  // now ("readable, not just active"). Ward-private stays null. The tag
  // is the LOWEST permission level among everyone present; it's stamped on
  // the session so the memorization sweep can route ward-private content
  // into Phylactery while quarantining shared-room content to the tome.
  const audienceInput = audienceInputFor(decision, session.participants);
  const { audienceGrants, audienceTag, audienceVisible, audienceTopics } = resolveLocationGate(audienceInput, registry);

  // liveTurn on the ward's OWN turns (DM or a guild they're speaking in), so the
  // Familiar reconciles ward state (consume a session handoff, demote a vanished
  // standing value) and — in a ward-PRIVATE turn only, via enrich's own `!gated`
  // guards — surfaces the ward-private proactive/continuity blocks (deferred
  // intents, "what I said when I knocked", the today+yesterday cross-check, the
  // calendar cue, spine sync). This is the same continuity the web chat has always
  // had; a unified ward session shouldn't go shallower just because my human
  // switched to Discord. Never true on a villager/ambient turn — those must never
  // move the ward's continuity state. Reconciliation writes are idempotent + file
  // writes are serialized (thalamus withLock), so it can't collide with a
  // simultaneous web turn on the same unified session.
  // lastUserMessageAt stays null: Discord doesn't track the web client's gap
  // clock, so idle-mode bookmark surfacing (which needs it) stays a web feature.
  // Hippocampus (Stage 3): pass THIS location as the exclude-key (its own recent
  // lines are already in the live history) + the enable gate (settings + env).
  const hippoOn = settings?.hippocampusEnabled !== false && process.env.PROTO_FAMILIAR_HIPPOCAMPUS_DISABLED !== '1';
  const enriched = await enrich(content, { audience: audienceGrants, audiences: audienceVisible, topicGrants: audienceTopics, liveTurn: decision.isWard, recentKey: decision.locationKey, recentEnabled: hippoOn, wardSpeaking: decision.isWard })
    .catch(err => {
      console.error('[discord] enrich failed (degrading to bare turn):', err?.message ?? err);
      return { static: '', dynamic: '' };
    });

  // Record my human's / the villager's inbound line into the cross-channel buffer
  // (fire-and-forget; never blocks the turn). A villager's text is injection-guarded
  // inside recordEvent; the ward's own words are kept verbatim.
  if (hippoOn && content && content.trim()) {
    const speaker = decision.isWard ? 'my human' : (decision.villager?.name || decision.speakerName || 'someone');
    hippoRecord({ surface: 'discord', locationKey: decision.locationKey, speaker, audienceTag: audienceTag || 'ward-private', text: content, isWard: decision.isWard }).catch(() => {});
  }

  // [Village] presence — the people in play this turn get their pronouns and
  // distinguishing facts in front of me now (see server.js /api/chat). Here the
  // room's accumulated participants are the high-confidence "who's here" signal;
  // the inbound text adds anyone named. privateNotes stay ward-only via the gate.
  if (villagePresenceOn(settings)) {
    try {
      const vBlock = buildVillagePresenceBlock({
        registry,
        text: content,
        participants: session.participants,
        wardPrivate: audienceTag === 'ward-private',
        wardName: settings?.userName || '',
      });
      if (vBlock) enriched.dynamic = (enriched.dynamic || '') + (enriched.dynamic ? '\n\n' : '') + vBlock;
    } catch { /* non-critical — a Village read never blocks the turn */ }
  }

  // Villager proactive context — in a 1:1 DM with a villager whose category
  // grants proactiveContext, I walk in knowing what I last said to them, so a
  // reply days later lands as an answer. v1 = DMs only (a group room has no
  // single focal person); gated by the grant; empty otherwise.
  {
    const vc = await buildVillagerContextBlock({
      focalVillager: decision.kind === 'villager-dm' ? decision.villager : null,
      grants: audienceGrants,
      settings,
      // Stage 2 memory reader, gated fail-closed: a missing audience/topic set
      // becomes [] / {} (nothing visible), never ungated. Only reaches here on a
      // villager DM, where these are the villager's own room gate.
      memoryReader: ({ villagerId }) => getMemoriesBySubject({
        villagerId, limit: 6,
        audiences: audienceVisible ?? [],
        topicGrants: audienceTopics ?? {},
      }),
    });
    if (vc) enriched.dynamic = (enriched.dynamic || '') + (enriched.dynamic ? '\n\n' : '') + vc;
  }

  // What I've been meaning to say to the person who just wrote, in a DM or a
  // room, as far as this room's own gate lets it through (held-thoughts.js).
  // It closes after the reply, once I've really said it.
  const heldThoughts = !decision.isWard && decision.villager && villagerContextOn(settings)
    ? await thoughtsFor({ villager: decision.villager, isRoom: decision.kind === 'guild', audiences: audienceVisible, topicGrants: audienceTopics, read: listVillagerTells })
    : [];
  if (heldThoughts.length) {
    enriched.dynamic = (enriched.dynamic || '') + (enriched.dynamic ? '\n\n' : '') + formatHeldThoughts(decision.villager.name, heldThoughts);
  }

  // Structured signals for who this message names — recorded on every
  // message so a later untagged line can still see the exchange it belongs
  // to (carriedExchange). One naming basis (Village name ?? Discord
  // display) so speaker and targets compare cleanly across turns.
  const turnSpeaker = nameForUser(msg.author, registry.villagers) ?? decision.speakerName ?? null;
  const msgTargets  = directedAtOthers(msg, { botUserId: gw.botUserId, villagers: registry.villagers, blocked: blockedIds(registry) });
  const msgNamedMe  = messageNamesBot(msg, gw.botUserId);

  // On an ambient turn, whom is this exchange actually between? If this
  // line named others, that's it; if it named no one, I carry forward the
  // thread other people already established (so their untagged follow-ups
  // don't read as openings for me). Not silence-by-default — I weigh it.
  const directedAt = decision.ambient
    ? (msgTargets.length
        ? msgTargets
        : carriedExchange(withoutBlockedLines(session.messages, registry), { currentSpeaker: turnSpeaker }))
    : [];

  const preamble = presenceBlock({
    kind: decision.kind,
    locationLabel: label,
    speakerName: decision.speakerName,
    participants: session.participants,
    settings,
    ambient: !!decision.ambient,
    ambientStrategy: decision.activeStrategy ?? DEFAULT_ACTIVE_STRATEGY,
    directedAt,
    // Pass 1: ambient turns offer the [later:…] defer, so they carry the
    // wait-streak fact line ('' when the experiment is off).
    waitStreakLine: decision.ambient ? buildWaitStreakLine({ settings }) : '',
  });

  const availability = await availabilityBlockFor(decision, audienceGrants);
  // The ward's four core prompts (System/Character/User/Post-History) make the
  // Familiar itself — assembled by the browser on the web, but Discord has no
  // browser, so they were absent entirely (the "doesn't see the user prompt on
  // Discord" bug). Fold them in here from settings: the core segment sits with
  // the identity (static → persona), the post-history prompt trails the turn.
  const coreSeg = coreSystemSegment(settings);
  // Keyword-lore (tomes): matched server-side (the browser isn't here), injected
  // by slot. lead (sys_top + before_char) sits ABOVE the identity; tail
  // (after_char + sys_bottom) BELOW the system block; at-depth rides near the
  // turn (added to apiMessages below). session.messages here is prior history —
  // the current message (`content`) is scanned as the live input, not yet in it.
  const lore = await activeDiscordLore({
    content, session, settings, locationKey: decision.locationKey, registry,
    topicGrants: audienceTag === 'ward-private' ? null : (audienceTopics ?? {}),
    audiences: audienceVisible ?? [],
  });
  // ── This turn's tools, planned before the prompt is assembled ──────────
  // Discord clearance-gated tools (discord-tools-build-spec). The Familiar's
  // tools this turn follow the SPEAKER: ward alone → full web-chat parity; a
  // villager → the universal relay + their grant-authorised subset; a stranger →
  // none. Off via PROTO_FAMILIAR_DISCORD_TOOLS_DISABLED=1 or the Settings toggle;
  // default on. No tools → the plain single call, exactly as before.
  // Context-sensitive surfacing + the provider-safe tool ceiling apply to a
  // WARD turn exactly like the web turn; villager turns carry a small
  // allowlisted set and only get the ceiling guard. With tools at depth (cache-
  // stable prompts, pass 2) a ward turn's `tools` is a fixed list and what it
  // surfaces rides the per-turn section, called through use_tool. Whether this
  // turn's connection sees (gates view_image) is worked out here and handed to
  // the vision step below.
  const visionCapableTurn = await discordVisionCapable(conn, settings);
  const toolsOn = process.env.PROTO_FAMILIAR_DISCORD_TOOLS_DISABLED !== '1'
    && settings.discordToolsEnabled !== false;
  const isVillager = !decision.isWard && !!decision.villager;
  // My butler comes along in my human's own DM, where nobody else reads (src/butler/).
  const justUs = !!decision.isWard && audienceTag === 'ward-private';
  let surfacedModules = null;   // Set when a ward turn narrowed; drives request_tools recovery
  let toolPlan = { mode: 'direct', tools: [], depth: [], depthBlock: '', allowed: null, fixedNames: null };
  if (toolsOn) {
    const fullDiscord = composeDiscordTools({ isWard: !!decision.isWard, isVillager, grants: audienceGrants ?? {}, settings, visionCapable: visionCapableTurn, butler: justUs });
    let surfacedTools = null;
    let freshTriggers = null;
    if (decision.isWard && shouldSurface({ settings, fullCount: fullDiscord.length })) {
      const prevAssistant = [...(session.messages ?? [])].reverse()
        .find(m => m?.role === 'assistant' && typeof m.content === 'string')?.content ?? '';
      const turnText = `${content ?? ''}\n${prevAssistant}`;
      const villagerNames = villageNames(registry);
      const selArgs = { turnText, dynamicBlock: enriched.dynamic ?? '', villagerNames };
      surfacedModules = selectModules({ ...selArgs, sticky: stickyModulesFor(session.sessionId) });
      // This turn's fresh triggers win over stale sticky if the union overflows
      // the ceiling (web parity) — a browse-y message keeps the browser module.
      freshTriggers = selectModules(selArgs);
      surfacedTools = composeDiscordTools({ isWard: true, isVillager: false, grants: audienceGrants ?? {}, settings, visionCapable: visionCapableTurn, butler: justUs, modules: surfacedModules });
      tickSticky(session.sessionId, surfacedModules, Number(settings?.toolStickyTurns ?? 2));
    }
    toolPlan = planTurnTools({ full: fullDiscord, surfaced: surfacedTools, priority: freshTriggers, settings });
    if (surfacedModules) {
      console.log(`[discord tools] surfacing: ${surfacedModules.size ? [...surfacedModules].join(', ') : '(core only)'} — ${toolPlan.tools.length} in the list${toolPlan.mode === 'depth' ? `, ${toolPlan.depth.length} at depth` : ''} (of ${fullDiscord.length})`);
    }
  }
  const discordTools = toolPlan.tools;
  const ceiling = toolCeiling(settings);

  // Only what's the same every turn goes in the system message; presence,
  // availability, this turn's lore and the tools I reach through use_tool ride
  // in the per-turn section.
  const { systemContent, dynamic: turnDynamic } = discordPromptParts({
    staticBlock: enriched.static, coreSeg, lore, presence: preamble, availability, dynamic: enriched.dynamic,
    depthTools: toolPlan.depthBlock,
  });
  const history = buildHistoryForPrompt(session, registry);

  // Speakers are name-prefixed so a multi-party room stays legible to me
  // across turns — my human included, marked (WARD), so I never read their
  // words as my own or a villager's. A one-on-one ward DM stays raw, same
  // as the web chat (attributeUserContent gates on decision.kind).
  // Ingest this message's image attachments at arrival (§5) — stored beside
  // the content, materialized into provider image parts just before the call.
  const turnMedia = await ingestDiscordMedia(msg, decision, { audienceTag, sessionId: session.sessionId });
  const turnAttachments = turnMedia.attachments;
  const turnFailNote = mediaArrivalNote(turnMedia);
  const wardName = (settings?.userName || '').trim() || 'my human';
  const userContent = attributeUserContent({
    isWard: decision.isWard, kind: decision.kind, speakerName: decision.speakerName, wardName, content,
  }) + turnFailNote;
  const turnAttField = turnAttachments.length ? { attachments: turnAttachments } : {};

  // Persist my human's message to the session NOW, before the model call — their
  // words must never depend on the model succeeding. A thinking model that spends
  // its whole budget reasoning (GLM-5.3's always-on thinking) can throw or return
  // empty here, and the turn used to drop the very message it was answering, so
  // the next turn had no idea what was asked (the reported vanishing-message
  // loop). Written once here; the reply is appended when it lands. Every later
  // branch reuses this object and never re-adds it.
  // The turn's record goes through turn-record.js like every surface's (0.14.106):
  // this message now, each tool round as it finishes, a cut-off note if the
  // turn is abandoned. It used to keep only my reply, so a Discord turn's tool
  // rounds were never stored and history couldn't show what I'd actually run.
  const turnId = randomUUID();
  const userTurn = { id: randomUUID(), role: 'user', content: userContent, timestamp: nowIso, speaker: turnSpeaker, authorId: msg.author?.id ?? null, targets: msgTargets, namedMe: msgNamedMe, turnId, ...turnAttField };
  session.audienceTag = audienceTag;
  const rec = createTurnRecorder({
    envelope: { turnId, userMessage: userTurn, replyMessageId: randomUUID() },
    meta: { surface: 'discord', audienceTag },
    write: (msgs, { remove = [] } = {}) => {
      const drop = new Set(remove);
      const list = (session.messages ?? []).filter(x => !(x?.id && drop.has(x.id)));
      for (const m of msgs) {
        const i = list.findIndex(x => x?.id === m.id);
        if (i >= 0) list[i] = m; else list.push(m);
      }
      session.messages  = list;
      session.updatedAt = new Date().toISOString();
      return writeSessionLog(session);
    },
  });
  recHolder.rec = rec;
  await rec.begin();
  await touchLocation(decision.locationKey, session.sessionId, { bindKey });

  // Custom emotes → readable alt-text for the model. The stored userTurn keeps
  // the raw <:name:id> tokens (so the rewrite stays accurate as descriptions
  // land); only what the model reads is rewritten. Unseen emotes are described
  // SYNCHRONOUSLY here (bounded, like ensureDescribed for images) so the FIRST
  // message carrying a new emote already reads its alt-text, not a bare :name:.
  // Fail-soft: any hiccup leaves the plain :name: shorthand, never breaks the
  // turn (and describeUnseenEmotes logs why, so a silent miss is diagnosable).
  let emoteCache = {};
  if (!emotesDisabled(settings)) {
    try {
      const emotes = parseEmotes(content);
      if (emotes.length) {
        await describeUnseenEmotes(emotes, { settings, saveAsset, describeAsset });
      }
      emoteCache = await readEmoteCache();
    } catch (err) {
      console.warn('[discord] emote alt-text step failed (using bare shorthands):', err?.message ?? err);
      emoteCache = await readEmoteCache().catch(() => ({}));
    }
  }
  const emoteText = (t) => rewriteEmotes(t, emoteCache);

  const phMsg = postHistoryMessage(settings);
  // Assemble in the same order the web turn uses (server.js) so both surfaces
  // read the same shape: the conversation (history + this turn + post-history)
  // is built first, then the dynamic block is DEPTH-INJECTED so it sits just
  // above the last few turns — where it's most salient — instead of after all of
  // history (the reported Discord ordering bug). The static system block leads;
  // the [Now] anchor rides separately, re-appended last on every tool round by
  // runToolCallLoop (matching web), so "now" stays at maximum salience as tool
  // traffic grows the tail. This turn's lore rides in the per-turn section.
  const convo = [
    ...history.map(h => ({ ...h, content: emoteText(h.content) })),
    { role: 'user', content: emoteText(userContent), ...(!decision.isWard && turnSpeaker ? { speaker: turnSpeaker } : {}), ...turnAttField },
    ...(phMsg ? [phMsg] : []),
  ];
  let apiMessages = assembleTurnMessages({
    systemContent, convo, dynamic: turnDynamic, depth: resolveDynamicDepth(settings),
  });
  // [Now] anchor — ward-zone clock + weather, kept separate and appended last
  // every tool round. Discord had no anchor at all before this; the Familiar's
  // sense of "now" was one server-zone line buried in the dynamic block. Weather
  // detail is ward-private only (vague tier on any gated room, so a precise value
  // can't leak a location). Empty string when it can't be built — never blocks.
  // Which model answers this turn, and whether it changed (web parity, 0.14.85).
  // Keyed by session id alone, so a shared web/Discord conversation is one.
  const selfLine = await modelSignal({
    sessionKey: session.sessionId ?? null,
    model: conn?.model,
    firstTurn: !(session.messages ?? []).some(m => m?.role === 'assistant'),
  }).catch(() => '');
  const discordTimeAnchor = [
    buildTimeAnchorBlock({
      selfLine,
      now: Date.now(),
      lastUserMessageAt: null,  // Discord doesn't track the client-side gap clock web has
      timeZone: settings?.wardTimeZone || null,
      weatherLine: audienceTag === 'ward-private'
        ? readWeatherNowLine({ unit: settings?.weatherUnit })
        : readWeatherVagueLine(),
    }) || '',
    // What my previous turn here actually ran (web parity).
    discordLastTurnLine(session, audienceTag),
  ].filter(Boolean).join('\n\n');
  // The tool loop re-appends the anchor per round on its own; the direct
  // (non-loop) fallback calls below use this to keep [Now] last there too.
  const withAnchor = (msgs) => discordTimeAnchor ? [...msgs, { role: 'system', content: discordTimeAnchor }] : msgs;

  // Vision materialization (§3) — the same seam as the web path, applied once
  // to the assembled array so it rides every tool round. Gated turn → the
  // room's visible-audience set (fail-closed); ward → no gate. Degrades to
  // stand-ins on a blind connection; never throws into the reply path.
  // Hear before answering — the same shared call the web turn makes, for the
  // same reason, wired in the same commit. This is the RULE C cell that
  // `ensureDescribed` missed when vision shipped.
  await hearVoiceNotes(apiMessages, { rootDir: __dirname, label: 'discord' });

  const beforeVision = apiMessages;
  const vision = await discordTurnVision(apiMessages, { conn, settings, audienceTag, audienceVisible, visionCapable: visionCapableTurn });
  apiMessages = vision.messages;

  // ── Who answers when my connection can't (0.14.168, ward decision) ────────
  // The room's connection, the main one, my human's fallback order, and, for my
  // human's own message, every other one they saved. A turn stays with whichever
  // answered (chainCaller is sticky), so tool rounds that ran are never re-run,
  // and `conn` follows it: the outgoing gate and the log use the one that's up.
  const turnConn = conn;
  const connTries = [];
  const connChain = fullConnectionChain(settings, conn, {
    others: decision.isWard && !decision.ambient && anyConnectionFallback(settings),
  });
  // Live pictures were prepared for the first connection. One that can't see
  // gets the stand-ins instead, message for message; tool rounds pass through.
  const swaps = new Map();
  const messagesFor = async (c, msgs) => {
    if (c === turnConn || !vision.visionCapable) return msgs;
    if (!swaps.has(c)) {
      const v = await discordTurnVision(beforeVision, { conn: c, settings, audienceTag, audienceVisible });
      swaps.set(c, v.messages.length === apiMessages.length ? new Map(apiMessages.map((m, i) => [m, v.messages[i]])) : null);
    }
    const swap = swaps.get(c);
    return swap ? msgs.map(m => swap.get(m) ?? m) : msgs;
  };
  const walker = (tools) => chainCaller({
    chain: connChain, signal: turnSignal, worthy: (err) => replyFallbackWorthy(err, { tools }),
    onCall: (t) => {
      connTries.push(t);
      if (!t.ok) console.warn(`[discord] ${t.connection} (${t.provider}/${t.model}) didn't answer in ${decision.locationKey}: ${t.error}`);
    },
    call: async (c, run) => {
      try {
        const out = await run(c);
        noteAnswered({ connection: connectionLabel(c).connection });
        if (c !== conn) {
          console.log(`[discord] ${connectionLabel(c).connection} is answering in ${decision.locationKey} instead of ${connectionLabel(conn).connection}`);
          conn = c;
        }
        return out;
      } catch (err) {
        // A retired model: recorded, and my human told once (0.14.164).
        if (isModelGoneError(err)) {
          noteModelGone({ provider: c.provider, model: c.model, error: err?.message, where: `the Discord room "${regLoc?.label ?? decision.locationKey}"` }).catch(() => {});
        }
        throw err;
      }
    },
  });
  const viaTools = walker(true);
  const viaPlain = walker(false);
  const plainReply = (msgs) => viaPlain(async (c) => callChat({ conn: c, messages: await messagesFor(c, msgs), settings, signal: turnSignal, sessionId: session.sessionId ?? null }));
  // What my human reads when nothing came back: one connection's own reason, or
  // what each of them said when several were tried and all failed. Connection
  // names are my human's own business, so a shared room gets the plain note.
  const noReplyNote = (err) => {
    const failed = [...new Map(connTries.filter(t => !t.ok).map(t => [`${t.connection}|${t.model}`, t])).values()];
    // Nothing reached a model for my human's own message: the app says so
    // itself, with the crisis resources when concern is high (unreachable.js).
    if (err && !err.emptyReply) noteNobodyAnswered({ tries: connTries, where: 'when you wrote on Discord' });
    return err && audienceTag === 'ward-private' && failed.length > 1 && !connTries.some(t => t.ok) ? allConnectionsFailedNote(failed) : providerFailureNote(err);
  };
  // Pictures still being looked at when the wait ran out: in a room I can come
  // back to (a registered location), the room gets one more turn once they land.
  if (vision.pending.length && decision.kind === 'guild' && regLoc) {
    recHolder.lateLook = { pending: vision.pending, locationKey: decision.locationKey, turnAt };
  }

  // Ground truth for the prompt inspector: what this Discord turn actually sends
  // to the model, captured after assembly + materialization. This is the surface
  // that had no browser to verify itself — now it can be inspected like the web.
  recordOutgoingPrompt('discord', { messages: apiMessages, model: conn?.model, provider: conn?.provider });


  // If this turn hangs past even its deadline (stuck in work no signal can
  // cancel) and enqueueTurn abandons it, my human still hears why instead of
  // silence (RULE B), and the note lands as my reply in the session, so I know
  // next turn that this one never got answered.
  if (turn && decision.isWard && !decision.ambient) {
    turn.onAbandon = () => deliverReply(gw, {
      rawReply: LLM_TIMEOUT_NOTE, audienceTag, apiMessages, conn, settings,
      channelId: msg.channel_id, session, locationKey: decision.locationKey, regLoc,
    });
  }

  let rawReply;
  let overflowErr = null;   // the request was too big for the model (pass 3b rollover)
  let ranToolNames = [];   // every tool this turn ran (the promise catch reads them)
  let turnUnbackedClaim = null;   // a claim no tool backed, after the retry (claimed-actions.js)
  let turnEmptyEnd = null;        // my last message was empty after words had gone out (turn-end.js)
  let alreadySaid = '';           // …and those words were my whole answer
  let roundsThisTurn = [];        // what I wrote beside my tool calls, for the check after the reply
  if (discordTools.length) {
    // The result gate rides in toolCtx: a non-ward turn is wardPrivate:false and
    // carries the room's visible-audience set, so audience-scoped reads (recall)
    // return only what this room may see — never ward-private. viaVillager lets
    // relay_to_ward name who it's passing along from.
    const toolCtx = {
      discord:     true,
      wardPrivate: audienceTag === 'ward-private',
      audienceTag,
      audiences:   audienceVisible,
      topicGrants: audienceTopics,
      grants:      audienceGrants ?? {},
      apiKey:      conn.apiKey,
      baseUrl:     conn.baseUrl,
      // get_session_info reads this — the web path sets it, the Discord path used
      // to omit it, so every field came back null on Discord. Build it from the
      // live session + connection. elapsedMs is best-effort off the prior turn.
      sessionInfo: {
        sessionId:    session.sessionId ?? null,
        startedAt:    session.startedAt ?? null,
        messageCount: Array.isArray(session.messages) ? session.messages.length : null,
        provider:     conn?.provider ?? null,
        model:        conn?.model ?? null,
        elapsedMsSinceLastMessage: (() => {
          const msgs = Array.isArray(session.messages) ? session.messages : [];
          const prevTs = msgs.length >= 2 ? msgs[msgs.length - 2]?.timestamp : null;
          const t = prevTs ? new Date(prevTs).getTime() : NaN;
          return Number.isFinite(t) ? Date.now() - t : null;
        })(),
      },
      ...(justUs ? { _butler: { signal: turnSignal, surface: 'discord' } } : {}),
      viaVillager: isVillager
        ? { id: decision.villager?.id ?? null, name: decision.speakerName ?? decision.villager?.name ?? null }
        : null,
      // Pass 3c: the ward can tell the Familiar to join/leave a voice channel in
      // natural language. Injected here (not in cerebellum) so the executor never
      // has to import the gateway — the gateway owns the controller + who's in
      // which VC. Ward-only; the tools are only composed for the ward anyway.
      ...(decision.isWard && gw.voiceController ? {
        voiceJoin: async () => {
          if (!msg.guild_id) return { ok: false, reason: 'not-in-guild' };
          // WHICH channel: the ward's current VC (guaranteed a voice channel), else
          // a <#id> they mentioned in the message. The Familiar names no argument.
          const mentionedId = (String(msg.content ?? '').match(/<#(\d+)>/) || [])[1] || null;
          const channelId = voiceChannelOf(msg.guild_id, msg.author?.id) || mentionedId;
          if (!channelId) return { ok: false, reason: 'no-channel' };
          if ((await locationCallModeFor(msg.guild_id, channelId)) === 'off') return { ok: false, reason: 'off' };
          return gw.voiceController.joinVoiceCall({
            guildId: msg.guild_id, channelId,
            wardUserId: (settings.discordWardUserId ?? '').trim(),
            nameForUser: (id) => nameForVoiceUser(gw, msg.guild_id, id),
          });
        },
        voiceLeave: async () => gw.voiceController.leaveVoiceCall(),
      } : {}),
    };
    // When a ward turn narrowed its tools, request_tools can widen the module set
    // mid-turn — mirror the web recovery: init the growth set here and recompose
    // the tool list each round from it (never below the surfaced set, never above
    // the ceiling). Nothing is stranded — a missed tool costs one request_tools round.
    if (surfacedModules) toolCtx._requestedModules = new Set();
    // use_tool's reach (tools at depth): what this turn may run, and the fixed
    // list. The list then never grows: request_tools hands back the schemas.
    const useTool = useToolContext(toolPlan);
    if (useTool) toolCtx._useTool = useTool;
    const recomposeDiscordTools = () => {
      // Tools at depth: what request_tools pulled in joins the list for the
      // rest of this turn (a provider that only takes listed names would bend
      // a call to it onto a listed tool).
      if (useTool) return toolsWithRequested(toolPlan, toolCtx._requestedModules, settings) ?? discordTools;
      if (!surfacedModules || !toolCtx._requestedModules?.size) return discordTools;
      const union = new Set([...surfacedModules, ...toolCtx._requestedModules]);
      return enforceToolCeiling(
        composeDiscordTools({ isWard: true, isVillager: false, grants: audienceGrants ?? {}, settings, visionCapable: visionCapableTurn, butler: justUs, modules: union }),
        ceiling,
        // Keep the just-pulled module ahead of the ceiling (web parity).
        { priorityModules: toolCtx._requestedModules },
      );
    };
    // On a villager turn, audit every state-mutating tool with the causing
    // villager before it runs — a villager-driven write is never silent. Reads
    // and the ward's own turns run unwrapped.
    const executeTool = isVillager
      ? async (name, argsJson, tctx) => {
          if (VILLAGER_WRITE_TOOLS.has(name)) {
            let parsed; try { parsed = argsJson ? JSON.parse(argsJson) : {}; } catch { parsed = { _raw: String(argsJson).slice(0, 200) }; }
            await logDiscordWrite({ villager: tctx?.viaVillager, tool: name, args: parsed, locationKey: decision.locationKey });
          }
          return executeToolCall(name, argsJson, tctx);
        }
      : executeToolCall;
    let turnRounds = [];
    let closingErr = null;   // last provider failure on the tool/closing path → honest note
    // Diagnostics (turn-log.js, web parity): offered tools, each round's finish
    // reason and calls, ran vs dropped. Written after the loop; never touches the turn.
    const turnDiag = turnLogEnabled() ? {
      surface: 'discord', sessionId: session.sessionId ?? null, model: conn?.model ?? null,
      speaker: decision.isWard ? 'ward' : (isVillager ? 'villager' : 'other'),
      surfaced: surfacedModules ? [...surfacedModules] : null,
      offered: toolNames(discordTools), toolMode: toolPlan.mode, depth: toolNames(toolPlan.depth), rounds: [],
    } : null;
    const turnDiagStart = Date.now();
    try {
      const { data, toolRounds, usage, unbackedClaim, emptyEnd, endedOnFiling } = await runToolCallLoop({
        // opts.forceText (round-cap closing round): call WITHOUT tools so the
        // model must answer in text instead of ending the turn silent.
        callUpstream: async (msgs, roundTools, opts) => {
          return viaTools(async (c) => callChatRaw({
            conn: c, messages: await messagesFor(c, msgs), settings,
            tools: opts?.forceText ? undefined : (roundTools ?? discordTools),
            signal: turnSignal, timeoutMs: DISCORD_CALL_TIMEOUT_MS, sessionId: session.sessionId ?? null,
          }));
        },
        baseMessages: apiMessages,
        timeAnchor:   discordTimeAnchor,   // re-appended last every round (web parity)
        getTools:     recomposeDiscordTools,
        rosterTools:  discordTools,         // the end-of-context tool roster (web parity)
        depthTools:   toolPlan.depth,       // and this turn's use_tool tools
        onRound:      (r) => { turnDiag?.rounds.push(r); },
        // Stored as it finishes (turn-record.js), and anything I wrote with
        // the calls goes out now, the way the web chat streams it.
        onToolRound:  async (r) => {
          await rec.round(r);
          await postRoundText(gw, {
            content: r.content, audienceTag, apiMessages, conn, settings,
            channelId: msg.channel_id, locationKey: decision.locationKey, signal: turnSignal, turnId,
          });
        },
        executeTool,
        toolCtx,
        // My human's own turns get the ward-configurable round budget ("check
        // these six files" needs six-plus reaches); villager/ambient turns
        // keep the tight background default.
        maxRounds: decision.isWard ? toolRoundsPerTurn(settings) : undefined,
        // The turn deadline stops the loop between rounds, not just mid-call,
        // and before it hits, the loop closes in words instead of starting a
        // round it can't finish.
        signal: turnSignal,
        deadlineAt: turn?.deadlineAt ?? null,
        // One call past its 3-minute limit after tools ran: close in words.
        closeOnCallTimeout: true,
      });
      if (turnDiag && usage) turnDiag.tokens = usage;   // the turn's whole token cost (0.14.96)
      if (turnDiag && endedOnFiling) turnDiag.endedOnFiling = true;
      const finalChoice = data?.choices?.[0];
      if (turnSignal?.aborted && finalChoice?.finish_reason === 'tool_calls') {
        // The deadline cut the loop off between tool rounds, with calls still
        // pending — whatever preamble rode that response isn't an answer.
        closingErr = turnSignal.reason;
        rawReply = '';
      } else {
        rawReply = extractTurnReply(finalChoice);
      }
      turnRounds = Array.isArray(toolRounds) ? toolRounds : [];
      turnUnbackedClaim = unbackedClaim ?? null;
      turnEmptyEnd = emptyEnd ?? null;
      // My whole answer went out beside the calls, with nothing to add (turn-end.js).
      if (turnEmptyEnd === 'done') alreadySaid = turnWords(turnRounds);
      roundsThisTurn = turnRounds;
    } catch (err) {
      closingErr = err;
      if (isTimeoutError(err)) {
        // The provider never answered in time. Retrying with a plain call would
        // make my human wait another full deadline for the same stuck provider —
        // go straight to the honest note instead.
        console.warn(`[discord] tool loop timed out in ${decision.locationKey} — not retrying:`, err?.message ?? err);
        rawReply = '';
      } else if (isContextOverflow(err?.status, err?.message)) {
        // Too big for the model: a plain call would be too big too (pass 3b).
        overflowErr = err;
        rawReply = '';
      } else if (connChain.length > 1 && replyFallbackWorthy(err, { tools: true })) {
        // Every connection was just asked and none answered: asking them all
        // again right away would only make the person wait twice.
        console.warn(`[discord] no connection answered in ${decision.locationKey}:`, err?.message ?? err);
        rawReply = '';
      } else {
        // A whole-loop failure (e.g. provider error) must never cost the person a
        // reply — fall back to a plain no-tools call.
        console.warn('[discord] tool loop failed, falling back to plain reply:', err?.message ?? err);
        rawReply = await plainReply(withAnchor(apiMessages)).catch(e => { closingErr = e; return ''; });
      }
    }
    ranToolNames = turnRounds.flatMap(r => toolsRan(r.toolCalls));
    if (turnDiag) {
      logTurn({
        ...turnDiag,
        requested: [...(toolCtx._requestedModules ?? [])],
        outcome: closingErr ? 'error' : 'done',
        ...(connTries.some(t => !t.ok) ? { model: conn?.model ?? null, connectionTries: connTries } : {}),
        ...(closingErr ? { error: String(closingErr?.message ?? closingErr).slice(0, 200) } : {}),
        ms: Date.now() - turnDiagStart,
      });
    }
    // Persist this turn's modules to sticky AFTER the loop — the modules used
    // AND any pulled via request_tools — so a recovered module stays available
    // for the next couple of turns. The pre-loop tick above only saw the initial
    // selection, before request_tools could widen it mid-turn; without this a
    // grant vanished the moment the ward's turn ended (web parity).
    if (surfacedModules) {
      const rounds = Array.isArray(turnRounds) ? turnRounds : [];
      const used = rounds.flatMap(r => (r.toolCalls ?? []).map(tc => TOOL_MODULES[effectiveName(tc)]))
        .filter(m => m && m !== 'core');
      tickSticky(
        session.sessionId,
        new Set([...surfacedModules, ...(toolCtx._requestedModules ?? []), ...used]),
        Number(settings?.toolStickyTurns ?? 2),
      );
    }
    // A tool chain can end with no closing text. For a villager/ambient turn
    // that's a fine "abstain" — stay quiet. But for MY HUMAN's own direct turn,
    // silence after a tool chain is the dead-air failure RULE B exists to
    // prevent (they asked; tools ran; no words came back). Force ONE closing
    // text round — replaying the tool rounds so the model sees what it actually
    // did, then a plain no-tools call so it MUST answer in words. Only if that
    // is still empty do we fall through to the quiet path.
    // (Not once the turn deadline has fired — that round could only fail.)
    if (!overflowErr && (!rawReply || !rawReply.trim()) && decision.isWard && !decision.ambient && turnRounds.length && !turnEmptyEnd && !turnSignal?.aborted) {
      try {
        const replay = wardClosingReplayMessages(apiMessages, turnRounds);
        rawReply = await plainReply(withAnchor(replay)).catch(err => { closingErr = err; return ''; });
        if (rawReply && rawReply.trim()) console.log(`[discord] ward tool turn had no closing text — forced a closing text round in ${decision.locationKey}`);
      } catch (err) {
        closingErr = err;
        console.warn('[discord] ward closing-text round failed:', err?.message ?? err);
      }
    }
    // Still nothing to say. For MY HUMAN's own direct turn, silence here is the
    // dead-air RULE B forbids — a thinking model that spent its whole budget
    // reasoning (GLM-5.3) and never reached content. Say so honestly instead of
    // vanishing or dumping raw chain-of-thought; their message is already saved,
    // so fall through to deliver the note. For villager/ambient turns, no words
    // is a fine abstain — stay quiet. (Too big for the model: the rollover
    // below handles it.)
    if (!overflowErr && !alreadySaid && (!rawReply || !rawReply.trim())) {
      if (decision.isWard && !decision.ambient) {
        rawReply = noReplyNote(closingErr);
      } else {
        await rec.finish(null);   // a quiet ending is still an ending, not a cut-off
        session.updatedAt = new Date().toISOString();
        await writeSessionLog(session);
        console.log(`[discord] tool turn produced no closing text in ${decision.locationKey} — stayed quiet`);
        return;
      }
    }
  } else {
    // A thinking model that spends its budget reasoning returns empty content →
    // callChat throws. Never let that drop the turn: catch to empty and let the
    // shared empty-handling below decide (honest note for my human, quiet flow
    // otherwise). The user's message is already persisted.
    let plainErr = null;
    rawReply = await plainReply(withAnchor(apiMessages)).catch(err => {
      plainErr = err;
      console.warn('[discord] plain reply failed/empty:', err?.message ?? err);
      return '';
    });
    if (isContextOverflow(plainErr?.status, plainErr?.message)) overflowErr = plainErr;
    else if ((!rawReply || !rawReply.trim()) && decision.isWard && !decision.ambient) {
      rawReply = noReplyNote(plainErr);
    }
  }

  // Too big for the model (pass 3b, Part D): this room's conversation rolls
  // over instead of the turn ending empty. My line goes out; a direct message
  // that ran no tools is answered again in the fresh conversation. Once per
  // message: a message that's too big even there gets the plain failure note.
  if (overflowErr && !turn?.abandoned) {
    if (!msg._rolledOver) {
      const rerun = await rollOverDiscordTurn(gw, { msg, decision, session, rec, conn, audienceTag, label, bindKey, apiMessages });
      if (rerun) { msg._rolledOver = true; return handleTurn(gw, msg, decision, turn); }
      return;
    }
    if (decision.isWard && !decision.ambient) rawReply = providerFailureNote(overflowErr);
  }

  // Abandoned: this turn hung so long that enqueueTurn already released the
  // room's queue and later messages have been answered since. Speaking now would
  // land an old answer out of order — drop it (my human's message stays saved).
  if (turn?.abandoned) {
    console.warn(`[discord] abandoned turn in ${decision.locationKey} finished late — dropping its reply rather than answering out of order`);
    return;
  }

  // Ambient 'llm' turn where I chose to stay quiet: accumulate the
  // message into the room (so the context is there next time) and send
  // nothing. No rate slot is spent and the turn isn't counted — the
  // cooldown already started when the dispatcher marked this attempt.
  // Both strategies can now return [pass] — code paces eligibility,
  // model still decides if this specific moment is worth speaking into.
  if (decision.ambient && !alreadySaid && isAmbientAbstain(rawReply)) {
    await rec.finish(null);   // choosing quiet finishes the turn
    // The message was already persisted before the model call — just note it.
    session.updatedAt = new Date().toISOString();
    await writeSessionLog(session);
    const reasoning = stripLeadingSilenceTags(rawReply);
    console.log(`[discord] ambient abstain in ${decision.locationKey} — stayed quiet`
      + (reasoning ? ` (reasoning: ${reasoning.slice(0, 80)})` : ''));
    return;
  }

  // Ambient turn where I chose to revisit later rather than speak or drop.
  if (decision.ambient && isDeferToken(rawReply)) {
    const ms = parseDeferToken(rawReply);
    const existing = await readRevisits();
    await writeRevisits([
      ...existing.filter(r => r.locationKey !== decision.locationKey),
      { id: randomUUID(), locationKey: decision.locationKey, dueAt: Date.now() + ms, deferCount: 0, queuedAt: nowIso },
    ]);
    armRevisitTimer().catch(() => {});
    // Wait-streak (Pass 1): an offered defer, taken. ([pass] deliberately
    // does NOT count — room pacing, not outreach deferral.)
    Promise.resolve(recordWait('discord-defer')).catch(() => {});
    await rec.finish(null);   // a deferral finishes the turn
    // The message was already persisted before the model call — just note it.
    session.updatedAt = new Date().toISOString();
    await writeSessionLog(session);
    console.log(`[discord] ambient defer in ${decision.locationKey} — revisit in ${Math.round(ms / 60_000)}min`);
    return;
  }

  // Pillar D filter → send → persist → rate slot → status, all shared with
  // the deferred-revisit path so neither can skip a step the other runs.
  // My human's message is already in session.messages (persisted before the
  // model call), so deliverReply only appends the assistant reply — no
  // priorMessages, or it would double-record the turn.
  if (alreadySaid) await noteDelivered(gw, { conn, audienceTag, session, locationKey: decision.locationKey, regLoc });
  else await deliverReply(gw, {
    rawReply, audienceTag, apiMessages, conn, settings,
    channelId: msg.channel_id, session, locationKey: decision.locationKey, regLoc,
    signal: turnSignal, turnId,
  });
  const saidThisTurn = alreadySaid || rawReply;
  await rec.finish(null);   // deliverReply stored the reply itself
  // The reply says something was done and no tool ran, even after the one
  // retry (claimed-actions.js): the log keeps a note under it, which the web
  // view of this conversation shows and the next turn's record carries.
  if (turnUnbackedClaim) await rec.unbackedClaim(turnUnbackedClaim);
  console.log(`[discord] replied in ${decision.locationKey} (${decision.kind}, audience=${audienceTag})`);
  // A promise I make in my human's DM gets a timed intention behind it
  // (src/schedule/promise-catch.js) — the same catch the web chat runs.
  if (decision.kind === 'ward-dm' && audienceTag === 'ward-private') {
    catchPromisesAfterTurn({
      reply: saidThisTurn, heard: content,
      toolsUsed: ranToolNames,
      surface: 'discord', sessionId: session?.sessionId ?? null,
    }).catch(() => {});
  }
  // …and what I'd set aside to say is done once I said it, in the reply or
  // along the way. The same look scores what I had in view from my human's
  // list. Both lists are empty unless it's my human talking in a room that's
  // only ours, which can be a server channel as well as the DM.
  settleSaidAfterTurn({
    reply: alreadySaid || allWordsOf(roundsThisTurn, rawReply),
    shown: enriched?.nextContactShown, offered: enriched?.surfacedTasks, earlier: enriched?.surfacedEarlier,
    surface: 'discord', sessionId: session?.sessionId ?? null,
  });
  settleHeldThoughts({ reply: saidThisTurn, shown: heldThoughts, name: decision.villager?.name, sessionId: session?.sessionId ?? null, drop: dropVillagerTell });
}

// ── Gateway connection ────────────────────────────────────────────

const gw = {
  ws: null,
  config: { token: '', wardUserId: '' },
  running: false,           // supervisor wants us up
  connected: false,
  fatal: false,             // hit a non-recoverable close code; wait for config change
  botUserId: null,
  sessionId: null,
  resumeUrl: null,
  seq: null,
  heartbeatTimer: null,
  heartbeatAcked: true,
  reconnectAttempts: 0,
  reconnectTimer: null,
  supervisorTimer: null,
  status: { running: false, connected: false, botUser: null, lastError: null, lastEventAt: null, turns: 0, failures: 0 },
  // Voice bridge (Pass 3): guildId → the @discordjs/voice library methods handed
  // to us at join, plus a roster listener the active voice call registers so it
  // learns who joins/leaves its channel. Kept here because only this module owns
  // the gateway socket the library must send op 4 through.
  voiceAdapters: new Map(),
  voiceRosterListener: null,
  voiceStates: new Map(),      // guildId → Map<userId, channelId> — who is in which VC
  voiceController: null,        // { joinVoiceCall, leaveVoiceCall } from voice-discord-server (Pass 3)
  guildNames: new Map(),        // guildId → server name, from GUILD_CREATE — names the server list + knock groups
  userInfo: new Map(),          // userId → { id, username, global_name } — so a voice speaker reads as a NAME, not a raw snowflake the LLM can't tell apart
  consolidationRunners: null,   // { ponderings, memory } from server.js — backs the ward's !consolidate commands
  quarantineRunners: null,      // { list, release, discard } from server.js — backs the ward's !quarantine command
  heldRelayRunners: null,       // { list, send, drop } from server.js — backs the ward's !held / !send commands
};

/** Cache what Discord tells us about a user (from GUILD_CREATE members, seeded
 *  voice states, and VOICE_STATE_UPDATE.member) so a voice speaker can be named
 *  even when they're not a registered villager. A snowflake means nothing to the
 *  Familiar (an LLM); a display name is something it can hold onto and tell apart
 *  from the next speaker. Best-effort: a partial object still upgrades the cache. */
function rememberUser(user) {
  const id = user?.id;
  if (!id) return;
  const prev = gw.userInfo.get(id) ?? {};
  gw.userInfo.set(id, {
    id,
    username:    user.username    ?? prev.username    ?? null,
    global_name: user.global_name ?? prev.global_name ?? null,
  });
}

/** The best display name Discord has given us for a user id, or null. Villager
 *  names (which outrank this) are resolved separately against the registry. */
export function discordVoiceDisplayName(userId) {
  const u = gw.userInfo.get(String(userId ?? ''));
  return u ? (u.global_name || u.username || null) : null;
}

function clearTimers() {
  if (gw.heartbeatTimer) { clearInterval(gw.heartbeatTimer); gw.heartbeatTimer = null; }
  if (gw.reconnectTimer) { clearTimeout(gw.reconnectTimer); gw.reconnectTimer = null; }
}

function wsSend(payload) {
  try { gw.ws?.send(JSON.stringify(payload)); }
  catch (err) { console.error('[discord] ws send failed:', err?.message ?? err); }
}

// ── Voice bridge (Pass 3, spec §3.2) ────────────────────────────────────────
// @discordjs/voice is plugged into our raw-WebSocket gateway via its documented
// no-discord.js path: a DiscordGatewayAdapterCreator whose sendPayload is our
// wsSend (so the library sends the op-4 Voice State Update itself — we never
// hand-build it), and whose lifecycle is fed by forwarding the two voice
// dispatch events (below, in onDispatch). One voice connection at a time.

/** The creator @discordjs/voice's joinVoiceChannel calls; keyed by guild. */
export function discordVoiceAdapterCreator(guildId) {
  return (methods) => {
    gw.voiceAdapters.set(guildId, methods);
    return {
      sendPayload(payload) {
        if (gw.ws && gw.connected) { wsSend(payload); return true; }
        return false;   // library disconnects the voice connection on a false
      },
      destroy() { gw.voiceAdapters.delete(guildId); },
    };
  };
}

/** The active voice call registers here to learn who joins/leaves its channel. */
export function setVoiceRosterListener(fn) { gw.voiceRosterListener = typeof fn === 'function' ? fn : null; }

/** server.js hands the voice-discord-server's join/leave here so `!call` can drive it. */
export function setDiscordVoiceController(ctl) { gw.voiceController = ctl && typeof ctl.joinVoiceCall === 'function' ? ctl : null; }

/** server.js hands the on-demand consolidation runners here so the ward's
 *  `!consolidate ponderings` / `!consolidate memory` DM commands can drive the
 *  same passes as the UI buttons. Each runner is async → a result object. */
export function setConsolidationRunners(runners) {
  gw.consolidationRunners = (runners && typeof runners.ponderings === 'function' && typeof runners.memory === 'function')
    ? runners : null;
}

/** server.js hands the memory-quarantine runners here so the ward's `!quarantine`
 *  DM command can list / release / discard held memories — the same actions as the
 *  UI's "Review held memories". Each runner is async → a result object. */
/** server.js hands the held-relay runners here so the ward's `!held` / `!send`
 *  DM commands use the same send/drop as the web chat's buttons. */
export function setHeldRelayRunners(runners) {
  gw.heldRelayRunners = (runners && ['list', 'send', 'drop'].every(k => typeof runners[k] === 'function')) ? runners : null;
}

export function setQuarantineRunners(runners) {
  gw.quarantineRunners = (runners && typeof runners.list === 'function' && typeof runners.release === 'function' && typeof runners.discard === 'function')
    ? runners : null;
}

/** Track who is in which voice channel from VOICE_STATE_UPDATE, so `!call` can
 *  find the ward's current VC. `channel_id: null` means they left voice. Returns
 *  the user's PREVIOUS channel so auto-join can tell an ENTER from a mic toggle. */
function recordVoiceState(d) {
  if (!d?.guild_id || !d?.user_id) return null;
  let g = gw.voiceStates.get(d.guild_id);
  if (!g) { g = new Map(); gw.voiceStates.set(d.guild_id, g); }
  const prev = g.get(d.user_id) ?? null;
  if (d.channel_id) g.set(d.user_id, d.channel_id);
  else g.delete(d.user_id);
  return prev;
}

/** The voice channel a user is currently in, or null. */
function voiceChannelOf(guildId, userId) { return gw.voiceStates.get(guildId)?.get(userId) ?? null; }

/** Where the ward is sitting in voice right now, across every tracked guild, or
 *  null. Used by the proactive-voice push adapter (§7): when there is no live
 *  call and `voiceProactiveJoin` is on, this is how I find the channel to join to
 *  speak a check-in. First match wins (a user is in at most one VC per guild, and
 *  effectively one across Discord). */
export function findWardVoiceChannel(wardUserId) {
  const ward = String(wardUserId ?? '').trim();
  if (!ward) return null;
  for (const [guildId, g] of gw.voiceStates) {
    const channelId = g.get(ward);
    if (channelId) return { guildId, channelId };
  }
  return null;
}

/** Everyone currently in a given voice channel (user ids). The voice audience
 *  gate needs the COMPLETE set present — an undercount loosens the gate. */
export function discordVoiceChannelMembers(guildId, channelId) {
  const g = gw.voiceStates.get(guildId);
  if (!g) return [];
  const out = [];
  for (const [uid, cid] of g) if (cid === channelId) out.push(uid);
  return out;
}

/** A voice channel's call mode from its registered location (Pass 3c). Unknown /
 *  unregistered → summon (explicit works, no auto) — never off, so an unconfigured
 *  channel doesn't refuse an explicit `!call`. */
async function locationCallModeFor(guildId, channelId) {
  try {
    const reg = await getRegistry();
    const key = `discord:guild:${guildId}:channel:${channelId}`;
    return locationCallMode((reg.locations ?? []).find(l => l.key === key));
  } catch { return DEFAULT_CALL_MODE; }
}

/** Auto-join (Pass 3c): when the WARD enters a voice channel whose location is set
 *  to 'auto', join them — hands-free presence, opt-in per location. Only on a real
 *  ENTER (channel changed), only the ward, never if already on a call. */
async function maybeAutoJoinVoice(d, prevChannel) {
  try {
    if (!gw.voiceController || !d?.guild_id || !d?.channel_id) return;
    if (d.channel_id === prevChannel) return;                    // a mute/deafen toggle, not an entry
    const wardId = (readSettingsSync().discordWardUserId ?? '').trim();
    if (!wardId || d.user_id !== wardId) return;                 // only my human's entry auto-summons me
    if (gw.voiceController.isCallActive?.()) return;             // already on a call somewhere
    if ((await locationCallModeFor(d.guild_id, d.channel_id)) !== 'auto') return;
    const r = await gw.voiceController.joinVoiceCall({
      guildId: d.guild_id, channelId: d.channel_id,
      wardUserId: wardId, nameForUser: (id) => nameForVoiceUser(gw, d.guild_id, id),
    });
    console.log(r?.ok ? `[discord] auto-joined ${d.guild_id}/${d.channel_id} (call mode: auto)` : `[discord] auto-join skipped (${r?.reason ?? 'unknown'})`);
  } catch (err) { console.error('[discord] auto-join failed:', err?.message ?? err); }
}

/** The bot's own user id — the voice adapter reserves 'ward' for the ward and
 *  needs this to know which VOICE_STATE_UPDATE is its own connection. */
export function discordBotUserId() { return gw.botUserId; }

function startHeartbeat(intervalMs) {
  clearInterval(gw.heartbeatTimer);
  gw.heartbeatAcked = true;
  // First beat jittered per the gateway spec.
  setTimeout(() => wsSend({ op: 1, d: gw.seq }), Math.floor(Math.random() * intervalMs)).unref?.();
  gw.heartbeatTimer = setInterval(() => {
    if (!gw.heartbeatAcked) {
      // Zombie connection: no ACK since our last beat. Tear down and resume.
      console.warn('[discord] heartbeat not acked — reconnecting');
      try { gw.ws?.close(4009); } catch { /* already gone */ }
      return;
    }
    gw.heartbeatAcked = false;
    wsSend({ op: 1, d: gw.seq });
  }, intervalMs);
  gw.heartbeatTimer.unref?.();
}

function identify() {
  wsSend({
    op: 2,
    d: {
      token: gw.config.token,
      intents: GATEWAY_INTENTS,
      properties: { os: 'linux', browser: 'proto-familiar', device: 'proto-familiar' },
    },
  });
}

function resume() {
  wsSend({ op: 6, d: { token: gw.config.token, session_id: gw.sessionId, seq: gw.seq } });
}

function scheduleReconnect() {
  if (!gw.running || gw.fatal || gw.reconnectTimer) return;
  const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** gw.reconnectAttempts);
  gw.reconnectAttempts += 1;
  console.log(`[discord] reconnecting in ${Math.round(delay / 1000)}s (attempt ${gw.reconnectAttempts})`);
  gw.reconnectTimer = setTimeout(() => {
    gw.reconnectTimer = null;
    connect().catch(err => {
      console.error('[discord] reconnect failed:', err?.message ?? err);
      gw.status.lastError = err?.message ?? String(err);
      scheduleReconnect();
    });
  }, delay);
  gw.reconnectTimer.unref?.();
}

function onDispatch(t, d) {
  gw.status.lastEventAt = new Date().toISOString();
  if (t === 'READY') {
    gw.botUserId = d.user?.id ?? null;
    gw.sessionId = d.session_id ?? null;
    gw.resumeUrl = d.resume_gateway_url ?? null;
    gw.connected = true;
    gw.status.connected = true;
    gw.status.botUser = d.user ? `${d.user.username} (${d.user.id})` : null;
    gw.reconnectAttempts = 0;
    console.log(`[discord] gateway READY as ${gw.status.botUser}`);
    // Re-arm any pending revisits on every successful connect — covers a
    // disable→enable cycle and a fresh boot alike, and guarantees the bot
    // token is populated before a revisit timer could fire.
    armRevisitTimer().catch(() => {});
    return;
  }
  if (t === 'RESUMED') {
    gw.connected = true;
    gw.status.connected = true;
    gw.reconnectAttempts = 0;
    console.log('[discord] gateway session resumed');
    return;
  }
  // Voice bridge dispatches (Pass 3). Forward to @discordjs/voice's library
  // methods for OUR OWN connection, and hand every voice-state change to the
  // active call's roster listener (who is in the channel drives the audience
  // set). Wrapped: a voice hiccup never tears the gateway down.
  if (t === 'GUILD_CREATE') {
    // Seed who is already in each voice channel BEFORE we connected — otherwise a
    // villager sitting silently in the VC isn't counted, and the voice audience
    // gate would read the room as more private than it is (a leak). GUILD_VOICE_
    // STATES (bit 7) is what populates d.voice_states here.
    try {
      if (d?.id && Array.isArray(d.voice_states)) {
        let g = gw.voiceStates.get(d.id);
        if (!g) { g = new Map(); gw.voiceStates.set(d.id, g); }
        for (const vs of d.voice_states) {
          if (vs?.user_id && vs?.channel_id) g.set(vs.user_id, vs.channel_id);
          if (vs?.member?.user) rememberUser(vs.member.user);   // name the people already sitting in voice
        }
      }
      // Cache every member's user object so a voice speaker reads as a name.
      if (Array.isArray(d?.members)) for (const m of d.members) if (m?.user) rememberUser(m.user);
    } catch (err) { console.error('[discord] GUILD_CREATE voice-state seed failed:', err?.message ?? err); }
    // Name the server so the Locations tab and grouped knocks read as the
    // server's actual name, not a raw ID. GUILD_CREATE is the authoritative
    // source of d.name; persist it and cache it for knock-time labelling.
    try {
      if (d?.id && typeof d.name === 'string' && d.name) {
        gw.guildNames.set(d.id, d.name);
        recordServer({ guildId: d.id, name: d.name, platform: 'discord' }).catch(() => { /* best-effort */ });
      }
    } catch (err) { console.error('[discord] GUILD_CREATE server-record failed:', err?.message ?? err); }
    return;
  }
  if (t === 'VOICE_STATE_UPDATE') {
    try {
      if (d?.member?.user) rememberUser(d.member.user);   // keep the speaker's name fresh as they move between channels
      const prevChannel = recordVoiceState(d);
      const methods = gw.voiceAdapters.get(d?.guild_id);
      if (methods && d?.user_id === gw.botUserId) methods.onVoiceStateUpdate(d);
      gw.voiceRosterListener?.(d);
      maybeAutoJoinVoice(d, prevChannel).catch(() => {});   // ward entered a VC? auto-join if that location says so
    } catch (err) { console.error('[discord] VOICE_STATE_UPDATE handling failed:', err?.message ?? err); }
    return;
  }
  if (t === 'VOICE_SERVER_UPDATE') {
    try { gw.voiceAdapters.get(d?.guild_id)?.onVoiceServerUpdate(d); }
    catch (err) { console.error('[discord] VOICE_SERVER_UPDATE handling failed:', err?.message ?? err); }
    return;
  }
  if (t === 'INTERACTION_CREATE') {
    // Component clicks on the consent menu (type 3 = MESSAGE_COMPONENT).
    // Anything else — unknown namespace, other interaction types — is
    // ignored; there is nothing else interactive to click. Wrapped like
    // MESSAGE_CREATE: a bad interaction can never tear the gateway down.
    if (d?.type === 3) {
      const cid = String(d?.data?.custom_id ?? '');
      const handler = cid.startsWith(`${CONSENT_CID}:`) ? handleConsentInteraction
        : cid.startsWith(`${QUEUE_CID}:`) ? handleQueueInteraction
        : cid.startsWith(`${CONN_CID}:`) ? handleConnectionInteraction
        : null;
      if (handler) {
        (async () => {
          try { await handler(gw, d); }
          catch (err) { console.error('[discord] interaction handler error:', err?.message ?? err); }
        })();
      }
    }
    return;
  }
  if (t === 'MESSAGE_CREATE') {
    // Everything below is wrapped: a bad turn logs and increments the
    // failure counter; it never tears the gateway down and can never
    // reach the web chat path.
    (async () => {
      try {
        const settings = readSettingsSync();
        const registry = await getRegistry();
        const decision = classifyMessage(d, {
          registry,
          botUserId: gw.botUserId,
          wardUserId: (settings.discordWardUserId ?? '').trim(),
        });
        // Blocked account (blocklist.js): nothing below runs — no knock, no
        // call-text interleave, no observe. Counted so the drop is visible in
        // /api/discord/status; never logged with content.
        if (decision.reason === 'blocked') {
          gw.status.blockedDropped = (gw.status.blockedDropped ?? 0) + 1;
          gw.status.lastBlockedAt = new Date().toISOString();
          return;
        }
        // Knock capture: unregistered people who deliberately contacted
        // me (DMed, or @-mentioned me in a guild) get their identity
        // METADATA recorded — platform id + handle, never message
        // content — so the ward can register them with one click in the
        // Village editor instead of hunting IDs through Developer Mode.
        // Fire-and-forget; recording grants nothing.
        const isUnknownGuildSpeaker = decision.action === 'respond'
          && decision.kind === 'guild' && !decision.isWard && !decision.villager;
        if (decision.reason === 'unregistered-dm' || isUnknownGuildSpeaker) {
          recordKnock({
            platform: 'discord',
            id: d.author?.id,
            handle: d.author?.username,
            displayName: d.author?.global_name,
            context: d.guild_id ? 'guild' : 'dm',
            locationKey: discordLocationKey(d),
          }).catch(() => { /* best-effort */ });
        }

        // Ward-only `/update` control (the chat twin of the web update
        // button). Intercepted before any turn — it's a mechanical git op,
        // not an LLM turn, and only my human can drive it. Ward-DM ONLY, like
        // the console commands below: it reports repo / branch / version, which
        // must never post into a shared guild just because the ward typed it
        // there. In a guild it falls through to normal handling (just chat).
        if (decision.isWard && decision.kind === 'ward-dm' && isUpdateCommand(d.content)) {
          await handleUpdateCommand(gw, d, d.content);
          return;
        }

        // Ward-only voice-call control (Pass 3): `!call`/`!join` → join the
        // ward's current VC, `!leave` → leave. A plain-text path for when my
        // human would rather type than talk; a villager typing it falls through
        // to normal handling (it's just chat to them).
        {
          const voiceAction = decision.isWard ? parseVoiceCommand(d.content) : null;
          if (voiceAction) { await handleVoiceCommand(gw, d, voiceAction); return; }
        }

        // Ward-only `!new` (pass 3): a fresh conversation, in the DM or a guild room.
        if (decision.isWard && (decision.kind === 'ward-dm' || decision.kind === 'guild') && isNewCommand(d.content)) {
          await handleNewCommand(gw, { msg: d, decision });
          return;
        }

        // Ward-only console commands, ward-DM only (personal data + settings
        // never render in a shared room). `!queue` → the pending memory-consent
        // menu; `!connection`/`!conn`/`!model` → active-connection + per-feature
        // routing. Intercepted before any turn — exact code surfaces, no LLM. A
        // villager typing these falls through to normal handling (just chat).
        if (decision.isWard && decision.kind === 'ward-dm') {
          if (isQueueCommand(d.content))      { await handleQueueCommand(gw, { msg: d }); return; }
          if (isConnectionCommand(d.content)) { await handleConnectionCommand(gw, { msg: d }); return; }
          const consolidate = parseConsolidateCommand(d.content);
          if (consolidate) { await handleConsolidateCommand(gw, { msg: d, which: consolidate }); return; }
          const quarantine = parseQuarantineCommand(d.content);
          if (quarantine) { await handleQuarantineCommand(gw, { msg: d, which: quarantine }); return; }
          const held = parseHeldCommand(d.content);
          if (held) { await handleHeldCommand(gw, { msg: d, which: held }); return; }
        }

        // Text-in-voice interleave (Pass 4): if a voice call is live in THIS
        // channel (the attached text chat shares the voice channel's id), a typed
        // message becomes a spoken turn in that call rather than normal text —
        // the repair path and mid-call picture sharing. The controller gates it to
        // the call's audience and fail-closes a stranger back to normal handling
        // (returns false), so this only steals ward/villager messages it actually
        // answered. Commands above (!leave, /update) are already handled, so they
        // never reach here.
        if (d.guild_id && gw.voiceController?.isCallOnChannel?.(d.guild_id, d.channel_id)) {
          const spoken = await gw.voiceController.handleCallText(d, decision).catch((err) => {
            console.error('[discord] call-text interleave failed:', err?.message ?? err);
            return false;
          });
          if (spoken) return;
        }

        // V8 lurk: read the room without replying.
        if (decision.action === 'observe') {
          recordGuildActivity(decision.locationKey);
          await enqueueTurn(decision.locationKey, () => observeMessage(gw, d, decision));
          return;
        }
        if (decision.action !== 'respond') return;

        // V8 active: an unprompted turn. Pace it (cooldown / activity
        // tier) before spending a turn; if it's not time, still take the
        // message into the room so context keeps accumulating.
        if (decision.ambient) {
          recordGuildActivity(decision.locationKey);
          const st = ambientFor(decision.locationKey);
          const gate = decideAmbientReply({
            strategy: decision.activeStrategy,
            lastTurnAt: st.lastTurnAt,
            recentMsgTimestamps: st.recentTs,
            cooldownMs: (decision.activeCooldownSec ?? DEFAULT_ACTIVE_COOLDOWN_SEC) * 1000,
          });
          if (!gate.act) {
            await enqueueTurn(decision.locationKey, () => observeMessage(gw, d, decision));
            return;
          }
          if (process.env.PROTO_FAMILIAR_DISCORD_BATCH_DISABLED === '1') {
            markAmbientTurn(decision.locationKey);
            await enqueueTurn(decision.locationKey, (turn) => handleTurn(gw, d, decision, turn));
            return;
          }
          // Batch: hold this as the burst's trigger and let it settle into one
          // reply instead of answering line-by-line. markAmbientTurn (cooldown)
          // and the actual turn fire when the batch does.
          scheduleAmbientBatch(gw, d, decision);
          return;
        }
        // Addressed (non-ambient) reply: immediate. Cancel any pending ambient
        // batch for this room first so the burst doesn't ALSO draw a delayed
        // second reply — its held message is folded into history instead.
        cancelAmbientBatch(gw, decision.locationKey);
        await enqueueTurn(decision.locationKey, (turn) => handleTurn(gw, d, decision, turn));
      } catch (err) {
        gw.status.failures += 1;
        gw.status.lastError = err?.message ?? String(err);
        console.error('[discord] turn failed:', err?.message ?? err);
      }
    })();
  }
}

// The gateway transport is the platform's native WebSocket, which lands as
// a stable global in Node ≥ 22. Resolving the constructor in ONE place —
// used both to gate connect()/report capability AND to actually open the
// socket — means the availability check and the instantiation can never
// disagree. (An earlier refactor split them: the check was extracted to a
// predicate while `new WS(...)` still referenced a binding the check no
// longer created, so every connection threw "WS is not defined". Returning
// the constructor here makes that whole class of bug impossible.)
// Returns the WebSocket constructor, or null when the runtime lacks it.
export function webSocketCtor() {
  return typeof globalThis.WebSocket === 'function' ? globalThis.WebSocket : null;
}

async function connect() {
  if (!gw.running || gw.fatal) return;
  const WS = webSocketCtor();
  if (!WS) {
    gw.fatal = true;
    gw.status.lastError = 'WebSocket unavailable — Discord gateway requires Node ≥ 22';
    console.error('[discord] no global WebSocket (Node ≥ 22 required) — gateway stays down');
    return;
  }

  // Resume to the resume URL when we have a live session; otherwise
  // fetch the gateway URL (also validates the token before connecting).
  let url = gw.sessionId && gw.resumeUrl ? gw.resumeUrl : null;
  const resuming = !!url;
  if (!url) {
    let info;
    try {
      info = await discordRest(gw.config.token, '/gateway/bot');
    } catch (err) {
      // A 401/403 on the REST handshake means Discord refused the bot token
      // outright — that's FATAL, not a transient blip, so stop the silent
      // retry loop and surface a clear, actionable reason. (WS-level auth
      // failures are handled in onclose via FATAL_CLOSE_CODES; this is the
      // same class of failure one step earlier, at the REST stage.) The
      // supervisor clears `fatal` when the token changes, so a fresh token —
      // or the Apply button — resumes automatically.
      if (err?.status === 401 || err?.status === 403) {
        gw.fatal = true;
        gw.connected = false;
        gw.status.connected = false;
        gw.status.lastError = `Discord rejected the bot token (HTTP ${err.status}) — it's invalid or was reset. Paste a fresh token and click Apply.`;
        console.error(`[discord] FATAL: bot token rejected (HTTP ${err.status}). Reset it in the Discord Developer Portal, update Settings, and Apply. Gateway stays down until the token changes.`);
        return;
      }
      throw err; // transient (429 / 5xx / network) — let the normal reconnect handle it
    }
    url = info?.url;
    if (!url) throw new Error('gateway URL missing from /gateway/bot');
  }

  const ws = new WS(`${url}?v=10&encoding=json`);
  gw.ws = ws;

  ws.onmessage = (ev) => {
    let payload;
    try { payload = JSON.parse(ev.data); } catch { return; }
    const { op, t, s, d } = payload;
    if (s != null) gw.seq = s;
    switch (op) {
      case 10: // HELLO
        startHeartbeat(d.heartbeat_interval);
        if (resuming) resume(); else identify();
        break;
      case 11: // HEARTBEAT_ACK
        gw.heartbeatAcked = true;
        break;
      case 1:  // server requests immediate heartbeat
        wsSend({ op: 1, d: gw.seq });
        break;
      case 7:  // RECONNECT — close and resume
        console.log('[discord] server requested reconnect');
        try { ws.close(4000); } catch { /* already gone */ }
        break;
      case 9:  // INVALID_SESSION — d=true means resumable
        console.warn(`[discord] invalid session (resumable: ${!!d})`);
        if (!d) { gw.sessionId = null; gw.resumeUrl = null; gw.seq = null; }
        try { ws.close(4000); } catch { /* already gone */ }
        break;
      case 0:  // DISPATCH
        try { onDispatch(t, d); }
        catch (err) { console.error('[discord] dispatch handler error:', err?.message ?? err); }
        break;
      default: break;
    }
  };

  ws.onclose = (ev) => {
    clearInterval(gw.heartbeatTimer); gw.heartbeatTimer = null;
    gw.connected = false;
    gw.status.connected = false;
    if (gw.ws === ws) gw.ws = null;
    if (FATAL_CLOSE_CODES.has(ev.code)) {
      gw.fatal = true;
      gw.status.lastError = `gateway closed with fatal code ${ev.code} (check bot token + privileged intents)`;
      console.error(`[discord] FATAL close ${ev.code} — check the bot token and that MESSAGE_CONTENT intent is enabled. Gateway stays down until settings change.`);
      return;
    }
    if (gw.running) {
      console.warn(`[discord] gateway closed (${ev.code ?? 'no code'}) — will reconnect`);
      scheduleReconnect();
    }
  };

  ws.onerror = (ev) => {
    const message = ev?.message ?? 'websocket error';
    gw.status.lastError = message;
    console.error('[discord] ws error:', message);
  };
}

// ── Supervisor (settings-driven lifecycle) ────────────────────────
//
// Every tick: compare desired state (env off-switch, settings toggle,
// token) with actual. Start when newly configured, stop when disabled,
// full restart when the token changed, retry after fatal once config
// changes. This makes the adapter self-healing without a settings-route
// hook — the ward edits Settings and the gateway follows within 30s.

function desiredConfig() {
  if (process.env.PROTO_FAMILIAR_DISCORD_DISABLED === '1') return null;
  const s = readSettingsSync();
  if (s.discordEnabled !== true) return null;
  const token = typeof s.discordBotToken === 'string' ? s.discordBotToken.trim() : '';
  if (!token) return null;
  return { token, wardUserId: typeof s.discordWardUserId === 'string' ? s.discordWardUserId.trim() : '' };
}

function teardown() {
  clearTimers();
  clearAmbientBatches();
  if (revisitTimer) { clearTimeout(revisitTimer); revisitTimer = null; }
  gw.running = false;
  gw.status.running = false;
  gw.connected = false;
  gw.status.connected = false;
  try { gw.ws?.close(1000); } catch { /* already gone */ }
  gw.ws = null;
  gw.sessionId = null;
  gw.resumeUrl = null;
  gw.seq = null;
  gw.reconnectAttempts = 0;
}

// Kick off a fresh connection attempt. Shared by the supervisor tick and the
// Apply button so the connect-and-handle-failure shape lives in one place.
function beginConnect() {
  gw.running = true;
  gw.status.running = true;
  connect().catch(err => {
    console.error('[discord] connect failed:', err?.message ?? err);
    gw.status.lastError = err?.message ?? String(err);
    scheduleReconnect();
  });
}

function superviseTick() {
  try {
    const want = desiredConfig();
    if (!want) {
      if (gw.running) {
        console.log('[discord] disabled (settings/env) — shutting gateway down');
        teardown();
      }
      return;
    }
    const tokenChanged = gw.config.token !== want.token;
    gw.config = want;
    if (tokenChanged && gw.running) {
      console.log('[discord] bot token changed — restarting gateway');
      teardown();
    }
    if (tokenChanged) gw.fatal = false; // new credentials → try again
    if (!gw.running && !gw.fatal) beginConnect();
  } catch (err) {
    console.error('[discord] supervisor tick failed:', err?.message ?? err);
  }
}

/**
 * Apply the current Discord settings and (re)connect immediately — the
 * backend for the UI's "Apply" button. Clears any fatal state (e.g. after
 * pasting a fresh token) and does a clean restart, so the ward never has to
 * wait up to 30s for the next supervisor tick or reload the page. Returns the
 * resulting status. Never throws.
 */
export function applyDiscordSettings() {
  try {
    if (process.env.PROTO_FAMILIAR_DISCORD_DISABLED === '1') return getDiscordStatus();
    gw.fatal = false;
    gw.reconnectAttempts = 0;
    if (gw.reconnectTimer) { clearTimeout(gw.reconnectTimer); gw.reconnectTimer = null; }
    const want = desiredConfig();
    if (!want) {
      if (gw.running) { console.log('[discord] apply: disabled in settings — gateway down'); teardown(); }
      return getDiscordStatus();
    }
    if (gw.running) teardown();  // clean restart so a fresh token always reconnects
    gw.config = want;
    console.log('[discord] apply: (re)connecting now with the latest settings');
    beginConnect();
  } catch (err) {
    console.error('[discord] apply failed:', err?.message ?? err);
  }
  return getDiscordStatus();
}

/**
 * Boot the Discord gateway supervisor. Safe to call when unconfigured —
 * it idles until the ward enables Discord in Settings. Never throws.
 */
export function startDiscordGateway() {
  if (gw.supervisorTimer) return;
  if (process.env.PROTO_FAMILIAR_DISCORD_DISABLED === '1') {
    console.log('[discord] hard-disabled via PROTO_FAMILIAR_DISCORD_DISABLED=1');
    return;
  }
  // Who has been in which room (room-presence.js): filled once from recent
  // conversations, kept up as people write.
  seedRoomPresence().catch((err) => console.warn('[room-presence] not filled:', err?.message ?? err));
  superviseTick();
  gw.supervisorTimer = setInterval(superviseTick, SUPERVISOR_TICK_MS);
  gw.supervisorTimer.unref?.();
  // Revisit timers are armed on READY (every successful connect), so the bot
  // token is guaranteed present before any revisit could fire.
  console.log('[discord] gateway supervisor started');
}

export function stopDiscordGateway() {
  if (gw.supervisorTimer) { clearInterval(gw.supervisorTimer); gw.supervisorTimer = null; }
  teardown();
}

/** Observability for /api/discord/status and the UI. */
export function getDiscordStatus() {
  // webSocketSupported lets the UI warn *before* the ward enables Discord
  // on a too-old runtime, instead of only learning after it silently fails
  // to connect. nodeVersion makes that warning concrete and actionable.
  return {
    ...gw.status,
    fatal: gw.fatal,   // true → don't show "starting/reconnecting"; the token/intents need fixing
    webSocketSupported: webSocketCtor() !== null,
    nodeVersion: process.version,
  };
}
