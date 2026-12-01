import * as fs from "node:fs";
import * as path from "node:path";

import { readCredential } from "./credential-store.ts";
import type { MonitorConfig } from "./monitor.ts";

export interface CliConfig {
  readonly mcpUrl: string;
  readonly token: string;
  readonly stateFile: string;
  readonly notifyFile: string | null;
  readonly requestTimeoutMs: number;
  readonly monitor: MonitorConfig;
}

type Env = Readonly<Record<string, string | undefined>>;

const list = (value: string | undefined) =>
  (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item !== "");

const int = (env: Env, name: string, fallback: number, min: number): number => {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min)
    throw new Error(`${name} must be an integer >= ${min}`);
  return value;
};

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** OAuth needs https or localhost, so a bearer token is never sent in clear to another host. */
export const assertSafeMcpUrl = (value: string): URL => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("T3_MONITOR_MCP_URL is not a URL");
  }
  if (url.username !== "" || url.password !== "")
    throw new Error("The MCP URL must not embed credentials");
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) {
    throw new Error("The MCP URL must be https, or http on localhost");
  }
  if (!url.pathname.endsWith("/mcp")) throw new Error("The MCP URL must end in /mcp");
  return url;
};

/**
 * A credential written by `auth-cli login` is preferred: it is checked on every read for private
 * permissions, the exact read-only scope, this server's resource and expiry. A bare token file or
 * variable still works for a person who manages one themselves.
 */
export const readToken = (env: Env, now: Date = new Date()): string => {
  const credentialFile = env.T3_MONITOR_CREDENTIAL_FILE;
  if (credentialFile !== undefined && credentialFile !== "") {
    const url = assertSafeMcpUrl(env.T3_MONITOR_MCP_URL ?? "");
    return readCredential(credentialFile, { resource: `${url.origin}/mcp`, now }).accessToken;
  }
  if (env.T3_MONITOR_STRICT === "1") {
    throw new Error("Strict mode needs T3_MONITOR_CREDENTIAL_FILE; a bare token is not accepted");
  }
  const file = env.T3_MONITOR_TOKEN_FILE;
  const token =
    file !== undefined && file !== "" ? fs.readFileSync(file, "utf8") : env.T3_MONITOR_TOKEN;
  const trimmed = token?.trim() ?? "";
  if (trimmed === "")
    throw new Error(
      "Set T3_MONITOR_CREDENTIAL_FILE (from auth-cli login), or T3_MONITOR_TOKEN_FILE, or T3_MONITOR_TOKEN",
    );
  return trimmed;
};

const STRICT_ENVIRONMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export const parseConfig = (env: Env, cwd: string, now: Date = new Date()): CliConfig => {
  const url = assertSafeMcpUrl(env.T3_MONITOR_MCP_URL ?? "");
  const projectIds = list(env.T3_MONITOR_PROJECT_IDS);
  if (projectIds.length === 0) {
    throw new Error("Set T3_MONITOR_PROJECT_IDS to the projects to monitor; there is no default");
  }
  const environmentId = env.T3_MONITOR_ENVIRONMENT_ID?.trim() ?? "";
  if (environmentId === "")
    throw new Error("Set T3_MONITOR_ENVIRONMENT_ID to a label for this server");
  if (env.T3_MONITOR_STRICT === "1") {
    // The pilot reads only through a checked credential and names its environment by UUID, so a
    // mismatch with the server can be told apart from a label.
    if (!STRICT_ENVIRONMENT.test(environmentId)) {
      throw new Error("Strict mode needs T3_MONITOR_ENVIRONMENT_ID to be the environment UUID");
    }
    if ((env.T3_MONITOR_TOKEN ?? "") !== "" || (env.T3_MONITOR_TOKEN_FILE ?? "") !== "") {
      throw new Error("Strict mode refuses T3_MONITOR_TOKEN and T3_MONITOR_TOKEN_FILE");
    }
  }
  const stateFile = path.resolve(
    cwd,
    env.T3_MONITOR_STATE_FILE ?? ".alfa-event-monitor/state.json",
  );
  const notifyRaw = env.T3_MONITOR_NOTIFY_FILE;
  return {
    mcpUrl: url.toString(),
    token: readToken(env, now),
    stateFile,
    notifyFile:
      notifyRaw === "-"
        ? null
        : path.resolve(cwd, notifyRaw ?? path.join(path.dirname(stateFile), "notifications.jsonl")),
    requestTimeoutMs: int(env, "T3_MONITOR_REQUEST_TIMEOUT_MS", 20_000, 1_000),
    monitor: {
      environmentId,
      projectIds,
      excludeThreadIds: list(env.T3_MONITOR_EXCLUDE_THREAD_IDS),
      reconcileIntervalMs: int(env, "T3_MONITOR_RECONCILE_MS", 300_000, 30_000),
      minPollMs: int(env, "T3_MONITOR_MIN_POLL_MS", 5_000, 1_000),
      maxPollMs: int(env, "T3_MONITOR_MAX_POLL_MS", 120_000, 5_000),
      degradedAfterFailures: int(env, "T3_MONITOR_DEGRADED_AFTER", 5, 1),
      backoff: { baseMs: 2_000, maxMs: 300_000 },
    },
  };
};
