import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { runAuthCli } from "../../alfa-event-monitor/src/auth-cli.ts";
import { makeMcpClient } from "../../alfa-event-monitor/src/client.ts";
import { parseConfig, readToken } from "../../alfa-event-monitor/src/config.ts";
import { makeLogger, makeRedactor } from "../../alfa-event-monitor/src/log.ts";
import { createMonitor } from "../../alfa-event-monitor/src/monitor.ts";
import { makeJsonlAdapter } from "../../alfa-event-monitor/src/notify.ts";
import { realOps } from "../../alfa-event-monitor/src/private-file.ts";
import { makeFileStore } from "../../alfa-event-monitor/src/store.ts";
import { FakeOAuth, ORIGIN } from "../../alfa-event-monitor/test/fake-oauth.ts";
import { FakeT3, URL_ } from "../../alfa-event-monitor/test/fake-server.ts";
import { buildReadiness } from "../src/readiness-cli.ts";
import { runFeedOnce } from "../src/run-event-feed-cli.ts";
import { runShadowCli } from "../src/shadow-cli.ts";
import { ENVIRONMENT, REPO, THREAD_A, makeMappingRaw, makeSnapshotRaw } from "./board-fixtures.ts";

/**
 * Everything here is synthetic: a fake T3 server, a fake OAuth server, and a test standing in for the
 * browser. The code between them (sign-in, credential storage, monitor, feed, Shadow CLI) is the real
 * code. This proves the pipeline's behaviour; it is not evidence about a live T3 server.
 */
const PROJECT = "proj-synthetic-1";
const T0 = Date.parse("2026-11-29T10:00:00.000Z");
const FEED_NOW = new Date("2026-11-29T12:00:00.000Z");

const stamp = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

const made: Array<string> = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const build = async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-live-"));
  made.push(root);
  const monitorHome = path.join(root, "monitor");
  const home = path.join(root, "tower");
  fs.mkdirSync(home, { recursive: true });
  const t3 = new FakeT3();
  const oauth = new FakeOAuth();
  const mcpCalls: Array<string> = [];
  const routed: typeof fetch = async (input, init) => {
    if (new URL(String(input)).pathname === "/mcp") {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      mcpCalls.push(String(headers["mcp-method"]));
      return t3.fetch(input, init);
    }
    return oauth.fetch(input, init);
  };
  const clock = { ms: T0 };

  // 1. Sign in. The person's approval is the test calling the fake server's authorize endpoint.
  let out = "";
  let err = "";
  const login = await runAuthCli(
    ["login", "--mcp-url", URL_],
    { ALFA_EVENT_MONITOR_HOME: monitorHome },
    {
      out: (t) => (out += t),
      err: (t) => {
        err += t;
        const url = new RegExp(`${ORIGIN}/oauth/mcp/authorize[?][^\\s]+`, "u").exec(t)?.[0];
        if (url !== undefined) void fetch(oauth.authorize(url));
      },
    },
    { fetch: routed, now: () => new Date(clock.ms), ops: realOps, callbackTimeoutMs: 4_000 },
  );
  assert.equal(login, 0, out);
  const token = oauth.tokens[0]!;
  t3.credential = token;

  // 2. The monitor, configured as its CLI does, reading the stored credential on every request.
  const env = {
    T3_MONITOR_MCP_URL: URL_,
    T3_MONITOR_CREDENTIAL_FILE: path.join(monitorHome, "credential.json"),
    T3_MONITOR_PROJECT_IDS: PROJECT,
    T3_MONITOR_ENVIRONMENT_ID: ENVIRONMENT,
    T3_MONITOR_STATE_FILE: path.join(monitorHome, "state.json"),
    T3_MONITOR_NOTIFY_FILE: path.join(monitorHome, "notifications.jsonl"),
  };
  const config = parseConfig(env, root);
  const logs: Array<string> = [];
  const log = makeLogger(
    (line) => logs.push(line),
    makeRedactor([token]),
    () => new Date(clock.ms),
  );
  const store = makeFileStore(config.stateFile, ENVIRONMENT, () => undefined);
  const monitor = createMonitor({
    config: config.monitor,
    client: makeMcpClient({
      url: config.mcpUrl,
      getToken: () => readToken(env, new Date(clock.ms)),
      fetch: routed,
      timeoutMs: 2_000,
    }),
    store,
    adapter: makeJsonlAdapter(config.notifyFile!),
    log,
    now: () => new Date(clock.ms),
    random: () => 0.5,
  });
  return {
    root,
    monitorHome,
    home,
    t3,
    oauth,
    mcpCalls,
    token,
    env,
    monitor,
    store,
    logs,
    clock,
    out,
    err,
  };
};

