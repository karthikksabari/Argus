import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { parseINR, offerDiscount, quote, storageDelta } from './public/pricing.mjs';
import { normalizeListing, parseInput, retailers } from './compare.mjs';
import { discoverProducts, discoverVariants, listingSchema, normalizeListing as normalize, parseInput as parse } from './compare.mjs';
import { candidateProduct, extractVariants, hasVariantEvidence, understandQuery } from './product.mjs';
import { TinyFishError, readEvents, tinyFish } from './tinyfish.mjs';
import { appServer } from './server.mjs';
import { buildCSV, buildExportRows, buildJSON, exportFilename } from './public/export.mjs';
import { recordObservation, nearestChartPoint } from './public/history.mjs';

const request = { model: 'Acme Phone X', ram: 8, storage: 256, colour: 'Black', pincode: '' };
const raw = {
  url: 'https://www.amazon.in/dp/test-listing', title: 'Acme Phone X (Black, 8GB RAM, 256GB)', matchedModel: 'Acme Phone X',
  colour: 'Black', ram: 8, storage: 256, condition: 'new', status: 'ok', listedPrice: 50000, mrp: 60000,
  fee: 99, evidence: 'Listed price ₹50,000, in stock', offers: []
};
const instant = { type: 'instant', bank: 'Example Bank', cardType: 'credit card', amount: null, percent: 10, cap: 3000,
  minimum: 40000, conditionsClear: true, terms: '10% off up to ₹3,000 when spending ₹40,000', evidence: '10% off up to ₹3,000' };
const card = { bank: 'Example', type: 'Credit' };

