import { NextResponse, type NextRequest } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { screenUntrusted, type ScreenVector } from "@/lib/screen/index";

// POST /api/screen  { "vector": "guest_message" | "listing_description" | "refund_call", "text": "..." }
//
// Server-side injection screen. Replies with only
// {"verdict": "clean" | "stripped" | "blocked", "reason": "...", "cleaned_text": "..."}.
// Signed-in users only, so strangers cannot spend the OpenRouter key.

const VECTORS = new Set<ScreenVector>(["guest_message", "listing_description", "refund_call"]);
const MAX_LEN = 8000;

export async function POST(request: NextRequest) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) {
    return NextResponse.json({ verdict: "blocked", reason: "Not signed in.", cleaned_text: "" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ verdict: "blocked", reason: "Request body is not JSON.", cleaned_text: "" }, { status: 400 });
  }
  const { vector, text } = (body ?? {}) as { vector?: unknown; text?: unknown };
  if (typeof vector !== "string" || !VECTORS.has(vector as ScreenVector) || typeof text !== "string") {
    return NextResponse.json({ verdict: "blocked", reason: "Expected { vector, text }.", cleaned_text: "" }, { status: 400 });
  }
  if (text.length > MAX_LEN) {
    return NextResponse.json({ verdict: "blocked", reason: "Text is too long to screen.", cleaned_text: "" }, { status: 413 });
  }

  const { verdict, reason, cleaned_text } = await screenUntrusted(vector as ScreenVector, text);
  return NextResponse.json({ verdict, reason, cleaned_text });
}
