import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { readWebhook } from '../src/webhook.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = publicKey.export({ type: 'spki', format: 'pem' });
const now = Date.now();
const body = Buffer.from(' { "value": "café" }\n');

function signBody(raw, timestamp = now, doubleHash = true) {
  const input = Buffer.concat([Buffer.from(`${timestamp}.`), raw]);
  const message = doubleHash ? createHash('sha256').update(input).digest() : input;
  return `t=${timestamp},v0=${sign('sha256', message, privateKey).toString('base64')}`;
}

test('Bridge verifies the digest of the exact timestamp and raw HTTP bytes', () => {
  const signature = signBody(body);
  assert.deepEqual(readWebhook(body, signature, pem, now), { value: 'café' });
  assert.throws(() => readWebhook(body.toString().trim(), signature, pem, now), /signature/);
  assert.throws(() => readWebhook(body, signBody(body, now, false), publicKey, now), /signature/);
  assert.throws(() => readWebhook(body, `${signature}=`, publicKey, now), /signature/);
  assert.throws(() => readWebhook(body, `${signature},v0=AA==`, publicKey, now), /signature/);
});

test('verification precedes JSON parsing even for malformed input', () => {
  const bad = Buffer.from('{');
  assert.throws(() => readWebhook(bad, signBody(body), publicKey, now), /signature/);
  assert.throws(() => readWebhook(bad, signBody(bad), publicKey, now), /JSON/);
  assert.throws(() => readWebhook({}, signBody(body), publicKey, now), /raw/);
});

test('rejects seconds, stale and future deliveries, including otherwise valid signatures', () => {
  for (const timestamp of [Math.floor(now / 1000), now - 600_001, now + 600_001]) {
    assert.throws(() => readWebhook(body, signBody(body, timestamp), pem, now), /signature/);
  }
});
