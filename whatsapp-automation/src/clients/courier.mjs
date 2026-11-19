/*
 * clients/courier.mjs — Courier interface, Delhivery Express API (static token).
 *
 * The account uses the classic Express API (Authorization: Token <token>).
 *
 * THE TWO WRITE ENDPOINTS DO NOT TAKE THE SAME BODY SHAPE, which is the whole
 * reason the NDR call was broken for as long as it was:
 *
 *   /api/p/edit    FLAT:  { waybill, ... }      proven live on 2026-10-23,
 *                                               cancelling both legs of #1222
 *                                               (via clients/logistics).
 *   /api/p/update  NESTED: { data: [ { waybill, act, action_data? } ] }
 *                                               matched to Delhivery's docs on
 *                                               2026-10-26 after a FLAT body was
 *                                               refused with "Invalid data
 *                                               provided" on a real customer's
 *                                               re-attempt. SCHEMA PROVEN LIVE
 *                                               2026-10-26: the production API
 *                                               answered 201 "Request submitted
 *                                               successfully!" + request_id
 *                                               UPL14271544014443516401 to this
 *                                               exact body.
 *
 * Read (tracking) is verified working (2026-09-21). editToPrepaid is the one
 * write still unproven end to end: it is /api/p/edit, so the shape is right,
 * but no order has actually been flipped to prepaid through it. All writes are
 * DRY_RUN-gated.
 *
 * Interface (a Delhivery One impl could swap in behind the same shape):
 *   track(awbs[])                    -> [{ awb, status, statusType, statusDateTime, instructions, statusCode }]
 *   editToPrepaid(awb)               -> { ok }
 *   cancel(awb)                      -> { ok }
 *   ndrAction(awb, action, opts)     -> { requestId, confirmed } (throws if refused)
 *   ndrStatus(requestId)             -> { status, remark, failed[], success[] }
 *
 * Exact endpoints/field names/prepaid value are OPEN until Phase 7 (verified on
 * staging with a test AWB); marked TODO(Phase 7). Every write is DRY_RUN-gated,
 * so this never calls Delhivery for real until both verified and enabled.
 */
import { config } from '../config.mjs';
import { deadline, TIMEOUT_MS } from '../lib/timeout.mjs';
import { getSecrets } from '../secrets.mjs';
import { log, metric } from '../log.mjs';
import { withRetry } from '../lib/resilience.mjs';
import { courierTime } from '../domain/courier-status.mjs';

/*
 * EXPORTED, and the other two Delhivery clients import it. Each used to carry
 * its own copy of this line, with a comment explaining that all of them had to
 * read the staging switch identically or a staging booking would be tracked on
 * production. One definition cannot drift.
 */
export const BASE = () =>
  process.env.DELHIVERY_STAGING === 'true' ? 'https://staging-express.delhivery.com' : 'https://track.delhivery.com';

async function authHeaders() {
  const s = await getSecrets();
  return { Authorization: `Token ${s.delhiveryToken}`, 'Content-Type': 'application/json' };
}

/**
 * The metric label for a call: provider and OPERATION, never the path.
 *
 * `delhivery.${path}` put the whole path in the label, query string and all, so
 * the tracking call produced
 * `delhivery./api/v1/packages/json/?waybill=59152210001142,591522...`. A
 * CloudWatch metric is billed per hour per unique name AND DIMENSION SET, so
 * every distinct batch of waybills opened its own series, forever. CloudWatch
 * is already half this account's bill (USD 0.73 of 1.47 in October) and 59
 * series are live.
 *
 * A fixed name per operation, so TransientRetry is one series per operation
 * and actually aggregates: "Delhivery tracking is flaky today" is a question
 * the old labels could not answer because every call was its own metric.
 */
function labelFor(method, path) {
  const clean = String(path).split('?')[0];
  if (clean.includes('/packages/json')) return 'delhivery.track';
  if (clean.includes('/p/edit')) return 'delhivery.edit';
  if (clean.includes('/p/update')) return 'delhivery.ndr';
  if (clean.includes('/invoice/charges')) return 'delhivery.charges';
  // A path this function has not met. The method and the first two segments,
  // which is enough to recognise and still a fixed, finite string.
  return `delhivery.${method.toLowerCase()}:${clean.split('/').filter(Boolean).slice(0, 2).join('/')}`;
}

