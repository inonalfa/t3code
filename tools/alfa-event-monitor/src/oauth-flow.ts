import * as crypto from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";

import { readCapped } from "./client.ts";
import { assertSafeMcpUrl } from "./config.ts";
import {
  buildMcpAuthorizationUrl,
  createPkce,
  diagnoseTokenResponse,
  READ_ONLY_SCOPE,
} from "./oauth.ts";

/**
 * T3's MCP sign-in as the server implements it (`apps/server/src/auth/McpOAuth.ts`): discovery by
 * well-known metadata, stateless dynamic registration, authorization code + PKCE S256, an `iss`
 * parameter on the redirect, and a bearer token whose scope the person chose on the approval page.
 *
 * Nothing here approves anything. The person opens the printed URL and approves in T3 Code; this
 * module only waits for the redirect, checks it, and exchanges the code.
 */

export type LoginStage = "discovery" | "registration" | "callback" | "exchange";

/**
 * `diagnostics` holds only fixed labels, booleans, counts and HTTP status numbers chosen by this
 * module: never a response body, token, code, state, client id, URL or arbitrary server string.
 */
export type Diagnostics = Readonly<Record<string, unknown>>;

export class OAuthFlowError extends Error {
  readonly code: string;
  stage: LoginStage | undefined;
  readonly diagnostics: Diagnostics | undefined;
  constructor(code: string, diagnostics?: Diagnostics) {
    super(code);
    this.name = "OAuthFlowError";
    this.code = code;
    this.stage = undefined;
    this.diagnostics = diagnostics;
  }
}

const fail = (code: string, diagnostics?: Diagnostics): never => {
  throw new OAuthFlowError(code, diagnostics);
};

/** Tags an error with the step that raised it, so "it failed" always says where. */
const inStage = async <T>(stage: LoginStage, run: () => Promise<T>): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    if (error instanceof OAuthFlowError) error.stage ??= stage;
    throw error;
  }
};

/** The standard OAuth error names a token endpoint may return; anything else is reported as "other". */
const OAUTH_ERRORS = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "invalid_target",
  "server_error",
]);

const CLIENT_NAME = "ALFA event monitor (read-only)";
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_CLIENT_ID_LENGTH = 10_240;
const MAX_CODE_LENGTH = 2_048;
const MAX_INVALID_CALLBACKS = 10;
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const DENIAL_CODES = new Set([
  "access_denied",
  "invalid_request",
  "invalid_target",
  "server_error",
]);

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export interface Discovery {
  readonly issuer: string;
  readonly resource: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint: string;
  /** Older servers do not serve one; the monitor then cannot end a session it refuses. */
  readonly revocationEndpoint: string | null;
}

interface Http {
  readonly fetch: typeof fetch;
  readonly timeoutMs: number;
}

const safeEndpoint = (value: unknown, origin: string): string => {
  if (typeof value !== "string") return fail("endpoint_missing");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return fail("endpoint_invalid");
  }
  const secure =
    url.protocol === "https:" || (url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname));
  if (!secure || url.origin !== origin || url.username !== "" || url.password !== "") {
    return fail("endpoint_not_on_issuer_origin");
  }
  return url.toString();
};

/** No redirects, a time limit and a size cap on every call; none of them carries a credential. */
const request = async (url: string, init: RequestInit, io: Http): Promise<Response> => {
  try {
    return await io.fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(io.timeoutMs),
    });
  } catch {
    return fail("server_unreachable");
  }
};

const readJson = async (response: Response): Promise<unknown> => {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > MAX_JSON_BYTES) return fail("response_too_large");
  let text: string;
  try {
    text = await readCapped(response);
  } catch {
    return fail("response_too_large");
  }
  if (text.length > MAX_JSON_BYTES) return fail("response_too_large");
  try {
    return JSON.parse(text);
  } catch {
    return fail("response_not_json");
  }
};

const includes = (value: unknown, expected: string) =>
  Array.isArray(value) && value.includes(expected);

/**
 * Reads the two unauthenticated metadata documents and refuses anything the monitor cannot rely on:
 * another issuer or origin, no PKCE S256, no `iss` on the redirect, no read-only scope on offer.
 */
