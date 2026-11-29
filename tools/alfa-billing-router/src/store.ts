import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { redactDeep } from "./redact.ts";
import type { State } from "./types.ts";

export const emptyState = (): State => ({
  version: 1,
  subscription: {
    status: "unknown",
    exhaustedAt: null,
    resetsAt: null,
    cooldownUntil: null,
    exhaustionRunId: null,
    recoveredAt: null,
  },
  tasks: {},
  locks: {},
  plans: {},
  requests: {},
  outbox: {},
});

export interface Clock {
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

// A holder that is gone is taken over after this; a live one only after much longer, since the
// work under the lock is synchronous and short.
const STATE_LOCK_STALE_MS = 10_000;
const STATE_LOCK_HUNG_MS = 120_000;
const STATE_LOCK_ATTEMPTS = 400;

export interface AuditEntry {
  readonly seq: number;
  readonly at: string;
  readonly type: string;
  readonly data: unknown;
  readonly prev: string;
  readonly hash: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const processAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

function assertState(value: unknown): State {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !isRecord(value.subscription) ||
    !isRecord(value.tasks) ||
    !isRecord(value.locks) ||
    !isRecord(value.plans) ||
    !isRecord(value.requests) ||
    !isRecord(value.outbox) ||
    !Object.values(value.tasks).every(
      (task) =>
        isRecord(task) &&
        Array.isArray(task.runs) &&
        isRecord(task.retryCounts) &&
        Array.isArray(task.sideEffects),
    )
  ) {
    throw new Error("router state is corrupt: unexpected shape");
  }
  return value as unknown as State;
}

const GENESIS = "0".repeat(64);
const entryHash = (seq: number, at: string, type: string, data: unknown, prev: string) =>
  crypto
    .createHash("sha256")
    .update(JSON.stringify([seq, at, type, data, prev]))
    .digest("hex");

/**
 * One JSON state file changed only inside `transact`, which holds a cross-process lock file, so two
 * routers on one directory serialise. Writes go to a temp file and are renamed into place.
 */
export class FileStore {
  readonly dir: string;
  readonly clock: Clock;
  readonly statePath: string;
  readonly auditPath: string;
  private readonly lockPath: string;

  constructor(dir: string, clock: Clock = systemClock) {
    this.dir = dir;
    this.clock = clock;
    this.statePath = path.join(dir, "state.json");
    this.auditPath = path.join(dir, "audit.jsonl");
    this.lockPath = path.join(dir, "state.lock");
    fs.mkdirSync(dir, { recursive: true });
  }

  private heldToken: string | null = null;

  private lockHolder(): { pid: number; token: string } | undefined {
    try {
      const held = JSON.parse(fs.readFileSync(this.lockPath, "utf8")) as {
        pid?: unknown;
        token?: unknown;
      };
      return typeof held.pid === "number" && typeof held.token === "string"
        ? { pid: held.pid, token: held.token }
        : undefined;
    } catch {
      return undefined;
    }
  }

  private async acquire(): Promise<void> {
    const token = crypto.randomBytes(8).toString("hex");
    for (let attempt = 0; attempt < STATE_LOCK_ATTEMPTS; attempt++) {
      try {
        const fd = fs.openSync(this.lockPath, "wx", 0o600);
        try {
          fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, at: Date.now() }));
        } finally {
          fs.closeSync(fd);
        }
        this.heldToken = token;
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          const age = Date.now() - fs.statSync(this.lockPath).mtimeMs;
          const holder = this.lockHolder();
          const gone = holder === undefined ? age > STATE_LOCK_STALE_MS : !processAlive(holder.pid);
          if ((gone && age > STATE_LOCK_STALE_MS) || age > STATE_LOCK_HUNG_MS) {
            // Rename is atomic, so only one waiter removes it.
            fs.renameSync(
              this.lockPath,
              `${this.lockPath}.stale.${crypto.randomBytes(4).toString("hex")}`,
            );
            continue;
          }
        } catch {
          continue;
        }
        await this.clock.sleep(5);
      }
    }
    throw new Error("could not acquire the state lock");
  }

  /** Removes the lock only if it is still the one this store took. */
  private release(): void {
    const token = this.heldToken;
    this.heldToken = null;
    if (token === null || this.lockHolder()?.token !== token) return;
    try {
      fs.unlinkSync(this.lockPath);
    } catch {
      // Already gone.
    }
  }

  /** Throws on a damaged file: every caller then stops, and nothing is dispatched or spent. */
  read(): State {
    let raw: string;
    try {
      raw = fs.readFileSync(this.statePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error("router state is corrupt: not JSON");
    }
    return assertState(parsed);
  }

  /** `fn` must be synchronous: it runs while the lock is held. */
  async transact<T>(
    fn: (state: State, audit: (type: string, data: unknown) => void) => T,
  ): Promise<T> {
    await this.acquire();
    try {
      const state = this.read();
      const pending: Array<[string, unknown]> = [];
      const result = fn(state, (type, data) => void pending.push([type, data]));
      for (const [type, data] of pending) this.appendAudit(type, data);
      const tmp = `${this.statePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
      const fd = fs.openSync(tmp, "w", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(state));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, this.statePath);
      return result;
    } finally {
      this.release();
    }
  }

  private appendAudit(type: string, data: unknown): void {
    let seq = 0;
    let prev = GENESIS;
    try {
      const lines = fs.readFileSync(this.auditPath, "utf8").split("\n").filter(Boolean);
      const last = lines.length ? (JSON.parse(lines[lines.length - 1]!) as AuditEntry) : undefined;
      if (last) {
        seq = last.seq + 1;
        prev = last.hash;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const at = new Date(this.clock.now()).toISOString();
    const safe = redactDeep(data);
    const entry: AuditEntry = {
      seq,
      at,
      type,
      data: safe,
      prev,
      hash: entryHash(seq, at, type, safe, prev),
    };
    const fd = fs.openSync(this.auditPath, "a", 0o600);
    try {
      fs.writeFileSync(fd, `${JSON.stringify(entry)}\n`);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }
}

export function verifyAuditChain(file: string): { readonly ok: boolean; readonly entries: number } {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return { ok: true, entries: 0 };
  }
  let prev = GENESIS;
  let seq = 0;
  for (const line of text.split("\n").filter(Boolean)) {
    let entry: AuditEntry;
    try {
      entry = JSON.parse(line) as AuditEntry;
    } catch {
      return { ok: false, entries: seq };
    }
    if (entry.seq !== seq || entry.prev !== prev) return { ok: false, entries: seq };
    if (entry.hash !== entryHash(entry.seq, entry.at, entry.type, entry.data, entry.prev)) {
      return { ok: false, entries: seq };
    }
    prev = entry.hash;
    seq++;
  }
  return { ok: true, entries: seq };
}
