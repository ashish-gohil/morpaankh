# Build `wa-pnl-report`: Morpaankh monthly P&L service

Run in Claude Code CLI opened in `~/garment-seller-pnl` (a worktree on branch `feat/pnl-report`, created from `feat/flow-w`). Work top to bottom. Stop and ask me only at STOP 1, STOP 2, or when a permission or credential needs me.

---

## 1. What you are building

A service inside the `whatsapp-automation` stack named **`wa-pnl-report`**. It builds one month's profit and loss workbook (.xlsx) from live sources only and sends it to me.

**Automatic:** 7th of every month, 09:00 IST, for the previous calendar month.

**Manual (all three must work):**
- WhatsApp, from an admin number: `/pnl` (last month), `/pnl 2026-10`, `/pnl oct`, `/pnl oct 2026`, `/pnl mtd` (this month so far, provisional).
- Terminal: `npm run pnl -- --month 2026-10` (`--no-send` writes the file locally only, `--out <dir>`, `--ledger <file>`).
- AWS: `aws lambda invoke --function-name wa-pnl-report --cli-binary-format raw-in-base64-out --payload '{"month":"2026-10"}' /tmp/pnl.json`

**Delivery:** WhatsApp document plus a 6-line summary to the owner number(s), email with the file attached (SES), versioned copy in S3.

**First real output:** the October 2026 report, sent after the dry run in section 11 reconciles.

It lives in `whatsapp-automation` because that stack already has what this needs: the Delhivery client and status mapper, the Shopify client, `wa-automation/secrets`, retries, money and time helpers, the admin-command path `/replace` uses, the message registry, SES and alarms. Do not change the behaviour of any existing flow. Touch only what this feature needs.

---

## 2. Agents

1. **Explore** (first). Map the reusable pieces with file paths: `src/clients/courier.mjs` (`track`), `src/clients/logistics/delhivery.mjs` (charges `quote`, `findByRef`), `src/domain/courier-status.mjs`, the Shopify client and its query conventions, `src/lib/money|time|resilience|ids`, the secrets loader, the email client, the WhatsApp client (can it upload media and send a document?), the `/replace` admin-command path and its phone allowlist, `messages/` registry and lint, `iac/lib/stack.js` patterns (`makeFn`, rules, alarms), how `/replace` jobs are stored in the `wa-automation` table, and `finance/pnl.mjs` + `finance/cost-model.json` (an earlier manual P&L engine: port its rules, do not keep two engines).
2. **Plan**. Write the build plan, file list and risks into `PLAN.md` under a new section "P&L report".
3. After section 4 passes, three **general-purpose** agents in parallel: (a) source adapters and raw snapshot, (b) accounting engine and fixture tests, (c) workbook builder and golden tests. Keep the engine pure: adapters produce normalized inputs, the engine returns rows and totals, the builder only renders.
4. One **general-purpose** agent for integration: Lambda, schedule, `/pnl`, `/pnl-ledger`, CLI script, S3, SES, WhatsApp document, template.
5. One **fresh general-purpose verifier** that has not seen the build. It audits the October report against the sources (section 11). Fix everything it finds before STOP 2.

Use the repo's `shopify-expert` skill for GraphQL.

---

## 3. Ground rules

- **Never invent a number.** Missing cost, freight or AWB: flag the row, leave the amount out of totals, and show on Summary how many orders and how much money it affects. Never fall back silently to 0 or a rule of thumb.
- Every money cell is traceable. Each row carries a `source` (Shopify, Delhivery ledger, Delhivery computed, Meta, Razorpay, Cashfree, config). Every assumption appears on the Assumptions sheet.
- Read-only towards Shopify, Delhivery, Meta and the gateways. Writes only to S3, the table (lock, snapshot index) and messages to me.
- All dates and month boundaries in IST (Asia/Kolkata). Shopify timestamps are UTC. Delhivery timestamps usually come as IST without an offset: verify on the contract calls.
- Record every verified endpoint, field and scope in `DECISIONS.md` under a new section "P. P&L report", same style as the file, no secrets.
- Customer data in the workbook: display name, city, state, pincode. No phone, email or street address. Never log PII.
- No em dashes in any message copy (registry lint).

