const MAX_STROOPS = (1n << 63n) - 1n;

export function stroops(value) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > MAX_STROOPS) throw new RangeError('Amount is outside the signed 64-bit stroop range');
    return value;
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value)) throw new TypeError('Amount must be a bigint or digit string');
  const amount = BigInt(value);
  if (amount > MAX_STROOPS) throw new RangeError('Amount is outside the signed 64-bit stroop range');
  return amount;
}

export function splitAmount(value) {
  const amount = stroops(value);
  const fee_amount = amount * 4n / 100n;
  return { amount, fee_amount, merchant_amount: amount - fee_amount };
}

export function toStroops(value) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d{1,7})?$/.test(value)) {
    throw new TypeError('Stellar amount must be a decimal with at most seven places');
  }
  const [whole, fraction = ''] = value.split('.');
  return stroops(BigInt(whole) * 10_000_000n + BigInt(fraction.padEnd(7, '0') || '0'));
}

export function fromStroops(value) {
  const amount = stroops(value);
  const whole = amount / 10_000_000n;
  const fraction = String(amount % 10_000_000n).padStart(7, '0');
  return `${whole}.${fraction}`;
}
