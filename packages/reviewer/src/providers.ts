export const GEMINI_API_BASE_URL = "https://generativelanguage.googleapis.com";

export const VERTEX_API_BASE_URL = "https://aiplatform.googleapis.com";

export const OPENAI_API_BASE_URL = "https://api.openai.com";

export const ANTHROPIC_API_BASE_URL = "https://api.anthropic.com";

export const ANTHROPIC_VERSION = "2023-06-01";

export type ModelVendor = "google" | "openai" | "anthropic";

export type ReviewKeyVendor = ModelVendor | "openrouter" | "openai_compatible";

export type ProtocolId =
  | "gemini"
  | "openai-responses"
  | "openai-chat-compatible"
  | "anthropic-messages";

export interface ProviderDefinition {
  readonly id: string;
  readonly label: string;
  readonly vendor: ReviewKeyVendor;
  readonly protocol: ProtocolId;
  readonly baseUrl: string;
  readonly auth: {
    readonly keyPattern: RegExp;
    readonly conflictingKeyPrefix?: string;
  } & (
    | { readonly kind: "bearer" }
    | { readonly kind: "header"; readonly header: string }
  );
  readonly discovery:
    | { readonly kind: "catalog" }
    | {
        readonly kind: "gemini" | "standard" | "openrouter";
        readonly path: string;
      };
  readonly validation: {
    readonly credential:
      | "google-probe"
      | "list-models"
      | "synthetic-probe"
      | { readonly path: string };
    readonly model: "discovery" | "discovery-with-probe-fallback" | "probe";
    readonly modelPattern?: RegExp;
  };
  readonly capabilities: {
    readonly structuredOutput: "schema";
    readonly reasoning: boolean;
    readonly reportsCachedTokens: boolean;
    readonly requireParameters?: boolean;
  };
  readonly defaultModel?: string;
  readonly pricing?: "unknown";
  readonly enablement: { readonly byok: boolean; readonly platform: boolean };
  readonly ui: {
    readonly keyChoice: boolean;
    readonly vendorLabel: string;
    readonly keyHelp: string;
  };
}

const googleKey = {
  vendor: "google",
  protocol: "gemini",
  auth: {
    kind: "header",
    header: "x-goog-api-key",
    keyPattern: /^[A-Za-z0-9._~+/-]{20,512}$/,
  },
  validation: { credential: "google-probe", model: "discovery" },
  capabilities: {
    structuredOutput: "schema",
    reasoning: true,
    reportsCachedTokens: true,
  },
  enablement: { byok: true, platform: true },
} as const;

const googleKeyHelp =
  "A Gemini API key from Google AI Studio, or a Vertex AI API key.";

export const PROVIDER_DEFINITIONS = {
  openai: {
    id: "openai",
    label: "OpenAI",
    vendor: "openai",
    protocol: "openai-responses",
    baseUrl: OPENAI_API_BASE_URL,
    auth: {
      kind: "bearer",
      keyPattern: /^sk-[A-Za-z0-9_-]{20,512}$/,
      conflictingKeyPrefix: "sk-ant-",
    },
    discovery: { kind: "standard", path: "/v1/models" },
    validation: { credential: "list-models", model: "discovery" },
    capabilities: {
      structuredOutput: "schema",
      reasoning: true,
      reportsCachedTokens: true,
    },
    enablement: { byok: false, platform: false },
    ui: {
      keyChoice: true,
      vendorLabel: "OpenAI",
      keyHelp: "An OpenAI API key.",
    },
  },
  anthropic: {
    id: "anthropic",
    label: "Anthropic",
    vendor: "anthropic",
    protocol: "anthropic-messages",
    baseUrl: ANTHROPIC_API_BASE_URL,
    auth: {
      kind: "header",
      header: "x-api-key",
      keyPattern: /^sk-ant-[A-Za-z0-9_-]{20,512}$/,
    },
    discovery: { kind: "standard", path: "/v1/models?limit=1000" },
    validation: { credential: "list-models", model: "discovery" },
    capabilities: {
      structuredOutput: "schema",
      reasoning: true,
      reportsCachedTokens: false,
    },
    enablement: { byok: false, platform: false },
    ui: {
      keyChoice: true,
      vendorLabel: "Anthropic",
      keyHelp: "An Anthropic API key.",
    },
  },
  gemini_api: {
    ...googleKey,
    id: "gemini_api",
    label: "Gemini API",
    baseUrl: GEMINI_API_BASE_URL,
    discovery: { kind: "gemini", path: "/v1beta/models?pageSize=1000" },
    ui: { keyChoice: true, vendorLabel: "Gemini", keyHelp: googleKeyHelp },
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    vendor: "openrouter",
    protocol: "openai-chat-compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    auth: { kind: "bearer", keyPattern: /^sk-or-[A-Za-z0-9_-]{20,512}$/ },
    discovery: { kind: "openrouter", path: "/models" },
    validation: {
      credential: { path: "/key" },
      model: "discovery-with-probe-fallback",
      modelPattern: /^[A-Za-z0-9._:/-]{1,200}$/,
    },
    capabilities: {
      structuredOutput: "schema",
      reasoning: false,
      reportsCachedTokens: true,
      requireParameters: true,
    },
    defaultModel: "openai/gpt-4.1-mini",
    pricing: "unknown",
    enablement: { byok: true, platform: false },
    ui: {
      keyChoice: true,
      vendorLabel: "OpenRouter",
      keyHelp:
        "An OpenRouter API key for models that support structured outputs.",
    },
  },
  openai_compatible: {
    id: "openai_compatible",
    label: "Custom OpenAI-compatible endpoint",
    vendor: "openai_compatible",
    protocol: "openai-chat-compatible",
    baseUrl: "",
    auth: { kind: "bearer", keyPattern: /^[A-Za-z0-9._~+/=-]{1,512}$/ },
    discovery: { kind: "catalog" },
    validation: {
      credential: "synthetic-probe",
      model: "probe",
      modelPattern: /^[!-~]{1,200}$/,
    },
    capabilities: {
      structuredOutput: "schema",
      reasoning: false,
      reportsCachedTokens: true,
    },
    defaultModel: "",
    pricing: "unknown",
    enablement: { byok: true, platform: false },
    ui: {
      keyChoice: true,
      vendorLabel: "Custom OpenAI-compatible",
      keyHelp:
        "A key for your custom endpoint. Fletcher sends pull request and relevant repository content to this endpoint.",
    },
  },
  vertex_express: {
    ...googleKey,
    id: "vertex_express",
    label: "Vertex AI",
    baseUrl: VERTEX_API_BASE_URL,
    discovery: { kind: "catalog" },
    ui: { keyChoice: false, vendorLabel: "Gemini", keyHelp: googleKeyHelp },
  },
} as const satisfies Readonly<Record<string, ProviderDefinition>>;

export type ReviewProvider = keyof typeof PROVIDER_DEFINITIONS;

export type GeminiProvider = Extract<
  ReviewProvider,
  "gemini_api" | "vertex_express"
>;

export const REVIEW_KEY_CHOICES = Object.values(PROVIDER_DEFINITIONS).filter(
  (definition) => definition.ui.keyChoice,
);

export const keyProviderForVendor = (vendor: ReviewKeyVendor) =>
  REVIEW_KEY_CHOICES.find((definition) => definition.vendor === vendor);

export const providerAuthHeaders = (
  auth: ProviderDefinition["auth"],
  apiKey: string,
): Record<string, string> =>
  auth.kind === "bearer"
    ? { authorization: `Bearer ${apiKey}` }
    : { [auth.header]: apiKey };
