import * as crypto from "node:crypto";

export const ORIGIN = "https://t3.example.invalid";
const RESOURCE = `${ORIGIN}/mcp`;
const READ = "orchestration:read";

type Json = Record<string, unknown>;

interface PendingCode {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly challenge: string;
  readonly scope: string;
  readonly expiresAtMs: number;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const loopbackSame = (registered: string, presented: string) => {
  const a = new URL(registered);
  const b = new URL(presented);
  return a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search;
};

/**
 * A synthetic stand-in for T3's MCP OAuth endpoints (`apps/server/src/auth/McpOAuth.ts`). The test
 * plays the approving person by calling `authorize`; nothing here is a real server or a real grant.
 */
export class FakeOAuth {
  readonly requests: Array<{ method: string; url: string; body: string }> = [];
  readonly registrations: Array<Json> = [];
  readonly revoked = new Set<string>();
  readonly tokens: Array<string> = [];
  clock = { ms: Date.parse("2026-11-29T10:00:00.000Z") };
  /** What the person picks on the approval page; the server alone decides the token's scope. */
  access: "read-only" | "broader" = "read-only";
  /** Mutations applied to the served metadata, so a test can make the server lie or lack features. */
  protectedMeta: (meta: Json) => Json = (meta) => meta;
  serverMeta: (meta: Json) => Json = (meta) => meta;
  /** What `iss` the redirect carries: the real origin, another one, or none. */
  iss: string | null = ORIGIN;
  tokenBody: (body: Json) => Json = (body) => body;
  registerResponse: (body: Json) => Json = (body) => body;
  failRegistration = false;
  #codes = new Map<string, PendingCode>();

  #protectedResource(): Json {
    return this.protectedMeta({
      resource: RESOURCE,
      authorization_servers: [ORIGIN],
      scopes_supported: [READ, "orchestration:operate"],
      bearer_methods_supported: ["header"],
      resource_name: "T3 Code",
    });
  }

  #authorizationServer(): Json {
    return this.serverMeta({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/oauth/mcp/authorize`,
      token_endpoint: `${ORIGIN}/oauth/mcp/token`,
      registration_endpoint: `${ORIGIN}/oauth/mcp/register`,
      revocation_endpoint: `${ORIGIN}/oauth/mcp/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [READ, "orchestration:operate"],
      authorization_response_iss_parameter_supported: true,
    });
  }

  /** The person approves in the browser; the redirect they are sent to is returned. */
  authorize(authorizationUrl: string, overrides: { state?: string } = {}): string {
    const url = new URL(authorizationUrl);
    const get = (name: string) => url.searchParams.get(name) ?? "";
    if (url.origin !== ORIGIN || url.pathname !== "/oauth/mcp/authorize") {
      throw new Error("authorization URL is not on the issuer");
    }
    const clientId = get("client_id");
    const body = clientId.split(".")[0] ?? "";
    const client = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as {
      r: Array<string>;
    };
    const redirectUri = get("redirect_uri");
    if (!client.r.some((registered) => loopbackSame(registered, redirectUri))) {
      throw new Error("redirect_uri was not registered");
    }
    if (get("response_type") !== "code") throw new Error("response_type");
    if (
      get("code_challenge_method") !== "S256" ||
      !/^[A-Za-z0-9_-]{43}$/u.test(get("code_challenge"))
    ) {
      throw new Error("PKCE S256 is required");
    }
    if (get("resource") !== RESOURCE) throw new Error("resource");
    const code = crypto.randomBytes(32).toString("base64url");
    this.#codes.set(code, {
      clientId,
      redirectUri,
      challenge: get("code_challenge"),
      scope: this.access === "read-only" ? READ : `${READ} orchestration:operate`,
      expiresAtMs: this.clock.ms + 60_000,
    });
    const redirect = new URL(redirectUri);
    redirect.searchParams.set("code", code);
    redirect.searchParams.set("state", overrides.state ?? get("state"));
    if (this.iss !== null) redirect.searchParams.set("iss", this.iss);
    return redirect.toString();
  }

  fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const rawBody = typeof init?.body === "string" ? init.body : "";
    this.requests.push({ method, url: url.toString(), body: rawBody });
    if (url.origin !== ORIGIN) return new Response("wrong origin", { status: 404 });
    switch (`${method} ${url.pathname}`) {
      case "GET /.well-known/oauth-protected-resource/mcp":
        return json(200, this.#protectedResource());
      case "GET /.well-known/oauth-authorization-server":
        return json(200, this.#authorizationServer());
      case "POST /oauth/mcp/register": {
        if (this.failRegistration) {
          return json(400, { error: "invalid_client_metadata", error_description: "no" });
        }
        const meta = JSON.parse(rawBody) as Json;
        this.registrations.push(meta);
        const redirectUris = meta.redirect_uris as Array<string>;
        const name = String(meta.client_name ?? "MCP client");
        const clientId = `${Buffer.from(JSON.stringify({ v: 1, n: name, r: redirectUris })).toString("base64url")}.sig`;
        return json(
          201,
          this.registerResponse({
            client_id: clientId,
            client_name: name,
            redirect_uris: redirectUris,
            grant_types: ["authorization_code"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
          }),
        );
      }
      case "POST /oauth/mcp/token": {
        const form = new URLSearchParams(rawBody);
        const code = form.get("code") ?? "";
        const pending = this.#codes.get(code);
        // A presented code is spent even when a later check fails.
        this.#codes.delete(code);
        const verifier = form.get("code_verifier") ?? "";
        const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
        if (
          form.get("grant_type") !== "authorization_code" ||
          pending === undefined ||
          pending.expiresAtMs <= this.clock.ms ||
          pending.clientId !== form.get("client_id") ||
          pending.redirectUri !== form.get("redirect_uri") ||
          form.get("resource") !== RESOURCE ||
          challenge !== pending.challenge
        ) {
          return json(400, { error: "invalid_grant", error_description: "invalid or expired" });
        }
        const token = `synthetic-token-${crypto.randomBytes(12).toString("hex")}`;
        this.tokens.push(token);
        return json(
          200,
          this.tokenBody({
            access_token: token,
            token_type: "Bearer",
            expires_in: 30 * 86_400,
            scope: pending.scope,
          }),
        );
      }
      case "POST /oauth/mcp/revoke": {
        const token = new URLSearchParams(rawBody).get("token");
        if (token !== null) this.revoked.add(token);
        return new Response(null, { status: 200 });
      }
      default:
        return new Response("not found", { status: 404 });
    }
  };
}
