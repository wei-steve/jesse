import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// T-mobile-single-chart: the phone's own single timeframe is a pure decision (one chart on a phone, the checked list on
// a desktop), so it is tested here directly instead of through a browser.
import { MARKET_TIMEFRAMES, MOBILE_TF_KEY, activeTimeframesFor, restoreMobileTimeframe } from
  '../jesse/static/review/market-data.mjs';

// T-mobile-layout: the phone (max-width:700px) 看行情 page was squeezing the first K-line chart into ~30 px — two bar
// rows, the 自选 card inheriting the desktop min-height and a 7-row bottom bar. The fix is 看图优先 (chart first): one
// 44 px bar with two drawers, the 自选 card as a drawer, and a compact 3-row bottom bar. These are static assertions on
// the shipped html / css / js; the layout itself is checked in a browser. Nothing here may weaken the desktop rules.
const dir = new URL('../jesse/static/review/', import.meta.url);
const read = name => readFileSync(new URL(name, dir), 'utf8');

const html = read('market.html');
const css = read('review.css');
const js = read('market.mjs');

const flat = css.replace(/\s+/g, ' ');
// Every @media(max-width:700px) block, as [start, end) indexes found by counting braces. Loading the phone rules apart
// from the desktop ones is what lets these tests prove the desktop side did not change.
const phoneRanges = (() => {
  const ranges = [];
  const stack = [];
  for (let i = 0; i < flat.length; i += 1) {
    if (flat[i] === '{') {
      const head = flat.slice(Math.max(0, i - 80), i);
      stack.push(head.includes('@media(max-width:700px)') ? i : null);
    } else if (flat[i] === '}') {
      const start = stack.pop();
      if (start !== null && start !== undefined) ranges.push([start, i]);
    }
  }
  return ranges;
})();
const inPhone = index => phoneRanges.some(([start, end]) => index > start && index < end);

// All declarations of one selector, in file order (later rules win in the cascade).
const allRules = selector => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return [...flat.matchAll(new RegExp(`(?:^|[{} ])${escaped}\\{([^}]*)\\}`, 'g'))]
    .map(match => ({
      body: match[1].trim(),
      // The match may consume the block's opening brace; measure from the selector, not from the brace.
      phone: inPhone(match.index + (match[0][0] === '{' ? 1 : 0)),
    }));
};
const rules = (selector, phone) => allRules(selector).filter(entry => entry.phone === phone).map(entry => entry.body);
const anyRule = selector => allRules(selector).map(entry => entry.body);
const rule = (selector, phone = false) => rules(selector, phone).at(-1) ?? '';
const phoneRule = selector => rule(selector, true);
const declared = (selector, declaration) => anyRule(selector).some(body => body.includes(declaration));

test('the bar carries the two phone-only buttons and the aside has an id to open', () => {
  assert.match(html, /<button id="m-mobile-sym"[^>]*>/);
  assert.match(html, /<button id="m-mobile-tools"[^>]*>/);
  // aria-controls has to point at a real element, so the watchlist card finally has an id.
  assert.match(html, /<aside id="market-aside">/);
  const sym = /<button id="m-mobile-sym"[^>]*>([^<]*)<\/button>/.exec(html);
  assert.ok(sym, '#m-mobile-sym is a one-line button');
  assert.match(sym[1], /▾/, 'the pill carries the drop-down caret');
  const tools = /<button id="m-mobile-tools"[^>]*>([^<]*)<\/button>/.exec(html);
  assert.match(tools?.[1] ?? '', /⚙/);
});

test('both phone buttons start closed and declare what they open', () => {
  const sym = /<button id="m-mobile-sym"[^>]*>/.exec(html)?.[0] ?? '';
  assert.match(sym, /type="button"/);
  assert.match(sym, /aria-expanded="false"/);
  assert.match(sym, /aria-controls="market-aside"/);
  const tools = /<button id="m-mobile-tools"[^>]*>/.exec(html)?.[0] ?? '';
  assert.match(tools, /type="button"/);
  assert.match(tools, /aria-expanded="false"/);
  assert.match(tools, /aria-controls="m-form"/);
  assert.match(tools, /aria-label="行情与数据源设置"/);
});

