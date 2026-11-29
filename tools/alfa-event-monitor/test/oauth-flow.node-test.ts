import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { runAuthCli } from "../src/auth-cli.ts";
import { readCredential } from "../src/credential-store.ts";
import {
  discover,
  OAuthFlowError,
  parseAuthorizationCallback,
  runLogin,
  startCallbackListener,
} from "../src/oauth-flow.ts";
import { realOps } from "../src/private-file.ts";
import { FakeOAuth, ORIGIN } from "./fake-oauth.ts";

const MCP = `${ORIGIN}/mcp`;

const made: Array<string> = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-oauth-"));
  made.push(dir);
  return dir;
};

/** The browser: the test, standing in for the person, follows the redirect to the loopback listener. */
const browse = async (redirect: string) => (await fetch(redirect)).status;

const loginDeps = (fake: FakeOAuth, onUrl: (url: string) => void, timeoutMs = 5_000) => ({
  fetch: fake.fetch,
  timeoutMs: 2_000,
  now: () => new Date(fake.clock.ms),
  callbackTimeoutMs: timeoutMs,
  announce: onUrl,
});

const rejectsWith = async (promise: Promise<unknown>, code: string) => {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof OAuthFlowError, `expected OAuthFlowError, got ${String(error)}`);
    assert.equal(error.code, code);
    return true;
  });
};

describe("discovery", () => {
  it("reads only the two public metadata documents and requires PKCE S256, iss and the read scope", async () => {
    const fake = new FakeOAuth();
    const found = await discover(MCP, { fetch: fake.fetch, timeoutMs: 1_000 });
    assert.equal(found.issuer, ORIGIN);
    assert.equal(found.resource, MCP);
    assert.deepEqual(
      fake.requests.map((request) => `${request.method} ${new URL(request.url).pathname}`),
      [
        "GET /.well-known/oauth-protected-resource/mcp",
        "GET /.well-known/oauth-authorization-server",
      ],
    );
  });

  const refusals: Array<[string, (fake: FakeOAuth) => void, string]> = [
    [
      "another issuer",
      (f) => (f.serverMeta = (m) => ({ ...m, issuer: "https://evil.example.invalid" })),
      "issuer_mismatch",
    ],
    [
      "a resource that is not this MCP endpoint",
      (f) => (f.protectedMeta = (m) => ({ ...m, resource: "https://evil.example.invalid/mcp" })),
      "protected_resource_mismatch",
    ],
    [
      "an authorization server on another origin",
      (f) =>
        (f.protectedMeta = (m) => ({
          ...m,
          authorization_servers: ["https://evil.example.invalid"],
        })),
      "authorization_server_not_the_issuer_origin",
    ],
    [
      "a token endpoint on another origin",
      (f) =>
        (f.serverMeta = (m) => ({ ...m, token_endpoint: "https://evil.example.invalid/token" })),
      "endpoint_not_on_issuer_origin",
    ],
    [
      "a plain-http endpoint on a public host",
      (f) =>
        (f.serverMeta = (m) => ({
          ...m,
          token_endpoint: "http://t3.example.invalid/oauth/mcp/token",
        })),
      "endpoint_not_on_issuer_origin",
    ],
    [
      "no PKCE S256",
      (f) => (f.serverMeta = (m) => ({ ...m, code_challenge_methods_supported: ["plain"] })),
      "server_lacks_required_oauth_features",
    ],
    [
      "no iss on the redirect",
      (f) =>
        (f.serverMeta = (m) => ({ ...m, authorization_response_iss_parameter_supported: false })),
      "server_does_not_return_iss",
    ],
    [
      "no read-only scope on offer",
      (f) => (f.protectedMeta = (m) => ({ ...m, scopes_supported: ["orchestration:operate"] })),
      "read_only_scope_not_offered",
    ],
    [
      "no registration endpoint",
      (f) =>
        (f.serverMeta = (m) => {
          const { registration_endpoint: _omitted, ...rest } = m;
          return rest;
        }),
      "endpoint_missing",
    ],
  ];
  for (const [name, mutate, code] of refusals) {
    it(`refuses ${name}`, async () => {
      const fake = new FakeOAuth();
      mutate(fake);
      await rejectsWith(discover(MCP, { fetch: fake.fetch, timeoutMs: 1_000 }), code);
    });
  }

  it("refuses an MCP URL that is not origin/mcp, or is plain http on a public host", async () => {
    const fake = new FakeOAuth();
    const io = { fetch: fake.fetch, timeoutMs: 1_000 };
    await rejectsWith(discover(`${ORIGIN}/prefix/mcp`, io), "mcp_url_must_be_origin_slash_mcp");
    await rejectsWith(discover("http://t3.example.invalid/mcp", io), "mcp_url_invalid");
    assert.equal(fake.requests.length, 0);
  });
});

