/*
 * check-assurance-band.mjs — the promises band at the end of the home page,
 * and the promise bar a screen reader can now read.
 *
 *   node scripts/check-assurance-band.mjs                 static checks only
 *   node scripts/check-assurance-band.mjs --render        + the live home page
 *   node scripts/check-assurance-band.mjs --render 1234   + an unpublished theme (preview_theme_id)
 *
 * What it holds in place:
 *  - the band sits at the END of the home page (owner, 19 Nov 2026: not under
 *    the hero), just before recently viewed, which must stay last (CLS), and
 *    says what the product page badges say, from the same snippet;
 *  - the scrolling promise bar stays hidden from screen readers (it repeats
 *    every line twice) but a plain list carries each promise once;
 *  - at phone width the band fits: no sideways scroll and no tall slab
 *    pushing the wardrobe off the first screen.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const THEME = join(dirname(fileURLToPath(import.meta.url)), '..', 'theme');
const read = (p) => readFileSync(join(THEME, p), 'utf8');
const json = (p) => { const raw = read(p); return JSON.parse(raw.slice(raw.indexOf('{'))); };

let checks = 0;
const ok = (label) => { checks++; console.log('  ok  ' + label); };

// ---- static -----------------------------------------------------------------
const index = json('templates/index.json');
const at = index.order.indexOf('tapi_hero');
assert.ok(at >= 0, 'the home page has no hero');
assert.notEqual(index.sections[index.order[at + 1]]?.type, 'tapi-assurance', 'the band is back under the hero (owner removed it from there)');
const last = index.order.length - 1;
assert.equal(index.sections[index.order[last]]?.type, 'tapi-recently-viewed', 'recently viewed must stay last (the homepage CLS fix)');
assert.equal(index.sections[index.order[last - 1]]?.type, 'tapi-assurance', 'the band is not the last section before recently viewed');
ok('the band sits at the end, just before recently viewed, and not under the hero');

const band = read('sections/tapi-assurance.liquid');
assert.match(band, /render 'tapi-trust-badges',\s*layout: 'band'/, 'the band does not reuse the product page badges');
ok('the band renders the same badges snippet as the product page');

const marquee = read('snippets/trust-marquee.liquid');
assert.match(marquee, /class="tapi-marquee__track" aria-hidden="true"/, 'the animated track must stay hidden: it repeats every line');
assert.match(marquee, /<ul class="visually-hidden"[^>]*>\s*\{%-?\s*for i in items\s*-?%\}<li>\{\{ i \}\}<\/li>/, 'no screen-reader list of the promises');
ok('the promise bar has a plain list for screen readers, each line once');

// ---- rendered ---------------------------------------------------------------
const ri = process.argv.indexOf('--render');
if (ri < 0) { console.log(`\n${checks} checks passed (static only)`); process.exit(0); }
const themeId = /^\d+$/.test(process.argv[ri + 1] || '') ? process.argv[ri + 1] : null;
const url = 'https://www.morpaankh.in/?check=' + Date.now() + (themeId ? '&preview_theme_id=' + themeId : '');

const PROBE = `(() => {
  const hero = document.querySelector('.tapi-hero');
  const heroSection = hero && hero.closest('.shopify-section');
  const band = document.querySelector('.tapi-assure--band');
  const bandSection = band && band.closest('.shopify-section');
  const afterHero = !!(heroSection && heroSection.nextElementSibling === bandSection);
  const nextIsRv = !!(bandSection && bandSection.nextElementSibling && bandSection.nextElementSibling.querySelector('.tapi-rv'));
  const rows = band ? [...band.querySelectorAll('.tapi-assure__row')] : [];
  const sr = document.querySelector('.tapi-marquee ul.visually-hidden');
  return {
    band: !!band,
    afterHero,
    nextIsRv,
    rows: rows.map((r) => r.querySelector('.tapi-assure__title').textContent.trim()),
    height: band ? Math.round(bandSection.getBoundingClientRect().height) : 0,
    overflow: document.documentElement.scrollWidth - window.innerWidth,
    rowOverflow: rows.filter((r) => r.scrollWidth > r.clientWidth + 1).length,
    srItems: sr ? sr.querySelectorAll('li').length : 0,
    srHidden: sr ? !!sr.closest('[aria-hidden="true"]') : null,
    trackSpans: document.querySelectorAll('.tapi-marquee__track span').length,
  };
})()`;

const EDGE = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
const profile = mkdtempSync(join(tmpdir(), 'assure-'));
const edge = spawn(EDGE, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile,
  '--no-first-run', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
let ws;
try {
  const browserWs = await new Promise((resolve, reject) => {
    let buf = '';
    edge.stderr.on('data', (d) => { buf += d; const m = buf.match(/DevTools listening on (ws:\S+)/); if (m) resolve(m[1]); });
    edge.on('exit', () => reject(new Error('Edge exited before it was ready')));
    setTimeout(() => reject(new Error('Edge did not start in 15s')), 15000);
  });
  const targets = await (await fetch(`http://127.0.0.1:${new URL(browserWs).port}/json/list`)).json();
  ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, (m) => (m.error ? reject(new Error(method + ': ' + m.error.message)) : resolve(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true })).result.value;

  for (const [w, h, maxH] of [[360, 740, 300], [390, 844, 280], [1440, 900, 200]]) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: w < 750 });
    await send('Page.navigate', { url });
    for (let i = 0; i < 40 && (await evaluate('document.readyState')) !== 'complete'; i++) await new Promise((r) => setTimeout(r, 500));
    const r = await evaluate(PROBE);
    const label = `${w}px${themeId ? ' (preview ' + themeId + ')' : ''}`;
    assert.ok(r.band, label + ': no assurance band on the home page');
    assert.ok(!r.afterHero, label + ': the band is straight under the hero again');
    assert.ok(r.nextIsRv, label + ': the band is not just before recently viewed');
    assert.deepEqual(r.rows, ['Secure payment', 'Free delivery on prepaid orders', 'Cash on Delivery available', '7 day replacement'], label + ': the band does not carry the four product page promises');
    assert.ok(r.overflow <= 0, `${label}: the page scrolls sideways by ${r.overflow}px`);
    assert.equal(r.rowOverflow, 0, label + ': a promise is cut off inside its row');
    assert.ok(r.height <= maxH, `${label}: the band is ${r.height}px tall, over ${maxH}px`);
    assert.equal(r.srItems * 2, r.trackSpans, label + ': the screen-reader list does not carry each promise once');
    assert.equal(r.srHidden, false, label + ': the screen-reader list is itself hidden');
    ok(`${label}: band at the end (before recently viewed), ${r.height}px tall, no overflow, ${r.srItems} promises readable`);
  }
  console.log(`\n${checks} checks passed`);
} finally {
  try { ws && ws.close(); } catch {}
  edge.kill();
  await new Promise((r) => setTimeout(r, 300));
  rmSync(profile, { recursive: true, force: true });
}