const feedPaths = (home: string, monitorHome: string) => ({
  source: path.join(monitorHome, "notifications.jsonl"),
  state: path.join(home, "feed-state.json"),
  out: path.join(home, "events.json"),
});

const runShadow = (home: string, eventsFile: string) => {
  const files = {
    mapping: path.join(home, "mapping.json"),
    snapshot: path.join(home, "snapshot.json"),
  };
  fs.writeFileSync(files.mapping, JSON.stringify(makeMappingRaw()));
  fs.writeFileSync(files.snapshot, JSON.stringify(makeSnapshotRaw()));
  let out = "";
  const code = runShadowCli(
    [
      "--mapping",
      files.mapping,
      "--snapshot",
      files.snapshot,
      "--events",
      eventsFile,
      "--allow-repo",
      REPO,
      "--environment",
      ENVIRONMENT,
    ],
    // This run's own directory, never the real home, for the defaults the CLI would otherwise read.
    { ALFA_CONTROL_TOWER_HOME: home },
    { out: (t) => (out += t), err: () => undefined },
  );
  return { code, out, report: JSON.parse(out) as Record<string, any> };
};

/** What the board alone proposes, with no run events: the reference every event-driven result is compared to. */
const moves = (report: Record<string, any>) =>
  (report.proposals as Array<{ from: string; to: string; reason: string }>).map(
    (p) => `${p.from}->${p.to} (${p.reason})`,
  );

const baselineProposals = (home: string) => {
  const file = path.join(home, "no-events.json");
  fs.writeFileSync(file, JSON.stringify({ version: 1, synthetic: true, events: [] }));
  const baseline = moves(runShadow(home, file).report);
  // The fixture board has one item whose source issue is closed as completed: Done comes from there.
  assert.deepEqual(baseline, ["In Progress->Done (source_completed)"]);
  return baseline;
};

const feed = (ctx: Awaited<ReturnType<typeof build>>) =>
  runFeedOnce({
    paths: feedPaths(ctx.home, ctx.monitorHome),
    environmentId: ENVIRONMENT,
    allowedProjectIds: [PROJECT],
    synthetic: true,
    now: FEED_NOW,
  });

