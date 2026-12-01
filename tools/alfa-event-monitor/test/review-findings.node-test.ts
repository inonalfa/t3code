import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { runAuthCli } from "../src/auth-cli.ts";
import { diagnoseTokenResponse, MAX_EXPIRES_IN_SEC } from "../src/oauth.ts";
import { OAuthFlowError, runLogin } from "../src/oauth-flow.ts";
import { realOps } from "../src/private-file.ts";
import { FakeOAuth, ORIGIN } from "./fake-oauth.ts";
import { PROJECT, setup } from "./harness.ts";

const MCP = `${ORIGIN}/mcp`;

const made: Array<string> = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-review-"));
  made.push(dir);
  return dir;
};
const browse = async (redirect: string) => (await fetch(redirect)).status;

describe("a token lifetime that is not credible is refused, not crashed on", () => {
  it("treats a lifetime beyond the server's own as invalid", () => {
    const good = { access_token: "t", token_type: "Bearer", scope: "orchestration:read" };
    for (const expiresIn of [MAX_EXPIRES_IN_SEC + 1, 1e9, 1e15, Number.MAX_SAFE_INTEGER]) {
      const diagnosis = diagnoseTokenResponse({ ...good, expires_in: expiresIn });
      assert.deepEqual(diagnosis.reasons, ["token_expires_in_invalid"], String(expiresIn));
      assert.equal(diagnosis.fields.expiresIn, "too_large");
    }
    assert.equal(diagnoseTokenResponse({ ...good, expires_in: 30 * 86_400 }).accepted, true);
    assert.equal(diagnoseTokenResponse({ ...good, expires_in: MAX_EXPIRES_IN_SEC }).accepted, true);
  });

  it("revokes the issued session and reports a clean code instead of an unexpected error", async () => {
    const fake = new FakeOAuth();
    fake.tokenBody = (body) => ({ ...body, expires_in: 1e15 });
    let error: unknown;
    try {
      await runLogin(MCP, {
        fetch: fake.fetch,
        timeoutMs: 2_000,
        now: () => new Date(fake.clock.ms),
        callbackTimeoutMs: 4_000,
        announce: (url) => {
          void browse(fake.authorize(url));
        },
      });
    } catch (caught) {
      error = caught;
    }
    assert.ok(error instanceof OAuthFlowError, String(error));
    assert.equal(error.code, "token_expires_in_invalid");
    assert.equal((error.diagnostics as Record<string, unknown>).revocation, "revoked");
    assert.ok(fake.revoked.has(fake.tokens[0]!));
  });
});

describe("signing in again ends the token it replaces", () => {
  const run = async (fake: FakeOAuth, home: string) => {
    let out = "";
    const code = await runAuthCli(
      ["login", "--mcp-url", MCP],
      { ALFA_EVENT_MONITOR_HOME: home },
      {
        out: (t) => (out += t),
        err: (t) => {
          const url = new RegExp(`${ORIGIN}/oauth/mcp/authorize[?][^\\s]+`, "u").exec(t)?.[0];
          if (url !== undefined) void browse(fake.authorize(url));
        },
      },
      {
        fetch: fake.fetch,
        now: () => new Date(fake.clock.ms),
        ops: realOps,
        callbackTimeoutMs: 3_000,
      },
    );
    return { code, report: JSON.parse(out) as Record<string, unknown> };
  };

  it("revokes the old token once the new one is stored, and never prints either", async () => {
    const fake = new FakeOAuth();
    const home = scratch();
    const first = await run(fake, home);
    assert.equal(first.code, 0);
    assert.equal(first.report.previousCredential, "none");
    const second = await run(fake, home);
    assert.equal(second.code, 0);
    assert.equal(second.report.previousCredential, "revoked");
    const [oldToken, newToken] = fake.tokens as [string, string];
    assert.ok(fake.revoked.has(oldToken));
    assert.equal(fake.revoked.has(newToken), false, "the new token stays valid");
    assert.equal(
      fs.readFileSync(path.join(home, "credential.json"), "utf8").includes(newToken),
      true,
    );
    assert.equal(JSON.stringify([first, second]).includes(oldToken), false);
  });

  it("keeps the old token when the new sign-in fails, and says nothing was replaced", async () => {
    const fake = new FakeOAuth();
    const home = scratch();
    await run(fake, home);
    fake.access = "broader";
    const failed = await run(fake, home);
    assert.equal(failed.code, 2);
    const [oldToken] = fake.tokens as [string];
    assert.equal(fake.revoked.has(oldToken), false);
    assert.equal(
      fs.readFileSync(path.join(home, "credential.json"), "utf8").includes(oldToken),
      true,
    );
  });

  it("reports honestly when the server cannot revoke the old token", async () => {
    const fake = new FakeOAuth();
    const home = scratch();
    await run(fake, home);
    fake.serverMeta = (meta) => {
      const { revocation_endpoint: _omitted, ...rest } = meta;
      return rest;
    };
    const second = await run(fake, home);
    assert.equal(second.report.previousCredential, "server_offers_no_revocation");
  });
});

describe("the monitor checks the environment a thread link names", () => {
  const WATCHED = "11111111-2222-4333-8444-555555555555";
  const OTHER = "99999999-2222-4333-8444-555555555555";
  const rig = (link: string | undefined) => {
    const env = setup({ environmentId: WATCHED });
    env.fake.addThread({
      threadId: "t1",
      projectId: PROJECT,
      ...(link === undefined ? {} : { link }),
    });
    return env;
  };

  it("halts when a row's link names another environment", async () => {
    const env = rig(`t3-thread://v2/${OTHER}/t1`);
    const result = await env.monitor.cycle();
    assert.equal(result.halted, true);
    assert.ok(env.kinds().includes("monitor_protocol_error"));
    assert.equal(env.adapter.delivered[0]!.detail?.code, "environment_id_mismatch");
  });

  it("accepts a link that names the configured environment", async () => {
    const env = rig(`t3-thread://v2/${WATCHED}/t1`);
    assert.equal((await env.monitor.cycle()).halted, false);
  });

  it("makes no claim from a link it cannot read, or from a label that is not a UUID", async () => {
    assert.equal(
      (await rig("https://app.example.invalid/thread/abc").monitor.cycle()).halted,
      false,
    );
    assert.equal((await rig(undefined).monitor.cycle()).halted, false);
    const label = setup({ environmentId: "env-test" });
    label.fake.addThread({
      threadId: "t1",
      projectId: PROJECT,
      link: `t3-thread://v2/${OTHER}/t1`,
    });
    assert.equal((await label.monitor.cycle()).halted, false);
  });
});
