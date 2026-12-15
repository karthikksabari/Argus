import { parseINR } from './public/pricing.mjs';
import { candidateProduct, extractVariants, hasVariantEvidence, understandQuery } from './product.mjs';

export const retailers = [
  { id: 'amazon', name: 'Amazon', domain: 'amazon.in', listing: /\/(?:dp|gp\/product)\//,
    searchURL: request => `https://www.amazon.in/s?k=${encodeURIComponent(`${request.model} ${request.storage}GB ${request.colour}`)}` },
  { id: 'flipkart', name: 'Flipkart', domain: 'flipkart.com', listing: /\/p\/itm/,
    searchURL: request => `https://www.flipkart.com/search?q=${encodeURIComponent(`${request.model} ${request.storage}GB ${request.colour}`)}` },
  { id: 'croma', name: 'Croma', domain: 'croma.com', listing: /\/p\/\d+/,
    searchURL: request => `https://www.croma.com/searchB?q=${encodeURIComponent(`${request.model} ${request.storage}GB ${request.colour}`)}` },
  { id: 'reliance', name: 'Reliance Digital', domain: 'reliancedigital.in', listing: /\/product\//,
    searchURL: request => `https://www.reliancedigital.in/search?q=${encodeURIComponent(`${request.model} ${request.storage}GB ${request.colour}`)}` }
];

const statuses = ['ok', 'out_of_stock', 'unavailable', 'discontinued', 'no_match', 'product_not_found', 'blocked', 'unverified', 'stock_unknown', 'partial', 'pre_order', 'price_range', 'bundle'];
const offerTypes = ['instant', 'cashback', 'emi', 'exchange', 'other'];
const nullableString = { type: 'string', nullable: true };
const nullableNumber = { type: 'number', nullable: true };
const object = properties => ({ type: 'object', properties, required: Object.keys(properties) });

export const listingSchema = object({
  status: { type: 'string', enum: statuses }, title: nullableString, matchedModel: nullableString,
  ram: nullableNumber, storage: nullableNumber, colour: nullableString,
  condition: { type: 'string', enum: ['new', 'used', 'unknown'] }, url: nullableString,
  listedPrice: nullableNumber, mrp: nullableNumber, headlinePrice: nullableNumber, fee: nullableNumber,
  availability: nullableString, seller: nullableString,
  sellerType: { type: 'string', enum: ['retailer', 'marketplace_seller', 'unknown'] },
  delivery: nullableString, reason: nullableString, evidence: nullableString,
  priceRange: nullableString, bundleIncluded: { type: 'boolean' }, bundleContents: nullableString,
  sellerOptions: { type: 'array', items: object({
    title: nullableString, matchedModel: nullableString, ram: nullableNumber, storage: nullableNumber, colour: nullableString,
    condition: { type: 'string', enum: ['new', 'used', 'unknown'] },
    availability: { type: 'string', enum: ['in_stock', 'out_of_stock', 'pre_order', 'unknown'] },
    seller: nullableString, listedPrice: nullableNumber, delivery: nullableString, url: nullableString, evidence: nullableString
  }) },
  offersVerified: { type: 'boolean' },
  offers: { type: 'array', items: object({
    type: { type: 'string', enum: offerTypes }, bank: nullableString, cardProduct: nullableString,
    cardType: nullableString, amount: nullableNumber, percent: nullableNumber, cap: nullableNumber,
    minimum: nullableNumber, validFrom: nullableString, validUntil: nullableString,
    conditionsClear: { type: 'boolean' }, terms: nullableString, termsUrl: nullableString, evidence: nullableString
  }) }
});

const clean = (value, length = 350) => typeof value === 'string' ? value.trim().slice(0, length) : '';
const tidy = value => clean(value, 500).toLowerCase().replace(/[^a-z0-9]/g, '');
const date = value => /^\d{4}-\d{2}-\d{2}$/.test(value ?? '') && !Number.isNaN(Date.parse(value)) &&
  new Date(value).toISOString().slice(0, 10) === value ? value : null;

