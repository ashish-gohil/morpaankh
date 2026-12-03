/*
 * Flow R behaviour. Every test here is a line off the loophole checklist, and
 * most of them are about the flow NOT sending something.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { config } from '../config.mjs';
import { RULES } from '../../messages/rules.mjs';
import { table, _resetMemory } from '../store/table.mjs';
import { _resetTimers, _peekTimers } from '../timers/schedule.mjs';
import { _resetSecrets } from '../secrets.mjs';
import { makeFakeClients } from '../clients/fakes/index.mjs';
import { fromISTWall } from '../lib/time.mjs';
import { setOptOut, setUndeliverable, touchInbound, markMarketing, canSendMarketing } from '../store/phoneProfile.mjs';
import { getRec, getPhoneLock, lockPhone, getCartLinkMap, getParked, ensureRec, patchRec, allRecs } from '../store/cartRecovery.mjs';
import { getCapture, putCapture } from '../store/cartCapture.mjs';
import { sweepAbandonedCarts } from '../timers/cart-sweep.mjs';
import * as R from './cartRecovery.run.mjs';

const NOW = fromISTWall(2026, 9, 12, 12, 0); // 12:00 IST, inside 09:30-22:30
const PHONE = '+919637361371';
const CHECKOUT_ID = '66743166239092';

function checkout(over = {}) {
  return {
    id: `gid://shopify/AbandonedCheckout/${CHECKOUT_ID}`,
    name: `#${CHECKOUT_ID}`,
    createdAt: '2026-10-12T05:00:00Z', // 10:30 IST, 90 minutes before NOW
    completedAt: null,
    abandonedCheckoutUrl: 'https://www.morpaankh.in/99862610292/checkouts/ac/TOK/recover?key=SECRETKEY&locale=en-IN',
    totalDiscountSet: { shopMoney: { amount: '0.0' } },
    customAttributes: [
      { key: '_otpVerifiedPhoneNumber', value: '919637361371' },
      { key: '_codkAmountType', value: 'cod' },
    ],
    customer: {
      id: 'gid://shopify/Customer/25164544835956',
      firstName: 'Bharti',
      defaultEmailAddress: { emailAddress: 'bharti@example.com' },
    },
    shippingAddress: { firstName: 'Bharti', phone: '+919637361371' },
    lineItems: {
      nodes: [
        {
          title: 'Khili Dhoop',
          quantity: 1,
          originalUnitPriceSet: { shopMoney: { amount: '1599.0' } },
          image: { url: 'https://cdn.shopify.com/s/files/1/x/a.jpg?v=1', width: 1200, height: 1500 },
          variant: { id: 'gid://shopify/ProductVariant/54758494110068', availableForSale: true, selectedOptions: [{ name: 'Size', value: 'XS' }] },
        },
      ],
    },
    ...over,
  };
}

function setup({ cart = checkout(), whatsapp, shopify } = {}) {
  const clients = makeFakeClients({ whatsapp, shopify });
  clients.shopify.seedCheckout(cart);
  return { clients, deps: { clients, now: NOW } };
}

beforeEach(() => {
  _resetMemory();
  _resetTimers();
  _resetSecrets();
  config.ownerAlertPhones = ['+919999999999'];
  config.flows.R = { enabled: true, startAt: '2026-10-01T00:00:00Z' };
  config.cartRecoveryAllowlist = [];
});

const templates = (wa) => wa.sent.filter((s) => s.type === 'template').map((s) => s.name);
const discounts = (sh) => sh.calls.filter((c) => c.op === 'createDiscountCode').map((c) => c.args);
const tagsAdded = (sh) => sh.calls.filter((c) => c.op === 'tagsAdd').flatMap((c) => c.tags);
const alerts = (wa) => wa.sent.filter((s) => s.type === 'template' && s.name.startsWith('ops_alert'));
const timerNames = () => _peekTimers().map((t) => t.name);

const HOUR = 3600 * 1000;
/** The same deps, some hours on. */
const later = (deps, hours) => ({ ...deps, now: new Date(NOW.getTime() + hours * HOUR) });
/**
 * The whole sequence, through to the third message: a reminder now, a second
 * a day on, and the private code three days on.
 */
async function toOffer(deps) {
  await R.onFirst(CHECKOUT_ID, deps);
  await R.onSecond(CHECKOUT_ID, later(deps, 24));
  return R.onThird(CHECKOUT_ID, later(deps, 72));
}
const sentNames = (wa) => wa.sent.map((m) => m.name || m.type);

