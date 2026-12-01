import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  assertNotInT3Userdata,
  ensurePrivateDirectory,
  insideGitWorktree,
  realLocation,
  writePrivateFile,
} from "../../alfa-event-monitor/src/private-file.ts";
import { ENVIRONMENT_ID } from "./shadow-input.ts";
import {
  runSupervisor,
  supervisorPaths,
  type StopReason,
  type SupervisorConfig,
  type SupervisorDeps,
} from "./pilot-supervisor.ts";

const USAGE = `Bounded, read-only supervisor for the live event path. Manual start and stop only; never scheduled here.

  node src/pilot-supervisor-cli.ts start  --dir DIR --mcp-url URL --environment UUID --project ID
                                          --credential-file FILE [--tick-seconds 60] [--max-ticks N]
                                          [--max-runtime-minutes 480] [--max-failures 10] [--max-age-min 30]
  node src/pilot-supervisor-cli.ts stop   --dir DIR      ask a running supervisor to stop after its current tick
  node src/pilot-supervisor-cli.ts status --dir DIR      print a sanitized status (counts and labels only)

Strict mode only: the checked credential file, the environment UUID, exactly one project. A bare token in this
environment is refused. DIR is created user-only (and refused inside T3's data or a git worktree); an existing DIR
is reused only if a supervisor ran there before, so a restart resumes the same state without reprocessing.
Exit (start): 0 stopped or finished with a healthy last tick, 2 bad configuration, 3 halted (auth or protocol),
4 too many failures or a failed last tick, 5 another supervisor holds DIR. 1 usage.
`;

export interface CliIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const interruptibleSleep: SupervisorDeps["sleep"] = async (ms, shouldStop) => {
  const until = Date.now() + ms;
  while (Date.now() < until && !shouldStop()) {
    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(1_000, Math.max(1, until - Date.now()))),
    );
  }
};

const EXIT: Record<StopReason, number> = {
  stopped: 0,
  max_ticks: 0,
  max_runtime: 0,
  halted: 3,
  too_many_failures: 4,
  already_running: 5,
  bad_config: 2,
};

