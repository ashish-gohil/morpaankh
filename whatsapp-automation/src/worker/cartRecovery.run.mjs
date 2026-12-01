/*
 * cartRecovery.run.mjs — Flow R: win back an abandoned checkout with one
 * private, expiring, single-use code, and one reminder before it closes.
 *
 * THE RULES THIS FILE EXISTS TO HOLD:
 *   one sequence per phone per 30 days, and never a second message 1;
 *   only ever to the COD King OTP-verified number;
 *   nothing is sent if the code we could offer is not better than what the
 *     bag can already get from a code printed on our own cart page;
 *   the phone lock is written only AFTER Meta accepts, and released if the
 *     message then fails to deliver, because a lock on a message nobody
 *     received would silence that customer for a month for nothing.
 *
 * Every exit past the REC row records an `outcome`, which is what stops the
 * five-minute sweep from re-enqueueing the same checkout forever.
 */
import { lazy, str, langName } from '../../messages/lang.mjs';
import { config } from '../config.mjs';
import { CART_RECOVERY_TITLE } from '../clients/shopify.mjs';
import { RULES } from '../../messages/rules.mjs';
import {
  normalizeCheckout, cartEligible, computeCartOffer, personalCodeName, cartCode,
  sequenceTimes, sequenceEnd, formatExpiresAt, formatTimeLeft, shopperKeys, sameShopper, identityKeys, canRestart,
} from '../domain/cart.mjs';
import { capturedToCheckout, variantGidsOf, isCapturedId } from '../domain/cartCapture.mjs';
import { getCapture, putCapture } from '../store/cartCapture.mjs';
import { itemLine, heroImageUrl } from '../domain/order.mjs';
import { formatINR } from '../lib/money.mjs';
import { randomToken } from '../lib/ids.mjs';
import { withinWindow, nextWindowTime, addHours } from '../lib/time.mjs';
import {
  getRec, ensureRec, patchRec, setOutcome, cartRunOnce, recordCartMessage,
  getPhoneLock, lockPhone, releasePhoneLock, setCartLinkMap, alertOncePerDay,
  parkForWindow, getParked, clearParked, allRecs, markOrdered, getOrdered,
  setCartCodeMap, getCartCodeMap,
} from '../store/cartRecovery.mjs';
import { liveSubscriberOffer } from '../store/subscriberOffer.mjs';
import {
  isOptedOut, isUndeliverable, undeliverableIn, getProfile, canSendMarketing, markMarketing, touchInbound, windowOpen,
} from '../store/phoneProfile.mjs';
import { scheduleTimer, cancelTimer } from '../timers/schedule.mjs';
import { verifiedPhoneFromNoteAttributes } from '../lib/phone.mjs';
import { cleanToken, cleanItems, cleanAttrs } from '../ingest/cart-capture.mjs';
import { tpl, sess, ownerAlert, isTemplateUnusable, isWindowDeliverable } from './send.mjs';
import { soft } from '../lib/resilience.mjs';
import { log, metric, maskPhone } from '../log.mjs';

const nowOf = (deps) => deps.now || new Date();
const group = (phone) => `phone:${phone}`;
const r = () => RULES.cartRecovery;

/** The template vars, built as the union of both cart templates' placeholders. */
function cartVars(n, rec, now) {
  return {
    customer_name: lazy((l) => langName(l, n.firstName)),
    item_line: lazy((l) => itemLine(n, l) || str(l, 'yourBag')),
    code: rec.code,
    saving: formatINR(rec.offerPaise),
    // "tomorrow at 9:20 PM" and "2 hours" are prose, so both wait for the
    // language. The clock and the date inside them do not change.
    expires_at: lazy((l) => formatExpiresAt(new Date(rec.codeEndsAt), now, l)),
    time_left: lazy((l) => formatTimeLeft(new Date(rec.codeEndsAt).getTime() - now.getTime(), l)),
  };
}

/** The two reminders say nothing of a code, so they take nothing about one. */
const reminderVars = (n) => ({
  customer_name: lazy((l) => langName(l, n.firstName)),
  item_line: lazy((l) => itemLine(n, l) || str(l, 'yourBag')),
});

/*
 * The sequence, in one place. Stage 1 and 2 are the plain reminders; stage 3
 * is the only one that carries the private code.
 */
const KEY_OF = { 1: 'cart_reminder', 2: 'cart_reminder_two', 3: 'cart_recovery' };
const STAGE_OF = { cart_reminder: 1, cart_reminder_two: 2, cart_recovery: 3 };
const SENT_FIELD = { 1: 'firstSentAt', 2: 'secondSentAt', 3: 'thirdSentAt' };
const STEP_OF = { 2: 'second', 3: 'third' };
const LATER_STEPS = ['second', 'third', 'final']; // 'final' is the retired two-message timer

/** True once any message of the sequence was accepted for sending. */
const anySent = (rec) => Boolean(rec?.firstSentAt || rec?.secondSentAt || rec?.thirdSentAt);

/** When we last had a message accepted, or failing that when the sequence began. */
const lastSentMs = (rec) =>
  Math.max(0, ...[rec.thirdSentAt, rec.secondSentAt, rec.firstSentAt, rec.seqAt].map((t) => (t ? new Date(t).getTime() : 0)));

const stageVars = (stage, n, rec, now) => (stage === 3 ? cartVars(n, rec, now) : reminderVars(n));

const cancelLater = (checkoutId) =>
  Promise.all(LATER_STEPS.map((step) => soft('cartCancelTimer', () => cancelTimer({ flow: 'R', orderId: String(checkoutId), step }), { checkoutId, step })));

/**
 * Has this person ordered since they walked away? Asked of SHOPIFY, not of our
 * own table, because the order may have been placed on the website, by phone,
 * or by the owner by hand, and only one of those three reaches DynamoDB.
 *
 * THE GUARD THAT RUNS BEFORE EVERY SEND, and it used to miss most orders. It
 * compared the Shopify customer id and COD King's _otpVerifiedPhoneNumber and
 * nothing else, so a shopper who abandoned a COD cart and then paid online,
 * from another device or in another checkout, matched neither and kept the
 * whole sequence. sameShopper() now matches on any phone, any email or the
 * customer id, from either side.
 *
 * THE WINDOW IS DELIBERATELY WIDER THAN THE CHECKOUT'S OWN AGE. A captured
 * cart's createdAt is its `capturedAt`, which moves forward on every cart
 * write, and Shopify clears the cart once an order is placed: that write
 * dragged createdAt PAST the order, so `created_at:>=` skipped the very order
 * it was looking for. The floor is now the longest a sequence can live
 * (checkout age limit + code validity), so the order cannot fall behind it.
 */
async function orderedSince(deps, n, now) {
  const spanMs = (r().maxCheckoutAgeHours + r().codeValidHours) * 3600 * 1000;
  const since = new Date(Math.min(new Date(n.createdAt).getTime(), now.getTime() - spanMs));

  /*
   * OUR OWN RECORD FIRST. The Shopify read below is a search, and its index
   * lags a create by seconds; the webhook does not.
   */
  for (const key of identityKeys(n.keys)) {
    const row = await getOrdered(key);
    if (row && new Date(row.at).getTime() >= since.getTime()) {
      log.info('cart: we already recorded an order for this number, sending nothing', { order: row.orderId });
      return true;
    }
  }

  const orders = await deps.clients.shopify.ordersCreatedSince(since.toISOString());
  const hit = orders.find((o) => sameShopper(shopperKeys(o), n.keys));
  if (hit) log.info('cart: this shopper has already ordered, sending nothing', { order: hit.name || hit.id });
  return Boolean(hit);
}

/**
 * Create the Shopify code, retrying on a collision.
 *
 * Two digits for six tries, then three. Two digits drawn from 2-9 gives 64
 * combinations per name, which is plenty for one shop but not infinite, and a
 * third digit is a better answer than failing the message.
 */
