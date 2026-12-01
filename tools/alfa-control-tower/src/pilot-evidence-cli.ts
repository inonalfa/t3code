import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { evaluatePilot, type PollEvidence } from "./pilot-evidence.ts";
import { parseFeedState } from "./run-event-feed.ts";
import { ENVIRONMENT_ID } from "./shadow-input.ts";

const USAGE = `Reads a pilot run directory and prints what the pilot proves. Reads files only.

  node src/pilot-evidence-cli.ts --dir RUN_DIR --environment ENV_UUID

Prints one JSON object of labels, counts and reason codes (no ids, titles or paths).
Exit: 0 verified, 10 unverified (healthy, but no proven live transition), 20 error (something is wrong), 1 usage.
`;

export interface CliIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const readText = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8").replace(/^﻿/u, "");
  } catch {
    return null;
  }
};
const readJson = (file: string): unknown => {
  const text = readText(file);
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

export const runEvidenceCli = (argv: ReadonlyArray<string>, io: CliIo): number => {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      allowPositionals: false,
      strict: true,
      options: {
        dir: { type: "string" },
        environment: { type: "string" },
        help: { type: "boolean" },
      },
    }));
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : "bad arguments"}\n\n${USAGE}`);
    return 1;
  }
  if (values.help === true) {
    io.out(USAGE);
    return 0;
  }
  if (
    values.dir === undefined ||
    values.environment === undefined ||
    !ENVIRONMENT_ID.test(values.environment)
  ) {
    io.err(`--dir and --environment (lowercase UUID) are required\n\n${USAGE}`);
    return 1;
  }
  const dir = path.resolve(values.dir);
  const pollsRaw = readJson(path.join(dir, "polls.json"));
  const steps = readJson(path.join(dir, "steps.json"));
  const polls: Array<PollEvidence> = [];
  if (Array.isArray(pollsRaw)) {
    for (const entry of pollsRaw as Array<Record<string, unknown>>) {
      const index = entry.index;
      if (
        typeof index !== "number" ||
        typeof entry.startedAt !== "string" ||
        typeof entry.endedAt !== "string" ||
        typeof entry.exitCode !== "number"
      ) {
        continue;
      }
      const pollDir = path.join(dir, `poll-${index}`);
      polls.push({
        index,
        startedAt: entry.startedAt,
        endedAt: entry.endedAt,
        exitCode: entry.exitCode,
        stateAfter: readJson(path.join(pollDir, "state-after.json")),
        notices: (readText(path.join(pollDir, "notices.jsonl")) ?? "")
          .split(/\r?\n/u)
          .filter((l) => l !== ""),
      });
    }
  }
  const stepsRecord =
    typeof steps === "object" && steps !== null ? (steps as Record<string, unknown>) : {};
  const feedStateRaw = readJson(path.join(dir, "feed-state.json"));
  const feedState = feedStateRaw === null ? undefined : parseFeedState(feedStateRaw);
  const verdict = evaluatePilot({
    environmentId: values.environment,
    polls,
    logExists: fs.existsSync(path.join(dir, "notifications.jsonl")),
    feedExitCode: typeof stepsRecord.feedExitCode === "number" ? stepsRecord.feedExitCode : null,
    feedReport: readJson(path.join(dir, "feed-report.json")),
    feedEventIds: feedState === undefined ? null : feedState.events.map((event) => event.id),
    readinessExitCode:
      typeof stepsRecord.readinessExitCode === "number" ? stepsRecord.readinessExitCode : null,
    readiness: readJson(path.join(dir, "readiness.json")),
  });
  io.out(
    `${JSON.stringify({ report: "alfa-control-tower-pilot-evidence", version: 1, ...verdict }, null, 2)}\n`,
  );
  return verdict.exitCode;
};

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = runEvidenceCli(process.argv.slice(2), {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
}
