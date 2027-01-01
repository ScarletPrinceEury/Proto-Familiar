/**
 * patient-fetch.js — asking this app's own server something that can take long.
 *
 * Node's fetch gives up after five minutes without response headers, and there's
 * no option to change that. A whole turn with tools sends nothing until it's done,
 * so a long one over the bridge was cut off mid-work, while both sides were still
 * set to wait nine and ten minutes (0.14.195). Here only `signal` decides when
 * waiting ends.
 *
 * For loopback calls with a deadline of their own. Model requests stay on fetch:
 * their time limits are a separate matter (llm-call.js).
 *
 * Returns the parts of a fetch response the callers use: ok, status, headers.get,
 * text(), json().
 */
import http from 'node:http';

export function patientFetch(url, { method = 'GET', headers = {}, body, signal } = {}) {
  return new Promise((resolve, reject) => {
    const fail = (err) => reject(signal?.aborted ? signal.reason : err);
    if (signal?.aborted) { fail(); return; }
    // agent: false → a connection of its own, so none left over from before can be a dead one.
    const req = http.request(url, {
      method, signal, agent: false,
      headers: { ...headers, ...(body != null ? { 'Content-Length': Buffer.byteLength(body) } : {}) },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('error', fail);
      res.on('end', () => {
        if (!res.complete) { fail(new Error('the connection closed before the whole answer was there')); return; }
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          headers: { get: (name) => { const v = res.headers[String(name).toLowerCase()]; return Array.isArray(v) ? v.join(', ') : v ?? null; } },
          text: async () => text,
          json: async () => JSON.parse(text),
        });
      });
    });
    req.on('error', fail);
    req.end(body);
  });
}
