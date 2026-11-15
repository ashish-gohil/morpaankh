/*
 * check-cart-offer.mjs — self check for the saved-bag bar.
 *
 *   node scripts/check-cart-offer.mjs
 *
 * The bar is for one kind of visitor: someone who tapped the third cart
 * message and came back. This holds three promises in place. Everyone else
 * costs no request at all. The countdown follows the server's closing time and
 * the server's clock, not the phone's. And a closed code shows nothing.
 *
 * No framework: a DOM stub just wide enough to run the asset's IIFE.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const THEME = join(dirname(fileURLToPath(import.meta.url)), '..', 'theme');
const asset = readFileSync(join(THEME, 'assets/tapi-ux.js'), 'utf8');
const section = readFileSync(join(THEME, 'sections/tapi-cart-capture.liquid'), 'utf8');
const offers = readFileSync(join(THEME, 'assets/tapi-offers.js'), 'utf8');

const OFFER = 'https://api.example/cart-offer/';
const CODE = 'MORPAANKHBHARTI47';
const HOUR = 3600 * 1000;

let checks = 0;
const ok = (label) => { checks++; console.log('  ok  ' + label); };

assert.match(section, /"offer":\s*\{\{\s*s\.endpoint\s*\|\s*replace:\s*'\/cart-capture',\s*'\/cart-offer\/'\s*\|\s*json\s*\}\}/, 'the section no longer hands the script the offer endpoint');
ok('the section prints the offer endpoint beside the capture one');

// Two scripts decide what a private code looks like. If they drift, one of
// them starts treating a customer's code as a public one.
const pattern = /\/\^MORPAANKH\[A-Z\]\*\\d\+\$\//;
assert.match(asset, pattern, 'tapi-ux.js lost the private code pattern');
assert.match(offers, pattern, 'tapi-offers.js lost the private code pattern');
ok('both scripts recognise a private code the same way');

function el() {
  const kids = {};
  const attrs = {};
  return {
    className: '',
    innerHTML: '',
    removed: false,
    classList: { add() {}, remove() {} },
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return k in attrs ? attrs[k] : null; },
    querySelector(sel) { return (kids[sel] = kids[sel] || { textContent: '', hidden: false }); },
  };
}

function run({ cookie = '', items = 2, offer = OFFER, answer = null, status = 200, stored = null } = {}) {
  const reads = [];
  const store = stored ? { 'tapi:cart-offer': JSON.stringify(stored) } : {};
  const header = {
    bars: [],
    offsetHeight: 96,
    get firstChild() { return null; },
    querySelector(sel) { return sel === '.tapi-offerbar' ? this.bars.find((b) => !b.removed) || null : null; },
    querySelectorAll(sel) { return sel === '[data-announce]' ? this.bars.filter((b) => !b.removed) : []; },
    insertBefore(bar) { bar.remove = () => { bar.removed = true; }; this.bars.push(bar); },
  };
  const rootStyle = {};
  const sandbox = {
    document: {
      readyState: 'complete',
      cookie,
      documentElement: { style: { setProperty: (k, v) => { rootStyle[k] = v; } } },
      createElement: () => el(),
      querySelectorAll: () => [],
      querySelector: (sel) => (sel === '.section-header' ? header : null),
      getElementById: (id) =>
        id === 'tapi-cart-capture-config' ? { textContent: JSON.stringify({ enabled: true, endpoint: 'x', offer, items }) } : null,
      addEventListener: () => {},
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    sessionStorage: { getItem: (k) => store[k] || null, setItem: (k, v) => { store[k] = v; } },
    navigator: {},
    MutationObserver: class { observe() {} },
    setTimeout: () => 0,
    setInterval: () => 0,
    clearInterval: () => {},
    fetch: (url) => {
      reads.push(String(url));
      return Promise.resolve({ ok: status === 200, json: () => Promise.resolve(answer) });
    },
    PUB_SUB_EVENTS: { cartUpdate: 'cart-update' },
    subscribe: () => {},
  };
  sandbox.window = {
    matchMedia: () => ({ matches: false }),
    addEventListener: () => {},
    location: { href: 'https://www.morpaankh.in/', pathname: '/' },
  };
  const names = Object.keys(sandbox);
  // eslint-disable-next-line no-new-func
  new Function(...names, asset)(...names.map((n) => sandbox[n]));
  const settle = () => new Promise((r) => setImmediate(r));
  const bar = () => header.bars.find((b) => !b.removed) || null;
  return { reads, settle, bar, store, rootStyle };
}

// A server whose clock is years away from this machine's, to prove the page
// counts the time LEFT and never compares the server's dates to its own clock.
const live = (leftMs, savingInr = 200) => ({
  live: true,
  savingInr,
  now: '2020-01-01T00:00:00.000Z',
  endsAt: new Date(Date.parse('2020-01-01T00:00:00.000Z') + leftMs).toISOString(),
});

for (const [label, opts] of [
  ['no discount cookie', { cookie: 'cart=abc; _shopify_y=1' }],
  ['a public code', { cookie: 'discount_code=BUY2' }],
  ['a code that only starts like ours', { cookie: 'discount_code=MORPAANKH' }],
  ['a private code but an empty bag', { cookie: `discount_code=${CODE}`, items: 0 }],
  ['a private code but capture switched off', { cookie: `discount_code=${CODE}`, offer: '' }],
]) {
  const h = run(opts);
  await h.settle();
  assert.deepEqual(h.reads, [], `${label}: a request was made`);
  assert.equal(h.bar(), null, `${label}: a bar was shown`);
}
ok('no request and no bar without a private code, a bag and an endpoint');

{
  const h = run({ cookie: `a=1; discount_code=${CODE.toLowerCase()}; b=2`, answer: live(2 * HOUR) });
  await h.settle();
  assert.deepEqual(h.reads, [OFFER + CODE]);
  const bar = h.bar();
  assert.ok(bar, 'no bar for a live code');
  assert.match(bar.innerHTML, /Your bag is saved\. ₹200 off ends in/);
  assert.match(bar.innerHTML, /href="\/cart"/);
  const endsIn = Number(bar.getAttribute('data-end')) * 1000 - Date.now();
  assert.ok(Math.abs(endsIn - 2 * HOUR) < 3000, `the bar ends in ${endsIn} ms, the code in ${2 * HOUR}`);
  const shown =
    Number(bar.querySelector('[data-cd-h]').textContent) * 3600 +
    Number(bar.querySelector('[data-cd-m]').textContent) * 60 +
    Number(bar.querySelector('[data-cd-s]').textContent);
  assert.ok(shown >= 7197 && shown <= 7200, `the digits read ${shown} s with 7200 s left`);
  assert.equal(h.rootStyle['--header-height'], '96px');
  ok('a live code shows the saving and counts down the time the server says is left');
}

{
  const h = run({ cookie: `discount_code=${CODE}`, answer: { live: false } });
  await h.settle();
  assert.equal(h.reads.length, 1);
  assert.equal(h.bar(), null, 'a closed code showed a bar');
  ok('a closed code shows nothing');

  const again = run({ cookie: `discount_code=${CODE}`, stored: JSON.parse(h.store['tapi:cart-offer']), answer: live(HOUR) });
  await again.settle();
  assert.deepEqual(again.reads, [], 'a code just found closed was asked about again');
  ok('and is not asked about again on the next page');
}

{
  const h = run({ cookie: `discount_code=${CODE}`, answer: live(HOUR, 0) });
  await h.settle();
  assert.equal(h.bar(), null, 'a bar was shown with no saving to name');
  ok('no saving, no bar');
}

{
  const h = run({ cookie: `discount_code=${CODE}`, status: 502, answer: { live: false } });
  await h.settle();
  assert.equal(h.bar(), null);
  assert.equal(h.store['tapi:cart-offer'], undefined, 'a failed check was remembered as an answer');
  ok('a failed check shows nothing and is not remembered');
}

{
  const fresh = { code: CODE, at: Date.now(), live: true, saving: 150, end: Date.now() + HOUR };
  const h = run({ cookie: `discount_code=${CODE}`, stored: fresh });
  await h.settle();
  assert.deepEqual(h.reads, [], 'a fresh answer was asked for again');
  assert.match(h.bar().innerHTML, /₹150 off/);
  ok('the next page paints from the last answer without a request');

  const stale = run({ cookie: `discount_code=${CODE}`, stored: { ...fresh, at: Date.now() - 6 * 60 * 1000 }, answer: { live: false } });
  assert.ok(stale.bar(), 'the remembered bar was not painted first');
  await stale.settle();
  assert.equal(stale.reads.length, 1, 'an old answer was not checked again');
  assert.equal(stale.bar(), null, 'the bar stayed after the server said the code had closed');
  ok('an answer older than five minutes is checked again, and a closed code takes the bar down');

  const over = run({ cookie: `discount_code=${CODE}`, stored: { ...fresh, end: Date.now() - 1000 } });
  await over.settle();
  assert.equal(over.bar(), null, 'a bar was painted for a code that has ended');
  ok('a remembered code that has since ended is not painted');

  const other = run({ cookie: 'discount_code=MORPAANKHRAJ12', stored: fresh, answer: { live: false } });
  await other.settle();
  assert.deepEqual(other.reads, [OFFER + 'MORPAANKHRAJ12']);
  assert.equal(other.bar(), null, 'one code was shown the answer remembered for another');
  ok('an answer is never reused for a different code');
}

console.log(`\n${checks} checks passed`);
