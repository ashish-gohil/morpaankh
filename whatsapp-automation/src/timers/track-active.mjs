/*
 * track-active.mjs — re-track every active AWB (shared by the hourly poller and
 * nightly reconciliation). On a status change, enqueue a delhivery message so the
 * worker handles it with per-order serialization; terminal states drop the AWB
 * from the sparse GSI so we stop tracking it.
 */
import { realClients } from '../clients/index.mjs';
import { table } from '../store/table.mjs';
import { getState, patchState } from '../store/orderState.mjs';
import { mapCourierStatus, isCourierEditable, canSwitchAfterPickup } from '../domain/courier-status.mjs';
import { cancelLinkIfAny } from '../worker/flowA.run.mjs';
import { soft } from '../lib/resilience.mjs';
import { enqueue } from '../queue.mjs';
import { log } from '../log.mjs';

const TERMINAL = ['DELIVERED', 'RTO_INITIATED', 'RTO_DELIVERED', 'LOST', 'CANCELLED'];
/*
 * The states worth waking the worker for.
 *
 * RTO_DELIVERED and LOST were missing, and TERMINAL is the reason that mattered:
 * an AWB is dropped from the sparse index the moment it turns terminal, so
 * whichever state we observe FIRST is the only one we will ever see. A return
 * that completed inside a polling gap was therefore seen once, as
 * RTO_DELIVERED, found no branch here, and was dropped from tracking without
 * ever reaching Flow C: no count, no reason asked, nothing.
 *
 * LOST was worse, because it was silent in both directions. A parcel Delhivery
 * has lost needs a claim raised and a reshipment decided, and nothing anywhere
 * said it had happened.
 */
const ACTIONABLE = ['DELIVERED', 'NDR', 'RTO_INITIATED', 'RTO_DELIVERED', 'LOST', 'OUT_FOR_DELIVERY'];

/*
 * Take a finished shipment out of the sparse index, and nothing else.
 *
 * The index key is `activeShipment`, so writing the row back without it is how
 * a waybill stops being tracked. It used to be written back as three fields,
 * { PK, SK, orderId }, which also dropped `expiresAt`: the row left the index
 * and then never expired, the one kind of row in the table that TTL could not
 * reach. Everything except the index key is kept now.
 */
function dropFromIndex(map) {
  const { activeShipment: _gone, ...rest } = map;
  return table.put(rest);
}

export async function trackActiveShipments(clients = realClients) {
  const active = await table.scanGsi1(); // AWB# MAP items: { PK, orderId, activeShipment }
  const awbs = active.map((a) => a.activeShipment).filter(Boolean);
  let changed = 0;
  for (let i = 0; i < awbs.length; i += 25) {
    const batch = awbs.slice(i, i + 25);
    let results = [];
    try {
      results = await clients.courier.track(batch);
    } catch (e) {
      log.error('track batch failed', { err: e.message });
      continue;
    }
    for (const r of results) {
      const map = active.find((a) => a.activeShipment === r.awb);
      if (!map) continue;
      const state = mapCourierStatus(r);
      const st = await getState(map.orderId);
      if (st?.courierStatus === state) {
        /*
         * Unchanged, but a terminal state still has to leave the GSI.
         *
         * The drop lives at the bottom of this loop, past this `continue`, so
         * an AWB whose terminal state was recorded by any other path (the push
         * webhook, a replay, a hand-run of this sweep that crashed later) was
         * never dropped and came back every hour for ever. #1165 and #1170 sat
         * at RTO_INITIATED and were re-tracked 312 times each.
         */
        if (TERMINAL.includes(state)) await dropFromIndex(map);
        continue;
      }
      /*
       * WHEN the status changed, recorded next to the status itself.
       *
       * `updatedAt` cannot answer this: every write to the row bumps it, so a
       * delivery followed by any other state change looks as recent as that
       * change. The nightly review sweep needs a date it can bound itself by,
       * and the courier's own timestamp is truer than our clock anyway.
       */
      await patchState(map.orderId, {
        courierStatus: state,
        courierStatusAt: new Date(r.statusDateTime || Date.now()).toISOString(),
      });
      /*
       * TOO LATE TO SWITCH, SO THE PAYMENT LINK CLOSES AT RAZORPAY TOO.
       *
       * In transit is still payable (the owner's rule after order #1258: the
       * link lives its 24 hours and the waybill is switched on payment). Out for
       * delivery and after cannot be switched, and /p/ refusing is not enough
       * on its own: the rzp.io link behind it stays payable to anyone holding
       * the raw URL, the owner forwarding it by hand included. Once per change
       * of state, never on a converted order, and soft: Razorpay refuses to
       * cancel a link that is paid or expired, and both are normal here.
       */
      if (!isCourierEditable(state) && !canSwitchAfterPickup(state) && st?.flowA?.paylinkSeq && !st.flowA.convertedAt) {
        await soft('closePaylinkAfterPickup', () => cancelLinkIfAny({ clients }, map.orderId), { orderId: map.orderId, state });
      }
      if (ACTIONABLE.includes(state)) {
        /*
         * EVERY field mapCourierStatus reads, not just `status`. The worker
         * re-derives the state from this message, and it used to receive only
         * `status`, so whatever the mapping depended on `statusType` for was
         * lost in transit between the two calls.
         *
         * That silently killed RTO. Delhivery reports a return as Status
         * 'In Transit' or 'Pending' with StatusType 'RT': the RT is the ONLY
         * signal, there is no 'rto' substring to fall back on. So this function
         * stored courierStatus RTO_INITIATED (it had the full object) while the
         * worker read 'In Transit' with no type and routed it to IN_TRANSIT,
         * which onDelhivery has no branch for. Orders #1154, #1158, #1165 and
         * #1170 all sat at RTO_INITIATED with an empty flowC and nobody was
         * ever asked why their parcel came back.
         */
        await enqueue(
          {
            kind: 'delhivery',
            awb: r.awb,
            status: r.status,
            statusType: r.statusType,
            instructions: r.instructions,
            statusCode: r.statusCode,
            at: r.statusDateTime,
          },
          { groupId: `order:${map.orderId}`, dedupId: `poll-${r.awb}-${state}` },
        );
      }
      if (TERMINAL.includes(state)) await dropFromIndex(map);
      changed += 1;
    }
  }
  return { active: awbs.length, changed };
}
