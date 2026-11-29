#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Synchronous file, hash and process access keeps this standalone CLI free of an Effect runtime.

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import * as NodeProcess from "node:process";

import { print, printError } from "./cli.ts";

const MANIFEST_NAME = "alfa-backup-manifest.json";
const MANIFEST_VERSION = 1;
const SQLITE_FILE = /\.(sqlite|sqlite3|db)$/i;
const SQLITE_SIDECAR = /\.(sqlite|sqlite3|db)-(wal|shm|journal)$/i;

export interface SqliteSummary {
  readonly integrity: string;
  readonly tables: Readonly<Record<string, number>>;
}

export interface ManifestEntry {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
  readonly sqlite?: SqliteSummary;
}

export interface BackupManifest {
  readonly version: typeof MANIFEST_VERSION;
  readonly createdAt: string;
  readonly files: readonly ManifestEntry[];
  /** SQLite sidecars that were folded into their database snapshot instead of copied. */
  readonly foldedSidecars: readonly string[];
}

export class BackupSafetyError extends Schema.TaggedError<BackupSafetyError>()(
  "BackupSafetyError",
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

export const safetyError = (reason: string) => new BackupSafetyError({ reason });

/** Directories the real T3 Code install uses. Tests and restores must never touch them. */
export function defaultProtectedPaths(
  homeDirectory = NodeOS.homedir(),
  appData = NodeProcess.env.APPDATA,
): string[] {
  return [
    NodePath.join(homeDirectory, ".t3"),
    ...(appData
      ? ["t3code-v2", "t3code", "T3 Code (Alpha)", "T3 Code (Dev)", "t3code-dev"].map((name) =>
          NodePath.join(appData, name),
        )
      : []),
  ];
}

function normalize(value: string): string {
  const resolved = NodePath.resolve(value);
  return HostProcess.Platform.defaultValue() === "win32" ? resolved.toLowerCase() : resolved;
}

function isInside(child: string, parent: string): boolean {
  const relative = NodePath.relative(normalize(parent), normalize(child));
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
}

function overlapsProtected(candidate: string, protectedPaths: readonly string[]): string | null {
  return (
    protectedPaths.find((live) => isInside(candidate, live) || isInside(live, candidate)) ?? null
  );
}

function isEmptyOrMissing(dir: string): boolean {
  return !NodeFS.existsSync(dir) || NodeFS.readdirSync(dir).length === 0;
}

function sha256File(file: string): string {
  const hash = NodeCrypto.createHash("sha256");
  const fd = NodeFS.openSync(file, "r");
  try {
    const buffer = Buffer.allocUnsafe(1 << 20);
    for (let read = NodeFS.readSync(fd, buffer, 0, buffer.length, null); read > 0;) {
      hash.update(buffer.subarray(0, read));
      read = NodeFS.readSync(fd, buffer, 0, buffer.length, null);
    }
  } finally {
    NodeFS.closeSync(fd);
  }
  return hash.digest("hex");
}

function walk(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string) => {
    for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
      const full = NodePath.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw safetyError(`Refusing to follow symbolic link: ${full}`);
      }
      if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) out.push(full);
    }
  };
  visit(root);
  return out.toSorted();
}

function toPosix(relative: string): string {
  return relative.split(NodePath.sep).join("/");
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export function summarizeSqlite(file: string): SqliteSummary {
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    const integrity = String(
      (db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check,
    );
    const names = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as Array<{ name: string }>;
    const tables: Record<string, number> = {};
    for (const { name } of names.toSorted((a, b) => a.name.localeCompare(b.name))) {
      const row = db.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdentifier(name)}`).get() as {
        n: number;
      };
      tables[name] = Number(row.n);
    }
    return { integrity, tables };
  } finally {
    db.close();
  }
}

/**
 * Snapshots a SQLite database without ever opening the source: the main file and its WAL/SHM
 * are copied into a private temp directory, and only that copy is opened. `VACUUM INTO` then
 * folds the WAL into one self-contained file.
 */
function snapshotSqlite(source: string, destination: string) {
  const scratch = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "alfa-sqlite-"));
  try {
    const copy = NodePath.join(scratch, NodePath.basename(source));
    NodeFS.copyFileSync(source, copy);
    for (const suffix of ["-wal", "-shm"]) {
      if (NodeFS.existsSync(source + suffix)) NodeFS.copyFileSync(source + suffix, copy + suffix);
    }
    const db = new NodeSqlite.DatabaseSync(copy);
    try {
      db.exec(`VACUUM INTO '${destination.replaceAll("'", "''")}'`);
    } finally {
      db.close();
    }
  } finally {
    NodeFS.rmSync(scratch, { recursive: true, force: true });
  }
}