async function createUniqueCode(deps, n, offer, endsAt, now) {
  const name = personalCodeName(n.rawFirstName, RULES);
  const digitPlan = [2, 2, 2, 2, 2, 2, 3, 3, 3];
  let lastErr = null;
  for (const digits of digitPlan) {
    const code = cartCode(name, digits, RULES);
    try {
      const res = await deps.clients.shopify.createDiscountCode({
        code,
        // Never a phone number in a title: it shows in the Shopify admin list.
        // The SAME constant publicCodeDiscounts() excludes on, so this code can
        // never walk back into its own floor. Not n.name, which only starts
        // with a '#' by Shopify's convention.
        title: `${CART_RECOVERY_TITLE}${n.numericId}`,
        /*
         * The WALL clock, not the flow's logical `now`. The message goes out
         * the moment this returns, so the code has to be honourable the moment
         * it lands. In production the two are the same value. They diverge only
         * under cart-recovery.mjs `send --live`, which winds the logical clock
         * FORWARD to clear the twenty minute wait: that made Shopify file the
         * discount as SCHEDULED, and a tap before the wound-forward minute was
         * refused with the code looking broken. It is the one value here that
         * belongs to when we actually spoke, not to when we decided to.
         */
        startsAt: new Date(Math.min(Date.now(), now.getTime())).toISOString(),
        endsAt: endsAt.toISOString(),
        amountInr: offer.offerPaise / 100,
        minSubtotalInr: offer.minSubtotalInr,
      });
      return { code: res.code || code, discountId: res.id };
    } catch (e) {
      if (!/taken|unique|already/i.test(e.message)) throw e;
      lastErr = e;
      log.warn('cart: code collision, trying another', { digits });
    }
  }
  throw lastErr || new Error('cart: no free code after nine tries');
}


/**
 * The checkout behind an id, whichever source minted it.
 *
 * Flow R works on two: Shopify's abandoned checkouts, and carts the storefront
 * captured when COD King's OTP attribute appeared on them. Everything past
 * this point is identical for both, because capturedToCheckout returns the
 * same node shape normalizeCheckout already reads.
 *
 * The RE-READ is the point of this function, not a detail. The sweep that
 * enqueued this is up to five minutes old, so prices, stock and the bag itself
 * are all asked again here, and for a captured cart that means Shopify's
 * prices rather than the browser's.
 */
async function readCheckout(deps, checkoutId) {
  if (!isCapturedId(checkoutId)) return deps.clients.shopify.getAbandonedCheckout(checkoutId);
  const row = await getCapture(checkoutId);
  if (!row) return null;
  const variants = await deps.clients.shopify.getVariantsByIds(variantGidsOf(row));
  /*
   * soft: the name is worth a round trip but never worth the message. If the
   * lookup fails the greeting falls back to "there" and the code to VIP,
   * which is the behaviour before this existed.
   */
  const customer = await soft('cartCaptureCustomer', () => deps.clients.shopify.getCustomerByPhone(row.phone), { checkoutId });
  return capturedToCheckout(row, variants, customer);
}

/*
 * Will Shopify vouch for this number? The gate between a hint and a recipient.
 *
 * `POST /cart-capture` is public and unsigned, because a browser cannot hold a
 * secret. Until this existed, the row it wrote was treated as COD King
 * OTP-verified, so anyone who could spoof an Origin header could name a
 * stranger's number and have Flow R send that stranger a MARKETING template
 * and a private single-use discount code twenty minutes later.
 *
 * A Shopify customer with this number is the proof: COD King creates one at
 * the first OTP, and orders and the signup popup create the rest, so the
 * number has been verified with THIS store at least once. A typed-in stranger
 * has no record and is still refused.
 *
 * NO RECENCY WINDOW ANY MORE (2026-11-19). It used to demand a record created
 * or updated in the last 48 hours, but COD King does not touch a record that
 * already exists, so every RETURNING visitor failed it: a shopper who verified
 * in July (customer created 21 Jul, no orders) verified again on 17 Nov, left
 * a two-piece bag, and was filed `unverified-capture` and never messaged.
 *
 * THE RESIDUAL IS NAMED RATHER THAN HIDDEN. A caller who knows a number this
 * store already holds can name it. The endpoint caps 3 per phone per IST day
 * and 60 per hour, and Flow R's 30-day lock allows one sequence per number, so
 * the most such a caller can cause is one reminder to an existing customer.
 *
 * NOT wrapped in soft(). A Shopify failure here must not be recorded as a
 * verdict: the throw sends the message back to the queue to be retried, where
 * swallowing it would file a real shopper as unverified forever.
 */
async function shopifyVouchesFor(deps, phone) {
  return Boolean(await deps.clients.shopify.getCustomerByPhone(phone));
}

/**
 * The live public discount codes, or null when they cannot be read.
 *
 * FAILS CLOSED. Without them there is no way to know what the cart page
 * already offers, and a private code that saves less than the public one is
 * worse than no message. The owner is told once a day, not once a cart.
 */
async function readPublicCodes(deps, checkoutId, now) {
  try {
    return await deps.clients.shopify.publicCodeDiscounts();
  } catch (e) {
    log.error('cart: could not read the live discount codes, refusing to offer blind', { err: e.message });
    await soft('cartPublicCodesAlert', async () => {
      if (await alertOncePerDay('public-codes', now)) {
        await ownerAlert(
          deps,
          'cart recovery',
          'cart recovery cannot read the live discount codes, so it is sending nothing rather than offer less than the cart page already shows. Check the app has read_discounts',
        );
      }
    }, { checkoutId });
    return null;
  }
}

/**
 * Send one cart message by whichever channel can actually reach them.
 *
 * Inside the 24 hour service window a free-form message is NOT a template: it
 * carries no category, so the per-user MARKETING cap behind error 131049 does
 * not apply to it, and it is free. Outside the window the template is the only
 * thing there is. Both branches render the same offer and point at the same
 * /r/ link, so what the customer sees does not change with the channel.
 *
 * The undeliverable check is repeated here because it lives inside tpl(), and
 * the session branch does not go through tpl().
 */
async function sendCart(deps, phone, key, vars, ctx, viaSession) {
  if (!viaSession) return tpl(deps, phone, key, vars, ctx);
  if (await isUndeliverable(phone)) return { skipped: 'undeliverable', templateName: `session:${key}` };
  const res = await sess(deps, phone, key, vars, { ...ctx, url: `${config.publicBaseUrl}/r/${ctx.token}` });
  return { ...res, templateName: `session:${key}` };
}

/**
 * Message 1. Re-reads Shopify every time: the sweep that enqueued this is up
 * to five minutes old and the customer may have completed the order since.
 */
