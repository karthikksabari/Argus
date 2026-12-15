# Argus

**See the whole deal.** Argus discovers gadget models, confirms a variant, and compares evidence-backed prices across Amazon India, Flipkart, Croma and Reliance Digital.

## Run locally

Requires Node.js 22.9 or later. The project has no npm dependencies. Set `TINYFISH_API_KEY` in `.env`, then start Argus:

```sh
npm start
```

Open [http://127.0.0.1:4173](http://127.0.0.1:4173). The server binds to localhost because it uses the local API key and has no public-user authentication. `.env` is excluded from source control.

The header initially says **API key configured** when a key is present. It only says **TinyFish verified** after a successful TinySearch request. Argus does not make a separate paid health-check call. Authentication and provider failures update the connection status.

## Product search

Search with a model, alias, or natural configuration, such as `s25fe`, `iPhone 16 Pro Max black`, or `MacBook Air M4 16GB 512GB`. Suggestions come from live TinySearch results. Select a product page to read its published RAM, storage, and colour information with TinyFetch. Only options found in that page are suggested; manual entry remains available when the page does not publish clear options.

RAM is optional, storage is required, and **Any colour** is explicit. When Any colour is selected, Argus records the actual retailer colour and does not treat different colour labels as an exact match. A named colour must match the retailer’s displayed label.

## Compare and review

- A confirmed search checks the four required retailers independently. Each retailer has its own progress and result. Transient, authentication, wallet, rate-limit, access, timeout, mismatch and stock states have separate labels.
- If TinySearch finds a direct product page, TinyFetch reads its content and uses configuration evidence to avoid unnecessary browser runs for clearly unsupported combinations. TinyAgent is used for live variant, price, stock and visible-offer verification that needs browser interaction.
- Two retailer tasks run at once. SSE progress is streamed to the page. Agent runs have a 300-second provider limit and a 390-second client stream budget. If a stream drops, Argus checks the known run ID before deciding its status. It does not automatically start another paid run when the first run may still be active. A user can retry an eligible retailer from its result card.
- Verified prices require a direct URL on that retailer’s domain, exact model/specification evidence, a new condition, an unconditional listed price and quoted page evidence. An exact colour is enforced unless Any colour was selected. When the price is verified but an offer panel is not, the price remains visible and the offer terms are marked unverified.
- The comparison table and exports include the retailer title, explicitly confirmed matched variant, match confidence, listed price, MRP discount, effective price and its calculation basis, seller type, availability, delivery, retrieval time, source and status reason. Price ranges, pre-orders and accessory bundles are labelled and excluded from in-stock deal ranking. Exact in-stock marketplace seller alternatives are shown with their own evidence.
- Optional delivery pincode and budget are inside the product configurator. A pincode is sent only to check public delivery availability.
- Refresh bypasses the short server cache and preserves the previous verified result while a new check runs. Recent comparisons and lightweight discovery reads are cached briefly to limit duplicate work.

Retailer pages, stock, seller, delivery and offer panels may change or block public reading. A timeout or access restriction does not mean the product is unavailable. Argus never signs in, adds items to carts, applies offers, purchases, or bypasses a CAPTCHA.

## Cards and pricing

Add issuer, credit/debit, and optional card product under **Your cards**. The list is searchable and accepts a custom issuer. Card data is held only in this browser session and is never sent to TinyFish or retailer sites. Argus does not request card numbers, CVV, expiry dates, PINs or OTPs.

Argus normalizes common issuer names and keeps co-branded products distinct. It applies at most the single largest verified eligible instant discount. The calculation adds mandatory fees and subtracts that discount. Cashback, EMI, exchange and conditional headline amounts stay separate. Adding or removing a card recalculates locally without another retailer check.

## History, storage and alerts

- Price history stores fresh verified listed-price observations in `sessionStorage` under the compatible `dealtrace.history` key. It records the product/variant, retailer, price, source and IST time, and does not add another point when a cached result is shown or the page re-renders. The chart includes nearest-point pointer and touch tooltips, retailer visibility controls and an accessible observations table.
- Storage comparison checks another size and reports both observed prices, the difference and cost per extra GB when the retailer, model, RAM, colour and availability are comparable. Negative price differences are retained.
- A user-initiated **Watch this price** action creates a TinyMonitor for a verified in-stock listing. The schedule checks at 9 a.m. and 6 p.m. IST. The page shows the returned monitor ID and status, and can refresh status from TinyFish. TinyFish currently lists $0.005 per completed check, including the baseline (about $0.30 for two daily checks over 30 days, plus the baseline); failed checks are free. Enable email notifications in TinyFish monitor settings if email alerts are wanted.
- CSV and JSON exports use timestamped Argus filenames and include the confirmed variant, price, offer, seller options, confidence, source, effective-price basis and failure diagnostics. CSV fields are escaped and formula-prefixed text is protected.

## TinyFish integration notes

Argus uses:

1. TinySearch (`X-API-Key`, `location=IN`) for product and retailer result discovery.
2. TinyFetch Markdown reads for product-page evidence and published configuration choices.
3. TinyAgent SSE runs for retailer interaction and offer panels that cannot be verified from the fetched page alone.
4. Deterministic local matching, bank eligibility and price arithmetic.

TinyAgent’s documented SSE lifecycle includes `STARTED`, `PROGRESS`, `HEARTBEAT`, `STREAMING_URL` and `COMPLETE`. The integration handles multi-line SSE data, uses the documented schema subset, omits the beta-only `max_steps` option unless `TINYFISH_USE_STEP_LIMIT=1`, and does not send the unsupported India proxy country code. If a stream ends after providing a run ID, Argus reads `GET /v1/runs/{id}`. It cancels a run only when the user actually abandons the request.

To use the beta step cap, only if enabled for your account, set:

```sh
TINYFISH_USE_STEP_LIMIT=1
```

The browser agent is the metered stage and can take several minutes across four retailers. Keep an eye on TinyFish wallet and plan limits. Search, Fetch and Monitor allowances depend on the TinyFish account and current plan.

## Tests

```sh
npm test
```

Automated tests use controlled provider responses. They cover query understanding, variant evidence, exact model/colour matching, explicit matched-variant output, confidence and discount calculations, pre-orders, ranges, bundles, seller options, card eligibility, SSE recovery, one-retailer retry, exports, and four auditable retailer results for both a phone and a laptop. Tests do not make live TinyFish calls.

## Limitations

- Manufacturer and retailer pages vary in how they publish their configuration and offer information. When page text is ambiguous, Argus falls back to manual entry and/or asks TinyAgent to verify the visible page.
- Availability and delivery can be location-specific. Enter a pincode for a public delivery check.
- Cards and observed price history are scoped to the current browser tab session.
- TinyAgent may be blocked by access controls or a CAPTCHA. Argus reports that condition and does not attempt to bypass it.
- TinyMonitor notifications require email to be enabled in TinyFish settings.