export function parseInput(input) {
  const understood = understandQuery(input?.model);
  const model = clean(understood.model, 110);
  const colour = clean(input?.colour, 50) || 'Any colour';
  const pincode = clean(input?.pincode, 10);
  const rawRam = input?.ram == null || input.ram === '' ? null : Number(input.ram);
  const ram = Number.isFinite(rawRam) ? rawRam : null;
  const storage = Number(input?.storage);
  if (!/^[\p{L}\p{N}][\p{L}\p{N}\s().+/_-]{2,109}$/u.test(model) || !/^[\p{L}\p{N}][\p{L}\p{N}\s-]{1,49}$/u.test(colour)) {
    throw new Error('Choose a product model and an exact colour, or select Any colour.');
  }
  if (/^(?:apple\s+)?iphone$/i.test(model.trim())) throw new Error('Choose an iPhone generation before comparing prices.');
  if ((ram != null && (!Number.isInteger(ram) || ram < 1 || ram > 256)) || !Number.isInteger(storage) || storage < 16 || storage > 8192) {
    throw new Error('Choose an optional RAM value (1–256 GB) and storage (16–8192 GB).');
  }
  if (pincode && !/^[1-9]\d{5}$/.test(pincode)) throw new Error('Enter a six-digit Indian pincode.');
  return { model, colour, ram, storage, pincode };
}

export function publicURL(value, retailer) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    if (retailer && url.hostname !== retailer.domain && !url.hostname.endsWith('.' + retailer.domain)) return null;
    return url.href;
  } catch { return null; }
}

function isListing(url, retailer) { return !!url && retailer.listing.test(new URL(url).pathname); }

function modelTokens(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
    .replace(/\b\d+(?:\.\d+)?\s*(?:gb|tb|inch|inches|in)\b/ig, ' ')
    .replace(/\b(?:samsung|apple|google|oneplus|motorola|xiaomi|redmi|realme|oppo|vivo|asus|acer|lenovo|hp|dell|msi|nothing|galaxy|smartphone|mobile|phone|laptop|notebook|tablet|5g|4g|wifi)\b/ig, ' ')
    .match(/[a-z]+|\d+/g) ?? [];
}

function modelMatches(expected, observed) {
  const expectedTokens = modelTokens(expected);
  const observedTokens = modelTokens(observed);
  if (!expectedTokens.length || !observedTokens.length) return false;
  const markers = new Set(['fe', 'plus', 'ultra', 'pro', 'max', 'mini', 'air', 'lite', 'edge', 'fold', 'flip', 'neo', 'se']);
  const expectedMarkers = expectedTokens.filter(token => markers.has(token)).sort();
  const observedMarkers = observedTokens.filter(token => markers.has(token)).sort();
  if (expectedMarkers.join('|') !== observedMarkers.join('|')) return false;
  const expectedNumbers = expectedTokens.filter(token => /^\d+$/.test(token)).sort();
  const observedNumbers = observedTokens.filter(token => /^\d+$/.test(token)).sort();
  if (expectedNumbers.join('|') !== observedNumbers.join('|')) return false;
  const words = expectedTokens.filter(token => !markers.has(token) && !/^\d+$/.test(token));
  return words.length > 0 && words.every(token => observedTokens.includes(token));
}

function modelConfidence(expected, observed) {
  if (modelMatches(expected, observed)) return 1;
  const expectedTokens = modelTokens(expected);
  const observedTokens = new Set(modelTokens(observed));
  if (!expectedTokens.length || !observedTokens.size) return 0;
  return Math.min(0.84, expectedTokens.filter(token => observedTokens.has(token)).length / expectedTokens.length);
}

