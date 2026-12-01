import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { saveCredential } from "../../alfa-event-monitor/src/credential-store.ts";
import { FakeT3, TOKEN, URL_ } from "../../alfa-event-monitor/test/fake-server.ts";
import { PROJECT } from "../../alfa-event-monitor/test/harness.ts";
import {
  runSupervisor,
  supervisorPaths,
  type SupervisorConfig,
  type SupervisorDeps,
} from "../src/pilot-supervisor.ts";
import { parseRunEvents } from "../src/shadow-input.ts";

/**
 * The continuous supervisor, proven on synthetic fixtures only: a fake T3, a synthetic credential, an injected
 * clock and sleep (nothing really waits), and for the process-level cases a dead loopback port. No real
 * credential, session, server, state, scheduler or service is involved.
 */
const ENV_UUID = "11111111-2222-4333-8444-555555555555";
const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const made: Array<string> = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-sup-"));
  made.push(dir);
  return dir;
};

const credential = (file: string, url: string) =>
  saveCredential(file, {
    version: 1,
    issuer: new URL(url).origin,
    resource: url,
    scope: "orchestration:read",
    accessToken: TOKEN,
    issuedAt: new Date(T0).toISOString(),
    expiresAt: new Date(T0 + 30 * 86_400_000).toISOString(),
  });

const rig = (over: Partial<SupervisorConfig> = {}) => {
  const root = tmp();
  const dir = path.join(root, "run");
  const credentialFile = path.join(root, "credential.json");
  credential(credentialFile, URL_);
  const fake = new FakeT3();
  fake.addThread({ threadId: "t-seed", projectId: PROJECT });
  const clock = { ms: T0 };
  const sleeps: Array<number> = [];
  let stop = false;
  const hooks: { onSleep: (n: number) => void } = { onSleep: () => undefined };
  const deps: SupervisorDeps = {
    fetch: (input, init) => fake.fetch(input, init),
    now: () => new Date(clock.ms),
    random: () => 0.5,
    sleep: async (ms) => {
      sleeps.push(ms);
      hooks.onSleep(sleeps.length);
      clock.ms += ms;
    },
    stopRequested: () => stop,
  };
  const config: SupervisorConfig = {
    dir,
    monitorEnv: {
      T3_MONITOR_MCP_URL: URL_,
      T3_MONITOR_CREDENTIAL_FILE: credentialFile,
      T3_MONITOR_PROJECT_IDS: PROJECT,
      T3_MONITOR_ENVIRONMENT_ID: ENV_UUID,
      T3_MONITOR_STRICT: "1",
      T3_MONITOR_STATE_FILE: path.join(dir, "monitor-state.json"),
      T3_MONITOR_NOTIFY_FILE: path.join(dir, "notifications.jsonl"),
    },
    environmentId: ENV_UUID,
    projectId: PROJECT,
    tickMs: 60_000,
    maxTicks: 3,
    maxRuntimeMs: 8 * 3_600_000,
    backoff: { baseMs: 1_000, maxMs: 4_000, maxFailures: 4 },
    maxAgeMin: 30,
    auditMaxBytes: 1024 * 1024,
    logMaxBytes: 5 * 1024 * 1024,
    keep: 3,
    ...over,
  };
  const paths = supervisorPaths(dir);
  const iso = () => new Date(clock.ms).toISOString();
  return {
    root,
    dir,
    fake,
    clock,
    sleeps,
    hooks,
    deps,
    config,
    paths,
    iso,
    stop: () => (stop = true),
    run: (cfg: SupervisorConfig = config) => runSupervisor(cfg, deps),
    audit: () =>
      fs.existsSync(paths.audit)
        ? fs
            .readFileSync(paths.audit, "utf8")
            .trim()
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l) as Record<string, any>)
        : [],
    status: () => JSON.parse(fs.readFileSync(paths.status, "utf8")) as Record<string, any>,
    events: () => {
      const parsed = parseRunEvents(JSON.parse(fs.readFileSync(paths.events, "utf8")));
      assert.ok(parsed.ok);
      return parsed.value.events;
    },
  };
};

