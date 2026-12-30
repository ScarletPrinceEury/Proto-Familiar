// Trusted contacts (0.14.185, ward-signed). Somebody on the list is found by the
// name there, or by another name they have in the Village, and somebody picked
// from the Village gets a DM. Nobody is ever added to the list, and it never
// guesses between two people. The last tests run the real tool, route and safety
// check in a booted copy, with a stub model, a stub webhook and a fake Discord.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { contactCalled, contactsNow, findCrisisContact, noSuchContact } from '../src/safety/crisis-contacts.js';
import { deliverToTrustedContact } from '../cerebellum.js';
import { migrateTrustedContacts } from '../src/village/village.js';
import { bootServer, startStubModel, waitForValue } from './helpers/boot-server.mjs';
import { startFakeDiscord } from './helpers/fake-discord.mjs';

const contact = (name) => ({ name, channel: 'discord', webhook: `https://hook.test/${name}` });
const LIST = [contact('Robin'), contact('Sam')];
const village = (...villagers) => ({ villagers: villagers.map((v, i) => ({ id: `v-${i}`, aliases: [], ...v })) });
const VILLAGE = village({ name: 'Robin', nicknames: ['Moth'], aliases: [{ platform: 'discord', id: '1', handle: 'mothwing' }] }, { name: 'Sam' }, { name: 'Alex', nicknames: ['Lex'] });
const who = (r) => r.contact?.name ?? null;

test('a nickname, a handle or another spelling finds the contact it belongs to', () => {
  for (const n of ['Robin', 'robin ', '@Robin', 'Moth', 'moth', 'mothwing']) assert.equal(who(contactCalled(LIST, n, VILLAGE)), 'Robin', n);
});

test('the list may hold the nickname and the Village the other name', () => {
  assert.equal(who(contactCalled([contact('Moth'), contact('Sam')], 'Robin', VILLAGE)), 'Moth');
});

test('somebody who isn\'t on the list is never picked', () => {
  for (const n of ['Lex', 'Alex', 'Nobody', '']) assert.deepEqual(contactCalled(LIST, n, VILLAGE), { contact: null, several: [] }, n);
});

test('a name two contacts share picks nobody and says who they are', () => {
  const both = village({ name: 'Robin', nicknames: ['Bird'] }, { name: 'Sam', nicknames: ['Bird'] });
  const r = contactCalled(LIST, 'Bird', both);
  assert.equal(r.contact, null);
  assert.deepEqual(r.several.map((c) => c.name), ['Robin', 'Sam']);
  assert.match(noSuchContact('Bird', LIST, r.several), /Robin or Sam/);
});

test('a name shared with somebody off the list means the one on it', () => {
  const v = village({ name: 'Robin', nicknames: ['Bird'] }, { name: 'Alex', nicknames: ['Bird'] });
  assert.equal(who(contactCalled(LIST, 'Bird', v)), 'Robin');
});

test('the name on the list wins over somebody else\'s nickname', () => {
  const v = village({ name: 'Robin', nicknames: ['Sam'] }, { name: 'Sam' });
  assert.equal(who(contactCalled(LIST, 'Sam', v)), 'Sam');
});

test('the Village is only read when the name isn\'t on the list, and a broken one doesn\'t stop the list', async () => {
  let reads = 0;
  assert.equal(who(await findCrisisContact(LIST, 'Robin', async () => { reads++; return VILLAGE; })), 'Robin');
  assert.equal(reads, 0);
  const broken = async () => { throw new Error('unreadable'); };
  assert.equal(who(await findCrisisContact(LIST, 'ROBIN', broken)), 'Robin');
  assert.equal(who(await findCrisisContact(LIST, 'Moth', broken)), null);
  assert.equal(who(await findCrisisContact(undefined, 'Moth', async () => VILLAGE)), null);
});

test('a delivery to a nickname goes to the contact\'s own webhook, and my human reads the name they listed', async () => {
  const posted = [], shown = [];
  const r = await deliverToTrustedContact({
    name: 'Moth', message: 'checking in', channel: 'discord',
    readSettings: () => ({ trustedContacts: LIST }), loadRegistry: async () => VILLAGE,
    fetchFn: async (url) => { posted.push(url); return { ok: true }; },
    enqueueOutboxFn: async (i) => { shown.push(i); return { id: 'x' }; },
  });
  assert.equal(r.ok, true);
  assert.deepEqual(posted, ['https://hook.test/Robin']);
  assert.match(shown[0].title, /Reached out to Robin/);
});

// ── Picked from the Village ──────────────────────────────────────────────────

