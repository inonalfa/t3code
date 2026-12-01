import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { saveCredential } from "../src/credential-store.ts";
import { FakeT3, TOKEN, URL_ } from "./fake-server.ts";
import { PROJECT, at, setup } from "./harness.ts";

/**
 * "The process ran" is not "the server was reached". These tests pin what counts as contact: every poll
 * succeeded, recorded as lastPollOkAt, with an exit code a scheduler can act on. A dead loopback stands in
 * for an unreachable server; nothing here touches a real server, credential or state.
 */
const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const ENV_UUID = "11111111-2222-4333-8444-555555555555";
const made: Array<string> = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const serve = async (fake: FakeT3) => {
  const server = http.createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const headers = Object.fromEntries(
        Object.entries(request.headers).map(([key, value]) => [key, String(value)]),
      );
      void fake
        .fetch(URL_, { headers, body: Buffer.concat(chunks).toString("utf8") })
        .then(async (answer) => {
          response.writeHead(answer.status, { "content-type": "application/json" });
          response.end(await answer.text());
        });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    url: `http://127.0.0.1:${port}/mcp`,
    close: () =>
      new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
};

const run = (env: Record<string, string>) =>
  new Promise<{ code: number; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      [cli, "--once"],
      { env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ...env } },
      (error, _stdout, stderr) =>
        resolve({ code: error === null ? 0 : ((error as { code?: number }).code ?? 1), stderr }),
    );
  });

const folder = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-contact-"));
  made.push(dir);
  return dir;
};
const stateOf = (file: string) =>
  JSON.parse(fs.readFileSync(file, "utf8")) as {
    lastPollOkAt: string | null;
    cursors: Record<string, string | null>;
    health: { status: string; consecutiveFailures: number };
  };

/** Strict mode with the checked credential file, exactly as the pilot runs it. */
const strictEnv = (url: string, dir: string) => {
  const credential = path.join(dir, "credential.json");
  const now = Date.now();
  saveCredential(credential, {
    version: 1,
    issuer: new URL(url).origin,
    resource: url,
    scope: "orchestration:read",
    accessToken: TOKEN,
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 30 * 86_400_000).toISOString(),
  });
  return {
    T3_MONITOR_MCP_URL: url,
    T3_MONITOR_CREDENTIAL_FILE: credential,
    T3_MONITOR_PROJECT_IDS: PROJECT,
    T3_MONITOR_ENVIRONMENT_ID: ENV_UUID,
    T3_MONITOR_STRICT: "1",
    T3_MONITOR_STATE_FILE: path.join(dir, "monitor-state.json"),
    T3_MONITOR_NOTIFY_FILE: path.join(dir, "notifications.jsonl"),
  };
};

describe("cli --once: what counts as contact", () => {
  it("a reachable server: exit 0, contact recorded, and an empty log created only now", async () => {
    const fake = new FakeT3();
    fake.addThread({ threadId: "t1", projectId: PROJECT });
    const server = await serve(fake);
    const dir = folder();
    const env = strictEnv(server.url, dir);
    try {
      assert.equal(
        fs.existsSync(env.T3_MONITOR_NOTIFY_FILE),
        false,
        "nothing exists before contact",
      );
      const before = Date.now();
      const result = await run(env);
      assert.equal(result.code, 0, result.stderr);
      const state = stateOf(env.T3_MONITOR_STATE_FILE);
      assert.ok(state.lastPollOkAt !== null && Date.parse(state.lastPollOkAt) >= before - 1_000);
      assert.equal(Object.values(state.cursors).filter((c) => typeof c === "string").length, 3);
      assert.equal(
        fs.readFileSync(env.T3_MONITOR_NOTIFY_FILE, "utf8"),
        "",
        "a quiet baseline leaves an empty log",
      );
      fake.assertReadOnly();
    } finally {
      await server.close();
    }
  });

  it("a dead loopback: exit 4, no contact recorded, no log invented, failure counted", async () => {
    const fake = new FakeT3();
    const server = await serve(fake);
    const dead = server.url;
    await server.close();
    const dir = folder();
    const env = strictEnv(dead, dir);
    const result = await run(env);
    assert.equal(result.code, 4, result.stderr);
    const state = stateOf(env.T3_MONITOR_STATE_FILE);
    assert.equal(state.lastPollOkAt, null);
    assert.equal(state.health.consecutiveFailures, 1);
    assert.equal(
      fs.existsSync(env.T3_MONITOR_NOTIFY_FILE),
      false,
      "no verified contact, so no log",
    );
  });

  it("losing the server later keeps the last real contact time and reports the failure", async () => {
    const fake = new FakeT3();
    fake.addThread({ threadId: "t1", projectId: PROJECT });
    const server = await serve(fake);
    const dir = folder();
    const env = strictEnv(server.url, dir);
    assert.equal((await run(env)).code, 0);
    const good = stateOf(env.T3_MONITOR_STATE_FILE).lastPollOkAt;
    await server.close();
    const failed = await run(env);
    assert.equal(failed.code, 4);
    const after = stateOf(env.T3_MONITOR_STATE_FILE);
    assert.equal(after.lastPollOkAt, good, "a failed cycle never advances contact");
    assert.equal(after.health.consecutiveFailures, 1);
  });

  it("a rejected credential halts with exit 3 and does not record contact", async () => {
    const fake = new FakeT3();
    fake.rejectCredential = true;
    const server = await serve(fake);
    const dir = folder();
    const env = strictEnv(server.url, dir);
    try {
      const result = await run(env);
      assert.equal(result.code, 3, result.stderr);
      assert.equal(stateOf(env.T3_MONITOR_STATE_FILE).lastPollOkAt, null);
    } finally {
      await server.close();
    }
  });

  it("strict mode refuses a bare token before any request: exit 2", async () => {
    const fake = new FakeT3();
    const server = await serve(fake);
    const dir = folder();
    try {
      const result = await run({ ...strictEnv(server.url, dir), T3_MONITOR_TOKEN: TOKEN });
      assert.equal(result.code, 2);
      assert.equal(fake.calls.length, 0);
    } finally {
      await server.close();
    }
  });
});

describe("cycle results, in process", () => {
  it("reports ok only when every poll completed", async () => {
    const env = setup();
    env.fake.addThread({ threadId: "t1", projectId: PROJECT });
    const good = await env.monitor.cycle();
    assert.deepEqual({ halted: good.halted, ok: good.ok }, { halted: false, ok: true });
    assert.ok(env.store.load().lastPollOkAt !== null);

    env.fake.offline = true;
    env.advance(60_000);
    const failed = await env.monitor.cycle();
    assert.deepEqual({ halted: failed.halted, ok: failed.ok }, { halted: false, ok: false });
    env.fake.offline = false;
    env.fake.rejectCredential = true;
    const halted = await env.monitor.cycle();
    assert.deepEqual({ halted: halted.halted, ok: halted.ok }, { halted: true, ok: false });
    void at;
  });

  it("an older state file without the field loads with contact unknown, never invented", () => {
    const env = setup();
    const { lastPollOkAt: _omitted, ...older } = env.store.load();
    env.store.save(older as never);
    assert.equal(env.store.load().lastPollOkAt ?? null, null);
  });
});
