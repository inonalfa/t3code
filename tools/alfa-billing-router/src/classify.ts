import type { BillingSource, Classification, FailureEvidence, FailureKind } from "./types.ts";

/** Windows that Anthropic subscription plans meter. A rejection on one of these is a quota event. */
const SUBSCRIPTION_WINDOWS = new Set([
  "five_hour",
  "seven_day",
  "seven_day_opus",
  "seven_day_sonnet",
  "overage",
]);

// Wording is not verified against live Claude Code output. It only counts when T3 also classed the
// failure as usage_limit, and never counts on its own.
const SUBSCRIPTION_LIMIT_TEXT =
  /(5[- ]hour|five[- ]hour|weekly|session|usage)\s+limit\s+(reached|hit|exceeded)|hit your (usage )?limit|usage limit reached/i;
const API_CAP_TEXT =
  /credit balance is too low|spend(ing)? limit|workspace .*limit|organization .*(limit|quota)|monthly .*limit|billing/i;
const AUTH_TEXT =
  /invalid (x-api-key|api key|credentials)|not logged in|please run \/login|oauth token (has )?(expired|been revoked)|authentication[_ ]?(error|failed)/i;
const NETWORK_CODES = /^(ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EPIPE|ENETUNREACH)$/i;
const NETWORK_TEXT = /socket hang up|network error|fetch failed|getaddrinfo|connection (reset|refused|closed)/i;
const SERVER_TEXT = /overloaded|internal server error|bad gateway|service unavailable|gateway timeout/i;

function parseResetsAt(value: string | number | undefined): string | null {
  if (value === undefined) return null;
  const ms = typeof value === "number" ? value * 1000 : Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Sorts a failed run into what it means for billing. Only `subscription_quota_exhausted` with
 * `confirmed: true` can ever lead to paid use, and that needs structured evidence from a run whose
 * billing identity was verified as a subscription.
 */
export function classifyFailure(input: {
  readonly evidence: FailureEvidence;
  readonly billingSource: BillingSource;
}): Classification {
  const { evidence: e, billingSource } = input;
  const text = e.message ?? "";
  const make = (
    kind: FailureKind,
    reason: string,
    extra: { confirmed?: boolean; retryable?: boolean; resetsAt?: string | null } = {},
  ): Classification => ({
    kind,
    confirmed: extra.confirmed ?? false,
    retryable: extra.retryable ?? false,
    resetsAt: extra.resetsAt ?? null,
    reason,
  });

  if (e.httpStatus === 401 || AUTH_TEXT.test(text) || /auth/i.test(e.code ?? "")) {
    return make("auth", "authentication failed");
  }

  if (billingSource === "api_key" && API_CAP_TEXT.test(text)) {
    return make("api_cap_exhausted", "provider-side cap or credit limit on the API key");
  }

  if (e.httpStatus === 403 || e.providerClass === "permission_error" || /permission|forbidden/i.test(e.code ?? "")) {
    return make("permission", "permission denied");
  }

  if (
    e.providerClass === "transport_error" ||
    NETWORK_CODES.test(e.code ?? "") ||
    NETWORK_TEXT.test(text)
  ) {
    return make("network", "transport failure", { retryable: true });
  }

  if (
    (e.httpStatus !== undefined && [500, 502, 503, 504, 529].includes(e.httpStatus)) ||
    SERVER_TEXT.test(text)
  ) {
    return make("server", "provider server error", { retryable: true });
  }

  const rejected = e.rateLimit?.status === "rejected";
  const structuredWindow = rejected && SUBSCRIPTION_WINDOWS.has(e.rateLimit?.type ?? "");
  const textual = e.providerClass === "usage_limit" && SUBSCRIPTION_LIMIT_TEXT.test(text);
  if (structuredWindow || textual || e.providerClass === "usage_limit" || rejected) {
    if (billingSource !== "subscription") {
      return make("unknown", "quota-like failure on a run without a verified subscription identity");
    }
    if (structuredWindow) {
      return make("subscription_quota_exhausted", `subscription window ${e.rateLimit?.type} rejected`, {
        confirmed: true,
        resetsAt: parseResetsAt(e.rateLimit?.resetsAt),
      });
    }
    if (textual) {
      return make("subscription_quota_exhausted", "usage limit reported as such by T3 with limit wording", {
        confirmed: true,
        resetsAt: parseResetsAt(e.rateLimit?.resetsAt),
      });
    }
    return make("rate_limited_ambiguous", "limit reported without a recognised subscription window", {
      retryable: true,
    });
  }

  if (e.httpStatus === 429 || /rate.?limit/i.test(text) || /rate_limit/i.test(e.code ?? "")) {
    return make("rate_limited_ambiguous", "rate limit without evidence of quota exhaustion", {
      retryable: true,
    });
  }

  if (
    [400, 413, 422].includes(e.httpStatus ?? 0) ||
    e.providerClass === "validation_error"
  ) {
    return make("validation", "request rejected as invalid");
  }

  return make("unknown", "failure not recognised");
}

export const TRANSIENT_KINDS: ReadonlySet<FailureKind> = new Set([
  "network",
  "server",
  "rate_limited_ambiguous",
]);
