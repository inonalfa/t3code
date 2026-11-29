// Runs each tool's own suite in its own directory, so one failing tool does not hide the others.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let failed = 0;
for (const name of ["alfa-event-monitor", "alfa-billing-router", "alfa-control-tower"]) {
  const cwd = path.join(root, name);
  const files = fs
    .readdirSync(path.join(cwd, "test"))
    .filter((file) => file.endsWith(".node-test.ts"))
    .map((file) => `test/${file}`);
  console.log(`== ${name}`);
  const result = spawnSync(process.execPath, ["--test", ...files], { cwd, stdio: "inherit" });
  if (result.status !== 0) failed += 1;
}
process.exitCode = failed === 0 ? 0 : 1;
