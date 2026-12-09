import { and, eq, getTableColumns } from "drizzle-orm";

import {
  workspaceReviewCredentials,
  workspaceReviewSelections,
} from "../schema/workspace-review-credentials.js";
import { workspaces } from "../schema/workspaces.js";

const {
  geminiKeyCiphertext: _ciphertext,
  geminiKeyLast4: _last4,
  geminiKeyProvider: _provider,
  geminiKeyUpdatedAt: _updatedAt,
  geminiKeyUpdatedBy: _updatedBy,
  reviewModel: _model,
  ...workspaceColumns
} = getTableColumns(workspaces);

const credentialColumns = {
  ciphertext: workspaceReviewCredentials.ciphertext,
  connectionMetadata: workspaceReviewCredentials.connectionMetadata,
  last4: workspaceReviewCredentials.last4,
  providerId: workspaceReviewCredentials.providerId,
  updatedAt: workspaceReviewCredentials.updatedAt,
  encryptionContextVersion: workspaceReviewCredentials.encryptionContextVersion,
};

type Credential = Pick<
  typeof workspaceReviewCredentials.$inferSelect,
  keyof typeof credentialColumns
>;

export type ActiveReviewCredential = Credential & {
  readonly modelId: string | null;
};

export type Workspace = Pick<
  typeof workspaces.$inferSelect,
  keyof typeof workspaceColumns
> & {
  readonly reviewCredential: ActiveReviewCredential | null;
};

export const workspaceReviewSelectionFields = {
  workspace: workspaceColumns,
  credential: credentialColumns,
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
  workspace: Pick<Workspace, keyof typeof workspaceColumns>;
  credential: Credential | null;
  selection: typeof workspaceReviewSelections.$inferSelect | null;
}): Workspace => ({
  ...workspace,
  reviewCredential:
    credential === null || selection === null
      ? null
      : { ...credential, modelId: selection.activeModelId },
});
