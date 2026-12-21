// resolveOfflineAsr: use the ward's selected model when it's downloaded, else
// fall back to SenseVoice, else none — so choosing an upgrade that isn't
// fetched yet never breaks a call (the deferred-opt-in promise).
//
// Every case works in its own temp folder. This file used to place fake model
// files in the REAL models/audio and wipe them afterwards, which deleted the
// ward's installed recognisers when the suite ran in the main checkout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fsp } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { resolveOfflineAsr, offlineAsrModelPresent, offlineAsrInstallState } from '../src/voice/voice-transcribe.js';

async function tempAudio() { return fsp.mkdtemp(path.join(os.tmpdir(), 'pf-asr-')); }
async function place(audioDir, dir, files) {
  const d = path.join(audioDir, dir);
  await fsp.mkdir(d, { recursive: true });
  for (const f of files) await fsp.writeFile(path.join(d, f), 'x');
}

test('resolveOfflineAsr: selected whisper present → uses whisper; absent → falls back to sensevoice', async () => {
  const audioDir = await tempAudio();
  try {
    await place(audioDir, 'asr-offline', ['model.int8.onnx', 'tokens.txt']);
    // whisper selected but not downloaded → fall back to sensevoice, flagged
    let r = resolveOfflineAsr({ voiceOfflineAsrModel: 'whisper' }, { audioDir });
    assert.equal(r.usingKey, 'sensevoice');
    assert.equal(r.selectedKey, 'whisper');
    assert.equal(r.fellBack, true);
    assert.equal(r.kind, 'sensevoice');
    assert.equal(r.dir, path.join(audioDir, 'asr-offline'));
    // now download whisper → it wins. The REAL sherpa-onnx layout: files are
    // prefixed and tokens is `small-tokens.txt`, not `tokens.txt` — the detector
    // must match that or a downloaded whisper reads as absent (the bug this fixes).
    await place(audioDir, 'asr-offline-whisper', ['small-encoder.int8.onnx', 'small-decoder.int8.onnx', 'small-tokens.txt']);
    r = resolveOfflineAsr({ voiceOfflineAsrModel: 'whisper' }, { audioDir });
    assert.equal(r.usingKey, 'whisper');
    assert.equal(r.kind, 'whisper');
    assert.equal(r.fellBack, false);
    assert.ok(offlineAsrModelPresent({ voiceOfflineAsrModel: 'whisper' }, { audioDir }));
    assert.deepEqual(offlineAsrInstallState({ audioDir }), { sensevoice: true, whisper: true, parakeet: false });
  } finally { await fsp.rm(audioDir, { recursive: true, force: true }); }
});

test('resolveOfflineAsr: a downloaded parakeet (plain tokens.txt, int8 transducer files) is detected', async () => {
  const audioDir = await tempAudio();
  try {
    await place(audioDir, 'asr-offline-parakeet', ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']);
    const r = resolveOfflineAsr({ voiceOfflineAsrModel: 'parakeet' }, { audioDir });
    assert.equal(r.usingKey, 'parakeet');
    assert.equal(r.kind, 'parakeet');
    assert.equal(r.present, true);
  } finally { await fsp.rm(audioDir, { recursive: true, force: true }); }
});

test('resolveOfflineAsr: nothing downloaded → present:false (call uses streaming text)', async () => {
  const audioDir = await tempAudio();
  try {
    const r = resolveOfflineAsr({ voiceOfflineAsrModel: 'parakeet' }, { audioDir });
    assert.equal(r.present, false);
    assert.equal(r.selectedKey, 'parakeet');
  } finally { await fsp.rm(audioDir, { recursive: true, force: true }); }
});
