import {
  Context,
  Duration,
  Effect,
  Layer,
  Option,
  Predicate,
  Schedule,
  Schema,
} from "effect";

import { reviewEffort } from "./catalog.js";
import type { ReviewProvider } from "./catalog.js";
import {
  isRetryableReviewerError,
  providerErrorFor,
  ReviewOutputInvalidError,
  ReviewProviderError,
  ReviewTimeoutError,
  truncateDetail,
} from "./errors.js";
import type { ReviewerError } from "./errors.js";
import { buildReviewUserPrompt, buildSystemPrompt } from "./prompt.js";
import type { ReviewInput } from "./prompt.js";
import { normalizeCustomEndpoint } from "./custom-endpoint.js";
import {
  ANTHROPIC_VERSION,
  PROVIDER_DEFINITIONS,
  providerAuthHeaders,
} from "./providers.js";
import type { ProtocolId, ProviderDefinition } from "./providers.js";
import {
  Review,
  geminiResponseJsonSchema,
  reviewJsonSchema,
} from "./schema.js";

/** The platform key's model when GEMINI_MODEL isn't set, and the trial's. */
export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";

// Overload answers (429/503) come back fast; give the provider a few
// seconds to recover rather than half a second.
const DEFAULT_RETRY_BASE_MILLIS = 2_000;

const DEFAULT_MAX_RETRIES = 3;

// Gemini 3.x models think before answering, and under load even a short
// prompt can take half a minute; 60s timed out real reviews. How long a
// review takes follows how long the model thinks, not the prompt size: on
// the Martian benchmark a 39k-token prompt thought for 43k tokens and hit
// 180s on every attempt, then finished within 360s. Seven minutes leaves
// the run-review step (10 minutes) room to fetch repository context first.
const DEFAULT_TIMEOUT_MILLIS = 420_000;

// No request sets a temperature. Every supported model reasons before it
// answers: Claude 5.5+ and GPT reasoning models reject sampling settings,
// and Google warns that Gemini 3+ below 1.0 can loop or reason worse. How
// hard each model thinks comes from the catalog's `effort` instead.

// Anthropic requires an explicit cap, and thinking counts toward it: room
// for a long review plus high-effort thinking on a large diff.
const ANTHROPIC_MAX_TOKENS = 32_000;

// The name OpenAI sees for the structured review.
const REVIEW_OBJECT_NAME = "fletcher_review";

export interface ReviewUsage {
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly totalTokens: number | null;
  /**
   * Input tokens served from the provider's prompt cache, counted inside
   * `inputTokens`. Absent on results persisted before it was recorded.
   */
  readonly cachedInputTokens?: number | null;
}

export interface ReviewResult {
  readonly review: Review;
  readonly provider: ReviewProvider;
  readonly model: string;
  readonly usage: ReviewUsage;
}

export interface ReviewerService {
  readonly review: (
    input: ReviewInput,
  ) => Effect.Effect<ReviewResult, ReviewerError>;
}

export class Reviewer extends Context.Service<Reviewer, ReviewerService>()(
  "@not-quite-my-tempo/reviewer/Reviewer",
) {}

export interface ReviewerConfig {
  readonly provider: ReviewProvider;
  readonly apiKey: string;
  readonly model: string;
  /**
   * The Google Cloud project behind a Vertex AI express key. When known,
   * calls go to the global location, which serves models us-central1
   * doesn't (see detectVertexProject).
   */
  readonly vertexProject?: string;
  /** Overrides the provider's API origin (tests). */
  readonly baseUrl?: string;
  /** Defaults to the global fetch; tests answer locally. */
  readonly fetchImpl?: typeof fetch;
  readonly timeoutMillis?: number;
  readonly retryBaseMillis?: number;
  readonly maxRetries?: number;
}

interface ProviderReply {
  readonly reviewJson: string;
  readonly usage: ReviewUsage;
}

/** One provider call: where it goes, and how to read a 2xx reply. */
interface ProviderRequest {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly read: (
    body: string,
  ) => Effect.Effect<
    ProviderReply,
    ReviewOutputInvalidError | ReviewProviderError
  >;
}

const OptionalCount = Schema.optional(Schema.Number);

