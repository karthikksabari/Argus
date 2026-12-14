const colourWords = [
  'black', 'white', 'blue', 'navy', 'silver', 'grey', 'gray', 'graphite', 'titanium',
  'gold', 'green', 'pink', 'purple', 'red', 'orange', 'yellow', 'brown', 'beige',
  'midnight', 'starlight', 'natural', 'space black', 'space grey', 'space gray',
  'phantom black', 'cloud white', 'pearl white', 'snow', 'cosmic orange'
];

const compact = value => String(value ?? '').normalize('NFKC').toLowerCase()
  .replace(/\b(1|2|4)\s*tb\b/g, (_, n) => `${Number(n) * 1024}gb`)
  .replace(/\b(\d+)\s*gb\b/g, '$1gb').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export function understandQuery(value) {
  let query = String(value ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (/^s\d{1,2}(?:\s*(?:fe|plus|ultra|edge))?$/i.test(query)) {
    query = `Samsung Galaxy ${query.replace(/\s+/g, '').replace(/(fe|plus|ultra|edge)$/i, ' $1')}`;
  } else {
    query = query.replace(/\bsamsung\s+(s\d{1,2})(?:\s*(fe|plus|ultra|edge))?\b/ig, (_, model, edition) => `Samsung Galaxy ${model}${edition ? ' ' + edition : ''}`);
    query = query.replace(/\biphone\b/i, match => /\bapple\s/i.test(query) ? match : 'Apple iPhone');
    query = query.replace(/\bmacbook\b/i, match => /\bapple\s/i.test(query) ? match : 'Apple MacBook');
    query = query.replace(/\bpixel\s+(\d)/i, 'Google Pixel $1');
  }
  const storageMatches = [...query.matchAll(/\b(\d+(?:\.\d+)?)\s*(TB|GB)\b/ig)].map(match => ({
    value: Math.round(Number(match[1]) * (match[2].toUpperCase() === 'TB' ? 1024 : 1)),
    index: match.index, end: match.index + match[0].length
  }));
  const explicitRam = query.match(/\b(\d+(?:\.\d+)?)\s*GB\s*(?:RAM|memory)\b/i);
  const explicitStorage = query.match(/\b(\d+(?:\.\d+)?)\s*(TB|GB)\s*(?:SSD|storage|ROM)\b/i);
  let ram = explicitRam ? Number(explicitRam[1]) : null;
  let storage = explicitStorage ? Math.round(Number(explicitStorage[1]) * (/TB/i.test(explicitStorage[2]) ? 1024 : 1)) : null;
  if (storage == null && storageMatches.length) storage = storageMatches.at(-1).value;
  if (ram == null && storageMatches.length > 1) ram = storageMatches[0].value;
  const color = colourWords.slice().sort((a, b) => b.length - a.length)
    .find(word => new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(query)) ?? null;
  const model = canonicalModel(query);
  return { query, model, ram: Number.isFinite(ram) ? ram : null, storage: Number.isFinite(storage) ? storage : null, colour: color };
}

export function canonicalModel(value) {
  const protectedValue = String(value ?? '').normalize('NFKC').replace(/\bblack\s+shark\b/ig, 'BlackShark').replace(/\s+/g, ' ').trim();
  let model = protectedValue
    .replace(/\([^)]*(?:\d+\s*(?:gb|tb)|ram|storage|black|white|blue|silver|grey|gray|green|pink)[^)]*\)/ig, ' ')
    .replace(/\b\d+(?:\.\d+)?\s*(?:gb|tb)\s*(?:ram|memory|ssd|storage|rom)?\b/ig, ' ')
    .replace(/\b\d+(?:\.\d+)?\s*(?:inch|inches|in)(?=\s|$|\W)/ig, ' ')
    .replace(/\b\d+(?:\.\d+)?\s*["″](?=\s|$|\W)/g, ' ')
    .replace(/\b(?:smartphone|mobile phone|laptop|notebook|tablet|with|ram|memory|ssd|storage|rom|wi\s?fi|5g|4g)\b/ig, ' ')
    .replace(/[|,:;–—-]+/g, ' ').replace(/\bApple\s+(?=M\d+\b)/ig, '').replace(/\s+/g, ' ').trim();
  for (const word of colourWords) model = model.replace(new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'ig'), ' ');
  return model.replace(/\bBlackShark\b/g, 'Black Shark').replace(/\s+/g, ' ').trim();
}

export function getPageText(page) {
  const content = page?.content ?? page?.markdown ?? page?.text ?? page?.body ?? '';
  return typeof content === 'string' ? content.slice(0, 120000) : '';
}

