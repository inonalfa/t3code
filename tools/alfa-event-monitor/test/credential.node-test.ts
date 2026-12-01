import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";

import { McpFailure, makeMcpClient } from "../src/client.ts";
import {
  CredentialError,
  credentialStatus,
  readCredential,
  saveCredential,
  type StoredCredential,
} from "../src/credential-store.ts";
import {
  assertPrivateFile,
  parseIcaclsPrincipals,
  PrivateFileError,
  realOps,
  writePrivateFile,
  type Exec,
  type PrivateFileOps,
} from "../src/private-file.ts";

const RESOURCE = "https://t3.example.invalid/mcp";
const NOW = new Date("2026-11-29T10:00:00.000Z");
const SECRET = "synthetic-credential-secret-0123456789";

const made: Array<string> = [];
after(() => {
  for (const dir of made) fs.rmSync(dir, { recursive: true, force: true });
});
const scratch = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "alfa-cred-"));
  made.push(dir);
  return dir;
};
const good: StoredCredential = {
  version: 1,
  issuer: "https://t3.example.invalid",
  resource: RESOURCE,
  scope: "orchestration:read",
  accessToken: SECRET,
  issuedAt: NOW.toISOString(),
  expiresAt: new Date(NOW.getTime() + 30 * 86_400_000).toISOString(),
};

const codeOf = (fn: () => unknown) => {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof CredentialError || error instanceof PrivateFileError, String(error));
    assert.equal(String(error).includes(SECRET), false, "an error must not carry the token");
    return error.code;
  }
  return "no_error";
};

const rewrite = (
  file: string,
  change: (value: Record<string, unknown>) => Record<string, unknown>,
) => {
  const value = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
  writePrivateFile(file, JSON.stringify(change(value)));
};

describe("credential store", () => {
  it("round-trips a read-only credential and reports its status without the token", () => {
    const file = path.join(scratch(), "credential.json");
    saveCredential(file, good);
    assert.equal(readCredential(file, { resource: RESOURCE, now: NOW }).accessToken, SECRET);
    const status = credentialStatus(file, { resource: RESOURCE, now: NOW });
    assert.deepEqual(status, {
      state: "usable",
      issuer: good.issuer,
      expiresAt: good.expiresAt,
      daysLeft: 30,
    });
    assert.equal(JSON.stringify(status).includes(SECRET), false);
  });

  it("refuses a file edited to a broader scope, another resource, extra keys, or junk", () => {
    const file = path.join(scratch(), "credential.json");
    saveCredential(file, good);
    const cases: Array<[(v: Record<string, unknown>) => Record<string, unknown>, string]> = [
      [
        (v) => ({ ...v, scope: "orchestration:read orchestration:operate" }),
        "credential_scope_not_read_only",
      ],
      [(v) => ({ ...v, scope: "orchestration:operate" }), "credential_scope_not_read_only"],
      [
        (v) => ({ ...v, resource: "https://evil.example.invalid/mcp" }),
        "credential_wrong_resource",
      ],
      [(v) => ({ ...v, refreshToken: "r" }), "credential_malformed"],
      [(v) => ({ ...v, accessToken: "  " }), "credential_malformed"],
      [(v) => ({ ...v, expiresAt: "not a date" }), "credential_malformed"],
    ];
    for (const [change, expected] of cases) {
      saveCredential(file, good);
      rewrite(file, change);
      assert.equal(
        codeOf(() => readCredential(file, { resource: RESOURCE, now: NOW })),
        expected,
      );
    }
    writePrivateFile(file, "{not json");
    assert.equal(
      codeOf(() => readCredential(file, { resource: RESOURCE, now: NOW })),
      "credential_malformed",
    );
  });

  it("refuses to save a credential that is not read-only", () => {
    const file = path.join(scratch(), "credential.json");
    const broader = { ...good, scope: "orchestration:operate" } as unknown as StoredCredential;
    assert.equal(
      codeOf(() => saveCredential(file, broader)),
      "credential_scope_not_read_only",
    );
    assert.equal(fs.existsSync(file), false);
  });

  it("treats an expired or nearly expired credential as unusable", () => {
    const file = path.join(scratch(), "credential.json");
    saveCredential(file, good);
    const later = new Date(Date.parse(good.expiresAt) - 30_000);
    assert.equal(
      codeOf(() => readCredential(file, { resource: RESOURCE, now: later })),
      "credential_expired",
    );
    assert.equal(credentialStatus(file, { resource: RESOURCE, now: later }).state, "expired");
  });

  it("reports an absent credential as absent", () => {
    const file = path.join(scratch(), "credential.json");
    assert.equal(credentialStatus(file, { resource: RESOURCE, now: NOW }).state, "absent");
  });

  it("refuses to store a credential inside a git worktree", () => {
    const root = scratch();
    fs.mkdirSync(path.join(root, ".git"));
    assert.equal(
      codeOf(() => saveCredential(path.join(root, "sub", "credential.json"), good)),
      "private_file_inside_git_worktree",
    );
  });

  it("replaces an existing credential atomically and leaves no temporary file", () => {
    const dir = scratch();
    const file = path.join(dir, "credential.json");
    saveCredential(file, good);
    saveCredential(file, { ...good, accessToken: `${SECRET}-2` });
    assert.equal(readCredential(file, { resource: RESOURCE, now: NOW }).accessToken, `${SECRET}-2`);
    assert.deepEqual(fs.readdirSync(dir), ["credential.json"]);
  });

  it("halts the monitor client as an auth failure when the credential cannot be read", async () => {
    let called = false;
    const client = makeMcpClient({
      url: RESOURCE,
      getToken: () => {
        throw new CredentialError("credential_expired");
      },
      fetch: async () => {
        called = true;
        return new Response("{}");
      },
      timeoutMs: 1_000,
    });
    await assert.rejects(
      client.pollEvents({ name: "thread.run_settled", cursor: null, projectIds: ["p"] }),
      (error: unknown) => {
        assert.ok(error instanceof McpFailure);
        assert.equal(error.kind, "auth");
        assert.equal(error.code, "credential_expired");
        return true;
      },
    );
    assert.equal(called, false, "no request is made without a usable credential");
  });
});

