// Adding to my human's real Google Calendar takes two calls, and what I add I
// can take back. A call meant for schedule_edit used to land on
// schedule_push_to_google (sitting in the direct tool list while edit was a step
// away) and put entries in their real calendar that only they could delete.

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const { pushGate, addToGoogle, removeFromGoogle, listPushes, _resetPushCodes, PUSH_CODE_TTL_MS } = await import('../src/gcal/gcal-pushes.js');
const { buildEventResource } = await import('../src/gcal/gcal-google.js');
const { isFixedTool } = await import('../src/tools/tools-at-depth.js');

const NODE = { id: 'pottery-class-k2', type: 'event', label: 'Pottery class', when: '2030-03-05T10:00:00', end: '2030-03-05T12:00:00', payload: {} };

function fakeGoogle() {
  const calls = { inserted: [], deleted: [] };
  const deps = {
    readToken: async () => ({ refresh_token: 'r', client_id: 'c' }),
    writeToken: async () => {},
    isConnected: (s) => !!s?.refresh_token,
    getFreshAccessToken: async () => ({ ok: true, accessToken: 'at' }),
    buildEventResource,
    insertEvent: async ({ event }) => { calls.inserted.push(event); return { ok: true, id: `g${calls.inserted.length}` }; },
    deleteEvent: async ({ eventId }) => { calls.deleted.push(eventId); return { ok: true }; },
  };
  return { deps, calls };
}

beforeEach(() => _resetPushCodes());

test('the first call adds nothing and hands back a code; the code adds it once', () => {
  const first = pushGate({ node: NODE });
  assert.match(first, /^Nothing was added\. This would put "Pottery class" \(2030-03-05 10:00\)/);
  assert.match(first, /that's schedule_edit/);
  const code = first.match(/confirm: "([0-9a-f]{4})"/)[1];
  assert.equal(pushGate({ node: NODE, confirm: code }), null, 'the right code goes ahead');
  assert.match(pushGate({ node: NODE, confirm: code }), /^Nothing was added/, 'single use');
});

test('a code is for its own item, and runs out', () => {
  const code = pushGate({ node: NODE, now: 0 }).match(/confirm: "(\w+)"/)[1];
  assert.match(pushGate({ node: { ...NODE, id: 'other-x1' }, confirm: code, now: 1 }), /^Nothing was added/);
  const late = pushGate({ node: NODE, now: 0 }).match(/confirm: "(\w+)"/)[1];
  assert.match(pushGate({ node: NODE, confirm: late, now: PUSH_CODE_TTL_MS + 1 }), /^Nothing was added/);
  assert.match(pushGate({ node: NODE, confirm: 'zzzz' }), /^Nothing was added/, 'a made-up code adds nothing');
});

test('what I add is marked and recorded, and I can take it back; others\' entries I leave alone', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pf-gcal-push-'));
  try {
    const { deps, calls } = fakeGoogle();
    const added = await addToGoogle({ node: NODE, deps, tomesDir: dir });
    assert.match(added, /Added "Pottery class"/);
    assert.match(added, /schedule_remove_from_google with id pottery-class-k2/);
    assert.deepEqual(calls.inserted[0].extendedProperties, { private: { protoFamiliar: '1', protoFamiliarNode: 'pottery-class-k2' } });
    assert.match(await removeFromGoogle({ deps, tomesDir: dir }), /Pottery class \(2030-03-05 10:00\) — id: pottery-class-k2/);

    const notMine = await removeFromGoogle({ id: 'their-dentist-z9', deps, tomesDir: dir });
    assert.match(notMine, /isn't an entry I added/);
    assert.deepEqual(calls.deleted, [], 'nothing deleted that I did not add');

    const back = await removeFromGoogle({ id: 'pottery-class-k2', deps, tomesDir: dir });
    assert.match(back, /Took "Pottery class" back out/);
    assert.deepEqual(calls.deleted, ['g1']);
    assert.deepEqual(await listPushes({ tomesDir: dir }), []);
    assert.match(await removeFromGoogle({ id: 'pottery-class-k2', deps, tomesDir: dir }), /isn't an entry I added .*already took it back/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the push tool is never in the direct tool list', () => {
  assert.equal(isFixedTool({ function: { name: 'schedule_push_to_google' } }), false);
  assert.equal(isFixedTool({ function: { name: 'schedule_remove_from_google' } }), false);
});