export function createBackup(input: {
  readonly sourceDir: string;
  readonly backupDir: string;
  readonly protectedPaths?: readonly string[];
  readonly allowLiveSource?: boolean;
}): BackupManifest {
  const protectedPaths = input.protectedPaths ?? defaultProtectedPaths();
  if (!NodeFS.statSync(input.sourceDir, { throwIfNoEntry: false })?.isDirectory()) {
    throw safetyError(`Source is not a directory: ${input.sourceDir}`);
  }
  if (!input.allowLiveSource) {
    const live = overlapsProtected(input.sourceDir, protectedPaths);
    if (live) {
      throw safetyError(
        `Source overlaps the live T3 Code data at ${live}. Stop T3 Code first, then pass --allow-live-source.`,
      );
    }
  }
  const liveBackup = overlapsProtected(input.backupDir, protectedPaths);
  if (liveBackup) {
    throw safetyError(`Backup destination overlaps live T3 Code data at ${liveBackup}.`);
  }
  if (isInside(input.backupDir, input.sourceDir) || isInside(input.sourceDir, input.backupDir)) {
    throw safetyError("Backup destination and source must not contain each other.");
  }
  if (!isEmptyOrMissing(input.backupDir)) {
    throw safetyError(`Backup destination is not empty: ${input.backupDir}`);
  }

  NodeFS.mkdirSync(input.backupDir, { recursive: true });
  const files: ManifestEntry[] = [];
  const foldedSidecars: string[] = [];
  for (const file of walk(input.sourceDir)) {
    const relative = toPosix(NodePath.relative(input.sourceDir, file));
    if (SQLITE_SIDECAR.test(file)) {
      foldedSidecars.push(relative);
      continue;
    }
    const destination = NodePath.join(input.backupDir, ...relative.split("/"));
    NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true });
    if (SQLITE_FILE.test(file)) {
      snapshotSqlite(file, destination);
      files.push({
        path: relative,
        size: NodeFS.statSync(destination).size,
        sha256: sha256File(destination),
        sqlite: summarizeSqlite(destination),
      });
    } else {
      NodeFS.copyFileSync(file, destination);
      files.push({
        path: relative,
        size: NodeFS.statSync(destination).size,
        sha256: sha256File(destination),
      });
    }
  }
  const manifest: BackupManifest = {
    version: MANIFEST_VERSION,
    createdAt: DateTime.formatIso(DateTime.nowUnsafe()),
    files,
    foldedSidecars,
  };
  NodeFS.writeFileSync(
    NodePath.join(input.backupDir, MANIFEST_NAME),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  return manifest;
}

function readManifest(backupDir: string): BackupManifest {
  const file = NodePath.join(backupDir, MANIFEST_NAME);
  if (!NodeFS.existsSync(file)) throw safetyError(`No ${MANIFEST_NAME} in ${backupDir}`);
  const parsed = JSON.parse(NodeFS.readFileSync(file, "utf8")) as BackupManifest;
  if (parsed.version !== MANIFEST_VERSION) {
    throw safetyError(`Unsupported manifest version ${String(parsed.version)}`);
  }
  return parsed;
}

