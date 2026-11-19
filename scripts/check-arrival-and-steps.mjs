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
const groupDefaults = (name) => Object.fromEntries(schema.find((g) => g.name === name).settings.filter((s) => s.id).map((s) => [s.id, s.default]));
const est = groupDefaults('Delivery estimate');
assert.deepEqual([est.arrival_min_days, est.arrival_max_days], [4, 9], 'the approved range is 4 to 9 days');
assert.deepEqual([est.pin_extra_min, est.pin_extra_max], [1, 5], 'pincode allowance is transit + 1 to 5 days (37 of 40 within +5)');
assert.match(est.pin_api, /^https:\/\/[a-z0-9]+\.execute-api\.ap-south-1\.amazonaws\.com\/pin\/$/, 'pincode endpoint default');
ok('settings: 4 to 9 days, pincode transit + 1 to 5, endpoint set');
const pay = groupDefaults('Payment icons').payment_icons.split(',');
assert.deepEqual(pay, ['upi', 'google_pay', 'phonepe', 'paytm', 'visa', 'master', 'rupay', 'netbanking']);
for (const off of ['american_express', 'diners_club', 'paypal', 'apple_pay', 'klarna']) assert.ok(!pay.includes(off), `${off} is not taken at checkout`);
ok('payment marks default to what Razorpay takes (no Amex, Diners, PayPal, Apple Pay, Klarna)');

const pdp = read('sections/main-product-tapi.liquid');
assert.match(pdp, /\{%- endform -%\}[\s\S]{0,700}\{% render 'tapi-arrival', style: 'card', id: section\.id, cod: section\.settings\.payment_perks %\}\s*\{% render 'tapi-pay-icons' %\}/, 'card and marks not straight under the buy form');
assert.doesNotMatch(pdp.slice(0, pdp.indexOf('{%- endform -%}')), /render 'tapi-arrival'/, 'the card (it has its own form) is inside the product form');
assert.match(pdp, /arrival\.hidden = !available/, 'a sold out size would still promise a date');
assert.doesNotMatch(pdp, /ships in 1 to 2 days/, 'the 1 to 2 day line is back: measured true for 68% of orders');
assert.match(pdp, /See full returns<\/a>\.<\/p>\s*\{% render 'tapi-replace-steps' %\}/, 'steps missing from Shipping & returns');
ok('product page: card + marks under the buy buttons, outside the form, hidden when sold out; steps in Shipping & returns');
assert.match(read('sections/main-cart-footer.liquid'), /cart != empty -%\}\{% render 'tapi-arrival' %\}/, 'cart has no arrival line');
ok('cart renders the arrival line');
const footer = read('sections/tapi-footer.liquid');
assert.match(footer, /settings\.payment_icons/, 'footer marks not from the setting');
assert.doesNotMatch(footer, /for type in shop\.enabled_payment_types/, 'footer still loops the empty enabled_payment_types');
ok('footer marks come from the same verified setting');
const vars = read('assets/theme-variables.css');
assert.equal((vars.match(/:not\(\.tapi-eta__input\)/g) || []).length, 2, 'pincode input not excluded from both 14px field resets (iOS zooms under 16px)');
ok('pincode input is excluded from the 14px field resets');
const tpl = JSON.parse(read('templates/page.returns.json'));
assert.equal(tpl.sections[tpl.order[1]].type, 'tapi-replace-steps', 'returns template has no steps');
ok('returns page template carries the steps under the policy text');
const copy = read('snippets/tapi-arrival.liquid') + read('snippets/tapi-pay-icons.liquid') + read('assets/tapi-arrival.js');
assert.doesNotMatch(copy, /[–—]/, 'an en or em dash in customer copy');
assert.doesNotMatch(copy.replace(/Deliberately absent:[^\n]*\n[^\n]*/, ''), /ships tomorrow|within 24 hours/i, 'a dispatch promise the pickups do not support');
ok('copy: no dashes, no "ships tomorrow" or "24 hours" promise');

