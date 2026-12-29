// A state file that is open somewhere for a moment is waited out, not lost
// (0.14.169): the page polls the outbox, and on Windows a rename over a file
// that's being read fails.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { whileBusy } from '../src/util/busy-file.js';
import { enqueueOutbox, listOutbox } from '../src/safety/outbox.js';

const busy = (code) => Object.assign(new Error(code), { code });

test('a busy file is retried; anything else, or one that stays busy, is thrown', async () => {
  let n = 0;
  assert.equal(await whileBusy(async () => { if (n++ < 3) throw busy('EPERM'); return 'done'; }, [1, 1, 1, 1]), 'done');
  await assert.rejects(whileBusy(async () => { throw busy('ENOENT'); }, [1, 1]), { code: 'ENOENT' });
  let tries = 0;
  await assert.rejects(whileBusy(async () => { tries++; throw busy('EBUSY'); }, [1, 1]), { code: 'EBUSY' });
  assert.equal(tries, 3);
});

test('no message is lost while something keeps reading the outbox', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'pf-busy-'));
  let stop = false;
  const f = path.join(dir, '.outbox.json');
  // Far busier than the page's 30 s poll: a reader every ~15 ms. Without the
  // retry about one save in ten hits one of these.
  const readers = Array.from({ length: 2 }, async () => { while (!stop) { await fsp.readFile(f, 'utf8').catch(() => {}); await new Promise((r) => setTimeout(r, 30)); } });
  try {
    for (let i = 0; i < 60; i++) await enqueueOutbox({ kind: 'reminder', originId: `r${i}`, title: `Reminder ${i}`, tomesDir: dir });
    stop = true; await Promise.all(readers);
    assert.equal((await listOutbox({ limit: 200, tomesDir: dir })).length, 60);
  } finally { stop = true; rmSync(dir, { recursive: true, force: true }); }
});
