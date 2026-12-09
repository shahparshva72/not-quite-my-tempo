import { env } from "cloudflare:workers";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import app from "../src/index";
import {
  customReviewKeyContext,
  reviewKeyContext,
} from "../src/application/workspace-settings";
import { decryptToken } from "../src/auth/token-cipher";
import {
  sessionCookie,
  TEST_SESSION_SECRET,
  TEST_TOKEN_ENCRYPTION_KEY,
} from "./authentication";
import { resetAndSeedRepository } from "./database";

const testBindings: typeof env & { ENABLE_CUSTOM_REVIEW_ENDPOINTS?: string } =
  env;

const { ENABLE_CUSTOM_REVIEW_ENDPOINTS: _localCustomEndpoints, ...testEnv } = {
  ...testBindings,
  SESSION_SECRET: TEST_SESSION_SECRET,
  TOKEN_ENCRYPTION_KEY: TEST_TOKEN_ENCRYPTION_KEY,
};

const API_KEY = "AIzaSyTestKeyForFletcher1234567890";

const request = (path: string, init?: RequestInit) =>
  app.request(`https://example.com${path}`, init, testEnv);

const post = (path: string, cookie: string, body = "") =>
  request(path, {
    method: "POST",
    headers: {
      cookie,
      origin: "https://example.com",
      "content-type": "application/x-www-form-urlencoded",
    },
    body,
  });

const saveKey = (cookie: string, apiKey = API_KEY, vendor = "google") =>
  post(
    "/workspaces/1/settings/review-key",
    cookie,
    new URLSearchParams({ vendor, api_key: apiKey }).toString(),
  );

// Answers Gemini's model-list check; everything else is unexpected.
const geminiAnswers = (status: number) => {
  const calls: string[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
    calls.push(String(input));

    return Promise.resolve(new Response("{}", { status }));
  });

  return calls;
};

const workspaceKey = () =>
  env.DB.prepare(
    "SELECT gemini_key_ciphertext, gemini_key_last4 FROM workspaces WHERE id = 1",
  ).first<{
    gemini_key_ciphertext: string | null;
    gemini_key_last4: string | null;
  }>();

const keyAudits = () =>
  env.DB.prepare(
    "SELECT action, before, after FROM audit_events WHERE action LIKE 'review_key.%' ORDER BY id",
  )
    .all()
    .then((result) => result.results);

