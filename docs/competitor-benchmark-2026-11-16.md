# Competitor UX benchmark, 16 November 2026

Task 2 from the owner's brief. Six sites, four pages each (home, a kurta or suit collection,
a product page, the cart), compared with morpaankh.in captured the same way. Reviews are out of
scope and are not covered anywhere below.

## How this was gathered

REA drove a throwaway Microsoft Edge profile at phone width (390 x 844, en-IN). It loaded each
page, pressed End to trigger lazy sections, and captured the accessibility tree, which lists
every section in page order. On Shopify stores it read one product from the collection's own
JSON and added it to the cart, so the cart was seen with an item in it. The evidence bundle is
at `scratchpad/bench/rea-bundle` for this session only.

Coverage limits:

- **Kalki Fashion** sends automated browsers to google.com. That is bot protection, so it was
  not worked around. Only the homepage was read, from HTML fetched before the block showed up.
  Its collection, product page and cart were not reviewed.
- **Koskii** cart not reviewed: its product JSON returned 404, so nothing could be added.
- **House of Indya** cart seen empty only (adding needs a size click), and the test browser
  was shown its international view (prices in USD).
- "Position" below is the share of the page's sections above it, from the accessibility tree.
  The browser was desktop Edge at phone width, so sites that switch layout by device may differ.

## Comparison

| Section | Where it sits | Why it builds trust or helps conversion | Seen on | Morpaankh today |
| --- | --- | --- | --- | --- |
| Promise bar | Top of every page, above the header | The first fact a shopper reads. COD and shipping facts settle doubt before browsing starts | Suta (COD available, free shipping over ₹1,999), Kalki (free shipping, easy returns), Libas and Aachho (sale countdowns), House of Indya (sale) | Welcome offer bar plus a scrolling promise bar. The promise bar is hidden from screen readers (both copies are `aria-hidden`) |
| Hero carousel | Under the header | Sets the season and the price tier | All six | Yes |
| Category tiles | Straight after the hero | Fastest route to the right shelf | Libas, Koskii, Aachho, House of Indya | Yes |
| Shop by occasion | Upper half of the home page | Shoppers in India shop for an event first (haldi, mehendi, wedding, office) | Libas (haldi, mehendi, cocktail, wedding), Koskii (wedding wardrobe), House of Indya (wedding edit), Kalki (wedding) | No. Products already carry an occasion value in their details |
| Delivery date on the product page | Directly under Add to bag | Answers "when will it arrive" at the moment of decision | Libas (a dated "delivery by" for a pincode, express free on prepaid), House of Indya (estimated date range), Koskii (pincode check), Suta ("ships within 10 days" on pre-order) | "In stock, ships in 1 to 2 days". No arrival date. The pincode checker was switched off earlier at the owner's request |
| Delivery time on collection cards | On each product card | Lets a shopper with a date in mind filter early | House of Indya ("10 days delivery" per card, a "ready to ship, 3 day delivery" filter) | No |
| Trust badges at the price | Right under price and size | Removes the three standard fears (shipping cost, returns, COD) where the price is read | Koskii (free shipping threshold, 7-day returns, COD limit), Aachho (free shipping on prepaid and COD), Suta (lower on the page) | Yes: secure payment, free prepaid delivery, COD, 7-day replacement. At parity |
| Size guide | Beside the size buttons | Fewer wrong-size orders and returns | All five reviewed. Aachho adds a garment-size table on the page; Koskii lists top, bottom and dupatta lengths; House of Indya adds "how to measure" and made to measure; Kalki offers custom fitting | Size guide dialog. No per-product garment lengths and no model reference |
| Fabric and care | Product page, details accordion | Shows what the piece is made of and how to keep it | All | Yes: fabric, fit, neckline, wash care, occasion, origin. At parity |
| Returns on the product page | Product page accordion | Clear rules lower the risk of trying a new brand | Koskii (the whole process: raise within 7 days, pickup in 2 to 5 days, refund in 3 to 5 days, COD refund route), Libas and Suta (tab or link) | Yes, honest and clear rules. The steps (who to message, what happens next) are not spelled out |
| Seller details | Product page accordion, or footer | Shows a real, accountable business behind the page | Koskii (address, support line, grievance officer, marketed by, origin), Suta (manufacturing information), House of Indya (head office, return address, care line, in the footer) | Origin on the product page. Address and GSTIN in the footer. No "marketed by" or grievance contact |
| Payment methods | Footer, sometimes the cart | Familiar marks signal a safe checkout | Koskii (12 payment marks), House of Indya (payment image and "easy and secure shopping"), Kalki ("safe and secure payment") | Text only ("UPI, cards and netbanking", "Secure checkout") |
| Brand story | Home page end, footer, product page tab | Explains who makes the clothes and why to trust them | Suta (footer about with weaver count, a "Story" tab per product, an Artisanal menu), House of Indya and Aachho (long home copy), Kalki | Studio note with "Our story", the "checked end to end" block on every product, footer story. At parity |
| Press or "featured in" | Home page, lower half | Borrowed credibility | Suta only (Kalki links a press page) | None. Not recommended without real coverage to show |
| Physical stores | Home page or product page | A shop you can walk into reads as legitimate | Libas, Koskii, Suta, Kalki | Not applicable |
| WhatsApp help | Floating button or product page | A person to ask before paying | Suta, House of Indya (floating), Kalki, Koskii | Yes: product page, cart and footer |
| Cart savings and prepaid nudge | Cart, above checkout | Shows the saving and why to pay online | Aachho (you save, prepaid saving, coupons, EMI), Libas (reward points) | Yes, and the strongest of the set: offers, the prepaid and COD difference, four assurances, WhatsApp |

