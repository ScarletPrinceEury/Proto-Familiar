// fake-discord.mjs — just enough of Discord for route tests of the gateway:
// the REST calls it makes (GET /gateway/bot, POST /channels/:id/messages,
// anything else answered with {}) and a gateway WebSocket that says HELLO,
// answers IDENTIFY with READY, acks heartbeats, and can dispatch a
// MESSAGE_CREATE. The booted server reaches it through
// PROTO_FAMILIAR_DISCORD_API_BASE (loopback only).

import http from 'node:http';
import { WebSocketServer } from 'ws';

export const BOT_ID = '900000000000000001';

export async function startFakeDiscord() {
  const posts = [];          // { channelId, content }
  const calls = [];          // every REST call: { method, route }
  let socket = null;
  let seq = 0;
  let identified;
  const ready = new Promise((r) => { identified = r; });
  const waiters = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const route = req.url.replace(/^\/api\/v10/, '');
      calls.push({ method: req.method, route });
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'GET' && route.startsWith('/gateway/bot')) {
        return res.end(JSON.stringify({ url: `ws://127.0.0.1:${server.address().port}`, shards: 1, session_start_limit: { remaining: 1000 } }));
      }
      // Opening a DM: the channel id is "8" + the recipient's id (digits, stable).
      if (req.method === 'POST' && route === '/users/@me/channels') {
        let p = {}; try { p = JSON.parse(body || '{}'); } catch { /* keep {} */ }
        return res.end(JSON.stringify({ id: `8${p.recipient_id ?? '0'}`, type: 1 }));
      }
      const m = /^\/channels\/(\d+)\/messages$/.exec(route);
      if (req.method === 'POST' && m) {
        let p = {}; try { p = JSON.parse(body || '{}'); } catch { /* keep {} */ }
        posts.push({ channelId: m[1], content: p.content ?? '' });
        for (const w of waiters.splice(0)) w();
        return res.end(JSON.stringify({ id: String(Date.now()), channel_id: m[1], content: p.content ?? '' }));
      }
      return res.end('{}');
    });
  });
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => {
    socket = ws;
    ws.send(JSON.stringify({ op: 10, d: { heartbeat_interval: 45_000 } }));
    ws.on('message', (raw) => {
      let msg; try { msg = JSON.parse(String(raw)); } catch { return; }
      if (msg.op === 1) ws.send(JSON.stringify({ op: 11 }));
      if (msg.op === 2) {
        ws.send(JSON.stringify({ op: 0, t: 'READY', s: ++seq, d: {
          v: 10, user: { id: BOT_ID, username: 'familiar', bot: true }, session_id: 'fake-session',
          resume_gateway_url: `ws://127.0.0.1:${server.address().port}`, guilds: [],
        } }));
        identified();
      }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));

  let n = 0;
  return {
    apiBase: `http://127.0.0.1:${server.address().port}/api/v10`,
    ready,
    posts,
    calls,
    /** Deliver a message to the bot, as the gateway would. A DM unless guildId is given. */
    sendMessage({ channelId, authorId, username = 'someone', content, guildId = null, mentions = [] }) {
      const id = `${Date.now()}${++n}`;
      socket?.send(JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', s: ++seq, d: {
        id, channel_id: channelId, ...(guildId ? { guild_id: guildId } : {}),
        author: { id: authorId, username, bot: false }, content, timestamp: new Date().toISOString(),
        mentions, attachments: [], embeds: [], type: 0,
      } }));
      return id;
    },
    /** Wait until at least `count` messages have been posted (or time runs out). */
    async waitForPosts(count, timeoutMs = 20_000) {
      const end = Date.now() + timeoutMs;
      while (posts.length < count && Date.now() < end) {
        await new Promise((r) => { waiters.push(r); setTimeout(r, 250).unref?.(); });
      }
      return posts.length >= count;
    },
    close: () => new Promise((r) => { try { wss.close(); } catch { /* gone */ } server.close(() => r()); setTimeout(r, 2000).unref?.(); }),
  };
}
