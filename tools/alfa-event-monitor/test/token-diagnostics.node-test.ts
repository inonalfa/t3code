import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { APPROVAL_STEPS, runAuthCli } from "../src/auth-cli.ts";
import {
  diagnoseTokenResponse,
  parseReadonlyTokenResponse,
  TokenRejectedError,
} from "../src/oauth.ts";
import { OAuthFlowError, runLogin } from "../src/oauth-flow.ts";
import { realOps } from "../src/private-file.ts";
import { FakeOAuth, ORIGIN } from "./fake-oauth.ts";

const MCP = `${ORIGIN}/mcp`;
const TOKEN = "synthetic-diagnostic-token-0123456789";
const good = {
  access_token: TOKEN,
  token_type: "Bearer",
  expires_in: 3600,
  scope: "orchestration:read",
};

const made: Array<string> = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-diag-"));
  made.push(dir);
  return dir;
};

const browse = async (redirect: string) => (await fetch(redirect)).status;

const deps = (fake: FakeOAuth, timeoutMs = 4_000) => ({
  fetch: fake.fetch,
  timeoutMs: 2_000,
  now: () => new Date(fake.clock.ms),
  callbackTimeoutMs: timeoutMs,
  announce: (url: string) => {
    void browse(fake.authorize(url));
  },
});

const loginError = async (fake: FakeOAuth, override?: ReturnType<typeof deps>) => {
  try {
    await runLogin(MCP, override ?? deps(fake));
  } catch (error) {
    assert.ok(error instanceof OAuthFlowError, String(error));
    return error;
  }
  throw new Error("login unexpectedly succeeded");
};

