import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  credentialStatus,
  defaultCredentialFile,
} from "../../alfa-event-monitor/src/credential-store.ts";
import { defaultMonitorHome } from "../../alfa-event-monitor/src/private-file.ts";
import { parseFeedState, staleBlockedThreads } from "./run-event-feed.ts";
import { ENVIRONMENT_ID, parseRunEvents } from "./shadow-input.ts";
import { LIVE_ACTIVE_ENABLED } from "./tower.ts";

const USAGE = `Health and readiness of the live read-only event path. Reads local files, prints a report.
Opens no socket, starts no process, writes nothing. Exit 0 ready, 2 not ready, 1 usage.

  node src/readiness-cli.ts --environment ENV_UUID --mcp-url https://HOST/mcp [options]

  --environment ID        T3 environment id the monitor watches (lowercase UUID)
  --mcp-url URL           the MCP endpoint the credential is for
  --credential-file PATH  default: $T3_MONITOR_CREDENTIAL_FILE, else <monitor home>/credential.json
  --monitor-state PATH    default: $T3_MONITOR_STATE_FILE, else <monitor home>/state.json
  --feed-state PATH       default: <home>/feed-state.json
  --events PATH           default: <home>/events.json
  --max-age-min N         a monitor or feed older than this is stale (default 30)

<monitor home> is $ALFA_EVENT_MONITOR_HOME, else ~/.alfa-event-monitor.
<home> is $ALFA_CONTROL_TOWER_HOME, else ~/.alfa-control-tower.
`;

export interface CliIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const readJson = (file: string): { status: "absent" | "unreadable" | "ok"; value?: unknown } => {
  let text: string;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return { status: "unreadable" };
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { status: "absent" };
  }
  try {
    return { status: "ok", value: JSON.parse(text.replace(/^﻿/u, "")) };
  } catch {
    return { status: "unreadable" };
  }
};

const ageMin = (iso: unknown, now: Date) =>
  typeof iso === "string" && Number.isFinite(Date.parse(iso))
    ? Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 60_000))
    : null;

const nonEmpty = (value: string | undefined): string | undefined =>
  value === undefined || value === "" ? undefined : value;

export interface ReadinessInput {
  readonly environmentId: string;
  readonly mcpUrl: string;
  readonly credentialFile: string;
  readonly monitorState: string;
  readonly feedState: string;
  readonly events: string;
  readonly maxAgeMin: number;
  readonly now: Date;
  /** A bare token in this shell's environment, which the monitor accepts without any of the credential checks. */
  readonly bareTokenConfigured?: boolean;
}

