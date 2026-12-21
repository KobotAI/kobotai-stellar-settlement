import { required, runProof, TESTNET, walletRegistry } from './lib.mjs';

// Ownership is demonstrated in the holder's wallet. The service never needs
// a merchant secret and never submits a challenge to Horizon.
if (!process.env.SIGNED_CHALLENGE_XDR) {
  try {
    const registry = walletRegistry();
    const xdr = await registry.registerWallet(required('MERCHANT_ID'), required('MERCHANT_ADDRESS'));
    console.log(`[TESTNET] Sign only in your wallet. Never submit. Challenge: ${xdr}`);
  } catch {
    console.error('[TESTNET] Challenge unavailable. Check public address, denylist, signer and registry state.');
    process.exitCode = 1;
  }
} else {
  await runProof('wallets', TESTNET, async report => {
    report.stage = 'ownership and Testnet USDC trustline';
    const registry = walletRegistry();
    const merchant = required('MERCHANT_ID');
    const wallet = await registry.verifyWallet(merchant, required('SIGNED_CHALLENGE_XDR'));
    const { address, verified_at, status, cooling_off_until } = wallet;
    report.results.push({ address, verified_at, status, cooling_off_until });
    return status === 'ACTIVE' && address === await registry.getActiveWallet(merchant);
  });
}
