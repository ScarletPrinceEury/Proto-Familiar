-- Next-contact intentions come back (D2 step 1, known-issues-fix-plans.md).
--
-- An 'on_next_contact' intention used to have no way back into a conversation:
-- intentions_due skips that trigger, and nothing else listed it. temporal_context
-- now returns the ones set before the current contact started; these two columns
-- say how each one closes.
--
--   closes      'done' (default): it needs a real act, so it stays in front of me
--               until I mark it done or drop it. Every existing row is 'done', so
--               nothing is closed that wasn't before.
--               'said': the whole action is saying it. It shows on one live turn
--               with my human, and the next contact lookup closes it in code (the
--               deferred-tell pattern), so it never depends on me remembering a
--               bookkeeping call.
--   surfaced_at local-naive ISO of the turn a 'said' item was shown on; NULL until
--               then.
ALTER TABLE intentions ADD COLUMN closes TEXT NOT NULL DEFAULT 'done';
ALTER TABLE intentions ADD COLUMN surfaced_at TEXT;
