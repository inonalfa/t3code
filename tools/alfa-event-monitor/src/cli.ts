import * as fs from "node:fs";

import { makeMcpClient } from "./client.ts";
import { parseConfig, readToken } from "./config.ts";
import { makeLogger, makeRedactor } from "./log.ts";
import { createMonitor } from "./monitor.ts";
import { makeJsonlAdapter, makeStdoutAdapter } from "./notify.ts";
import { makeFileStore, type StateStore } from "./store.ts";

const once = process.argv.includes("--once");

const main = async (): Promise<number> => {
  const config = parseConfig(process.env, process.cwd());
  const redact = makeRedactor([config.token]);
  const log = makeLogger(
    (line) => process.stderr.write(`${line}\n`),
    redact,
    () => new Date(),
  );
  const client = makeMcpClient({
    url: config.mcpUrl,
    // Read per request so a token file replaced by a person is picked up after a restart.
    getToken: () => readToken(process.env),
    fetch,
    timeoutMs: config.requestTimeoutMs,
  });
  const store: StateStore = makeFileStore(
    config.stateFile,
    config.monitor.environmentId,
    (movedTo) => log.warn("state_quarantined", { movedTo }),
  );
  process.once("exit", () => store.release?.());
  const monitor = createMonitor({
    config: config.monitor,
    client,
    store,
    adapter:
      config.notifyFile === null
        ? makeStdoutAdapter((line) => process.stdout.write(`${line}\n`))
        : makeJsonlAdapter(config.notifyFile),
    log,
    now: () => new Date(),
    random: Math.random,
  });
  log.info("started", {
    environmentId: config.monitor.environmentId,
    projects: config.monitor.projectIds.length,
    mode: once ? "once" : "loop",
  });
  if (once) {
    const result = await monitor.cycle();
    return result.halted ? 3 : 0;
  }
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => controller.abort());
  }
  const outcome = await monitor.run(
    (ms, signal) =>
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
      }),
    controller.signal,
  );
  return outcome === "halted" ? 3 : 0;
};

// Set, not process.exit(): forcing exit while fetch sockets close crashes Node on Windows.
main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    // Configuration errors name the variable, never its value.
    const message = error instanceof Error ? error.message : "unknown";
    fs.writeSync(2, `${JSON.stringify({ level: "error", event: "fatal", message })}\n`);
    process.exitCode = 2;
  },
);
