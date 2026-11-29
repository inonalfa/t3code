import { spawn } from "node:child_process";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { main } from "../src/cli.ts";
import { DEFAULT_POLICY, parsePolicy, parseRouterConfig } from "../src/config.ts";
import { buildInstanceEnv } from "../src/probe.ts";
import { makeFileChannel } from "../src/notify.ts";
import { containsSecret, redactDeep, redactText } from "../src/redact.ts";
import { FileStore, verifyAuditChain } from "../src/store.ts";
import type { BillingNotification } from "../src/types.ts";
import { SENTINEL } from "./harness.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmpDirs: Array<string> = [];
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-router-misc-"));
  tmpDirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const notification = (
  id: string,
  extra: Partial<BillingNotification> = {},
): BillingNotification => ({
  id,
  kind: "paid_fallback_started",
  severity: "alert",
  environmentId: "env-test",
  threadId: "thread-1",
  projectId: "project-1",
  runId: "run-1",
  title: null,
  summary: "test",
  occurredAt: "2026-12-01T10:00:00.000Z",
  source: "router",
  taskSuccessVerified: false,
  detail: {},
  ...extra,
});

describe("store", () => {
  it("serialises writers across processes without losing updates", () => {
    const dir = tmp();
    const worker = path.join(here, "fixtures", "lock-worker.ts");
    const children = [0, 1, 2].map(
      () =>
        new Promise<void>((resolve, reject) => {
          const child = spawn(process.execPath, [worker, dir, "15"], { stdio: "pipe" });
          child.on("exit", (code) =>
            code === 0 ? resolve() : reject(new Error(`worker exit ${code}`)),
          );
        }),
    );
    return Promise.all(children).then(() => {
      assert.equal(new FileStore(dir).read().requests.counter, "45");
      assert.equal(fs.existsSync(path.join(dir, "state.lock")), false);
    });
  });

  it("takes over a stale lock left by a dead process", async () => {
    const dir = tmp();
    const store = new FileStore(dir);
    const lock = path.join(dir, "state.lock");
    fs.writeFileSync(lock, "");
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    await store.transact((s) => void (s.requests.a = "b"));
    assert.equal(store.read().requests.a, "b");
  });

  it("ignores a leftover temp file from a crashed write", async () => {
    const dir = tmp();
    const store = new FileStore(dir);
    await store.transact((s) => void (s.requests.a = "1"));
    fs.writeFileSync(`${store.statePath}.999.dead.tmp`, "{ truncated");
    assert.equal(store.read().requests.a, "1");
  });

  it("does not write state when the callback throws", async () => {
    const dir = tmp();
    const store = new FileStore(dir);
    await store.transact((s) => void (s.requests.a = "1"));
    await assert.rejects(
      store.transact((s) => {
        s.requests.a = "2";
        throw new Error("boom");
      }),
    );
    assert.equal(store.read().requests.a, "1");
    assert.equal(fs.existsSync(path.join(dir, "state.lock")), false);
  });

  it("chains audit entries from a clean start and redacts what it records", async () => {
    const dir = tmp();
    const store = new FileStore(dir);
    await store.transact((_s, audit) => audit("one", { token: `Bearer ${SENTINEL}` }));
    await store.transact((_s, audit) => audit("two", {}));
    assert.deepEqual(verifyAuditChain(store.auditPath), { ok: true, entries: 2 });
    assert.ok(!fs.readFileSync(store.auditPath, "utf8").includes(SENTINEL));
  });
});

describe("file notification channel", () => {
  it("delivers once per id and verifies by reading the record back", async () => {
    const file = path.join(tmp(), "out", "notifications.jsonl");
    const channel = makeFileChannel(file);
    const n = notification("bn_1");
    const r1 = await channel.deliver(n);
    const r2 = await channel.deliver(n);
    assert.deepEqual(r2, r1);
    assert.equal(fs.readFileSync(file, "utf8").trim().split("\n").length, 1);
    assert.equal(await channel.verify(n, r1), true);
  });

  it("does not verify a record that differs from what was delivered, or one never written", async () => {
    const file = path.join(tmp(), "notifications.jsonl");
    const channel = makeFileChannel(file);
    const n = notification("bn_1");
    const receipt = await channel.deliver(n);
    assert.equal(await channel.verify({ ...n, summary: "changed" }, receipt), false);
    assert.equal(
      await channel.verify(notification("bn_2"), { ...receipt, receiptId: "rc_bn_2" }),
      false,
    );
    fs.writeFileSync(file, "");
    assert.equal(await channel.verify(n, receipt), false);
  });

  it("throws when it cannot write, so the router treats the notice as undelivered", async () => {
    const blocker = path.join(tmp(), "blocker");
    fs.writeFileSync(blocker, "a file, not a directory");
    await assert.rejects(
      makeFileChannel(path.join(blocker, "n.jsonl")).deliver(notification("bn_1")),
    );
  });

  it("redacts a credential that reaches a notification", async () => {
    const file = path.join(tmp(), "n.jsonl");
    await makeFileChannel(file).deliver(notification("bn_1", { summary: `used ${SENTINEL}` }));
    assert.ok(!fs.readFileSync(file, "utf8").includes(SENTINEL));
  });
});