export function extractVariants(page, pageUrl = '') {
  const text = getPageText(page);
  const lines = text.split(/\r?\n/).map(line => line.replace(/[`*_>#]/g, '').trim()).filter(Boolean);
  const ramValues = new Set();
  const storageValues = new Set();
  const colours = new Set();
  const configurationEvidence = [];
  let section = '';
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const heading = line.match(/^(?:storage(?: options?)?|internal storage|ssd|rom|ram|memory|colou?rs?)\s*:?$/i)?.[0];
    if (heading) section = /^(?:storage(?: options?)?|internal storage|ssd|rom)$/i.test(heading.trim()) ? 'storage' : heading.toLowerCase();
    else if (/^(?:overview|features|specifications?|dimensions?|display|camera|battery|connectivity|network|warranty)\s*:?$/i.test(line)) section = '';
    const ram = line.match(/\b(\d{1,3})\s*GB\s*(?:RAM|memory)\b/i);
    if (ram) ramValues.add(Number(ram[1]));
    const explicitStorage = line.match(/\b(\d+(?:\.\d+)?)\s*(TB|GB)\s*(?:SSD|storage|ROM)\b/i);
    const capacities = [...line.matchAll(/\b(\d+(?:\.\d+)?)\s*(TB|GB)\b/ig)];
    const storageCapacities = explicitStorage ? [explicitStorage] : capacities.filter(match => {
      const after = line.slice(match.index + match[0].length);
      const before = line.slice(0, match.index);
      const followsRam = /^\s*(?:RAM|memory)\b/i.test(after);
      const lineHasRam = /\b(?:RAM|memory)\b/i.test(line);
      const labelledStorage = /\b(?:storage|internal storage|SSD|ROM)\b/i.test(line);
      return !followsRam && !lineHasRam && (section === 'storage' || labelledStorage || /\b(?:SSD|ROM)\b/i.test(before));
    });
    for (const match of storageCapacities.length > 0 ? [storageCapacities.at(-1)] : []) {
      storageValues.add(Math.round(Number(match[1]) * (/TB/i.test(match[2]) ? 1024 : 1)));
    }
    if ((ram || capacities.length > 1) && configurationEvidence.length < 20) configurationEvidence.push(line.slice(0, 240));
    for (const word of colourWords) {
      if (new RegExp(`\\b${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(line)) colours.add(word.replace(/\b\w/g, letter => letter.toUpperCase()));
    }
    const namedColourLine = /\b(?:colour|color|available in)\b/i.test(line);
    if (namedColourLine) {
      for (const next of lines.slice(Math.max(0, lines.indexOf(line) - 0), Math.min(lines.length, lines.indexOf(line) + 4))) {
        const named = next.match(/\b(?:[A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2}\s+)?(?:Black|White|Blue|Silver|Grey|Gray|Gold|Green|Pink|Purple|Red|Orange|Yellow|Natural|Midnight|Graphite|Titanium|Starlight)\b/g);
        named?.forEach(value => colours.add(value.trim()));
      }
    }
  }
  const title = String(page?.title ?? '').trim().slice(0, 180);
  return {
    title, sourceUrl: page?.final_url ?? page?.url ?? pageUrl,
    ramValues: [...ramValues].sort((a, b) => a - b),
    storageValues: [...storageValues].sort((a, b) => a - b),
    colours: [...colours].sort(),
    configurationEvidence: [...new Set(configurationEvidence)].slice(0, 8),
    evidence: text.slice(0, 2200)
  };
}

export function candidateProduct(title, url, snippet = '') {
  const raw = String(title ?? '').replace(/\s+/g, ' ').trim();
  const modelSource = raw
    .replace(/\s+#\s+.*$/, '')
    .replace(/\s*\/\s+.*$/, '')
    .replace(/\s+\|\s+.*$/, '')
    .replace(/\b(?:display\s+camera\s+specs?|camera\s+specs?|specs?|features?(?:\s*(?:&|and)\s*highlights?)?|highlights?|specifications?|reviews?|unboxing|hands[-\s]?on|buy(?:\s+online)?|price|offers?)\b.*$/i, '')
    .replace(/\b(?:laptops?|smartphones?|mobile\s+phones?)\b.*$/i, '')
    .replace(/\b(?:canadian\s+french|french\s+keyboard|applecare)\b.*$/i, '')
    .replace(/\b(?:samsung|apple|google)\s+(?:india|us|usa|uk|canada|australia)\b.*$/i, '');
  const model = canonicalModel(modelSource).replace(/\b(?:new|latest|official|price|offer|sale|buy online)\b/ig, '').replace(/\s+/g, ' ').trim();
  if (model.length < 3) return null;
  return { model, title: raw.slice(0, 180), url, snippet: String(snippet ?? '').trim().slice(0, 350) };
}

export function hasVariantEvidence(variants, request) {
  if (!variants.configurationEvidence.length) return true;
  const targetRam = request.ram == null ? null : `${request.ram}gb`;
  const targetStorage = `${request.storage}gb`;
  const explicitCombinations = variants.configurationEvidence.filter(line =>
    /\b\d{1,3}\s*GB\s*(?:RAM|memory)\b/i.test(line) && [...line.matchAll(/\b\d+(?:\.\d+)?\s*(?:TB|GB)\b/ig)].length > 1);
  if (!explicitCombinations.length) return true;
  const matchingLine = explicitCombinations.some(line => {
    const text = compact(line);
    return text.includes(targetStorage) && (!targetRam || text.includes(targetRam));
  });
  return matchingLine;
}
