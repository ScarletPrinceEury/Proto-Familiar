-- Which Proto-Familiar version was running when a snapshot was taken
-- (0.14.166). The keep rule uses it: the last snapshot made under each 0.X
-- version is the one from right before the next big update, and stays.
-- Snapshots from before this column (NULL) were curated by hand once and are
-- never removed automatically.
ALTER TABLE snapshots ADD COLUMN app_version TEXT;
