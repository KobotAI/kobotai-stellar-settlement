// T02 helper — redact Bridge SANDBOX captures before attaching them.
// Keeps IDs, states, timestamps, amounts, currencies, payment rails and Stellar addresses/memos.
// Removes keys, secrets, signatures, personal data; masks bank account numbers to the last four.
// Run: node t02-redact.mjs captures/  (every *.json in the folder → output/T02/<name>.redacted.json)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DROP = /^(api[-_]?key|authorization|secret|webhook[-_]?secret|x-webhook-signature|signature|password|token)$/i;
const PERSONAL = /^(first_name|last_name|full_name|name|email|phone|phone_number|birth_date|dob|tax_identification_number|ssn|street_line_1|street_line_2|postal_code|id_number|document_number)$/i;
const ACCOUNT = /^(account_number|bank_account_number|iban|routing_number|bank_routing_number)$/i;

export function redact(v, key = '') {
  if (Array.isArray(v)) return v.map((x) => redact(x, key));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redact(x, k)]));
  if (typeof v !== 'string') return v;
  if (DROP.test(key)) return '[REDACTED — secret]';
  if (PERSONAL.test(key)) return '[REDACTED — personal data]';
  if (ACCOUNT.test(key)) return v.length > 4 ? `••••${v.slice(-4)}` : '••••';
  return v;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const src = process.argv[2] || 'captures';
  const out = path.join('output', 'T02'); fs.mkdirSync(out, { recursive: true });
  for (const f of fs.readdirSync(src).filter((n) => n.endsWith('.json'))) {
    const data = JSON.parse(fs.readFileSync(path.join(src, f), 'utf8'));
    fs.writeFileSync(path.join(out, f.replace(/\.json$/, '.redacted.json')), JSON.stringify({ environment: 'BRIDGE SANDBOX', ...redact(data) }, null, 2));
    console.log(`redacted ${f}`);
  }
}
