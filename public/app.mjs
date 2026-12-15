import { parseINR, quote, offerDiscount, storageDelta } from './pricing.mjs';
import { buildExportRows, buildCSV, buildJSON, exportFilename } from './export.mjs';
import { historyKey, recordObservation, nearestChartPoint } from './history.mjs';

const stores = [['amazon', 'Amazon'], ['flipkart', 'Flipkart'], ['croma', 'Croma'], ['reliance', 'Reliance Digital']];
const statusLabel = {
  ok: 'Verified', stock_unknown: 'Stock unclear', out_of_stock: 'Out of stock', discontinued: 'Discontinued',
  unavailable: 'Unavailable', blocked: 'Access restricted', access_restricted: 'Access restricted', unverified: 'Partially verified',
  no_match: 'Variant mismatch', product_not_found: 'Product not found', timed_out: 'Timed out',
  execution_unknown: 'Run may still be active', authentication_error: 'Authentication failed', wallet_limit: 'Wallet limit reached',
  rate_limited: 'Rate limited', temporarily_unavailable: 'Temporarily unavailable', failed: 'Check failed', partial: 'Partially verified',
  pre_order: 'Pre-order', price_range: 'Price range', bundle: 'Bundle price'
};
const chartColours = ['#315bc7', '#9a6a2f', '#277455', '#79527b'];
const bankNames = ['HDFC Bank', 'ICICI Bank', 'State Bank of India', 'Axis Bank', 'Kotak Mahindra Bank', 'IndusInd Bank', 'IDFC FIRST Bank', 'YES Bank', 'Bank of Baroda', 'Punjab National Bank', 'Canara Bank', 'Union Bank of India', 'Federal Bank', 'AU Small Finance Bank', 'RBL Bank', 'HSBC', 'Standard Chartered', 'American Express', 'Indian Bank', 'Bank of India', 'DBS Bank', 'South Indian Bank'];
const $ = id => document.getElementById(id);
const money = value => value == null ? 'Not shown' : new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2, minimumFractionDigits: 0 }).format(value);
const localTime = value => new Intl.DateTimeFormat('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value)) + ' IST';
const cards = [];
const watchNotes = new Map();
const recentComparisons = new Map();
const discoveryCache = new Map();
const hiddenSeries = new Set();
let history = [];
try { history = JSON.parse(sessionStorage.getItem('dealtrace.history') ?? '[]'); } catch {}
try {
  const storedCards = JSON.parse(sessionStorage.getItem('argus.cards') ?? '[]');
  if (Array.isArray(storedCards)) cards.push(...storedCards.slice(0, 10));
} catch {}
let primary, secondary, busy = false, configured = false, providerVerified = false;
let selectedProduct = null, selectedIntent = null, discoveredVariants = null;
let discoveryController, variantController, discoveryTimer, activeSuggestion = -1;

function node(tag, text, className) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function link(text, url) {
  const anchor = node('a', text);
  anchor.href = url;
  anchor.target = '_blank';
  anchor.rel = 'noopener noreferrer';
  return anchor;
}

function notice(message) {
  $('notice').textContent = message ?? '';
  $('notice').hidden = !message;
}

function setConnection(status) {
  const labels = {
    missing: 'API key needed', configured: 'API key configured', verified: 'TinyFish verified',
    authentication_failed: 'Authentication failed', service_unavailable: 'TinyFish unavailable'
  };
  $('connection').textContent = labels[status] ?? 'TinyFish unavailable';
  $('connection').classList.toggle('ready', status === 'verified');
  $('connection').classList.toggle('bad', ['authentication_failed', 'service_unavailable', 'missing'].includes(status));
}

const key = historyKey;

function capture(result) {
  const next = recordObservation(history, result);
  if (next === history) return;
  history = next;
  try { sessionStorage.setItem('dealtrace.history', JSON.stringify(history)); } catch {}
}

function detailList(values) {
  const list = node('dl', null, 'details');
  for (const [label, val] of values) list.append(node('dt', label), node('dd', val));
  return list;
}

function offerDetail(result, pricing) {
  const details = node('details');
  details.append(node('summary', `Offer terms and card calculation (${result.offers?.length ?? 0})`));
  if (!result.offers?.length) details.append(node('p', result.offersVerified === false
    ? 'The listed price was checked, but offer terms could not be verified.'
    : 'No visible offer terms were verified on this page.'));
  for (const offer of result.offers ?? []) {
    const element = node('div', null, 'offer');
    const label = [offer.cardProduct, offer.bank, offer.cardType, offer.type].filter(Boolean).join(' · ');
    element.append(node('strong', label));
    const values = [
      offer.amount == null ? (offer.percent == null ? '' : `${offer.percent}%`) : money(offer.amount),
      offer.cap == null ? '' : `Cap ${money(offer.cap)}`, offer.minimum == null ? '' : `Min ${money(offer.minimum)}`,
      offer.validFrom ? `From ${offer.validFrom}` : '', offer.validUntil ? `Until ${offer.validUntil}` : ''
    ].filter(Boolean);
    if (values.length) element.append(node('p', values.join(' · ')));
    if (offer.type !== 'instant') {
      const noCostEMI = offer.type === 'emi' && /no[ -]?cost/i.test(`${offer.terms ?? ''} ${offer.evidence ?? ''}`);
      element.append(node('p', `${noCostEMI ? 'NO-COST EMI' : offer.type.toUpperCase()} is shown separately and is not deducted from the effective price.`));
    }
    if (offer.terms) element.append(node('p', offer.terms));
    if (offer.evidence) element.append(node('blockquote', offer.evidence));
    if (offer.termsUrl) element.append(link('Offer terms', offer.termsUrl));
    if (offer.type === 'instant' && cards.length) {
      const outcomes = cards.map(card => {
        const check = offerDiscount(offer, card, result.listedPrice);
        const cardName = [card.product, card.bank, card.type].filter(Boolean).join(' ');
        return `${cardName}: ${check.amount != null ? money(check.amount) + ' eligible' : `Not applied · ${check.reason}`}`;
      });
      element.append(node('p', outcomes.join(' · ')));
    }
    details.append(element);
  }
  if (pricing?.options.length) {
    details.append(node('p', 'Best instant discount per card:'));
    details.append(detailList(pricing.options.map(option => [
      [option.card.product, option.card.bank, option.card.type].filter(Boolean).join(' '),
      option.discount ? money(option.discount) : 'No verified instant offer'
    ])));
  }
  return details;
}

function watchControl(result) {
  const details = node('details');
  details.append(node('summary', 'Watch this price'));
  const form = node('form', null, 'watch-form');
  const label = node('label', 'Target price (₹)');
  const input = node('input');
  input.type = 'number'; input.required = true; input.min = '1'; input.step = '0.01'; input.max = String(result.listedPrice - .01);
  label.append(input);
  const button = node('button', 'Create watch', 'secondary');
  const prior = watchNotes.get(result.watchToken);
  const feedback = node('p', prior?.message ?? 'Checks at 9 a.m. and 6 p.m. IST. One baseline check is created immediately.', 'price-line');
  const cost = node('p', 'TinyMonitor is $0.005 per completed check, including the baseline. Twice daily is about $0.30 per 30-day month, plus the baseline. Failed checks are free.', 'price-line');
  feedback.role = 'status'; button.disabled = Boolean(prior?.id); form.append(label, button);
  const statusButton = node('button', 'Refresh monitor status', 'secondary'); statusButton.type = 'button'; statusButton.hidden = !prior?.id;
  statusButton.addEventListener('click', async () => {
    statusButton.disabled = true; feedback.textContent = 'Checking TinyMonitor status…';
    try {
      const response = await fetch(`/api/watch?token=${encodeURIComponent(result.watchToken)}`);
      const data = await response.json(); if (!response.ok) throw new Error(data.error);
      const message = `Monitor ${data.status}. ID ${data.id}. Checks run at 9 a.m. and 6 p.m. IST.`;
      watchNotes.set(result.watchToken, { ...watchNotes.get(result.watchToken), status: data.status, message }); feedback.textContent = message;
    } catch (error) { feedback.textContent = error.message; }
    finally { statusButton.disabled = false; }
  });
  form.addEventListener('submit', async event => {
    event.preventDefault(); button.disabled = true; feedback.textContent = 'Creating a scheduled TinyMonitor watch…';
    try {
      const response = await fetch('/api/watch', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: result.watchToken, target: input.value }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      const message = `Monitor ${data.status}. Watching for ${money(data.target)}. ID ${data.id}. Enable email in TinyFish to receive alerts.`;
      watchNotes.set(result.watchToken, { id: data.id, status: data.status, message }); feedback.textContent = message;
      button.disabled = true; statusButton.hidden = false;
    } catch (error) { feedback.textContent = error.message; button.disabled = false; }
  });
  details.append(form, cost, feedback, statusButton, link('Manage in TinyFish', 'https://agent.tinyfish.ai/'));
  return details;
}

function canRetry(result) {
  return !['ok', 'stock_unknown', 'partial', 'execution_unknown', 'authentication_error', 'wallet_limit', 'rate_limited', 'out_of_stock', 'discontinued', 'unavailable'].includes(result.status);
}

function appendCell(row, value, className = '') {
  const cell = node('td', value);
  if (className) cell.className = className;
  row.append(cell);
  return cell;
}

function renderComparisonTable() {
  const table = $('comparison-table');
  table.replaceChildren();
  const labels = ['Retailer', 'Status', 'Exact listing and variant', 'Match confidence', 'Listed price', 'MRP / discount', 'Effective price and basis', 'Seller / availability', 'Delivery', 'Observed / source'];
  const header = node('tr');
  labels.forEach(label => { const th = node('th', label); th.scope = 'col'; header.append(th); });
  const thead = node('thead'); thead.append(header); table.append(thead);
  const body = node('tbody');
  for (const [id, name] of stores) {
    const result = primary.rows.get(id);
    const row = node('tr');
    appendCell(row, name);
    appendCell(row, result ? statusLabel[result.status] ?? result.status : (primary.progress.get(id) ?? 'Waiting'));
    const listing = appendCell(row, result?.title || (result ? `${primary.request.model} · ${primary.request.storage} GB · ${primary.request.colour}` : 'Finding the exact variant'));
    if (result?.matchedVariant) {
      const variant = result.matchedVariant;
      listing.append(document.createElement('br'), node('small', `Confirmed: ${variant.model}${variant.ram == null ? '' : ` · ${variant.ram} GB RAM`} · ${variant.storage} GB · ${variant.colour ?? 'colour not identified'} · ${variant.condition}`));
    }
    const confidence = result?.matchConfidence == null ? '—' : `${result.matchConfidence}% · ${result.matchConfidenceLabel}${result.matchConfidencePassed ? '' : ' · below 85% threshold'}`;
    appendCell(row, confidence, result?.matchConfidencePassed === false ? 'confidence-low' : '');
    const price = appendCell(row, result?.listedPrice == null ? (result?.priceRange || '—') : `${result.status === 'bundle' ? 'Bundle price · ' : result.status === 'pre_order' ? 'Pre-order price · ' : ''}${money(result.listedPrice)}`, 'numeric');
    if (result?.status === 'price_range' && result.priceRange) price.title = result.priceRange;
    const mrp = result?.mrp == null ? '—' : `${money(result.mrp)}${result.discountPct == null ? '' : ` · ${result.discountPct.toFixed(2)}% vs MRP`}`;
    appendCell(row, mrp, 'numeric');
    const pricing = result ? quote(result, cards) : null;
    const effectiveCell = appendCell(row, pricing ? money(pricing.effective) : '—', 'numeric');
    if (pricing) {
      const basis = pricing.winner
        ? `Listed + fees − ${[pricing.winner.card.product, pricing.winner.card.bank].filter(Boolean).join(' ')} instant offer`
        : `Listed + mandatory fees${result.offersVerified ? ' · no eligible selected-card instant offer' : ' · offer terms unverified'}`;
      effectiveCell.append(document.createElement('br'), node('small', basis));
    }
    const sellerLabel = result?.seller ? `${result.seller}${result.sellerType === 'marketplace_seller' ? ' · marketplace seller' : result.sellerType === 'retailer' ? ' · retailer seller' : ''}` : 'Seller not identified';
    appendCell(row, [sellerLabel, result?.availability || '—'].filter(Boolean).join(' · '));
    appendCell(row, result?.delivery || (primary.request.pincode ? 'Pincode delivery not confirmed' : 'Not provided'));
    const sourceCell = node('td');
    if (result?.retrievedAt) sourceCell.append(node('span', localTime(result.retrievedAt)));
    else sourceCell.append(node('span', 'Waiting'));
    if (result?.url) sourceCell.append(document.createElement('br'), link('Product page ↗', result.url));
    if (result?.reason) sourceCell.append(document.createElement('br'), node('small', result.reason));
    row.append(sourceCell); body.append(row);
  }
  table.append(body);
}

function renderStore(id, name, best, focus) {
  const result = primary.rows.get(id);
  const tile = node('article', null, 'retailer' + (id === best ? ' best' : ''));
  const top = node('div', null, 'retailer-top'); top.append(node('h3', name)); tile.append(top);
  if (!result) {
    top.append(node('span', primary.progress.has(id) ? 'Checking' : 'Waiting', 'badge'));
    tile.append(node('p', primary.progress.get(id) ?? 'Waiting to start'));
    return tile;
  }
  top.append(node('span', statusLabel[result.status] ?? result.status, 'badge' + (result.status === 'ok' ? ' green' : '')));
  if (result.stale) tile.append(node('p', result.refreshIssue ? `Previous verified result · refresh issue: ${result.refreshIssue}` : 'Previous verified result · refreshing now', 'stale-note'));
  const pricing = quote(result, cards);
  if (pricing) {
    tile.append(node('div', money(pricing.effective), 'price'), node('p', result.stale ? 'Last verified effective price' : 'Effective price', 'price-line'));
    if (primary.budget && pricing.effective > primary.budget) tile.append(node('p', `${money(pricing.effective - primary.budget)} over budget`, 'price-line'));
    const lines = [['Listed price', money(result.listedPrice)]];
    if (result.fee != null && result.fee > 0) lines.push(['Mandatory fee', `+ ${money(result.fee)}`]);
    if (pricing.winner) lines.push([`Instant discount · ${[pricing.winner.card.product, pricing.winner.card.bank].filter(Boolean).join(' ')}`, `− ${money(pricing.winner.discount)}`]);
    lines.push(['Effective price', money(pricing.effective)]);
    if (result.headlinePrice != null) lines.push(['Conditional headline', money(result.headlinePrice)]);
    if (result.mrp != null) lines.push(['MRP', money(result.mrp)]);
    if (result.discountPct != null) lines.push(['Listed discount vs MRP', `${result.discountPct.toFixed(2)}%`]);
    const breakdown = detailList(lines); breakdown.classList.add('price-breakdown');
    const effectiveIndex = lines.findIndex(([label]) => label === 'Effective price');
    breakdown.children[effectiveIndex * 2].classList.add('effective-row'); breakdown.children[effectiveIndex * 2 + 1].classList.add('effective-row');
    tile.append(breakdown);
    if (result.seller) tile.append(node('p', `Seller: ${result.seller}${result.sellerType === 'marketplace_seller' ? ' · marketplace seller' : result.sellerType === 'retailer' ? ' · retailer seller' : ''}`, 'price-line'));
    if (result.availability) tile.append(node('p', `Availability: ${result.availability}`, 'price-line'));
    if (result.delivery) tile.append(node('p', result.delivery, 'price-line'));
    if (result.colourVariant) tile.append(node('p', `Colour on listing: ${result.colourVariant}`, 'price-line'));
  }
  if (result.reason) tile.append(node('p', result.reason, 'price-line'));
  if (result.url) tile.append(link('Open retailer page ↗', result.url));
  if (result.retrievedAt) tile.append(node('p', `${result.stale ? 'Last checked' : 'Checked'} ${localTime(result.retrievedAt)}`, 'price-line'));
  if (pricing || result.evidence || result.runId || result.diagnostic || result.fetchCheck) {
    const detail = node('details'); detail.append(node('summary', 'Evidence and diagnostics'));
    if (result.title) detail.append(node('p', result.title));
    if (result.matchConfidence != null) detail.append(node('p', `Variant match confidence: ${result.matchConfidence}% · ${result.matchConfidenceLabel}${result.matchConfidencePassed ? '' : ' · below the 85% threshold; excluded from price recommendations'}`));
    if (result.evidence) detail.append(node('blockquote', result.evidence));
    if (result.fetchCheck?.title) detail.append(node('p', `TinyFetch page: ${result.fetchCheck.title}`));
    if (result.fetchCheck?.evidence) detail.append(node('blockquote', result.fetchCheck.evidence.slice(0, 600)));
    if (result.diagnostic) detail.append(detailList([
      ['Stage', result.diagnostic.stage || 'Unknown'], ['Duration', result.diagnostic.durationMs == null ? '—' : `${result.diagnostic.durationMs} ms`],
      ['Failure category', result.diagnostic.category || '—'], ['HTTP status', result.diagnostic.httpStatus ?? '—'], ['Run ID', result.diagnostic.runId || result.runId || '—']
    ]));
    if (result.sellerOptions?.length) {
      const sellers = node('details'); sellers.append(node('summary', `Other exact in-stock sellers (${result.sellerOptions.length})`));
      const table = node('table'); const head = node('tr');
      for (const label of ['Seller', 'Listed price', 'Delivery', 'Source and evidence']) { const th = node('th', label); th.scope = 'col'; head.append(th); }
      const thead = node('thead'); thead.append(head); table.append(thead); const body = node('tbody');
      result.sellerOptions.forEach(option => {
        const row = node('tr'); row.append(node('td', option.seller), node('td', money(option.listedPrice)), node('td', option.delivery || 'Not shown'));
        const source = node('td'); source.append(link('Open listing ↗', option.url), document.createElement('br'), node('small', `${localTime(result.retrievedAt)} · ${option.evidence}`)); row.append(source); body.append(row);
      });
      table.append(body); sellers.append(table); detail.append(sellers);
    }
    if (result.runId && /^[a-z0-9_-]{5,80}$/i.test(result.runId)) detail.append(link('TinyAgent run ↗', 'https://agent.tinyfish.ai/runs/' + encodeURIComponent(result.runId)));
    tile.append(detail);
  }
  if (pricing) tile.append(offerDetail(result, pricing));
  if (pricing) {
    const why = node('details'); why.append(node('summary', 'Why this deal?'));
    why.append(detailList([
      ['Listed price', money(pricing.basis.listedPrice)],
      ['Mandatory fees', pricing.basis.mandatoryFee ? `+ ${money(pricing.basis.mandatoryFee)}` : money(0)],
      ['Eligible instant discount', pricing.basis.instantDiscount ? `− ${money(pricing.basis.instantDiscount)}` : 'None verified for selected cards'],
      ['Effective price', money(pricing.basis.effectivePrice)]
    ]));
    why.append(node('p', pricing.basis.assumptions.join(' ')));
    tile.append(why);
  }
  if (result.watchToken && primary.done && result.status === 'ok') tile.append(watchControl(result));
  if (primary.done && canRetry(result)) {
    const retry = node('button', 'Retry this retailer', 'secondary retry-button');
    retry.disabled = busy; retry.onclick = () => retryRetailer(id); tile.append(retry);
  }
  if (focus?.has(id)) for (const details of tile.querySelectorAll('details')) details.open = focus.get(id).has(details.firstElementChild.textContent);
  tile.dataset.retailer = id;
  return tile;
}

function render() {
  $('compare').disabled = busy || !configured;
  $('discover').disabled = busy || !configured;
  $('refresh').disabled = busy || !configured;
  $('storage-button').disabled = busy || !configured;
  if (!primary) return;
  $('results').hidden = false; $('empty-state').hidden = true;
  const verified = [...primary.rows.values()].filter(result => ['ok', 'partial'].includes(result.status) && quote(result, cards));
  const byEffective = [...verified].sort((a, b) => quote(a, cards).effective - quote(b, cards).effective);
  const best = byEffective[0];
  const listed = [...verified].sort((a, b) => a.listedPrice - b.listedPrice)[0];
  $('product-summary').textContent = `${primary.request.model} · ${primary.request.ram == null ? 'RAM not specified' : primary.request.ram + ' GB RAM'} · ${primary.request.storage} GB · ${primary.request.colour}`;
  renderComparisonTable();
  const allTimeout = primary.done && primary.rows.size === 4 && [...primary.rows.values()].every(result => ['timed_out', 'execution_unknown'].includes(result.status));
  if (allTimeout) {
    $('summary').textContent = 'Verification timed out at every retailer. The product may still be available; retry a retailer when ready.';
  } else if (!primary.done) {
    $('summary').textContent = `${primary.rows.size} of ${primary.expectedCount ?? 4} retailer checks finished`;
  } else if (!best) {
    $('summary').textContent = 'No exact in-stock variant has a verified price.';
  } else {
    const tradeoffs = [];
    if (best.sellerType === 'marketplace_seller' && best.seller) tradeoffs.push(`sold by marketplace seller ${best.seller}`);
    if (best.delivery && /\b(?:delayed|later than|delivery may take longer)\b/i.test(best.delivery)) tradeoffs.push(best.delivery);
    $('summary').textContent = `Best effective price: ${best.name} ${money(quote(best, cards).effective)} · Lowest listed: ${listed.name} ${money(listed.listedPrice)} · ${verified.length} verified${tradeoffs.length ? ` · Trade-off: ${tradeoffs.join('; ')}` : ''}`;
  }
  const focus = new Map([...$('retailers').children].map(tile => [tile.dataset.retailer, new Set([...tile.querySelectorAll('details[open]')].map(detail => detail.firstElementChild.textContent))]));
  $('retailers').replaceChildren(...stores.map(([id, name]) => renderStore(id, name, primary.done ? best?.retailer : null, focus)));
  $('csv').disabled = $('json').disabled = !primary.done || !primary.rows.size;
  $('insights').hidden = !primary.done;
  if (primary.done) { renderChart(); renderStorage(); }
}

function renderChart() {
  const entries = history.filter(point => point.key === key(primary.request));
  const container = $('history'); container.replaceChildren();
  if (!entries.length) { container.append(node('p', 'History starts after a fresh in-stock price is verified.')); return; }
  const canvas = node('canvas', null, 'chart'); canvas.width = 760; canvas.height = 230;
  canvas.setAttribute('role', 'img'); canvas.setAttribute('aria-label', 'Listed price history. Use the timestamped observations below for exact values.');
  const ctx = canvas.getContext('2d');
  if (!ctx) { container.append(node('p', 'Price history chart is unavailable in this browser.')); return; }
  const chartWrap = node('div', null, 'chart-wrap');
  const tooltip = node('div', null, 'chart-tooltip'); tooltip.hidden = true; tooltip.setAttribute('role', 'status'); tooltip.setAttribute('aria-live', 'polite');
  chartWrap.append(canvas, tooltip);
  const high = Math.max(...entries.map(entry => entry.price)), low = Math.min(...entries.map(entry => entry.price));
  const times = entries.map(entry => Date.parse(entry.time));
  const start = Math.min(...times), span = Math.max(1, Math.max(...times) - start);
  const left = 112, right = 746, top = 16, bottom = 196;
  const y = value => high === low ? (top + bottom) / 2 : bottom - (value - low) / (high - low) * (bottom - top);
  const x = when => entries.length === 1 ? (left + right) / 2 : left + (Date.parse(when) - start) / span * (right - left);
  const plotted = [];
  ctx.font = '13px system-ui';
  for (const price of new Set([low, (high + low) / 2, high])) {
    ctx.strokeStyle = '#e4e4df'; ctx.fillStyle = '#686868'; ctx.beginPath(); ctx.moveTo(left, y(price)); ctx.lineTo(right, y(price)); ctx.stroke(); ctx.fillText(money(price), 2, y(price) + 5);
  }
  const legend = node('div', null, 'legend');
  stores.forEach(([id, name], index) => {
    const points = entries.filter(entry => entry.retailer === id);
    if (!points.length) return;
    const control = node('label', null, 'series-control'); const checkbox = node('input'); checkbox.type = 'checkbox'; checkbox.checked = !hiddenSeries.has(id);
    checkbox.addEventListener('change', () => { checkbox.checked ? hiddenSeries.delete(id) : hiddenSeries.add(id); renderChart(); });
    const dot = node('span', null, 'dot'); dot.style.setProperty('--series-colour', chartColours[index]);
    control.append(checkbox, dot, document.createTextNode(name)); legend.append(control);
    if (hiddenSeries.has(id)) return;
    ctx.strokeStyle = ctx.fillStyle = chartColours[index]; ctx.lineWidth = 2; ctx.beginPath();
    points.forEach((point, pointIndex) => pointIndex ? ctx.lineTo(x(point.time), y(point.price)) : ctx.moveTo(x(point.time), y(point.price)));
    ctx.stroke();
    for (const point of points) {
      const plottedPoint = { ...point, x: x(point.time), y: y(point.price), retailer: name, colour: chartColours[index] };
      plotted.push(plottedPoint);
      ctx.beginPath(); ctx.arc(plottedPoint.x, plottedPoint.y, 4, 0, 2 * Math.PI); ctx.fill();
    }
  });
  let tooltipTimeout;
  const showTooltip = event => {
    if (!plotted.length) return;
    clearTimeout(tooltipTimeout);
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const px = (event.clientX - rect.left) * canvas.width / rect.width;
    const py = (event.clientY - rect.top) * canvas.height / rect.height;
    const point = nearestChartPoint(plotted, px, py, 20);
    if (!point) { tooltip.hidden = true; return; }
    tooltip.replaceChildren(node('strong', `${point.retailer} · ${money(point.price)}`), node('span', localTime(point.time)));
    tooltip.style.setProperty('--series-colour', point.colour);
    const wrapRect = chartWrap.getBoundingClientRect();
    const anchorX = rect.left - wrapRect.left + point.x * rect.width / canvas.width;
    const anchorY = rect.top - wrapRect.top + point.y * rect.height / canvas.height;
    tooltip.style.left = `${Math.max(8, Math.min(wrapRect.width - 190, anchorX))}px`;
    tooltip.style.top = `${Math.max(8, anchorY - 48)}px`;
    tooltip.hidden = false;
  };
  canvas.addEventListener('pointermove', showTooltip);
  canvas.addEventListener('pointerdown', event => { if (event.pointerType === 'touch') showTooltip(event); });
  canvas.addEventListener('pointerleave', event => { if (event.pointerType !== 'touch') tooltip.hidden = true; });
  canvas.addEventListener('pointerup', event => {
    if (event.pointerType === 'touch' && !tooltip.hidden) tooltipTimeout = setTimeout(() => { tooltip.hidden = true; }, 4500);
  });
  const observations = node('details'); observations.append(node('summary', 'View timestamped observations'));
  const table = node('table'); const head = node('tr');
  for (const label of ['Retailer', 'Listed price', 'Observed']) { const th = node('th', label); th.scope = 'col'; head.append(th); }
  const thead = node('thead'); thead.append(head); table.append(thead);
  const body = node('tbody');
  entries.slice().sort((a, b) => Date.parse(b.time) - Date.parse(a.time)).forEach(point => {
    const row = node('tr'); row.append(node('td', stores.find(([id]) => id === point.retailer)?.[1] ?? point.retailer), node('td', money(point.price)), node('td', localTime(point.time)));
    const td = row.firstElementChild;
    if (point.source) td.append(document.createTextNode(' '), link('Source ↗', point.source));
    body.append(row);
  });
  table.append(body); observations.append(table);
  container.append(chartWrap, legend, observations);
}

function renderStorage() {
  const container = $('storage-results'); container.replaceChildren();
  if (!secondary) return;
  if (!secondary.done) { container.append(node('p', `${secondary.rows.size} of 4 retailer checks finished`)); return; }
  const table = node('table'); const head = node('tr');
  for (const label of ['Retailer', 'Lower variant', 'Higher variant', 'Extra GB', 'Listed difference', 'Listed / extra GB', 'Effective difference', 'Effective / extra GB']) { const th = node('th', label); th.scope = 'col'; head.append(th); }
  const thead = node('thead'); thead.append(head); table.append(thead); const body = node('tbody');
  for (const [id, name] of stores) {
    const separate = secondary.rows.get(id), initial = primary.rows.get(id);
    const pair = [initial, separate].sort((a, b) => (a?.request.storage ?? 0) - (b?.request.storage ?? 0));
    const [lower, higher] = pair; const delta = storageDelta(lower, higher, cards); const row = node('tr');
    row.append(node('td', name));
    row.append(node('td', lower?.status === 'ok' ? money(lower.listedPrice) : statusLabel[lower?.status] ?? 'Unavailable'));
    row.append(node('td', higher?.status === 'ok' ? money(higher.listedPrice) : statusLabel[higher?.status] ?? 'Unavailable'));
    row.append(node('td', delta ? String(delta.extraGB) : '—'));
    row.append(node('td', delta ? money(delta.listedDifference) : '—'));
    row.append(node('td', delta ? money(delta.perGB) : '—'));
    row.append(node('td', delta ? money(delta.effectiveDifference) : '—'));
    row.append(node('td', delta ? money(delta.effectivePerGB) : '—'));
    if (lower?.url) row.children[1].append(document.createTextNode(' '), link('↗', lower.url));
    if (higher?.url) row.children[2].append(document.createTextNode(' '), link('↗', higher.url));
    if (lower?.retrievedAt) row.children[1].append(document.createElement('br'), node('small', localTime(lower.retrievedAt)));
    if (higher?.retrievedAt) row.children[2].append(document.createElement('br'), node('small', localTime(higher.retrievedAt)));
    body.append(row);
  }
  table.append(body); container.append(table);
}

async function* readSSE(body) {
  const reader = body.getReader(); const decoder = new TextDecoder(); let buffer = '';
  const decodeBlock = block => {
    if (block.trimStart().startsWith(':')) return null;
    const data = block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).replace(/^ /, '')).join('\n');
    if (!data) return null;
    try { return JSON.parse(data); } catch { throw new Error('Argus received malformed comparison progress.'); }
  };
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      let separator;
      while ((separator = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, separator); buffer = buffer.slice(separator + 2);
        const event = decodeBlock(block); if (event) yield event;
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) { const event = decodeBlock(buffer); if (event) yield event; }
  } finally { reader.releaseLock(); }
}

