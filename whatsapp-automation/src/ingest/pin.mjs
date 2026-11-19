/*
 * GET /pin/{pin}: the storefront's "check your pincode" on the delivery card.
 *
 * Public and unsigned like /cart-offer, so: origin allowlist, a strict pincode
 * shape, a route throttle in front (stack.js), and a per-container memo so a
 * shopper re-checking costs no Delhivery call. The pincode is never logged.
 * Any failure answers 502 and the card keeps showing the general range.
 */
import { pinInfo } from '../clients/courier.mjs';
import { lowerHeaders, json, allowedOrigins } from '../lib/http.mjs';
import { log, metric } from '../log.mjs';

const PIN_RE = /^[1-9]\d{5}$/;
const TTL_MS = 12 * 3600e3;
// ponytail: per-container memo, cleared at 5,000 pins; a shared cache only if lookups ever cost money.
const memo = new Map();
const CACHE = 'public, max-age=21600';

export const handler = async (event) => {
  const origin = lowerHeaders(event?.headers).origin || '';
  if (!allowedOrigins().includes(origin)) return json(403, { ok: false });
  const cors = { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' };
  const pin = String(event?.pathParameters?.pin || '');
  if (!PIN_RE.test(pin)) return json(400, { ok: false }, cors);

  const hit = memo.get(pin);
  if (hit && hit.exp > Date.now()) return json(200, hit.body, { ...cors, 'Cache-Control': CACHE });
  try {
    const body = { ok: true, pin, ...(await pinInfo(pin)) };
    if (memo.size >= 5000) memo.clear();
    memo.set(pin, { body, exp: Date.now() + TTL_MS });
    metric('PinLookup', 1);
    return json(200, body, { ...cors, 'Cache-Control': CACHE });
  } catch (e) {
    log.warn('pin lookup failed', { err: e.message });
    return json(502, { ok: false }, cors);
  }
};
