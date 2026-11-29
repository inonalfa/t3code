// @effect-diagnostics nodeBuiltinImport:off - Reads repository files to prove compatibility with the real registry.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

import {
  assessUpgrade,
  readBuildMigrationCeiling,
  readDatabaseMigrationLevel,
} from "./schema-compat.ts";

const repoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "..",
  "..",
);

describe("schema compatibility", () => {
  it("classifies every direction", () => {
    expect(assessUpgrade(null, 120)).toBe("fresh");
    expect(assessUpgrade(120, 120)).toBe("up-to-date");
    expect(assessUpgrade(69, 120)).toBe("forward-migration");
    expect(assessUpgrade(121, 120)).toBe("db-newer-than-build");
  });

  it("reads the registry ceiling from the real migration source", () => {
    const source = NodeFS.readFileSync(
      NodePath.join(repoRoot, "apps/server/src/persistence/Migrations.ts"),
      "utf8",
    );
    const ceiling = readBuildMigrationCeiling(source);
    const files = NodeFS.readdirSync(
      NodePath.join(repoRoot, "apps/server/src/persistence/Migrations"),
    )
      .filter((name) => /^\d+_.*\.ts$/.test(name) && !name.includes(".test."))
      .map((name) => Number.parseInt(name, 10));
    expect(ceiling).toBe(Math.max(...files));
    expect(() => readBuildMigrationCeiling("export const nothing = 1;")).toThrow(/No migrations/);
  });

  it("flags the shipped old-schema launch fixture as needing a forward migration", () => {
    const fixture = NodePath.join(repoRoot, "scripts/fixtures/desktop-launch/statev2.sqlite");
    const level = readDatabaseMigrationLevel(fixture);
    const ceiling = readBuildMigrationCeiling(
      NodeFS.readFileSync(
        NodePath.join(repoRoot, "apps/server/src/persistence/Migrations.ts"),
        "utf8",
      ),
    );
    expect(level).not.toBeNull();
    expect(assessUpgrade(level, ceiling)).toBe("forward-migration");
    // The reverse is the rollback hazard: an older build must refuse a newer database.
    expect(assessUpgrade(ceiling, level ?? 0)).toBe("db-newer-than-build");
  });
});