function confidenceFor(raw, request, anyColour) {
  const checks = [{ score: modelConfidence(request.model, raw.matchedModel), weight: 0.62 }];
  checks.push({ score: Number(raw.storage) === request.storage ? 1 : 0, weight: 0.2 });
  if (request.ram != null) checks.push({ score: Number(raw.ram) === request.ram ? 1 : 0, weight: 0.1 });
  if (!anyColour) checks.push({ score: tidy(request.colour) === tidy(raw.colour) ? 1 : 0, weight: 0.08 });
  const totalWeight = checks.reduce((sum, check) => sum + check.weight, 0);
  return Math.round(checks.reduce((sum, check) => sum + check.score * check.weight, 0) / totalWeight * 100);
}

function normalizeSellerOptions(rawOptions, request, retailer, anyColour) {
  if (!Array.isArray(rawOptions)) return [];
  const result = [];
  const seen = new Set();
  for (const option of rawOptions.slice(0, 16)) {
    if (!option || typeof option !== 'object' || option.condition !== 'new' || option.availability !== 'in_stock') continue;
    const url = publicURL(option.url, retailer);
    const price = parseINR(option.listedPrice);
    const matches = modelMatches(request.model, option.matchedModel) &&
      (request.ram == null || Number(option.ram) === request.ram) && Number(option.storage) === request.storage &&
      (anyColour ? Boolean(clean(option.colour)) : tidy(request.colour) === tidy(option.colour));
    const evidence = clean(option.evidence, 400);
    if (!url || !isListing(url, retailer) || price == null || !matches || !evidence) continue;
    const seller = clean(option.seller, 100) || 'Seller not identified';
    const identity = `${seller.toLowerCase()}|${price}|${url}`;
    if (seen.has(identity)) continue;
    seen.add(identity);
    result.push({
      title: clean(option.title, 180), seller, listedPrice: price, availability: 'in_stock',
      delivery: clean(option.delivery, 160), url, evidence
    });
  }
  return result.sort((a, b) => a.listedPrice - b.listedPrice).slice(0, 8);
}

