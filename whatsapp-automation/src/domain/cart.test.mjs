import { describe, it, expect } from 'vitest';
import { RULES } from '../../messages/rules.mjs';
import { itemLine, heroImageUrl } from './order.mjs';
import { withinWindow } from '../lib/time.mjs';
import {
  normalizeCheckout, properFirstName, isPartialAdvance, cartEligible, computeCartOffer,
  bestPublicSavingPaise, personalCodeName, codeDigits, cartCode, sequenceTimes, sequenceEnd, tierMaxPaise,
  formatExpiresAt, formatTimeLeft, canRestart,
} from './cart.mjs';

// The three live public codes, in the shape shopify.publicCodeDiscounts() returns.
const PUBLIC = [
  { code: 'BUY2', type: 'percentage', percentage: 0.1, minQuantity: 2 },
  { code: 'BUY3', type: 'percentage', percentage: 0.15, minQuantity: 3 },
  { code: 'WELCOME150', type: 'amount', amountPaise: 15000, minSubtotalPaise: 119900 },
];

const offer = (bagInr, quantity, ownInr = 0, publicCodes = PUBLIC) =>
  computeCartOffer({ bagPaise: bagInr * 100, quantity, ownDiscountPaise: ownInr * 100, publicCodes, rules: RULES });

const checkout = (over = {}) => ({
  id: 'gid://shopify/AbandonedCheckout/66743166239092',
  name: '#66743166239092',
  createdAt: '2026-10-12T06:00:00Z',
  completedAt: null,
  abandonedCheckoutUrl: 'https://www.morpaankh.in/99862610292/checkouts/ac/tok/recover?key=secret&locale=en-IN',
  totalDiscountSet: { shopMoney: { amount: '0.0' } },
  customAttributes: [
    { key: '_otpVerifiedPhoneNumber', value: '919637361371' },
    { key: '_codkAmountType', value: 'cod' },
  ],
  customer: { id: 'gid://shopify/Customer/1', firstName: 'Bharti' },
  shippingAddress: { firstName: 'Bharti' },
  lineItems: {
    nodes: [
      {
        title: 'Khili Dhoop',
        quantity: 1,
        originalUnitPriceSet: { shopMoney: { amount: '1249.0' } },
        image: { url: 'https://cdn.shopify.com/s/files/1/x/a.jpg?v=1', width: 1200, height: 1500 },
        variant: { id: 'gid://shopify/ProductVariant/9', availableForSale: true, selectedOptions: [{ name: 'Size', value: 'M' }] },
      },
    ],
  },
  ...over,
});