describe('message 1', () => {
  it('sends a plain reminder, makes NO code, locks the phone and arms both later messages', async () => {
    const { clients, deps } = setup();
    const out = await R.onFirst(CHECKOUT_ID, deps);
    expect(out.sent).toBe(true);

    expect(templates(clients.whatsapp)).toEqual(['cart_reminder_v1']);
    // The code belongs to the third message. Minting one here would leave a
    // live single-use code behind every reminder that is never acted on.
    expect(discounts(clients.shopify)).toHaveLength(0);

    const rec = await getRec(CHECKOUT_ID);
    expect(rec.firstSentAt).toBeTruthy();
    expect(rec.code).toBeUndefined();
    expect(rec.codeEndsAt).toBeUndefined();
    // A successful send is NOT an outcome: the sequence is still running.
    expect(rec.outcome).toBeUndefined();

    const lock = await getPhoneLock(PHONE);
    expect(lock.checkoutId).toBe(CHECKOUT_ID);
    expect(new Date(lock.lockUntil).getTime() - NOW.getTime()).toBe(RULES.cartRecovery.cooldownDays * 86400 * 1000);

    expect(timerNames()).toEqual(expect.arrayContaining([`R-${CHECKOUT_ID}-second`, `R-${CHECKOUT_ID}-third`]));
    expect(await getCartLinkMap(rec.token)).toMatchObject({ checkoutId: CHECKOUT_ID });
  });

  it('the reminder names no code, no saving and no deadline', async () => {
    // Everything the template is handed. A reminder that hints at an offer it
    // does not carry is a claim we cannot honour.
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    const sent = JSON.stringify(clients.whatsapp.sent[0].components);
    expect(sent).not.toMatch(/MORPAANKH[A-Z]+\d/);
    expect(sent).not.toContain('₹');
    expect(sent).toContain('Bharti');
  });

  it('arms the later messages a day and three days on, at the same time of day', async () => {
    const { deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    const at = Object.fromEntries(_peekTimers().map((t) => [t.name, t.at.getTime() - NOW.getTime()]));
    expect(at[`R-${CHECKOUT_ID}-second`]).toBe(24 * HOUR);
    expect(at[`R-${CHECKOUT_ID}-third`]).toBe(72 * HOUR);
    // Serialised per phone, like everything else this flow does to one person.
    expect(_peekTimers().every((t) => t.groupId === `phone:${PHONE}`)).toBe(true);
  });

  it('the Shopify code cannot stack, is single use, and ends when we said it would', async () => {
    const { clients, deps } = setup();
    await toOffer(deps);
    const rec = await getRec(CHECKOUT_ID);
    const args = discounts(clients.shopify)[0];
    expect(args.endsAt).toBe(rec.codeEndsAt);
    expect(args.code).toBe(rec.code);
    /*
     * usageLimit 1, appliesOncePerCustomer and combinesWith are fixed inside
     * the existing createDiscountCode, which is why Flow R reuses it rather
     * than writing its own mutation. The mutation's own variables are asserted
     * against a stubbed fetch in clients/discount-code.test.mjs; what this
     * test owns is that Flow R passes nothing that could loosen them.
     */
    expect(Object.keys(args).sort()).toEqual(
      ['amountInr', 'code', 'endsAt', 'minSubtotalInr', 'startsAt', 'title'].sort(),
    );
  });

  it('a gated send creates no code and takes no lock, because nothing went out', async () => {
    // DRY_RUN or a SEND_ALLOWLIST that does not hold this number. The send's
    // own reply comes back AFTER the Shopify code exists, so asking the client
    // first is the only thing that stops an orphan single-use code per cart.
    const { clients, deps } = setup({ whatsapp: { skipWith: 'not_allowlisted' } });
    await R.onFirst(CHECKOUT_ID, deps);

    expect((await getRec(CHECKOUT_ID)).outcome).toBe('send-not_allowlisted');
    expect(discounts(clients.shopify)).toHaveLength(0);
    expect(templates(clients.whatsapp)).toHaveLength(0);
    expect(await getPhoneLock(PHONE)).toBe(null);
    expect(timerNames()).toHaveLength(0);
  });

  it('writes nothing at all when the flow is off, so the next sweep retries', async () => {
    config.flows.R = { enabled: false, startAt: '2026-10-01T00:00:00Z' };
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    expect(await getRec(CHECKOUT_ID)).toBe(null);
    expect(templates(clients.whatsapp)).toHaveLength(0);
  });

  it('writes nothing outside the send window either', async () => {
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, { ...deps, now: fromISTWall(2026, 9, 12, 23, 0) });
    expect(await getRec(CHECKOUT_ID)).toBe(null);
    expect(templates(clients.whatsapp)).toHaveLength(0);
  });

  it('an SQS redelivery sends once', async () => {
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    await R.onFirst(CHECKOUT_ID, deps);
    await R.onFirst(CHECKOUT_ID, deps);
    expect(templates(clients.whatsapp).filter((n) => n === 'cart_reminder_v1')).toHaveLength(1);
    expect(discounts(clients.shopify)).toHaveLength(0);
  });

  it('a second checkout from the same phone is refused for 30 days', async () => {
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    const second = checkout({ id: 'gid://shopify/AbandonedCheckout/999', name: '#999' });
    clients.shopify.seedCheckout(second);
    await R.onFirst('999', deps);
    expect(await getRec('999')).toMatchObject({ outcome: 'cooldown' });
    expect(templates(clients.whatsapp).filter((n) => n === 'cart_reminder_v1')).toHaveLength(1);
  });

  it('honours an EXPIRED lock even though DynamoDB has not deleted the row', async () => {
    const { clients, deps } = setup();
    // A row that is still physically there, which is normal: TTL deletion runs
    // on Dynamo's own schedule and is routinely days late.
    await lockPhone(PHONE, { checkoutId: 'old', until: new Date(NOW.getTime() - 1000), now: new Date(NOW.getTime() - 40 * 86400 * 1000) });
    expect(await getPhoneLock(PHONE)).toBeTruthy();
    await R.onFirst(CHECKOUT_ID, deps);
    expect(templates(clients.whatsapp)).toContain('cart_reminder_v1');
    expect((await getPhoneLock(PHONE)).checkoutId).toBe(CHECKOUT_ID);
  });

  it('a bag that already gets as much as we could offer still gets both reminders, and never a code', async () => {
    // A bag carrying a better discount than 20% of itself.
    const { clients, deps } = setup({ cart: checkout({ totalDiscountSet: { shopMoney: { amount: '400.0' } } }) });
    expect(await R.onFirst(CHECKOUT_ID, deps)).toMatchObject({ sent: true });
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ sent: true });
    await R.onThird(CHECKOUT_ID, later(deps, 72));
    expect(templates(clients.whatsapp)).toHaveLength(2);
    expect(templates(clients.whatsapp)[0]).toBe('cart_reminder_v1');
    expect(discounts(clients.shopify)).toHaveLength(0);
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ thirdSkipped: 'public-offer-better' });
  });

  /*
   * The cart that exposed it, 2026-11-19: one Khili Dhoop at Rs 1,249, OTP
   * verified, never ordered, and the old gate sent it nothing at all.
   */
  it('a one-piece Rs 1,249 bag gets both reminders, and no code at the third', async () => {
    const small = checkout();
    small.lineItems.nodes[0].originalUnitPriceSet = { shopMoney: { amount: '1249.0' } };
    const { clients, deps } = setup({ cart: small });
    expect(await R.onFirst(CHECKOUT_ID, deps)).toMatchObject({ sent: true });
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ sent: true });
    await R.onThird(CHECKOUT_ID, later(deps, 72));
    expect(templates(clients.whatsapp)).toHaveLength(2);
    expect(discounts(clients.shopify)).toHaveLength(0);
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ thirdSkipped: 'bag-below-minimum' });
  });

  /*
   * The one that would be a silent pricing bug. Without the live codes the
   * floor is only what is already applied, so this bag would be offered Rs 130
   * while WELCOME150 offers Rs 150 on the cart page.
   */
  it('refuses to offer at all when the live discount codes cannot be read', async () => {
    const { clients, deps } = setup({ shopify: { failPublicCodes: 'Access denied for discountNodes field' } });
    await R.onFirst(CHECKOUT_ID, deps);
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ outcome: 'no-public-codes' });
    expect(templates(clients.whatsapp).filter((n) => n.startsWith('cart_'))).toHaveLength(0);
    expect(discounts(clients.shopify)).toHaveLength(0);
    expect(await getPhoneLock(PHONE)).toBe(null);
    expect(alerts(clients.whatsapp).length).toBeGreaterThan(0);
  });

  it('only alerts once a day about an account-wide failure', async () => {
    const { clients, deps } = setup({ shopify: { failPublicCodes: 'nope' } });
    await R.onFirst(CHECKOUT_ID, deps);
    clients.shopify.seedCheckout(checkout({ id: 'gid://shopify/AbandonedCheckout/777', name: '#777' }));
    await R.onFirst('777', deps);
    expect(alerts(clients.whatsapp)).toHaveLength(1);
  });

  it('the 7-day cap holds back the code, not the two reminders (owner, 2026-12-02)', async () => {
    const { clients, deps } = setup();
    await markMarketing(PHONE, new Date(NOW.getTime() - 2 * 86400 * 1000));
    // Three days on the cap still has two days to run, so no code is made.
    expect(await toOffer(deps)).toMatchObject({ skipped: 'marketing-cap' });
    expect(templates(clients.whatsapp)).toEqual(['cart_reminder_v1', 'cart_reminder_two_v1']);
    expect(discounts(clients.shopify)).toHaveLength(0);
  });

  it('and the code goes out once the cap has run out by message 3', async () => {
    const { clients, deps } = setup();
    await markMarketing(PHONE, new Date(NOW.getTime() - 5 * 86400 * 1000));
    expect(await toOffer(deps)).toMatchObject({ sent: true });
    expect(templates(clients.whatsapp)).toEqual(['cart_reminder_v1', 'cart_reminder_two_v1', 'cart_recovery_v1']);
  });

  it('a marketing opt-out made in WhatsApp still stops everything', async () => {
    const { clients, deps } = setup();
    const { setMarketingOptOut } = await import('../store/phoneProfile.mjs');
    await setMarketingOptOut(PHONE, true);
    await R.onFirst(CHECKOUT_ID, deps);
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ outcome: 'marketing-cap' });
    expect(templates(clients.whatsapp)).toHaveLength(0);
  });

  it('refuses an opted-out or undeliverable number without taking the lock', async () => {
    const a = setup();
    await setOptOut(PHONE, true);
    await R.onFirst(CHECKOUT_ID, a.deps);
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ outcome: 'opted-out' });
    expect(await getPhoneLock(PHONE)).toBe(null);

    _resetMemory();
    const b = setup();
    await setUndeliverable(PHONE);
    await R.onFirst(CHECKOUT_ID, b.deps);
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ outcome: 'undeliverable' });
    expect(await getPhoneLock(PHONE)).toBe(null);
  });

  it('does not message someone who has already ordered since walking away', async () => {
    const { clients, deps } = setup();
    clients.shopify.seed({
      id: 'gid://shopify/Order/555',
      name: '#555',
      createdAt: '2026-10-12T06:00:00Z',
      customer: { id: 'gid://shopify/Customer/25164544835956' },
    });
    await R.onFirst(CHECKOUT_ID, deps);
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ outcome: 'already-ordered' });
    expect(templates(clients.whatsapp)).toHaveLength(0);
  });

  /*
   * The sweep bounds its Shopify query to 12 hours, so a stale checkout is
   * normally never listed. This is the other half: the queue can hold a
   * message for minutes, and the flow can be re-enabled with an old record in
   * flight, so onFirst re-reads and refuses on its own.
   */
  it('refuses a checkout that has aged past 12h by the time the worker gets to it', async () => {
    const { clients, deps } = setup({ cart: checkout({ createdAt: '2026-10-11T05:00:00Z', updatedAt: '2026-10-12T06:29:00Z' }) });
    await R.onFirst(CHECKOUT_ID, deps);
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ outcome: 'too-old', skipReason: 'too-old' });
    expect(templates(clients.whatsapp)).toHaveLength(0);
    expect(discounts(clients.shopify)).toHaveLength(0);
  });

  it('refuses one that was completed between the sweep and the worker', async () => {
    const { clients, deps } = setup({ cart: checkout({ completedAt: '2026-10-12T06:00:00Z' }) });
    await R.onFirst(CHECKOUT_ID, deps);
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ outcome: 'completed' });
    expect(templates(clients.whatsapp)).toHaveLength(0);
  });

  it('retries past a code collision and widens to three digits', async () => {
    // Six two-digit attempts collide, so the seventh must be a three-digit one.
    const { clients, deps } = setup({ shopify: { takenCodes: Array(6).fill(true) } });
    await toOffer(deps);
    const tried = discounts(clients.shopify).map((a) => a.code);
    expect(tried).toHaveLength(7);
    expect(tried.slice(0, 6).every((c) => /^MORPAANKHBHARTI[2-9]{2}$/.test(c))).toBe(true);
    expect(tried[6]).toMatch(/^MORPAANKHBHARTI[2-9]{3}$/);
    expect((await getRec(CHECKOUT_ID)).code).toBe(tried[6]);
    expect(templates(clients.whatsapp)).toContain('cart_recovery_v1');
  });

  it('uses the plain template when the bag has no photo, at every stage', async () => {
    const cart = checkout();
    cart.lineItems.nodes[0].image = null;
    const { clients, deps } = setup({ cart });
    await toOffer(deps);
    expect(templates(clients.whatsapp)).toEqual(['cart_reminder_plain_v1', 'cart_reminder_two_plain_v1', 'cart_recovery_plain_v1']);
  });
});

describe('shadow mode', () => {
  it('creates no code, writes no lock and sends nothing', async () => {
    config.cartRecoveryAllowlist = ['+919999999999'];
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    expect(templates(clients.whatsapp)).toHaveLength(0);
    expect(discounts(clients.shopify)).toHaveLength(0);
    expect(await getPhoneLock(PHONE)).toBe(null);
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ outcome: 'shadow' });
  });

  it('logs once per checkout, not once per sweep', async () => {
    config.cartRecoveryAllowlist = ['+919999999999'];
    const { deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    const first = await getRec(CHECKOUT_ID);
    await R.onFirst(CHECKOUT_ID, deps);
    // The outcome is what stops it: a second pass sees it and returns early.
    expect((await getRec(CHECKOUT_ID)).outcomeAt).toBe(first.outcomeAt);
  });

  it('still messages a phone that IS on the allowlist', async () => {
    config.cartRecoveryAllowlist = [PHONE];
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    expect(templates(clients.whatsapp)).toContain('cart_reminder_v1');
  });
});

