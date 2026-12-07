/*
 * tapi-ux.js — commerce-UX engine for the Morpaankh storefront.
 * One deferred, idempotent module that powers:
 *   - Wishlist (localStorage store + heart buttons + live counts + wishlist page)
 *   - Recently viewed (track on PDP, render rails on PDP + home)
 *   - Share (Web Share API native sheet + branded fallback popover)
 * Add-to-cart reuses Dawn's native <cart-notification> + /cart/add (no rebuild).
 * Persistence is behind a small store adapter so a future server/metafield sync
 * can drop in without touching the UI layer.
 */
(function () {
  if (window.__tapiUX) return;
  window.__tapiUX = true;

  var reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /* ----------------------------------------------------------------------
   * Store adapter — localStorage with pub/sub + cross-tab sync.
   * -------------------------------------------------------------------- */
  function makeStore(key, cap) {
    var subs = [];
    function read() {
      try { return JSON.parse(localStorage.getItem(key) || '[]') || []; }
      catch (e) { return []; }
    }
    function write(arr) {
      try { localStorage.setItem(key, JSON.stringify(arr)); } catch (e) {}
      emit(arr);
    }
    function emit(arr) { subs.forEach(function (fn) { try { fn(arr); } catch (e) {} }); }
    window.addEventListener('storage', function (e) { if (e.key === key) emit(read()); });
    return {
      key: key,
      all: read,
      has: function (handle) { return read().some(function (i) { return i.handle === handle; }); },
      add: function (item) {
        var a = read().filter(function (i) { return i.handle !== item.handle; });
        a.unshift(item);
        if (cap) a = a.slice(0, cap);
        write(a);
        return a;
      },
      remove: function (handle) { write(read().filter(function (i) { return i.handle !== handle; })); },
      toggle: function (item) {
        if (this.has(item.handle)) { this.remove(item.handle); return false; }
        this.add(item); return true;
      },
      subscribe: function (fn) { subs.push(fn); fn(read()); return function () { subs = subs.filter(function (s) { return s !== fn; }); }; }
    };
  }

  var Wishlist = makeStore('tapi:wishlist', 0);    // no cap
  var Recently = makeStore('tapi:recently', 12);   // most-recent 12
  window.TapiWishlist = Wishlist;
  window.TapiRecently = Recently;

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function attrItem(el) {
    return {
      handle: el.getAttribute('data-handle'),
      id: el.getAttribute('data-product-id') || '',
      variantId: el.getAttribute('data-variant-id') || '',
      variantCount: parseInt(el.getAttribute('data-variant-count') || '1', 10) || 1,
      title: el.getAttribute('data-title') || '',
      url: el.getAttribute('data-url') || '',
      image: el.getAttribute('data-image') || '',
      price: el.getAttribute('data-price') || '',
      compareAt: el.getAttribute('data-compare') || '',
      addedAt: Date.now()
    };
  }

  /* ----------------------------------------------------------------------
   * Wishlist hearts.
   * -------------------------------------------------------------------- */
  // Write only when a value actually changes. Redundant writes (esp. textContent)
  // are real DOM mutations — if a heart sits inside a watched MutationObserver
  // subtree, a no-op repaint would still re-trigger the observer and can spin into
  // an infinite loop. Guarding every write makes repaint idempotent and cheap.
  function paintHeart(btn, saved) {
    if (btn.classList.contains('is-saved') !== saved) btn.classList.toggle('is-saved', saved);
    if ((btn.getAttribute('aria-pressed') === 'true') !== saved) btn.setAttribute('aria-pressed', saved ? 'true' : 'false');
    var on = btn.getAttribute('data-label-on') || 'Saved';
    var off = btn.getAttribute('data-label-off') || 'Save';
    var txt = btn.querySelector('[data-wishlist-text]');
    if (txt) { var nt = saved ? on : off; if (txt.textContent !== nt) txt.textContent = nt; }
    var sr = btn.querySelector('[data-wishlist-sr]');
    if (sr) { var ns = saved ? (on + ', remove from wishlist') : (off + ' to wishlist'); if (sr.textContent !== ns) sr.textContent = ns; }
  }
  // Paint initial saved-state onto any hearts in `root`. Used at boot and after
  // async card injection (related products) — clicks are handled by delegation,
  // so newly added hearts work without per-element wiring.
  function paintHearts(root) {
    (root || document).querySelectorAll('[data-wishlist-toggle]').forEach(function (btn) {
      paintHeart(btn, Wishlist.has(btn.getAttribute('data-handle')));
    });
  }
  // One delegated click handler covers every heart on the page — including cards
  // injected later by Dawn's <product-recommendations> ("You may also like"),
  // which fetches its HTML after load and does NOT fire shopify:section:load.
  document.addEventListener('click', function (e) {
    var btn = e.target.closest && e.target.closest('[data-wishlist-toggle]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    var saved = Wishlist.toggle(attrItem(btn));
    paintHeart(btn, saved);
    if (saved && !reduceMotion) { btn.classList.remove('tapi-pop'); void btn.offsetWidth; btn.classList.add('tapi-pop'); }
  });
  // Collection "View all / Show less" toggle. Delegated so it survives Dawn's
  // facet re-renders (the grid HTML is replaced without firing section:load).
  // The fold is pure CSS keyed off .tapi-grid--expanded; JS only flips the class
  // and aria-expanded, then eases back to the grid top when collapsing.
  document.addEventListener('click', function (e) {
    var toggle = e.target.closest && e.target.closest('[data-showall-toggle]');
    if (!toggle) return;
    var container = document.getElementById('ProductGridContainer');
    if (!container) return;
    var expanded = container.classList.toggle('tapi-grid--expanded');
    toggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    if (!expanded) {
      var grid = document.getElementById('product-grid');
      if (grid) {
        var top = grid.getBoundingClientRect().top + window.pageYOffset - 80;
        window.scrollTo({ top: top, behavior: reduceMotion ? 'auto' : 'smooth' });
      }
    }
  });
  // Repaint hearts as soon as product-recommendations swaps in its cards.
  // IMPORTANT: observe ONLY direct children (no subtree). Dawn injects the cards
  // via `this.innerHTML = ...` (a direct-child mutation), so childList alone
  // catches it. Watching the subtree would also catch paintHeart's own deep
  // textContent writes and re-fire endlessly — a self-retriggering loop that
  // freezes the page. paintHeart is also guarded above, so this is belt + braces.
  function observeRecommendations() {
    document.querySelectorAll('product-recommendations').forEach(function (pr) {
      if (pr.__tapiObserved) return;
      pr.__tapiObserved = true;
      new MutationObserver(function () { paintHearts(pr); setupMediaFade(pr); }).observe(pr, { childList: true });
    });
  }
  // Keep every heart + every count in sync whenever the store changes.
  Wishlist.subscribe(function (arr) {
    var set = {};
    arr.forEach(function (i) { set[i.handle] = 1; });
    document.querySelectorAll('[data-wishlist-toggle]').forEach(function (btn) {
      paintHeart(btn, !!set[btn.getAttribute('data-handle')]);
    });
    var n = arr.length;
    document.querySelectorAll('[data-wishlist-count]').forEach(function (el) {
      el.textContent = n;
      el.toggleAttribute('hidden', n === 0);
    });
    renderWishlistPage();
  });

  /* ----------------------------------------------------------------------
   * Cart counts (bottom nav).
   *
   * The bubble arrives correct from the server: tapi-bottom-nav.liquid prints
   * {{ cart.item_count }}, the same way the header's own bubble does. So
   * nothing is fetched on page load. This used to read /cart.js on EVERY page
   * view to set a number that was already on the page, which was one
   * uncached request to Shopify per view, competing with the hero image.
   *
   * It is refreshed only when the number can actually have changed without a
   * page load: a cart change announced by the stock theme, an add from the
   * wishlist, and a page restored from the back/forward cache.
   * -------------------------------------------------------------------- */
  function setCartCount(n) {
    document.querySelectorAll('[data-cart-count]').forEach(function (el) {
      el.textContent = n;
      el.toggleAttribute('hidden', n === 0);
    });
  }
  function refreshCartCounts() {
    fetch('/cart.js', { headers: { Accept: 'application/json' } })
      .then(function (r) { return r.json(); })
      .then(function (c) { setCartCount(c.item_count || 0); })
      .catch(function () {});
  }
  function watchCartChanges() {
    // A back/forward restore replays old HTML and fires no load event.
    window.addEventListener('pageshow', function (e) { if (e.persisted) refreshCartCounts(); });
    // pubsub.js and constants.js load before this file. The cart page hands
    // over the whole cart; an add-to-cart hands over only the added line, so
    // that one case costs a read.
    if (typeof subscribe !== 'function' || typeof PUB_SUB_EVENTS === 'undefined') return;
    subscribe(PUB_SUB_EVENTS.cartUpdate, function (e) {
      try {
        var n = e && e.cartData && e.cartData.item_count;
        if (typeof n === 'number') setCartCount(n);
        else refreshCartCounts();
      } catch (err) { /* the bubble is never worth breaking a cart update for */ }
    });
  }

  /* ----------------------------------------------------------------------
   * Add to cart — reuses Dawn's <cart-notification> (native flow + UI).
   * -------------------------------------------------------------------- */
  function addToCart(variantId, btn) {
    if (!variantId) return;
    var notif = document.querySelector('cart-notification');
    var body = { items: [{ id: Number(variantId), quantity: 1 }] };
    if (notif && notif.getSectionsToRender) {
      body.sections = notif.getSectionsToRender().map(function (s) { return s.id; });
      body.sections_url = window.location.pathname;
    }
    if (btn) { btn.classList.add('is-loading'); btn.disabled = true; }
    fetch((window.routes && window.routes.cart_add_url) || '/cart/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/javascript' },
      body: JSON.stringify(body)
    })
      .then(function (r) { return r.json(); })
      .then(function (res) {
        if (btn) { btn.classList.remove('is-loading'); btn.disabled = false; }
        if (res && res.status) { return; } // error payload
        if (notif && notif.renderContents) { try { notif.renderContents(res); } catch (e) {} }
        refreshCartCounts();
        if (btn) {
          btn.classList.add('is-added');
          var prev = btn.getAttribute('data-label') || btn.textContent;
          btn.textContent = 'Added';
          setTimeout(function () { btn.classList.remove('is-added'); btn.textContent = prev; }, 1600);
        }
      })
      .catch(function () { if (btn) { btn.classList.remove('is-loading'); btn.disabled = false; } });
  }

  /* ----------------------------------------------------------------------
   * Card markup (shared by recently-viewed + wishlist page).
   * -------------------------------------------------------------------- */
  function cardHTML(item, opts) {
    opts = opts || {};
    var was = item.compareAt && item.compareAt !== item.price
      ? '<span class="tapi-card__price-was">' + esc(item.compareAt) + '</span>' : '';
    var img = item.image
      ? '<img src="' + esc(item.image) + '" alt="' + esc(item.title) + '" loading="lazy">'
      : '';
    var remove = opts.remove
      ? '<button type="button" class="tapi-wl__remove" data-wl-remove="' + esc(item.handle) + '" aria-label="Remove ' + esc(item.title) + ' from wishlist">' +
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>' +
        '</button>' : '';
    var action = '';
    if (opts.actions) {
      action = item.variantCount > 1
        ? '<a class="button button--outline tapi-wl__action" href="' + esc(item.url) + '">Select options</a>'
        : '<button type="button" class="button button--primary tapi-wl__action" data-wl-add="' + esc(item.variantId) + '" data-label="Add to bag">Add to bag</button>';
    }
    return '' +
      '<article class="tapi-card tapi-card--mini">' +
        remove +
        '<a class="tapi-card__media" href="' + esc(item.url) + '" aria-label="' + esc(item.title) + '">' +
          '<div class="tapi-card__img tapi-card__img--front">' + img + '</div>' +
        '</a>' +
        '<div class="tapi-card__info">' +
          '<div class="tapi-card__row">' +
            '<h3 class="tapi-card__title"><a href="' + esc(item.url) + '">' + esc(item.title) + '</a></h3>' +
            '<div class="tapi-card__price"><span class="tapi-card__price-now">' + esc(item.price) + '</span>' + was + '</div>' +
          '</div>' +
          (action ? '<div class="tapi-card__actions">' + action + '</div>' : '') +
        '</div>' +
      '</article>';
  }

  /* ----------------------------------------------------------------------
   * Recently viewed — track (PDP) + render rails (PDP + home).
   * -------------------------------------------------------------------- */
  function trackRecentlyViewed() {
    var node = document.querySelector('[data-tapi-track-product]');
    if (!node) return;
    var data;
    try { data = JSON.parse(node.textContent); } catch (e) { return; }
    if (!data || !data.handle) return;
    Recently.add({
      handle: data.handle, id: data.id || '', variantId: data.variantId || '', variantCount: data.variantCount || 1,
      title: data.title || '', url: data.url || '', image: data.image || '',
      price: data.price || '', compareAt: data.compareAt || '', addedAt: Date.now()
    });
  }
  function renderRecentlyViewed(root) {
    (root || document).querySelectorAll('[data-recently-viewed]').forEach(function (sec) {
      var grid = sec.querySelector('[data-recently-grid]');
      if (!grid) return;
      var exclude = sec.getAttribute('data-exclude') || '';
      var limit = parseInt(sec.getAttribute('data-limit') || '8', 10) || 8;
      var items = Recently.all().filter(function (i) { return i.handle && i.handle !== exclude; }).slice(0, limit);
      if (!items.length) { sec.hidden = true; return; }
      grid.innerHTML = items.map(function (i) { return '<li class="tapi-rv__item">' + cardHTML(i, {}) + '</li>'; }).join('');
      sec.hidden = false;
      setupMediaFade(grid);
    });
  }

  /* ----------------------------------------------------------------------
   * Wishlist page render.
   * -------------------------------------------------------------------- */
  function renderWishlistPage() {
    var page = document.querySelector('[data-wishlist-page]');
    if (!page) return;
    var grid = page.querySelector('[data-wishlist-grid]');
    var empty = page.querySelector('[data-wishlist-empty]');
    var countEl = page.querySelector('[data-wishlist-page-count]');
    var items = Wishlist.all();
    if (countEl) countEl.textContent = items.length ? ('(' + items.length + ')') : '';
    if (!items.length) {
      if (grid) { grid.innerHTML = ''; grid.hidden = true; }
      if (empty) empty.hidden = false;
      return;
    }
    if (empty) empty.hidden = true;
    if (grid) {
      grid.hidden = false;
      grid.innerHTML = items.map(function (i) { return '<li class="tapi-wl__item">' + cardHTML(i, { remove: true, actions: true }) + '</li>'; }).join('');
      setupMediaFade(grid);
    }
  }
  function wireWishlistPage() {
    var page = document.querySelector('[data-wishlist-page]');
    if (!page || page.__wired) return;
    page.__wired = true;
    page.addEventListener('click', function (e) {
      var rm = e.target.closest('[data-wl-remove]');
      if (rm) { e.preventDefault(); Wishlist.remove(rm.getAttribute('data-wl-remove')); return; }
      var add = e.target.closest('[data-wl-add]');
      if (add) { e.preventDefault(); addToCart(add.getAttribute('data-wl-add'), add); }
    });
  }

  /* ----------------------------------------------------------------------
   * Share — native Web Share API + branded fallback popover.
   * -------------------------------------------------------------------- */
  function wireShare(root) {
    (root || document).querySelectorAll('[data-tapi-share]').forEach(function (host) {
      if (host.__wired) return;
      host.__wired = true;
      var trigger = host.querySelector('[data-share-trigger]');
      var popover = host.querySelector('[data-share-popover]');
      var url = host.getAttribute('data-url') || window.location.href;
      var title = host.getAttribute('data-title') || document.title;
      var text = host.getAttribute('data-text') || title;
      if (!trigger) return;

      function openPopover() { if (popover) { popover.hidden = false; host.classList.add('is-open'); trigger.setAttribute('aria-expanded', 'true'); } }
      function closePopover() { if (popover) { popover.hidden = true; host.classList.remove('is-open'); trigger.setAttribute('aria-expanded', 'false'); } }

      trigger.addEventListener('click', function (e) {
        e.preventDefault();
        if (navigator.share) {
          navigator.share({ title: title, text: text, url: url }).catch(function () {});
        } else {
          host.classList.contains('is-open') ? closePopover() : openPopover();
        }
      });

      if (popover) {
        var copyBtn = popover.querySelector('[data-share-copy]');
        if (copyBtn) {
          copyBtn.addEventListener('click', function () {
            var done = function () {
              copyBtn.classList.add('is-copied');
              var t = copyBtn.querySelector('[data-copy-label]');
              if (t) { var prev = t.textContent; t.textContent = 'Copied'; setTimeout(function () { t.textContent = prev; copyBtn.classList.remove('is-copied'); }, 1600); }
            };
            if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(done).catch(done);
            else { var i = popover.querySelector('input'); if (i) { i.select(); try { document.execCommand('copy'); } catch (e) {} } done(); }
          });
        }
        document.addEventListener('click', function (e) { if (host.classList.contains('is-open') && !host.contains(e.target)) closePopover(); });
        host.addEventListener('keydown', function (e) { if (e.key === 'Escape') closePopover(); });
      }
    });
  }

  /* ----------------------------------------------------------------------
   * Bottom-nav search — reuse Dawn's header search modal (fallback: /search).
   * -------------------------------------------------------------------- */
  function wireBottomNavSearch() {
    var s = document.querySelector('[data-botnav-search]');
    if (!s || s.__wired) return;
    s.__wired = true;
    s.addEventListener('click', function (e) {
      var summary = document.querySelector('details-modal.header__search summary, .header__search summary');
      if (!summary) return; // no header search on this page — let the link go to /search
      e.preventDefault();
      // Defer opening to the next tick: clicking the summary opens Dawn's modal,
      // which attaches an outside-click listener on <body>. If we open synchronously,
      // THIS in-flight click then bubbles to body and is treated as an outside click,
      // closing the modal instantly ("does nothing"). Letting the current click
      // finish first avoids that race.
      setTimeout(function () { summary.click(); }, 0);
    });
  }

  /* ----------------------------------------------------------------------
   * Boot.
   * -------------------------------------------------------------------- */
  /* ----------------------------------------------------------------------
   * Media load-in: shimmer placeholder + fade. Progressive enhancement —
   * only images that aren't already complete get the treatment, so cached
   * and above-the-fold images never flash, and a no-JS render shows images
   * normally. Idempotent per <img>. Listeners attach at boot to every card
   * image (incl. below-the-fold lazy ones), so each fades in as it streams.
   * -------------------------------------------------------------------- */
  function setupMediaFade(root) {
    (root || document).querySelectorAll('.tapi-card__img--front img, .tapi-tile__media img').forEach(function (img) {
      if (img.__tapiFade) return;
      img.__tapiFade = true;
      if (img.complete && img.naturalWidth > 0) return; // already painted
      // Eager images are above the fold and usually the LCP: hiding them until
      // a JS load handler runs cost the collection page ~4s of LCP render delay.
      if (img.loading === 'eager') return;
      var media = img.closest('.tapi-card__media, .tapi-tile__media');
      img.classList.add('tapi-img-fade');
      if (media) media.classList.add('is-loading');
      var done = function () {
        img.classList.add('is-loaded');
        if (media) media.classList.remove('is-loading');
      };
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', done, { once: true });
      // Close the check->attach race: if the image finished loading in that gap,
      // its load event already fired, so reveal it now (never leave it invisible).
      if (img.complete) done();
    });
  }

  function boot(root) {
    paintHearts(root);
    observeRecommendations();
    renderRecentlyViewed(root);
    wireWishlistPage();
    renderWishlistPage();
    wireShare(root);
    wireBottomNavSearch();
    setupMediaFade(root);
    initAnnounce(root);
  }

  /* --------------------------------------------------------------------
   * Announcement bar — schedule window + honest live countdown.
   * Reads data-start / data-end (epoch seconds, shop-timezone correct from
   * Liquid). Hides the bar before the start and the instant the deadline
   * passes; ticks the day/hr/min/sec tiles once a second in between. No
   * reset and no loop: when the real end time is reached, the bar is gone.
   * ------------------------------------------------------------------ */
  function initAnnounce(root) {
    (root || document).querySelectorAll('[data-announce]').forEach(function (bar) {
      var startMs = (parseInt(bar.getAttribute('data-start'), 10) || 0) * 1000;
      var endMs = (parseInt(bar.getAttribute('data-end'), 10) || 0) * 1000;
      if (!startMs && !endMs) return;            // not scheduled, nothing to do
      if (bar.__tapiAnnounce) return;
      bar.__tapiAnnounce = true;
      var dG = bar.querySelector('[data-cd-d-group]');
      var dN = bar.querySelector('[data-cd-d]');
      var hN = bar.querySelector('[data-cd-h]');
      var mN = bar.querySelector('[data-cd-m]');
      var sN = bar.querySelector('[data-cd-s]');
      var timer;
      function pad(n) { return (n < 10 ? '0' : '') + n; }
      function tick() {
        var now = Date.now();
        if (startMs && now < startMs) { bar.classList.add('tapi-announce--hidden'); return; }
        if (endMs && now >= endMs) {
          bar.classList.add('tapi-announce--hidden');
          if (timer) { clearInterval(timer); }
          return;
        }
        bar.classList.remove('tapi-announce--hidden');
        if (endMs && hN) {
          var r = Math.floor((endMs - now) / 1000);
          var d = Math.floor(r / 86400);
          if (dG) { if (d > 0) { dG.hidden = false; if (dN) dN.textContent = pad(d); } else { dG.hidden = true; } }
          hN.textContent = pad(Math.floor((r % 86400) / 3600));
          if (mN) mN.textContent = pad(Math.floor((r % 3600) / 60));
          if (sN) sN.textContent = pad(r % 60);
        }
      }
      tick();
      timer = setInterval(tick, 1000);
    });
  }

  /* --------------------------------------------------------------------
   * Saved-bag bar. A shopper who tapped the third cart message and came
   * back sees what their private code takes off and when it really ends.
   *
   * Nothing is asked of the network unless Shopify's own discount_code
   * cookie holds one of our private codes and there is a bag to go back to.
   * The closing time and the clock both come from the server, so a phone
   * with the wrong time cannot stretch the offer. The countdown itself is
   * the announcement bar's: it hides at zero and never starts again.
   * ------------------------------------------------------------------ */
  var OFFER_KEY = 'tapi:cart-offer';
  var OFFER_RECHECK_MS = 5 * 60 * 1000;

  function recoveryCode() {
    var m = String(document.cookie || '').match(/(?:^|;\s*)discount_code=([^;]+)/);
    var code = '';
    try { code = m ? decodeURIComponent(m[1]).toUpperCase() : ''; } catch (e) { /* malformed cookie */ }
    // Kept in step with RECOVERY_CODE in tapi-offers.js.
    return /^MORPAANKH[A-Z]*\d+$/.test(code) ? code : '';
  }

  function paintOfferBar(header, o) {
    var bar = header.querySelector('.tapi-offerbar');
    var open = o.live === true && o.end > Date.now();
    if (bar && !open) {
      bar.remove();
    } else if (!bar && open) {
      bar = document.createElement('div');
      bar.className = 'tapi-announce tapi-offerbar';
      bar.setAttribute('role', 'region');
      bar.setAttribute('aria-label', 'Your saved bag');
      bar.setAttribute('data-announce', '');
      bar.setAttribute('data-end', String(Math.round(o.end / 1000)));
      bar.innerHTML =
        '<a class="tapi-announce__inner" href="/cart">' +
        '<span class="tapi-announce__text">Your bag is saved. ₹' + Number(o.saving).toLocaleString('en-IN') + ' off ends in</span> ' +
        '<span class="tapi-offerbar__time">' +
        '<span data-cd-d-group hidden><b data-cd-d>00</b>d </span>' +
        '<b data-cd-h>00</b>:<b data-cd-m>00</b>:<b data-cd-s>00</b></span></a>';
      // Inside the sticky header, so it stays in view without a second fixed layer.
      header.insertBefore(bar, header.firstChild);
      initAnnounce(header);
    } else {
      return;
    }
    document.documentElement.style.setProperty('--header-height', header.offsetHeight + 'px');
  }

  function initCartOffer() {
    var code = recoveryCode();
    var cfgEl = document.getElementById('tapi-cart-capture-config');
    var header = document.querySelector('.section-header');
    if (!code || !cfgEl || !header) return;
    var cfg;
    try { cfg = JSON.parse(cfgEl.textContent); } catch (e) { return; }
    if (!cfg.offer || !(cfg.items > 0)) return;
    var seen = null;
    try { seen = JSON.parse(sessionStorage.getItem(OFFER_KEY)); } catch (e) { /* private mode */ }
    if (seen && seen.code !== code) seen = null;
    // Painted from the last answer first, so the header does not jump on every page.
    if (seen) paintOfferBar(header, seen);
    if (seen && Date.now() - seen.at < OFFER_RECHECK_MS) return;
    fetch(cfg.offer + encodeURIComponent(code))
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (o) {
        if (!o) return;                       // a failed check leaves whatever is showing
        var now = Date.now();
        var left = o.live === true ? Date.parse(o.endsAt) - Date.parse(o.now) : 0;
        var next = { code: code, at: now, live: left > 0 && o.savingInr > 0, saving: o.savingInr, end: now + left };
        try { sessionStorage.setItem(OFFER_KEY, JSON.stringify(next)); } catch (e) { /* private mode */ }
        paintOfferBar(header, next);
      })
      .catch(function () { /* no bar is the safe outcome: the code still works at checkout */ });
  }

  function start() {
    trackRecentlyViewed();   // record this PDP view once
    watchCartChanges();      // the bubble itself is already right, see above
    initCartOffer();         // silent unless a private cart code is in play
    boot(document);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();

  document.addEventListener('shopify:section:load', function (e) { boot(e.target); });
})();