export async function onFirst(checkoutId, deps) {
  const now = nowOf(deps);
  /*
   * These two write NOTHING, on purpose. No REC row means the next sweep in
   * five minutes tries again, which is what we want for a flow that was off
   * for a deploy or a clock that is twenty minutes outside the window.
   */
  if (!config.flows.R.enabled) return log.info('cart: flow R off, not starting', { checkoutId });
  if (!withinWindow(now, r().sendWindow)) return log.info('cart: outside the send window', { checkoutId });

  const raw = await readCheckout(deps, checkoutId);
  const n = normalizeCheckout(raw);
  const eligible = cartEligible(n, { now, startAt: config.flows.R.startAt, rules: RULES });

  /*
   * They touched the bag between the sweep and now, so the twenty minutes have
   * started again. Not a verdict: recording one here would end the flow for
   * somebody who is still shopping, and the next sweep asks again anyway.
   */
  if (eligible.reason === 'too-fresh') return log.info('cart: still shopping, waiting', { checkoutId });

  // From here on every exit is recorded, so the sweep stops re-enqueueing it.
  const { created } = await ensureRec(checkoutId, { phone: n?.verifiedPhone || null, name: n?.name || null }, now);
  if (!created) {
    const existing = await getRec(checkoutId);
    if (canRestart(existing, n?.createdAt)) {
      /*
       * kindAt moves with it: attribution and the stop-on-order read records
       * by that date, and a fortnight-old one would be outside their window.
       */
      log.info('cart: back on a bag we refused before, asking again', { checkoutId, was: existing.outcome });
      await patchRec(checkoutId, { outcome: null, outcomeAt: null, skipReason: null, phone: n.verifiedPhone, kindAt: now.toISOString() });
    } else if (existing?.firstSentAt || existing?.outcome) {
      // An SQS redelivery or a second sweep enqueue. One message 1, ever.
      return log.info('cart: already handled', { checkoutId, outcome: existing.outcome });
    }
  }
  if (!eligible.ok) {
    await setOutcome(checkoutId, eligible.reason, { skipReason: eligible.reason });
    return log.info('cart: not eligible', { checkoutId, reason: eligible.reason });
  }

  const phone = n.verifiedPhone;
  if (await isOptedOut(phone)) return setOutcome(checkoutId, 'opted-out');
  if (await isUndeliverable(phone)) return setOutcome(checkoutId, 'undeliverable');

  /*
   * A STOREFRONT CAPTURE IS A HINT, NOT PROOF. See shopifyVouchesFor above.
   *
   * Checked after the two local reads so a number we would refuse anyway costs
   * no Shopify call, and before the lock, the code and the send, so an
   * unverified row mints nothing and messages nobody. Rows the checkout webhook
   * wrote carry Shopify's own HMAC and skip this entirely.
   */
  if (isCapturedId(checkoutId)) {
    const row = await getCapture(checkoutId);
    /*
     * 'owner' rows are written by hand from COD King's own abandoned-checkout
     * report (owner, 2026-11-19), with AWS credentials. The public endpoint
     * cannot set verifiedBy at all, so this is no way in for a stranger.
     */
    const trusted = row?.verifiedBy === 'checkout-webhook' || row?.verifiedBy === 'owner';
    if (!trusted && !(await shopifyVouchesFor(deps, phone))) {
      log.warn('cart: capture nobody vouches for, not sending', { checkoutId, phone: maskPhone(phone) });
      metric('CartUnverifiedCapture', 1);
      return setOutcome(checkoutId, 'unverified-capture');
    }
  }

  /*
   * Flow R's OWN cooldown first, because it is the stricter rule and the more
   * honest label. Checked before the marketing cap below so that a customer
   * who abandons twice in a month is recorded as `cooldown` and not as
   * `marketing-cap`: both refuse the send, but only one of them answers the
   * question "why did this person not get a second message".
   */
  const lock = await getPhoneLock(phone);
  if (lock?.lockUntil && new Date(lock.lockUntil).getTime() > now.getTime()) {
    return setOutcome(checkoutId, 'cooldown');
  }

  /*
   * ONE LIVE PRIVATE CODE PER PHONE, so Flow W's welcome offer stands.
   *
   * Both flows mint a MORPAANKH code against the same number, and the theme's
   * offers script keeps whichever code the link applied: two live codes means
   * the customer can be holding a code the message they are reading does not
   * mention, and the one they are NOT holding is the one the cart will refuse.
   * Flow W's is the younger promise and the shorter one (24 hours), so this
   * one waits.
   *
   * CHECKED BEFORE THE MARKETING CAP BELOW, deliberately. Flow W stamps
   * markMarketing when it sends, so by the time a cart of theirs is abandoned
   * the cap is already spent and this would otherwise be recorded as
   * `marketing-cap`. Both refuse the send; only one of them answers the
   * question the owner is actually asking.
   */
  if (await liveSubscriberOffer(phone, now)) return setOutcome(checkoutId, 'subscriber-offer-live');

  /*
   * Then the service-wide marketing cap, which Flow R has to honour too.
   * Before this flow, prepaid_offer was the only MARKETING template a customer
   * could get, and it is capped at one per marketingCapDays. Ignoring it here
   * would let someone get a prepaid offer on Monday and a cart recovery on
   * Tuesday, which is precisely the "they keep messaging me" problem the cap
   * exists for. Message 1 ONLY: the reminder belongs to a sequence this
   * message opened, and re-checking the cap there would block it 22 hours
   * later against the stamp we are about to make.
   */
  /*
   * Is the 24 hour service window open? If it is, message 1 goes free-form,
   * and the cap below does not apply to it: the cap exists to ration MARKETING
   * TEMPLATES, and refusing to send inside the window would be turning down
   * the one channel Meta cannot throttle in order to honour a rule about a
   * channel we are not using.
   */
  const viaSession = await windowOpen(phone, now);
  if (!viaSession && !(await canSendMarketing(phone, now, RULES.marketingCapDays))) {
    return setOutcome(checkoutId, 'marketing-cap');
  }

  if (await orderedSince(deps, n, now)) return setOutcome(checkoutId, 'already-ordered');

  /*
   * The public codes are read BEFORE anything is created, and a failure to
   * read them stops the message.
   *
   * Offering blind is the one failure mode this flow must not have: without
   * the live codes the floor is only whatever discount is already applied, so
   * a Rs 1,249 bag would be offered Rs 130 while WELCOME150 sits on the cart
   * page offering Rs 150. A private code worth less than the public one is
   * worse than sending nothing at all.
   */
  const publicCodes = await readPublicCodes(deps, checkoutId, now);
  if (!publicCodes) return setOutcome(checkoutId, 'no-public-codes');

  const offer = computeCartOffer({
    bagPaise: n.bagPaise,
    ownDiscountPaise: n.ownDiscountPaise,
    quantity: n.quantity,
    publicCodes,
    rules: RULES,
  });
  /*
   * NO CODE IS NOT NO MESSAGE (owner, 2026-11-19: "make sure you send them
   * abandoned cart messages"). Messages 1 and 2 are plain reminders, so a bag
   * we would not discount, at or under minOfferBagInr or already beaten by a
   * public code, still gets them. This used to end the flow right here, and
   * at Rs 1,249 for one piece it silenced the typical cart: an OTP-verified
   * Khili Dhoop on 13 Nov was captured, never ordered and got nothing.
   * onThird works the offer out again and ends the sequence without a code
   * when it is still not worth one, so no discount rule moved.
   */
  if (!offer.ok) {
    log.info('cart: no code for this bag, the two reminders only', {
      checkoutId, reason: offer.reason, bagPaise: n.bagPaise, floorPaise: offer.floorPaise,
    });
  }

  /*
   * Shadow mode. Non-empty allowlist means everybody else is logged and left
   * alone: no Shopify code, no phone lock, no message. The log line carries
   * what WOULD have been sent so the owner can read a week of real decisions
   * before anyone is messaged.
   */
  if (config.cartRecoveryAllowlist.length && !config.cartRecoveryAllowlist.includes(phone)) {
    const preview = cartCode(personalCodeName(n.rawFirstName, RULES), 2, RULES);
    log.info('cart: would send', {
      checkoutId,
      phone: maskPhone(phone),
      item: itemLine(n),
      bag: formatINR(n.bagPaise),
      floor: formatINR(offer.floorPaise),
      offer: formatINR(offer.offerPaise),
      codePreview: preview,
    });
    metric('CartShadow', 1);
    return setOutcome(checkoutId, 'shadow');
  }

  /*
   * The service-wide gate (DRY_RUN, SEND_ALLOWLIST), asked here rather than
   * discovered from the send's own reply. The reply comes back AFTER the
   * Shopify code exists, so a run with SEND_ALLOWLIST set for testing would
   * leave one orphan single-use code per eligible checkout.
   */
  const gated = deps.clients.whatsapp.sendSkipReason?.(phone) || null;
  if (gated) {
    log.info('cart: send is gated, nothing created', { checkoutId, phone: maskPhone(phone), skip: gated });
    return setOutcome(checkoutId, `send-${gated}`);
  }

  const token = await cartRunOnce(checkoutId, 'link', async () => {
    const t = randomToken();
    await setCartLinkMap(t, checkoutId);
    return t;
  });

  /*
   * THE CLOCK IS SET ONCE, HERE, and both later messages read it back.
   *
   * No code is made at this point. The first two messages are reminders and
   * the private code belongs to the third, which asks the offer question
   * again on its own day.
   */
  const times = sequenceTimes(now, RULES);
  await patchRec(checkoutId, {
    bag: n.bagPaise,
    floor: offer.floorPaise,
    seqAt: now.toISOString(),
    secondAt: times.secondAt.toISOString(),
    thirdAt: times.thirdAt.toISOString(),
    lastStage: 1,
    token,
    recoveryUrl: n.recoveryUrl,
    /*
     * Stored so the /r/ redirect can build a /cart/ permalink without a
     * Shopify round trip. That route is the last-resort link target and this
     * is a route a customer is waiting on, so it must not go and ask.
     */
    cartItems: n.lineItems
      .map((li) => ({ v: String(li.variantGid || '').split('/').pop(), q: li.quantity }))
      .filter((x) => x.v && x.v !== 'null'),
    customerGid: n.customerGid,
    // For stopPendingForShopper: the REC row is all it has to match an order
    // against, and a phone alone misses an order placed with only an address.
    email: n.keys.emails[0] || null,
    checkoutCreatedAt: n.createdAt,
  });

  /*
   * BOTH LATER MESSAGES ARE ARMED BEFORE THIS ONE IS SENT.
   *
   * Meta refuses four in ten of this flow's templates for a reason that has
   * nothing to do with us (131049), and it usually says so on the status
   * webhook, minutes after accepting the message. Arming the next two only
   * after a clean send would mean a shopper who was refused once is never
   * tried again, which is how it worked before. Each timer re-checks
   * everything when it fires, so arming one for a sequence that then ends
   * (an order, a STOP, a dead number) costs a no-op.
   */
  for (const stage of [2, 3]) {
    await soft('cartArmLater', () =>
      scheduleTimer({
        flow: 'R',
        orderId: String(checkoutId),
        step: STEP_OF[stage],
        at: stage === 2 ? times.secondAt : times.thirdAt,
        groupId: group(phone),
        now,
      }), { checkoutId, stage });
  }

  let res;
  try {
    res = await sendCart(deps, phone, KEY_OF[1], reminderVars(n), {
      orderId: String(checkoutId),
      token,
      imageUrl: heroImageUrl(n),
    }, viaSession);
  } catch (e) {
    return handleSendFailure(deps, checkoutId, 'first', e, now, phone);
  }
  // Already on the do-not-send list: no lock, because they got nothing.
  if (res?.skipped) return setOutcome(checkoutId, `send-${res.skipped}`);

  await stageSent(checkoutId, 1, res, now, phone, []);
  /*
   * soft: a throw here would redeliver a record whose message has already gone
   * out, and firstSentAt would then short-circuit it, so the stamp would be
   * lost AND the handler would report a failure. Losing it alone is the
   * smaller harm, and it is logged.
   */
  // Only a MARKETING TEMPLATE spends the cap. A session message is not one, so
  // stamping it here would bar this customer for marketingCapDays over a
  // message that never touched the cap in the first place.
  if (!viaSession) await soft('cartMarkMarketing', () => markMarketing(phone, now), { checkoutId });
  metric(viaSession ? 'CartFirstSentSession' : 'CartFirstSent', 1);
  return { sent: true };
}