---

## 4. Branch and live contracts (before any feature code)

```bash
git branch --show-current     # expect feat/pnl-report
git log --oneline -1          # expect 9529ff1 (tip of feat/flow-w); confirm this is what is deployed, tell me if not
cd whatsapp-automation && npm ci
```

Prove each source with real calls. Credentials come from `wa-automation/secrets` through the AWS CLI. Never print secret values.

| Source | Prove | If it fails |
|---|---|---|
| Shopify (service token) | The section 5.1 query on 3 October orders, including `lineItems.variant.inventoryItem.unitCost` and `shippingAddress { city provinceCode zip }` | unitCost should be readable with `read_products` (Shopify relaxed this in Jan 2025); if not, name the scope to add. Address denied: drop city/pin, do not block |
| Delhivery tracking | `GET /api/v1/packages/json/?waybill=` for 59152210001315 (RTO), 59152210001326 (delivered COD), 59152210001304 (delivered prepaid), 59152210001584 (one parcel, two orders), 59152210001713 (cancelled after manifest); `ref_ids=` lookup for order #1205 (fulfilled, no AWB in Shopify) | STOP 1 |
| Delhivery charges | `GET /api/kinko/v1/invoice/charges/.json` with `md=S`, `ss=Delivered` and `ss=RTO`, `o_pin=395010`, `d_pin`, `cgm`, `pt=COD` or `Pre-paid`, `cod` for two of those AWBs. Record every returned field (`gross_amount`, `total_amount`, `charge_DL`, `charge_COD`, `charge_RTO`, fuel, `tax_data`, `zone`, `charged_weight`) | STOP 1 |
| Delhivery actuals (ledger) | Find out whether any API this account can call returns wallet transactions or AWB-wise billed charges (Delhivery One: Finances > Wallet > Transactions, Finances > Invoices AWB-wise backup). Ask me if I need to check the panel or ask Delhivery | Use the ledger upload in 5.2 |
| Meta Ads | `GET /v21.0/act_1046985611096981?fields=currency,timezone_name` and one insights call (5.3). Add `metaAdsToken` to the secret. The System User token used by `meta-outcomes` may already hold `ads_management`/`ads_read` on this account; check `/me/permissions` | Tell me exactly which permission to grant, then STOP 1 |
| Razorpay | List payments for 1 to 31 Oct; confirm `fee` and `tax` exist and how a payment maps to a Shopify order | Config rate |
| Cashfree | Is a Cashfree PG App ID and secret available anywhere? If yes, use its settlement reconciliation API for per-payment fees | Config rate, labelled ASSUMED |

From the tracking response, record the real field names for: status text, type, code and date; charged weight; origin and destination pincodes; payment type; COD amount; pickup date; delivered date; RTO start date; returned date. If charged weight is missing, use the charges API `charged_weight`, else the declared weight, and flag the row.

**STOP 1.** If Shopify orders, Delhivery tracking, Delhivery charges or Meta insights cannot be read, report exactly what is missing and wait.

---

## 5. Sources: what to take

### 5.1 Shopify: orders created in the month (IST), all pages
`id, name, createdAt, cancelledAt, cancelReason, sourceName, app.name, tags, customer.displayName, shippingAddress {city provinceCode zip}, displayFinancialStatus, displayFulfillmentStatus, paymentGatewayNames, taxesIncluded, currentTotalPriceSet, totalPriceSet, totalDiscountsSet, totalRefundedSet, netPaymentSet, totalOutstandingSet, shippingLines {title originalPriceSet}, taxLines, transactions {kind status gateway amountSet createdAt}, fulfillments {status displayStatus createdAt deliveredAt trackingInfo {company number}}, customerJourneySummary.lastVisit.utmParameters, lineItems {title sku quantity currentQuantity originalUnitPriceSet discountedUnitPriceAfterAllDiscountsSet variant {id inventoryItem {unitCost}}}`