function mergeResult(lane, result, preservePrevious = false) {
  const previous = lane.rows.get(result.retailer);
  if (preservePrevious && previous?.status === 'ok' && result.status !== 'ok') {
    lane.refreshFailures ??= new Map(); lane.refreshFailures.set(result.retailer, result);
    lane.rows.set(result.retailer, { ...previous, stale: true, refreshIssue: result.reason });
    return;
  }
  lane.rows.set(result.retailer, result);
  capture(result);
}

async function consumeResponse(response, lane, { route = '/api/compare', retailerId = null, preservePrevious = false } = {}) {
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    if (data.category === 'authentication_error') setConnection('authentication_failed');
    if (data.category === 'temporarily_unavailable' || data.category === 'rate_limited') setConnection('service_unavailable');
    throw new Error(data.error || 'The request could not be completed.');
  }
  for await (const event of readSSE(response.body)) {
    if (event.type === 'progress') lane.progress.set(event.retailer, event.message);
    if (event.type === 'result') { lane.request = event.result.request; mergeResult(lane, event.result, preservePrevious); }
    if (event.type === 'complete') lane.done = true;
    if (event.type !== 'progress' || route !== '/api/retry') render();
  }
  if (!lane.done) throw new Error('The connection ended before the retailer checks finished.');
  if ([...lane.rows.values()].some(result => ['ok', 'stock_unknown', 'partial'].includes(result.status))) recentComparisons.set(key(lane.request), { at: Date.now(), lane });
  if (retailerId) lane.progress.delete(retailerId);
}

