-- Journal separately from observed_at so already-observed databases gain these columns.
-- Startup checks column metadata under BEGIN IMMEDIATE; existing rows stay NULL.
ALTER TABLE `price_alerts` ADD `notified_price` real;
--> statement-breakpoint
ALTER TABLE `user_games` ADD `last_auto_alert_price` real;
