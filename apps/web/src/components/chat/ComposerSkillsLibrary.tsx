import { useState } from "react";
import { LibraryBigIcon } from "lucide-react";
import { useGT } from "gt-react";
import type { ServerProvider } from "@t3tools/contracts";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";

import { Button } from "../ui/button";
import { CheckboxMark } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Popover, PopoverTrigger, PopoverPopup, PopoverTitle } from "../ui/popover";
import { ComposerControl, type ComposerControlSize } from "./ComposerControl";
import { searchProviderSkills } from "../../providerSkillSearch";
import { getInvocableLibrarySkills } from "./composerSkillsLibrary.logic";

export function ComposerSkillsLibrary(props: {
  skills: ServerProvider["skills"];
  model: string;
  size: ComposerControlSize;
  disabled: boolean;
  scanning: boolean;
  onApply: (names: readonly string[]) => boolean;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [failed, setFailed] = useState(false);
  const skills = getInvocableLibrarySkills(props.skills);
  const validSelected = selected.filter((name) => skills.some((skill) => skill.name === name));
  const visible = searchProviderSkills(skills, query);
  function changeOpen(next: boolean) {
    setOpen(next);
    if (!next) {
      setQuery("");
      setSelected([]);
      setFailed(false);
    }
  }
  return (
    <Popover open={open && !props.disabled} onOpenChange={changeOpen}>
      <PopoverTrigger
        render={<ComposerControl size={props.size} />}
        type="button"
        disabled={props.disabled}
        aria-label={gt("Skills library")}
        data-chat-composer-skills-library="true"
        aria-pressed={open && !props.disabled}
      >
        <LibraryBigIcon aria-hidden="true" />
        <span className="hidden text-xs sm:inline">{skills.length}</span>
      </PopoverTrigger>
      <PopoverPopup
        side="top"
        align="end"
        width="md"
        padding="compact"
        aria-label={gt("Skills library")}
      >
        <div className="space-y-3">
          <div className="space-y-1">
            <PopoverTitle>{gt("Skills library")}</PopoverTitle>
            <p className="break-all text-xs text-muted-foreground">{props.model}</p>
          </div>
          <Input
            type="search"
            size="sm"
            aria-label={gt("Search skills")}
            placeholder={gt("Search skills")}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.stopPropagation();
              }
            }}
          />
          <div className="max-h-64 space-y-1 overflow-y-auto" aria-label={gt("Available skills")}>
            {props.scanning ? (
              <p role="status" className="text-xs text-muted-foreground">
                {gt("Searching workspace skills...")}
              </p>
            ) : null}
            {visible.map((skill) => {
              const checked = validSelected.includes(skill.name);
              return (
                <button
                  key={skill.name}
                  type="button"
                  aria-pressed={checked}
                  className="flex w-full cursor-pointer items-start gap-2 rounded-md p-2 text-start outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={() => {
                    setFailed(false);
                    setSelected((old) =>
                      checked
                        ? old.filter((name) => name !== skill.name)
                        : [...new Set([...old, skill.name])],
                    );
                  }}
                >
                  <CheckboxMark checked={checked} />
                  <span className="min-w-0 flex-1">
                    <span className="block break-words text-sm font-medium">
                      {formatProviderSkillDisplayName(skill)}
                    </span>
                    <span className="block break-words text-xs text-muted-foreground">
                      {skill.name}
                      {skill.scope ? ` · ${skill.scope}` : ""}
                    </span>
                    <span className="block break-words text-xs text-muted-foreground">
                      {skill.shortDescription ?? skill.description ?? ""}
                    </span>
                  </span>
                </button>
              );
            })}
            {!visible.length && !props.scanning ? (
              <p className="p-2 text-sm text-muted-foreground">
                {query.trim()
                  ? gt("No matching skills")
                  : gt("No available skills for this provider and workspace")}
              </p>
            ) : null}
          </div>
          {failed ? (
            <p role="alert" className="text-xs text-destructive">
              {gt("The draft or skills changed. Please try again.")}
            </p>
          ) : null}
          <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
            <span className="text-xs text-muted-foreground">
              {gt("{count} selected", { count: validSelected.length })}
            </span>
            <Button
              type="button"
              size="sm"
              disabled={!validSelected.length || props.disabled || props.scanning}
              onClick={() => {
                if (props.onApply(validSelected)) changeOpen(false);
                else setFailed(true);
              }}
            >
              {gt("Add to draft")}
            </Button>
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
