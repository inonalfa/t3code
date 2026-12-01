import * as fs from "node:fs";

import { makeMcpClient } from "./client.ts";
import { parseConfig, readToken, type CliConfig } from "./config.ts";
import { makeLogger, makeRedactor, type Logger } from "./log.ts";
import { createMonitor, type CycleResult, type Monitor } from "./monitor.ts";
import { makeJsonlAdapter, makeStdoutAdapter } from "./notify.ts";
import { assertNotInT3Userdata, writePrivateFile } from "./private-file.ts";
import { makeFileStore, type StateStore } from "./store.ts";

/** Exit codes: 0 ok, 2 bad configuration or credential, 3 halted (auth or protocol), 4 the cycle failed (server unreachable). */
export const EXIT = { ok: 0, config: 2, halted: 3, cycleFailed: 4 } as const;

export interface RuntimeDeps {
  readonly fetch: typeof fetch;
  readonly now: () => Date;
  readonly random: () => number;
  /** One JSON line per log event; never contains titles, bodies or the token. */
  readonly writeLog: (line: string) => void;
  readonly writeStdout: (line: string) => void;
}

export interface MonitorRuntime {
  readonly config: CliConfig;
  readonly monitor: Monitor;
  readonly store: StateStore;
  readonly log: Logger;
  /** Call after a cycle: makes the notice log exist once contact is verified, never before. */
  readonly afterCycle: (result: CycleResult) => void;
  readonly release: () => void;
}

/**
 * The monitor exactly as its CLI wires it, reusable by anything that runs cycles. The credential is read per
 * request, so a replaced or expired file is noticed without a restart.
 */
export const createMonitorRuntime = (
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  deps: RuntimeDeps,
): MonitorRuntime => {
  const config = parseConfig(env, cwd, deps.now());
  const log = makeLogger(deps.writeLog, makeRedactor([config.token]), deps.now);
  const client = makeMcpClient({
    url: config.mcpUrl,
    getToken: () => readToken(env, deps.now()),
    fetch: deps.fetch,
    timeoutMs: config.requestTimeoutMs,
  });
  const store = makeFileStore(config.stateFile, config.monitor.environmentId, (movedTo) =>
    log.warn("state_quarantined", { movedTo }),
  );
  const monitor = createMonitor({
    config: config.monitor,
    client,
    store,
    adapter:
      config.notifyFile === null
        ? makeStdoutAdapter(deps.writeStdout)
        : makeJsonlAdapter(config.notifyFile),
    log,
    now: deps.now,
    random: deps.random,
  });
  return {
    config,
    monitor,
    store,
    log,
    afterCycle: (result) => {
      // A baseline with nothing to report is a real result, so the log is created empty, but only once a
      // cycle has actually reached the server. A log missing after that is then a fault, not a quiet state.
      if (!result.ok || config.notifyFile === null || fs.existsSync(config.notifyFile)) return;
      assertNotInT3Userdata(config.notifyFile);
      writePrivateFile(config.notifyFile, "");
    },
    release: () => store.release?.(),
  };
};
