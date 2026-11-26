import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// T-sidebar-fixed-height: the watchlist card used to stretch/shrink with its siblings, so the 下单 buttons moved
// under the pointer. These are static assertions on the shipped CSS — the layout itself is verified in a browser.
const css = readFileSync(new URL('../jesse/static/review/review.css', import.meta.url), 'utf8');
const html = readFileSync(new URL('../jesse/static/review/market.html', import.meta.url), 'utf8');
const flat = css.replace(/\s+/g, ' ');

// Rules of one selector, flattened, from the CSS text. Later rules win in the cascade, so return all of them in order.
const rules = selector => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [...flat.matchAll(new RegExp(`(?:^|[{} ])${escaped}\\{([^}]*)\\}`, 'g'))].map(match => match[1].trim());
};

// Every top-level @media block, brace-counted, as { query, body } in file order. A rule's own brace pushes null, so only
// a block's closing brace writes an entry and nested rules stay whole inside the body.
const mediaBlocks = (() => {
  const blocks = [];
  const stack = [];
  for (let i = 0; i < flat.length; i += 1) {
    if (flat[i] === '{') {
      const head = flat.slice(0, i);
      const at = head.lastIndexOf('@media');
      // A rule's brace has a `}` (the previous block) between it and the last @media, a real block header does not.
      stack.push(at >= 0 && !head.slice(at).includes('}') ? { query: head.slice(at), start: i } : null);
    } else if (flat[i] === '}') {
      const entry = stack.pop();
      if (entry) blocks.push({ query: entry.query, body: flat.slice(entry.start + 1, i) });
    }
  }
  return blocks;
})();
const mediaBody = query => mediaBlocks.filter(block => block.query === query).map(block => block.body).join(' ');
const twoCol = mediaBody('@media(min-width:701px) and (max-width:1099px)');
const wide = mediaBody('@media(min-width:1100px)');

test('the desktop 自选 card has a fixed height in two columns and fills the viewport in three', () => {
  // 701..1099 px (two columns): the card keeps the fixed height that stops the 下单 buttons moving under the pointer.
  assert.ok(mediaBody('@media(min-width:701px)').includes('.market .side-col aside{flex:0 0 auto;height:clamp(220px,34vh,340px);min-height:0;max-height:none}'),
    'the two-column card must not stretch or shrink: one fixed height across rows/panels');
  // >=1100 px (three columns): the last `.market .side-col aside` rule wins the cascade and is the full-height strip.
  const last = rules('.market .side-col aside').at(-1) ?? '';
  assert.ok(wide.includes(`.market .side-col aside{${last}}`), 'the full-height aside must be the wide-desktop rule');
  assert.match(last, /grid-column:3/, 'the 自选 strip is the third column');
  assert.match(last, /height:calc\(100vh - var\(--market-topbar-h\) - 20px\)/, 'it runs from the bar to the bottom');
  assert.match(last, /max-height:calc\(100vh - var\(--market-topbar-h\) - 20px\)/);
  assert.match(last, /min-height:0/);
  // The phone layout stays stacked and must not inherit the desktop lock.
  const phone = /@media\(max-width:700px\)\{\.market \.side-col\{([^}]*)\}\}/.exec(flat)?.[1] ?? '';
  assert.ok(phone.length > 0, '@media(max-width:700px) still styles .market .side-col');
  assert.doesNotMatch(phone, /height:clamp\(/, 'phones keep their own height rules');
});

test('the trade stack puts 下单 above 持仓 and keeps the 自选 card outside it', () => {
  const stack = /<div class="trade-stack">([\s\S]*?)\n {4}<\/div>/.exec(html)?.[1] ?? '';
  assert.ok(stack.length > 0, 'market.html still wraps the right-column cards in .trade-stack');
  const trade = stack.indexOf('id="trade-panel"');
  const positions = stack.indexOf('id="positions-panel"');
  const cond = stack.indexOf('id="cond-panel"');
  assert.ok(trade >= 0 && positions >= 0 && cond >= 0, 'the stack holds 下单, 持仓 and the 条件单 popover');
  assert.ok(trade < positions, '下单 sits above 持仓 so the buttons never move when the position list grows');
  assert.ok(positions < cond, 'the 条件单 popover is the last card of the stack');
  // The 自选 card is the third column, not a card of the middle stack.
  const aside = html.indexOf('<aside id="market-aside">');
  assert.ok(aside > html.indexOf('<div class="side-col">'), 'the aside still lives inside .side-col');
  assert.ok(!stack.includes('id="market-aside"'), 'the aside is a sibling of .trade-stack');
});

