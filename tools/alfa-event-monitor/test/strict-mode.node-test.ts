import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { parseConfig, readToken } from "../src/config.ts";
import { saveCredential } from "../src/credential-store.ts";

const ENV_UUID = "11111111-2222-4333-8444-555555555555";
const MCP = "https://t3.example.invalid/mcp";
const made: Array<string> = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const withCredential = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-strict-"));
  made.push(dir);
  const file = path.join(dir, "credential.json");
  const now = Date.now();
  saveCredential(file, {
    version: 1,
    issuer: "https://t3.example.invalid",
    resource: MCP,
    scope: "orchestration:read",
    accessToken: "synthetic-strict-token",
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 30 * 86_400_000).toISOString(),
  });
  return { dir, file };
};

const base = (file: string, extra: Record<string, string> = {}) => ({
  T3_MONITOR_MCP_URL: MCP,
  T3_MONITOR_PROJECT_IDS: "proj-synthetic-1",
  T3_MONITOR_ENVIRONMENT_ID: ENV_UUID,
  T3_MONITOR_CREDENTIAL_FILE: file,
  T3_MONITOR_STRICT: "1",
  ...extra,
});

describe("strict pilot mode", () => {
  it("accepts a checked credential and a UUID environment id", () => {
    const { dir, file } = withCredential();
    const config = parseConfig(
      base(file, { T3_MONITOR_STATE_FILE: path.join(dir, "s.json") }),
      dir,
    );
    assert.equal(config.monitor.environmentId, ENV_UUID);
  });

  it("refuses a label in place of the environment UUID", () => {
    const { dir, file } = withCredential();
    assert.throws(
      () => parseConfig(base(file, { T3_MONITOR_ENVIRONMENT_ID: "website-pilot" }), dir),
      /environment UUID/u,
    );
  });

  it("refuses a bare token or token file, even beside a credential", () => {
    const { dir, file } = withCredential();
    assert.throws(
      () => parseConfig(base(file, { T3_MONITOR_TOKEN: "x" }), dir),
      /refuses T3_MONITOR_TOKEN/u,
    );
    assert.throws(
      () => parseConfig(base(file, { T3_MONITOR_TOKEN_FILE: path.join(dir, "t") }), dir),
      /refuses T3_MONITOR_TOKEN/u,
    );
  });

  it("refuses to run on a bare token alone", () => {
    const env = { T3_MONITOR_MCP_URL: MCP, T3_MONITOR_TOKEN: "x", T3_MONITOR_STRICT: "1" };
    assert.throws(() => readToken(env), /a bare token is not accepted/u);
  });

  it("changes nothing when it is not set: a bare token still works as before", () => {
    assert.equal(readToken({ T3_MONITOR_MCP_URL: MCP, T3_MONITOR_TOKEN: " x " }), "x");
    const { dir, file } = withCredential();
    assert.doesNotThrow(() =>
      parseConfig(
        base(file, { T3_MONITOR_STRICT: "0", T3_MONITOR_ENVIRONMENT_ID: "a-label" }),
        dir,
      ),
    );
  });

  it("only the exact value 1 turns it on", () => {
    const { dir, file } = withCredential();
    for (const off of ["", "true", "yes", "2"]) {
      assert.doesNotThrow(
        () =>
          parseConfig(
            base(file, { T3_MONITOR_STRICT: off, T3_MONITOR_ENVIRONMENT_ID: "a-label" }),
            dir,
          ),
        off,
      );
    }
  });
});
