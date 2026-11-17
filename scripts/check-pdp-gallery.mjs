/*
 * check-pdp-gallery.mjs — the product gallery's next and previous buttons.
 *
 *   node scripts/check-pdp-gallery.mjs            live store, live scripts
 *   node scripts/check-pdp-gallery.mjs --local    live store, theme/assets/tapi-motion.js swapped in
 *
 * Two promises. A colour with only one photo of its own (Darpan: ten colours,
 * one photo each, nothing shared) still lets the shopper step through every
 * photo. A colour with several photos (Lakeer: two each) stays filtered to its
 * own photos, as before.
 *
 * Runs in headless Microsoft Edge over the DevTools protocol, with Node's own
 * WebSocket, because this is DOM behaviour, not a pure function.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const BASE = 'https://www.morpaankh.in';
const EDGE = '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge';
const LOCAL = process.argv.includes('--local')
  ? readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'theme/assets/tapi-motion.js'))
  : null;

const CASES = [
  // Rust's own photo is media 55447462904180.
  { name: 'Darpan, Rust (one photo per colour)', path: '/products/darpan?variant=55179445535092', media: '55447462904180', filtered: false },
  { name: 'Lakeer, Wine (two photos per colour)', path: '/products/lakeer?variant=55179218649460', filtered: true },
];

const PROBE = `(() => {
  const sec = document.querySelector('.tapi-pdp');
  const on = (sel) => [...sec.querySelectorAll(sel)].filter((e) => !e.classList.contains('is-filtered-out'));
  const at = () => sec.querySelector('.tapi-pdp__main-img.is-active').getAttribute('data-main-index');
  const media = sec.querySelector('.tapi-pdp__main-img.is-active').getAttribute('data-media-id');
  const shown = on('.tapi-pdp__main-img').map((e) => e.getAttribute('data-main-index'));
  const seen = [at()];
  for (let i = 0; i < shown.length; i++) { sec.querySelector('[data-gallery-next]').click(); seen.push(at()); }
  sec.querySelector('[data-gallery-prev]').click();
  return {
    total: sec.querySelectorAll('.tapi-pdp__main-img').length,
    shown, media, seen, back: at(),
    thumbs: on('.tapi-pdp__thumb').length,
    slides: on('.tapi-lightbox__slide').length,
  };
})()`;

const profile = mkdtempSync(join(tmpdir(), 'pdp-gallery-'));
const edge = spawn(EDGE, ['--headless=new', '--remote-debugging-port=0', '--user-data-dir=' + profile,
  '--window-size=390,844', '--no-first-run', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });

let ws;
let checks = 0;
const ok = (label) => { checks++; console.log('  ok  ' + label); };

try {
  const browserWs = await new Promise((resolve, reject) => {
    let buf = '';
    edge.stderr.on('data', (d) => { buf += d; const m = buf.match(/DevTools listening on (ws:\S+)/); if (m) resolve(m[1]); });
    edge.on('exit', () => reject(new Error('Edge exited before it was ready')));
    setTimeout(() => reject(new Error('Edge did not start in 15s')), 15000);
  });
  const port = new URL(browserWs).port;
  const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
  ws = new WebSocket(targets.find((t) => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r, { once: true }));

  let seq = 0;
  const pending = new Map();
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, (m) => (m.error ? reject(new Error(method + ': ' + m.error.message)) : resolve(m.result)));
    ws.send(JSON.stringify({ id, method, params }));
  });
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
    if (m.method === 'Fetch.requestPaused') {
      send('Fetch.fulfillRequest', {
        requestId: m.params.requestId, responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'application/javascript' }],
        body: LOCAL.toString('base64'),
      });
    }
  });
  const evaluate = async (expr) => (await send('Runtime.evaluate', { expression: expr, returnByValue: true })).result.value;

  if (LOCAL) await send('Fetch.enable', { patterns: [{ urlPattern: '*/tapi-motion.js*' }] });
  console.log((LOCAL ? 'local tapi-motion.js' : 'live scripts') + ' on ' + BASE);

  for (const c of CASES) {
    // A fresh query string skips the page cache, so a deploy shows at once.
    await send('Page.navigate', { url: BASE + c.path + '&check=' + Date.now() });
    let ready = false;
    for (let i = 0; i < 60 && !ready; i++) {
      await new Promise((r) => setTimeout(r, 500));
      ready = await evaluate("document.readyState === 'complete' && !!(document.querySelector('.tapi-pdp') || {}).__tapiGalleryWired");
    }
    assert.ok(ready, c.name + ': the gallery never wired up');
    await new Promise((r) => setTimeout(r, 400)); // let the variant picker's first sync land
    const r = await evaluate(PROBE);
    const n = r.shown.length;

    if (c.media) assert.equal(r.media, c.media, c.name + ": did not open on the colour's own photo");
    if (c.filtered) {
      assert.ok(n > 1 && n < r.total, `${c.name}: expected the colour's own photos only, saw ${n} of ${r.total}`);
    } else {
      assert.equal(n, r.total, `${c.name}: only ${n} of ${r.total} photos can be reached`);
    }
    assert.equal(r.thumbs, n, c.name + ': thumbnails do not match the photos on offer');
    if (r.slides) assert.equal(r.slides, n, c.name + ': the full screen viewer does not match the gallery');
    assert.notEqual(r.seen[1], r.seen[0], c.name + ': next stayed on the same photo');
    assert.equal(new Set(r.seen.slice(0, n)).size, n, c.name + ': next skipped or repeated a photo');
    assert.ok(r.seen.every((i) => r.shown.includes(i)), c.name + ': next landed on a photo of another colour');
    assert.equal(r.seen[n], r.seen[0], c.name + ': next did not wrap back to the first photo');
    assert.equal(r.back, r.seen[n - 1], c.name + ': previous did not step back');
    ok(`${c.name}: ${n} of ${r.total} photos, next and previous step through all of them`);
  }
  console.log(`\n${checks} checks passed`);
} finally {
  try { ws && ws.close(); } catch {}
  edge.kill();
  await new Promise((r) => setTimeout(r, 300));
  rmSync(profile, { recursive: true, force: true });
}