describe("token response diagnosis: every rule names itself", () => {
  const cases: Array<[string, unknown, Array<string>]> = [
    ["a good read-only token", good, []],
    [
      "a missing access_token",
      { ...good, access_token: undefined },
      ["token_access_token_missing"],
    ],
    ["an empty access_token", { ...good, access_token: "  " }, ["token_access_token_missing"]],
    ["a non-string access_token", { ...good, access_token: 5 }, ["token_access_token_missing"]],
    ["a token_type that is not bearer", { ...good, token_type: "mac" }, ["token_type_not_bearer"]],
    ["a missing token_type", { ...good, token_type: undefined }, ["token_type_not_bearer"]],
    ["expires_in of zero", { ...good, expires_in: 0 }, ["token_expires_in_invalid"]],
    ["a negative expires_in", { ...good, expires_in: -5 }, ["token_expires_in_invalid"]],
    ["a fractional expires_in", { ...good, expires_in: 3600.5 }, ["token_expires_in_invalid"]],
    ["a string expires_in", { ...good, expires_in: "3600" }, ["token_expires_in_invalid"]],
    ["a missing scope", { ...good, scope: undefined }, ["token_scope_absent"]],
    ["a non-string scope", { ...good, scope: ["orchestration:read"] }, ["token_scope_absent"]],
    ["an empty scope", { ...good, scope: "" }, ["token_scope_not_exact_read_only"]],
    [
      "read plus operate",
      { ...good, scope: "orchestration:read orchestration:operate" },
      ["token_scope_not_exact_read_only"],
    ],
    ["a refresh token", { ...good, refresh_token: "r" }, ["token_refresh_token_present"]],
    [
      "several problems at once, in a fixed order",
      { access_token: TOKEN, token_type: "mac", expires_in: 0, scope: "x", refresh_token: "r" },
      [
        "token_type_not_bearer",
        "token_expires_in_invalid",
        "token_scope_not_exact_read_only",
        "token_refresh_token_present",
      ],
    ],
  ];
  for (const [name, body, reasons] of cases) {
    it(`reports ${name} as exactly ${JSON.stringify(reasons)}`, () => {
      const diagnosis = diagnoseTokenResponse(body);
      assert.deepEqual(diagnosis.reasons, reasons);
      assert.equal(diagnosis.accepted, reasons.length === 0);
    });
  }

  it("does not blame the scope when the fault is a missing field", () => {
    const diagnosis = diagnoseTokenResponse({ ...good, access_token: undefined });
    assert.equal(diagnosis.reasons.includes("token_scope_not_exact_read_only"), false);
    assert.equal(diagnosis.scope.shape, "read_only");
  });

  it("treats anything that is not an object as one reason, with no field findings", () => {
    for (const body of [null, undefined, "text", 7, [good]]) {
      assert.deepEqual(diagnoseTokenResponse(body).reasons, ["token_response_not_an_object"]);
    }
  });

  it("classifies the granted scope set by fixed label", () => {
    const shape = (scope: string) => diagnoseTokenResponse({ ...good, scope }).scope.shape;
    assert.equal(shape("orchestration:read"), "read_only");
    assert.equal(shape("orchestration:read orchestration:operate"), "read_plus_operate");
    assert.equal(
      shape("orchestration:read orchestration:operate settings:write source-control:write"),
      "broader_than_operate",
    );
    assert.equal(shape("orchestration:operate"), "operate_without_read");
    assert.equal(shape("diagnostics:read"), "no_read_scope");
    assert.equal(shape("orchestration:read custom:thing"), "read_plus_unrecognized");
    assert.equal(shape(""), "none");
  });

  it("names only scopes from the fixed list and counts the rest without echoing them", () => {
    const diagnosis = diagnoseTokenResponse({
      ...good,
      scope: "orchestration:read orchestration:operate SECRET-SCOPE-VALUE another:made-up",
    });
    assert.deepEqual(diagnosis.scope.granted, ["orchestration:operate", "orchestration:read"]);
    assert.equal(diagnosis.scope.unrecognizedCount, 2);
    assert.equal(JSON.stringify(diagnosis).includes("SECRET-SCOPE-VALUE"), false);
    assert.equal(JSON.stringify(diagnosis).includes("made-up"), false);
  });

  it("never carries the token, raw values or unexpected keys' contents", () => {
    const diagnosis = diagnoseTokenResponse({
      ...good,
      scope: "orchestration:read orchestration:operate",
      refresh_token: "SECRET-REFRESH",
      id_token: "SECRET-ID",
      extra_note: "SECRET-NOTE",
    });
    const text = JSON.stringify(diagnosis);
    for (const secret of [TOKEN, "SECRET-REFRESH", "SECRET-ID", "SECRET-NOTE", "Bearer"]) {
      assert.equal(text.includes(secret), false, secret);
    }
    assert.equal(diagnosis.unexpectedFieldCount, 2);
  });

  it("parseReadonlyTokenResponse throws a typed error carrying the same diagnosis", () => {
    assert.throws(
      () => parseReadonlyTokenResponse({ ...good, expires_in: 0 }),
      (error: unknown) =>
        error instanceof TokenRejectedError &&
        error.diagnosis.reasons[0] === "token_expires_in_invalid" &&
        error.message === "token_expires_in_invalid",
    );
    assert.equal(
      parseReadonlyTokenResponse({ ...good, access_token: ` ${TOKEN} ` }).accessToken,
      TOKEN,
    );
  });
});