describe("a healthy run", () => {
  it("polls, feeds and audits each tick, sleeps between ticks, and ends cleanly at its bound", async () => {
    const r = rig();
    r.hooks.onSleep = (n) => {
      if (n === 1) {
        r.fake.addThread({ threadId: "thread-secret-id", projectId: PROJECT });
        r.fake.settled("thread-secret-id", "run-secret-id", "failed", r.iso());
      }
    };
    const result = await r.run();
    assert.deepEqual(result, { reason: "max_ticks", ticks: 3, lastTickOk: true });
    assert.deepEqual(
      r.sleeps,
      [60_000, 60_000],
      "a floor between ticks: no busy loop, none after the last",
    );
    const audit = r.audit();
    assert.equal(audit.length, 3);
    assert.deepEqual(
      audit.map((a) => a.cycle.ok),
      [true, true, true],
    );
    assert.equal(audit[1]!.feed.accepted, 1);
    assert.equal(audit[2]!.readiness.ready, true, JSON.stringify(audit[2]!.readiness));
    assert.equal(r.events().length, 1);
    const status = r.status();
    assert.equal(status.state, "stopped");
    assert.equal(status.reason, "max_ticks");
    assert.equal(fs.existsSync(r.paths.lock), false, "the lock is released");
    r.fake.assertReadOnly();
  });

  it("writes counts and labels only: no id, no token, no path", async () => {
    const r = rig();
    r.hooks.onSleep = (n) => {
      if (n === 1) {
        r.fake.addThread({
          threadId: "thread-secret-id",
          projectId: PROJECT,
          title: "secret-title",
        });
        r.fake.settled("thread-secret-id", "run-secret-id", "failed", r.iso());
      }
    };
    await r.run();
    const text = fs.readFileSync(r.paths.audit, "utf8") + fs.readFileSync(r.paths.status, "utf8");
    for (const secret of [
      "thread-secret-id",
      "run-secret-id",
      "secret-title",
      TOKEN,
      r.root,
      PROJECT,
    ]) {
      assert.equal(text.includes(secret), false, `leaked ${secret}`);
    }
  });

  it("stops at its maximum runtime", async () => {
    const r = rig({ maxTicks: null, maxRuntimeMs: 120_000 });
    const result = await r.run();
    assert.equal(result.reason, "max_runtime");
    // The bound is checked after each tick: ticks at 0, 60 and 120 seconds, and the third reaches it.
    assert.equal(result.ticks, 3);
  });
});

describe("failure: bounded retry with backoff, and no busy loop", () => {
  it("an unreachable server backs off exponentially to a cap, then stops", async () => {
    const r = rig({ maxTicks: 20 });
    r.fake.offline = true;
    const result = await r.run();
    assert.deepEqual(result, { reason: "too_many_failures", ticks: 4, lastTickOk: false });
    assert.deepEqual(
      r.sleeps,
      [1_000, 2_000, 4_000],
      "base, doubled, capped; none after giving up",
    );
    assert.equal(
      fs.existsSync(path.join(r.dir, "notifications.jsonl")),
      false,
      "no log without contact",
    );
    const last = r.audit().at(-1)!;
    assert.ok(last.readiness.blockers.includes("monitor_poll_time_unknown_run_the_monitor"));
    assert.equal(last.readiness.ready, false);
  });

  it("recovers: the streak resets and the normal tick returns", async () => {
    const r = rig({ maxTicks: 5 });
    r.fake.offline = true;
    r.hooks.onSleep = (n) => {
      if (n === 2) r.fake.offline = false;
    };
    const result = await r.run();
    assert.equal(result.reason, "max_ticks");
    assert.deepEqual(r.sleeps, [1_000, 2_000, 60_000, 60_000]);
    assert.deepEqual(
      r.audit().map((a) => a.failures),
      [1, 2, 0, 0, 0],
    );
    assert.equal(r.audit().at(-1)!.readiness.ready, true);
  });

  it("a feed that cannot write counts as a failed tick and is bounded too", async () => {
    const r = rig({ maxTicks: 10, backoff: { baseMs: 1_000, maxMs: 4_000, maxFailures: 2 } });
    fs.mkdirSync(r.dir, { recursive: true });
    fs.mkdirSync(r.paths.events, { recursive: true });
    const result = await r.run();
    assert.equal(result.reason, "too_many_failures");
    assert.equal(r.audit()[0]!.feed.exit, "error");
  });
});

