-- Intentions get acted on, and say how they ended (0.14.170, ward decision).
--
-- Before this a "say" intention closed by being SHOWN once, whether or not I
-- said it; a project could be thought about but had nowhere to keep how far it
-- got; and things to practise sat in the to-do list with no way to finish.
--
--   note             where I got to last time (a project), in my own words
--   blocked_on       what it is waiting for, when something outside me is
--   worked_at        local-naive ISO of the last sitting on it
--   outcome          how it closed: 'did' | 'said' | 'answered' | 'folded' | 'moved'
--   went_into        where an answered / folded / moved one went (an id or path)
--   shown_in_contact how many live turns have shown a "say" one in this contact
--   contacts_shown   how many separate contacts it has come up in
--   marks_json       for a 'practice': each time I caught it, [{at, note}]
--
-- trigger_kind gains 'practice' (a habit I'm working on) and 'wish' (something
-- I'd like that I can't do from here). Neither is ever due or counted as open.
ALTER TABLE intentions ADD COLUMN note TEXT;
ALTER TABLE intentions ADD COLUMN blocked_on TEXT;
ALTER TABLE intentions ADD COLUMN worked_at TEXT;
ALTER TABLE intentions ADD COLUMN outcome TEXT;
ALTER TABLE intentions ADD COLUMN went_into TEXT;
ALTER TABLE intentions ADD COLUMN shown_in_contact INTEGER NOT NULL DEFAULT 0;
ALTER TABLE intentions ADD COLUMN contacts_shown INTEGER NOT NULL DEFAULT 0;
ALTER TABLE intentions ADD COLUMN marks_json TEXT NOT NULL DEFAULT '[]';
