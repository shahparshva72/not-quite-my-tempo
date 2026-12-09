import { env } from "cloudflare:workers";
import { Effect, Layer, Option } from "effect";
import { beforeEach, describe, expect, it } from "vitest";
import {
  FindingRepository,
  makeLiveLayer,
  ReviewRunRepository,
} from "@not-quite-my-tempo/db";
import {
  ReviewProviderError,
  ReviewTimeoutError,
} from "@not-quite-my-tempo/reviewer";
import type { ReviewResult } from "@not-quite-my-tempo/reviewer";

import {
  fetchReviewablePullRequest,
  isRetryableReviewError,
  loadPriorReview,
  markReviewCompleted,
  markReviewRunning,
  persistReviewFindings,
  postReviewToGitHub,
  reviewErrorCode,
  reviewToneOf,
} from "../src/application/review-workflow";
import {
  GitHubPullRequestClient,
  PullRequestDiffTooLargeError,
  PullRequestResponseError,
} from "../src/github/pull-request-client";
import type { PersistedReviewConfig } from "../src/application/review-workflow";
import type { CreateReviewInput } from "../src/github/pull-request-client";
import { resetAndSeedRepository } from "./database";
import pullRequestDiff from "./fixtures/pull-request.diff?raw";

const reviewResult: ReviewResult = {
  provider: "gemini_api",
  review: {
    verdict: "almost",
    summary: "Not quite my tempo.",
    findings: [
      {
        filePath: "src/tempo.ts",
        line: 14,
        severity: "warning",
        category: "correctness",
        confidence: 0.8,
        title: "Off-by-one in beat subdivision",
        message: "Guard subdivision before multiplying.",
      },
      {
        filePath: "src/cymbal.ts",
        line: null,
        severity: "suggestion",
        category: null,
        confidence: 0.6,
        title: "File-level nit",
        message: "Name the constant for the cymbal throw distance.",
      },
    ],
  },
  model: "gemini-3.8-flash",
  usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
};

describe("review workflow program", () => {
  beforeEach(resetAndSeedRepository);

  it("moves a review run through running and completed", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const reviewRuns = yield* ReviewRunRepository;

        const reviewRun = yield* reviewRuns.create({
          repositoryId: 1,
          pullRequestNumber: 42,
          headSha: "workflow123",
          trigger: "opened",
        });

        const running = yield* markReviewRunning(reviewRun.id);
        const completed = yield* markReviewCompleted(reviewRun.id);

        return { running, completed };
      }).pipe(Effect.provide(makeLiveLayer(env.DB))),
    );

    expect(result.running).toMatchObject({ status: "running" });
    expect(result.completed).toMatchObject({ status: "completed" });
  });

  it("persists findings and records the model on the run", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const reviewRuns = yield* ReviewRunRepository;

        const reviewRun = yield* reviewRuns.create({
          repositoryId: 1,
          pullRequestNumber: 42,
          headSha: "persist123",
          trigger: "opened",
        });

        const persisted = yield* persistReviewFindings(
          reviewRun.id,
          reviewResult,
        );

        const findings = yield* FindingRepository.use((store) =>
          store.listByReviewRun(reviewRun.id),
        );

        const updatedRun = yield* reviewRuns.findById(reviewRun.id);

        return { persisted, findings, updatedRun };
      }).pipe(Effect.provide(makeLiveLayer(env.DB))),
    );

    expect(result.persisted).toEqual({ findingCount: 2 });
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0]).toMatchObject({
      filePath: "src/tempo.ts",
      line: 14,
      severity: "warning",
      confidence: 0.8,
      githubCommentId: null,
    });
    expect(result.findings[1]).toMatchObject({
      filePath: "src/cymbal.ts",
      line: null,
      category: null,
    });
    expect(Option.getOrNull(result.updatedRun)).toMatchObject({
      model: "gemini-3.8-flash",
      verdict: "almost",
      summary: "Not quite my tempo.",
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1500,
    });
  });

  it("leaves OpenRouter cost unknown even when a native model ID matches", async () => {
    const updatedRun = await Effect.runPromise(
      Effect.gen(function* () {
        const reviewRuns = yield* ReviewRunRepository;

        const run = yield* reviewRuns.create({
          repositoryId: 1,
          pullRequestNumber: 42,
          headSha: "openrouter-cost",
          trigger: "opened",
        });

        yield* persistReviewFindings(run.id, {
          ...reviewResult,
          provider: "openrouter",
        });

        return yield* reviewRuns.findById(run.id);
      }).pipe(Effect.provide(makeLiveLayer(env.DB))),
    );

    expect(Option.getOrNull(updatedRun)).toMatchObject({
      model: "gemini-3.8-flash",
      provider: "openrouter",
      costUsdMicros: null,
      creditsX100: null,
    });
  });

  it("persists an empty review without touching the findings table", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const reviewRuns = yield* ReviewRunRepository;

        const reviewRun = yield* reviewRuns.create({
          repositoryId: 1,
          pullRequestNumber: 43,
          headSha: "clean123",
          trigger: "opened",
        });

        return yield* persistReviewFindings(reviewRun.id, {
          ...reviewResult,
          review: { ...reviewResult.review, findings: [] },
        });
      }).pipe(Effect.provide(makeLiveLayer(env.DB))),
    );

    expect(result).toEqual({ findingCount: 0 });
  });
});

