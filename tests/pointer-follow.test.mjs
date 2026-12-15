// The web page follows the shared conversation pointer forward (pass 3), and
// an outbox item makes it check first: a page left on an older conversation
// used to write every reminder into it as well as the server's copy in the
// current one (an idle tab collected a week of reminders that way).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import { extractFunctionSource } from './_vm-extract.mjs';

const APP = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const ctx = {};
runInNewContext(`${extractFunctionSource(APP, 'pointerIsNewer')}\nthis.pointerIsNewer = pointerIsNewer;`, ctx);
const { pointerIsNewer } = ctx;

test('a newer conversation at the pointer is followed', () => {
  assert.equal(pointerIsNewer({ sessionId: 's-new', startedAt: '2030-03-10T09:00:00Z' }, 's-old', '2030-03-02T14:00:00Z'), true);
});

test('the same conversation, an older one, or no pointer: the page stays', () => {
  assert.equal(pointerIsNewer({ sessionId: 's-a', startedAt: '2030-03-10T09:00:00Z' }, 's-a', '2030-03-02T00:00:00Z'), false);
  assert.equal(pointerIsNewer({ sessionId: 's-older', startedAt: '2030-02-20T00:00:00Z' }, 's-mine', '2030-03-02T00:00:00Z'), false, 'never backwards');
  assert.equal(pointerIsNewer(null, 's-mine', '2030-03-02T00:00:00Z'), false);
  assert.equal(pointerIsNewer({ sessionId: 's-x' }, 's-mine', '2030-03-02T00:00:00Z'), false, 'no start time, no move');
});

test('a page whose own start is unknown follows a pointer that has one', () => {
  assert.equal(pointerIsNewer({ sessionId: 's-new', startedAt: '2030-03-10T09:00:00Z' }, 's-mine', null), true);
});

// The real injectOutboxAsChatMessage, run with the page's helpers stubbed.
function injector({ follows, currentHas }) {
  const calls = { saved: 0, acked: [], shown: 0 };
  const sandbox = {
    state: { sessionId: 's-old', messages: [] },
    _injectedOutboxIds: new Set(),
    stripDisplayTimestamps: (x) => x,
    formatOutboxAsMessageContent: (item) => item.body,
    acknowledgeOutboxItem: async (id) => { calls.acked.push(id); },
    followMovedPointer: async () => {
      if (!follows) return false;
      sandbox.state = { sessionId: 's-current', messages: currentHas ? [{ id: 'outbox:rem-1', role: 'assistant', content: 'x' }] : [] };
      return true;
    },
    appendAssistantShell: () => { calls.shown++; return { el: { dataset: {} }, bubble: { appendChild() {} }, copyBtn: {}, speakBtn: {} }; },
    renderMarkdown: (x) => x, scrollToBottom() {}, saveHistory() {}, saveToServer: () => { calls.saved++; },
    refreshTopicGutter() {}, wireCopyButton() {}, wireSpeakButton() {}, notifyNewMessage() {}, appendHeldRelayActions() {},
    document: { createElement: () => ({ style: {} }) },
  };
  runInNewContext(`async ${extractFunctionSource(APP, 'injectOutboxAsChatMessage')}\nthis.run = injectOutboxAsChatMessage;`, sandbox);
  return { run: (item) => sandbox.run(item), calls, sandbox };
}

const REMINDER = { id: 'rem-1', kind: 'reminder', body: 'Stretch break.', ts: '2030-03-04T09:00:00Z' };

test('a page on an old conversation moves to the current one, which already holds the message: no second copy', async () => {
  const { run, calls, sandbox } = injector({ follows: true, currentHas: true });
  await run(REMINDER);
  assert.equal(calls.saved, 0, 'nothing written into any conversation by the page');
  assert.equal(calls.shown, 0);
  assert.equal(sandbox.state.messages.length, 1);
  assert.deepEqual(calls.acked, ['rem-1']);
});

test('a page already on the current conversation records it there, once', async () => {
  const { run, calls, sandbox } = injector({ follows: false });
  await run(REMINDER);
  assert.equal(calls.shown, 1);
  assert.equal(calls.saved, 1);
  assert.deepEqual(sandbox.state.messages.map((m) => m.id), ['outbox:rem-1']);
});