### 5.2 Delhivery: status and actual charges
- **Status.** Track every AWB on the month's orders, AWBs found through `ref_ids` for fulfilled orders without one, and replacement AWBs (5.5). Map with the existing `courier-status` mapper. Do not write a second mapper.
- **Charges, in this order of truth:**
  1. **Ledger (exact).** Delhivery wallet transactions or invoice AWB-wise backup for the month. From an API if section 4 found one. Otherwise from a file I provide: I send the CSV/XLSX to the business WhatsApp number from an admin phone with caption `/pnl-ledger 2026-10` (save to S3 `inputs/delhivery/2026-10/`, reply "Ledger saved: N rows, ₹X"), or it sits in that S3 prefix, or `--ledger <file>` locally. Parse by header names, never column positions. Net all debits and credits per AWB (forward, RTO, weight discrepancy, refunds). Wallet amounts usually include GST: check the columns and record it.
  2. **Computed (automatic).** Charges API per leg using Delhivery's charged weight, the real pins, mode and payment type: forward `ss=Delivered` (with the order's `pt` and `cod`), RTO return leg `ss=RTO`, reverse pickup `ss=DTO`. Keep the breakdown (freight, fuel, COD charge, GST). Cache identical requests.
  3. **Manual override** from config (parcels sent with another courier).
  4. Otherwise **MISSING**: flagged, excluded, counted on Summary.
- With both ledger and computed, use the ledger and show the per-AWB variance. Flag a variance over ₹10 and a charged weight over `weightAlertGrams` (likely weight dispute).
- The report header states which applies: "Courier charges: Delhivery ledger (exact)" or "Courier charges: computed from Delhivery rates and scanned weights. Upload the ledger to lock actuals."

### 5.3 Meta Ads
`GET /v21.0/act_1046985611096981/insights?level=campaign&time_increment=1&time_range={"since":"...","until":"..."}&fields=date_start,campaign_id,campaign_name,objective,spend,impressions,clicks&limit=500`, all pages.
Classify: Sales-objective campaigns = `sales`; names starting `Instagram post:` or engagement/awareness objectives = `boost`; anything else = `other` (flagged). Config can override by campaign id. If the account timezone is not Asia/Kolkata, say so on Summary. Meta-reported purchases are not used anywhere.

