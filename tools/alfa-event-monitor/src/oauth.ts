import * as crypto from "node:crypto";

/**
 * Pure helpers for T3's MCP sign-in (`apps/server/src/auth/McpOAuth.ts`). Nothing here talks to the
 * network or holds a token. The client asks for no scope: the person picks the access level on the
 * approval page, and read-only is the only level the monitor accepts.
 */
export const READ_ONLY_SCOPE = "orchestration:read";

const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const MAX_REDIRECT_URI_LENGTH = 512;
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

const base64Url = (value: Buffer) =>
  value.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

export const createPkce = () => {
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge, method: "S256" as const };
};

/** The server accepts https, or http only on loopback; no credentials, no fragment. */
const assertRedirectUri = (redirectUri: string) => {
  if (redirectUri.length > MAX_REDIRECT_URI_LENGTH || redirectUri.includes("#")) {
    throw new Error("redirect_uri is too long or has a fragment");
  }
  const url = new URL(redirectUri);
  const allowed =
    url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK_HOSTNAMES.has(url.hostname));
  if (!allowed || url.username !== "" || url.password !== "") {
    throw new Error("redirect_uri must be https, or http on loopback, without credentials");
  }
};

/**
 * `clientId` is the signed id returned by the server's `/oauth/mcp/register`, not a name we pick.
 * `issuerUrl` is the server origin; its path is ignored because the server derives the resource from the origin.
 */
export const buildMcpAuthorizationUrl = (input: {
  readonly issuerUrl: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly codeChallenge: string;
  /** From discovery; must share the issuer origin. Defaults to the path the server serves today. */
  readonly authorizationEndpoint?: string;
}) => {
  if (input.clientId.trim() === "") throw new Error("clientId is required");
  if (input.state.trim() === "") throw new Error("state is required");
  if (!CODE_CHALLENGE.test(input.codeChallenge)) throw new Error("codeChallenge must be S256");
  assertRedirectUri(input.redirectUri);
  const issuer = new URL(input.issuerUrl);
  const endpoint = new URL(input.authorizationEndpoint ?? "/oauth/mcp/authorize", issuer.origin);
  if (endpoint.origin !== issuer.origin)
    throw new Error("authorization endpoint must share the issuer origin");
  endpoint.searchParams.set("response_type", "code");
  endpoint.searchParams.set("client_id", input.clientId);
  endpoint.searchParams.set("redirect_uri", input.redirectUri);
  endpoint.searchParams.set("resource", `${issuer.origin}/mcp`);
  endpoint.searchParams.set("state", input.state);
  endpoint.searchParams.set("code_challenge", input.codeChallenge);
  endpoint.searchParams.set("code_challenge_method", "S256");
  return endpoint.toString();
};

export interface ReadonlyTokenResponse {
  readonly accessToken: string;
  readonly expiresInSec: number;
}

/**
 * Every scope name T3 defines (`AuthGrantScope`). Diagnostics may name a scope only if it is in this
 * list; anything else is counted, never echoed, so a hostile or garbled response cannot reach output.
 */
const KNOWN_SCOPES: ReadonlySet<string> = new Set([
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "providers:manage",
  "environment:maintain",
  "preview:operate",
  "diagnostics:read",
  "terminal:read",
  "terminal:operate",
  "source-control:write",
  "filesystem:read",
  "filesystem:write",
  "relay:read",
  "relay:write",
  "relay:configure",
  "access:read",
  "access:write",
]);

/** The server issues about 30 days. A far larger lifetime is a broken or hostile response, not a long token. */
export const MAX_EXPIRES_IN_SEC = 400 * 86_400;

export type TokenReason =
  | "token_response_not_an_object"
  | "token_access_token_missing"
  | "token_type_not_bearer"
  | "token_expires_in_invalid"
  | "token_scope_absent"
  | "token_scope_not_exact_read_only"
  | "token_refresh_token_present";

/** What the granted scope set looks like, as a fixed label, never the raw string. */
export type ScopeShape =
  | "none"
  | "read_only"
  | "read_plus_operate"
  | "operate_without_read"
  | "broader_than_operate"
  | "no_read_scope"
  | "read_plus_unrecognized";

/**
 * A verdict on a token response made only of fixed labels, booleans and counts. It never carries the
 * token, a raw field value, or an arbitrary scope string, so it is safe to print and to share.
 */
export interface TokenDiagnosis {
  readonly accepted: boolean;
  readonly reasons: ReadonlyArray<TokenReason>;
  readonly fields: {
    readonly accessToken: "string" | "empty" | "absent" | "wrong_type";
    readonly tokenType: "bearer" | "other" | "absent" | "wrong_type";
    readonly expiresIn:
      | "positive_integer"
      | "non_positive"
      | "non_integer"
      | "too_large"
      | "absent"
      | "wrong_type";
    readonly scope: "string" | "absent" | "wrong_type";
    readonly refreshToken: "absent" | "present";
  };
  readonly unexpectedFieldCount: number;
  readonly scope: {
    readonly tokenCount: number;
    /** Only names from the fixed list of T3 scopes. */
    readonly granted: ReadonlyArray<string>;
    readonly unrecognizedCount: number;
    readonly shape: ScopeShape;
  };
}

