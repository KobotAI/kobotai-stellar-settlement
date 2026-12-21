import { HORIZON_URL } from '../../../lib/testnet.mjs';

export async function readTransaction(hash, fetchImpl) {
  const url = `${HORIZON_URL}/transactions/${hash}`;
  async function read(endpoint) {
    const response = await fetchImpl(endpoint, { redirect: 'error', signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`[TESTNET] Horizon transaction lookup failed (${response.status})`);
    return response.json();
  }
  const tx = await read(url);
  if (tx.hash !== hash || typeof tx.successful !== 'boolean' || !Number.isFinite(Date.parse(tx.created_at))) {
    throw new Error('[TESTNET] Incomplete transaction');
  }
  if (!tx.successful) return { tx, operations: [] };
  // Horizon's maximum page covers a full classic transaction. Never infer the
  // second leg from a different stream event, even if both memos match.
  const page = await read(`${url}/operations?order=asc&limit=200`);
  const operations = page._embedded?.records;
  if (!Array.isArray(operations) || operations.length !== tx.operation_count ||
      operations.some(op => op.transaction_hash !== hash || op.transaction_successful === false)) {
    throw new Error('[TESTNET] Incomplete operation group');
  }
  return { tx, operations };
}

// Read SSE through fetch so reconnects always use the last *committed* cursor,
// rather than a browser/EventSource cursor advanced on message delivery.
export async function* payments(address, cursor, signal, fetchImpl) {
  const url = new URL(`/accounts/${encodeURIComponent(address)}/payments`, HORIZON_URL);
  url.search = new URLSearchParams({ order: 'asc', cursor });
  const response = await fetchImpl(url.href, {
    headers: { Accept: 'text/event-stream' }, signal, redirect: 'error',
  });
  if (!response.ok || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    await response.body?.cancel();
    throw new Error(`[TESTNET] Horizon stream failed (${response.status})`);
  }
  let pending = '', event = '', data = [];
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    const lines = (pending + chunk).split(/\r?\n/);
    pending = lines.pop();
    for (const line of lines) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
      else if (!line) {
        if (event === 'close') return;
        if (data.length && (!event || event === 'message')) yield JSON.parse(data.join('\n'));
        event = '';
        data = [];
      }
    }
  }
}
