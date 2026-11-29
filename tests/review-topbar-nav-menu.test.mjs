import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dir = new URL('../jesse/static/review/', import.meta.url);
const read = name => readFileSync(new URL(name, dir), 'utf8');

const html = read('market.html');
const css = read('review.css');
const js = read('market.mjs');
const snapshot = read('snapshot.mjs');

test('the bar carries the nav icon instead of the two page links', () => {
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
  assert.equal(version, '20261128d');
  assert.equal(/const REVIEW_VERSION = '([^']+)'/.exec(html)?.[1], version);
});

test('#page-shot is the camera button immediately left of the nav toggle', () => {
  const actions = html.indexOf('class="bar-actions"');
  const camera = html.indexOf('id="page-shot"');
  const toggle = html.indexOf('id="nav-toggle"');
  assert.ok(actions > 0 && camera > actions, '#page-shot lives inside .bar-actions');
  assert.ok(toggle > camera, '#page-shot comes before #nav-toggle');
  const button = /<button id="page-shot" class="page-shot"[^>]*>/.exec(html)?.[0] ?? '';
  assert.match(button, /type="button"/);
  assert.match(button, /aria-label="整页截图并标注"/);
  assert.match(button, /title="整页截图并标注（保存后直接对 AI 说「看最新截图」）"/);
  const icon = html.slice(camera, html.indexOf('</button>', camera));
  assert.ok(icon.includes('<svg viewBox="0 0 16 16"'), 'the camera SVG is the button content');
  assert.ok(!/class="page-shot"[^>]*>[^<]*\S[^<]*<\/button>/.test(html), 'the button carries only the icon');
});

test('review.css keeps the camera and the nav icon together at the far right, phone included', () => {
  const flat = css.replace(/\s+/g, ' ');
  const actions = /\.market header\.market-topbar \.bar-actions\{([^}]*)\}/.exec(flat)?.[1] ?? '';
  for (const rule of ['flex:none', 'order:10', 'margin-left:auto', 'inline-flex', 'gap:4px']) {
    assert.ok(actions.includes(rule), `bar-actions is missing ${rule}`);
  }
  const camera = /\.market header\.market-topbar \.page-shot\{([^}]*)\}/.exec(flat)?.[1] ?? '';
  for (const rule of ['flex:none', 'width:28px', 'height:26px', 'padding:0', 'inline-flex', 'border-radius:6px']) {
    assert.ok(camera.includes(rule), `page-shot is missing ${rule}`);
  }
  // Phone: the single 44 px bar puts brand (0), symbol pill (1), timeframes (2), status (3), then the icon group (4) at the far right.
  assert.ok(/@media\(max-width:700px\)\{[\s\S]*?\.market header\.market-topbar \.bar-actions\{order:4;margin-left:auto\}/.test(css));
});

test('market.mjs captures the whole tab and falls back to the chart grid', () => {
  assert.ok(js.includes("$('page-shot').onclick = pageSnapshot"));
  assert.ok(/import \{[^}]*captureCurrentTab[^}]*\} from '\.\/snapshot\.mjs\?v=/.test(js));
  assert.ok(js.includes('PageCaptureUnsupported'));
  assert.ok(/canvas = await captureCurrentTab\(\)/.test(js));
  assert.ok(/canvas = pageGridFallback\(\)/.test(js));
  assert.ok(/captureGrid\(items, 2,/.test(js));
  // Only a missing API falls back; a real picker failure is reported as it is.
  assert.ok(/if \(!\(error instanceof PageCaptureUnsupported\)\) \{ status\(`整页截图失败：\$\{error\.message\}`, true\); return; \}/.test(js));
  // A cancelled picker resolves null and opens no annotator, with no error line either.
  assert.ok(/if \(!canvas\) return;/.test(js));
  assert.ok(js.includes("openAnnotator(canvas, { onSave: screenshotSaver(post, 'page-design'), fileLabel: 'page-design' })"));
});

test('captureCurrentTab grabs one browser-tab frame and releases the stream at once', () => {
  assert.ok(snapshot.includes('navigator?.mediaDevices') || snapshot.includes('globalThis.navigator?.mediaDevices'));
  assert.ok(/video: \{ displaySurface: 'browser' \}/.test(snapshot));
  assert.ok(/preferCurrentTab: true/.test(snapshot));
  assert.ok(/selfBrowserSurface: 'include'/.test(snapshot));
  assert.ok(/audio: false/.test(snapshot));
  assert.ok(/track\.stop\(\)/.test(snapshot));
  // The stream is stopped in a finally, so a drawing failure cannot leave the tab's capture light on.
  assert.ok(/finally \{\s*for \(const track of stream\?\.getTracks\?\.\(\) \?\? \[\]\) track\.stop\(\);\s*\}/.test(snapshot));
  assert.ok(/class PageCaptureUnsupported extends Error/.test(snapshot));
});
