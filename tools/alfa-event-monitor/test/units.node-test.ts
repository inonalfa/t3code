import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import { backoffDelay } from "../src/backoff.ts";
import { McpFailure, READ_ONLY_TOOLS } from "../src/client.ts";
import { assertSafeMcpUrl, parseConfig } from "../src/config.ts";
import { makeLogger, makeRedactor } from "../src/log.ts";
import { assertSafeStatePath, initialState, makeFileStore } from "../src/store.ts";
import { parseMilestone } from "../src/tracker.ts";
import { PROJECT, setup } from "./harness.ts";
import { TOKEN } from "./fake-server.ts";

describe("wire format", () => {
  it("polls with the headers and metadata the server routes on, from `null`, then the returned cursor", async () => {
    const env = setup();
    const first = await env.client.pollEvents({
      name: "thread.run_settled",
      cursor: null,
      projectIds: [PROJECT],
    });
    await env.client.pollEvents({
      name: "thread.run_settled",
      cursor: first.cursor,
      projectIds: [PROJECT],
    });
    const [a, b] = env.fake.calls;
    assert.equal(a!.headers["mcp-method"], "events/poll");
    assert.equal(a!.headers["mcp-name"], "thread.run_settled");
    assert.equal(a!.headers["mcp-protocol-version"], "2026-07-28");
    assert.equal(a!.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(a!.params.cursor, null);
    assert.equal(a!.params.name, "thread.run_settled");
    const meta = a!.params._meta as Record<string, unknown>;
    assert.equal(meta["io.modelcontextprotocol/protocolVersion"], "2026-07-28");
    assert.deepEqual(meta["io.modelcontextprotocol/clientCapabilities"], {
      extensions: { "io.modelcontextprotocol/events": {} },
    });
    assert.equal(b!.params.cursor, first.cursor);
  });

  it("can call only the two read-only tools, and refuses anything else before a request", async () => {
    const env = setup();
    assert.deepEqual([...READ_ONLY_TOOLS].sort(), ["t3_thread_list", "t3_thread_read"]);
    for (const tool of [
      "t3_thread_send",
      "t3_thread_launch",
      "t3_thread_interrupt",
      "delegate_task",
    ]) {
      await assert.rejects(env.client.callTool(tool, { threadId: "t1" }), (error: unknown) => {
        assert.ok(error instanceof McpFailure);
        assert.equal(error.code, "tool_not_allowed");
        return true;
      });
    }
    assert.equal(env.fake.calls.length, 0);
  });

  it("asks a thread read for state, not text", async () => {
    const env = setup();
    env.fake.addThread({ threadId: "t1", projectId: PROJECT });
    await env.client.readThread("t1");
    const args = env.fake.calls[0]!.params.arguments as Record<string, unknown>;
    assert.deepEqual(args, { threadId: "t1", limit: 1, runLimit: 1, maxCharsPerItem: 1 });
  });

  it("classifies failures: credential and grant problems halt, protocol errors halt, the rest retry", async () => {
    const env = setup();
    const poll = () =>
      env.client.pollEvents({ name: "thread.run_settled", cursor: null, projectIds: [PROJECT] });
    const kindOf = async () =>
      poll().then(
        () => "ok",
        (error: McpFailure) => `${error.kind}:${error.code}`,
      );
    env.fake.rejectCredential = true;
    assert.equal(await kindOf(), "auth:http_401");
    env.fake.rejectCredential = false;
    for (const [status, expected] of [
      [403, "auth:http_403"],
      [404, "protocol:http_404"],
      [429, "transient:http_429"],
      [503, "transient:http_503"],
    ] as const) {
      env.fake.forceStatus = status;
      assert.equal(await kindOf(), expected);
    }
    env.fake.forceStatus = null;
    env.fake.offline = true;
    assert.equal(await kindOf(), "transient:network");
  });

  it("rejects a milestone that is not one of the polled shapes", () => {
    const good = {
      id: "thread.run_settled:r1",
      type: "thread.run_settled",
      occurredAt: "2026-11-29T10:00:00.000Z",
      projectId: "p",
      threadId: "t",
      runId: "r1",
      outcome: "failed",
    };
    assert.equal(parseMilestone(good)?.type, "thread.run_settled");
    assert.equal(parseMilestone({ ...good, outcome: "exploded" }), null);
    assert.equal(parseMilestone({ ...good, occurredAt: "yesterday" }), null);
    assert.equal(parseMilestone({ ...good, type: "workflow.run_ended" }), null);
    assert.equal(parseMilestone("nope"), null);
  });
});

describe("backoff", () => {
  it("doubles to a ceiling and keeps half of each wait as jitter", () => {
    const options = { baseMs: 1_000, maxMs: 8_000 };
    assert.deepEqual(
      [1, 2, 3, 4, 5, 9].map((n) => backoffDelay(n, options, () => 1)),
      [1_000, 2_000, 4_000, 8_000, 8_000, 8_000],
    );
    assert.equal(
      backoffDelay(3, options, () => 0),
      2_000,
    );
  });
});

describe("state file", () => {
  const dir = () => fs.mkdtempSync(path.join(os.tmpdir(), "alfa-monitor-test-"));

  it("round-trips through an atomic replace and leaves no temporary file", () => {
    const folder = dir();
    const file = path.join(folder, "nested", "state.json");
    const store = makeFileStore(file, "env-a", () => {});
    const state = { ...initialState("env-a"), seen: ["e:x"], cursors: { a: "e1.4" } };
    store.save(state);
    store.save({ ...state, seen: ["e:x", "e:y"] });
    assert.deepEqual(store.load().seen, ["e:x", "e:y"]);
    store.release?.();
    assert.deepEqual(fs.readdirSync(path.dirname(file)), ["state.json"]);
    fs.rmSync(folder, { recursive: true });
  });

  it("moves a corrupt file aside and starts fresh instead of failing or replaying", () => {
    const folder = dir();
    const file = path.join(folder, "state.json");
    fs.writeFileSync(file, "{not json");
    const moved: Array<string> = [];
    const loaded = makeFileStore(file, "env-a", (name) => moved.push(name)).load();
    assert.deepEqual(loaded.cursors, {});
    assert.equal(moved.length, 1);
    assert.equal(fs.existsSync(file), false);
    fs.rmSync(folder, { recursive: true });
  });

  it("refuses state that belongs to another environment, and T3 Code's own user data", () => {
    const folder = dir();
    const file = path.join(folder, "state.json");
    makeFileStore(file, "env-a", () => {}).save(initialState("env-a"));
    assert.throws(() => makeFileStore(file, "env-b", () => {}).load(), /different environment/);
    assert.throws(() => assertSafeStatePath(path.join(os.homedir(), ".t3", "userdata", "m.json")));
    assert.doesNotThrow(() => assertSafeStatePath(path.join(folder, "state.json")));
    fs.rmSync(folder, { recursive: true });
  });
});

describe("config", () => {
  const env = {
    T3_MONITOR_MCP_URL: "https://t3.example.invalid/mcp",
    T3_MONITOR_TOKEN: "synthetic-test-token-0123456789",
    T3_MONITOR_PROJECT_IDS: "p1, p2",
    T3_MONITOR_ENVIRONMENT_ID: "env-a",
  };

  it("accepts https and localhost only, without embedded credentials", () => {
    assert.doesNotThrow(() => assertSafeMcpUrl("https://t3.example.invalid/mcp"));
    assert.doesNotThrow(() => assertSafeMcpUrl("http://localhost:3773/mcp"));
    assert.doesNotThrow(() => assertSafeMcpUrl("http://127.0.0.1:3773/mcp"));
    assert.throws(() => assertSafeMcpUrl("http://192.168.1.5/mcp"), /https/);
    assert.throws(() => assertSafeMcpUrl("https://user:pw@t3.example.invalid/mcp"), /credentials/);
    assert.throws(() => assertSafeMcpUrl("https://t3.example.invalid/other"), /\/mcp/);
    assert.throws(() => assertSafeMcpUrl("not a url"));
  });

  it("requires an explicit project list, an environment label and a token, without echoing it", () => {
    const cwd = os.tmpdir();
    const parsed = parseConfig(env, cwd);
    assert.deepEqual(parsed.monitor.projectIds, ["p1", "p2"]);
    assert.throws(() => parseConfig({ ...env, T3_MONITOR_PROJECT_IDS: "" }, cwd), /no default/);
    assert.throws(() => parseConfig({ ...env, T3_MONITOR_ENVIRONMENT_ID: "" }, cwd), /label/);
    try {
      parseConfig({ ...env, T3_MONITOR_TOKEN: "", T3_MONITOR_RECONCILE_MS: "5" }, cwd);
      assert.fail("expected a throw");
    } catch (error) {
      assert.equal(String((error as Error).message).includes(env.T3_MONITOR_TOKEN), false);
    }
  });

  it("reads the token from a file in preference to the environment", () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-monitor-token-"));
    const file = path.join(folder, "token");
    fs.writeFileSync(file, "token-from-file-123456\n");
    const parsed = parseConfig({ ...env, T3_MONITOR_TOKEN_FILE: file }, folder);
    assert.equal(parsed.token, "token-from-file-123456");
    fs.rmSync(folder, { recursive: true });
  });
});

describe("logging", () => {
  it("redacts known secrets and bearer-shaped text, and bounds field length", () => {
    const lines: Array<string> = [];
    const log = makeLogger(
      (line) => lines.push(line),
      makeRedactor(["super-secret-value-123"]),
      () => new Date(0),
    );
    log.warn("event", {
      a: "contains super-secret-value-123 here",
      b: "Authorization: Bearer abc.DEF-123_x",
      c: "x".repeat(1_000),
      d: 3,
    });
    const [line] = lines;
    assert.equal(line!.includes("super-secret-value-123"), false);
    assert.equal(line!.includes("abc.DEF-123_x"), false);
    assert.ok(line!.length < 600);
    assert.equal(JSON.parse(line!).d, 3);
  });
});