describe("redaction", () => {
  it("removes key-shaped values and keeps variable names", () => {
    assert.equal(redactText(`ANTHROPIC_API_KEY=${SENTINEL}`), "ANTHROPIC_API_KEY=[REDACTED]");
    assert.equal(redactText(`Bearer abcdefghijklmnop`), "[REDACTED]");
    assert.equal(redactText('{"api_key": "abcdef123456"}'), '{"api_key": "[REDACTED]"}');
    assert.deepEqual(redactDeep({ a: [`x ${SENTINEL}`], n: 1 }), { a: ["x [REDACTED]"], n: 1 });
  });
  it("leaves ordinary text alone and is idempotent", () => {
    assert.equal(containsSecret("the usage limit resets at 3pm"), false);
    const once = redactText(`k=${SENTINEL} ANTHROPIC_API_KEY=${SENTINEL}`);
    assert.equal(redactText(once), once);
  });
});

describe("config", () => {
  const good = () => ({
    environmentId: "env-1",
    stateDir: path.resolve(os.tmpdir(), "state"),
    notificationsFile: path.resolve(os.tmpdir(), "n.jsonl"),
    subscription: {
      instanceId: "claude-subscription",
      configDir: path.resolve(os.tmpdir(), "sub"),
      env: { ANTHROPIC_API_KEY: "" },
    },
    api: { instanceId: "claudeAgent", configDir: path.resolve(os.tmpdir(), "api") },
  });

  it("defaults to disabled and to no ALFA cap", () => {
    const c = parseRouterConfig(good());
    assert.equal(c.policy.mode, "disabled");
    assert.equal(c.policy.apiMonthlyCapUsd, null);
    assert.deepEqual(c.claudeCommand, ["claude"]);
  });

  it("never accepts a credential in the file", () => {
    assert.throws(
      () =>
        parseRouterConfig({
          ...good(),
          api: { ...good().api, env: { ANTHROPIC_API_KEY: "real-looking-value" } },
        }),
      /must be empty|credential/,
    );
    assert.throws(
      () =>
        parseRouterConfig({
          ...good(),
          api: { ...good().api, env: { ANTHROPIC_API_KEY: SENTINEL } },
        }),
      /credential|must be empty/,
    );
    assert.throws(
      () =>
        parseRouterConfig({
          ...good(),
          api: { ...good().api, env: { anthropic_auth_token: "x" } },
        }),
      /must be empty|credential/,
    );
    assert.throws(() => parseRouterConfig({ ...good(), note: SENTINEL }), /credential/);
  });

  it("requires the subscription instance to blank an inherited key", () => {
    assert.throws(
      () => parseRouterConfig({ ...good(), subscription: { ...good().subscription, env: {} } }),
      /empty string/,
    );
  });

  it("requires distinct instances and absolute paths", () => {
    assert.throws(
      () =>
        parseRouterConfig({ ...good(), api: { ...good().api, instanceId: "claude-subscription" } }),
      /different/,
    );
    assert.throws(() => parseRouterConfig({ ...good(), stateDir: "relative" }), /absolute/);
    assert.throws(
      () =>
        parseRouterConfig({
          ...good(),
          subscription: { ...good().subscription, configDir: "~/x" },
        }),
      /absolute/,
    );
  });

  it("represents unlimited as null and rejects anything else, including Infinity", () => {
    assert.equal(parsePolicy({ apiMonthlyCapUsd: null }).apiMonthlyCapUsd, null);
    for (const bad of [100, 0, Infinity, "unlimited", undefined]) {
      assert.throws(() => parsePolicy({ apiMonthlyCapUsd: bad }), /must be null/);
    }
  });

  it("bounds every retry and timing setting so nothing can loop forever", () => {
    assert.throws(() => parsePolicy({ maxTransientRetries: Infinity }), /integer/);
    assert.throws(() => parsePolicy({ maxTransientRetries: 11 }), /integer/);
    assert.throws(() => parsePolicy({ maxTransientRetries: -1 }), /integer/);
    assert.throws(() => parsePolicy({ backoffBaseMs: 0 }), /integer/);
    assert.throws(() => parsePolicy({ backoffBaseMs: 60_000, backoffMaxMs: 1_000 }), /integer/);
    assert.throws(() => parsePolicy({ maxDeliveryAttempts: 0 }), /integer/);
    assert.throws(() => parsePolicy({ maxFallbackSwitchesPerTask: 99 }), /integer/);
    assert.throws(() => parsePolicy({ mode: "yolo" }), /mode/);
    assert.equal(DEFAULT_POLICY.mode, "disabled");
  });
});