/**
 * A stage was accepted for sending.
 *
 * The two writes that must not be lost go first and are NOT soft: the sent
 * stamp is what stops a second copy of this message, and the phone lock is the
 * 30-day promise. Everything after is bookkeeping, and a failure there must
 * not redeliver a record whose message has already gone out.
 *
 * lockPhone is a lease, so calling it again for a later stage of the same
 * sequence is a no-op that returns false.
 */
async function stageSent(checkoutId, stage, res, now, phone, wamids) {
  await patchRec(checkoutId, {
    [SENT_FIELD[stage]]: now.toISOString(),
    lastStage: stage,
    deliveryFailed: false,
    deliveryError: null,
    wamids: [...(wamids || []), res.messageId].filter(Boolean),
  });
  await lockPhone(phone, { checkoutId, until: new Date(now.getTime() + r().cooldownDays * 86400 * 1000), now });
  await soft('cartRecordMessage', () => recordCartMessage(checkoutId, res.messageId, { key: KEY_OF[stage], template: res.templateName }), { checkoutId });
}

/**
 * A send that threw. None of these take the phone lock, because the customer
 * did not receive anything.
 *
 * 131049 was previously recorded as terminal, on the belief that it was a
 * quality throttle against our number and that retrying would make the rating
 * worse. That reading was wrong. Meta documents 131049 as the per-user
 * MARKETING TEMPLATE cap, counted across every business that messages that
 * person: it is not our volume, not our rating, and nothing we send or stop
 * sending moves it. What is not capped is a free-form reply inside a 24 hour
 * service window, so the checkout is parked against the phone and delivered
 * by onWindowOpen the moment that person writes to us. It is still never
 * retried as a template, which is Meta's own guidance.
 *
 * 131026 stays terminal here: that number cannot receive WhatsApp at all, so
 * no channel helps. isUndeliverable expires it so they get another chance on
 * a later order.
 */
async function handleSendFailure(deps, checkoutId, step, e, now, phone) {
  const code = e?.waCode;
  if (isWindowDeliverable(code)) {
    /*
     * Parked for as long as the sequence has something left to say: until the
     * code closes once there is one, and until it would have closed before
     * that. onWindowOpen can then never deliver a message whose code is shut.
     *
     * 'waiting-window' is NOT terminal. The later timers are already armed and
     * will try again as templates, a day or more on, which is the spacing Meta
     * asks for after this refusal.
     */
    const rec = await getRec(checkoutId);
    const until = sequenceEnd(rec, RULES);
    if (phone) await soft('cartPark', () => parkForWindow(phone, checkoutId, until, now), { checkoutId });
    log.warn('cart: Meta refused the template for this recipient, parked for a service window', { checkoutId, step, waCode: code, until: until.toISOString() });
    metric('CartParkedForWindow', 1);
    await patchRec(checkoutId, { deliveryFailed: true, deliveryError: code });
    /*
     * The phone is held while the later messages retry, exactly as it is when
     * Meta refuses on the status webhook instead. Without it a second cart
     * from the same person could start a second sequence alongside this one.
     * It goes back if the last message is refused too and nothing was seen.
     */
    if (step === 'first' && phone) {
      await lockPhone(phone, { checkoutId, until: new Date(now.getTime() + r().cooldownDays * 86400 * 1000), now });
    }
    if (step === 'third' && phone) await releaseIfUnseen(checkoutId, phone);
    return setOutcome(checkoutId, 'waiting-window');
  }
  if (code === 131026) {
    log.warn('cart: this number cannot receive WhatsApp, not retrying', { checkoutId, step, waCode: code });
    return setOutcome(checkoutId, `meta-${code}`);
  }
  if (isTemplateUnusable(e)) {
    log.error('cart: template unusable', { checkoutId, step, waCode: code });
    await soft('cartTemplateAlert', async () => {
      if (await alertOncePerDay('template-unusable', now)) {
        await ownerAlert(deps, 'cart recovery', `the cart recovery template could not be used (${code}). Cart messages are stopped until it is fixed`);
      }
    }, { checkoutId });
    /*
     * Terminal for the first message only. Each stage has its own template,
     * so the second one being paused or still in review says nothing about
     * the third, and must not cost the shopper the offer.
     */
    if (step === 'first') return setOutcome(checkoutId, 'template-unusable');
    await patchRec(checkoutId, { [`${step}Skipped`]: 'template-unusable', [`${step}SkippedAt`]: now.toISOString() });
    return { skipped: 'template-unusable' };
  }
  throw e; // genuinely transient: let SQS redeliver
}

