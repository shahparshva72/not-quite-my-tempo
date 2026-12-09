import { Context, Data, Effect, Layer, Option, Schema } from "effect";
import {
  ReviewRunRepository,
  WorkspaceRepository,
} from "@not-quite-my-tempo/db";
import type { Workspace } from "@not-quite-my-tempo/db";
import {
  checkGeminiKey,
  checkReviewKeyEndpoint,
  findCatalogModel,
  isPlanModel,
  keyProviderForVendor,
  listReviewModels,
  normalizeCustomEndpoint,
  PROVIDER_DEFINITIONS,
  Reviewer,
  ReviewerLive,
  vendorOf,
} from "@not-quite-my-tempo/reviewer";
import type {
  GeminiProvider,
  ModelListUnavailableError,
  ModelVendor,
  ProviderDefinition,
  ReviewKeyVendor,
  ReviewProvider,
} from "@not-quite-my-tempo/reviewer";

import { decryptToken, encryptToken } from "../auth/token-cipher.js";
import { logInfo } from "../logging.js";
import { authorizeWorkspace } from "./authorization.js";
import type { SessionAccess } from "./authorization.js";

/** Platform-key reviews every workspace gets before it needs its own key. */
export const FREE_TRIAL_REVIEWS = 5;

/**
 * Encryption context binding a stored key to its workspace and provider.
 * Google keys keep the original context so keys saved before OpenAI and
 * Anthropic were added still decrypt.
 */
export const reviewKeyContext = (
  workspaceId: number,
  provider: ReviewProvider,
) =>
  vendorOf(provider) === "google"
    ? `workspace:${workspaceId}:gemini`
    : `workspace:${workspaceId}:${provider}`;

export class InvalidReviewKeyError extends Data.TaggedError(
  "InvalidReviewKeyError",
)<{
  readonly reason:
    | "format"
    | "endpoint"
    | "rejected"
    | "wrong_provider"
    | "provider_disabled";
}> {}

/** The provider couldn't check the key, so it wasn't stored. */
export class ReviewKeyCheckUnavailableError extends Data.TaggedError(
  "ReviewKeyCheckUnavailableError",
) {}

export class NoReviewKeyError extends Data.TaggedError("NoReviewKeyError") {}

class UnsupportedReviewKeyContextError extends Data.TaggedError(
  "UnsupportedReviewKeyContextError",
) {}

/** The model isn't one this workspace may choose. */
export class ModelNotAllowedError extends Data.TaggedError(
  "ModelNotAllowedError",
)<{
  readonly model: string;
}> {}

export interface ReviewKeyCheckerService {
  /** The API that accepts the key, or None when the provider rejects it. */
  readonly check: (
    vendor: ReviewKeyVendor,
    apiKey: string,
  ) => Effect.Effect<
    Option.Option<ReviewProvider>,
    ReviewKeyCheckUnavailableError
  >;
  /** Supported models the key can use; None when the key is rejected. */
  readonly listModels: (
    provider: ReviewProvider,
    apiKey: string,
  ) => Effect.Effect<
    Option.Option<readonly string[]>,
    ModelListUnavailableError
  >;
}

export class ReviewKeyChecker extends Context.Service<
  ReviewKeyChecker,
  ReviewKeyCheckerService
>()("@not-quite-my-tempo/api/ReviewKeyChecker") {}

export const ReviewKeyCheckerLive = Layer.succeed(
  ReviewKeyChecker,
  ReviewKeyChecker.of({
    check: (vendor, apiKey) => {
      const definition = keyProviderForVendor(vendor);

      if (definition === undefined) {
        return Effect.succeed(Option.none());
      }

      const unavailable = () => new ReviewKeyCheckUnavailableError();

      const { credential } = definition.validation;

      if (credential === "google-probe") {
        return checkGeminiKey(apiKey).pipe(Effect.mapError(unavailable));
      }

      if (credential === "list-models") {
        return listReviewModels(definition.id, apiKey).pipe(
          Effect.map(Option.map(() => definition.id)),
          Effect.mapError(unavailable),
        );
      }

      if (credential === "synthetic-probe") {
        return Effect.succeed(Option.none());
      }

      return checkReviewKeyEndpoint(
        definition.id,
        credential.path,
        apiKey,
      ).pipe(Effect.mapError(unavailable));
    },
    listModels: (provider, apiKey) => listReviewModels(provider, apiKey),
  }),
);