test('wide desktops (>=1100px) are a three-column grid: chart | trade stack | full-height 自选', () => {
  assert.ok(wide.length > 0, '@media(min-width:1100px) exists');
  assert.match(wide, /\.market main\{grid-template-columns:minmax\(0,1fr\) 235px 220px\}/);
  assert.match(wide, /\.market\.aside-collapsed main\{grid-template-columns:minmax\(0,1fr\) 235px 84px\}/,
    'collapsing the aside only narrows the third column');
  assert.match(wide, /\.market \.side-col\{display:contents\}/, 'the stack and the aside become grid items of <main>');
  assert.match(wide, /\.market \.trade-stack\{grid-column:2;grid-row:1;display:flex/, '下单 + 持仓 is the middle column');
  assert.match(wide, /top:calc\(var\(--market-topbar-h\) \+ 8px\)/, 'the stack starts under the bar');
  assert.match(wide, /\.market \.positions-list\{max-height:360px\}/, '持仓 scrolls at the bottom of the stack');
  // Logged out / unconfigured: no empty 235 px middle column.
  assert.match(wide, /\.market main:not\(:has\(\.trade-stack>section:not\(\[hidden\]\)\)\)\{grid-template-columns:minmax\(0,1fr\) 220px\}/);
  assert.match(wide, /\.market main:not\(:has\(\.trade-stack>section:not\(\[hidden\]\)\)\) \.trade-stack\{display:none\}/);
  assert.match(wide, /\.market main:not\(:has\(\.trade-stack>section:not\(\[hidden\]\)\)\) \.side-col aside\{grid-column:2\}/);
});

test('the middle column keeps its full width when the aside is collapsed', () => {
  // The aside-collapsed shrink rules are the two-column ones only; on a wide desktop the 下单 card stays usable.
  for (const selector of ['.market.aside-collapsed .trade-panel', '.market.aside-collapsed .positions-panel', '.market.aside-collapsed .positions-summary']) {
    assert.ok(twoCol.includes(`${selector}{`), `${selector} collapses in the two-column layout`);
    assert.ok(!wide.includes(`${selector}{`), `${selector} must not shrink the middle column on a wide desktop`);
  }
  assert.match(twoCol, /\.market \.trade-stack\{display:flex;flex-direction:column;gap:12px;flex:0 0 auto;min-width:0\}/);
  assert.doesNotMatch(wide, /\.market\.aside-collapsed \.trade-actions\{display:none\}/);
});

test('the desktop 自选 head leaves room for the ‹ fold button', () => {
  // The button sits at left:4px on a desktop, so the 「自选」 tab needs 28px on the left instead.
  assert.ok(mediaBody('@media(min-width:701px)').includes('.market .aside-head{padding-left:28px;padding-right:8px}'));
  // Phones keep their own padding (the button is hidden there).
  assert.match(flat, /@media\(max-width:700px\)\{\.aside-toggle\{display:none\}\.market \.aside-head\{padding-right:8px\}/);
});

test('phones fold the trade stack into the existing order', () => {
  assert.ok(mediaBody('@media(max-width:700px)').includes('.market .trade-stack{display:contents}'),
    '.trade-stack must add no box on a phone');
  // The phone stacks 自选 (as a drawer) and the chart, exactly as before.
  assert.match(mediaBody('@media(max-width:700px)'), /\.market aside\{order:1\}/);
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

test('a 235px 持仓 card stacks info above its buttons instead of squeezing both onto one line', () => {
  // T-pos-item-layout: info + 平仓 + 条件平 on one line overlapped (BTC 空 over +28.91) and cut 开仓均价 to "0.1 ...".
  const item = rules('.pos-item').join(' ');
  assert.match(item, /flex-direction:column/, 'the card is two stacked rows, not one flex line');
  assert.match(item, /gap:4px/);
  const row = rules('.pos-item .pos-row').join(' ');
  assert.match(row, /width:100%/, 'the info row takes the whole card width');
  assert.match(row, /min-width:0/);
  // The action bar under the row: both buttons share it evenly.
  const actions = rules('.pos-actions').join(' ');
  assert.match(actions, /display:flex/);
  assert.match(actions, /gap:5px/);
  assert.match(flat, /\.pos-close,\.pos-cond-close\{[^}]*flex:1 1 0/,
    '平仓 and 条件平 split the action bar evenly');
  // No overlap left anywhere: the title and the pnl column never reflow onto each other.
  assert.match(rules('.pos-title').join(' '), /white-space:nowrap/);
  assert.match(rules('.pos-title').join(' '), /overflow:hidden/);
  assert.match(rules('.pos-right').join(' '), /flex:none/);
  assert.match(rules('.pos-right').join(' '), /white-space:nowrap/);
  // Phones keep a comfortable touch height for both buttons.
  assert.match(mediaBody('@media(max-width:700px)'), /\.pos-close,\.pos-cond-close\{min-height:36px;font-size:13px\}/);
  // The colour identity of each button is unchanged.
  assert.match(rules('.pos-close').join(' '), /color:var\(--down\)/);
  assert.match(rules('.pos-cond-close').join(' '), /color:var\(--accent\)/);
  // 平仓 (and 条件平 when the row has one) is appended to the .pos-actions bar, which is what makes the two rows real.
  const js = readFileSync(new URL('../jesse/static/review/market.mjs', import.meta.url), 'utf8');
  assert.match(js, /actions\.className = 'pos-actions'/);
  assert.match(js, /actions\.append\(closeBtn\);\s*\n\s*item\.append\(btn, actions\)/,
    '平仓 lives in the action bar, not next to the info row');
  assert.match(js, /actions\.append\(condBtn\)/);
  assert.doesNotMatch(js, /item\.append\(btn, closeBtn\)/, 'the old single-line layout is gone');
});
