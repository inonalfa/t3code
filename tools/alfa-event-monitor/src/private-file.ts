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

export interface InstallLocation {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly homedir?: string;
}

/** Windows ignores trailing dots and spaces in a name and the long-path prefixes; both name the same folder. */
const normalizeSegments = (value: string): Array<string> => {
  const bare = value.replace(/^[\\/][\\/][?.][\\/]/u, "");
  return bare
    .split(/[\\/]+/u)
    .map((part) =>
      (process.platform === "win32" ? part.replace(/[. ]+$/u, "") : part).toLowerCase(),
    )
    .filter((part) => part !== "" && part !== ".");
};

/** The real location of a path that may not exist yet: its deepest existing ancestor resolved, the rest appended. */
export const realLocation = (target: string): string => {
  const tail: Array<string> = [];
  for (let current = path.resolve(target); ; current = path.dirname(current)) {
    try {
      return path.join(fs.realpathSync.native(current), ...tail.toReversed());
    } catch {
      tail.push(path.basename(current));
      if (path.dirname(current) === current) return path.resolve(target);
    }
  }
};

const startsWithSegments = (segments: Array<string>, prefix: Array<string>) =>
  prefix.length > 0 && prefix.every((part, index) => segments[index] === part);

/**
 * True when a path is, or resolves into, T3 Code's own state: any `.t3/userdata` pair at any depth
 * (so `.t3/scratch/…/.t3/userdata` is caught), the install's real folder as reached through a symlink or
 * junction, `..`, mixed separators, case or Windows name quirks, and the folder a custom `T3CODE_HOME` names.
 */
export const isInsideT3Userdata = (target: string, where: InstallLocation = {}): boolean => {
  const env = where.env ?? process.env;
  const forms = [path.resolve(target), realLocation(target)];
  const roots = [path.join(where.homedir ?? os.homedir(), ".t3", "userdata")];
  if (env.T3CODE_HOME !== undefined && env.T3CODE_HOME !== "") {
    roots.push(path.join(path.resolve(env.T3CODE_HOME), "userdata"));
  }
  const rootSegments = roots.flatMap((root) => [
    normalizeSegments(root),
    normalizeSegments(realLocation(root)),
  ]);
  return forms.some((form) => {
    const segments = normalizeSegments(form);
    const named = segments.some(
      (part, index) => part === ".t3" && segments[index + 1] === "userdata",
    );
    return named || rootSegments.some((root) => startsWithSegments(segments, root));
  });
};

/** Every writer calls this before it creates or writes anything. */
export const assertNotInT3Userdata = (target: string, where: InstallLocation = {}) => {
  if (isInsideT3Userdata(target, where)) throw new PrivateFileError("path_inside_t3_userdata");
};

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
  assertNotInT3Userdata(dir);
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
  assertNotInT3Userdata(resolved);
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

/** Appends to a user-only file (created empty, locked first), refusing T3's own data. */
export const appendPrivateFile = (file: string, text: string, ops: PrivateFileOps = realOps) => {
  const resolved = path.resolve(file);
  assertNotInT3Userdata(resolved);
  if (!fs.existsSync(resolved)) writePrivateFile(resolved, "", ops);
  fs.appendFileSync(resolved, text);
};

/**
 * Shifts `file` to `file.1`, `file.1` to `file.2`, and so on, deleting only the one exact name beyond `keep`.
 * Never recursive, never a pattern: this bounds a log's disk use and touches nothing else.
 */
export const rotateFiles = (file: string, keep: number) => {
  const resolved = path.resolve(file);
  assertNotInT3Userdata(resolved);
  fs.rmSync(`${resolved}.${keep}`, { force: true });
  for (let n = keep - 1; n >= 1; n -= 1) {
    if (fs.existsSync(`${resolved}.${n}`))
      fs.renameSync(`${resolved}.${n}`, `${resolved}.${n + 1}`);
  }
  fs.renameSync(resolved, `${resolved}.1`);
};

export const defaultMonitorHome = (env: Readonly<Record<string, string | undefined>>) =>
  env.ALFA_EVENT_MONITOR_HOME !== undefined && env.ALFA_EVENT_MONITOR_HOME !== ""
    ? path.resolve(env.ALFA_EVENT_MONITOR_HOME)
    : path.join(os.homedir(), ".alfa-event-monitor");
