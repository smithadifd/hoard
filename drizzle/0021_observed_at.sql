-- Startup checks each column under BEGIN IMMEDIATE, adds only absent columns,
-- and journals atomically. Existing rows stay NULL; created_at is unchanged.
ALTER TABLE `price_snapshots` ADD `observed_at` text;
--> statement-breakpoint
ALTER TABLE `price_alerts` ADD `notified_price` real;
--> statement-breakpoint
ALTER TABLE `user_games` ADD `last_auto_alert_price` real;