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

const STATE_LOCK_STALE_MS = 10_000;
const STATE_LOCK_ATTEMPTS = 400;

export interface AuditEntry {
  readonly seq: number;
  readonly at: string;
  readonly type: string;
  readonly data: unknown;
  readonly prev: string;
  readonly hash: string;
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

  private async acquire(): Promise<void> {
    for (let attempt = 0; attempt < STATE_LOCK_ATTEMPTS; attempt++) {
      try {
        fs.closeSync(fs.openSync(this.lockPath, "wx"));
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try {
          const age = Date.now() - fs.statSync(this.lockPath).mtimeMs;
          if (age > STATE_LOCK_STALE_MS) {
            // Rename is atomic, so only one waiter removes a stale lock.
            fs.renameSync(this.lockPath, `${this.lockPath}.stale.${crypto.randomBytes(4).toString("hex")}`);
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

  private release(): void {
    try {
      fs.unlinkSync(this.lockPath);
    } catch {
      // Already gone.
    }
  }

  read(): State {
    try {
      return JSON.parse(fs.readFileSync(this.statePath, "utf8")) as State;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw error;
    }
  }

  /** `fn` must be synchronous: it runs while the lock is held. */
  async transact<T>(fn: (state: State, audit: (type: string, data: unknown) => void) => T): Promise<T> {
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
    const entry: AuditEntry = { seq, at, type, data: safe, prev, hash: entryHash(seq, at, type, safe, prev) };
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
    const entry = JSON.parse(line) as AuditEntry;
    if (entry.seq !== seq || entry.prev !== prev) return { ok: false, entries: seq };
    if (entry.hash !== entryHash(entry.seq, entry.at, entry.type, entry.data, entry.prev)) {
      return { ok: false, entries: seq };
    }
    prev = entry.hash;
    seq++;
  }
  return { ok: true, entries: seq };
}
