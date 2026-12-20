# Payment intents · Stellar TESTNET

`@kobotai/payment-intents` is a Node.js 20+ ESM library. Create one service per store. Expose creation and signing to authorized callers through your application, **not** `transition` or the injectable I/O callbacks.

```js
import { createPaymentIntents } from '@kobotai/payment-intents';

const payments = createPaymentIntents({ registry, stateFile });
```

- `await registry.getActiveWallet(merchant_id)` must return the verified active Stellar G-address or `null`. A new intent requires a valid wallet; changing the registry later does not redirect an existing payment.
- `feeAccount` defaults to `process.env.FEE_ACCOUNT`. For direct payments the buyer, merchant and fee account must be three distinct public G-addresses. The service does not need signing keys.
- `stateFile` is a private, single-writer snapshot path. Supply it for restart-safe order IDs and submission recovery. Omitting it selects process memory only. Keep it outside the source tree.
- `now()` defaults to `Date.now()` (epoch milliseconds). `await loadAccount(address)` defaults to Testnet Horizon `GET /accounts/{address}` and returns `{ account_id, sequence }`, with the sequence as a decimal string. Horizon requests reject redirects. The network, passphrase and Circle Testnet USDC issuer are pinned.

## `await payments.createIntent(input)`

| Field | Input |
| --- | --- |
| `order_id` | Order UUID. The idempotency key, normalized to lowercase. |
| `merchant_id` | Nonblank merchant identifier. |
| `path` | `A_DIRECT` (Stellar USDC) or `B_BRIDGE` (Bridge sandbox). |
| `amount` | Positive signed-64-bit stroop count as `bigint` or a digit string. One USDC is 10,000,000 stroops. Never use a JS number. |
| `expires_at` | Future UTC ISO string ending in `Z`, seconds with optional milliseconds. |
| `buyer_address` | Required public G-address for `A_DIRECT`; omit for `B_BRIDGE`. |

No other fields are accepted. In particular, the caller cannot set a destination, fee, asset, memo or network. Equivalent retries, including concurrent calls, return the stored intent without reloading the wallet or rebuilding the transaction. Different inputs for the same order fail. An expired order does not get a replacement transaction on retry.

The result is a snapshot containing the normalized inputs plus:

| Field | Value |
| --- | --- |
| `id` | `PI-YYYYMMDD-NNNN`, allocated per UTC day. Also the Stellar text memo. |
| `merchant_wallet` | Active wallet at creation. |
| `asset`, `asset_issuer` | `USDC` and the pinned Testnet issuer. |
| `amount`, `fee_amount`, `merchant_amount` | `bigint` stroops. The fee is `amount * 4n / 100n` (integer division); the merchant gets the remainder. |
| `created_at`, `status` | UTC issuance timestamp and current state. Initially `AWAITING_PAYMENT`, after `CREATED`. |
| `xdr`, `tx_hash`, `sep7` | Direct only: unsigned base64 envelope, Testnet transaction hash (lowercase hex), and SEP-7 `web+stellar:tx` URI. |
| `stellar_tx_hash`, `confirmed_at` | Added on detector transitions when supplied. Not a submission receipt. |

For JSON use `JSON.stringify(intent, (_, v) => typeof v === 'bigint' ? v.toString() : v)`. `payments.get(id)` returns a detached snapshot or `null`; `payments.list()` returns an array of detached snapshots. Both are synchronous.

A direct transaction uses the buyer's next sequence number and pays the network fee from that account. Its two USDC operations pay the merchant first and the fee account second. Both must be positive, so direct payments require at least 25 stroops. The inclusive Stellar `maxTime` is `expires_at` truncated to seconds. Coordinate outstanding transactions from the same buyer to avoid sequence conflicts. Bridge intents create no Stellar transaction.

## Two ways to pay a direct intent

**Wallets Kit returns signed XDR.** Supply your connected Testnet kit (for example, with Freighter or xBull selected) and an application callback to the browser entry point. `api` below is the application's authenticated transport to the server methods, not a second store.

```js
import { registerWalletsKit } from '@kobotai/payment-intents/wallets-kit';

async function checkout(kit, api, order) {
  const wallet = registerWalletsKit(kit, (id, signedXdr) => api.submitSigned(id, signedXdr));
  const intent = await api.createIntent({
    ...order, path: 'A_DIRECT', buyer_address: await wallet.getAddress(),
  });
  return wallet.pay(intent);
}
```

The kit must implement `await kit.getAddress()` → `{ address }` and `await kit.signTransaction(xdr, { address, networkPassphrase })` → `{ signedTxXdr, signerAddress? }`. The adapter rechecks the connected buyer, requests the Testnet passphrase and forwards only a signed envelope. Cancellation, a changed signer or a missing envelope does not trigger a submission.

**External wallet sends the transaction.** For a buyer with a known G-address, create the direct intent, then set a link's `href` to `intent.sep7` or encode that string as a QR code. It contains the unsigned `xdr` and `network_passphrase`, with no callback. The wallet signs and broadcasts. Do **not** call `submitSigned` as well. Read `get(id)` through your application to follow detection; opening the URI or receiving a wallet hash is not a payment confirmation.

## `await payments.submitSigned(id, signedXdr, { submit, lookup, wait } = {})`

The server verifies the original direct transaction body and buyer signature on Testnet before joining or starting a submission. The first send requires an open, unexpired intent. Concurrent repeats share one attempt. The store records the attempt **before** the POST, not the signed envelope. After an interrupted attempt, call the same method with the signed envelope again: only the original hash is queried, even across a restart with `stateFile`.

Optional callbacks (each can return a promise):

- `submit(signedXdr, txHash)` → `{ hash, successful: boolean }`. Defaults to Horizon `POST /transactions` with form field `tx`. Throw on timeout or an ambiguous response.
- `lookup(txHash)` → `{ hash, successful: boolean }` or `null` **only for HTTP 404**. Defaults to `GET /transactions/{txHash}`. Throw on transient errors, including rate limits. A matching `successful: false` record is a failure, not a missing transaction.
- `wait(milliseconds)` → resolves after that interval. Defaults to a timer. A simulated wait must advance the injected clock.

Returns `{ tx_hash, outcome }`. `SUBMITTED` indicates a matching successful response, `FAILED` an explicit transaction failure, `ABSENT` a second miss after the time bound, and `UNKNOWN` an inconclusive lookup. An ambiguous POST triggers an immediate lookup. Only a miss waits until the first second after `maxTime` and queries again. Retry `UNKNOWN` to resume lookup; other outcomes are cached. None of these outcomes funds or settles an intent.

## Detector and journal

`payments.transition(id, status, details = {})` is synchronous and returns the updated snapshot. The trusted detector supplies `{ stellar_tx_hash, confirmed_at }` from the verified Horizon transaction, using lowercase 64-character hex and the UTC `created_at` time. A hash can belong to only one intent. Neither the recorded hash nor its confirmation time can be changed.

- `AWAITING_PAYMENT` → `FUNDED` requires a confirmed hash, matching `tx_hash` for direct payments. Only `FUNDED` → `SETTLED` is allowed after journaling.
- `UNDERPAID`, `OVERPAID` and `MANUAL_REVIEW` are alternative detection results, not routes to automatic settlement.
- `AWAITING_PAYMENT` → `EXPIRED` is allowed after expiry. A delayed detection can still be applied to an expired intent using an in-bound Horizon timestamp. Late payments cannot be automatically funded; use `MANUAL_REVIEW`.

Replaying the same state and evidence is safe. Do not drive these transitions from client reports, a Bridge sandbox callback or a submission response.
