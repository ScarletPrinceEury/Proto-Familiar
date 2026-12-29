// Quiet moments see the "next time we talk" queue (D2 step 3, ward-signed
// 2026-12-05). A quiet moment used to set duplicates of items it couldn't
// see, and every homecoming got the whole pile. The noticing brief now lists
// what's waiting. Since 0.14.164 (ward-approved) the "say" ones are for
// delivering: a reach-out that names them in tell_ids closes them.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildNoticingPrompt } from '../src/safety/noticing.js';
import { nextContactQueueFrom } from '../src/schedule/next-contact.js';

const item = (id, what, extra = {}) => ({
  id, what, status: 'active', trigger: { kind: 'on_next_contact' }, closes: 'done',
  created_at: '2026-12-01T09:00:00', ...extra,
});

test('the brief lists what is waiting, tagged say/do, with a pointer to the rest', () => {
  const p = buildNoticingPrompt({
    nextContactQueue: {
      items: [item('ask-trip-a1', 'ask how the trip went', { closes: 'said' }), item('file-recipe-b2', 'file the recipe')],
      total: 4,
    },
  });
  assert.match(p, /Things I've been meaning to bring to my human \(4 in all, oldest first\):/);
  assert.match(p, /I reach out with it and put its id in tell_ids/);
  assert.match(p, /- \(ask-trip-a1\) ask how the trip went · say/);
  assert.match(p, /- \(file-recipe-b2\) file the recipe · do/);
  assert.match(p, /…and 2 more \(intention_list shows them\)/);
  assert.match(p, /isn't already here/);
  assert.match(p, /One I can answer myself, I answer/);
  assert.match(p, /intention_done, how "answered" and went_into/);
  assert.doesNotMatch(p, /intention_drop/, 'the brief no longer points at deleting (0.14.170)');
});

test('the queue alone adds no flagged item: with nothing else flagged the brief still says so', () => {
  const p = buildNoticingPrompt({ nextContactQueue: { items: [item('x-1', 'ask about the trip')], total: 1 } });
  assert.match(p, /nothing specific is flagged/);
});

test('no queue, no section', () => {
  assert.doesNotMatch(buildNoticingPrompt({}), /meaning to bring to my human/);
  assert.doesNotMatch(buildNoticingPrompt({ nextContactQueue: { items: [], total: 0 } }), /meaning to bring to my human/);
});

test('nextContactQueueFrom: open next-contact items only, oldest first, capped with the total', () => {
  const list = [
    item('c', 'third', { created_at: '2026-12-03T09:00:00' }),
    item('a', 'first', { created_at: '2026-12-01T09:00:00' }),
    item('b', 'second', { created_at: '2026-12-02T09:00:00', closes: 'said' }),
    item('shown', 'came up and was not said', { closes: 'said', surfaced_at: '2026-12-04T09:00:00', created_at: '2026-12-04T09:00:00' }),
    item('fired', 'fired', { last_fired_date: '2026-12-04' }),
    item('done', 'done', { status: 'done' }),
    item('timed', 'timed', { trigger: { kind: 'at' } }),
  ];
  assert.deepEqual(nextContactQueueFrom(list, 2), { items: [list[1], list[2]], total: 4 });
  assert.deepEqual(nextContactQueueFrom(null), { items: [], total: 0 });
});