/**
 * Everything that must be true before the second or third message goes.
 *
 * A dozen reasons not to send, and the one that fired is recorded on the row,
 * because "why did this customer not get the next message" is otherwise
 * unanswerable. Returns the fresh bag when the answer is yes.
 *
 * A REFUSED EARLIER MESSAGE DOES NOT STOP A LATER ONE. It used to: the old
 * reminder was skipped whenever message 1 had failed, and Meta's 131049 fails
 * four in ten. Only a number that cannot receive WhatsApp at all ends the
 * sequence, and that is read from the profile, where 131026 is recorded.
 */
async function laterStage(checkoutId, stage, deps) {
  const now = nowOf(deps);
  const rec = await getRec(checkoutId);
  const stop = async (reason) => {
    log.info('cart: message not sent', { checkoutId, stage, reason });
    await patchRec(checkoutId, { [`${STEP_OF[stage]}Skipped`]: reason, [`${STEP_OF[stage]}SkippedAt`]: now.toISOString() });
    return { skipped: reason };
  };

  // No row to write a reason on, and writing one would invent a cart.
  if (!rec) {
    log.info('cart: message not sent', { checkoutId, stage, reason: 'no-record' });
    return { skipped: 'no-record' };
  }
  if (!config.flows.R.enabled) return stop('flow-r-off');
  if (!rec.seqAt) return stop('sequence-not-started');
  if (rec[SENT_FIELD[stage]]) return stop('already-sent');
  if (rec.outcome && rec.outcome !== 'waiting-window') return stop(`outcome-${rec.outcome}`);
  if (rec.helpRequestedAt) return stop('asked-for-a-person');

  const phone = rec.phone;
  if (!phone) return stop('no-phone');
  // One read of the profile answers the next three questions.
  const profile = await getProfile(phone);
  if (profile.optOut) return stop('opted-out');
  if (undeliverableIn(profile, now)) return stop('undeliverable');
  /*
   * If they have written to us since our last message, a person is already
   * talking to them, and a templated nudge on top of that conversation is
   * exactly the kind of thing that gets a number blocked.
   */
  if (profile.lastInboundAt && new Date(profile.lastInboundAt).getTime() > lastSentMs(rec)) {
    return stop('they-replied');
  }

  const n = normalizeCheckout(await readCheckout(deps, checkoutId));
  if (!n) return stop('checkout-gone');
  if (n.completedAt) return stop('completed');
  if (await orderedSince(deps, n, now)) return stop('ordered');

  /*
   * Late, and now outside the hours we message in. Moved to the next opening
   * rather than dropped: for the third message, dropping it would mean the
   * shopper is never shown the offer at all.
   */
  if (!withinWindow(now, r().sendWindow)) {
    const at = nextWindowTime(now, r().sendWindow);
    await soft('cartDeferStage', () =>
      scheduleTimer({ flow: 'R', orderId: String(checkoutId), step: STEP_OF[stage], at, groupId: group(phone), now }), { checkoutId, stage });
    log.info('cart: outside the send window, moved to the next opening', { checkoutId, stage, at: at.toISOString() });
    return { deferred: at.toISOString() };
  }
  return { rec, n, phone, now, stop };
}

/**
 * Give the 30-day lock back when a sequence ended and the shopper saw none of
 * it. Holding a month's cooldown against messages nobody received would
 * silence that person for nothing.
 */
async function releaseIfUnseen(checkoutId, phone) {
  const rec = await getRec(checkoutId);
  if (!rec || rec.deliveredAny) return;
  log.warn('cart: the sequence ended with nothing delivered, releasing the phone lock', { checkoutId });
  await releasePhoneLock(phone);
}

/** Send one later stage and record it. */
async function sendStage(deps, checkoutId, stage, ready, rec) {
  const { n, phone, now, stop } = ready;
  await patchRec(checkoutId, { lastStage: stage });
  let res;
  try {
    res = await sendCart(deps, phone, KEY_OF[stage], stageVars(stage, n, rec, now), {
      orderId: String(checkoutId),
      token: rec.token,
      imageUrl: heroImageUrl(n),
    }, await windowOpen(phone, now));
  } catch (e) {
    return handleSendFailure(deps, checkoutId, STEP_OF[stage], e, now, phone);
  }
  if (res?.skipped) return stop(`send-${res.skipped}`);
  await stageSent(checkoutId, stage, res, now, phone, rec.wamids);
  metric(stage === 2 ? 'CartSecondSent' : 'CartThirdSent', 1);
  return { sent: true };
}

/**
 * The second message, a day after the first: still a plain reminder.
 *
 * It asks whether a question is in the way and offers a person. That is the
 * useful thing to say a day on, and a reply does more than any template can:
 * it opens the 24 hour window, so the third message can go free-form, free of
 * charge and outside Meta's per-person marketing limit.
 */
export async function onSecond(checkoutId, deps) {
  const ready = await laterStage(checkoutId, 2, deps);
  if (!ready.rec) return ready;
  return sendStage(deps, checkoutId, 2, ready, ready.rec);
}

/**
 * The third message, three days after the first: the private code.
 *
 * This is the only place a code is made. The offer is worked out NOW, against
 * the bag and the public codes as they stand today, not as they stood three
 * days ago: a public code launched yesterday could otherwise beat the private
 * one we are about to present as the better deal.
 */
export async function onThird(checkoutId, deps) {
  const ready = await laterStage(checkoutId, 3, deps);
  if (!ready.rec) return ready;
  const { n, phone, now } = ready;
  // Stopping here ends the sequence, so the lock is reconsidered as well.
  const stop = async (reason) => {
    const out = await ready.stop(reason);
    await releaseIfUnseen(checkoutId, phone);
    return out;
  };

  const publicCodes = await readPublicCodes(deps, checkoutId, now);
  if (!publicCodes) return stop('no-public-codes');
  const offer = computeCartOffer({
    bagPaise: n.bagPaise,
    ownDiscountPaise: n.ownDiscountPaise,
    quantity: n.quantity,
    publicCodes,
    rules: RULES,
  });
  if (!offer.ok) {
    log.info('cart: the bag already gets as much or more, no code made', {
      checkoutId, bagPaise: n.bagPaise, floorPaise: offer.floorPaise, offerPaise: offer.offerPaise,
    });
    return stop(offer.reason || 'public-offer-better');
  }

  /*
   * The service-wide gate (DRY_RUN, SEND_ALLOWLIST), asked here rather than
   * discovered from the send's own reply. The reply comes back AFTER the
   * Shopify code exists, so a gated run would leave an orphan single-use code.
   */
  const gated = deps.clients.whatsapp.sendSkipReason?.(phone) || null;
  if (gated) return stop(`send-${gated}`);

  /*
   * THE CODE AND ITS CLOSING TIME ARE MADE TOGETHER, ONCE. The time is part
   * of what cartRunOnce remembers, so a redelivery reads back the same end
   * date the Shopify code really has and can never tell the customer another.
   */
  const made = await cartRunOnce(checkoutId, 'code', async () => {
    const endsAt = addHours(now, r().codeValidHours);
    const c = await createUniqueCode(deps, n, offer, endsAt, now);
    return { ...c, codeEndsAt: endsAt.toISOString() };
  });
  await patchRec(checkoutId, {
    bag: n.bagPaise,
    floor: offer.floorPaise,
    offerPaise: offer.offerPaise,
    code: made.code,
    discountId: made.discountId,
    codeEndsAt: made.codeEndsAt,
  });
  await setCartCodeMap(made.code, checkoutId);

  const rec = await getRec(checkoutId);
  const out = await sendStage(deps, checkoutId, 3, ready, rec);
  return out?.sent ? { sent: true, code: made.code } : out;
}