const picked = (name, villagerId) => ({ name, channel: 'discord', villagerId });
async function deliver(contacts, name, { reg = VILLAGE, settings = {}, send, message = 'checking in' } = {}) {
  const dms = [], hooks = [], shown = [];
  const r = await deliverToTrustedContact({
    name, message, channel: 'discord',
    readSettings: () => ({ trustedContacts: contacts, ...settings }), loadRegistry: async () => reg,
    sendDm: send ?? (async (m) => { dms.push(m); return { ok: true }; }),
    fetchFn: async (url) => { hooks.push(url); return { ok: true }; },
    enqueueOutboxFn: async (i) => { shown.push(i); return { id: 'x' }; },
  });
  return { r, dms, hooks, shown };
}

test('somebody picked from the Village gets a DM, kept in my conversation with them, and my human reads it too', async () => {
  const { r, dms, hooks, shown } = await deliver([picked('Robin', 'v-0')], 'Moth');
  assert.equal(r.ok, true);
  assert.equal(dms[0].recipientUserId, '1');
  assert.match(dms[0].message, /checking in/);
  assert.deepEqual(dms[0].record, { label: 'Robin' });
  assert.deepEqual(hooks, []);
  assert.match(shown[0].title, /Reached out to Robin/);
  assert.match(shown[0].body, /checking in/);
});

test('a DM that can\'t go out fails out loud, and never goes to somebody else with the same name', async () => {
  const gone = await deliver([picked('Robin', 'v-gone')], 'Robin');
  assert.match(gone.r.error, /isn't in the Village any more/);
  assert.deepEqual(gone.dms, []);
  const noAccount = await deliver([picked('Sam', 'v-1')], 'Sam');
  assert.match(noAccount.r.error, /no Discord account/);
  const refused = await deliver([picked('Robin', 'v-0')], 'Robin', { send: async () => { throw new Error('DMs closed'); } });
  assert.equal(refused.r.ok, false);
  for (const x of [gone, noAccount, refused]) assert.match(x.shown[0].title, /delivery failed/);
  assert.match(refused.shown[0].body, /DMs closed/);
});

test('what my human keeps between us is swapped out, and the message still goes', async () => {
  const settings = { privateIdentifiers: ['Quillon Vane'] };
  const dm = await deliver([picked('Robin', 'v-0')], 'Robin', { settings, message: 'Please call Quillon Vane now.' });
  assert.equal(dm.r.ok, true);
  assert.match(dm.dms[0].message, /Please call \[private\] now\./);
  assert.match(dm.shown[0].body, /\[private\]/, 'my human reads what was really sent');
});

test('somebody with a new name goes by it, and is still found by the one they were added with', async () => {
  const renamed = village({ name: 'Wren', aliases: [{ platform: 'discord', id: '1' }] });
  const list = [picked('Robin', 'v-0'), contact('Sam')];
  assert.deepEqual((await contactsNow(list, async () => renamed)).map((c) => c.name), ['Wren', 'Sam']);
  for (const n of ['Robin', 'Wren']) assert.equal(who(await findCrisisContact(list, n, async () => renamed)), 'Wren', n);
  assert.deepEqual((await contactsNow(list, async () => { throw new Error('unreadable'); })).map((c) => c.name), ['Robin', 'Sam']);
});

test('the same person twice on the list is one person, and the pick goes before the old webhook', async () => {
  for (const n of ['Robin', 'robin', 'Moth']) {
    const { dms, hooks } = await deliver([contact('Robin'), picked('Robin', 'v-0')], n);
    assert.deepEqual([dms.length, hooks.length], [1, 0], n);
  }
});

test('at start, only webhook contacts are copied into the Village, not somebody who was picked from it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pf-contacts-'));
  try {
    const filePath = path.join(dir, 'village.json');
    await migrateTrustedContacts([picked('Robin', 'v-0'), contact('Sam')], { filePath });
    assert.deepEqual(JSON.parse(readFileSync(filePath, 'utf8')).villagers.map((v) => v.name), ['Sam']);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ── The real thing ───────────────────────────────────────────────────────────

let model, hook, discord, srv, alex, skipReason = null, says = '';
const hooked = [];
before(async () => {
  model = await startStubModel(() => ({ content: says }));
  hook = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => { hooked.push({ to: req.url, body }); res.writeHead(204).end(); });
  });
  await new Promise((r) => hook.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${hook.address().port}`;
  discord = await startFakeDiscord();
  const booted = await bootServer({ env: { PROTO_FAMILIAR_DISCORD_API_BASE: discord.apiBase }, settings: {
    discordEnabled: true, discordBotToken: 'test-token',
    connections: [{ id: 'main', name: 'Main', provider: 'custom', baseUrl: model.url, apiKey: '', model: 'm' }], primaryConnectionId: 'main',
    trustedContacts: [{ name: 'Robin', channel: 'discord', webhook: `${at}/robin` }, { name: 'Sam', channel: 'discord', webhook: `${at}/sam` }],
  } });
  if (booted.skip) { skipReason = booted.skip; return; }
  srv = booted;
  // A webhook contact is in the Village from the first start on.
  const robin = await waitForValue(async () => (await srv.get('/api/village'))?.villagers?.find((v) => v.name === 'Robin'), 10_000);
  assert.ok(robin, 'imported');
  const r = await fetch(`${srv.base}/api/village/villagers/${robin.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nicknames: ['Moth'] }) });
  assert.equal(r.status, 200);
  ({ json: alex } = await srv.post('/api/village/villagers', { name: 'Alex', nicknames: ['Lex'], aliases: [{ platform: 'discord', id: '700000000000000001', handle: 'alex' }] }));
});
after(async () => { await srv?.stop(); await model?.close(); await discord?.close(); await new Promise((r) => (hook ? hook.close(r) : r())); });

