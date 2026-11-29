import * as fs from "node:fs";
import * as path from "node:path";

import type { PersistedState } from "./types.ts";

export interface StateStore {
  readonly load: () => PersistedState;
  readonly save: (state: PersistedState) => void;
}

export const initialState = (environmentId: string): PersistedState => ({
  version: 1,
  environmentId,
  cursors: {},
  seen: [],
  threads: {},
  outbox: [],
  droppedNotifications: 0,
  lastReconcileAt: null,
  health: { status: "ok", consecutiveFailures: 0, haltedReason: null },
});

const isPersisted = (value: unknown): value is PersistedState =>
  typeof value === "object" &&
  value !== null &&
  (value as { version?: unknown }).version === 1 &&
  Array.isArray((value as { seen?: unknown }).seen) &&
  Array.isArray((value as { outbox?: unknown }).outbox) &&
  typeof (value as { threads?: unknown }).threads === "object";

/**
 * T3 Code's own state lives under `.t3/userdata`. A monitor that wrote there would be writing
 * into the live install, so that location is refused.
 */
export const assertSafeStatePath = (file: string) => {
  const parts = path.resolve(file).split(path.sep).map((part) => part.toLowerCase());
  const at = parts.indexOf(".t3");
  if (at !== -1 && parts[at + 1] === "userdata") {
    throw new Error("The state file must not live under .t3/userdata");
  }
};

/** One JSON file, replaced whole through a temporary file so a crash leaves the old or the new. */
export const makeFileStore = (
  file: string,
  environmentId: string,
  onQuarantine: (movedTo: string) => void,
): StateStore => {
  assertSafeStatePath(file);
  return {
    load: () => {
      let raw: string;
      try {
        raw = fs.readFileSync(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return initialState(environmentId);
        throw error;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      if (!isPersisted(parsed)) {
        // Starting over re-baselines silently instead of replaying old news as new.
        const moved = `${file}.corrupt-${Date.now()}`;
        fs.renameSync(file, moved);
        onQuarantine(path.basename(moved));
        return initialState(environmentId);
      }
      if (parsed.environmentId !== environmentId) {
        throw new Error("The state file belongs to a different environment id");
      }
      return parsed;
    },
    save: (state) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(temporary, file);
    },
  };
};

export const makeMemoryStore = (environmentId: string): StateStore & { saved: number } => {
  let current: PersistedState | null = null;
  const store = {
    saved: 0,
    load: () => (current === null ? initialState(environmentId) : structuredClone(current)),
    save: (state: PersistedState) => {
      store.saved += 1;
      current = structuredClone(state);
    },
  };
  return store;
};
