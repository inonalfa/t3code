import * as fs from "node:fs";
import * as path from "node:path";

import { assertNotInT3Userdata } from "./private-file.ts";
import type { Notification, NotificationAdapter } from "./types.ts";

/**
 * Appends one JSON line per notification to a local file that a consumer tails. A notification
 * can appear twice after a crash between its delivery and the record of it; `id` is the key
 * to drop the repeat.
 */
export const makeJsonlAdapter = (file: string): NotificationAdapter => ({
  name: "jsonl",
  deliver: async (notification) => {
    assertNotInT3Userdata(file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(notification)}\n`, { mode: 0o600 });
  },
});

export const makeStdoutAdapter = (write: (line: string) => void): NotificationAdapter => ({
  name: "stdout",
  deliver: async (notification) => {
    write(JSON.stringify(notification));
  },
});

/** For tests and for embedding: keeps what it accepted, and can be told to refuse. */
export const makeMemoryAdapter = () => {
  const delivered: Array<Notification> = [];
  const adapter = {
    name: "memory",
    delivered,
    failing: false,
    deliver: async (notification: Notification) => {
      if (adapter.failing) throw new Error("adapter unavailable");
      delivered.push(notification);
    },
  };
  return adapter;
};
