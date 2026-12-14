export function historyKey(request) {
  return [request.model.toLowerCase(), request.ram ?? '', request.storage, request.colour.toLowerCase(), request.pincode].join('|');
}

export function recordObservation(entries, result, limit = 300) {
  if (!['ok', 'partial'].includes(result?.status) || result.priceVerified === false || result.listedPrice == null || !result.retrievedAt) return entries;
  const key = historyKey(result.request);
  const identity = `${key}|${result.retailer}|${result.retrievedAt}`;
  if (entries.some(point => point.identity === identity || `${point.key}|${point.retailer}|${point.time}` === identity)) return entries;
  return [...entries, {
    identity, key, product: result.request.model,
    variant: { ram: result.request.ram, storage: result.request.storage, colour: result.colourVariant ?? result.request.colour },
    retailer: result.retailer, price: result.listedPrice, time: result.retrievedAt, source: result.url
  }].slice(-limit);
}

export function nearestChartPoint(points, x, y, radius = 18) {
  let nearest = null;
  let distance = radius;
  for (const point of points) {
    const candidateDistance = Math.hypot(point.x - x, point.y - y);
    if (candidateDistance <= distance) {
      nearest = point;
      distance = candidateDistance;
    }
  }
  return nearest;
}
