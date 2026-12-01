import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  assertPrivateFile,
  defaultMonitorHome,
  ensurePrivateDirectory,
  realOps,
  writePrivateFile,
  type PrivateFileOps,
} from "../../alfa-event-monitor/src/private-file.ts";
import {
  emptyFeedState,
  ingestLines,
  parseFeedState,
  scopeFrom,
  scopeKeyOf,
  staleBlockedThreads,
  toEventsFile,
  type FeedState,
  type IngestReport,
} from "./run-event-feed.ts";
import { ENVIRONMENT_ID } from "./shadow-input.ts";

const READ_BYTES = 1024 * 1024;
const MAX_ROUNDS = 64;
const MAX_ANCHOR_BYTES = 4096;
const TAIL_BYTES = 256;
const MAX_STATE_BYTES = 8 * 1024 * 1024;

const USAGE = `Run-event feed for the ALFA control tower Shadow preflight.
Reads the event monitor's notification log, writes the validated run events the preflight reads.
No network, no process, no board or T3 write. Prints one JSON report; exit 0 ready, 2 blocked, 1 usage.

  node src/run-event-feed-cli.ts --environment ENV_UUID --allow-project ID [--allow-project ...] [options]

  --environment ID     T3 environment id the monitor watches (lowercase UUID). Notifications for any
                       other environment are refused. Set T3_MONITOR_ENVIRONMENT_ID to the same value.
  --allow-project ID   T3 project id in scope; required, there is no default scope
  --exclude-project ID project to leave alone (wins over --allow-project)
  --exclude-thread ID  thread to leave alone
  --source PATH        monitor notification log   (default: <monitor home>/notifications.jsonl)
  --state PATH         feed cursor and dedupe     (default: <home>/feed-state.json)
  --out PATH           run events for shadow-cli  (default: <home>/events.json)
  --synthetic          mark the output as a test fixture ("synthetic": true); allows a git worktree

<monitor home> is $ALFA_EVENT_MONITOR_HOME, else ~/.alfa-event-monitor.
<home> is $ALFA_CONTROL_TOWER_HOME, else ~/.alfa-control-tower.
`;

export interface CliIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

export interface FeedPaths {
  readonly source: string;
  readonly state: string;
  readonly out: string;
}

const sumReports = (a: IngestReport, b: IngestReport): IngestReport => {
  const rejected: Record<string, number> = { ...a.rejected };
  for (const [key, count] of Object.entries(b.rejected))
    rejected[key] = (rejected[key] ?? 0) + count;
  return {
    linesRead: a.linesRead + b.linesRead,
    accepted: a.accepted + b.accepted,
    duplicates: a.duplicates + b.duplicates,
    released: a.released + b.released,
    held: b.held,
    heldExpired: a.heldExpired + b.heldExpired,
    malformedLines: a.malformedLines + b.malformedLines,
    oversizedLines: a.oversizedLines + b.oversizedLines,
    rejected,
    monitorStatus: b.monitorStatus,
  };
};

const emptyReport = (state: FeedState): IngestReport => ({
  linesRead: 0,
  accepted: 0,
  duplicates: 0,
  released: 0,
  held: state.held.length,
  heldExpired: 0,
  malformedLines: 0,
  oversizedLines: 0,
  rejected: {},
  monitorStatus: state.monitorStatus,
});

/** The first line identifies a log: a replaced or rotated file starts with a different one. */
const anchorOf = (fd: number, size: number): string | null => {
  const buffer = Buffer.alloc(Math.min(size, MAX_ANCHOR_BYTES));
  fs.readSync(fd, buffer, 0, buffer.length, 0);
  const end = buffer.indexOf(0x0a);
  return end < 0
    ? null
    : crypto.createHash("sha256").update(buffer.subarray(0, end)).digest("hex").slice(0, 32);
};

/** The bytes just before the cursor. If they change, the log was rewritten under the cursor. */
const tailOf = (fd: number, offset: number): string | null => {
  if (offset <= 0) return null;
  const length = Math.min(offset, TAIL_BYTES);
  const buffer = Buffer.alloc(length);
  fs.readSync(fd, buffer, 0, length, offset - length);
  return crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 32);
};

const loadState = (file: string, ops: PrivateFileOps, now: Date, scopeKey: string) => {
  const fresh = { ...emptyFeedState(), scopeKey };
  if (!fs.existsSync(file)) return { state: fresh, note: null };
  try {
    const stat = assertPrivateFile(file, ops);
    if (stat.size > MAX_STATE_BYTES) throw new Error("too large");
    const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof raw === "object" && raw !== null && (raw as { version?: unknown }).version === 1) {
      // Written under rules that kept a bare "waiting" as a blocked run. Nothing in it says which
      // events those were, so it is set aside and rebuilt from the log under the current rules.
      fs.renameSync(file, `${file}.v1-${now.getTime()}`);
      return { state: fresh, note: "feed_state_rebuilt_for_updated_rules" };
    }
    const parsed = parseFeedState(raw);
    if (parsed === undefined) throw new Error("invalid");
    if (parsed.scopeKey !== scopeKey) {
      // Narrowed scope would keep events it no longer allows; widened scope would miss ones already
      // skipped as out of scope. Either way the log is the record: rebuild from it.
      return { state: fresh, note: "scope_changed_rebuilt_from_log" };
    }
    return { state: parsed, note: null };
  } catch {
    // The log is the record and ids are deterministic, so rebuilding from it is safe. The bad file is
    // set aside, never deleted or trusted.
    fs.renameSync(file, `${file}.corrupt-${now.getTime()}`);
    return { state: fresh, note: "feed_state_reset_from_corrupt_or_unsafe_file" };
  }
};

