CREATE TABLE `workspace_review_credentials` (
	`id` text PRIMARY KEY NOT NULL,
	`workspace_id` integer NOT NULL,
	`provider_id` text NOT NULL,
	`connection_metadata` text,
	`ciphertext` text NOT NULL,
	`last4` text,
	`encryption_context_version` integer NOT NULL,
	`created_by` integer,
	`updated_by` integer,
	`created_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	`updated_at` integer DEFAULT (unixepoch() * 1000) NOT NULL,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`created_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`updated_by`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workspace_review_credentials_workspace_id_id_unique` ON `workspace_review_credentials` (`workspace_id`,`id`);--> statement-breakpoint
CREATE TABLE `workspace_review_selections` (
	`workspace_id` integer PRIMARY KEY NOT NULL,
	`active_credential_id` text NOT NULL,
	`active_model_id` text,
	FOREIGN KEY (`workspace_id`) REFERENCES `workspaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`workspace_id`,`active_credential_id`) REFERENCES `workspace_review_credentials`(`workspace_id`,`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
ALTER TABLE `workspaces` ADD `plan_provider_id` text;
--> statement-breakpoint
-- Version 1 uses the original provider-bound workspace context.
-- Keys that predate provider tracking were Gemini API keys.
INSERT INTO workspace_review_credentials (
	id, workspace_id, provider_id, ciphertext, last4, encryption_context_version,
	updated_by, created_at, updated_at
)
SELECT 'legacy:' || id, id, coalesce(gemini_key_provider, 'gemini_api'),
	gemini_key_ciphertext, gemini_key_last4, 1, gemini_key_updated_by,
	coalesce(gemini_key_updated_at, updated_at), coalesce(gemini_key_updated_at, updated_at)
FROM workspaces WHERE gemini_key_ciphertext IS NOT NULL
ON CONFLICT(id) DO NOTHING;
--> statement-breakpoint
INSERT INTO workspace_review_selections (workspace_id, active_credential_id, active_model_id)
SELECT id, 'legacy:' || id, review_model
FROM workspaces WHERE gemini_key_ciphertext IS NOT NULL
ON CONFLICT(workspace_id) DO NOTHING;
--> statement-breakpoint
-- Mirror the compatibility slot in the same transaction, even on the old Worker.
CREATE TRIGGER mirror_workspace_review_key
AFTER UPDATE OF gemini_key_ciphertext, gemini_key_provider, gemini_key_last4, gemini_key_updated_at, gemini_key_updated_by
ON workspaces
BEGIN
	DELETE FROM workspace_review_credentials
	WHERE workspace_id = NEW.id AND NEW.gemini_key_ciphertext IS NULL;

	INSERT INTO workspace_review_credentials (
		id, workspace_id, provider_id, ciphertext, last4, encryption_context_version,
		created_by, updated_by, created_at, updated_at
	)
	SELECT 'legacy:' || NEW.id, NEW.id, coalesce(NEW.gemini_key_provider, 'gemini_api'),
		NEW.gemini_key_ciphertext, NEW.gemini_key_last4, 1, NEW.gemini_key_updated_by,
		NEW.gemini_key_updated_by, coalesce(NEW.gemini_key_updated_at, NEW.updated_at),
		coalesce(NEW.gemini_key_updated_at, NEW.updated_at)
	WHERE NEW.gemini_key_ciphertext IS NOT NULL
	ON CONFLICT(id) DO UPDATE SET
		provider_id = excluded.provider_id, ciphertext = excluded.ciphertext,
		last4 = excluded.last4, encryption_context_version = excluded.encryption_context_version,
		updated_by = excluded.updated_by, updated_at = excluded.updated_at;

	INSERT INTO workspace_review_selections (workspace_id, active_credential_id, active_model_id)
	SELECT NEW.id, 'legacy:' || NEW.id, NEW.review_model
	WHERE NEW.gemini_key_ciphertext IS NOT NULL
	ON CONFLICT(workspace_id) DO UPDATE SET
		active_credential_id = excluded.active_credential_id, active_model_id = excluded.active_model_id;
END;
--> statement-breakpoint
CREATE TRIGGER mirror_workspace_review_model
AFTER UPDATE OF review_model ON workspaces
BEGIN
	UPDATE workspace_review_selections
	SET active_model_id = NEW.review_model
	WHERE workspace_id = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER clear_old_workspace_plan_provider
AFTER UPDATE OF plan_model ON workspaces
BEGIN
	UPDATE workspaces SET plan_provider_id = NULL WHERE id = NEW.id;
END;