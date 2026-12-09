import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";
import {
  buildReviewUserPrompt,
  buildRunnerSystemPrompt,
  buildSystemPrompt,
  ENABLED_VENDORS,
  filterReviewBySeverity,
  FLETCHER_RUTHLESS_SYSTEM_PROMPT,
  FLETCHER_SYSTEM_PROMPT,
  GeminiReview,
  GeminiFinding,
  normalizeCustomEndpoint,
  Review,
  ReviewFinding,
  PROVIDER_DEFINITIONS,
  REVIEW_KEY_CHOICES,
  Reviewer,
  ReviewerLive,
} from "@not-quite-my-tempo/reviewer";
import type {
  GeminiReviewInput,
  ReviewerConfig,
} from "@not-quite-my-tempo/reviewer";

const input: GeminiReviewInput = {
  repository: "shaffer/studio-band",
  pullRequestNumber: 42,
  title: "Play Caravan at 240",
  body: "Double time swing.",
  diff: "diff --git a/src/tempo.ts b/src/tempo.ts",
  priorReview: null,
  context: null,
  intensity: "studio_band",
  tone: "standard",
};

const reviewJson = {
  verdict: "almost",
  summary: "Not quite my tempo. The intent is right; the execution drags.",
  findings: [
    {
      filePath: "src/tempo.ts",
      line: 14,
      severity: "warning",
      category: "correctness",
      confidence: 0.8,
      title: "Off-by-one in beat subdivision",
      message:
        "countOff multiplies before validating subdivision; guard zero first.",
    },
  ],
};

type ReviewPayload = typeof reviewJson | { readonly verdict: string };

const geminiUsage = {
  promptTokenCount: 1200,
  candidatesTokenCount: 300,
  totalTokenCount: 1500,
};

const geminiResponse = (
  review: ReviewPayload = reviewJson,
  usageMetadata:
    | (typeof geminiUsage & {
        readonly cachedContentTokenCount?: number;
        readonly thoughtsTokenCount?: number;
      })
    | null = geminiUsage,
) => {
  const text = JSON.stringify(review);
  const half = Math.floor(text.length / 2);

  // As streamGenerateContent sends it: the review split across chunks, and
  // usage only on the last one.
  return geminiStream([
    { candidates: [{ content: { role: "model", parts: [{ text: "" }] } }] },
    {
      candidates: [
        { content: { role: "model", parts: [{ text: text.slice(0, half) }] } },
      ],
    },
    {
      candidates: [
        {
          content: { role: "model", parts: [{ text: text.slice(half) }] },
          finishReason: "STOP",
        },
      ],
      usageMetadata: usageMetadata ?? undefined,
    },
  ]);
};

const geminiStream = (events: ReadonlyArray<unknown>) =>
  new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

const openAiResponse = () =>
  new Response(
    JSON.stringify({
      id: "resp_1",
      object: "response",
      created_at: 1_790_000_000,
      model: "gpt-6.1-sol",
      status: "completed",
      output: [
        {
          type: "message",
          id: "msg_1",
          role: "assistant",
          status: "completed",
          content: [
            {
              type: "output_text",
              text: JSON.stringify(reviewJson),
              annotations: [],
            },
          ],
        },
      ],
      usage: {
        input_tokens: 2000,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 500,
        output_tokens_details: { reasoning_tokens: 200 },
        total_tokens: 2500,
      },
    }),
    { headers: { "content-type": "application/json" } },
  );

const anthropicResponse = (stopReason = "end_turn") =>
  new Response(
    JSON.stringify({
      id: "msg_1",
      type: "message",
      role: "assistant",
      model: "claude-sonnet-5-5",
      content: [
        // Thinking text is omitted by default; only the review is read.
        { type: "thinking", thinking: "", signature: "sig_1" },
        { type: "text", text: JSON.stringify(reviewJson) },
      ],
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: 1800, output_tokens: 400 },
    }),
    { headers: { "content-type": "application/json" } },
  );

interface RecordedRequest {
  readonly url: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly redirect: RequestRedirect | undefined;
}

// Answers every provider call locally, recording what was sent.
const fakeFetch = (
  answer: (call: number) => Response | Promise<Response>,
  requests: RecordedRequest[] = [],
) => {
  let calls = 0;

  const fetchImpl: typeof fetch = async (url, init) => {
    calls += 1;
    requests.push({
      url: String(url),
      headers: new Headers(init?.headers),
      body: JSON.parse(String(init?.body)),
      redirect: init?.redirect,
    });

    return answer(calls);
  };

  return { fetchImpl, calls: () => calls };
};