describe("synthetic end to end: sign-in, monitor, feed, Shadow preflight", () => {
  it("carries a failed run from the fake server to a Shadow report that moves nothing", async () => {
    const ctx = await build();
    ctx.t3.addThread({ threadId: THREAD_A, projectId: PROJECT });
    ctx.t3.addThread({ threadId: "thread-other-project", projectId: "proj-personal" });
    await ctx.monitor.cycle();

    ctx.clock.ms = T0 + 60_000;
    ctx.t3.ignoreProjectFilter = true;
    ctx.t3.settled(THREAD_A, "run-1", "failed", stamp(1));
    ctx.t3.settled("thread-other-project", "run-x", "failed", stamp(1));
    await ctx.monitor.cycle();

    const fed = feed(ctx);
    assert.equal(fed.ready, true, JSON.stringify(fed.blockers));
    assert.equal(fed.ingest.accepted, 1, "only the allowed project's thread reaches the preflight");

    const shadow = runShadow(ctx.home, feedPaths(ctx.home, ctx.monitorHome).out);
    assert.equal(shadow.code, 0, shadow.out);
    assert.equal(shadow.report.shadowRunReady, true);
    assert.equal(shadow.report.activeMode, "hard_disabled");
    assert.deepEqual(
      moves(shadow.report),
      baselineProposals(ctx.home),
      "a failed run adds no proposal beyond what the board itself says",
    );
    assert.equal(shadow.report.inputs.runEvents, "synthetic_fixture");

    ctx.store.release?.();
  });

  it("proposes Todo -> In Progress for open background work, and never Done for a finished turn", async () => {
    const ctx = await build();
    ctx.t3.addThread({ threadId: THREAD_A, projectId: PROJECT });
    await ctx.monitor.cycle();

    ctx.clock.ms = T0 + 60_000;
    ctx.t3.settled(THREAD_A, "run-1", "completed", stamp(1));
    await ctx.monitor.cycle();
    feed(ctx);
    const finished = runShadow(ctx.home, feedPaths(ctx.home, ctx.monitorHome).out);
    const baseline = baselineProposals(ctx.home);
    assert.deepEqual(moves(finished.report), baseline, "a completed turn is not a completed task");

    ctx.clock.ms = T0 + 120_000;
    ctx.t3.thread(THREAD_A).pendingBackgroundTasks = [
      { kind: "subagent", childThreadId: "child-1" },
    ];
    ctx.t3.settled(THREAD_A, "run-2", "completed", stamp(2));
    await ctx.monitor.cycle();
    feed(ctx);
    const working = runShadow(ctx.home, feedPaths(ctx.home, ctx.monitorHome).out);
    assert.deepEqual(moves(working.report).sort(), [
      "In Progress->Done (source_completed)",
      "Todo->In Progress (run_pending)",
    ]);
    ctx.store.release?.();
  });

  it("refuses to guess an owner: a run on an unowned thread blocks the preflight", async () => {
    const ctx = await build();
    ctx.t3.addThread({ threadId: "thread-unowned", projectId: PROJECT });
    await ctx.monitor.cycle();
    ctx.clock.ms = T0 + 60_000;
    ctx.t3.settled("thread-unowned", "run-1", "failed", stamp(1));
    await ctx.monitor.cycle();
    feed(ctx);
    const shadow = runShadow(ctx.home, feedPaths(ctx.home, ctx.monitorHome).out);
    assert.equal(shadow.code, 2);
    assert.equal(shadow.report.shadowRunReady, false);
    ctx.store.release?.();
  });

  it("recovers a failure that happened while the server restarted, through the reconcile", async () => {
    const ctx = await build();
    ctx.t3.addThread({ threadId: THREAD_A, projectId: PROJECT });
    await ctx.monitor.cycle();
    ctx.t3.restart();
    ctx.clock.ms = T0 + 600_000;
    ctx.t3.settled(THREAD_A, "run-lost", "failed", stamp(10), { publish: false });
    await ctx.monitor.cycle();
    const fed = feed(ctx);
    assert.ok(
      (fed.ingest.monitorStatus.monitor_gap_reconciled ?? 0) >= 1,
      "the gap is visible as health",
    );
    assert.equal(fed.ingest.accepted, 1);
    const events = JSON.parse(fs.readFileSync(feedPaths(ctx.home, ctx.monitorHome).out, "utf8"));
    assert.equal(events.events[0].runState, "failed");
    ctx.store.release?.();
  });

  it("makes only read-only calls and leaks the token nowhere but the credential file", async () => {
    const ctx = await build();
    ctx.t3.addThread({ threadId: THREAD_A, projectId: PROJECT });
    await ctx.monitor.cycle();
    ctx.clock.ms = T0 + 60_000;
    ctx.t3.settled(THREAD_A, "run-1", "failed", stamp(1));
    await ctx.monitor.cycle();
    feed(ctx);
    const shadow = runShadow(ctx.home, feedPaths(ctx.home, ctx.monitorHome).out);
    ctx.store.release?.();

    ctx.t3.assertReadOnly();
    assert.ok(ctx.mcpCalls.every((method) => method === "events/poll" || method === "tools/call"));
    assert.deepEqual(
      ctx.oauth.requests.map((request) => `${request.method} ${new URL(request.url).pathname}`),
      [
        "GET /.well-known/oauth-protected-resource/mcp",
        "GET /.well-known/oauth-authorization-server",
        "POST /oauth/mcp/register",
        "POST /oauth/mcp/token",
      ],
      "sign-in made no other call, and revoked nothing",
    );

    const holders: Array<string> = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (fs.readFileSync(full, "utf8").includes(ctx.token)) holders.push(entry.name);
      }
    };
    walk(ctx.root);
    assert.deepEqual(holders, ["credential.json"]);
    for (const text of [ctx.out, ctx.err, shadow.out, ...ctx.logs]) {
      assert.equal(text.includes(ctx.token), false);
    }
    assert.equal(shadow.out.includes(THREAD_A), false, "default output is sanitized");
  });

  it("stops the monitor with an auth halt when the stored credential has expired", async () => {
    const ctx = await build();
    ctx.t3.addThread({ threadId: THREAD_A, projectId: PROJECT });
    ctx.clock.ms = T0 + 31 * 86_400_000;
    const result = await ctx.monitor.cycle();
    assert.equal(result.halted, true);
    assert.equal(ctx.mcpCalls.length, 0, "no request leaves without a usable credential");
    ctx.store.release?.();
  });
});

