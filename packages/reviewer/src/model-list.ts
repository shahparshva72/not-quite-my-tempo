import { Data, Effect, Option, Schema } from "effect";

import { isSupportedGeneration, MODEL_CATALOG } from "./catalog.js";
import type { ReviewProvider } from "./catalog.js";
import {
  ANTHROPIC_VERSION,
  PROVIDER_DEFINITIONS,
  providerAuthHeaders,
} from "./providers.js";

/** The provider didn't answer the model list, so nothing can be decided. */
export class ModelListUnavailableError extends Data.TaggedError(
  "ModelListUnavailableError",
)<{
  readonly provider: ReviewProvider;
  readonly status: number | null;
}> {}

export interface ModelListConfig {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

// OpenAI's list mixes in embedding, audio, image, and moderation models.
const NOT_A_CHAT_MODEL =
  /embedding|tts|whisper|dall-e|image|audio|realtime|moderation|transcribe|search/;

const IdList = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String })),
});

const OpenRouterList = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      supported_parameters: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
});

const GeminiModelList = Schema.Struct({
  models: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      supportedGenerationMethods: Schema.optional(Schema.Array(Schema.String)),
    }),
  ),
});

const catalogOrder = (id: string) => {
  const index = MODEL_CATALOG.findIndex((model) => model.id === id);

  return index === -1 ? MODEL_CATALOG.length : index;
};

/** Supported models first in catalog order, then the rest by name. */
const sortModels = (ids: readonly string[]) =>
  [...new Set(ids)].sort(
    (left, right) =>
      catalogOrder(left) - catalogOrder(right) || left.localeCompare(right),
  );

const modelIds = (kind: "gemini" | "standard" | "openrouter", body: string) => {
  if (kind === "gemini") {
    return Schema.decodeUnknownEffect(Schema.fromJsonString(GeminiModelList))(
      body,
    ).pipe(
      Effect.map((list) =>
        list.models.flatMap((model) =>
          model.supportedGenerationMethods?.includes("generateContent") ===
          false
            ? []
            : [model.name.replace(/^models\//, "")],
        ),
      ),
    );
  }

  if (kind === "openrouter") {
    return Schema.decodeUnknownEffect(Schema.fromJsonString(OpenRouterList))(
      body,
    ).pipe(
      Effect.map((list) =>
        list.data.flatMap((model) =>
          model.supported_parameters?.some(
            (parameter) =>
              parameter === "structured_outputs" ||
              parameter === "response_format",
          )
            ? [model.id]
            : [],
        ),
      ),
    );
  }

  return Schema.decodeUnknownEffect(Schema.fromJsonString(IdList))(body).pipe(
    Effect.map((list) => list.data.map((model) => model.id)),
  );
};

/**
 * The supported models a key can use, from the provider's free model list
 * (no tokens spent). None means the provider rejected the key. Vertex AI
 * express mode has no list, so its options are the catalog's Gemini models.
 */
export const listReviewModels = (
  provider: ReviewProvider,
  apiKey: string,
  config: ModelListConfig = {},
): Effect.Effect<
  Option.Option<readonly string[]>,
  ModelListUnavailableError
> => {
  const unavailable = (status: number | null) =>
    new ModelListUnavailableError({ provider, status });

  if (!Object.hasOwn(PROVIDER_DEFINITIONS, provider)) {
    return Effect.fail(unavailable(null));
  }

  const definition = PROVIDER_DEFINITIONS[provider];
  const { discovery, vendor } = definition;

  if (vendor === "openai_compatible") {
    return Effect.succeed(Option.none());
  }

  if (discovery.kind === "catalog") {
    return Effect.succeed(
      Option.some(
        MODEL_CATALOG.flatMap((model) =>
          model.vendor === vendor ? [model.id] : [],
        ),
      ),
    );
  }

  const url = `${config.baseUrl ?? definition.baseUrl}${discovery.path}`;
  const headers = providerAuthHeaders(definition.auth, apiKey);

  if (definition.protocol === "anthropic-messages") {
    headers["anthropic-version"] = ANTHROPIC_VERSION;
  }

  const fetchImpl =
    config.fetchImpl ??
    ((input: RequestInfo | URL, init?: RequestInit) =>
      globalThis.fetch(input, init));

  return Effect.gen(function* () {
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetchImpl(
          url,
          discovery.kind === "openrouter"
            ? { headers, redirect: "manual", signal }
            : { headers },
        ),
      catch: () => unavailable(null),
    }).pipe(
      Effect.timeoutOrElse({
        duration: "10 seconds",
        orElse: () => Effect.fail(unavailable(null)),
      }),
    );

    if ([400, 401, 403, 404].includes(response.status)) {
      return Option.none();
    }

    if (!response.ok) {
      return yield* unavailable(response.status);
    }

    const body = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: () => unavailable(response.status),
    });

    const ids = yield* modelIds(discovery.kind, body).pipe(
      Effect.mapError(() => unavailable(response.status)),
    );

    return Option.some(
      sortModels(
        vendor === "openrouter"
          ? ids.filter((id) =>
              PROVIDER_DEFINITIONS.openrouter.validation.modelPattern.test(id),
            )
          : ids.filter(
              (id) =>
                isSupportedGeneration(vendor, id) && !NOT_A_CHAT_MODEL.test(id),
            ),
      ),
    );
  });
};