const EXPECTED_FIELDS = new Set([
  "access_token",
  "token_type",
  "expires_in",
  "scope",
  "refresh_token",
]);

const scopeShape = (granted: ReadonlySet<string>, unrecognized: number): ScopeShape => {
  if (granted.size === 0 && unrecognized === 0) return "none";
  const read = granted.has(READ_ONLY_SCOPE);
  const operate = granted.has("orchestration:operate");
  if (!read) return operate ? "operate_without_read" : "no_read_scope";
  if (unrecognized > 0) return "read_plus_unrecognized";
  if (granted.size === 1) return "read_only";
  if (granted.size === 2 && operate) return "read_plus_operate";
  return "broader_than_operate";
};

export const diagnoseTokenResponse = (raw: unknown): TokenDiagnosis => {
  const object = typeof raw === "object" && raw !== null && !Array.isArray(raw);
  const r = (object ? raw : {}) as Record<string, unknown>;
  const reasons: Array<TokenReason> = [];
  if (!object) reasons.push("token_response_not_an_object");

  const accessToken = r.access_token;
  const accessField =
    accessToken === undefined
      ? "absent"
      : typeof accessToken !== "string"
        ? "wrong_type"
        : accessToken.trim() === ""
          ? "empty"
          : "string";
  if (object && accessField !== "string") reasons.push("token_access_token_missing");

  const tokenType = r.token_type;
  const typeField =
    tokenType === undefined
      ? "absent"
      : typeof tokenType !== "string"
        ? "wrong_type"
        : tokenType.toLowerCase() === "bearer"
          ? "bearer"
          : "other";
  if (object && typeField !== "bearer") reasons.push("token_type_not_bearer");

  const expiresIn = r.expires_in;
  const expiresField =
    expiresIn === undefined
      ? "absent"
      : typeof expiresIn !== "number"
        ? "wrong_type"
        : !Number.isInteger(expiresIn)
          ? "non_integer"
          : expiresIn <= 0
            ? "non_positive"
            : expiresIn > MAX_EXPIRES_IN_SEC
              ? "too_large"
              : "positive_integer";
  if (object && expiresField !== "positive_integer") reasons.push("token_expires_in_invalid");

  const scopeValue = r.scope;
  const scopeField =
    scopeValue === undefined ? "absent" : typeof scopeValue !== "string" ? "wrong_type" : "string";
  const tokens =
    typeof scopeValue === "string" ? scopeValue.split(/\s+/u).filter((s) => s !== "") : [];
  const granted = new Set(tokens.filter((token) => KNOWN_SCOPES.has(token)));
  const unrecognized = tokens.filter((token) => !KNOWN_SCOPES.has(token)).length;
  const exact = tokens.length === 1 && tokens[0] === READ_ONLY_SCOPE;
  if (object) {
    if (scopeField !== "string") reasons.push("token_scope_absent");
    else if (!exact) reasons.push("token_scope_not_exact_read_only");
  }

  const refreshField = r.refresh_token === undefined ? "absent" : "present";
  if (object && refreshField === "present") reasons.push("token_refresh_token_present");

  return {
    accepted: reasons.length === 0,
    reasons,
    fields: {
      accessToken: accessField,
      tokenType: typeField,
      expiresIn: expiresField,
      scope: scopeField,
      refreshToken: refreshField,
    },
    unexpectedFieldCount: Object.keys(r).filter((key) => !EXPECTED_FIELDS.has(key)).length,
    scope: {
      tokenCount: tokens.length,
      granted: [...granted].toSorted(),
      unrecognizedCount: unrecognized,
      shape: scopeShape(granted, unrecognized),
    },
  };
};

export class TokenRejectedError extends Error {
  readonly diagnosis: TokenDiagnosis;
  constructor(diagnosis: TokenDiagnosis) {
    super(diagnosis.reasons[0] ?? "token_rejected");
    this.name = "TokenRejectedError";
    this.diagnosis = diagnosis;
  }
}

/**
 * Refuses a token unless it is exactly read-only. A token the person approved with a broader level
 * carries `orchestration:operate` and must never reach the monitor. The thrown error names which
 * rule failed (`TokenRejectedError.diagnosis`), so a missing field is never reported as a scope problem.
 */
export const parseReadonlyTokenResponse = (raw: unknown): ReadonlyTokenResponse => {
  const diagnosis = diagnoseTokenResponse(raw);
  if (!diagnosis.accepted) throw new TokenRejectedError(diagnosis);
  const r = raw as Record<string, unknown>;
  return { accessToken: (r.access_token as string).trim(), expiresInSec: r.expires_in as number };
};