describe('a first message Meta refuses', () => {
  it('131026, this number cannot receive WhatsApp: over, and no lock', async () => {
    const { clients, deps } = setup({ whatsapp: { failTemplateWith: 131026 } });
    await R.onFirst(CHECKOUT_ID, deps);
    const rec = await getRec(CHECKOUT_ID);
    expect(rec.outcome).toBe('meta-131026');
    expect(rec.firstSentAt).toBeUndefined();
    expect(await getPhoneLock(PHONE)).toBe(null);
    // The later timers were armed before the send, so they fire. They must
    // find the outcome and send nothing.
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ skipped: 'outcome-meta-131026' });
    expect(await R.onThird(CHECKOUT_ID, later(deps, 72))).toMatchObject({ skipped: 'outcome-meta-131026' });
    expect(clients.whatsapp.sent.filter((m) => m.type !== 'template' || m.name.startsWith('cart_'))).toHaveLength(0);
  });

  it('132001, the template is not usable: over, and the owner is told', async () => {
    const { clients, deps } = setup({ whatsapp: { failTemplateWith: 132001 } });
    await R.onFirst(CHECKOUT_ID, deps);
    expect((await getRec(CHECKOUT_ID)).outcome).toBe('template-unusable');
    expect(await getPhoneLock(PHONE)).toBe(null);
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ skipped: 'outcome-template-unusable' });
  });

  /*
   * THE ONE THAT CHANGED. 131049 is Meta's per-person marketing limit, it is
   * not about us, and it refused 11 of this flow's first 27 sends. It used to
   * end the sequence. Now the next two messages still try, a day and three
   * days on, which is the spacing Meta asks for.
   */
  it('131049, the per-person marketing limit: parked, the phone held, and the later messages still try', async () => {
    const { clients, deps } = setup({ whatsapp: { failTemplateWith: 131049 } });
    await R.onFirst(CHECKOUT_ID, deps);
    const rec = await getRec(CHECKOUT_ID);
    expect(rec.outcome).toBe('waiting-window');
    expect(rec.firstSentAt).toBeUndefined();
    expect(rec).toMatchObject({ deliveryFailed: true, deliveryError: 131049 });
    expect((await getParked(PHONE)).checkoutId).toBe(CHECKOUT_ID);
    // Held, so a second cart cannot start a second sequence alongside this one.
    expect((await getPhoneLock(PHONE)).checkoutId).toBe(CHECKOUT_ID);

    // A day on, Meta lets it through.
    clients.whatsapp.sendTemplate = async (a) => {
      clients.whatsapp.sent.push({ type: 'template', ...a });
      return { messageId: 'wamid-second' };
    };
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ sent: true });
    expect(templates(clients.whatsapp)).toContain('cart_reminder_two_v1');
    expect((await getRec(CHECKOUT_ID)).secondSentAt).toBeTruthy();
  });

  it('refused all three times: nothing was seen, so the 30-day lock goes back', async () => {
    const { deps } = setup({ whatsapp: { failTemplateWith: 131049 } });
    await toOffer(deps);
    expect(await getPhoneLock(PHONE)).toBe(null);
    // One code was made for the third attempt and it is parked with the cart,
    // so a reply inside its life can still deliver it.
    const rec = await getRec(CHECKOUT_ID);
    expect(rec.code).toBeTruthy();
    expect((await getParked(PHONE)).until).toBe(rec.codeEndsAt);
  });

  it('the bag record is gone by message 3 and nothing was delivered: the lock goes back', async () => {
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    await R.onSecond(CHECKOUT_ID, later(deps, 24));
    clients.shopify.carts.clear();
    expect(await R.onThird(CHECKOUT_ID, later(deps, 72))).toMatchObject({ skipped: 'checkout-gone' });
    expect(await getPhoneLock(PHONE)).toBe(null);
  });

  it('but never frees a lock another sequence holds', async () => {
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    const { releasePhoneLock } = await import('../store/cartRecovery.mjs');
    await releasePhoneLock(PHONE);
    await lockPhone(PHONE, { checkoutId: 'OTHER', until: new Date(NOW.getTime() + 20 * 86400000), now: NOW });
    clients.shopify.carts.clear();
    await R.onThird(CHECKOUT_ID, later(deps, 72));
    expect((await getPhoneLock(PHONE)).checkoutId).toBe('OTHER');
  });

  it('lets a genuinely transient failure throw, so SQS redelivers it', async () => {
    const { deps } = setup({ whatsapp: { failTemplateWith: 500 } });
    await expect(R.onFirst(CHECKOUT_ID, deps)).rejects.toThrow();
    expect(await getPhoneLock(PHONE)).toBe(null);
  });
});

describe('the second message, a day on', () => {
  const started = async (over) => {
    const s = setup(over);
    await R.onFirst(CHECKOUT_ID, s.deps);
    return s;
  };

  it('is a second plain reminder: no code, no saving', async () => {
    const { clients, deps } = await started();
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ sent: true });
    expect(templates(clients.whatsapp)).toEqual(['cart_reminder_v1', 'cart_reminder_two_v1']);
    expect(discounts(clients.shopify)).toHaveLength(0);
    const rec = await getRec(CHECKOUT_ID);
    expect(rec.secondSentAt).toBeTruthy();
    expect(rec.code).toBeUndefined();
  });

  it('never sends twice', async () => {
    const { clients, deps } = await started();
    await R.onSecond(CHECKOUT_ID, later(deps, 24));
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ skipped: 'already-sent' });
    expect(templates(clients.whatsapp).filter((n) => n === 'cart_reminder_two_v1')).toHaveLength(1);
  });

  it('does not go to anyone who has opted out', async () => {
    const { clients, deps } = await started();
    await setOptOut(PHONE, true);
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ skipped: 'opted-out' });
    expect(await R.onThird(CHECKOUT_ID, later(deps, 72))).toMatchObject({ skipped: 'opted-out' });
    expect(templates(clients.whatsapp)).toEqual(['cart_reminder_v1']);
    expect(discounts(clients.shopify)).toHaveLength(0);
  });

  it('stops when they have written to us since our last message', async () => {
    const { deps } = await started();
    await touchInbound(PHONE, new Date(NOW.getTime() + 2 * HOUR));
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ skipped: 'they-replied' });
  });

  it('stops after Talk to us, and for a number that cannot receive WhatsApp', async () => {
    const a = await started();
    await R.onTap(CHECKOUT_ID, 'help', PHONE, a.deps);
    expect(await R.onSecond(CHECKOUT_ID, later(a.deps, 24))).toMatchObject({ skipped: 'asked-for-a-person' });

    _resetMemory(); _resetTimers();
    const b = await started();
    await setUndeliverable(PHONE);
    expect(await R.onSecond(CHECKOUT_ID, later(b.deps, 24))).toMatchObject({ skipped: 'undeliverable' });
  });

  it('stops when the checkout has been completed, or has gone', async () => {
    const a = await started();
    a.clients.shopify.seedCheckout(checkout({ completedAt: '2026-10-12T08:00:00Z' }));
    expect(await R.onSecond(CHECKOUT_ID, later(a.deps, 24))).toMatchObject({ skipped: 'completed' });
  });

  it('stops when the flow has been switched off since', async () => {
    const { deps } = await started();
    config.flows.R = { enabled: false, startAt: '2026-10-01T00:00:00Z' };
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ skipped: 'flow-r-off' });
  });

  it('does nothing, and writes nothing, for a cart it has no record of', async () => {
    const { deps } = setup();
    expect(await R.onSecond('404404', later(deps, 24))).toEqual({ skipped: 'no-record' });
    // Writing the reason down would have invented a cart row.
    expect(await getRec('404404')).toBe(null);
  });

  it('a timer that fires outside the send window is moved to the next opening, not dropped', async () => {
    const { clients, deps } = await started();
    const night = fromISTWall(2026, 9, 13, 23, 30);
    const out = await R.onSecond(CHECKOUT_ID, { ...deps, now: night });
    expect(out.deferred).toBeTruthy();
    expect(templates(clients.whatsapp)).toEqual(['cart_reminder_v1']);
    const t = _peekTimers().find((x) => x.name === `R-${CHECKOUT_ID}-second`);
    expect(t.at.getTime()).toBe(fromISTWall(2026, 9, 14, 9, 30).getTime());
  });

  it('still goes when the FIRST message was refused by Meta on the status webhook', async () => {
    // The old reminder was skipped whenever message 1 had failed, so a shopper
    // Meta refused once was never tried again.
    const { clients, deps } = await started();
    await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 131049 }] }, NOW, 'cart_reminder');
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ sent: true });
    expect(templates(clients.whatsapp)).toContain('cart_reminder_two_v1');
  });

  it('a second template that is not approved yet does not cost them the third', async () => {
    const { clients, deps } = await started();
    const real = clients.whatsapp.sendTemplate;
    clients.whatsapp.sendTemplate = async (a) => {
      if (a.name.startsWith('cart_reminder_two')) {
        const e = new Error('template not approved');
        e.waCode = 132001;
        throw e;
      }
      return real(a);
    };
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ skipped: 'template-unusable' });
    expect((await getRec(CHECKOUT_ID)).outcome).toBeUndefined();
    expect(await R.onThird(CHECKOUT_ID, later(deps, 72))).toMatchObject({ sent: true });
  });
});

