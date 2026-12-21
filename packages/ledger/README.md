# Receipt journal and reconciliation

```js
import { Ledger } from '@kobotai/ledger';

const ledger = new Ledger({ stateFile, feeAccount });
// Supply this instance to the Horizon detector and the Bridge adapter.
const report = ledger.reconcile(intents.list());
```

`feeAccount` defaults to the public `FEE_ACCOUNT`. Use a dedicated private `stateFile` for restart recovery; one writer at a time. `entries` returns a detached snapshot. The journal records double-entry receipts in `bigint` stroops; positive amounts are debits. `trialBalance()` must be `0n`. No category represents a merchant balance or grants authority to move funds.

- `recordDirect(intent, receipt)` is for the trusted detector after it checks the Horizon transaction and operations. A confirmed shortfall or excess records the actual amounts, not an automatic settlement. `has('stellar:' + hash)` supports interrupted processing.
- `recordBridge(intent, event)` is for the trusted adapter. A deposit opens transit; a confirmed delivery clears transit and records merchant, developer and provider fees separately. A confirmed return reverses the deposit. A confirmed error clears transit to an exception, not a successful refund. An identical outbox retry returns `false` without posting. Conflicting replays and duplicate payments throw.
- `recordRefund(intent, transaction, operation)` requires the actual successful single-payment Horizon transaction and corresponding USDC operation from the merchant back to the original buyer. Do not expose journal methods to untrusted client payloads.

`reconcile` expects the **full** intent array. It reports missing and unmatched legs, checks order identity, destination, amount and fee allocation separately, and never invents a transfer ID or Stellar hash. For VA history without a transfer ID, `deposit_id` links the events. A simulated delivery compares actual net plus Bridge charges to the expected merchant amount. `variance` is the signed gross difference, or the signed fee or merchant difference when gross agrees. A missing leg has `null` variance and fails. Even a balanced journal fails if any row disagrees or is orphaned. Bridge rows are labelled `BRIDGE-SANDBOX` / `SIMULATED`, never `SETTLED` on Testnet.
