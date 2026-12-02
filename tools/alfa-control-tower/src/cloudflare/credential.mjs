import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertPrivateFile,
  appendPrivateFile,
} from "../../../alfa-event-monitor/src/private-file.ts";

export const credentialFile = path.join(
  os.homedir(),
  "AppData",
  "Local",
  "ALFA-T3",
  "cloudflare-secrets",
  "ALFA-T3-Builds.dpapi",
);
export function readToken() {
  if (process.platform !== "win32") throw new Error("windows_dpapi_required");
  assertPrivateFile(credentialFile);
  const command =
    "$s=ConvertTo-SecureString ([IO.File]::ReadAllText($env:ALFA_CF_CREDENTIAL_FILE)); $p=[Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Console]::Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($p)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p); $s.Dispose() }";
  try {
    const token = execFileSync(
      path.join(
        process.env.SystemRoot ?? "C:\\Windows",
        "System32",
        "WindowsPowerShell",
        "v1.0",
        "powershell.exe",
      ),
      ["-NoProfile", "-NonInteractive", "-Command", command],
      {
        encoding: "utf8",
        windowsHide: true,
        timeout: 10000,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, ALFA_CF_CREDENTIAL_FILE: credentialFile },
      },
    ).trim();
    if (!/^[A-Za-z0-9_-]{20,512}$/.test(token)) throw new Error("invalid");
    return token;
  } catch {
    throw new Error("credential_unavailable");
  }
}
export function localControls() {
  const dir = path.dirname(credentialFile);
  const auditFile = path.join(dir, "builds-audit.jsonl");
  return {
    audit(record) {
      if (fs.existsSync(auditFile)) {
        assertPrivateFile(auditFile);
        if (fs.statSync(auditFile).size > 128 * 1024)
          throw new Error("audit_full_preserve_and_handoff");
      }
      appendPrivateFile(
        auditFile,
        JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n",
      );
    },
    reserve(sha, phase = "build") {
      if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error("invalid_sha");
      if (!["build", "activate"].includes(phase))
        throw new Error("invalid_phase");
      assertPrivateFile(credentialFile);
      // "build" keeps the original file name so earlier reservations still block replays.
      const file = path.join(
        dir,
        phase === "build"
          ? `build-intent-${sha}.json`
          : `activate-intent-${sha}.json`,
      );
      // The credential's verified private parent protects this file from its creation.
      const fd = fs.openSync(file, "wx", 0o600);
      try {
        assertPrivateFile(file);
        fs.writeFileSync(
          fd,
          JSON.stringify({
            sha,
            phase,
            state: "reserved_do_not_replay",
            at: new Date().toISOString(),
          }),
        );
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    },
  };
}