// The date logic, run against fixed clocks.
const js = read('assets/tapi-arrival.js');
const RealDate = Date;
const at = (iso) => { class D extends RealDate { constructor(...a) { super(...(a.length ? a : [iso])); } } D.UTC = RealDate.UTC; D.now = () => new RealDate(iso).getTime(); return D; };
const load = (iso) => {
  const win = {};
  vm.runInNewContext(js, { window: win, Date: at(iso), Intl, localStorage: { getItem: () => null, setItem() {}, removeItem() {} }, document: { querySelectorAll: () => [], addEventListener() {} } });
  return win.TapiArrival;
};
const rangeAt = (iso, min = 4, max = 9) => load(iso).range(min, max);
assert.equal(rangeAt('2026-11-18T06:00:00Z'), '22 to 27 Nov');
assert.equal(rangeAt('2026-11-25T06:00:00Z'), '29 Nov to 4 Dec');
assert.equal(rangeAt('2026-11-18T20:00:00Z'), '23 to 28 Nov', '01:30 IST on the 19th counts from the 19th');
assert.equal(rangeAt('2026-12-28T06:00:00Z'), '1 to 6 Jan');
ok('the range counts from today in India time, across month and year ends');
const A = load('2026-11-19T06:00:00Z');
const el = { dataset: { min: '4', max: '9', extraMin: '1', extraMax: '5' } };
assert.deepEqual([...A.span(el, null)], [4, 9]);
assert.deepEqual([...A.span(el, { serviceable: true, tatDays: 4 })], [5, 9], 'Delhi: Delhivery 4 days + 1 to 5');
assert.deepEqual([...A.span(el, { serviceable: true, tatDays: 8 })], [9, 13], 'Shillong: 8 + 1 to 5');
assert.deepEqual([...A.span(el, { serviceable: true, tatDays: null })], [4, 9], 'no transit answer keeps the general range');
ok('a checked pincode shows Delhivery transit + 1 to 5 days; no answer keeps 4 to 9');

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
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (expr, ms = 12000) => { for (let t = 0; t < ms; t += 300) { if (await evaluate(expr)) return true; await sleep(300); } return false; };
  const CARD = `(() => { const el = document.querySelector('.tapi-eta[data-arrival]'); if (!el) return null; const f = el.querySelector('[data-pin-form]'); const r = el.querySelector('[data-pin-result]');
    return { shown: !el.hidden && el.offsetParent !== null, steps: el.querySelectorAll('.tapi-eta__step').length, range: el.querySelector('[data-arrival-range]').textContent.trim(),
      form: !!f && !f.hidden, result: !!r && !r.hidden, to: r ? r.querySelector('.tapi-eta__to').textContent.replace(/\\s+/g, ' ').trim() : '', cod: r ? (r.querySelector('[data-pin-cod]').hidden ? '' : r.querySelector('[data-pin-cod]').textContent.trim()) : '',
      msg: (el.querySelector('[data-pin-msg]') || {}).textContent || '' }; })()`;
  const PAY = `(() => { const p = document.querySelector('.tapi-pay'); return p ? { icons: p.querySelectorAll('svg.tapi-pay__icon').length, cod: !!p.querySelector('.tapi-pay__cod'), shown: p.offsetParent !== null } : null; })()`;
  const LINE = `(() => { const el = document.querySelector('.tapi-arrival[data-arrival]'); return el ? { text: el.textContent.replace(/\\s+/g, ' ').trim(), shown: !el.hidden && el.offsetParent !== null } : null; })()`;
  const STEPS = `[...document.querySelectorAll('.tapi-steps__item')].map((li) => li.textContent.replace(/\\s+/g, ' ').trim())`;
  const submitPin = (pin) => evaluate(`(() => { const el = document.querySelector('.tapi-eta'); const i = el.querySelector('input'); i.value = '${pin}'; el.querySelector('[data-pin-form]').requestSubmit(); return true; })()`);

  for (const w of [390, 1440]) {
    await send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: w < 750 });
    await go(q('/products/darpan'));
    const c = await evaluate(CARD);
    assert.ok(c && c.shown, `${w}px product page: no visible delivery card`);
    assert.equal(c.steps, 3, `${w}px: ${c.steps} track steps`);
    assert.equal(c.range, todayRange, `${w}px: card range`);
    assert.ok(c.form && !c.result, `${w}px: pincode form not offered`);
    const p = await evaluate(PAY);
    assert.ok(p && p.shown && p.icons === 8 && !p.cod, `${w}px: payment marks ${JSON.stringify(p)} (online methods only, no COD chip)`);
    assert.equal(await evaluate(`document.querySelectorAll('.tapi-footer__pay .tapi-pay-icon').length`), 8, `${w}px: footer marks`);
    assert.equal((await evaluate(STEPS)).length, 3, `${w}px product page: replacement steps`);
    assert.ok((await evaluate('document.documentElement.scrollWidth - innerWidth')) <= 0, `${w}px product page scrolls sideways`);
    ok(`${w}px product page: card "Arrives ${c.range}", 8 marks, no COD chip, footer marks, 3 steps`);
  }

  // The pincode check, against the live /pin/ endpoint, at phone width.
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
  await go(q('/products/darpan'));
  await submitPin('12345');
  assert.equal((await evaluate(CARD)).msg, 'Enter a 6 digit pincode.');
  const api = await (await fetch('https://dqpboq7r05.execute-api.ap-south-1.amazonaws.com/pin/110001', { headers: { Origin: 'https://www.morpaankh.in' } })).json();
  const pinRange = rangeAt(new Date().toISOString(), api.tatDays + 1, api.tatDays + 5);
  await submitPin('110001');
  assert.ok(await waitFor(`!document.querySelector('[data-pin-result]').hidden`), 'no pincode result within 12s');
  let r = await evaluate(CARD);
  assert.match(r.to, /Delivery to 110001, New Delhi/);
  assert.equal(r.cod, 'Cash on Delivery available');
  assert.equal(r.range, pinRange, 'card did not switch to the pincode range');
  ok(`pincode 110001: "${r.to.replace(' Change', '')}", ${r.cod}, arrives ${r.range} (Delhivery ${api.tatDays} days + 1 to 5)`);
  await go(q('/products/darpan'));
  r = await evaluate(CARD);
  assert.ok(r.result && r.range === pinRange, 'the checked pincode is not remembered on the next visit');
  ok('the pincode is remembered on the next product page');

  const vid = await evaluate(`fetch('/products/darpan.js').then((r) => r.json()).then((p) => (p.variants.find((v) => v.available) || {}).id)`);
  assert.ok(vid, 'no available variant to put in the cart');
  await go(q(`/cart/add?id=${vid}&quantity=1`));
  await go(q('/cart'));
  let l = await evaluate(LINE);
  assert.ok(l && l.shown && l.text.endsWith(`${pinRange} (pincode 110001)`), `cart line with the pincode: ${l && l.text}`);
  ok(`390px cart: "${l.text}"`);

  await go(q('/products/darpan'));
  await evaluate(`document.querySelector('[data-pin-change]').click()`);
  r = await evaluate(CARD);
  assert.ok(r.form && !r.result && r.range === todayRange, 'Change did not bring the form and the general range back');
  ok('Change clears the pincode and restores the general range');
  await go(q('/cart'));
  l = await evaluate(LINE);
  assert.ok(l && l.shown && l.text === `Order today, usually arrives ${todayRange}`, `cart line after Change: ${l && l.text}`);
  ok(`390px cart after Change: "${l.text}"`);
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