## Best site: Koskii

Koskii puts the answers where the doubt happens. On the product page the badges sit directly
under the price (free shipping threshold, 7-day returns, the COD limit stated in rupees), the
size chart sits beside the sizes, a pincode check sits under the buttons, and the accordion
holds the full return process and who is behind the business (address, support line,
grievance officer). The footer repeats the payment marks. Nothing is left for the shopper to
go and look up.

What not to take from it: every product is 40 to 50% off a printed MRP, which is the kind of
pricing Morpaankh decided against in July. Aachho and Libas run sale countdown timers; those
were rejected as false urgency.

Runners-up: Libas for the dated delivery promise, Aachho for garment measurements on the
page, Suta for brand story.

## What we are missing, ranked by trust impact

Each one is built as a reusable theme section or block, mobile first, and shows nothing when
its data is missing, so no figure is ever invented.

1. **Arrival date range on the product page and in the cart.** The single biggest gap: three
   of five sites answer "when will it arrive" under the buy button, and we say only "ships in 1
   to 2 days". Since the pincode checker was turned off, this version needs no pincode box:
   "Order today, usually arrives 20 to 24 Nov", built from our dispatch time plus real transit
   times measured on our own delivered orders. Needs: the owner's approval of the ranges once
   measured.
2. **Specific assurance band under the home hero.** Our home page states its promises softly
   and far down ("Heritage, Honest, All India, Tracked"). Move the hard facts up, reusing the
   product page badges: free delivery on prepaid, COD available, 7-day replacement for damaged
   or wrong pieces, secure UPI and card checkout, dispatch in 1 to 2 days. Same fix makes the
   promise bar readable to screen readers.
3. **Size and fit with real garment measurements.** Per product: kurta length, bottom length,
   dupatta length, and the model's height and size worn. Wrong size is the most common
   apparel return, and the generic guide cannot answer "how long is this kurta". Needs: the
   measurements per product from the owner.
4. **Who you are buying from.** A short product page panel: marketed by, address, support
   hours and channel, grievance officer. It reads as accountability, and the Consumer
   Protection (E-Commerce) Rules 2020 ask online sellers to show a grievance officer's name
   and contact (worth confirming with the CA). Needs: the grievance officer's name and the
   exact "marketed by" wording.
5. **Payment methods row.** Under the cart's checkout button and in the footer, only the
   methods checkout really accepts (UPI, cards, netbanking, COD). Needs: the owner to confirm
   the list.
6. **How a replacement works, in three steps.** Our rules are clear; the process is not. A
   three-step strip on the product page and the returns page: message us on WhatsApp within
   7 days with a photo, we arrange the pickup or tell you where to send it, the replacement
   ships. Needs: the owner to confirm each step matches what really happens.
7. **Shop by occasion.** Tiles for festive, wedding, haldi and everyday, fed by the occasion
   values products already have. Helps conversion more than trust, hence last. Needs: new
   collections in Shopify, an owner-approved store change.

## Also seen on our own pages

- The promise bar is invisible to screen readers: both copies of the scrolling text are
  `aria-hidden`. Fixed by item 2, or on its own as a two-line change.
- The cart's product row is headed "Featured collection", the theme's default title.
- Morani shows Rs. 3,799 struck against Rs. 2,199 (42% off), and two home cards show 38% and
  44%. The July pricing note capped honest offers at 33%. Worth a look; nothing was changed.

## Build rules (from the brief)

After approval, one section at a time: a check or visual test written first, mobile-first
layout, and a Lighthouse run before and after on the home page, a product page and the cart,
with the build rejected if performance drops.
