// pace.js — how fast the butler may ask its model (butler step 1).
//
// A provider's requests-per-minute limit counts for the whole account, so orders
// running side by side could use it up while the Familiar is mid-reply on the same
// key. A few at once and a number per rolling minute, waiting in line past that.

import { setTimeout as sleep } from 'node:timers/promises';

export const AT_ONCE = 4;
export const PER_MINUTE = 20;

export function createPace({ atOnce = AT_ONCE, perMinute = PER_MINUTE, now = Date.now, wait = (ms, signal) => sleep(ms, null, { signal, ref: false }) } = {}) {
  let running = 0;
  let started = [];
  let line = Promise.resolve();
  const freed = new Set();

  /** Resolves with release() once it's this request's turn. Throws when `signal` ends the wait. */
  async function enter(signal = null) {
    // One at a time through the door, so two waiters can't take the same place.
    const before = line;
    let open;
    line = new Promise((r) => { open = r; });
    try {
      await before;
      for (;;) {
        signal?.throwIfAborted();
        started = started.filter((t) => now() - t < 60_000);
        if (running < atOnce && started.length < perMinute) break;
        if (running >= atOnce) {
          let go;
          const place = new Promise((r) => { go = r; freed.add(r); });
          signal?.addEventListener('abort', go, { once: true });
          await place;
          signal?.removeEventListener('abort', go);
          freed.delete(go);
        } else await wait(Math.max(50, started[0] + 60_000 - now()), signal ?? undefined);
      }
      running++;
      started.push(now());
    } finally { open(); }
    let out = false;
    return () => {
      if (out) return;
      out = true;
      running--;
      for (const go of freed) go();
    };
  }
  return { enter };
}
