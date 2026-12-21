/**
 * call-vad.js — cut a live call stream into pieces where my human actually
 * speaks, using the Silero speech detector (0.14.167).
 *
 * Before this, the piece the accurate recogniser (Whisper/SenseVoice) re-read
 * was cut wherever the tiny 20 M live recogniser decided the utterance ended.
 * That model hears speech under street noise as silence, so it cut mid-sentence
 * and handed Whisper clips that were mostly wind and traffic; Whisper then wrote
 * a caption of the noise ("(air whooshing)", "[static]") in place of the words.
 * Silero is trained to tell a voice from noise, so its pieces start and end with
 * the speech, and Whisper gets the speech with a little padding either side.
 *
 * The detector is INJECTED (anything with sherpa's Vad surface: acceptWaveform,
 * isEmpty, front, pop, flush, reset), so this is tested with a fake and the
 * worker hands it the real engine's Vad.
 *
 *   const seg = createCallSegmenter({ vad });
 *   seg.push(float32Samples)  → [{ clip, speechSec }]   pieces that just finished
 *   seg.flush()               → { pieces: [...], fallback }   at a stop
 *
 * `fallback` is everything heard since the last piece (capped), returned only
 * when the detector found no speech at all since the previous stop: the
 * accurate recogniser still reads it, so a voice the detector missed is never
 * thrown away unheard.
 */

export const CALL_VAD = Object.freeze({
  sampleRate: 16000,
  windowSize: 512,          // Silero v5 at 16 kHz takes 512-sample windows
  threshold: 0.5,
  minSilenceDuration: 0.5,  // a natural pause ends a piece
  minSpeechDuration: 0.25,
  maxSpeechDuration: 20,    // stays inside Whisper's 30 s window
  padSec: 0.25,             // context kept either side of a piece
  holdSec: 28,              // raw audio kept for padding and the fallback
});

/** The Silero config for a call stream, given the model file. */
export function callVadConfig(modelPath, v = CALL_VAD) {
  return {
    sileroVad: {
      model: modelPath,
      threshold: v.threshold,
      minSilenceDuration: v.minSilenceDuration,
      minSpeechDuration: v.minSpeechDuration,
      maxSpeechDuration: v.maxSpeechDuration,
      windowSize: v.windowSize,
    },
    sampleRate: v.sampleRate,
    numThreads: 1,
    debug: false,
  };
}

/** Join clips with a short gap of silence between them. */
export function joinClips(clips, gapSamples = 0) {
  const parts = clips.filter((c) => c && c.length);
  if (parts.length === 1) return parts[0];
  const total = parts.reduce((n, c) => n + c.length, 0) + gapSamples * Math.max(0, parts.length - 1);
  const out = new Float32Array(total);
  let o = 0;
  parts.forEach((c, i) => { if (i) o += gapSamples; out.set(c, o); o += c.length; });
  return out;
}

export function createCallSegmenter({ vad, config = CALL_VAD } = {}) {
  if (!vad) throw new Error('createCallSegmenter: a vad is required');
  const rate = config.sampleRate;
  const win = config.windowSize;
  const pad = Math.round(config.padSec * rate);
  const holdCap = Math.round(config.holdSec * rate);

  let fed = 0;                       // samples handed to the detector so far (absolute index)
  let partial = new Float32Array(0); // < one window, waiting for the rest
  // Raw audio ring addressed by absolute sample index: it holds the last
  // `holdCap` samples heard, i.e. [heard - held, heard).
  const ring = new Float32Array(holdCap);
  let heard = 0;                     // absolute samples written to the ring
  let lastPieceEnd = 0;              // absolute index where the last piece ended
  let piecesSinceStop = 0;
  const held = () => Math.min(heard, holdCap);

  function keep(samples) {
    let src = samples;
    if (src.length > holdCap) { heard += src.length - holdCap; src = src.subarray(src.length - holdCap); }
    let w = heard % holdCap;
    const first = Math.min(src.length, holdCap - w);
    ring.set(src.subarray(0, first), w);
    if (first < src.length) ring.set(src.subarray(first), 0);
    heard += src.length;
  }

  function rawRange(start, end) {
    const s = Math.max(start, heard - held());
    const e = Math.min(end, heard);
    if (e <= s) return null;
    const out = new Float32Array(e - s);
    const a = s % holdCap;
    const first = Math.min(out.length, holdCap - a);
    out.set(ring.subarray(a, a + first), 0);
    if (first < out.length) out.set(ring.subarray(0, out.length - first), first);
    return out;
  }

  function drain() {
    const out = [];
    while (!vad.isEmpty()) {
      const seg = vad.front();
      vad.pop();
      const samples = seg?.samples;
      if (!samples || !samples.length) continue;
      const start = Number.isFinite(seg.start) ? seg.start : null;
      // Prefer the raw audio with padding; fall back to the detector's own copy.
      let clip = null;
      if (start !== null) clip = rawRange(start - pad, start + samples.length + pad);
      if (!clip || clip.length < samples.length) clip = Float32Array.from(samples);
      out.push({ clip, speechSec: samples.length / rate });
      lastPieceEnd = start !== null ? start + samples.length : fed;
      piecesSinceStop++;
    }
    return out;
  }

  return {
    /** Feed samples; returns any pieces the detector just finished. */
    push(samples) {
      if (!samples || !samples.length) return [];
      keep(samples);
      let buf = samples;
      if (partial.length) {
        buf = new Float32Array(partial.length + samples.length);
        buf.set(partial, 0); buf.set(samples, partial.length);
      }
      let i = 0;
      for (; i + win <= buf.length; i += win) { vad.acceptWaveform(buf.subarray(i, i + win)); fed += win; }
      partial = buf.slice(i);
      return drain();
    },

    /**
     * End of a stretch (Discord speaking-end, push-to-talk release, hang-up):
     * finish any piece in progress. If no piece was found since the previous
     * stop, `fallback` carries what was heard since then so it can still be read.
     */
    flush() {
      if (partial.length) {
        const last = new Float32Array(win);
        last.set(partial, 0);
        vad.acceptWaveform(last);
        fed += partial.length;
        partial = new Float32Array(0);
      }
      try { vad.flush(); } catch { /* an engine without flush: pieces still drain */ }
      const pieces = drain();
      const fallback = piecesSinceStop === 0 ? rawRange(lastPieceEnd, heard) : null;
      piecesSinceStop = 0;
      try { vad.reset(); } catch { /* */ }
      // The detector's indices restart after a reset; keep ours in step.
      heard = 0; fed = 0; lastPieceEnd = 0;
      return { pieces, fallback: fallback && fallback.length ? fallback : null };
    },
  };
}