/**
 * This phone just wrote to us, so a 24 hour service window is now open.
 *
 * A checkout parked by 131049 can be delivered now as a free-form message,
 * which the per-user MARKETING cap does not apply to. The customer opening
 * the window is the ONLY thing that clears that cap for us, which is why this
 * hangs off their inbound message and not off a timer: a timer would just
 * collect the same refusal again.
 *
 * Everything about the bag is re-read, because this runs minutes to hours
 * after the refusal and they may well have bought in between.
 */
export async function onWindowOpen(phone, deps) {
  const now = nowOf(deps);
  if (!config.flows.R.enabled) return;
  const parked = await getParked(phone);
  if (!parked?.checkoutId) return;

  const checkoutId = parked.checkoutId;
  const drop = async (reason, outcome) => {
    await clearParked(phone);
    if (outcome) await patchRec(checkoutId, { outcome, outcomeAt: now.toISOString() });
    log.info('cart: parked checkout released', { checkoutId, reason });
  };

  // The code has closed, so there is nothing left to offer.
  if (new Date(parked.until).getTime() <= now.getTime()) return drop('offer-closed');

  const rec = await getRec(checkoutId);
  if (!rec || rec.phone !== phone) return drop('no-record');
  /*
   * firstSentAt alone does not mean they got it. On the async 131049 path Meta
   * accepted the message, stamped firstSentAt, and then never delivered it, so
   * deliveryFailed is the only honest record of what the customer actually
   * received. Refusing on firstSentAt alone would park a cart and then refuse
   * to deliver the very thing it was parked for.
   */
  /*
   * WHICH MESSAGE. The park belongs to whichever stage Meta last refused, so
   * that is the one delivered now: a reminder if a reminder was refused, the
   * code if the code was.
   */
  const stage = rec.lastStage || 1;
  if (rec[SENT_FIELD[stage]] && !rec.deliveryFailed) return drop('already-sent');
  if (await isOptedOut(phone)) return drop('opted-out', 'opted-out');
  // Quiet hours. Left parked on purpose: the next inbound inside the window
  // picks it up, and the park expires with the code either way.
  if (!withinWindow(now, r().sendWindow)) return log.info('cart: window open but outside the send window', { checkoutId });

  const n = normalizeCheckout(await readCheckout(deps, checkoutId));
  if (!n) return drop('checkout-gone', 'checkout-gone');
  if (n.completedAt || (await orderedSince(deps, n, now))) return drop('ordered', 'already-ordered');

  let res;
  try {
    res = await sendCart(deps, phone, KEY_OF[stage], stageVars(stage, n, rec, now), {
      orderId: String(checkoutId),
      token: rec.token,
      imageUrl: heroImageUrl(n),
    }, true);
  } catch (e) {
    log.error('cart: parked send failed inside an open window', { checkoutId, err: e.message, waCode: e?.waCode });
    throw e; // leave it parked: the next inbound tries again
  }
  if (res?.skipped) return drop(`send-${res.skipped}`, `send-${res.skipped}`);

  await clearParked(phone);
  /*
   * This send replaces the one that never arrived, so the stage is stamped as
   * sent NOW and the failure is cleared. The stamp is also what tells the
   * later timers this person has not "replied since our last message": their
   * inbound opened the window a moment before this went out.
   *
   * `waiting-window` is cleared for tidiness. It was never terminal, and the
   * later timers are still armed from when the sequence began.
   */
  await patchRec(checkoutId, {
    [SENT_FIELD[stage]]: now.toISOString(),
    outcome: null,
    outcomeAt: null,
    deliveryFailed: false,
    deliveryError: null,
    lastStatus: null,
    wamids: [...(rec.wamids || []), res.messageId].filter(Boolean),
  });
  await lockPhone(phone, { checkoutId, until: new Date(now.getTime() + r().cooldownDays * 86400 * 1000), now });
  metric('CartSentOnWindowOpen', 1);

  await soft('cartRecordWindowMsg', () => recordCartMessage(checkoutId, res.messageId, { key: KEY_OF[stage], template: res.templateName }), { checkoutId });
  log.info('cart: delivered a parked checkout through an open service window', { checkoutId });
  return { sent: true };
}

/**
 * They tapped "Talk to us".
 *
 * STRICT on ownership. The router's ownsOrder() fails open for an id it has
 * never seen, and a Flow R payload carries a CHECKOUT id, so that gate always
 * passes here. The tapping phone has to be the phone we messaged.
 */
export async function onTap(checkoutId, action, phone, deps) {
  if (action !== 'help') return log.info('cart: unknown tap action', { action });
  const now = nowOf(deps);
  const rec = await getRec(checkoutId);
  if (!rec || rec.phone !== phone) {
    return log.warn('cart: tap from a phone that does not own this checkout, ignoring', { checkoutId });
  }
  await touchInbound(phone, now);

  const closed = rec.codeEndsAt ? new Date(rec.codeEndsAt).getTime() <= now.getTime() : true;
  const vars = { customer_name: lazy((l) => langName(l, rec.name)), code: rec.code || '', expires_at: '' };
  if (!closed) {
    vars.expires_at = lazy((l) => formatExpiresAt(new Date(rec.codeEndsAt), now, l));
  }
  // The name on the REC row is the checkout's, not the customer's, so the
  // greeting is re-read from Shopify rather than guessed at.
  const raw = await readCheckout(deps, checkoutId);
  const n = normalizeCheckout(raw);
  vars.customer_name = lazy((l) => langName(l, n?.firstName));

  await sess(deps, phone, closed ? 'cart_help_ack_closed' : 'cart_help_ack', vars);
  await patchRec(checkoutId, { helpRequestedAt: now.toISOString() });
  // No reminder after this. A person is taking over.
  await cancelLater(checkoutId);
  await soft('cartHelpAlert', () =>
    ownerAlert(
      deps,
      rec.name || String(checkoutId),
      `a customer tapped Talk to us on a cart recovery message. Bag: ${n ? itemLine(n) : 'unknown'}. Their code: ${rec.code || 'none'}. Phone ends ${String(phone).slice(-4)}`,
    ), { checkoutId });
  return { acked: true };
}

/**
 * A WhatsApp delivery status for a cart message.
 *
 * Kept here rather than in the router because of what it must NOT do. The
 * order path tags the order wa-undeliverable and alerts the owner by order
 * name; a checkout has neither, and handing it the checkout id would tag
 * `gid://shopify/Order/<checkoutId>`, a well-formed id pointing at nothing.
 *
 * A `failed` status means Meta accepted the message and then could not deliver
 * it, so the customer received NOTHING. The phone lock goes back: holding a
 * 30-day cooldown against a message nobody ever saw would silence that
 * customer for a month for free.
 */
/**
 * A delivery outcome for a cart message.
 *
 * `key` SAYS WHICH MESSAGE IT WAS, AND IT HAS TO.
 *
 * Without it this handler could only see "a cart message failed", and it
 * treated every one of them as message 1: it released the 30-day phone lock
 * and parked the cart for the next service window. When the message that
 * actually failed was `cart_final`, the 22 hour reminder, the next inbound
 * message therefore delivered MESSAGE 1 all over again, complete with "your
 * bag is still waiting" and a fresh private code, to someone who had already
 * had both. And the lock that stops a second sequence for 30 days was gone.
 *
 * So every message carries its own key, and only the one we are waiting on
 * is acted upon.
 */