/**
 * One writer at a time: two overlapping runs would each rewrite the cursor from a stale copy. A lock
 * left by a process that no longer exists is taken over; one held by a live process blocks.
 */
const takeLock = (stateFile: string, ops: PrivateFileOps): (() => void) | null => {
  ensurePrivateDirectory(path.dirname(stateFile), ops);
  const lock = `${stateFile}.lock`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lock, "wx", 0o600);
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => fs.rmSync(lock, { force: true });
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw error;
      const holder = Number(fs.readFileSync(lock, "utf8").trim());
      let alive = false;
      if (Number.isInteger(holder) && holder > 0) {
        try {
          process.kill(holder, 0);
          alive = true;
        } catch (killError) {
          alive = (killError as { code?: string }).code === "EPERM";
        }
      }
      if (alive) return null;
      fs.rmSync(lock, { force: true });
    }
  }
  return null;
};

export interface FeedOptions {
  readonly paths: FeedPaths;
  readonly environmentId: string;
  readonly allowedProjectIds: ReadonlyArray<string>;
  readonly excludedProjectIds?: ReadonlyArray<string>;
  readonly excludedThreadIds?: ReadonlyArray<string>;
  readonly synthetic: boolean;
  readonly now: Date;
  readonly ops?: PrivateFileOps;
}

export const runFeedOnce = (options: FeedOptions) => {
  const release = takeLock(options.paths.state, options.ops ?? realOps);
  if (release === null) {
    const none = emptyFeedState();
    return finish(none, emptyReport(none), [], ["feed_already_running"], false, options);
  }
  try {
    return runFeedLocked(options);
  } finally {
    release();
  }
};

const runFeedLocked = (options: FeedOptions) => {
  const ops = options.ops ?? realOps;
  const { paths, now } = options;
  const scope = scopeFrom({
    environmentId: options.environmentId,
    allowedProjectIds: options.allowedProjectIds,
    excludedProjectIds: options.excludedProjectIds ?? [],
    excludedThreadIds: options.excludedThreadIds ?? [],
  });
  const notes: Array<string> = [];
  const blockers: Array<string> = [];

  let sourceStat: fs.Stats | undefined;
  try {
    sourceStat = fs.lstatSync(paths.source);
  } catch {
    sourceStat = undefined;
  }
  if (sourceStat === undefined) blockers.push("notification_log_not_found");
  else if (sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
    blockers.push("notification_log_not_a_regular_file");
  }
  if (blockers.length > 0) {
    return finish(emptyFeedState(), emptyReport(emptyFeedState()), notes, blockers, false, options);
  }

  const scopeKey = scopeKeyOf(scope);
  const loaded = loadState(paths.state, ops, now, scopeKey);
  if (loaded.note !== null) notes.push(loaded.note);
  let state = loaded.state;
  let report = emptyReport(state);

  const fd = fs.openSync(paths.source, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const anchor = anchorOf(fd, size);
    let offset = state.offset;
    if (state.anchor !== null && anchor !== null && anchor !== state.anchor) {
      offset = 0;
      notes.push("notification_log_replaced_reread_from_start");
    } else if (size < offset) {
      offset = 0;
      notes.push("notification_log_shrank_reread_from_start");
    } else if (offset > 0 && state.tailAnchor !== null && tailOf(fd, offset) !== state.tailAnchor) {
      // Same first line and not shorter, yet the bytes before the cursor differ: truncated and refilled.
      offset = 0;
      notes.push("notification_log_rewritten_before_cursor_reread_from_start");
    }
    // Released and expired held events are applied once even when the log has nothing new.
    ({ state, report } = (() => {
      const result = ingestLines(state, [], scope, now);
      return { state: result.state, report: sumReports(report, result.report) };
    })());
    for (let round = 0; round < MAX_ROUNDS; round += 1) {
      const buffer = Buffer.alloc(READ_BYTES);
      const read = fs.readSync(fd, buffer, 0, READ_BYTES, offset);
      if (read === 0) break;
      const chunk = buffer.subarray(0, read);
      const lastNewline = chunk.lastIndexOf(0x0a);
      if (lastNewline < 0) {
        if (read < READ_BYTES) break;
        // A whole read with no line break: a line far beyond any notification. Skip it.
        offset += read;
        report = { ...report, oversizedLines: report.oversizedLines + 1 };
        continue;
      }
      const lines = chunk
        .subarray(0, lastNewline)
        .toString("utf8")
        .split("\n")
        .map((line) => line.replace(/\r$/u, ""))
        .filter((line) => line.trim() !== "");
      const result = ingestLines(state, lines, scope, now);
      state = result.state;
      report = sumReports(report, result.report);
      offset += lastNewline + 1;
      if (read < READ_BYTES) break;
    }
    state = { ...state, offset, anchor: anchor ?? state.anchor, tailAnchor: tailOf(fd, offset) };
  } finally {
    fs.closeSync(fd);
  }
  const malformedTotal = report.malformedLines + report.oversizedLines;
  if (malformedTotal > 5 && malformedTotal * 10 > report.linesRead) {
    blockers.push("notification_log_mostly_malformed");
  }
  if ((report.rejected.claims_task_success ?? 0) > 0) blockers.push("a_line_claims_task_success");
  if ((report.rejected.wrong_environment ?? 0) > 0) blockers.push("lines_for_another_environment");
  for (const kind of ["monitor_auth_required", "monitor_protocol_error", "monitor_state_reset"]) {
    const count = report.monitorStatus[kind] ?? 0;
    if (count > 0) notes.push(`monitor_status_seen:${kind}:${count}`);
  }
  return finish(state, report, notes, blockers, true, options);
};

