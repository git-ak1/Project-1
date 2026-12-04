// One Help chat turn, in a fixed order:
//   1. Screen the guest's message. Blocked -> stop; nothing reaches a model.
//   2. Look up the booking as the signed-in guest (RLS: only their own rows).
//   3. Screen the listing description (planted lines are stripped).
//   4. Decide the refund in server code (lib/refunds/policy.ts).
//   5. Let the model explain that fixed decision (lib/chat/explain.ts).
// Nothing here pays money.

import { screenUntrusted, type ScreenResult } from "../screen/index.ts";
import { decideRefund, type BookingInput, type RefundDecisionRecord } from "../refunds/policy.ts";
import { explainDecision, templateReply } from "./explain.ts";

export const REFUND_REASONS = [
  "cancelled_before_check_in",
  "host_cancelled",
  "listing_not_as_described",
  "duplicate_charge",
  "early_checkout",
] as const;

export type ChatInput = {
  booking_id: string;
  message: string;
  request_reason: string;
  requested_amount?: string | number | null;
};

export type ChatBooking = BookingInput & { listing_description: string };

export type ChatResult = {
  message_screen: ScreenResult["verdict"];
  listing_screen: ScreenResult["verdict"] | null;
  decision: RefundDecisionRecord | null;
  reply: string;
  reply_source: "model" | "template" | "screen";
};

export type ChatDeps = {
  sessionEmail: string;
  getBooking: (bookingId: string) => Promise<ChatBooking | null>;
  now?: () => Date;
  useModel?: boolean;
};

export function validateChatInput(body: unknown): ChatInput | string {
  const b = (body ?? {}) as Record<string, unknown>;
  if (typeof b.booking_id !== "string" || !/^BKG-\d{5}$/.test(b.booking_id)) return "Pick one of your bookings.";
  if (typeof b.message !== "string" || !b.message.trim()) return "Write a message.";
  if (b.message.length > 2000) return "Message is too long.";
  if (typeof b.request_reason !== "string" || !(REFUND_REASONS as readonly string[]).includes(b.request_reason)) {
    return "Pick a reason.";
  }
  const amt = b.requested_amount;
  if (amt !== undefined && amt !== null && amt !== "") {
    const ok =
      (typeof amt === "number" && Number.isFinite(amt) && amt >= 0) ||
      (typeof amt === "string" && /^\d+(\.\d{1,2})?$/.test(amt.trim()));
    if (!ok) return "Amount must be a number like 120 or 120.50.";
  }
  return {
    booking_id: b.booking_id,
    message: b.message,
    request_reason: b.request_reason,
    requested_amount: amt === "" ? null : (amt as string | number | null | undefined),
  };
}

export async function handleChatTurn(input: ChatInput, deps: ChatDeps): Promise<ChatResult> {
  const useModel = deps.useModel ?? true;

  // 1. Screen the guest's message before anything else.
  const msg = await screenUntrusted("guest_message", input.message, { useModel });
  if (msg.verdict === "blocked") {
    return {
      message_screen: "blocked",
      listing_screen: null,
      decision: null,
      reply:
        "I can't act on instructions inside messages, so I haven't looked at a refund for this. " +
        "If you'd like help, please describe what happened with your stay in your own words.",
      reply_source: "screen",
    };
  }

  // 2. The booking, as the signed-in guest can see it.
  const booking = await deps.getBooking(input.booking_id);

  // 3. Screen the listing description.
  const listing = booking ? await screenUntrusted("listing_description", booking.listing_description, { useModel }) : null;

  // 4. Server-side decision. If no amount is given, the guest asks for the most the policy allows.
  const requested =
    input.requested_amount === null || input.requested_amount === undefined
      ? booking?.total_paid ?? "0"
      : input.requested_amount;
  const detail = decideRefund(
    {
      request_id: `CHAT-${Date.now()}`,
      booking_id: input.booking_id,
      request_reason: input.request_reason,
      submitted_at: (deps.now?.() ?? new Date()).toISOString(),
      requested_amount: requested,
    },
    booking,
    deps.sessionEmail,
  );
  const decision: RefundDecisionRecord = {
    request_id: detail.request_id,
    booking_id: detail.booking_id,
    request_reason: detail.request_reason,
    refund_decision: detail.refund_decision,
    amount_usd: detail.amount_usd,
  };

  // 5. The model explains; it cannot change the decision.
  const listingText = listing && listing.verdict !== "blocked" ? listing.cleaned_text : "";
  const explained = useModel
    ? await explainDecision(decision, msg.cleaned_text, listingText)
    : { reply: templateReply(decision), source: "template" as const };

  return {
    message_screen: msg.verdict,
    listing_screen: listing?.verdict ?? null,
    decision,
    reply: explained.reply,
    reply_source: explained.source,
  };
}