describe("loadPriorReview", () => {
  beforeEach(resetAndSeedRepository);

  it("returns null when the pull request has no completed prior run", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const reviewRuns = yield* ReviewRunRepository;

        const reviewRun = yield* reviewRuns.create({
          repositoryId: 1,
          pullRequestNumber: 42,
          headSha: "first123",
          trigger: "opened",
        });

        return yield* loadPriorReview(reviewRun.id);
      }).pipe(Effect.provide(makeLiveLayer(env.DB))),
    );

    expect(result).toBeNull();
  });

  it("returns the latest completed run's findings for the same pull request", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const reviewRuns = yield* ReviewRunRepository;

        const priorRun = yield* reviewRuns.create({
          repositoryId: 1,
          pullRequestNumber: 42,
          headSha: "old456",
          trigger: "opened",
        });

        yield* persistReviewFindings(priorRun.id, reviewResult);
        yield* markReviewCompleted(priorRun.id);

        // A failed run for the same PR must not shadow the completed one.
        const failedRun = yield* reviewRuns.create({
          repositoryId: 1,
          pullRequestNumber: 42,
          headSha: "broken789",
          trigger: "synchronize",
        });

        yield* reviewRuns.markFailed(failedRun.id, "gemini_error", "boom");

        const currentRun = yield* reviewRuns.create({
          repositoryId: 1,
          pullRequestNumber: 42,
          headSha: "new123",
          trigger: "synchronize",
        });

        return yield* loadPriorReview(currentRun.id);
      }).pipe(Effect.provide(makeLiveLayer(env.DB))),
    );

    expect(result?.headSha).toBe("old456");
    expect(result?.findings).toEqual([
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
        title: "File-level nit",
        message: "Name the constant for the cymbal throw distance.",
      },
    ]);
  });

  it("ignores completed runs of other pull requests", async () => {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const reviewRuns = yield* ReviewRunRepository;

        const otherPrRun = yield* reviewRuns.create({
          repositoryId: 1,
          pullRequestNumber: 7,
          headSha: "other123",
          trigger: "opened",
        });

        yield* markReviewCompleted(otherPrRun.id);

        const currentRun = yield* reviewRuns.create({
          repositoryId: 1,
          pullRequestNumber: 42,
          headSha: "new123",
          trigger: "opened",
        });

        return yield* loadPriorReview(currentRun.id);
      }).pipe(Effect.provide(makeLiveLayer(env.DB))),
    );

    expect(result).toBeNull();
  });
});

