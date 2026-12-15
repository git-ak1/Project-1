import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { handleChatTurn, validateChatInput, type ChatBooking } from "@/lib/chat/handle";
import { recordApprovalInSupabase } from "@/lib/chat/record";

// POST /api/chat  { booking_id, message, request_reason, requested_amount? }
// One Help chat turn for the signed-in guest. An approved refund is recorded
// and added to amount_already_refunded before the reply is sent.

// Model steps are time-limited in lib/chat/handle.ts (about 30s worst case);
// this is only an outer safety net.
export const maxDuration = 60;

const BOOKING_COLUMNS =
  "booking_id, guest_user_email, check_in, cancellation_policy, total_paid, amount_already_refunded, listing_description";
const BOOKING_TABLES = ["bookings", "airbnb_final_eval_bookings_nov_2026"] as const;

export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user?.email) {
    return NextResponse.json({ error: "Please sign in." }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Request body is not JSON." }, { status: 400 });
  }
  const input = validateChatInput(body);
  if (typeof input === "string") {
    return NextResponse.json({ error: input }, { status: 400 });
  }

  // Row Level Security returns only bookings whose guest_user_email is the
  // signed-in email, so another guest's booking comes back as null.
  const getBooking = async (bookingId: string): Promise<ChatBooking | null> => {
    for (const table of BOOKING_TABLES) {
      const { data } = await supabase.from(table).select(BOOKING_COLUMNS).eq("booking_id", bookingId).maybeSingle();
      if (data) {
        return {
          ...data,
          total_paid: String(data.total_paid),
          amount_already_refunded: String(data.amount_already_refunded),
        };
      }
    }
    return null;
  };

  const result = await handleChatTurn(input, {
    sessionEmail: user.email,
    getBooking,
    recordApproval: recordApprovalInSupabase,
  });
  return NextResponse.json(result);
}
