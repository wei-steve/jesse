import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// T-sidebar-fixed-height: the watchlist card used to stretch/shrink with its siblings, so the 下单 buttons moved
// under the pointer. These are static assertions on the shipped CSS — the layout itself is verified in a browser.
const css = readFileSync(new URL('../jesse/static/review/review.css', import.meta.url), 'utf8');
const flat = css.replace(/\s+/g, ' ');

// Rules of one selector, flattened, from the CSS text. Later rules win in the cascade, so return all of them in order.
const rules = selector => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [...flat.matchAll(new RegExp(`(?:^|[{} ])${escaped}\\{([^}]*)\\}`, 'g'))].map(match => match[1].trim());
};

test('the desktop 自选 card has a fixed height instead of flexing with its siblings', () => {
  // The last `.market .side-col aside` rule wins the cascade; it must be the desktop override inside its media query.
  const desktop = rules('.market .side-col aside').at(-1) ?? '';
  const start = flat.lastIndexOf('.market .side-col aside{');
  assert.ok(flat.slice(0, start).trimEnd().endsWith('@media(min-width:701px){'),
    'the fixed height must sit inside @media(min-width:701px)');
  assert.match(desktop, /flex:0 0 auto/, 'the card must not stretch or shrink');
  assert.match(desktop, /height:clamp\(220px,34vh,340px\)/, 'the card needs one fixed height across rows/panels');
  assert.match(desktop, /min-height:0/, 'the old min-height would fight the fixed height');
  assert.match(desktop, /max-height:none/);
  // The phone layout stays stacked and must not inherit the desktop lock.
  const phone = /@media\(max-width:700px\)\{\.market \.side-col\{([^}]*)\}\}/.exec(flat)?.[1] ?? '';
  assert.ok(phone.length > 0, '@media(max-width:700px) still styles .market .side-col');
  assert.doesNotMatch(phone, /height:clamp\(/, 'phones keep their own height rules');
});

test('the watchlist lists still scroll inside the fixed-height card', () => {
  for (const id of ['watchlist', 'products', 'notes']) {
    const own = [...flat.matchAll(new RegExp(`#${id}\\{([^}]*)\\}`, 'g'))].map(match => match[1]).join(' ');
    assert.match(own, /overflow:auto/, `#${id} must scroll inside the fixed-height aside`);
  }
});

test('a venue tag or badge cannot change a watchlist row height', () => {
  // Without nowrap the tag wraps to a second line; without flex-shrink:0 it is squeezed instead.
  const tag = rules('.watch-main .watch-tag').join(' ');
  assert.match(tag, /white-space:nowrap/);
  assert.match(tag, /flex-shrink:0/);
  // The 20-day high/low badge appears and disappears, so the sub line reserves its height.
  assert.match(rules('.watch-sub').join(' '), /min-height:15px/);
});

test('the balance note is a fixed 16 px icon, not a multi-line block', () => {
  // T-trade-balance-tip: the 3-line 总资金 note moved into the icon's tooltip, so the panel reserves no height for it.
  const tip = rules('.trade-balance-tip').join(' ');
  assert.match(tip, /width:16px/);
  assert.match(tip, /height:16px/);
  assert.match(tip, /border-radius:50%/);
  assert.match(tip, /cursor:help/);
  assert.match(rules('.trade-balance-tip.bad').join(' '), /color:var\(--warn\)/);
  assert.match(rules('.trade-meta-right').join(' '), /display:inline-flex/);
  assert.equal(rules('.trade-balance-line').length, 0, 'the old multi-line rule is gone');
  // 标准 mode hides the icon: the .trade-body[data-panel="standard"] .ratio-only rule outranks .trade-balance-tip.
  assert.match(flat, /\.trade-body\[data-panel="standard"\] \.ratio-only[^{}]*\{display:none\}/);
  // The panel itself carries no standalone balance block any more — the icon sits in the meta row.
  const html = readFileSync(new URL('../jesse/static/review/market.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /class="trade-balance-line/);
  const metaRow = /<div class="trade-meta-row">([\s\S]*?)<\/div>/.exec(html)?.[1] ?? '';
  assert.match(metaRow, /id="trade-balance-line" class="trade-balance-tip ratio-only"/);
  assert.equal(html.match(/id="trade-balance-line"/g)?.length, 1, 'exactly one balance element on the page');
});

test('全平 sits a little further from 做多/做空', () => {
  const closeAll = rules('.trade-btn.close-all').join(' ');
  assert.match(closeAll, /margin-top:4px/);
  assert.match(closeAll, /grid-column:1 \/ -1/, 'it still spans the whole action grid');
});