export interface TrialStatus {
  readonly used: number;
  readonly total: number;
  readonly remaining: number;
}

/** `used` comes from ReviewRunRepository.trialReviewsUsed (derived). */
export const trialStatus = (used: number): TrialStatus => ({
  used,
  total: FREE_TRIAL_REVIEWS,
  remaining: Math.max(0, FREE_TRIAL_REVIEWS - used),
});

/** Settings page data. Never includes the key, only its last 4. */
export const workspaceSettings = (access: SessionAccess, workspaceId: number) =>
  Effect.gen(function* () {
    const viewer = yield* authorizeWorkspace(
      access,
      workspaceId,
      "view_settings",
    );

    const [usage] = yield* ReviewRunRepository.use((store) =>
      store.trialReviewsUsed([workspaceId]),
    );

    const periodStart = viewer.workspace.subscriptionPeriodStart;

    const creditsUsedX100 =
      periodStart === null
        ? 0
        : yield* ReviewRunRepository.use((store) =>
            store.creditsUsedX100(workspaceId, periodStart),
          );

    return {
      workspace: viewer.workspace,
      viewerRole: viewer.role,
      trial: trialStatus(usage?.used ?? 0),
      creditsUsedX100,
    };
  });

// Only catches paste mistakes (whitespace, quotes, a whole "NAME=value"
// line) before any network call; the provider decides whether the key is
// valid. Google keys come in more than one format.
const keyFormatProblem = (auth: ProviderDefinition["auth"], apiKey: string) =>
  auth.conflictingKeyPrefix !== undefined &&
  apiKey.startsWith(auth.conflictingKeyPrefix)
    ? Option.some<InvalidReviewKeyError["reason"]>("wrong_provider")
    : auth.keyPattern.test(apiKey)
      ? Option.none()
      : Option.some<InvalidReviewKeyError["reason"]>("format");

/**
 * Checks the key with its provider, then stores it encrypted. A key the
 * provider rejects, or couldn't check, is never stored. A key from the same
 * vendor keeps the chosen model; switching vendors resets it.
 */
export const saveReviewKey = (
  access: SessionAccess,
  workspaceId: number,
  vendor: ReviewKeyVendor,
  rawKey: string,
  encryptionKey: string | undefined,
  customEndpoint?: { readonly baseUrl: string; readonly model: string },
) =>
  Effect.gen(function* () {
    const viewer = yield* authorizeWorkspace(
      access,
      workspaceId,
      "manage_settings",
    );

    const definition = keyProviderForVendor(vendor);
    const custom = vendor === "openai_compatible";

    if (
      definition?.enablement.byok !== true ||
      (custom && customEndpoint === undefined)
    ) {
      return yield* new InvalidReviewKeyError({ reason: "provider_disabled" });
    }

    const apiKey = rawKey.trim();

    const problem = keyFormatProblem(definition.auth, apiKey);

    if (Option.isSome(problem)) {
      return yield* new InvalidReviewKeyError({ reason: problem.value });
    }

    const checker = yield* ReviewKeyChecker;

    let endpoint: string | undefined;
    let model: string | null = null;

    if (custom && customEndpoint !== undefined) {
      endpoint = normalizeCustomEndpoint(customEndpoint.baseUrl);
      model = customEndpoint.model.trim();

      if (
        endpoint === undefined ||
        !PROVIDER_DEFINITIONS.openai_compatible.validation.modelPattern.test(
          model,
        )
      ) {
        return yield* new InvalidReviewKeyError({ reason: "endpoint" });
      }

      const supported = yield* probeReviewModel(
        { apiKey, provider: "openai_compatible", baseUrl: endpoint },
        model,
      );

      if (Option.isNone(supported)) {
        return yield* new InvalidReviewKeyError({ reason: "rejected" });
      }
    }

    const provider = custom
      ? Option.some("openai_compatible" as const)
      : yield* checker.check(vendor, apiKey);

    if (Option.isNone(provider)) {
      return yield* new InvalidReviewKeyError({ reason: "rejected" });
    }

    const ciphertext = yield* encryptToken(
      encryptionKey,
      apiKey,
      endpoint === undefined
        ? reviewKeyContext(workspaceId, provider.value)
        : customReviewKeyContext(workspaceId, endpoint),
    );

    const previous = viewer.workspace.reviewCredential;

    yield* WorkspaceRepository.use((store) =>
      store.saveReviewKeyWithAudit({
        workspaceId,
        actorUserId: access.userId,
        previousLast4: previous?.last4 ?? null,
        ciphertext,
        last4: apiKey.slice(-4),
        provider: provider.value,
        endpoint,
        model: custom
          ? model
          : previous !== null && vendorOf(previous.providerId) === vendor
            ? previous.modelId
            : null,
      }),
    );

    yield* logInfo("review_key_saved", {
      workspaceId,
      actorUserId: access.userId,
      provider: provider.value,
    });
  });