describe("authorization callback", () => {
  const expected = { state: "s".repeat(43), issuer: ORIGIN };
  const callback = (query: string) => parseAuthorizationCallback(`/callback?${query}`, expected);

  it("accepts exactly one code with the right state and issuer", () => {
    assert.deepEqual(
      callback(`code=abc&state=${expected.state}&iss=${encodeURIComponent(ORIGIN)}`),
      {
        ok: true,
        code: "abc",
      },
    );
  });

  it("checks state and issuer before it believes a denial or a code", () => {
    const iss = encodeURIComponent(ORIGIN);
    assert.equal(callback(`code=abc&state=wrong&iss=${iss}`).ok, false);
    assert.deepEqual(callback(`error=access_denied&state=wrong&iss=${iss}`), {
      ok: false,
      reason: "callback_state_mismatch",
      terminal: false,
    });
    assert.deepEqual(callback(`code=abc&state=${expected.state}`), {
      ok: false,
      reason: "callback_issuer_mismatch",
      terminal: false,
    });
    assert.deepEqual(
      callback(`code=abc&state=${expected.state}&iss=https%3A%2F%2Fevil.example.invalid`),
      {
        ok: false,
        reason: "callback_issuer_mismatch",
        terminal: false,
      },
    );
  });

  it("treats a verified denial as terminal and keeps only a known error token", () => {
    const iss = encodeURIComponent(ORIGIN);
    assert.deepEqual(callback(`error=access_denied&state=${expected.state}&iss=${iss}`), {
      ok: false,
      reason: "authorization_access_denied",
      terminal: true,
    });
    assert.deepEqual(callback(`error=%3Cscript%3E&state=${expected.state}&iss=${iss}`), {
      ok: false,
      reason: "authorization_authorization_error",
      terminal: true,
    });
  });

  it("refuses repeated parameters, a missing, oversized or spaced code, and another path", () => {
    const base = `state=${expected.state}&iss=${encodeURIComponent(ORIGIN)}`;
    for (const bad of [
      `code=a&code=b&${base}`,
      base,
      `code=&${base}`,
      `code=${"a".repeat(2_049)}&${base}`,
      `code=a%20b&${base}`,
    ]) {
      assert.equal(callback(bad).ok, false, bad);
    }
    assert.equal(parseAuthorizationCallback(`/other?code=a&${base}`, expected).ok, false);
  });
});

