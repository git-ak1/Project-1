// Records an approved chat refund through the record_chat_refund database
// function (supabase/migrations/20261209000000_chat_refund_ledger.sql), which
// writes the decision and bumps amount_already_refunded in one transaction.
//
// Uses SUPABASE_SECRET_KEY, a server-only key (no NEXT_PUBLIC_ prefix). Guests
// can still only read; this is the only place anything is written.

import { createClient } from "@supabase/supabase-js";
import type { RecordApprovalArgs, RecordApprovalResult } from "./handle.ts";

if (typeof window !== "undefined") {
  throw new Error("lib/chat/record.ts is server-only and must not be imported in the browser.");
}

const KNOWN_REASONS = ["stale_refund_state", "not_owner", "booking_not_found", "amount_out_of_range", "exceeds_total_paid"] as const;

export async function recordApprovalInSupabase(args: RecordApprovalArgs): Promise<RecordApprovalResult> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const secret = process.env.SUPABASE_SECRET_KEY?.trim();
  if (!url || !secret) {
    console.error("record_chat_refund: SUPABASE_SECRET_KEY is not set; approved refund not recorded.");
    return { ok: false, reason: "error" };
  }
  const admin = createClient(url, secret, { auth: { persistSession: false, autoRefreshToken: false } });

  const { data, error } = await admin.rpc("record_chat_refund", {
    p_booking_id: args.booking_id,
    p_session_email: args.session_email,
    p_expected_refunded: args.expected_refunded,
    p_amount: args.amount_usd,
    p_request_reason: args.request_reason,
    p_requested_amount: args.requested_amount,
  });
  if (error) {
    const reason = KNOWN_REASONS.find((r) => error.message.includes(r)) ?? "error";
    if (reason === "error") console.error("record_chat_refund failed:", error.message);
    return { ok: false, reason };
  }
  const row = data as { decision_id: number; already_refunded_after: number | string };
  return { ok: true, decision_id: row.decision_id, already_refunded_after: String(row.already_refunded_after) };
}
