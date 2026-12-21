// No test may build a path into the repo's real models/ folder. On 2026-10-29 a
// test that placed fake model files in models/audio and wiped them afterwards
// ran in the main checkout and deleted the ward's installed Whisper and
// SenseVoice; calls fell back to the tiny live recogniser for weeks. Tests that
// need model files make a temp folder and pass it in (see
// offline-asr-resolve.test.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TESTS = path.dirname(fileURLToPath(import.meta.url));
const SELF = path.basename(fileURLToPath(import.meta.url));

// A path joined from the repo root (however it's named) into 'models', or the
// exported real model dirs. Narrow on purpose: string literals like
// '/models/stream' handed to stubs are not the real folder.
const REAL_MODELS = [
  /path\.(?:join|resolve)\(\s*(?:REPO_ROOT|ROOT|ROOT_DIR|repoRoot|rootDir)\s*,\s*['"]models['"]/,
  /\b(?:ASR_MODEL_DIR|AUDIO_MODELS_DIR)\b/,
];

function testFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) out.push(...testFiles(p));
    else if (/\.(?:mjs|js)$/.test(name) && name !== SELF) out.push(p);
  }
  return out;
}

test('no test builds a path into the real models folder', () => {
  const hits = [];
  for (const f of testFiles(TESTS)) {
    const src = readFileSync(f, 'utf8');
    for (const re of REAL_MODELS) if (re.test(src)) hits.push(`${path.relative(TESTS, f)} (${re.source.slice(0, 40)}…)`);
  }
  assert.deepEqual(hits, [], `these tests reach the real models/ folder; give them a temp folder instead:\n${hits.join('\n')}`);
});
