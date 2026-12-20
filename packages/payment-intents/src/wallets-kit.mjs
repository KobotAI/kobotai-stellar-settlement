import { Networks, StrKey } from '@stellar/stellar-base';

// A browser entry point: the app owns the connected kit and the authenticated API call.
export function registerWalletsKit(kit, submitSigned) {
  if (typeof kit?.getAddress !== 'function' || typeof kit?.signTransaction !== 'function') {
    throw new TypeError('Wallets Kit must provide getAddress and signTransaction');
  }
  if (typeof submitSigned !== 'function') throw new TypeError('Expected a submitSigned callback');

  async function getAddress() {
    const result = await kit.getAddress();
    if (typeof result?.address !== 'string' || !StrKey.isValidEd25519PublicKey(result.address)) {
      throw new Error('Wallets Kit did not return a G-address');
    }
    return result.address;
  }

  async function pay(intent) {
    if (intent.path !== 'A_DIRECT' || intent.status !== 'AWAITING_PAYMENT') {
      throw new Error('Expected an open direct payment');
    }
    const address = await getAddress();
    if (address !== intent.buyer_address) throw new Error('Connected wallet is not the buyer');
    const result = await kit.signTransaction(intent.xdr, { address, networkPassphrase: Networks.TESTNET });
    if (!result?.signedTxXdr || typeof result.signedTxXdr !== 'string' ||
        (result.signerAddress !== undefined && result.signerAddress !== address)) {
      throw new Error('Expected signedTxXdr from the buyer wallet');
    }
    return submitSigned(intent.id, result.signedTxXdr);
  }

  return { getAddress, pay };
}
