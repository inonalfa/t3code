import * as assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { saveCredential } from "../../alfa-event-monitor/src/credential-store.ts";
import { FakeT3, TOKEN, URL_ } from "../../alfa-event-monitor/test/fake-server.ts";
import { PROJECT } from "../../alfa-event-monitor/test/harness.ts";

/**
 * The real pilot script under Windows PowerShell 5.1, against a loopback fake T3 (live or dead) and a
 * synthetic credential. Nothing here uses a real credential, session, server or state.
 */
const win = process.platform === "win32";
const script = fileURLToPath(new URL("../pilot/one-shot.ps1", import.meta.url));
const ENV_UUID = "11111111-2222-4333-8444-555555555555";
const made: Array<string> = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});

const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-ps-"));
  made.push(dir);
  return dir;
};

const serve = async (fake: FakeT3) => {
  const server = http.createServer((request, response) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const headers = Object.fromEntries(
        Object.entries(request.headers).map(([key, value]) => [key, String(value)]),
      );
      void fake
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
    close: () =>
      new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
};

const credentialFor = (url: string, dir: string) => {
  const file = path.join(dir, "credential.json");
  const now = Date.now();
  saveCredential(file, {
    version: 1,
    issuer: new URL(url).origin,
    resource: url,
    scope: "orchestration:read",
    accessToken: TOKEN,
    issuedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 30 * 86_400_000).toISOString(),
  });
  return file;
};

interface Run {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}
const powershell = (args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  new Promise<Run>((resolve) => {
    const clean = { ...process.env };
    for (const key of Object.keys(clean)) if (key.startsWith("T3_MONITOR_")) delete clean[key];
    execFile(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", ...args],
      { env: { ...clean, ...env }, windowsHide: true, maxBuffer: 10 * 1024 * 1024 },
      (error, stdout, stderr) =>
        resolve({
          code: error === null ? 0 : ((error as { code?: number }).code ?? 1),
          stdout,
          stderr,
        }),
    );
  });
const pilot = (
  params: Record<string, string>,
  extra: ReadonlyArray<string> = [],
  env: Record<string, string> = {},
) =>
  powershell(
    ["-File", script, ...Object.entries(params).flatMap(([k, v]) => [`-${k}`, v]), ...extra],
    env,
  );

const base = (dir: string, url: string, over: Record<string, string> = {}) => ({
  McpUrl: url,
  EnvironmentId: ENV_UUID,
  ProjectId: PROJECT,
  CredentialFile: credentialFor(url, dir),
  WorkRoot: path.join(dir, "work"),
  ...over,
});
const runDirs = (work: string) =>
  fs.existsSync(work) ? fs.readdirSync(work).filter((n) => n.startsWith("run-")) : [];

describe(
  "one-shot.ps1 under Windows PowerShell 5.1: refusals and the dry run",
  { skip: !win },
  () => {
    it("a dry run validates and writes nothing, and prints no path", async () => {
      const dir = scratch();
      const params = base(dir, "https://t3.example.invalid/mcp");
      const result = await pilot(params, ["-DryRun"]);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /DRY RUN: nothing was created/u);
      assert.equal(fs.existsSync(params.WorkRoot), false, "not even the work root is created");
      assert.equal(result.stdout.includes(dir), false, "no path is printed");
      assert.equal(result.stdout.includes(os.tmpdir()), false);
    });

    it("refuses a work root inside T3's own state, even by a nested .t3 and by case", async () => {
      const dir = scratch();
      for (const work of [
        path.join(dir, ".t3", "userdata", "pilot"),
        path.join(dir, ".t3", "scratch", "x", ".T3", "UserData", "pilot"),
      ]) {
        const result = await pilot(
          base(dir, "https://t3.example.invalid/mcp", { WorkRoot: work }),
          ["-DryRun"],
        );
        assert.equal(result.code, 2, work);
        assert.match(result.stderr, /inside_t3_userdata/u);
        assert.equal(fs.existsSync(work), false);
      }
    });

    it("refuses a work root reached through a junction, into T3's state or anywhere else", async () => {
      const dir = scratch();
      const userdata = path.join(dir, "home", ".t3", "userdata");
      const elsewhere = path.join(dir, "elsewhere");
      fs.mkdirSync(userdata, { recursive: true });
      fs.mkdirSync(elsewhere);
      const toUserdata = path.join(dir, "link-to-userdata");
      const toElsewhere = path.join(dir, "link-to-elsewhere");
      fs.symlinkSync(userdata, toUserdata, "junction");
      fs.symlinkSync(elsewhere, toElsewhere, "junction");
      const a = await pilot(
        base(dir, "https://t3.example.invalid/mcp", { WorkRoot: path.join(toUserdata, "pilot") }),
        ["-DryRun"],
      );
      assert.equal(a.code, 2);
      assert.match(a.stderr, /inside_t3_userdata/u);
      const b = await pilot(
        base(dir, "https://t3.example.invalid/mcp", { WorkRoot: path.join(toElsewhere, "pilot") }),
        ["-DryRun"],
      );
      assert.equal(b.code, 2);
      assert.match(b.stderr, /work_root_resolves_elsewhere/u);
      assert.deepEqual(fs.readdirSync(userdata), []);
      assert.deepEqual(fs.readdirSync(elsewhere), []);
    });

    it("refuses a work root inside a git worktree", async () => {
      const dir = scratch();
      // The synthetic credential is written first: its own writer refuses a git worktree too.
      const params = base(dir, "https://t3.example.invalid/mcp", {
        WorkRoot: path.join(dir, "inside", "pilot"),
      });
      fs.mkdirSync(path.join(dir, ".git"));
      const result = await pilot(params, ["-DryRun"]);
      assert.equal(result.code, 2);
      assert.match(result.stderr, /inside_git_worktree/u);
    });

    it("refuses bad inputs with exit 2 before anything is created", async () => {
      const dir = scratch();
      const url = "https://t3.example.invalid/mcp";
      const cases: Array<[string, Record<string, string>, string]> = [
        ["environment id", { EnvironmentId: "nope" }, "lowercase environment UUID"],
        ["two projects", { ProjectId: "a,b" }, "exactly one ProjectId"],
        [
          "plain http on a public host",
          { McpUrl: "http://t3.example.invalid/mcp" },
          "https, or http on loopback",
        ],
        ["wrong path", { McpUrl: "https://t3.example.invalid/other" }, "must end in /mcp"],
        [
          "missing credential file",
          { CredentialFile: path.join(dir, "none.json") },
          "does not exist",
        ],
      ];
      for (const [name, over, text] of cases) {
        const result = await pilot(base(dir, url, over), ["-DryRun"]);
        assert.equal(result.code, 2, name);
        assert.ok(result.stderr.includes(text), `${name}: ${result.stderr}`);
      }
      assert.equal(fs.existsSync(path.join(dir, "work")), false);
    });

    it("refuses when a bare token is set in the session", async () => {
      const dir = scratch();
      const result = await pilot(base(dir, "https://t3.example.invalid/mcp"), ["-DryRun"], {
        T3_MONITOR_TOKEN: "x",
      });
      assert.equal(result.code, 2);
      assert.match(result.stderr, /T3_MONITOR_TOKEN is set/u);
    });
  },
);

