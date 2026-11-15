/*
 * cart-offer.mjs — GET /cart-offer/{code}. Is this private code still open,
 * what does it take off, and when does it close.
 *
 * The storefront asks this when a shopper who tapped the third cart message
 * comes back, so the banner can count down to the moment the Shopify code
 * really ends. Both the closing time and the clock come from here: the page
 * counts from `endsAt` against `now`, never against the shopper's own clock,
 * which on a phone can be minutes or a whole timezone out.
 *
 * It runs inside the cart-capture function, which is the other public
 * storefront endpoint and holds no API secret. It reads two rows and writes
 * nothing.
 *
 * THE CODE IS NEVER LOGGED. It carries the customer's first name and it is
 * worth money. The answer carries nothing about the customer at all.
 *
 * Anything short of a code that is open right now is the same `{ live: false }`:
 * unknown, expired, already ordered, or a row with no saving on it. A saving
 * is never guessed, so a banner is never shown with an amount we cannot back.
 */
import { getCartCodeMap, getRec } from '../store/cartRecovery.mjs';
import { lowerHeaders, json, allowedOrigins } from '../lib/http.mjs';
import { log, metric } from '../log.mjs';

const CODE_RE = /^MORPAANKH[A-Z0-9]{1,40}$/;
const CLOSED = { live: false };

/** @param {unknown} rawCode @param {Date} [now] */
export async function offerFor(rawCode, now = new Date()) {
  const code = String(rawCode || '').trim().toUpperCase();
  if (!CODE_RE.test(code)) return CLOSED;
  const map = await getCartCodeMap(code);
  const rec = map?.checkoutId ? await getRec(map.checkoutId) : null;
  if (!rec || rec.orderId || String(rec.code || '').toUpperCase() !== code) return CLOSED;
  const ends = new Date(rec.codeEndsAt || NaN).getTime();
  const savingInr = Math.floor(Number(rec.offerPaise) / 100);
  if (!(ends > now.getTime()) || !(savingInr > 0)) return CLOSED;
  return { live: true, savingInr, endsAt: new Date(ends).toISOString(), now: now.toISOString() };
}

export const cartOffer = async (event) => {
  const origin = lowerHeaders(event?.headers).origin || '';
  if (!allowedOrigins().includes(origin)) return json(403, CLOSED);
  const cors = { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
  try {
    const offer = await offerFor(event?.pathParameters?.code);
    if (offer.live) metric('CartOfferLive', 1);
    return json(200, offer, cors);
  } catch (e) {
    // No banner is the safe answer: the code still works at checkout without it.
    log.error('cart offer failed', { err: e.message });
    return json(502, CLOSED, cors);
  }
};
