/**
 * crisis-lines.js — the crisis resources text, in one place: the
 * show_crisis_resources tool, its route, and the app's own alert when no model
 * can answer (unreachable.js) all send this.
 *
 * My human's own country comes first, picked from their time zone, so the number
 * that works for them isn't the fourth line down. The rest always follow: a time
 * zone is a guess about where someone is, never a reason to leave a line out.
 */

const LINES = {
  DE: '🇩🇪 **TelefonSeelsorge (Germany):** call **0800 1110111** or **116 123** (free, 24/7)',
  AT: '🇦🇹 **Telefonseelsorge (Austria):** call **142** (24/7)',
  CH: '🇨🇭 **Die Dargebotene Hand (Switzerland):** call **143**',
  US: '🇺🇸 **988 Suicide & Crisis Lifeline (US):** call or text **988**\n🇺🇸 **Crisis Text Line (US):** text HOME to **741741**',
  GB: '🇬🇧 **Samaritans (UK):** call **116 123** (free, 24/7)',
  AU: '🇦🇺 **Lifeline (AU):** call **13 11 14**',
};

const REGIONS = [
  [/^Europe\/(Berlin|Busingen)$/, 'DE'],
  [/^Europe\/Vienna$/, 'AT'],
  [/^Europe\/Zurich$/, 'CH'],
  [/^Europe\/(London|Belfast)$/, 'GB'],
  [/^Australia\//, 'AU'],
  [/^(US\/|America\/(New_York|Chicago|Denver|Los_Angeles|Phoenix|Detroit|Boise|Anchorage|Juneau|Indiana\/|Kentucky\/|North_Dakota\/)|Pacific\/Honolulu)/, 'US'],
];

export function crisisRegion(timeZone) {
  const tz = String(timeZone ?? '');
  return REGIONS.find(([re]) => re.test(tz))?.[1] ?? null;
}

export function crisisResourcesText(timeZone = null) {
  const own = crisisRegion(timeZone);
  const order = ['US', 'GB', 'DE', 'AT', 'CH', 'AU'];
  const keys = own ? [own, ...order.filter((k) => k !== own)] : order;
  return [
    '**Crisis resources — always available:**',
    '',
    ...(own ? [LINES[own]] : []),
    '🆘 **International directory:** https://www.iasp.info/resources/Crisis_Centres/',
    ...keys.filter((k) => k !== own).map((k) => LINES[k]),
    '🌐 **findahelpline.com** — searchable global directory',
  ].join('\n');
}
