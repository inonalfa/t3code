import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildReadonlyAuthorizationUrl,
  createPkce,
  parseReadonlyTokenResponse,
} from "../src/oauth.ts";

describe("oauth contracts", () => {
  it("builds a PKCE S256 authorization URL with read-only scopes only", () => {
    const pkce = createPkce();
    const url = new URL(
      buildReadonlyAuthorizationUrl({
        issuerUrl: "https://example.t3.codes",
        clientId: "monitor-client",
        redirectUri: "http://127.0.0.1:43123/callback",
        state: "state-1",
        scopes: ["events:read", "threads:read"],
        codeChallenge: pkce.challenge,
      }),
    );
    assert.equal(url.pathname, "/oauth/authorize");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(url.searchParams.get("response_type"), "code");
  });

  it("refuses non read-only scopes and refresh tokens", () => {
    assert.throws(
      () =>
        buildReadonlyAuthorizationUrl({
          issuerUrl: "https://example.t3.codes",
          clientId: "monitor-client",
          redirectUri: "http://127.0.0.1:43123/callback",
          state: "s",
          scopes: ["tools:write"],
          codeChallenge: "x",
        }),
      /read-only scopes/,
    );
    assert.throws(
      () =>
        parseReadonlyTokenResponse({
          access_token: "x",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "events:read",
          refresh_token: "secret",
        }),
      /Refresh token is not supported/,
    );
  });
});
