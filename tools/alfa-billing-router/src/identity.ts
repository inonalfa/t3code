import type {
  AuthFacts,
  BillingSource,
  EnvFacts,
  EnvPresence,
  IdentityResult,
  ProviderRole,
} from "./types.ts";

const presence = (value: string | undefined): EnvPresence =>
  value === undefined ? "absent" : value.trim() === "" ? "empty" : "set";

/** Reads whether variables are set. The values are never copied out. */
export function describeEnv(env: Readonly<Record<string, string | undefined>>): EnvFacts {
  const get = (name: string) => {
    const hit = Object.keys(env).find((key) => key.toUpperCase() === name);
    return hit === undefined ? undefined : env[hit];
  };
  const flag = (name: string) => {
    const value = get(name);
    return value !== undefined && value !== "" && value !== "0" && value.toLowerCase() !== "false";
  };
  return {
    anthropicApiKey: presence(get("ANTHROPIC_API_KEY")),
    anthropicAuthToken: presence(get("ANTHROPIC_AUTH_TOKEN")),
    oauthTokenEnv: presence(get("CLAUDE_CODE_OAUTH_TOKEN")),
    baseUrlOverride: presence(get("ANTHROPIC_BASE_URL")) === "set",
    cloudProvider:
      flag("CLAUDE_CODE_USE_BEDROCK") ||
      flag("CLAUDE_CODE_USE_VERTEX") ||
      flag("CLAUDE_CODE_USE_FOUNDRY"),
  };
}

const normalizeMethod = (value: string | undefined) => value?.toLowerCase().replace(/[\s_-]+/g, "");

const hasApiKeySource = (source: string | undefined) => Boolean(source) && source !== "none";

/** Reads the JSON that `claude auth status` prints. Unknown fields are ignored. */
export function parseCliAuthStatus(
  stdout: string,
  env: EnvFacts,
): AuthFacts | { readonly error: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return { error: "auth status output was not JSON" };
  }
  if (!raw || typeof raw !== "object") return { error: "auth status output was not an object" };
  const r = raw as Record<string, unknown>;
  const str = (key: string) => (typeof r[key] === "string" ? (r[key] as string) : undefined);
  return {
    origin: "claude-cli",
    ...(typeof r.loggedIn === "boolean" ? { loggedIn: r.loggedIn } : {}),
    ...(str("authMethod") !== undefined ? { authMethod: str("authMethod")! } : {}),
    ...(str("apiProvider") !== undefined ? { apiProvider: str("apiProvider")! } : {}),
    ...(str("apiKeySource") !== undefined ? { apiKeySource: str("apiKeySource")! } : {}),
    ...(str("subscriptionType") !== undefined
      ? { subscriptionType: str("subscriptionType")! }
      : {}),
    env,
  };
}

const UNKNOWN_ENV: EnvFacts = {
  anthropicApiKey: "unknown",
  anthropicAuthToken: "unknown",
  oauthTokenEnv: "unknown",
  baseUrlOverride: "unknown",
  cloudProvider: "unknown",
};

/**
 * What T3 Code itself reports for a Claude instance (`ServerProvider.auth`). `apiKey` is the type
 * T3 assigns when Claude uses an API key; any other non-bedrock type is a subscription plan.
 */
export function factsFromT3Snapshot(input: {
  readonly status: string;
  readonly authType: string | undefined;
}): AuthFacts {
  const type = input.authType;
  const isApiKey = type === "apiKey";
  const isCloud = type === "bedrock";
  return {
    origin: "t3-provider-snapshot",
    loggedIn: input.status === "authenticated",
    apiProvider: isCloud ? "bedrock" : "firstParty",
    ...(isApiKey ? { apiKeySource: "t3-reported", authMethod: "api_key" } : {}),
    ...(type && !isApiKey && !isCloud ? { subscriptionType: type } : {}),
    env: UNKNOWN_ENV,
  };
}

/** Fails closed: anything not positively shown is unverified. */
export function verifyIdentity(role: ProviderRole, facts: AuthFacts | undefined): IdentityResult {
  const reasons: Array<string> = [];
  if (!facts) return { role, verified: false, source: "unknown", reasons: ["no_auth_facts"] };

  const { env } = facts;
  const apiEvidence =
    hasApiKeySource(facts.apiKeySource) ||
    normalizeMethod(facts.authMethod) === "apikey" ||
    env.anthropicApiKey === "set" ||
    env.anthropicAuthToken === "set";
  const source: BillingSource = apiEvidence
    ? "api_key"
    : facts.subscriptionType
      ? "subscription"
      : "unknown";

  if (facts.apiProvider !== "firstParty") reasons.push("provider_not_first_party");
  if (env.baseUrlOverride === true) reasons.push("base_url_override");
  if (env.cloudProvider === true) reasons.push("cloud_provider_billing");
  if (facts.loggedIn !== true) reasons.push("not_logged_in");
  // An environment that could not be read is not assumed to be clean.
  if (env.baseUrlOverride === "unknown" || env.cloudProvider === "unknown") {
    reasons.push("env_unverified");
  }

  if (role === "subscription") {
    if (apiEvidence) reasons.push("subscription_instance_would_bill_api_key");
    if (env.oauthTokenEnv === "set") reasons.push("oauth_token_env_not_supported");
    if (
      env.anthropicApiKey === "unknown" ||
      env.anthropicAuthToken === "unknown" ||
      env.oauthTokenEnv === "unknown"
    ) {
      reasons.push("env_unverified");
    }
    if (!facts.subscriptionType) reasons.push("no_subscription_evidence");
  } else {
    if (!apiEvidence) reasons.push("api_instance_has_no_api_key_evidence");
  }

  return { role, verified: reasons.length === 0, source, reasons: [...new Set(reasons)] };
}
