-- When the user explicitly chose the purchase basis. NULL for every existing row:
-- an old default and an old deliberate story choice cannot be told apart.
-- Startup checks column metadata under BEGIN IMMEDIATE; existing rows stay NULL.
ALTER TABLE `user_games` ADD `playtime_source_chosen_at` text;