// One event of a streamGenerateContent reply. Chunks may carry no text
// (the last often holds only usage), and usage counts are cumulative.
const GeminiChunk = Schema.Struct({
  candidates: Schema.optional(
    Schema.Array(
      Schema.Struct({
        content: Schema.optional(
          Schema.Struct({
            parts: Schema.optional(
              Schema.Array(
                Schema.Struct({
                  text: Schema.optional(Schema.String),
                  thought: Schema.optional(Schema.Boolean),
                }),
              ),
            ),
          }),
        ),
      }),
    ),
  ),
  usageMetadata: Schema.optional(
    Schema.Struct({
      promptTokenCount: OptionalCount,
      cachedContentTokenCount: OptionalCount,
      candidatesTokenCount: OptionalCount,
      thoughtsTokenCount: OptionalCount,
      totalTokenCount: OptionalCount,
    }),
  ),
});

// A failure Google reports inside the stream, after a 200 status.
const GeminiStreamError = Schema.Struct({
  error: Schema.Struct({ code: Schema.Number }),
});

type GeminiUsage = (typeof GeminiChunk.Type)["usageMetadata"];

/** The data of each server-sent event in a fully read stream, in order. */
const serverSentEventData = (body: string) =>
  body.split(/\r?\n\r?\n/).flatMap((event) => {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).replace(/^ /, ""));

    return data.length === 0 ? [] : [data.join("\n")];
  });

// Gemini reports thinking apart from the answer but bills both as output.
// OpenAI and Anthropic already count reasoning in their output totals.
const geminiOutputTokens = (usage: GeminiUsage) => {
  const answer = usage?.candidatesTokenCount;
  const thinking = usage?.thoughtsTokenCount;

  return answer === undefined && thinking === undefined
    ? null
    : (answer ?? 0) + (thinking ?? 0);
};

const OpenAiEnvelope = Schema.Struct({
  status: Schema.optional(Schema.String),
  output: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      content: Schema.optional(
        Schema.Array(
          Schema.Struct({
            type: Schema.String,
            text: Schema.optional(Schema.String),
          }),
        ),
      ),
    }),
  ),
  usage: Schema.optional(
    Schema.Struct({
      input_tokens: OptionalCount,
      input_tokens_details: Schema.optional(
        Schema.Struct({ cached_tokens: OptionalCount }),
      ),
      output_tokens: OptionalCount,
      total_tokens: OptionalCount,
    }),
  ),
});

const AnthropicEnvelope = Schema.Struct({
  stop_reason: Schema.optional(Schema.NullOr(Schema.String)),
  content: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      text: Schema.optional(Schema.String),
    }),
  ),
  usage: Schema.optional(
    Schema.Struct({
      input_tokens: OptionalCount,
      output_tokens: OptionalCount,
    }),
  ),
});

const ChatCompletionEnvelope = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      finish_reason: Schema.NullOr(Schema.String),
      message: Schema.Struct({
        content: Schema.optional(Schema.NullOr(Schema.String)),
        refusal: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    }),
  ),
  usage: Schema.optional(
    Schema.Struct({
      prompt_tokens: OptionalCount,
      completion_tokens: OptionalCount,
      total_tokens: OptionalCount,
      prompt_tokens_details: Schema.optional(
        Schema.Struct({ cached_tokens: OptionalCount }),
      ),
    }),
  ),
});

const invalidOutput = (provider: ReviewProvider, detail: string) =>
  new ReviewOutputInvalidError({ provider, detail: truncateDetail(detail) });

const decodeEnvelope =
  <A, I>(provider: ReviewProvider, schema: Schema.Codec<A, I>) =>
  (body: string) =>
    Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(body).pipe(
      Effect.mapError((cause) => invalidOutput(provider, cause.message)),
    );

// Streamed, though the reply is still read whole: Cloudflare answers 524
// when response headers take longer than about 100 seconds, and a model
// thinking through a large diff takes longer than that to answer at all.
// Google sends a stream's headers with its first part, which comes only
// after thinking unless thought summaries are streamed too (includeThoughts
// below): on PR #30's diff, headers came at 221s without them and 37s with.
const GEMINI_METHOD = "streamGenerateContent?alt=sse";

