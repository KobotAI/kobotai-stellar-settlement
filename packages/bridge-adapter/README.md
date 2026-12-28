# Bridge adapter

Node 20+, ESM, Apache-2.0. Sandbox only. A delivery is **BRIDGE-SANDBOX / SIMULATED**, not a Stellar Testnet transaction. No signing keys, on-chain submission or settlement are involved.

### Developer fees

For a USD virtual account, `developer_fee_percent: '4.0'` requests 4% of the gross deposit. The journal uses the fee actually reported by Bridge. The merchant’s Stellar destination is not a payout instruction for that fee.

[Bridge’s fee guide](https://apidocs.bridge.xyz/platform/orchestration/fees-and-mins/devfees) describes a developer ledger and monthly USD payouts on the fifth. Its [fee external account API](https://apidocs.bridge.xyz/api-reference/developers/configure-a-fee-external-account) specifies a USD bank account for ACH or wire. The adapter does not configure that account. A sandbox fee line demonstrates a simulated deduction, not receipt of USD or a USDC payment to `FEE_ACCOUNT`.

```js
import { createBridgeAdapter } from '@kobotai/bridge-adapter';

const bridge = createBridgeAdapter({ registry, intents, ledger, stateFile });
bridge.retryPending();
const stop = bridge.watchVirtualAccounts({ onError }); // call stop() on shutdown
```

- `FEE_ACCOUNT` is the public account to **exclude**. `BRIDGE_API_KEY` must start with `sk-test` for sandbox requests and `BRIDGE_WEBHOOK_PUBLIC_KEY` is the endpoint's RSA public PEM for webhooks. Options `feeAccount`, `apiKey`, `webhookPublicKey`, `fetchImpl` and `now` (milliseconds) support injection. The shared network guard pins `https://api.sandbox.bridge.xyz/v0`.
- Use one writer with a private, persistent `stateFile` outside the repository. Omitting it selects memory only. State includes account bindings, matched intent snapshots, event IDs, deposit claims and pending ledger writes. Never log keys, links, raw responses, history or webhook bodies.
- `await registry.getActiveWallet(merchant_id)` must return an active address or an active record with `address`. During cooling, the old wallet remains the destination **while it is active**. The watcher checks immediately and every `intervalMs` (default 60 seconds); `syncVirtualAccount({ merchant_id })` also works on demand. It PUTs a changed destination with the same memo and fee. Issuance and refresh require Bridge to confirm the VA ID, address, Stellar rail, USDC, memo and 4% fee. Incomplete responses trigger a GET; contradictions or missing confirmation block the route. Previously unconfirmed accounts require a successful sync. No active wallet blocks new operations; this cannot pause deposits at Bridge. Resolve refresh failures reported to `onError(error, merchant_id)` before accepting more deposits.

## Sandbox calls (async)

```js
const { customer_id } = await bridge.createKycLink({ merchant_id, email, full_name, type });
await bridge.simulateKycApproval({ customer_id });
const account = await bridge.createVirtualAccount({ merchant_id, customer_id });
await bridge.simulateDeposit({ merchant_id, request_id, amount });
const page = await bridge.fetchHistory({ merchant_id });
const results = bridge.processHistory(page);
```

Use synthetic sandbox data. `type` defaults to `individual`; `business` and optional `redirect_uri` are supported. Issuance returns the VA `id` and routing summary, not bank instructions. One USD VA per merchant sends USDC via Stellar, with a fixed `blockchain_memo` (default `BRIDGE`, 1–28 UTF-8 bytes) and `developer_fee_percent: '4.0'`. The memo is not an order reference.

`amount` is integer stroops (`bigint` or digit string), exactly representable in USD cents. Use a distinct `request_id` per simulation and reuse it on retry. History may lag: poll again as necessary. `fetchHistory` accepts `deposit_id` and `starting_after` (last activity ID of the previous page). When paging, collect rows before processing so the oldest deposits are seen first.

**Alternative, not a follow-up to a VA deposit:** `await bridge.createTransfer({ merchant_id, customer_id, intent_id })` reserves an open Bridge intent and sends its fixed gross and `developer_fee` as USD strings. The intent ID is always the `blockchain_memo`, because that memo matches the delivery (see Transfers). Non-cent fees are rejected, never rounded. Reuse the same parameters for retries. Requests time out after 10 seconds per attempt, with up to two transient retries. Every POST reuses an operation-specific key and body; [Bridge's idempotency window](https://apidocs.bridge.xyz/api-reference/introduction/idempotence.md) is 24 hours. Reconcile unresolved writes rather than minting new IDs.

## Transfers: matched by memo

- `await bridge.fetchTransfer({ intent_id })` reads the reserved transfer. `processTransfer(transfer)` takes that trusted result; signed `transfer` webhooks go through `handleWebhook`.
- The `blockchain_memo` alone selects the intent, never the amount. Two open intents for the same amount stay distinct. The transfer ID, `client_reference_id`, customer, wallet, gross and developer fee must then agree. A missing, unknown or wrong memo goes to `MANUAL_REVIEW` with no ledger effect.
- `funds_received` or any later forward state posts the deposit leg. `payment_processed` with a complete receipt posts the delivery. `returned`, `undeliverable` and `refund_in_flight` are observations; `refunded`, `refund_failed` and `error` close a transfer whose funding was seen; without that they go to review. `canceled` before funding is final and posts nothing. A repeated state is checked in full again before it counts as a duplicate. A transfer has no deposit ID, so the ledger uses the transfer ID in its place.
- Bridge can also send `transfer` events for a virtual account deposit. Those carry the account's fixed memo and are ignored, because the account's own activity already covers them.
- Virtual account activity doesn't report a memo, so those deposits are still matched by merchant and gross.

## Activity (synchronous)

- HTTP: `bridge.handleWebhook(rawBody, signature)` takes the unmodified bytes or UTF-8 string and `X-Webhook-Signature`. It checks the millisecond timestamp (±10 minutes) and [Bridge's double-hashed RSA signature](https://apidocs.bridge.xyz/platform/additional-information/webhooks/signature.md) before parsing. Reject invalid requests; acknowledge only after processing succeeds.
- Trusted in-process history only: `processHistory(pageOrRows)` / `processActivity(row)` accept [VA activity](https://apidocs.bridge.xyz/platform/orchestration/virtual_accounts/virtual-account-events.md), **not** unsigned HTTP input. `listEvents()` returns normalized observations. Treat identifiers and wallet addresses as sensitive. Amounts are `bigint`.
- Only `funds_received` can bind a deposit to a unique `AWAITING_PAYMENT` / `B_BRIDGE` intent by VA merchant and gross in synchronous `intents.list()`. Payment stages require both activity `created_at` and processing time inside the intent window `[created_at, expires_at)`. After expiry, a confirmed return or error can still clear a previously bound deposit; it cannot start a new match. Missing timestamps and deliveries arriving before the matching deposit go to `MANUAL_REVIEW`, even with a complete receipt. Unmatched, ambiguous, inconsistent or misdirected deposits stay in `MANUAL_REVIEW` without an automatic rematch.
- `payment_submitted` and pending returns are observations only. `ledger.recordBridge(intent, effect)` receives `funds_received`, `payment_processed`, `refunded` or `error`. Delivery requires actual merchant and developer fee amounts, with exchange plus gas in `bridge_fee`. Transfer IDs are explicit or `null`; hashes are never treated as transfer IDs or forwarded as Testnet evidence.
- Claims and pending effects are saved before calling the synchronous ledger. `pendingCount()` reports outstanding writes without posting. `retryPending()` or a redelivery replays unacknowledged writes. The ledger must be idempotent by `(deposit_id, type)` for a crash between its commit and adapter acknowledgement. The adapter does not change intent status.
