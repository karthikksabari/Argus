const AGENT = 'https://agent.tinyfish.ai/v1';

export class TinyFishError extends Error {
  constructor(message, { status = null, category = 'service_error', stage = null, cause = null, runId = null } = {}) {
    super(message, { cause });
    this.name = 'TinyFishError';
    this.status = status;
    this.category = category;
    this.stage = stage;
    this.runId = runId;
  }
}

const safeHttpMessage = status => ({
  400: 'TinyFish rejected the request format.',
  401: 'TinyFish authentication failed. Check the API key.',
  402: 'TinyFish wallet limit reached.',
  403: 'TinyFish denied access to this feature or request.',
  429: 'TinyFish rate limit reached.',
  500: 'TinyFish had a temporary service error.',
  502: 'TinyFish gateway is temporarily unavailable.',
  503: 'TinyFish is temporarily unavailable.'
}[status] ?? `TinyFish returned HTTP ${status}.`);

function categoryForStatus(status) {
  if (status === 401) return 'authentication_error';
  if (status === 402) return 'wallet_limit';
  if (status === 403) return 'access_denied';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'temporarily_unavailable';
  return 'request_rejected';
}

export function tinyFish(key) {
  const headers = { 'X-API-Key': key, 'Content-Type': 'application/json' };
  const cache = new Map();
  const inflight = new Map();

  async function request(url, { body, signal, timeout = 18000, accept, stage = 'request' } = {}) {
    let response;
    try {
      const signals = [AbortSignal.timeout(timeout), ...(signal ? [signal] : [])];
      response = await fetch(url, {
        headers: { ...headers, ...(accept ? { Accept: accept } : {}) },
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.any(signals)
      });
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError' && !signal?.aborted;
      throw new TinyFishError(timedOut ? `TinyFish ${stage} timed out.` : `TinyFish ${stage} request was interrupted.`, {
        category: timedOut ? 'timed_out' : 'cancelled', stage, cause: error
      });
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new TinyFishError(safeHttpMessage(response.status), {
        status: response.status, category: categoryForStatus(response.status), stage
      });
    }
    return response;
  }

  async function cached(kind, key, ttl, load) {
    const cacheKey = `${kind}:${key}`;
    const previous = cache.get(cacheKey);
    if (previous && previous.expires > Date.now()) return previous.value;
    if (inflight.has(cacheKey)) return inflight.get(cacheKey);
    const promise = load().then(value => {
      cache.set(cacheKey, { value, expires: Date.now() + ttl });
      return value;
    }).finally(() => inflight.delete(cacheKey));
    inflight.set(cacheKey, promise);
    return promise;
  }

  return {
    async verify() {
      const params = new URLSearchParams({ query: 'TinyFish', location: 'IN' });
      await request(`https://api.search.tinyfish.ai?${params}`, { timeout: 12000, stage: 'connection check' });
      return true;
    },
    async search(query, signal) {
      return cached('search', query.toLowerCase(), 120000, async () => {
        const params = new URLSearchParams({ query, location: 'IN' });
        const response = await request(`https://api.search.tinyfish.ai?${params}`, { signal, stage: 'search' });
        const payload = await response.json();
        return Array.isArray(payload.results) ? payload.results : [];
      });
    },
    async page(url, signal) {
      return cached('page', url, 120000, async () => {
        const response = await request('https://api.fetch.tinyfish.ai', {
          signal, timeout: 25000, stage: 'page read',
          body: { urls: [url], format: 'markdown', per_url_timeout_ms: 15000 }
        });
        const payload = await response.json();
        return payload.results?.[0] ?? null;
      });
    },
    async agent(url, goal, schema, signal, progress) {
      const useStepLimit = process.env.TINYFISH_USE_STEP_LIMIT === '1';
      const response = await request(`${AGENT}/automation/run-sse`, {
        signal, timeout: 390000, accept: 'text/event-stream', stage: 'retailer check',
        body: {
          url, goal, output_schema: schema, browser_profile: 'lite',
          agent_config: { max_duration_seconds: 300, ...(useStepLimit ? { max_steps: 18 } : {}) }
        }
      });
      let runId;
      let completed = false;
      try {
        for await (const event of readEvents(response.body)) {
          const type = String(event.type ?? event.event ?? event.name ?? '').toUpperCase();
          runId = event.run_id ?? event.runId ?? runId;
          if (type === 'STARTED') progress('Browser check started', { runId });
          if (type === 'PROGRESS') progress('Reading product and offer details', { runId });
          if (type === 'HEARTBEAT' || type === 'STREAMING_URL') continue;
          if (type === 'COMPLETE') {
            completed = true;
            if (String(event.status ?? '').toUpperCase() !== 'COMPLETED') {
              const reason = safeCompletionReason(event.error?.message ?? event.reason);
              throw new TinyFishError(reason || `TinyAgent ended with status ${event.status ?? 'unknown'}.`, {
                category: event.error?.category === 'BILLING_FAILURE' ? 'wallet_limit' : 'agent_failed',
                stage: 'retailer check', runId
              });
            }
            let result = event.result ?? event.resultJson;
            if (typeof result === 'string') {
              try { result = JSON.parse(result); } catch {
                throw new TinyFishError('TinyAgent returned malformed structured data.', {
                  category: 'malformed_result', stage: 'retailer check', runId
                });
              }
            }
            if (!result || typeof result !== 'object' || Array.isArray(result)) {
              throw new TinyFishError('TinyAgent returned no structured result.', {
                category: 'malformed_result', stage: 'retailer check', runId
              });
            }
            return { result, runId, steps: event.num_of_steps ?? event.numOfSteps ?? null };
          }
        }
        if (!completed) throw new TinyFishError('TinyAgent stream ended without a result.', {
          category: 'incomplete_stream', stage: 'retailer check', runId
        });
      } catch (error) {
        if (signal?.aborted && runId) await cancelRun(runId).catch(() => {});
        if (!signal?.aborted && runId && (!error.category || ['incomplete_stream', 'malformed_stream', 'timed_out'].includes(error.category))) {
          const recovered = await getRun(runId).catch(() => null);
          if (recovered?.status === 'COMPLETED' && recovered.result && typeof recovered.result === 'object') {
            return { result: recovered.result, runId, steps: recovered.num_of_steps ?? null };
          }
          if (recovered?.status === 'FAILED' || recovered?.status === 'CANCELLED') {
            throw new TinyFishError(safeCompletionReason(recovered.error?.message) || `TinyAgent ${recovered.status.toLowerCase()}.`, {
              category: recovered.error?.category === 'BILLING_FAILURE' ? 'wallet_limit' : 'agent_failed',
              stage: 'retailer check', runId
            });
          }
          if (recovered?.status === 'PENDING' || recovered?.status === 'RUNNING') {
            throw new TinyFishError('The browser run is still active; its status is unknown to this connection. Retry only after checking the run.', {
              category: 'execution_unknown', stage: 'retailer check', runId
            });
          }
        }
        throw error;
      } finally {
        if (!completed && response.body && signal?.aborted) await response.body.cancel().catch(() => {});
      }

      async function getRun(id) {
        const runResponse = await request(`${AGENT}/runs/${encodeURIComponent(id)}`, {
          timeout: 10000, stage: 'run recovery'
        });
        return runResponse.json();
      }

      async function cancelRun(id) {
        return request(`${AGENT}/runs/${encodeURIComponent(id)}/cancel`, {
          body: {}, timeout: 4000, stage: 'abandoned run cancellation'
        });
      }
    },
    async monitor(url, label, target) {
      const response = await request(`${AGENT}/monitors`, {
        timeout: 35000, stage: 'price alert creation',
        body: {
          type: 'fetch', name: `Argus: ${label}`, config: { url, format: 'markdown' },
          schedule_cron: 'CRON_TZ=Asia/Kolkata 0 9,18 * * *',
          purpose: `Alert only when this exact in-stock variant's unconditional listed INR price drops to or below INR ${target}. Ignore MRP, exchange, EMI, cashback, other variants and conditional headline prices.`
        }
      });
      const payload = await response.json();
      const monitor = payload.monitor ?? payload;
      if (typeof monitor.id !== 'string') throw new TinyFishError('TinyFish did not return a monitor ID.', {
        category: 'malformed_result', stage: 'price alert creation'
      });
      return { id: monitor.id, status: monitor.status ?? 'active', scheduleCron: monitor.schedule_cron ?? 'CRON_TZ=Asia/Kolkata 0 9,18 * * *' };
    },
    async monitorStatus(id) {
      const response = await request(`${AGENT}/monitors/${encodeURIComponent(id)}`, {
        timeout: 12000, stage: 'price alert status'
      });
      const payload = await response.json();
      const monitor = payload.monitor ?? payload;
      return { id: monitor.id, status: monitor.status ?? 'unknown', scheduleCron: monitor.schedule_cron ?? null };
    }
  };
}

function safeCompletionReason(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/https?:\/\/\S+/gi, 'source page').replace(/[\r\n\t]/g, ' ').trim().slice(0, 220);
}

export async function* readEvents(stream) {
  const decoder = new TextDecoder();
  let buffer = '';
  let eventName = '';
  let data = [];
  const emit = function* () {
    if (!data.length) { eventName = ''; return; }
    const payload = data.join('\n');
    data = [];
    const name = eventName;
    eventName = '';
    if (payload === '[DONE]') return;
    let parsed;
    try { parsed = JSON.parse(payload); } catch {
      throw new TinyFishError('TinyFish sent malformed stream data.', { category: 'malformed_stream', stage: 'retailer check' });
    }
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      if (!parsed.type && name) parsed.type = name;
      yield parsed;
    }
  };
  for await (const chunk of stream) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    let newline;
    while ((newline = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (line === '') { yield* emit(); continue; }
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') eventName = value;
      if (field === 'data') data.push(value);
    }
  }
  buffer += decoder.decode();
  if (buffer) {
    for (const line of buffer.split(/\r?\n/)) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
  }
  yield* emit();
}
