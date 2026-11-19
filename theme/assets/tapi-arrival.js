/*
 * Delivery dates for the product page card and the cart line
 * (snippets/tapi-arrival.liquid), counted in India time.
 *
 * Liquid prints today's general range from the theme settings (4 to 9 days,
 * approved 18 Nov 2026 from 42 delivered orders). This recounts it from today,
 * because Shopify serves cached pages, and once a shopper checks a pincode it
 * shows that pincode's own range: Delhivery's transit days from Surat plus the
 * dispatch allowance in the theme settings (1 and 5 days). Calibrated 19 Nov
 * 2026 on 40 delivered orders: 37 arrived within transit + 5 days of ordering.
 *
 * Check: node scripts/check-arrival-and-steps.mjs
 */
(function () {
  if (window.TapiArrival) return;
  var M = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var KEY = 'tapi:pin';
  var KEEP_MS = 7 * 864e5;

  // Today as a UTC midnight, read in India time: 01:30 IST already orders on the new day.
  function today(now) {
    var p = {};
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', year: 'numeric', month: 'numeric', day: 'numeric' })
      .formatToParts(now || new Date())
      .forEach(function (x) { p[x.type] = x.value; });
    return Date.UTC(+p.year, +p.month - 1, +p.day);
  }

  // "22 to 27 Nov", or "29 Nov to 4 Dec" across a month end.
  function range(min, max, now) {
    var t = today(now);
    var a = new Date(t + min * 864e5);
    var b = new Date(t + max * 864e5);
    var same = a.getUTCMonth() === b.getUTCMonth();
    return a.getUTCDate() + (same ? '' : ' ' + M[a.getUTCMonth()]) + ' to ' + b.getUTCDate() + ' ' + M[b.getUTCMonth()];
  }

  // [earliest, latest] days for one element: a checked pincode's own, else the general range.
  function span(el, pin) {
    var d = el.dataset;
    if (pin && pin.serviceable && pin.tatDays > 0) return [pin.tatDays + Number(d.extraMin), pin.tatDays + Number(d.extraMax)];
    return [Number(d.min), Number(d.max)];
  }

  function stored() {
    try {
      var v = JSON.parse(localStorage.getItem(KEY) || 'null');
      return v && v.serviceable && /^[1-9]\d{5}$/.test(v.pin) && Date.now() - v.at < KEEP_MS ? v : null;
    } catch (e) {
      return null;
    }
  }
  function store(v) {
    try {
      if (v) localStorage.setItem(KEY, JSON.stringify(v));
      else localStorage.removeItem(KEY);
    } catch (e) { /* private mode: the check still works for this page */ }
  }

  function setText(el, sel, text) {
    var n = el.querySelector(sel);
    if (n && n.textContent !== text) n.textContent = text;
    return n;
  }

  function paint(pin, now) {
    document.querySelectorAll('[data-arrival]').forEach(function (el) {
      var s = span(el, pin);
      setText(el, '[data-arrival-range]', range(s[0], s[1], now));
      setText(el, '[data-arrival-pin]', pin && pin.tatDays > 0 ? ' (pincode ' + pin.pin + ')' : '');
      var form = el.querySelector('[data-pin-form]');
      var res = el.querySelector('[data-pin-result]');
      if (!form || !res) return;
      form.hidden = !!pin;
      res.hidden = !pin;
      if (!pin) return;
      setText(res, '[data-pin-code]', pin.pin);
      setText(res, '[data-pin-place]', pin.district ? ', ' + pin.district : '');
      var cod = setText(res, '[data-pin-cod]', pin.cod ? 'Cash on Delivery available' : 'Prepaid only for this pincode');
      if (cod) cod.hidden = !el.hasAttribute('data-cod');
      var oda = res.querySelector('[data-pin-oda]');
      if (oda) oda.hidden = !pin.oda;
    });
  }

  function say(el, text) {
    setText(el, '[data-pin-msg]', text || '');
  }

  function check(el, pin) {
    var btn = el.querySelector('[data-pin-form] button');
    if (!/^[1-9]\d{5}$/.test(pin)) return say(el, 'Enter a 6 digit pincode.');
    say(el, '');
    if (btn) { btn.disabled = true; btn.textContent = 'Checking'; }
    var ctl = window.AbortController ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, 8000) : 0;
    fetch(el.dataset.pinApi + pin, { credentials: 'omit', signal: ctl ? ctl.signal : undefined })
      .then(function (r) {
        if (!r.ok) throw new Error('pin ' + r.status);
        return r.json();
      })
      .then(function (j) {
        if (!j.serviceable) {
          store(null);
          paint(null);
          return say(el, 'Our courier partner does not deliver to ' + pin + ' yet. Message us on WhatsApp before you order.');
        }
        var v = { pin: pin, serviceable: true, cod: !!j.cod, oda: !!j.oda, district: String(j.district || '').slice(0, 60), tatDays: j.tatDays > 0 ? Number(j.tatDays) : null, at: Date.now() };
        store(v);
        paint(v);
      })
      .catch(function () {
        say(el, 'We could not check just now. Most orders arrive within ' + el.dataset.min + ' to ' + el.dataset.max + ' days.');
      })
      .then(function () {
        clearTimeout(timer);
        if (btn) { btn.disabled = false; btn.textContent = 'Check'; }
      });
  }

  function init() {
    paint(stored());
    document.querySelectorAll('[data-arrival]').forEach(function (el) {
      var form = el.querySelector('[data-pin-form]');
      if (!form || form.__tapiPin) return;
      form.__tapiPin = true;
      var input = form.querySelector('input');
      input.addEventListener('input', function () {
        var v = input.value.replace(/\D/g, '').slice(0, 6);
        if (v !== input.value) input.value = v;
      });
      form.addEventListener('submit', function (e) {
        e.preventDefault();
        check(el, input.value.trim());
      });
      var change = el.querySelector('[data-pin-change]');
      if (change) change.addEventListener('click', function () {
        store(null);
        paint(null);
        say(el, '');
        input.value = '';
        input.focus();
      });
    });
  }

  window.TapiArrival = { range: range, span: span, init: init };
  init();
  document.addEventListener('shopify:section:load', init);
})();