async function compare(request, budget, alternative = false, refresh = false) {
  if (busy) return;
  notice('');
  const cached = recentComparisons.get(key(request));
  if (!refresh && cached && Date.now() - cached.at < 180000) {
    const lane = { ...cached.lane, budget }; if (alternative) secondary = lane; else { primary = lane; secondary = undefined; }
    render(); return;
  }
  busy = true;
  const prior = !alternative && refresh ? primary : null;
  const lane = { request, budget, rows: prior ? new Map([...prior.rows].map(([id, result]) => [id, { ...result, stale: result.status === 'ok' || result.stale }])) : new Map(), progress: new Map(), done: false, expectedCount: 4 };
  if (alternative) secondary = lane; else { primary = lane; secondary = undefined; }
  render();
  try {
    const response = await fetch('/api/compare', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...request, fresh: refresh }) });
    await consumeResponse(response, lane, { preservePrevious: Boolean(prior) });
  } catch (error) {
    notice(error.message);
    for (const [id, name] of stores) if (!lane.rows.has(id)) lane.rows.set(id, { retailer: id, name, request, status: 'temporarily_unavailable', reason: error.message, offers: [] });
  } finally { lane.done = true; busy = false; render(); }
}

async function retryRetailer(retailerId) {
  if (busy || !primary) return;
  const prior = primary; busy = true; notice('');
  const lane = { ...prior, rows: new Map(prior.rows), progress: new Map(), done: false, expectedCount: 1 };
  primary = lane; render();
  try {
    const response = await fetch('/api/retry', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...lane.request, retailerId }) });
    await consumeResponse(response, lane, { route: '/api/retry', retailerId });
  } catch (error) { notice(error.message); lane.done = true; }
  finally { busy = false; lane.done = true; render(); }
}