describe('the section 3 offer fixtures', () => {
  /*
   * THE CONTRACT, restated 2026-10-20 after MORPAANKHHEMISHA92 went out at
   * Rs 200 on a Rs 1,249 bag (16% off).
   *
   * Two rules now bound every offer, and they are rupees, not percentages:
   *   nothing at all at or below minOfferBagInr (Rs 1,249);
   *   never more than the offerTiers ceiling for that bag (Rs 160 to Rs 1,500,
   *   Rs 200 above it).
   *
   * The older principle still stands on top of both: the offer must BEAT what
   * the bag can already get from a public code, or we send nothing, because a
   * private code worth less than the one printed on the cart page is worse
   * than silence.
   */
  const sends = [
    // floor Rs 150 (WELCOME150), want Rs 200, tier allows Rs 200
    ['1,599 one piece, WELCOME150 open but not applied', 1599, 1, 0, 200],
    // the same want of Rs 200, held down to the mid band's Rs 160
    ['1,349 one piece, just inside the mid band', 1349, 1, 0, 160],
    // 10% of the bag, well under the Rs 300 ceiling: the tier is a CEILING,
    // never a target.
    ['2,199 one piece, WELCOME150 already applied', 2199, 1, 150, 220],
    // Rs 300 is what makes this one sendable at all: BUY2 already gives
    // Rs 269.80, so a Rs 200 ceiling had nothing to beat it with.
    ['2,698 two pieces, BUY2 applied', 2698, 2, 269.8, 300],
  ];
  it.each(sends)('%s -> Rs %d', (_label, bag, qty, own, expected) => {
    const r = offer(bag, qty, own);
    expect(r.offerPaise).toBe(expected * 100);
    expect(r.ok).toBe(true);
  });

  const refuses = [
    // At the minimum, not above it. This is the exact bag that caused the fix.
    ['1,249 one piece, the bag that got 16% off', 1249, 1, 0, 'bag-below-minimum'],
    ['999 one piece, nothing eligible at all', 999, 1, 0, 'bag-below-minimum'],
    /*
     * BUY2 and BUY3 are PERCENTAGES, so past a point they outrun any flat
     * ceiling and we have nothing better to offer. Rs 300 beats BUY2 up to
     * about Rs 3,000 and never beats BUY3's 15%. Refusing is correct, not a
     * regression: the customer can still type BUY2 themselves and is no worse
     * off, and a private code worth LESS than the one on the cart page is
     * worse than silence. The cost is that these carts get no message.
     */
    ['3,198 two pieces, BUY2 outruns even Rs 300', 3198, 2, 319.8, 'public-offer-better'],
    ['4,500 three pieces, BUY3 is out of reach at any bag size', 4500, 3, 675, 'public-offer-better'],
  ];
  it.each(refuses)('%s -> no offer (%s)', (_label, bag, qty, own, reason) => {
    const r = offer(bag, qty, own);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe(reason);
  });

  it('never exceeds the rupee ceiling for the bag, which is what a percentage cap missed', () => {
    // 20% of Rs 1,249 is Rs 249, so maxPercentOfBag waved Rs 200 straight through.
    expect(tierMaxPaise(124900, RULES.cartRecovery)).toBe(16000);
    expect(tierMaxPaise(150000, RULES.cartRecovery)).toBe(16000); // Rs 1,500 is still mid band
    expect(tierMaxPaise(150100, RULES.cartRecovery)).toBe(20000);
    expect(tierMaxPaise(200000, RULES.cartRecovery)).toBe(20000); // Rs 2,000 is still the Rs 200 band
    expect(tierMaxPaise(200100, RULES.cartRecovery)).toBe(30000);
    for (const [, bag, qty, own] of sends) {
      const r = offer(bag, qty, own);
      expect(r.offerPaise).toBeGreaterThan(r.floorPaise);
      expect(r.offerPaise).toBeLessThanOrEqual(tierMaxPaise(bag * 100, RULES.cartRecovery));
      expect(r.offerPaise).toBeLessThanOrEqual(bag * 100 * 0.2);
    }
  });

  it('refuses when the cap cannot beat what they already have', () => {
    // A bag carrying a hand-made discount far better than the ceiling.
    const r = offer(1300, 1, 300);
    expect(r.ok).toBe(false);
    expect(r.offerPaise).toBeLessThanOrEqual(r.floorPaise);
  });

  it('the code can never be spent on a basket we would not discount', () => {
    // Rs 1,249 x 0.9 was Rs 1,124: a code reachable on a bag below the very
    // minimum the tier table refuses to discount. Floored at Rs 1,250 now.
    expect(offer(1300, 1).minSubtotalInr).toBe(1250);
    const r = offer(1599, 1);
    expect(r.minSubtotalInr).toBe(1439); // 0.9 of the bag, above the floor
    expect(r.minSubtotalInr * 100).toBeLessThanOrEqual(r.bagPaise);
    expect(r.minSubtotalInr).toBeGreaterThanOrEqual(RULES.cartRecovery.minSubtotalFloorInr);
  });

  it('with no public codes readable at all the floor is only what is applied', () => {
    const r = offer(1400, 1, 0, []);
    expect(r.floorPaise).toBe(0);
    // Which is exactly why onFirst must refuse to send when the discounts read
    // fails: 10% of this bag is Rs 140 and WELCOME150 gives Rs 150, so the
    // "private" code would be worth less than the one on the cart page.
    expect(r.offerPaise).toBe(14000);
    expect(r.offerPaise).toBeLessThan(bestPublicSavingPaise(PUBLIC, 140000, 1));
  });

  it('a public code whose minimum is not met does not raise the floor', () => {
    expect(bestPublicSavingPaise(PUBLIC, 99900, 1)).toBe(0); // under WELCOME150's 1,199
    expect(bestPublicSavingPaise(PUBLIC, 269800, 1)).toBe(15000); // one item: BUY2 is out
    expect(bestPublicSavingPaise(PUBLIC, 269800, 2)).toBe(26980); // two items: BUY2 wins
  });

});