export const discover = async (mcpUrl: string, io: Http): Promise<Discovery> => {
  let url: URL;
  try {
    url = assertSafeMcpUrl(mcpUrl);
  } catch {
    return fail("mcp_url_invalid");
  }
  if (url.pathname !== "/mcp" || url.search !== "" || url.hash !== "") {
    return fail("mcp_url_must_be_origin_slash_mcp");
  }
  const origin = url.origin;
  const resource = `${origin}/mcp`;

  const protectedResponse = await request(
    `${origin}/.well-known/oauth-protected-resource/mcp`,
    { method: "GET", headers: { accept: "application/json" } },
    io,
  );
  if (protectedResponse.status !== 200) return fail("protected_resource_unavailable");
  const protectedMeta = await readJson(protectedResponse);
  if (!isObject(protectedMeta) || protectedMeta.resource !== resource) {
    return fail("protected_resource_mismatch");
  }
  if (!includes(protectedMeta.authorization_servers, origin)) {
    return fail("authorization_server_not_the_issuer_origin");
  }
  if (!includes(protectedMeta.scopes_supported, READ_ONLY_SCOPE)) {
    return fail("read_only_scope_not_offered");
  }

  const serverResponse = await request(
    `${origin}/.well-known/oauth-authorization-server`,
    { method: "GET", headers: { accept: "application/json" } },
    io,
  );
  if (serverResponse.status !== 200) return fail("authorization_server_unavailable");
  const meta = await readJson(serverResponse);
  if (!isObject(meta) || meta.issuer !== origin) return fail("issuer_mismatch");
  if (
    !includes(meta.code_challenge_methods_supported, "S256") ||
    !includes(meta.response_types_supported, "code") ||
    !includes(meta.grant_types_supported, "authorization_code") ||
    !includes(meta.token_endpoint_auth_methods_supported, "none")
  ) {
    return fail("server_lacks_required_oauth_features");
  }
  // Without `iss` on the redirect the issuer of a response cannot be checked.
  if (meta.authorization_response_iss_parameter_supported !== true) {
    return fail("server_does_not_return_iss");
  }
  return {
    issuer: origin,
    resource,
    authorizationEndpoint: safeEndpoint(meta.authorization_endpoint, origin),
    tokenEndpoint: safeEndpoint(meta.token_endpoint, origin),
    registrationEndpoint: safeEndpoint(meta.registration_endpoint, origin),
    revocationEndpoint:
      meta.revocation_endpoint === undefined
        ? null
        : safeEndpoint(meta.revocation_endpoint, origin),
  };
};

/**
 * Registers this client for one loopback redirect. `software_id` is never sent: the server reserves
 * it for linking another T3 environment.
 */
export const registerClient = async (
  discovery: Discovery,
  redirectUri: string,
  io: Http,
): Promise<string> => {
  const response = await request(
    discovery.registrationEndpoint,
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({
        client_name: CLIENT_NAME,
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
    },
    io,
  );
  if (response.status !== 201 && response.status !== 200) return fail("registration_refused");
  const body = await readJson(response);
  if (!isObject(body)) return fail("registration_malformed");
  const clientId = body.client_id;
  if (typeof clientId !== "string" || clientId === "" || clientId.length > MAX_CLIENT_ID_LENGTH) {
    return fail("registration_malformed");
  }
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length !== 1 || uris[0] !== redirectUri) {
    return fail("registration_redirect_mismatch");
  }
  if (body.token_endpoint_auth_method !== "none") return fail("registration_auth_method_mismatch");
  return clientId;
};