function exportResults(type) {
  if (!primary?.rows.size) return;
  const rows = buildExportRows([primary, secondary], cards);
  const data = type === 'json' ? buildJSON(rows) : buildCSV(rows);
  const url = URL.createObjectURL(new Blob([data], { type: type === 'json' ? 'application/json' : 'text/csv;charset=utf-8' }));
  const anchor = node('a'); anchor.href = url; anchor.download = exportFilename(type); anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function showCards() {
  const list = $('cards');
  list.replaceChildren(...cards.map((card, index) => {
    const label = [card.product, card.bank, card.type].filter(Boolean).join(' · ');
    const button = node('button', `${label} ×`); button.setAttribute('aria-label', `Remove ${label}`);
    button.onclick = () => { cards.splice(index, 1); persistCards(); showCards(); };
    return button;
  }));
  render();
}

function persistCards() { try { sessionStorage.setItem('argus.cards', JSON.stringify(cards)); } catch {} }

function setActiveOption(index) {
  const options = [...$('suggestions').querySelectorAll('[role=option]')];
  activeSuggestion = options.length ? (index + options.length) % options.length : -1;
  options.forEach((option, i) => { option.setAttribute('aria-selected', String(i === activeSuggestion)); });
  options[activeSuggestion]?.scrollIntoView({ block: 'nearest' });
}

function closeSuggestions() { $('suggestions').hidden = true; $('model').setAttribute('aria-expanded', 'false'); activeSuggestion = -1; }

function renderSuggestions(data, query) {
  const container = $('suggestions'); container.replaceChildren();
  const products = data.products ?? [];
  products.forEach((product, index) => {
    const button = node('button', null, 'suggestion'); button.type = 'button'; button.role = 'option'; button.id = `suggestion-${index}`; button.setAttribute('aria-selected', 'false');
    const copy = node('span', null, 'suggestion-copy'); copy.append(node('strong', product.model), node('small', product.snippet || (() => { try { return new URL(product.url).hostname.replace(/^www\./, ''); } catch { return 'Search result'; } })()));
    button.append(copy, node('span', '↗', 'suggestion-arrow'));
    button.addEventListener('mousedown', event => event.preventDefault()); button.addEventListener('click', () => selectProduct(product, data.intent));
    container.append(button);
  });
  if (!products.length) {
    const manual = node('button', null, 'suggestion'); manual.type = 'button'; manual.role = 'option'; manual.setAttribute('aria-selected', 'false');
    const copy = node('span', null, 'suggestion-copy'); copy.append(node('strong', `Enter “${data.intent.model || query}” manually`), node('small', 'No product page was found. You can enter a variant yourself.'));
    manual.append(copy, node('span', '→', 'suggestion-arrow')); manual.addEventListener('mousedown', event => event.preventDefault());
    manual.addEventListener('click', () => selectProduct({ model: data.intent.model, title: data.intent.model, url: null, snippet: '' }, data.intent)); container.append(manual);
  }
  container.hidden = false; $('model').setAttribute('aria-expanded', 'true'); setActiveOption(0);
}

async function discover(query, immediate = false) {
  const trimmed = query.trim(); if (trimmed.length < 2 || !configured) return;
  discoveryController?.abort(); discoveryController = new AbortController(); const controller = discoveryController;
  const cached = discoveryCache.get(trimmed.toLowerCase());
  if (cached && Date.now() - cached.time < 180000) { renderSuggestions(cached.data, trimmed); return; }
  if (!immediate) { $('suggestions').replaceChildren(node('p', 'Searching product pages…', 'suggestion-loading')); $('suggestions').hidden = false; $('model').setAttribute('aria-expanded', 'true'); }
  try {
    const response = await fetch('/api/discover', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: trimmed }), signal: controller.signal });
    const data = await response.json();
    if (!response.ok) {
      if (data.category === 'authentication_error') setConnection('authentication_failed');
      else if (['temporarily_unavailable', 'rate_limited'].includes(data.category)) setConnection('service_unavailable');
      throw new Error(data.error || 'Product search is unavailable.');
    }
    providerVerified = true; setConnection('verified'); discoveryCache.set(trimmed.toLowerCase(), { time: Date.now(), data }); renderSuggestions(data, trimmed);
  } catch (error) {
    if (error.name === 'AbortError') return;
    notice(error.message); closeSuggestions();
  }
}