const int = (
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number | null => {
  if (value === undefined) return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

/** A directory a supervisor may use: new, or one a supervisor used before. Never an arbitrary existing folder. */
const checkDir = (dir: string): string | null => {
  const resolved = path.resolve(dir);
  try {
    assertNotInT3Userdata(resolved);
  } catch {
    return "directory_inside_t3_userdata";
  }
  if (insideGitWorktree(resolved)) return "directory_inside_git_worktree";
  const real = realLocation(resolved);
  const same =
    process.platform === "win32"
      ? real.toLowerCase() === resolved.toLowerCase()
      : real === resolved;
  if (!same) return "directory_resolves_elsewhere";
  if (fs.existsSync(resolved)) {
    const p = supervisorPaths(resolved);
    if (!fs.existsSync(p.status) && !fs.existsSync(p.audit))
      return "directory_exists_and_is_not_a_pilot_directory";
  }
  return null;
};

export const runSupervisorCli = async (
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
  io: CliIo,
  deps?: SupervisorDeps,
): Promise<number> => {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: true,
      strict: true,
      options: {
        dir: { type: "string" },
        "mcp-url": { type: "string" },
        environment: { type: "string" },
        project: { type: "string" },
        "credential-file": { type: "string" },
        "tick-seconds": { type: "string" },
        "max-ticks": { type: "string" },
        "max-runtime-minutes": { type: "string" },
        "max-failures": { type: "string" },
        "max-age-min": { type: "string" },
        help: { type: "boolean" },
      },
    });
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : "bad arguments"}\n\n${USAGE}`);
    return 1;
  }
  const [command, ...rest] = parsed.positionals;
  const v = parsed.values;
  if (v.help === true) {
    io.out(USAGE);
    return 0;
  }
  if (command === undefined || rest.length > 0 || v.dir === undefined) {
    io.err(USAGE);
    return 1;
  }
  const dir = path.resolve(v.dir);
  const paths = supervisorPaths(dir);

  if (command === "stop") {
    if (!fs.existsSync(paths.status) && !fs.existsSync(paths.lock)) {
      io.err("no supervisor has run in that directory\n");
      return 1;
    }
    writePrivateFile(paths.stop, "stop\n");
    io.out(
      "stop requested: the supervisor ends after its current tick and removes this request.\n",
    );
    return 0;
  }

  if (command === "status") {
    const read = (file: string): unknown => {
      try {
        return JSON.parse(fs.readFileSync(file, "utf8"));
      } catch {
        return null;
      }
    };
    const status = read(paths.status) as Record<string, unknown> | null;
    let lock: "held" | "free" | "stale" = "free";
    if (fs.existsSync(paths.lock)) {
      const pid = Number(fs.readFileSync(paths.lock, "utf8").trim());
      let live = false;
      try {
        process.kill(pid, 0);
        live = true;
      } catch (error) {
        live = (error as { code?: string }).code === "EPERM";
      }
      lock = live ? "held" : "stale";
    }
    let lastAudit: Record<string, unknown> | null = null;
    if (fs.existsSync(paths.audit)) {
      const lines = fs.readFileSync(paths.audit, "utf8").trim().split("\n");
      try {
        lastAudit = JSON.parse(lines.at(-1) ?? "null") as Record<string, unknown>;
      } catch {
        lastAudit = null;
      }
    }
    io.out(
      `${JSON.stringify(
        {
          report: "alfa-control-tower-pilot-supervisor-status",
          lock,
          // A "running" status with no live holder means the process died without stopping cleanly.
          state:
            status === null
              ? "never_ran"
              : status.state === "running" && lock !== "held"
                ? "crashed_or_killed"
                : status.state,
          reason: status?.reason ?? null,
          ticks: status?.ticks ?? 0,
          consecutiveFailures: status?.consecutiveFailures ?? null,
          lastTickOk: status?.lastTickOk ?? null,
          lastOkAt: status?.lastOkAt ?? null,
          updatedAt: status?.updatedAt ?? null,
          lastReadiness: lastAudit?.readiness ?? null,
          lastFeed: lastAudit?.feed ?? null,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  if (command !== "start") {
    io.err(`unknown command\n\n${USAGE}`);
    return 1;
  }

  const refuse = (why: string) => {
    io.err(`refused: ${why}\n`);
    return 2;
  };
  if ((env.T3_MONITOR_TOKEN ?? "") !== "" || (env.T3_MONITOR_TOKEN_FILE ?? "") !== "") {
    return refuse(
      "T3_MONITOR_TOKEN or T3_MONITOR_TOKEN_FILE is set; only the checked credential file is accepted",
    );
  }
  if (
    v["mcp-url"] === undefined ||
    v.environment === undefined ||
    v.project === undefined ||
    v["credential-file"] === undefined
  ) {
    io.err(USAGE);
    return 1;
  }
  if (!ENVIRONMENT_ID.test(v.environment))
    return refuse("--environment must be the lowercase environment UUID");
  if (/[,\s]/u.test(v.project)) return refuse("give exactly one --project");
  const tickSeconds = int(v["tick-seconds"], 60, 30, 3_600);
  const maxRuntime = int(v["max-runtime-minutes"], 480, 1, 1_440);
  const maxFailures = int(v["max-failures"], 10, 1, 50);
  const maxAge = int(v["max-age-min"], 30, 1, 1_440);
  const maxTicks = v["max-ticks"] === undefined ? null : int(v["max-ticks"], 0, 1, 100_000);
  if (
    tickSeconds === null ||
    maxRuntime === null ||
    maxFailures === null ||
    maxAge === null ||
    (v["max-ticks"] !== undefined && maxTicks === null)
  ) {
    return refuse(
      "a numeric option is out of range (tick 30-3600 s, runtime 1-1440 min, failures 1-50)",
    );
  }
  if (!fs.existsSync(v["credential-file"]) || !fs.statSync(v["credential-file"]).isFile()) {
    return refuse("the credential file does not exist");
  }
  const bad = checkDir(dir);
  if (bad !== null) return refuse(bad);
  ensurePrivateDirectory(dir);

  const config: SupervisorConfig = {
    dir,
    environmentId: v.environment,
    projectId: v.project,
    monitorEnv: {
      T3_MONITOR_MCP_URL: v["mcp-url"],
      T3_MONITOR_CREDENTIAL_FILE: path.resolve(v["credential-file"]),
      T3_MONITOR_PROJECT_IDS: v.project,
      T3_MONITOR_ENVIRONMENT_ID: v.environment,
      T3_MONITOR_STRICT: "1",
      T3_MONITOR_STATE_FILE: path.join(dir, "monitor-state.json"),
      T3_MONITOR_NOTIFY_FILE: path.join(dir, "notifications.jsonl"),
    },
    tickMs: tickSeconds * 1_000,
    maxTicks,
    maxRuntimeMs: maxRuntime * 60_000,
    backoff: { baseMs: 30_000, maxMs: 900_000, maxFailures },
    maxAgeMin: maxAge,
    auditMaxBytes: 1024 * 1024,
    logMaxBytes: 5 * 1024 * 1024,
    keep: 3,
  };

  let signalled = false;
  const onSignal = () => {
    signalled = true;
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  const result = await runSupervisor(
    config,
    deps ?? {
      fetch,
      now: () => new Date(),
      random: Math.random,
      sleep: interruptibleSleep,
      stopRequested: () => signalled,
    },
  );
  process.removeListener("SIGINT", onSignal);
  process.removeListener("SIGTERM", onSignal);
  io.out(
    `${JSON.stringify({ report: "alfa-control-tower-pilot-supervisor", reason: result.reason, ticks: result.ticks, lastTickOk: result.lastTickOk })}\n`,
  );
  // Finishing by length with a failed last tick is not a healthy finish.
  if (
    (result.reason === "max_ticks" || result.reason === "max_runtime") &&
    result.lastTickOk === false
  )
    return 4;
  return EXIT[result.reason];
};

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runSupervisorCli(process.argv.slice(2), process.env, {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = 2;
    },
  );
}