test('the pill follows the brand and the ⚙ sits in .bar-actions left of the camera', () => {
  const brand = html.indexOf('<div class="mt-brand">');
  const sym = html.indexOf('id="m-mobile-sym"');
  const form = html.indexOf('id="m-form"');
  assert.ok(brand > 0 && sym > brand, '#m-mobile-sym comes right after .mt-brand');
  assert.ok(form > sym, 'the toolbar follows the pill');
  const actions = html.indexOf('class="bar-actions"');
  const tools = html.indexOf('id="m-mobile-tools"');
  const camera = html.indexOf('id="page-shot"');
  assert.ok(actions > 0 && tools > actions, '#m-mobile-tools lives inside .bar-actions');
  assert.ok(camera > tools, 'the ⚙ sits immediately left of the camera');
});

test('review.css keeps both phone buttons hidden on a desktop', () => {
  // The two buttons are the phone's replacement for the toolbar, not extra desktop controls.
  assert.deepEqual(rules('#m-mobile-sym,#m-mobile-tools', false), ['display:none']);
  assert.equal(rules('#m-mobile-sym,#m-mobile-tools', true).length, 0, 'the phone block re-displays them by id');
  // The desktop bar itself is untouched.
  const desktopBar = rule('.market header.market-topbar');
  for (const property of ['height:var(--market-topbar-h)', 'min-height:var(--market-topbar-h)', 'flex-wrap:nowrap', 'overflow-x:auto']) {
    assert.ok(desktopBar.includes(property), `the desktop bar lost ${property}`);
  }
  assert.ok(flat.includes(':root{--market-topbar-h:44px}'));
});

test('the phone bar is one 44 px row that scrolls the 周期 strip instead of wrapping', () => {
  const bar = rules('.market header.market-topbar', true).find(body => body.includes('height:44px')) ?? '';
  for (const property of ['height:44px', 'min-height:44px', 'max-height:44px', 'flex-wrap:nowrap', 'padding:0 8px', 'gap:6px', 'overflow:hidden']) {
    assert.ok(bar.includes(property), `the phone bar is missing ${property}`);
  }
  // A logged-out page still appends the login box to this row, and that box needs two lines to stay usable.
  const login = phoneRule('.market header.market-topbar:has(.login-form)');
  for (const property of ['height:auto', 'max-height:none', 'flex-wrap:wrap']) {
    assert.ok(login.includes(property), `the login exception is missing ${property}`);
  }
  // The brand text is dropped: the pill carries the instrument and the price.
  assert.ok(phoneRule('.market header.market-topbar .mt-brand h1,.market header.market-topbar .mt-brand p').includes('display:none'));
  // The two phone buttons are real bar controls now.
  const pill = phoneRule('#m-mobile-sym');
  for (const property of ['display:inline-flex', 'white-space:nowrap', 'font-variant-numeric:tabular-nums']) {
    assert.ok(pill.includes(property), `the 自选 pill is missing ${property}`);
  }
  const gear = phoneRule('#m-mobile-tools');
  for (const property of ['display:inline-flex', 'width:28px', 'height:26px']) {
    assert.ok(gear.includes(property), `the ⚙ button is missing ${property}`);
  }
});

test('phones show only the 周期 strip in the bar and the whole toolbar as a drawer', () => {
  const closed = rules('.market:not(.mobile-controls-open) #m-form', true).find(body => body.includes('flex:1 1 auto')) ?? '';
  for (const property of ['flex:1 1 auto', 'min-width:0', 'padding:0', 'border:0', 'background:transparent', 'overflow-x:auto', 'overflow-y:hidden', 'flex-wrap:nowrap']) {
    assert.ok(closed.includes(property), `the closed toolbar is missing ${property}`);
  }
  assert.ok(phoneRule('.market:not(.mobile-controls-open) #m-form>:not(#m-timeframes)').includes('display:none'),
    'every control except the 周期 strip is folded away');
  const open = phoneRule('.market.mobile-controls-open #m-form');
  for (const property of ['position:fixed', 'top:44px', 'left:0', 'right:0', 'z-index:46', 'max-height:65vh', 'overflow-y:auto', 'flex-wrap:wrap', 'padding:10px 12px', 'background:var(--bg-card)', 'border-bottom:1px solid var(--border)']) {
    assert.ok(open.includes(property), `the open toolbar is missing ${property}`);
  }
});