async function req(method, path, body, { idempotent = false } = {}) {
  const headers = await authHeaders();
  /*
   * A read is retried, so its deadline has to leave room for three attempts
   * inside the worker's 60 s; a write is not retried, so it can wait longer
   * for a slow answer. `idempotent` already carries exactly that distinction.
   */
  const ms = idempotent ? TIMEOUT_MS.delhiveryTrack : TIMEOUT_MS.delhiveryWrite;
  return withRetry(labelFor(method, path), async () => {
    const res = await fetch(`${BASE()}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      ...deadline(ms),
    });
    const text = await res.text();
    let json = null; // null means the body was not JSON
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = null;
    }
    const fail = (detail, status) => {
      // Feeds the wa-courier-failures alarm. No dimensions, to match the alarm.
      metric('CourierError', 1);
      const e = new Error(`delhivery ${method} ${path} failed: ${String(detail).slice(0, 200)}`);
      if (status) e.status = status;
      throw e;
    };
    if (!res.ok) fail(text || res.statusText, res.status);
    /*
     * A NON-JSON BODY MEANS /api/p/edit, AND THAT ENDPOINT REFUSES WITH HTTP
     * 200. Observed against production on 2026-10-27 for an impossible waybill:
     *
     *   200 <root><error>Incorrect Waybill/OrderID, please try again</error>
     *       <status>Failure</status>...</root>
     *
     * This used to be `res.json().catch(() => ({}))`, so the XML never parsed,
     * the catch turned a refusal into `{}`, res.ok was true and editToPrepaid
     * and cancel both answered { ok: true }. That silently disarmed the already
     * correct recovery in flowA, which sets pendingCourierPrepaid, tags
     * wa-courier-still-cod and alerts the owner only when this THROWS: a
     * customer could pay online, have Shopify flipped to prepaid, and still be
     * asked for cash on delivery with nobody told. Delhivery refuses edits on
     * Dispatched, Picked Up, Collected, Delivered, LOST, RTO and DTO packages,
     * which is precisely when a prepaid link gets paid late.
     *
     * Scoped to non-JSON on purpose: /api/p/update and /api/cmu/get_bulk_upl
     * answer JSON, and get_bulk_upl carries status "Failure" as DATA that
     * ndrAction reads per waybill. Throwing on that would lose the reason.
     *
     * No retry is wanted here and none happens: the thrown error carries no
     * retryable status or code, so withRetry treats it as definitive.
     */
    if (json === null) {
      const tag = (name) => text.match(new RegExp(`<${name}>([^<]*)</${name}>`, 'i'))?.[1]?.trim();
      const error = tag('error');
      const status = tag('status');
      if (error || /fail/i.test(status || '')) fail(error || `status ${status}`);
      return { ok: true, raw: text };
    }
    return json;
  }, { idempotent });
}

/** Positive evidence only: a missing amount or type is not "prepaid". */
export const readsPrepaid = (t) =>
  t?.codAmount != null && t.codAmount !== '' && Number(t.codAmount) === 0 && !/^cod$/i.test(String(t.orderType ?? '').trim());

export const courier = {
  // Reads are safe (no DRY_RUN gate). TODO(Phase 7): confirm path + max waybills/call (default 25).
  async track(awbs) {
    const list = (Array.isArray(awbs) ? awbs : [awbs]).slice(0, 25).join(',');
    const json = await req('GET', `/api/v1/packages/json/?waybill=${encodeURIComponent(list)}`, undefined, { idempotent: true });
    const shipments = json.ShipmentData || [];
    return shipments.map((sd) => {
      const sh = sd.Shipment || {};
      const st = sh.Status || {};
      return {
        awb: sh.AWB,
        status: st.Status,
        statusType: st.StatusType,
        statusDateTime: courierTime(st.StatusDateTime),
        instructions: st.Instructions,
        /*
         * Status.StatusCode, NOT Shipment.NSLCode.
         *
         * NSLCode is not a field this endpoint returns. It was read for a year
         * and was `undefined` on every shipment, so the one input that can
         * identify a failed delivery attempt never reached the mapper and
         * flowC.onNdr could not fire. Verified against all 7 live AWBs on
         * 2026-10-16: every Shipment lacks NSLCode and every Status carries
         * StatusCode (EOD-38 delivered, RD-AC return accepted, X-* movement).
         */
        statusCode: st.StatusCode,
        // What the courier will collect at the door. editToPrepaid reads these
        // back, because a 200 from /api/p/edit is not proof the waybill changed.
        orderType: sh.OrderType,
        codAmount: sh.CODAmount,
      };
    });
  },

  // TODO(Phase 7): confirm /api/p/edit field names + accepted prepaid value.
  async editToPrepaid(awb) {
    if (config.dryRun) {
      log.info('courier editToPrepaid skipped (dry_run)', { awb });
      return { ok: true, skipped: 'dry_run' };
    }
    await req('POST', '/api/p/edit', { waybill: awb, pt: 'Pre-paid', cod: 0 });
    /*
     * READ IT BACK before saying yes, the way ndrAction confirms its request.
     *
     * This write has never been seen to work on a live waybill, and the edit
     * answering without an <error> is not proof the courier will stop asking
     * for cash. If it still reads COD, or carries an amount to collect, the
     * customer would pay twice at the door. That is thrown as `unverified`:
     * Delhivery did not refuse, so the caller must not treat it as a refusal
     * and refund a payment whose waybill may in fact have changed.
     */
    const [t] = await courier.track([awb]);
    if (!readsPrepaid(t)) {
      const e = new Error(
        `Delhivery accepted the prepaid edit for ${awb} but the waybill still reads ` +
          `${t?.orderType ?? 'unknown'} with ${t?.codAmount ?? 'an unknown amount'} to collect`,
      );
      /** @type {any} */ (e).unverified = true;
      throw e;
    }
    return { ok: true };
  },

  async cancel(awb) {
    if (config.dryRun) return { ok: true, skipped: 'dry_run' };
    await req('POST', '/api/p/edit', { waybill: awb, cancellation: 'true' });
    return { ok: true };
  },

  /*
   * The NDR action body, as Delhivery documents it: a `data` ARRAY of action
   * items, each carrying its per-action fields in a nested `action_data`.
   *
   *   { data: [ { waybill, act: 'RE-ATTEMPT' },
   *             { waybill, act: 'EDIT_DETAILS', action_data: { name, add, phone } },
   *             { waybill, act: 'DEFER_DLV',    action_data: { deferred_date } } ] }
   *
   * This posted a FLAT { waybill, act, ...opts } until 2026-10-26, when a real
   * customer tapped "deliver tomorrow" on order 12712549155188 and Delhivery
   * refused it with "Invalid data provided". Flow C caught the throw, told them
   * a person would call, and alerted the owner, so the only cost was a delivery
   * that was never re-booked and one ERROR line. The field names had never been
   * checked against the docs: this call still carried "TODO(Phase 7): confirm
   * NDR endpoint + action names" above it.
   *
   * action_data is a strict ALLOW LIST, because an unknown key is how a whole
   * body gets rejected and that is exactly the failure above. The endpoint
   * documents name, add and phone for EDIT_DETAILS and deferred_date for
   * DEFER_DLV, and NO pincode field anywhere. The old caller sent `address` and
   * `pin`; neither exists, and Flow C only ever edits an address whose pincode
   * is unchanged, so there is nothing for a pincode field to carry.
   *
   * RE-ATTEMPT and DEFER_DLV also need the package to be pending on one of a
   * listed set of status codes. We do not pre-check that here: the action is
   * asynchronous, so a per-waybill refusal comes back from the NDR status API
   * rather than from this call, and guessing the precondition is what produced
   * the bug above.
   *
   * A REQUEST ID IS A RECEIPT FOR QUEUEING, NOT FOR A RE-ATTEMPT, so this does
   * not return until the status API has confirmed the waybill. Proven on
   * 2026-10-26 by submitting waybill 00000000000000, fourteen zeros and not a
   * real AWB: production still answered 201 with a request_id. Polling that same
   * id on 2026-10-27 returned status Failure and "Incorrect waybill", so the
   * re-attempt had never happened and the 201 said nothing about it.
   *
   * Timed against production the same day: a fresh request reads "Preload" for
   * about a second and is definitive by ~2s. That is why confirmation is INLINE
   * rather than on a timer; it costs a few seconds in a handler that already
   * does Shopify reads, and it needs no new state and no new schedule.
   */
  async ndrAction(awb, action, opts = {}, { delayMs = 700, attempts = 4 } = {}) {
    if (config.dryRun) return { requestId: `dry_${awb}`, skipped: 'dry_run' };
    const ACTION_FIELDS = ['name', 'add', 'phone', 'deferred_date'];
    const actionData = Object.fromEntries(
      ACTION_FIELDS.filter((k) => opts[k] !== undefined && opts[k] !== null).map((k) => [k, opts[k]]),
    );
    const item = { waybill: awb, act: action };
    if (Object.keys(actionData).length) item.action_data = actionData;
    const json = await req('POST', '/api/p/update', { data: [item] });
    /*
     * The endpoint is ASYNCHRONOUS: a 200 means "queued" and the UPL id is the
     * receipt. A 200 carrying no id means nothing was queued, and the caller
     * would otherwise tag the order and tell the customer their delivery is
     * re-booked on the strength of an empty reply, which is the same silent
     * failure in a politer form.
     */
    const requestId = json.request_id || json.UPL;
    if (!requestId) {
      throw new Error(`delhivery POST /api/p/update queued nothing: ${JSON.stringify(json).slice(0, 200)}`);
    }

    /*
     * Now find out whether the waybill was actually actioned. "Preload" means
     * Delhivery has not decided yet, so wait and ask again.
     *
     * NOT CONFIRMED IS TREATED AS FAILED, deliberately. Flow C's replies are
     * firm claims ("Done. Our courier partner will try again", "has the new
     * address"), both call sites catch a throw and send the handoff plus an
     * owner alert, and for a delivery the safe direction is to put a human on
     * it. A false negative costs one owner alert and a phone call; a false
     * positive costs a customer their parcel and tells them it is on the way.
     */
    for (let attempt = 1; ; attempt += 1) {
      const st = await courier.ndrStatus(requestId);
      const mine = (list) => list.find((w) => String(w.waybill) === String(awb));
      const bad = mine(st.failed);
      if (bad) {
        metric('CourierNdrRefused', 1);
        throw new Error(
          `delhivery refused ${action} on ${awb}: ${bad.message || st.remark || st.status} (${requestId})`,
        );
      }
      if (mine(st.success)) return { requestId, confirmed: true };
      if (attempt >= attempts) {
        metric('CourierNdrUnconfirmed', 1);
        throw new Error(
          `delhivery ${action} on ${awb} not confirmed after ${attempt} checks (${requestId}, status ${st.status})`,
        );
      }
      await new Promise((r) => setTimeout(r, delayMs));
    }
  },

  /*
   * Get NDR status: the only place that says whether an NDR action really
   * happened. Documented path, verified against PRODUCTION on 2026-10-27 (the
   * docs publish it under the staging host only):
   *
   *   GET /api/cmu/get_bulk_upl/<UPL id>?verbose=true
   *   200 { status, remark, request_id, failed_wbns[], success_wbns[] }
   *
   * status is Preload while undecided, then Success, Partial or Failure. One
   * request can carry several waybills, so the per-waybill verdict lives in the
   * two lists and not in `status`: a Partial is a success for one waybill and a
   * refusal for another. Each entry carries Delhivery's own reason, e.g.
   * "Package in incorrect status" or "Incorrect waybill".
   *
   * A read, so no DRY_RUN gate, like track().
   */
  async ndrStatus(requestId) {
    const json = await req(
      'GET',
      `/api/cmu/get_bulk_upl/${encodeURIComponent(requestId)}?verbose=true`,
      undefined,
      { idempotent: true },
    );
    return {
      status: json.status,
      remark: json.remark ?? null,
      requestId: json.request_id || requestId,
      failed: json.failed_wbns || [],
      success: json.success_wbns || [],
    };
  },
};

/*
 * PINCODE LOOKUP FOR THE STOREFRONT'S DELIVERY CARD (/pin/{pin}).
 *
 * Two read-only calls in parallel: serviceability (pin-codes) and Delhivery's
 * expected transit days from the Surat location (expected_tat, surface, B2C).
 * One attempt each on a short deadline, because a shopper is waiting and the
 * card falls back to the general range. No CourierError metric: that one feeds
 * the alarm for the order flows, and a shopper's lookup is not one of them.
 *
 * The TAT is trusted because it was checked on 2026-11-19 against 40 delivered
 * orders: pickup-to-delivery landed within one day of it for 34, mostly a day
 * early. An "Embargo" remark is Delhivery's temporary stop on a pincode.
 */
export const ORIGIN_PIN = '395010'; // the Surat location, Shopify locations 2026-11-19

export async function pinInfo(pin) {
  const headers = await authHeaders();
  const get = async (path) => {
    const res = await fetch(`${BASE()}${path}`, { headers, ...deadline(4000) });
    if (!res.ok) throw new Error(`delhivery ${path.split('?')[0]} ${res.status}`);
    return res.json();
  };
  const [codes, tat] = await Promise.all([
    get(`/c/api/pin-codes/json/?filter_codes=${pin}`),
    get(`/api/dc/expected_tat?origin_pin=${ORIGIN_PIN}&destination_pin=${pin}&mot=S&pdt=B2C`).catch(() => null),
  ]);
  const pc = codes?.delivery_codes?.[0]?.postal_code;
  const yes = (v) => String(v ?? '').trim().toUpperCase() === 'Y';
  if (!pc || /embargo/i.test(String(pc.remarks || '')) || !(yes(pc.pre_paid) || yes(pc.cod))) return { serviceable: false };
  const days = Number(tat?.data?.tat);
  return {
    serviceable: true,
    cod: yes(pc.cod),
    oda: yes(pc.is_oda),
    district: String(pc.district || pc.city || '').slice(0, 60),
    state: String(pc.state_code || '').slice(0, 4),
    tatDays: Number.isInteger(days) && days > 0 && days < 30 ? days : null,
  };
}