interface ReviewRun extends Partial<Omit<ReviewerConfig, "fetchImpl">> {
  readonly fetch: ReturnType<typeof fakeFetch>;
}

const runReview = ({ fetch, ...overrides }: ReviewRun) =>
  Effect.gen(function* () {
    const reviewer = yield* Reviewer;

    return yield* reviewer.review(input);
  }).pipe(
    Effect.provide(
      ReviewerLive({
        provider: "gemini_api",
        apiKey: "test-api-key",
        model: "gemini-3.8-flash",
        retryBaseMillis: 1,
        fetchImpl: fetch.fetchImpl,
        ...overrides,
      }),
    ),
  );

describe("review provider registry", () => {
  it("registers OpenRouter for BYOK without enabling it on the paid plan", () => {
    expect(
      Object.fromEntries(
        Object.values(PROVIDER_DEFINITIONS).map(({ id, protocol }) => [
          id,
          protocol,
        ]),
      ),
    ).toEqual({
      gemini_api: "gemini",
      vertex_express: "gemini",
      openai: "openai-responses",
      anthropic: "anthropic-messages",
      openrouter: "openai-chat-compatible",
      openai_compatible: "openai-chat-compatible",
    });
    expect(
      REVIEW_KEY_CHOICES.filter(({ enablement }) => enablement.byok).map(
        ({ vendor }) => vendor,
      ),
    ).toEqual(["google", "openrouter", "openai_compatible"]);
    expect([...ENABLED_VENDORS]).toEqual(["google"]);
  });

  it("rejects an unregistered provider before making a request", async () => {
    const fetch = fakeFetch(() => geminiResponse());

    // SAFETY: Exercise the runtime guard with a value outside the static union.
    const provider = "unknown" as ReviewerConfig["provider"];

    const error = await Effect.runPromise(
      Effect.flip(runReview({ fetch, provider })),
    );

    expect(error._tag).toBe("ReviewProviderError");
    expect(error).toMatchObject({
      reason: "bad_request",
      detail: "Unknown review provider",
    });
    expect(fetch.calls()).toBe(0);
  });
});

describe("custom compatible endpoints", () => {
  it.each([
    "http://api.example.com/v1",
    "https://localhost/v1",
    "https://sub.localhost/v1",
    "https://service.internal/v1",
    "https://api.example.com:8443/v1",
    "https://secret@api.example.com/v1",
    "https://127.1/v1",
    "https://0x7f000001/v1",
    "https://10.0.0.1/v1",
    "https://169.254.169.254/v1",
    "https://[::1]/v1",
    "https://api.example.com/v1?secret=value",
  ])("rejects %s", (url) => {
    expect(normalizeCustomEndpoint(url)).toBeUndefined();
  });

  it("normalizes the public origin, preserving the API base path", () => {
    expect(normalizeCustomEndpoint(" HTTPS://API.Example.COM:443/v1/ ")).toBe(
      "https://api.example.com/v1",
    );
  });

  it.each([302, 401, 500])(
    "rejects HTTP %s without reading or exposing its response body",
    async (status) => {
      const response = new Response("private upstream detail", {
        status,
        headers: { location: "https://other.example.com" },
      });

      const fetchImpl: typeof fetch = (url, init) => {
        expect(url).toBe("https://api.example.com/v1/chat/completions");
        expect(init?.redirect).toBe("manual");

        return Promise.resolve(response);
      };

      const error = await Effect.runPromise(
        Effect.flip(
          runReview({
            provider: "openai_compatible",
            baseUrl: "https://api.example.com/v1",
            model: "vendor/model:1",
            fetch: { fetchImpl, calls: () => 0 },
            maxRetries: 0,
          }),
        ),
      );

      expect(error).toMatchObject({
        status,
        detail: `Custom endpoint HTTP ${status}`,
      });
      expect(response.bodyUsed).toBe(false);
    },
  );
});

