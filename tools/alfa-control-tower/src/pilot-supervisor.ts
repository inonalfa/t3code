import * as fs from "node:fs";
import * as path from "node:path";

import { createMonitorRuntime, type RuntimeDeps } from "../../alfa-event-monitor/src/runtime.ts";
import {
  appendPrivateFile,
  assertNotInT3Userdata,
  ensurePrivateDirectory,
  rotateFiles,
  writePrivateFile,
} from "../../alfa-event-monitor/src/private-file.ts";
import { buildReadiness } from "./readiness-cli.ts";
import { runFeedOnce } from "./run-event-feed-cli.ts";

/**
 * A bounded, read-only supervisor for the live event path: each tick runs one monitor cycle, the feed and the
 * readiness check, appends a counts-only audit line, and sleeps. It exists so continuous observation can be
 * started and stopped by hand; it launches nothing, sends nothing, writes nothing to T3 or the board, and is never
 * started or scheduled by this package.
 *
 * Bounds: a tick has a floor, a failing tick backs off exponentially (capped), too many failures in a row stop
 * it, a run has a maximum length, and every file it grows is rotated by size. Exactly one supervisor may hold a
 * directory (pid lock), and the monitor and the feed hold their own locks as well.
 */
export type StopReason =
  | "stopped"
  | "max_ticks"
  | "max_runtime"
  | "halted"
  | "too_many_failures"
  | "already_running"
  | "bad_config";

export interface SupervisorConfig {
  /** The run directory (user-only, outside T3's data and any git worktree). Reused on restart. */
  readonly dir: string;
  /** The monitor's strict-mode environment: URL, checked credential file, one project, UUID, state and log paths. */
  readonly monitorEnv: Readonly<Record<string, string>>;
  readonly environmentId: string;
  readonly projectId: string;
  readonly tickMs: number;
  readonly maxTicks: number | null;
  readonly maxRuntimeMs: number;
  readonly backoff: {
    readonly baseMs: number;
    readonly maxMs: number;
    readonly maxFailures: number;
  };
  readonly maxAgeMin: number;
  readonly auditMaxBytes: number;
  readonly logMaxBytes: number;
  readonly keep: number;
  /** Marks the feed output as a test fixture. Real runs leave it false. */
  readonly synthetic?: boolean;
}

export interface SupervisorDeps {
  readonly fetch: typeof fetch;
  readonly now: () => Date;
  readonly random: () => number;
  /** Waits up to `ms`, returning early when `shouldStop` turns true. Must not spin. */
  readonly sleep: (ms: number, shouldStop: () => boolean) => Promise<void>;
  /** Set by a signal handler; the STOP file is checked as well. */
  readonly stopRequested: () => boolean;
}

export interface SupervisorResult {
  readonly reason: StopReason;
  readonly ticks: number;
  readonly lastTickOk: boolean | null;
}

export const supervisorPaths = (dir: string) => ({
  lock: path.join(dir, "supervisor.lock"),
  stop: path.join(dir, "STOP"),
  status: path.join(dir, "status.json"),
  audit: path.join(dir, "audit.jsonl"),
  monitorLog: path.join(dir, "monitor.log"),
  feedState: path.join(dir, "feed-state.json"),
  events: path.join(dir, "events.json"),
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
};

/** Takes the directory, or says who has it. A lock left by a process that no longer exists is replaced. */
const takeLock = (file: string): (() => void) | null => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(file, "wx", 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => fs.rmSync(file, { force: true });
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      const holder = Number(fs.readFileSync(file, "utf8").trim());
      if (Number.isInteger(holder) && holder > 0 && alive(holder)) return null;
      fs.rmSync(file, { force: true });
    }
  }
  return null;
};

const size = (file: string) => (fs.existsSync(file) ? fs.statSync(file).size : 0);

const delayFor = (failures: number, config: SupervisorConfig) =>
  Math.min(config.backoff.maxMs, config.backoff.baseMs * 2 ** Math.max(0, failures - 1));

/** What a person needs to see in a status file: a state and counts, never an id, a title or a path. */
export interface Status {
  readonly state: "running" | "stopped";
  readonly reason: StopReason | null;
  readonly pid: number;
  readonly startedAt: string;
  readonly updatedAt: string;
  readonly ticks: number;
  readonly consecutiveFailures: number;
  readonly lastTickOk: boolean | null;
  readonly lastOkAt: string | null;
}

