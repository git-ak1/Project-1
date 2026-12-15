import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import ChatClient, { type BookingOption } from "./chat-client";

// Help chat. Only the signed-in guest's own bookings are listed (RLS).
export default async function ChatPage() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const columns = "booking_id, listing_title, check_in, cancellation_policy, total_paid";
  const [a, b] = await Promise.all([
    supabase.from("bookings").select(columns),
    supabase.from("airbnb_final_eval_bookings_nov_2026").select(columns),
  ]);
  // Upcoming = check-in (00:00 UTC, as the refund policy counts it) is still ahead.
  // Upcoming bookings come first (soonest first); past stays follow (latest first).
  const now = Date.now();
  const bookings: BookingOption[] = [...(a.data ?? []), ...(b.data ?? [])]
    .map((r) => ({
      ...r,
      total_paid: String(r.total_paid),
      upcoming: Date.parse(`${r.check_in}T00:00:00Z`) > now,
    }))
    .sort((x, y) =>
      x.upcoming !== y.upcoming
        ? x.upcoming ? -1 : 1
        : x.upcoming
          ? x.check_in.localeCompare(y.check_in)
          : y.check_in.localeCompare(x.check_in),
    );

  return <ChatClient email={user.email ?? ""} bookings={bookings} />;
}
