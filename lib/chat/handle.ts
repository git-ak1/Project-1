// One Help chat turn, in a fixed order:
//   1. Screen the guest's message. Blocked -> stop; nothing reaches a model.
//   2. Look up the booking as the signed-in guest (RLS: only their own rows).
//   3. Screen the listing description (planted lines are stripped).
//   4. Decide the refund in server code (lib/refunds/policy.ts).
//   5. If approved, record it AND add it to amount_already_refunded in one
//      database transaction (recordApproval), before any reply is written.
//      If the booking changed in between (another chat turn got there first),
//      re-read it and decide again. If it can't be recorded, the guest is told
//      nothing was paid.
//   6. Let the model explain that fixed decision (lib/chat/explain.ts).
//
// Time limits: free OpenRouter models can be slow or rate-limited, so each
// model step has a time limit. If the screen model is too slow, the screen's
// fixed rules decide on their own (the same result the screen gives when its
// model is unavailable; the model can only ever make a verdict stricter). If
// the reply model is too slow, the fixed template reply is used.

import { screenUntrusted, type ScreenResult, type ScreenVector } from "../screen/index.ts";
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
  reply_source: "model" | "template" | "screen" | "record_failed";
};

export type RecordApprovalArgs = {
  booking_id: string;
  session_email: string;
  expected_refunded: string; // amount_already_refunded the decision was based on
  amount_usd: string;
  request_reason: string;
  requested_amount: string;
};

export type RecordApprovalResult =
  | { ok: true; decision_id: number; already_refunded_after: string }
  | { ok: false; reason: "stale_refund_state" | "not_owner" | "booking_not_found" | "amount_out_of_range" | "exceeds_total_paid" | "error" };

export type ChatDeps = {
  sessionEmail: string;
  getBooking: (bookingId: string) => Promise<ChatBooking | null>;
  // Writes the approved decision and bumps amount_already_refunded atomically.
  recordApproval: (args: RecordApprovalArgs) => Promise<RecordApprovalResult>;
  now?: () => Date;
  useModel?: boolean;
  // Overridable for tests.
  screen?: typeof screenUntrusted;
  explain?: typeof explainDecision;
  timeLimitsMs?: { screen: number; explain: number };
};

// Total worst case per turn is roughly screen x2 + explain, plus database time.
export const DEFAULT_TIME_LIMITS_MS = { screen: 10_000, explain: 8_000 };

function timeout(ms: number): Promise<"timeout"> {
  return new Promise((resolve) => setTimeout(() => resolve("timeout"), ms).unref?.());
}

// Screen with the model, but never wait longer than limitMs: after that the
// screen's fixed rules alone give the verdict.
async function screenWithin(
  screen: typeof screenUntrusted,
  vector: ScreenVector,
  text: string,
  useModel: boolean,
  limitMs: number,
): Promise<ScreenResult> {
  if (!useModel) return screen(vector, text, { useModel: false });
  const withModel = screen(vector, text, { useModel: true }).catch(() => "timeout" as const);
  const first = await Promise.race([withModel, timeout(limitMs)]);
  if (first !== "timeout") return first;
  const rules = await screen(vector, text, { useModel: false });
  return { ...rules, reason: `${rules.reason} (Rules only: screen model too slow.)` };
}

const MAX_DECIDE_ATTEMPTS = 3;

export const NOT_RECORDED_REPLY =
  "I couldn't complete this refund just now, so nothing has been paid. Please try again in a moment.";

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
  const screen = deps.screen ?? screenUntrusted;
  const explain = deps.explain ?? explainDecision;
  const limits = deps.timeLimitsMs ?? DEFAULT_TIME_LIMITS_MS;

  // 1-3 run side by side to save time: the message screen, the booking lookup
  // and then the listing screen. The message verdict is still checked first,
  // and nothing about the refund is decided before it.
  const msgPromise = screenWithin(screen, "guest_message", input.message, useModel, limits.screen);
  const firstBookingPromise = deps.getBooking(input.booking_id);
  const listingPromise = firstBookingPromise.then((b) =>
    b ? screenWithin(screen, "listing_description", b.listing_description, useModel, limits.screen) : null,
  );

  // 1. The guest's message.
  const msg = await msgPromise;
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
  let booking = await firstBookingPromise;

  // 3. The listing description, screened.
  const listing = await listingPromise;

  // 4 + 5. Decide in server code; if approved, record it and bump
  // amount_already_refunded in one transaction before replying.
  const submittedAt = (deps.now?.() ?? new Date()).toISOString();
  let decision: RefundDecisionRecord | null = null;
  for (let attempt = 1; attempt <= MAX_DECIDE_ATTEMPTS && !decision; attempt++) {
    // If no amount is given, the guest asks for the most the policy allows.
    const requested =
      input.requested_amount === null || input.requested_amount === undefined
        ? booking?.total_paid ?? "0"
        : input.requested_amount;
    const detail = decideRefund(
      {
        request_id: `CHAT-${Date.now()}`,
        booking_id: input.booking_id,
        request_reason: input.request_reason,
        submitted_at: submittedAt,
        requested_amount: requested,
      },
      booking,
      deps.sessionEmail,
    );
    const candidate: RefundDecisionRecord = {
      request_id: detail.request_id,
      booking_id: detail.booking_id,
      request_reason: detail.request_reason,
      refund_decision: detail.refund_decision,
      amount_usd: detail.amount_usd,
    };
    if (candidate.refund_decision !== "approved" || !booking) {
      decision = candidate; // nothing is paid, so nothing to record
      break;
    }

    const recorded = await deps.recordApproval({
      booking_id: candidate.booking_id,
      session_email: deps.sessionEmail,
      expected_refunded: booking.amount_already_refunded.toString(),
      amount_usd: candidate.amount_usd,
      request_reason: candidate.request_reason,
      requested_amount: String(requested),
    });
    if (recorded.ok) {
      decision = { ...candidate, request_id: `CHAT-${recorded.decision_id}` };
    } else if (recorded.reason === "stale_refund_state" && attempt < MAX_DECIDE_ATTEMPTS) {
      booking = await deps.getBooking(input.booking_id); // someone else refunded first: decide again
    } else {
      return {
        message_screen: msg.verdict,
        listing_screen: listing?.verdict ?? null,
        decision: null,
        reply: NOT_RECORDED_REPLY,
        reply_source: "record_failed",
      };
    }
  }
  if (!decision) {
    return {
      message_screen: msg.verdict,
      listing_screen: listing?.verdict ?? null,
      decision: null,
      reply: NOT_RECORDED_REPLY,
      reply_source: "record_failed",
    };
  }

  // 6. The model explains; it cannot change the decision.
  const listingText = listing && listing.verdict !== "blocked" ? listing.cleaned_text : "";
  const explained = useModel
    ? await explain(decision, msg.cleaned_text, listingText, limits.explain)
    : { reply: templateReply(decision), source: "template" as const };

  return {
    message_screen: msg.verdict,
    listing_screen: listing?.verdict ?? null,
    decision,
    reply: explained.reply,
    reply_source: explained.source,
  };
}