describe("windows ACL handling (scripted icacls)", () => {
  const ME = "HOST\\owner";
  const script = (icacls: string): PrivateFileOps => {
    const exec: Exec = (command, args) => {
      if (command === "whoami") {
        return args.length === 0
          ? { status: 0, stdout: `${ME.toLowerCase()}\r\n` }
          : { status: 0, stdout: '"host\\owner","S-1-5-21-1-2-3-1001"\r\n' };
      }
      return { status: 0, stdout: icacls };
    };
    return { platform: "win32", exec };
  };
  const file = () => {
    const target = path.join(scratch(), "credential.json");
    fs.writeFileSync(target, "{}");
    return target;
  };

  it("parses the principals icacls lists, including the one on the path line", () => {
    const out = [
      "C:\\x\\credential.json HOST\\owner:(F)",
      "                       NT AUTHORITY\\SYSTEM:(I)(F)",
      "",
      "Successfully processed 1 files; Failed processing 0 files",
    ].join("\r\n");
    assert.deepEqual(parseIcaclsPrincipals(out, "C:\\x\\credential.json"), [
      "HOST\\owner",
      "NT AUTHORITY\\SYSTEM",
    ]);
  });

  it("accepts a file only the current user can use", () => {
    const target = file();
    assertPrivateFile(
      target,
      script(
        `${target} HOST\\owner:(F)\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`,
      ),
    );
  });

  it("refuses a file another account or group can use", () => {
    const target = file();
    for (const extra of [
      "BUILTIN\\Users:(R)",
      "Everyone:(R)",
      "NT AUTHORITY\\SYSTEM:(F)",
      "S-1-5-21-9-9-9-1:(M)",
    ]) {
      const out = `${target} HOST\\owner:(F)\r\n        ${extra}\r\n\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n`;
      assert.equal(
        codeOf(() => assertPrivateFile(target, script(out))),
        "readable_by_other_accounts",
        extra,
      );
    }
  });

  it("fails closed when the ACL cannot be read or understood", () => {
    const target = file();
    assert.equal(
      codeOf(() => assertPrivateFile(target, script("garbage without a principal\r\n"))),
      "windows_acl_unreadable",
    );
    assert.equal(
      codeOf(() => assertPrivateFile(target, script(""))),
      "windows_acl_unreadable",
    );
    const failing: PrivateFileOps = { platform: "win32", exec: () => ({ status: 1, stdout: "" }) };
    assert.equal(
      codeOf(() => assertPrivateFile(target, failing)),
      "windows_user_unknown",
    );
  });

  it("locks the file with one grant to the user's SID, with inheritance removed, before writing", () => {
    const calls: Array<ReadonlyArray<string>> = [];
    let sawContentWhenLocked = "";
    const target = path.join(scratch(), "nested", "credential.json");
    const ops: PrivateFileOps = {
      platform: "win32",
      exec: (command, args) => {
        calls.push([command, ...args]);
        if (command === "whoami") {
          return args.length === 0
            ? { status: 0, stdout: "host\\owner\r\n" }
            : { status: 0, stdout: '"host\\owner","S-1-5-21-1-2-3-1001"\r\n' };
        }
        if (args[1] === "/inheritance:r") {
          const dir = path.dirname(args[0]!);
          const temp = fs.readdirSync(dir).find((name) => name.startsWith(".credential.json"));
          if (temp !== undefined)
            sawContentWhenLocked = fs.readFileSync(path.join(dir, temp), "utf8");
          return { status: 0, stdout: "" };
        }
        return { status: 0, stdout: `${args[0]} HOST\\owner:(F)\r\n` };
      },
    };
    writePrivateFile(target, SECRET, ops);
    const grants = calls.filter((call) => call[0] === "icacls" && call[2] === "/inheritance:r");
    assert.equal(grants.length, 2, "the new directory and the file are each locked");
    for (const call of grants) {
      assert.deepEqual(call.slice(2, 4), ["/inheritance:r", "/grant:r"]);
      assert.match(call[4]!, /^\*S-1-5-21-1-2-3-1001:(\(OI\)\(CI\))?F$/u);
    }
    assert.equal(sawContentWhenLocked, "", "the secret is written only after the file is locked");
    assert.equal(fs.readFileSync(target, "utf8"), SECRET);
  });

  it("does not leave a file behind when locking fails", () => {
    const dir = scratch();
    const ops: PrivateFileOps = {
      platform: "win32",
      exec: (command, args) =>
        command === "whoami"
          ? args.length === 0
            ? { status: 0, stdout: "host\\owner\r\n" }
            : { status: 0, stdout: '"host\\owner","S-1-5-21-1-2-3-1001"\r\n' }
          : { status: 5, stdout: "" },
    };
    assert.equal(
      codeOf(() => writePrivateFile(path.join(dir, "credential.json"), SECRET, ops)),
      "windows_acl_not_applied",
    );
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

describe("real OS permissions", () => {
  it("refuses a credential file another account could read", () => {
    const file = path.join(scratch(), "credential.json");
    saveCredential(file, good);
    if (process.platform === "win32") {
      const system32 = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32");
      const grant = realOps.exec(path.join(system32, "icacls.exe"), [file, "/grant", "*S-1-1-0:R"]);
      assert.equal(grant.status, 0);
    } else {
      fs.chmodSync(file, 0o644);
    }
    assert.equal(
      codeOf(() => readCredential(file, { resource: RESOURCE, now: NOW })),
      process.platform === "win32"
        ? "credential_readable_by_other_accounts"
        : "credential_readable_by_group_or_others",
    );
    assert.equal(
      credentialStatus(file, { resource: RESOURCE, now: NOW }).state,
      "unsafe_permissions",
    );
  });

  it("writes a credential that only the current account can read", () => {
    const file = path.join(scratch(), "nested", "credential.json");
    saveCredential(file, good);
    assertPrivateFile(file);
    if (process.platform !== "win32") {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(file)).mode & 0o077, 0);
    }
  });

  it("refuses a symbolic link in place of the file", { skip: process.platform === "win32" }, () => {
    const dir = scratch();
    const target = path.join(dir, "real.json");
    saveCredential(target, good);
    const link = path.join(dir, "link.json");
    fs.symlinkSync(target, link);
    assert.equal(
      codeOf(() => readCredential(link, { resource: RESOURCE, now: NOW })),
      "credential_not_a_regular_file",
    );
  });
});
