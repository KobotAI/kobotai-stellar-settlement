import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const base = new URL('../', import.meta.url);
const packages = new URL('../packages/', base);
const { scripts } = JSON.parse(readFileSync(new URL('package.json', base)));
const entrypoints = [
  ...Object.values(scripts).map(script => new URL(script.slice('node '.length), base)),
  ...readdirSync(packages).map(name => new URL(`${name}/src/index.mjs`, packages)),
];
const disallowed = {
  HORIZON_URL: 'https://horizon.stellar.org',
  NETWORK_PASSPHRASE: 'Public Global Stellar Network ; September 2015',
  BRIDGE_BASE_URL: 'https://api.bridge.xyz/v0',
};

for (const entry of entrypoints) {
  test(`${entry.pathname.split('/').slice(-3).join('/')} refuses unsafe configuration before any work`, () => {
    for (const [name, value] of Object.entries(disallowed)) {
      const child = spawnSync(process.execPath, [fileURLToPath(entry)], {
        env: { [name]: value }, timeout: 10_000, encoding: 'utf8',
      });
      assert.ifError(child.error);
      assert.notEqual(child.status, 0);
      // An unrelated import error or missing credential is not a passing guard.
      assert.ok(child.stderr.includes(`Refusing unsupported ${name}`), child.stderr);
      assert.ok(!child.stderr.includes(value));
    }
  });
}
