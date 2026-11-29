import * as crypto from "node:crypto";

import type {
  BillingNotification,
  DeliveryReceipt,
  NotificationChannel,
} from "../../alfa-billing-router/src/types.ts";

/**
 * What the destination signs when a person acknowledges. `contentDigest` is `ackContentDigest` of
 * the notification the person was shown, so an ack for one text cannot vouch for another.
 */
export interface WebhookAck {
  readonly notificationId: string;
  readonly contentDigest: string;
  readonly accepted: boolean;
  readonly delivered: boolean;
  readonly humanAcknowledged: boolean;
  readonly ackedAt: string;
  readonly signature: string;
}

const MIN_SECRET_LENGTH = 16;
const ACK_CLOCK_SKEW_MS = 5 * 60 * 1000;

const hmacHex = (secret: string, payload: string) =>
  crypto.createHmac("sha256", secret).update(payload).digest("hex");

const equalConstantTime = (left: string, right: string) => {
  const a = Buffer.from(left, "utf8");
  const b = Buffer.from(right, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/** Key order must not matter, so the whole notification (kind, severity, detail and all) is hashed canonically. */
const canonical = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonical).join(",")}]`
    : typeof value === "object" && value !== null
      ? `{${Object.entries(value)
          .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([key, inner]) => `${JSON.stringify(key)}:${canonical(inner)}`)
          .join(",")}}`
      : JSON.stringify(value);

export const ackContentDigest = (notification: BillingNotification) =>
  crypto.createHash("sha256").update(canonical(notification)).digest("hex");

/** The exact bytes the destination signs. Fixed key order, so the signature does not depend on the sender's JSON. */
export const ackSigningPayload = (ack: Omit<WebhookAck, "signature">) =>
  JSON.stringify({
    notificationId: ack.notificationId,
    contentDigest: ack.contentDigest,
    accepted: ack.accepted,
    delivered: ack.delivered,
    humanAcknowledged: ack.humanAcknowledged,
    ackedAt: ack.ackedAt,
  });

const parseEndpoint = (endpoint: string) => {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error("endpoint_invalid");
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    throw new Error("endpoint_must_be_https_without_credentials");
  }
  return url.href;
};

/**
 * Contract model of a signed webhook + receipt flow. It performs no network I/O: `deliver` records
 * that the destination accepted a notification, which is not delivery and never counts as a human
 * receipt. Only a signed ack that says accepted, delivered and human-acknowledged, for this exact
 * notification text, makes `verify` return true. Disabled by default.
 */
export const makeSignedWebhookChannel = (input: {
  readonly secret: string;
  readonly endpoint: string;
  /** Fixed at construction: there is deliberately no way to switch a channel on at runtime. */
  readonly enabled?: boolean;
  readonly now?: () => Date;
  /** How old, or how far ahead of the clock, an ack may be. Default 24 hours. */
  readonly maxAckSkewMs?: number;
}) => {
  if (input.secret.length < MIN_SECRET_LENGTH) throw new Error("secret_too_short");
  const endpoint = parseEndpoint(input.endpoint);
  const now = input.now ?? (() => new Date());
  const sent = new Map<string, { notification: BillingNotification; receipt: DeliveryReceipt }>();
  const acknowledged = new Set<string>();
  const enabled = input.enabled === true;
  const maxAckSkewMs = input.maxAckSkewMs ?? 24 * 60 * 60 * 1000;
  const receiptIdFor = (notification: BillingNotification) =>
    `acc_${hmacHex(input.secret, `receipt|${ackContentDigest(notification)}`).slice(0, 32)}`;
  const channel = {
    name: "signed-webhook",
    assurance: "human_receipt" as const,
    /** A contract model with no transport: it must not be wired as a production channel. */
    simulated: true as const,
    sent,
    endpoint,
    /** Idempotent on `notification.id`: a repeat never resets an acknowledged delivery. */
    deliver: async (notification: BillingNotification): Promise<DeliveryReceipt> => {
      if (!enabled) throw new Error("transport_disabled");
      const existing = sent.get(notification.id);
      if (existing !== undefined) {
        if (ackContentDigest(existing.notification) !== ackContentDigest(notification)) {
          throw new Error("notification_id_reused_with_different_content");
        }
        return existing.receipt;
      }
      const receipt: DeliveryReceipt = {
        channel: "signed-webhook",
        receiptId: receiptIdFor(notification),
        deliveredAt: now().toISOString(),
      };
      sent.set(notification.id, { notification, receipt });
      return receipt;
    },
    verify: async (notification: BillingNotification, receipt: DeliveryReceipt) => {
      const entry = sent.get(notification.id);
      return (
        entry !== undefined &&
        acknowledged.has(notification.id) &&
        receipt.channel === "signed-webhook" &&
        equalConstantTime(receipt.receiptId, entry.receipt.receiptId) &&
        ackContentDigest(entry.notification) === ackContentDigest(notification)
      );
    },
    verifyAck: (ack: WebhookAck) => {
      const entry = sent.get(ack.notificationId);
      if (entry === undefined) return { ok: false as const, reason: "unknown_notification" };
      if (typeof ack.signature !== "string" || typeof ack.contentDigest !== "string") {
        return { ok: false as const, reason: "bad_signature" };
      }
      if (!equalConstantTime(hmacHex(input.secret, ackSigningPayload(ack)), ack.signature)) {
        return { ok: false as const, reason: "bad_signature" };
      }
      if (!equalConstantTime(ack.contentDigest, ackContentDigest(entry.notification))) {
        return { ok: false as const, reason: "content_mismatch" };
      }
      const ackedAt = Date.parse(ack.ackedAt);
      if (Number.isNaN(ackedAt) || Math.abs(now().getTime() - ackedAt) > maxAckSkewMs) {
        return { ok: false as const, reason: "ack_not_fresh" };
      }
      if (ackedAt < Date.parse(entry.receipt.deliveredAt) - ACK_CLOCK_SKEW_MS) {
        return { ok: false as const, reason: "ack_before_delivery" };
      }
      if (ack.accepted !== true) return { ok: false as const, reason: "transport_rejected" };
      if (ack.delivered !== true) return { ok: false as const, reason: "not_delivered" };
      if (ack.humanAcknowledged !== true) {
        return { ok: false as const, reason: "not_human_acknowledged" };
      }
      acknowledged.add(ack.notificationId);
      return { ok: true as const };
    },
  } satisfies NotificationChannel & Record<string, unknown>;
  return channel;
};
