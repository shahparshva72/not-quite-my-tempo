ALTER TABLE `runner_jobs` ADD `runner_id` text DEFAULT 'claude_actions' NOT NULL;--> statement-breakpoint
ALTER TABLE `runner_jobs` ADD `protocol_version` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `runner_jobs` ADD `model_id` text;