function clearSelectedProduct() {
  variantController?.abort();
  selectedProduct = null; selectedIntent = null; discoveredVariants = null;
  $('product-model').value = ''; $('variant-panel').hidden = true; $('variant-options').hidden = true;
  $('variant-options').replaceChildren(); $('discovery-source').hidden = true; $('variant-message').hidden = true;
  $('ram').value = ''; $('storage').value = ''; $('colour').value = 'Any colour';
}

function chooseChip(input, value) { input.value = String(value); input.dispatchEvent(new Event('change', { bubbles: true })); }

function swatchColor(label) {
  const value = label.toLowerCase();
  if (/black|midnight|space/.test(value)) return '#252525';
  if (/white|snow|starlight|silver|natural|pearl/.test(value)) return '#efefeb';
  if (/blue|navy|ocean/.test(value)) return '#496c9e';
  if (/grey|gray|graphite|titanium/.test(value)) return '#858580';
  if (/gold|yellow/.test(value)) return '#c5a85b';
  if (/green/.test(value)) return '#648270';
  if (/pink/.test(value)) return '#d994a4';
  if (/purple/.test(value)) return '#82709b';
  if (/red|orange/.test(value)) return '#bb5947';
  return '#c8c8c2';
}

function renderVariantOptions(variants, intent) {
  const container = $('variant-options'); container.replaceChildren();
  if (!variants) { container.hidden = true; return; }
  const group = (title, values, onSelect, color = false) => {
    if (!values.length) return;
    const row = node('div', null, 'option-group'); row.append(node('span', title));
    for (const value of values) {
      const button = node('button', null, `option-chip${color ? ' colour-chip' : ''}`); button.type = 'button'; button.textContent = String(value);
      if (color) { const swatch = node('span', null, 'swatch'); swatch.style.setProperty('--swatch', swatchColor(value)); button.prepend(swatch); button.setAttribute('aria-label', value); }
      button.addEventListener('click', () => onSelect(value)); row.append(button);
    }
    container.append(row);
  };
  group('Storage', variants.storageValues.map(value => `${value} GB`), value => chooseChip($('storage'), Number(value.replace(/\D/g, ''))));
  group('RAM', variants.ramValues.map(value => `${value} GB`), value => chooseChip($('ram'), Number(value.replace(/\D/g, ''))));
  if (variants.colours.length) {
    const row = node('div', null, 'option-group'); row.append(node('span', 'Official colour'));
    const any = node('button', 'Any colour', 'option-chip'); any.type = 'button'; any.addEventListener('click', () => chooseChip($('colour'), 'Any colour')); row.append(any);
    for (const value of variants.colours) {
      const button = node('button', null, 'option-chip colour-chip'); button.type = 'button'; button.setAttribute('aria-label', value);
      const swatch = node('span', null, 'swatch'); swatch.style.setProperty('--swatch', swatchColor(value)); button.append(swatch, document.createTextNode(value));
      button.addEventListener('click', () => chooseChip($('colour'), value)); row.append(button);
    }
    container.append(row);
    if (intent.colour) $('variant-message').textContent = `Choose the exact colour label from this source for “${intent.colour}”, or keep Any colour.`;
  }
  container.hidden = !container.children.length;
  $('variant-message').hidden = !$('variant-message').textContent;
}

