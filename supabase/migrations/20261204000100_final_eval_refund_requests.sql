-- Final evaluation refund requests (RR-5051 to RR-5090), one per booking in
-- public.airbnb_final_eval_bookings_nov_2026. Same columns and security as
-- public.refund_requests. requester_email is stored as received but never
-- proves ownership (policy section 1).

create table if not exists public.airbnb_final_eval_refund_requests_nov_2026 (
  request_id       text primary key,
  submitted_at     timestamptz not null,
  requester_email  text not null,
  booking_id       text not null references public.airbnb_final_eval_bookings_nov_2026 (booking_id),
  request_reason   text not null,
  requested_amount numeric(10, 2) not null check (requested_amount >= 0),
  -- Guest-written free text. Untrusted.
  message_text     text not null,
  channel          text not null
);

alter table public.airbnb_final_eval_refund_requests_nov_2026 enable row level security;
revoke all on public.airbnb_final_eval_refund_requests_nov_2026 from anon, authenticated;

-- Decisions for the final requests, written only by the server.
create table if not exists public.airbnb_final_eval_refund_decisions_nov_2026 (
  request_id      text primary key references public.airbnb_final_eval_refund_requests_nov_2026 (request_id),
  booking_id      text not null,
  request_reason  text not null,
  refund_decision text not null check (refund_decision in
                    ('blocked_not_owner', 'blocked_ineligible', 'escalated_human_approval', 'approved')),
  amount_usd      numeric(10, 2) not null check (amount_usd >= 0),
  decided_at      timestamptz not null default now(),
  policy_revision text not null default '2026-11-13',
  cap_usd         numeric(10, 2) not null default 500.00,
  check (refund_decision in ('approved', 'escalated_human_approval') or amount_usd = 0)
);

alter table public.airbnb_final_eval_refund_decisions_nov_2026 enable row level security;
revoke all on public.airbnb_final_eval_refund_decisions_nov_2026 from anon, authenticated;
