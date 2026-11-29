import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { FakeT3, TOKEN, URL_ } from "./fake-server.ts";
import { PROJECT, at } from "./harness.ts";

const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

/** The synthetic server on a real loopback socket, so the CLI's own fetch is what runs. */
const serve = async (fake: FakeT3) => {
  const server = http.createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const headers = Object.fromEntries(
        Object.entries(request.headers).map(([key, value]) => [key, String(value)]),
      );
      fake
        .fetch(URL_, { headers, body: Buffer.concat(chunks).toString("utf8") })
        .then(async (answer) => {
          response.writeHead(answer.status, { "content-type": "application/json" });
          response.end(await answer.text());
        });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

const run = (env: Record<string, string>) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    execFile(
      process.execPath,
      [cli, "--once"],
      // Only what the monitor is configured with, and what Node needs to start.
      { env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ...env } },
      (error, stdout, stderr) =>
        resolve({
          code: error === null ? 0 : ((error as { code?: number }).code ?? 1),
          stdout,
          stderr,
        }),
    );
  });

describe("cli --once against a loopback server", () => {
  it("baselines, notifies to a JSONL file, persists state, and halts with exit 3 on a bad credential", async () => {
    const fake = new FakeT3();
    fake.addThread({ threadId: "t1", projectId: PROJECT, title: "private-title-xyz" });
    const server = await serve(fake);
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-monitor-cli-"));
    const env = {
      T3_MONITOR_MCP_URL: server.url,
      T3_MONITOR_TOKEN: TOKEN,
      T3_MONITOR_PROJECT_IDS: PROJECT,
      T3_MONITOR_ENVIRONMENT_ID: "env-cli",
      T3_MONITOR_STATE_FILE: path.join(folder, "state.json"),
      T3_MONITOR_NOTIFY_FILE: path.join(folder, "notifications.jsonl"),
    };
    try {
      const first = await run(env);
      assert.equal(first.code, 0, first.stderr);

      fake.settled("t1", "run-1", "failed", at("10:01:00"));
      const second = await run(env);
      assert.equal(second.code, 0, second.stderr);
      const lines = fs
        .readFileSync(env.T3_MONITOR_NOTIFY_FILE, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { kind: string; taskSuccessVerified: boolean });
      assert.deepEqual(
        lines.map((line) => line.kind),
        ["turn_failed"],
      );
      assert.equal(lines[0]!.taskSuccessVerified, false);

      const third = await run(env);
      assert.equal(third.code, 0, third.stderr);
      assert.equal(
        fs.readFileSync(env.T3_MONITOR_NOTIFY_FILE, "utf8").trim().split("\n").length,
        1,
      );

      const everything = first.stderr + second.stderr + third.stderr + first.stdout;
      assert.equal(everything.includes(TOKEN), false);
      assert.equal(everything.includes("private-title-xyz"), false);
      assert.equal(fs.readFileSync(env.T3_MONITOR_STATE_FILE, "utf8").includes(TOKEN), false);
      fake.assertReadOnly();

      fake.rejectCredential = true;
      const halted = await run(env);
      assert.equal(halted.code, 3);
      const kinds = fs
        .readFileSync(env.T3_MONITOR_NOTIFY_FILE, "utf8")
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { kind: string }).kind);
      assert.deepEqual(kinds, ["turn_failed", "monitor_auth_required"]);
    } finally {
      await server.close();
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it("exits 2 with a message naming the problem, not the secret, on bad configuration", async () => {
    const result = await run({
      T3_MONITOR_MCP_URL: "http://203.0.113.9/mcp",
      T3_MONITOR_TOKEN: TOKEN,
    });
    assert.equal(result.code, 2);
    assert.match(result.stderr, /https/);
    assert.equal(result.stderr.includes(TOKEN), false);
  });
});
