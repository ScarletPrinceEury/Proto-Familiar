/**
 * intention-kinds.js — which of my intentions are to-dos, and how each kind
 * reads in a line. Two kinds never are (0.14.170, ward decision): a 'practice'
 * is a habit I'm working on, marked each time I catch it, and a 'wish' is
 * something I'd like and can't do from here. Neither comes due, wakes me or
 * counts against how many I can hold. Mirror of NOT_TO_DO_KINDS in
 * unruh/src/unruh/intention.py.
 */
export const NOT_TO_DO_KINDS = new Set(['practice', 'wish']);

export const isToDo = (i) => !NOT_TO_DO_KINDS.has(i?.trigger?.kind);

/** When it comes back, in a few words. Pure. */
export function describeIntentionTrigger(trigger = {}) {
  switch (trigger?.kind) {
    case 'at':    return trigger.at ? `due ${trigger.at}` : 'due at a set time';
    case 'phase': return trigger.recurring ? `every ${trigger.phase} phase` : `next ${trigger.phase} phase`;
    case 'on_next_contact': return 'next time we talk';
    case 'free_time': return 'in my free time';
    case 'practice':  return 'something I practise';
    case 'wish':      return 'a wish';
    default: return '';
  }
}
