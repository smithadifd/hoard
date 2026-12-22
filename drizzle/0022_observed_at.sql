-- Startup checks each column under BEGIN IMMEDIATE, adds only absent columns,
-- and journals atomically. Existing rows stay NULL; created_at is unchanged.
ALTER TABLE `price_snapshots` ADD `observed_at` text;