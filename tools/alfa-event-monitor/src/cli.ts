import * as fs from "node:fs";

import { createMonitorRuntime, EXIT } from "./runtime.ts";

const once = process.argv.includes("--once");

const main = async (): Promise<number> => {
  const runtime = createMonitorRuntime(process.env, process.cwd(), {
    fetch,
    now: () => new Date(),
    random: Math.random,
    writeLog: (line) => process.stderr.write(`${line}\n`),
    writeStdout: (line) => process.stdout.write(`${line}\n`),
  });
  process.once("exit", () => runtime.release());
  const { config, monitor, log } = runtime;
  log.info("started", {
    environmentId: config.monitor.environmentId,
    projects: config.monitor.projectIds.length,
    mode: once ? "once" : "loop",
  });
  if (once) {
    const result = await monitor.cycle();
    runtime.afterCycle(result);
    // A cycle that could not reach the server is a failure, whatever the process did: never "0, ok".
    return result.halted ? EXIT.halted : result.ok ? EXIT.ok : EXIT.cycleFailed;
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
  return outcome === "halted" ? EXIT.halted : EXIT.ok;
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
    process.exitCode = EXIT.config;
  },
);