const geminiUrl = (config: ReviewerConfig, provider: ProviderDefinition) => {
  const base = config.baseUrl ?? provider.baseUrl;

  if (config.provider !== "vertex_express") {
    return `${base}/v1beta/models/${config.model}:${GEMINI_METHOD}`;
  }

  return config.vertexProject === undefined
    ? `${base}/v1/publishers/google/models/${config.model}:${GEMINI_METHOD}`
    : `${base}/v1/projects/${config.vertexProject}/locations/global/publishers/google/models/${config.model}:${GEMINI_METHOD}`;
};

const readGeminiStream = (provider: ReviewProvider, body: string) =>
  Effect.gen(function* () {
    const events = serverSentEventData(body);

    if (events.length === 0) {
      return yield* invalidOutput(provider, "empty stream");
    }

    let reviewJson = "";
    let usage: GeminiUsage = undefined;

    for (const data of events) {
      const streamError = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(GeminiStreamError),
      )(data).pipe(Effect.option);

      if (Option.isSome(streamError)) {
        return yield* providerErrorFor(
          provider,
          streamError.value.error.code,
          data,
        );
      }

      const chunk = yield* decodeEnvelope(provider, GeminiChunk)(data);

      reviewJson +=
        chunk.candidates?.[0]?.content?.parts
          ?.flatMap((part) => (part.thought === true ? [] : [part.text ?? ""]))
          .join("") ?? "";
      usage = chunk.usageMetadata ?? usage;
    }

    return {
      reviewJson,
      usage: {
        inputTokens: usage?.promptTokenCount ?? null,
        outputTokens: geminiOutputTokens(usage),
        totalTokens: usage?.totalTokenCount ?? null,
        cachedInputTokens: usage?.cachedContentTokenCount ?? null,
      },
    };
  });

const geminiRequest = (
  config: ReviewerConfig,
  input: ReviewInput,
  provider: ProviderDefinition,
): ProviderRequest => ({
  url: geminiUrl(config, provider),
  headers: {
    "content-type": "application/json",
    ...providerAuthHeaders(provider.auth, config.apiKey),
  },
  body: JSON.stringify({
    systemInstruction: {
      parts: [{ text: buildSystemPrompt(input.intensity, input.tone) }],
    },
    contents: [
      { role: "user", parts: [{ text: buildReviewUserPrompt(input) }] },
    ],
    generationConfig: {
      thinkingConfig: {
        thinkingLevel: reviewEffort(config.model),
        // Streams thought summaries so headers arrive early (GEMINI_METHOD);
        // readGeminiStream leaves them out of the review.
        includeThoughts: true,
      },
      responseMimeType: "application/json",
      responseSchema: geminiResponseJsonSchema,
    },
  }),
  read: (body) => readGeminiStream(config.provider, body),
});

const openAiRequest = (
  config: ReviewerConfig,
  input: ReviewInput,
  provider: ProviderDefinition,
): ProviderRequest => ({
  url: `${config.baseUrl ?? provider.baseUrl}/v1/responses`,
  headers: {
    "content-type": "application/json",
    ...providerAuthHeaders(provider.auth, config.apiKey),
  },
  body: JSON.stringify({
    model: config.model,
    instructions: buildSystemPrompt(input.intensity, input.tone),
    input: [
      {
        role: "user",
        content: [{ type: "input_text", text: buildReviewUserPrompt(input) }],
      },
    ],
    store: false,
    text: {
      format: {
        type: "json_schema",
        name: REVIEW_OBJECT_NAME,
        strict: true,
        schema: reviewJsonSchema,
      },
    },
    reasoning: { effort: reviewEffort(config.model) },
  }),
  read: (body) =>
    decodeEnvelope(
      config.provider,
      OpenAiEnvelope,
    )(body).pipe(
      Effect.flatMap((envelope) =>
        envelope.status !== undefined && envelope.status !== "completed"
          ? Effect.fail(
              invalidOutput(config.provider, `response ${envelope.status}`),
            )
          : Effect.succeed({
              reviewJson: envelope.output
                .flatMap((item) =>
                  item.type === "message" ? (item.content ?? []) : [],
                )
                .flatMap((part) =>
                  part.type === "output_text" ? [part.text ?? ""] : [],
                )
                .join(""),
              usage: {
                inputTokens: envelope.usage?.input_tokens ?? null,
                outputTokens: envelope.usage?.output_tokens ?? null,
                totalTokens: envelope.usage?.total_tokens ?? null,
                cachedInputTokens:
                  envelope.usage?.input_tokens_details?.cached_tokens ?? null,
              },
            }),
      ),
    ),
});