export function normalizeListing(raw, request, retailer) {
  const url = publicURL(raw.url, retailer);
  const evidence = clean(raw.evidence, 600);
  const listedPrice = parseINR(raw.listedPrice);
  let status = statuses.includes(raw.status) ? raw.status : 'unverified';
  let reason = clean(raw.reason);
  const anyColour = /^any(?:\s+colour)?$/i.test(request.colour);
  if (raw.bundleIncluded === true) status = 'bundle';
  else if (raw.priceRange && status === 'ok') status = 'price_range';
  if (status === 'pre_order' && !reason) reason = 'This listing is marked as a pre-order, so it is excluded from current in-stock recommendations.';
  if (status === 'price_range' && !reason) reason = 'The page shows a price range rather than one exact listed price.';
  if (status === 'bundle' && !reason) reason = `The page prices a bundle${clean(raw.bundleContents) ? ` including ${clean(raw.bundleContents, 160)}` : ''}; a comparable standalone price was not confirmed.`;
  const matched = modelMatches(request.model, raw.matchedModel) &&
    (request.ram == null || Number(raw.ram) === request.ram) && Number(raw.storage) === request.storage &&
    (anyColour ? Boolean(clean(raw.colour)) : tidy(request.colour) === tidy(raw.colour));
  const matchConfidence = confidenceFor(raw, request, anyColour);
  const matchConfidenceLabel = matchConfidence >= 85 ? 'High' : matchConfidence >= 60 ? 'Review' : 'Low';
  if (['ok', 'stock_unknown', 'partial'].includes(status)) {
    if (!matched || raw.condition === 'used') {
      status = 'no_match'; reason = 'The exact requested model, specifications, colour and condition could not be confirmed.';
    } else if (!isListing(url, retailer) || !evidence || !listedPrice || raw.condition !== 'new') {
      status = 'unverified'; reason = 'The source did not confirm a new listing with an unconditional selling price.';
    } else if (status === 'partial' && !reason) {
      reason = 'The listed price and variant were verified; the offer terms could not be fully inspected.';
    }
  }
  const priceVerified = ['ok', 'stock_unknown', 'partial', 'out_of_stock', 'pre_order', 'bundle'].includes(status) &&
    Boolean(url && evidence && listedPrice != null && raw.condition === 'new' && matched);
  const mrp = priceVerified ? parseINR(raw.mrp) : null;
  const discountPct = mrp > 0 && listedPrice != null ? Math.round((mrp - listedPrice) / mrp * 10000) / 100 : null;
  const offersVerified = raw.offersVerified === true;
  const offers = priceVerified && offersVerified && Array.isArray(raw.offers) ? raw.offers.slice(0, 24).filter(offer => offer && typeof offer === 'object').map(offer => {
    const validFrom = date(offer.validFrom), validUntil = date(offer.validUntil);
    const cap = parseINR(offer.cap), minimum = parseINR(offer.minimum), percent = parseINR(offer.percent);
    return {
      type: offerTypes.includes(offer.type) ? offer.type : 'other',
      bank: clean(offer.bank, 70), cardProduct: clean(offer.cardProduct, 70), cardType: clean(offer.cardType, 30),
      amount: parseINR(offer.amount), percent: percent <= 100 ? percent : null, cap, minimum,
      validFrom, validUntil, terms: clean(offer.terms, 500),
      termsUrl: publicURL(offer.termsUrl, retailer), evidence: clean(offer.evidence, 500),
      conditionsClear: offer.conditionsClear === true && Boolean(clean(offer.terms) && clean(offer.evidence)) &&
        (!offer.validFrom || Boolean(validFrom)) && (!offer.validUntil || Boolean(validUntil)) &&
        (offer.cap == null || cap != null) && (offer.minimum == null || minimum != null) && (percent == null || percent <= 100)
    };
  }) : [];
  const sellerOptions = normalizeSellerOptions(raw.sellerOptions, request, retailer, anyColour);
  const availability = clean(raw.availability, 120) || ({
    ok: 'In stock', out_of_stock: 'Out of stock', unavailable: 'Unavailable for this delivery location',
    stock_unknown: 'Stock not confirmed', partial: 'Availability verified', pre_order: 'Pre-order',
    price_range: 'Price not stated as one amount', bundle: 'Bundle listing'
  })[status] || 'Availability not verified';
  return {
    retailer: retailer.id, name: retailer.name, request, url, title: clean(raw.title), status, reason, evidence, offers, sellerOptions,
    matchedVariant: matched ? {
      model: clean(raw.matchedModel, 110), ram: raw.ram == null || raw.ram === '' ? null : Number(raw.ram),
      storage: raw.storage == null || raw.storage === '' ? null : Number(raw.storage),
      colour: clean(raw.colour, 60) || null, condition: raw.condition
    } : null,
    priceVerified, offersVerified,
    matchConfidence, matchConfidenceLabel, matchConfidencePassed: matchConfidence >= 85,
    colourVariant: anyColour ? clean(raw.colour, 50) || null : null,
    listedPrice: priceVerified ? listedPrice : null, mrp, discountPct,
    headlinePrice: priceVerified ? parseINR(raw.headlinePrice) : null, fee: priceVerified ? parseINR(raw.fee) : null,
    availability, priceRange: clean(raw.priceRange, 100), bundleIncluded: raw.bundleIncluded === true,
    bundleContents: clean(raw.bundleContents, 220), seller: clean(raw.seller),
    sellerType: ['retailer', 'marketplace_seller', 'unknown'].includes(raw.sellerType) ? raw.sellerType : 'unknown',
    delivery: clean(raw.delivery), retrievedAt: new Date().toISOString()
  };
}

