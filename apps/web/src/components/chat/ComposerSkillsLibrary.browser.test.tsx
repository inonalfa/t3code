import type { ServerProviderSkill } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ComposerSkillsLibrary } from "./ComposerSkillsLibrary";

function skill(name: string, overrides: Partial<ServerProviderSkill> = {}): ServerProviderSkill {
  return { name, path: `/tmp/${name}/SKILL.md`, enabled: true, ...overrides };
}

const skills = [
  skill("review", { description: "Review a diff" }),
  skill("deploy", { description: "Ship it" }),
  skill("blocked", { enabled: false }),
];

function renderLibrary(onApply: (names: readonly string[]) => boolean) {
  return render(
    <ComposerSkillsLibrary
      skills={skills}
      model="gpt-test"
      size="default"
      disabled={false}
      scanning={false}
      onApply={onApply}
    />,
    { router: false }, // no routes involved
  );
}

it("lists only invocable skills and applies the selection", async () => {
  const onApply = vi.fn(() => true);
  await using _screen = await renderLibrary(onApply);
  await userEvent.click(page.getByRole("button", { name: "Skills library" }));
  await expect.element(page.getByRole("button", { name: /review/ })).toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: /blocked/ })).not.toBeInTheDocument();

  await userEvent.fill(page.getByRole("searchbox", { name: "Search skills" }), "dep");
  await expect.element(page.getByRole("button", { name: /review/ })).not.toBeInTheDocument();
  await userEvent.click(page.getByRole("button", { name: /deploy/ }));
  await userEvent.click(page.getByRole("button", { name: "Add to draft" }));

  expect(onApply).toHaveBeenCalledWith(["deploy"]);
  await expect
    .element(page.getByRole("searchbox", { name: "Search skills" }))
    .not.toBeInTheDocument();
});

it("keeps the popover open and reports a rejected apply", async () => {
  const onApply = vi.fn(() => false);
  await using _screen = await renderLibrary(onApply);
  await userEvent.click(page.getByRole("button", { name: "Skills library" }));
  await userEvent.click(page.getByRole("button", { name: /review/ }));
  await userEvent.click(page.getByRole("button", { name: "Add to draft" }));
  await expect.element(page.getByRole("alert")).toBeInTheDocument();
});