export async function onCartStatus(cartId, st, now = new Date(), key = KEY_OF[1]) {
  const status = st?.status;
  const rec = await getRec(cartId);
  if (!rec) return;
  // 0 is a message from the retired two-message flow: recorded, never acted on.
  const stage = STAGE_OF[key] || 0;
  const code = status === 'failed' ? st?.errors?.[0]?.code || null : null;
  /*
   * Only a failure of the message we are currently waiting on changes what
   * happens next. A late failure for a stage that a later one has already
   * replaced is written down and left alone: acting on it is what once
   * re-sent message 1 to someone who had already had the whole sequence.
   */
  const current = stage > 0 && stage === (rec.lastStage || 1);
  const fields = { lastStatus: status, lastStatusAt: now.toISOString() };
  if (status === 'delivered' || status === 'read') fields.deliveredAny = true;
  if (status === 'failed' && stage) fields[`${stage === 1 ? 'first' : STEP_OF[stage]}Error`] = code;
  if (status === 'failed' && current) {
    fields.deliveryFailed = true;
    fields.deliveryError = code;
  }
  await patchRec(cartId, fields);
  if (status !== 'failed' || !current || !rec.phone) return;

  log.warn('cart: a message was accepted and then failed', { cartId, stage, code });
  metric('CartDeliveryFailed', 1);

  /*
   * THIS is where 131049 actually lands, not in handleSendFailure.
   *
   * Meta accepts the send with a 200 and reports the per-user marketing cap
   * asynchronously, seconds later, on the status webhook. Every 131049 this
   * store has had arrived this way: the sent stamp set, the error 131049, and
   * no exception anywhere.
   *
   * Parked until the sequence ends, so a reply from the customer delivers
   * this same message free-form, and never one whose code has closed.
   */
  const retryable = isWindowDeliverable(Number(code));
  const until = sequenceEnd(rec, RULES);
  if (retryable && until.getTime() > now.getTime()) {
    await soft('cartParkOnStatus', () => parkForWindow(rec.phone, cartId, until, now), { cartId });
    log.warn('cart: Meta refused the template on the status webhook, parked for a service window', {
      cartId, stage, until: until.toISOString(),
    });
    metric('CartParkedForWindow', 1);
  }

  /*
   * THE 30-DAY LOCK GOES BACK ONLY WHEN NOTHING WAS EVER SEEN AND NOTHING IS
   * LEFT TO TRY. It used to go back on the first refusal, which was right
   * when one refusal ended the sequence. Now the later messages retry, and
   * giving the lock back early would let a second cart start a second
   * sequence for the same person while this one is still running.
   */
  if (stage === 3 || !retryable) await releaseIfUnseen(cartId, rec.phone);
}

/**
 * A Shopify checkout was created or changed: file it as a captured cart.
 *
 * THIS IS THE SOURCE THAT DOES NOT DEPEND ON COD KING'S USER INTERFACE, and
 * that is the whole point of it.
 *
 * The storefront capture has to notice the moment COD King writes the verified
 * number onto the cart, and COD King does that from inside its own same origin
 * iframe, so the capture script is reduced to watching for a modal by element
 * id and polling. That works today and breaks the day COD King renames a div.
 * Shopify, by contrast, stamps the cart's attributes onto the checkout and
 * sends them here signed, server to server, whoever wrote them and from
 * whichever frame. Nothing in this path can be broken by a redesign.
 *
 * It is also strictly cheaper for the shopper: no polling, no extra requests,
 * nothing added to the page at all.
 *
 * It does NOT replace `abandonedCheckouts`, it gets there first. Shopify only
 * FILES a checkout as abandoned once it has contact details and a delay has
 * passed, and on 29 Oct 2026 it held 3 of the 10 that COD King had seen. This
 * webhook fires on the checkout itself.
 *
 * Everything downstream is untouched: this writes the same CAP row the
 * storefront endpoint writes, and the five minute sweep reads it the same way.
 * `capturedAt` moving forward on every update is deliberate and is what makes
 * the shopper be messaged twenty minutes after they stop rather than mid
 * checkout.
 */
export async function onCheckoutSeen(payload, deps) {
  const now = nowOf(deps);
  // Same rule as every other recipient in Flows A, B, C and R: the COD King
  // verified number or nobody. A checkout without one is not a candidate.
  const phone = verifiedPhoneFromNoteAttributes(payload?.note_attributes);
  if (!phone) return { skipped: 'no-verified-phone' };

  const token = cleanToken(payload?.cart_token || payload?.token);
  if (!token) return { skipped: 'no-token' };

  /*
   * The SAME validators the public endpoint uses, imported rather than
   * rewritten. Two copies of the attribute allowlist is how they drift, and
   * this one decides whether a bag is read as a partial advance.
   */
  const items = cleanItems(
    (payload?.line_items || []).map((li) => ({ id: String(li?.variant_id ?? ''), qty: li?.quantity })),
  );
  if (!items) return { skipped: 'unreadable-items' };

  const attrs = cleanAttrs(
    Object.fromEntries((payload?.note_attributes || []).map((a) => [a?.name, a?.value])),
  );

  /*
   * `verifiedBy` is the whole difference between this source and the public
   * endpoint. This payload arrived with Shopify's HMAC on it, so the number in
   * its note attributes is proof rather than a claim, and onFirst is allowed to
   * message it without asking Shopify to vouch for the phone a second time.
   */
  const id = await putCapture({ token, phone, items, attrs, source: 'checkout-webhook', verifiedBy: 'checkout-webhook', now });
  log.info('checkout captured', { id, lines: items.length, phone: maskPhone(phone) });
  metric('CheckoutCaptured', 1);
  return { captured: id };
}

/*
 * How far back an order can be attributed to a cart message.
 *
 * The code's own life plus the attribution grace, plus a day of slack: a
 * record older than that cannot be the one this order came back from, which is
 * the window attributeToRecovery judges by anyway. Bounding the READ matters
 * because onOrderCreated runs on EVERY orders/create and it used to be a
 * full-table Scan each time.
 *
 * MEASURED FROM THE ORDER'S OWN DATE, not from the clock. A webhook can be
 * redelivered hours later, Shopify retries for four hours, and the reconcile
 * sweep replays orders up to a day and a half old: anchoring to `now` would
 * make attribution depend on when we happened to process the event rather than
 * on when the customer bought. The order's createdAt gives the same answer
 * every time it is read.
 */
const attributionSince = (payload, now) => {
  const at = Date.parse(payload?.created_at || payload?.createdAt || '') || now.getTime();
  // The whole sequence: three days to the code, the code's own life, the grace, a day of slack.
  const c = RULES.cartRecovery;
  const hours = c.thirdAfterHours + c.codeValidHours + c.attributionGraceHours + 24;
  return new Date(at - hours * 3600 * 1000).toISOString();
};

/**
 * An order arrived. Two separate questions, in this order:
 *   1. did it come back from a cart message of ours (attribution), and
 *   2. is any recovery message still pending for whoever placed it (the stop).
 *
 * Runs AFTER Flow A's own orders/create handler and is wrapped in soft() by the
 * router, so nothing here can fail an order confirmation. Idempotent: both
 * halves rewrite the same fields on a replay.
 */
export async function onOrderCreated(payload, deps) {
  const keys = shopperKeys(payload);
  /*
   * ONE read of the recovery rows, shared by both halves: whose cart is this,
   * judged by any identity the order carries.
   */
  const mine = (await allRecs(attributionSince(payload, nowOf(deps)))).filter((rec) => sameShopper(keys, shopperKeys(rec)));
  /*
   * ATTRIBUTION FIRST, THEN THE STOP, and the order is load-bearing.
   * setOutcome is first-writer-wins, so stamping `already-ordered` on a row
   * that is about to be recognised as `recovered` would cost this order its
   * recovery label, its gift tag and the owner's missed-code alert.
   */
  const attributed = await attributeToRecovery(payload, deps, mine);
  await stopPendingForShopper(payload, deps, keys, mine);
  return attributed;
}