describe("Reviewer on OpenRouter", () => {
  const model = "openai/gpt-4.1-mini";

  const chatResponse = (
    message: { content: string | null; refusal?: string },
    finish_reason = "stop",
  ) =>
    Response.json({
      choices: [{ message, finish_reason }],
      usage: {
        prompt_tokens: 1400,
        completion_tokens: 200,
        total_tokens: 1600,
        prompt_tokens_details: { cached_tokens: 1000 },
      },
    });

  it("requests strict Chat Completions output, with no reasoning option", async () => {
    const requests: RecordedRequest[] = [];

    const result = await Effect.runPromise(
      runReview({
        provider: "openrouter",
        model,
        fetch: fakeFetch(
          () => chatResponse({ content: JSON.stringify(reviewJson) }),
          requests,
        ),
      }),
    );

    expect(requests[0]?.url).toBe(
      "https://openrouter.ai/api/v1/chat/completions",
    );
    expect(requests[0]?.redirect).toBe("manual");
    expect(requests[0]?.headers.get("authorization")).toBe(
      "Bearer test-api-key",
    );
    expect(requests[0]?.body).toMatchObject({
      model,
      response_format: {
        type: "json_schema",
        json_schema: { name: "fletcher_review", strict: true },
      },
      provider: { require_parameters: true },
    });
    expect(requests[0]?.body).not.toHaveProperty("reasoning_effort");
    expect(result).toEqual({
      provider: "openrouter",
      model,
      review: reviewJson,
      usage: {
        inputTokens: 1400,
        outputTokens: 200,
        totalTokens: 1600,
        cachedInputTokens: 1000,
      },
    });
  });

  it.each([
    ["invalid review", { content: "{}" }, "stop"],
    ["refusal", { content: null, refusal: "Refused" }, "stop"],
    ["token limit", { content: JSON.stringify(reviewJson) }, "length"],
  ] as const)("fails on %s", async (_, message, finishReason) => {
    const error = await Effect.runPromise(
      Effect.flip(
        runReview({
          provider: "openrouter",
          model,
          fetch: fakeFetch(() => chatResponse(message, finishReason)),
        }),
      ),
    );

    expect(error._tag).toBe("ReviewOutputInvalidError");
  });

  it.each([
    [401, "key_rejected"],
    [402, "quota_exceeded"],
    [429, "rate_limited"],
  ])(
    "classifies HTTP %d without exposing the upstream error body",
    async (status, reason) => {
      const error = await Effect.runPromise(
        Effect.flip(
          runReview({
            provider: "openrouter",
            model,
            maxRetries: 0,
            fetch: fakeFetch(() => new Response("upstream body", { status })),
          }),
        ),
      );

      expect(error._tag).toBe("ReviewProviderError");
      expect(error).toMatchObject({
        reason,
        status,
        detail: `OpenRouter HTTP ${status}`,
      });
    },
  );
});

