// The "Reflection: last ran…" line in the page (public/app.js), run in a vm:
// tries that didn't finish are named, and never pass for a finished run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { extractFunctionSource } from './_vm-extract.mjs';

const APP = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const SOURCE = `async ${extractFunctionSource(APP, 'teLoadReflectionStatus')}\n${extractFunctionSource(APP, 'relTimeShort')}`;
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const ran = (min) => ({ edgesGraded: 2, promotions: 0, loggedAt: ago(min) });
const didnt = (min) => ({ failed: true, error: 'ran out', retryInMs: 300_000, loggedAt: ago(min) });

async function line(events) {
  const el = { textContent: '' };
  const ctx = { $: () => el, fetch: async () => ({ json: async () => events }), Date, Number, Math };
  await runInNewContext(`${SOURCE}\nteLoadReflectionStatus()`, ctx);
  return el.textContent;
}

test('a finished run reads as before', async () => {
  assert.equal(await line([ran(120), didnt(130)]), 'Reflection: last ran 2h ago — graded 2 forecasts.');
});

test('tries since then that did not finish are named after it', async () => {
  assert.equal(await line([didnt(10), didnt(15), ran(180)]),
    "Reflection: last ran 3h ago — graded 2 forecasts. 2 tries since then didn't finish, the last 10m ago. It tries again by itself.");
});

test('with no finished run, a failed one does not pass for one', async () => {
  assert.equal(await line([didnt(10)]),
    "Reflection: no finished run recorded yet. One try didn't finish, the last 10m ago. It tries again by itself.");
  assert.match(await line([]), /no runs recorded yet/);
});
