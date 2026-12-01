import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { runReadinessCli } from "../src/readiness-cli.ts";
import { runFeedCli } from "../src/run-event-feed-cli.ts";

/**
 * Monitor, feed and readiness must read the same explicit files. The monitor is told its files by
 * T3_MONITOR_STATE_FILE and T3_MONITOR_NOTIFY_FILE; a pilot that named its state "monitor-state.json" once
 * got a readiness report that looked for "state.json". Precedence is: the command's flag, then the monitor's own
 * variable, then the default.
 */
const ENV = "11111111-2222-4333-8444-555555555555";
const NOW = new Date("2026-12-01T12:00:00.000Z");
const made: Array<string> = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-prec-"));
  made.push(dir);
  return dir;
};

const state = (environmentId = ENV) => ({
  environmentId,
  cursors: { a: "e.1", b: "e.1", c: "e.1" },
  health: { status: "ok", consecutiveFailures: 0, haltedReason: null },
  lastPollOkAt: NOW.toISOString(),
  lastReconcileAt: NOW.toISOString(),
  outbox: [],
  deadLetters: [],
});

const readiness = (args: Array<string>, env: Record<string, string>) => {
  let out = "";
  const code = runReadinessCli(
    ["--environment", ENV, "--mcp-url", "https://t3.example.invalid/mcp", ...args],
    env,
    { out: (t) => (out += t), err: () => undefined },
    () => NOW,
  );
  return {
    code,
    report: JSON.parse(out) as {
      blockers: Array<string>;
      stages: { monitor: Record<string, unknown> };
    },
  };
};

describe("readiness reads the file the monitor was told to use", () => {
  it("honours T3_MONITOR_STATE_FILE when the flag is absent, whatever the file is called", () => {
    const dir = scratch();
    const named = path.join(dir, "monitor-state.json");
    fs.writeFileSync(named, JSON.stringify(state()));
    const home = { ALFA_CONTROL_TOWER_HOME: dir, ALFA_EVENT_MONITOR_HOME: dir };
    const without = readiness([], home);
    assert.equal(
      without.report.stages.monitor.state,
      "absent",
      "the default name is state.json, which is not there",
    );
    assert.ok(without.report.blockers.includes("monitor_never_ran"));
    const withEnv = readiness([], { ...home, T3_MONITOR_STATE_FILE: named });
    assert.equal(withEnv.report.stages.monitor.state, "present");
    assert.equal(withEnv.report.stages.monitor.environmentMatches, true);
    assert.equal(withEnv.report.blockers.includes("monitor_never_ran"), false);
  });

  it("an explicit flag beats the variable, and the variable beats the default", () => {
    const dir = scratch();
    const viaFlag = path.join(dir, "flag.json");
    const viaEnv = path.join(dir, "env.json");
    const viaDefault = path.join(dir, "state.json");
    fs.writeFileSync(viaFlag, JSON.stringify(state()));
    fs.writeFileSync(viaEnv, JSON.stringify(state("99999999-2222-4333-8444-555555555555")));
    fs.writeFileSync(viaDefault, JSON.stringify(state("88888888-2222-4333-8444-555555555555")));
    const home = { ALFA_CONTROL_TOWER_HOME: dir, ALFA_EVENT_MONITOR_HOME: dir };
    const flag = readiness(["--monitor-state", viaFlag], {
      ...home,
      T3_MONITOR_STATE_FILE: viaEnv,
    });
    assert.equal(flag.report.stages.monitor.environmentMatches, true, "the flag was used");
    const env = readiness([], { ...home, T3_MONITOR_STATE_FILE: viaEnv });
    assert.equal(
      env.report.stages.monitor.environmentMatches,
      false,
      "the variable was used, not state.json",
    );
    const neither = readiness([], home);
    assert.equal(
      neither.report.stages.monitor.environmentMatches,
      false,
      "the default is the last resort",
    );
  });

  it("an empty variable is ignored rather than read as a path", () => {
    const dir = scratch();
    const result = readiness([], {
      ALFA_CONTROL_TOWER_HOME: dir,
      ALFA_EVENT_MONITOR_HOME: dir,
      T3_MONITOR_STATE_FILE: "",
    });
    assert.equal(result.report.stages.monitor.state, "absent");
  });

  it("freshness comes from the last successful poll, and a stored 'ok' with a recent failure is not ready", () => {
    const dir = scratch();
    const file = path.join(dir, "m.json");
    const home = { ALFA_CONTROL_TOWER_HOME: dir, ALFA_EVENT_MONITOR_HOME: dir };
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...state(),
        lastPollOkAt: new Date(NOW.getTime() - 92 * 60_000).toISOString(),
        lastReconcileAt: NOW.toISOString(),
      }),
    );
    assert.ok(
      readiness(["--monitor-state", file], home).report.blockers.includes("monitor_stale"),
      "stale polls block even when a reconcile looks fresh",
    );
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...state(),
        health: { status: "ok", consecutiveFailures: 1, haltedReason: null },
      }),
    );
    assert.ok(
      readiness(["--monitor-state", file], home).report.blockers.includes(
        "monitor_recent_cycle_failed",
      ),
    );
    fs.writeFileSync(file, JSON.stringify({ ...state(), lastPollOkAt: undefined }));
    assert.ok(
      readiness(["--monitor-state", file], home).report.blockers.includes(
        "monitor_poll_time_unknown_run_the_monitor",
      ),
    );
    fs.writeFileSync(
      file,
      JSON.stringify({ ...state(), cursors: { a: "e.1", b: null, c: "e.1" } }),
    );
    assert.ok(
      readiness(["--monitor-state", file], home).report.blockers.includes(
        "monitor_cursors_incomplete",
      ),
    );
  });
});

describe("the feed reads the log the monitor was told to write", () => {
  const run = (args: Array<string>, env: Record<string, string>) => {
    let out = "";
    const code = runFeedCli(
      ["--environment", ENV, "--allow-project", "p", "--synthetic", ...args],
      env,
      { out: (t) => (out += t), err: () => undefined },
      () => NOW,
    );
    return { code, report: JSON.parse(out) as { blockers: Array<string> } };
  };

  it("honours T3_MONITOR_NOTIFY_FILE when --source is absent, and the flag beats it", () => {
    const dir = scratch();
    const log = path.join(dir, "named-log.jsonl");
    fs.writeFileSync(log, "");
    const common = ["--state", path.join(dir, "fs.json"), "--out", path.join(dir, "ev.json")];
    const home = { ALFA_CONTROL_TOWER_HOME: dir, ALFA_EVENT_MONITOR_HOME: dir };
    assert.deepEqual(run(common, home).report.blockers, ["notification_log_not_found"]);
    assert.equal(run(common, { ...home, T3_MONITOR_NOTIFY_FILE: log }).code, 0);
    const other = path.join(dir, "other.jsonl");
    assert.deepEqual(
      run([...common, "--source", other], { ...home, T3_MONITOR_NOTIFY_FILE: log }).report.blockers,
      ["notification_log_not_found"],
      "the flag wins over the variable",
    );
  });

  it("ignores a stdout marker or an empty value for the log", () => {
    const dir = scratch();
    const common = ["--state", path.join(dir, "fs.json"), "--out", path.join(dir, "ev.json")];
    const home = { ALFA_CONTROL_TOWER_HOME: dir, ALFA_EVENT_MONITOR_HOME: dir };
    for (const value of ["-", ""]) {
      assert.deepEqual(run(common, { ...home, T3_MONITOR_NOTIFY_FILE: value }).report.blockers, [
        "notification_log_not_found",
      ]);
    }
  });
});
