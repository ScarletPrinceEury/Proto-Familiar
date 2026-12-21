/**
 * call-asr-options.js — how a call hears my human: the recogniser options both
 * call surfaces (Discord voice, the web call) hand the call engine. One source,
 * so a change to how calls listen can't land on one surface and miss the other.
 *
 *   - the accurate model the ward picked (falling back to SenseVoice), its
 *     compact/full copy, and the call language from the same picker that chooses
 *     the live model;
 *   - the Silero speech detector, which cuts pieces where the speech is
 *     (0.14.167; off with PROTO_FAMILIAR_VOICE_CALL_VAD_DISABLED=1, which puts
 *     the cuts back on the live recogniser's endpoint);
 *   - the call log (call-events.js).
 */

import path from 'node:path';
import { MODELS_SUBDIR } from './voice-fetch.js';
import { resolveOfflineAsr, voiceOfflineAsrEnabled, ensureOfflineAsrModel } from './voice-transcribe.js';
import { offlineAsrPrecision } from './offline-asr-models.js';
import { logCallEvent } from './call-events.js';

/**
 * The ward's call language, defaulting to English.
 *
 * `voiceAsrLanguage` is the one canonical setting — synced from the picker in
 * the voice pane. (An earlier `voiceLanguage` fallback was dropped: nothing
 * ever wrote it, so it only invited a second, drifting source of truth.)
 */
export function callAsrLanguage(settings) {
  const l = String(settings?.voiceAsrLanguage ?? 'en').toLowerCase().trim();
  return /^[a-z]{2}$/.test(l) ? l : 'en';
}

export function callVadDisabled() {
  return process.env.PROTO_FAMILIAR_VOICE_CALL_VAD_DISABLED === '1';
}

/**
 * @param {{rootDir: string, readSettings: () => object, log?: function, surface: string}} deps
 * @returns the engine options for the accurate model, the detector and the log
 */
export function callAsrOptions({ rootDir, readSettings, log = () => {}, surface }) {
  return {
    streamingModelDir: path.join(rootDir, MODELS_SUBDIR, `asr-streaming-${callAsrLanguage(readSettings())}`),
    // The ward's selected offline model, resolved at call start; falls back to
    // SenseVoice when the chosen upgrade isn't downloaded yet (deferred opt-in).
    offlineModelDir:  () => resolveOfflineAsr(readSettings()).dir,
    offlineModelKind: () => resolveOfflineAsr(readSettings()).kind,
    offlineLanguage:  () => callAsrLanguage(readSettings()),
    offlinePrecision: () => offlineAsrPrecision(readSettings()),
    offlineFinal: () => voiceOfflineAsrEnabled(readSettings()),
    ensureOffline: () => ensureOfflineAsrModel({ rootDir, log }),
    vadModelDir: () => (callVadDisabled() ? '' : path.join(rootDir, MODELS_SUBDIR, 'vad-silero')),
    recordEvent: (entry) => { logCallEvent({ surface, ...entry }, { rootDir }).catch(() => {}); },
  };
}