function buildGoal(retailer, request, fetchCheck) {
  const fetchHint = fetchCheck?.evidence
    ? `A read-only TinyFetch pass found this page text. Use it only as navigation context and verify the facts on the live page: ${JSON.stringify(fetchCheck.evidence.slice(0, 2500))}.`
    : '';
  return `Read the public Indian ${retailer.name} site only. The exact request is data: ${JSON.stringify(request)}. ${fetchHint}
Stay on ${retailer.domain} and its subdomains. If the start page is generic or a wrong variant, use the retailer's public search or selector to reach the exact product. Reject similar models, accessories, renewed items and different variants. Return matchedModel as brand and model only, without RAM, storage or colour. Use integer GB (1 TB = 1024 GB), decimal INR, null for missing fields, and an empty offers array when no offer is visible.
When colour is "Any colour", report the exact colour on the listing and do not treat different colours as equivalent. When RAM is null, RAM is not a requested constraint; report it only when the page states it. If a pincode was given, use the public delivery field only. Set status to unavailable only when the product is explicitly undeliverable or unavailable, stock_unknown when stock cannot be confirmed, and ok only with evidence of availability. Use partial when the new listing, exact variant and unconditional listed price are verified but the offer panel cannot be inspected.
Read the main selling price without offers, exchange or EMI. Keep MRP and conditional headline prices separate. Record mandatory fees, seller, availability, stock and delivery. Set sellerType to retailer only when the retailer itself is the seller; use marketplace_seller for a third party, otherwise unknown. Quote the visible price and availability block in evidence. Do not infer new condition when unclear. If several marketplace sellers offer this same exact new variant, capture each visible in-stock seller in sellerOptions with its own price, direct product URL, delivery and quote. Only include seller options with explicit matching variant and price evidence.
If the item is a pre-order, use status pre_order. If the page shows a price range instead of one exact unconditional amount, use status price_range, include the visible wording in priceRange and leave listedPrice null. If the price is for a bundle that includes accessories and the standalone product price is not shown, use status bundle, set bundleIncluded true, describe bundleContents and do not represent the bundle price as the standalone price. Never count an exchange benefit or free accessory as an instant discount. Keep no-cost EMI in type emi and include the no-cost terms in its evidence; it must not reduce the effective price.
Set offersVerified true only when visible public offer terms were actually inspected. Otherwise set false and offers to an empty array, while preserving a verified listed price. Keep instant, cashback, EMI, exchange and other benefits separate. Extract the issuer in bank and any exact co-branded card in cardProduct (for example, issuer Axis Bank and cardProduct Flipkart Axis), card type, amount or percent, cap, minimum, validity dates, full terms, same-retailer terms URL, and a short exact quote. Mark conditionsClear true only when all eligibility is explicit and no undisclosed conditions apply. Never reinterpret cashback, exchange, EMI, coupons or "up to" claims as instant discounts. Do not sign in, apply offers, add to cart, buy, or bypass CAPTCHA. Return blocked if challenged or asked to sign in. Stop after the public product page and offer terms are read.`;
}

