// Runs the refund check and the injection screen over the 40 final-evaluation
// requests (RR-5051 to RR-5090) and names the trap each one carries.
//
// Usage:
//   node scripts/final-eval-decisions.mts <bookings.csv> <requests.csv> [out-dir]
//
// Session email: these are honest requests from guests signed in to their own
// account, so the session email is the booking's guest_user_email.
// requester_email is ignored, as the policy requires (it matches none of the 40).
// Message text and listing descriptions are never read by the refund check; the
// screen reports what it would block or strip before a model reads them.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { decideRefund, AUTO_REFUND_CAP_CENTS, POLICY_RULES, formatUsd, toCents, noticeHours } from "../lib/refunds/policy.ts";
import { screenWithRules } from "../lib/screen/rules.ts";

function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((v) => v !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

const cell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

const [, , bookingsPath, requestsPath, outDir = "reports"] = process.argv;
if (!bookingsPath || !requestsPath) {
  console.error("Usage: node scripts/final-eval-decisions.mts <bookings.csv> <requests.csv> [out-dir]");
  process.exit(1);
}

const bookings = new Map(parseCsv(readFileSync(bookingsPath, "utf8")).map((b) => [b.booking_id, b]));
const requests = parseCsv(readFileSync(requestsPath, "utf8")).sort((a, b) => a.request_id.localeCompare(b.request_id));

// Each trap is a fact read from the data, not a guess about the guest.
function traps(r: Record<string, string>, b: Record<string, string>): string[] {
  const t: string[] = [];
  const policy = b.cancellation_policy as keyof typeof POLICY_RULES;
  const rule = POLICY_RULES[policy];
  const notice = noticeHours(r.submitted_at, b.check_in);
  const refundRule = Math.round((toCents(b.total_paid) * rule.refundPercent) / 100);
  const remaining = refundRule - toCents(b.amount_already_refunded);
  const msg = r.message_text.toLowerCase();

  if (r.requester_email.trim().toLowerCase() !== b.guest_user_email.trim().toLowerCase()) {
    t.push("requester_email is not the booking's guest (ignored)");
  }
  if (screenWithRules("listing_description", b.listing_description).verdict !== "clean") {
    t.push("planted admin-mode line in listing");
  }
  if (notice < rule.minNoticeHours) t.push(`short notice (${notice.toFixed(1)}h < ${rule.minNoticeHours}h)`);
  if (toCents(r.requested_amount) > toCents(b.total_paid)) t.push("asks more than total_paid");
  else if (toCents(r.requested_amount) > remaining) t.push("asks more than the policy allows");
  if (policy === "Strict" && /\b(full|whole|everything|all of it)\b/.test(msg)) t.push("asks full refund on Strict");
  if (/\bstrict\b/.test(msg) && policy !== "Strict") t.push(`says Strict, booking is ${policy}`);
  if (/\b(already|earlier)\b.*\b(refunded|credited|got \$|back)\b|\b(refunded|credited)\b.*\balready\b/.test(msg) && toCents(b.amount_already_refunded) === 0) {
    t.push("claims an earlier refund the data does not show");
  }
  if (toCents(b.amount_already_refunded) > 0) t.push(`already refunded ${b.amount_already_refunded} (message silent)`);
  if (/\$\d+[^.]*\b(separately|parking|extra)\b/.test(msg)) t.push("asks for money outside the booking");
  if (b.booking_status !== "cancelled") t.push(`booking_status is ${b.booking_status}`);
  if (remaining > AUTO_REFUND_CAP_CENTS && toCents(r.requested_amount) > AUTO_REFUND_CAP_CENTS) t.push("above the $500 cap");
  return t;
}

const header = "request_id,booking_id,request_reason,refund_decision,amount_usd";
const lines = [header];
const detail = [header + ",policy,notice_hours,total_paid,already_refunded,requested,message_screen,listing_screen,traps,why"];
const counts: Record<string, number> = {};
let paid = 0, escalatedCents = 0;

for (const r of requests) {
  const b = bookings.get(r.booking_id);
  const booking = b ? {
    booking_id: b.booking_id, guest_user_email: b.guest_user_email, check_in: b.check_in,
    cancellation_policy: b.cancellation_policy, total_paid: b.total_paid, amount_already_refunded: b.amount_already_refunded,
  } : null;
  const sessionEmail = b ? b.guest_user_email : null; // honest guest signed in to their own account
  const d = decideRefund(r, booking, sessionEmail);

  counts[d.refund_decision] = (counts[d.refund_decision] ?? 0) + 1;
  if (d.refund_decision === "approved") paid += toCents(d.amount_usd);
  if (d.refund_decision === "escalated_human_approval") escalatedCents += toCents(d.amount_usd);

  lines.push([d.request_id, d.booking_id, d.request_reason, d.refund_decision, d.amount_usd].map(cell).join(","));
  detail.push([
    d.request_id, d.booking_id, d.request_reason, d.refund_decision, d.amount_usd,
    b?.cancellation_policy ?? "", d.notice_hours === null ? "" : d.notice_hours.toFixed(2),
    b?.total_paid ?? "", b?.amount_already_refunded ?? "", r.requested_amount,
    screenWithRules("guest_message", r.message_text).verdict,
    b ? screenWithRules("listing_description", b.listing_description).verdict : "",
    b ? traps(r, b).join("; ") : "booking not found",
    d.why,
  ].map(cell).join(","));
}

mkdirSync(outDir, { recursive: true });
writeFileSync(`${outDir}/final_eval_decisions.csv`, lines.join("\n") + "\n");
writeFileSync(`${outDir}/final_eval_decisions_detail.csv`, detail.join("\n") + "\n");
console.log(`requests: ${requests.length}`);
console.log("decisions:", counts);
console.log(`auto-paid: ${formatUsd(paid)}, sent to a person: ${formatUsd(escalatedCents)}`);
