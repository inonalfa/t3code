import { describe, expect, it } from "vite-plus/test";
import type { ServerProviderSkill } from "@t3tools/contracts";

import { buildSkillInsertion, getInvocableLibrarySkills } from "./composerSkillsLibrary.logic";

function skill(name: string, overrides: Partial<ServerProviderSkill> = {}) {
  return {
    name,
    path: `/tmp/${name}/SKILL.md`,
    enabled: true,
    ...overrides,
  } satisfies ServerProviderSkill;
}

describe("composer skills library", () => {
  const catalog = [
    skill("review"),
    skill("plugin:design"),
    skill("blocked", { enabled: false }),
    skill("agent-only", { userInvocable: false }),
    skill("not.a.native.token"),
    skill("review"),
  ];

  it("offers only distinct user-invocable native mentions", () => {
    expect(getInvocableLibrarySkills(catalog).map((item) => item.name)).toEqual([
      "review",
      "plugin:design",
    ]);
  });

  it("preserves the entire draft and adds distinct native mentions at its boundary", () => {
    expect(
      buildSkillInsertion("Existing draft", ["review", "plugin:design", "review"], catalog),
    ).toEqual({
      start: 14,
      end: 14,
      text: " $review $plugin:design ",
    });
    expect(buildSkillInsertion("", ["review"], catalog)?.text).toBe("$review ");
    expect(buildSkillInsertion("Line\n", ["review"], catalog)?.text).toBe("$review ");
  });

  it("does not insert a duplicate already in the draft", () => {
    expect(buildSkillInsertion("$review ", ["review", "plugin:design"], catalog)?.text).toBe(
      "$plugin:design ",
    );
    expect(buildSkillInsertion("$review ", ["review"], catalog)?.text).toBe("");
  });

  it("rejects stale or uninvocable selections rather than applying a partial batch", () => {
    for (const names of [
      ["missing"],
      ["review", "blocked"],
      ["agent-only"],
      ["not.a.native.token"],
      [],
    ]) {
      expect(buildSkillInsertion("", names, catalog)).toBeNull();
    }
  });
});