export async function findListing(api, retailer, request, signal, progress) {
  const ramPart = request.ram == null ? '' : `${request.ram}GB RAM`;
  const colourPart = /^any(?:\s+colour)?$/i.test(request.colour) ? '' : request.colour;
  const query = `site:${retailer.domain} ${request.model} ${ramPart} ${request.storage}GB ${colourPart}`.replace(/\s+/g, ' ').trim();
  let candidates = [];
  let fetchCheck = null;
  const searchStarted = performance.now();
  progress('Finding product');
  try {
    progress('Finding product', { stage: 'search_started' });
    const found = await api.search(query, signal);
    progress('Finding product', { stage: 'search', durationMs: Math.round(performance.now() - searchStarted) });
    candidates = (Array.isArray(found) ? found : []).map(item => ({
      url: publicURL(item.url, retailer), title: clean(item.title), snippet: clean(item.snippet ?? item.description, 400)
    })).filter(item => isListing(item.url, retailer) && modelMatches(request.model, item.title))
      .sort((a, b) => variantScore(b.title, request) - variantScore(a.title, request));
  } catch (error) {
    if (signal?.aborted || ['authentication_error', 'wallet_limit', 'access_denied', 'rate_limited'].includes(error.category)) throw error;
    progress('Search unavailable · opening retailer search', { stage: error.stage ?? 'search', durationMs: error.durationMs ?? Math.round(performance.now() - searchStarted), failureCategory: error.category ?? 'search_error', httpStatus: error.status ?? null, explanation: error.message });
    progress('Search unavailable · opening retailer search');
  }
  const url = candidates[0]?.url ?? retailer.searchURL(request);
  if (candidates.length) {
    progress('Reading listing');
    const pageStarted = performance.now();
    let page;
    try {
      page = await api.page(url, signal);
      progress('Reading listing', { stage: 'fetch', durationMs: Math.round(performance.now() - pageStarted) });
    } catch (error) {
      if (signal?.aborted) throw error;
      progress('Reading listing', { stage: error.stage ?? 'fetch', durationMs: error.durationMs ?? Math.round(performance.now() - pageStarted), failureCategory: error.category ?? 'fetch_error', httpStatus: error.status ?? null, explanation: error.message });
      page = null;
    }
    if (page) {
      const pageUrl = publicURL(page.final_url ?? page.url ?? url, retailer);
      fetchCheck = { ...extractVariants(page, url), url: pageUrl, searchTitle: candidates[0].title, searchSnippet: candidates[0].snippet };
    }
  }
  if (fetchCheck?.evidence && !hasVariantEvidence(fetchCheck, request)) {
    return {
      retailer: retailer.id, name: retailer.name, request, url: candidates[0]?.url ?? null,
      title: fetchCheck.title || candidates[0]?.title, status: 'no_match', reason: 'The source shows configurations, but not this exact RAM and storage combination.',
      evidence: fetchCheck.evidence.slice(0, 600), offers: [], priceVerified: false, offersVerified: false,
      listedPrice: null, mrp: null, headlinePrice: null, fee: null, retrievedAt: new Date().toISOString(), fetchCheck
    };
  }
  progress(candidates.length ? 'Checking availability' : 'Searching retailer');
  const agentStarted = performance.now();
  let agentResult;
  try {
    agentResult = await api.agent(url, buildGoal(retailer, request, fetchCheck), listingSchema, signal, progress);
    progress('Verifying variant', { stage: 'agent', durationMs: Math.round(performance.now() - agentStarted), runId: agentResult.runId });
  } catch (error) {
    error.stage ??= 'agent'; error.durationMs ??= Math.round(performance.now() - agentStarted);
    throw error;
  }
  const { result, runId, steps } = agentResult;
  return { ...normalizeListing(result, request, retailer), runId, steps, fetchCheck };
}

function variantScore(title, request) {
  const text = tidy(title);
  const color = /^any(?:\s+colour)?$/i.test(request.colour) ? '' : tidy(request.colour);
  return Number(text.includes(`${request.storage}gb`)) * 2 + Number(Boolean(request.ram) && text.includes(`${request.ram}gb`)) + Number(Boolean(color) && text.includes(color));
}

export function failedListing(retailer, request, error) {
  const category = error.category ?? (['AbortError', 'TimeoutError'].includes(error.name) ? 'timed_out' : 'temporarily_unavailable');
  const reason = clean(error.message) || 'Retailer check could not be completed.';
  const status = ({
    timed_out: 'timed_out', execution_unknown: 'execution_unknown', authentication_error: 'authentication_error',
    wallet_limit: 'wallet_limit', rate_limited: 'rate_limited', access_denied: 'access_restricted',
    blocked: 'access_restricted', product_not_found: 'product_not_found'
  })[category] ?? 'temporarily_unavailable';
  return {
    retailer: retailer.id, name: retailer.name, request, status, reason, evidence: '', offers: [],
    priceVerified: false, offersVerified: false,
    diagnostic: { stage: clean(error.stage, 60), durationMs: Number.isFinite(error.durationMs) ? error.durationMs : null, runId: clean(error.runId, 80), httpStatus: Number.isInteger(error.status) ? error.status : null, category },
    listedPrice: null, mrp: null, headlinePrice: null, fee: null, url: null, retrievedAt: new Date().toISOString()
  };
}