describe('normalizeCheckout feeds the existing order helpers unchanged', () => {
  it('itemLine and heroImageUrl work on a checkout', () => {
    const n = normalizeCheckout(checkout());
    expect(itemLine(n)).toBe('Khili Dhoop, size M');
    expect(heroImageUrl(n)).toContain('width=800');
    expect(heroImageUrl(n)).toContain('crop=center');
  });

  it('reads the bag at list price, not the discounted total', () => {
    const n = normalizeCheckout(
      checkout({ totalDiscountSet: { shopMoney: { amount: '269.8' } } }),
    );
    expect(n.bagPaise).toBe(124900);
    expect(n.ownDiscountPaise).toBe(26980);
  });

  it('takes the phone only from the verified attribute', () => {
    expect(normalizeCheckout(checkout()).verifiedPhone).toBe('+919637361371');
    const noPhone = checkout({ customAttributes: [{ key: '_codkAmountType', value: 'cod' }] });
    expect(normalizeCheckout(noPhone).verifiedPhone).toBe(null);
  });

  it('falls back through customer, shipping, billing for the name', () => {
    expect(normalizeCheckout(checkout({ customer: null })).firstName).toBe('Bharti');
    const onlyBilling = checkout({ customer: null, shippingAddress: null, billingAddress: { firstName: 'Meera' } });
    expect(normalizeCheckout(onlyBilling).firstName).toBe('Meera');
    expect(normalizeCheckout(checkout({ customer: null, shippingAddress: null })).firstName).toBe('there');
  });

  it('re-cases a shouted name but leaves a typed one alone', () => {
    expect(properFirstName('AARAV')).toBe('Aarav');
    expect(properFirstName('McKay')).toBe('McKay');
    expect(properFirstName('  bharti devi ')).toBe('bharti');
    expect(properFirstName('')).toBe('there');
  });
});

describe('partial advance', () => {
  it('skips a real partial advance', () => {
    expect(isPartialAdvance({ codkAmountType: 'percentage', codkAmountValue: '5.0' })).toBe(true);
  });

  /*
   * The live trap. Checkout #66761819390324 is fully prepaid, has full line
   * prices, and still carries _partialPaymentProduct: "true". Keying the skip
   * off that attribute would have thrown away good checkouts.
   */
  it('does NOT skip a 100% prepaid checkout that carries _partialPaymentProduct', () => {
    const n = normalizeCheckout(
      checkout({
        customAttributes: [
          { key: '_otpVerifiedPhoneNumber', value: '919910661110' },
          { key: '_partialPaymentProduct', value: 'true' },
          { key: '_codkAmountType', value: 'percentage' },
          { key: '_codkAmountValue', value: '100.0' },
        ],
      }),
    );
    expect(isPartialAdvance(n)).toBe(false);
    expect(cartEligible(n, { now: new Date('2026-10-12T07:00:00Z'), startAt: '2026-01-01T00:00:00Z', rules: RULES }).ok).toBe(true);
  });

  it('treats an unreadable percentage as partial, because we cannot price it', () => {
    expect(isPartialAdvance({ codkAmountType: 'percentage', codkAmountValue: null })).toBe(true);
  });

  it('a cod checkout is never partial', () => {
    expect(isPartialAdvance({ codkAmountType: 'cod', codkAmountValue: '50.0' })).toBe(false);
  });
});

