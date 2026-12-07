# Claude CLI prompt: customer language choice (English / Hindi) across every WhatsApp flow

Paste everything below the line into Claude CLI.

---

Work in the worktree that holds the live `whatsapp-automation/` source. On 11 Nov that is `/Users/ashishgohil/garment-seller-pnl` (branch `feat/pnl-report`, 27d8fab). `garment-seller/whatsapp-automation` on `main` holds only build output, do not work there. First confirm with git which commit is deployed, then branch `feat/wa-language` from it.

## Goal

A customer picks English or Hindi once. The choice is stored against their phone and every later message from every flow (A, B, C, R, W, variant change, /replace, opt-out replies, redirect pages) goes out in that language. The picker is never shown again once a choice exists. The customer can still switch by typing a keyword.

## Rules that cannot be broken

1. **English stays byte-identical.** With no language stored, or `en`, every rendered template payload and session message must equal today's output exactly. No existing template is renamed, edited or re-versioned. Before changing anything, capture a golden snapshot of every TEMPLATES / LEGACY / NO_PRICE / SESSION render with sample data and assert against it at the end.
2. **A language problem never costs a message.** Any Hindi failure (template pending, rejected, paused, missing key, render error, profile read error) falls back to the English path that exists today. Fallback order for a Hindi send: Hindi template, then current English template, then the existing LEGACY / NO_PRICE chain.
3. **Language is resolved in one place, from the recipient phone**, inside the send helpers. Call sites never pass or guess a language.
4. **Stop at the gates.** No `templates-sync --live`, no deploy, no real sends. `RULES.language.enabled` ships as `false`.
5. Every existing registry rule applies to Hindi: no emoji, no en/em dash, UTILITY carries no offer wording, body 1024, template button 25, footer 60, session button 20, list button 20, list row title 24, cta 20, no placeholder at start or end, none adjacent, every placeholder has an example. All copy lives in `messages/`.
6. Touch only what this feature needs.

## Agents to use

- **Explore (very thorough), first:** inventory (a) every customer send site through `tpl`, `sess`, `sendBest`, `sendSessionTo` and any direct `whatsapp.send*`, (b) every English phrase composed in code and passed as a var, row title, row description or button override, (c) every place keyed by template name. Known starting list is in section 3 and section 8, find the rest.
- **Plan:** check this design against that inventory and list conflicts before any code is written.
- **general-purpose A:** Hindi copy for every customer template, session message and fragment, following the copy rules below.
- **general-purpose B:** tests in section 10, written against the design, not the implementation.
- **general-purpose C (fresh context, after implementation):** adversarial review. Hunt for any path that puts an English fragment inside a Hindi message, a Hindi fragment inside an English message, sends nothing, sends twice, or shows the picker a second time.

## Design

### 1. Storage (`src/store/phoneProfile.mjs`)

On `PHONE#<e164>/PROFILE`, through the existing version-checked `patch()`:

- `lang`: `'en' | 'hi'`. Absent means not chosen, and sends use English.
- `langSetAt`, `langSource` (`picker | keyword | owner`), `langAskCount`, `langAskedAt`.

Helpers: `getLang(phone)`, `setLang(phone, lang, source, now)`, `markLangAsked(phone, now)` (read, increment, conditional write, same shape as `markRto`). Check whether PROFILE rows carry a TTL (`ttl.test.mjs`, `stateTtlDays`). If they do, a stored `lang` must not expire while the customer is still being messaged, say what you found.

### 2. Registries (new files, English files untouched)

- `messages/lang.mjs`: `LANGS`, `DEFAULT_LANG`, keyword sets, the fragment table `STR[lang][key]`, `lazy(fn)` and `resolveVars(vars, lang)`.
- `messages/templates.hi.mjs`: `TEMPLATES_HI` and `PLAIN_HI`. Distinct Meta names with `language: 'hi'`, for example `cod_confirm_hi_v1`. Distinct names on purpose: every name-keyed map (templates-sync `existing`, `listTemplates`, `NO_FALLBACK`, status and category webhooks) keeps working, and Hindi copy can be re-versioned without resubmitting English.
- `messages/session.hi.mjs`: `SESSION_HI`, same keys as every customer-facing entry in `SESSION`.
- Each Hindi def must match its English twin in category, header format, placeholder set (order may differ, positional mapping is per def), button count, button kinds, flows, actions, URL path or base.
- Owner-only keys get no Hindi: `ops_alert`, `ops_error`, `ops_digest`, `pnl_report_ready`, `ops_*_session`, `pnl_*`, `ops_reply`, `replace_confirm`.