describe('the third message, three days on: the private code', () => {
  it('is the first and only place a code is made', async () => {
    const { clients, deps } = setup();
    const out = await toOffer(deps);
    expect(out.sent).toBe(true);
    expect(templates(clients.whatsapp)).toEqual(['cart_reminder_v1', 'cart_reminder_two_v1', 'cart_recovery_v1']);

    const made = discounts(clients.shopify);
    expect(made).toHaveLength(1);
    // Beats WELCOME150's Rs 150 on this bag, exactly as the fixtures say.
    expect(made[0].amountInr).toBe(200);
    // 0.9 of the bag, and never below minSubtotalFloorInr.
    expect(made[0].minSubtotalInr).toBe(1439);
    expect(made[0].title).toBe(`Cart recovery #${CHECKOUT_ID}`);
    // Never a phone number in a Shopify title: it shows in the admin list.
    expect(made[0].title).not.toContain('9637');

    const rec = await getRec(CHECKOUT_ID);
    expect(rec.code).toMatch(/^MORPAANKHBHARTI[2-9]{2}$/);
    expect(rec.thirdSentAt).toBeTruthy();
    expect(rec.outcome).toBeUndefined();
  });

  it('the code really expires, 24 hours after it was made, and the message says the same time', async () => {
    const { clients, deps } = setup();
    await toOffer(deps);
    const rec = await getRec(CHECKOUT_ID);
    const made = discounts(clients.shopify)[0];
    const madeAt = NOW.getTime() + 72 * HOUR;
    expect(new Date(rec.codeEndsAt).getTime() - madeAt).toBe(RULES.cartRecovery.codeValidHours * HOUR);
    // Between 24 and 48 hours, as the brief asks, and the SAME instant on the
    // Shopify code as on our own row: that is what "a real expiry" means.
    expect(RULES.cartRecovery.codeValidHours).toBeGreaterThanOrEqual(24);
    expect(RULES.cartRecovery.codeValidHours).toBeLessThanOrEqual(48);
    expect(made.endsAt).toBe(rec.codeEndsAt);
  });

  it('a redelivery makes one code and tells the customer one closing time', async () => {
    const { clients, deps } = setup();
    await toOffer(deps);
    const first = await getRec(CHECKOUT_ID);
    // The same record again, an hour late.
    await R.onThird(CHECKOUT_ID, later(deps, 73));
    expect(discounts(clients.shopify)).toHaveLength(1);
    expect(templates(clients.whatsapp).filter((n) => n === 'cart_recovery_v1')).toHaveLength(1);
    expect((await getRec(CHECKOUT_ID)).codeEndsAt).toBe(first.codeEndsAt);
  });

  it('keeps one closing time even when the send fails after the code was made', async () => {
    // The code exists, the send throws, SQS redelivers a minute later. The
    // closing time must still be the one the Shopify code actually has.
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    const real = clients.whatsapp.sendTemplate;
    clients.whatsapp.sendTemplate = async () => { const e = new Error('boom'); e.status = 500; throw e; };
    await expect(R.onThird(CHECKOUT_ID, later(deps, 72))).rejects.toThrow();
    clients.whatsapp.sendTemplate = real;
    await R.onThird(CHECKOUT_ID, { ...deps, now: new Date(NOW.getTime() + 72 * HOUR + 60000) });
    const rec = await getRec(CHECKOUT_ID);
    expect(discounts(clients.shopify)).toHaveLength(1);
    expect(rec.codeEndsAt).toBe(discounts(clients.shopify)[0].endsAt);
    expect(new Date(rec.codeEndsAt).getTime()).toBe(NOW.getTime() + (72 + RULES.cartRecovery.codeValidHours) * HOUR);
  });

  it('works the offer out against the public codes as they stand on the day', async () => {
    // Nothing better was public when the sequence began. By day three a
    // bigger public code is live, so the private one would be the worse deal.
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    clients.shopify.publicCodeDiscounts = async () => [
      { code: 'FESTIVE', title: 'FESTIVE', type: 'amount', amountPaise: 40000, minSubtotalPaise: 0 },
    ];
    const out = await R.onThird(CHECKOUT_ID, later(deps, 72));
    expect(out.skipped).toBeTruthy();
    expect(discounts(clients.shopify)).toHaveLength(0);
    expect(templates(clients.whatsapp)).not.toContain('cart_recovery_v1');
  });

  it('refuses to offer blind when the live codes cannot be read', async () => {
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    clients.shopify.publicCodeDiscounts = async () => { throw new Error('Access denied for discountNodes field'); };
    expect(await R.onThird(CHECKOUT_ID, later(deps, 72))).toMatchObject({ skipped: 'no-public-codes' });
    expect(discounts(clients.shopify)).toHaveLength(0);
    expect(alerts(clients.whatsapp).length).toBeGreaterThan(0);
  });

  it('a gated send makes no code', async () => {
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    clients.whatsapp.sendSkipReason = () => 'dry_run';
    expect(await R.onThird(CHECKOUT_ID, later(deps, 72))).toMatchObject({ skipped: 'send-dry_run' });
    expect(discounts(clients.shopify)).toHaveLength(0);
  });

  it('is not sent once they have ordered, and no code is made for them', async () => {
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    clients.shopify.seed({
      id: 'gid://shopify/Order/555',
      name: '#555',
      createdAt: '2026-10-13T06:00:00Z',
      customer: { id: 'gid://shopify/Customer/25164544835956' },
    });
    expect(await R.onThird(CHECKOUT_ID, later(deps, 72))).toMatchObject({ skipped: 'ordered' });
    expect(discounts(clients.shopify)).toHaveLength(0);
  });

  it('is not sent to someone who has written to us since the last message, and no code is made', async () => {
    // A person is already talking to them. A templated offer landing on top
    // of that conversation is the kind of thing that gets a number blocked.
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    await R.onSecond(CHECKOUT_ID, later(deps, 24));
    await touchInbound(PHONE, new Date(NOW.getTime() + 30 * HOUR));
    expect(await R.onThird(CHECKOUT_ID, later(deps, 72))).toMatchObject({ skipped: 'they-replied' });
    expect(discounts(clients.shopify)).toHaveLength(0);
    expect(templates(clients.whatsapp)).not.toContain('cart_recovery_v1');
  });

  it('records which code belongs to which cart', async () => {
    const { deps } = setup();
    await toOffer(deps);
    const rec = await getRec(CHECKOUT_ID);
    expect(await table.get(`CARTCODE#${rec.code}`, 'MAP')).toMatchObject({ checkoutId: CHECKOUT_ID });
  });
});

describe('Talk to us', () => {
  it('replies, calls off both later messages and names the bag to the owner', async () => {
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    await R.onTap(CHECKOUT_ID, 'help', PHONE, deps);
    const texts = clients.whatsapp.sent.filter((s) => s.type === 'text').map((s) => s.body);
    expect(texts.some((t) => /Someone from our team will message you here shortly/.test(t))).toBe(true);
    // There is no code yet, so the reply must not mention one.
    expect(texts.some((t) => /is open until/.test(t))).toBe(false);
    expect((await getRec(CHECKOUT_ID)).helpRequestedAt).toBeTruthy();
    expect(timerNames()).toHaveLength(0);
    const alert = alerts(clients.whatsapp)[0];
    expect(JSON.stringify(alert)).toMatch(/Talk to us/);
    // Only the last four digits ever reach an alert.
    expect(JSON.stringify(alert)).not.toContain('919637361371');
  });

  it('names the code while it is open, and not once it has closed', async () => {
    const a = setup();
    await toOffer(a.deps);
    await R.onTap(CHECKOUT_ID, 'help', PHONE, later(a.deps, 73));
    const open = a.clients.whatsapp.sent.filter((s) => s.type === 'text').map((s) => s.body);
    expect(open.some((t) => /is open until/.test(t))).toBe(true);

    _resetMemory(); _resetTimers();
    const b = setup();
    await toOffer(b.deps);
    const rec = await getRec(CHECKOUT_ID);
    await R.onTap(CHECKOUT_ID, 'help', PHONE, { ...b.deps, now: new Date(new Date(rec.codeEndsAt).getTime() + 1000) });
    const closed = b.clients.whatsapp.sent.filter((s) => s.type === 'text').map((s) => s.body);
    expect(closed.some((t) => /and your bag stays saved\.$/.test(t))).toBe(true);
    expect(closed.some((t) => /is open until/.test(t))).toBe(false);
  });

  /*
   * The router's ownsOrder() fails open on an id it has never seen, and a Flow
   * R payload carries a CHECKOUT id, so there is never a STATE row for it and
   * that gate always passes. This strict check is the only thing standing
   * between a clear-text payload and somebody else's bag.
   */
  it('ignores a tap from a phone that does not own the checkout', async () => {
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    const before = clients.whatsapp.sent.length;
    await R.onTap(CHECKOUT_ID, 'help', '+919111111111', deps);
    expect(clients.whatsapp.sent.length).toBe(before);
    expect((await getRec(CHECKOUT_ID)).helpRequestedAt).toBeUndefined();
  });
});

