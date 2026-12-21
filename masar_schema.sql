CREATE TABLE IF NOT EXISTS `listings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`public_no` text NOT NULL,
	`owner_id` text NOT NULL,
	`type` text NOT NULL,
	`origin` text NOT NULL,
	`destination` text NOT NULL,
	`description` text NOT NULL,
	`weight` text NOT NULL,
	`available_date` text NOT NULL,
	`price` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`owner_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE IF NOT EXISTS `service_requests` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`public_no` text NOT NULL,
	`listing_id` integer NOT NULL,
	`requester_id` text NOT NULL,
	`message` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL, `assigned_staff_phone` text, `quote_amount` text, `quote_currency` text,
	FOREIGN KEY (`listing_id`) REFERENCES `listings`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`requester_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE IF NOT EXISTS `sessions` (
	`token_hash` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`expires_at` text NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE IF NOT EXISTS `settings` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
CREATE TABLE IF NOT EXISTS `users` (
	`id` text PRIMARY KEY NOT NULL,
	`phone` text NOT NULL,
	`name` text NOT NULL,
	`city` text NOT NULL,
	`role` text NOT NULL,
	`created_at` text NOT NULL,
	`verified_at` text NOT NULL
, `email` text);
CREATE TABLE IF NOT EXISTS `verification_requests` (
	`id` text PRIMARY KEY NOT NULL,
	`phone` text NOT NULL,
	`name` text NOT NULL,
	`city` text NOT NULL,
	`role` text NOT NULL,
	`action` text NOT NULL,
	`code_salt` text NOT NULL,
	`code_hash` text NOT NULL,
	`status` text NOT NULL,
	`created_at` text NOT NULL,
	`expires_at` text NOT NULL
, `attempts` integer DEFAULT 0 NOT NULL, `email` text);
CREATE TABLE IF NOT EXISTS `staff` (
	`phone` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`active` integer NOT NULL,
	`created_at` text NOT NULL
, `email` text);
CREATE TABLE IF NOT EXISTS `request_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`request_id` integer NOT NULL,
	`actor_phone` text,
	`actor_role` text NOT NULL,
	`event_type` text NOT NULL,
	`note` text DEFAULT '' NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`request_id`) REFERENCES `service_requests`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE IF NOT EXISTS masar_media (
  object_key TEXT PRIMARY KEY,
  size INTEGER NOT NULL CHECK (size > 0)
);
CREATE TABLE IF NOT EXISTS masar_media_parts (
  object_key TEXT NOT NULL REFERENCES masar_media(object_key) ON DELETE CASCADE,
  part_no INTEGER NOT NULL CHECK (part_no >= 0),
  data_b64 TEXT NOT NULL,
  PRIMARY KEY (object_key, part_no)
);
CREATE UNIQUE INDEX IF NOT EXISTS `listings_public_no_unique` ON `listings` (`public_no`);
CREATE UNIQUE INDEX IF NOT EXISTS `service_requests_public_no_unique` ON `service_requests` (`public_no`);
CREATE UNIQUE INDEX IF NOT EXISTS `users_phone_unique` ON `users` (`phone`);
CREATE UNIQUE INDEX IF NOT EXISTS `staff_email_unique` ON `staff` (`email`);
CREATE UNIQUE INDEX IF NOT EXISTS `users_email_unique` ON `users` (`email`);
