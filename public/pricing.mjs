export function parseINR(value) {
  if (typeof value === 'string') {
    const cleaned = value.trim().replace(/^(?:₹|INR\s*|Rs\.?\s*)/i, '').trim();
    if (!/^(?:\d+|\d{1,3}(?:,\d{3})+|\d{1,2}(?:,\d{2})+,\d{3})(?:\.\d{1,2})?$/.test(cleaned)) return null;
    value = Number(cleaned.replaceAll(',', ''));
  }
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100000000 ? value : null;
}

export const roundMoney = n => Math.round((n + Number.EPSILON) * 100) / 100;

function normalize(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function issuer(value) {
  const text = normalize(value).replace(/ bank$/, '');
  if (/\b(?:sbi|state bank of india)\b/.test(text)) return 'sbi';
  if (/\bhdfc\b/.test(text)) return 'hdfc';
  if (/\bicici\b/.test(text)) return 'icici';
  if (/\baxis\b/.test(text)) return 'axis';
  if (/\bkotak\b/.test(text)) return 'kotak';
  if (/\bidfc first\b/.test(text)) return 'idfc first';
  if (/\byes bank\b/.test(text)) return 'yes';
  if (/\bau small finance\b/.test(text)) return 'au small finance';
  return text;
}

const coBrandTerms = ['amazon pay', 'flipkart axis', 'flipkart sbi', 'swiggy hdfc', 'tata neu hdfc'];
function requiredCardProduct(offer) {
  const explicit = normalize(offer.cardProduct);
  if (explicit) return explicit;
  const bankText = normalize(offer.bank);
  return coBrandTerms.find(term => bankText.includes(term)) ?? '';
}

export function offerDiscount(offer, card, price, today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' })) {
  if (price == null) return { reason: 'Selling price unavailable' };
  if (offer.type !== 'instant') return { reason: 'Separate from the instant discount' };
  if (!offer.bank || !offer.cardType) return { reason: 'Eligible card is unclear' };
  const instrument = value => normalize(value).replace(/ card$/, '');
  if (issuer(card.bank) !== issuer(offer.bank) || instrument(card.type) !== instrument(offer.cardType)) {
    return { reason: 'Card does not match' };
  }
  const requiredProduct = requiredCardProduct(offer);
  if (requiredProduct && !normalize(`${card.product ?? ''} ${card.bank}`).includes(requiredProduct)) return { reason: 'Specific co-branded card required' };
  if (!offer.conditionsClear || !offer.evidence) return { reason: 'Offer conditions need confirmation' };
  if (offer.validUntil && offer.validUntil < today) return { reason: 'Offer expired' };
  if (offer.validFrom && offer.validFrom > today) return { reason: 'Offer has not started' };
  if (offer.minimum != null && price < offer.minimum) return { reason: 'Minimum spend unmet' };
  const discount = offer.amount ?? (offer.percent == null ? null : price * offer.percent / 100);
  if (discount == null || discount <= 0) return { reason: 'Discount amount is unclear' };
  return { amount: roundMoney(Math.min(price, discount, offer.cap ?? Infinity)) };
}

export function quote(result, cards) {
  const priceCanBeCompared = ['ok', 'stock_unknown', 'partial'].includes(result.status) && result.listedPrice != null && result.priceVerified !== false;
  if (!priceCanBeCompared) return null;
  const options = cards.map(card => {
    const eligible = result.offers.map(offer => ({ offer, ...offerDiscount(offer, card, result.listedPrice) }))
      .filter(item => item.amount != null).sort((a, b) => b.amount - a.amount);
    return { card, offer: eligible[0]?.offer ?? null, discount: eligible[0]?.amount ?? 0 };
  }).sort((a, b) => b.discount - a.discount);
  const winner = options.find(option => option.discount > 0);
  const mandatoryFee = result.fee ?? 0;
  const instantDiscount = winner?.discount ?? 0;
  const effective = roundMoney(result.listedPrice + mandatoryFee - instantDiscount);
  const assumptions = [
    'Only the single largest verified eligible instant discount is subtracted.',
    'Cashback, EMI, exchange and conditional headline prices are excluded.'
  ];
  if (!result.offersVerified) assumptions.push('Offer terms were not verified; no conditional bank offer is deducted.');
  else if (!cards.length) assumptions.push('No payment card was selected; effective price uses the listed price and mandatory fees.');
  const basis = {
    currency: 'INR', listedPrice: result.listedPrice, mandatoryFee,
    instantDiscount, card: winner ? { ...winner.card } : null,
    offer: winner?.offer ?? null, effectivePrice: effective, assumptions
  };
  return {
    effective, winner, options, basis
  };
}

export function storageDelta(a, b, cards) {
  if (!a || !b || a.retailer !== b.retailer || a.request.storage >= b.request.storage) return null;
  if (!['model', 'ram', 'colour', 'pincode'].every(key => normalize(a.request[key]) === normalize(b.request[key]))) return null;
  if (a.status !== 'ok' || b.status !== 'ok') return null;
  if (/^any(?:\s+colour)?$/i.test(a.request.colour) && normalize(a.colourVariant) !== normalize(b.colourVariant)) return null;
  const lower = quote(a, cards);
  const higher = quote(b, cards);
  if (!lower || !higher) return null;
  const extraGB = b.request.storage - a.request.storage;
  const listedDifference = roundMoney(b.listedPrice - a.listedPrice);
  return {
    extraGB, listedDifference, perGB: roundMoney(listedDifference / extraGB),
    effectiveDifference: roundMoney(higher.effective - lower.effective),
    effectivePerGB: roundMoney((higher.effective - lower.effective) / extraGB)
  };
}