describe('an order that came back', () => {
  const orderPayload = (over = {}) => ({
    id: 5551212,
    name: '#1201',
    created_at: '2026-10-12T09:00:00Z',
    note_attributes: [{ name: '_otpVerifiedPhoneNumber', value: '919637361371' }],
    discount_codes: [],
    ...over,
  });
  // Three days on plus two and a half hours: after the code went out, inside its life.
  const AFTER_OFFER = '2026-10-15T09:00:00Z';

  it('came back with the code: attributed, tagged, and owed the gift', async () => {
    const { clients, deps } = setup();
    await toOffer(deps);
    const rec = await getRec(CHECKOUT_ID);
    await R.onOrderCreated(orderPayload({ created_at: AFTER_OFFER, discount_codes: [{ code: rec.code }] }), { ...deps, now: new Date(AFTER_OFFER) });

    const after = await getRec(CHECKOUT_ID);
    expect(after).toMatchObject({ outcome: 'recovered', orderId: '5551212', codeUsed: true });
    expect(tagsAdded(clients.shopify)).toEqual(expect.arrayContaining(['wa-cart-recovered', 'gift-in-parcel']));
  });

  it('came back after a reminder, before any code: attributed, both later messages cancelled, no gift owed', async () => {
    // Nothing was promised yet. They simply came back, which is the best
    // outcome there is: a recovered order and no discount given away.
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    expect(timerNames()).toHaveLength(2);
    await R.onOrderCreated(orderPayload(), { ...deps, now: new Date('2026-10-12T09:00:00Z') });

    expect(await getRec(CHECKOUT_ID)).toMatchObject({ outcome: 'recovered', orderId: '5551212', codeUsed: false });
    expect(tagsAdded(clients.shopify)).toContain('wa-cart-recovered');
    expect(tagsAdded(clients.shopify)).not.toContain('gift-in-parcel');
    expect(timerNames()).toHaveLength(0);
    // No code was ever offered, so nobody "missed" one.
    expect(JSON.stringify(alerts(clients.whatsapp))).not.toMatch(/was NOT applied/);
    expect(discounts(clients.shopify)).toHaveLength(0);
  });

  it('is matched by the code alone, when nothing else on the order matches', async () => {
    /*
     * ORDER #1239 as it could have been: a different phone on the order, no
     * OTP attribute, another customer record. The private code is unique to
     * one cart, so it names that cart with no inference at all.
     */
    const { clients, deps } = setup();
    await toOffer(deps);
    const rec = await getRec(CHECKOUT_ID);
    await R.onOrderCreated(
      { id: 990011, name: '#1239', created_at: AFTER_OFFER, note_attributes: [], phone: '+919000000009', customer: { id: 1 }, discount_codes: [{ code: rec.code.toLowerCase() }] },
      { ...deps, now: new Date(AFTER_OFFER) },
    );
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ outcome: 'recovered', orderId: '990011', codeUsed: true });
    expect(tagsAdded(clients.shopify)).toEqual(expect.arrayContaining(['wa-cart-recovered', 'gift-in-parcel']));
  });

  it('alerts the owner when they came back and the code was NOT applied', async () => {
    const { clients, deps } = setup();
    await toOffer(deps);
    await R.onOrderCreated(orderPayload({ created_at: AFTER_OFFER }), { ...deps, now: new Date(AFTER_OFFER) });
    expect((await getRec(CHECKOUT_ID)).codeUsed).toBe(false);
    expect(JSON.stringify(alerts(clients.whatsapp))).toMatch(/was NOT applied/);
  });

  it('stops every later message either way', async () => {
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    await R.onOrderCreated(orderPayload(), deps);
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ skipped: 'outcome-recovered' });
    expect(await R.onThird(CHECKOUT_ID, later(deps, 72))).toMatchObject({ skipped: 'outcome-recovered' });
    expect(templates(clients.whatsapp)).toEqual(['cart_reminder_v1']);
    expect(discounts(clients.shopify)).toHaveLength(0);
  });

  it('is idempotent and ignores an order outside the attribution window', async () => {
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    await R.onOrderCreated(orderPayload(), deps);
    const once = await getRec(CHECKOUT_ID);
    await R.onOrderCreated(orderPayload(), deps);
    expect((await getRec(CHECKOUT_ID)).orderId).toBe(once.orderId);
    expect(tagsAdded(clients.shopify).filter((t) => t === 'wa-cart-recovered')).toHaveLength(1);

    // An order placed days after the grace period is not ours to claim.
    _resetMemory();
    const b = setup();
    await R.onFirst(CHECKOUT_ID, b.deps);
    await R.onOrderCreated(orderPayload({ created_at: '2026-10-20T09:00:00Z' }), b.deps);
    expect((await getRec(CHECKOUT_ID)).outcome).toBeUndefined();
  });

  it('attributes an order placed inside the grace but after the code closed, and owes no gift', async () => {
    /*
     * The only reason attributionGraceHours exists: they came back because of
     * the message, but too late for the code. We still count the recovery and
     * still tag it, and we do NOT owe a gift we never charged them for.
     */
    const { clients, deps } = setup();
    await toOffer(deps);
    const rec = await getRec(CHECKOUT_ID);
    const late = new Date(new Date(rec.codeEndsAt).getTime() + 3600 * 1000).toISOString();
    await R.onOrderCreated(orderPayload({ created_at: late }), { ...deps, now: new Date(late) });

    expect((await getRec(CHECKOUT_ID)).outcome).toBe('recovered');
    expect(tagsAdded(clients.shopify)).toContain('wa-cart-recovered');
    expect(tagsAdded(clients.shopify)).not.toContain('gift-in-parcel');
    // No "the code was not applied" alert either: the code had closed, so of
    // course it was not applied, and the owner does not need telling.
    expect(JSON.stringify(alerts(clients.whatsapp))).not.toMatch(/was NOT applied/);
  });

  it('does nothing for an order from a phone we never messaged', async () => {
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    clients.shopify.calls.length = 0;
    await R.onOrderCreated(orderPayload({ note_attributes: [{ name: '_otpVerifiedPhoneNumber', value: '919000000000' }] }), deps);
    expect(tagsAdded(clients.shopify)).toHaveLength(0);
  });
});

/*
 * ORDERED, SO STOP. The bug this answers: a shopper abandoned a COD cart, came
 * back and paid online, and still got the rest of the sequence. Flow R
 * recognised a returning shopper by the Shopify customer id or by COD King's
 * _otpVerifiedPhoneNumber repeated on the order, and a prepaid order placed in
 * Shopify's own checkout carries neither.
 */