describe("login", () => {
  it("registers a loopback client, completes PKCE, and returns a read-only token", async () => {
    const fake = new FakeOAuth();
    const result = await runLogin(
      MCP,
      loginDeps(fake, (url) => {
        void browse(fake.authorize(url));
      }),
    );
    assert.equal(result.resource, MCP);
    assert.equal(fake.tokens[0], result.accessToken);
    assert.equal(result.expiresAt, new Date(fake.clock.ms + 30 * 86_400_000).toISOString());

    const registration = fake.registrations[0]!;
    assert.deepEqual(Object.keys(registration).sort(), [
      "client_name",
      "redirect_uris",
      "token_endpoint_auth_method",
    ]);
    assert.equal("software_id" in registration, false);
    const [redirect] = registration.redirect_uris as Array<string>;
    assert.match(redirect!, /^http:\/\/127\.0\.0\.1:\d+\/callback$/u);
    const exchange = new URLSearchParams(
      fake.requests.find((request) => request.url.endsWith("/token"))!.body,
    );
    assert.equal(exchange.get("grant_type"), "authorization_code");
    assert.equal(exchange.get("resource"), MCP);
    assert.match(exchange.get("code_verifier")!, /^[A-Za-z0-9\-._~]{43,128}$/u);
    assert.equal(fake.revoked.size, 0);
  });

  it("closes its listener when it is done", async () => {
    const fake = new FakeOAuth();
    let port = 0;
    await runLogin(
      MCP,
      loginDeps(fake, (url) => {
        const redirect = fake.authorize(url);
        port = Number(new URL(redirect).port);
        void browse(redirect);
      }),
    );
    await assert.rejects(
      new Promise((resolve, reject) => {
        const socket = net.connect(port, "127.0.0.1", () => resolve(undefined));
        socket.once("error", reject);
      }),
    );
  });

  it("ignores a forged redirect and still completes with the real one", async () => {
    const fake = new FakeOAuth();
    const result = await runLogin(
      MCP,
      loginDeps(fake, (url) => {
        const real = fake.authorize(url);
        void (async () => {
          assert.equal(await browse(fake.authorize(url, { state: "forged-state" })), 400);
          assert.equal(await browse(real), 200);
        })();
      }),
    );
    assert.ok(result.accessToken.startsWith("synthetic-token-"));
  });

  it("stops on a redirect with no or another issuer", async () => {
    for (const iss of [null, "https://evil.example.invalid"]) {
      const fake = new FakeOAuth();
      fake.iss = iss;
      await rejectsWith(
        runLogin(
          MCP,
          loginDeps(
            fake,
            (url) => {
              void browse(fake.authorize(url));
            },
            400,
          ),
        ),
        "callback_timeout",
      );
      assert.equal(fake.tokens.length, 0);
    }
  });

  it("reports a denial by the person without a token", async () => {
    const fake = new FakeOAuth();
    await rejectsWith(
      runLogin(
        MCP,
        loginDeps(fake, (url) => {
          const redirect = new URL(fake.authorize(url));
          redirect.searchParams.delete("code");
          redirect.searchParams.set("error", "access_denied");
          void browse(redirect.toString());
        }),
      ),
      "authorization_access_denied",
    );
    assert.equal(fake.tokens.length, 0);
  });

  it("times out when nobody approves, and writes nothing", async () => {
    const fake = new FakeOAuth();
    await rejectsWith(
      runLogin(
        MCP,
        loginDeps(fake, () => undefined, 150),
      ),
      "callback_timeout",
    );
    assert.equal(fake.tokens.length, 0);
  });

  it("refuses a broader grant, ends that session at the server, and keeps nothing", async () => {
    const fake = new FakeOAuth();
    fake.access = "broader";
    await rejectsWith(
      runLogin(
        MCP,
        loginDeps(fake, (url) => {
          void browse(fake.authorize(url));
        }),
      ),
      "token_scope_not_read_only_revoked",
    );
    assert.equal(fake.tokens.length, 1);
    assert.ok(fake.revoked.has(fake.tokens[0]!));
  });

  it("refuses a token carrying a refresh token, or a registration that changed the redirect", async () => {
    const refresh = new FakeOAuth();
    refresh.tokenBody = (body) => ({ ...body, refresh_token: "r" });
    await rejectsWith(
      runLogin(
        MCP,
        loginDeps(refresh, (url) => {
          void browse(refresh.authorize(url));
        }),
      ),
      "token_scope_not_read_only_revoked",
    );
    const changed = new FakeOAuth();
    changed.registerResponse = (body) => ({
      ...body,
      redirect_uris: ["https://evil.example.invalid/cb"],
    });
    await rejectsWith(
      runLogin(
        MCP,
        loginDeps(changed, () => undefined),
      ),
      "registration_redirect_mismatch",
    );
  });

  it("does not put the code or token in any error it raises", async () => {
    const fake = new FakeOAuth();
    fake.access = "broader";
    let seen = "";
    try {
      await runLogin(
        MCP,
        loginDeps(fake, (url) => {
          void browse(fake.authorize(url));
        }),
      );
    } catch (error) {
      seen = `${String(error)} ${JSON.stringify(error)}`;
    }
    assert.ok(fake.tokens[0] !== undefined && seen !== "");
    assert.equal(seen.includes(fake.tokens[0]), false);
  });
});