// Claude 5.5+ rejects forced tool use and sampling settings, and always
// thinks (adaptive); effort sets how hard. The review comes back as JSON
// text constrained to the schema.
const anthropicRequest = (
  config: ReviewerConfig,
  input: ReviewInput,
  provider: ProviderDefinition,
): ProviderRequest => ({
  url: `${config.baseUrl ?? provider.baseUrl}/v1/messages`,
  headers: {
    "content-type": "application/json",
    ...providerAuthHeaders(provider.auth, config.apiKey),
    "anthropic-version": ANTHROPIC_VERSION,
  },
  body: JSON.stringify({
    model: config.model,
    max_tokens: ANTHROPIC_MAX_TOKENS,
    thinking: { type: "adaptive" },
    system: buildSystemPrompt(input.intensity, input.tone),
    messages: [{ role: "user", content: buildReviewUserPrompt(input) }],
    output_config: {
      effort: reviewEffort(config.model),
      format: { type: "json_schema", schema: reviewJsonSchema },
    },
  }),
  read: (body) =>
    decodeEnvelope(
      config.provider,
      AnthropicEnvelope,
    )(body).pipe(
      Effect.flatMap((envelope) => {
        // A refusal or a max_tokens stop leaves no schema-valid review.
        if (envelope.stop_reason !== "end_turn") {
          return Effect.fail(
            invalidOutput(
              config.provider,
              `no complete review (stop_reason ${envelope.stop_reason ?? "none"})`,
            ),
          );
        }

        const inputTokens = envelope.usage?.input_tokens ?? null;
        const outputTokens = envelope.usage?.output_tokens ?? null;

        return Effect.succeed({
          reviewJson: envelope.content
            .flatMap((part) => (part.type === "text" ? [part.text ?? ""] : []))
            .join(""),
          usage: {
            inputTokens,
            outputTokens,
            totalTokens:
              inputTokens === null || outputTokens === null
                ? null
                : inputTokens + outputTokens,
          },
        });
      }),
    ),
});

const chatCompletionRequest = (
  config: ReviewerConfig,
  input: ReviewInput,
  provider: ProviderDefinition,
): ProviderRequest => {
  const body = {
    model: config.model,
    messages: [
      {
        role: "system",
        content: buildSystemPrompt(input.intensity, input.tone),
      },
      { role: "user", content: buildReviewUserPrompt(input) },
    ],
    response_format: {
      type: "json_schema",
      json_schema: {
        name: REVIEW_OBJECT_NAME,
        strict: true,
        schema: reviewJsonSchema,
      },
    },
    reasoning_effort: provider.capabilities.reasoning
      ? reviewEffort(config.model)
      : undefined,
    provider: provider.capabilities.requireParameters
      ? { require_parameters: true }
      : undefined,
  };

  return {
    url: `${config.baseUrl ?? provider.baseUrl}/chat/completions`,
    headers: {
      "content-type": "application/json",
      ...providerAuthHeaders(provider.auth, config.apiKey),
    },
    body: JSON.stringify(body),
    read: (body) =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(ChatCompletionEnvelope))(
        body,
      ).pipe(
        Effect.mapError(() =>
          invalidOutput(config.provider, "Invalid Chat Completions response"),
        ),
        Effect.flatMap((envelope) => {
          const choice = envelope.choices[0];

          if (choice?.finish_reason !== "stop") {
            return Effect.fail(
              invalidOutput(config.provider, "No complete review"),
            );
          }

          const { content, refusal } = choice.message;

          if (refusal != null || content == null || content === "") {
            return Effect.fail(
              invalidOutput(config.provider, "No review content"),
            );
          }

          return Effect.succeed({
            reviewJson: content,
            usage: {
              inputTokens: envelope.usage?.prompt_tokens ?? null,
              outputTokens: envelope.usage?.completion_tokens ?? null,
              totalTokens: envelope.usage?.total_tokens ?? null,
              cachedInputTokens:
                envelope.usage?.prompt_tokens_details?.cached_tokens ?? null,
            },
          });
        }),
      ),
  };
};