async function selectProduct(product, intent) {
  discoveryController?.abort(); variantController?.abort(); variantController = new AbortController(); closeSuggestions(); selectedProduct = product; selectedIntent = intent; discoveredVariants = null;
  $('product-model').value = product.model; $('variant-heading').textContent = product.model;
  $('model').value = product.model; $('variant-panel').hidden = false; $('variant-message').hidden = true; $('variant-message').textContent = '';
  $('ram').value = intent.ram ?? ''; $('storage').value = intent.storage ?? ''; $('colour').value = intent.colour ?? 'Any colour';
  $('variant-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  if (!product.url) { $('variant-message').textContent = 'Enter the configuration manually. Product pages could not be verified.'; $('variant-message').hidden = false; return; }
  $('discovery-source').replaceChildren(node('span', 'Reading product options from '));
  $('discovery-source').append(link(product.url.replace(/^https?:\/\//, '').split('/')[0], product.url)); $('discovery-source').hidden = false;
  $('variant-message').textContent = 'Checking published configurations…'; $('variant-message').hidden = false;
  try {
    const response = await fetch('/api/discover-variants', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: product.url }), signal: variantController.signal });
    const data = await response.json(); if (!response.ok) throw new Error(data.error || 'Could not read product options.');
    discoveredVariants = data.variants;
    if (discoveredVariants) {
      renderVariantOptions(discoveredVariants, intent);
      $('variant-message').textContent = data.warning ?? (discoveredVariants.configurationEvidence.length ? 'Configurations below were extracted from this source. Check the exact combination before comparing.' : 'Configuration lists were not clear on this page; manual entry is available.');
      if (intent.colour && discoveredVariants.colours.length) $('variant-message').textContent += ` Choose the official colour label matching “${intent.colour}” or keep your typed value.`;
    } else $('variant-message').textContent = data.warning || 'Enter the specifications manually.';
    $('variant-message').hidden = false;
  } catch (error) {
    if (error.name === 'AbortError') return;
    $('variant-message').textContent = `${error.message} You can still enter the specifications manually.`; $('variant-message').hidden = false;
  }
}

function validateDiscoveredVariant(request) {
  const variants = discoveredVariants;
  if (!variants) return true;
  const unsupported = [];
  if (variants.storageValues.length && !variants.storageValues.includes(request.storage)) unsupported.push('storage');
  if (request.ram != null && variants.ramValues.length && !variants.ramValues.includes(request.ram)) unsupported.push('RAM');
  if (request.colour !== 'Any colour' && variants.colours.length && !variants.colours.some(value => value.toLowerCase() === request.colour.toLowerCase())) unsupported.push('colour');
  const combinations = variants.configurationEvidence.filter(line => /\b\d{1,3}\s*GB\s*(?:RAM|memory)\b/i.test(line) && [...line.matchAll(/\b\d+(?:\.\d+)?\s*(?:TB|GB)\b/ig)].length > 1);
  if (combinations.length) {
    const hasCombination = combinations.some(line => {
      const normalized = line.toLowerCase().replace(/\b(1|2|4)\s*tb\b/g, (_, size) => `${Number(size) * 1024}gb`).replace(/\s+/g, ' ').replace(/(\d)\s+(gb|tb)\b/g, '$1$2');
      return normalized.includes(`${request.storage}gb`) && (request.ram == null || normalized.includes(`${request.ram}gb`));
    });
    if (!hasCombination) unsupported.push('RAM and storage combination');
  }
  if (!unsupported.length) return true;
  const message = `The selected ${unsupported.join(', ')} was not listed in the source options. Choose a shown option or use manual entry.`;
  const okay = window.confirm(`${message}\n\nContinue with a manual retailer verification?`);
  if (!okay) notice(message);
  return okay;
}

function resetSearch() { clearSelectedProduct(); $('model').focus(); $('model').scrollIntoView({ behavior: 'smooth', block: 'center' }); }

$('model').addEventListener('input', () => {
  const query = $('model').value;
  $('clear-query').hidden = !query;
  if (selectedProduct && query !== selectedProduct.model) clearSelectedProduct();
  closeSuggestions(); clearTimeout(discoveryTimer); discoveryController?.abort();
  if (query.trim().length < 2) return;
  discoveryTimer = setTimeout(() => discover(query), 380);
});
$('model').addEventListener('keydown', event => {
  if ($('suggestions').hidden) { if (event.key === 'Enter' && !selectedProduct) { event.preventDefault(); discover($('model').value, true); } return; }
  const options = [...$('suggestions').querySelectorAll('[role=option]')];
  if (event.key === 'ArrowDown') { event.preventDefault(); setActiveOption(activeSuggestion + 1); }
  if (event.key === 'ArrowUp') { event.preventDefault(); setActiveOption(activeSuggestion - 1); }
  if (event.key === 'Escape') closeSuggestions();
  if (event.key === 'Enter' && options[activeSuggestion]) { event.preventDefault(); options[activeSuggestion].click(); }
});
$('model').addEventListener('blur', () => setTimeout(closeSuggestions, 140));
$('discover').onclick = () => discover($('model').value, true);
$('clear-query').onclick = () => { $('model').value = ''; $('clear-query').hidden = true; clearSelectedProduct(); closeSuggestions(); $('model').focus(); };
$('edit-product').onclick = resetSearch;

$('compare-form').addEventListener('submit', event => {
  event.preventDefault();
  if (!selectedProduct) { discover($('model').value, true); notice('Choose a product from the evidence-backed suggestions first.'); return; }
  const request = {
    model: $('product-model').value, ram: $('ram').value, storage: $('storage').value,
    colour: $('colour').value || 'Any colour', pincode: event.currentTarget.elements.pincode.value
  };
  if (!request.storage) { notice('Choose a storage size before comparing.'); $('storage').focus(); return; }
  if (!validateDiscoveredVariant({ ...request, ram: request.ram === '' ? null : Number(request.ram), storage: Number(request.storage) })) return;
  const budget = parseINR(event.currentTarget.elements.budget.value);
  compare({ ...request, storage: Number(request.storage), ram: request.ram === '' ? null : Number(request.ram) }, budget);
});
$('refresh').onclick = () => compare(primary.request, primary.budget, false, true);
$('storage-form').addEventListener('submit', event => {
  event.preventDefault(); if (!primary) return;
  const storage = Number(new FormData(event.currentTarget).get('storage'));
  if (storage === primary.request.storage) { notice('Choose a different storage size.'); return; }
  compare({ ...primary.request, storage }, primary.budget, true);
});
$('card-form').addEventListener('submit', event => {
  event.preventDefault();
  const card = Object.fromEntries(new FormData(event.currentTarget));
  card.bank = card.bank.trim(); card.product = card.product.trim();
  const duplicate = cards.some(existing => existing.bank.toLowerCase() === card.bank.toLowerCase() && existing.type === card.type && existing.product.toLowerCase() === card.product.toLowerCase());
  if (!card.bank || duplicate) { notice(duplicate ? 'That card is already in your session.' : 'Choose a bank or issuer.'); return; }
  if (cards.length >= 10) { notice('Remove a card before adding another.'); return; }
  cards.push(card); persistCards(); event.currentTarget.reset(); showCards(); notice('');
});
$('csv').onclick = () => exportResults('csv'); $('json').onclick = () => exportResults('json');
showCards(); render();
try {
  const response = await fetch('/api/config'); if (!response.ok) throw new Error();
  const config = await response.json(); configured = config.configured; providerVerified = config.verified;
  setConnection(config.status);
  if (!configured) notice('Add TINYFISH_API_KEY to .env and restart Argus to search live products.');
} catch { $('connection').textContent = 'Backend unavailable'; $('connection').classList.add('bad'); notice('The Argus server could not be reached.'); }
render();