describe("auth probe environment", () => {
  const instance = {
    instanceId: "i",
    role: "subscription",
    configDir: path.resolve(os.tmpdir(), "sub"),
  } as const;

  it("scopes the empty key and config dir to the instance without touching the host environment", () => {
    const host = { ANTHROPIC_API_KEY: SENTINEL, PATH: "/bin" };
    const env = buildInstanceEnv(host, { ...instance, env: { ANTHROPIC_API_KEY: "" } });
    assert.equal(env.ANTHROPIC_API_KEY, "");
    assert.equal(env.CLAUDE_CONFIG_DIR, instance.configDir);
    assert.equal(env.PATH, "/bin");
    assert.equal(host.ANTHROPIC_API_KEY, SENTINEL, "the host environment is not modified");
  });

  it("drops case variants of an overridden name, as Windows reads names case-insensitively", () => {
    const env = buildInstanceEnv(
      { anthropic_api_key: SENTINEL },
      { ...instance, env: { ANTHROPIC_API_KEY: "" } },
    );
    assert.deepEqual(
      Object.keys(env).filter((k) => k.toUpperCase() === "ANTHROPIC_API_KEY"),
      ["ANTHROPIC_API_KEY"],
    );
    assert.equal(env.ANTHROPIC_API_KEY, "");
  });
});

describe("verify CLI", () => {
  const configFor = (root: string, login: boolean) => {
    const sub = path.join(root, "sub");
    const api = path.join(root, "api");
    fs.mkdirSync(sub);
    fs.mkdirSync(api);
    if (login) fs.writeFileSync(path.join(sub, "login.json"), "{}");
    const file = path.join(root, "router.json");
    fs.writeFileSync(
      file,
      JSON.stringify({
        environmentId: "env-1",
        stateDir: path.join(root, "state"),
        notificationsFile: path.join(root, "n.jsonl"),
        claudeCommand: [process.execPath, path.join(here, "fixtures", "fake-claude.mjs")],
        subscription: {
          instanceId: "claude-subscription",
          configDir: sub,
          env: { ANTHROPIC_API_KEY: "" },
        },
        api: { instanceId: "claudeAgent", configDir: api },
      }),
    );
    return file;
  };

  const run = async (file: string) => {
    const lines: Array<string> = [];
    const previous = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = SENTINEL;
    try {
      const code = await main(["verify", "--config", file], (l) => lines.push(l));
      return { code, out: lines.join("\n") };
    } finally {
      if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = previous;
    }
  };

  it("is ready when the subscription instance is signed in and the API instance uses the host key", async () => {
    const { code, out } = await run(configFor(tmp(), true));
    const report = JSON.parse(out);
    assert.equal(code, 0, out);
    assert.deepEqual(
      [report.ready, report.subscription.source, report.api.source],
      [true, "subscription", "api_key"],
    );
    assert.ok(!out.includes(SENTINEL));
  });

  it("is not ready before native login, and says why, with the inherited key kept out of the subscription instance", async () => {
    const { code, out } = await run(configFor(tmp(), false));
    const report = JSON.parse(out);
    assert.equal(code, 1);
    assert.equal(report.ready, false);
    assert.ok(report.subscription.reasons.includes("not_logged_in"));
    assert.ok(
      !report.subscription.reasons.includes("subscription_instance_would_bill_api_key"),
      "scoped empty key took effect",
    );
    assert.equal(report.api.verified, true);
    assert.ok(!out.includes(SENTINEL));
  });

  it("is not ready when the probe cannot run", async () => {
    const root = tmp();
    const file = configFor(root, true);
    const cfg = JSON.parse(fs.readFileSync(file, "utf8"));
    cfg.claudeCommand = [process.execPath, path.join(root, "missing.mjs")];
    fs.writeFileSync(file, JSON.stringify(cfg));
    const { code, out } = await run(file);
    assert.equal(code, 1);
    assert.ok(JSON.parse(out).subscription.reasons.includes("no_auth_facts"));
  });

  it("reports a bad config and usage errors without a stack trace or secret", async () => {
    const lines: Array<string> = [];
    assert.equal(await main([], (l) => lines.push(l)), 2);
    assert.equal(
      await main(["verify", "--config", path.join(tmp(), "none.json")], (l) => lines.push(l)),
      2,
    );
    assert.ok(lines.every((l) => !l.includes("    at ")));
  });
});
