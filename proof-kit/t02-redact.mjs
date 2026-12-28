import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { StrKey } from '@stellar/stellar-base';
import { runProof, SANDBOX } from './lib.mjs';

const containers = new Set(['data', 'event_object', 'destination', 'receipt', 'transfer']);
const idField = /^(?:id|(?:customer|event|event_object|virtual_account|activity|transfer|bridge_transfer|deposit|intent)_id)$/;
const amountField = /^(?:(?:initial_|final_|subtotal_|developer_fee_|exchange_fee_|merchant_|fee_)?amount|developer_fee(?:_percent)?|bridge_fee|exchange_fee|gas_fee)$/;
const tokenField = /^(?:state|type|event_type|event_category|status|payment_rail|currency|final_currency|destination_currency)$/;

// Extract known protocol fields rather than trying to enumerate every personal,
// banking or authentication field that could appear in a future response.
export function redact(value) {
  if (Array.isArray(value)) return value.map(redact);
  const result = {};
  if (!value || typeof value !== 'object') return result;
  for (const [key, v] of Object.entries(value)) {
    if (containers.has(key) && v && typeof v === 'object') result[key] = redact(v);
    if (typeof v !== 'string' || /^sk-|S[A-Z2-7]{55}|PRIVATE KEY/i.test(v)) continue;
    if (idField.test(key) && /^[\w-][\w.:-]{0,127}$/.test(v) && !/^\d{7,}$/.test(v)) result[key] = v;
    if (amountField.test(key) && /^\d{1,12}(?:\.\d{1,16})?$/.test(v)) result[key] = v;
    if (tokenField.test(key) && /^[a-z][a-z_.]{0,63}$/i.test(v)) result[key] = v;
    // Only an intent ID is public. Any other memo could be free text.
    if (key === 'blockchain_memo' && /^PI-\d{8}-\d{4,}$/.test(v)) result[key] = v;
    if (['address', 'to_address', 'merchant_wallet'].includes(key) && StrKey.isValidEd25519PublicKey(v)) result[key] = v;
    if (['created_at', 'updated_at'].includes(key) && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v)) result[key] = v;
  }
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runProof('T02-redacted', SANDBOX, report => {
    report.stage = 'extract public sandbox fields';
    const src = process.argv[2] ?? 'captures';
    for (const name of readdirSync(src).filter(name => name.endsWith('.json'))) {
      report.results.push(redact(JSON.parse(readFileSync(join(src, name), 'utf8'))));
    }
    return report.results.length > 0;
  });
}
