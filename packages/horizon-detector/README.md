# Horizon payment detector · TESTNET

```js
import { createHorizonDetector } from '@kobotai/horizon-detector';

const detector = createHorizonDetector({ registry, intents, ledger, stateFile });
const stop = new AbortController();
const running = detector.run({ signal: stop.signal, onError: event => console.warn(event) });
// At shutdown:
stop.abort();
await running;
```

Use one private, persistent detector `stateFile` and persistent intent, wallet and ledger stores. Supply the same public `FEE_ACCOUNT` to all components. Each merchant address, pinned open destination and the fee account have separate ascending payment streams. The first connection starts at the oldest available cursor. Wallet membership refreshes every minute (`refreshMs`); interrupted streams reconnect after `retryMs` (default two seconds). The error callback receives an environment-labelled event, address and last committed cursor. Monitor Horizon history retention when recovering a long outage.

`await detector.processTransaction(hash)` is the same confirmation path for callers that already have a transaction hash. The detector reads the confirmed transaction and its complete operation group, checks the order memo, buyer, time, pinned destination, issuer, fee and split, and advances an exact payment from `FUNDED` to `SETTLED` only after posting. Earlier attribution and posting can be resumed without another financial effect. Progress is stored only after processing. A replay returns the original outcome with `duplicate: true`.

After the merchant sends a refund from their wallet, use `await detector.processRefund(intentId, hash)`. The confirmed transaction must carry the original intent's text memo, be no earlier than the purchase and contain a single payment of the same USDC asset back to the original buyer. The detector does not sign or send the refund.

Read `detector.observations()` for results and durable actions. `PROMPT_BUYER` and `MERCHANT_REFUND` reflect observed shortfalls and excesses; these are not automatic payments. `ALERT` requires manual review. An absent or unrecognized memo is not attributed to any order. No webhook can replace Horizon confirmation.
