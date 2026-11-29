import * as crypto from "node:crypto";

import type {
  BillingNotification,
  DeliveryReceipt,
  NotificationChannel,
} from "../../alfa-billing-router/src/types.ts";

export interface WebhookAck {
  readonly notificationId: string;
  readonly accepted: boolean;
  readonly delivered: boolean;
  readonly humanAcknowledged: boolean;
  readonly ackedAt: string;
  readonly signature: string;
}

const sign = (secret: string, payload: string) =>
  crypto.createHmac("sha256", secret).update(payload).digest("hex");

/**
 * Test transport for a signed webhook + receipt flow.
 * Disabled by default; until explicitly enabled it refuses paid delivery.
 */
export const makeSignedWebhookChannel = (input: {
  readonly secret: string;
  readonly endpoint: string;
  readonly enabled?: boolean;
}) => {
  const sent = new Map<string, BillingNotification>();
  const receipts = new Map<string, DeliveryReceipt>();
  const acceptedOnly = new Set<string>();
  let enabled = input.enabled === true;
  const channel = {
    name: "signed-webhook",
    assurance: "human_receipt" as const,
    setEnabled(next: boolean) {
      enabled = next;
    },
    sent,
    deliver: async (notification: BillingNotification): Promise<DeliveryReceipt> => {
      if (!enabled) throw new Error("transport_disabled");
      sent.set(notification.id, notification);
      acceptedOnly.add(notification.id);
      const receipt: DeliveryReceipt = {
        channel: "signed-webhook",
        receiptId: `acc_${notification.id}`,
        deliveredAt: new Date(0).toISOString(),
      };
      receipts.set(notification.id, receipt);
      return receipt;
    },
    verify: async (notification: BillingNotification, receipt: DeliveryReceipt) =>
      receipts.get(notification.id)?.channel === receipt.channel && !acceptedOnly.has(notification.id),
    verifyAck: (ack: WebhookAck) => {
      const notification = sent.get(ack.notificationId);
      if (notification === undefined) return { ok: false as const, reason: "unknown_notification" };
      const payload = JSON.stringify({
        notificationId: ack.notificationId,
        accepted: ack.accepted,
        delivered: ack.delivered,
        humanAcknowledged: ack.humanAcknowledged,
        ackedAt: ack.ackedAt,
      });
      if (sign(input.secret, payload) !== ack.signature) {
        return { ok: false as const, reason: "bad_signature" };
      }
      if (!ack.accepted) return { ok: false as const, reason: "transport_rejected" };
      if (!ack.delivered) return { ok: false as const, reason: "not_delivered" };
      if (!ack.humanAcknowledged) return { ok: false as const, reason: "not_human_acknowledged" };
      acceptedOnly.delete(ack.notificationId);
      const current = receipts.get(ack.notificationId);
      if (current) {
        receipts.set(ack.notificationId, { ...current, receiptId: `del_${ack.notificationId}` });
      }
      return { ok: true as const };
    },
    endpoint: input.endpoint,
  } satisfies NotificationChannel & Record<string, unknown>;
  return channel;
};
