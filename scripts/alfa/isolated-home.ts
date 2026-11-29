// @effect-diagnostics nodeBuiltinImport:off - Builds throwaway fixture directories in the OS temp directory.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { defaultProtectedPaths, safetyError } from "./home-backup.ts";

export interface IsolatedHome {
  readonly root: string;
  /** Value for `T3CODE_HOME`: the directory that contains `userdata`. */
  readonly t3Home: string;
  readonly stateDbPath: string;
  readonly cleanup: () => void;
}

/**
 * Builds a throwaway T3 home for tests: a synthetic WAL-mode database with unflushed writes,
 * plus settings, a secret placeholder and an attachment. Nothing is read from or written to the
 * real `~/.t3`.
 */
export function createIsolatedHome(
  options: { readonly parent?: string; readonly protectedPaths?: readonly string[] } = {},
): IsolatedHome {
  const parent = options.parent ?? NodeOS.tmpdir();
  const live = (options.protectedPaths ?? defaultProtectedPaths()).find(
    (candidate) =>
      NodePath.resolve(parent).toLowerCase() === NodePath.resolve(candidate).toLowerCase(),
  );
  if (live) throw safetyError(`Refusing to create a fixture inside ${live}`);
  const root = NodeFS.mkdtempSync(NodePath.join(parent, "alfa-isolated-home-"));
  const userdata = NodePath.join(root, "userdata");
  NodeFS.mkdirSync(NodePath.join(userdata, "attachments"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(userdata, "secrets"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(userdata, "settings.json"), '{"fixture":true}\n');
  NodeFS.writeFileSync(
    NodePath.join(userdata, "secrets", "placeholder.bin"),
    Buffer.from([0, 1, 2, 3]),
  );
  NodeFS.writeFileSync(NodePath.join(userdata, "attachments", "note.txt"), "fixture attachment\n");

  const stateDbPath = NodePath.join(userdata, "statev2.sqlite");
  const db = new NodeSqlite.DatabaseSync(stateDbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA wal_autocheckpoint = 0");
  db.exec(
    "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT NOT NULL)",
  );
  db.exec("CREATE TABLE projects (id TEXT PRIMARY KEY, title TEXT NOT NULL)");
  db.exec("INSERT INTO effect_sql_migrations VALUES (1, 'Init'), (2, 'Projects')");
  db.exec("INSERT INTO projects VALUES ('p1', 'one'), ('p2', 'two'), ('p3', 'three')");
  // Closing the last connection would checkpoint; leave it open so the WAL stays populated.
  openFixtureConnections.push(db);

  return {
    root,
    t3Home: root,
    stateDbPath,
    cleanup: () => {
      for (const open of openFixtureConnections.splice(0)) {
        try {
          open.close();
        } catch {
          // Already closed.
        }
      }
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

const openFixtureConnections: NodeSqlite.DatabaseSync[] = [];
