/*
 * courier-status.mjs — map Delhivery Status/StatusType/StatusCode to our enum.
 * Best-known mapping; refined against real payloads at Phase 7. Friendly customer
 * text lives in messages/labels.mjs (COURIER_STATUS_TEXT).
 */
export const STATES = [
  'MANIFESTED',
  'PICKED_UP',
  'IN_TRANSIT',
  'PENDING',
  'OUT_FOR_DELIVERY',
  'NDR',
  'DELIVERED',
  'RTO_INITIATED',
  'RTO_DELIVERED',
  'LOST',
  'CANCELLED',
  'UNKNOWN',
];

/** @param {{status?:string, statusType?:string, instructions?:string, statusCode?:string}} t */
export function mapCourierStatus(t = {}) {
  const s = String(t.status || '').toLowerCase();
  const type = String(t.statusType || '').toUpperCase(); // DL delivered, RT RTO, UD undelivered-umbrella
  const code = String(t.statusCode || '').toUpperCase(); // EOD-* end-of-day disposition, X-* movement

  // THE ORDER OF THE NEXT THREE LINES IS THE WHOLE POINT. Both of the earlier
  // orderings reported a parcel the customer never received as DELIVERED, and
  // onDelhivery routes DELIVERED straight into flowB.onDelivered, so each one
  // was a request to review a garment that never arrived.
  //
  // 1. RTO before delivered. A return that reaches the seller is reported as a
  //    delivery: StatusType 'DL' with an RTO Status string. Proven in
  //    production on orders #1097, #1103 and #1133, whose stored courierStatus
  //    went RTO_INITIATED and was then overwritten to DELIVERED, which is only
  //    reachable through the delivered branch.
  //
  // 2. NDR before delivered. 'undelivered' and 'not delivered' both CONTAIN
  //    the substring 'delivered', so a bare /delivered/ test matches a FAILED
  //    delivery. That made the NDR branch below unreachable for the exact two
  //    strings it was written for: flowC.onNdr could never fire from the
  //    courier path, which is why Flow C had never messaged a customer, and 53
  //    stored states held zero NDR while three orders went to RTO.
  //
  // A contradictory payload (type 'DL' with an undelivered status) is read as
  // NDR on purpose. The status string is the specific signal and UD/DL is an
  // umbrella, and erring toward NDR opens a helpful conversation whereas
  // erring toward DELIVERED asks for a review of a missing parcel.
  if (type === 'RT' || /rto/.test(s)) return /delivered|received/.test(s) ? 'RTO_DELIVERED' : 'RTO_INITIATED';
  if (/undelivered|not delivered|failed|no attempt/.test(s)) return 'NDR';
  /*
   * A failed delivery attempt, read off the END-OF-DAY disposition code.
   *
   * Delhivery never sends any of the strings the line above tests for. A real
   * failed attempt arrives as Status 'Pending' with StatusType 'UD' and the
   * outcome in StatusCode, so every one of them fell through to the /pending/
   * branch at the bottom and was stored as PENDING. NDR was unreachable from
   * the courier for the whole life of the service: 0 NDR in every daily digest
   * while orders #1165 and #1170 went out for delivery, failed, and RTO'd
   * without the customer ever being asked a thing.
   *
   * EOD- is the discriminator, and 'UD' alone is NOT (mapping the umbrella
   * would call every in-transit scan a failed delivery and message the lot).
   * From order #1165's own 23 scans on 2026-10-16:
   *   X-DDD3FD  UD  Out for delivery          movement
   *   EOD-6O    UD  Code verified cancellation THE FAILED ATTEMPT
   *   RT-108    RT  No client instructions...  return leg
   *   EOD-148   RT  Recipient unavailable      return leg, NOT the customer's
   *   RD-AC     DL  RETURN Accepted            terminal
   * So: end-of-day + still undelivered = the delivery day ended without it
   * being handed over. The RT leg is already claimed by the line above, which
   * is what keeps EOD-148 (our own warehouse being shut) from being read as
   * the customer refusing a parcel.
   *
   * EOD-38 is the delivered disposition and arrives as 'DL', so the type test
   * excludes it already; it is named here so a contradictory UD/EOD-38 payload
   * can never ask someone to rescue a parcel they have in their hands.
   */
  if (type === 'UD' && /^EOD-/.test(code) && code !== 'EOD-38') return 'NDR';
  if (type === 'DL' || /delivered/.test(s)) return 'DELIVERED';
  if (/manifest/.test(s)) return 'MANIFESTED';
  if (/out for delivery|dispatched/.test(s)) return 'OUT_FOR_DELIVERY';
  /*
   * "NOT PICKED" CONTAINS "PICKED", so the test below matched a shipment the
   * courier never collected and called it collected. Third generation of the
   * substring trap documented twice above, and the negative has to be read
   * before the positive for the same reason.
   *
   * Order #1217 (AWB 59152210001713), read from production on 2026-10-27:
   * Status 'Not Picked', UD, DTUP-210, "Seller cancelled the order", after an
   * X-PNP "Shipment not received from client". The customer had asked to cancel,
   * Delhivery honoured it, and our stored state still said PICKED_UP five days
   * later.
   *
   * MANIFESTED rather than UNKNOWN because it is the truth: the parcel is still
   * in our hands, which keeps isCourierEditable and isBeforePickup true, so a
   * COD-to-prepaid flip and a cancellation both stay open on a waybill where
   * both really are. PICKED_UP closed them and sent the owner an alert about a
   * waybill that was perfectly editable.
   */
  if (/not picked|not received/.test(s)) {
    return /cancel/.test(s) || /cancel/.test(String(t.instructions || '').toLowerCase())
      ? 'CANCELLED'
      : 'MANIFESTED';
  }
  if (/picked/.test(s)) return 'PICKED_UP';
  if (/lost/.test(s)) return 'LOST';
  if (/cancel/.test(s)) return 'CANCELLED';
  if (/transit/.test(s)) return 'IN_TRANSIT';
  if (/pending/.test(s)) return 'PENDING';
  return 'UNKNOWN';
}

