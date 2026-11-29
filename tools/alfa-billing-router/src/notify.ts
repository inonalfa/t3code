import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { redactDeep } from "./redact.ts";
import type {
  BillingNotification,
  DeliveryAssurance,
  DeliveryReceipt,
  NotificationChannel,
} from "./types.ts";

const digest = (n: BillingNotification) =>
  crypto.createHash("sha256").update(JSON.stringify(n)).digest("hex");

export function notificationId(parts: ReadonlyArray<string>): string {
  return `bn_${crypto.createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 32)}`;
}

interface Line {
  readonly id: string | undefined;
  readonly digest: string | undefined;
  readonly receiptId: string | undefined;
  readonly deliveredAt: string | undefined;
}

function readLines(file: string): Array<Line> {
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const parsed = JSON.parse(line) as {
          notification?: { id?: string };
          digest?: string;
          receiptId?: string;
          deliveredAt?: string;
        };
        return [
          {
            id: parsed.notification?.id,
            digest: parsed.digest,
            receiptId: parsed.receiptId,
            deliveredAt: parsed.deliveredAt,
          },
        ];
      } catch {
        return [];
      }
    });
}

/**
 * Appends `{ notification, digest, receiptId, deliveredAt }` lines to a file the Control Tower
 * tails. Delivery is idempotent on the notification id, and `verify` reads the record back and
 * compares the digest, so a write that did not land is not reported as delivered.
 *
 * This proves the notification is durably recorded where the consumer reads it. It does not prove a
 * person saw it; a channel that reaches a person should implement the same two methods.
 */
export function makeFileChannel(file: string, now: () => number = Date.now): NotificationChannel {
  return {
    name: "jsonl-file",
    assurance: "durable_record",
    deliver: async (notification) => {
      const safe = redactDeep(notification);
      const existing = readLines(file).find((line) => line.id === safe.id);
      if (existing?.receiptId && existing.deliveredAt) {
        return {
          channel: "jsonl-file",
          receiptId: existing.receiptId,
          deliveredAt: existing.deliveredAt,
        };
      }
      const receipt: DeliveryReceipt = {
        channel: "jsonl-file",
        receiptId: `rc_${safe.id}`,
        deliveredAt: new Date(now()).toISOString(),
      };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const fd = fs.openSync(file, "a", 0o600);
      try {
        fs.writeFileSync(
          fd,
          `${JSON.stringify({ notification: safe, digest: digest(safe), receiptId: receipt.receiptId, deliveredAt: receipt.deliveredAt })}\n`,
        );
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return receipt;
    },
    verify: async (notification, receipt) => {
      const safe = redactDeep(notification);
      return readLines(file).some(
        (line) =>
          line.id === safe.id &&
          line.digest === digest(safe) &&
          line.receiptId === receipt.receiptId,
      );
    },
  };
}

/** For tests and embedding. */
export function makeMemoryChannel(options: { readonly assurance?: DeliveryAssurance } = {}) {
  const delivered = new Map<string, BillingNotification>();
  const channel = {
    name: "memory",
    /** A test double: `human_receipt` here only simulates a destination that confirms a person was reached. */
    assurance: options.assurance ?? ("human_receipt" as DeliveryAssurance),
    delivered,
    deliverCalls: 0,
    failDelivery: false,
    /** Accepts the call but reports nothing durable, as a channel that dropped it would. */
    dropSilently: false,
    deliver: async (notification: BillingNotification): Promise<DeliveryReceipt> => {
      channel.deliverCalls++;
      if (channel.failDelivery) throw new Error("channel unavailable");
      if (!channel.dropSilently) delivered.set(notification.id, notification);
      return {
        channel: "memory",
        receiptId: `rc_${notification.id}`,
        deliveredAt: new Date(0).toISOString(),
      };
    },
    verify: async (notification: BillingNotification, _receipt?: DeliveryReceipt) =>
      delivered.has(notification.id),
  };
  return channel;
}