describe("workspace settings: Gemini key", () => {
  beforeEach(resetAndSeedRepository);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows members the trial status without the form", async () => {
    const body = await (
      await request("/workspaces/1/settings", {
        headers: { cookie: await sessionCookie([3001], "member") },
      })
    ).text();

    expect(body).toContain("5 of 5 free reviews are left");
    expect(body).toContain(
      "Only admins and owners can change the key or model.",
    );
    expect(body).not.toContain('name="api_key"');
  });

  it("checks, encrypts, and stores a key an admin saves, showing only its last 4", async () => {
    const calls = geminiAnswers(200);
    const cookie = await sessionCookie([3001], "admin");

    const response = await saveKey(cookie);

    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(
      "/workspaces/1/settings?notice=saved",
    );
    expect(calls).toEqual([
      "https://generativelanguage.googleapis.com/v1beta/models?pageSize=1",
    ]);

    const stored = await workspaceKey();

    expect(stored?.gemini_key_last4).toBe("7890");
    expect(stored?.gemini_key_ciphertext).not.toContain(API_KEY);
    expect(
      await Effect.runPromise(
        decryptToken(
          TEST_TOKEN_ENCRYPTION_KEY,
          stored?.gemini_key_ciphertext ?? "",
          reviewKeyContext(1, "gemini_api"),
        ),
      ),
    ).toBe(API_KEY);
    expect(
      await env.DB.prepare(
        `SELECT provider_id, ciphertext, last4, encryption_context_version, created_by, updated_by
         FROM workspace_review_credentials WHERE workspace_id = 1`,
      ).first(),
    ).toEqual({
      provider_id: "gemini_api",
      ciphertext: stored?.gemini_key_ciphertext,
      last4: "7890",
      encryption_context_version: 1,
      created_by: 2,
      updated_by: 2,
    });
    expect(await keyAudits()).toEqual([
      {
        action: "review_key.saved",
        before: '{"last4":null}',
        after: '{"last4":"7890","provider":"gemini_api"}',
      },
    ]);

    const page = await (
      await request("/workspaces/1/settings?notice=saved", {
        headers: { cookie },
      })
    ).text();

    expect(page).toContain("Key saved. Reviews now use it.");
    expect(page).toContain("…7890");
    expect(page).not.toContain(API_KEY);
    expect(page).not.toContain(stored?.gemini_key_ciphertext ?? "missing");
  });

  it("accepts Google's newer key format, which contains dots", async () => {
    const calls = geminiAnswers(200);
    const newFormatKey = "AQ.test-only-fake-new-format-key-0123456789ab_XYZ";

    const response = await saveKey(
      await sessionCookie([3001], "admin"),
      newFormatKey,
    );

    expect(response.status).toBe(303);
    expect(calls).toHaveLength(1);
    expect((await workspaceKey())?.gemini_key_last4).toBe("_XYZ");
  });

  it("renders the active credential rather than its legacy mirror", async () => {
    geminiAnswers(200);
    const cookie = await sessionCookie([3001], "admin");

    await saveKey(cookie);
    await env.DB.prepare(
      "UPDATE workspace_review_credentials SET last4 = 'test' WHERE workspace_id = 1",
    ).run();

    const page = await (
      await request("/workspaces/1/settings", { headers: { cookie } })
    ).text();

    expect(page).toContain("…test");
    expect(page).not.toContain("…7890");
    expect((await workspaceKey())?.gemini_key_last4).toBe("7890");
  });

  it("saves a Vertex AI key after the Gemini API refuses it", async () => {
    const calls: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      calls.push(String(input));

      return Promise.resolve(
        new Response("{}", {
          status: String(input).includes("aiplatform") ? 200 : 403,
        }),
      );
    });

    const cookie = await sessionCookie([3001], "admin");
    const vertexKey = "AQ.test-only-fake-vertex-key-for-settings-tests_VRTX";

    expect((await saveKey(cookie, vertexKey)).status).toBe(303);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toContain("aiplatform.googleapis.com");

    const stored = await env.DB.prepare(
      "SELECT gemini_key_provider, gemini_key_last4 FROM workspaces WHERE id = 1",
    ).first();

    expect(stored).toEqual({
      gemini_key_provider: "vertex_express",
      gemini_key_last4: "VRTX",
    });

    const page = await (
      await request("/workspaces/1/settings", { headers: { cookie } })
    ).text();

    expect(page).toContain("Vertex AI");
    expect(page).not.toContain(vertexKey);
  });

  it("refuses malformed keys without calling Google", async () => {
    const calls = geminiAnswers(200);

    const response = await saveKey(
      await sessionCookie([3001], "admin"),
      "GEMINI_API_KEY=abc def",
    );

    expect(response.status).toBe(422);
    expect(await response.text()).toContain("doesn&#39;t look like");
    expect(calls).toEqual([]);
    expect((await workspaceKey())?.gemini_key_last4).toBeNull();
  });

  it("doesn't store a key Google rejects", async () => {
    geminiAnswers(400);

    const response = await saveKey(await sessionCookie([3001], "admin"));

    expect(response.status).toBe(422);
    expect(await response.text()).toContain("The provider rejected that key");
    expect((await workspaceKey())?.gemini_key_last4).toBeNull();
  });

  it("doesn't store a key it couldn't check", async () => {
    geminiAnswers(503);

    const response = await saveKey(await sessionCookie([3001], "admin"));

    expect(response.status).toBe(503);
    expect(await response.text()).toContain("The provider didn&#39;t answer");
    expect((await workspaceKey())?.gemini_key_last4).toBeNull();
  });

  it("refuses members with a 403", async () => {
    const calls = geminiAnswers(200);

    const response = await saveKey(await sessionCookie([3001], "member"));

    expect(response.status).toBe(403);
    expect(calls).toEqual([]);
  });

  it("removes the key once, recording it once", async () => {
    geminiAnswers(200);
    const cookie = await sessionCookie([3001], "owner");

    await saveKey(cookie);

    const removed = await post(
      "/workspaces/1/settings/review-key/remove",
      cookie,
    );

    await post("/workspaces/1/settings/review-key/remove", cookie);

    expect(removed.headers.get("location")).toBe(
      "/workspaces/1/settings?notice=removed",
    );
    expect(await workspaceKey()).toEqual({
      gemini_key_ciphertext: null,
      gemini_key_last4: null,
    });
    expect(
      await env.DB.prepare(
        "SELECT id FROM workspace_review_credentials WHERE workspace_id = 1",
      ).first(),
    ).toBeNull();
    expect(
      await env.DB.prepare(
        "SELECT workspace_id FROM workspace_review_selections WHERE workspace_id = 1",
      ).first(),
    ).toBeNull();
    expect((await keyAudits()).map((row) => row["action"])).toEqual([
      "review_key.saved",
      "review_key.removed",
    ]);
  });
});