describe('cartEligible', () => {
  const now = new Date('2026-10-12T07:00:00Z'); // 12:30 IST, 60 min after createdAt
  const base = { now, startAt: '2026-01-01T00:00:00Z', rules: RULES };
  const check = (over, opts = {}) => cartEligible(normalizeCheckout(checkout(over)), { ...base, ...opts });

  it('passes a good one', () => {
    expect(check({})).toEqual({ ok: true });
  });

  /*
   * The headline loophole. `updatedAt` is not customer activity, so an old
   * checkout can look fresh. Age comes from createdAt and nothing else.
   */
  it('refuses a checkout older than 12h however fresh updatedAt looks', () => {
    expect(check({ createdAt: '2026-10-11T06:00:00Z', updatedAt: '2026-10-12T06:59:00Z' }).reason).toBe('too-old');
  });

  it('refuses one younger than 20 minutes', () => {
    expect(check({ createdAt: '2026-10-12T06:50:00Z' }).reason).toBe('too-fresh');
  });

  it('refuses anything created before the flow was switched on', () => {
    expect(check({}, { startAt: '2026-10-12T06:30:00Z' }).reason).toBe('before-start');
    // No startAt at all means nothing qualifies, same as every other flow.
    expect(check({}, { startAt: '' }).reason).toBe('before-start');
  });

  it('refuses completed, phoneless, sold out, empty and valueless bags', () => {
    expect(check({ completedAt: '2026-10-12T06:30:00Z' }).reason).toBe('completed');
    expect(check({ customAttributes: [] }).reason).toBe('no-verified-phone');
    const soldOut = checkout();
    soldOut.lineItems.nodes[0].variant.availableForSale = false;
    expect(cartEligible(normalizeCheckout(soldOut), base).reason).toBe('sold-out');
    expect(check({ lineItems: { nodes: [] } }).reason).toBe('no-items');
  });

  it('refuses a null checkout rather than throwing', () => {
    expect(cartEligible(null, base)).toEqual({ ok: false, reason: 'not-found' });
  });
});

describe('the personal code', () => {
  it('strips diacritics and upper-cases', () => {
    expect(personalCodeName('Aarâv', RULES)).toBe('AARAV');
    expect(personalCodeName('josé maria', RULES)).toBe('JOSE');
  });
  it('falls back to VIP for a non-Latin name', () => {
    expect(personalCodeName('राज', RULES)).toBe('VIP');
    expect(personalCodeName('李明', RULES)).toBe('VIP');
  });
  it('falls back to VIP for one letter or nothing', () => {
    expect(personalCodeName('A', RULES)).toBe('VIP');
    expect(personalCodeName('', RULES)).toBe('VIP');
    expect(personalCodeName('   ', RULES)).toBe('VIP');
  });
  it('falls back to VIP rather than print a moderation word in bold', () => {
    expect(personalCodeName('Shit', RULES)).toBe('VIP');
    expect(personalCodeName('Randini', RULES)).toBe('VIP');
  });
  it('caps the name at 10 letters', () => {
    expect(personalCodeName('Priyadarshini', RULES)).toBe('PRIYADARSH');
    expect(personalCodeName('Priyadarshini', RULES).length).toBe(10);
  });
  it('takes the first word only', () => {
    expect(personalCodeName('Aarav Kumar Sharma', RULES)).toBe('AARAV');
  });
  it('draws digits from 2 to 9 only, because 0 reads as O and 1 as I', () => {
    for (let i = 0; i < 200; i += 1) {
      for (const ch of codeDigits(3)) expect('23456789').toContain(ch);
    }
    expect(codeDigits(2).length).toBe(2);
    expect(codeDigits(3).length).toBe(3);
  });
  it('builds MORPAANKH + NAME + digits', () => {
    const code = cartCode('AARAV', 2, RULES, () => 0.5);
    expect(code).toBe('MORPAANKHAARAV66');
    expect(code).toMatch(/^MORPAANKH[A-Z]{2,10}[2-9]{2}$/);
  });
  it('is longer than Meta caps a COPY_CODE button at, which is why there is no such button', () => {
    expect(cartCode('AARAV', 2, RULES, () => 0.5).length).toBeGreaterThan(15);
  });
});

describe('sequenceTimes', () => {
  it('puts the second message a day on and the third three days on, at the same time of day', () => {
    // 16:30 IST on the 12th.
    const t = sequenceTimes(new Date('2026-10-12T11:00:00Z'), RULES);
    expect(t.secondAt.toISOString()).toBe('2026-10-13T11:00:00.000Z');
    expect(t.thirdAt.toISOString()).toBe('2026-10-15T11:00:00.000Z');
  });

  it('keeps both inside the send window, for every minute the window is open', () => {
    const w = RULES.cartRecovery.sendWindow;
    for (let m = 0; m < 24 * 60; m += 7) {
      const start = new Date(Date.UTC(2026, 9, 12, 0, 0) + m * 60000);
      if (!withinWindow(start, w)) continue; // a sequence only ever starts inside it
      const t = sequenceTimes(start, RULES);
      expect(withinWindow(t.secondAt, w)).toBe(true);
      expect(withinWindow(t.thirdAt, w)).toBe(true);
      expect(t.thirdAt.getTime()).toBeGreaterThan(t.secondAt.getTime());
    }
  });

  it('moves a time that would fall outside the window to the next opening, never earlier', () => {
    // A start outside the window cannot happen, which is exactly why the guard
    // is worth pinning: it is what a future rule change would lean on.
    const start = new Date('2026-10-12T18:30:00Z'); // 00:00 IST, outside 09:30-22:30
    const t = sequenceTimes(start, RULES);
    expect(withinWindow(t.secondAt, RULES.cartRecovery.sendWindow)).toBe(true);
    expect(t.secondAt.getTime()).toBeGreaterThanOrEqual(start.getTime() + 24 * 3600 * 1000);
  });
});

