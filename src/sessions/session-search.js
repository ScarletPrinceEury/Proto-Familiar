/**
 * session-search.js — search the RAW conversation transcript (not memory).
 *
 * The companion to `recall` (which searches Phylactery's distilled memories):
 * this reads the actual session logs, so the Familiar can find what was literally
 * SAID — an outcome my human mentioned in passing that was never memorised yet.
 * The motivating case is the noticing loop closing an overdue projection: "did my
 * human already tell me how the appointment went?" The answer ("wasn't as scary")
 * often carries none of the event's keywords, so this supports TWO ways in:
 *   - a text query (words we'd likely have used), and
 *   - a time window (`sinceMs`, `beforeMs`) that returns what was said in it,
 *     keyword-free, newest first and a batch at a time — the reliable way to read
 *     back over "since this morning". read-back.js does the asking and the paging.
 *
 * Scope: this only ever RUNS on a private ward turn (the `search_conversation`
 * executor fail-closes on a gated villager turn), so its results never reach a
 * villager regardless of what it read. That means it can safely read the ward's
 * own chats (web + ward DM), private voice, AND the GROUP rooms the ward shares —
 * an outcome my human mentioned to friends is fair game for closing a loop. The
 * one line held back is a villager's 1:1 DM: that channel is private to THAT
 * villager (the content-gating boundary), not the ward's to sweep — `isWardReadableLog`
 * excludes it unless `includeVillagerDms` is set.
 */

import { promises as fsp } from 'node:fs';
import path from 'node:path';

/** Pull the text out of a message whose content is a string OR the vision-era
 *  array of parts. Empty string when there's nothing textual. */
export function messageText(m) {
  if (typeof m?.content === 'string') return m.content;
  if (Array.isArray(m?.content)) return m.content.find(c => c?.type === 'text')?.text ?? '';
  return '';
}

/**
 * Classify a session log by WHOSE conversation it is — the one place that rule
 * lives, so `isWardReadableLog` (below) and the deliberation-slice metadata
 * (`getRecentSessionMessages` in cerebellum.js) can't drift apart. Pure.
 *
 *   'ward-private' — the ward's own chats (web, ward DM), private voice,
 *                    proactive (audienceTag null or 'ward-private').
 *   'group'        — a shared room the ward is part of (`location.kind==='group'`
 *                    or a `discord:guild:` key). Ward-readable, but NOT the ward's
 *                    alone — five people can wear the `user` role here.
 *   'villager-dm'  — a villager's 1:1 DM (`location.kind==='villager-dm'` or a
 *                    `discord:dm:` key). Private to THAT villager.
 *   'unknown'      — a non-ward-private tag with no location we recognise.
 */
export function sessionLogKind(log) {
  const tag = log?.audienceTag;
  if (tag == null || tag === 'ward-private') return 'ward-private';
  const loc = log?.location ?? {};
  if (loc.kind === 'group' || (typeof loc.key === 'string' && loc.key.startsWith('discord:guild:'))) return 'group';
  if (loc.kind === 'villager-dm' || (typeof loc.key === 'string' && loc.key.startsWith('discord:dm:'))) return 'villager-dm';
  return 'unknown';
}

/**
 * What the ward's own private reasoning may read: their own chats (web + ward DM),
 * private voice (audienceTag null or 'ward-private'), AND the group rooms they're
 * part of. A villager's 1:1 DM is held back — private to that villager. Pure.
 * Expressed over `sessionLogKind` so the readability boundary and the kind
 * classifier stay one rule (behaviour-identical to the prior inline form).
 */
export function isWardReadableLog(log) {
  const k = sessionLogKind(log);
  return k === 'ward-private' || k === 'group';
}

/**
 * Search ward-visible session logs for messages matching `query` and/or falling
 * within a time window. Returns ranked matches (more query-terms first, then most
 * recent) as `[{ sessionId, file, msg, who, when, score, text }]`. Pure over the filesystem;
 * never throws (an unreadable log is skipped, a missing dir yields []).
 *
 * @param {string}  query          words/phrase; matched case-insensitively (terms ≥2 chars). Optional.
 * @param {number}  sinceMs        only messages at/after this epoch-ms. Optional; overrides `days`.
 * @param {number}  beforeMs       only messages before this epoch-ms. Optional.
 * @param {number}  days           only this many days back, when no `sinceMs`. Optional: without
 *                                 it every log is searched (ward decision 2026-12-05: the old
 *                                 14-day default and 60-day ceiling were never signed off, and
 *                                 hid everything older from me).
 * @param {number}  limit          max matches (default 8, clamped 1–200). Without a query, a batch never
 *                                 stops in the middle of one moment (imported logs have many
 *                                 messages with the same time), so paging by time loses none.
 * @param {Function} onLeft        gets how many messages the limit cut off that fit as well as
 *                                 the last one shown, so a short list can say it's short.
 * @param {boolean} includeVillagerDms also read villager 1:1 DMs (default false — held back).
 */
export async function searchSessionLogs({
  logsDir, query = '', sinceMs = null, beforeMs = null, days = null, limit = 8,
  now = Date.now, includeVillagerDms = false, onLeft = null,
} = {}) {
  if (!logsDir) return [];
  const q = String(query ?? '').trim().toLowerCase();
  const terms = q ? q.split(/\s+/).filter(t => t.length >= 2) : [];
  const dayN = Number(days) > 0 ? Math.max(1, Number(days)) : null;
  const until = Number.isFinite(beforeMs) ? beforeMs : Infinity;
  const cutoff = Number.isFinite(sinceMs) ? sinceMs : dayN ? now() - dayN * 86400_000 : -Infinity;

  let files;
  try { files = (await fsp.readdir(logsDir)).filter(f => f.endsWith('.json')); }
  catch { return []; }

  const out = [];
  for (const f of files) {
    let log;
    try { log = JSON.parse(await fsp.readFile(path.join(logsDir, f), 'utf8')); }
    catch { continue; }
    if (!includeVillagerDms && !isWardReadableLog(log)) continue;
    const sid = log?.sessionId ?? f.replace(/\.json$/, '');
    for (const [msg, m] of (Array.isArray(log?.messages) ? log.messages : []).entries()) {
      if (m?.role !== 'user' && m?.role !== 'assistant') continue;
      const text = messageText(m).trim();
      if (!text) continue;
      const t = m?.timestamp ? Date.parse(m.timestamp) : NaN;
      if (Number.isFinite(t) && (t < cutoff || t >= until)) continue;
      // No time on it: it can match words, but it isn't "since" or "before" anything.
      if (!Number.isFinite(t) && (!terms.length || until !== Infinity)) continue;
      let score = 0;
      if (terms.length) {
        const hay = text.toLowerCase();
        score = terms.filter(term => hay.includes(term)).length;
        if (!score) continue;   // a query with no term present is not a match
      }
      out.push({
        sessionId: sid,
        file: f,   // the log's file name and the message's index: which part of the log it's in
        msg,
        who: m.role === 'user' ? (m.speaker || 'them') : 'me',
        when: Number.isFinite(t) ? t : 0,
        score,
        text,
      });
    }
  }
  out.sort((a, b) => (b.score - a.score) || (b.when - a.when));
  let n = Math.min(200, Math.max(1, Number(limit) || 8));
  while (!terms.length && n < out.length && out[n].when === out[n - 1].when) n++;
  const shown = out.slice(0, n);
  onLeft?.(out.slice(shown.length).filter((m) => m.score === shown.at(-1)?.score).length);
  return shown;
}
