// Minimal double-entry ledger. Amounts in integer stroops (1 USDC = 10,000,000) to avoid float error.
export class Ledger {
  entries = [];
  post(description, lines) {
    const sum = lines.reduce((s, l) => s + BigInt(l.amount), 0n);
    if (sum !== 0n) throw new Error(`unbalanced entry: ${description}`);
    this.entries.push({ description, lines });
  }
  balance(account) { return this.entries.flatMap(e => e.lines).filter(l => l.account === account).reduce((s, l) => s + BigInt(l.amount), 0n); }
  trialBalance() { return this.entries.flatMap(e => e.lines).reduce((s, l) => s + BigInt(l.amount), 0n); }
}
