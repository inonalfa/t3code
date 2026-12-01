import * as fs from "node:fs";
import * as path from "node:path";

import { isInsideT3Userdata, type InstallLocation } from "./private-file.ts";
import type { Notification, PersistedState, ThreadState } from "./types.ts";

export interface StateStore {
  readonly load: () => PersistedState;
  readonly save: (state: PersistedState) => void;
  /** Gives up the single-instance lock, if the store took one. */
  readonly release?: () => void;
}

export const initialState = (environmentId: string): PersistedState => ({
  version: 1,
  environmentId,
  cursors: {},
  seen: [],
  threads: {},
  outbox: [],
  deadLetters: [],
  attempts: {},
  stateReset: false,
  droppedNotifications: 0,
  lastReconcileAt: null,
  lastPollOkAt: null,
  health: { status: "ok", consecutiveFailures: 0, haltedReason: null },
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isStringArray = (value: unknown): value is Array<string> =>
  Array.isArray(value) && value.every(isString);

const isNotification = (value: unknown): value is Notification =>
  isRecord(value) &&
  isString(value.id) &&
  isString(value.kind) &&
  isString(value.severity) &&
  isString(value.environmentId) &&
  isString(value.summary) &&
  isString(value.occurredAt) &&
  value.taskSuccessVerified === false;

const isThread = (value: unknown): value is ThreadState =>
  isRecord(value) &&
  isString(value.threadId) &&
  isString(value.projectId) &&
  isString(value.phase) &&
  isStringArray(value.openRequests) &&
  isStringArray(value.resolvedRequests) &&
  typeof value.running === "boolean" &&
  typeof value.pendingTasks === "number" &&
  typeof value.paused === "boolean" &&
  (value.failedRunId === null || isString(value.failedRunId)) &&
  (value.lastRun === null ||
    (isRecord(value.lastRun) &&
      isString(value.lastRun.runId) &&
      isString(value.lastRun.outcome) &&
      (value.lastRun.at === null || isString(value.lastRun.at))));

type Salvage = { readonly outbox: ReadonlyArray<Notification> };

/**
 * Accepts only a state whose every part has the shape the monitor indexes into. Missing newer
 * fields (older files) get their defaults; anything else wrong fails the whole file.
 */
const normalize = (value: unknown): PersistedState | null => {
  if (!isRecord(value) || value.version !== 1 || !isString(value.environmentId)) return null;
  const { cursors, seen, threads, outbox, health } = value;
  if (!isRecord(cursors) || !Object.values(cursors).every((c) => c === null || isString(c))) {
    return null;
  }
  if (!isStringArray(seen)) return null;
  if (!isRecord(threads) || !Object.values(threads).every(isThread)) return null;
  if (!Array.isArray(outbox) || !outbox.every(isNotification)) return null;
  if (
    !isRecord(health) ||
    !["ok", "degraded", "halted"].includes(health.status as string) ||
    typeof health.consecutiveFailures !== "number" ||
    !(health.haltedReason === null || isString(health.haltedReason))
  ) {
    return null;
  }
  const deadLetters = value.deadLetters ?? [];
  if (!Array.isArray(deadLetters) || !deadLetters.every(isNotification)) return null;
  const attempts = value.attempts ?? {};
  if (!isRecord(attempts) || !Object.values(attempts).every((n) => typeof n === "number")) {
    return null;
  }
  return {
    version: 1,
    environmentId: value.environmentId,
    cursors: cursors as PersistedState["cursors"],
    seen,
    threads: threads as unknown as PersistedState["threads"],
    outbox,
    deadLetters,
    attempts: attempts as PersistedState["attempts"],
    stateReset: value.stateReset === true,
    droppedNotifications:
      typeof value.droppedNotifications === "number" ? value.droppedNotifications : 0,
    lastReconcileAt: isString(value.lastReconcileAt) ? value.lastReconcileAt : null,
    lastPollOkAt: isString(value.lastPollOkAt) ? value.lastPollOkAt : null,
    health: health as unknown as PersistedState["health"],
  };
};

/** Notifications a person was never told about survive an otherwise unusable file. */
const salvage = (value: unknown): Salvage => ({
  outbox: isRecord(value) && Array.isArray(value.outbox) ? value.outbox.filter(isNotification) : [],
});

/**
 * T3 Code's own state lives under `.t3/userdata`. A monitor that wrote there would be writing
 * into the live install, so that location is refused.
 */
export const assertSafeStatePath = (file: string, where?: InstallLocation) => {
  if (isInsideT3Userdata(file, where)) {
    throw new Error("The state file must not live under .t3/userdata");
  }
};

const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Two monitors on one state file would each deliver, and each overwrite the other's cursors. */
const takeInstanceLock = (file: string): (() => void) => {
  const lock = `${file}.lock`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lock, "wx", 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      return () => {
        try {
          const held = JSON.parse(fs.readFileSync(lock, "utf8")) as { pid?: number };
          if (held.pid === process.pid) fs.unlinkSync(lock);
        } catch {
          // Already gone or replaced.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let holder = 0;
      try {
        holder = (JSON.parse(fs.readFileSync(lock, "utf8")) as { pid?: number }).pid ?? 0;
      } catch {
        holder = 0;
      }
      if (holder > 0 && alive(holder)) {
        throw new Error("Another monitor is already running on this state file", { cause: error });
      }
      // A holder that is gone left it behind; renaming is atomic, so one process takes it over.
      const aside = `${lock}.stale-${process.pid}-${Date.now()}`;
      try {
        fs.renameSync(lock, aside);
        fs.rmSync(aside, { force: true });
      } catch {
        // Lost the race to another taker; the next attempt reports it.
      }
    }
  }
  throw new Error("Another monitor is already running on this state file");
};

const replaceFile = (temporary: string, file: string) => {
  // Windows refuses a rename while a scanner or reader has the target open; a short retry clears it.
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.renameSync(temporary, file);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 5 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw error;
      pause(20 * (attempt + 1));
    }
  }
};

/**
 * One JSON file, replaced whole through a temporary file so a crash leaves the old or the new.
 * The file is flushed before the rename and the directory after, where the platform allows it,
 * so a power loss cannot leave the rename without the bytes.
 */
export const makeFileStore = (
  file: string,
  environmentId: string,
  onQuarantine: (movedTo: string) => void,
): StateStore => {
  assertSafeStatePath(file);
  let release: (() => void) | null = null;
  const store: StateStore = {
    load: () => {
      release ??= takeInstanceLock(file);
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
      const state = normalize(parsed);
      if (state === null) {
        // Starting over re-baselines instead of replaying old news as new; a person is told.
        const moved = `${file}.corrupt-${Date.now()}`;
        fs.renameSync(file, moved);
        onQuarantine(path.basename(moved));
        return { ...initialState(environmentId), outbox: salvage(parsed).outbox, stateReset: true };
      }
      if (state.environmentId !== environmentId) {
        throw new Error("The state file belongs to a different environment id");
      }
      return state;
    },
    save: (state) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const temporary = `${file}.${process.pid}.tmp`;
      const fd = fs.openSync(temporary, "w", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(state));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      replaceFile(temporary, file);
      try {
        const dir = fs.openSync(path.dirname(file), "r");
        try {
          fs.fsyncSync(dir);
        } finally {
          fs.closeSync(dir);
        }
      } catch {
        // Directories cannot be opened or flushed on every platform.
      }
    },
    release: () => {
      release?.();
      release = null;
    },
  };
  return store;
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
