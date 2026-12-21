-- The startup runner checks existing column metadata under BEGIN IMMEDIATE
-- before executing this additive SQL, so earlier manual repairs are preserved.
ALTER TABLE `games` ADD COLUMN `is_released` integer;