export const buildReadiness = (input: ReadinessInput) => {
  const blockers: Array<string> = [];
  const notes: Array<string> = [
    "run_events_carry_no_head_sha_pull_request_items_stay_blocked",
    "readiness_cannot_see_which_token_the_monitor_process_used",
  ];
  const { now } = input;

  const credential = credentialStatus(input.credentialFile, {
    resource: `${new URL(input.mcpUrl).origin}/mcp`,
    now,
  });
  if (input.bareTokenConfigured === true) blockers.push("unchecked_token_source_configured");
  if (credential.state !== "usable") blockers.push(`credential_${credential.state}`);
  else if ((credential.daysLeft ?? 0) < 3) notes.push("credential_expires_within_3_days");

  const monitorRaw = readJson(input.monitorState);
  let monitor: Record<string, unknown> = { state: monitorRaw.status };
  let contact = false;
  if (monitorRaw.status === "ok" && isRecord(monitorRaw.value)) {
    const state = monitorRaw.value;
    const health = isRecord(state.health) ? state.health : {};
    const cursors = isRecord(state.cursors) ? Object.values(state.cursors) : [];
    const established = cursors.filter((cursor) => typeof cursor === "string").length;
    const reconcileAge = ageMin(state.lastReconcileAt, now);
    // Contact is when every poll last succeeded, not when the process last ran or a reconcile was due.
    const pollAge = ageMin(state.lastPollOkAt, now);
    const failures =
      typeof health.consecutiveFailures === "number" ? health.consecutiveFailures : 0;
    const sameEnvironment = state.environmentId === input.environmentId;
    monitor = {
      state: "present",
      environmentMatches: sameEnvironment,
      health: typeof health.status === "string" ? health.status : "unknown",
      consecutiveFailures:
        typeof health.consecutiveFailures === "number" ? health.consecutiveFailures : null,
      haltedReason:
        health.status === "halted" && typeof health.haltedReason === "string"
          ? health.haltedReason.slice(0, 60)
          : null,
      cursorsEstablished: established,
      lastReconcileAgeMin: reconcileAge,
      lastPollOkAgeMin: pollAge,
      undeliveredNotifications: Array.isArray(state.outbox) ? state.outbox.length : null,
      deadLetters: Array.isArray(state.deadLetters) ? state.deadLetters.length : null,
      stateWasReset: state.stateReset === true,
    };
    if (!sameEnvironment) blockers.push("monitor_state_is_for_another_environment");
    if (health.status === "halted") blockers.push("monitor_halted");
    else if (health.status === "degraded") blockers.push("monitor_degraded");
    if (pollAge === null) blockers.push("monitor_poll_time_unknown_run_the_monitor");
    if (
      (pollAge !== null && pollAge > input.maxAgeMin) ||
      (reconcileAge !== null && reconcileAge > input.maxAgeMin)
    ) {
      blockers.push("monitor_stale");
    }
    // A failed cycle is never "ok" because the process exited or the stored status is still ok.
    if (failures > 0) blockers.push("monitor_recent_cycle_failed");
    if (established < 3) blockers.push("monitor_cursors_incomplete");
    if (state.stateReset === true) notes.push("monitor_state_was_reset_threads_rebaselined");
    contact =
      sameEnvironment &&
      established >= 3 &&
      pollAge !== null &&
      pollAge <= input.maxAgeMin &&
      health.status === "ok" &&
      failures === 0;
  } else {
    blockers.push(
      monitorRaw.status === "absent" ? "monitor_never_ran" : "monitor_state_unreadable",
    );
  }

  const feedRaw = readJson(input.feedState);
  let feed: Record<string, unknown> = { state: feedRaw.status };
  if (feedRaw.status === "ok") {
    const parsed = parseFeedState(feedRaw.value);
    const outdated =
      isRecord(feedRaw.value) && (feedRaw.value as { version?: unknown }).version === 1;
    if (outdated) {
      feed = { state: "outdated" };
      blockers.push("feed_state_outdated_rerun_the_feed");
    } else if (parsed === undefined) {
      feed = { state: "unreadable" };
      blockers.push("feed_state_unreadable");
    } else {
      const age = ageMin(parsed.lastIngestAt, now);
      feed = {
        state: "present",
        retainedEvents: parsed.events.length,
        heldForClockSkew: parsed.held.length,
        lastIngestAgeMin: age,
      };
      if (age !== null && age > input.maxAgeMin) blockers.push("feed_stale");
      const staleBlocked = staleBlockedThreads(parsed.events, now);
      feed = { ...feed, staleBlockedThreads: staleBlocked };
      // An ask nobody answered for too long is a standing problem, not a quiet state: say so every time.
      if (staleBlocked > 0) blockers.push("blocked_run_unresolved_over_limit");
    }
  } else blockers.push(feedRaw.status === "absent" ? "feed_never_ran" : "feed_state_unreadable");

  const eventsRaw = readJson(input.events);
  let events: Record<string, unknown> = { state: eventsRaw.status };
  let synthetic = false;
  if (eventsRaw.status === "ok") {
    const parsed = parseRunEvents(eventsRaw.value);
    if (!parsed.ok) {
      events = { state: "invalid" };
      blockers.push("events_file_invalid");
    } else {
      synthetic = parsed.value.synthetic;
      events = { state: "valid", count: parsed.value.events.length, markedSynthetic: synthetic };
    }
  } else
    blockers.push(eventsRaw.status === "absent" ? "events_file_missing" : "events_file_unreadable");
  if (synthetic) blockers.push("events_are_test_fixtures_not_live");

  // What this report can honestly say about where the events came from.
  const liveEventVerification =
    credential.state === "absent" || credential.state === "expired"
      ? "blocked_no_usable_credential"
      : synthetic
        ? "fixture_only"
        : contact
          ? "monitor_state_shows_contact_unauthenticated_local_file"
          : "credential_present_but_no_monitor_contact_recorded";

  return {
    report: "alfa-control-tower-shadow-readiness",
    version: 1,
    mode: "shadow",
    activeMode: LIVE_ACTIVE_ENABLED ? "ENABLED_UNEXPECTED" : "hard_disabled",
    sideEffects: { network: false, writes: 0, launches: 0, notices: 0, apiCalls: 0 },
    liveEventVerification,
    liveEventVerificationNote:
      "Local files cannot prove a server was reached. Confirm once by hand: run the monitor with --once, then compare its first notification with the thread in T3 Code.",
    stages: { credential, monitor, feed, events },
    blockers,
    notes,
    ready: blockers.length === 0,
  };
};