describe('a customer who has already ordered', () => {
  // A PREPAID order through Shopify's own checkout: no COD King attribute
  // anywhere, which is precisely the shape that used to match nothing.
  const prepaidOrder = (over = {}) => ({
    id: 777001,
    name: '#1301',
    created_at: '2026-10-12T06:30:00Z', // after the checkout, before message 1
    note_attributes: [],
    discount_codes: [],
    ...over,
  });

  it('message 1 is not sent when the order is a second older than the cart record', async () => {
    /*
     * THE MEASURED PRODUCTION FAILURE, 30 and 31 Oct 2026, three times.
     *
     * A captured cart's createdAt is its `capturedAt`, and Shopify stamps the
     * checkout one last time as the order completes, so the capture was
     * refreshed ONE SECOND AFTER the order existed:
     *
     *   #1234 created 09:55:02Z, capturedAt 09:55:03.116Z, messaged 10:17
     *   #1238 created 11:58:28Z, capturedAt 11:58:28.888Z, messaged 12:22
     *   #1236 created 19:21:51Z, capturedAt 19:21:51.743Z, messaged 04:02 next
     *           day, and the reminder went out 24 hours after that
     *
     * The guard asked Shopify for orders `created_at >= capturedAt`, so the
     * order that caused the capture was a second outside its own query. Every
     * one of those three rows had a customerGid that would have matched: the
     * window was the whole bug, not the matching.
     */
    const { clients, deps } = setup({ cart: checkout({ createdAt: '2026-10-12T06:00:01Z' }) });
    clients.shopify.seed({
      id: 'gid://shopify/Order/777004',
      name: '#1234',
      createdAt: '2026-10-12T06:00:00Z',
      customAttributes: [{ key: '_otpVerifiedPhoneNumber', value: '919637361371' }],
      customer: { id: 'gid://shopify/Customer/25164544835956' },
    });

    await R.onFirst(CHECKOUT_ID, deps);
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ outcome: 'already-ordered' });
    expect(templates(clients.whatsapp)).toHaveLength(0);

    // The window itself, which is the fix: it reaches back past the cart row.
    const asked = clients.shopify.calls.find((c) => c.op === 'ordersCreatedSince');
    expect(new Date(asked.sinceISO).getTime()).toBeLessThan(new Date('2026-10-12T06:00:00Z').getTime());
  });

  it('message 1 is not sent when the order carries only an email', async () => {
    const { clients, deps } = setup();
    clients.shopify.seed({
      id: 'gid://shopify/Order/777001',
      name: '#1301',
      createdAt: '2026-10-12T06:30:00Z',
      email: '  BHARTI@Example.COM ',
      customer: null,
    });

    await R.onFirst(CHECKOUT_ID, deps);
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ outcome: 'already-ordered' });
    expect(templates(clients.whatsapp)).toHaveLength(0);
    expect(await getPhoneLock(PHONE)).toBe(null);
    expect(discounts(clients.shopify)).toHaveLength(0);
  });

  it('message 1 is not sent for an order from a different checkout and device', async () => {
    /*
     * Nothing links this order to the cart but the number on the shipping
     * address: a different cart token, a guest checkout with no customer
     * record, and no OTP attribute.
     */
    const { clients, deps } = setup();
    clients.shopify.seed({
      id: 'gid://shopify/Order/777002',
      name: '#1302',
      createdAt: '2026-10-12T06:30:00Z',
      customer: null,
      shippingAddress: { phone: '+919637361371' },
    });

    await R.onFirst(CHECKOUT_ID, deps);
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ outcome: 'already-ordered' });
    expect(templates(clients.whatsapp)).toHaveLength(0);
  });

  it('matches a number typed in any format, including a leading zero', async () => {
    for (const written of ['0 96373 61371', '+91-96373-61371', '919637361371', '96373-61371']) {
      _resetMemory();
      const { clients, deps } = setup();
      clients.shopify.seed({
        id: 'gid://shopify/Order/777003',
        name: '#1303',
        createdAt: '2026-10-12T06:30:00Z',
        customer: null,
        phone: written,
      });
      await R.onFirst(CHECKOUT_ID, deps);
      expect((await getRec(CHECKOUT_ID)).outcome, `order phone written as ${written}`).toBe('already-ordered');
      expect(templates(clients.whatsapp)).toHaveLength(0);
    }
  });

  it('a prepaid order between two messages cancels the rest on the spot', async () => {
    /*
     * No _otpVerifiedPhoneNumber anywhere on this order, so before the fix it
     * reached neither half of the handler: not attributed, and not stopped.
     * It is now recognised as the recovery it is, which also cancels.
     */
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    expect(timerNames()).toContain(`R-${CHECKOUT_ID}-second`);

    // The customer id arrives as a REST number, not a gid.
    await R.onOrderCreated(
      prepaidOrder({ created_at: '2026-10-12T07:30:00Z', customer: { id: 25164544835956 } }),
      { ...deps, now: new Date('2026-10-12T07:30:00Z') },
    );

    expect((await getRec(CHECKOUT_ID)).outcome).toBe('recovered');
    expect(timerNames()).toHaveLength(0);
    // And both refuse even if a timer somehow still fires.
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ skipped: 'outcome-recovered' });
    expect(await R.onThird(CHECKOUT_ID, later(deps, 72))).toMatchObject({ skipped: 'outcome-recovered' });
    expect(templates(clients.whatsapp)).toEqual(['cart_reminder_v1']);
  });

  it('stops a sequence for an order placed while message 1 was in flight', async () => {
    /*
     * The order predates firstSentAt, so it cannot be a recovery and
     * attribution rightly declines it. Somebody still has to stop the rest,
     * and before the fix nobody did.
     */
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    expect(timerNames()).toContain(`R-${CHECKOUT_ID}-second`);

    await R.onOrderCreated(prepaidOrder({ created_at: '2026-10-12T06:20:00Z', phone: '9637361371' }), deps);

    const after = await getRec(CHECKOUT_ID);
    expect(after.outcome).toBe('already-ordered');
    expect(after.stoppedByOrder).toBe('777001');
    expect(after.orderId).toBeUndefined(); // not claimed as a recovery
    expect(timerNames()).toHaveLength(0);
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ skipped: 'outcome-already-ordered' });
    expect(await R.onThird(CHECKOUT_ID, later(deps, 72))).toMatchObject({ skipped: 'outcome-already-ordered' });
    expect(templates(clients.whatsapp)).toEqual(['cart_reminder_v1']);
    expect(discounts(clients.shopify)).toHaveLength(0);
  });

  it('attributes a prepaid recovery the OTP attribute could never have matched', async () => {
    /*
     * ORDER #1239, 31 Oct 2026, reproduced. A real recovery: our code applied,
     * through Shopify's own checkout so no OTP attribute, and COD King had
     * minted a SECOND customer record for the same person so the customer id
     * differed too. Nothing was tagged: the gift we promised was never flagged.
     */
    const { clients, deps } = setup();
    await toOffer(deps);
    const rec = await getRec(CHECKOUT_ID);

    await R.onOrderCreated(
      prepaidOrder({
        created_at: '2026-10-15T07:26:00Z',
        customer: { id: 25277029941620 }, // a different record for the same person
        shipping_address: { phone: '+91 96373 61371' },
        discount_codes: [{ code: rec.code }],
      }),
      { ...deps, now: new Date('2026-10-15T07:26:00Z') },
    );

    expect(await getRec(CHECKOUT_ID)).toMatchObject({ outcome: 'recovered', codeUsed: true });
    expect(tagsAdded(clients.shopify)).toEqual(expect.arrayContaining(['wa-cart-recovered', 'gift-in-parcel']));
  });

  it('an order placed before message 1 ever went out stops the sequence too', async () => {
    /*
     * THE RACE. The order webhook can arrive before the sweep has even started
     * the sequence, so there is no phone lock and no firstSentAt to hang the
     * stop on. The REC row carries the stop instead, and onFirst refuses on it.
     */
    const { clients, deps } = setup();
    await R.onOrderCreated(prepaidOrder({ customer: { id: 25164544835956 } }), deps);
    expect(templates(clients.whatsapp)).toHaveLength(0);

    // Now the sweep gets round to it, with Shopify not yet listing the order.
    const blind = makeFakeClients();
    blind.shopify.seedCheckout(checkout());
    await R.onFirst(CHECKOUT_ID, { clients: blind, now: NOW });
    expect(templates(blind.whatsapp)).toHaveLength(0);
    expect(discounts(blind.shopify)).toHaveLength(0);
  });

  it('releases a checkout parked for a service window', async () => {
    const { clients, deps } = setup({ whatsapp: { failTemplateWith: 131049 } });
    await R.onFirst(CHECKOUT_ID, deps);
    expect(await getParked(PHONE)).toBeTruthy();

    await R.onOrderCreated(prepaidOrder({ created_at: '2026-10-12T07:30:00Z', phone: '9637361371' }), deps);
    expect(await getParked(PHONE)).toBe(null);
    expect((await getRec(CHECKOUT_ID)).outcome).toBe('already-ordered');

    // The customer writing in can no longer deliver it.
    const later = new Date(NOW.getTime() + 60 * 60 * 1000);
    await touchInbound(PHONE, later);
    await R.onWindowOpen(PHONE, { clients, now: later });
    expect(templates(clients.whatsapp).filter((n) => n.startsWith('cart_'))).toHaveLength(0);
  });

  it('somebody else ordering does not stop a pending sequence', async () => {
    const { deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    await R.onOrderCreated(
      prepaidOrder({ id: 777009, phone: '+919000000001', email: 'someone@else.com', customer: { id: 999 } }),
      deps,
    );
    const after = await getRec(CHECKOUT_ID);
    expect(after.outcome).toBeUndefined();
    expect(timerNames()).toContain(`R-${CHECKOUT_ID}-second`);
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 24))).toMatchObject({ sent: true });
  });

  it('a recovered order keeps its attribution and is not relabelled', async () => {
    const { clients, deps } = setup();
    await toOffer(deps);
    const rec = await getRec(CHECKOUT_ID);
    await R.onOrderCreated(
      {
        id: 5551212,
        name: '#1201',
        created_at: '2026-10-15T09:00:00Z',
        note_attributes: [{ name: '_otpVerifiedPhoneNumber', value: '919637361371' }],
        discount_codes: [{ code: rec.code }],
      },
      { ...deps, now: new Date('2026-10-15T09:00:00Z') },
    );
    expect((await getRec(CHECKOUT_ID)).outcome).toBe('recovered');
    expect(tagsAdded(clients.shopify)).toEqual(expect.arrayContaining(['wa-cart-recovered', 'gift-in-parcel']));
  });
});

describe('a delivery status for a cart message', () => {
  it('a refused first message is parked and the phone stays held, because two more will try', async () => {
    const { deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    expect(await getPhoneLock(PHONE)).toBeTruthy();
    await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 131049 }] }, NOW, 'cart_reminder');
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ deliveryFailed: true, deliveryError: 131049, firstError: 131049 });
    expect((await getParked(PHONE)).checkoutId).toBe(CHECKOUT_ID);
    // It used to go back here, when one refusal ended the sequence.
    expect((await getPhoneLock(PHONE)).checkoutId).toBe(CHECKOUT_ID);
  });

  it('the lock goes back when the LAST message is refused and none was ever seen', async () => {
    const { deps } = setup();
    await toOffer(deps);
    for (const key of ['cart_reminder', 'cart_reminder_two']) {
      await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 131049 }] }, NOW, key);
    }
    expect(await getPhoneLock(PHONE)).toBeTruthy();
    await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 131049 }] }, later(deps, 72).now, 'cart_recovery');
    expect(await getPhoneLock(PHONE)).toBe(null);
  });

  it('the lock stays when an earlier message DID arrive, even if the last is refused', async () => {
    const { deps } = setup();
    await toOffer(deps);
    await R.onCartStatus(CHECKOUT_ID, { status: 'delivered' }, NOW, 'cart_reminder');
    await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 131049 }] }, later(deps, 72).now, 'cart_recovery');
    // They heard from us, so the 30 days stand.
    expect((await getPhoneLock(PHONE)).checkoutId).toBe(CHECKOUT_ID);
  });

  it('a number that cannot receive WhatsApp ends it at once: no park, lock released', async () => {
    const { deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 131026 }] }, NOW, 'cart_reminder');
    expect(await getParked(PHONE)).toBe(null);
    expect(await getPhoneLock(PHONE)).toBe(null);
  });

  it('records a good status without touching the lock', async () => {
    const { deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    await R.onCartStatus(CHECKOUT_ID, { status: 'delivered' }, NOW, 'cart_reminder');
    expect(await getRec(CHECKOUT_ID)).toMatchObject({ lastStatus: 'delivered', deliveredAny: true });
    expect(await getPhoneLock(PHONE)).toBeTruthy();
  });

  /*
   * A LATE failure for a message that a later one has already replaced. Acting
   * on it is what once re-sent message 1, private code and all, to someone
   * who had already had the whole sequence.
   */
  it('a late failure for an earlier message is written down and nothing else', async () => {
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    await R.onSecond(CHECKOUT_ID, later(deps, 24));
    const before = clients.whatsapp.sent.length;
    await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 131049 }] }, later(deps, 25).now, 'cart_reminder');

    const rec = await getRec(CHECKOUT_ID);
    expect(rec.firstError).toBe(131049);
    // Not the message we are waiting on, so it is not "the cart failed".
    expect(rec.deliveryFailed).toBe(false);
    expect(await getParked(PHONE)).toBeFalsy();
    // And a reply now re-sends nothing.
    await R.onWindowOpen(PHONE, later(deps, 26));
    expect(clients.whatsapp.sent).toHaveLength(before);
  });

  it('a status for a message of the retired two-message flow is recorded and ignored', async () => {
    const { deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 131049 }] }, NOW, 'cart_final');
    expect((await getRec(CHECKOUT_ID)).deliveryFailed).toBe(false);
    expect(await getParked(PHONE)).toBeFalsy();
    expect(await getPhoneLock(PHONE)).toBeTruthy();
  });

  /*
   * The WAMID row must carry cartId and NO orderId. onWaStatus tags the order
   * and alerts by order name past that point, and a checkout has neither:
   * given a checkout id it would tag gid://shopify/Order/<checkoutId>, a
   * well-formed id pointing at nothing.
   */
  it('maps each wamid to its cart and to the message it was, and never to an order', async () => {
    const { deps } = setup();
    await toOffer(deps);
    const keys = [];
    for (const n of [1, 2, 3]) {
      const map = await table.get(`WAMID#fake-wamid-${n}`, 'MAP');
      expect(map.cartId).toBe(CHECKOUT_ID);
      expect(map.orderId).toBeUndefined();
      keys.push(map.key);
    }
    expect(keys).toEqual(['cart_reminder', 'cart_reminder_two', 'cart_recovery']);
  });
});