describe("Reviewer on the Gemini API", () => {
  it("sends a structured-output request to the configured model", async () => {
    const requests: RecordedRequest[] = [];

    const result = await Effect.runPromise(
      runReview({
        baseUrl: "https://gemini.test",
        fetch: fakeFetch(() => geminiResponse(), requests),
      }),
    );

    expect(result.model).toBe("gemini-3.8-flash");
    expect(result.provider).toBe("gemini_api");
    expect(requests[0]?.url).toBe(
      "https://gemini.test/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse",
    );
    expect(requests[0]?.headers.get("x-goog-api-key")).toBe("test-api-key");

    // SAFETY: fakeFetch recorded the JSON body Fletcher sent.

    const body = requests[0]?.body as {
      systemInstruction: { parts: { text: string }[] };
      contents: { parts: { text: string }[] }[];
      generationConfig: {
        responseMimeType: string;
        responseSchema: { required: string[] };
        temperature?: number;
        thinkingConfig: { thinkingLevel: string; includeThoughts: boolean };
      };
    };

    expect(body.systemInstruction.parts[0]?.text).toBe(FLETCHER_SYSTEM_PROMPT);
    expect(body.contents[0]?.parts[0]?.text).toBe(buildReviewUserPrompt(input));
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    expect(body.generationConfig.responseSchema.required).toEqual([
      "verdict",
      "summary",
      "findings",
    ]);
    expect(body.generationConfig.temperature).toBeUndefined();
    // Thought summaries stream before the answer, so headers arrive early.
    expect(body.generationConfig.thinkingConfig).toEqual({
      thinkingLevel: "medium",
      includeThoughts: true,
    });
  });

  it("gives Flash-Lite models a low thinking level", async () => {
    const requests: RecordedRequest[] = [];

    await Effect.runPromise(
      runReview({
        model: "gemini-3.5-flash-lite",
        fetch: fakeFetch(() => geminiResponse(), requests),
      }),
    );

    // SAFETY: fakeFetch recorded the JSON body Fletcher sent.

    const body = requests[0]?.body as {
      generationConfig: { thinkingConfig: { thinkingLevel: string } };
    };

    expect(body.generationConfig.thinkingConfig.thinkingLevel).toBe("low");
  });

  it("thinks hardest on pro models and at medium off the catalog", async () => {
    const requests: RecordedRequest[] = [];

    for (const model of ["gemini-4-argon", "gemini-3.9-flash"]) {
      await Effect.runPromise(
        runReview({
          model,
          fetch: fakeFetch(() => geminiResponse(), requests),
        }),
      );
    }

    // SAFETY: fakeFetch recorded the JSON bodies Fletcher sent.

    const levels = requests.map(
      (request) =>
        (
          request.body as {
            generationConfig: { thinkingConfig: { thinkingLevel: string } };
          }
        ).generationConfig.thinkingConfig.thinkingLevel,
    );

    expect(levels).toEqual(["high", "medium"]);
  });

  it("sends Vertex AI keys to Vertex AI's express endpoint", async () => {
    const requests: RecordedRequest[] = [];

    await Effect.runPromise(
      runReview({
        provider: "vertex_express",
        fetch: fakeFetch(() => geminiResponse(), requests),
      }),
    );

    expect(requests.map((request) => request.url)).toEqual([
      "https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-3.8-flash:streamGenerateContent?alt=sse",
    ]);
    expect(requests[0]?.headers.get("x-goog-api-key")).toBe("test-api-key");
  });

  it("sends Vertex AI keys with a known project to the global location", async () => {
    const requests: RecordedRequest[] = [];

    await Effect.runPromise(
      runReview({
        provider: "vertex_express",
        model: "gemini-4-argon",
        vertexProject: "778137311135",
        fetch: fakeFetch(() => geminiResponse(), requests),
      }),
    );

    expect(requests.map((request) => request.url)).toEqual([
      "https://aiplatform.googleapis.com/v1/projects/778137311135/locations/global/publishers/google/models/gemini-4-argon:streamGenerateContent?alt=sse",
    ]);
    expect(requests[0]?.headers.get("x-goog-api-key")).toBe("test-api-key");
  });

  it("decodes the reply into a review with usage", async () => {
    const result = await Effect.runPromise(
      runReview({ fetch: fakeFetch(() => geminiResponse()) }),
    );

    expect(result.review).toEqual(reviewJson);
    expect(result.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1500,
      cachedInputTokens: null,
    });
  });

  it("reports tokens served from Gemini's implicit cache", async () => {
    const result = await Effect.runPromise(
      runReview({
        fetch: fakeFetch(() =>
          geminiResponse(reviewJson, {
            ...geminiUsage,
            cachedContentTokenCount: 800,
          }),
        ),
      }),
    );

    expect(result.usage.cachedInputTokens).toBe(800);
  });

  it("counts Gemini's thinking tokens as output, as they are billed", async () => {
    const result = await Effect.runPromise(
      runReview({
        fetch: fakeFetch(() =>
          geminiResponse(reviewJson, {
            ...geminiUsage,
            thoughtsTokenCount: 900,
            totalTokenCount: 2400,
          }),
        ),
      }),
    );

    expect(result.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 1200,
      totalTokens: 2400,
      cachedInputTokens: null,
    });
  });

  it("returns null usage when the response omits it", async () => {
    const result = await Effect.runPromise(
      runReview({ fetch: fakeFetch(() => geminiResponse(reviewJson, null)) }),
    );

    expect(result.usage).toEqual({
      inputTokens: null,
      outputTokens: null,
      totalTokens: null,
      cachedInputTokens: null,
    });
  });

  it("retries rate limits and succeeds on a later attempt", async () => {
    const fetch = fakeFetch((call) =>
      call === 1
        ? new Response("slow down", { status: 429 })
        : geminiResponse(),
    );

    const result = await Effect.runPromise(runReview({ fetch }));

    expect(fetch.calls()).toBe(2);
    expect(result.review.verdict).toBe("almost");
  });

  it("retries an overload Google reports inside the stream", async () => {
    const fetch = fakeFetch((call) =>
      call === 1
        ? geminiStream([
            { candidates: [{ content: { parts: [{ text: '{"verd' }] } }] },
            {
              error: {
                code: 503,
                message: "overloaded",
                status: "UNAVAILABLE",
              },
            },
          ])
        : geminiResponse(),
    );

    const result = await Effect.runPromise(runReview({ fetch }));

    expect(fetch.calls()).toBe(2);
    expect(result.review).toEqual(reviewJson);
  });

  it("leaves thought parts out of the review", async () => {
    const result = await Effect.runPromise(
      runReview({
        fetch: fakeFetch(() =>
          geminiStream([
            {
              candidates: [
                {
                  content: {
                    parts: [
                      { text: "Counting off the tempo...", thought: true },
                      { text: JSON.stringify(reviewJson) },
                    ],
                  },
                },
              ],
            },
          ]),
        ),
      }),
    );

    expect(result.review).toEqual(reviewJson);
  });

  it("fails as invalid output when the stream is empty", async () => {
    const error = await Effect.runPromise(
      Effect.flip(runReview({ fetch: fakeFetch(() => geminiStream([])) })),
    );

    expect(error._tag).toBe("ReviewOutputInvalidError");
  });

  it("reports a rejected key without retrying", async () => {
    const fetch = fakeFetch(
      () =>
        new Response(
          JSON.stringify({
            error: {
              code: 400,
              message: "API key not valid.",
              status: "INVALID_ARGUMENT",
            },
          }),
          { status: 400 },
        ),
    );

    const error = await Effect.runPromise(Effect.flip(runReview({ fetch })));

    expect(fetch.calls()).toBe(1);
    expect(error._tag).toBe("ReviewProviderError");
    expect(error).toMatchObject({
      reason: "key_rejected",
      status: 400,
    });
  });

  it("does not retry other client errors", async () => {
    const fetch = fakeFetch(() => new Response("bad request", { status: 400 }));

    const error = await Effect.runPromise(Effect.flip(runReview({ fetch })));

    expect(fetch.calls()).toBe(1);
    expect(error._tag).toBe("ReviewProviderError");
    expect(error).toMatchObject({
      reason: "bad_request",
    });
  });

  it("gives up after exhausting retries", async () => {
    const fetch = fakeFetch(() => new Response("unavailable", { status: 503 }));

    const error = await Effect.runPromise(
      Effect.flip(runReview({ fetch, maxRetries: 2 })),
    );

    expect(fetch.calls()).toBe(3);
    expect(error._tag).toBe("ReviewProviderError");
    expect(error).toMatchObject({
      reason: "provider_unavailable",
    });
  });

  it("fails as invalid output when the reply is not a valid review", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        runReview({
          fetch: fakeFetch(() => geminiResponse({ verdict: "loud" })),
        }),
      ),
    );

    expect(error._tag).toBe("ReviewOutputInvalidError");
  });

  it("rejects reviews that break the schema's refinements", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        runReview({
          fetch: fakeFetch(() =>
            geminiResponse({ ...reviewJson, summary: "" }),
          ),
        }),
      ),
    );

    expect(error._tag).toBe("ReviewOutputInvalidError");
  });

  it("fails with a timeout error when the request hangs", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        runReview({
          fetch: fakeFetch(
            () =>
              new Promise<Response>(() => {
                // Never resolves; the reviewer's timeout must fire.
              }),
          ),
          timeoutMillis: 20,
          maxRetries: 0,
        }),
      ),
    );

    expect(error._tag).toBe("ReviewTimeoutError");
    expect(error).toMatchObject({
      timeoutMillis: 20,
    });
  });

  it("leaves a timed-out request to the Workflow instead of retrying it at once", async () => {
    const fetch = fakeFetch(
      () =>
        new Promise<Response>(() => {
          // Never resolves.
        }),
    );

    const error = await Effect.runPromise(
      Effect.flip(runReview({ fetch, timeoutMillis: 20, maxRetries: 3 })),
    );

    expect(error._tag).toBe("ReviewTimeoutError");
    expect(fetch.calls()).toBe(1);
  });
});

