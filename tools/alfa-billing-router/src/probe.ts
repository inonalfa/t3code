import { execFile } from "node:child_process";

import { describeEnv, parseCliAuthStatus } from "./identity.ts";
import type { AuthFacts, InstanceConfig } from "./types.ts";

/**
 * The environment a Claude process for this instance would see: the host environment, the
 * instance's config dir, and the instance's own overrides. Case variants of an overridden name are
 * dropped first, because Windows reads names without regard to case.
 */
export function buildInstanceEnv(
  host: Readonly<Record<string, string | undefined>>,
  instance: InstanceConfig & { readonly env?: Readonly<Record<string, string>> },
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...host };
  const overrides: Record<string, string> = {
    ...instance.env,
    CLAUDE_CONFIG_DIR: instance.configDir,
  };
  for (const [name, value] of Object.entries(overrides)) {
    for (const existing of Object.keys(env)) {
      if (existing.toUpperCase() === name.toUpperCase()) delete env[existing];
    }
    env[name] = value;
  }
  return env;
}

/**
 * Runs `claude auth status`, which reads local state and makes no model call, with the instance's
 * environment. The output holds the auth method and the name of the key source, never a key.
 * Neither the environment nor the raw output is logged or returned.
 */
export function makeCliAuthProbe(options: {
  readonly command: ReadonlyArray<string>;
  readonly hostEnv?: Readonly<Record<string, string | undefined>>;
  readonly instanceEnv: (instance: InstanceConfig) => Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}) {
  const [file, ...baseArgs] = options.command;
  return (instance: InstanceConfig): Promise<AuthFacts | undefined> =>
    new Promise((resolve) => {
      const env = buildInstanceEnv(options.hostEnv ?? process.env, {
        ...instance,
        env: options.instanceEnv(instance),
      });
      execFile(
        file!,
        [...baseArgs, "auth", "status"],
        {
          env: env as NodeJS.ProcessEnv,
          timeout: options.timeoutMs ?? 30_000,
          windowsHide: true,
          maxBuffer: 1 << 20,
        },
        // A signed-out instance exits non-zero but still prints the JSON.
        (_error, stdout) => {
          const parsed = parseCliAuthStatus(String(stdout ?? ""), describeEnv(env));
          resolve("error" in parsed ? undefined : parsed);
        },
      );
    });
}
