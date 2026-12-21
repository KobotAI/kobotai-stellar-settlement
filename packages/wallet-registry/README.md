# Merchant wallet registry · TESTNET

```js
import { createWalletRegistry } from '@kobotai/wallet-registry';

const registry = createWalletRegistry({ stateFile, reauthenticate });
const xdr = await registry.registerWallet(merchantId, publicAddress, freshCredential);
// Return the XDR to the authenticated merchant. The wallet adds its Testnet signature.
const record = await registry.verifyWallet(merchantId, signedChallengeXdr);
const destination = await registry.getActiveWallet(merchantId);
```

The caller authenticates the merchant and authorizes the merchant ID. Configure `WALLET_SIGNER_SECRET` for the dedicated Testnet challenge signer, `FEE_ACCOUNT` for the separate public fee address and `WALLET_DENYLIST` for comma-separated internal, employee and test G-addresses. No merchant seed is needed. Use a private `stateFile` to retain challenges and verified wallets across restarts.

The five-minute challenge has sequence zero, a random nonce and a single merchant-sourced `manageData` operation. **Never submit it.** A signed challenge is bound to the issued body and can be claimed only once. Issuing another invalidates the previous one. A failed account check needs a fresh proof. The account must exist on Testnet and have an authorized Circle USDC trustline.

## Wallet limitations

Only single-signer wallets controlled by the registered key are eligible. **Multisig wallets and wallets with a disabled master key are rejected.** This is an intentional Testnet registry limit: the package does not support multisignature merchant destinations.

For replacements, `await reauthenticate(merchantId, address, freshCredential)` must validate fresh authentication and return exactly `true`. The default rejects changes. After a fresh proof the old address remains active for 24 hours. `getActiveWallet` and `listActiveWallets` recheck a due replacement on Testnet before switching. An ineligible replacement is suspended. `suspendWallet(merchantId)` invalidates all destinations and outstanding challenges. `getWallets(merchantId)` returns detached records. `hasTrustline(address)` checks the issuer and authorization, not ownership.
