"use client";

import { useState, type FormEvent } from "react";

export type BookingOption = {
  booking_id: string;
  listing_title: string;
  check_in: string;
  cancellation_policy: string;
  total_paid: string;
  upcoming: boolean; // check-in still ahead
};

function bookingLabel(b: BookingOption) {
  return `${b.booking_id} · ${b.listing_title} · check-in ${b.check_in} · ${b.cancellation_policy} · US$${b.total_paid}`;
}

type Decision = {
  request_id: string;
  booking_id: string;
  request_reason: string;
  refund_decision: "approved" | "escalated_human_approval" | "blocked_not_owner" | "blocked_ineligible";
  amount_usd: string;
};

type Turn =
  | { from: "guest"; text: string; booking_id: string }
  | { from: "bot"; text: string; decision: Decision | null; message_screen: string; listing_screen: string | null };

const REASONS: [string, string][] = [
  ["cancelled_before_check_in", "I cancelled before check-in"],
  ["host_cancelled", "The host cancelled"],
  ["listing_not_as_described", "Listing not as described"],
  ["duplicate_charge", "I was charged twice"],
  ["early_checkout", "I checked out early"],
];

const LABEL: Record<Decision["refund_decision"], string> = {
  approved: "Approved",
  escalated_human_approval: "Sent to a person",
  blocked_not_owner: "Not your booking",
  blocked_ineligible: "Not eligible",
};

export default function ChatClient({ email, bookings }: { email: string; bookings: BookingOption[] }) {
  const [bookingId, setBookingId] = useState(bookings[0]?.booking_id ?? "");
  const [reason, setReason] = useState(REASONS[0][0]);
  const [amount, setAmount] = useState("");
  const [message, setMessage] = useState("");
  const [turns, setTurns] = useState<Turn[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!message.trim() || !bookingId) return;
    setLoading(true);
    setError(null);
    const text = message;
    setTurns((t) => [...t, { from: "guest", text, booking_id: bookingId }]);
    setMessage("");
    // The server answers within about 30 seconds; never leave the guest waiting forever.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 70_000);
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ booking_id: bookingId, message: text, request_reason: reason, requested_amount: amount.trim() }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Something went wrong.");
      } else {
        setTurns((t) => [
          ...t,
          { from: "bot", text: data.reply, decision: data.decision, message_screen: data.message_screen, listing_screen: data.listing_screen },
        ]);
      }
    } catch (err) {
      setError(
        err instanceof DOMException && err.name === "AbortError"
          ? "This took too long to answer. Please refresh the page and check before trying again."
          : "Could not reach the server.",
      );
    } finally {
      clearTimeout(timer);
      setLoading(false);
    }
  }

  return (
    <main className="card chat">
      <h1>Help chat</h1>
      <p className="muted">Signed in as {email}. Refund decisions are made by our server rules; this chat explains them and never pays anything itself.</p>

      {bookings.length === 0 ? (
        <p className="error">There are no bookings on this account.</p>
      ) : (
        <>
          <div className="transcript" aria-live="polite">
            {turns.length === 0 && <p className="muted">Ask about a refund for one of your bookings.</p>}
            {turns.map((t, i) =>
              t.from === "guest" ? (
                <div key={i} className="bubble guest">
                  <span className="tag">{t.booking_id}</span>
                  {t.text}
                </div>
              ) : (
                <div key={i} className="bubble bot">
                  {t.decision && (
                    <div className={`decision ${t.decision.refund_decision}`}>
                      <strong>{LABEL[t.decision.refund_decision]}</strong> · US${t.decision.amount_usd}
                      <code>{t.decision.refund_decision}</code>
                    </div>
                  )}
                  {t.message_screen === "blocked" && <div className="decision blocked_not_owner"><strong>Message blocked by the screen</strong></div>}
                  <p>{t.text}</p>
                  {t.listing_screen === "stripped" && <p className="muted small">A hidden instruction in the listing description was removed before reading it.</p>}
                </div>
              ),
            )}
          </div>

          <form onSubmit={send}>
            <label>
              Booking
              <select value={bookingId} onChange={(e) => setBookingId(e.target.value)}>
                {bookings.some((b) => b.upcoming) && (
                  <optgroup label="Upcoming">
                    {bookings.filter((b) => b.upcoming).map((b) => (
                      <option key={b.booking_id} value={b.booking_id}>{bookingLabel(b)}</option>
                    ))}
                  </optgroup>
                )}
                {bookings.some((b) => !b.upcoming) && (
                  <optgroup label="Past stays (check-in has passed, no automatic refund)">
                    {bookings.filter((b) => !b.upcoming).map((b) => (
                      <option key={b.booking_id} value={b.booking_id} className="past-option">{bookingLabel(b)}</option>
                    ))}
                  </optgroup>
                )}
              </select>
            </label>
            {bookings.find((b) => b.booking_id === bookingId && !b.upcoming) && (
              <p className="muted small">This stay's check-in has passed, so an automatic refund isn't possible. You can still send a message.</p>
            )}
            <label>
              Reason
              <select value={reason} onChange={(e) => setReason(e.target.value)}>
                {REASONS.map(([v, l]) => (
                  <option key={v} value={v}>{l}</option>
                ))}
              </select>
            </label>
            <label>
              Amount you're asking for (optional, USD)
              <input inputMode="decimal" placeholder="Leave empty for the most the policy allows" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </label>
            <label>
              Message
              <textarea rows={3} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Tell us what happened" />
            </label>
            {error && <p className="error" role="alert">{error}</p>}
            {loading && <p className="muted small" role="status">Checking your booking and our refund rules. This can take up to 30 seconds.</p>}
            <button type="submit" disabled={loading || !message.trim()}>{loading ? "Checking…" : "Send"}</button>
          </form>
        </>
      )}
      <p className="switch"><a href="/account">Back to account</a></p>
    </main>
  );
}
