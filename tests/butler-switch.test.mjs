// The butler's switch sits in Settings → Tools, with its connection picker
// under it (0.14.184). The same picker is also in the list in Connections, so
// both have to show the same choice, and both have to know a connection the
// moment it's saved.
//
// Runs the real page code (public/app.js) on the real markup (index.html).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { parseHTML } from 'linkedom';
import { extractFunctionSource } from './_vm-extract.mjs';

const APP = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

function page(state) {
  const { document, Event } = parseHTML(HTML);
  document.getElementById('connections-list').remove(); // the list itself isn't what's tested
  // linkedom can't set a select's value; a browser can.
  Object.defineProperty(Object.getPrototypeOf(document.createElement('select')), 'value', {
    configurable: true,
    get() { return [...this.querySelectorAll('option')].find((o) => o.selected)?.value ?? ''; },
    set(v) { for (const o of this.querySelectorAll('option')) o.selected = o.value === v; },
  });
  const ctx = {
    document, state, saves: 0,
    $: (id) => document.getElementById(id),
    FEATURE_CONNECTIONS: [{ key: 'butler', label: 'The butler' }, { key: 'triage', label: 'Triage' }],
    renderActiveConnectionChip() {},
  };
  ctx.saveSettings = () => { ctx.saves++; };
  runInNewContext(['esc', 'renderFeatureConnectionRows', 'setFeatureConnection', 'renderConnectionsList']
    .map((n) => extractFunctionSource(APP, n)).join('\n'), ctx);
  ctx.pick = (sel, id) => {
    sel.value = id;
    sel.dispatchEvent(new Event('change'));
  };
  return ctx;
}
const names = (sel) => [...sel.querySelectorAll('option')].map((o) => o.textContent);

test('the switch and its picker are in the Tools section, and the switch exists once', () => {
  const p = page({ connections: [{ id: 'a', name: 'Big' }] });
  p.renderConnectionsList();
  const tools = p.document.getElementById('section-tools');
  assert.ok(tools.querySelector('#butler-toggle'));
  assert.ok(tools.querySelector('select[data-feature="butler"]'));
  assert.equal(p.document.querySelectorAll('#butler-toggle').length, 1);
});

test('picking a connection in Tools saves it and shows in Connections too, and the other way round', () => {
  const p = page({ connections: [{ id: 'a', name: 'Big' }, { id: 'b', name: 'Small' }], featureConnections: { triage: 'a' } });
  p.renderConnectionsList();
  const inTools = p.$('butler-connection-select');
  const inList = p.$('fc-butler');

  p.pick(inTools, 'b');
  assert.deepEqual({ ...p.state.featureConnections }, { triage: 'a', butler: 'b' });
  assert.equal(p.saves, 1);
  assert.equal(inList.value, 'b');

  p.pick(inList, '');
  assert.deepEqual({ ...p.state.featureConnections }, { triage: 'a' });
  assert.equal(inTools.value, '');
});

test('a connection saved just now is in the pickers right away', () => {
  const p = page({ connections: [{ id: 'a', name: 'Big' }] });
  p.renderConnectionsList();
  p.state.connections.push({ id: 'b', name: 'Small' });
  p.renderConnectionsList();
  assert.deepEqual(names(p.$('butler-connection-select')), ['Primary (default)', 'Big', 'Small']);
  assert.deepEqual(names(p.$('fc-triage')), ['Primary (default)', 'Big', 'Small']);
});