describe("dashboard key status", () => {
  beforeEach(resetAndSeedRepository);

  const dashboard = async () =>
    (
      await request("/dashboard", {
        headers: { cookie: await sessionCookie([3001], "member") },
      })
    ).text();

  it("shows the trial, the workspace key, or paused reviews", async () => {
    expect(await dashboard()).toContain("5 of 5 free reviews left.");

    // Five completed reviews on the platform key use up the trial.
    for (let index = 0; index < 5; index += 1) {
      await env.DB.prepare(
        `INSERT INTO review_runs (repository_id, pull_request_number, head_sha, status, trigger, key_source, trial_workspace_id)
         VALUES (1, ?, ?, 'completed', 'opened', 'platform', 1)`,
      )
        .bind(200 + index, `trial-${index}`)
        .run();
    }

    expect(await dashboard()).toContain(
      "Free reviews used up. Reviews are paused.",
    );

    await env.DB.prepare(
      "UPDATE workspaces SET gemini_key_ciphertext = 'v1.x.y', gemini_key_last4 = 'abcd' WHERE id = 1",
    ).run();

    const body = await dashboard();

    expect(body).toContain("Reviews use this workspace&#39;s Gemini API key.");
    expect(body).not.toContain("v1.x.y");
  });
});

describe("workspace settings: providers and models", () => {
  beforeEach(resetAndSeedRepository);
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Answers Gemini's model list with current and old models.
  const providerAnswers = (status = 200) => {
    const calls: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      calls.push(String(input));

      return Promise.resolve(
        new Response(
          JSON.stringify({
            models: [
              {
                name: "models/gemini-3.8-flash",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemini-3.7-flash",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemini-2.5-flash",
                supportedGenerationMethods: ["generateContent"],
              },
              {
                name: "models/gemini-embedding-001",
                supportedGenerationMethods: ["embedContent"],
              },
            ],
          }),
          { status },
        ),
      );
    });

    return calls;
  };

  const storedProvider = () =>
    env.DB.prepare(
      "SELECT gemini_key_provider, gemini_key_last4, review_model, plan_model FROM workspaces WHERE id = 1",
    ).first();

  it("refuses native OpenAI and Anthropic keys", async () => {
    const calls = providerAnswers();
    const cookie = await sessionCookie([3001], "admin");

    for (const [vendor, apiKey] of [
      ["openai", "sk-proj-test-only-fake-openai-key-1234"],
      ["anthropic", "sk-ant-api03-test-only-fake-anthropic-key"],
    ] as const) {
      const response = await saveKey(cookie, apiKey, vendor);

      expect(response.status).toBe(422);
      expect(await response.text()).toContain(
        "Only Gemini and OpenRouter keys are supported for now.",
      );
    }

    expect(calls).toEqual([]);
    expect(await storedProvider()).toMatchObject({ gemini_key_last4: null });

    const page = await (
      await request("/workspaces/1/settings", { headers: { cookie } })
    ).text();

    expect(page).not.toContain('value="openai"');
    expect(page).not.toContain('value="anthropic"');
  });

  it.each([401, 403, 302])(
    "classifies HTTP %i from the OpenRouter key endpoint without following redirects",
    async (status) => {
      const cookie = await sessionCookie([3001], "admin");
      const apiKey = "sk-or-v1-fake-openrouter-key-1234";

      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation((input, init) => {
          if (init?.redirect !== "manual") {
            return Promise.reject(
              new TypeError("workerd requires manual redirect handling"),
            );
          }

          expect(String(input)).toBe("https://openrouter.ai/api/v1/key");
          expect(new Headers(init.headers).get("authorization")).toBe(
            `Bearer ${apiKey}`,
          );

          return Promise.resolve(
            new Response(null, {
              status,
              headers: { location: "https://example.com/" },
            }),
          );
        });

      const response = await saveKey(cookie, apiKey, "openrouter");

      expect(response.status).toBe(status === 302 ? 503 : 422);
      expect(await response.text()).toContain(
        status === 302 ? "nothing was saved" : "The provider rejected that key",
      );
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("validates OpenRouter keys and only offers structured-output models", async () => {
    const cookie = await sessionCookie([3001], "admin");
    const model = "openai/gpt-4.1-mini:variant";
    const apiKey = "sk-or-v1-fake-openrouter-key-1234";

    await env.DB.prepare(
      "UPDATE workspaces SET gemini_key_provider = 'gemini_api', review_model = 'gemini-3.7-flash' WHERE id = 1",
    ).run();

    const fetcher = vi.spyOn(globalThis, "fetch").mockImplementation((input) =>
      Promise.resolve(
        String(input).endsWith("/key")
          ? Response.json({ data: {} })
          : Response.json({
              data: [
                {
                  id: model,
                  supported_parameters: [
                    "structured_outputs",
                    "response_format",
                  ],
                },
                {
                  id: "openai/response-format",
                  supported_parameters: ["response_format"],
                },
                {
                  id: "openai/no-strict",
                  supported_parameters: ["temperature"],
                },
              ],
            }),
      ),
    );

    expect((await saveKey(cookie, apiKey, "openrouter")).status).toBe(303);
    expect(fetcher).toHaveBeenCalledWith(
      "https://openrouter.ai/api/v1/key",
      expect.objectContaining({
        headers: { authorization: `Bearer ${apiKey}` },
      }),
    );
    expect(await storedProvider()).toMatchObject({
      gemini_key_provider: "openrouter",
      gemini_key_last4: "1234",
      review_model: null,
    });

    const page = await (
      await request("/workspaces/1/settings", { headers: { cookie } })
    ).text();

    expect(page).toContain('value="openrouter"');
    expect(fetcher).toHaveBeenCalledWith(
      "https://openrouter.ai/api/v1/models",
      expect.objectContaining({ redirect: "manual" }),
    );
    expect(page).toContain(
      "An OpenRouter API key for models that support structured outputs.",
    );
    expect(page).toContain(`<option value="${model}"`);
    expect(page).toContain('<option value="openai/response-format"');
    expect(page).not.toContain('value="openai/no-strict"');
    expect(page).not.toContain(apiKey);

    const pick = (model: string) =>
      post(
        "/workspaces/1/settings/review-model",
        cookie,
        new URLSearchParams({ model }).toString(),
      );

    expect((await pick(model)).status).toBe(303);
    expect((await pick("openai/no-strict")).status).toBe(422);
    expect((await storedProvider())?.["review_model"]).toBe(model);
    expect(
      await env.DB.prepare(
        "SELECT active_model_id FROM workspace_review_selections WHERE workspace_id = 1",
      ).first(),
    ).toEqual({ active_model_id: model });
  });

  it("probes a manually entered OpenRouter model when discovery is unavailable", async () => {
    const cookie = await sessionCookie([3001], "admin");

    const fetcher = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((input) => {
        const url = String(input);

        if (url.endsWith("/key")) {
          return Promise.resolve(Response.json({ data: {} }));
        }

        if (url.endsWith("/models")) {
          return Promise.resolve(new Response(null, { status: 503 }));
        }

        return Promise.resolve(
          Response.json({
            choices: [
              {
                finish_reason: "stop",
                message: {
                  content: JSON.stringify({
                    verdict: "good_job",
                    summary: "Looks good.",
                    findings: [],
                  }),
                },
              },
            ],
          }),
        );
      });

    await saveKey(cookie, "sk-or-v1-fake-openrouter-key-1234", "openrouter");

    const model = "openai/gpt-4.1-mini";

    const response = await post(
      "/workspaces/1/settings/review-model",
      cookie,
      new URLSearchParams({ model }).toString(),
    );

    expect(response.status).toBe(303);
    expect(fetcher).toHaveBeenCalledWith(
      "https://openrouter.ai/api/v1/chat/completions",
      expect.objectContaining({
        body: expect.stringContaining("example/model-check"),
      }),
    );
    expect((await storedProvider())?.["review_model"]).toBe(model);
  });

  it("lets admins pick a model their key can use, and nothing else", async () => {
    providerAnswers();
    const cookie = await sessionCookie([3001], "admin");

    await saveKey(cookie);

    const page = await (
      await request("/workspaces/1/settings", { headers: { cookie } })
    ).text();

    expect(page).toContain('<option value="gemini-3.7-flash"');
    // Older generations and non-chat models aren't offered.
    expect(page).not.toContain('value="gemini-2.5-flash"');
    expect(page).not.toContain('value="gemini-embedding-001"');

    const saved = await post(
      "/workspaces/1/settings/review-model",
      cookie,
      new URLSearchParams({ model: "gemini-3.7-flash" }).toString(),
    );

    expect(saved.headers.get("location")).toBe(
      "/workspaces/1/settings?notice=model_saved",
    );
    expect((await storedProvider())?.["review_model"]).toBe("gemini-3.7-flash");

    const refused = await post(
      "/workspaces/1/settings/review-model",
      cookie,
      new URLSearchParams({ model: "gemini-2.5-flash" }).toString(),
    );

    expect(refused.status).toBe(422);
    expect((await storedProvider())?.["review_model"]).toBe("gemini-3.7-flash");
  });

  it("only offers plan models from the catalog's allowed tiers", async () => {
    const cookie = await sessionCookie([3001], "admin");

    const saved = await post(
      "/workspaces/1/settings/plan-model",
      cookie,
      new URLSearchParams({ model: "gemini-3.5-flash" }).toString(),
    );

    expect(saved.status).toBe(303);
    expect((await storedProvider())?.["plan_model"]).toBe("gemini-3.5-flash");
    expect(
      await env.DB.prepare(
        "SELECT plan_provider_id FROM workspaces WHERE id = 1",
      ).first(),
    ).toEqual({ plan_provider_id: "gemini_api" });

    const expensive = await post(
      "/workspaces/1/settings/plan-model",
      cookie,
      new URLSearchParams({ model: "claude-opus-5-5" }).toString(),
    );

    expect(expensive.status).toBe(422);
    expect((await storedProvider())?.["plan_model"]).toBe("gemini-3.5-flash");

    await env.DB.prepare(
      "UPDATE workspaces SET plan_model = 'gemini-3.8-flash' WHERE id = 1",
    ).run();
    expect(
      await env.DB.prepare(
        "SELECT plan_provider_id FROM workspaces WHERE id = 1",
      ).first(),
    ).toEqual({ plan_provider_id: null });
  });
});