describe("login failures report where and why, without secrets", () => {
  it("reproduces the observed broad-grant failure: read plus operate is named, revoked, and not stored", async () => {
    const fake = new FakeOAuth();
    fake.access = "broader";
    const error = await loginError(fake);
    assert.equal(error.code, "token_scope_not_exact_read_only");
    assert.equal(error.stage, "exchange");
    const diagnostics = error.diagnostics as Record<string, any>;
    assert.deepEqual(diagnostics.reasons, ["token_scope_not_exact_read_only"]);
    assert.equal(diagnostics.scope.shape, "read_plus_operate");
    assert.deepEqual(diagnostics.scope.granted, ["orchestration:operate", "orchestration:read"]);
    assert.equal(diagnostics.revocation, "revoked");
    assert.ok(fake.revoked.has(fake.tokens[0]!));
  });

  const variants: Array<
    [string, (body: Record<string, unknown>) => Record<string, unknown>, string, string]
  > = [
    [
      "a response without an access_token",
      ({ access_token: _a, ...rest }) => rest,
      "token_access_token_missing",
      "no_token_to_revoke",
    ],
    [
      "a non-bearer token_type",
      (b) => ({ ...b, token_type: "mac" }),
      "token_type_not_bearer",
      "revoked",
    ],
    ["a zero expires_in", (b) => ({ ...b, expires_in: 0 }), "token_expires_in_invalid", "revoked"],
    ["a missing scope", ({ scope: _s, ...rest }) => rest, "token_scope_absent", "revoked"],
    [
      "a refresh token",
      (b) => ({ ...b, refresh_token: "SECRET-REFRESH" }),
      "token_refresh_token_present",
      "revoked",
    ],
  ];
  for (const [name, mutate, code, revocation] of variants) {
    it(`reports ${name} as ${code} with revocation "${revocation}"`, async () => {
      const fake = new FakeOAuth();
      fake.tokenBody = mutate;
      const error = await loginError(fake);
      assert.equal(error.code, code);
      assert.equal((error.diagnostics as Record<string, unknown>).revocation, revocation);
      const text = `${error.code} ${JSON.stringify(error.diagnostics)}`;
      assert.equal(text.includes("SECRET-REFRESH"), false);
      if (fake.tokens[0] !== undefined) assert.equal(text.includes(fake.tokens[0]), false);
    });
  }

  it("says so when the server offers no revocation, so a person knows to check Settings", async () => {
    const fake = new FakeOAuth();
    fake.access = "broader";
    fake.serverMeta = (meta) => {
      const { revocation_endpoint: _omitted, ...rest } = meta;
      return rest;
    };
    const error = await loginError(fake);
    assert.equal(
      (error.diagnostics as Record<string, unknown>).revocation,
      "server_offers_no_revocation",
    );
    assert.equal(fake.revoked.size, 0);
  });

  it("reports a failed revocation honestly instead of claiming success", async () => {
    const fake = new FakeOAuth();
    fake.access = "broader";
    const real = fake.fetch;
    fake.fetch = async (input, init) =>
      new URL(String(input)).pathname === "/oauth/mcp/revoke"
        ? new Response("no", { status: 500 })
        : real(input, init);
    const error = await loginError(fake);
    assert.equal((error.diagnostics as Record<string, unknown>).revocation, "revocation_failed");
  });

  it("keeps only an allowlisted OAuth error name and the HTTP status when the exchange is refused", async () => {
    const fake = new FakeOAuth();
    const real = fake.fetch;
    const answer = (status: number, body: unknown, raw?: string) =>
      (fake.fetch = async (input, init) =>
        new URL(String(input)).pathname === "/oauth/mcp/token"
          ? new Response(raw ?? JSON.stringify(body), {
              status,
              headers: { "content-type": "application/json" },
            })
          : real(input, init));
    answer(400, { error: "invalid_grant", error_description: "SECRET-DESCRIPTION" });
    let error = await loginError(fake);
    assert.equal(error.code, "token_exchange_invalid_grant");
    assert.deepEqual(error.diagnostics, { httpStatus: 400, oauthError: "invalid_grant" });

    answer(400, { error: "SECRET-CUSTOM-ERROR" });
    error = await loginError(fake);
    assert.equal(error.code, "token_exchange_refused");
    assert.deepEqual(error.diagnostics, { httpStatus: 400, oauthError: "other" });

    answer(500, undefined, "<html>SECRET-HTML</html>");
    error = await loginError(fake);
    assert.deepEqual(error.diagnostics, { httpStatus: 500, oauthError: "unreadable_body" });
    for (const text of [JSON.stringify(error.diagnostics)]) {
      assert.equal(text.includes("SECRET"), false);
    }
  });

  it("tags the step that failed", async () => {
    const lacking = new FakeOAuth();
    lacking.serverMeta = (m) => ({ ...m, code_challenge_methods_supported: ["plain"] });
    assert.equal((await loginError(lacking)).stage, "discovery");

    const refused = new FakeOAuth();
    refused.failRegistration = true;
    assert.equal((await loginError(refused)).stage, "registration");

    const silent = new FakeOAuth();
    const quiet = { ...deps(silent, 150), announce: () => undefined };
    const timeout = await loginError(silent, quiet);
    assert.equal(timeout.stage, "callback");
    assert.equal(timeout.code, "callback_timeout");
  });
});