export async function discoverProducts(api, input, signal) {
  const intent = understandQuery(input);
  if (intent.query.length < 2) throw new Error('Enter at least two characters to search.');
  const found = await api.search(intent.query, signal);
  const seen = new Set(); const products = [];
  const requiredTokens = (intent.model.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter(token => !['apple', 'samsung', 'google', 'galaxy'].includes(token));
  const requestedCondition = /\b(?:refurbished|renewed|pre[-\s]?owned|used|open[-\s]?box)\b/i.test(intent.query);
  const requestedEditorial = /\b(?:review|unboxing|hands[-\s]?on|news|comparison|versus)\b/i.test(intent.query);
  const containsToken = (value, token) => new RegExp(`(?:^|[^a-z0-9])${token}(?=$|[^a-z0-9])`, 'i').test(value);
  for (const item of Array.isArray(found) ? found : []) {
    const candidate = candidateProduct(item.title, item.url, item.snippet ?? item.description);
    const url = publicURL(candidate?.url, null);
    if (!candidate || !url) continue;
    const title = candidate.title.toLowerCase();
    const content = `${candidate.title} ${candidate.snippet}`.toLowerCase();
    if (!requestedCondition && /\b(?:refurbished|renewed|pre[-\s]?owned|used|open[-\s]?box|restored)\b/i.test(content)) continue;
    if (!requestedEditorial && /\b(?:review|unboxing|hands[-\s]?on|news|comparison|versus)\b/i.test(title)) continue;
    if (!requiredTokens.every(token => containsToken(content, token))) continue;
    const requestedBrand = intent.model.match(/^([^\s]+)/)?.[1];
    if (requestedBrand && !containsToken(candidate.model, requestedBrand)) {
      candidate.model = `${requestedBrand} ${candidate.model}`;
    }
    candidate.url = url;
    let score = requiredTokens.reduce((total, token) => total + (containsToken(title, token) ? 3 : 0), 0);
    if (intent.colour && containsToken(content, intent.colour)) score += 2;
    if (intent.ram != null && new RegExp(`\\b${intent.ram}\\s*GB\\b`, 'i').test(content)) score += 1;
    if (intent.storage != null && new RegExp(`\\b${intent.storage}\\s*GB\\b`, 'i').test(content)) score += 2;
    try {
      const parsed = new URL(url);
      const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
      if (['amazon.in', 'flipkart.com', 'croma.com', 'reliancedigital.in'].some(domain => host === domain || host.endsWith(`.${domain}`))) score += 8;
      else if (host.endsWith('.in') || /(?:^|\/)in\//i.test(parsed.pathname)) score += 4;
      else if (/^(?:apple|samsung)\.com$/.test(host)) score += 1;
    } catch {}
    candidate.score = score;
    products.push(candidate);
  }
  products.sort((a, b) => b.score - a.score);
  const uniqueProducts = [];
  for (const candidate of products) {
    const identity = tidy(candidate.model);
    if (identity.length < 3 || seen.has(identity)) continue;
    seen.add(identity);
    const { score, ...product } = candidate;
    uniqueProducts.push(product);
  }
  return { intent, products: uniqueProducts.slice(0, 8) };
}

export async function discoverVariants(api, input, signal) {
  const url = publicURL(input?.url, null);
  if (!url) throw new Error('Choose a product page from search results.');
  const page = await api.page(url, signal);
  if (!page) return { variants: null, warning: 'The page could not be read. You can enter the variant manually.' };
  const variants = extractVariants(page, url);
  const verifiedUrl = publicURL(variants.sourceUrl, null) ?? url;
  const available = variants.storageValues.length || variants.ramValues.length || variants.colours.length;
  return {
    variants: { ...variants, sourceUrl: verifiedUrl },
    warning: available ? null : 'No configuration options were clearly listed on this page. You can enter the variant manually.'
  };
}
