import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { parseBoardMapping, parseBoardSnapshot, isRecord } from "./board.ts";
import { ENVIRONMENT_ID, parseOwnershipFile, parseRunEvents } from "./shadow-input.ts";
import { buildShadowPreflight, toLoaded, type LoadedInput } from "./shadow-preflight.ts";

const MAX_INPUT_BYTES = 2_000_000;
const USAGE = `Shadow preflight for the ALFA control tower. Reads local files, prints a report, changes nothing.

  node src/shadow-cli.ts --allow-repo OWNER/REPO [--allow-repo ...] [options]

  --mapping PATH      mapping contract JSON        (default: <home>/mapping.json)
  --snapshot PATH     raw read-only board query    (default: <home>/snapshot.json)
  --ownership PATH    explicit thread -> task file (optional)
  --events PATH       run events file              (optional)
  --allow-repo R      repository in scope; required, there is no default scope
  --exclude-repo R    repository to leave alone, wins over --allow-repo
  --environment ID    T3 environment id whose "Session link" entries may name a task's owner
                      (without it no session link is read)
  --reveal            print real refs and ids (local use only; default output is sanitized)

<home> is $ALFA_CONTROL_TOWER_HOME, else ~/.alfa-control-tower. Exit: 0 ready, 2 blocked, 1 bad usage.
The tool opens no socket and starts no process.
`;

export interface CliIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

const insideGitWorktree = (file: string) => {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) return true;
    if (path.dirname(dir) === dir) return false;
  }
};

/**
 * Reads one local JSON input. Private data must not sit in a git worktree where it could be
 * committed, so anything not marked `"synthetic": true` is refused there. A UTF-8 byte-order mark,
 * which PowerShell adds, is stripped. Where the OS reports permissions, a group- or world-readable file is refused.
 */
const loadJson = <T extends { readonly synthetic: boolean }>(
  file: string | undefined,
  explicit: boolean,
  parse: (raw: unknown) => { ok: true; value: T } | { ok: false; errors: ReadonlyArray<string> },
): LoadedInput<T> => {
  if (file === undefined) return { status: "absent" };
  const resolved = path.resolve(file);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    return explicit ? { status: "invalid", errors: ["file_not_found"] } : { status: "absent" };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { status: "invalid", errors: ["not_a_regular_file"] };
  }
  if (stat.size > MAX_INPUT_BYTES) return { status: "invalid", errors: ["file_too_large"] };
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(resolved, "utf8").replace(/^﻿/u, ""));
  } catch {
    return { status: "invalid", errors: ["not_valid_json"] };
  }
  const synthetic = isRecord(raw) && raw.synthetic === true;
  if (!synthetic && insideGitWorktree(resolved)) {
    return { status: "invalid", errors: ["private_input_inside_git_worktree"] };
  }
  if (!synthetic && process.platform !== "win32" && (stat.mode & 0o077) !== 0) {
    return { status: "invalid", errors: ["private_input_readable_by_group_or_others"] };
  }
  return toLoaded(parse(raw));
};

export const runShadowCli = (
  argv: ReadonlyArray<string>,
  env: Readonly<Record<string, string | undefined>>,
  io: CliIo,
): number => {
  let args;
  try {
    args = parseArgs({
      args: [...argv],
      allowPositionals: false,
      strict: true,
      options: {
        mapping: { type: "string" },
        snapshot: { type: "string" },
        ownership: { type: "string" },
        events: { type: "string" },
        "allow-repo": { type: "string", multiple: true },
        "exclude-repo": { type: "string", multiple: true },
        environment: { type: "string" },
        reveal: { type: "boolean" },
        help: { type: "boolean" },
      },
    });
  } catch (error) {
    io.err(`${error instanceof Error ? error.message : "bad arguments"}\n\n${USAGE}`);
    return 1;
  }
  const { values } = args;
  if (values.environment !== undefined && !ENVIRONMENT_ID.test(values.environment)) {
    io.err(`--environment must be a lowercase UUID\n\n${USAGE}`);
    return 1;
  }
  if (values.help === true) {
    io.out(USAGE);
    return 0;
  }
  const home = env.ALFA_CONTROL_TOWER_HOME ?? path.join(os.homedir(), ".alfa-control-tower");
  const pick = (flag: string | undefined, fallback: string | undefined) =>
    flag !== undefined
      ? { file: flag, explicit: true }
      : { file: fallback === undefined ? undefined : path.join(home, fallback), explicit: false };

  const mappingFile = pick(values.mapping, "mapping.json");
  const mapping = loadJson(mappingFile.file, mappingFile.explicit, parseBoardMapping);
  const snapshotFile = pick(values.snapshot, "snapshot.json");
  const snapshot = loadJson(snapshotFile.file, snapshotFile.explicit, parseBoardSnapshot);
  const ownershipFile = pick(values.ownership, "ownership.json");
  const ownership = loadJson(ownershipFile.file, ownershipFile.explicit, (raw) =>
    mapping.status === "loaded"
      ? parseOwnershipFile(raw, mapping.value)
      : { ok: false as const, errors: ["ownership:needs_a_valid_mapping_first"] },
  );
  const eventsFile = pick(values.events, "events.json");
  const events = loadJson(eventsFile.file, eventsFile.explicit, parseRunEvents);

  const report = buildShadowPreflight({
    mapping,
    snapshot,
    ownership,
    events,
    allowedRepositories: values["allow-repo"] ?? [],
    excludedRepositories: values["exclude-repo"] ?? [],
    reveal: values.reveal === true,
    environmentId: values.environment,
  });
  io.out(`${JSON.stringify(report, null, 2)}\n`);
  return report.shadowRunReady ? 0 : 2;
};

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = runShadowCli(process.argv.slice(2), process.env, {
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
}
