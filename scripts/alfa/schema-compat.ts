#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Reads the migration registry source for a standalone CLI check.

import * as NodeFS from "node:fs";
import * as NodeSqlite from "node:sqlite";
import * as NodeProcess from "node:process";

import { print, printError } from "./cli.ts";

export type UpgradeVerdict = "fresh" | "up-to-date" | "forward-migration" | "db-newer-than-build";

/** Highest migration id a build knows, read from the migration registry source. */
export function readBuildMigrationCeiling(migrationsSource: string): number {
  const ids = Array.from(
    migrationsSource.matchAll(/^\s*\[(\d+),\s*"[A-Za-z0-9_]+",\s*Migration\d+\],?\s*$/gm),
    (match) => Number(match[1]),
  );
  if (ids.length === 0) throw new Error("No migrations found in the registry source.");
  return Math.max(...ids);
}

/** Highest applied migration id, or null when the file has no migration ledger yet. */
export function readDatabaseMigrationLevel(file: string): number | null {
  const db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
  try {
    const ledger = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'",
      )
      .get();
    if (!ledger) return null;
    const row = db.prepare("SELECT MAX(migration_id) AS id FROM effect_sql_migrations").get() as {
      id: number | null;
    };
    return row.id === null ? null : Number(row.id);
  } finally {
    db.close();
  }
}

/**
 * A build never runs down-migrations, so rolling back is only safe by restoring the snapshot
 * taken before the upgrade. `db-newer-than-build` means an older build must not open this file.
 */
export function assessUpgrade(databaseLevel: number | null, buildCeiling: number): UpgradeVerdict {
  if (databaseLevel === null) return "fresh";
  if (databaseLevel > buildCeiling) return "db-newer-than-build";
  return databaseLevel === buildCeiling ? "up-to-date" : "forward-migration";
}

function main(args: readonly string[]): number {
  const value = (name: string) => args[args.indexOf(`--${name}`) + 1];
  const db = value("db");
  const migrations = value("migrations");
  if (!db || !migrations) {
    printError("Usage: schema-compat.ts --db <statev2.sqlite copy> --migrations <Migrations.ts>");
    return 2;
  }
  const level = readDatabaseMigrationLevel(db);
  const ceiling = readBuildMigrationCeiling(NodeFS.readFileSync(migrations, "utf8"));
  const verdict = assessUpgrade(level, ceiling);
  print(JSON.stringify({ databaseLevel: level, buildCeiling: ceiling, verdict }));
  return verdict === "db-newer-than-build" ? 1 : 0;
}

if (import.meta.main) NodeProcess.exit(main(NodeProcess.argv.slice(2)));