describe('sequenceEnd', () => {
  it('is when the code closes, once there is a code', () => {
    const end = sequenceEnd({ seqAt: '2026-10-12T11:00:00Z', codeEndsAt: '2026-10-16T11:00:00Z' }, RULES);
    expect(end.toISOString()).toBe('2026-10-16T11:00:00.000Z');
  });

  it('before there is a code, is when the code it would mint would close', () => {
    const c = RULES.cartRecovery;
    const end = sequenceEnd({ seqAt: '2026-10-12T11:00:00Z' }, RULES);
    expect(end.getTime()).toBe(new Date('2026-10-12T11:00:00Z').getTime() + (c.thirdAfterHours + c.codeValidHours) * 3600 * 1000);
  });
});

describe('the customer-facing time words', () => {
  const now = new Date('2026-10-12T11:00:00Z'); // 16:30 IST 12 Oct

  it('names today and tomorrow, and dates anything further out', () => {
    expect(formatExpiresAt(new Date('2026-10-12T15:50:00Z'), now)).toBe('today at 9:20 PM');
    expect(formatExpiresAt(new Date('2026-10-13T15:50:00Z'), now)).toBe('tomorrow at 9:20 PM');
    expect(formatExpiresAt(new Date('2026-10-14T15:50:00Z'), now)).toBe('14 Oct at 9:20 PM');
  });

  it('reads midnight and noon the way a person does', () => {
    expect(formatExpiresAt(new Date('2026-10-12T18:30:00Z'), now)).toBe('tomorrow at 12:00 AM');
    expect(formatExpiresAt(new Date('2026-10-12T06:30:00Z'), now)).toBe('today at 12:00 PM');
  });

  it('rounds the time left to 5 minutes', () => {
    expect(formatTimeLeft(120 * 60000)).toBe('2 hours');
    expect(formatTimeLeft(100 * 60000)).toBe('1 hour 40 minutes');
    expect(formatTimeLeft(50 * 60000)).toBe('50 minutes');
    expect(formatTimeLeft(117 * 60000)).toBe('1 hour 55 minutes');
    expect(formatTimeLeft(60 * 60000)).toBe('1 hour');
    expect(formatTimeLeft(-5000)).toBe('0 minutes');
  });
});

describe('canRestart: a returning shopper, the same cart token', () => {
  const at = '2026-11-06T06:02:00Z';
  const later = '2026-11-20T06:23:00Z';
  const rec = (over = {}) => ({ outcome: 'bag-below-minimum', outcomeAt: at, ...over });

  it('asks again when they come back to a bag that was refused and never messaged', () => {
    expect(canRestart(rec(), later)).toBe(true);
    for (const outcome of ['cooldown', 'marketing-cap', 'unverified-capture']) expect(canRestart(rec({ outcome }), later)).toBe(true);
  });

  it('judges one visit once, so the sweep cannot loop on a verdict', () => {
    expect(canRestart(rec(), at)).toBe(false);
    expect(canRestart(rec(), '2026-11-06T05:30:00Z')).toBe(false);
    expect(canRestart(rec(), undefined)).toBe(false);
  });

  it('never reopens an order, a STOP, or anything that was messaged', () => {
    for (const outcome of ['already-ordered', 'completed', 'opted-out', 'recovered', 'waiting-window', 'shadow']) {
      expect(canRestart(rec({ outcome }), later)).toBe(false);
    }
    expect(canRestart(rec({ firstSentAt: at }), later)).toBe(false);
    expect(canRestart(rec({ outcome: undefined }), later)).toBe(false);
    expect(canRestart(null, later)).toBe(false);
  });
});