/**
 * Can the waybill still be changed from COD to prepaid?
 *
 * MANIFESTED ONLY, which is narrower than it used to be, and the narrowing is
 * the fix. IN_TRANSIT and PENDING were in this list, and Delhivery refuses an
 * /api/p/edit after pickup: it answers HTTP 200 with an XML refusal, which the
 * edit path reads as a failure and then converts the order in Shopify anyway.
 * The result was an order marked prepaid with a waybill still marked COD, so
 * the courier collects the money a second time on delivery. A customer who
 * pays twice is a worse outcome than a customer who is told the switch came
 * too late.
 *
 * It is the same predicate as isBeforePickup today, and says so rather than
 * repeating the literal: when an in-transit editToPrepaid is proven against a
 * live waybill, this is the one line that widens.
 */
export function isCourierEditable(state) {
  return isBeforePickup(state);
}
export function isBeforePickup(state) {
  return state === 'MANIFESTED';
}

/**
 * Worth ASKING Delhivery to switch to prepaid, once the money has already come.
 *
 * A different question from isCourierEditable, which decides whether we OFFER
 * online payment and stays MANIFESTED only until a switch after pickup has been
 * seen to work. Once a customer has paid, the only alternative to asking is a
 * refund, so asking is free: Delhivery refuses (the client throws, we refund)
 * or switches it (the client reads the waybill back first). Order #1258 paid
 * while In Transit on 2026-11-18 and was refunded without anyone asking.
 *
 * The refusal list recorded in courier.mjs is Dispatched, Picked Up,
 * Collected, Delivered, LOST, RTO and DTO. A forward parcel moving between hubs
 * reads In Transit or Pending, which is not on it. Out for delivery stays out:
 * the rider is already carrying the cash amount.
 */
export function canSwitchAfterPickup(state) {
  return state === 'IN_TRANSIT' || state === 'PENDING';
}

/**
 * Delhivery stamps its times in India wall time with no zone ("2026-11-18T13:42:00").
 * Lambda runs in UTC, so new Date() read them 5.5 hours late and every
 * delivered/attempt time we stored ran ahead. Anything already zoned passes through.
 */
export function courierTime(v) {
  if (!v) return v;
  const s = String(v).trim().replace(' ', 'T');
  return /(?:Z|[+-]\d{2}:?\d{2})$/i.test(s) ? s : `${s}+05:30`;
}