describe("a stop is honest", () => {
  it("a rejected credential halts at once, with no further tick or sleep", async () => {
    const r = rig();
    r.fake.rejectCredential = true;
    const result = await r.run();
    assert.deepEqual(
      { reason: result.reason, ticks: result.ticks },
      { reason: "halted", ticks: 1 },
    );
    assert.deepEqual(r.sleeps, []);
    assert.equal(r.status().reason, "halted");
  });

  it("a credential that expires mid-run halts the next tick instead of retrying", async () => {
    const r = rig({ maxTicks: 5 });
    r.hooks.onSleep = (n) => {
      if (n === 1) r.clock.ms += 31 * 86_400_000;
    };
    const result = await r.run();
    assert.equal(result.reason, "halted");
    assert.equal(result.ticks, 2);
    assert.ok(r.audit().at(-1)!.cycle.halted);
  });

  it("an already-expired credential refuses to start", async () => {
    const r = rig();
    r.clock.ms += 31 * 86_400_000;
    const result = await r.run();
    assert.deepEqual(result, { reason: "bad_config", ticks: 0, lastTickOk: null });
    assert.equal(fs.existsSync(r.paths.lock), false);
  });

  it("strict mode is enforced: a label for the environment id is a bad configuration", async () => {
    const r = rig();
    const result = await r.run({
      ...r.config,
      monitorEnv: { ...r.config.monitorEnv, T3_MONITOR_ENVIRONMENT_ID: "a-label" },
    });
    assert.equal(result.reason, "bad_config");
  });

  it("a STOP request ends it after the tick, and a restart resumes without reprocessing", async () => {
    const r = rig({ maxTicks: 50 });
    r.hooks.onSleep = (n) => {
      if (n === 1) {
        r.fake.addThread({ threadId: "t-a", projectId: PROJECT });
        r.fake.settled("t-a", "run-a", "failed", r.iso());
        fs.writeFileSync(r.paths.stop, "stop");
      }
    };
    const first = await r.run();
    assert.equal(first.reason, "stopped");
    assert.equal(fs.existsSync(r.paths.stop), false, "the request is cleared");
    assert.equal(fs.existsSync(r.paths.lock), false);

    r.hooks.onSleep = () => undefined;
    const polls = r.fake.calls.length;
    const second = await r.run({ ...r.config, maxTicks: 2 });
    assert.equal(second.reason, "max_ticks");
    const resumed = r.fake.calls
      .slice(polls)
      .filter((c) => c.method === "events/poll")
      .map((c) => c.params.cursor);
    assert.ok(
      resumed.every((cursor) => typeof cursor === "string"),
      "resumed from the saved cursor, not from now",
    );
    assert.equal(r.events().length, 1, "the same event, once");
    const failures = fs
      .readFileSync(path.join(r.dir, "notifications.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter((l) => l.includes("turn_failed"));
    assert.equal(failures.length, 1);
  });

  it("a signal-style stop request is honoured the same way", async () => {
    const r = rig({ maxTicks: 50 });
    r.hooks.onSleep = () => r.stop();
    const result = await r.run();
    assert.equal(result.reason, "stopped");
    assert.equal(result.ticks, 1);
  });
});

describe("single writer", () => {
  it("refuses while a live process holds the directory, and writes nothing", async () => {
    const r = rig();
    fs.mkdirSync(r.dir, { recursive: true });
    fs.writeFileSync(r.paths.lock, String(process.pid));
    const result = await r.run();
    assert.equal(result.reason, "already_running");
    assert.equal(fs.existsSync(r.paths.audit), false);
    assert.equal(
      fs.readFileSync(r.paths.lock, "utf8"),
      String(process.pid),
      "the holder's lock is left alone",
    );
  });

  it("takes over a lock left by a process that no longer exists", async () => {
    const r = rig();
    fs.mkdirSync(r.dir, { recursive: true });
    fs.writeFileSync(r.paths.lock, "2147483646");
    assert.equal((await r.run()).reason, "max_ticks");
  });

  it("the monitor's own state lock also holds: a second supervisor on the same state cannot run", async () => {
    const r = rig();
    r.hooks.onSleep = () => undefined;
    const first = r.run();
    const second = r.run({ ...r.config, dir: r.dir });
    const results = await Promise.all([first, second]);
    assert.ok(results.some((x) => x.reason === "already_running"));
  });
});

describe("bounded growth, replay and gaps", () => {
  it("rotates the log (only once the feed has read it all), the audit and the monitor log, losing no event", async () => {
    const r = rig({ maxTicks: 8, logMaxBytes: 400, auditMaxBytes: 600, keep: 2 });
    r.hooks.onSleep = (n) => {
      r.fake.addThread({ threadId: `t-${n}`, projectId: PROJECT });
      r.fake.settled(`t-${n}`, `run-${n}`, "failed", r.iso());
    };
    const result = await r.run();
    assert.equal(result.reason, "max_ticks");
    const names = fs.readdirSync(r.dir);
    assert.ok(names.includes("notifications.jsonl.1"), "the log was rotated");
    assert.ok(
      !names.includes("notifications.jsonl.3") && !names.includes("audit.jsonl.3"),
      "no more than `keep` old files",
    );
    assert.ok(names.includes("audit.jsonl.1"));
    assert.ok(
      fs.existsSync(path.join(r.dir, "notifications.jsonl")),
      "a current log always exists",
    );
    assert.equal(r.events().length, 7, "every event published during the run reached the feed");
    for (const name of names.filter((n) => /\.\d$/u.test(n))) {
      assert.ok(fs.statSync(path.join(r.dir, name)).size < 3_000, `${name} stays small`);
    }
  });

  it("a server restart is a gap: reconciled, reported, and the supervisor carries on healthy", async () => {
    const r = rig({ maxTicks: 3 });
    r.fake.addThread({
      threadId: "t-g",
      projectId: PROJECT,
      status: "completed",
      latestRunId: "run-0",
    });
    r.hooks.onSleep = (n) => {
      if (n === 1) {
        r.fake.restart();
        r.fake.settled("t-g", "run-g", "failed", r.iso(), { publish: false });
      }
    };
    const result = await r.run();
    assert.equal(result.lastTickOk, true);
    const log = fs.readFileSync(path.join(r.dir, "notifications.jsonl"), "utf8");
    assert.match(log, /monitor_gap_reconciled/u);
    assert.match(log, /turn_failed/u);
    assert.equal(r.events().length, 1);
  });

  it("older monitor state restored after a crash repeats a notice; the feed still counts it once", async () => {
    const r = rig();
    await r.run({ ...r.config, maxTicks: 1 });
    const savedState = fs.readFileSync(r.config.monitorEnv.T3_MONITOR_STATE_FILE!, "utf8");
    r.fake.addThread({ threadId: "t-c", projectId: PROJECT });
    r.fake.settled("t-c", "run-c", "failed", r.iso());
    r.clock.ms += 60_000;
    await r.run({ ...r.config, maxTicks: 1 });
    // The crash: the notice reached the log, but the monitor's state on disk is from before it.
    fs.writeFileSync(r.config.monitorEnv.T3_MONITOR_STATE_FILE!, savedState);
    r.clock.ms += 60_000;
    await r.run({ ...r.config, maxTicks: 1 });
    const lines = fs
      .readFileSync(path.join(r.dir, "notifications.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter((l) => l.includes("turn_failed"));
    assert.ok(lines.length >= 2, "the notice was repeated");
    assert.equal(new Set(lines.map((l) => JSON.parse(l).id)).size, 1, "with one id");
    assert.equal(r.events().length, 1, "and counted once");
  });

  it("an unresolved stale ask makes readiness say so on every tick", async () => {
    const r = rig({ maxTicks: 2 });
    r.hooks.onSleep = (n) => {
      if (n === 1) {
        r.fake.addThread({ threadId: "t-ask", projectId: PROJECT });
        r.fake.needsInput("t-ask", "req-1", r.iso(), { kind: "approval" });
        r.clock.ms += 50 * 3_600_000;
      }
    };
    await r.run();
    const last = r.audit().at(-1)!;
    assert.ok(
      last.readiness.blockers.includes("blocked_run_unresolved_over_limit"),
      JSON.stringify(last.readiness),
    );
  });
});

describe("the CLI, as a process, on a dead loopback only", () => {
  const cli = fileURLToPath(new URL("../src/pilot-supervisor-cli.ts", import.meta.url));
  const deadUrl = async () => {
    const server = http.createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    return `http://127.0.0.1:${port}/mcp`;
  };
  const exec = (args: Array<string>, env: Record<string, string> = {}) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [cli, ...args],
        { env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ...env } },
        (error, stdout, stderr) =>
          resolve({
            code: error === null ? 0 : ((error as { code?: number }).code ?? 1),
            stdout,
            stderr,
          }),
      );
    });
  const setup = async () => {
    const root = tmp();
    const url = await deadUrl();
    const credentialFile = path.join(root, "credential.json");
    const now = Date.now();
    saveCredential(credentialFile, {
      version: 1,
      issuer: new URL(url).origin,
      resource: url,
      scope: "orchestration:read",
      accessToken: TOKEN,
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 30 * 86_400_000).toISOString(),
    });
    const dir = path.join(root, "run");
    const start = (extra: Array<string> = []) =>
      exec([
        "start",
        "--dir",
        dir,
        "--mcp-url",
        url,
        "--environment",
        ENV_UUID,
        "--project",
        PROJECT,
        "--credential-file",
        credentialFile,
        ...extra,
      ]);
    return { root, dir, url, credentialFile, start };
  };

  it("start, status, stop request and restart: one tick against a dead server is exit 4, never a healthy finish", async () => {
    const s = await setup();
    const first = await s.start(["--max-ticks", "1"]);
    assert.equal(first.code, 4, first.stderr);
    assert.deepEqual(JSON.parse(first.stdout), {
      report: "alfa-control-tower-pilot-supervisor",
      reason: "max_ticks",
      ticks: 1,
      lastTickOk: false,
    });
    assert.equal(fs.existsSync(path.join(s.dir, "supervisor.lock")), false);

    const status = await exec(["status", "--dir", s.dir]);
    const report = JSON.parse(status.stdout);
    assert.deepEqual(
      {
        state: report.state,
        lock: report.lock,
        ticks: report.ticks,
        lastTickOk: report.lastTickOk,
      },
      { state: "stopped", lock: "free", ticks: 1, lastTickOk: false },
    );
    assert.equal(status.stdout.includes(s.root), false, "no path in the status");

    const stop = await exec(["stop", "--dir", s.dir]);
    assert.equal(stop.code, 0);
    assert.ok(fs.existsSync(path.join(s.dir, "STOP")));
    const restart = await s.start(["--max-ticks", "1"]);
    assert.equal(
      restart.code,
      4,
      "a leftover stop request does not stop a start the person asked for",
    );
    assert.equal(fs.existsSync(path.join(s.dir, "STOP")), false);
  });

  it("reports a crashed supervisor honestly and sees a held lock", async () => {
    const s = await setup();
    await s.start(["--max-ticks", "1"]);
    const statusFile = path.join(s.dir, "status.json");
    const status = JSON.parse(fs.readFileSync(statusFile, "utf8"));
    fs.writeFileSync(statusFile, JSON.stringify({ ...status, state: "running", reason: null }));
    fs.writeFileSync(path.join(s.dir, "supervisor.lock"), "2147483646");
    assert.equal(
      JSON.parse((await exec(["status", "--dir", s.dir])).stdout).state,
      "crashed_or_killed",
    );
    fs.writeFileSync(path.join(s.dir, "supervisor.lock"), String(process.pid));
    const held = await s.start(["--max-ticks", "1"]);
    assert.equal(held.code, 5);
  });

  it("refuses unsafe or malformed starts with exit 2 and creates nothing", async () => {
    const s = await setup();
    const cases: Array<[string, Array<string>, Record<string, string>, string]> = [
      ["a bare token in the environment", [], { T3_MONITOR_TOKEN: "x" }, "T3_MONITOR_TOKEN"],
      ["a tick below the floor", ["--tick-seconds", "5"], {}, "out of range"],
      ["a runtime above the cap", ["--max-runtime-minutes", "99999"], {}, "out of range"],
    ];
    for (const [name, extra, env, text] of cases) {
      const result = await exec(
        [
          "start",
          "--dir",
          s.dir,
          "--mcp-url",
          s.url,
          "--environment",
          ENV_UUID,
          "--project",
          PROJECT,
          "--credential-file",
          s.credentialFile,
          ...extra,
        ],
        env,
      );
      assert.equal(result.code, 2, name);
      assert.ok(result.stderr.includes(text), `${name}: ${result.stderr}`);
    }
    const guarded = path.join(s.root, ".t3", "scratch", "x", ".T3", "UserData", "pilot");
    const inside = await exec([
      "start",
      "--dir",
      guarded,
      "--mcp-url",
      s.url,
      "--environment",
      ENV_UUID,
      "--project",
      PROJECT,
      "--credential-file",
      s.credentialFile,
    ]);
    assert.equal(inside.code, 2);
    assert.match(inside.stderr, /directory_inside_t3_userdata/u);
    fs.mkdirSync(path.join(s.root, "plain"));
    const adopt = await exec([
      "start",
      "--dir",
      path.join(s.root, "plain"),
      "--mcp-url",
      s.url,
      "--environment",
      ENV_UUID,
      "--project",
      PROJECT,
      "--credential-file",
      s.credentialFile,
    ]);
    assert.match(adopt.stderr, /not_a_pilot_directory|not a pilot directory/u);
    assert.equal(adopt.code, 2);
    const noEnv = await exec([
      "start",
      "--dir",
      s.dir,
      "--mcp-url",
      s.url,
      "--environment",
      "label",
      "--project",
      PROJECT,
      "--credential-file",
      s.credentialFile,
    ]);
    assert.equal(noEnv.code, 2);
    const twoProjects = await exec([
      "start",
      "--dir",
      s.dir,
      "--mcp-url",
      s.url,
      "--environment",
      ENV_UUID,
      "--project",
      "a,b",
      "--credential-file",
      s.credentialFile,
    ]);
    assert.equal(twoProjects.code, 2);
    assert.equal(fs.existsSync(s.dir), false);
  });
});