export const runReadinessCli = (
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
  io: CliIo,
  now: () => Date = () => new Date(),
): number => {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: false,
      strict: true,
      options: {
        environment: { type: "string" },
        "mcp-url": { type: "string" },
        "credential-file": { type: "string" },
        "monitor-state": { type: "string" },
        "feed-state": { type: "string" },
        events: { type: "string" },
        "max-age-min": { type: "string" },
        help: { type: "boolean" },
      },
    });
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : "bad arguments"}\n\n${USAGE}`);
    return 1;
  }
  const { values } = parsed;
  if (values.help === true) {
    io.out(USAGE);
    return 0;
  }
  const mcpUrl = values["mcp-url"] ?? env.T3_MONITOR_MCP_URL ?? "";
  const maxAgeMin = values["max-age-min"] === undefined ? 30 : Number(values["max-age-min"]);
  let validUrl = false;
  try {
    validUrl = mcpUrl !== "" && new URL(mcpUrl).pathname === "/mcp";
  } catch {
    validUrl = false;
  }
  if (
    values.environment === undefined ||
    !ENVIRONMENT_ID.test(values.environment) ||
    !validUrl ||
    !Number.isInteger(maxAgeMin) ||
    maxAgeMin < 1
  ) {
    io.err(`--environment (UUID) and --mcp-url (https://HOST/mcp) are required\n\n${USAGE}`);
    return 1;
  }
  const home = env.ALFA_CONTROL_TOWER_HOME ?? path.join(os.homedir(), ".alfa-control-tower");
  const monitorHome = defaultMonitorHome(env);
  const report = buildReadiness({
    environmentId: values.environment,
    mcpUrl,
    credentialFile: path.resolve(
      values["credential-file"] ?? env.T3_MONITOR_CREDENTIAL_FILE ?? defaultCredentialFile(env),
    ),
    // Flag, then the monitor's own variable, then the default: the same file the monitor was told to use.
    monitorState: path.resolve(
      values["monitor-state"] ??
        nonEmpty(env.T3_MONITOR_STATE_FILE) ??
        path.join(monitorHome, "state.json"),
    ),
    feedState: path.resolve(values["feed-state"] ?? path.join(home, "feed-state.json")),
    events: path.resolve(values.events ?? path.join(home, "events.json")),
    maxAgeMin,
    now: now(),
    bareTokenConfigured:
      (env.T3_MONITOR_TOKEN ?? "") !== "" || (env.T3_MONITOR_TOKEN_FILE ?? "") !== "",
  });
  io.out(`${JSON.stringify(report, null, 2)}\n`);
  return report.ready ? 0 : 2;
};

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = runReadinessCli(process.argv.slice(2), process.env, {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
}
