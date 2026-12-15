-- Fix: approved chat refunds failed with "permission denied for table bookings".
--
-- record_chat_refund ran with the caller's rights (service_role), and this
-- project grants service_role no privileges on these hand-made tables. Instead
-- of giving the server key broad table access, the function now runs with its
-- owner's rights (SECURITY DEFINER), with an empty search_path and every name
-- schema-qualified. It still does all its own checks (row lock, owner email,
-- unchanged amount_already_refunded, $500 cap, total_paid), and only
-- service_role may execute it; anon and authenticated still cannot.

alter function public.record_chat_refund(text, text, numeric, numeric, text, numeric) security definer;
alter function public.record_chat_refund(text, text, numeric, numeric, text, numeric) set search_path = '';

revoke all on function public.record_chat_refund(text, text, numeric, numeric, text, numeric) from public, anon, authenticated;
grant execute on function public.record_chat_refund(text, text, numeric, numeric, text, numeric) to service_role;
