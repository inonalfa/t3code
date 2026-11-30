import { spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Files that hold a credential or private ids are readable by the current OS user only: mode 0600 in
 * a 0700 directory on POSIX, and a protected (non-inherited) ACL naming only that user on Windows.
 * A file whose protection cannot be confirmed is refused, never read on trust.
 */
export class PrivateFileError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "PrivateFileError";
    this.code = code;
  }
}

export interface ExecResult {
  readonly status: number | null;
  readonly stdout: string;
}
export type Exec = (command: string, args: ReadonlyArray<string>) => ExecResult;

export interface PrivateFileOps {
  readonly platform: NodeJS.Platform;
  readonly exec: Exec;
}

/**
 * Fixed argv, no shell: a path is data, never part of a command line to be parsed. On Windows the
 * two system tools are called by absolute path, so neither a hijacked PATH nor another `whoami`
 * (Git's coreutils one has no `/user`) can stand in for them.
 */
const realExec: Exec = (command, args) => {
  const resolved =
    process.platform === "win32" && (command === "whoami" || command === "icacls")
      ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", `${command}.exe`)
      : command;
  const result = spawnSync(resolved, [...args], { encoding: "utf8", windowsHide: true });
  return { status: result.status, stdout: result.stdout ?? "" };
};

export const realOps: PrivateFileOps = { platform: process.platform, exec: realExec };

export const insideGitWorktree = (file: string): boolean => {
  for (let dir = path.dirname(path.resolve(file)); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, ".git"))) return true;
    if (path.dirname(dir) === dir) return false;
  }
};

// The account a process runs as does not change, and each lookup is two child processes.
const windowsUsers = new WeakMap<Exec, { readonly principal: string; readonly sid: string }>();

const currentWindowsUser = (ops: PrivateFileOps) => {
  const cached = windowsUsers.get(ops.exec);
  if (cached !== undefined) return cached;
  const name = ops.exec("whoami", []);
  const sid = ops.exec("whoami", ["/user", "/fo", "csv", "/nh"]);
  const principal = name.stdout.trim();
  const sidMatch = /"(S-1-[0-9-]+)"\s*$/u.exec(sid.stdout.trim());
  if (name.status !== 0 || principal === "" || sid.status !== 0 || sidMatch === null) {
    throw new PrivateFileError("windows_user_unknown");
  }
  const user = { principal, sid: sidMatch[1]! };
  windowsUsers.set(ops.exec, user);
  return user;
};

/** Removes inherited access and leaves exactly one grant: the current user. */
const lockWindows = (target: string, ops: PrivateFileOps, directory: boolean) => {
  const { sid } = currentWindowsUser(ops);
  const grant = directory ? `*${sid}:(OI)(CI)F` : `*${sid}:F`;
  const result = ops.exec("icacls", [target, "/inheritance:r", "/grant:r", grant]);
  if (result.status !== 0) throw new PrivateFileError("windows_acl_not_applied");
};

/** The principals icacls lists for a path. The first line carries the path before its first entry. */
export const parseIcaclsPrincipals = (output: string, target: string): ReadonlyArray<string> => {
  const principals: Array<string> = [];
  for (const raw of output.split(/\r?\n/u)) {
    let line = raw.trim();
    if (line === "" || /^Successfully processed/iu.test(line)) continue;
    if (line.toLowerCase().startsWith(target.toLowerCase())) line = line.slice(target.length);
    const match = /^(.+?):((?:\([^)]*\))+)$/u.exec(line.trim());
    if (match === null) throw new PrivateFileError("windows_acl_unreadable");
    principals.push(match[1]!.trim());
  }
  return principals;
};

const verifyWindows = (target: string, ops: PrivateFileOps) => {
  const { principal } = currentWindowsUser(ops);
  const result = ops.exec("icacls", [target]);
  if (result.status !== 0) throw new PrivateFileError("windows_acl_unreadable");
  const principals = parseIcaclsPrincipals(result.stdout, target);
  if (principals.length === 0) throw new PrivateFileError("windows_acl_unreadable");
  if (!principals.every((name) => name.toLowerCase() === principal.toLowerCase())) {
    throw new PrivateFileError("readable_by_other_accounts");
  }
};

/**
 * Throws unless `file` is a regular file (not a link) reachable only by the current user. Called
 * before every read of a credential.
 */
export const assertPrivateFile = (file: string, ops: PrivateFileOps = realOps): fs.Stats => {
  const resolved = path.resolve(file);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    throw new PrivateFileError("file_not_found");
  }
  if (stat.isSymbolicLink() || !stat.isFile()) throw new PrivateFileError("not_a_regular_file");
  if (ops.platform === "win32") {
    verifyWindows(resolved, ops);
  } else {
    if ((stat.mode & 0o077) !== 0) throw new PrivateFileError("readable_by_group_or_others");
    if (typeof process.getuid === "function" && stat.uid !== process.getuid()) {
      throw new PrivateFileError("owned_by_another_user");
    }
  }
  return stat;
};

/** Makes the directory (user-only where it is new, on every platform), so a lock or file in it is too. */
export const ensurePrivateDirectory = (dir: string, ops: PrivateFileOps = realOps) => {
  const created = !fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (created && ops.platform === "win32") lockWindows(dir, ops, true);
};

/**
 * Creates the file empty, locks it, and only then writes: the secret never exists in a file another
 * account could open. Replaces the target atomically.
 */
export const writePrivateFile = (
  file: string,
  content: string,
  ops: PrivateFileOps = realOps,
  options: { readonly allowInsideGitWorktree?: boolean } = {},
) => {
  const resolved = path.resolve(file);
  if (options.allowInsideGitWorktree !== true && insideGitWorktree(resolved)) {
    throw new PrivateFileError("private_file_inside_git_worktree");
  }
  const dir = path.dirname(resolved);
  ensurePrivateDirectory(dir, ops);
  const temp = path.join(
    dir,
    `.${path.basename(resolved)}.${crypto.randomBytes(6).toString("hex")}`,
  );
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    if (ops.platform === "win32") lockWindows(temp, ops, false);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } catch (error) {
    fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
    throw error;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(temp, resolved);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
  assertPrivateFile(resolved, ops);
};

export const defaultMonitorHome = (env: Readonly<Record<string, string | undefined>>) =>
  env.ALFA_EVENT_MONITOR_HOME !== undefined && env.ALFA_EVENT_MONITOR_HOME !== ""
    ? path.resolve(env.ALFA_EVENT_MONITOR_HOME)
    : path.join(os.homedir(), ".alfa-event-monitor");