describe("workspace settings: custom compatible endpoint", () => {
  beforeEach(resetAndSeedRepository);
  afterEach(() => vi.restoreAllMocks());

  const url = "https://example.com/workspaces/1/settings";

  it("hides and rejects the custom provider by default without calling it", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    const cookie = await sessionCookie([3001], "admin");

    const page = await (
      await request("/workspaces/1/settings", { headers: { cookie } })
    ).text();

    expect(page).not.toContain('value="openai_compatible"');
    expect(page).not.toContain('name="base_url"');
    expect(
      (await saveKey(cookie, "test-custom-key", "openai_compatible")).status,
    ).toBe(422);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("probes with synthetic data and binds the key to the normalized endpoint", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      Response.json({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({
                verdict: "good_job",
                summary: "Synthetic review.",
                findings: [],
              }),
            },
          },
        ],
      }),
    );

    const cookie = await sessionCookie([3001], "admin");
    const enabled = { ...testEnv, ENABLE_CUSTOM_REVIEW_ENDPOINTS: "true" };
    const apiKey = "test-custom-key";

    const page = await (
      await app.request(url, { headers: { cookie } }, enabled)
    ).text();

    expect(page).toContain('value="openai_compatible"');
    expect(page).toContain('name="base_url"');

    const response = await app.request(
      `${url}/review-key`,
      {
        method: "POST",
        headers: {
          cookie,
          origin: "https://example.com",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          vendor: "openai_compatible",
          api_key: apiKey,
          base_url: "https://LLM.Example.com:443/v1/",
          custom_model: "vendor/model:1",
        }).toString(),
      },
      enabled,
    );

    expect(response.status).toBe(303);
    expect(fetch).toHaveBeenCalledWith(
      "https://llm.example.com/v1/chat/completions",
      expect.objectContaining({
        redirect: "manual",
        body: expect.stringContaining("example/model-check"),
      }),
    );

    const saved = await env.DB.prepare(
      "SELECT provider_id, ciphertext, connection_metadata, encryption_context_version FROM workspace_review_credentials WHERE workspace_id = 1",
    ).first<{ ciphertext: string }>();

    expect(saved).toMatchObject({
      provider_id: "openai_compatible",
      encryption_context_version: 2,
      connection_metadata: '{"baseUrl":"https://llm.example.com/v1"}',
    });
    expect((await workspaceKey())?.gemini_key_ciphertext).toBeNull();

    const decryptAt = (endpoint: string) =>
      Effect.runPromise(
        decryptToken(
          TEST_TOKEN_ENCRYPTION_KEY,
          saved?.ciphertext ?? "",
          customReviewKeyContext(1, endpoint),
        ),
      );

    expect(await decryptAt("https://llm.example.com/v1")).toBe(apiKey);
    await expect(decryptAt("https://other.example.com/v1")).rejects.toThrow();
  });
});