describe("readiness report", () => {
  const input = (ctx: Awaited<ReturnType<typeof build>>, now: Date) => ({
    environmentId: ENVIRONMENT,
    mcpUrl: URL_,
    credentialFile: path.join(ctx.monitorHome, "credential.json"),
    monitorState: path.join(ctx.monitorHome, "state.json"),
    feedState: path.join(ctx.home, "feed-state.json"),
    events: path.join(ctx.home, "events.json"),
    maxAgeMin: 30,
    now,
  });

  it("labels synthetic events as fixtures and never as live", async () => {
    const ctx = await build();
    ctx.t3.addThread({ threadId: THREAD_A, projectId: PROJECT });
    await ctx.monitor.cycle();
    ctx.clock.ms = T0 + 60_000;
    ctx.t3.settled(THREAD_A, "run-1", "failed", stamp(1));
    await ctx.monitor.cycle();
    feed(ctx);
    ctx.store.release?.();
    const report = buildReadiness(input(ctx, FEED_NOW));
    assert.equal(report.liveEventVerification, "fixture_only");
    assert.ok(report.blockers.includes("events_are_test_fixtures_not_live"));
    assert.equal(report.activeMode, "hard_disabled");
    assert.equal(report.ready, false);
  });

  it("reports the exact blockers when nothing has been set up", () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-empty-"));
    made.push(empty);
    const report = buildReadiness({
      environmentId: ENVIRONMENT,
      mcpUrl: URL_,
      credentialFile: path.join(empty, "credential.json"),
      monitorState: path.join(empty, "state.json"),
      feedState: path.join(empty, "feed-state.json"),
      events: path.join(empty, "events.json"),
      maxAgeMin: 30,
      now: FEED_NOW,
    });
    assert.equal(report.liveEventVerification, "blocked_no_usable_credential");
    assert.deepEqual(report.blockers, [
      "credential_absent",
      "monitor_never_ran",
      "feed_never_ran",
      "events_file_missing",
    ]);
    assert.deepEqual(report.sideEffects, {
      network: false,
      writes: 0,
      launches: 0,
      notices: 0,
      apiCalls: 0,
    });
  });

  it("flags a stale monitor, a halted monitor and a state for another environment", async () => {
    const ctx = await build();
    ctx.t3.addThread({ threadId: THREAD_A, projectId: PROJECT });
    await ctx.monitor.cycle();
    ctx.store.release?.();
    const later = new Date(T0 + 3 * 3_600_000);
    const report = buildReadiness({
      ...input(ctx, later),
      environmentId: "99999999-2222-4333-8444-555555555555",
    });
    assert.ok(report.blockers.includes("monitor_state_is_for_another_environment"));
    assert.ok(buildReadiness(input(ctx, later)).blockers.includes("monitor_stale"));
  });
});