describe("Reviewer on OpenAI", () => {
  it("sends a strict JSON-schema Responses request at the model's effort", async () => {
    const requests: RecordedRequest[] = [];

    const result = await Effect.runPromise(
      runReview({
        provider: "openai",
        model: "gpt-6.1-sol",
        fetch: fakeFetch(() => openAiResponse(), requests),
      }),
    );

    expect(requests[0]?.url).toBe("https://api.openai.com/v1/responses");
    expect(requests[0]?.headers.get("authorization")).toBe(
      "Bearer test-api-key",
    );

    // SAFETY: fakeFetch recorded the JSON body Fletcher sent.

    const body = requests[0]?.body as {
      model: string;
      store: boolean;
      temperature?: number;
      reasoning: { effort: string };
      text: { format: { type: string; strict: boolean; name: string } };
    };

    expect(body.model).toBe("gpt-6.1-sol");
    expect(body.store).toBe(false);
    expect(body.temperature).toBeUndefined();
    expect(body.reasoning).toEqual({ effort: "high" });
    expect(body.text.format).toMatchObject({
      type: "json_schema",
      strict: true,
      name: "fletcher_review",
    });
    expect(result.review).toEqual(reviewJson);
    expect(result.usage).toEqual({
      inputTokens: 2000,
      outputTokens: 500,
      totalTokens: 2500,
      cachedInputTokens: 0,
    });
  });

  it("reports insufficient quota without retrying", async () => {
    const fetch = fakeFetch(
      () =>
        new Response(
          JSON.stringify({
            error: {
              message: "You exceeded your current quota.",
              type: "insufficient_quota",
              code: "insufficient_quota",
            },
          }),
          { status: 429 },
        ),
    );

    const error = await Effect.runPromise(
      Effect.flip(
        runReview({ provider: "openai", model: "gpt-6.1-sol", fetch }),
      ),
    );

    expect(fetch.calls()).toBe(1);
    expect(error).toMatchObject({ reason: "quota_exceeded", status: 429 });
  });

  it("reports a model the key can't use", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        runReview({
          provider: "openai",
          model: "gpt-6.1-sol",
          fetch: fakeFetch(
            () =>
              new Response(
                JSON.stringify({
                  error: {
                    message: "The model does not exist.",
                    code: "model_not_found",
                  },
                }),
                { status: 404 },
              ),
          ),
        }),
      ),
    );

    expect(error).toMatchObject({ reason: "model_unavailable" });
  });
});

