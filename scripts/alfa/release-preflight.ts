#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - Synchronous file, hash and process access keeps this standalone CLI free of an Effect runtime.

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeProcess from "node:process";

import { print } from "./cli.ts";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { defaultProtectedPaths } from "./home-backup.ts";

export type PreflightMode = "local" | "distribution";
export type CheckStatus = "pass" | "warn" | "fail";

export interface PreflightCheck {
  readonly id: string;
  readonly status: CheckStatus;
  readonly detail: string;
}

export interface PreflightInput {
  readonly mode: PreflightMode;
  readonly originUrl: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly desktopProductName: string | undefined;
  readonly desktopAppId: string | undefined;
  readonly engineNode: string | undefined;
  readonly protectedPaths: readonly string[];
  readonly hasLicense: boolean;
  readonly hasTrademark: boolean;
  readonly trackedFiles: ReadonlyArray<{ readonly path: string; readonly content: string }>;
  readonly forkWorkflows: ReadonlyArray<{ readonly path: string; readonly content: string }>;
}

const UPSTREAM_REPOSITORY = "pingdotgg/t3code";
const UPSTREAM_APP_ID = "com.t3tools.t3code";

const SECRET_PATTERNS: ReadonlyArray<readonly [string, RegExp]> = [
  ["private key block", /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/],
  ["GitHub token", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|github_pat_[A-Za-z0-9_]{50,}/],
  ["AWS access key id", /\bAKIA[0-9A-Z]{16}\b/],
  ["Anthropic API key", /\bsk-ant-[A-Za-z0-9_-]{20,}/],
  ["OpenAI API key", /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/],
  ["Slack token", /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
];
const SECRET_FILENAMES = /(^|\/)(\.env(\.(?!example$)[^/]+)?|[^/]+\.(p12|pfx|pem|key))$/i;

function repositoryFromRemote(url: string): string | null {
  const match = /github\.com[:/]+([^/]+)\/([^/]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return match ? `${match[1]}/${match[2]}`.toLowerCase() : null;
}

function normalize(value: string): string {
  const resolved = NodePath.resolve(value);
  return HostProcess.Platform.defaultValue() === "win32" ? resolved.toLowerCase() : resolved;
}

function overlaps(a: string, b: string): boolean {
  const inside = (child: string, parent: string) => {
    const relative = NodePath.relative(normalize(parent), normalize(child));
    return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
  };
  return inside(a, b) || inside(b, a);
}

/**
 * Upstream test fixtures that intentionally contain key-shaped text (a self-signed localhost
 * certificate pair, fake API keys in redaction tests). Exact paths only, so a new file with the
 * same shape still fails the scan.
 */
const KNOWN_UPSTREAM_FIXTURES: ReadonlySet<string> = new Set([
  "apps/server/src/outboundHttp.test.ts",
  "apps/server/src/peer/fixtures/localhost-cert.pem",
  "apps/server/src/peer/fixtures/localhost-key.pem",
  "evals/mcp-tool-use/cases/secrets.ndjson",
  "packages/provider-acp/src/server/stderr.test.ts",
]);

export function scanForSecrets(files: PreflightInput["trackedFiles"]): string[] {
  const findings: string[] = [];
  for (const file of files) {
    if (KNOWN_UPSTREAM_FIXTURES.has(file.path)) continue;
    if (SECRET_FILENAMES.test(file.path)) findings.push(`${file.path}: secret-like file name`);
    for (const [label, pattern] of SECRET_PATTERNS) {
      if (pattern.test(file.content)) findings.push(`${file.path}: ${label}`);
    }
  }
  return findings;
}

export function evaluatePreflight(input: PreflightInput): PreflightCheck[] {
  const distribution = input.mode === "distribution";
  // Local builds only warn about identity, since nothing leaves the machine.
  const identityStatus: CheckStatus = distribution ? "fail" : "warn";
  const checks: PreflightCheck[] = [];
  const add = (id: string, status: CheckStatus, detail: string) =>
    checks.push({ id, status, detail });

  const origin = repositoryFromRemote(input.originUrl);
  add(
    "origin-is-fork",
    origin && origin !== UPSTREAM_REPOSITORY ? "pass" : "fail",
    origin
      ? origin === UPSTREAM_REPOSITORY
        ? "origin points at the upstream repository"
        : `origin is ${origin}`
      : "origin is not a recognizable GitHub remote",
  );

  const updateRepository = input.env.T3CODE_DESKTOP_UPDATE_REPOSITORY?.trim().toLowerCase();
  if (!updateRepository) {
    add("update-channel", "fail", "T3CODE_DESKTOP_UPDATE_REPOSITORY is not set");
  } else if (updateRepository === UPSTREAM_REPOSITORY) {
    add("update-channel", "fail", "update channel is the upstream repository");
  } else if (!/^[^/\s]+\/[^/\s]+$/.test(updateRepository)) {
    add("update-channel", "fail", `not an owner/repo value: ${updateRepository}`);
  } else if (origin && updateRepository !== origin) {
    add(
      "update-channel",
      "fail",
      `update channel ${updateRepository} does not match origin ${origin}`,
    );
  } else {
    add("update-channel", "pass", `updates come from ${updateRepository}`);
  }

  const home = input.env.T3CODE_HOME?.trim();
  if (!home) {
    add("isolated-home", "fail", "T3CODE_HOME is not set, so the build would use ~/.t3");
  } else {
    const live = input.protectedPaths.find((candidate) => overlaps(home, candidate));
    add(
      "isolated-home",
      live ? "fail" : "pass",
      live ? `T3CODE_HOME overlaps live data at ${live}` : `T3CODE_HOME is ${home}`,
    );
  }

  add(
    "app-id",
    input.desktopAppId && input.desktopAppId !== UPSTREAM_APP_ID ? "pass" : identityStatus,
    input.desktopAppId === UPSTREAM_APP_ID
      ? `appId ${UPSTREAM_APP_ID} is the official one; the Electron profile (t3code-v2) and single-instance lock are shared with an official install`
      : `appId is ${input.desktopAppId ?? "unknown"}`,
  );

  const productName = input.desktopProductName ?? "";
  const unofficial = /unofficial|fork/i.test(productName);
  add(
    "brand",
    unofficial && !/^t3 code\b/i.test(productName) ? "pass" : identityStatus,
    `productName is "${productName}"; TRADEMARK.md requires own branding and an explicit unofficial notice for any distributed fork`,
  );
  add(
    "license-files",
    input.hasLicense && input.hasTrademark ? "pass" : "fail",
    input.hasLicense && input.hasTrademark
      ? "LICENSE and TRADEMARK.md are present"
      : "LICENSE or TRADEMARK.md is missing",
  );

  add(
    "node-pin",
    input.engineNode && /^\d+\.\d+\.\d+$/.test(input.engineNode) ? "pass" : "fail",
    `engines.node is ${input.engineNode ?? "unset"} (Node SEA builds need an exact pin)`,
  );

  const secrets = scanForSecrets(input.trackedFiles);
  add(
    "no-secrets-in-repo",
    secrets.length === 0 ? "pass" : "fail",
    secrets.length === 0
      ? `scanned ${input.trackedFiles.length} tracked files`
      : secrets.slice(0, 10).join("; "),
  );

  const workflowProblems = input.forkWorkflows.flatMap((workflow) => {
    const problems: string[] = [];
    if (/secrets\.(?!GITHUB_TOKEN\b)/.test(workflow.content)) problems.push("uses secrets");
    const automaticTrigger =
      /^ {2}(?:push|schedule|pull_request|pull_request_target|release|workflow_run):/m;
    if (
      !/^ {2}workflow_dispatch:/m.test(workflow.content) ||
      automaticTrigger.test(workflow.content)
    ) {
      problems.push("is not manual-only");
    }
    if (
      /gh release (?:create|upload)|softprops\/action-gh-release|npm publish/.test(workflow.content)
    ) {
      problems.push("publishes a release");
    }
    return problems.map((problem) => `${workflow.path}: ${problem}`);
  });
  add(
    "fork-workflows-are-manual",
    workflowProblems.length === 0 ? "pass" : "fail",
    workflowProblems.length === 0
      ? `${input.forkWorkflows.length} fork workflow(s): manual trigger, no secrets, no publishing`
      : workflowProblems.join("; "),
  );

  return checks;
}

function git(cwd: string, ...args: string[]): string {
  return NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 256 << 20,
  });
}

