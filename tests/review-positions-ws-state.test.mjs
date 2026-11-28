import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The positions panel prices its 价差 / 浮盈 from the Deepcoin public ticker socket only while that socket counts as
// connected. The socket's state strings come from openSocket (live-price.mjs); market.mjs once compared against 'open',
// a value openSocket never reports, so every live Deepcoin quote was treated as stale and the panel only moved ~every
// 20 s. These checks pin both sides to the same word.
const dir = new URL('../jesse/static/review/', import.meta.url);
const read = name => readFileSync(new URL(name, dir), 'utf8');
const js = read('market.mjs');
const live = read('live-price.mjs');

test('openSocket reports connected / reconnecting', () => {
  assert.match(live, /onState\?\.\('connected'\)/);
  assert.match(live, /onState\?\.\('reconnecting'\)/);
  assert.doesNotMatch(live, /onState\?\.\('open'\)/);
});

test('the positions panel reads the Deepcoin socket state as connected, never open', () => {
  assert.match(js, /deepcoinQuotesConnected = \(\) => quoteSockets\.get\('deepcoin'\)\?\.state === 'connected'/);
  assert.doesNotMatch(js, /state === 'open'/);
  assert.equal((js.match(/const wsConnected = deepcoinQuotesConnected\(\);/g) ?? []).length, 2);
});

test('a paint keeps the REST fallback price moving when the socket is down', () => {
  const paint = js.slice(js.indexOf('function paintPositions()'), js.indexOf("const listEl = $('positions-list');"));
  assert.match(paint, /refreshPositionTickers\(\)\.catch/);
});