/** Returns a list of problems; empty means the tree matches the manifest exactly. */
export function verifyTree(manifest: BackupManifest, dir: string): string[] {
  const problems: string[] = [];
  const expected = new Map(manifest.files.map((entry) => [entry.path, entry]));
  const actual = new Set<string>();
  for (const file of walk(dir)) {
    const relative = toPosix(NodePath.relative(dir, file));
    if (relative === MANIFEST_NAME) continue;
    actual.add(relative);
    if (SQLITE_SIDECAR.test(relative)) {
      problems.push(`unexpected SQLite sidecar: ${relative}`);
    } else if (!expected.has(relative)) {
      problems.push(`unexpected file: ${relative}`);
    }
  }
  for (const entry of manifest.files) {
    const full = NodePath.join(dir, ...entry.path.split("/"));
    if (!actual.has(entry.path)) {
      problems.push(`missing file: ${entry.path}`);
      continue;
    }
    if (NodeFS.statSync(full).size !== entry.size) problems.push(`size mismatch: ${entry.path}`);
    if (sha256File(full) !== entry.sha256) {
      problems.push(`checksum mismatch: ${entry.path}`);
      continue;
    }
    if (entry.sqlite) {
      const summary = summarizeSqlite(full);
      if (summary.integrity !== "ok") problems.push(`integrity_check failed: ${entry.path}`);
      for (const [table, count] of Object.entries(entry.sqlite.tables)) {
        if (summary.tables[table] !== count) {
          problems.push(`row count mismatch in ${entry.path}:${table}`);
        }
      }
    }
  }
  return problems;
}

export function verifyBackup(backupDir: string): { readonly ok: boolean; problems: string[] } {
  const problems = verifyTree(readManifest(backupDir), backupDir);
  return { ok: problems.length === 0, problems };
}

export function restoreBackup(input: {
  readonly backupDir: string;
  readonly targetDir: string;
  readonly protectedPaths?: readonly string[];
}): string[] {
  const protectedPaths = input.protectedPaths ?? defaultProtectedPaths();
  const live = overlapsProtected(input.targetDir, protectedPaths);
  if (live) {
    throw safetyError(
      `Refusing to restore over live T3 Code data at ${live}. Restore into a fresh directory and swap it in by hand with T3 Code stopped.`,
    );
  }
  if (!isEmptyOrMissing(input.targetDir)) {
    throw safetyError(`Restore target is not empty: ${input.targetDir}`);
  }
  const manifest = readManifest(input.backupDir);
  const sourceProblems = verifyTree(manifest, input.backupDir);
  if (sourceProblems.length > 0) {
    throw safetyError(`Backup failed verification: ${sourceProblems.join("; ")}`);
  }
  const staging = `${NodePath.resolve(input.targetDir)}.restore-${NodeCrypto.randomBytes(4).toString("hex")}`;
  try {
    for (const entry of manifest.files) {
      const destination = NodePath.join(staging, ...entry.path.split("/"));
      NodeFS.mkdirSync(NodePath.dirname(destination), { recursive: true });
      NodeFS.copyFileSync(NodePath.join(input.backupDir, ...entry.path.split("/")), destination);
    }
    NodeFS.mkdirSync(staging, { recursive: true });
    const restoredProblems = verifyTree(manifest, staging);
    if (restoredProblems.length > 0) {
      throw safetyError(`Restored copy failed verification: ${restoredProblems.join("; ")}`);
    }
    NodeFS.rmSync(input.targetDir, { recursive: true, force: true });
    NodeFS.renameSync(staging, input.targetDir);
  } catch (error) {
    NodeFS.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  return manifest.files.map((entry) => entry.path);
}

function flag(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] : undefined;
}

function main(args: readonly string[]): number {
  const [command] = args;
  const need = (name: string) => {
    const value = flag(args, name);
    if (!value) throw safetyError(`Missing --${name}`);
    return value;
  };
  if (command === "backup") {
    const manifest = createBackup({
      sourceDir: need("source"),
      backupDir: need("out"),
      allowLiveSource: args.includes("--allow-live-source"),
    });
    print(`Backed up ${manifest.files.length} files to ${need("out")}`);
    return 0;
  } else if (command === "verify") {
    const result = verifyBackup(need("backup"));
    print(result.ok ? "Backup verified." : result.problems.join("\n"));
    return result.ok ? 0 : 1;
  } else if (command === "restore") {
    const restored = restoreBackup({ backupDir: need("backup"), targetDir: need("target") });
    print(`Restored and verified ${restored.length} files into ${need("target")}`);
    return 0;
  } else {
    printError(
      "Usage: home-backup.ts <backup|verify|restore> [--source D --out D --backup D --target D]",
    );
    return 2;
  }
}

if (import.meta.main) {
  let code: number;
  try {
    code = main(NodeProcess.argv.slice(2));
  } catch (error) {
    printError(error instanceof Error ? error.message : String(error));
    code = 1;
  }
  NodeProcess.exit(code);
}