test('parses INR and rejects ambiguous prices', () => {
  assert.equal(parseINR('₹1,09,999.50'), 109999.5);
  assert.equal(parseINR('₹77,299'), 77299);
  assert.equal(parseINR('₹45,000–50,000'), null);
  assert.equal(parseINR('4,5,000'), null);
  assert.equal(parseINR(null), null);
});
test('applies the largest eligible instant offer with caps, minimums and card validation', () => {
  assert.deepEqual(offerDiscount(instant, card, 50000), { amount: 3000 });
  assert.equal(offerDiscount(instant, { bank: 'Other', type: 'Credit' }, 50000).amount, undefined);
  assert.equal(offerDiscount(instant, card, 39999).amount, undefined);
  assert.equal(offerDiscount({ ...instant, conditionsClear: false }, card, 50000).amount, undefined);
  assert.equal(offerDiscount({ ...instant, validUntil: '2025-12-01' }, card, 50000, '2025-12-02').amount, undefined);
  const result = { status: 'ok', listedPrice: 50000, fee: 99, offers: [
    instant, { ...instant, percent: 2 }, { ...instant, type: 'cashback', cap: null, amount: 9000 }
  ] };
  assert.equal(quote(result, [card]).effective, 47099);
  assert.equal(quote(result, []).effective, 50099);
  assert.equal(quote(result, [card]).basis.instantDiscount, 3000);
  assert.match(quote(result, [card]).basis.assumptions.join(' '), /Cashback, EMI, exchange/);
});
test('rejects non-matching or unsupported evidence and normalizes a verified result', () => {
  const amazon = retailers[0];
  const verified = normalizeListing(raw, request, amazon);
  assert.equal(verified.listedPrice, 50000);
  assert.equal(verified.discountPct, 16.67);
  assert.equal(verified.matchConfidence, 100);
  assert.equal(verified.matchConfidencePassed, true);
  assert.deepEqual(verified.matchedVariant, { model: 'Acme Phone X', ram: 8, storage: 256, colour: 'Black', condition: 'new' });
  const ramUnspecified = normalizeListing({ ...raw, ram: null }, { ...request, ram: null }, amazon);
  assert.equal(ramUnspecified.matchedVariant.ram, null);
  assert.equal(normalizeListing({ ...raw, storage: 128 }, request, amazon).status, 'no_match');
  assert.equal(normalizeListing({ ...raw, url: 'https://amazon.in.example.test/dp/test' }, request, amazon).status, 'unverified');
  assert.equal(normalizeListing({ ...raw, evidence: '' }, request, amazon).status, 'unverified');
  assert.equal(normalizeListing({ ...raw, status: 'discontinued' }, request, amazon).listedPrice, null);
  assert.throws(() => parseInput({ ...request, pincode: '12' }), /pincode/);
});
test('flags pre-orders, price ranges and bundles without treating them as comparable deals', () => {
  const amazon = retailers[0];
  const preorder = normalizeListing({ ...raw, status: 'pre_order', availability: 'Ships on launch day' }, request, amazon);
  assert.equal(preorder.status, 'pre_order');
  assert.equal(preorder.listedPrice, 50000);
  assert.equal(quote(preorder, []), null);
  const range = normalizeListing({ ...raw, status: 'price_range', listedPrice: null, priceRange: '₹45,000–50,000' }, request, amazon);
  assert.equal(range.listedPrice, null);
  assert.equal(range.priceRange, '₹45,000–50,000');
  const bundle = normalizeListing({ ...raw, bundleIncluded: true, bundleContents: 'case and charger' }, request, amazon);
  assert.equal(bundle.status, 'bundle');
  assert.equal(bundle.listedPrice, 50000);
  assert.equal(quote(bundle, []), null);
});
test('keeps only independently evidenced exact in-stock seller options', () => {
  const amazon = retailers[0];
  const result = normalizeListing({ ...raw, sellerOptions: [
    { matchedModel: request.model, ram: 8, storage: 256, colour: 'Black', condition: 'new', availability: 'in_stock', seller: 'Seller B', listedPrice: 48000, url: raw.url, evidence: 'Seller B price ₹48,000 in stock' },
    { matchedModel: request.model, ram: 8, storage: 128, colour: 'Black', condition: 'new', availability: 'in_stock', seller: 'Wrong variant', listedPrice: 40000, url: raw.url, evidence: '128 GB listing' },
    { matchedModel: request.model, ram: 8, storage: 256, colour: 'Black', condition: 'used', availability: 'in_stock', seller: 'Used', listedPrice: 30000, url: raw.url, evidence: 'Used listing' }
  ] }, request, amazon);
  assert.deepEqual(result.sellerOptions.map(option => option.seller), ['Seller B']);
});
test('storage delta requires the same retailer and matching specs', () => {
  const original = normalizeListing(raw, request, retailers[0]);
  const upgrade = normalizeListing({ ...raw, storage: 512, listedPrice: 55000 }, { ...request, storage: 512 }, retailers[0]);
  assert.deepEqual(storageDelta(original, upgrade, []), { extraGB: 256, listedDifference: 5000, perGB: 19.53, effectiveDifference: 5000, effectivePerGB: 19.53 });
  assert.equal(storageDelta(original, { ...upgrade, retailer: 'croma' }, []), null);
});
test('reads TinyFish SSE including split JSON lines and both completion shapes', async () => {
  const body = [Buffer.from('data: {"type":"STAR'), Buffer.from('TED","run_id":"42"}\r\n\r\ndata: {"type":"COMPLETE","resultJson":{}}')];
  const events = [];
  for await (const event of readEvents(body)) events.push(event);
  assert.deepEqual(events.map(event => event.type), ['STARTED', 'COMPLETE']);
});
test('understands common aliases, natural specifications and missing phone RAM', () => {
  assert.equal(understandQuery('Samsung S25 FE').model, 'Samsung Galaxy S25 FE');
  assert.equal(understandQuery('s25fe').model, 'Samsung Galaxy s25 fe');
  assert.deepEqual(understandQuery('iPhone 16 pro max black'), {
    query: 'Apple iPhone 16 pro max black', model: 'Apple iPhone 16 pro max', ram: null, storage: null, colour: 'black'
  });
  assert.deepEqual(understandQuery('MacBook Air M4 15 inch 16GB 256GB'), {
    query: 'Apple MacBook Air M4 15 inch 16GB 256GB', model: 'Apple MacBook Air M4', ram: 16, storage: 256, colour: null
  });
  assert.equal(understandQuery('Samsung S25 1TB').storage, 1024);
  assert.equal(parse({ model: 'Apple iPhone 16', storage: 128, ram: '', colour: 'Any colour' }).ram, null);
  assert.throws(() => parse({ model: 'iPhone', storage: 128, colour: 'Any colour' }), /generation/);
});
test('discovers products from actual search results and reads only page-backed configurations', async () => {
  const api = {
    async search(query) {
      assert.match(query, /Apple iPhone/);
      return [
        { title: 'Apple iPhone 16 128GB Black', url: 'https://www.apple.com/in/iphone-16/' },
        { title: 'Apple iPhone 16 128GB Black', url: 'https://www.apple.com/in/iphone-16/' },
        { title: 'iPhone 16 price', url: 'http://not-secure.example/phone' }
      ];
    },
    async page(url) {
      assert.equal(url, 'https://www.apple.com/in/iphone-16/');
      return { title: 'iPhone 16', url, content: '## Colours\nCloud White\nMidnight\n## Storage\n128 GB\n256 GB\n## Memory\n8 GB RAM\n' };
    }
  };
  const result = await discoverProducts(api, 'iphone 16');
  assert.equal(result.intent.model, 'Apple iPhone 16');
  assert.equal(result.products.length, 1);
  assert.equal(result.products[0].model, 'Apple iPhone 16');
  const response = await discoverVariants(api, { url: result.products[0].url });
  assert.deepEqual(response.variants.storageValues, [128, 256]);
  assert.deepEqual(response.variants.ramValues, [8]);
  assert.ok(response.variants.colours.includes('Cloud White'));
  assert.equal(hasVariantEvidence(response.variants, { ram: 8, storage: 512 }), true);
  const matrix = extractVariants({ content: '8GB RAM + 128GB storage\n8GB RAM + 256GB storage\n16GB RAM + 512GB storage' });
  assert.equal(hasVariantEvidence(matrix, { ram: 8, storage: 256 }), true);
  assert.equal(hasVariantEvidence(matrix, { ram: 16, storage: 256 }), false);
  assert.equal(candidateProduct('Samsung Galaxy S25 FE 256GB Black', 'https://samsung.com/s25').model, 'Samsung Galaxy S25 FE');
});
test('variant extraction does not mistake unrelated capacity numbers for storage options', () => {
  const variants = extractVariants({ content: 'Battery\n10 GB\n## Storage\n128 GB\n256 GB\n## Memory\n8 GB RAM\n' });
  assert.deepEqual(variants.storageValues, [128, 256]);
  assert.deepEqual(variants.ramValues, [8]);
});
test('discovery keeps the exact requested model, suppresses used/editorial pages and ranks Indian retailers first', async () => {
  const result = await discoverProducts({ async search() {
    return [
      { title: 'Refurbished Apple iPhone 16 Pro Max Black 256GB', url: 'https://www.amazon.com/refurbished-iphone' },
      { title: 'Apple iPhone 16 Pro Black 256GB', url: 'https://www.amazon.in/iphone-16-pro' },
      { title: 'Apple iPhone 16 Pro Max Unboxing', url: 'https://www.youtube.com/watch?v=test' },
      { title: 'Apple iPhone 16 Pro Max Black Titanium 256GB', url: 'https://www.croma.com/apple-iphone-16-pro-max/p/12345' },
      { title: 'Apple iPhone 16 Pro Max Black Titanium 256GB', snippet: 'Refurbished Good condition listing', url: 'https://www.bestbuy.com/iphone-16-pro-max' }
    ];
  } }, 'iPhone 16 Pro Max black');
  assert.equal(result.products.length, 1);
  assert.equal(result.products[0].model, 'Apple iPhone 16 Pro Max');
  assert.match(result.products[0].url, /croma\.com/);
});
test('normalizes models strictly and keeps marketing colours distinct unless Any colour is explicit', () => {
  const request = parse({ model: 'Samsung S25', ram: '', storage: 256, colour: 'Cloud White' });
  const verified = {
    ...raw, title: 'Samsung Galaxy S25 256GB Cloud White', matchedModel: 'Samsung Galaxy S25',
    colour: 'Cloud White', ram: null, storage: 256, url: 'https://www.amazon.in/dp/s25', evidence: 'New item · ₹50,000 · In stock'
  };
  assert.equal(normalize(verified, request, retailers[0]).status, 'ok');
  assert.equal(normalize({ ...verified, colour: 'White' }, request, retailers[0]).status, 'no_match');
  const any = parse({ model: 'Samsung S25', storage: 256, colour: 'Any colour' });
  const result = normalize(verified, any, retailers[0]);
  assert.equal(result.status, 'ok');
  assert.equal(result.colourVariant, 'Cloud White');
  assert.equal(normalize({ ...verified, matchedModel: 'Samsung Galaxy S25 Ultra' }, request, retailers[0]).status, 'no_match');
  assert.equal(normalize({ ...verified, matchedModel: 'Samsung Galaxy S25 FE' }, request, retailers[0]).status, 'no_match');
});
test('reads TinyFish SSE event frames, structured failures and malformed data safely', async () => {
  const body = [Buffer.from(': heartbeat\r\nevent: STARTED\r\ndata: {"type":"STARTED",\r\ndata: "run_id":"fixture"}\r\n\r\n'), Buffer.from('event: COMPLETE\r\ndata: {"type":"COMPLETE","status":"COMPLETED","result":{}}\r\n\r\n')];
  const events = [];
  for await (const event of readEvents(body)) events.push(event);
  assert.equal(events[0].run_id, 'fixture');
  assert.equal(events[1].status, 'COMPLETED');
  await assert.rejects(async () => { for await (const _event of readEvents([Buffer.from('data: {bad json}\n\n')])) {} }, TinyFishError);
});
test('builds a documented bounded SSE request without the unsupported India proxy or step beta by default', async () => {
  const originalFetch = globalThis.fetch;
  let captured;
  globalThis.fetch = async (url, options) => {
    captured = { url: String(url), options, payload: JSON.parse(options.body) };
    return new Response('data: {"type":"STARTED","run_id":"fixture-run"}\n\ndata: {"type":"COMPLETE","status":"COMPLETED","result":{"status":"ok"}}\n\n', {
      status: 200, headers: { 'Content-Type': 'text/event-stream' }
    });
  };
  try {
    const client = tinyFish('fixture-key');
    const response = await client.agent('https://www.amazon.in/s?k=phone', 'extract a listed price', listingSchema, undefined, () => {});
    assert.equal(response.runId, 'fixture-run');
    assert.equal(captured.url, 'https://agent.tinyfish.ai/v1/automation/run-sse');
    assert.equal(captured.options.headers['X-API-Key'], 'fixture-key');
    assert.equal(captured.payload.agent_config.max_duration_seconds, 300);
    assert.equal(captured.payload.browser_profile, 'lite');
    assert.equal(Object.hasOwn(captured.payload, 'proxy_config'), false);
    assert.equal(Object.hasOwn(captured.payload.agent_config, 'max_steps'), process.env.TINYFISH_USE_STEP_LIMIT === '1');
  } finally { globalThis.fetch = originalFetch; }
});
test('does not cancel or retry an active paid run when its stream ends early', async () => {
  const originalFetch = globalThis.fetch; const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push(String(url));
    if (String(url).endsWith('/automation/run-sse')) return new Response('data: {"type":"STARTED","run_id":"still-running"}\n\n', { status: 200 });
    if (String(url).endsWith('/runs/still-running')) return Response.json({ status: 'RUNNING', result: null });
    throw new Error('Unexpected API call');
  };
  try {
    await assert.rejects(tinyFish('fixture-key').agent('https://www.amazon.in/', 'goal', listingSchema, undefined, () => {}), error => error.category === 'execution_unknown');
    assert.equal(calls.length, 2);
    assert.equal(calls.some(url => url.endsWith('/cancel')), false);
  } finally { globalThis.fetch = originalFetch; }
});
test('co-branded card offers require the named product and quote the largest eligible discount', () => {
  const offer = { ...instant, bank: 'Axis Bank', cardProduct: 'Flipkart Axis', cardType: 'Credit Card', evidence: '10% off with Flipkart Axis', terms: '10% instant discount' };
  assert.equal(offerDiscount(offer, { bank: 'Axis Bank', type: 'Credit' }, 50000).amount, undefined);
  assert.equal(offerDiscount(offer, { bank: 'Axis', product: 'Flipkart Axis', type: 'Credit' }, 50000).amount, 3000);
  const sbi = { ...offer, bank: 'State Bank of India', cardProduct: null };
  assert.equal(offerDiscount(sbi, { bank: 'SBI', type: 'Credit' }, 50000).amount, 3000);
  assert.equal(offerDiscount({ ...offer, type: 'emi' }, { bank: 'Axis Bank', product: 'Flipkart Axis', type: 'Credit' }, 50000).amount, undefined);
});
test('keeps CSV safe and JSON complete, including failure and product evidence fields', () => {
  const lane = { rows: new Map([['amazon', { ...raw, title: '=HYPERLINK("x")', status: 'ok', priceVerified: true, request }]]) };
  const rows = buildExportRows([lane], []);
  const csv = buildCSV(rows); const json = buildJSON(rows);
  assert.match(csv, /'=HYPERLINK/);
  assert.match(csv, /effectivePrice/);
  assert.equal(JSON.parse(json)[0].request.model, request.model);
  assert.equal(exportFilename('csv', new Date('2026-12-14T10:00:00.000Z')), 'argus-2026-12-14T10-00-00-000Z.csv');
});
test('records fresh observations once with the source and captured timestamp', () => {
  const observed = { ...raw, retailer: 'amazon', status: 'ok', priceVerified: true, retrievedAt: '2026-12-14T09:00:00.000Z', request };
  const history = recordObservation([], observed);
  assert.equal(history.length, 1);
  assert.equal(history[0].source, raw.url);
  assert.deepEqual(recordObservation(history, observed), history);
  assert.equal(recordObservation(history, { ...observed, cached: true }).length, 1);
  assert.equal(recordObservation(history, { ...observed, retrievedAt: '2026-12-14T10:00:00.000Z' }).length, 2);
  assert.equal(recordObservation(history, { ...observed, status: 'timed_out', retrievedAt: '2026-12-14T11:00:00.000Z' }).length, 1);
});
test('selects the nearest visible price observation for chart pointer and touch feedback', () => {
  const points = [
    { x: 120, y: 80, retailer: 'amazon', price: 50000 },
    { x: 200, y: 140, retailer: 'flipkart', price: 52000 }
  ];
  assert.equal(nearestChartPoint(points, 126, 84, 12), points[0]);
  assert.equal(nearestChartPoint(points, 150, 100, 12), null);
});
test('maps a rejected provider credential to a sanitized auth error', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ error: 'fixture detail with fixture-secret' }, { status: 401 });
  try {
    await assert.rejects(tinyFish('fixture-secret').search('phone'), error => {
      assert.equal(error.category, 'authentication_error');
      assert.equal(error.status, 401);
      assert.equal(error.message.includes('fixture-secret'), false);
      return true;
    });
  } finally { globalThis.fetch = originalFetch; }
});
test('HTTP integration discovers a product, streams four rows, retries only one retailer and creates only a valid watch', async t => {
  let flipkartCalls = 0;
  const flipkartRaw = { ...raw, url: 'https://www.flipkart.com/acme-phone/p/itmfixture' };
  const api = {
    async search(query) {
      if (query.includes('authcheck')) throw new TinyFishError('TinyFish authentication failed. Check the API key.', { status: 401, category: 'authentication_error', stage: 'search' });
      if (query.includes('amazon.in')) return [{ url: raw.url, title: raw.title, snippet: 'Exact model 256GB' }];
      if (query.includes('flipkart.com')) return [];
      return [{ title: 'Acme Phone X', url: 'https://shop.example.test/product' }];
    },
    async page(url) { return { url, title: 'Acme Phone X', content: '' }; },
    async agent(url, _goal, schema, _signal, progress) {
      assert.equal(schema.type, 'object');
      progress('Reading evidence');
      if (url.includes('flipkart')) { flipkartCalls++; if (flipkartCalls === 1) throw Object.assign(new Error('TinyFish retailer check timed out.'), { category: 'timed_out', stage: 'retailer check' }); }
      return { result: url.includes('amazon') ? raw : url.includes('flipkart') ? flipkartRaw : { ...raw, status: 'no_match', url: null }, runId: 'test-run' };
    },
    async monitor(url, _label, target) { assert.equal(url, raw.url); assert.equal(target, 45000); return 'test-monitor'; },
    async monitorStatus(id) { assert.equal(id, 'test-monitor'); return { id, status: 'active', scheduleCron: 'CRON_TZ=Asia/Kolkata 0 9,18 * * *' }; }
  };
  const server = appServer(api).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (path, payload) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  });
  const page = await fetch(base);
  assert.match(await page.text(), /See the whole deal\./);
  const config = await (await fetch(base + '/api/config')).json();
  assert.equal(config.status, 'configured');
  assert.equal(config.verified, false);
  const noKeyServer = appServer(null).listen(0, '127.0.0.1');
  t.after(() => noKeyServer.close());
  await once(noKeyServer, 'listening');
  const noKeyBase = `http://127.0.0.1:${noKeyServer.address().port}`;
  assert.equal((await (await fetch(noKeyBase + '/api/config')).json()).status, 'missing');
  assert.equal((await fetch(noKeyBase + '/api/discover', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: 'phone' }) })).status, 503);
  const discovered = await post('/api/discover', { query: 'Acme Phone X' });
  assert.equal((await discovered.json()).products[0].model, 'Acme Phone X');
  assert.equal((await (await fetch(base + '/api/config')).json()).status, 'verified');
  const authFailure = await post('/api/discover', { query: 'authcheck' });
  assert.equal(authFailure.status, 502);
  assert.equal((await authFailure.json()).category, 'authentication_error');
  assert.equal((await (await fetch(base + '/api/config')).json()).status, 'authentication_failed');
  const variant = await post('/api/discover-variants', { url: 'https://shop.example.test/product' });
  assert.deepEqual((await variant.json()).variants.storageValues, []);
  const response = await post('/api/compare', request);
  const rows = [];
  let done = false;
  for await (const message of readEvents(response.body)) {
    if (message.type === 'result') rows.push(message.result);
    if (message.type === 'complete') done = true;
  }
  assert.equal(done, true);
  assert.equal(rows.length, 4);
  assert.equal(rows.find(row => row.retailer === 'flipkart').status, 'timed_out');
  const beforeRetry = flipkartCalls;
  const retried = await post('/api/retry', { ...request, retailerId: 'flipkart' });
  const retryRows = [];
  for await (const message of readEvents(retried.body)) if (message.type === 'result') retryRows.push(message.result);
  assert.equal(retryRows.length, 1);
  assert.equal(retryRows[0].retailer, 'flipkart');
  assert.equal(retryRows[0].status, 'ok');
  assert.equal(flipkartCalls, beforeRetry + 1);
  const token = rows.find(row => row.retailer === 'amazon').watchToken;
  assert.equal((await post('/api/watch', { token, target: 50000 })).status, 400);
  const watch = await post('/api/watch', { token, target: 45000 });
  assert.deepEqual(await watch.json(), { id: 'test-monitor', target: 45000, status: 'active', scheduleCron: 'CRON_TZ=Asia/Kolkata 0 9,18 * * *' });
  assert.deepEqual(await (await fetch(`${base}/api/watch?token=${encodeURIComponent(token)}`)).json(), { id: 'test-monitor', status: 'active', scheduleCron: 'CRON_TZ=Asia/Kolkata 0 9,18 * * *' });
  assert.equal((await post('/api/watch', { token, target: 45000 })).status, 409);
});