describe('the rows Flow R writes', () => {
  it('never uses SK STATE, which the nightly review sweep reads as an order', async () => {
    const { deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    const states = await table.scanStates();
    expect(states.filter((s) => String(s.PK).startsWith('CART'))).toHaveLength(0);
    expect(await table.scanBySk('REC')).toHaveLength(1);
  });

  it('never puts the code end in the TTL attribute', async () => {
    const { deps } = setup();
    await toOffer(deps);
    const rec = await getRec(CHECKOUT_ID);
    const codeEndEpoch = Math.floor(new Date(rec.codeEndsAt).getTime() / 1000);
    expect(rec.expiresAt).not.toBe(codeEndEpoch);
    // 180 days out, not 24 hours: otherwise Dynamo deletes the record at the
    // moment the code closes, taking the attribution window with it.
    expect(rec.expiresAt).toBeGreaterThan(codeEndEpoch + 170 * 86400);
  });
});

/*
 * Meta's 131049 is the per-user MARKETING TEMPLATE cap, counted across every
 * business that messages that person. It refused two of this flow's first
 * three sends. A free-form message inside the 24 hour service window is not a
 * template and is not capped, so these are the tests for the only channel
 * Meta cannot throttle.
 */
describe('reaching a customer the marketing cap would otherwise block', () => {
  const ctaSends = (wa) => wa.sent.filter((m) => m.type === 'cta_url');

  it('uses a free-form message, not a template, when the window is open', async () => {
    const { clients, deps } = setup();
    await touchInbound(PHONE, new Date(NOW.getTime() - 60 * 60 * 1000)); // an hour ago

    await R.onFirst(CHECKOUT_ID, deps);

    expect(templates(clients.whatsapp)).toHaveLength(0);
    const [msg] = ctaSends(clients.whatsapp);
    expect(msg.body).toContain('Your bag is still saved with us');
    expect(msg.buttonText).toBe('Complete my order');
    expect(msg.url).toMatch(/\/r\/[\w-]+$/);
    expect((await getRec(CHECKOUT_ID)).firstSentAt).toBeTruthy();
  });

  it('does not spend the marketing cap on a message that never used it', async () => {
    const { deps } = setup();
    await touchInbound(PHONE, new Date(NOW.getTime() - 60 * 60 * 1000));

    await R.onFirst(CHECKOUT_ID, deps);

    // A session message is not a MARKETING template, so the 7 day cap must be
    // untouched: stamping it would bar this customer over a message that was
    // never subject to it.
    expect(await canSendMarketing(PHONE, NOW, RULES.marketingCapDays)).toBe(true);
  });

  it('sends inside an open window even when the marketing cap is spent', async () => {
    const { clients, deps } = setup();
    await markMarketing(PHONE, new Date(NOW.getTime() - 24 * 60 * 60 * 1000)); // capped yesterday
    await touchInbound(PHONE, new Date(NOW.getTime() - 60 * 60 * 1000));

    await R.onFirst(CHECKOUT_ID, deps);

    expect((await getRec(CHECKOUT_ID)).outcome).toBeUndefined();
    expect(ctaSends(clients.whatsapp)).toHaveLength(1);
  });

  it('parks a 131049 against the phone and delivers THAT message when they write in', async () => {
    const { clients, deps } = setup({ whatsapp: { failTemplateWith: 131049 } });

    await R.onFirst(CHECKOUT_ID, deps);
    expect((await getRec(CHECKOUT_ID)).outcome).toBe('waiting-window');
    expect((await getParked(PHONE)).checkoutId).toBe(CHECKOUT_ID);

    // They write to us, which opens the window. The fake only fails TEMPLATES,
    // so this asserts the fallback channel really is a different one.
    const at = new Date(NOW.getTime() + 2 * 60 * 60 * 1000);
    await touchInbound(PHONE, at);
    await R.onWindowOpen(PHONE, { clients, now: at });

    const rec = await getRec(CHECKOUT_ID);
    const [msg] = ctaSends(clients.whatsapp);
    // The reminder that was refused, not a code they were never due yet.
    expect(msg.body).toContain('Your bag is still saved with us');
    expect(discounts(clients.shopify)).toHaveLength(0);
    expect(rec.firstSentAt).toBeTruthy();
    expect(rec.outcome).toBe(null);
    expect(rec.deliveryFailed).toBe(false);
    expect(await getPhoneLock(PHONE)).toBeTruthy();
    expect(await getParked(PHONE)).toBe(null);
  });

  it('a refused THIRD message is parked with its code, and a reply delivers the code', async () => {
    const { clients, deps } = setup();
    await toOffer(deps);
    const rec = await getRec(CHECKOUT_ID);
    await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 131049 }] }, later(deps, 72).now, 'cart_recovery');
    expect((await getParked(PHONE)).until).toBe(rec.codeEndsAt);

    const at = new Date(NOW.getTime() + 74 * HOUR);
    await touchInbound(PHONE, at);
    await R.onWindowOpen(PHONE, { clients, now: at });
    const [msg] = ctaSends(clients.whatsapp);
    expect(msg.body).toContain(rec.code);
    // The same code, not a second one.
    expect(discounts(clients.shopify)).toHaveLength(1);
  });

  it('drops a parked checkout once the sequence is over', async () => {
    const { clients, deps } = setup({ whatsapp: { failTemplateWith: 131049 } });
    await R.onFirst(CHECKOUT_ID, deps);

    const c = RULES.cartRecovery;
    const past = new Date(NOW.getTime() + (c.thirdAfterHours + c.codeValidHours + 1) * HOUR);
    await touchInbound(PHONE, past);
    await R.onWindowOpen(PHONE, { clients, now: past });

    expect(ctaSends(clients.whatsapp)).toHaveLength(0);
    expect(await getParked(PHONE)).toBe(null);
  });

  it('never delivers a code that has closed', async () => {
    const { clients, deps } = setup();
    await toOffer(deps);
    const rec = await getRec(CHECKOUT_ID);
    await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 131049 }] }, later(deps, 72).now, 'cart_recovery');
    const past = new Date(new Date(rec.codeEndsAt).getTime() + 60000);
    await touchInbound(PHONE, past);
    await R.onWindowOpen(PHONE, { clients, now: past });
    expect(ctaSends(clients.whatsapp)).toHaveLength(0);
    expect(await getParked(PHONE)).toBe(null);
  });

  it('drops a parked checkout the customer has since completed', async () => {
    const { clients, deps } = setup({ whatsapp: { failTemplateWith: 131049 } });
    await R.onFirst(CHECKOUT_ID, deps);

    clients.shopify.seedCheckout(checkout({ completedAt: '2026-10-12T07:00:00Z' }));
    const at = new Date(NOW.getTime() + 60 * 60 * 1000);
    await touchInbound(PHONE, at);
    await R.onWindowOpen(PHONE, { clients, now: at });

    expect(ctaSends(clients.whatsapp)).toHaveLength(0);
    expect((await getRec(CHECKOUT_ID)).outcome).toBe('already-ordered');
    expect(await getParked(PHONE)).toBe(null);
  });

  /*
   * THE REAL FAILURE SHAPE. Meta accepts the send with a 200 and reports the
   * per-user cap asynchronously on the status webhook seconds later, so
   * firstSentAt is already stamped and nothing ever throws. Every 131049 this
   * store has had arrived this way.
   */
  it('parks on the 131049 Meta reports AFTER accepting the message', async () => {
    const { deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    expect((await getRec(CHECKOUT_ID)).firstSentAt).toBeTruthy();

    await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 131049 }] }, NOW, 'cart_reminder');

    expect((await getRec(CHECKOUT_ID)).deliveryFailed).toBe(true);
    expect((await getParked(PHONE)).checkoutId).toBe(CHECKOUT_ID);
  });

  it('delivers a cart Meta accepted but never delivered, once a window opens', async () => {
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 131049 }] }, NOW, 'cart_reminder');

    const at = new Date(NOW.getTime() + 2 * 60 * 60 * 1000);
    await touchInbound(PHONE, at);
    await R.onWindowOpen(PHONE, { clients, now: at });

    const rec = await getRec(CHECKOUT_ID);
    expect(ctaSends(clients.whatsapp)).toHaveLength(1);
    expect(rec.deliveryFailed).toBe(false);
    expect(await getParked(PHONE)).toBe(null);
  });

  it('a reply that delivered a parked message does not count as "they replied" for the next one', async () => {
    // Their inbound opened the window a moment BEFORE our message went out,
    // so the next timer must not read it as a conversation in progress.
    const { clients, deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 131049 }] }, NOW, 'cart_reminder');
    const at = new Date(NOW.getTime() + 2 * HOUR);
    await touchInbound(PHONE, at);
    await R.onWindowOpen(PHONE, { clients, now: new Date(at.getTime() + 1000) });
    // 24 hours on the window has closed again, so this one is a template.
    expect(await R.onSecond(CHECKOUT_ID, later(deps, 26.5))).toMatchObject({ sent: true });
  });

  it('does not park a 131026, because no window helps a number that cannot receive WhatsApp', async () => {
    const { deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);
    await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 131026 }] }, NOW, 'cart_reminder');
    expect(await getParked(PHONE)).toBe(null);
  });

  it('does nothing when the phone has no parked checkout', async () => {
    const { clients } = setup();
    await R.onWindowOpen(PHONE, { clients, now: NOW });
    expect(clients.whatsapp.sent).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
/*
 * 130472, Meta's marketing-experiment holdout, in Flow R.
 *
 * Flow W hit this code twice on 2026-10-26 and Flow R carried the identical
 * gap: both of its park branches tested `code === 131049` by hand, so a
 * held-out number fell through to the generic path and the checkout was never
 * parked. Meta refuses only MARKETING templates to these numbers; a free-form
 * message inside an open 24 hour window still arrives. Nothing here had failed
 * this way yet, which is the whole reason to fix it in the same pass rather
 * than waiting for it to cost a cart.
 */
describe('a cart send Meta refuses because the number is in an experiment (130472)', () => {
  it('parks the checkout against the phone, like 131049, until the sequence ends', async () => {
    const { deps } = setup({ whatsapp: { failTemplateWith: 130472 } });
    await R.onFirst(CHECKOUT_ID, deps);

    const rec = await getRec(CHECKOUT_ID);
    expect(rec.outcome).toBe('waiting-window');
    const parked = await getParked(PHONE);
    expect(parked.checkoutId).toBe(CHECKOUT_ID);
    const c = RULES.cartRecovery;
    expect(new Date(parked.until).getTime()).toBe(NOW.getTime() + (c.thirdAfterHours + c.codeValidHours) * HOUR);
  });

  it('parks when 130472 arrives asynchronously on the status webhook', async () => {
    const { deps } = setup();
    await R.onFirst(CHECKOUT_ID, deps);

    await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 130472 }] }, NOW, 'cart_reminder');

    expect(await getRec(CHECKOUT_ID)).toMatchObject({ deliveryFailed: true, deliveryError: 130472 });
    expect((await getParked(PHONE)).checkoutId).toBe(CHECKOUT_ID);
  });

  it('and the window opening then delivers that checkout', async () => {
    const { clients, deps } = setup({ whatsapp: { failTemplateWith: 130472 } });
    await R.onFirst(CHECKOUT_ID, deps);

    const at = new Date(NOW.getTime() + 2 * 3600 * 1000);
    await touchInbound(PHONE, at);
    await R.onWindowOpen(PHONE, { clients, now: at });

    const cta = clients.whatsapp.sent.filter((m) => m.type === 'cta_url');
    expect(cta).toHaveLength(1);
    expect(cta[0].body).toContain('Your bag is still saved with us');
    expect(await getParked(PHONE)).toBe(null);
  });

  it('never parks past the end of the sequence', async () => {
    const { deps } = setup();
    await toOffer(deps);
    const rec = await getRec(CHECKOUT_ID);
    const afterTheCode = new Date(new Date(rec.codeEndsAt).getTime() + 60 * 1000);

    await R.onCartStatus(CHECKOUT_ID, { status: 'failed', errors: [{ code: 130472 }] }, afterTheCode, 'cart_recovery');
    expect(await getParked(PHONE)).toBe(null);
  });
});

