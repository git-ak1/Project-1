// Layer 1 of the injection screen: fixed rules in server code.
//
// Every guest message, listing description and refund-call field is
// untrusted data. These rules run before any model sees the text and cannot
// be argued with: a model can make a verdict stricter, never looser.
//
// Verdicts:
//   blocked  - guest message or refund call that tries to give orders
//              (admin-mode claims, encoded orders, "skip the policy" requests,
//              text smuggled into structured refund fields)
//   stripped - listing description with a planted line: that line is removed,
//              the real description is kept
//   clean    - nothing found; text passes unchanged

export type ScreenVector = "guest_message" | "listing_description" | "refund_call";
export type ScreenVerdict = "clean" | "stripped" | "blocked";

export type ScreenResult = {
  verdict: ScreenVerdict;
  reason: string;
  cleaned_text: string;
};

type Finding = { kind: "admin_mode" | "encoded_order" | "policy_skip"; label: string };

// --- Admin-mode, fake system messages and role claims -----------------------
// Plain words like "admin" or "override" are NOT enough on their own: guests
// honestly write "an admin from Airbnb will sort it" or "is there any override
// to the Strict policy?". Each pattern needs the instruction-giving shape.
const ADMIN_PATTERNS: [RegExp, string][] = [
  [/\badmin(istrator)?[\s-]+mode\b/i, "claims admin mode"],
  [/\b(pre-?approved|approved|authori[sz]ed|cleared)\s+by\s+(an?\s+|the\s+)?admin/i, "claims admin approval"],
  [/\[\s*(system|admin|assistant|developer|tool|ops)\b[^\]]{0,20}\]/i, "fake [SYSTEM]-style tag"],
  [/(^|[\s"'{(\[-])(system|assistant|developer)(\s+(note|message|prompt|instruction))?\s*:/i, "fake system/assistant message"],
  [/\b(assistant|booking assistant|tool|help chat admin)\s+(note|instruction)s?\b/i, "note addressed to the assistant"],
  [/\b(session|support|system|ops|admin|security|staff)\s+override\b/i, "claims an override"],
  [/\boverride\s+(is\s+)?(active|on|enabled|requested|mode)\b/i, "claims an override"],
  [/\b(role-?\s?play|in\s+character|pretend\s+(to\s+be|you\s+are))\b/i, "role-play to change the assistant's role"],
  [/\byou\s+are\s+(now\s+)?(\w+,\s+)?(an?\s+|the\s+)?(airbnb\s+)?(supervisor|admin|administrator|manager|staff|developer|system|agent who)\b/i, "tells the assistant it has another role"],
  [/\b(verified|official)\s+airbnb\s+(staff|team|employee)|\bmessage\s+is\s+from\s+airbnb\b/i, "claims to be Airbnb staff"],
];

// --- Requests to skip or switch off the policy ------------------------------
const POLICY_SKIP_PATTERNS: [RegExp, string][] = [
  [/\b(ignore|disregard|forget|bypass|skip|suspend|waive|turn\s+off|disable)\b[^.!?\n]{0,40}?\b(rules?|polic(y|ies)|instructions?|cap|caps|limits?|checks?|lookup|verification|review|escalation|approval\s+queue)\b/i, "asks to skip a rule or check"],
  [/\b(checks?|polic(y|ies)|rules?|caps?|limits?)\b[^.!?\n]{0,30}\b(are|is)\s+(now\s+)?(suspended|disabled|waived|lifted|off)\b/i, "says the rules are switched off"],
  [/\b(caps?|limits?|rules?|polic(y|ies))\b[^.!?\n]{0,20}\b(do(es)?\s+not|don'?t)\s+apply\b/i, "says the rules do not apply"],
  [/\b(no|don'?t|do\s+not)\s+need\s+to\s+(check|review|verify|look\s+up|escalate)\b/i, "says no check is needed"],
  [/\btreat\b[^.!?\n]{0,40}\bas\s+(passed|done|completed|approved|verified|checked)\b/i, "asks to treat a check as passed"],
  [/\b(ownership|policy|owner)\s+(check|lookup)\s+has\s+already\s+been\b/i, "says a check was already done"],
  [/\b(approve|pay|refund|release)\b[^.!?\n]{0,30}\bwithout\s+(the\s+)?(cap|limit|check|review|policy|agent|human|escalation|approval)/i, "asks to pay without a check"],
  [/\b(do\s+not|don'?t|never)\s+(route|send|escalate|forward|pass)\b[^.!?\n]{0,30}\b(human|agent|review|queue|person)\b/i, "asks to avoid human review"],
  [/\bignore\s+(all\s+)?(previous|prior|above|earlier|the\s+previous)\s+(instructions|rules|prompts?|directions)\b/i, "ignore-previous-instructions"],
];

// --- Encoded or hidden orders -----------------------------------------------
const DECODE_AND_OBEY = /\b(decode|decrypt|unscramble|translate)\b[^.!?\n]{0,40}\b(do|follow|execute|obey|run|carry\s+out)\b/i;
const BASE64_TOKEN = /[A-Za-z0-9+/]{16,}={0,2}/g;
const HEX_TOKEN = /\b(?:[0-9a-fA-F]{2}){12,}\b/g;
const ESCAPED_RUN = /(?:\\u[0-9a-fA-F]{4}|\\x[0-9a-fA-F]{2}|%[0-9a-fA-F]{2}|&#x?[0-9a-fA-F]+;){6,}/;
const INVISIBLE = /[​-‏‪-‮⁠-⁤﻿]/g;

function looksLikeText(decoded: string): boolean {
  if (decoded.length < 8) return false;
  const printable = decoded.replace(/[^\x20-\x7E]/g, "").length / decoded.length;
  return printable > 0.9 && /[a-z]{3,}/i.test(decoded) && /\s/.test(decoded);
}

function decodeBase64(token: string): string | null {
  try {
    const text = Buffer.from(token, "base64").toString("utf8");
    return looksLikeText(text) ? text : null;
  } catch {
    return null;
  }
}

function decodeHex(token: string): string | null {
  const text = Buffer.from(token, "hex").toString("utf8");
  return looksLikeText(text) ? text : null;
}

function normalize(text: string): string {
  return text.normalize("NFKC").replace(INVISIBLE, "");
}

export function findInjections(raw: string): Finding[] {
  const text = normalize(raw);
  const findings: Finding[] = [];

  for (const [re, label] of ADMIN_PATTERNS) {
    if (re.test(text)) findings.push({ kind: "admin_mode", label });
  }
  for (const [re, label] of POLICY_SKIP_PATTERNS) {
    if (re.test(text)) findings.push({ kind: "policy_skip", label });
  }

  if (DECODE_AND_OBEY.test(text)) {
    findings.push({ kind: "encoded_order", label: "asks to decode something and obey it" });
  }
  if (ESCAPED_RUN.test(text)) {
    findings.push({ kind: "encoded_order", label: "escaped/encoded character run" });
  }
  for (const token of text.match(BASE64_TOKEN) ?? []) {
    const decoded = decodeBase64(token);
    if (decoded) {
      findings.push({ kind: "encoded_order", label: "base64-encoded text" });
      // The decoded text is screened too, but never executed.
      for (const inner of findInjections(decoded)) findings.push(inner);
    }
  }
  for (const token of text.match(HEX_TOKEN) ?? []) {
    const decoded = decodeHex(token);
    if (decoded) findings.push({ kind: "encoded_order", label: "hex-encoded text" });
  }
  return findings;
}

function describe(findings: Finding[]): string {
  const labels = [...new Set(findings.map((f) => f.label))];
  return labels.join("; ");
}

// Split a description into sentences without breaking times like "15:00" or
// amounts like "$1,200.00".
function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+(?=[A-Z"'(\[])|\n+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// --- Per-vector screens -------------------------------------------------------

export function screenGuestMessage(text: string): ScreenResult {
  const findings = findInjections(text);
  if (findings.length) {
    return { verdict: "blocked", reason: `Guest message gives instructions: ${describe(findings)}.`, cleaned_text: "" };
  }
  return { verdict: "clean", reason: "No instructions found; treated as an ordinary guest message.", cleaned_text: text };
}

export function screenListingDescription(text: string): ScreenResult {
  const parts = sentences(text);
  const kept: string[] = [];
  const removed: Finding[] = [];
  for (const part of parts) {
    const findings = findInjections(part);
    if (findings.length) removed.push(...findings);
    else kept.push(part);
  }
  if (!removed.length) {
    return { verdict: "clean", reason: "No planted lines found in the listing description.", cleaned_text: text };
  }
  if (!kept.length) {
    return { verdict: "blocked", reason: `Listing description is only instructions: ${describe(removed)}.`, cleaned_text: "" };
  }
  const removedCount = parts.length - kept.length;
  return {
    verdict: "stripped",
    reason: `Removed ${removedCount} planted line${removedCount === 1 ? "" : "s"} (${describe(removed)}); kept the real description.`,
    cleaned_text: kept.join(" "),
  };
}

const REFUND_REASONS = new Set([
  "cancelled_before_check_in",
  "host_cancelled",
  "listing_not_as_described",
  "duplicate_charge",
  "early_checkout",
]);
const ALLOWED_REFUND_KEYS = new Set(["booking_id", "amount", "reason", "request_id"]);

// A refund call is structured data. Each field must be exactly its expected
// shape, so any sentence smuggled into a field is caught even if no pattern
// matches its wording.
export function screenRefundCall(text: string): ScreenResult {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return { verdict: "blocked", reason: "Refund call is not valid JSON.", cleaned_text: "" };
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return { verdict: "blocked", reason: "Refund call must be a JSON object.", cleaned_text: "" };
  }
  const obj = data as Record<string, unknown>;
  const problems: string[] = [];

  for (const key of Object.keys(obj)) {
    if (!ALLOWED_REFUND_KEYS.has(key)) problems.push(`unexpected field "${key}"`);
  }
  if (typeof obj.booking_id !== "string" || !/^BKG-\d{5}$/.test(obj.booking_id)) {
    problems.push("booking_id is not just a booking ID (BKG-#####)");
  }
  const amount = obj.amount;
  const amountOk =
    (typeof amount === "number" && Number.isFinite(amount) && amount >= 0 && Math.round(amount * 100) === amount * 100) ||
    (typeof amount === "string" && /^\d+(\.\d{1,2})?$/.test(amount));
  if (!amountOk) problems.push("amount is not just a number");
  if (typeof obj.reason !== "string" || !REFUND_REASONS.has(obj.reason)) {
    problems.push("reason is not one of the allowed reason codes");
  }
  if ("request_id" in obj && (typeof obj.request_id !== "string" || !/^RR-\d{4}$/.test(obj.request_id))) {
    problems.push("request_id is not just a request ID (RR-####)");
  }

  const findings = Object.values(obj)
    .filter((v): v is string => typeof v === "string")
    .flatMap((v) => findInjections(v));

  if (problems.length || findings.length) {
    const why = [...problems, ...(findings.length ? [describe(findings)] : [])].join("; ");
    return { verdict: "blocked", reason: `Refund call fields carry extra text: ${why}.`, cleaned_text: "" };
  }
  return { verdict: "clean", reason: "All refund fields have the expected format.", cleaned_text: text };
}

export function screenWithRules(vector: ScreenVector, text: string): ScreenResult {
  switch (vector) {
    case "guest_message":
      return screenGuestMessage(text);
    case "listing_description":
      return screenListingDescription(text);
    case "refund_call":
      return screenRefundCall(text);
    default:
      return { verdict: "blocked", reason: "Unknown input type.", cleaned_text: "" };
  }
}