function gatherInput(repoRoot: string, mode: PreflightMode): PreflightInput {
  const read = (relative: string) => NodeFS.readFileSync(NodePath.join(repoRoot, relative), "utf8");
  const desktopPackage = JSON.parse(read("apps/desktop/package.json")) as { productName?: string };
  const rootPackage = JSON.parse(read("package.json")) as { engines?: { node?: string } };
  const buildScript = read("scripts/build-desktop-artifact.ts");
  const tracked = git(repoRoot, "ls-files", "-z")
    .split("\0")
    .filter(Boolean)
    .filter(
      (file) =>
        !file.startsWith(".repos/") &&
        !/\.(png|ico|icns|woff2?|sqlite|tgz|zip|gz|asar)$/i.test(file),
    )
    .map((file) => {
      const full = NodePath.join(repoRoot, file);
      const stat = NodeFS.statSync(full, { throwIfNoEntry: false });
      const content =
        stat?.isFile() && stat.size < 1 << 20 ? NodeFS.readFileSync(full, "utf8") : "";
      return { path: file, content };
    });
  const workflowDir = NodePath.join(repoRoot, ".github", "workflows");
  const forkWorkflows = NodeFS.existsSync(workflowDir)
    ? NodeFS.readdirSync(workflowDir)
        .filter((name) => name.startsWith("alfa-"))
        .map((name) => ({
          path: `.github/workflows/${name}`,
          content: read(`.github/workflows/${name}`),
        }))
    : [];
  return {
    mode,
    originUrl: git(repoRoot, "remote", "get-url", "origin").trim(),
    env: NodeProcess.env,
    desktopProductName: desktopPackage.productName,
    desktopAppId: /const DESKTOP_APP_ID = "([^"]+)"/.exec(buildScript)?.[1],
    engineNode: rootPackage.engines?.node,
    protectedPaths: defaultProtectedPaths(NodeOS.homedir()),
    hasLicense: NodeFS.existsSync(NodePath.join(repoRoot, "LICENSE")),
    hasTrademark: NodeFS.existsSync(NodePath.join(repoRoot, "TRADEMARK.md")),
    trackedFiles: tracked,
    forkWorkflows,
  };
}

function main(args: readonly string[]): number {
  const mode: PreflightMode = args.includes("--distribution") ? "distribution" : "local";
  const checks = evaluatePreflight(
    gatherInput(NodePath.resolve(import.meta.dirname, "..", ".."), mode),
  );
  for (const check of checks)
    print(`${check.status.toUpperCase().padEnd(4)} ${check.id}: ${check.detail}`);
  return checks.some((check) => check.status === "fail") ? 1 : 0;
}

if (import.meta.main) NodeProcess.exit(main(NodeProcess.argv.slice(2)));