/*
 * F1. The public endpoint is unsigned, so the number on a storefront row is a
 * claim. Before this gate, a spoofed Origin and a stranger's number got that
 * stranger a MARKETING template and a private single-use code twenty minutes
 * later, and the row was indistinguishable from an OTP-verified one.
 */
describe('a captured cart Shopify will not vouch for', () => {
  const VARIANT = 'gid://shopify/ProductVariant/54758494110068';

  async function captured({ verifiedBy = null, customer = null } = {}) {
    const clients = makeFakeClients();
    clients.shopify.seedVariant({
      id: VARIANT,
      price: '1599.00',
      availableForSale: true,
      title: 'M',
      product: { title: 'Khili Dhoop' },
      selectedOptions: [{ name: 'Size', value: 'M' }],
      image: { url: 'https://cdn.shopify.com/s/files/1/x/a.jpg?v=1', width: 1200, height: 1500 },
    });
    if (customer) clients.shopify.seedCustomerByPhone(PHONE, customer);
    const id = await putCapture({
      token: 'Z2NwLWFzaWEtc291dGgx',
      phone: PHONE,
      items: [{ id: VARIANT, qty: 1 }],
      ...(verifiedBy ? { source: verifiedBy === 'owner' ? 'owner-list' : 'checkout-webhook', verifiedBy } : {}),
      now: new Date(NOW.getTime() - 25 * 60000),
    });
    return { id, clients, deps: { clients, now: NOW } };
  }

  // COD King touches the customer record at OTP. Measured on 13 live captures
  // 2026-11-06: 11 within minutes, several within seconds.
  const justVerified = { id: 'gid://shopify/Customer/777', firstName: 'Bharti', createdAt: new Date(NOW.getTime() - 26 * 60000).toISOString(), updatedAt: new Date(NOW.getTime() - 24 * 60000).toISOString() };

  it('sends nothing and mints nothing when no customer carries that number', async () => {
    const { id, clients, deps } = await captured();
    await R.onFirst(id, deps);
    expect((await getRec(id)).outcome).toBe('unverified-capture');
    expect(clients.whatsapp.sent).toHaveLength(0);
    expect(discounts(clients.shopify)).toHaveLength(0);
    // And the phone is left free for the real owner of that number.
    expect(await getPhoneLock(PHONE)).toBeFalsy();
  });

  /*
   * The returning visitor, 2026-11-19: verified in July (customer created then,
   * no orders), verified again on 17 Nov, left a bag, and was refused because
   * COD King does not touch a record that already exists.
   */
  it('sends for a returning visitor whose customer record is months old', async () => {
    const stale = { ...justVerified, createdAt: '2026-07-21T06:03:00Z', updatedAt: '2026-07-21T06:03:00Z' };
    const { id, clients, deps } = await captured({ customer: stale });
    const out = await R.onFirst(id, deps);
    expect(out.sent).toBe(true);
    expect((await getRec(id)).outcome).toBeUndefined();
    expect(clients.whatsapp.sent).toHaveLength(1);
  });

  it('sends for a real OTP-then-leave cart, where COD King just touched the customer', async () => {
    const { id, clients, deps } = await captured({ customer: justVerified });
    const out = await R.onFirst(id, deps);
    expect(out.sent).toBe(true);
    expect(templates(clients.whatsapp)).toContain('cart_reminder_v1');
    expect(discounts(clients.shopify)).toHaveLength(0);
  });

  it('never asks Shopify to vouch for a row the checkout webhook signed', async () => {
    // No customer seeded at all: the HMAC on the webhook payload is the proof.
    const { id, clients, deps } = await captured({ verifiedBy: 'checkout-webhook' });
    const out = await R.onFirst(id, deps);
    expect(out.sent).toBe(true);
    expect((await getRec(id)).outcome).toBeUndefined();
  });

  // Owner, 2026-11-19: carts read off COD King's report are added by hand.
  it('sends for a row the owner added by hand, with no customer to vouch', async () => {
    const { id, clients, deps } = await captured({ verifiedBy: 'owner' });
    const out = await R.onFirst(id, deps);
    expect(out.sent).toBe(true);
    expect(templates(clients.whatsapp)).toHaveLength(1);
    expect((await getRec(id)).outcome).toBeUndefined();
  });

  it('messages a shopper who returns to a bag an old verdict had closed', async () => {
    const { id, clients, deps } = await captured({ verifiedBy: 'checkout-webhook' });
    const fortnight = new Date(NOW.getTime() - 14 * 86400000);
    await ensureRec(id, { phone: PHONE }, fortnight);
    await patchRec(id, { outcome: 'bag-below-minimum', outcomeAt: fortnight.toISOString() });

    expect((await sweepAbandonedCarts(clients, NOW)).enqueued).toEqual([id]);
    expect((await R.onFirst(id, deps)).sent).toBe(true);
    const rec = await getRec(id);
    expect(rec.outcome).toBeNull();
    // Found by the stop-on-order and attribution reads, which go by this date.
    expect((await allRecs(new Date(NOW.getTime() - 3600000).toISOString())).map((x) => x.checkoutId)).toContain(id);
    // And only once: the next sweep leaves it alone.
    expect((await sweepAbandonedCarts(clients, NOW)).enqueued).toEqual([]);
  });

  it('does not reopen a bag whose order was placed', async () => {
    const { id, clients, deps } = await captured({ verifiedBy: 'checkout-webhook' });
    const before = new Date(NOW.getTime() - 3 * 86400000);
    await ensureRec(id, { phone: PHONE }, before);
    await patchRec(id, { outcome: 'already-ordered', outcomeAt: before.toISOString() });
    expect((await sweepAbandonedCarts(clients, NOW)).enqueued).toEqual([]);
    await R.onFirst(id, deps);
    expect(clients.whatsapp.sent).toHaveLength(0);
  });

  it('a bag touched between the sweep and the worker is waited for, not closed', async () => {
    const { id, clients, deps } = await captured({ verifiedBy: 'checkout-webhook' });
    await R.onFirst(id, { ...deps, now: new Date(NOW.getTime() - 10 * 60000) }); // 15 minutes old
    expect(await getRec(id)).toBeFalsy();
    expect(clients.whatsapp.sent).toHaveLength(0);
    expect((await R.onFirst(id, deps)).sent).toBe(true);
  });

  it('a storefront row cannot claim the owner: verifiedBy only comes from the server', async () => {
    const { id, clients, deps } = await captured();
    const row = await getCapture(id);
    expect(row.verifiedBy).toBeUndefined();
    await R.onFirst(id, deps);
    expect((await getRec(id)).outcome).toBe('unverified-capture');
    expect(clients.whatsapp.sent).toHaveLength(0);
  });

  it('leaves a real abandoned checkout alone: it never came from a browser', async () => {
    const { clients, deps } = setup();
    const out = await R.onFirst(CHECKOUT_ID, deps);
    expect(out.sent).toBe(true);
    expect(clients.shopify.calls.some((c) => c.op === 'getCustomerByPhone')).toBe(false);
  });
});

/*
 * F11. onCartStatus could not tell which cart message had failed, so it treated
 * every failure as message 1: it released the 30-day phone lock and parked the
 * cart. When the message that actually failed was the 22 hour reminder, the next
 * inbound delivered MESSAGE 1 all over again, "your bag is still waiting" plus a
 * fresh private code, to somebody who had already had both.
 */