describe("callback listener", () => {
  it("answers a wrong Host header or method with 400 and does not resolve", async () => {
    const listener = await startCallbackListener({ timeoutMs: 400 });
    const waiting = listener.waitForCode({ state: "a".repeat(43), issuer: ORIGIN });
    const port = Number(new URL(listener.redirectUri).port);
    const send = (options: http.RequestOptions) =>
      new Promise<number>((resolve, reject) => {
        const request = http.request({ host: "127.0.0.1", port, ...options }, (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        });
        request.once("error", reject);
        request.end();
      });
    const query = `/callback?code=x&state=${"a".repeat(43)}&iss=${encodeURIComponent(ORIGIN)}`;
    assert.equal(
      await send({ path: query, headers: { host: `evil.example.invalid:${port}` } }),
      400,
    );
    assert.equal(await send({ path: query, method: "POST" }), 400);
    await rejectsWith(waiting, "callback_timeout");
    await listener.close();
  });

  it("binds to loopback only", async () => {
    const listener = await startCallbackListener({ timeoutMs: 100 });
    assert.match(listener.redirectUri, /^http:\/\/127\.0\.0\.1:\d+\/callback$/u);
    await listener.close();
  });
});

describe("auth CLI (synthetic server, stored credential)", () => {
  /** Runs the CLI; the URL it prints to stderr is what the person would open, so the test opens it. */
  const run = async (
    fake: FakeOAuth,
    args: Array<string>,
    home: string,
    approve: (url: string) => void = () => undefined,
  ) => {
    let out = "";
    let err = "";
    const code = await runAuthCli(
      args,
      { ALFA_EVENT_MONITOR_HOME: home },
      {
        out: (text) => (out += text),
        err: (text) => {
          err += text;
          const url = new RegExp(`${ORIGIN}/oauth/mcp/authorize[?][^\\s]+`, "u").exec(text)?.[0];
          if (url !== undefined) approve(url);
        },
      },
      {
        fetch: fake.fetch,
        now: () => new Date(fake.clock.ms),
        ops: realOps,
        callbackTimeoutMs: 3_000,
      },
    );
    return { code, out, err };
  };

  it("logs in, stores a user-only credential, never prints the token, then logs out and revokes", async () => {
    const fake = new FakeOAuth();
    const home = scratch();
    const file = path.join(home, "credential.json");
    const login = await run(fake, ["login", "--mcp-url", MCP], home, (url) => {
      void browse(fake.authorize(url));
    });
    assert.equal(login.code, 0, login.out);
    const token = fake.tokens[0]!;
    assert.equal((login.out + login.err).includes(token), false);
    assert.equal(fs.readFileSync(file, "utf8").includes(token), true);
    assert.equal(
      readCredential(file, { resource: MCP, now: new Date(fake.clock.ms) }).accessToken,
      token,
    );

    const status = await run(fake, ["status", "--mcp-url", MCP], home);
    assert.equal(status.code, 0);
    assert.deepEqual(
      { state: JSON.parse(status.out).state, daysLeft: JSON.parse(status.out).daysLeft },
      { state: "usable", daysLeft: 30 },
    );
    assert.equal(status.out.includes(token), false);

    const logout = await run(fake, ["logout", "--mcp-url", MCP], home);
    assert.equal(JSON.parse(logout.out).revokedAtServer, true);
    assert.ok(fake.revoked.has(token));
    assert.equal(fs.existsSync(file), false);
  });

  it("stores nothing and exits 2 with a code when the person approves more than read-only", async () => {
    const fake = new FakeOAuth();
    fake.access = "broader";
    const home = scratch();
    const login = await run(fake, ["login", "--mcp-url", MCP], home, (url) => {
      void browse(fake.authorize(url));
    });
    assert.equal(login.code, 2);
    assert.equal(JSON.parse(login.out).code, "token_scope_not_read_only_revoked");
    assert.equal(fs.existsSync(path.join(home, "credential.json")), false);
    assert.equal(login.out.includes(fake.tokens[0]!), false);
  });

  it("discover registers nothing and opens no listener", async () => {
    const fake = new FakeOAuth();
    const result = await run(fake, ["discover", "--mcp-url", MCP], scratch());
    assert.equal(result.code, 0);
    assert.equal(fake.registrations.length, 0);
    assert.ok(fake.requests.every((request) => request.method === "GET"));
    assert.equal(result.err, "");
  });

  it("rejects a missing URL and a bad timeout as usage errors", async () => {
    const fake = new FakeOAuth();
    assert.equal((await run(fake, ["login"], scratch())).code, 1);
    assert.equal(
      (await run(fake, ["login", "--mcp-url", MCP, "--timeout-sec", "1"], scratch())).code,
      1,
    );
    assert.equal(fake.requests.length, 0);
  });
});
