/*
 * check-cart-count.mjs — self check for the bottom nav's cart bubble.
 *
 *   node scripts/check-cart-count.mjs
 *
 * tapi-ux.js used to read /cart.js on every page view to set a number the
 * server had already printed. This holds the fix in place: nothing is read on
 * load, and the bubble still follows the cart when it really changes.
 *
 * No framework: a DOM stub just wide enough to run the asset's IIFE.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';

const THEME = join(dirname(fileURLToPath(import.meta.url)), '..', 'theme');
const asset = readFileSync(join(THEME, 'assets/tapi-ux.js'), 'utf8');
const nav = readFileSync(join(THEME, 'snippets/tapi-bottom-nav.liquid'), 'utf8');

let checks = 0;
const ok = (label) => { checks++; console.log('  ok  ' + label); };

// The whole fix rests on the server printing the count. If that line goes,
// the bubble is blank until something changes the cart.
assert.match(nav, /data-cart-count[^>]*>\s*\{\{\s*cart\.item_count\s*\}\}/, 'the bottom nav no longer prints cart.item_count');
ok('the bottom nav prints the count on the server');

function run({ itemCount = 3 } = {}) {
  const reads = [];
  const winHandlers = {};
  const subs = {};
  const bubble = {
    textContent: '0',
    hidden: true,
    toggleAttribute(name, on) { if (name === 'hidden') this.hidden = on; },
  };
  const sandbox = {
    document: {
      readyState: 'complete',
      querySelectorAll: (sel) => (sel === '[data-cart-count]' ? [bubble] : []),
      querySelector: () => null,
      getElementById: () => null,
      addEventListener: () => {},
    },
    localStorage: { getItem: () => null, setItem: () => {} },
    navigator: {},
    MutationObserver: class { observe() {} },
    setTimeout: () => 0,
    setInterval: () => 0,
    clearInterval: () => {},
    fetch: (url) => {
      reads.push(String(url));
      return Promise.resolve({ json: () => Promise.resolve({ item_count: itemCount }) });
    },
    // pubsub.js and constants.js, as the stock theme defines them.
    PUB_SUB_EVENTS: { cartUpdate: 'cart-update' },
    subscribe: (name, cb) => { (subs[name] = subs[name] || []).push(cb); },
  };
  sandbox.window = {
    matchMedia: () => ({ matches: false }),
    addEventListener: (name, cb) => { (winHandlers[name] = winHandlers[name] || []).push(cb); },
    location: { href: 'https://www.morpaankh.in/', pathname: '/' },
  };
  const names = Object.keys(sandbox);
  // eslint-disable-next-line no-new-func
  new Function(...names, asset)(...names.map((n) => sandbox[n]));
  const settle = () => new Promise((r) => setImmediate(r));
  const publish = (data) => (subs['cart-update'] || []).forEach((cb) => cb(data));
  const pageshow = (persisted) => (winHandlers.pageshow || []).forEach((cb) => cb({ persisted }));
  return { reads, bubble, settle, publish, pageshow };
}

{
  const h = run();
  await h.settle();
  assert.deepEqual(h.reads, [], 'the cart was read on page load');
  ok('nothing is read on page load');
}

{
  // The cart page hands over the whole cart, so the number is already there.
  const h = run();
  h.publish({ source: 'cart-items', cartData: { item_count: 5 } });
  await h.settle();
  assert.equal(h.bubble.textContent, 5);
  assert.equal(h.bubble.hidden, false);
  assert.deepEqual(h.reads, [], 'a cart update that carried the count still cost a read');
  ok('a cart page change sets the bubble with no read');

  h.publish({ source: 'cart-items', cartData: { item_count: 0 } });
  assert.equal(h.bubble.hidden, true, 'an emptied cart left the bubble showing');
  ok('an emptied cart hides the bubble');
}

{
  // An add-to-cart hands over only the added line, so the count has to be read.
  const h = run({ itemCount: 2 });
  h.publish({ source: 'product-form', cartData: { id: 1, quantity: 1 } });
  await h.settle();
  assert.deepEqual(h.reads, ['/cart.js']);
  assert.equal(h.bubble.textContent, 2);
  ok('an add to cart reads the count once');
}

{
  const h = run({ itemCount: 4 });
  h.pageshow(false);
  await h.settle();
  assert.deepEqual(h.reads, [], 'an ordinary page show read the cart');
  h.pageshow(true);
  await h.settle();
  assert.deepEqual(h.reads, ['/cart.js']);
  assert.equal(h.bubble.textContent, 4);
  ok('a back/forward restore refreshes the bubble, an ordinary load does not');
}

console.log(`\n${checks} checks passed`);
