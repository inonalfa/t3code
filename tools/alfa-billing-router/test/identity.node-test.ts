import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  describeEnv,
  factsFromT3Snapshot,
  parseCliAuthStatus,
  verifyIdentity,
} from "../src/identity.ts";
import type { AuthFacts } from "../src/types.ts";
import { API_OK, ENV_API, ENV_SUB, SENTINEL, SUB_OK } from "./harness.ts";

// Captured from Claude Code 2.1.332: scoped empty ANTHROPIC_API_KEY, fresh config dir.
const CAPTURED_SIGNED_OUT = JSON.stringify({
  loggedIn: false,
  authMethod: "none",
  apiProvider: "firstParty",
  analyticsDisabled: false,
  loginExpiresAt: null,
});
// Captured from the same version, same dir, key inherited from the environment.
const CAPTURED_API_KEY = JSON.stringify({
  loggedIn: true,
  authMethod: "api_key",
  apiProvider: "firstParty",
  apiKeySource: "ANTHROPIC_API_KEY",
});

describe("verified billing identity", () => {
  it("verifies a signed-in subscription instance with no key in its environment", () => {
    const r = verifyIdentity("subscription", SUB_OK);
    assert.equal(r.verified, true);
    assert.equal(r.source, "subscription");
  });

  it("refuses a subscription instance that would bill an inherited API key (the owner's current default)", () => {
    const facts = parseCliAuthStatus(CAPTURED_API_KEY, {
      ...ENV_SUB,
      anthropicApiKey: "set",
    }) as AuthFacts;
    const r = verifyIdentity("subscription", facts);
    assert.equal(r.verified, false);
    assert.equal(r.source, "api_key");
    assert.ok(r.reasons.includes("subscription_instance_would_bill_api_key"));
  });

  it("treats the captured signed-out shape as unverified, not as subscription", () => {
    const facts = parseCliAuthStatus(CAPTURED_SIGNED_OUT, ENV_SUB) as AuthFacts;
    const r = verifyIdentity("subscription", facts);
    assert.equal(r.verified, false);
    assert.ok(r.reasons.includes("not_logged_in"));
    assert.ok(r.reasons.includes("no_subscription_evidence"));
  });

  it("verifies the API instance from the captured api_key shape", () => {
    const facts = parseCliAuthStatus(CAPTURED_API_KEY, {
      ...ENV_SUB,
      anthropicApiKey: "set",
    }) as AuthFacts;
    const r = verifyIdentity("api", facts);
    assert.deepEqual([r.verified, r.source], [true, "api_key"]);
  });

  it("refuses an API instance that resolves to a subscription", () => {
    const r = verifyIdentity("api", SUB_OK);
    assert.equal(r.verified, false);
    assert.ok(r.reasons.includes("api_instance_has_no_api_key_evidence"));
  });

  it("fails closed on missing facts, cloud providers, base URL overrides, and token env", () => {
    assert.equal(verifyIdentity("subscription", undefined).verified, false);
    assert.equal(
      verifyIdentity("subscription", { ...SUB_OK, apiProvider: "bedrock" }).verified,
      false,
    );
    const { apiProvider: _omitted, ...withoutProvider } = SUB_OK;
    assert.equal(verifyIdentity("subscription", withoutProvider).verified, false);
    assert.ok(
      verifyIdentity("subscription", {
        ...SUB_OK,
        env: { ...ENV_SUB, baseUrlOverride: true },
      }).reasons.includes("base_url_override"),
    );
    assert.ok(
      verifyIdentity("subscription", {
        ...SUB_OK,
        env: { ...ENV_SUB, cloudProvider: true },
      }).reasons.includes("cloud_provider_billing"),
    );
    assert.ok(
      verifyIdentity("subscription", {
        ...SUB_OK,
        env: { ...ENV_SUB, oauthTokenEnv: "set" },
      }).reasons.includes("oauth_token_env_not_supported"),
    );
    assert.equal(
      verifyIdentity("subscription", { ...SUB_OK, env: { ...ENV_SUB, anthropicAuthToken: "set" } })
        .verified,
      false,
    );
  });

  it("rejects non-JSON and non-object auth status output", () => {
    assert.ok("error" in (parseCliAuthStatus("not json", ENV_SUB) as object));
    assert.ok("error" in (parseCliAuthStatus("42", ENV_SUB) as object));
  });

  it("maps what T3 Code reports for an instance", () => {
    // T3's snapshot cannot show the process environment, so alone it never verifies; with a
    // CLI read of the environment it does.
    const snapshotApi = factsFromT3Snapshot({ status: "authenticated", authType: "apiKey" });
    const snapshotSub = factsFromT3Snapshot({ status: "authenticated", authType: "max" });
    assert.equal(verifyIdentity("api", snapshotApi).verified, false);
    assert.equal(verifyIdentity("subscription", snapshotSub).verified, false);
    assert.equal(verifyIdentity("api", { ...snapshotApi, env: ENV_API }).verified, true);
    assert.equal(verifyIdentity("subscription", { ...snapshotSub, env: ENV_SUB }).verified, true);
    assert.equal(
      verifyIdentity(
        "subscription",
        factsFromT3Snapshot({ status: "authenticated", authType: "apiKey" }),
      ).verified,
      false,
    );
    assert.equal(
      verifyIdentity(
        "subscription",
        factsFromT3Snapshot({ status: "unauthenticated", authType: undefined }),
      ).verified,
      false,
    );
    assert.equal(
      verifyIdentity("api", factsFromT3Snapshot({ status: "authenticated", authType: "bedrock" }))
        .verified,
      false,
    );
  });

  it("describes the environment by presence only and never carries a value", () => {
    const facts = describeEnv({
      ANTHROPIC_API_KEY: SENTINEL,
      anthropic_auth_token: "",
      CLAUDE_CODE_USE_BEDROCK: "1",
    });
    assert.deepEqual(facts, {
      anthropicApiKey: "set",
      anthropicAuthToken: "empty",
      oauthTokenEnv: "absent",
      baseUrlOverride: false,
      cloudProvider: true,
    });
    assert.ok(!JSON.stringify(facts).includes(SENTINEL));
  });

  it("API fixture is verified as API", () => {
    assert.equal(verifyIdentity("api", API_OK).verified, true);
  });
});