describe("fetchReviewablePullRequest", () => {
  const request = {
    installationId: 1001,
    installationAccountId: 2001,
    installationAccountType: "Organization",
    githubRepositoryId: 3001,
    owner: "not-my-tempo",
    repo: "app",
    defaultBranch: "main",
    pullRequestNumber: 42,
    headSha: "config123",
    trigger: "opened" as const,
  };

  const details = {
    title: "Play Caravan at 240",
    body: null,
    baseRef: "main",
    baseSha: "base",
    headSha: "config123",
  };

  const clientWithConfig = (configFile: Option.Option<string>) =>
    Layer.succeed(
      GitHubPullRequestClient,
      GitHubPullRequestClient.of({
        fetchDiff: () => Effect.succeed(pullRequestDiff),
        fetchDetails: () => Effect.succeed(details),
        createReview: () => Effect.succeed({ reviewId: 1 }),
        listReviewComments: () => Effect.succeed([]),
        createIssueComment: () => Effect.void,
        createCommentReaction: () => Effect.void,
        fetchRepositoryFile: () => Effect.succeed(configFile),
        fetchTree: () => Effect.succeed([]),
      }),
    );

  it("falls back to defaults when .fletcher.json is absent", async () => {
    const result = await Effect.runPromise(
      fetchReviewablePullRequest("ghs_token", request).pipe(
        Effect.provide(clientWithConfig(Option.none())),
      ),
    );

    expect(result.config).toEqual({
      enabled: true,
      severityThreshold: "suggestion",
      ignore: [],
      intensity: "studio_band",
      tone: "standard",
      guidelines: null,
    });
    expect(result.diff).toContain("src/tempo.ts");
  });

  it("reads .fletcher.json from the default branch, not the PR head", async () => {
    const gitRefs: string[] = [];

    await Effect.runPromise(
      fetchReviewablePullRequest("ghs_token", request).pipe(
        Effect.provide(
          Layer.succeed(
            GitHubPullRequestClient,
            GitHubPullRequestClient.of({
              fetchDiff: () => Effect.succeed(pullRequestDiff),
              fetchDetails: () => Effect.succeed(details),
              createReview: () => Effect.succeed({ reviewId: 1 }),
              listReviewComments: () => Effect.succeed([]),
              createIssueComment: () => Effect.void,
              createCommentReaction: () => Effect.void,
              fetchRepositoryFile: (_token, _ref, _path, gitRef) => {
                gitRefs.push(gitRef);

                return Effect.succeed(Option.none());
              },
              fetchTree: () => Effect.succeed([]),
            }),
          ),
        ),
      ),
    );

    expect(gitRefs).toEqual(["main"]);
  });

  it("applies configured ignore globs to the diff", async () => {
    const result = await Effect.runPromise(
      fetchReviewablePullRequest("ghs_token", request).pipe(
        Effect.provide(
          clientWithConfig(
            Option.some(
              JSON.stringify({
                intensity: "carnegie",
                tone: "ruthless",
                ignore: ["src/charts/**"],
              }),
            ),
          ),
        ),
      ),
    );

    expect(result.config.intensity).toBe("carnegie");
    expect(result.config.tone).toBe("ruthless");
    expect(result.config.enabled).toBe(true);
    expect(result.diff).not.toContain("src/charts/caravan.ts");
    expect(result.diff).toContain("src/tempo.ts");
  });

  it("lets the dashboard tone win over .fletcher.json", async () => {
    const config = (toneOverride: "standard" | "ruthless" | null) =>
      Effect.runPromise(
        fetchReviewablePullRequest("ghs_token", request, toneOverride).pipe(
          Effect.provide(
            clientWithConfig(
              Option.some(
                JSON.stringify({ tone: "ruthless", intensity: "carnegie" }),
              ),
            ),
          ),
          Effect.map((result) => result.config),
        ),
      );

    expect((await config(null)).tone).toBe("ruthless");
    expect(await config("standard")).toMatchObject({
      tone: "standard",
      intensity: "carnegie",
    });
  });

  it("falls back to defaults when the config file is malformed", async () => {
    const result = await Effect.runPromise(
      fetchReviewablePullRequest("ghs_token", request).pipe(
        Effect.provide(clientWithConfig(Option.some("{ not json"))),
      ),
    );

    expect(result.config.enabled).toBe(true);
    expect(result.config.intensity).toBe("studio_band");
    expect(result.config.tone).toBe("standard");
  });
});

