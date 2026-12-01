/*
 * cartCapture.mjs — carts the storefront saw the COD King OTP attribute on.
 *
 *   CAPCART#<cartToken> / CAP   the captured cart
 *
 * THE SORT KEY IS 'CAP', NOT 'REC', NOT 'STATE' AND NOT 'SUB'. cartRecovery's
 * allRecs() is a scanBySk('REC') that feeds the daily digest, reconcile's
 * scanStates() does the same for 'STATE', and Flow W's allSubRecs() does it
 * for 'SUB'. A capture filed under any of those sort keys would be read back
 * as a recovery record, as an order, or as a welcome offer.
 *
 * These rows are a QUEUE, not a history. The recovery record that Flow R
 * creates from one lives under CART#<id>/REC with its own retention; this row
 * is the BAG, and every message of the sequence reads it again, so it lives
 * for as long as that sequence can run and no longer.
 */
import { table } from './table.mjs';
import { RULES } from '../../messages/rules.mjs';
// The id scheme belongs to the domain, which must not import this file back:
// see the checkJs note in src/domain/cartCapture.mjs.
import { captureIdFor, tokenFromCaptureId } from '../domain/cartCapture.mjs';
import { isPartialAdvance } from '../domain/cart.mjs';

const pk = (token) => `CAPCART#${token}`;
const SK = 'CAP';

/*
 * AS LONG AS THE SEQUENCE CAN STILL SPEAK, worked out from the rules so the two
 * cannot drift. readCheckout() reads this row again before messages 2 and 3 and
 * when a parked message is delivered, so it must outlive the whole sequence.
 *
 * It used to be a flat three days, and the code message goes 72 hours after a
 * first message that itself goes 20 minutes or more after the capture: the row
 * was always gone by then. Six carts reached their third message between 22 and
 * 25 Nov 2026 and five of them ended as `checkout-gone`, silently.
 *
 * The last 24 hours are slack for a message moved to the next send window.
 */
const r = RULES.cartRecovery;
const TTL_HOURS = r.maxCheckoutAgeHours + r.thirdAfterHours + r.codeValidHours + 24;
const ttl = (now = new Date()) => Math.floor(now.getTime() / 1000) + TTL_HOURS * 3600;

const partial = (a) => isPartialAdvance({ codkAmountType: a?._codkAmountType, codkAmountValue: a?._codkAmountValue });

/**
 * Save, or refresh, one captured cart.
 *
 * `capturedAt` moves forward on every save ON PURPOSE. It is the moment they
 * were last seen holding this bag, and Flow R waits firstAfterMin from it, so
 * a shopper still adding things keeps resetting the clock and is messaged
 * twenty minutes after they actually stop rather than mid-browse.
 *
 * `verifiedBy` IS NEVER DOWNGRADED, AND NEITHER IS THE PHONE IT VOUCHES FOR.
 *
 * Two sources write this row. The checkout webhook is signed by Shopify, so
 * the number on it is proof. The public endpoint is a browser typing into an
 * unsigned POST, so the number on it is a hint. Both land on the same primary
 * key, which is the point: one bag, one row, whichever source saw it first.
 *
 * That shared key is also the attack. Without this merge, a caller who knows
 * or guesses a cart token that Shopify already vouched for could post the same
 * token with a stranger's number and inherit the verification, which is worse
 * than an unverified row because `onFirst` would then send without asking
 * Shopify anything. So a storefront write to a verified row refreshes the bag
 * and the clock and is refused the two fields that decide who gets messaged.
 *
 * @param {{token: string, phone: string, items: {id: string, qty: number}[],
 *          attrs?: Record<string,string>, source?: string,
 *          verifiedBy?: string, now?: Date}} args
 */
export async function putCapture({
  token,
  phone,
  items,
  attrs = {},
  source = 'storefront',
  verifiedBy = null,
  now = new Date(),
}) {
  const id = captureIdFor(token);
  const prior = await table.get(pk(token), SK);
  const keep = !verifiedBy && prior?.verifiedBy ? { verifiedBy: prior.verifiedBy, phone: prior.phone } : {};
  /*
   * COD KING'S "PAY A PART NOW" REPLACES THE BAG with lines priced at the
   * advance, which Flow R refuses because it cannot be priced. The bag they
   * actually chose was captured at the OTP, minutes earlier, so that one stays
   * and only the clock moves. With no earlier bag the refusal stands.
   */
  const bag = prior && partial(attrs) && !partial(prior.attrs) ? { items: prior.items, attrs: prior.attrs } : {};
  await table.put({
    PK: pk(token),
    SK,
    id,
    token,
    phone,
    items,
    attrs,
    source,
    ...(verifiedBy ? { verifiedBy } : {}),
    /*
     * GSI2's sparse keys. `kind` says what this row is and `kindAt` when, so
     * the five-minute cart sweep can QUERY the captures instead of scanning
     * the whole table for them 156 times a day. kindAt mirrors capturedAt,
     * which moves forward on every save, so the sweep's "oldest first" order
     * is the index's own order.
     */
    kind: 'capcart',
    kindAt: now.toISOString(),
    capturedAt: now.toISOString(),
    expiresAt: ttl(now),
    ...keep,
    ...bag,
  });
  return id;
}

/** One captured cart by its `cap_<token>` id. */
export const getCapture = (id) => table.get(pk(tokenFromCaptureId(id)), SK);

/**
 * The captured carts, newest bound optional.
 *
 * A QUERY on GSI2 and nothing else. The scan fallback that used to follow an
 * empty result was the single largest read on the table: the cart sweep calls
 * this every five minutes and most windows hold no capture at all, so it
 * scanned the whole table about 160 times a day. The backfill it was waiting
 * for was verified complete on 2026-11-14.
 *
 * @param {string} [sinceISO] ignore captures older than this
 */
export const listCaptures = (sinceISO) => table.queryKind('capcart', { sinceISO });
