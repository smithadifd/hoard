-- The IsThereAnyDeal id each price was fetched with. NULL for every existing row:
-- today's link is not proof of the link an old price came from.
-- Startup checks column metadata under BEGIN IMMEDIATE; existing rows stay NULL.
ALTER TABLE `price_snapshots` ADD `fetched_itad_id` text;
