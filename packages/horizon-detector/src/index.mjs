// Classifies a received payment against its intent.
export function classify(intent, paid) {
  if (!intent) return 'manual_review';            // memo does not resolve to an intent
  const want = Number(intent.amount), got = Number(paid);
  if (got === want) return 'funded';
  if (got < want) return 'underpaid';
  return 'overpaid';
}
