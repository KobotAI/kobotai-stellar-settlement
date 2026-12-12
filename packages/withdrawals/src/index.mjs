// Withdrawal controls from the architecture: allowlisted address, 24h cooling-off after a change, per-withdrawal limit, kill switch.
export function checkWithdrawal({ merchant, address, amount, now = Date.now(), limit = 50, killSwitch = false }) {
  if (killSwitch) return { ok: false, reason: 'kill_switch' };
  if (!merchant.allowlist?.includes(address)) return { ok: false, reason: 'address_not_allowlisted' };
  if (merchant.addressChangedAt && now - merchant.addressChangedAt < 24 * 3600 * 1000) return { ok: false, reason: 'cooling_off' };
  if (Number(amount) > limit) return { ok: false, reason: 'over_limit' };
  if (!merchant.hasTrustline) return { ok: false, reason: 'no_usdc_trustline' };
  return { ok: true };
}
