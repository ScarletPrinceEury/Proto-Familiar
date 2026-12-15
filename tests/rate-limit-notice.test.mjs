// When a Discord location hits its hourly cap, my human hears about it once
// per window. The notice used to go out again for every message blocked in
// that window: the outbox only deduped against notices not yet seen, and the
// open page marks each one seen the moment it shows it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

process.env.PROTO_FAMILIAR_NAME_FIELDS_DISABLED = '1';

const { enqueueOutbox, acknowledgeOutbox, listOutbox } = await import('../src/safety/outbox.js');
const { checkRateLimit, consumeRateSlot, resetRateLimitState, rateLimitNoticeOrigin } = await import('../src/discord/discord-gateway.js');

const notice = (tomesDir, originId, onceForOrigin = true) => enqueueOutbox({
  kind: 'rate-limit', originId, onceForOrigin, title: 'Rate limit reached', body: 'staying quiet', tomesDir,
});

test('blocked messages in one window, each notice seen right away: one notice', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pf-rate-notice-'));
  try {
    resetRateLimitState();
    const key = 'guild:test:porch';
    assert.equal(checkRateLimit(key, 2).ok, true);
    consumeRateSlot(key); consumeRateSlot(key);
    for (let i = 0; i < 6; i++) {
      const rl = checkRateLimit(key, 2);
      assert.equal(rl.ok, false);
      const r = await notice(dir, rateLimitNoticeOrigin(key, rl.resetAt));
      await acknowledgeOutbox({ id: r.id, tomesDir: dir });
    }
    const items = (await listOutbox({ pendingOnly: false, tomesDir: dir })).filter(i => i.kind === 'rate-limit');
    assert.equal(items.length, 1);
  } finally { resetRateLimitState(); rmSync(dir, { recursive: true, force: true }); }
});

test('a new window gets its own notice', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pf-rate-notice-'));
  try {
    await notice(dir, rateLimitNoticeOrigin('k', 1000));
    await notice(dir, rateLimitNoticeOrigin('k', 3_601_000));
    assert.equal((await listOutbox({ pendingOnly: false, tomesDir: dir })).length, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('other kinds keep the old rule: a seen item doesn\'t block a repeat', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pf-rate-notice-'));
  try {
    const a = await notice(dir, 'same-origin', false);
    await acknowledgeOutbox({ id: a.id, tomesDir: dir });
    const b = await notice(dir, 'same-origin', false);
    assert.equal(b.deduped, false);
    const c = await notice(dir, 'same-origin', false);
    assert.equal(c.deduped, true, 'an unseen one still dedups');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
