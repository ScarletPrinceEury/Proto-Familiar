/**
 * unreachable.js — the app tells my human when no model can answer (ward-approved,
 * 0.14.169).
 *
 * A failed safety check looks exactly like a calm one from the outside: nothing
 * arrives. So when a safety check, or a reply to my human on Discord or in a
 * call, has failed on EVERY connection worth trying (fullConnectionChain), the
 * app says so itself. No model is involved: the text is built here and goes out
 * like any outbox item, as a web banner and a Discord message.
 *
 *   - once when it starts, with what each connection said;
 *   - at high or severe concern the same message carries the crisis resources;
 *     if concern first gets there while the outage is already on, one more
 *     message brings them;
 *   - once when a connection answers again.
 *
 * It never contacts anyone else. While it's on, a small probe asks the
 * connections now and then, so "it's back" doesn't wait for the next message.
 *
 * The state is on disk (tomes/.unreachable.json), so a restart in the middle
 * neither repeats the alert nor forgets to say it's over. Off in Connections &
 * models, or hard-off with PROTO_FAMILIAR_UNREACHABLE_ALERT_DISABLED=1. Inert
 * until configureUnreachable() runs at boot. Nothing here ever throws.
 */
import path from 'node:path';
import { REPO_ROOT } from '../../repo-root.js';
import { readJsonStateSync, writeJsonState, runtimeStatePath } from '../util/json-state.js';
import { failureReason } from '../util/connection-chain.js';
import { crisisResourcesText } from './crisis-lines.js';

export const PROBE_EVERY_MS = 10 * 60_000;
export const PROBE_SLOW_EVERY_MS = 30 * 60_000;   // after the first hour
const NEEDS_RESOURCES = new Set(['high', 'severe']);

let _deps = null;          // { send, getTier, probe, readSettings, file, now, log }
let _state = null;         // { since, where, tries, resources } while it's on, else null
let _timer = null;
let _queue = Promise.resolve();

export function unreachableAlertEnabled(settings) {
  return process.env.PROTO_FAMILIAR_UNREACHABLE_ALERT_DISABLED !== '1' && settings?.unreachableAlertEnabled !== false;
}

/** The message when it starts (or when concern rises while it's on). Pure. */
export function unreachableMessage({ name = 'Your Familiar', tries = [], where = '', resources = null, again = false }) {
  const said = tries.map((t) => `- ${t.connection}: ${failureReason(t)}`);
  return {
    title: again ? `App notice: ${name} still can't be reached` : `App notice: ${name} can't answer right now`,
    body: [
      again
        ? `No connection has answered yet, so ${name} can't reply or check on you.`
        : `${tries.length > 1 ? 'None of your saved connections answered' : 'Your connection didn\'t answer'}${where ? ` ${where}` : ''}, so ${name} can't reply or check on you until one does.`,
      ...(said.length ? ['', ...said] : []),
      '', 'You\'ll get a message when one answers again.',
      ...(resources ? ['', resources] : []),
    ].join('\n'),
  };
}

function lasted(ms) {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `${min} minute${min === 1 ? '' : 's'}`;
  const h = Math.round(min / 60);
  return `${h} hour${h === 1 ? '' : 's'}`;
}

/** The message when a connection answers again. Pure. */
export function reachableMessage({ name = 'Your Familiar', connection = '', ms = 0 }) {
  return {
    title: `App notice: ${name} can answer again`,
    body: `${connection ? `${connection} is` : 'A connection is'} answering. It was out for about ${lasted(ms)}.`,
  };
}

const step = (fn) => { _queue = _queue.then(fn).catch((err) => { _deps?.log?.(`failed: ${err?.message ?? err}`); }); return _queue; };
const settings = () => { try { return _deps.readSettings() ?? {}; } catch { return {}; } };
const nameOf = (s) => String(s?.charName ?? '').trim() || 'Your Familiar';

async function save(state) {
  _state = state;
  await writeJsonState(_deps.file, state ?? {});
}

// Sent first, remembered after: a message that couldn't go out is tried again at
// the next failure (or success) instead of counting as said.
async function send(since, kindOfMessage, msg) {
  await _deps.send({
    kind: 'unreachable', originId: `unreachable-${since}-${kindOfMessage}`, onceForOrigin: true, ...msg,
  });
}

function armProbe() {
  if (_timer || !_state || !_deps?.probe) return;
  const every = _deps.now() - _state.since < 60 * 60_000 ? PROBE_EVERY_MS : PROBE_SLOW_EVERY_MS;
  _timer = setTimeout(async () => {
    _timer = null;
    if (!_state) return;
    let conn = null;
    try { conn = await _deps.probe(); } catch { /* still out */ }
    if (conn) await noteAnswered({ connection: conn });
    armProbe();
  }, every);
  _timer.unref?.();
}

/** Wire it up at boot; picks up an outage a restart interrupted. */
export function configureUnreachable({ send: sendFn, getTier = async () => null, probe = null, readSettings, file, now = Date.now, log = () => {} } = {}) {
  _deps = { send: sendFn, getTier, probe, readSettings, now, log, file: file ?? runtimeStatePath(path.join(REPO_ROOT, 'tomes', '.unreachable.json'), 'unreachable.json') };
  const held = readJsonStateSync(_deps.file, {});
  _state = Number.isFinite(held?.since) ? held : null;
  armProbe();
}

/** Tests: stop the timer and forget everything. */
export function __resetUnreachableForTest() {
  if (_timer) clearTimeout(_timer);
  _timer = null; _state = null; _deps = null; _queue = Promise.resolve();
}

/**
 * Every connection worth trying just failed. `tries` is what each one did
 * (chainCaller's onCall entries), `where` finishes the sentence ("when you wrote
 * on Discord"), `tier` the concern level when the caller knows it.
 */
export function noteNobodyAnswered({ tries = [], where = '', tier = null } = {}) {
  if (!_deps) return Promise.resolve();
  return step(async () => {
    const s = settings();
    const failed = [...new Map(tries.filter((t) => t && !t.ok).map((t) => [`${t.connection}|${t.model}`, t])).values()];
    if (!unreachableAlertEnabled(s) || !failed.length || tries.some((t) => t?.ok)) return;
    const level = tier ?? await Promise.resolve(_deps.getTier()).catch(() => null);
    const resources = NEEDS_RESOURCES.has(level) ? crisisResourcesText(s.wardTimeZone ?? null) : null;
    if (!_state) {
      const since = _deps.now();
      _deps.log(`no connection answered (${failed.map((t) => t.connection).join(', ')}) — telling my human`);
      await send(since, 'start', unreachableMessage({ name: nameOf(s), tries: failed, where, resources }));
      await save({ since, where, tries: failed.map(({ connection, provider, model, error }) => ({ connection, provider, model, error })), resources: !!resources });
    } else if (resources && !_state.resources) {
      await send(_state.since, 'resources', unreachableMessage({ name: nameOf(s), tries: failed, resources, again: true }));
      await save({ ..._state, resources: true });
    }
    armProbe();
  });
}

/** Some connection answered. Cheap when nothing was wrong. */
export function noteAnswered({ connection = '' } = {}) {
  if (!_deps || (!_state)) return Promise.resolve();
  return step(async () => {
    if (!_state) return;
    const s = settings();
    const ms = _deps.now() - _state.since;
    if (unreachableAlertEnabled(s)) await send(_state.since, 'back', reachableMessage({ name: nameOf(s), connection, ms }));
    _deps.log(`${connection || 'a connection'} answers again after ${lasted(ms)}`);
    if (_timer) { clearTimeout(_timer); _timer = null; }
    await save(null);
  });
}
