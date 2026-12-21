import { setTimeout as sleep } from 'node:timers/promises';
import { lookup as horizonLookup, maxTime, submit as horizonSubmit, validateSigned } from './stellar.mjs';

function outcome(record, hash) {
  if (record?.hash !== hash || typeof record.successful !== 'boolean') return 'UNKNOWN';
  return record.successful ? 'SUBMITTED' : 'FAILED';
}

async function resolveSubmission(intent, signedXdr, { submit, lookup, wait, now }) {
  const hash = intent.tx_hash;
  if (signedXdr) {
    try {
      const result = outcome(await submit(signedXdr, hash), hash);
      if (result !== 'UNKNOWN') return result;
    } catch {
      // A lost POST response is not evidence of failure. Only query this hash from here on.
    }
  }

  try {
    let record = await lookup(hash);
    if (record === null) {
      // A ledger closing at maxTime can still include the transaction.
      const afterBound = (maxTime(intent) + 1) * 1000;
      while (now() < afterBound) {
        const start = now();
        await wait(Math.min(afterBound - start, 2_147_483_647));
        if (now() <= start) return 'UNKNOWN';
      }
      record = await lookup(hash);
      if (record === null) return 'ABSENT';
    }
    return outcome(record, hash);
  } catch {
    return 'UNKNOWN';
  }
}

export function createSubmitter(store, now) {
  const inFlight = new Map();

  return async function submitSigned(id, signedXdr, {
    submit = horizonSubmit, lookup = horizonLookup, wait = sleep,
  } = {}) {
    const { intents, submissions } = store.read();
    const intent = intents.get(id);
    if (intent?.path !== 'A_DIRECT') throw new Error('Expected a direct payment intent');
    validateSigned(intent, signedXdr);
    const hash = intent.tx_hash;
    const prior = submissions.get(hash);
    if (prior && prior !== 'UNKNOWN') return { tx_hash: hash, outcome: prior };

    if (!inFlight.has(hash)) {
      if (![submit, lookup, wait].every(fn => typeof fn === 'function')) {
        throw new TypeError('Expected submit, lookup and wait functions');
      }
      if (!prior) {
        if (intent.status !== 'AWAITING_PAYMENT' || now() >= Date.parse(intent.expires_at)) {
          throw new Error('Intent is not open for submission');
        }
        // Persist before any network I/O. A restart, even during the POST, resumes with GET.
        store.update(draft => { draft.submissions.set(hash, 'UNKNOWN'); });
      }
      const pending = Promise.resolve()
        .then(() => resolveSubmission(intent, prior ? null : signedXdr, { submit, lookup, wait, now }))
        .then(result => {
          if (result !== 'UNKNOWN') store.update(draft => { draft.submissions.set(hash, result); });
          return result;
        })
        .finally(() => inFlight.delete(hash));
      inFlight.set(hash, pending);
    }
    return { tx_hash: hash, outcome: await inFlight.get(hash) };
  };
}