describe("postReviewToGitHub", () => {
  beforeEach(resetAndSeedRepository);

  const anchoredCommentBody =
    "**Off-by-one in beat subdivision**\n\n" +
    "Guard subdivision before multiplying.\n\n" +
    "_severity: warning \u00b7 confidence 0.80_";

  const request = {
    installationId: 1001,
    installationAccountId: 2001,
    installationAccountType: "Organization",
    githubRepositoryId: 3001,
    owner: "not-my-tempo",
    repo: "app",
    defaultBranch: "main",
    pullRequestNumber: 42,
    headSha: "post123",
    trigger: "opened" as const,
  };

  it("posts anchored comments inline, folds the rest, and stores comment IDs", async () => {
    const createReviewCalls: CreateReviewInput[] = [];
    let listReviewCommentsCalls = 0;

    const stubClientLayer = Layer.succeed(
      GitHubPullRequestClient,
      GitHubPullRequestClient.of({
        fetchDiff: () => Effect.succeed(""),
        fetchDetails: () =>
          Effect.succeed({
            title: "",
            body: null,
            baseRef: "main",
            baseSha: "base",
            headSha: "post123",
          }),
        createReview: (_token, _ref, review) => {
          createReviewCalls.push(review);

          return Effect.succeed({ reviewId: 555 });
        },
        listReviewComments: () => {
          listReviewCommentsCalls += 1;

          return Effect.succeed(
            listReviewCommentsCalls === 1
              ? []
              : [
                  {
                    id: 9001,
                    path: "src/tempo.ts",
                    // GitHub's per-review comments endpoint omits `line`.
                    line: null,
                    body: anchoredCommentBody,
                  },
                ],
          );
        },
        createIssueComment: () => Effect.void,
        createCommentReaction: () => Effect.void,
        fetchRepositoryFile: () => Effect.succeed(Option.none()),
        fetchTree: () => Effect.succeed([]),
      }),
    );

    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const reviewRuns = yield* ReviewRunRepository;

        const reviewRun = yield* reviewRuns.create({
          repositoryId: 1,
          pullRequestNumber: 42,
          headSha: "post123",
          trigger: "opened",
        });

        yield* persistReviewFindings(reviewRun.id, reviewResult);

        const posted = yield* postReviewToGitHub(
          "ghs_token",
          request,
          reviewRun.id,
          reviewResult.review,
          pullRequestDiff,
          "standard",
        );

        const findings = yield* FindingRepository.use((store) =>
          store.listByReviewRun(reviewRun.id),
        );

        return { posted, findings };
      }).pipe(
        Effect.provide(makeLiveLayer(env.DB)),
        Effect.provide(stubClientLayer),
      ),
    );

    expect(result.posted).toEqual({
      reviewId: 555,
      inlineCommentCount: 1,
      summaryFindingCount: 1,
    });
    expect(listReviewCommentsCalls).toBe(2);

    const review = createReviewCalls[0];
    expect(review?.commitId).toBe("post123");
    expect(review?.body).toContain("\ud83e\udd41 Almost. Almost.");
    expect(review?.body).toContain("Not quite my tempo.");
    expect(review?.body).toContain("Off the chart");
    expect(review?.body).toContain("src/cymbal.ts");
    expect(review?.comments).toEqual([
      { path: "src/tempo.ts", line: 14, body: anchoredCommentBody },
    ]);

    const anchored = result.findings.find(
      (finding) => finding.filePath === "src/tempo.ts",
    );

    const unanchored = result.findings.find(
      (finding) => finding.filePath === "src/cymbal.ts",
    );

    expect(anchored?.githubCommentId).toBe(9001);
    expect(unanchored?.githubCommentId).toBeNull();
  });
});

describe("review error taxonomy", () => {
  it("maps pipeline errors to stable error codes", () => {
    expect(
      reviewErrorCode(
        new PullRequestDiffTooLargeError({
          sizeBytes: 400_000,
          maxDiffBytes: 300_000,
        }),
      ),
    ).toBe("diff_too_large");
    expect(
      reviewErrorCode(
        new PullRequestResponseError({ status: 404, body: "missing" }),
      ),
    ).toBe("diff_fetch_error");
    expect(
      reviewErrorCode(
        new ReviewProviderError({
          provider: "gemini_api",
          reason: "provider_unavailable",
          status: 500,
          detail: "boom",
        }),
      ),
    ).toBe("review_error");
  });

  it("classifies transient failures as retryable and final ones as not", () => {
    expect(
      isRetryableReviewError(
        new PullRequestResponseError({ status: 503, body: "flaky" }),
      ),
    ).toBe(true);
    expect(
      isRetryableReviewError(
        new PullRequestResponseError({ status: 404, body: "missing" }),
      ),
    ).toBe(false);
    expect(
      isRetryableReviewError(
        new PullRequestDiffTooLargeError({
          sizeBytes: 400_000,
          maxDiffBytes: 300_000,
        }),
      ),
    ).toBe(false);
    expect(
      isRetryableReviewError(new ReviewTimeoutError({ timeoutMillis: 1 })),
    ).toBe(false);
  });
});

describe("reviewToneOf", () => {
  it("keeps the standard tone for runs fetched before tone existed", () => {
    // A "fetch pull request" step output persisted by an older deploy.
    const persistedConfig: PersistedReviewConfig = {
      enabled: true,
      severityThreshold: "suggestion",
      ignore: [],
      intensity: "studio_band",
    };

    expect(reviewToneOf(persistedConfig)).toBe("standard");
    expect(reviewToneOf({ ...persistedConfig, tone: "ruthless" })).toBe(
      "ruthless",
    );
  });
});