const protocolAdapters = {
  gemini: geminiRequest,
  "openai-responses": openAiRequest,
  "openai-chat-compatible": chatCompletionRequest,
  "anthropic-messages": anthropicRequest,
} satisfies Record<ProtocolId, typeof geminiRequest>;

const requestFailed = (
  provider: ReviewProvider,
  status: number | null,
  cause: Error | string,
) =>
  new ReviewProviderError({
    provider,
    reason: "request_failed",
    status,
    detail:
      provider === "openai_compatible"
        ? "Custom endpoint request failed"
        : truncateDetail(String(cause)),
  });

const requestReview = (config: ReviewerConfig, input: ReviewInput) =>
  Effect.gen(function* () {
    if (!Object.hasOwn(PROVIDER_DEFINITIONS, config.provider)) {
      return yield* new ReviewProviderError({
        provider: config.provider,
        reason: "bad_request",
        status: null,
        detail: "Unknown review provider",
      });
    }

    const provider: ProviderDefinition = PROVIDER_DEFINITIONS[config.provider];
    const custom = config.provider === "openai_compatible";

    if (
      custom &&
      (config.baseUrl === undefined ||
        normalizeCustomEndpoint(config.baseUrl) !== config.baseUrl ||
        !PROVIDER_DEFINITIONS.openai_compatible.validation.modelPattern.test(
          config.model,
        ))
    ) {
      return yield* new ReviewProviderError({
        provider: config.provider,
        reason: "bad_request",
        status: null,
        detail: "Invalid custom endpoint or model",
      });
    }

    const request = protocolAdapters[provider.protocol](
      config,
      input,
      provider,
    );

    const fetchImpl =
      config.fetchImpl ??
      ((requestInput: RequestInfo | URL, init?: RequestInit) =>
        globalThis.fetch(requestInput, init));

    const response = yield* Effect.tryPromise({
      try: (signal) =>
        fetchImpl(request.url, {
          method: "POST",
          headers: request.headers,
          body: request.body,
          redirect: custom
            ? "manual"
            : provider.protocol === "openai-chat-compatible"
              ? "error"
              : "follow",
          signal,
        }),
      catch: (cause) => requestFailed(config.provider, null, String(cause)),
    });

    if (custom && !response.ok) {
      return yield* providerErrorFor(config.provider, response.status, "");
    }

    const body = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: (cause) =>
        requestFailed(config.provider, response.status, String(cause)),
    });

    if (!response.ok) {
      return yield* providerErrorFor(config.provider, response.status, body);
    }

    const reply = yield* request.read(body);

    const review = yield* Schema.decodeUnknownEffect(
      Schema.fromJsonString(Review),
    )(reply.reviewJson).pipe(
      Effect.mapError((cause) =>
        invalidOutput(
          config.provider,
          provider.protocol === "openai-chat-compatible"
            ? "Review did not match the schema"
            : cause.message,
        ),
      ),
    );

    return {
      review,
      provider: config.provider,
      model: config.model,
      usage: reply.usage,
    } satisfies ReviewResult;
  });

/** A Reviewer for one provider, key, and model, built per review run. */
export const ReviewerLive = (config: ReviewerConfig) => {
  const timeoutMillis = config.timeoutMillis ?? DEFAULT_TIMEOUT_MILLIS;

  const retrySchedule = Schedule.exponential(
    Duration.millis(config.retryBaseMillis ?? DEFAULT_RETRY_BASE_MILLIS),
  ).pipe(Schedule.jittered);

  return Layer.succeed(
    Reviewer,
    Reviewer.of({
      review: (input) =>
        requestReview(config, input).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(timeoutMillis),
            orElse: () =>
              Effect.fail(new ReviewTimeoutError({ timeoutMillis })),
          }),
          // A timed-out attempt is not repeated here: the provider may
          // still bill it, and an immediate retry hits the same load. The
          // Workflow retries the whole step later instead.
          Effect.retry({
            schedule: retrySchedule,
            times: config.maxRetries ?? DEFAULT_MAX_RETRIES,
            while: (error) =>
              !Predicate.isTagged(error, "ReviewTimeoutError") &&
              isRetryableReviewerError(error),
          }),
        ),
    }),
  );
};
