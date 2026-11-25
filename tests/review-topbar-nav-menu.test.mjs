import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dir = new URL('../jesse/static/review/', import.meta.url);
const read = name => readFileSync(new URL(name, dir), 'utf8');

const html = read('market.html');
const css = read('review.css');
const js = read('market.mjs');

test('the bar carries one icon button instead of the two page links', () => {
  // The toggle is what keeps the ~44 px row from overflowing on a 1920 px window.
  const toggle = /<button id="nav-toggle" class="nav-toggle"[^>]*>/.exec(html)?.[0] ?? '';
  assert.match(toggle, /type="button"/);
  assert.match(toggle, /aria-controls="nav-menu"/);
  assert.match(toggle, /aria-expanded="false"/);
  assert.match(toggle, /aria-haspopup="menu"/);
  assert.match(toggle, /aria-label="页面导航"/);
  assert.ok(html.includes('<svg viewBox="0 0 16 16"'), 'the button holds the hamburger icon');
  assert.ok(!html.includes('class="header-links"'), 'market.html no longer has the old links block');
});

test('#nav-menu sits outside the header and keeps both links', () => {
  const headerEnd = html.indexOf('</header>');
  const menu = html.indexOf('id="nav-menu"');
  assert.ok(headerEnd > 0 && menu > headerEnd, '#nav-menu must come after </header>');
  // header.market-topbar has overflow-y:hidden, so a menu inside it would be clipped.
  assert.ok(html.indexOf('<main', menu) > menu, '#nav-menu must come before the page body');
  assert.match(html, /<nav id="nav-menu" class="nav-menu"[^>]*aria-label="页面导航"[^>]*hidden>/);
  const from = html.slice(menu, html.indexOf('</nav>', menu));
  assert.match(from, /<a id="finder-link" href="\.\/finder\.html">因子查找器<\/a>/);
  assert.match(from, /<a id="back" href="\.\/index\.html">复盘页<\/a>/);
});

test('review.css floats the menu under the bar and keeps the toggle at the far right', () => {
  const flat = css.replace(/\s+/g, ' ');
  const toggle = /\.market header\.market-topbar \.nav-toggle\{([^}]*)\}/.exec(flat)?.[1] ?? '';
  for (const rule of ['flex:none', 'order:10', 'margin-left:auto', 'width:28px', 'height:26px', 'inline-flex', 'border-radius:6px']) {
    assert.ok(toggle.includes(rule), `nav-toggle is missing ${rule}`);
  }
  const menu = /\.market \.nav-menu\{([^}]*)\}/.exec(flat)?.[1] ?? '';
  assert.ok(menu.includes('position:fixed'), 'the menu floats, so the bar never grows taller');
  assert.ok(menu.includes('top:calc(var(--market-topbar-h) + 4px)'));
  assert.ok(menu.includes('right:10px'));
  assert.ok(menu.includes('z-index:34'));
  assert.ok(/\.market \.nav-menu\[hidden\]\{display:none\}/.test(flat));
  assert.ok(/\.market \.nav-menu a\{[^}]*font-size:13px/.test(flat));
  assert.ok(/\.market \.nav-menu a:hover\{background:var\(--bg-hover\);color:var\(--accent\)\}/.test(flat));
  // Phone: the icon joins the brand row and still sits on the right.
  assert.ok(/@media\(max-width:700px\)\{[\s\S]*?\.market header\.market-topbar \.nav-toggle\{order:0;margin-left:auto\}/.test(css));
});

test('market.mjs closes the menu on a click outside it and on Escape', () => {
  assert.ok(/function setNavMenuOpen\(open\) \{[\s\S]*?menu\.hidden = !open;[\s\S]*?aria-expanded/.test(js));
  assert.ok(js.includes("$('nav-toggle').onclick = () => setNavMenuOpen($('nav-menu').hidden)"));
  assert.ok(js.includes("event.target.closest?.('#nav-toggle')"));
  const escape = /document\.addEventListener\('keydown', event => \{\s*if \(event\.key !== 'Escape'\) return;\s*if \(\$\('nav-menu'\)\.hidden\) return;\s*event\.preventDefault\(\);\s*setNavMenuOpen\(false\);/.test(js);
  assert.ok(escape, 'Escape closes an open menu');
});

test('the review pages still share one REVIEW_VERSION', () => {
  const version = /const REVIEW_VERSION = '([^']+)'/.exec(read('index.html'))?.[1];
  assert.equal(version, '20261124o');
  assert.equal(/const REVIEW_VERSION = '([^']+)'/.exec(html)?.[1], version);
});