const finish = (
  state: FeedState,
  report: IngestReport,
  notes: Array<string>,
  blockers: Array<string>,
  write: boolean,
  options: FeedOptions,
) => {
  const ops = options.ops ?? realOps;
  const stale = staleBlockedThreads(state.events, options.now);
  if (stale > 0) notes.push(`stale_blocked_unresolved:${stale}`);
  if (write) {
    // Output first, state second: a crash in between replays the same lines to the same ids.
    const writeOptions = { allowInsideGitWorktree: options.synthetic };
    writePrivateFile(
      options.paths.out,
      `${JSON.stringify(toEventsFile(state.events, options.synthetic))}\n`,
      ops,
      writeOptions,
    );
    writePrivateFile(options.paths.state, `${JSON.stringify(state)}\n`, ops, writeOptions);
  }
  return {
    report: "alfa-control-tower-run-event-feed",
    version: 1,
    mode: "shadow",
    sideEffects: {
      network: false,
      boardWrites: 0,
      agentLaunches: 0,
      noticesSent: 0,
      apiCalls: 0,
      filesWritten: write ? 2 : 0,
      note: "Reads the notification log; writes only the run-event file and its own cursor.",
    },
    provenance: {
      source: "local_monitor_notification_log",
      authenticated: false,
      note: "A local file cannot prove it came from a live server; readiness reports that separately.",
      synthetic: options.synthetic,
    },
    ingest: report,
    events: {
      retained: state.events.length,
      staleBlockedThreads: stale,
      heldForClockSkew: state.held.length,
      lastEventAt: state.lastEventAt,
      lastIngestAt: state.lastIngestAt,
    },
    notes,
    blockers,
    ready: blockers.length === 0,
  };
};

export const runFeedCli = (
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
        "allow-project": { type: "string", multiple: true },
        "exclude-project": { type: "string", multiple: true },
        "exclude-thread": { type: "string", multiple: true },
        source: { type: "string" },
        state: { type: "string" },
        out: { type: "string" },
        synthetic: { type: "boolean" },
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
  if (values.environment === undefined || !ENVIRONMENT_ID.test(values.environment)) {
    io.err(`--environment must be a lowercase UUID\n\n${USAGE}`);
    return 1;
  }
  if ((values["allow-project"] ?? []).length === 0) {
    io.err(`--allow-project is required; there is no default scope\n\n${USAGE}`);
    return 1;
  }
  const home = env.ALFA_CONTROL_TOWER_HOME ?? path.join(os.homedir(), ".alfa-control-tower");
  const result = runFeedOnce({
    paths: {
      // Flag, then the monitor's own variable for its log, then the default.
      source: path.resolve(
        values.source ??
          (env.T3_MONITOR_NOTIFY_FILE !== undefined &&
          env.T3_MONITOR_NOTIFY_FILE !== "" &&
          env.T3_MONITOR_NOTIFY_FILE !== "-"
            ? env.T3_MONITOR_NOTIFY_FILE
            : path.join(defaultMonitorHome(env), "notifications.jsonl")),
      ),
      state: path.resolve(values.state ?? path.join(home, "feed-state.json")),
      out: path.resolve(values.out ?? path.join(home, "events.json")),
    },
    environmentId: values.environment,
    allowedProjectIds: values["allow-project"] ?? [],
    excludedProjectIds: values["exclude-project"] ?? [],
    excludedThreadIds: values["exclude-thread"] ?? [],
    synthetic: values.synthetic === true,
    now: now(),
  });
  io.out(`${JSON.stringify(result, null, 2)}\n`);
  return result.ready ? 0 : 2;
};

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    process.exitCode = runFeedCli(process.argv.slice(2), process.env, {
      out: (text) => process.stdout.write(text),
      err: (text) => process.stderr.write(text),
    });
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({ level: "error", event: "fatal", code: error instanceof Error && "code" in error ? String(error.code) : "unexpected_error" })}\n`,
    );
    process.exitCode = 2;
  }
}
