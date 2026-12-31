// cache-rates.js — how well each provider's cache works for us, from the request
// log (model-log.js). (0.14.193)
//
// Two rates, because the plain one mixes two things:
//   - `share`: how much of everything we sent came from the cache. It also drops
//     when the request itself was new, which no provider can help.
//   - `kept`: the same, but only over what the provider could have had: the part
//     that was identical to the last request from the same place, when that was
//     at most five minutes ago. This is the one to compare providers by.
// A request whose provider didn't say what came from its cache is only counted.

import { readModelCalls } from './model-log.js';
import { wardLocalNowISO } from '../../relative-time.js';

const REMEMBERED_S = 5 * 60;
const DAY_MS = 86_400_000;

const pct = (part, whole) => (whole > 0 ? Math.round((100 * part) / whole) : null);

/** Tokens of one request that the provider could have had in its cache. */
export function repeatedTokens({ in: input, chars, sameStart, sinceLast }) {
  if (!(input > 0) || !(chars > 0) || !(sameStart > 0)) return 0;
  if (sinceLast == null || sinceLast > REMEMBERED_S) return 0;
  return Math.round(input * Math.min(1, sameStart / chars));
}

/** Rows of the request log → { providers, days }, biggest provider and newest day first. */
export function cacheRates(rows, { timeZone = null } = {}) {
  const tally = (groups, key, base, r) => {
    if (!groups.has(key)) groups.set(key, { ...base, requests: 0, unsaid: 0, input: 0, cached: 0, repeated: 0, keptTokens: 0 });
    const g = groups.get(key);
    if (r.cached == null) { g.unsaid++; return; }
    const repeated = repeatedTokens(r);
    g.requests++;
    g.input += r.in;
    g.cached += Math.min(r.cached, r.in);
    g.repeated += repeated;
    g.keptTokens += Math.min(r.cached, repeated);
  };
  const providers = new Map(), days = new Map();
  for (const r of rows ?? []) {
    if (!(r?.in > 0) || !r.provider || !r.at) continue;
    const day = wardLocalNowISO(timeZone, Date.parse(r.at)).slice(0, 10);
    tally(providers, r.provider, { provider: r.provider }, r);
    tally(days, `${day}|${r.provider}`, { day, provider: r.provider }, r);
  }
  const finish = (g) => ({ ...g, share: pct(g.cached, g.input), kept: pct(g.keptTokens, g.repeated) });
  return {
    providers: [...providers.values()].map(finish).sort((a, b) => b.input - a.input),
    days: [...days.values()].map(finish).sort((a, b) => b.day.localeCompare(a.day) || b.input - a.input),
  };
}

/** The last `days` days from the log on disk. Never throws. */
export async function readCacheRates({ days = 7, timeZone = null, now = Date.now(), file } = {}) {
  const since = now - days * DAY_MS;
  const rows = await readModelCalls({ limit: Infinity, ...(file ? { file } : {}) });
  return cacheRates(rows.filter((r) => Date.parse(r?.at) >= since), { timeZone });
}
