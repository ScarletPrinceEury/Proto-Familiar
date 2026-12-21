// The whole hearing path through the REAL audio worker and REAL models: speech
// with a car passing through it, then a car with nobody talking (0.14.167).
//
// Needs the installed models, which worktrees and CI don't have, so it runs
// only when pointed at a models folder (read-only):
//   PF_REAL_MODELS_DIR=C:/path/to/Proto-Familiar/models/audio node --test tests/call-hearing-real.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createAudioWorker } from '../src/voice/audio-worker-host.js';
import { cleanTranscriptCaptions } from '../src/voice/voice-speech.js';

const MODELS = process.env.PF_REAL_MODELS_DIR || '';
const need = ['asr-streaming-en', 'asr-offline-whisper', 'vad-silero', 'asr-offline/test_wavs/en.wav'];
const ready = MODELS && need.every((p) => existsSync(path.join(MODELS, p)));

test('real worker: a car through a sentence still gives the words; a car alone gives nothing', { skip: ready ? false : 'set PF_REAL_MODELS_DIR to an installed models/audio to run' }, async () => {
  const sherpa = createRequire(import.meta.url)('sherpa-onnx-node');
  const RATE = 16000;
  const speech = sherpa.readWave(path.join(MODELS, 'asr-offline/test_wavs/en.wav')).samples;
  let seed = 7;
  const white = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff * 2 - 1; };
  const rms = (a) => Math.sqrt(a.reduce((n, x) => n + x * x, 0) / a.length);
  const N = 22 * RATE;
  const track = new Float32Array(N);
  // Broadband wind level with the speech, and two cars louder than it.
  let b0 = 0, b1 = 0;
  const wind = new Float32Array(N).map(() => { const w = white(); b0 = 0.997 * b0 + 0.03 * w; b1 = 0.95 * b1 + 0.05 * w; return b0 + b1 + 0.05 * w; });
  const speechGain = 0.08 / rms(speech);
  const sp = speech.map((x) => x * speechGain);
  const windGain = 0.08 / rms(wind);
  for (let i = 0; i < N; i++) {
    const t = i / RATE;
    const cars = Math.exp(-0.5 * ((t - 4.5) / 1.4) ** 2) + Math.exp(-0.5 * ((t - 16) / 1.4) ** 2);
    track[i] = wind[i] * windGain * (1 + 1.4 * cars);
  }
  for (let i = 0; i < sp.length; i++) track[2 * RATE + i] += sp[i];   // speech 2–9 s; the 16 s car is alone

  const w = createAudioWorker({ requestTimeoutMs: 180000 });
  const finals = [];
  w.on((f) => { if (f?.message?.op === 'asr-final') finals.push(f.message); });
  try {
    assert.equal((await w.request({ op: 'load', role: 'asr-streaming', modelDir: path.join(MODELS, 'asr-streaming-en') }, { timeoutMs: 120000 }))?.ok, true);
    assert.equal((await w.request({ op: 'load', role: 'asr-offline', modelDir: path.join(MODELS, 'asr-offline-whisper'), kind: 'whisper', language: 'en', precision: 'compact' }, { timeoutMs: 180000 }))?.ok, true);
    const open = await w.request({ op: 'asrStream', streamId: 1, offlineFinal: true, vadModelDir: path.join(MODELS, 'vad-silero') });
    assert.equal(open.vad, true, 'the speech detector loaded for the stream');
    for (let i = 0; i < N; i += 320) {
      const f = track.subarray(i, Math.min(N, i + 320));
      const pcm = Buffer.alloc(f.length * 2);
      for (let j = 0; j < f.length; j++) pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(f[j] * 32767))), j * 2);
      await w.sendPcm(1, pcm);
    }
    await w.request({ op: 'asrStreamStop', streamId: 1 }, { timeoutMs: 180000 });
    const spoken = finals.map((m) => cleanTranscriptCaptions(m.text ?? '', { vadMissed: m.vadMissed === true }).text).filter(Boolean);
    assert.equal(spoken.length, 1, `one piece with words, got ${JSON.stringify(finals.map((m) => m.text))}`);
    // Whisper mishears a word or two at this noise level; the sentence is there.
    assert.match(spoken[0], /called for the boy/i);
    assert.match(spoken[0], /presented him/i);
    assert.ok(finals.every((m) => m.vad === true), 'every piece came from the speech detector');
  } finally {
    await w.stop?.();
  }
});
