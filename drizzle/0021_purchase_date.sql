-- The date a game was bought, kept apart from price_paid_at (the time a price
-- was recorded). NULL means unknown. purchased_at_suggested holds the library
-- sync's purchase-detection date; it only prefills the confirm step and is
-- never read as a purchase date.
ALTER TABLE `user_games` ADD COLUMN `purchased_at` text;--> statement-breakpoint
ALTER TABLE `user_games` ADD COLUMN `purchased_at_suggested` text;--> statement-breakpoint
-- Carry over only stored values that are a bare YYYY-MM-DD date. The app has
-- only ever written a full timestamp to price_paid_at (the moment the price was
-- typed in, not the purchase), so those, and empty or NULL values, copy nothing.
UPDATE `user_games`
SET `purchased_at` = `price_paid_at`
WHERE length(`price_paid_at`) = 10
  AND `price_paid_at` GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]';
