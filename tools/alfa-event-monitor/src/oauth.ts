import * as crypto from "node:crypto";

const BASE64URL = (value: Buffer) =>
  value
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");

export const READ_ONLY_SCOPES: ReadonlySet<string> = new Set([
  "tools:read",
  "events:read",
  "threads:read",
]);

const parseScopeList = (scopes: ReadonlyArray<string>): Array<string> =>
  [...new Set(scopes.map((scope) => scope.trim()).filter((scope) => scope !== ""))];

export const createPkce = () => {
  const verifier = BASE64URL(crypto.randomBytes(32));
  const challenge = BASE64URL(crypto.createHash("sha256").update(verifier).digest());
  return { verifier, challenge, method: "S256" as const };
};

export const buildReadonlyAuthorizationUrl = (input: {
  readonly issuerUrl: string;
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly scopes: ReadonlyArray<string>;
  readonly codeChallenge: string;
}) => {
  const scopes = parseScopeList(input.scopes);
  if (scopes.length === 0) throw new Error("At least one scope is required");
  if (!scopes.every((scope) => READ_ONLY_SCOPES.has(scope))) {
    throw new Error("Only monitor read-only scopes are allowed");
  }
  const endpoint = new URL("/oauth/authorize", input.issuerUrl);
  endpoint.searchParams.set("response_type", "code");
  endpoint.searchParams.set("client_id", input.clientId);
  endpoint.searchParams.set("redirect_uri", input.redirectUri);
  endpoint.searchParams.set("scope", scopes.join(" "));
  endpoint.searchParams.set("state", input.state);
  endpoint.searchParams.set("code_challenge", input.codeChallenge);
  endpoint.searchParams.set("code_challenge_method", "S256");
  return endpoint.toString();
};

export interface ReadonlyTokenResponse {
  readonly accessToken: string;
  readonly expiresInSec: number;
  readonly scope: ReadonlyArray<string>;
}

export const parseReadonlyTokenResponse = (raw: unknown): ReadonlyTokenResponse => {
  const r = (raw ?? {}) as Record<string, unknown>;
  const accessToken = typeof r.access_token === "string" ? r.access_token.trim() : "";
  const tokenType = typeof r.token_type === "string" ? r.token_type.toLowerCase() : "";
  const expiresInSec = Number(r.expires_in);
  const scope = typeof r.scope === "string" ? parseScopeList(r.scope.split(" ")) : [];
  if (accessToken === "") throw new Error("Token response has no access token");
  if (tokenType !== "bearer") throw new Error("Token type must be bearer");
  if (!Number.isInteger(expiresInSec) || expiresInSec <= 0) {
    throw new Error("expires_in must be a positive integer");
  }
  if (scope.length === 0 || !scope.every((s) => READ_ONLY_SCOPES.has(s))) {
    throw new Error("Token scopes are outside monitor read-only scope");
  }
  if (typeof r.refresh_token === "string" && r.refresh_token !== "") {
    throw new Error("Refresh token is not supported for monitor credentials");
  }
  return { accessToken, expiresInSec, scope };
};