export const removeReviewKey = (access: SessionAccess, workspaceId: number) =>
  Effect.gen(function* () {
    const viewer = yield* authorizeWorkspace(
      access,
      workspaceId,
      "manage_settings",
    );

    // Removing a key that isn't there is a no-op, so repeats audit nothing.
    const credential = viewer.workspace.reviewCredential;

    if (credential === null) {
      return;
    }

    yield* WorkspaceRepository.use((store) =>
      store.removeReviewKeyWithAudit({
        workspaceId,
        actorUserId: access.userId,
        previousLast4: credential.last4,
      }),
    );

    yield* logInfo("review_key_removed", {
      workspaceId,
      actorUserId: access.userId,
    });
  });

export const customReviewKeyContext = (workspaceId: number, endpoint: string) =>
  `workspace:${workspaceId}:openai_compatible:v2:${endpoint}`;

/** The workspace's own key, decrypted, with the API it works with. */
export const decryptWorkspaceKey = (
  workspace: Workspace,
  encryptionKey: string | undefined,
  allowCustom = false,
) =>
  Effect.gen(function* () {
    const credential = workspace.reviewCredential;

    if (credential === null) {
      return yield* new NoReviewKeyError();
    }

    const provider = credential.providerId;

    if (provider === "openai_compatible") {
      const endpoint = credential.connectionMetadata?.["baseUrl"];

      if (
        !allowCustom ||
        credential.encryptionContextVersion !== 2 ||
        !Schema.is(Schema.String)(endpoint) ||
        normalizeCustomEndpoint(endpoint) !== endpoint
      ) {
        return yield* new UnsupportedReviewKeyContextError();
      }

      const apiKey = yield* decryptToken(
        encryptionKey,
        credential.ciphertext,
        customReviewKeyContext(workspace.id, endpoint),
      );

      return { apiKey, provider, baseUrl: endpoint };
    }

    if (credential.encryptionContextVersion !== 1) {
      return yield* new UnsupportedReviewKeyContextError();
    }

    const apiKey = yield* decryptToken(
      encryptionKey,
      credential.ciphertext,
      reviewKeyContext(workspace.id, provider),
    );

    return { apiKey, provider };
  });

/**
 * The models the workspace's own key can use, for the settings picker.
 * None when there's no key or the list couldn't be read; the page then
 * offers a plain model ID field.
 */
export const ownKeyModelOptions = (
  workspace: Workspace,
  encryptionKey: string | undefined,
) =>
  Effect.gen(function* () {
    if (workspace.reviewCredential?.providerId === "openai_compatible") {
      return Option.none<readonly string[]>();
    }

    const key = yield* decryptWorkspaceKey(workspace, encryptionKey);

    const checker = yield* ReviewKeyChecker;

    return yield* checker.listModels(key.provider, key.apiKey);
  }).pipe(Effect.orElseSucceed(() => Option.none<readonly string[]>()));

// Model IDs end up in Gemini's URL path; anything else is a paste mistake.
const MODEL_ID = /^[A-Za-z0-9._-]{1,100}$/;

