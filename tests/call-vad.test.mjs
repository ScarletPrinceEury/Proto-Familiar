// call-vad.js: pieces are cut where the speech detector hears speech, padded
// from the raw audio, and a stretch the detector heard no speech in is still
// handed back whole at a stop so it can be read (0.14.167).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCallSegmenter, joinClips, callVadConfig, CALL_VAD } from '../src/voice/call-vad.js';

const RATE = 16000;

/**
 * A stand-in for sherpa's Vad: a window is speech when its loudest sample is
 * over 0.1; a segment ends after `silenceWindows` quiet windows. Segments carry
 * the absolute start index, like the real one.
 */
function fakeVad({ silenceWindows = 8 } = {}) {
  const windows = [];
  let idx = 0, speaking = false, start = 0, buf = [], quiet = 0;
  const done = [];
  const close = () => { done.push({ start, samples: Float32Array.from(buf) }); speaking = false; buf = []; quiet = 0; };
  return {
    windows,
    acceptWaveform(w) {
      windows.push(w.length);
      let loud = false;
      for (const x of w) if (Math.abs(x) > 0.1) { loud = true; break; }
      if (loud) {
        if (!speaking) { speaking = true; start = idx; buf = []; }
        quiet = 0;
        buf.push(...w);
      } else if (speaking) {
        quiet++;
        if (quiet >= silenceWindows) close(); else buf.push(...w);
      }
      idx += w.length;
    },
    isEmpty: () => done.length === 0,
    front: () => done[0],
    pop: () => { done.shift(); },
    flush() { if (speaking) close(); },
    reset() { idx = 0; speaking = false; buf = []; quiet = 0; },
  };
}

// Every sample encodes its own index, so a clip can be checked for alignment:
// quiet audio is tiny (< 0.1), speech is loud.
// (Float32, as the clips are.) Speech starts on a 512 boundary in every case,
// since the detector marks a start at the window it heard it in.
const valueAt = (i, loud) => Math.fround((loud ? 0.5 : 0) + (i % 1000) / 1e5);
function signal(n, speechFrom = [], offset = 0) {
  const out = new Float32Array(n);
  for (let k = 0; k < n; k++) {
    const i = offset + k;
    const loud = speechFrom.some(([a, b]) => i >= a && i < b);
    out[k] = valueAt(i, loud);
  }
  return out;
}
function pushInChunks(seg, samples, size) {
  const pieces = [];
  for (let i = 0; i < samples.length; i += size) pieces.push(...seg.push(samples.subarray(i, i + size)));
  return pieces;
}

test('the detector only ever gets whole 512-sample windows, whatever size the frames are', () => {
  const vad = fakeVad();
  const seg = createCallSegmenter({ vad });
  pushInChunks(seg, signal(RATE), 300);
  seg.flush();
  assert.ok(vad.windows.length > 0);
  assert.ok(vad.windows.every((n) => n === 512));
});

test('a piece comes back padded from the raw audio, aligned sample for sample', () => {
  const vad = fakeVad();
  const seg = createCallSegmenter({ vad });
  const speech = [[16384, 24576]];               // window-aligned speech
  const pieces = pushInChunks(seg, signal(3 * RATE, speech), 320);
  assert.equal(pieces.length, 1);
  const { clip, speechSec } = pieces[0];
  const pad = Math.round(CALL_VAD.padSec * RATE);
  assert.ok(speechSec >= (24576 - 16384) / RATE, 'speechSec covers the speech');
  assert.equal(clip[0], valueAt(16384 - pad, false), 'starts a pad before the speech');
  assert.equal(clip[pad], valueAt(16384, true), 'the speech starts right after the pad');
  // The trailing pad is whatever had arrived when the piece finished.
  const speechLen = Math.round(speechSec * RATE);
  assert.ok(clip.length >= speechLen + pad && clip.length <= speechLen + 2 * pad);
  assert.equal(clip[clip.length - 1], valueAt(16384 - pad + clip.length - 1, false), 'aligned at the end too');
});

test('quiet audio makes no piece, and a stop hands the whole stretch back for reading', () => {
  const vad = fakeVad();
  const seg = createCallSegmenter({ vad });
  assert.deepEqual(pushInChunks(seg, signal(2 * RATE), 320), []);
  const { pieces, fallback } = seg.flush();
  assert.deepEqual(pieces, []);
  assert.ok(fallback, 'the detector heard nothing, so the stretch is handed back');
  assert.equal(fallback.length, 2 * RATE);
});

test('a stop after a piece hands nothing back: the speech was already read', () => {
  const vad = fakeVad();
  const seg = createCallSegmenter({ vad });
  const pieces = pushInChunks(seg, signal(3 * RATE, [[8192, 16384]]), 320);
  assert.equal(pieces.length, 1);
  const { pieces: tail, fallback } = seg.flush();
  assert.deepEqual(tail, []);
  assert.equal(fallback, null);
});

test('speech still going at a stop finishes as a piece then', () => {
  const vad = fakeVad();
  const seg = createCallSegmenter({ vad });
  assert.deepEqual(pushInChunks(seg, signal(RATE, [[8192, RATE]]), 320), []);
  const { pieces, fallback } = seg.flush();
  assert.equal(pieces.length, 1);
  assert.equal(fallback, null);
});

test('after the keep window wraps, padding still reads the right samples', () => {
  const vad = fakeVad();
  const config = { ...CALL_VAD, holdSec: 1 };     // a 1 s ring, wrapped three times
  const seg = createCallSegmenter({ vad, config });
  const speechAt = 94 * 512;                     // 3.0 s in, on a window boundary
  const pieces = pushInChunks(seg, signal(4 * RATE, [[speechAt, speechAt + 4096]]), 320);
  assert.equal(pieces.length, 1);
  const pad = Math.round(config.padSec * RATE);
  assert.equal(pieces[0].clip[0], valueAt(speechAt - pad, false));
  assert.equal(pieces[0].clip[pad], valueAt(speechAt, true));
});

test('indices restart after a stop, in step with the detector', () => {
  const vad = fakeVad();
  const seg = createCallSegmenter({ vad });
  pushInChunks(seg, signal(RATE), 320);
  seg.flush();                                    // detector reset → index 0
  const pieces = pushInChunks(seg, signal(2 * RATE, [[8192, 12288]]), 320);
  const pad = Math.round(CALL_VAD.padSec * RATE);
  assert.equal(pieces.length, 1);
  assert.equal(pieces[0].clip[pad], valueAt(8192, true));
});

test('joinClips puts a gap of silence between pieces', () => {
  const a = Float32Array.from([1, 1]), b = Float32Array.from([2]);
  assert.deepEqual([...joinClips([a, b], 2)], [1, 1, 0, 0, 2]);
  assert.equal(joinClips([a], 5), a);
});

test('callVadConfig carries the call settings into sherpa\'s Silero shape', () => {
  const c = callVadConfig('/m/silero_vad_v5.onnx');
  assert.equal(c.sileroVad.model, '/m/silero_vad_v5.onnx');
  assert.equal(c.sileroVad.windowSize, 512);
  assert.ok(c.sileroVad.maxSpeechDuration < 30, 'inside Whisper\'s 30 s window');
  assert.equal(c.sampleRate, 16000);
});