test('the phone 自选 card is a drawer that takes no room while closed', () => {
  // The desktop min-height:min(260px,40vh) is what pushed the first chart down on a phone.
  const closed = phoneRule('.market .side-col aside');
  for (const property of ['display:none', 'min-height:0', 'max-height:none', 'height:auto']) {
    assert.ok(closed.includes(property), `the closed 自选 card is missing ${property}`);
  }
  const open = phoneRule('.market.mobile-watch-open .side-col aside');
  for (const property of ['display:flex', 'position:fixed', 'top:44px', 'left:0', 'right:0', 'z-index:45', 'max-height:65vh', 'border-radius:0 0 12px 12px']) {
    assert.ok(open.includes(property), `the open 自选 drawer is missing ${property}`);
  }
  // Inside the drawer the list is a normal vertical list, not the old sideways strip of 190 px blocks.
  const list = phoneRule('.market.mobile-watch-open #watchlist');
  for (const property of ['flex-direction:column', 'overflow-y:auto', 'overflow-x:hidden']) {
    assert.ok(list.includes(property), `the drawer's 自选 list is missing ${property}`);
  }
  const row = phoneRule('.market.mobile-watch-open .watch-row');
  assert.ok(row.includes('width:100%') && row.includes('min-width:0'));
  // The desktop fixed-height lock stays inside its own media query.
  assert.match(css, /@media\(min-width:701px\)\{[\s\S]*?\.market \.side-col aside\{flex:0 0 auto;height:clamp\(220px,34vh,340px\)/);
});

test('the first chart fills the space between the bar and the bottom 下单 bar', () => {
  // T-mobile-single-chart: one full-width chart, so its host is what is left of the viewport under the bar and above
  // the trade bar (and never under 300 px).
  assert.ok(declared('.market .chart-host', 'height:max(300px,calc(100svh - var(--trade-bar-h,190px) - 104px))'));
  const main = phoneRule('.market main');
  assert.ok(main.includes('padding:4px 4px calc(var(--trade-bar-h,190px) + 4px)'), `phone main: ${main}`);
  assert.ok(main.includes('gap:4px'));
});

test('the phone chart-grid has no side margin, so the candles get the whole width', () => {
  // The old 18 + 26 px blank strip was a place to start a page scroll beside the cards; with a single full-width chart
  // there is nothing to scroll beside, so those 44 px go back to the chart.
  assert.deepEqual(rules('.market .chart-grid', true), ['margin-left:0;margin-right:0;gap:0']);
  // The desktop grid rules are untouched (the flat 2-column grid and its 700 px single column stay).
  assert.ok(flat.includes('.chart-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}'));
  assert.ok(flat.includes('.chart-grid{grid-template-columns:1fr}'));
  assert.equal(rules('.market .chart-grid', false).length, 0, 'no desktop rule gives the chart-grid a margin');
});

test('the phone bar hides the brand and never clips the 自选 pill on the left', () => {
  assert.equal(phoneRule('.market header.market-topbar .mt-brand'), 'display:none');
  const pill = phoneRule('#m-mobile-sym');
  for (const property of ['flex:none', 'justify-content:flex-start', 'max-width:none', 'padding:0 7px', 'font-size:12px']) {
    assert.ok(pill.includes(property), `the 自选 pill is missing ${property}`);
  }
  // The desktop pill stays hidden, as before.
  assert.ok(rules('#m-mobile-sym,#m-mobile-tools', false).includes('display:none'));
});

test('the phone 周期 strip is a single-choice row of pills', () => {
  const button = phoneRule('.mobile-tf-btn');
  for (const property of ['border:1px solid var(--border-control)', 'background:var(--bg-card)', 'color:var(--text-muted)',
    'padding:3px 7px', 'font-size:12px', 'line-height:1.2', 'border-radius:7px', 'white-space:nowrap', 'flex:none']) {
    assert.ok(button.includes(property), `the pill is missing ${property}`);
  }
  const pressed = phoneRule('.mobile-tf-btn[aria-pressed=true]');
  for (const property of ['background:var(--bg-hover)', 'border-color:var(--accent)', 'color:var(--accent)', 'font-weight:700']) {
    assert.ok(pressed.includes(property), `the pressed pill is missing ${property}`);
  }
  // Phone-only: the desktop strip keeps its checkboxes.
  assert.equal(rules('.mobile-tf-btn', false).length, 0);
  assert.ok(js.includes("'mobile-tf-btn'"), 'paintTimeframes builds the pills');
  assert.ok(js.includes("setAttribute('aria-pressed'"), 'a pill reports whether it is the drawn one');
});

test('market.mjs draws the rendered timeframes, not the desktop list', () => {
  const render = /async function render\(\) \{[\s\S]*?\n\}/.exec(js)?.[0] ?? '';
  assert.ok(render.includes('const ordered = [...renderedTimeframes()]'), `render builds from renderedTimeframes(): ${render}`);
  assert.ok(render.includes('panels = ordered.map('), 'one panel per rendered timeframe — exactly one on a phone');
  assert.ok(js.includes('const renderedTimeframes = () => activeTimeframesFor('), 'the helper is defined once');
  assert.ok(js.includes('mobile: isMobileChartMode(), mobileTf, desktopTimeframes: timeframes'),
    'it reads the phone state and the desktop list');
  // Both the network stream and the one-off probe ask for what is on screen.
  const kline = /function klineStreamFor\(\) \{[\s\S]*?\n\}/.exec(js)?.[0] ?? '';
  assert.ok(kline.includes('renderedTimeframes()'), `the kline stream follows the screen: ${kline}`);
  const openSelection = /async function openSelection\([\s\S]*?\n\}/.exec(js)?.[0] ?? '';
  assert.ok(openSelection.includes('renderedTimeframes()[0]'), 'the probe asks for the drawn timeframe');
  // The phone choice lives in its own key and the breakpoint rebuilds both strip and charts.
  assert.ok(js.includes("mobileQuery?.addEventListener?.('change', () => { paintTimeframes(); render(); })"));
});

test('the collapsed phone bar is 3 compact rows and 全平 sits beside 条件单', () => {
  const panel = phoneRule('.market .trade-panel');
  assert.ok(panel.includes('padding:6px 8px calc(6px + env(safe-area-inset-bottom))'));
  assert.ok(panel.includes('gap:5px'));
  // 做多 / 数量 / 做空 on one row of a 6-column grid.
  const body = phoneRule('.trade-panel:not(.expanded) .trade-body');
  assert.ok(body.includes('grid-template-columns:repeat(6,minmax(0,1fr))'), `collapsed body grid: ${body}`);
  assert.ok(body.includes('gap:5px'));
  assert.ok(phoneRule('.trade-panel:not(.expanded) .trade-btn.long').includes('grid-column:1 / span 2'));
  assert.ok(phoneRule('.trade-panel:not(.expanded) .trade-qty-input').includes('grid-column:3 / span 2'));
  assert.ok(phoneRule('.trade-panel:not(.expanded) .trade-btn.short').includes('grid-column:5 / span 2'));
  // 0.01 / 1/3 / 半量 / 全量 pressed into ~32 px.
  const ratio = phoneRule('.trade-panel:not(.expanded) .trade-ratio-btn').replace(/\s+/g, '');
  assert.ok(ratio.includes('min-height:32px') && ratio.includes('font-size:13px'), `ratio row: ${ratio}`);
  // Row three: 全平 (left half) and 条件单 (right half) share the width.
  const closeAll = phoneRule('.trade-panel:not(.expanded) .trade-btn.close-all');
  assert.ok(closeAll.includes('grid-column:1 / span 3'), `全平 row: ${closeAll}`);
  assert.ok(closeAll.includes('margin-top:0'));
  assert.ok(phoneRule('.trade-panel:not(.expanded) .trade-btn.close-all small').includes('display:none'),
    'the ⇧Q hint is meaningless on a phone');
  const cond = phoneRule('.trade-panel:not(.expanded) .cond-entry-row');
  assert.ok(cond.includes('grid-column:4 / span 3'), `条件单 row: ${cond}`);
  assert.ok(cond.includes('grid-template-columns:1fr'));
  assert.ok(phoneRule('.trade-panel:not(.expanded) .cond-entry-btn').includes('min-height:34px'));
  // The head is one line, the drag handle and the empty status line are gone.
  assert.ok(phoneRule('.market .trade-title').includes('display:none'));
  assert.ok(phoneRule('.trade-handle').includes('display:none'));
  const status = phoneRule('.market .trade-status:empty');
  assert.ok(status.includes('display:none') && status.includes('min-height:0'), `empty status: ${status}`);
  assert.ok(phoneRule('.trade-expand').includes('display:inline-block'));
  const summary = phoneRule('.trade-summary');
  assert.ok(summary.includes('min-height:26px') && summary.includes('font-size:12px'), `汇总 row: ${summary}`);
  const liveToggle = phoneRule('.trade-head .trade-live-toggle');
  assert.ok(liveToggle.includes('font-size:12px'), `实盘 switch on the phone: ${liveToggle}`);
  assert.ok(phoneRule('.trade-head .trade-live-toggle input').includes('width:16px'));
});

test('market.mjs keeps the pill text in step with the newest price', () => {
  assert.ok(/function paintMobileSymbol\(price\) \{[\s\S]*?\$\('m-mobile-sym'\)[\s\S]*?\n\}/.test(js), 'paintMobileSymbol writes the pill');
  assert.ok(/rowLabel\(\{ source, symbol \}\)/.test(js), 'the pill shows the short instrument name');
  assert.ok(/fmtYield\(price\) : fmtPrice\(price\)/.test(js), 'a yield prints as a yield, a price as a price');
  assert.ok(/\} ▾`/.test(js), 'the caret is part of the pill text');
  // Repainted wherever the price is: the same function that paints #m-last.
  const lastPrice = /function paintLastPrice\(\) \{[\s\S]*?\n\}/.exec(js)?.[0] ?? '';
  assert.ok(lastPrice.includes('paintMobileSymbol(price)'), 'paintLastPrice drives the pill too');
});

test('market.mjs toggles the two phone drawers and only one at a time', () => {
  assert.ok(/const MOBILE_WATCH_CLASS = 'mobile-watch-open'/.test(js));
  assert.ok(/const MOBILE_CONTROLS_CLASS = 'mobile-controls-open'/.test(js));
  assert.ok(/\$\('m-mobile-sym'\)\.onclick = \(\) => toggleMobileDrawer\('watch'\)/.test(js));
  assert.ok(/\$\('m-mobile-tools'\)\.onclick = \(\) => toggleMobileDrawer\('controls'\)/.test(js));
  const drawer = /function setMobileDrawer\(which, open\) \{[\s\S]*?\n\}/.exec(js)?.[0] ?? '';
  assert.ok(drawer.includes('document.body.classList.toggle(own, open)'), 'a drawer is a body class');
  assert.ok(drawer.includes("setAttribute('aria-expanded', String(open))"), 'the button reports its state');
  assert.ok(drawer.includes("document.body.classList.remove('pos-open')"), 'the 持仓 sheet closes');
  assert.ok(drawer.includes('setCondListOpen(false)'), 'the 条件单 sheet closes');
  const close = /function closeMobileDrawers\(\) \{[\s\S]*?\n\}/.exec(js)?.[0] ?? '';
  assert.ok(close.includes('MOBILE_WATCH_CLASS, MOBILE_CONTROLS_CLASS'), 'both drawers close together');
});

test('market.mjs closes the phone drawers whenever another surface takes over', () => {
  // A pick in the 自选 drawer must show the chart at once.
  const openSelection = /async function openSelection\([\s\S]*?\n\}/.exec(js)?.[0] ?? '';
  assert.ok(openSelection.includes('closeMobileDrawers();'), 'picking an instrument closes the drawer');
  // 指标 / 说明: their drawer hangs under the bar, so the control drawer has to go.
  assert.ok(/\$\('open-settings'\)\.onclick = \(\) => \{[\s\S]*?if \(open\) closeMobileDrawers\(\);/.test(js));
  assert.ok(/\$\('notice-toggle'\)\.onclick = \(\) => \{[\s\S]*?if \(open\) closeMobileDrawers\(\);/.test(js));
  // 持仓 / 条件单 open as their own bottom sheets.
  assert.ok(/if \(open\) \{ closeMobileDrawers\(\); setCondListOpen\(false\); \}/.test(js));
  assert.ok(/if \(condListOpen\) \{ closeMobileDrawers\(\);/.test(js));
  // Escape and a tap on the page body close them.
  assert.ok(/if \(event\.key !== 'Escape' \|\| !mobileDrawerOpen\(\)\) return;\s*closeMobileDrawers\(\);/.test(js));
  assert.ok(/if \(event\.target\.closest\?\.\('main, \.review'\)\) closeMobileDrawers\(\);/.test(js));
  assert.ok(/event\.target\.closest\?\.\('#m-mobile-sym, #m-mobile-tools, #market-aside, #m-form'\)/.test(js),
    'a tap inside a drawer never closes it');
});

// --- The phone's single timeframe (pure) ---------------------------------------------------------------------------

test('the phone key is its own localStorage entry, apart from the desktop list', () => {
  assert.equal(MOBILE_TF_KEY, 'jesse.market.mobileTf.v1');
  // The desktop key keeps the multi-timeframe list; the phone never writes into it.
  assert.notEqual(MOBILE_TF_KEY, 'jesse.market.timeframes.v1');
});

test('restoreMobileTimeframe keeps a drawable choice and otherwise inherits the desktop one', () => {
  for (const tf of MARKET_TIMEFRAMES) assert.equal(restoreMobileTimeframe(tf, ['4h', '1h']), tf);
  // A broken / missing / unknown saved value falls back to the desktop list's first timeframe…
  for (const saved of [null, undefined, '', '2h', '15', 42, {}]) {
    assert.equal(restoreMobileTimeframe(saved, ['4h', '1h', '15m', '5m']), '4h');
  }
  // …and to 15m when even that is unusable.
  for (const desktop of [undefined, null, [], ['2h'], '4h']) {
    assert.equal(restoreMobileTimeframe(null, desktop), '15m');
  }
  assert.equal(restoreMobileTimeframe(' 1h ', ['4h']), '1h', 'the saved value is trimmed');
});

test('activeTimeframesFor returns exactly one timeframe on a phone and the whole list on a desktop', () => {
  const desktop = ['4h', '1h', '15m', '5m'];
  assert.deepEqual(activeTimeframesFor({ mobile: true, mobileTf: '5m', desktopTimeframes: desktop }), ['5m']);
  // An unusable phone value still yields one chart, not four.
  assert.deepEqual(activeTimeframesFor({ mobile: true, mobileTf: 'nope', desktopTimeframes: desktop }), ['4h']);
  assert.deepEqual(activeTimeframesFor({ mobile: false, mobileTf: '5m', desktopTimeframes: desktop }), desktop);
  // Nothing is copied back into (or reordered in) the desktop array.
  const copy = activeTimeframesFor({ mobile: true, mobileTf: '5m', desktopTimeframes: desktop });
  copy[0] = '1D';
  copy.push('1W');
  assert.deepEqual(desktop, ['4h', '1h', '15m', '5m'], 'the desktop list is never mutated');
  const desktopCopy = activeTimeframesFor({ mobile: false, desktopTimeframes: desktop });
  desktopCopy.push('1D');
  assert.deepEqual(desktop, ['4h', '1h', '15m', '5m'], 'the desktop answer is a copy too');
  // A page with no saved list at all still draws one chart.
  assert.deepEqual(activeTimeframesFor({ mobile: true }), ['15m']);
});

// --- Foldable bottom 下单 bar + one-row phone top bar (T-mobile-trade-collapse) -------------------------------------

test('phones get a 收起 / 下单 fold button the desktop never shows', () => {
  assert.match(html,
    /<button type="button" id="trade-collapse" class="trade-collapse" aria-expanded="true" aria-label="收起下单面板">收起 ▾<\/button>/);
  // Desktop: display:none, so no wide-screen layout (and no desktop test above) can move.
  assert.deepEqual(rules('.trade-collapse', false), ['display:none']);
  const button = rules('.trade-collapse', true).find(body => body.includes('display:inline-block')) ?? '';
  for (const property of ['display:inline-block', 'padding:2px 7px', 'font-size:11px', 'border-radius:6px', 'white-space:nowrap']) {
    assert.ok(button.includes(property), `the fold button is missing ${property}`);
  }
});

test('a folded phone bar is one row of badge + 汇总 + health dot + 下单 ▴', () => {
  const panel = phoneRule('.market .trade-panel.collapsed');
  for (const property of ['flex-direction:row', 'align-items:center', 'gap:6px', 'padding:5px 8px calc(5px + env(safe-area-inset-bottom))']) {
    assert.ok(panel.includes(property), `the folded bar is missing ${property}`);
  }
  // The head's children become items of that one row.
  assert.equal(phoneRule('.trade-panel.collapsed .trade-head'), 'display:contents');
  // Everything that needs height goes: the qty/action body (it also holds the gate, checks and status) plus the two
  // header controls that only make sense in the open bar.
  const hideBody = /\.trade-panel\.collapsed \.trade-body,(?:[^{}]*)\{([^}]*)\}/.exec(flat);
  assert.ok(hideBody, 'the folded bar hides the qty/action body');
  for (const selector of ['.trade-body', '.trade-expand', '.trade-live-toggle', '.trade-unconfigured']) {
    assert.ok(hideBody[0].includes(`.trade-panel.collapsed ${selector}`), `${selector} is gone while folded`);
  }
  assert.equal(hideBody[1].trim(), 'display:none');
  assert.ok(inPhone(hideBody.index), 'the folded rules stay inside the phone media query');
  // Only the dot survives: 「在线」 and 往返 ms would eat the 汇总 width.
  assert.equal(phoneRule('.trade-panel.collapsed .trade-health-text'), 'display:none');
  for (const [selector, order] of [['.trade-panel.collapsed .trade-title-group', 'order:1'],
    ['.trade-panel.collapsed .trade-summary', 'order:2'],
    ['.trade-panel.collapsed .trade-health-group', 'order:3'],
    ['.trade-panel.collapsed .trade-collapse', 'order:4']]) {
    assert.ok(phoneRule(selector).includes(order), `${selector} keeps its place in the one row`);
  }
  const open = phoneRule('.trade-panel.collapsed .trade-collapse');
  for (const property of ['background:var(--accent)', 'border-color:var(--accent)', 'color:var(--text-on-accent)',
    'font-weight:600', 'padding:4px 10px', 'font-size:12px']) {
    assert.ok(open.includes(property), `the 下单 ▴ button is missing ${property}`);
  }
});

test('the phone top bar drops the healthy #status chip so the 周期 strip keeps its width', () => {
  assert.deepEqual(rules('.market header.market-topbar #status:not(.error)', true), ['display:none']);
  // Phone-only, and a failure still speaks: the .error chip and the desktop chip are untouched.
  assert.equal(rules('.market header.market-topbar #status:not(.error)', false).length, 0);
  assert.ok(flat.includes('.market header.market-topbar #status.error{background:var(--bg-error)'));
  assert.ok(flat.includes('.market header.market-topbar #status{flex:none;max-width:200px'));
});

test('market.mjs folds the bar, remembers it, and resizes the charts on every height change', () => {
  assert.ok(js.includes("const TRADE_COLLAPSED_KEY = 'jesse.market.tradeCollapsed.v1'"));
  assert.ok(js.includes("const collapseBtn = $('trade-collapse')"));
  const bind = /function bindTradePanel\(\) \{[\s\S]*?\n\}/.exec(js)?.[0] ?? '';
  assert.ok(bind, 'bindTradePanel is where the fold lives');
  // The fold itself: one class on the panel, the details closed with it, the button reporting its state.
  assert.ok(bind.includes('barPanel.classList.toggle(\'collapsed\', tradeBarCollapsed)'));
  assert.ok(bind.includes("if (tradeBarCollapsed && barPanel.classList.contains('expanded')) setExpanded(false);"));
  assert.ok(bind.includes("collapseBtn.textContent = tradeBarCollapsed ? '下单 ▴' : '收起 ▾';"));
  assert.ok(bind.includes("collapseBtn.setAttribute('aria-expanded', String(!tradeBarCollapsed));"));
  assert.ok(bind.includes("aria-label', tradeBarCollapsed ? '展开下单面板' : '收起下单面板'"));
  // The choice survives a reload…
  assert.ok(bind.includes("let tradeBarCollapsed = read(TRADE_COLLAPSED_KEY) === '1';"), 'the saved choice is restored');
  assert.ok(bind.includes("write(TRADE_COLLAPSED_KEY, tradeBarCollapsed ? '1' : '0');"));
  assert.ok(bind.includes('collapseBtn.onclick = () => setTradeCollapsed(!tradeBarCollapsed);'));
  // …and the charts are redrawn at the bar's new height (the phone chart height is a calc() of --trade-bar-h, so a
  // ResizeObserver on the chart host does not fire by itself).
  assert.ok(bind.includes('panel.chart?.resize(panel.host.clientWidth, mainChartHeight(panel))'));
  assert.ok(bind.includes('requestAnimationFrame(resizeCharts)'));
  assert.ok(bind.includes("document.documentElement.style.setProperty('--trade-bar-h', `${measureBarHeight()}px`)"),
    'the fold re-measures the bar height');
  // The ResizeObserver only redraws when the measured height really moved.
  assert.ok(bind.includes('if (h === lastBarHeight) return;'));
  assert.ok(bind.includes('lastBarHeight = h;'));
});

test('使用说明 drawer can always be closed: ✕ inside it, a tap outside and Escape (the 说明 button folds away on a phone)', () => {
  const drawer = html.slice(html.indexOf('id="market-notice"'), html.indexOf('</section>', html.indexOf('id="market-notice"')));
  assert.match(drawer, /<button id="notice-close"[^>]*>✕ 关闭<\/button>/);
  assert.match(js, /\$\('notice-close'\)\.onclick = \(\) => setNoticeOpen\(false\);/);
  assert.match(js, /if \(\$\('market-notice'\)\.hidden\) return;\s*if \(event\.target\.closest\?\.\('#market-notice, #notice-toggle'\)\) return;\s*setNoticeOpen\(false\);/);
  assert.match(js, /event\.key !== 'Escape' \|\| \$\('market-notice'\)\.hidden\) return;[\s\S]{0,60}setNoticeOpen\(false\);/);
  assert.match(css, /\.market \.notice-close\{position:sticky;top:0/);
});

test('日线换线 is not hidden on a phone: it sits in the ⚙ toolbar drawer, so it costs no chart height', () => {
  assert.doesNotMatch(css, /label:has\(#m-day-boundary\)[^{]*\{display:none\}/);
});
