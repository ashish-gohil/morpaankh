/*
 * pnl/sources/replacements.mjs — the month's /replace jobs.
 *
 * A replacement costs two parcels and earns nothing, so it is the one thing on
 * the report that is pure loss, and whether the customer paid for it is the
 * difference between a cost and a write-off.
 *
 * REIMBURSEMENT IS FALSE UNTIL THE MONEY IS RECORDED. `pays: 'customer'` is a
 * DECISION the owner made at preview time, not a receipt: the /replace flow
 * books both legs and tells the customer, and nothing in it ever confirms the
 * courier fee came back. So this reports what was promised and what was
 * recorded as two different things, and the sheet says "expected, not
 * verified" for the gap. Treating the promise as income would book money that
 * may never have arrived, every month, invisibly.
 *
 * Read via the key shapes in src/store/replace.mjs. Nothing is written and no
 * row is touched: a P&L must never be able to disturb a live replacement.
 */
import { table } from '../../store/table.mjs';
import { log } from '../../log.mjs';
import { toPaise } from '../../lib/money.mjs';

const paiseOrNull = (v) => (v == null || v === '' ? null : toPaise(v));

/**
 * One REPL#/REQ# row -> ReplacementJob.
 * @returns {import('../../domain/pnl/types.mjs').ReplacementJob}
 */
export function normaliseJob(r) {
  const pays = r.pays === 'us' || r.pays === 'customer' ? r.pays : null;
  return {
    orderName: String(r.orderName || ''),
    seq: Number(r.seq) || 0,
    state: String(r.state || ''),
    reason: r.reason || null,
    pays: /** @type {'us'|'customer'|null} */ (pays),
    forwardAwb: r.forwardAwb ? String(r.forwardAwb) : null,
    returnAwb: r.returnAwb ? String(r.returnAwb) : null,
    quoteForwardPaise: paiseOrNull(r.quoteForwardInr),
    quoteReturnPaise: paiseOrNull(r.quoteReturnInr),
    /*
     * The field a future "the customer paid the return fee" step would write.
     * Nothing writes it today, so this is false on every row, which is the
     * truthful answer and not a placeholder: the money has not been recorded.
     */
    reimbursementReceived: Boolean(r.reimbursementReceived || r.reimbursedAt || r.reimbursementPaise),
    createdAt: String(r.createdAt || ''),
  };
}

/**
 * Every replacement request created inside the month.
 *
 * `orders` is optional: a REQ row's PK is REPL#<orderId>, so with the month's
 * orders in hand this is one exact query each. Without them it is one query on
 * GSI2's `replreq` kind. Neither path scans the table.
 *
 * @param {{monthStartUtc: string, monthEndUtc: string,
 *          orders?: import('../../domain/pnl/types.mjs').NormOrder[]|null}} args
 * @returns {Promise<import('../../domain/pnl/types.mjs').ReplacementJob[]>}
 */
export async function fetchReplacements({ monthStartUtc, monthEndUtc, orders = null }) {
  /** @type {any[]} */
  let rows = [];
  if (orders?.length) {
    for (const o of orders) {
      const pk = `REPL#${o.numericId}`;
      // PK equality as well as the query: the memory backend matches a query by
      // string prefix, so REPL#122 would otherwise pull in REPL#1220's rows.
      rows.push(...(await table.query(pk)).filter((r) => r.PK === pk));
    }
  } else {
    // One query by kind. It used to be one full-table scan per sequence number.
    rows = (await table.queryKind('replreq')).filter((r) => String(r.PK || '').startsWith('REPL#'));
  }

  const from = new Date(monthStartUtc).getTime();
  const to = new Date(monthEndUtc).getTime();
  const jobs = rows
    .filter((r) => String(r.SK || '').startsWith('REQ#'))
    .filter((r) => {
      const t = new Date(r.createdAt).getTime();
      return Number.isFinite(t) && t >= from && t < to;
    })
    .map(normaliseJob)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  log.info('pnl replacements: read', {
    jobs: jobs.length,
    via: orders?.length ? 'per-order query' : 'seq scan',
    reimbursed: jobs.filter((j) => j.reimbursementReceived).length,
  });
  return jobs;
}
