// Model transports. Local = Ollama (free, offline). Claude = Anthropic API, used only
// when ANTHROPIC_API_KEY is present and the worker provider is set to "claude".

const OLLAMA_BASE = process.env.OLLAMA_BASE || 'http://127.0.0.1:11434';

async function withRetry(fn, attempts = 2, delayMs = 600) {
  let last = null;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(); }
    catch (err) { last = err; if (i < attempts - 1) await new Promise(r => setTimeout(r, delayMs * (i + 1))); }
  }
  throw last;
}

export function anthropicKey() {
  const k = process.env.ANTHROPIC_API_KEY;
  return k && k.trim() ? k.trim() : null;
}

async function jsonFetch(url, opts, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  const onAbort = () => ctl.abort();
  const ext = opts?.signal;
  if (ext) {
    if (ext.aborted) ctl.abort();
    else ext.addEventListener('abort', onAbort, { once: true });
  }
  try {
    const res = await fetch(url, { ...opts, signal: ctl.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 400)}`);
    if (!text.trim()) throw new Error('empty response from Ollama');
    return JSON.parse(text);
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error(`timed out after ${Math.round(timeoutMs / 1000)}s`);
    throw err;
  } finally {
    clearTimeout(timer);
    ext?.removeEventListener?.('abort', onAbort);
  }
}

export async function ollamaUp() {
  try { await jsonFetch(`${OLLAMA_BASE}/api/tags`, {}, 4000); return true; } catch { return false; }
}

let modelsCache = { at: 0, models: [] };
const MODELS_TTL_MS = 5000;

export function invalidateModelsCache() { modelsCache = { at: 0, models: [] }; }

export async function listModels() {
  if (Date.now() - modelsCache.at < MODELS_TTL_MS) return modelsCache.models;
  try {
    const j = await jsonFetch(`${OLLAMA_BASE}/api/tags`, {}, 8000);
    const models = (j.models || []).map(m => ({ name: m.name, sizeGB: +(Number(m.size || 0) / 1e9).toFixed(1) }));
    modelsCache = { at: Date.now(), models };
    return models;
  } catch { return modelsCache.models; } // serve stale on error
}

export function hasModel(models, wanted) {
  if (!wanted) return true;
  const w = wanted.toLowerCase();
  return models.some(m => {
    const n = m.name.toLowerCase();
    return n === w || n.startsWith(w + ':') || n.startsWith(w + '-');
  });
}

export async function ollamaChat({ model, system, prompt, messages, json = false, temperature = 0.3, numCtx = 8192, timeoutMs = 900000, signal }) {
  const msgs = messages || [
    ...(system ? [{ role: 'system', content: system }] : []),
    { role: 'user', content: prompt },
  ];
  const body = { model, messages: msgs, stream: false, keep_alive: '1m', options: { temperature, num_ctx: numCtx } };
  if (json) body.format = 'json';
  const j = await withRetry(() => jsonFetch(`${OLLAMA_BASE}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  }, Math.min(timeoutMs, 240000)), 2, 700);
  return (j.message && j.message.content) || '';
}

export async function anthropicChat({ model, system, prompt, maxTokens = 4096, temperature = 0.3, timeoutMs = 300000, signal }) {
  const key = anthropicKey();
  if (!key) throw new Error('ANTHROPIC_API_KEY is not set');
  const j = await jsonFetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model,
      max_tokens: maxTokens,
      temperature,
      system,
      messages: [{ role: 'user', content: prompt }],
    }),
    signal,
  }, timeoutMs);
  return (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
}

function tryParse(raw) {
  for (const attempt of [raw, raw.replace(/,\s*([}\]])/g, '$1')]) {
    try { return JSON.parse(attempt); } catch {}
  }
  return null;
}

// Extract the first balanced {...} object from text.
function parseBalanced(s) {
  const start = s.indexOf('{');
  if (start === -1) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < s.length; i++) {
    const ch = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return tryParse(s.slice(start, i + 1));
    }
  }
  if (depth > 0) return tryParse(s.slice(start) + '}'.repeat(depth)); // truncated
  return null;
}

export function parseJsonLoose(text) {
  if (!text) return null;
  const cleaned = String(text)
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '')
    .trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [cleaned, fenced ? fenced[1] : null].filter(Boolean);
  for (const c of candidates) {
    const r = parseBalanced(c);
    if (r) return r;
  }
  return null;
}
