// The offline-ASR model choice: SenseVoice default, opt-in Whisper/Parakeet,
// and the per-family recogniser config the worker builds. Pure — no engine, no
// real model — so the branching that would otherwise only prove out on a live
// download is verified here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { offlineAsrChoice, DEFAULT_OFFLINE_ASR, OFFLINE_ASR_MODELS, offlineRecognizerConfig } from '../src/voice/offline-asr-models.js';

const at = (f) => `/m/${f}`;

test('offlineAsrChoice: default is sensevoice; unknown/empty falls back; known keys resolve', () => {
  assert.equal(offlineAsrChoice({}).key, DEFAULT_OFFLINE_ASR);
  assert.equal(offlineAsrChoice({ voiceOfflineAsrModel: 'nonsense' }).key, 'sensevoice');
  assert.equal(offlineAsrChoice({ voiceOfflineAsrModel: 'WHISPER' }).key, 'whisper');   // case-insensitive
  assert.equal(offlineAsrChoice({ voiceOfflineAsrModel: 'parakeet' }).key, 'parakeet');
  // Each has a distinct per-model dir so switching never overwrites another.
  const dirs = Object.values(OFFLINE_ASR_MODELS).map((m) => m.dir);
  assert.equal(new Set(dirs).size, dirs.length);
});

test('offlineRecognizerConfig: SenseVoice (default + unknown kind) uses the senseVoice block', () => {
  const files = ['model.int8.onnx', 'tokens.txt'];
  for (const kind of ['sensevoice', 'nonsense', undefined]) {
    const cfg = offlineRecognizerConfig({ kind, files, at });
    assert.ok(cfg.modelConfig.senseVoice, `${kind} → senseVoice`);
    assert.equal(cfg.modelConfig.senseVoice.model, '/m/model.int8.onnx');
    assert.equal(cfg.modelConfig.tokens, '/m/tokens.txt');
    assert.equal(cfg.featConfig.sampleRate, 16000);
  }
});

test('offlineRecognizerConfig: Whisper discovers encoder/decoder, detects language, transcribes', () => {
  const files = ['tiny-encoder.int8.onnx', 'tiny-decoder.int8.onnx', 'tokens.txt'];
  const cfg = offlineRecognizerConfig({ kind: 'whisper', files, at });
  assert.deepEqual(cfg.modelConfig.whisper, { encoder: '/m/tiny-encoder.int8.onnx', decoder: '/m/tiny-decoder.int8.onnx', language: '', task: 'transcribe' });
  assert.ok(!cfg.modelConfig.senseVoice && !cfg.modelConfig.transducer);
});

test('offlineRecognizerConfig: real whisper layout — prefixed tokens + both precisions → int8 preferred', () => {
  // The actual sherpa-onnx-whisper-small archive (strip=1): fp32 AND int8 side by
  // side, and tokens is `small-tokens.txt`, not `tokens.txt`. Verified against the
  // downloaded archive; the old code hard-coded `tokens.txt` and took whichever
  // encoder readdir returned first (often the heavy fp32).
  const files = ['small-encoder.onnx', 'small-encoder.int8.onnx', 'small-decoder.onnx', 'small-decoder.int8.onnx', 'small-tokens.txt', 'test_wavs'];
  const cfg = offlineRecognizerConfig({ kind: 'whisper', files, at });
  assert.equal(cfg.modelConfig.tokens, '/m/small-tokens.txt', 'discovers the prefixed tokens file');
  assert.equal(cfg.modelConfig.whisper.encoder, '/m/small-encoder.int8.onnx', 'prefers the int8 encoder over fp32');
  assert.equal(cfg.modelConfig.whisper.decoder, '/m/small-decoder.int8.onnx', 'prefers the int8 decoder over fp32');
});

test('offlineRecognizerConfig: Parakeet builds a transducer from encoder/decoder/joiner', () => {
  const files = ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'];
  const cfg = offlineRecognizerConfig({ kind: 'parakeet', files, at });
  assert.deepEqual(cfg.modelConfig.transducer, { encoder: '/m/encoder.int8.onnx', decoder: '/m/decoder.int8.onnx', joiner: '/m/joiner.int8.onnx' });
});