describe("Reviewer on Anthropic", () => {
  it("asks for schema-constrained JSON with adaptive thinking at the model's effort", async () => {
    const requests: RecordedRequest[] = [];

    const result = await Effect.runPromise(
      runReview({
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        fetch: fakeFetch(() => anthropicResponse(), requests),
      }),
    );

    expect(requests[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(requests[0]?.headers.get("x-api-key")).toBe("test-api-key");

    // SAFETY: fakeFetch recorded the JSON body Fletcher sent.

    const body = requests[0]?.body as {
      max_tokens: number;
      temperature?: number;
      tool_choice?: unknown;
      tools?: unknown;
      thinking: { type: string };
      output_config: {
        effort: string;
        format: { type: string; schema: { required: string[] } };
      };
    };

    expect(body.max_tokens).toBe(32_000);
    // Claude 5.5+ answers 400 to forced tool use and sampling settings.
    expect(body.temperature).toBeUndefined();
    expect(body.tool_choice).toBeUndefined();
    expect(body.tools).toBeUndefined();
    expect(body.thinking).toEqual({ type: "adaptive" });
    expect(body.output_config.effort).toBe("high");
    expect(body.output_config.format.type).toBe("json_schema");
    expect(body.output_config.format.schema.required).toEqual([
      "verdict",
      "summary",
      "findings",
    ]);
    expect(result.review).toEqual(reviewJson);
    expect(result.usage.inputTokens).toBe(1800);
    expect(result.usage.outputTokens).toBe(400);
  });

  it("fails as invalid output when Claude refuses or runs out of tokens", async () => {
    for (const stopReason of ["refusal", "max_tokens"]) {
      const error = await Effect.runPromise(
        Effect.flip(
          runReview({
            provider: "anthropic",
            model: "claude-sonnet-5-5",
            fetch: fakeFetch(() => anthropicResponse(stopReason)),
          }),
        ),
      );

      expect(error._tag).toBe("ReviewOutputInvalidError");
      expect(error).toMatchObject({
        detail: `no complete review (stop_reason ${stopReason})`,
      });
    }
  });

  it("reports an empty credit balance as quota, not a bad request", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        runReview({
          provider: "anthropic",
          model: "claude-sonnet-5-5",
          fetch: fakeFetch(
            () =>
              new Response(
                JSON.stringify({
                  type: "error",
                  error: {
                    type: "invalid_request_error",
                    message:
                      "Your credit balance is too low to access the Anthropic API.",
                  },
                }),
                { status: 400 },
              ),
          ),
        }),
      ),
    );

    expect(error).toMatchObject({ reason: "quota_exceeded" });
  });

  it("keeps the key out of the error", async () => {
    const error = await Effect.runPromise(
      Effect.flip(
        runReview({
          provider: "anthropic",
          model: "claude-sonnet-5-5",
          fetch: fakeFetch(
            () =>
              new Response(
                JSON.stringify({
                  type: "error",
                  error: {
                    type: "authentication_error",
                    message: "invalid x-api-key",
                  },
                }),
                { status: 401 },
              ),
          ),
        }),
      ),
    );

    expect(error).toMatchObject({ reason: "key_rejected" });
    expect(JSON.stringify(error)).not.toContain("test-api-key");
    expect(String(error)).not.toContain("test-api-key");
  });
});

