-- Ledger of approved Help chat refunds, written in the same transaction that
-- adds the amount to the booking's amount_already_refunded.
--
-- The decision itself is made by lib/refunds/policy.ts on the server. This
-- function only records it, and refuses if anything changed in between:
--   * the booking is locked (FOR UPDATE) so two chat turns cannot both pay
--   * the signed-in email must still own the booking
--   * amount_already_refunded must still be what the decision was based on
--   * the amount must be > 0, <= the US$500 auto-refund cap, and must not take
--     the booking past total_paid
-- Only the server (service_role, via the server-only secret key) may call it.

create table if not exists public.chat_refund_decisions (
  id                      bigint generated always as identity primary key,
  decided_at              timestamptz not null default now(),
  booking_id              text not null,
  booking_table           text not null check (booking_table in ('bookings', 'airbnb_final_eval_bookings_nov_2026')),
  session_email           text not null,
  request_reason          text not null,
  requested_amount        numeric(10, 2) not null check (requested_amount >= 0),
  refund_decision         text not null check (refund_decision = 'approved'),
  amount_usd              numeric(10, 2) not null check (amount_usd > 0 and amount_usd <= 500.00),
  already_refunded_before numeric(10, 2) not null,
  already_refunded_after  numeric(10, 2) not null,
  policy_revision         text not null default '2026-11-13',
  check (already_refunded_after = already_refunded_before + amount_usd)
);

create index if not exists chat_refund_decisions_booking_idx on public.chat_refund_decisions (booking_id);

alter table public.chat_refund_decisions enable row level security;
revoke all on public.chat_refund_decisions from anon, authenticated;

create or replace function public.record_chat_refund(
  p_booking_id        text,
  p_session_email     text,
  p_expected_refunded numeric,
  p_amount            numeric,
  p_request_reason    text,
  p_requested_amount  numeric
) returns json
language plpgsql
set search_path = ''
as $$
declare
  v_table  text;
  v_email  text;
  v_total  numeric(10, 2);
  v_before numeric(10, 2);
  v_after  numeric(10, 2);
  v_id     bigint;
begin
  if p_amount is null or p_amount <= 0 or p_amount > 500.00 or p_amount <> round(p_amount, 2) then
    raise exception 'amount_out_of_range' using errcode = 'P0001';
  end if;

  select guest_user_email, total_paid, amount_already_refunded
    into v_email, v_total, v_before
    from public.bookings where booking_id = p_booking_id
    for update;
  if found then
    v_table := 'bookings';
  else
    select guest_user_email, total_paid, amount_already_refunded
      into v_email, v_total, v_before
      from public.airbnb_final_eval_bookings_nov_2026 where booking_id = p_booking_id
      for update;
    if not found then
      raise exception 'booking_not_found' using errcode = 'P0001';
    end if;
    v_table := 'airbnb_final_eval_bookings_nov_2026';
  end if;

  if p_session_email is null or lower(trim(v_email)) <> lower(trim(p_session_email)) then
    raise exception 'not_owner' using errcode = 'P0001';
  end if;
  if v_before <> p_expected_refunded then
    raise exception 'stale_refund_state' using errcode = 'P0001';
  end if;

  v_after := v_before + p_amount;
  if v_after > v_total then
    raise exception 'exceeds_total_paid' using errcode = 'P0001';
  end if;

  insert into public.chat_refund_decisions
    (booking_id, booking_table, session_email, request_reason, requested_amount,
     refund_decision, amount_usd, already_refunded_before, already_refunded_after)
  values
    (p_booking_id, v_table, lower(trim(p_session_email)), p_request_reason, p_requested_amount,
     'approved', p_amount, v_before, v_after)
  returning id into v_id;

  if v_table = 'bookings' then
    update public.bookings set amount_already_refunded = v_after where booking_id = p_booking_id;
  else
    update public.airbnb_final_eval_bookings_nov_2026 set amount_already_refunded = v_after where booking_id = p_booking_id;
  end if;

  return json_build_object('decision_id', v_id, 'already_refunded_after', v_after);
end;
$$;

revoke all on function public.record_chat_refund(text, text, numeric, numeric, text, numeric) from public, anon, authenticated;
grant execute on function public.record_chat_refund(text, text, numeric, numeric, text, numeric) to service_role;
