// Preloaded into a test server (NODE_OPTIONS=--import=<this file>): the loops
// named by their interval in FAST_TICKS ("1200000,600000") tick every second and
// a half, so a test doesn't sit through a quiet moment's twenty minutes.
const fast = new Set(String(process.env.FAST_TICKS ?? '').split(',').map(Number).filter(Boolean));
const real = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...args) => real(fn, fast.has(ms) ? 1500 : ms, ...args);