test('offlineRecognizerConfig: a missing required file throws a clear, family-named error', () => {
  assert.throws(() => offlineRecognizerConfig({ kind: 'whisper', files: ['tokens.txt'], at }), /whisper/);
  assert.throws(() => offlineRecognizerConfig({ kind: 'parakeet', files: ['encoder.onnx', 'decoder.onnx', 'tokens.txt'], at }), /parakeet/);
});

// ── call language + compact/full copy (0.14.167) ────────────────────────────
import { offlineAsrPrecision } from '../src/voice/offline-asr-models.js';

const atM = (f) => `/m/${f}`;
const BOTH = ['small-encoder.onnx', 'small-encoder.int8.onnx', 'small-decoder.onnx', 'small-decoder.int8.onnx', 'small-tokens.txt'];

test('offlineRecognizerConfig: Whisper takes the call language; empty or junk means detect', () => {
  assert.equal(offlineRecognizerConfig({ kind: 'whisper', files: BOTH, at: atM, language: 'en' }).modelConfig.whisper.language, 'en');
  assert.equal(offlineRecognizerConfig({ kind: 'whisper', files: BOTH, at: atM, language: 'de' }).modelConfig.whisper.language, 'de');
  assert.equal(offlineRecognizerConfig({ kind: 'whisper', files: BOTH, at: atM, language: '' }).modelConfig.whisper.language, '');
  assert.equal(offlineRecognizerConfig({ kind: 'whisper', files: BOTH, at: atM, language: 'en; rm -rf' }).modelConfig.whisper.language, '');
});

test('offlineRecognizerConfig: SenseVoice only pins a language it knows', () => {
  const sv = ['model.int8.onnx', 'tokens.txt'];
  assert.equal(offlineRecognizerConfig({ kind: 'sensevoice', files: sv, at: atM, language: 'en' }).modelConfig.senseVoice.language, 'en');
  assert.equal(offlineRecognizerConfig({ kind: 'sensevoice', files: sv, at: atM, language: 'de' }).modelConfig.senseVoice.language, '');
});

test('offlineRecognizerConfig: compact loads the int8 copy, full the fp32 one; each falls back to the other', () => {
  const compact = offlineRecognizerConfig({ kind: 'whisper', files: BOTH, at: atM, precision: 'compact' }).modelConfig.whisper;
  assert.equal(compact.encoder, '/m/small-encoder.int8.onnx');
  assert.equal(compact.decoder, '/m/small-decoder.int8.onnx');
  const full = offlineRecognizerConfig({ kind: 'whisper', files: BOTH, at: atM, precision: 'full' }).modelConfig.whisper;
  assert.equal(full.encoder, '/m/small-encoder.onnx');
  assert.equal(full.decoder, '/m/small-decoder.onnx');
  const onlyInt8 = ['small-encoder.int8.onnx', 'small-decoder.int8.onnx', 'small-tokens.txt'];
  assert.equal(offlineRecognizerConfig({ kind: 'whisper', files: onlyInt8, at: atM, precision: 'full' }).modelConfig.whisper.encoder, '/m/small-encoder.int8.onnx');
  const onlyFull = ['small-encoder.onnx', 'small-decoder.onnx', 'small-tokens.txt'];
  assert.equal(offlineRecognizerConfig({ kind: 'whisper', files: onlyFull, at: atM, precision: 'compact' }).modelConfig.whisper.encoder, '/m/small-encoder.onnx');
});

test('offlineAsrPrecision: full only when asked for, compact otherwise', () => {
  assert.equal(offlineAsrPrecision({ voiceOfflineAsrPrecision: 'full' }), 'full');
  assert.equal(offlineAsrPrecision({ voiceOfflineAsrPrecision: 'FULL ' }), 'full');
  assert.equal(offlineAsrPrecision({ voiceOfflineAsrPrecision: 'compact' }), 'compact');
  assert.equal(offlineAsrPrecision({}), 'compact');
  assert.equal(offlineAsrPrecision(null), 'compact');
});
