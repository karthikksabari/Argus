import { quote } from './pricing.mjs';

export function buildExportRows(lanes, cards) {
  return lanes.filter(Boolean).flatMap(lane => [
    ...lane.rows.values(), ...(lane.refreshFailures?.values() ?? [])
  ]).map(result => {
    const { watchToken, ...safe } = result;
    const pricing = quote(result, cards);
    return {
      ...safe, effectivePrice: pricing?.effective ?? null,
      effectivePriceBasis: pricing?.basis ?? null, appliedOffer: pricing?.winner?.offer ?? null
    };
  });
}

const csvValue = input => {
  let value = typeof input === 'object' && input != null ? JSON.stringify(input) : String(input ?? '');
  if (typeof input === 'string' && /^[\s]*[=+@-]/.test(value)) value = "'" + value;
  return '"' + value.replaceAll('"', '""') + '"';
};

export function buildCSV(rows) {
  const headers = ['retailer', 'title', 'matchedVariant', 'status', 'listedPrice', 'mrp', 'discountPct', 'headlinePrice', 'fee', 'effectivePrice', 'effectivePriceBasis', 'seller', 'sellerType', 'sellerOptions', 'availability', 'delivery', 'colourVariant', 'matchConfidence', 'matchConfidenceLabel', 'matchConfidencePassed', 'url', 'retrievedAt', 'reason', 'evidence', 'diagnostic', 'request', 'offers', 'appliedOffer', 'priceRange', 'bundleIncluded', 'bundleContents'];
  return [headers.join(','), ...rows.map(row => headers.map(header => csvValue(row[header])).join(','))].join('\r\n');
}

export function buildJSON(rows) { return JSON.stringify(rows, null, 2); }

export function exportFilename(type, now = new Date()) {
  return `argus-${now.toISOString().replace(/[:.]/g, '-')}.${type}`;
}