**Session button ids.** `renderSession` resolves `ctx.actions` by button TITLE (`actions: { Size, Colour }` and `{ 'Yes, change it' }` in `variantChange.run.mjs`). A translated title breaks that silently. Give every session button a stable `id`, key `ctx.actions` by id, keep the title lookup as a fallback so nothing in flight breaks.

### 3. Lazy vars

Callers build vars before the send helper knows the language. Phrases composed in code become lazy values that the send helper resolves: `lazy((lang) => ...)`. Known sites:

- `itemLine()` in `domain/order.mjs` (`, size M`, `, 2 pieces`, `and 1 more item`) and its `'Your order'` / `'your bag'` fallbacks. Owner alerts also call `itemLine`, those stay English.
- `payment_line` in `flowA.run.mjs` (~1170), `OFFER_GIFT_LINE` / `OFFER_NO_GIFT_LINE`, `RULES.refundEtaText`.
- `formatExpiresAt` and `formatTimeLeft` in `domain/cart.mjs`.
- `'there'` name fallbacks (`cartRecovery.run.mjs` ~746, `subscriberOffer.run.mjs` ~923), `top_picks` joiner and `'our best sellers'` in `domain/subscriberOffer.mjs`.
- `pay_line` in `replace.run.mjs` (~1151).
- `describeVariant` (`size M`) and list row descriptions in `variantChange.run.mjs`.
- `RTO_REASONS` / `NDR_OPTIONS` labels used as list row titles in `flowC.run.mjs` (~356).
- `CART_PAGES` in `messages/pages.mjs` and `pay_link_expired_page`.

Kept as they are in both languages: digits, `Rs` / `₹` amounts, dates and month abbreviations from `formatIST*`, product titles, sizes, colour names, codes, `Delhivery`.

A lazy value is never persisted. If any flow stores rendered vars (parked offers, REC or SUB rows), resolve at send time, not at park time.

### 4. Send path (`src/worker/send.mjs`)

- `langFor(phone)`: `RULES.language.enabled` false gives `'en'`. Otherwise `profile.lang || 'en'`. A read failure gives `'en'` (soft). If `allowPhones` is non-empty and the phone is not in it, `'en'`.
- `tpl()`: after the takeover and undeliverable gates, resolve the language. For `hi` with a Hindi def and the key not in `hiDisabledKeys`: pick `PLAIN_HI[key]` when `noImage` or `ctx.preferLegacy`, else `TEMPLATES_HI[key]`. No Hindi def for that case means the English path. Resolve vars for `hi` and dispatch. On `TEMPLATE_UNUSABLE` only: metric `LangFallback{key}`, **re-resolve vars for `en`**, continue into the existing English path unchanged. Every other error behaves exactly as today (131049, 130472, 131026 and the rest).
- Small in-memory negative cache (template name, 10 minutes) so a pending Hindi template is not retried on every send.
- `sess()`: resolve language, resolve vars and `ctx.rows` titles and descriptions, `renderSession(key, vars, { ...ctx, lang })`, which picks `SESSION_HI[key] || SESSION[key]`.
- `sendBest()` logic unchanged.
- `sendSessionTo` in `worker/index.mjs` is a second copy of `sess`. Route it through `sess` so there is one chokepoint.
- `dispatch()` adds `lang` to `recordMessage`. The stored `key` stays the registry key, so `onWaStatus` handling is unchanged.

### 5. Picker and the Flow A gate

New template key `language_select` (English registry, UTILITY, 2 quick replies, flow `L`, actions `lang_en` / `lang_hi`), a LEGACY fallback `language_select_plain_v1`, a free-form twin `language_select` in SESSION (buttons), and `language_set` in SESSION and SESSION_HI.

Gate in `onCodTimer`, after eligibility, phone, opt-out and enabled checks, before the COD / non-COD split:

```
languageGate(deps, orderId, n, st, now) -> 'go' | 'wait'
  language disabled, or askMode !== 'template'            -> go
  profile.lang set                                        -> go
  allowPhones non-empty and phone not in it               -> go
  st.flowA.langAskFailed                                  -> go
  st.flowA.langAskAt set:
      now >= langAskAt + waitMinutes                      -> go
      else arm A/lang_wait at that time                   -> wait
  profile.langAskedAt inside waitMinutes (another order just asked):
      patchFlowA({ langAskAt: profile.langAskedAt }), arm lang_wait -> wait
  profile.langAskCount >= maxAsks                         -> go
  send: runOnce(orderId, 'lang-ask', () => tpl(deps, phone, 'language_select', vars, { orderId }))
      any throw        -> log, metric, go     (never block the confirmation)
      res.skipped      -> go                  (stamp nothing)
  markLangAsked, patchFlowA({ langAskAt: now }), arm A/lang_wait at now + waitMinutes -> wait
```

`wait` returns without `codSkip` and without `codConfirmAt`. Add timer step `lang_wait` to `onTimer`, it calls `onCodTimer`. Reconcile's 20 minute grace already covers a 5 minute wait, and its re-arm is the safety net if the wait timer is lost.

Result: first order from a new phone gets the picker at +3 minutes. A tap sends the confirmation at once in the chosen language. No tap sends today's English confirmation at +8 minutes. Later orders never see the picker once a language exists, and an unanswered picker is shown at most `maxAsks` times in total.

### 6. Router (`src/worker/index.mjs`, `src/ingest/whatsapp.mjs`)

- Flow `L` taps are dispatched **before** `ownsOrder`, like `P`. The handler sets the language of the TAPPING phone only, never of a phone named in a payload.
- `language.onPick(phone, action, orderId, deps)`: validate action, `setLang`. If `orderId` is a real order and `st.verifiedPhone === phone` strictly: when the confirmation is still pending (`langAskAt`, no `codConfirmAt`, no `codSkip`) run `flowA.onCodTimer(orderId)` and let the confirmation be the reply. When the confirmation already went out in the other language and the order is still open and unanswered, resend it once in the new language through the free-form twin (`runOnce(orderId, 'lang-resend:<lang>')`, the tap opened the window). Otherwise reply `language_set` in the new language. A tap is never met with silence.
- Keywords, exact match on the trimmed upper-cased text, checked after STOP / START and slash commands and before the awaiting-answer branch: `HINDI`, `हिंदी`, `हिन्दी` set `hi`. `ENGLISH`, `इंग्लिश`, `अंग्रेजी`, `अंग्रेज़ी` set `en`. `LANGUAGE`, `भाषा` send the free-form picker. Reply `language_set`.
- `onWaStatus`: a failed `language_select` is not "a customer who was not told". Set `flowA.langAskFailed`, run `onCodTimer` so the confirmation goes now, no `wa-undeliverable` tag and no owner alert from the picker itself.
- Ingest: an `L` payload whose order id is not numeric groups by phone.
- Owner command `/lang <order> hi|en` in `COMMANDS`: sets the language for that order's customer, replies to the owner, add it to `OWNER_HELP`.
- When the confirmation goes out in Hindi, soft-add order tag `wa-lang-hi` so whoever replies by hand knows.

### 7. Other flows

- B, C, variant change, /replace: no flow logic changes, they inherit the language from the send helpers. Check every list and button screen renders inside Meta's caps in Hindi.
- R and W: use the stored language when one exists. No picker for people who have not ordered, they get English.
- `delivered_review_link`: Hindi template, same Google Form unless `REVIEW_FORM_HI` is configured. `delivered_review` and `review_reminder` (Flow button) get Hindi defs in the registry but are skipped by sync until the review Flow is published, exactly like their English twins.
- `/p`, `/r`, `/w` pages: language from the token's record, soft, English on any doubt.
- Out of scope, stays English: SES email, the WhatsApp review Flow JSON, the Google Form itself, all owner messages.

### 8. Ops tooling

