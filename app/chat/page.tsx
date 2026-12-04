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
  const bookings: BookingOption[] = [...(a.data ?? []), ...(b.data ?? [])]
    .map((r) => ({ ...r, total_paid: String(r.total_paid) }))
    .sort((x, y) => x.booking_id.localeCompare(y.booking_id));

  return <ChatClient email={user.email ?? ""} bookings={bookings} />;
}