// The real cerebellum in the booted copy, with the real Village.
async function inside(expr) {
  const code = `const c = await import('./cerebellum.js'); const { getRegistry } = await import('./src/village/village.js');
    c.initCerebellumTools({ getVillageRegistry: getRegistry });
    console.log('RESULT' + JSON.stringify(await (${expr}))); process.exit(0);`;
  const out = await new Promise((resolve) => execFile(process.execPath, ['--input-type=module', '-e', code], {
    cwd: srv.root, timeout: 40_000, env: { ...process.env, PROTO_FAMILIAR_UNRUH_DISABLED: '1', PROTO_FAMILIAR_PHYLACTERY_DISABLED: '1' },
  }, (err, stdout, stderr) => resolve({ err, stdout, stderr })));
  const line = out.stdout.split('\n').find((l) => l.startsWith('RESULT'));
  assert.ok(line, `it finished: ${out.err?.message ?? ''} ${out.stderr.slice(-400)}`);
  return JSON.parse(line.slice(6));
}
const look = (name) => {
  says = JSON.stringify({ action: 'reach_out', message: 'I am here.', contactHuman: { name, message: 'Please look in on them.' }, nextCheckInMs: 900000 });
  return inside('c.decideTriageViaLLM({ threat: { tier: \'severe\', level: 9 }, silenceMs: 3600000, signals: [] })');
};

test('safety check: a nickname sets up the held message for that contact, and an unknown name says so on the decision', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const byList = await look('Robin');
  const byNick = await look('Moth');
  assert.equal(byNick.meta.pendingContact.name, 'Robin');
  assert.deepEqual(byNick.meta, byList.meta, 'same message, same wait, whichever name I used');
  const unknown = await look('Alex');
  assert.equal(unknown.action, 'reach_out', 'my human still hears from me');
  assert.equal(unknown.meta, undefined);
  assert.match(unknown.contactProblem, /"Alex" isn't one of the trusted contacts\. They are: Robin, Sam/);
});

test('the tool and the route reach the same person by nickname', async (t) => {
  if (skipReason) return t.skip(skipReason);
  hooked.length = 0;
  const said = await inside('c.executeToolCall(\'contact_trusted_person\', JSON.stringify({ name: \'Moth\', message: \'Please look in on them.\' }), { wardPrivate: true })');
  assert.match(said, /delivered to Robin/);
  const r = await srv.post('/api/contact-trusted-person', { name: 'moth', message: 'And again.' });
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(hooked.map((h) => h.to), ['/robin', '/robin']);
  assert.match(hooked[0].body, /Please look in on them/);

  const nobody = await inside('c.executeToolCall(\'contact_trusted_person\', JSON.stringify({ name: \'Lex\', message: \'hi\' }), { wardPrivate: true })');
  assert.match(nobody, /They are: Robin, Sam\. Nothing was sent/);
  assert.equal((await srv.post('/api/contact-trusted-person', { name: 'Lex', message: 'hi' })).status, 404);
  assert.equal(hooked.length, 2);
});

test('being in the Village isn\'t enough, and once picked, the DM goes out, stays in my conversation with them, and my human sees it', async (t) => {
  if (skipReason) return t.skip(skipReason);
  const ask = () => srv.post('/api/contact-trusted-person', { name: 'Lex', message: 'Please look in on them.' });
  assert.equal((await ask()).status, 404);
  assert.equal(discord.posts.length, 0);

  const file = path.join(srv.root, 'settings.json');
  const s = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...s, trustedContacts: [...s.trustedContacts, picked('Alex', alex.id)] }));
  const r = await ask();
  assert.equal(r.status, 200, r.text);
  assert.deepEqual(discord.posts.map((p) => p.channelId), ['8700000000000000001']);
  assert.match(discord.posts[0].content, /Please look in on them/);
  const kept = await waitForValue(() => readdirSync(path.join(srv.root, 'logs')).filter((f) => f.endsWith('.json'))
    .map((f) => readFileSync(path.join(srv.root, 'logs', f), 'utf8')).find((x) => x.includes('Please look in on them') && x.includes('"relayed"')), 10_000);
  assert.ok(kept, 'my conversation with them has it');
  assert.match(readFileSync(path.join(srv.root, 'tomes', '.outbox.json'), 'utf8'), /Reached out to Alex/);
});