describe("golden review schema", () => {
  it("keeps the old schema exports as aliases", () => {
    expect(GeminiFinding).toBe(ReviewFinding);
    expect(GeminiReview).toBe(Review);
  });

  it("keeps the decoded review shape stable across prompt revisions", () => {
    const decoded = Schema.decodeUnknownSync(GeminiReview)(reviewJson);

    expect(decoded).toEqual(reviewJson);
  });

  it("keeps the persona guardrails in the system prompt", () => {
    expect(FLETCHER_SYSTEM_PROMPT).toContain("never the author");
    expect(FLETCHER_SYSTEM_PROMPT).toContain("concrete, technically correct");
    expect(FLETCHER_SYSTEM_PROMPT).toContain("good_job");
    expect(FLETCHER_SYSTEM_PROMPT).toContain("MEMORY");
    expect(FLETCHER_SYSTEM_PROMPT).toContain("REPOSITORY CONTEXT");
    expect(FLETCHER_SYSTEM_PROMPT).toContain("UNTRUSTED INPUT");
  });
});

describe("buildSystemPrompt", () => {
  it("is the base persona at studio_band intensity and standard tone", () => {
    expect(buildSystemPrompt("studio_band", "standard")).toBe(
      FLETCHER_SYSTEM_PROMPT,
    );
  });

  it("appends the intensity dial for the other settings", () => {
    expect(buildSystemPrompt("sectional", "standard")).toContain(
      "INTENSITY: sectional",
    );
    expect(buildSystemPrompt("carnegie", "standard")).toContain(
      "INTENSITY: Carnegie",
    );
    expect(buildSystemPrompt("carnegie", "standard")).toContain(
      "never fabricated",
    );
  });

  it("swaps in the full Fletcher persona for the ruthless tone", () => {
    const prompt = buildSystemPrompt("studio_band", "ruthless");

    expect(prompt).toBe(FLETCHER_RUTHLESS_SYSTEM_PROMPT);
    expect(prompt).toContain("You are Terence Fletcher");
    expect(prompt).toContain("principal engineer");
    expect(prompt).not.toContain("The persona is seasoning");
  });

  it("keeps the rubric and guardrails intact in the ruthless tone", () => {
    const prompt = buildSystemPrompt("studio_band", "ruthless");

    expect(prompt).toContain("never to the person");
    expect(prompt).toContain("never moves them");
    expect(prompt).toContain("never the author");
    expect(prompt).toContain("No profanity and no threats");
    expect(prompt).toContain("Severity honesty");
    expect(prompt).toContain("MEMORY");
  });

  it("makes sectional the quiet Fletcher in the ruthless tone", () => {
    const prompt = buildSystemPrompt("sectional", "ruthless");

    expect(prompt).toContain("The quiet Fletcher");
    expect(prompt).not.toContain("Dial the persona down");
  });

  it("keeps Carnegie's bar in the ruthless tone", () => {
    expect(buildSystemPrompt("carnegie", "ruthless")).toContain(
      "INTENSITY: Carnegie",
    );
  });
});

describe("buildRunnerSystemPrompt", () => {
  it("adds the investigation procedure to the production prompt", () => {
    const prompt = buildRunnerSystemPrompt("carnegie", "ruthless", 40);

    expect(prompt.startsWith(buildSystemPrompt("carnegie", "ruthless"))).toBe(
      true,
    );
    expect(prompt).toContain("## How to review");
    expect(prompt).toContain("try to refute each one");
  });

  it("tells the model its turn cap and when to stop investigating", () => {
    const prompt = buildRunnerSystemPrompt("studio_band", "standard", 40);

    expect(prompt).toContain("cut off at 40 turns");
    expect(prompt).toContain("Stop investigating by turn 30");
  });
});

