/*
 * check-arrival-and-steps.mjs — gap 1 (arrival dates) and gap 6 (replacement
 * steps) of docs/competitor-benchmark-2026-11-16.md.
 *
 *   node scripts/check-arrival-and-steps.mjs                 static + date logic
 *   node scripts/check-arrival-and-steps.mjs --render        + the live store
 *   node scripts/check-arrival-and-steps.mjs --render 1234   + an unpublished theme
 *
 * Holds in place: the owner-approved 4 to 9 days; the range is counted from
 * today in India time (across a month end too); no arrival promise on a sold
 * out size; the three steps on the product page and the returns page.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import assert from 'node:assert/strict';

const THEME = join(dirname(fileURLToPath(import.meta.url)), '..', 'theme');
const read = (p) => readFileSync(join(THEME, p), 'utf8');
let checks = 0;
const ok = (label) => { checks++; console.log('  ok  ' + label); };

// ---- static -----------------------------------------------------------------
const schema = JSON.parse(read('config/settings_schema.json'));
const est = Object.fromEntries(schema.find((g) => g.name === 'Delivery estimate').settings.filter((s) => s.id).map((s) => [s.id, s.default]));
assert.deepEqual([est.arrival_min_days, est.arrival_max_days], [4, 9], 'the approved range is 4 to 9 days');
ok('settings default to the approved 4 to 9 days');

const pdp = read('sections/main-product-tapi.liquid');
assert.match(pdp, /data-stock-note><\/p>\s*\{% render 'tapi-arrival' %\}/, 'arrival line not under the stock note');
assert.match(pdp, /arrival\.hidden = !available/, 'a sold out size would still promise a date');
assert.doesNotMatch(pdp, /ships in 1 to 2 days/, 'the 1 to 2 day line is back: measured true for 68% of orders');
assert.match(pdp, /See full returns<\/a>\.<\/p>\s*\{% render 'tapi-replace-steps' %\}/, 'steps missing from Shipping & returns');
ok('product page: arrival under the sizes, hidden when sold out, steps in Shipping & returns');
assert.match(read('sections/main-cart-footer.liquid'), /cart != empty -%\}\{% render 'tapi-arrival' %\}/, 'cart has no arrival line');
ok('cart renders the arrival line');
const tpl = JSON.parse(read('templates/page.returns.json'));
assert.equal(tpl.sections[tpl.order[1]].type, 'tapi-replace-steps', 'returns template has no steps');
ok('returns page template carries the steps under the policy text');

// The inline script, run against fixed clocks.
const snippet = read('snippets/tapi-arrival.liquid');
const js = snippet.match(/<script>([\s\S]*?)<\/script>/)[1];
const rangeAt = (iso, min = 4, max = 9) => {
  const range = { textContent: '' };
  const el = { dataset: { min: String(min), max: String(max) }, querySelector: () => range };
  const RealDate = Date;
  class FixedDate extends RealDate { constructor(...a) { super(...(a.length ? a : [iso])); } }
  FixedDate.UTC = RealDate.UTC;
  vm.runInNewContext(js, { Date: FixedDate, Intl, document: { querySelectorAll: () => [el] } });
  return range.textContent;
};
assert.equal(rangeAt('2026-11-18T06:00:00Z'), '22 to 27 Nov');
assert.equal(rangeAt('2026-11-25T06:00:00Z'), '29 Nov to 4 Dec');
assert.equal(rangeAt('2026-11-18T20:00:00Z'), '23 to 28 Nov', '01:30 IST on the 19th counts from the 19th');
assert.equal(rangeAt('2026-12-28T06:00:00Z'), '1 to 6 Jan');
ok('the range counts from today in India time, across month and year ends');

// ---- rendered ---------------------------------------------------------------
const ri = process.argv.indexOf('--render');
if (ri < 0) { console.log(`\n${checks} checks passed (static only)`); process.exit(0); }
const themeId = /^\d+$/.test(process.argv[ri + 1] || '') ? process.argv[ri + 1] : null;
const q = (path) => `https://www.morpaankh.in${path}${path.includes('?') ? '&' : '?'}check=${Date.now()}${themeId ? '&preview_theme_id=' + themeId : ''}`;
const todayRange = rangeAt(new Date().toISOString());

const EDGE = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
const profile = mkdtempSync(join(tmpdir(), 'arrival-'));
const edge = spawn(EDGE, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile, '--no-first-run', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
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
  ws.addEventListener('message', (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, (m) => (m.error ? reject(new Error(method + ': ' + m.error.message)) : resolve(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })).result.value;
  const go = async (url) => {
    await send('Page.navigate', { url });
    await new Promise((r) => setTimeout(r, 800));
    for (let i = 0; i < 40 && (await evaluate('document.readyState')) !== 'complete'; i++) await new Promise((r) => setTimeout(r, 500));
  };
  const ARRIVAL = `(() => { const el = document.querySelector('[data-arrival]'); return el ? { text: el.textContent.replace(/\\s+/g, ' ').trim(), shown: !el.hidden && el.offsetParent !== null } : null; })()`;
  const STEPS = `[...document.querySelectorAll('.tapi-steps__item')].map((li) => li.textContent.replace(/\\s+/g, ' ').trim())`;

  for (const w of [390, 1440]) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: w < 750 });
    await go(q('/products/darpan'));
    const a = await evaluate(ARRIVAL);
    assert.ok(a && a.shown, `${w}px product page: no visible arrival line`);
    assert.equal(a.text, `Order today, usually arrives ${todayRange}`, `${w}px product page arrival text`);
    const steps = await evaluate(STEPS);
    assert.equal(steps.length, 3, `${w}px product page: ${steps.length} replacement steps`);
    assert.ok((await evaluate('document.documentElement.scrollWidth - innerWidth')) <= 0, `${w}px product page scrolls sideways`);
    ok(`${w}px product page: "${a.text}", 3 steps`);
  }
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await go(q('/products/darpan'));
  const vid = await evaluate(`fetch('/products/darpan.js').then((r) => r.json()).then((p) => (p.variants.find((v) => v.available) || {}).id)`);
  assert.ok(vid, 'no available variant to put in the cart');
  await go(q(`/cart/add?id=${vid}&quantity=1`));
  await go(q('/cart'));
  const c = await evaluate(ARRIVAL);
  assert.ok(c && c.shown && c.text.endsWith(todayRange), 'cart: no arrival line with today\'s range');
  ok(`390px cart: "${c.text}"`);
  await evaluate(`fetch('/cart/clear.js', { method: 'POST' })`);
  await go(q('/pages/refund-policy?view=returns'));
  const rs = await evaluate(STEPS);
  assert.equal(rs.length, 3, 'returns page: no steps (view=returns)');
  assert.match(rs[2], /sent out at the same time/);
  ok('returns page (view=returns): 3 steps under the policy');
  console.log(`\n${checks} checks passed`);
} finally {
  try { ws && ws.close(); } catch {}
  edge.kill();
  await new Promise((r) => setTimeout(r, 300));
  rmSync(profile, { recursive: true, force: true });
}