describe("one-shot.ps1 under Windows PowerShell 5.1: live and dead servers", { skip: !win }, () => {
  it("a dead loopback is an error (exit 20), never ok, and each poll's evidence is kept", async () => {
    const fake = new FakeT3();
    const server = await serve(fake);
    const dead = server.url;
    await server.close();
    const dir = scratch();
    const params = base(dir, dead);
    const result = await pilot(params, ["-Polls", "2", "-WaitSeconds", "15"]);
    assert.equal(result.code, 20, result.stdout + result.stderr);
    assert.match(result.stdout, /monitor exit code: 4/u);
    assert.match(result.stdout, /poll_1_exit_4_server_unreachable/u);
    assert.match(result.stdout, /RESULT: ERROR/u);
    const [run] = runDirs(params.WorkRoot);
    assert.ok(run !== undefined);
    const poll1 = path.join(params.WorkRoot, run, "poll-1");
    assert.ok(fs.existsSync(path.join(poll1, "monitor.log")));
    assert.equal(
      fs.existsSync(path.join(params.WorkRoot, run, "notifications.jsonl")),
      false,
      "no log invented without contact",
    );
    assert.equal(
      fs.existsSync(path.join(params.WorkRoot, run, "poll-2")),
      false,
      "it stopped at the first failure",
    );
  });

  it("does not touch the session's own environment, and ignores ambient monitor variables", async () => {
    const fake = new FakeT3();
    fake.addThread({ threadId: "t1", projectId: PROJECT });
    const server = await serve(fake);
    const dead = server.url;
    await server.close();
    const dir = scratch();
    const params = base(dir, dead);
    const args = Object.entries(params)
      .map(([k, v]) => `-${k} '${v.replaceAll("'", "''")}'`)
      .join(" ");
    // Same session: set sentinels, run the script, and fail (exit 99) if any sentinel changed.
    const command = [
      "$env:T3_MONITOR_PROJECT_IDS='SENTINEL_PROJECT'; $env:T3_MONITOR_STRICT='0'; $env:ALFA_CONTROL_TOWER_HOME='SENTINEL_HOME'; $env:T3_MONITOR_STATE_FILE='SENTINEL_STATE';",
      `& '${script}' ${args} -Polls 2 -WaitSeconds 15; $code = $LASTEXITCODE;`,
      "if ($env:T3_MONITOR_PROJECT_IDS -ne 'SENTINEL_PROJECT' -or $env:T3_MONITOR_STRICT -ne '0' -or $env:ALFA_CONTROL_TOWER_HOME -ne 'SENTINEL_HOME' -or $env:T3_MONITOR_STATE_FILE -ne 'SENTINEL_STATE') { exit 99 }",
      "exit $code",
    ].join(" ");
    const result = await powershell(["-Command", command]);
    assert.equal(
      result.code,
      20,
      `99 would mean the session was altered. ${result.stdout}${result.stderr}`,
    );
    assert.equal(fs.existsSync(path.join(process.cwd(), "SENTINEL_STATE")), false);
  });

  it("a reachable server with no event is healthy but UNVERIFIED (exit 10), with an empty log", async () => {
    const fake = new FakeT3();
    fake.addThread({ threadId: "t1", projectId: PROJECT });
    const server = await serve(fake);
    const dir = scratch();
    const params = base(dir, server.url);
    try {
      const result = await pilot(params, ["-Polls", "2", "-WaitSeconds", "15"]);
      assert.equal(result.code, 10, result.stdout + result.stderr);
      assert.match(result.stdout, /RESULT: UNVERIFIED/u);
      assert.match(result.stdout, /no_transition_after_baseline/u);
      const [run] = runDirs(params.WorkRoot);
      assert.equal(
        fs.readFileSync(path.join(params.WorkRoot, run!, "notifications.jsonl"), "utf8"),
        "",
      );
      for (const n of [1, 2]) {
        assert.ok(fs.existsSync(path.join(params.WorkRoot, run!, `poll-${n}`, "monitor.log")));
        assert.ok(fs.existsSync(path.join(params.WorkRoot, run!, `poll-${n}`, "state-after.json")));
      }
      fake.assertReadOnly();
    } finally {
      await server.close();
    }
  });

  it("an actual synthetic transition after the baseline is VERIFIED (exit 0), matched in the feed, with no ids printed", async () => {
    const fake = new FakeT3();
    fake.addThread({ threadId: "thread-secret-id", projectId: PROJECT });
    const server = await serve(fake);
    const dir = scratch();
    const params = base(dir, server.url);
    // Ambient variables from another shell must not steer the pilot.
    const ambient = { T3_MONITOR_PROJECT_IDS: "SENTINEL_OTHER_PROJECT" };
    const timer = setTimeout(() => {
      fake.settled("thread-secret-id", "run-secret-id", "failed", new Date().toISOString());
    }, 8_000);
    try {
      const result = await pilot(params, ["-Polls", "2", "-WaitSeconds", "20"], ambient);
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.match(result.stdout, /RESULT: VERIFIED/u);
      assert.match(result.stdout, /transitions: candidates=1 matched_in_feed=1/u);
      assert.match(result.stdout, /polls: 2 run, 2 with recorded contact/u);
      for (const secret of [
        "thread-secret-id",
        "run-secret-id",
        TOKEN,
        "SENTINEL_OTHER_PROJECT",
        dir,
      ]) {
        assert.equal((result.stdout + result.stderr).includes(secret), false, `printed ${secret}`);
      }
      const [run] = runDirs(params.WorkRoot);
      const notices = fs.readFileSync(
        path.join(params.WorkRoot, run!, "poll-2", "notices.jsonl"),
        "utf8",
      );
      assert.match(notices, /turn_failed/u);
      assert.equal(
        fs.existsSync(path.join(params.WorkRoot, run!, "poll-1", "notices.jsonl")),
        false,
        "the baseline reported nothing",
      );
      assert.ok(
        fake.calls.every((call) => {
          const args = (call.params.arguments ?? {}) as {
            projectIds?: Array<string>;
            projectId?: string;
          };
          return args.projectIds === undefined || args.projectIds.every((p) => p === PROJECT);
        }),
        "only the allowlisted project was ever asked for",
      );
      fake.assertReadOnly();
    } finally {
      clearTimeout(timer);
      await server.close();
    }
  });

  it("never deletes: a second run beside the first leaves the first intact", async () => {
    const fake = new FakeT3();
    fake.addThread({ threadId: "t1", projectId: PROJECT });
    const server = await serve(fake);
    const dir = scratch();
    const params = base(dir, server.url);
    try {
      await pilot(params, ["-Polls", "2", "-WaitSeconds", "15"]);
      const first = runDirs(params.WorkRoot);
      await new Promise((resolve) => setTimeout(resolve, 1_100));
      await pilot(params, ["-Polls", "2", "-WaitSeconds", "15"]);
      const both = runDirs(params.WorkRoot);
      assert.equal(both.length, 2);
      assert.ok(first.every((name) => both.includes(name)));
      assert.ok(
        !fs.readFileSync(script, "utf8").match(/Remove-Item|rmdir|\bdel\b/iu),
        "the script has no delete",
      );
    } finally {
      await server.close();
    }
  });
});
