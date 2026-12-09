import { sql } from "drizzle-orm";
import type { JsonObject } from "effect/Schema";
import {
  foreignKey,
  integer,
  sqliteTable,
  text,
  unique,
} from "drizzle-orm/sqlite-core";

import { users } from "./users.js";
import { reviewKeyProviders, workspaces } from "./workspaces.js";

export const workspaceReviewCredentials = sqliteTable(
  "workspace_review_credentials",
  {
    id: text("id").primaryKey(),
    workspaceId: integer("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    providerId: text("provider_id", { enum: reviewKeyProviders }).notNull(),
    connectionMetadata: text("connection_metadata", {
      mode: "json",
    }).$type<JsonObject>(),
    ciphertext: text("ciphertext").notNull(),
    last4: text("last4"),
    encryptionContextVersion: integer("encryption_context_version").notNull(),
    createdBy: integer("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    updatedBy: integer("updated_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: integer("created_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
    updatedAt: integer("updated_at", { mode: "timestamp_ms" })
      .notNull()
      .default(sql`(unixepoch() * 1000)`),
  },
  (table) => [unique().on(table.workspaceId, table.id)],
);

export const workspaceReviewSelections = sqliteTable(
  "workspace_review_selections",
  {
    workspaceId: integer("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    activeCredentialId: text("active_credential_id").notNull(),
    activeModelId: text("active_model_id"),
  },
  (table) => [
    foreignKey({
      columns: [table.workspaceId, table.activeCredentialId],
      foreignColumns: [
        workspaceReviewCredentials.workspaceId,
        workspaceReviewCredentials.id,
      ],
      name: "workspace_review_selection_credential_fk",
    }).onDelete("cascade"),
  ],
);
