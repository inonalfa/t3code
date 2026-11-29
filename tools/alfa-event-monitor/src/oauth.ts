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
 * Refuses a token unless it is exactly read-only. A token the person approved with a broader level
 * carries `orchestration:operate` and must never reach the monitor.
 */
export const parseReadonlyTokenResponse = (raw: unknown): ReadonlyTokenResponse => {
  const r = (raw ?? {}) as Record<string, unknown>;
  const accessToken = typeof r.access_token === "string" ? r.access_token.trim() : "";
  const tokenType = typeof r.token_type === "string" ? r.token_type.toLowerCase() : "";
  const scopes = typeof r.scope === "string" ? r.scope.split(/\s+/u).filter((s) => s !== "") : [];
  if (accessToken === "") throw new Error("Token response has no access token");
  if (tokenType !== "bearer") throw new Error("Token type must be bearer");
  if (typeof r.expires_in !== "number" || !Number.isInteger(r.expires_in) || r.expires_in <= 0) {
    throw new Error("expires_in must be a positive integer");
  }
  if (scopes.length !== 1 || scopes[0] !== READ_ONLY_SCOPE) {
    throw new Error("Token scope must be exactly orchestration:read");
  }
  if (r.refresh_token !== undefined) {
    throw new Error("Refresh token is not supported for monitor credentials");
  }
  return { accessToken, expiresInSec: r.expires_in };
};
