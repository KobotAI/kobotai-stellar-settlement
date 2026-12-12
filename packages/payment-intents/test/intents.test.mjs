import { test } from 'node:test'; import assert from 'node:assert/strict';
import { createIntent, intentReference } from '../src/index.mjs';
test('reference fits a Stellar text memo', () => { assert.ok(Buffer.byteLength(intentReference()) <= 28); });
test('rejects a zero amount', () => { assert.throws(() => createIntent({ orderId: 'o', merchantId: 'm', amount: 0 })); });