- `scripts/templates-sync.mjs`: include `PLAIN_HI` and `TEMPLATES_HI`. Add `--only=<comma list of keys or names>`. A Hindi template that is missing or not APPROVED is a WARN line ("English is sent meanwhile") and does not change the exit code unless `--strict`. A category mismatch on a Hindi template still fails loudly.
- `timers/digest.mjs` template health: Hindi problems on their own line, worded as a fallback in use, not an outage.
- `onTemplateStatus`: for a Hindi name say English is being sent meanwhile. `onTemplateCategory`: resolve the registry key across the Hindi registries too, and keep the URGENT rule for a Hindi `cod_confirm`, `order_confirmed`, `order_shipped`, `ndr_action` moved to MARKETING.
- `timers/subscriber-sweep.mjs` `templatesReady` must keep checking English names only.
- `scripts/dryrun-render.mjs`: `--lang hi` renders every Hindi template, session message and fragment with sample data, and writes `docs/hindi-copy-review.md` with English and Hindi side by side per key.
- Update `messages/README.md`, `RUNBOOK.md`, `DECISIONS.md`.

### 9. Rules (`messages/rules.mjs`)

```js
language: {
  enabled: false,        // false = exactly today's behaviour
  default: 'en',
  askMode: 'template',   // 'template' | 'session' | 'off'
  waitMinutes: 5,
  maxAsks: 2,
  allowPhones: [],       // non-empty = only these phones get the picker and Hindi
  hiDisabledKeys: [],    // force English for one key without touching Meta
},
```

`askMode: 'session'` is plan B if Meta rejects both pickers or classifies them MARKETING: no template picker, the free-form picker is sent once per phone right after our reply to the customer's first button tap on an order message, when no language is stored and the phone was never asked.

## Hindi copy rules

- Devanagari, formal आप register, short sentences, danda for full stops.
- Latin script only for: Hello, Thank you, Please, Sorry, Yes, No, Order, Address, Size, Confirm, Morpaankh, product names, sizes, codes, amounts, Delhivery, COD, Cash on delivery, Prepaid, STOP, START, HINDI, ENGLISH.
- Every other loanword in Devanagari: पैक, डिस्पैच, डिलीवरी, कूरियर, ट्रैकिंग, पेमेंट, ऑनलाइन, लिंक, कोड, गिफ्ट, रिफंड, पिकअप, पार्सल, रिप्लेसमेंट. Keep the Latin share low, Meta rejects mixed-language bodies.
- Same facts as the English, nothing added, nothing dropped. `order_shipped` must still not claim the parcel has moved. A body that names a button must use the Hindi button text exactly.
- UTILITY bodies carry none of: बचत, छूट, ऑफर, डिस्काउंट, गिफ्ट, मुफ़्त, फ्री. Add a test.
- Marketing footer keeps the keyword in Latin, for example `ये संदेश बंद करने के लिए STOP लिखें`.

Reference register (drafts, the owner edits them at gate G1):

`language_select_v1` (language `en`):
```
Hello {{customer_name}}, thank you for your order {{order_number}}. It is safely with us.

Please choose the language for your order updates.
कृपया अपने Order updates के लिए भाषा चुनें।
```
Buttons: `English`, `हिंदी`. `language_select_plain_v1` is the same without the Hindi line, buttons `English`, `Hindi`.

`cod_confirm_hi_v1`:
```
Hello {{customer_name}}, आपका Order {{order_number}} हमें मिल गया है और पैक होने के लिए तैयार है।

{{item_line}}

Cash on delivery: {{cod_total}}
ऑनलाइन पेमेंट करने पर: {{prepaid_total}}

Prepaid Order सबसे पहले पैक और डिस्पैच किए जाते हैं। नीचे एक विकल्प चुनें, आगे का काम हम संभाल लेंगे।

Size या रंग बदलना है? नीचे बदलें या रद्द करें दबाएँ, हम तुरंत मदद करेंगे।
```
Buttons: `ऑनलाइन पेमेंट करें`, `COD Confirm करें`, `बदलें या रद्द करें`.

## Templates this adds at Meta (nothing existing changes)

English, new: `language_select_v1`, `language_select_plain_v1` (UTILITY).

Hindi, language `hi`, same category, header and buttons as the English twin:

