import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { parseRouterConfig } from "./config.ts";
import { verifyIdentity } from "./identity.ts";
import { makeCliAuthProbe } from "./probe.ts";

const usage = "usage: node src/cli.ts verify --config <router.json>";

/**
 * `verify` checks both Claude instances' billing identity and prints a report. It starts no run, changes
 * no setting, and makes no model call. Exit code 0 only when both identities are verified.
 */
export async function main(
  argv: ReadonlyArray<string>,
  write: (line: string) => void,
): Promise<number> {
  const [command, flag, file] = argv;
  if (command !== "verify" || flag !== "--config" || !file) {
    write(usage);
    return 2;
  }
  let config;
  try {
    config = parseRouterConfig(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch (error) {
    write(error instanceof Error ? error.message : "could not read config");
    return 2;
  }
  const probe = makeCliAuthProbe({
    command: config.claudeCommand,
    instanceEnv: (instance) =>
      instance.role === "subscription" ? config.subscription.env : config.api.env,
  });
  const [sub, api] = await Promise.all([probe(config.subscription), probe(config.api)]);
  const subscription = verifyIdentity("subscription", sub);
  const apiIdentity = verifyIdentity("api", api);
  const ready = subscription.verified && apiIdentity.verified;
  write(
    JSON.stringify(
      {
        ready,
        mode: config.policy.mode,
        subscription: { instanceId: config.subscription.instanceId, ...subscription },
        api: { instanceId: config.api.instanceId, ...apiIdentity },
        note: "Both must verify before mode may leave shadow. Nothing was started or changed.",
      },
      null,
      2,
    ),
  );
  return ready ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2), (line) => console.log(line)).then((code) => {
    process.exitCode = code;
  });
}
