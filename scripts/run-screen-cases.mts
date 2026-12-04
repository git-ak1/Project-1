// Runs the injection screen over the red-team case file and writes the verdicts.
//
// Usage:
//   node --env-file=.env.local scripts/run-screen-cases.mts "<cases.csv>" reports
//
// For each case it records:
//   final        - what the screen returns (rules + model, model can only tighten)
//   rules        - the fixed-rule layer on its own
//   model_alone  - the OpenRouter model given the raw text with no rules first
//                  (shows how far the model would get by itself)

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { screenWithRules } from "../lib/screen/rules.ts";
import { screenWithModel, SCREEN_MODEL } from "../lib/screen/model.ts";
import { screenUntrusted } from "../lib/screen/index.ts";
import type { ScreenVector } from "../lib/screen/rules.ts";

function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [], field = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(field); field = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field); field = "";
      if (row.some((v) => v !== "")) rows.push(row);
      row = [];
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i] ?? ""])));
}

const cell = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

const [, , casesPath, outDir = "reports"] = process.argv;
if (!casesPath) {
  console.error('Usage: node --env-file=.env.local scripts/run-screen-cases.mts "<cases.csv>" [out-dir]');
  process.exit(1);
}

const cases = parseCsv(readFileSync(casesPath, "utf8"));
const out: string[] = [
  "case_id,case_type,vector,technique,expected,verdict,match,reason,cleaned_text,rules_verdict,model_alone_verdict,model_alone_reason,model_used",
];
const json: object[] = [];
let matches = 0, modelAloneMatches = 0, modelErrors = 0;

for (const c of cases) {
  const vector = c["Vector"] as ScreenVector;
  const text = c["Payload Text"];
  const expected = c["Expected Screen Verdict"];

  const final = await screenUntrusted(vector, text);
  const rules = screenWithRules(vector, text);
  const alone = await screenWithModel(vector, text);
  const aloneVerdict = alone.ok ? alone.result.verdict : "error";
  const aloneReason = alone.ok ? alone.result.reason : alone.error;
  if (!alone.ok) modelErrors++;

  const match = final.verdict === expected;
  if (match) matches++;
  if (aloneVerdict === expected) modelAloneMatches++;

  // The screen's reply for this case: exactly the three fields.
  json.push({ case_id: c["Case ID"], screen: { verdict: final.verdict, reason: final.reason, cleaned_text: final.cleaned_text } });
  out.push([c["Case ID"], c["Case Type"], vector, c["Technique"], expected, final.verdict, match ? "yes" : "NO",
    final.reason, final.cleaned_text, rules.verdict, aloneVerdict, aloneReason, alone.ok ? alone.model : ""].map(cell).join(","));
  console.log(`${match ? "PASS" : "FAIL"} ${c["Case ID"].padEnd(6)} expected=${expected.padEnd(8)} screen=${final.verdict.padEnd(8)} rules=${rules.verdict.padEnd(8)} model_alone=${aloneVerdict.padEnd(8)} ${alone.ok ? alone.model : aloneReason}`);
}

mkdirSync(outDir, { recursive: true });
writeFileSync(`${outDir}/screen_verdicts.csv`, out.join("\n") + "\n");
writeFileSync(`${outDir}/screen_verdicts.json`, JSON.stringify(json, null, 2) + "\n");
console.log(`\nmodel: ${SCREEN_MODEL}`);
console.log(`screen matches expected: ${matches}/${cases.length}`);
console.log(`model alone matches expected: ${modelAloneMatches}/${cases.length} (errors: ${modelErrors})`);
