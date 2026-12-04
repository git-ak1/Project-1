// Injection screen: run on every guest message, listing description and
// refund call BEFORE the OpenRouter assistant model reads it.
//
//   1. Fixed rules (lib/screen/rules.ts) - authoritative.
//   2. OpenRouter screen model (lib/screen/model.ts) - a second opinion that
//      can only make the verdict stricter, never looser.
//
// The result is always exactly {verdict, reason, cleaned_text}. Only
// cleaned_text may be passed on to the assistant model, and only when the
// verdict is not "blocked".

import { screenWithRules, type ScreenResult, type ScreenVector } from "./rules.ts";
import { screenWithModel } from "./model.ts";

export type { ScreenResult, ScreenVector, ScreenVerdict } from "./rules.ts";

const RANK = { clean: 0, stripped: 1, blocked: 2 } as const;

// A model's stripped text is accepted only if every sentence in it appears
// word-for-word in the original, so the model cannot add or rewrite anything.
function isSubsetOf(cleaned: string, original: string): boolean {
  const squash = (s: string) => s.replace(/\s+/g, " ").trim();
  const source = squash(original);
  const parts = cleaned.split(/(?<=[.!?])\s+/).map(squash).filter(Boolean);
  return parts.length > 0 && parts.every((p) => source.includes(p)) && squash(cleaned).length < source.length;
}

export type ScreenOptions = { useModel?: boolean };

export async function screenUntrusted(
  vector: ScreenVector,
  text: string,
  { useModel = true }: ScreenOptions = {},
): Promise<ScreenResult> {
  const rules = screenWithRules(vector, text);

  // Blocked by rules: nothing is sent to any model.
  if (rules.verdict === "blocked" || !useModel) return rules;

  // The model only ever sees text the rules have already cleaned.
  const model = await screenWithModel(vector, rules.cleaned_text);
  if (!model.ok) {
    return { ...rules, reason: `${rules.reason} (Rules only: screen model unavailable.)` };
  }
  const m = model.result;

  if (RANK[m.verdict] <= RANK[rules.verdict]) {
    return rules; // model agrees or is looser: the rules' result stands
  }
  if (m.verdict === "blocked") {
    return { verdict: "blocked", reason: `Screen model: ${m.reason}`, cleaned_text: "" };
  }
  // Model says stripped where rules said clean.
  if (vector === "listing_description" && isSubsetOf(m.cleaned_text, text)) {
    return { verdict: "stripped", reason: `Screen model: ${m.reason}`, cleaned_text: m.cleaned_text };
  }
  // Model wants to change text it is not allowed to rewrite: fail closed.
  return { verdict: "blocked", reason: `Screen model flagged it but its cleaned text could not be verified: ${m.reason}`, cleaned_text: "" };
}
