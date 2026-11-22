// Guards the Python port of the page's indicators (jesse/services/cond_indicators.py): the committed expected.json must
// equal what indicators.mjs computes today. If this goes red after editing indicators.mjs, regenerate the fixtures with
// `node tests/fixtures/cond_parity/export.mjs` and update cond_indicators.py to match (tests/test_cond_indicators.py
// then checks the port against the new numbers).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildFixtures } from './fixtures/cond_parity/export.mjs';

const read = name => JSON.parse(readFileSync(new URL(`./fixtures/cond_parity/${name}`, import.meta.url), 'utf8'));
// The JSON round trip normalises the in-memory result the same way writing the files did.
const fresh = JSON.parse(JSON.stringify(buildFixtures()));

test('cond parity inputs are the deterministic candles the exporter makes', () => {
  assert.deepEqual(read('inputs.json'), fresh.inputs);
});

test('cond parity expected values still match the page indicators', () => {
  const committed = read('expected.json');
  for (const [i, dataset] of committed.datasets.entries()) {
    assert.deepEqual(dataset, fresh.expected.datasets[i], `dataset ${dataset.name} drifted from indicators.mjs`);
  }
  assert.deepEqual(committed, fresh.expected);
});
