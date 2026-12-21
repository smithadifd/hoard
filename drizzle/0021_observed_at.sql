-- The startup runner checks column metadata under BEGIN IMMEDIATE before
-- executing this additive SQL. Existing rows stay NULL. A database that
-- already has the column, or has no price_snapshots table, is journaled
-- without a second ALTER. created_at is not this column.
ALTER TABLE `price_snapshots` ADD `observed_at` text;