export const runSupervisor = async (
  config: SupervisorConfig,
  deps: SupervisorDeps,
): Promise<SupervisorResult> => {
  const paths = supervisorPaths(config.dir);
  assertNotInT3Userdata(config.dir);
  ensurePrivateDirectory(config.dir);
  const release = takeLock(paths.lock);
  if (release === null) return { reason: "already_running", ticks: 0, lastTickOk: null };

  const startedAt = deps.now();
  let ticks = 0;
  let failures = 0;
  let lastTickOk: boolean | null = null;
  let lastOkAt: string | null = null;
  let reason: StopReason = "stopped";
  const writeStatus = (state: Status["state"], why: StopReason | null) => {
    const status: Status = {
      state,
      reason: why,
      pid: process.pid,
      startedAt: startedAt.toISOString(),
      updatedAt: deps.now().toISOString(),
      ticks,
      consecutiveFailures: failures,
      lastTickOk,
      lastOkAt,
    };
    writePrivateFile(paths.status, `${JSON.stringify(status)}\n`);
  };

  // A STOP file left by an earlier run must not stop this one before it starts; the person started it.
  fs.rmSync(paths.stop, { force: true });
  const shouldStop = () => deps.stopRequested() || fs.existsSync(paths.stop);

  const pendingLog: Array<string> = [];
  let runtime;
  try {
    runtime = createMonitorRuntime(config.monitorEnv, config.dir, {
      fetch: deps.fetch,
      now: deps.now,
      random: deps.random,
      writeLog: (line) => pendingLog.push(line),
      writeStdout: () => undefined,
    } satisfies RuntimeDeps);
  } catch {
    release();
    return { reason: "bad_config", ticks: 0, lastTickOk: null };
  }
  const monitorEnv = config.monitorEnv;
  const notifyFile = monitorEnv.T3_MONITOR_NOTIFY_FILE!;
  const stateFile = monitorEnv.T3_MONITOR_STATE_FILE!;

  try {
    writeStatus("running", null);
    for (;;) {
      if (shouldStop()) {
        reason = "stopped";
        break;
      }
      ticks += 1;
      const at = deps.now();

      let cycleOk = false;
      let halted = false;
      let tickError: string | null = null;
      try {
        const result = await runtime.monitor.cycle();
        runtime.afterCycle(result);
        cycleOk = result.ok;
        halted = result.halted;
      } catch (error) {
        tickError = error instanceof Error ? error.name : "error";
      }

      let feed: {
        exit: number | "error";
        accepted: number;
        rejected: Record<string, number>;
        blockers: ReadonlyArray<string>;
      } = {
        exit: "error",
        accepted: 0,
        rejected: {},
        blockers: [],
      };
      if (!halted && cycleOk) {
        try {
          const report = runFeedOnce({
            paths: { source: notifyFile, state: paths.feedState, out: paths.events },
            environmentId: config.environmentId,
            allowedProjectIds: [config.projectId],
            synthetic: config.synthetic === true,
            now: deps.now(),
          });
          feed = {
            exit: report.ready ? 0 : 2,
            accepted: report.ingest.accepted,
            rejected: { ...report.ingest.rejected },
            blockers: report.blockers,
          };
        } catch {
          feed = { ...feed, exit: "error" };
        }
      }

      let readiness: { ready: boolean; blockers: ReadonlyArray<string> } = {
        ready: false,
        blockers: ["not_checked"],
      };
      try {
        const report = buildReadiness({
          environmentId: config.environmentId,
          mcpUrl: monitorEnv.T3_MONITOR_MCP_URL!,
          credentialFile: monitorEnv.T3_MONITOR_CREDENTIAL_FILE!,
          monitorState: stateFile,
          feedState: paths.feedState,
          events: paths.events,
          maxAgeMin: config.maxAgeMin,
          now: deps.now(),
        });
        readiness = { ready: report.ready, blockers: report.blockers };
      } catch {
        readiness = { ready: false, blockers: ["readiness_error"] };
      }

      // A tick succeeds only if the cycle reached the server and the feed ran. Anything else is a failure.
      const tickOk = !halted && cycleOk && tickError === null && feed.exit !== "error";
      lastTickOk = tickOk;
      if (tickOk) {
        failures = 0;
        lastOkAt = deps.now().toISOString();
      } else if (!halted) {
        failures += 1;
      }

      // Keep what grows bounded. The log is rotated only once the feed has read all of it.
      let rotatedLog = false;
      try {
        const feedState = fs.existsSync(paths.feedState)
          ? (JSON.parse(fs.readFileSync(paths.feedState, "utf8")) as { offset?: number })
          : {};
        if (
          size(notifyFile) > config.logMaxBytes &&
          feedState.offset === size(notifyFile) &&
          tickOk
        ) {
          rotateFiles(notifyFile, config.keep);
          writePrivateFile(notifyFile, "");
          rotatedLog = true;
        }
        if (pendingLog.length > 0) {
          appendPrivateFile(paths.monitorLog, `${pendingLog.join("\n")}\n`);
          pendingLog.length = 0;
        }
        if (size(paths.monitorLog) > config.logMaxBytes) rotateFiles(paths.monitorLog, config.keep);
      } catch {
        // Housekeeping must never end a tick; the next one tries again.
      }

      const nextDelay = tickOk ? config.tickMs : delayFor(failures, config);
      appendPrivateFile(
        paths.audit,
        `${JSON.stringify({
          at: at.toISOString(),
          tick: ticks,
          cycle: { ok: cycleOk, halted },
          tickError,
          failures,
          nextDelayMs: halted ? null : nextDelay,
          feed,
          readiness,
          rotatedLog,
        })}\n`,
      );
      if (size(paths.audit) > config.auditMaxBytes) rotateFiles(paths.audit, config.keep);
      writeStatus("running", null);

      if (halted) {
        reason = "halted";
        break;
      }
      if (failures >= config.backoff.maxFailures) {
        reason = "too_many_failures";
        break;
      }
      if (config.maxTicks !== null && ticks >= config.maxTicks) {
        reason = "max_ticks";
        break;
      }
      if (deps.now().getTime() - startedAt.getTime() >= config.maxRuntimeMs) {
        reason = "max_runtime";
        break;
      }
      await deps.sleep(nextDelay, shouldStop);
    }
  } finally {
    writeStatus("stopped", reason);
    fs.rmSync(paths.stop, { force: true });
    runtime.release();
    release();
  }
  return { reason, ticks, lastTickOk };
};
