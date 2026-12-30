// Village → Trusted contacts: picking somebody from the Village (0.14.185).
// Runs the real page code (public/app.js) on the real markup (index.html).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { extractFunctionSource } from './_vm-extract.mjs';

const APP = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const discord = (id) => [{ platform: 'discord', id }];
const VILLAGE = {
  villagers: [
    { id: 'a', name: 'Alex', categoryIds: ['friends'], aliases: discord('1') },
    { id: 'r', name: 'Robin', nicknames: ['Moth'], categoryIds: ['emergency-contacts'], aliases: discord('2') },
    { id: 's', name: 'Sam <b>', categoryIds: ['emergency-contacts'], aliases: [] },
    { id: 'b', name: 'Blocked', categoryIds: ['friends'], aliases: discord('4') },
  ],
  blocked: [{ platform: 'discord', id: '4' }],
};

function page(trustedContacts = [], { village = VILLAGE, ...state } = {}) {
  const { document } = parseHTML(HTML);
  Object.defineProperty(Object.getPrototypeOf(document.createElement('select')), 'value', {
    configurable: true,
    get() { return [...this.querySelectorAll('option')].find((o) => o.selected)?.value ?? ''; },
    set(v) { for (const o of this.querySelectorAll('option')) o.selected = o.value === v; },
  });
  const ctx = {
    document, saves: 0, _vlReg: village, VL_EMERGENCY: 'emergency-contacts',
    state: { discordEnabled: true, discordBotToken: 't', trustedContacts, ...state },
    $: (id) => document.getElementById(id), msIcon: () => '', confirm: () => true,
  };
  ctx.saveSettings = () => { ctx.saves++; };
  runInNewContext(['esc', 'teEscapeHtml', 'renderTrustedContacts', 'contactVillager', 'contactDiscordId', 'contactBlocked', 'contactTrouble',
    'renderContactPicker', 'addVillagerContact', 'removeTrustedContact'].map((n) => extractFunctionSource(APP, n)).join('\n'), ctx);
  ctx.renderTrustedContacts();
  ctx.offered = () => [...ctx.$('contact-villager').querySelectorAll('option')].map((o) => o.textContent);
  ctx.shown = () => ctx.$('contacts-list').textContent.replace(/\s+/g, ' ').trim();
  return ctx;
}

test('nobody is on the list by being in the circle, and the picker offers who can get a DM, the circle first', () => {
  const p = page();
  assert.match(p.shown(), /Nobody yet, so nobody would get a message/);
  assert.deepEqual(p.offered(), ['Pick someone…', 'Robin / Moth', 'Alex']);
});

test('picking somebody saves them with their Village id and takes them off the picker', () => {
  const p = page();
  p.$('contact-villager').value = 'r';
  p.addVillagerContact();
  assert.deepEqual(JSON.parse(JSON.stringify(p.state.trustedContacts)), [{ name: 'Robin', channel: 'discord', villagerId: 'r' }]);
  assert.equal(p.saves, 1);
  assert.match(p.shown(), /Robin Discord DM/);
  assert.deepEqual(p.offered(), ['Pick someone…', 'Alex']);
});

test('adding with nobody picked does nothing', () => {
  const p = page();
  p.addVillagerContact();
  assert.equal(p.saves, 0);
});

test('a person a message can\'t reach says why', () => {
  const on = (villagerId, opts) => page([{ name: 'X', channel: 'discord', villagerId }], opts).shown();
  assert.match(on('gone'), /Not in your Village any more/);
  assert.match(on('s'), /Sam <b> Discord DM ⚠ No Discord account/);
  assert.match(on('b'), /You blocked this account/);
  assert.match(on('r', { discordEnabled: false }), /Discord is switched off/);
  assert.match(on('r', { discordBotToken: '' }), /Discord is switched off/);
  assert.doesNotMatch(on('r'), /⚠/);
  assert.doesNotMatch(on('r', { village: null }), /⚠/, 'before the Village is loaded, nothing is claimed');
});

test('a webhook contact still shows, without its address', () => {
  const p = page([{ name: 'Robin', channel: 'discord', webhook: 'https://discord.com/api/webhooks/1/secret' }]);
  assert.match(p.shown(), /Robin webhook/);
  assert.doesNotMatch(p.$('contacts-list').innerHTML, /secret|api\/webhooks/);
});