test('returns four auditable retailer rows for both a phone and a laptop', async t => {
  const products = [
    { request: { model: 'Samsung Galaxy S25 FE', ram: 8, storage: 256, colour: 'Black', pincode: '' }, price: 57999, colour: 'Black' },
    { request: { model: 'Apple MacBook Air M4', ram: 16, storage: 512, colour: 'Silver', pincode: '' }, price: 149900, colour: 'Silver' }
  ];
  const urls = {
    amazon: id => `https://www.amazon.in/dp/${id}`,
    flipkart: id => `https://www.flipkart.com/products/p/itm${id}`,
    croma: id => `https://www.croma.com/p/${id}`,
    reliance: id => `https://www.reliancedigital.in/product/${id}`
  };
  const byUrl = new Map();
  const api = {
    async search(query) {
      const product = query.includes('MacBook') ? products[1] : products[0];
      const retailer = retailers.find(candidate => query.includes(candidate.domain));
      const url = urls[retailer.id](product.request.storage + (product.request.ram ?? 0));
      byUrl.set(url, product);
      return [{ url, title: `${product.request.model} ${product.request.ram}GB RAM ${product.request.storage}GB ${product.colour}` }];
    },
    async page(url) { return { url, title: 'Product listing', content: '' }; },
    async agent(url) {
      const product = byUrl.get(url);
      return { result: {
        status: 'ok', title: `${product.request.model} ${product.request.storage}GB ${product.colour}`,
        matchedModel: product.request.model, ram: product.request.ram, storage: product.request.storage,
        colour: product.colour, condition: 'new', url, listedPrice: product.price, mrp: product.price + 10000,
        seller: 'Retailer seller', availability: 'In stock', delivery: 'Delivery available',
        evidence: `Listed price ₹${product.price.toLocaleString('en-IN')} · In stock`, offersVerified: false, offers: []
      }, runId: 'acceptance-run' };
    }
  };
  const server = appServer(api).listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${server.address().port}/api/compare`;
  for (const product of products) {
    const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(product.request) });
    const rows = [];
    for await (const event of readEvents(response.body)) if (event.type === 'result') rows.push(event.result);
    assert.equal(rows.length, 4);
    assert.deepEqual(new Set(rows.map(row => row.retailer)), new Set(retailers.map(retailer => retailer.id)));
    assert.ok(rows.every(row => row.status === 'ok' && row.priceVerified && row.url && row.evidence && row.retrievedAt));
    assert.ok(rows.every(row => row.matchConfidence === 100 && row.availability === 'In stock'));
  }
});
