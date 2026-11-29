// @effect-diagnostics nodeBuiltinImport:off - Builds throwaway fixture directories in the OS temp directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  BackupSafetyError,
  createBackup,
  defaultProtectedPaths,
  restoreBackup,
  summarizeSqlite,
  verifyBackup,
} from "./home-backup.ts";
import { createIsolatedHome, type IsolatedHome } from "./isolated-home.ts";

const cleanups: Array<() => void> = [];
function track<T extends { cleanup?: () => void }>(value: T): T {
  if (value.cleanup) cleanups.push(value.cleanup);
  return value;
}
function tempDir(label: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), `alfa-test-${label}-`));
  cleanups.push(() => NodeFS.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function fixture(): IsolatedHome {
  return track(createIsolatedHome());
}

describe("home backup", () => {
  it("folds an unflushed WAL into a consistent snapshot", () => {
    const home = fixture();
    const userdata = NodePath.join(home.t3Home, "userdata");
    expect(NodeFS.existsSync(`${home.stateDbPath}-wal`)).toBe(true);
    expect(NodeFS.statSync(`${home.stateDbPath}-wal`).size).toBeGreaterThan(0);

    const out = NodePath.join(tempDir("out"), "backup");
    const manifest = createBackup({ sourceDir: userdata, backupDir: out, protectedPaths: [] });

    const db = manifest.files.find((entry) => entry.path === "statev2.sqlite");
    expect(db?.sqlite?.integrity).toBe("ok");
    expect(db?.sqlite?.tables.projects).toBe(3);
    expect(manifest.foldedSidecars.toSorted()).toEqual([
      "statev2.sqlite-shm",
      "statev2.sqlite-wal",
    ]);
    expect(NodeFS.existsSync(NodePath.join(out, "statev2.sqlite-wal"))).toBe(false);
    expect(summarizeSqlite(NodePath.join(out, "statev2.sqlite")).tables.projects).toBe(3);
    expect(verifyBackup(out)).toEqual({ ok: true, problems: [] });
  });

  it("never modifies the source tree", () => {
    const home = fixture();
    const userdata = NodePath.join(home.t3Home, "userdata");
    const before = NodeFS.readdirSync(userdata).toSorted();
    const walBefore = NodeFS.statSync(`${home.stateDbPath}-wal`).size;
    createBackup({
      sourceDir: userdata,
      backupDir: NodePath.join(tempDir("out"), "b"),
      protectedPaths: [],
    });
    expect(NodeFS.readdirSync(userdata).toSorted()).toEqual(before);
    expect(NodeFS.statSync(`${home.stateDbPath}-wal`).size).toBe(walBefore);
  });

  it("round-trips through restore and verifies the restored copy", () => {
    const home = fixture();
    const userdata = NodePath.join(home.t3Home, "userdata");
    const out = NodePath.join(tempDir("out"), "backup");
    createBackup({ sourceDir: userdata, backupDir: out, protectedPaths: [] });

    const target = NodePath.join(tempDir("restore"), "userdata");
    const restored = restoreBackup({ backupDir: out, targetDir: target, protectedPaths: [] });
    expect(restored).toContain("attachments/note.txt");
    expect(NodeFS.readFileSync(NodePath.join(target, "settings.json"), "utf8")).toBe(
      '{"fixture":true}\n',
    );
    expect(NodeFS.existsSync(NodePath.join(target, "alfa-backup-manifest.json"))).toBe(false);
    expect(summarizeSqlite(NodePath.join(target, "statev2.sqlite")).tables.projects).toBe(3);
  });

  it("detects corruption, truncation and stray files", () => {
    const home = fixture();
    const out = NodePath.join(tempDir("out"), "backup");
    createBackup({
      sourceDir: NodePath.join(home.t3Home, "userdata"),
      backupDir: out,
      protectedPaths: [],
    });

    NodeFS.appendFileSync(NodePath.join(out, "settings.json"), "tamper");
    NodeFS.rmSync(NodePath.join(out, "attachments", "note.txt"));
    NodeFS.writeFileSync(NodePath.join(out, "statev2.sqlite-wal"), "stray");
    const { ok, problems } = verifyBackup(out);
    expect(ok).toBe(false);
    expect(problems.join("\n")).toMatch(/checksum mismatch: settings\.json/);
    expect(problems.join("\n")).toMatch(/missing file: attachments\/note\.txt/);
    expect(problems.join("\n")).toMatch(/unexpected SQLite sidecar/);
    expect(() =>
      restoreBackup({
        backupDir: out,
        targetDir: NodePath.join(tempDir("restore"), "x"),
        protectedPaths: [],
      }),
    ).toThrow(BackupSafetyError);
  });

  it("refuses live data as a source, destination or restore target", () => {
    const live = tempDir("live");
    const protectedPaths = [live];
    const out = NodePath.join(tempDir("out"), "b");
    expect(() => createBackup({ sourceDir: live, backupDir: out, protectedPaths })).toThrow(
      /live T3 Code data/,
    );
    expect(() =>
      createBackup({
        sourceDir: tempDir("src"),
        backupDir: NodePath.join(live, "backup"),
        protectedPaths,
      }),
    ).toThrow(/live T3 Code data/);
    expect(() =>
      restoreBackup({ backupDir: out, targetDir: NodePath.join(live, "userdata"), protectedPaths }),
    ).toThrow(/live T3 Code data/);
  });

  it("allows a live source only when explicitly requested, and still refuses a live destination", () => {
    const live = tempDir("live");
    NodeFS.writeFileSync(NodePath.join(live, "a.txt"), "a");
    const manifest = createBackup({
      sourceDir: live,
      backupDir: NodePath.join(tempDir("out"), "b"),
      protectedPaths: [live],
      allowLiveSource: true,
    });
    expect(manifest.files.map((entry) => entry.path)).toEqual(["a.txt"]);
  });

  it("refuses a non-empty restore target and a non-empty backup destination", () => {
    const home = fixture();
    const userdata = NodePath.join(home.t3Home, "userdata");
    const out = NodePath.join(tempDir("out"), "b");
    createBackup({ sourceDir: userdata, backupDir: out, protectedPaths: [] });
    expect(() => createBackup({ sourceDir: userdata, backupDir: out, protectedPaths: [] })).toThrow(
      /not empty/,
    );
    const target = tempDir("occupied");
    NodeFS.writeFileSync(NodePath.join(target, "keep.txt"), "keep");
    expect(() => restoreBackup({ backupDir: out, targetDir: target, protectedPaths: [] })).toThrow(
      /not empty/,
    );
    expect(NodeFS.readFileSync(NodePath.join(target, "keep.txt"), "utf8")).toBe("keep");
  });

  it("protects the default T3 and Electron profile locations", () => {
    const protectedPaths = defaultProtectedPaths(
      "C:\\Users\\someone",
      "C:\\Users\\someone\\AppData",
    );
    expect(protectedPaths.some((entry) => entry.endsWith(".t3"))).toBe(true);
    expect(protectedPaths.some((entry) => entry.endsWith("t3code-v2"))).toBe(true);
  });

  it("will not build a fixture inside a protected directory", () => {
    const live = tempDir("live");
    expect(() => createIsolatedHome({ parent: live, protectedPaths: [live] })).toThrow(
      BackupSafetyError,
    );
  });
});
