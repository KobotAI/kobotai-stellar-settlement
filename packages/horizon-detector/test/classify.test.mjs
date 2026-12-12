import { test } from 'node:test'; import assert from 'node:assert/strict';
import { classify } from '../src/index.mjs';
const i = { amount: '25' };
test('exact amount is funded', () => assert.equal(classify(i, '25'), 'funded'));
test('short amount is underpaid', () => assert.equal(classify(i, '20'), 'underpaid'));
test('extra amount is overpaid', () => assert.equal(classify(i, '30'), 'overpaid'));
test('unknown memo goes to manual review', () => assert.equal(classify(undefined, '25'), 'manual_review'));
