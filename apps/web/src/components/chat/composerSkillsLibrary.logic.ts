import type { ServerProviderSkill } from "@t3tools/contracts";
import { getProviderSkillsForSlashMenu } from "@t3tools/client-runtime/providerSkills";
import { matchInlineSkills } from "@t3tools/shared/inlineSkills";

export function getInvocableLibrarySkills(skills: readonly ServerProviderSkill[]) {
  return getProviderSkillsForSlashMenu(skills, true).filter(
    (skill) => Array.from(matchInlineSkills(`$${skill.name}`, [skill])).length === 1,
  );
}

export function buildSkillInsertion(
  prompt: string,
  names: readonly string[],
  skills: readonly ServerProviderSkill[],
) {
  const available = getInvocableLibrarySkills(skills);
  const requested = [...new Set(names)];
  if (
    !requested.length ||
    requested.some((name) => !available.some((skill) => skill.name === name))
  ) {
    return null;
  }
  const existing = new Set(
    Array.from(matchInlineSkills(prompt, available), (match) => match.skill.name),
  );
  const additions = requested.filter((name) => !existing.has(name));
  // Append at the draft boundary so an existing rich-text token cannot be split.
  const text = additions.length
    ? (prompt && !/\s$/.test(prompt) ? " " : "") +
      additions.map((name) => `$${name}`).join(" ") +
      " "
    : "";
  return { start: prompt.length, end: prompt.length, text };
}