const sameSecret = (left: string, right: string) => {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

export type CallbackResult =
  | { readonly ok: true; readonly code: string }
  | { readonly ok: false; readonly reason: string; readonly terminal: boolean };

/**
 * Checks a redirect from the server. State and issuer are verified before anything else is read, so
 * a forged "denied" or "code" from another local process cannot end or steer the login.
 */
export const parseAuthorizationCallback = (
  rawUrl: string,
  expected: { readonly state: string; readonly issuer: string },
): CallbackResult => {
  let url: URL;
  try {
    url = new URL(rawUrl, "http://127.0.0.1");
  } catch {
    return { ok: false, reason: "callback_malformed", terminal: false };
  }
  if (url.pathname !== "/callback")
    return { ok: false, reason: "callback_wrong_path", terminal: false };
  const once = (name: string): string | undefined | null => {
    const all = url.searchParams.getAll(name);
    return all.length === 0 ? undefined : all.length === 1 ? all[0]! : null;
  };
  const state = once("state");
  const issuer = once("iss");
  const error = once("error");
  const code = once("code");
  if (typeof state !== "string" || !sameSecret(state, expected.state)) {
    return { ok: false, reason: "callback_state_mismatch", terminal: false };
  }
  if (typeof issuer !== "string" || issuer !== expected.issuer) {
    return { ok: false, reason: "callback_issuer_mismatch", terminal: false };
  }
  if (error !== undefined) {
    const reason =
      typeof error === "string" && DENIAL_CODES.has(error) ? error : "authorization_error";
    return { ok: false, reason: `authorization_${reason}`, terminal: true };
  }
  if (
    typeof code !== "string" ||
    code === "" ||
    code.length > MAX_CODE_LENGTH ||
    /\s/u.test(code)
  ) {
    return { ok: false, reason: "callback_code_invalid", terminal: false };
  }
  return { ok: true, code };
};

export interface CallbackListener {
  readonly redirectUri: string;
  /** Resolves with the authorization code; rejects on denial, timeout, or too many bad callbacks. */
  readonly waitForCode: (expected: { state: string; issuer: string }) => Promise<string>;
  readonly close: () => Promise<void>;
}

const PAGE = (message: string) =>
  `<!doctype html><meta charset="utf-8"><title>ALFA monitor</title><p>${message}</p>`;

/**
 * One single-use listener on 127.0.0.1 only, on an ephemeral port, started by an explicit login and
 * closed as soon as it has an answer or times out. It accepts GET /callback from a Host header it
 * issued (a defence against DNS rebinding), and reflects nothing it receives.
 */
export const startCallbackListener = async (options: {
  readonly timeoutMs: number;
}): Promise<CallbackListener> => {
  let invalid = 0;
  let expected: { state: string; issuer: string } | undefined;
  let settle:
    | { resolve: (code: string) => void; reject: (error: OAuthFlowError) => void }
    | undefined;
  let early: { ok: true; code: string } | { ok: false; error: OAuthFlowError } | undefined;

  const finish = (outcome: NonNullable<typeof early>) => {
    if (settle === undefined) {
      early ??= outcome;
    } else if (outcome.ok) {
      settle.resolve(outcome.code);
    } else {
      settle.reject(outcome.error);
    }
  };

  const server = http.createServer((req, res) => {
    const reply = (status: number, message: string) => {
      res.writeHead(status, {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'",
      });
      res.end(PAGE(message));
    };
    const address = server.address() as AddressInfo;
    const hostOk = req.headers.host === `127.0.0.1:${address.port}`;
    if (req.method !== "GET" || !hostOk || expected === undefined) {
      reply(400, "Not accepted.");
      return;
    }
    const result = parseAuthorizationCallback(req.url ?? "", expected);
    if (result.ok) {
      reply(200, "Done. You can close this tab and return to the terminal.");
      finish({ ok: true, code: result.code });
      return;
    }
    reply(400, "This request was not accepted.");
    invalid += 1;
    if (result.terminal) finish({ ok: false, error: new OAuthFlowError(result.reason) });
    else if (invalid >= MAX_INVALID_CALLBACKS) {
      finish({ ok: false, error: new OAuthFlowError("too_many_invalid_callbacks") });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  let timer: NodeJS.Timeout | undefined;

  return {
    redirectUri: `http://127.0.0.1:${port}/callback`,
    waitForCode: (given) => {
      expected = given;
      return new Promise<string>((resolve, reject) => {
        settle = { resolve, reject };
        timer = setTimeout(() => reject(new OAuthFlowError("callback_timeout")), options.timeoutMs);
        if (early !== undefined) {
          if (early.ok) resolve(early.code);
          else reject(early.error);
        }
      }).finally(() => clearTimeout(timer));
    },
    close: () =>
      new Promise<void>((resolve) => {
        clearTimeout(timer);
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
};

export interface IssuedToken {
  readonly accessToken: string;
  readonly expiresAt: string;
}

/**
 * Exchanges the code. A token whose scope is anything but exactly `orchestration:read` is refused
 * and, when the server offers revocation, ended on the spot so no broader session is left behind.
 */
export const exchangeCode = async (
  input: {
    readonly discovery: Discovery;
    readonly clientId: string;
    readonly redirectUri: string;
    readonly code: string;
    readonly verifier: string;
    readonly now: () => Date;
  },
  io: Http,
): Promise<IssuedToken> => {
  const response = await request(
    input.discovery.tokenEndpoint,
    {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: input.code,
        redirect_uri: input.redirectUri,
        client_id: input.clientId,
        code_verifier: input.verifier,
        resource: input.discovery.resource,
      }).toString(),
    },
    io,
  );
  if (response.status !== 200) {
    // Only a standard error name is kept; the body can say more than this tool should repeat.
    let oauthError = "absent";
    try {
      const body = await readJson(response);
      if (isObject(body) && typeof body.error === "string") {
        oauthError = OAUTH_ERRORS.has(body.error) ? body.error : "other";
      }
    } catch {
      oauthError = "unreadable_body";
    }
    return fail(
      oauthError === "invalid_grant" ? "token_exchange_invalid_grant" : "token_exchange_refused",
      {
        httpStatus: response.status,
        oauthError,
      },
    );
  }
  const body = await readJson(response);
  const diagnosis = diagnoseTokenResponse(body);
  if (diagnosis.accepted) {
    const raw = body as { access_token: string; expires_in: number };
    return {
      accessToken: raw.access_token.trim(),
      expiresAt: new Date(input.now().getTime() + raw.expires_in * 1000).toISOString(),
    };
  }
  // The server issued a session this tool will not keep, whatever the reason: end it if possible.
  const issued = isObject(body) && typeof body.access_token === "string" ? body.access_token : "";
  const revocation =
    issued === ""
      ? "no_token_to_revoke"
      : input.discovery.revocationEndpoint === null
        ? "server_offers_no_revocation"
        : (await revokeToken(input.discovery.revocationEndpoint, issued, io))
          ? "revoked"
          : "revocation_failed";
  return fail(diagnosis.reasons[0] ?? "token_rejected", {
    reasons: diagnosis.reasons,
    fields: diagnosis.fields,
    unexpectedFieldCount: diagnosis.unexpectedFieldCount,
    scope: diagnosis.scope,
    revocation,
  });
};

/** RFC 7009. Best effort: the answer is the same whether or not the token was known. */
export const revokeToken = async (endpoint: string, token: string, io: Http): Promise<boolean> => {
  try {
    const response = await request(
      endpoint,
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token, token_type_hint: "access_token" }).toString(),
      },
      io,
    );
    return response.status === 200;
  } catch {
    return false;
  }
};

export interface LoginDeps extends Http {
  readonly now: () => Date;
  /** Shows the owner where to approve. Never opens a browser or approves anything itself. */
  readonly announce: (authorizationUrl: string) => void;
  readonly callbackTimeoutMs: number;
}

export interface LoginResult extends IssuedToken {
  readonly issuer: string;
  readonly resource: string;
  /** For ending a token this one replaces. Null when the server offers none. */
  readonly revocationEndpoint: string | null;
}

export const runLogin = async (mcpUrl: string, deps: LoginDeps): Promise<LoginResult> => {
  const discovery = await inStage("discovery", () => discover(mcpUrl, deps));
  const listener = await startCallbackListener({ timeoutMs: deps.callbackTimeoutMs });
  try {
    const clientId = await inStage("registration", () =>
      registerClient(discovery, listener.redirectUri, deps),
    );
    const pkce = createPkce();
    const state = crypto.randomBytes(32).toString("base64url");
    // Armed before the URL is shown, so a redirect can never arrive at a listener that is not ready.
    const waiting = listener.waitForCode({ state, issuer: discovery.issuer });
    waiting.catch(() => undefined);
    deps.announce(
      buildMcpAuthorizationUrl({
        issuerUrl: discovery.issuer,
        clientId,
        redirectUri: listener.redirectUri,
        state,
        codeChallenge: pkce.challenge,
        authorizationEndpoint: discovery.authorizationEndpoint,
      }),
    );
    const code = await inStage("callback", () => waiting);
    const token = await inStage("exchange", () =>
      exchangeCode(
        {
          discovery,
          clientId,
          redirectUri: listener.redirectUri,
          code,
          verifier: pkce.verifier,
          now: deps.now,
        },
        deps,
      ),
    );
    return {
      ...token,
      issuer: discovery.issuer,
      resource: discovery.resource,
      revocationEndpoint: discovery.revocationEndpoint,
    };
  } finally {
    await listener.close();
  }
};
