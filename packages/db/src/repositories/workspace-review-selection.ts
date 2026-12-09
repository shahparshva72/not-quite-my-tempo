import { and, eq } from "drizzle-orm";

import {
  workspaceReviewCredentials,
  workspaceReviewSelections,
} from "../schema/workspace-review-credentials.js";
import { workspaces } from "../schema/workspaces.js";

export type Workspace = typeof workspaces.$inferSelect & {
  readonly reviewKeyContextVersion: number;
};

export const workspaceReviewSelectionFields = {
  workspace: workspaces,
  credential: workspaceReviewCredentials,
  selection: workspaceReviewSelections,
};

export const workspaceSelectionJoin = eq(
  workspaceReviewSelections.workspaceId,
  workspaces.id,
);

export const workspaceCredentialJoin = and(
  eq(
    workspaceReviewCredentials.workspaceId,
    workspaceReviewSelections.workspaceId,
  ),
  eq(
    workspaceReviewCredentials.id,
    workspaceReviewSelections.activeCredentialId,
  ),
);

export const withActiveReviewCredential = ({
  workspace,
  credential,
  selection,
}: {
  workspace: typeof workspaces.$inferSelect;
  credential: typeof workspaceReviewCredentials.$inferSelect | null;
  selection: typeof workspaceReviewSelections.$inferSelect | null;
}): Workspace =>
  credential === null || selection === null
    ? { ...workspace, reviewKeyContextVersion: 1 }
    : {
        ...workspace,
        geminiKeyCiphertext: credential.ciphertext,
        geminiKeyLast4: credential.last4,
        geminiKeyProvider: credential.providerId,
        geminiKeyUpdatedAt: credential.updatedAt,
        geminiKeyUpdatedBy: credential.updatedBy,
        reviewModel: selection.activeModelId,
        reviewKeyContextVersion: credential.encryptionContextVersion,
      };