const probeReviewModel = (
  key: { apiKey: string; provider: ReviewProvider; baseUrl?: string },
  model: string,
) =>
  Reviewer.use((reviewer) =>
    reviewer.review({
      repository: "example/model-check",
      pullRequestNumber: 1,
      title: "Update a sample greeting",
      body: "",
      diff: "diff --git a/hello.txt b/hello.txt\n--- a/hello.txt\n+++ b/hello.txt\n@@ -1 +1 @@\n-Hello.\n+Hello!",
      priorReview: null,
      context: null,
      intensity: "studio_band",
      tone: "standard",
    }),
  ).pipe(
    Effect.provide(
      ReviewerLive({ ...key, model, maxRetries: 0, timeoutMillis: 20_000 }),
    ),
    Effect.as(Option.some([model])),
    Effect.orElseSucceed(() => Option.none<readonly string[]>()),
  );

/**
 * Sets the model own-key reviews use. An empty choice means the provider's
 * default; otherwise the model must be one the key can use right now.
 */
export const saveReviewModel = (
  access: SessionAccess,
  workspaceId: number,
  rawModel: string,
  encryptionKey: string | undefined,
  allowCustom = false,
) =>
  Effect.gen(function* () {
    const viewer = yield* authorizeWorkspace(
      access,
      workspaceId,
      "manage_settings",
    );

    const model = rawModel.trim();
    const credential = viewer.workspace.reviewCredential;
    const custom = credential?.providerId === "openai_compatible";

    if (custom && (!allowCustom || model === "")) {
      return yield* new ModelNotAllowedError({ model });
    }

    if (model !== "") {
      const definition: ProviderDefinition | undefined =
        credential === null
          ? undefined
          : PROVIDER_DEFINITIONS[credential.providerId];

      const validation = definition?.validation;

      if (!(validation?.modelPattern ?? MODEL_ID).test(model)) {
        return yield* new ModelNotAllowedError({ model });
      }

      const key = yield* decryptWorkspaceKey(
        viewer.workspace,
        encryptionKey,
        allowCustom,
      );

      const checker = yield* ReviewKeyChecker;

      const models = custom
        ? yield* probeReviewModel(key, model)
        : yield* checker
            .listModels(key.provider, key.apiKey)
            .pipe(
              Effect.catchTag("ModelListUnavailableError", () =>
                validation?.model === "discovery-with-probe-fallback"
                  ? probeReviewModel(key, model)
                  : Effect.fail(new ReviewKeyCheckUnavailableError()),
              ),
            );

      if (Option.isNone(models) || !models.value.includes(model)) {
        return yield* new ModelNotAllowedError({ model });
      }
    }

    yield* WorkspaceRepository.use((store) =>
      store.saveReviewModelWithAudit({
        workspaceId,
        actorUserId: access.userId,
        previousModel: credential?.modelId ?? null,
        model: model === "" ? null : model,
        mirrorLegacy: !custom,
      }),
    );
  });

/**
 * Sets the paid plan's model: a catalog model the plan offers, whose
 * provider has a platform key configured. Empty means the plan default.
 */
export const savePlanModel = (
  access: SessionAccess,
  workspaceId: number,
  rawModel: string,
  platformVendors: ReadonlySet<ModelVendor>,
  geminiProvider: GeminiProvider,
) =>
  Effect.gen(function* () {
    const viewer = yield* authorizeWorkspace(
      access,
      workspaceId,
      "manage_settings",
    );

    const model = rawModel.trim();
    const known = model === "" ? undefined : findCatalogModel(model);

    if (
      model !== "" &&
      (known === undefined ||
        !isPlanModel(known) ||
        !platformVendors.has(known.vendor))
    ) {
      return yield* new ModelNotAllowedError({ model });
    }

    const provider =
      known?.vendor === "google" ? geminiProvider : (known?.vendor ?? null);

    yield* WorkspaceRepository.use((store) =>
      store.savePlanModelWithAudit({
        workspaceId,
        actorUserId: access.userId,
        previousModel: viewer.workspace.planModel,
        model: model === "" ? null : model,
        provider,
      }),
    );
  });
