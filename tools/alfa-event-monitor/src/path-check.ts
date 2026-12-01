import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import {
  ensurePrivateDirectory,
  insideGitWorktree,
  isInsideT3Userdata,
  realLocation,
  type InstallLocation,
} from "./private-file.ts";

/**
 * Whether a pilot may create its run directory where it was told to. Reads metadata only; with `--create` it
 * makes the run directory (user-only) after every check passes. Any doubt is a refusal: a work root that is,
 * resolves into, or is reached through a link or short-name alias of T3's own state, a git worktree, or
 * anywhere other than where it appears to be.
 */
export const checkWorkRoot = (
  workRoot: string,
  runDir: string,
  where: InstallLocation = {},
): ReadonlyArray<string> => {
  const reasons: Array<string> = [];
  const root = path.resolve(workRoot);
  const run = path.resolve(runDir);
  if (isInsideT3Userdata(root, where) || isInsideT3Userdata(run, where)) {
    reasons.push("inside_t3_userdata");
  }
  if (insideGitWorktree(root) || insideGitWorktree(run)) reasons.push("inside_git_worktree");
  // The existing part of the path must be what it appears to be: no symlink, junction or 8.3 alias on the way.
  const real = realLocation(root);
  const same =
    process.platform === "win32" ? real.toLowerCase() === root.toLowerCase() : real === root;
  if (!same) reasons.push("work_root_resolves_elsewhere");
  // The run directory must sit directly inside the work root, whatever it resolves to.
  const relative = path.relative(root, run);
  if (
    relative === "" ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    relative.includes(path.sep)
  ) {
    reasons.push("run_dir_not_directly_inside_work_root");
  }
  if (fs.existsSync(run)) reasons.push("run_dir_already_exists");
  return reasons;
};

const USAGE = `Checks where a pilot may create its run directory. Reads metadata only unless --create is given.

  node src/path-check.ts --work-root DIR --run DIR [--create]

Prints {"ok":true|false,"reasons":[...]}. Exit 0 ok, 2 refused, 1 usage.
`;

export const runPathCheck = (
  argv: ReadonlyArray<string>,
  out: (text: string) => void,
  where: InstallLocation = {},
): number => {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...argv],
      allowPositionals: false,
      strict: true,
      options: {
        "work-root": { type: "string" },
        run: { type: "string" },
        create: { type: "boolean" },
      },
    }));
  } catch {
    out(USAGE);
    return 1;
  }
  if (values["work-root"] === undefined || values.run === undefined) {
    out(USAGE);
    return 1;
  }
  const reasons = checkWorkRoot(values["work-root"], values.run, where);
  if (reasons.length === 0 && values.create === true) {
    ensurePrivateDirectory(path.resolve(values["work-root"]));
    ensurePrivateDirectory(path.resolve(values.run));
  }
  out(`${JSON.stringify({ ok: reasons.length === 0, reasons })}\n`);
  return reasons.length === 0 ? 0 : 2;
};

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = runPathCheck(process.argv.slice(2), (text) => process.stdout.write(text));
}