### 5.4 Payment gateways
Prepaid orders and partial-payment advances: actual fee plus GST per payment from Razorpay (payment links) and Cashfree (if keys exist). Otherwise `gatewayFeePct` from config (default 2.0% plus 18% GST), labelled ASSUMED. COD: no gateway fee (Delhivery's COD charge covers collection).

### 5.5 Replacements
`/replace` jobs created in the month, from the `wa-automation` table: order, reason, who pays (`us`/`customer`), reverse AWB, forward AWB, quotes, and whether a customer payment was recorded. Both legs' charges come from 5.2. A reimbursement counts only if recorded as received; otherwise show it as "expected, not verified" and keep it out of the P&L.

### 5.6 Config (follow the existing config pattern; every value shows on the Assumptions sheet)
| Key | Value |
|---|---|
| `packingCostPerOrder` | 15 |
| `originPin` / `shippingMode` | 395010 / S |
| `gstSlabs` | 5% when the unit price after discounts, incl. GST, is up to ₹2,625 (₹2,500 before GST); 18% above. Flag lines within ₹100 of the threshold |
| `gstInputCreditClaimed` | false until I confirm (costs then include their GST) |
| `metaGstPct` | 18 |
| `gatewayFeePct` | 2.0 (ASSUMED) |
| `weightAlertGrams` | 600 (I will set it to a weighed packed set) |
| `fixedMonthlyCosts` | [] (shown as "not set") |
| `excludeCustomers` / `excludeSurnames` / `excludeTags` | ["Ashish Gohil"] / ["Gohil","Gohel"] / ["replace-payload-test","test"] |
| `manualCourierCost` / `campaignTypeOverrides` | {} / {} |
| owner phones and emails for delivery | from existing owner config |

---

## 6. Which orders count

**Cohort:** orders created in the month (IST). The P&L counts **settled** orders only: delivered and RTO. Meta spend is everything spent in the month.

**Excluded (own sheet, not in P&L):** customer null; customer in `excludeCustomers` or surname in `excludeSurnames`; tag in `excludeTags`; automation-app orders with no customer. **Keep** draft orders and Claude-connector orders that have a real customer: they are real WhatsApp/manual sales. Channel = "Manual", flagged for review. Ambiguous cases: flag, never decide silently. If an excluded order actually shipped, its courier charges and packing still count under "Other courier charges".

**Outcome. Delhivery is the truth; Shopify is only a fallback:**

| Outcome | Rule |
|---|---|
| DELIVERED | Delhivery forward delivered |
| RTO | Delhivery RTO initiated, moving back, or delivered to origin. Settled: both legs are charged |
| PENDING | Manifested, picked up, in transit, out for delivery, NDR, or not shipped yet |
| LOST | Delhivery lost or damaged: product cost and freight are a loss, flagged as claim pending |
| CANCELLED | Cancelled in Shopify. If an AWB was manifested, check Delhivery: charges actually billed count under "Cancelled-shipment charges" |

Fallback only when Delhivery has no record: tag `RTO` = RTO; COD whose cash-collected transaction is dated after the fulfilment = DELIVERED*; prepaid with fulfilment DELIVERED and no RTO tag = DELIVERED*; otherwise PENDING. A paid status alone never proves delivery. `*` = inferred, shown on the row. On conflicts Delhivery wins, and every Shopify vs Delhivery mismatch is listed on Data Checks.

**Live October 2026 cases. Handle each one and turn each into a test fixture:**
- Shopify shows fulfilment `DELIVERED` on RTO parcels (#1170, #1183, #1203). Never treat Shopify DELIVERED as delivered.
- Partial payment (COD King): a deposit line with `currentQuantity 0` plus the real line, and the status stays `PARTIALLY_PAID` after delivery (#1197, #1224). Revenue = current total once Delhivery says delivered, not net payment. COGS from `currentQuantity` only.
- Edited orders with removed items (#1182, #1196, #1214): current totals and current quantities.
- Two orders in one parcel, same AWB (#1208, #1209): one outcome for both; split freight and packing by order value.
- Fulfilled with no AWB in Shopify (#1205, #1233): look up by `ref_ids`; else manual cost or MISSING.
- Draft order marked paid at creation, shipped days later (#1233, fulfilled 3 Nov): its paid status is not delivery.
- Cancelled after manifest (#1217): check whether Delhivery billed it.
- Cancelled with the advance paid and not refunded (#1228): Not Delivered sheet, "advance kept? confirm".
- Line items with no variant (custom "Dupatta" on #1233) or no unit cost ("Toran"): COGS MISSING, flagged, with where to fix it (product > variant > Cost per item).
- Tests: #1189 to #1195 (automation app, no customer), #1222 (`replace-payload-test`), #1199 (founder).
- Same customer, two open orders the same day (#1238, #1239): flag possible duplicate.
- RTO tag while Delhivery still shows the parcel moving (#1220, #1225, #1227).
- Shopify tax lines are wrong on Gujarat orders: CGST 2.5% plus SGST 5% (#1172, #1184, #1202). Never use Shopify tax lines for the P&L. Compute GST per 5.6 and list the mismatch.
- #1227 Raat Rani, unit price ₹2,749 after discount, was taxed 5% by Shopify; the slab rule says 18%. Flag.

---

## 7. Money rules

INR. Two decimals in data, whole rupees on display.

**Delivered order**
- Gross sale = current total price (incl. GST and COD fee) minus refunds.
- Output GST = sum over lines of discounted unit price x current quantity x r/(1+r), rate per `gstSlabs`; the COD fee takes the order's highest line rate.
- Net revenue = gross sale minus output GST.
- COGS = sum of current quantity x unit cost.
- Forward freight and COD charge from 5.2: ex-GST if `gstInputCreditClaimed`, else incl. GST.
- Packing = `packingCostPerOrder` per parcel (split when parcels are shared).
- Gateway fee from 5.4.
- Contribution = net revenue minus COGS, freight, COD charge, packing and gateway fee.

**RTO order (both ways)**
- No revenue. COGS is not expensed (the garment returns to stock) unless Delhivery reports it damaged or lost.
- Cost = forward freight + return freight + any COD charge Delhivery billed + packing + gateway fee on any advance.
- Advance kept (partial payment, not refunded) = other income, GST backed out.
- Return leg not billed yet: use the computed `ss=RTO` charge and mark "return leg computed".

**Pending:** nothing in the P&L; listed with value and charges incurred so far.
**Cancelled:** nothing in the P&L except Delhivery charges actually billed for a manifested shipment.
**Replacements:** both legs plus packing on the outgoing parcel; reimbursement only if received.
**Other courier charges:** charges in the month not tied to a genuine order or a replacement (tests, unknown AWBs).
**Meta:** all spend in the month by day. If `gstInputCreditClaimed` is false, 18% GST is its own line.
**Fixed costs:** config; a separate line.

**P&L statement, exactly this order (Summary):**
```
Gross sales (delivered, incl. GST)
  less refunds
  less output GST
NET REVENUE
  Product cost (COGS)
  Forward freight (delivered)
  COD charges
  Packing
  Payment gateway fees
CONTRIBUTION BEFORE RTO AND ADS
  RTO forward freight
  RTO return freight
  RTO packing and gateway fees
  less advance kept on RTO
RTO LOSS (BOTH WAYS)
  Cancelled-shipment charges
  Replacement shipments (net of reimbursements received)
  Other courier charges
CONTRIBUTION AFTER RTO
  Meta ads: sales campaigns
  Meta ads: boosts
  GST on Meta (if no input credit)
TOTAL META
PROFIT BEFORE FIXED COSTS
  Fixed costs
NET PROFIT / LOSS   (and % of net revenue)
```

**Ratios:** AOV (delivered); RTO rate = RTO / (delivered + RTO), by order and by parcel; Meta per delivered order; delivered ROAS = gross delivered sales / total Meta; break-even ROAS = gross delivered sales / contribution after RTO; contribution, RTO loss and net per delivered order; prepaid share.

Summary note, always shown: "Offline sales not recorded in Shopify are not included. Boost spend is included."

---

## 8. Workbook

File name `Morpaankh-PnL-2026-10-provisional.xlsx`, or `-final` when nothing is pending. Use exceljs. Every total is a live Excel formula **with its cached result written**, so it opens correct in Excel, Numbers, Google Sheets and the WhatsApp preview, and recalculates when I edit an Assumptions input (packing, input credit, Meta GST, gateway %). The same inputs always produce the same workbook, except the generated-at time.

**Sheets, in order:**

1. **Summary.** Title block: Morpaankh P&L, month, provisional or final, generated at (IST), trigger (auto/manual), courier-charge source. Six KPI tiles: Net profit/loss, Net margin %, Delivered orders, RTO rate, Meta spend, Net per delivered order. The P&L statement with ₹ and % of net revenue. Order funnel: on record, excluded, cancelled, shipped, delivered, RTO, pending, lost. Unit economics per delivered order. By payment type (COD, prepaid, partial): orders, delivered, RTO %, contribution. Previous month re-pulled today next to what the last report said (from its snapshot). Data-quality flags with counts. Red INCOMPLETE banner if any source failed.
2. **Daily.** Every day of the month by order date: orders placed, delivered, RTO, pending, cancelled, net revenue, COGS, freight + COD charges, RTO loss, packing, gateway fees, Meta spend that day, contribution, net, cumulative net. Totals row. Data bars on net.
3. **Delivered.** One row per order: Order # (link to Shopify admin), order date, delivered date, days to deliver, customer, city, state, channel, payment (COD / Prepaid / Partial), items, units, AWB (link to Delhivery tracking), Delhivery status and date, gross sale, discount, COD fee, refunds, output GST, net revenue, COGS, forward freight, COD charge, packing, gateway fee, total cost, contribution, contribution %, charge source, flags.
4. **RTO.** Order #, order date, customer, city, payment, items, order value, AWB, RTO reason (`rto-reason-*` tag), Delhivery status, RTO start date, returned date, forward freight, return freight, COD charge, packing, gateway fee, advance kept, total RTO loss, return leg billed or computed, flags.
5. **Not Delivered** (not in P&L). Pending, cancelled and lost: status and date, AWB, value, charges so far, reason, and whether any charge is in the P&L.
6. **Excluded.** Tests and founder/family orders, with the reason.
7. **Replacements.** Jobs, both AWBs and legs, packing, who pays, reimbursement status.
8. **By Product.** Units delivered, net revenue, COGS, gross margin %, RTO units, RTO loss, contribution before ads.
9. **Meta Ads.** Long table (date, campaign id, name, type, spend, impressions, clicks) plus a month total per campaign.
10. **Courier Ledger.** Every AWB in the month: order(s), leg, status, charged weight, zone, payment type, forward, RTO, COD charge, GST, total, source, ledger vs computed variance, flags. Includes AWBs not linked to genuine orders.
11. **Last Month Update.** Orders from the previous month that were pending in its last report and have settled since (only when a snapshot exists).
12. **Data Checks.** Reconciliations: on record = excluded + cancelled + delivered + RTO + pending + lost; Meta month total = sum of daily; courier total = Courier Ledger total. Shopify vs Delhivery conflicts, missing costs, GST mismatches, inferred outcomes, possible duplicates. Soft check: average delivery + packing per order against my rule of thumb of ₹110 prepaid and ₹170 COD, flagged if off by more than 30%.
13. **Assumptions.** Every config value and rate with source (VERIFIED / ASSUMED / CONFIG) and a note. Input cells pale yellow, named ranges, all formulas reference them.

**Formatting:**
- Header rows bold white on `#2E4B3C`; title and totals accents `#B08D57`; body Calibri 10; title 16 bold.
- Money `₹#,##0;[Red]-₹#,##0` (Courier Ledger `₹#,##0.00`); percentages `0.0%`; dates `dd-mmm-yyyy`.
- Freeze the header row and first column; auto-filter on every table; columns fitted (max width 45); wrap long text; zebra rows.
- Loss rows light red; MISSING cells amber with a cell note; inferred values italic.
- Tab colours: Summary and Delivered green, RTO red, Not Delivered amber, Data Checks and Assumptions grey.
- Print: landscape, fit to one page wide, header row repeats, page number in footer.
- exceljs cannot write native charts: data bars carry the trend. A small daily-net chart image on Summary is optional, only if it renders reliably in Lambda. Never block on it.

---

## 9. Triggers, delivery, storage

- Lambda `wa-pnl-report` through the stack's `makeFn`: 10 min timeout, 1024 MB, reserved concurrency 1, read on the secret and table, get/put on the new bucket. A table lock per month so double triggers do not run twice.
- EventBridge rule `wa-pnl-monthly`: `cron(30 3 7 * ? *)` (09:00 IST on the 7th), payload `{"trigger":"schedule"}`, month = previous month in IST. Each run computes the target month and re-pulls the month before it for the restated block.
- `/pnl` from admin numbers (`REPLACE_ADMIN_PHONES` or a new `PNL_ADMIN_PHONES` defaulting to it): answer at once "Building the P&L for October 2026, about 2 minutes", run the report asynchronously so the webhook still answers fast, then send the document and summary in that session. Bad arguments: reply with usage. Month already running: say so.
- `/pnl-ledger YYYY-MM` with a document attached: download the media, store it under `inputs/delhivery/YYYY-MM/`, confirm rows and total.
- If the WhatsApp client cannot upload media or send a document yet, add both with tests.
- Scheduled runs: email always. WhatsApp through a new UTILITY template with a document header, `pnl_report_ready_v1`, added to the registry and submitted with the existing templates sync script. Until Meta approves it: email only, logged.
- WhatsApp summary (registry copy):
  ```
  P&L October 2026 (provisional, [n] orders pending)
  Net: [+/-₹x] ([y]% of net revenue)
  Delivered [n] | RTO [n] ([r]%) | Pending [n]
  RTO loss both ways: ₹[x]
  Meta: ₹[x] | per delivered order ₹[x]
  Courier charges: [ledger exact | computed]
  ```
  Email subject: `Morpaankh P&L October 2026 (provisional): Net [+/-₹x]`, same lines in the body.
- New S3 bucket (CDK, RETAIN, versioned, private, SSE): `reports/YYYY-MM/<runId>.xlsx`; `snapshots/YYYY-MM/<runId>.json` (normalized inputs and totals, enough to reproduce any number and to build the restated block); `inputs/delhivery/YYYY-MM/`.
- `npm run pnl` runs the same code locally with my AWS profile. `--no-send` writes to `finance/out/` only.
- `finance/`: leave the files; add one line to `finance/README.md` pointing to this service.

---

## 10. Failure handling

- A failed source never becomes a zero. The workbook still builds, Summary shows the INCOMPLETE banner with the affected orders and amounts, and the WhatsApp summary starts with "INCOMPLETE".
- Cannot build at all: alert me on WhatsApp and email with the reason. Add `wa-pnl-report` to the existing error alarm pattern.
- Expired or missing credentials (Meta, Shopify, Delhivery, gateways) are reported by name.
- Retries through the existing resilience helper; respect Delhivery's waybills-per-call limit.

---

## 11. Tests and acceptance

- Engine unit tests (vitest) with a fixture for every case in section 6, built from the October orders with names anonymized.
- Workbook golden test: build from fixtures, reopen with exceljs, assert sheet order, headers, number formats and frozen panes, and that every formula's cached result equals the engine to the paisa. Summary net = Daily total = sum of the order sheets.
- Contract tests: Shopify query validated against the schema; tracking, charges, insights and ledger parsing (ledger by header names).
- **Live dry run:** `npm run pnl -- --month 2026-10 --no-send`, then `--month 2026-09`. Reconcile against this snapshot I took on 3 Nov 2026 and explain every difference order by order (Delhivery may legitimately move some):
  - Shopify: 71 orders on record (#1170 to #1240): 9 excluded tests, 11 cancelled, 34 delivered (#1205 only inferred: COD paid, no AWB), 8 RTO orders in 7 parcels (7 tagged RTO, plus #1209 riding in #1208's parcel), 9 pending.
  - Meta, 1 to 31 Oct: ₹39,161.21 total = ₹34,879.40 sales campaigns + ₹4,281.81 Instagram post boosts.
- **Verifier agent** (fresh): picks 10 random orders plus every RTO order and checks each against Shopify admin, Delhivery tracking and the charges or ledger; checks the Meta total against Ads Manager; recomputes the Summary from the order sheets.

**STOP 2.** Before `cdk deploy`, show me: the diff summary, the October Summary block (P&L and funnel), the data-quality flags, and everything still ASSUMED. Wait for "go".

After "go": deploy, then ask me to send `/pnl 2026-10` from my phone. Confirm the document, the email and the S3 copy arrived, and that `wa-pnl-monthly` exists with its next run date.

---

## 12. Done means

- [ ] `npm test` green; every case in section 6 has a test.
- [ ] October and September dry runs reconcile; Data Checks clean or every line explained.
- [ ] Verifier found nothing unexplained.
- [ ] Deployed; `/pnl 2026-10` returns the file on WhatsApp within 3 minutes; email arrives; S3 holds the file and snapshot.
- [ ] `DECISIONS.md` section P, `PLAN.md` section, README and RUNBOOK "P&L report" section (triggers, ledger upload, config, rerunning a month) updated.

**Report back with:** the service name, the three manual triggers, the next scheduled run, the October Summary block and file, the verified vs assumed list, and my open items each with its exact click path: ledger source (API or monthly upload), Cashfree API keys if fees are assumed, `gstInputCreditClaimed` (I will ask my CA brother), fixed monthly costs, template approval, the Shopify Gujarat SGST rate fix, and how to apply 18% to items over ₹2,625.
