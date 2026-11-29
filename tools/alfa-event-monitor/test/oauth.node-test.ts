import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildMcpAuthorizationUrl,
  createPkce,
  parseReadonlyTokenResponse,
  READ_ONLY_SCOPE,
} from "../src/oauth.ts";

const base = {
  issuerUrl: "https://t3.example.invalid/some/path",
  clientId: "signed-client-id",
  redirectUri: "http://127.0.0.1:43123/callback",
  state: "state-1",
};

describe("MCP sign-in contract", () => {
  it("builds the real endpoint with PKCE S256, the resource and no scope parameter", () => {
    const pkce = createPkce();
    const url = new URL(buildMcpAuthorizationUrl({ ...base, codeChallenge: pkce.challenge }));
    assert.equal(url.origin + url.pathname, "https://t3.example.invalid/oauth/mcp/authorize");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("resource"), "https://t3.example.invalid/mcp");
    assert.equal(url.searchParams.has("scope"), false);
    assert.match(pkce.verifier, /^[A-Za-z0-9\-._~]{43,128}$/);
  });

  it("refuses an unusable redirect, a weak challenge and empty ids", () => {
    const codeChallenge = createPkce().challenge;
    for (const bad of [
      { redirectUri: "http://example.invalid/callback" },
      { redirectUri: "https://user:pw@example.invalid/callback" },
      { redirectUri: "https://example.invalid/callback#frag" },
      { clientId: " " },
      { state: "" },
      { codeChallenge: "plain" },
    ]) {
      assert.throws(() => buildMcpAuthorizationUrl({ ...base, codeChallenge, ...bad }));
    }
  });

  it("accepts exactly a read-only bearer token and nothing broader", () => {
    const good = { access_token: " tok ", token_type: "Bearer", expires_in: 3600 };
    assert.deepEqual(parseReadonlyTokenResponse({ ...good, scope: READ_ONLY_SCOPE }), {
      accessToken: "tok",
      expiresInSec: 3600,
    });
    for (const bad of [
      { ...good, scope: "orchestration:read orchestration:operate" },
      { ...good, scope: "orchestration:operate" },
      { ...good, scope: "tools:read" },
      { ...good, scope: "" },
      { ...good, scope: READ_ONLY_SCOPE, refresh_token: "secret" },
      { ...good, scope: READ_ONLY_SCOPE, expires_in: "3600" },
      { ...good, scope: READ_ONLY_SCOPE, token_type: "mac" },
      { ...good, scope: READ_ONLY_SCOPE, access_token: "" },
    ]) {
      assert.throws(() => parseReadonlyTokenResponse(bad));
    }
  });
});