describe("auth CLI failure output and approval instructions", () => {
  const run = async (fake: FakeOAuth, args: Array<string>, approve = true) => {
    let out = "";
    let err = "";
    const home = scratch();
    const code = await runAuthCli(
      args,
      { ALFA_EVENT_MONITOR_HOME: home },
      {
        out: (t) => (out += t),
        err: (t) => {
          err += t;
          const url = new RegExp(`${ORIGIN}/oauth/mcp/authorize[?][^\\s]+`, "u").exec(t)?.[0];
          if (url !== undefined && approve) void browse(fake.authorize(url));
        },
      },
      {
        fetch: fake.fetch,
        now: () => new Date(fake.clock.ms),
        ops: realOps,
        callbackTimeoutMs: approve ? 3_000 : 200,
      },
    );
    return { code, out, err, home };
  };

  it("prints the approval steps, including the explicit Read only click and the safe pairing code", async () => {
    const fake = new FakeOAuth();
    const { err } = await run(fake, ["login", "--mcp-url", MCP]);
    for (const required of [
      'Click the "Read only" option YOURSELF',
      'Check the button says "Approve Read only"',
      "do NOT approve",
      "--scope orchestration:read",
      'switch the level to "Auto"',
    ]) {
      assert.ok(err.includes(required), `missing: ${required}`);
    }
    assert.ok(APPROVAL_STEPS.includes("READ ONLY"));
  });

  it("prints stage, diagnostics and a fixed hint for a broad grant, and nothing secret", async () => {
    const fake = new FakeOAuth();
    fake.access = "broader";
    const { code, out, err, home } = await run(fake, ["login", "--mcp-url", MCP]);
    assert.equal(code, 2);
    const report = JSON.parse(out);
    assert.equal(report.ok, false);
    assert.equal(report.code, "token_scope_not_exact_read_only");
    assert.equal(report.stage, "exchange");
    assert.equal(report.diagnostics.scope.shape, "read_plus_operate");
    assert.equal(report.diagnostics.revocation, "revoked");
    assert.match(report.hint, /Approve Read only/u);
    for (const secret of [fake.tokens[0]!, "code_verifier", "client_id", "state="]) {
      assert.equal(`${out}`.includes(secret), false, secret);
    }
    assert.equal(out.includes("t3.example.invalid/oauth"), false, "no URL appears in the result");
    assert.equal(err.includes(fake.tokens[0]!), false);
    assert.equal(fs.existsSync(path.join(home, "credential.json")), false);
  });

  it("explains a refused approval page: no redirect, a timeout, and what that means", async () => {
    const fake = new FakeOAuth();
    const { code, out } = await run(fake, ["login", "--mcp-url", MCP], false);
    assert.equal(code, 2);
    const report = JSON.parse(out);
    assert.equal(report.code, "callback_timeout");
    assert.equal(report.stage, "callback");
    assert.match(report.hint, /cannot grant this access/u);
    assert.match(report.hint, /nothing was issued/u);
  });

  it("still succeeds for a clean read-only grant and prints no diagnostics", async () => {
    const fake = new FakeOAuth();
    const { code, out } = await run(fake, ["login", "--mcp-url", MCP]);
    assert.equal(code, 0, out);
    assert.equal("diagnostics" in JSON.parse(out), false);
  });
});