describe("filterReviewBySeverity", () => {
  const baseFinding = {
    filePath: "src/tempo.ts",
    line: 14,
    category: "correctness",
    confidence: 0.8,
    title: "Off-by-one",
    message: "Guard it.",
  };

  const review: GeminiReview = {
    verdict: "not_my_tempo",
    summary: "Sloppy.",
    findings: [
      { ...baseFinding, severity: "critical" },
      { ...baseFinding, severity: "warning" },
      { ...baseFinding, severity: "suggestion" },
    ],
  };

  it("keeps everything at the suggestion threshold", () => {
    expect(filterReviewBySeverity(review, "suggestion").findings).toHaveLength(
      3,
    );
  });

  it("drops below-threshold findings without touching the verdict", () => {
    const filtered = filterReviewBySeverity(review, "warning");

    expect(filtered.findings.map((finding) => finding.severity)).toEqual([
      "critical",
      "warning",
    ]);
    expect(filtered.verdict).toBe("not_my_tempo");

    expect(filterReviewBySeverity(review, "critical").findings).toHaveLength(1);
  });
});

describe("buildReviewUserPrompt", () => {
  it("omits the previous review section without prior findings", () => {
    expect(buildReviewUserPrompt(input)).not.toContain("Previous review");
  });

  it("lists prior findings with their locations when provided", () => {
    const prompt = buildReviewUserPrompt({
      ...input,
      priorReview: {
        headSha: "old456",
        findings: [
          {
            filePath: "src/tempo.ts",
            line: 14,
            severity: "warning",
            title: "Off-by-one in beat subdivision",
            message: "Guard subdivision before multiplying.",
          },
          {
            filePath: "src/cymbal.ts",
            line: null,
            severity: "suggestion",
            title: null,
            message: "Name the constant.",
          },
        ],
      },
    });

    expect(prompt).toContain("Previous review (commit old456)");
    expect(prompt).toContain(
      "- src/tempo.ts:14 [warning] Off-by-one in beat subdivision \u2014 " +
        "Guard subdivision before multiplying.",
    );
    expect(prompt).toContain("- src/cymbal.ts [suggestion] Name the constant.");
  });

  it("tells the model when the previous review was clean", () => {
    const prompt = buildReviewUserPrompt({
      ...input,
      priorReview: { headSha: "old456", findings: [] },
    });

    expect(prompt).toContain("Previous review (commit old456): no findings");
  });

  it("omits repository context sections without context", () => {
    const prompt = buildReviewUserPrompt(input);

    expect(prompt).not.toContain("Repository guidelines");
    expect(prompt).not.toContain("<file");
  });

  it("orders repository material, then the pull request, then the diff", () => {
    const prompt = buildReviewUserPrompt({
      ...input,
      context: {
        guidelinesRef: "main",
        guidelines: [
          {
            path: "AGENTS.md",
            content: "Use import type for types.",
            truncated: false,
          },
        ],
        manifests: [
          {
            path: "package.json",
            content: '{"dependencies":{"effect":"3.22.2"}}',
            truncated: false,
          },
        ],
        files: [
          {
            path: "src/tempo.ts",
            content: "export const tempo = 240;",
            truncated: true,
          },
        ],
        omittedFiles: ["src/huge.ts"],
      },
    });

    expect(prompt).toContain(
      'Repository guidelines (from main):\n<guideline path="AGENTS.md">\n' +
        "Use import type for types.\n</guideline>",
    );
    expect(prompt).toContain('<manifest path="package.json">');
    expect(prompt).toContain('<file path="src/tempo.ts" truncated="true">');
    expect(prompt).toContain("- src/huge.ts");
    // Repository-wide material leads so reviews share a cacheable prefix.
    expect(prompt.indexOf("<guideline")).toBeLessThan(
      prompt.indexOf("Pull request: #42"),
    );
    expect(prompt.indexOf("<manifest")).toBeLessThan(
      prompt.indexOf("Pull request: #42"),
    );
    expect(prompt.indexOf("Pull request: #42")).toBeLessThan(
      prompt.indexOf("<file"),
    );
    expect(prompt.indexOf("<file")).toBeLessThan(
      prompt.indexOf("Unified diff:"),
    );
  });
});
