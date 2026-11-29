import * as crypto from "node:crypto";

import type {
  BillingNotification,
  DeliveryReceipt,
  NotificationChannel,
} from "../../alfa-billing-router/src/types.ts";

/**
 * A SIMULATED destination that confirms a person was reached, for tests and rehearsals only. It
 * stands in for a real channel (a phone push, a chat message a person must acknowledge) and shows
 * the shape of one: the receipt is signed by the destination, and `verify` checks that signature
 * against the notification, so a forged or mismatched receipt is refused.
 *
 * No real destination exists yet. Until one is chosen and wired, paid use stays blocked, because
 * the router accepts only a channel that declares `human_receipt`, and the only honest
 * production channel today, a local file, declares `durable_record`.
 */
export const makeSimulatedReceiptChannel = (options: { readonly secret: string }) => {
  const inbox = new Map<string, BillingNotification>();
  const sign = (notification: BillingNotification) =>
    crypto
      .createHmac("sha256", options.secret)
      .update(`${notification.id}|${notification.summary}`)
      .digest("hex")
      .slice(0, 32);
  const channel = {
    name: "simulated-human-receipt",
    assurance: "human_receipt" as const,
    inbox,
    deliveries: 0,
    /** Fault injection. */
    mode: "ok" as "ok" | "down" | "forged_receipt" | "no_receipt_for_content",
    deliver: async (notification: BillingNotification): Promise<DeliveryReceipt> => {
      channel.deliveries += 1;
      if (channel.mode === "down") throw new Error("destination unreachable");
      inbox.set(notification.id, notification);
      const receiptId =
        channel.mode === "forged_receipt" ? `rc_${"0".repeat(32)}` : `rc_${sign(notification)}`;
      return {
        channel: "simulated-human-receipt",
        receiptId,
        deliveredAt: new Date(0).toISOString(),
      };
    },
    verify: async (
      notification: BillingNotification,
      receipt: DeliveryReceipt,
    ): Promise<boolean> => {
      if (channel.mode === "no_receipt_for_content") return false;
      const stored = inbox.get(notification.id);
      return (
        stored !== undefined &&
        receipt.receiptId === `rc_${sign(stored)}` &&
        stored.summary === notification.summary
      );
    },
  } satisfies NotificationChannel & Record<string, unknown>;
  return channel;
};
