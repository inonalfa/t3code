import { describe, expect, it } from "vite-plus/test";

import { evaluatePreflight, scanForSecrets, type PreflightInput } from "./release-preflight.ts";

const good: PreflightInput = {
  mode: "distribution",
  originUrl: "https://github.com/inonalfa/t3code.git",
  env: { T3CODE_DESKTOP_UPDATE_REPOSITORY: "inonalfa/t3code", T3CODE_HOME: "D:\\alfa-test-home" },
  desktopProductName: "ALFA Fork (Unofficial)",
  desktopAppId: "ai.alfa.t3fork",
  engineNode: "26.13.1",
  protectedPaths: ["C:\\Users\\someone\\.t3"],
  hasLicense: true,
  hasTrademark: true,
  trackedFiles: [{ path: "src/a.ts", content: "export const a = 1;" }],
  forkWorkflows: [
    { path: ".github/workflows/alfa-x.yml", content: "on:\n  workflow_dispatch:\njobs: {}\n" },
  ],
};

const statusOf = (input: PreflightInput, id: string) =>
  evaluatePreflight(input).find((check) => check.id === id)?.status;

describe("release preflight", () => {
  it("passes a fully isolated fork configuration", () => {
    expect(evaluatePreflight(good).filter((check) => check.status !== "pass")).toEqual([]);
  });

  it("fails when the update channel is upstream, unset, or not the origin fork", () => {
    const env = (value: string | undefined) => ({
      ...good,
      env: { ...good.env, T3CODE_DESKTOP_UPDATE_REPOSITORY: value },
    });
    expect(statusOf(env("pingdotgg/t3code"), "update-channel")).toBe("fail");
    expect(statusOf(env(undefined), "update-channel")).toBe("fail");
    expect(statusOf(env("someoneelse/t3code"), "update-channel")).toBe("fail");
  });

  it("fails when the home is unset or overlaps live data", () => {
    const home = (value: string | undefined) => ({
      ...good,
      env: { ...good.env, T3CODE_HOME: value },
    });
    expect(statusOf(home(undefined), "isolated-home")).toBe("fail");
    expect(statusOf(home("C:\\Users\\someone\\.t3\\userdata"), "isolated-home")).toBe("fail");
    expect(statusOf(home("C:\\Users\\someone"), "isolated-home")).toBe("fail");
  });

  it("fails the origin check when origin is the upstream repository", () => {
    expect(
      statusOf({ ...good, originUrl: "git@github.com:pingdotgg/t3code.git" }, "origin-is-fork"),
    ).toBe("fail");
  });

  it("gates official identity for distribution but only warns locally", () => {
    const official = { ...good, desktopAppId: "com.t3tools.t3code", desktopProductName: "T3 Code" };
    expect(statusOf(official, "app-id")).toBe("fail");
    expect(statusOf(official, "brand")).toBe("fail");
    expect(statusOf({ ...official, mode: "local" }, "app-id")).toBe("warn");
    expect(statusOf({ ...official, mode: "local" }, "brand")).toBe("warn");
  });

  it("finds committed secrets but not placeholders or .env.example", () => {
    const fakeGithubToken = `ghp_${"a".repeat(36)}`;
    const findings = scanForSecrets([
      { path: ".env", content: "X=1" },
      { path: ".env.example", content: "X=" },
      { path: "a.ts", content: `const t = "${fakeGithubToken}"` },
      { path: "b.pem", content: "" },
      { path: "c.ts", content: "-----BEGIN PRIVATE KEY-----" },
      { path: "d.ts", content: "const ok = 'sk-example'" },
    ]);
    expect(findings.map((finding) => finding.split(":")[0]).toSorted()).toEqual([
      ".env",
      "a.ts",
      "b.pem",
      "c.ts",
    ]);
    expect(
      statusOf({ ...good, trackedFiles: [{ path: ".env", content: "" }] }, "no-secrets-in-repo"),
    ).toBe("fail");
  });

  it("rejects fork workflows that publish, use secrets, or run automatically", () => {
    const workflow = (content: string) => ({
      ...good,
      forkWorkflows: [{ path: ".github/workflows/alfa-bad.yml", content }],
    });
    expect(statusOf(workflow("on:\n  push:\n"), "fork-workflows-are-manual")).toBe("fail");
    expect(
      statusOf(
        workflow("on:\n  workflow_dispatch:\nenv: ${{ secrets.TOKEN }}"),
        "fork-workflows-are-manual",
      ),
    ).toBe("fail");
    expect(
      statusOf(
        workflow("on:\n  workflow_dispatch:\nrun: gh release create v1"),
        "fork-workflows-are-manual",
      ),
    ).toBe("fail");
    expect(
      statusOf(
        workflow("on:\n  workflow_dispatch:\nenv: ${{ secrets.GITHUB_TOKEN }}"),
        "fork-workflows-are-manual",
      ),
    ).toBe("pass");
  });
});