| Key | Name | Category |
|---|---|---|
| cod_confirm | cod_confirm_hi_v1 | UTILITY |
| cod_reminder | cod_reminder_hi_v1 | UTILITY |
| prepaid_confirmed | prepaid_confirmed_hi_v1 | UTILITY |
| prepaid_refund | prepaid_refund_hi_v1 | UTILITY |
| order_confirmed | order_confirmed_hi_v1 | UTILITY |
| order_shipped | order_shipped_hi_v1 | UTILITY |
| out_for_delivery | out_for_delivery_hi_v1 | UTILITY |
| delivered_review_link | delivered_review_link_hi_v1 | UTILITY |
| ndr_action | ndr_action_hi_v1 | UTILITY |
| rto_reason | rto_reason_hi_v1 | UTILITY |
| replacement_raised | replacement_raised_hi_v1 | UTILITY |
| replacement_shipped | replacement_shipped_hi_v1 | UTILITY |
| prepaid_offer | prepaid_offer_hi_v1 | MARKETING |
| cart_recovery | cart_recovery_hi_v1 | MARKETING |
| cart_final | cart_final_hi_v1 | MARKETING |
| subscriber_offer | subscriber_offer_hi_v1 | MARKETING |

Structural twins in `PLAIN_HI` (no image header, or no prepaid price): `order_confirmed_plain_hi_v1`, `cod_confirm_noprice_hi_v1`, `cod_reminder_noprice_hi_v1`, `cart_recovery_plain_hi_v1`, `cart_final_plain_hi_v1`, `subscriber_offer_plain_hi_v1`.

In the registry but not submitted until the review Flow is published: `delivered_review_hi_v1`, `review_reminder_hi_v1`.

## 10. Tests that must exist

1. Golden: language unset or `en` renders every template and session message byte-identical to the pre-change snapshot.
2. Parity: every customer key has Hindi, with matching category, header, placeholder set, buttons and actions. Every Meta shape rule runs over the Hindi registries. No emoji, no dash, no offer words in Hindi UTILITY.
3. Fallback: Hindi template unusable gives the English template with ENGLISH fragments. Hindi unusable and English unusable reaches LEGACY as today. A non-template error is not swallowed.
4. Gate: first order asks and waits. Tap `hi` sends the Hindi confirmation once and the later `lang_wait` and `cod` timers send nothing. No tap sends English at the deadline. A second order with a stored language never asks. `maxAsks` respected. Two orders minutes apart ask once. Picker skipped in dry run stamps nothing. Picker throw still confirms. `enabled: false` never asks.
5. Router: `L` tap sets only the tapping phone. An `L` tap carrying someone else's order id sets the tapper's language and sends nothing about that order. Late tap after an English confirmation resends once in Hindi. Double tap is harmless and always answered. Keywords switch both ways. `HINDI` inside a longer sentence does nothing. Opted-out phone can still pick.
6. Session: `vc_pick_option` and `vc_confirm` route correctly in Hindi (ids, not titles). `rto_reason_session` rows carry Hindi titles and unchanged actions. Every Hindi button, row and cta is inside its cap after rendering with long sample data.
7. Status: failed `language_select` releases the confirmation and raises no order alert.
8. `npm test`, `npm run typecheck`, `npm run synth:check` all green.

## Rollout gates (stop and report at each)

- **G0** Code complete with `enabled: false`. All tests green. Nothing submitted, nothing deployed.
- **G1** Produce `docs/hindi-copy-review.md`. STOP. The owner reads and edits the Hindi.
- **G2** Owner runs the pilot: `templates-sync --live --only=language_select,language_select_plain,cod_confirm_hi,order_shipped_hi`. Wait for Meta. Hindi rejected for language: move to full Devanagari and bump to `_hi_v2`. Picker classified MARKETING or both rejected: `askMode: 'session'`.
- **G3** Owner submits the rest.
- **G4** `enabled: true`, `allowPhones` = the owner's phones. Live check on a real order: picker, Hindi confirm, pay link, reminder, shipped, out for delivery, NDR buttons, RTO list, review ask, cart recovery, STOP, `ENGLISH` keyword switch.
- **G5** `allowPhones: []`.
- **Rollback** at any point: `enabled: false`. Stored choices stay and apply again when it is switched back on.

## Report back

Files changed, tests added, anything in the inventory this design did not cover and how you handled it, every deviation from this design with the reason, and the exact commands for G2 and G3.
