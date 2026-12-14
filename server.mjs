import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { retailers, parseInput, findListing, failedListing, discoverProducts, discoverVariants } from './compare.mjs';
import { tinyFish } from './tinyfish.mjs';
import { parseINR } from './public/pricing.mjs';

const staticFiles = new Map([
  ['/', ['index.html', 'text/html']], ['/app.mjs', ['app.mjs', 'text/javascript']],
  ['/pricing.mjs', ['pricing.mjs', 'text/javascript']], ['/style.css', ['style.css', 'text/css']],
  ['/favicon.svg', ['favicon.svg', 'image/svg+xml']], ['/export.mjs', ['export.mjs', 'text/javascript']],
  ['/history.mjs', ['history.mjs', 'text/javascript']]
]);
const fatalProviderCategories = new Set(['authentication_error', 'wallet_limit', 'access_denied', 'rate_limited']);

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Error('Send JSON.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 16384) throw new Error('Request is too large.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

function logDiagnostic(data) {
  const entry = {
    time: new Date().toISOString(), retailer: data.retailer ?? null,
    stage: data.stage ?? null, durationMs: data.durationMs ?? null,
    runId: data.runId ?? null, httpStatus: data.httpStatus ?? null,
    failureCategory: data.failureCategory ?? null, status: data.status ?? null,
    explanation: String(data.explanation ?? '').replace(/https?:\/\/\S+/gi, 'source page').replace(/[\r\n\t]/g, ' ').slice(0, 240)
  };
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

function comparisonKey(request) {
  return [request.model, request.ram ?? 'unknown', request.storage, request.colour, request.pincode].map(value => String(value).toLowerCase()).join('|');
}

export function appServer(api) {
  const watches = new Map();
  const watchedUrls = new Map();
  const listingCache = new Map();
  let active = false;
  let connectionStatus = api ? 'configured' : 'missing';
  let connectionReason = null;
  return createServer(async (req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    if (req.method === 'GET' && staticFiles.has(path)) {
      const [file, mime] = staticFiles.get(path);
      res.setHeader('Content-Type', mime + '; charset=utf-8');
      res.end(await readFile(new URL('./public/' + file, import.meta.url)));
      return;
    }
    if (req.method === 'GET' && path === '/api/config') return json(res, 200, {
      status: connectionStatus, reason: connectionReason,
      configured: Boolean(api), verified: connectionStatus === 'verified'
    });
    if (req.method === 'GET' && path === '/api/watch') {
      const token = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).searchParams.get('token');
      const item = watches.get(token);
      if (!item || !item.monitorId) return json(res, 404, { error: 'No price watch was found in this session.' });
      if (Date.now() - item.createdAt > 3600000) return json(res, 410, { error: 'This session link has expired. Open TinyFish to manage the monitor.' });
      try {
        const current = await api.monitorStatus(item.monitorId);
        item.monitorStatus = current.status;
        item.scheduleCron = current.scheduleCron ?? item.scheduleCron;
        return json(res, 200, { id: item.monitorId, status: item.monitorStatus, scheduleCron: item.scheduleCron });
      } catch (error) {
        logDiagnostic({ retailer: item.retailer, stage: 'price alert status', httpStatus: error.status, failureCategory: error.category ?? 'monitor_status_error', explanation: error.message });
        return json(res, 502, { error: error.message });
      }
    }
    const allowedPost = ['/api/compare', '/api/retry', '/api/watch', '/api/discover', '/api/discover-variants'];
    if (req.method !== 'POST' || !allowedPost.includes(path)) return json(res, 404, { error: 'Page not found.' });
    if (req.headers.origin && req.headers.origin !== `http://${req.headers.host}`) return json(res, 403, { error: 'Open the app directly.' });
    if (!api) return json(res, 503, { error: 'Set TINYFISH_API_KEY in .env and restart the server.', category: 'missing_key' });
    let input;
    try { input = await readBody(req); } catch (error) { return json(res, 400, { error: error.message }); }

    if (path === '/api/discover' || path === '/api/discover-variants') {
      const started = performance.now();
      const discoveryAbort = new AbortController();
      const abortDiscovery = () => { if (!res.writableFinished) discoveryAbort.abort(); };
      req.on('aborted', abortDiscovery);
      res.on('close', abortDiscovery);
      try {
        const value = path === '/api/discover'
          ? await discoverProducts(api, input?.query, discoveryAbort.signal)
          : await discoverVariants(api, input, discoveryAbort.signal);
        connectionStatus = 'verified';
        connectionReason = null;
        return json(res, 200, value);
      } catch (error) {
        if (error.category === 'authentication_error') connectionStatus = 'authentication_failed';
        else if (['temporarily_unavailable', 'rate_limited'].includes(error.category)) connectionStatus = 'service_unavailable';
        connectionReason = error.message;
        logDiagnostic({ stage: path.slice(5), durationMs: Math.round(performance.now() - started), httpStatus: error.status, failureCategory: error.category ?? 'discovery_error', explanation: error.message });
        const status = error.status === 401 || error.status === 403 ? 502 : error.status === 429 ? 503 : 502;
        return json(res, status, { error: error.message, category: error.category ?? 'discovery_error', httpStatus: error.status ?? null });
      } finally {
        req.off('aborted', abortDiscovery); res.off('close', abortDiscovery);
      }
    }

    if (path === '/api/watch') {
      const item = watches.get(input?.token);
      const target = parseINR(input?.target);
      if (!item || Date.now() - item.createdAt > 3600000 || !target || target >= item.price) {
        return json(res, 400, { error: 'Use a recent verified listing and enter a target below its listed price.' });
      }
      if (watchedUrls.has(item.url)) return json(res, 409, { error: 'A watch for this listing already exists or is being created.' });
      watchedUrls.set(item.url, null);
      try {
        const created = await api.monitor(item.url, item.label, target);
        const id = typeof created === 'string' ? created : created.id;
        if (typeof id !== 'string') throw new Error('TinyFish did not return a monitor ID.');
        item.monitorId = id;
        item.monitorStatus = typeof created === 'object' ? created.status ?? 'active' : 'active';
        item.scheduleCron = typeof created === 'object' ? created.scheduleCron ?? 'CRON_TZ=Asia/Kolkata 0 9,18 * * *' : 'CRON_TZ=Asia/Kolkata 0 9,18 * * *';
        watchedUrls.set(item.url, id);
        logDiagnostic({ retailer: item.retailer, stage: 'price alert creation', status: 'created', explanation: 'User requested a TinyMonitor alert.' });
        return json(res, 201, { id, target, status: item.monitorStatus, scheduleCron: item.scheduleCron });
      } catch (error) {
        watchedUrls.delete(item.url);
        logDiagnostic({ retailer: item.retailer, stage: 'price alert creation', httpStatus: error.status, failureCategory: error.category ?? 'monitor_error', explanation: error.message });
        return json(res, 502, { error: error.message });
      }
    }

    if (active) return json(res, 429, { error: 'A live comparison is already running.' });
    let request;
    try { request = parseInput(input); } catch (error) { return json(res, 400, { error: error.message }); }
    const retryId = path === '/api/retry' ? String(input?.retailerId ?? '') : null;
    const selectedRetailers = retryId ? retailers.filter(retailer => retailer.id === retryId) : retailers;
    if (retryId && selectedRetailers.length !== 1) return json(res, 400, { error: 'Choose a supported retailer to retry.' });
    for (const [token, value] of watches) if (Date.now() - value.createdAt > 3600000) watches.delete(token);

    const fresh = path === '/api/retry' || input?.fresh === true;
    active = true;
    const abort = new AbortController();
    const onClose = () => { if (!res.writableFinished) abort.abort(new Error('Client left the comparison.')); };
    res.on('close', onClose);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const send = value => { if (!res.destroyed) res.write(`data: ${JSON.stringify(value)}\n\n`); };
    const heartbeat = setInterval(() => { if (!res.destroyed) res.write(': waiting\n\n'); }, 12000);
    const runCacheKey = comparisonKey(request);
    let cursor = 0;
    let fatalError = null;
    async function work() {
      while (cursor < selectedRetailers.length && !abort.signal.aborted) {
        const retailer = selectedRetailers[cursor++];
        const retailerCacheKey = `${runCacheKey}|${retailer.id}`;
        let result = !fresh && listingCache.get(retailerCacheKey)?.expires > Date.now()
          ? { ...listingCache.get(retailerCacheKey).value, cached: true }
          : null;
        const started = performance.now();
        let phase = 'Finding product';
        let runId = null;
        if (!result && fatalError) result = failedListing(retailer, request, fatalError);
        if (!result) {
          const progress = (message, detail = {}) => {
            phase = message;
            runId = detail.runId ?? runId;
            if (detail.stage && detail.stage !== 'search_started' && (Number.isFinite(detail.durationMs) || detail.failureCategory)) {
              logDiagnostic({
                retailer: retailer.id, stage: detail.stage, durationMs: detail.durationMs ?? null,
                runId, httpStatus: detail.httpStatus ?? null, failureCategory: detail.failureCategory ?? null,
                status: detail.failureCategory ? 'stage_failed' : 'stage_completed', explanation: detail.explanation ?? (detail.failureCategory ? message : 'Stage completed.')
              });
            }
            send({ type: 'progress', retailer: retailer.id, message, stage: detail.stage ?? message, durationMs: detail.durationMs ?? null, runId });
          };
          try {
            result = await findListing(api, retailer, request, abort.signal, progress);
            runId = result.runId ?? runId;
            if (result.status === 'ok' && result.listedPrice && result.url) {
              const token = randomUUID();
              watches.set(token, {
                url: result.url, price: result.listedPrice, createdAt: Date.now(), retailer: retailer.id,
                label: `${request.model} ${request.ram == null ? '' : request.ram + 'GB/'}${request.storage}GB ${result.colourVariant ?? request.colour} on ${retailer.name}`
              });
              result.watchToken = token;
            }
            if (result.status === 'ok' || result.status === 'stock_unknown' || result.status === 'partial') {
              listingCache.set(retailerCacheKey, { value: result, expires: Date.now() + 120000 });
            }
            connectionStatus = 'verified';
            connectionReason = null;
          } catch (error) {
            error.durationMs ??= Math.round(performance.now() - started);
            result = failedListing(retailer, request, error);
            if (fatalProviderCategories.has(error.category)) fatalError = error;
            if (error.category === 'authentication_error') connectionStatus = 'authentication_failed';
            else if (['temporarily_unavailable', 'rate_limited'].includes(error.category)) connectionStatus = 'service_unavailable';
            connectionReason = error.message;
          }
        }
        logDiagnostic({
          retailer: retailer.id, stage: result.diagnostic?.stage || phase,
          durationMs: Math.round(performance.now() - started), runId: result.diagnostic?.runId || runId,
          httpStatus: result.diagnostic?.httpStatus ?? null,
          failureCategory: result.diagnostic?.category ?? (result.status === 'ok' ? null : result.status),
          status: result.status, explanation: result.reason || (result.cached ? 'Returned a recent verified session observation.' : 'Retailer check finished.')
        });
        send({ type: 'result', result });
      }
    }
    try {
      await Promise.all([work(), ...(selectedRetailers.length > 1 ? [work()] : [])]);
      if (!abort.signal.aborted) send({ type: 'complete' });
      if (!fresh && [...listingCache.keys()].length > 50) {
        for (const [key, value] of listingCache) if (value.expires < Date.now()) listingCache.delete(key);
      }
    } finally {
      clearInterval(heartbeat);
      res.off('close', onClose);
      active = false;
      if (!res.destroyed) res.end();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const key = process.env.TINYFISH_API_KEY?.trim();
  const port = Number(process.env.PORT ?? 4173);
  appServer(key ? tinyFish(key) : null).listen(port, '127.0.0.1', () => {
    console.log(`Argus · http://127.0.0.1:${port} · ${key ? 'TinyFish key configured (not yet verified)' : 'set a TinyFish key in .env'}`);
  });
}