/**
 * GUARD (a): this person has ordered, so every recovery message still pending
 * for them stops now, whichever checkout it belongs to.
 *
 * WHY IT IS NOT KEYED ON THE PHONE LOCK, which is how the attribution below
 * finds its row. The lock is written only after message 1 is accepted and is
 * keyed on COD King's OTP number, so before this existed an order stopped
 * nothing at all unless it carried that same attribute AND its sequence had
 * already sent. A prepaid order through Shopify's own checkout carries no
 * such attribute: the reminder stayed armed and went out hours later.
 *
 * Matching runs on every identity on the order (any phone, any email, the
 * customer id) against the REC row, so a different checkout, a different
 * device and a different gateway all land on the same person.
 *
 * Idempotent: a webhook that arrives twice, late, or out of order rewrites the
 * same fields and deletes two already-deleted things.
 */
export async function stopPendingForShopper(payload, deps, keys = shopperKeys(payload), mine = null) {
  const now = nowOf(deps);
  if (!keys.phones.length && !keys.emails.length && !keys.customerId) return { stopped: [] };

  /*
   * ponytail: a scan of the REC rows, matched in memory. This store takes one
   * or two orders a day against tens of recovery rows, so a GSI by phone would
   * be an index to keep correct for no measurable gain. Add one if order
   * volume ever makes the scan the expensive part.
   */
  /*
   * The order's own moment, not ours. A webhook replayed days later must not
   * reopen the question for a sequence that had already ended, and in
   * production the two values are seconds apart.
   */
  const placedAt = new Date(payload?.created_at || now);
  for (const key of identityKeys(keys)) {
    await soft('cartMarkOrdered', () => markOrdered(key, { orderId: payload?.id, at: placedAt, now }), { order: payload?.id });
  }

  const candidates = mine || (await allRecs(attributionSince(payload, nowOf(deps)))).filter((rec) => sameShopper(keys, shopperKeys(rec)));
  const stopped = [];
  for (const stale of candidates) {
    /*
     * RE-READ every row. The attribution above may have just stamped
     * `recovered` on this very one, and relabelling that would cost the order
     * its recovery, its gift tag and the owner's alert.
     */
    const rec = await getRec(stale.checkoutId);
    if (!rec) continue;
    // `waiting-window` is the one outcome that is NOT terminal: onWindowOpen
    // still delivers from it the moment the customer writes in.
    if (rec.outcome && rec.outcome !== 'waiting-window') continue;
    if (rec.thirdSentAt || rec.finalSentAt) continue; // both messages have gone, nothing is pending
    /*
     * The code has closed, so every send path already refuses this row on its
     * own. Relabelling it would only tell the digest a different story about a
     * sequence that ended days ago. A row with no codeEndsAt has not sent
     * message 1 yet, and that is the one that most needs stopping.
     */
    if (rec.codeEndsAt && new Date(rec.codeEndsAt).getTime() <= placedAt.getTime()) continue;

    const id = rec.checkoutId;
    // patchRec rather than setOutcome, precisely so the `waiting-window` label
    // above can be overwritten; setOutcome would leave the park live.
    await patchRec(id, {
      outcome: 'already-ordered',
      outcomeAt: now.toISOString(),
      stoppedByOrder: String(payload?.id ?? ''),
    });
    await cancelLater(id);
    // The park is what onWindowOpen reads first, so clearing it is the stop.
    if (rec.phone) await soft('cartClearParkOnOrdered', () => clearParked(rec.phone), { checkoutId: id });
    stopped.push(id);
  }
  if (stopped.length) {
    log.info('cart: this customer ordered, every pending recovery message stopped', {
      order: payload?.name || payload?.id, stopped,
    });
    metric('CartStoppedByOrder', stopped.length);
  }
  return { stopped };
}

/**
 * An order arrived from a recovery message: record it, tag it, pay the gift.
 * Keyed on the phone lock, which is the only row that can say "this order came
 * back from the message WE sent".
 */
async function attributeToRecovery(payload, deps, mine = null) {
  const now = nowOf(deps);
  /*
   * THE PHONE LOCK FIRST, because it is the strongest statement available:
   * that number holds the 30 day lease, so this is the cart we messaged.
   *
   * THEN THE IDENTITY MATCH, which is what was missing. Order #1239 on
   * 31 Oct 2026 was a real recovery, placed 56 minutes after the message and
   * carrying its code MORPAANKHVIP43, and it was never recognised: it went
   * through Shopify's own checkout so it carried NO _otpVerifiedPhoneNumber,
   * and COD King had minted a SECOND customer record for the same person, so
   * even the customer id differed from the one on the cart. Nothing was
   * tagged and the gift that message promised was never flagged to whoever
   * packs the parcel. Only the shipping phone linked the two.
   */
  /*
   * THE CODE ITSELF, before either of those, when the order carries one.
   * A private code is minted for exactly one cart, so an order that used it
   * names its cart outright, whatever phone, email or customer record the
   * checkout happened to attach. It needs no inference at all.
   */
  const codes = (payload.discount_codes || []).map((d) => String(d?.code || '').toUpperCase()).filter(Boolean);
  let rec = null;
  for (const c of codes) {
    const map = await soft('cartCodeLookup', () => getCartCodeMap(c), {});
    rec = map?.checkoutId ? await getRec(map.checkoutId) : null;
    if (rec) break;
  }
  if (!rec) {
    const phone = verifiedPhoneFromNoteAttributes(payload?.note_attributes);
    const lock = phone ? await getPhoneLock(phone) : null;
    rec = lock?.checkoutId ? await getRec(lock.checkoutId) : null;
  }
  if (!anySent(rec)) {
    const candidates = (mine || (await allRecs(attributionSince(payload, nowOf(deps)))).filter((row) => sameShopper(shopperKeys(payload), shopperKeys(row))))
      .filter(anySent)
      .sort((x, y) => lastSentMs(y) - lastSentMs(x));
    [rec] = candidates;
  }
  if (!anySent(rec)) return;
  const checkoutId = rec.checkoutId;
  if (rec.orderId) return; // already attributed

  /*
   * From our first accepted message to the end of the sequence plus the
   * grace. Before the third message there is no code yet, so the end is when
   * the code it would have made would have closed.
   */
  const placedAt = new Date(payload.created_at || now);
  const startMs = Math.min(...[rec.firstSentAt, rec.secondSentAt, rec.thirdSentAt].filter(Boolean).map((t) => new Date(t).getTime()));
  const graceEnd = new Date(sequenceEnd(rec, RULES).getTime() + r().attributionGraceHours * 3600 * 1000);
  if (placedAt.getTime() < startMs || placedAt.getTime() > graceEnd.getTime()) return;

  const codeUsed = Boolean(rec.code && codes.includes(String(rec.code).toUpperCase()));
  const orderId = String(payload.id);
  // Only the third message promises anything, so only an order placed while
  // its code was open is owed the gift or can have "missed" the code.
  const beforeEnd = Boolean(rec.code && rec.codeEndsAt) && placedAt.getTime() <= new Date(rec.codeEndsAt).getTime();

  await setOutcome(checkoutId, 'recovered', { orderId, codeUsed, recoveredAt: placedAt.toISOString() });
  await patchRec(checkoutId, { orderId, codeUsed });
  metric('CartRecovered', 1, { code: codeUsed ? 'used' : 'unused' });
  await cancelLater(checkoutId);

  const tags = [r().recoveredTag];
  // The gift is promised in the message that carries the code, so it is owed
  // whenever they came back inside the code's own life, applied or not.
  if (beforeEnd) tags.push(r().giftTag);
  await soft('cartTags', () => deps.clients.shopify.tagsAdd(`gid://shopify/Order/${orderId}`, tags), { orderId });

  /*
   * They came back from our message and did not use the code, so they paid more
   * than we offered. That is a promise we made and they did not get, and only a
   * human can put it right.
   */
  if (beforeEnd && !codeUsed) {
    await soft('cartMissedCodeAlert', () =>
      ownerAlert(
        deps,
        payload.name || orderId,
        `this order came back from a cart recovery message but the code ${rec.code} was NOT applied, so they paid about ${formatINR(rec.offerPaise)} more than we offered them. Consider refunding the difference`,
      ), { orderId });
  }
  return { recovered: true, codeUsed };
}
