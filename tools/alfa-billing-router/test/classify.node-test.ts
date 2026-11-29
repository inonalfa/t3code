import * as assert from "node:assert/strict";
import { describe, it } from "node:test";

import { classifyFailure } from "../src/classify.ts";
import { recoveryFromUsage } from "../src/recovery.ts";
import type { BillingSource, FailureEvidence } from "../src/types.ts";

const classify = (evidence: FailureEvidence, billingSource: BillingSource = "subscription") =>
  classifyFailure({ evidence, billingSource });

describe("rate-limit and failure classification", () => {
  it("confirms subscription exhaustion only from a rejected subscription window", () => {
    const c = classify({
      rateLimit: { status: "rejected", type: "five_hour", resetsAt: "2026-12-01T15:00:00Z" },
    });
    assert.equal(c.kind, "subscription_quota_exhausted");
    assert.equal(c.confirmed, true);
    assert.equal(c.resetsAt, "2026-12-01T15:00:00.000Z");
  });

  it("accepts epoch-second reset times", () => {
    const c = classify({
      rateLimit: { status: "rejected", type: "seven_day", resetsAt: 1_796_000_000 },
    });
    assert.equal(c.resetsAt, new Date(1_796_000_000_000).toISOString());
  });

  it("never confirms on the usage_limit class, with or without limit wording", () => {
    const worded = classify({ providerClass: "usage_limit", message: "5-hour limit reached" });
    assert.equal(worded.confirmed, false);
    assert.equal(worded.kind, "rate_limited_ambiguous");
    const bare = classify({ providerClass: "usage_limit", message: "something happened" });
    assert.equal(bare.confirmed, false);
    assert.equal(bare.kind, "rate_limited_ambiguous");
  });

  it("does not treat wording alone, or a bare 429, as confirmed exhaustion", () => {
    assert.notEqual(
      classify({ message: "5-hour limit reached" }).kind,
      "subscription_quota_exhausted",
    );
    const c429 = classify({ httpStatus: 429 });
    assert.deepEqual(
      [c429.kind, c429.confirmed, c429.retryable],
      ["rate_limited_ambiguous", false, true],
    );
  });

  it("does not treat a warning or an allowed window as exhaustion", () => {
    assert.equal(
      classify({ rateLimit: { status: "allowed_warning", type: "five_hour" } }).confirmed,
      false,
    );
    assert.equal(
      classify({ rateLimit: { status: "allowed", type: "five_hour" } }).confirmed,
      false,
    );
  });

  it("does not treat an unrecognised rejected window as confirmed", () => {
    const c = classify({ rateLimit: { status: "rejected", type: "mystery_window" } });
    assert.equal(c.confirmed, false);
    assert.equal(c.kind, "rate_limited_ambiguous");
  });

  it("never confirms quota without a verified subscription identity", () => {
    for (const source of ["api_key", "unknown"] as const) {
      const c = classify({ rateLimit: { status: "rejected", type: "five_hour" } }, source);
      assert.equal(c.confirmed, false, source);
      assert.notEqual(c.kind, "subscription_quota_exhausted", source);
    }
  });

  it("separates network, server, permission, auth and validation failures from quota", () => {
    assert.equal(classify({ providerClass: "transport_error" }).kind, "network");
    assert.equal(classify({ code: "ECONNRESET" }).kind, "network");
    assert.equal(classify({ message: "fetch failed" }).kind, "network");
    assert.equal(classify({ httpStatus: 529, message: "overloaded_error" }).kind, "server");
    assert.equal(classify({ httpStatus: 503 }).kind, "server");
    assert.equal(classify({ httpStatus: 403 }).kind, "permission");
    assert.equal(classify({ providerClass: "permission_error" }).kind, "permission");
    assert.equal(classify({ httpStatus: 401 }).kind, "auth");
    assert.equal(classify({ message: "Please run /login" }).kind, "auth");
    assert.equal(classify({ httpStatus: 400 }).kind, "validation");
  });

  it("keeps a server error that mentions limits out of the quota class", () => {
    const c = classify({
      httpStatus: 529,
      message: "overloaded: usage limit reached upstream",
      providerClass: "usage_limit",
    });
    assert.equal(c.kind, "server");
    assert.equal(c.confirmed, false);
  });

  it("treats auth as auth even when the same run also reports a limit", () => {
    assert.equal(
      classify({ httpStatus: 401, rateLimit: { status: "rejected", type: "five_hour" } }).kind,
      "auth",
    );
  });

  it("marks provider-side API caps terminal and never as subscription quota", () => {
    const c = classify(
      { httpStatus: 400, message: "Your credit balance is too low to access the API" },
      "api_key",
    );
    assert.deepEqual([c.kind, c.retryable], ["api_cap_exhausted", false]);
    assert.equal(classify({ httpStatus: 429 }, "api_key").kind, "rate_limited_ambiguous");
  });

  it("leaves unrecognised failures unknown", () => {
    assert.equal(classify({}).kind, "unknown");
    assert.equal(classify({ message: "weird" }, "unknown").kind, "unknown");
  });
});

describe("recovery from a usage snapshot", () => {
  const cfg = { recoveryMaxUsedPercent: 90 };
  it("verifies only when every window is known and below the threshold", () => {
    assert.equal(
      recoveryFromUsage(
        [
          { kind: "session", usedPercent: 12 },
          { kind: "weekly", usedPercent: 40 },
        ],
        cfg,
      ).verified,
      true,
    );
    assert.equal(recoveryFromUsage([{ kind: "session", usedPercent: 95 }], cfg).verified, false);
  });
  it("treats unknown or missing quotas as not recovered", () => {
    assert.equal(recoveryFromUsage(undefined, cfg).verified, false);
    assert.equal(recoveryFromUsage([], cfg).verified, false);
    assert.equal(recoveryFromUsage([{ kind: "session", usedPercent: null }], cfg).verified, false);
    assert.equal(
      recoveryFromUsage([{ kind: "session", usedPercent: Number.NaN }], cfg).verified,
      false,
    );
  });
});
